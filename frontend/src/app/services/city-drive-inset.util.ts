import type { Feature, FeatureCollection, LineString, Point, Polygon } from 'geojson';
import type {
  ExpressionSpecification,
  FillExtrusionLayerSpecification,
  FilterSpecification,
  LayerSpecification,
  LightSpecification,
  SkySpecification,
} from 'maplibre-gl';

import type { StreetImage } from '../models/mapillary.model';
import { clamp, driveAt, haversineMetres } from './drive.util';
import { CITY, offsetPoint, type CityPoint } from './city-drive-camera.util';
import {
  DRIVABLE,
  FREE_ROAM,
  POI_COLOR,
  POI_LABEL,
  POI_PRIORITY,
  PoiKind,
  RoamPoint,
  RoamRoad,
  RoamSegment,
  StreetFurniture,
  bearingBetween,
  mergePois,
  parsePois,
  parseStreetFurniture,
  positionInRing,
  toRadians,
} from './city-drive.util';
import {
  type RoadIntersection,
  type FreewayExit,
  streetNameKey,
  parseIntersections,
  parseExits,
  mergeIntersections,
  mergeExits,
} from './city-drive-guide.util';

// ---------------------------------------------------------------------------
// The overhead inset: the same road, drawn small, under the corner of the map
// ---------------------------------------------------------------------------

export const OVERHEAD = {
  /** The SVG is square, in its own viewBox units. */
  size: 150,
  /** How much ground the inset shows around the car. */
  radiusM: 220,
  /** A short street is not zoomed into a blur: this much ground at least. */
  minRadiusM: 70,
  /** Room for the car marker at the edge. */
  pad: 14,
  maxDots: 40,
} as const;

export interface OverheadDot {
  x: number;
  y: number;
  color: string;
  /** What the dot is, so the legend under the inset can name it. */
  kind: PoiKind;
}

export interface OverheadView {
  /** The viewBox is `0 0 size size`. */
  size: number;
  /** The road as an SVG path, `M … L …`; empty when no point is in range. */
  path: string;
  car: { x: number; y: number };
  dots: OverheadDot[];
}

/**
 * The road around the car, seen from above and turned so the car faces UP.
 *
 * The camera map is a chase view through a windscreen; a driver still needs to
 * know what the next two blocks do, which is a question only a plan view can
 * answer. This is that inset: the same route points, in metres from the car,
 * rotated by the heading and scaled into a square, with the places it read as
 * dots. It is pure so the projection is pinned without a map.
 */
export function overheadView(
  route: readonly { lat: number; lon: number }[],
  lat: number,
  lon: number,
  bearing: number,
  pois: readonly { lat: number; lon: number; kind: PoiKind }[] = [],
  size: number = OVERHEAD.size,
): OverheadView | null {
  if (!route.length || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  const angle = toRadians(Number.isFinite(bearing) ? bearing : 0);
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  // Metres from the car, then turned so the heading points up the inset.
  const toScreen = (atLat: number, atLon: number): { x: number; y: number } => {
    const north = (atLat - lat) * CITY.metresPerDegree;
    const east = (atLon - lon) * CITY.metresPerDegree * cosLat;
    return { x: east * cos - north * sin, y: -(north * cos + east * sin) };
  };
  const window: { x: number; y: number }[] = [];
  let far = 0;
  for (const point of route) {
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
      continue;
    }
    const screen = toScreen(point.lat, point.lon);
    const away = Math.hypot(screen.x, screen.y);
    if (away > OVERHEAD.radiusM) {
      continue;
    }
    window.push(screen);
    far = Math.max(far, away);
  }
  const dots: OverheadDot[] = [];
  for (const poi of pois) {
    const screen = toScreen(poi.lat, poi.lon);
    if (Math.hypot(screen.x, screen.y) > OVERHEAD.radiusM) {
      continue;
    }
    dots.push({ x: screen.x, y: screen.y, color: POI_COLOR[poi.kind], kind: poi.kind });
    if (dots.length >= OVERHEAD.maxDots) {
      break;
    }
  }
  const car = { x: size / 2, y: size / 2 };
  if (!window.length) {
    return { size, path: '', car, dots: [] };
  }
  const scale = (size / 2 - OVERHEAD.pad) / Math.max(OVERHEAD.minRadiusM, far);
  const place = (screen: { x: number; y: number }) => ({
    x: car.x + screen.x * scale,
    y: car.y + screen.y * scale,
  });
  const path = window
    .map(place)
    .map((point, index) => `${index ? 'L' : 'M'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
    .join(' ');
  return {
    size,
    path,
    car,
    dots: dots.map((dot) => ({ ...place(dot), color: dot.color, kind: dot.kind })),
  };
}

/**
 * The kinds the plan view is actually drawing, for the legend under it.
 *
 * Read from the DOTS rather than from the whole POI list on purpose: the inset
 * only draws places inside its own window, and a legend naming a hospital two
 * kilometres away would promise something the picture does not show. Most
 * common first, so a downtown corner reads `Hospital · Cafe · Bank` rather than
 * in whatever order the query happened to answer.
 */
export function overheadLegend(
  view: OverheadView,
  max = 4,
): { kind: PoiKind; label: string; color: string; count: number }[] {
  const counts = new Map<PoiKind, number>();
  for (const dot of view.dots) {
    counts.set(dot.kind, (counts.get(dot.kind) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(
      (a, b) =>
        b[1] - a[1] ||
        POI_PRIORITY.indexOf(a[0]) - POI_PRIORITY.indexOf(b[0]) ||
        POI_LABEL[a[0]].localeCompare(POI_LABEL[b[0]]),
    )
    .slice(0, Math.max(0, max))
    .map(([kind, count]) => ({
      kind,
      label: POI_LABEL[kind],
      color: POI_COLOR[kind],
      count,
    }));
}

interface OverpassWay {
  tags?: Record<string, string>;
  geometry?: { lat?: number; lon?: number }[];
}

const armLength = (points: RoamPoint[]): number => {
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    total += haversineMetres(previous.lat, previous.lon, current.lat, current.lon);
  }
  return total;
};

/** The first `maxMetres` of a road, so a long way cannot become a day's drive. */
export function trimToMetres(points: RoamPoint[], maxMetres: number): RoamPoint[] {
  const out: RoamPoint[] = [];
  let total = 0;
  for (const point of points) {
    const last = out[out.length - 1];
    if (last) {
      total += haversineMetres(last.lat, last.lon, point.lat, point.lon);
      if (total > maxMetres) {
        break;
      }
    }
    out.push(point);
  }
  return out;
}

/**
 * The nearest drivable way's LONGER arm from its nearest node.
 *
 * A way is a line, and the point asked about can sit anywhere along it: driving
 * from the nearest node to the further end is a real drive that starts where the
 * person is, where taking the whole way would start the car at a corner they
 * never asked for.
 */
function armFromNearest(
  points: RoamPoint[],
  nearest: number,
): { points: RoamPoint[] } {
  const forward = points.slice(nearest);
  const backward = points.slice(0, nearest + 1).reverse();
  const arm = armLength(forward) >= armLength(backward) ? forward : backward;
  return { points: trimToMetres(arm, FREE_ROAM.maxMetres) };
}

/** Every drivable way in an Overpass answer, as geometry the stitch can walk. */
function drivableWays(payload: unknown): Joinable[] {
  const elements = (payload as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements)) {
    return [];
  }
  const ways: Joinable[] = [];
  for (const raw of elements) {
    const way = raw as OverpassWay;
    const highway = (way.tags?.['highway'] ?? '').toLowerCase();
    if (!DRIVABLE.has(highway) || !Array.isArray(way.geometry)) {
      continue;
    }
    const points: RoamPoint[] = [];
    for (const entry of way.geometry) {
      if (typeof entry?.lat === 'number' && typeof entry?.lon === 'number') {
        points.push({ lat: entry.lat, lon: entry.lon });
      }
    }
    if (points.length >= 2) {
      ways.push({ points, way });
    }
  }
  return ways;
}

/**
 * The road to roam from an Overpass answer, or null when it holds none.
 *
 * Pure so the wire can be pinned with a fixture instead of a network call: an
 * Overpass failure is a `remark` and no elements, a way that is a footway is
 * not a road, and an unreadable body is nothing rather than a guess.
 */
export function parseOverpassRoad(
  payload: unknown,
  lat: number,
  lon: number,
): RoamRoad | null {
  const ways = drivableWays(payload);
  if (!ways.length) {
    return null;
  }
  interface Candidate extends Joinable {
    nearest: number;
    distance: number;
    armM: number;
  }
  const candidates: Candidate[] = ways.map((way) => {
    let nearest = 0;
    let distance = Infinity;
    way.points.forEach((point, index) => {
      const away = haversineMetres(lat, lon, point.lat, point.lon);
      if (away < distance) {
        distance = away;
        nearest = index;
      }
    });
    const forward = way.points.slice(nearest);
    const backward = way.points.slice(0, nearest + 1).reverse();
    const armM = Math.max(armLength(forward), armLength(backward));
    return { ...way, nearest, distance, armM };
  });
  // Start on a road you are actually near: the wider ring is what makes the
  // drive LONG (it supplies the next blocks to stitch), not a reason to begin
  // a block away from the point typed. So the near ways are considered first,
  // and within them the drivable-length ones; only when nothing is near does
  // the ring's nearest road win, and `roamNote` then says how far away it is.
  const near = candidates.filter((entry) => entry.distance <= FREE_ROAM.nearM);
  const base = near.length ? near : candidates;
  const usable = base.filter((entry) => entry.armM >= FREE_ROAM.minArmM);
  const pool = usable.length ? usable : base;
  pool.sort((a, b) => a.distance - b.distance || b.armM - a.armM);
  const best = pool[0];
  const name = (best.way.tags?.['name'] ?? '').trim() || null;
  const highway = (best.way.tags?.['highway'] ?? '').trim().toLowerCase() || null;
  const start = armFromNearest(best.points, best.nearest);
  const stitched = stitchRoad(
    start.points,
    candidates,
    [{ fromM: 0, name, highway }],
    new Set<Joinable>([best]),
  );
  const trimmed = trimToMetres(stitched.points, FREE_ROAM.maxMetres);
  const distanceM = armLength(trimmed);
  // The furniture and the crossing ways are read once, and the drive's OWN
  // names are excluded from the junctions: a blade naming the street it stands
  // on says nothing a driver cannot see.
  const furniture = parseStreetFurniture(payload);
  const ownNames = new Set(stitched.segments.map((segment) => streetNameKey(segment.name)));
  return {
    name,
    highway,
    points: trimmed,
    distanceM,
    // A street the trim cut off before it began never runs along this drive,
    // so it is not named on the page.
    segments: stitched.segments.filter((segment) => segment.fromM < distanceM),
    startDistanceM: best.distance,
    furniture,
    pois: parsePois(payload),
    green: parseGreenAreas(payload),
    // The junctions name the streets that cross this one, and the exits are the
    // freeway's own numbered junctions — both read from the same answer, so a
    // sign can never name a place the drive does not pass.
    intersections: parseIntersections(payload, trimmed, furniture, ownNames),
    exits: parseExits(payload, trimmed),
  };
}

/** Anything a road can continue into: a way's own geometry, with its tags. */
interface Joinable {
  points: RoamPoint[];
  way: { tags?: Record<string, string> };
}

const angleDelta = (a: number, b: number): number => {
  const diff = Math.abs((((a - b) % 360) + 360) % 360);
  return diff > 180 ? 360 - diff : diff;
};

/**
 * The next way along from the end of what has been driven, if one joins it.
 *
 * OSM splits a street into a way per block, so a downtown roam is a chain of
 * them; and a street is not the only thing at a junction. Two rules, in order:
 * while a way with the SAME name carries on, only same-named ways are
 * considered — a junction is where the road you are on bends, and leaving the
 * avenue because a cross street happens to be straighter is how a roam stops
 * being a drive. When nothing named carries on, the straightest continuation
 * wins, whatever it is called: a road changes name at a town line or an
 * intersection and is still the road.
 */
function nextArm(
  points: RoamPoint[],
  candidates: Joinable[],
  used: Set<Joinable>,
  name: string | null,
): { candidate: Joinable; arm: RoamPoint[] } | null {
  const end = points[points.length - 1];
  if (!end) {
    return null;
  }
  const heading =
    points.length >= 2
      ? bearingBetween(
          points[points.length - 2].lat,
          points[points.length - 2].lon,
          end.lat,
          end.lon,
        )
      : 0;
  interface Option {
    candidate: Joinable;
    arm: RoamPoint[];
    score: number;
    sameName: boolean;
  }
  const options: Option[] = [];
  for (const candidate of candidates) {
    if (used.has(candidate)) {
      continue;
    }
    let join = -1;
    let joinDistance = Infinity;
    candidate.points.forEach((point, at) => {
      const away = haversineMetres(end.lat, end.lon, point.lat, point.lon);
      if (away < joinDistance) {
        joinDistance = away;
        join = at;
      }
    });
    if (join < 0 || joinDistance > FREE_ROAM.joinM) {
      continue;
    }
    const forward = candidate.points.slice(join);
    const backward = candidate.points.slice(0, join + 1).reverse();
    const sameName =
      !!name && (candidate.way.tags?.['name'] ?? '').trim() === name;
    for (const arm of [forward, backward]) {
      if (arm.length < 2) {
        continue;
      }
      const turn = angleDelta(
        heading,
        bearingBetween(arm[0].lat, arm[0].lon, arm[1].lat, arm[1].lon),
      );
      // A further ring contains the way just driven, so its arms include the
      // one pointing back: a U-turn is not the road carrying on, and stitching
      // it would drive the same metres twice.
      if (turn > FREE_ROAM.maxTurnDeg) {
        continue;
      }
      options.push({
        candidate,
        arm,
        sameName,
        score: turn + (sameName ? 0 : FREE_ROAM.otherNamePenalty),
      });
    }
  }
  if (!options.length) {
    return null;
  }
  const named = options.filter((option) => option.sameName);
  const pool = named.length ? named : options;
  pool.sort((a, b) => a.score - b.score);
  return { candidate: pool[0].candidate, arm: pool[0].arm };
}

function stitchRoad(
  start: RoamPoint[],
  candidates: Joinable[],
  segments: RoamSegment[],
  used: Set<Joinable>,
): { points: RoamPoint[]; segments: RoamSegment[] } {
  const points = start.slice();
  for (
    let step = 0;
    step < FREE_ROAM.maxWays && armLength(points) < FREE_ROAM.maxMetres;
    step += 1
  ) {
    // The street being driven NOW, so a road that has already been renamed is
    // followed by its new name rather than the one the drive started on.
    const current = segments[segments.length - 1];
    const joined = nextArm(points, candidates, used, current.name);
    if (!joined) {
      break;
    }
    used.add(joined.candidate);
    const joinedName =
      (joined.candidate.way.tags?.['name'] ?? '').trim() || null;
    if (joinedName !== current.name) {
      segments.push({
        fromM: armLength(points),
        name: joinedName,
        highway:
          (joined.candidate.way.tags?.['highway'] ?? '').trim().toLowerCase() || null,
      });
    }
    points.push(...joined.arm.slice(1));
  }
  return { points, segments };
}

/**
 * Continue a roam from its own end into a further Overpass answer.
 *
 * The first ring reaches ~400 m; a downtown avenue runs for kilometres, so the
 * page asks again around the point the drive has reached. The ways just driven
 * come back in that answer as NEW objects (identity cannot exclude them), so
 * the stitch refuses anything that turns further than `maxTurnDeg`.
 */
export function extendRoad(road: RoamRoad, payload: unknown): RoamRoad | null {
  if (road.points.length < 2) {
    return null;
  }
  const ways = drivableWays(payload);
  if (!ways.length) {
    return null;
  }
  const segments: RoamSegment[] = road.segments.length
    ? road.segments.slice()
    : [{ fromM: 0, name: road.name, highway: road.highway }];
  const stitched = stitchRoad(road.points.slice(), ways, segments, new Set<Joinable>());
  if (stitched.points.length <= road.points.length) {
    return null;
  }
  const trimmed = trimToMetres(stitched.points, FREE_ROAM.maxMetres);
  const distanceM = armLength(trimmed);
  const furniture = mergeFurniture(road.furniture ?? [], parseStreetFurniture(payload));
  const ownNames = new Set(stitched.segments.map((segment) => streetNameKey(segment.name)));
  return {
    name: road.name,
    highway: road.highway,
    points: trimmed,
    distanceM,
    segments: stitched.segments.filter((segment) => segment.fromM < distanceM),
    startDistanceM: road.startDistanceM,
    furniture,
    pois: mergePois(road.pois ?? [], parsePois(payload)),
    green: mergeGreen(road.green ?? [], parseGreenAreas(payload)),
    // A ring's answer carries the crossings and exits AROUND its own centre, so
    // the earlier rings' rows are kept: a sign built from the first block is
    // still a place this drive passes.
    intersections: mergeIntersections(
      road.intersections ?? [],
      parseIntersections(payload, trimmed, furniture, ownNames),
    ),
    exits: mergeExits(road.exits ?? [], parseExits(payload, trimmed)),
  };
}

function mergeFurniture(
  existing: StreetFurniture[],
  incoming: StreetFurniture[],
): StreetFurniture[] {
  const merged = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) {
    merged.set(item.id, item);
  }
  return [...merged.values()];
}

// ---------------------------------------------------------------------------
// The green around the road: parks and verges with grass, and the trees in them
// ---------------------------------------------------------------------------

/**
 * A street is not only buildings and props: OpenStreetMap knows which ground is
 * PARK, and a park is the one place a chase camera reads as landscape rather
 * than as geometry. `leisure` and `landuse` are two vocabularies for the same
 * thing — a park in one is a meadow in the other — so both are read and folded
 * onto one closed set.
 */
export const GREEN_SOURCE = 'drive-green';
export const PARK_TREE_SOURCE = 'drive-park-trees';
export const SHELTER_SOURCE = 'drive-bus-shelters';

export type GreenKind = 'park' | 'garden' | 'playground' | 'grass' | 'forest';

export const GREEN_KINDS: GreenKind[] = ['park', 'garden', 'playground', 'grass', 'forest'];

export const GREEN_LABEL: Record<GreenKind, string> = {
  park: 'Park',
  garden: 'Garden',
  playground: 'Playground',
  grass: 'Grass',
  forest: 'Trees',
};

/** Grass tints, so a park is not the same green as a roadside verge. */
export const GREEN_COLOR: Record<GreenKind, string> = {
  park: '#3f7f43',
  garden: '#4f8f52',
  playground: '#5c8f4a',
  grass: '#6b8f4e',
  forest: '#2f6b39',
};

/** A ring one green may carry: a park boundary is 40-400 nodes and 64 is plenty. */
export const GREEN_RING_MAX = 64;
/** Greens one roam keeps, largest first — a ring holds hundreds of verges. */
export const GREEN_LIMIT = 24;
/** Anything under this is a strip of paint, not a green worth drawing. */
export const GREEN_MIN_M2 = 25;

/** Trees one park may carry, and the whole street, and their grid spacing. */
export const PARK_TREES_PER_PARK = 28;
export const PARK_TREE_LIMIT = 96;
export const PARK_TREE_SPACING_M = 18;

export interface GreenArea {
  id: string;
  kind: GreenKind;
  name: string | null;
  /** The boundary, closed (last point equals the first), lat/lon. */
  ring: RoamPoint[];
}

/** A tree the page scatters into a green, with its own size. */
export interface ParkTree {
  lat: number;
  lon: number;
  kind: GreenKind;
  heightM: number;
  /** The crown's radius, in metres. */
  crownM: number;
}

/**
 * Which green an OpenStreetMap way is, or null when it is none of them.
 *
 * One rule for every read, so the query, the parser and the paint cannot
 * disagree about what a park is. A `nature_reserve` and a `forest` are both
 * held as `forest` because the page reads them the same way: a dark canopy.
 */
export function greenKind(tags: Record<string, string> | undefined): GreenKind | null {
  if (!tags) {
    return null;
  }
  const leisure = (tags['leisure'] ?? '').trim().toLowerCase();
  if (leisure === 'park') {
    return 'park';
  }
  if (leisure === 'garden') {
    return 'garden';
  }
  if (leisure === 'playground') {
    return 'playground';
  }
  if (leisure === 'village_green') {
    return 'grass';
  }
  if (leisure === 'nature_reserve') {
    return 'forest';
  }
  const landuse = (tags['landuse'] ?? '').trim().toLowerCase();
  if (
    landuse === 'grass' ||
    landuse === 'meadow' ||
    landuse === 'village_green' ||
    landuse === 'recreation_ground'
  ) {
    return 'grass';
  }
  if (landuse === 'forest') {
    return 'forest';
  }
  return null;
}

/** A ring's area in square metres, by the shoelace on a local flat-earth grid. */
export function ringAreaM2(ring: readonly RoamPoint[]): number {
  if (ring.length < 3) {
    return 0;
  }
  const origin = ring[0];
  const cosLat = Math.max(0.01, Math.cos(toRadians(origin.lat)));
  const x = (lon: number) => (lon - origin.lon) * CITY.metresPerDegree * cosLat;
  const y = (lat: number) => (lat - origin.lat) * CITY.metresPerDegree;
  let sum = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const current = ring[index];
    const next = ring[(index + 1) % ring.length];
    sum += x(current.lon) * y(next.lat) - x(next.lon) * y(current.lat);
  }
  return Math.abs(sum) / 2;
}

/**
 * The greens in an Overpass answer, largest first and capped.
 *
 * `out tags geom` gives a way its nodes, so the boundary is the polygon itself
 * and nothing is invented: a ring under `GREEN_MIN_M2` is a painted verge, a
 * way with no usable geometry is not a green, and a long boundary is sampled
 * down to `GREEN_RING_MAX` points because the fill does not need more.
 */
export function parseGreenAreas(payload: unknown): GreenArea[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const raw = (payload as { elements?: unknown }).elements;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: GreenArea[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const row = value as {
      type?: unknown;
      id?: unknown;
      tags?: Record<string, string>;
      geometry?: { lat?: unknown; lon?: unknown }[];
    };
    if (row.type !== 'way' || !Array.isArray(row.geometry)) {
      continue;
    }
    const kind = greenKind(row.tags);
    if (!kind) {
      continue;
    }
    const points: RoamPoint[] = [];
    for (const entry of row.geometry) {
      if (typeof entry?.lat === 'number' && typeof entry?.lon === 'number') {
        points.push({ lat: entry.lat, lon: entry.lon });
      }
    }
    if (points.length < 3) {
      continue;
    }
    const first = points[0];
    const last = points[points.length - 1];
    if (first.lat !== last.lat || first.lon !== last.lon) {
      points.push({ lat: first.lat, lon: first.lon });
    }
    const step = Math.ceil(points.length / GREEN_RING_MAX);
    let ring = points;
    if (step > 1) {
      ring = points.filter((_, index) => index % step === 0);
      const head = ring[ring.length - 1];
      if (!head || head.lat !== first.lat || head.lon !== first.lon) {
        ring.push({ lat: first.lat, lon: first.lon });
      }
    }
    if (ring.length < 4 || ringAreaM2(ring) < GREEN_MIN_M2) {
      continue;
    }
    const id = String(row.id ?? `${kind}:${first.lat.toFixed(5)}:${first.lon.toFixed(5)}`);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const tags = row.tags ?? {};
    out.push({
      id,
      kind,
      name: (tags['name'] ?? '').trim() || null,
      ring,
    });
  }
  out.sort((a, b) => ringAreaM2(b.ring) - ringAreaM2(a.ring) || a.id.localeCompare(b.id));
  return out.slice(0, GREEN_LIMIT);
}

/** The greens of two rings, one entry per green. */
export function mergeGreen(existing: GreenArea[], incoming: GreenArea[]): GreenArea[] {
  const merged = new Map<string, GreenArea>(existing.map((area) => [area.id, area]));
  for (const area of incoming) {
    merged.set(area.id, area);
  }
  return [...merged.values()]
    .sort((a, b) => ringAreaM2(b.ring) - ringAreaM2(a.ring))
    .slice(0, GREEN_LIMIT);
}

/** The greens as ground paint, so a park is green before any tree stands on it. */
export function greenAreaCollection(areas: readonly GreenArea[]): FeatureCollection<Polygon> {
  return {
    type: 'FeatureCollection',
    features: areas.map(
      (area): Feature<Polygon> => ({
        type: 'Feature',
        properties: {
          id: area.id,
          kind: area.kind,
          label: GREEN_LABEL[area.kind],
          name: area.name ?? GREEN_LABEL[area.kind],
          color: GREEN_COLOR[area.kind],
        },
        geometry: {
          type: 'Polygon',
          coordinates: [area.ring.map((point) => [point.lon, point.lat])],
        },
      }),
    ),
  };
}

/** A stable 0..1 from one integer: the scatter's own jitter, so a reload moves nothing. */
export function noise(seed: number): number {
  let x = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b);
  x = (x ^ (x >>> 13)) >>> 0;
  return x / 4_294_967_295;
}

/**
 * Trees scattered inside the greens, on a grid with a deterministic wobble.
 *
 * A park's own trees are a separate OpenStreetMap read (and a downtown park has
 * dozens of them), so this is not a claim about which tree stands where: it is
 * the canopy a `leisure=park` boundary implies, placed on a grid and checked
 * against the polygon. The wobble is a hash of the grid cell, so the same street
 * grows the same trees on every load, and a tree that would land outside the
 * boundary is dropped rather than drawn on the pavement.
 */
export function parkTrees(
  areas: readonly GreenArea[],
  limit = PARK_TREE_LIMIT,
  spacingM = PARK_TREE_SPACING_M,
): ParkTree[] {
  const out: ParkTree[] = [];
  if (!(spacingM > 0)) {
    return out;
  }
  let cell = 0;
  areas.forEach((area, areaIndex) => {
    if (out.length >= limit || area.ring.length < 4) {
      return;
    }
    const origin = area.ring[0];
    const cosLat = Math.max(0.01, Math.cos(toRadians(origin.lat)));
    const x = (lon: number) => (lon - origin.lon) * CITY.metresPerDegree * cosLat;
    const y = (lat: number) => (lat - origin.lat) * CITY.metresPerDegree;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const point of area.ring) {
      minX = Math.min(minX, x(point.lon));
      maxX = Math.max(maxX, x(point.lon));
      minY = Math.min(minY, y(point.lat));
      maxY = Math.max(maxY, y(point.lat));
    }
    // Four trees around the middle of a tiny garden, a canopy over a park.
    const step = Math.max(6, spacingM);
    let inThisPark = 0;
    for (let north = minY + step / 2; north <= maxY - step / 2; north += step) {
      for (let east = minX + step / 2; east <= maxX - step / 2; east += step) {
        if (out.length >= limit || inThisPark >= PARK_TREES_PER_PARK) {
          break;
        }
        cell += 1;
        // Two hashes per cell, one per axis, kept well inside the cell so two
        // trees cannot land on top of each other.
        const wobbleN = (noise(cell * 2 + areaIndex * 7919) - 0.5) * step * 0.66;
        const wobbleE = (noise(cell * 2 + 1 + areaIndex * 7919) - 0.5) * step * 0.66;
        const atN = north + wobbleN;
        const atE = east + wobbleE;
        const lat = origin.lat + atN / CITY.metresPerDegree;
        const lon = origin.lon + atE / (CITY.metresPerDegree * cosLat);
        const ring = area.ring.map((point) => [point.lon, point.lat]);
        if (!positionInRing(lon, lat, ring)) {
          continue;
        }
        const size = noise(cell * 3 + areaIndex);
        out.push({
          lat,
          lon,
          kind: area.kind,
          heightM: Math.round((5.5 + size * 4.5) * 10) / 10,
          crownM: Math.round((1.7 + size * 0.9) * 10) / 10,
        });
        inThisPark += 1;
      }
    }
  });
  return out;
}

/** An octagon around a tree, in metres — a crown, not a box. */
const CROWN_SIDES = 8;

/**
 * The trees as extrusions: a low-poly crown per tree, one feature each.
 *
 * A crown is an octagon rather than a circle so it has flat faces for the
 * extrusion to shade, and `height` is the tree's own top. The trunk is not
 * drawn: at a chase camera's distance a 0.3 m trunk is one pixel, and a feature
 * per tree is the cost that matters here.
 */
export function parkTreeCollection(
  areas: readonly GreenArea[],
  limit = PARK_TREE_LIMIT,
): FeatureCollection<Polygon> {
  return {
    type: 'FeatureCollection',
    features: parkTrees(areas, limit).map(
      (tree, index): Feature<Polygon> => {
        const ring: number[][] = [];
        for (let side = 0; side <= CROWN_SIDES; side += 1) {
          const angle = (side / CROWN_SIDES) * 360;
          const point = offsetPoint(tree.lat, tree.lon, tree.crownM, angle);
          ring.push([point.lon, point.lat]);
        }
        return {
          type: 'Feature',
          properties: {
            id: `${index}`,
            kind: tree.kind,
            height: tree.heightM,
            base: 0,
          },
          geometry: { type: 'Polygon', coordinates: [ring] },
        };
      },
    ),
  };
}
