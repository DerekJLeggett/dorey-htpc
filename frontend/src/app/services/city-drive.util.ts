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

import type { Poi } from './city-drive-buildings.util';

export * from './city-drive-camera.util';

/**
 * The city view's geometry, kept pure so it can be pinned without WebGL.
 *
 * A Mapillary sequence IS a street: its pictures are a few metres apart along
 * one carriageway, so the points themselves are the route. Nothing here invents
 * a road — `routePoint` walks the same `driveAt` interpolation the pictures
 * use, and the basemap's own OpenStreetMap buildings are drawn around it. What
 * this file answers is where the camera is, which way it faces, and what line
 * to draw; the component owns the map.
 */
export const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

/** Compass bearing from one point to another, 0–360 (0 = north). */
export function bearingBetween(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): number {
  const fromLatR = toRadians(fromLat);
  const toLatR = toRadians(toLat);
  const dLon = toRadians(toLon - fromLon);
  const east = Math.sin(dLon) * Math.cos(toLatR);
  const north =
    Math.cos(fromLatR) * Math.sin(toLatR) -
    Math.sin(fromLatR) * Math.cos(toLatR) * Math.cos(dLon);
  if (!Number.isFinite(east) || !Number.isFinite(north) || (!east && !north)) {
    return 0;
  }
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}

function routeSegmentBearing(rows: StreetImage[], index: number): number | null {
  const from = rows[index];
  const to = rows[index + 1];
  if (!from || !to || (from.lat === to.lat && from.lon === to.lon)) {
    return null;
  }
  return bearingBetween(from.lat, from.lon, to.lat, to.lon);
}

/**
 * The car's own outline, as tested against building footprints and traffic.
 *
 * A 4.6 m car used to be sampled as a 1.9 m LINE across its centre — no length
 * at all — so the nose buried itself ~2.3 m into a wall before anything
 * "entered" a footprint, and a corner hit at an angle could slip between the
 * samples entirely (bench 2026-12-07: the chip appeared only when the car's
 * centre reached the wall, at 73 mph). The corners are pulled a little inside
 * the real bumpers, so brushing a kerb is still a brush rather than a crash.
 */
export const CAR_BODY = {
  halfLengthM: 2.15,
  halfWidthM: 0.85,
} as const;

/** Keep sample order stable so the sweep can pair each point with its previous position. */
export function carBodyPoints(
  lat: number,
  lon: number,
  bearing: number,
): { lat: number; lon: number }[] {
  const points: { lat: number; lon: number }[] = [{ lat, lon }];
  for (const along of [CAR_BODY.halfLengthM, -CAR_BODY.halfLengthM]) {
    const end = offsetPoint(lat, lon, along, bearing);
    for (const side of [-CAR_BODY.halfWidthM, 0, CAR_BODY.halfWidthM]) {
      points.push(offsetPoint(end.lat, end.lon, side, bearing + 90));
    }
  }
  for (const side of [-CAR_BODY.halfWidthM, CAR_BODY.halfWidthM]) {
    points.push(offsetPoint(lat, lon, side, bearing + 90));
  }
  return points;
}

/**
 * Where the car is on the sequence after `metres`, and which way the street
 * runs there. `offsetM` slides it across the carriageway (the page's steering)
 * at right angles to the road, the same way the picture view moves the road.
 */
export function routePoint(
  rows: StreetImage[],
  cumulative: number[],
  metres: number,
  offsetM = 0,
): CityPoint | null {
  if (!rows.length) {
    return null;
  }
  const at = driveAt(cumulative, metres);
  const current = rows[at.index];
  const next = rows[at.next] ?? current;
  const lat = current.lat + (next.lat - current.lat) * at.blend;
  const lon = current.lon + (next.lon - current.lon) * at.blend;

  // The heading comes from the segment being walked, so a corner turns the
  // camera instead of disappearing into an average of the whole street. A
  // panorama stacks several pictures on one spot, so a zero-length segment
  // falls back to the one behind it.
  let bearing =
    routeSegmentBearing(rows, at.index) ??
    routeSegmentBearing(rows, Math.max(0, at.index - 1)) ??
    0;
  const following = routeSegmentBearing(rows, at.index + 1);
  if (following !== null && at.blend > 0.65) {
    const progress = (at.blend - 0.65) / 0.35;
    bearing = turnBetween(bearing, following, progress);
  }

  const shifted = offsetM
    ? offsetPoint(lat, lon, Math.abs(offsetM), bearing + (offsetM > 0 ? 90 : -90))
    : { lat, lon };
  return { lat: shifted.lat, lon: shifted.lon, bearing };
}

/**
 * The sequence as one line, for the map to draw under the car. A drive needs
 * two distinct points, so a single-picture sequence (or one where every picture
 * sits on the same spot) answers null rather than a degenerate line.
 */
export function routeLine(rows: StreetImage[]): Feature<LineString> | null {
  const coordinates: [number, number][] = [];
  for (const row of rows) {
    if (!Number.isFinite(row.lat) || !Number.isFinite(row.lon)) {
      continue;
    }
    const last = coordinates[coordinates.length - 1];
    if (last && last[0] === row.lon && last[1] === row.lat) {
      continue;
    }
    coordinates.push([row.lon, row.lat]);
  }
  if (coordinates.length < 2) {
    return null;
  }
  return {
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates },
  };
}

const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

/** The heading in words, because "312°" is not what a windscreen says. */
export function headingText(bearing: number): string {
  const safe = ((Number.isFinite(bearing) ? bearing : 0) % 360 + 360) % 360;
  return COMPASS[Math.round(safe / 45) % 8];
}

/** Interpolate a compass angle through its shortest turn. */
export function turnBetween(from: number, to: number, amount: number): number {
  const start = ((from % 360) + 360) % 360;
  const delta = (((to - start + 540) % 360) - 180);
  const progress = Math.min(1, Math.max(0, amount));
  return (start + delta * progress + 360) % 360;
}

/** Whether a longitude/latitude point is inside a polygon ring. */
export function positionInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const current = ring[index];
    const before = ring[previous];
    if (!current || !before) {
      continue;
    }
    const [x, y] = current;
    const [lastX, lastY] = before;
    const crosses =
      (y > lat) !== (lastY > lat) &&
      lon < ((lastX - x) * (lat - y)) / (lastY - y) + x;
    if (crosses) {
      inside = !inside;
    }
  }
  return inside;
}

/** Polygon collision for rendered building features, including holes. */
export function positionInPolygon(lon: number, lat: number, rings: number[][][]): boolean {
  if (!rings.length || !positionInRing(lon, lat, rings[0])) {
    return false;
  }
  return !rings.slice(1).some((ring) => positionInRing(lon, lat, ring));
}

/**
 * Whether a step has taken the car INTO a footprint it was not already in.
 *
 * A car beside a wall necessarily overlaps it — the body samples either side of
 * the centre line sit inside the footprint — and asking "is any sample inside?"
 * then refuses EVERY step at EVERY angle, so a swiped car can never move again:
 * the throttle is held, the speed stays 0 and the only way out is a brake press
 * (bench 2026-11-30: 0 mph against a building for seven seconds of held
 * throttle and steering). What stops a drive is ENTERING something solid, so
 * the test is per sample and per step: inside now, outside where the car
 * already was. `before` empty means there is nothing to be already inside of.
 */
export function enteredFootprint(
  points: readonly { lat: number; lon: number }[],
  before: readonly { lat: number; lon: number }[],
  inside: (point: { lat: number; lon: number }) => boolean,
): boolean {
  return points.some((point, index) => {
    if (!inside(point)) {
      return false;
    }
    const was = before[index];
    return !was || !inside(was);
  });
}

export function positionInGeometry(
  lon: number,
  lat: number,
  geometry: { type: string; coordinates?: unknown },
): boolean {
  if (geometry.coordinates === undefined) {
    return false;
  }
  if (geometry.type === 'Polygon') {
    return positionInPolygon(lon, lat, geometry.coordinates as number[][][]);
  }
  if (geometry.type === 'MultiPolygon') {
    return (geometry.coordinates as number[][][][]).some((polygon) =>
      positionInPolygon(lon, lat, polygon),
    );
  }
  return false;
}

// ---------------------------------------------------------------------------
// Roaming where Mapillary has not been: OpenStreetMap's own roads
// ---------------------------------------------------------------------------

/**
 * A roam is the nearest OSM road from Overpass, or — when that public service
 * does not answer — a straight line from the point typed. Both are stated as
 * what they are on the page; neither pretends to be Mapillary imagery.
 */
export const FREE_ROAM = {
  /**
   * Ways are fetched from a wider ring than the road has to be, because
   * Overpass returns a way WHOLE: a ring just wider than the road itself stops
   * at the first junction, so a downtown roam was one block long however well
   * the ways could be stitched (bench 2026-11-24: 177 m at a Phoenix corner).
   */
  radiusM: 400,
  /** A road further than this from the point is NAMED as being that far. */
  nearM: 120,
  /**
   * A none-off ring reaches ~400 m; a press asks for another ring from where
   * the drive has got to until it has this much road, so an avenue is a drive
   * rather than a block. Each further ring is another request to a public
   * service, which is why the aim is modest and the count capped.
   */
  targetM: 1200,
  /** Rings one press may fetch. Overpass asks that a client not hammer it. */
  maxRings: 3,
  /** A press within this long reuses the road it found (see `roamCacheKey`). */
  cacheMs: 60_000,
  /**
   * How long one Overpass ring may take before the press gives up on it.
   *
   * The public service sometimes accepts a connection and then never answers:
   * with no deadline the Roam button stayed disabled for as long as the request
   * hung (bench 2026-11-24 — 120 s at a corner, and no sentence, so the press
   * read as dead). Overpass's own query asks for a 10 s answer.
   *
   * TWENTY seconds, raised from fifteen on 2026-11-30: the mirror that answers
   * at all takes 12.3-14.6 s for this page's full query (ways, street props and
   * places in four reads), so a shorter deadline cut it off before its answer —
   * every press then read `did not answer` while the service was serving it.
   */
  timeoutMs: 20_000,
  /**
   * How long to wait before asking a service that answered "at capacity" once
   * more. Overpass publishes that answer as a 502 with its own body and asks
   * clients to back off; a second attempt a moment later is the same request, so
   * the retry waits long enough to be a different moment and not long enough to
   * make a press feel broken.
   */
  busyRetryMs: 6_000,
  /**
   * How long a MIRROR may take: the same twenty seconds the primary gets.
   *
   * It was 9 s while the hosts were asked IN TURN, where a short mirror
   * deadline kept a dead endpoint from adding to the press. They are asked in
   * PARALLEL now, so the press costs the longest deadline rather than the sum —
   * and a mirror that needs 12-15 s (maps.mail.ru, measured 2026-11-30) was
   * being killed at 9 s, which is why a press read "did not answer" beside a
   * host that was answering.
   */
  mirrorTimeoutMs: 20_000,
  /**
   * How many streets one box keeps, so a corner still drives when the map
   * service is down. One per block, newest first.
   */
  savedMax: 6,
  /**
   * How long a stored street is REUSED instead of re-read.
   *
   * A roam is a query to a public service, and a real one costs 60-140 s
   * (bench 2026-11-24), so a press at a corner this box has already read drove
   * it again from scratch every time — and a Playwright context, which starts
   * with empty localStorage, paid that on every test. What OpenStreetMap said
   * about a block does not change between two visits, so a stored street is
   * used as the route until it ages out; "Read this street again" is the press
   * that asks anyway. A week is long enough to make a corner a shortcut and
   * short enough that a rebuilt junction is not wrong for a season.
   */
  savedTtlMs: 7 * 24 * 60 * 60 * 1000,
  /**
   * A stored street older than this is re-read in the BACKGROUND while it
   * drives, so a press stays instant and the map is still asked once a day —
   * a rebuilt junction should not wait a week to be noticed, and a person on a
   * sofa should not wait 60-140 s for it either.
   */
  refreshAfterMs: 24 * 60 * 60 * 1000,
  /**
   * A press that found nothing asks again BY ITSELF after this long, because a
   * service that is at capacity drains in minutes and nobody is watching the
   * button. Each further attempt waits a multiple of it, and the count is
   * capped so a dead service is not hammered.
   */
  autoRetryMs: 45_000,
  /** Attempts one press may come back on its own. */
  autoRetryAttempts: 2,
  /** A continuation turning more than this is not the road carrying on. */
  maxTurnDeg: 100,
  maxMetres: 3000,
  /**
   * A stretch worth driving. A dual carriageway is split into a way per block,
   * so the nearest way at an intersection is often a 40 m stub — the nearest
   * road that is at least this long wins instead, and a short stub is used only
   * when nothing nearby is longer.
   */
  minArmM: 250,
  /** Two ways are one road when their nodes are this close together. */
  joinM: 8,
  /** Ways one roam may stitch; a block a way on a long avenue is still a walk. */
  maxWays: 12,
  /** What a continuation costs when it belongs to a DIFFERENT road. */
  otherNamePenalty: 45,
  /** The straight-line stand-in: far enough to see a neighbourhood. */
  straightMetres: 1500,
  stepM: 12,
} as const;

export const FACADE_PATTERN_ID = 'drive-building-facade';
/**
 * A second wall pattern, on the other half of the basemap's buildings.
 *
 * MapLibre's extrusion pattern is a LAYER paint property, not a feature one,
 * so one street wearing one image reads as one building repeated. Half the
 * footprints (by height parity) go to a clone layer with this warmer stone.
 */
export const FACADE_PATTERN_B_ID = 'drive-building-facade-b';
/** The clone layer that carries `FACADE_PATTERN_B_ID`. */
export const FACADE_VARIETY_LAYER_ID = 'drive-building-facade-b';

/**
 * The wall materials the page can dress the basemap's buildings in.
 *
 * A tone is a whole district's masonry, not one building's: the two facade
 * layers take the SAME tone in two shades, so a street stays varied after the
 * player has picked a material.
 */
export type FacadeTone = 'mixed' | 'concrete' | 'sandstone' | 'brick' | 'glass';

export const FACADE_TONES: readonly { key: FacadeTone; label: string }[] = [
  { key: 'mixed', label: '🏙 Mixed' },
  { key: 'concrete', label: '🪨 Concrete' },
  { key: 'sandstone', label: '🏜 Sandstone' },
  { key: 'brick', label: '🧱 Brick' },
  { key: 'glass', label: '🪟 Glass' },
];
export const STREET_SIGN_IMAGE_ID = 'drive-street-sign';
export const STREET_FURNITURE_SOURCE = 'drive-street-furniture';
/** The street trees' own canopy source: a sprite cannot show height. */
export const STREET_TREE_SOURCE = 'drive-street-trees';
/** The plate a place's name is written on, fitted to the words. */
export const SHOP_SIGN_IMAGE_ID = 'drive-shop-sign';

/**
 * What the OpenStreetMap read can put beside the road.
 *
 * Junction controls are what a driver reads; lamps, trees, benches and bus
 * stops are what makes a street a street rather than a set of footprints.
 */
export type StreetFurnitureKind =
  | 'traffic_signals'
  | 'stop'
  | 'give_way'
  | 'crossing'
  | 'street_lamp'
  | 'tree'
  | 'bench'
  | 'bus_stop'
  | 'fire_hydrant'
  | 'waste_basket'
  | 'post_box'
  | 'planter';

/** The controls a driver reads, and the only ones worth a text label. */
export const TRAFFIC_KINDS: StreetFurnitureKind[] = [
  'traffic_signals',
  'stop',
  'give_way',
  'crossing',
];

/** Every prop the page draws a sprite for. */
export const STREET_FURNITURE_KINDS: StreetFurnitureKind[] = [
  ...TRAFFIC_KINDS,
  'street_lamp',
  'tree',
  'bench',
  'bus_stop',
  'fire_hydrant',
  'waste_basket',
  'post_box',
  'planter',
];

/** What each prop is called on the map and in a label. */
export const FURNITURE_LABEL: Record<StreetFurnitureKind, string> = {
  traffic_signals: 'Traffic signal',
  stop: 'Stop',
  give_way: 'Yield',
  crossing: 'Crossing',
  street_lamp: 'Street lamp',
  tree: 'Tree',
  bench: 'Bench',
  bus_stop: 'Bus stop',
  fire_hydrant: 'Fire hydrant',
  waste_basket: 'Waste basket',
  post_box: 'Post box',
  planter: 'Planter',
};

export interface StreetFurniture {
  id: string;
  lat: number;
  lon: number;
  kind: StreetFurnitureKind;
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** Ways a car can drive; a footway within 120 m must not win the pick. */
export const DRIVABLE = new Set([
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
  'residential',
  'living_street',
  'service',
  'road',
]);

export interface RoamPoint {
  lat: number;
  lon: number;
}

/** One street of a roam, and where along the drive it starts. */
export interface RoamSegment {
  fromM: number;
  name: string | null;
  highway: string | null;
}

export interface RoamRoad {
  name: string | null;
  highway: string | null;
  /** In drive order, starting at the node nearest the point asked about. */
  points: RoamPoint[];
  distanceM: number;
  /** One entry per street the drive runs along, in drive order. */
  segments: RoamSegment[];
  /** How far the road's first point is from the point that was asked about. */
  startDistanceM: number;
  /** Junction controls around the road, read from the same Overpass answers. */
  furniture?: StreetFurniture[];
  /** The places tagged along the road, for their badges and their logos. */
  pois?: Poi[];
  /** The parks, gardens and verges around the road, with their trees. */
  green?: GreenArea[];
  /** The surface-street junctions along the drive, with the street that crosses. */
  intersections?: RoadIntersection[];
  /** The freeway exits the drive passes, in drive order. */
  exits?: FreewayExit[];
}

/**
 * The places a drive can recognise, as one alternation for the Overpass read.
 *
 * One list, so the query, `poiKind` and the emblems cannot disagree about what
 * a hospital is. It is deliberately closed: an amenity the page has no glyph
 * for is not a place worth a badge.
 */
const POI_AMENITIES =
  'hospital|clinic|doctors|pharmacy|school|kindergarten|university|college|' +
  'place_of_worship|fire_station|police|library|hotel|hostel|motel|fuel|' +
  'charging_station|restaurant|cafe|fast_food|bank|supermarket|convenience|' +
  'marketplace|parking|post_office|cinema|theatre';

/** The Overpass query for the roads around a point, as a URL's `data` value. */
/**
 * The public Overpass endpoints a roam may ask, primary first.
 *
 * One instance serves the whole world and answers `All query workers are busy`
 * with a 502 for minutes at a time, so a press that gave up on the first host
 * read a capacity refusal as "OpenStreetMap has no road here" (bench
 * 2026-11-24, and again on 2026-11-30 when every roam that day was 502). The
 * mirrors are separate services: one refusing to queue says nothing about the
 * next, so the press asks them in order and stops at the first that ANSWERS.
 */
export const OVERPASS_HOSTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  // The mirror that was really answering when the two above were not: bench
  // 2026-11-30, primary `502 at capacity` in 0.5 s, kumi and private.coffee
  // timing out after 25 s each, and this one answering the SAME query with 456
  // ways at a downtown Phoenix corner in 1.7 s. It is a full-planet Overpass,
  // which is the only kind worth asking (overpass.osm.ch answers 200 with an
  // EMPTY set outside Switzerland).
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
] as const;

/**
 * The hosts that read the query from a FORM BODY and answer nothing to a GET.
 *
 * maps.mail.ru is a full-planet Overpass behind a front end that only forwards
 * a POST: the same query in the URL's `data` parameter answers `504` in about a
 * second, while `data=<query>` posted as a form body answers the whole set
 * (bench 2026-11-30 — 236 KB, 456 ways at a downtown Phoenix corner). A host
 * is asked the way it listens, and `overpassRequest` is the one place that
 * knows which is which.
 */
export const OVERPASS_POST_HOSTS: readonly string[] = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

/** One host's URL for this query, unchanged query and all. */
export function overpassUrlAt(host: string, lat: number, lon: number): string {
  return `${host}?data=${encodeURIComponent(overpassQuery(lat, lon))}`;
}

/**
 * Every way one host is asked, in order — a URL first, a form body second.
 *
 * The query itself is identical either way (it is the same `data` value), so a
 * mirror cannot answer about a different ring than the primary. The URL form is
 * tried FIRST because it is what an Overpass endpoint documents, and a form
 * body is the fallback for a mirror whose front end has only forwarded POST
 * (bench 2026-11-30); the reverse was true on 2026-12-06, when mail.ru answered
 * the fixed query by GET three times out of three and 504'd one POST in three,
 * so the order is a coin flip and both forms are worth one try.
 */
export function overpassAttempts(
  host: string,
  lat: number,
  lon: number,
): Array<{ url: string; init?: RequestInit }> {
  const get = { url: overpassUrlAt(host, lat, lon) };
  if (!OVERPASS_POST_HOSTS.includes(host)) {
    return [get];
  }
  return [
    get,
    {
      url: host,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(overpassQuery(lat, lon))}`,
      },
    },
  ];
}

/** The first way to ask a host, for a caller that asks once. */
export function overpassRequest(
  host: string,
  lat: number,
  lon: number,
): { url: string; init?: RequestInit } {
  return overpassAttempts(host, lat, lon)[0];
}

export function overpassQuery(lat: number, lon: number): string {
  return (
    `[out:json][timeout:10];` +
    `way(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})[highway];` +
    `out tags geom;` +
    // The greens, as their OWN set so a second `out` cannot strip the ways'
    // geometry above. `leisure` and `landuse` are two vocabularies for the same
    // ground, and a park in one is a meadow in the other.
    `(way(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[leisure~"^(park|garden|playground|village_green|nature_reserve)$"];` +
    `way(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[landuse~"^(grass|meadow|village_green|recreation_ground|forest)$"];` +
    `)->.green;` +
    `.green out tags geom;` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[highway~"^(traffic_signals|stop|give_way|crossing|street_lamp|bus_stop)$"];` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})[natural=tree];` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[amenity~"^(bench|waste_basket|post_box)$"];` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[man_made=planter];` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})[emergency=fire_hydrant];` +
    // The freeway's own signage: an exit is a junction node with a number, and
    // it is what an overhead guide sign can honestly be built from.
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[highway=motorway_junction];` +
    `out body;` +
    // A named read of the PLACES around the road, kept in its own set so its
    // `center` output cannot strip the ways' geometry above.
    `nwr(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[amenity~"^(${POI_AMENITIES})$"]->.pois;` +
    // Centre for the points and relations, OUTLINE for the ways: a hospital's
    // footprint is what a wall can be painted on. `out` is a STATEMENT of its
    // own, so a type-filtered print needs its own `;` — `way.pois;out …`. The
    // `node.pois out …` form is not Overpass QL at all and answers a 400
    // (`parse error: ';' expected - 'out' found`), which rejected EVERY roam
    // on 2026-12-06 while the shell's own reads worked from the cached path.
    `.pois out tags center;` +
    `way.pois;out tags geom;`
  );
}

/**
 * Which prop a node is, or null for a node that is none of them.
 *
 * One rule for every read, so the parser and the glyphs cannot disagree about
 * what a lamp is.
 */
export function furnitureKind(
  tags: Record<string, string> | undefined,
): StreetFurnitureKind | null {
  if (!tags) {
    return null;
  }
  const highway = (tags['highway'] ?? '').trim().toLowerCase();
  if (
    highway === 'traffic_signals' ||
    highway === 'stop' ||
    highway === 'give_way' ||
    highway === 'crossing' ||
    highway === 'street_lamp' ||
    highway === 'bus_stop'
  ) {
    return highway;
  }
  if ((tags['natural'] ?? '').trim().toLowerCase() === 'tree') {
    return 'tree';
  }
  const amenity = (tags['amenity'] ?? '').trim().toLowerCase();
  if (amenity === 'bench' || amenity === 'waste_basket' || amenity === 'post_box') {
    return amenity;
  }
  if ((tags['emergency'] ?? '').trim().toLowerCase() === 'fire_hydrant') {
    return 'fire_hydrant';
  }
  if (
    (tags['man_made'] ?? '').trim().toLowerCase() === 'planter' ||
    (tags['barrier'] ?? '').trim().toLowerCase() === 'planter'
  ) {
    return 'planter';
  }
  return null;
}

/**
 * A street tree's canopy height, in metres.
 *
 * OSM's `height` tag is on the node but `furnitureKind` only keeps the KIND, so
 * the number a canopy is drawn at comes from the tree's own id: deterministic
 * (the same tree is the same size on every reload) and between 5.5 and 8.5 m,
 * which is the range a street tree actually stands at. Nothing is invented
 * about the PLACE — the point is OpenStreetMap's own node.
 */
export function treeCanopyHeight(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const unit = (hash >>> 0) / 4294967295;
  return 5.5 + unit * 3;
}

/** A canopy's radius: a street tree's crown, not a park tree's. */
export const TREE_CANOPY_RADIUS_M = 1.9;
/** Where a canopy starts above the pavement — the trunk's clear height. */
export const TREE_TRUNK_M = 2.2;

/**
 * The tagged street trees as canopies a 3D view can stand up.
 *
 * `natural=tree` is already in the prop set (a sprite at street level), but a
 * sprite is a picture of a tree: it has no height, so a row of them reads as
 * stickers on the pavement. This is the same nodes as octagonal extrusions — no
 * new query, no invented position, one polygon per tree.
 */
export function treeCanopyCollection(
  furniture: readonly StreetFurniture[],
): FeatureCollection<Polygon> {
  const metresPerDegree = 111_320;
  const features = furniture
    .filter((item) => item.kind === 'tree')
    .map((item): Feature<Polygon> => {
      // Longitude shrinks with latitude; a canopy must not be an ellipse.
      const scale = Math.max(0.2, Math.cos((item.lat * Math.PI) / 180));
      const dLat = (TREE_CANOPY_RADIUS_M / metresPerDegree) * 1;
      const dLon = TREE_CANOPY_RADIUS_M / metresPerDegree / scale;
      const ring: [number, number][] = [];
      for (let step = 0; step < 8; step += 1) {
        const angle = (step / 8) * Math.PI * 2;
        ring.push([
          item.lon + Math.cos(angle) * dLon,
          item.lat + Math.sin(angle) * dLat,
        ]);
      }
      // GeoJSON rings close on their first point.
      ring.push(ring[0]);
      const height = treeCanopyHeight(item.id);
      return {
        type: 'Feature',
        properties: {
          id: item.id,
          kind: 'tree',
          height,
          base: TREE_TRUNK_M,
          // Two greens, chosen by the same hash: a row of identical crowns is
          // the tell of a generated forest.
          color: height > 7 ? '#2f6b39' : '#3a7a3f',
        },
        geometry: { type: 'Polygon', coordinates: [ring] },
      };
    });
  return { type: 'FeatureCollection', features };
}

/** A planter's stone box and the mass of greenery it holds, in metres. */
export const PLANTER = {
  /** Half the width of the stone box. */
  boxHalfM: 0.95,
  /** Top of the stone box: low enough to step over, high enough to read. */
  wallM: 0.55,
  /** Half the width of the planting inside the box. */
  shrubHalfM: 0.74,
  /** Top of the planting above the pavement. */
  shrubTopM: 1.55,
} as const;

/** A closed four-corner ring, `halfM` either side of a point, in lon/lat. */
function squareRing(lat: number, lon: number, halfM: number): [number, number][] {
  const metresPerDegree = 111_320;
  const scale = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const dLat = halfM / metresPerDegree;
  const dLon = halfM / metresPerDegree / scale;
  const ring: [number, number][] = [
    [lon - dLon, lat - dLat],
    [lon + dLon, lat - dLat],
    [lon + dLon, lat + dLat],
    [lon - dLon, lat + dLat],
  ];
  ring.push(ring[0]);
  return ring;
}

/** A narrow closed ring for a tree trunk, so no canopy hangs in mid air. */
function trunkRing(lat: number, lon: number, radiusM: number): [number, number][] {
  const metresPerDegree = 111_320;
  const scale = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const dLat = radiusM / metresPerDegree;
  const dLon = radiusM / metresPerDegree / scale;
  const ring: [number, number][] = [];
  for (let step = 0; step < 6; step += 1) {
    const angle = (step / 6) * Math.PI * 2;
    ring.push([lon + Math.cos(angle) * dLon, lat + Math.sin(angle) * dLat]);
  }
  ring.push(ring[0]);
  return ring;
}

/**
 * Every green street body the 3D layer stands up: tree canopies on their own
 * trunks, and the tagged planters as a stone box with shrubs inside it.
 *
 * `treeCanopyCollection` keeps its one-feature-per-tree contract for the tests
 * and callers that count crowns; this is what the map draws, because a canopy
 * floating at 2.2 m with no trunk under it is not a tree at street level, and
 * a planter is a body of the same kind a fill-extrusion carries well.
 */
export function streetGreenCollection(
  furniture: readonly StreetFurniture[],
): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  for (const item of furniture) {
    if (item.kind === 'tree') {
      const canopy = treeCanopyCollection([item]).features[0];
      if (canopy) {
        features.push(canopy);
      }
      features.push({
        type: 'Feature',
        properties: {
          id: `${item.id}:trunk`,
          kind: 'trunk',
          height: TREE_TRUNK_M,
          base: 0,
          color: '#5b4630',
        },
        geometry: { type: 'Polygon', coordinates: [trunkRing(item.lat, item.lon, 0.22)] },
      });
    } else if (item.kind === 'planter') {
      // The planting's tone is hashed from the node's own id, so the same
      // planter is the same green on every reload.
      let sum = 0;
      for (let index = 0; index < item.id.length; index += 1) {
        sum += item.id.charCodeAt(index);
      }
      const greens = ['#3f7a45', '#4a8a4f', '#356b3c'];
      features.push({
        type: 'Feature',
        properties: {
          id: `${item.id}:box`,
          kind: 'planter',
          height: PLANTER.wallM,
          base: 0,
          color: '#8f8b82',
        },
        geometry: {
          type: 'Polygon',
          coordinates: [squareRing(item.lat, item.lon, PLANTER.boxHalfM)],
        },
      });
      features.push({
        type: 'Feature',
        properties: {
          id: `${item.id}:shrub`,
          kind: 'planter',
          height: PLANTER.shrubTopM,
          base: PLANTER.wallM,
          color: greens[sum % greens.length],
        },
        geometry: {
          type: 'Polygon',
          coordinates: [squareRing(item.lat, item.lon, PLANTER.shrubHalfM)],
        },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

/**
 * The free-for-all arena's own scenery: hay bales, barrels, cones and the odd
 * floodlight pylon down both kerbs of the room's route.
 *
 * This is PAGE-GENERATED game furniture, not OpenStreetMap data, and the page
 * says so: nothing here claims a surveyed position. What it does promise is
 * that it is not in the road — every prop's centre sits `ARENA.offsetM` off the
 * centre line, so even a 2.4 m bale's inner edge clears a carriageway — and
 * that it is deterministic, because the kind and colour come from the station's
 * own index, so the same route draws the same props on every reload.
 *
 * Kept pure so the placement can be pinned without WebGL, like every other
 * collection in this file.
 */
export const ARENA = {
  /** One station of props every 32 m, down both kerbs. */
  spacingM: 32,
  /** How far off the centre line a prop's own centre sits. */
  offsetM: 7.5,
  /** A route that circles the county must not become a forest of props. */
  maxProps: 140,
  /** How close a paintball's FLIGHT must pass a prop to knock it over. */
  paintKnockM: 1.8,
  /** How close a landing puddle has to be to a prop to knock it over. */
  paintDropM: 2.4,
  /** A knocked prop is drawn this much shorter — an extrusion cannot tilt. */
  fallenHeight: 0.3,
  /** …and this much wider, the way a toppled bale spreads across the kerb. */
  fallenSpread: 1.35,
} as const;

interface ArenaKind {
  kind: string;
  /** Along the road, across it, then how tall, in metres. */
  lengthM: number;
  widthM: number;
  heightM: number;
  colors: readonly string[];
  /** A pylon is bolted down; a bale, a barrel and a cone can be knocked over. */
  knockable: boolean;
}

/**
 * Five shapes, cycling so a drive passes a mix rather than a wall of bales.
 *
 * A pylon is one station in five and stands nine metres, which is what makes a
 * street read as a course rather than a farm: bales and barrels line it, and
 * every so often a floodlight marks a section.
 */
const ARENA_KINDS: readonly ArenaKind[] = [
  { kind: 'bale', lengthM: 2.4, widthM: 1.2, heightM: 1.25, colors: ['#c99b4a', '#b98a3c'], knockable: true },
  { kind: 'barrel', lengthM: 0.95, widthM: 0.95, heightM: 1.1, colors: ['#c2410c', '#1d4ed8'], knockable: true },
  { kind: 'cone', lengthM: 0.5, widthM: 0.5, heightM: 0.72, colors: ['#ea580c', '#f97316'], knockable: true },
  { kind: 'bale', lengthM: 2.4, widthM: 1.2, heightM: 1.25, colors: ['#b98a3c', '#c99b4a'], knockable: true },
  { kind: 'pylon', lengthM: 0.8, widthM: 0.8, heightM: 9, colors: ['#334155', '#3f4c5f'], knockable: false },
];

/**
 * A prop's footprint, lying ALONG the road rather than axis-aligned.
 *
 * A bale dropped in map coordinates would sit corner-on to a street running
 * north-east; this walks out half its length along the bearing and half its
 * width across it, so the shape follows the kerb it is on.
 */
function arenaFootprint(
  lat: number,
  lon: number,
  headingDeg: number,
  lengthM: number,
  widthM: number,
): Polygon {
  const across = headingDeg + 90;
  const ring: [number, number][] = [];
  for (const [along, side] of [
    [lengthM / 2, widthM / 2],
    [lengthM / 2, -widthM / 2],
    [-lengthM / 2, -widthM / 2],
    [-lengthM / 2, widthM / 2],
  ] as const) {
    const middle = offsetPoint(lat, lon, along, headingDeg);
    const corner = offsetPoint(middle.lat, middle.lon, side, across);
    ring.push([corner.lon, corner.lat]);
  }
  ring.push(ring[0]);
  return { type: 'Polygon', coordinates: [ring] };
}

/**
 * The arena props for one room route, both kerbs, capped.
 *
 * A route shorter than two points has no kerb to line, and an unplaceable point
 * is skipped rather than guessed at. The props are placed by distance along the
 * polyline, not by picture, so a route whose points are unevenly spaced still
 * gets an even line.
 */
export function arenaSceneryCollection(
  route: readonly { lat: number; lon: number }[],
  fallenIds: ReadonlySet<string> = new Set<string>(),
): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  if (route.length < 2) {
    return { type: 'FeatureCollection', features };
  }
  let walked = 0;
  let nextAt = ARENA.spacingM;
  let station = 0;
  for (let index = 0; index < route.length - 1 && features.length < ARENA.maxProps; index += 1) {
    const from = route[index];
    const to = route[index + 1];
    if (!from || !to) {
      continue;
    }
    if (![from.lat, from.lon, to.lat, to.lon].every((value) => Number.isFinite(value))) {
      continue;
    }
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 1)) {
      continue;
    }
    const bearing = bearingBetween(from.lat, from.lon, to.lat, to.lon);
    while (nextAt <= walked + span && features.length < ARENA.maxProps) {
      const centre = offsetPoint(from.lat, from.lon, nextAt - walked, bearing);
      station += 1;
      for (const side of [-1, 1] as const) {
        if (features.length >= ARENA.maxProps) {
          break;
        }
        const shape = ARENA_KINDS[(station + (side > 0 ? 2 : 0)) % ARENA_KINDS.length];
        const spot = offsetPoint(centre.lat, centre.lon, side * ARENA.offsetM, bearing + 90);
        const id = `arena-${station}-${side > 0 ? 'e' : 'w'}`;
        // A fill-extrusion cannot TILT, so a knocked prop is drawn as what a
        // fallen one looks like from above: flattened and spread, still on its
        // own piece of kerb. The id is the identity, so the same id coming back
        // in `fallenIds` is the same prop still lying there.
        const fallen = shape.knockable && fallenIds.has(id);
        features.push({
          type: 'Feature',
          properties: {
            id,
            kind: shape.kind,
            height: fallen ? shape.heightM * ARENA.fallenHeight : shape.heightM,
            base: 0,
            knockable: shape.knockable ? 1 : 0,
            fallen: fallen ? 1 : 0,
            color: shape.colors[station % shape.colors.length],
          },
          geometry: arenaFootprint(
            spot.lat,
            spot.lon,
            bearing,
            shape.lengthM,
            fallen ? shape.widthM * ARENA.fallenSpread : shape.widthM,
          ),
        });
      }
      nextAt += ARENA.spacingM;
    }
    walked += span;
  }
  return { type: 'FeatureCollection', features };
}

/**
 * The road's surface, as paint: black asphalt, pale concrete for a freeway.
 *
 * A drive is a street seen from a car, so the two things a person reads first
 * are what the carriageway is made of and where the pavement starts. Neither is
 * a map query: OpenStreetMap says a way IS a `motorway` or a `residential`
 * street, and the surface is the convention that class carries (the basemap
 * paints every one of them the same grey, which reads as neither). `roadKindOf`
 * is the whole rule, and `roadSurfaceColorExpression` is the SAME rule as a
 * MapLibre expression, so one mixed layer (`road_trunk_primary` carries trunk
 * and primary ways together) is still painted per feature.
 *
 * `image` is the grain tile that kind is textured with: an opaque 32x32 noise
 * of the kind's own colour, because `line-pattern` REPLACES a line's colour
 * rather than tinting it. A casing keeps a colour and takes no pattern.
 */
export type RoadKind = 'asphalt' | 'concrete' | 'rail';

export const ROAD_SURFACE = {
  asphalt: { color: '#26282b', casing: '#141517', image: 'drive-road-grain-asphalt' },
  concrete: { color: '#d8d5cd', casing: '#b3b0a7', image: 'drive-road-grain-concrete' },
  rail: { color: '#8b8d90', casing: '#6f7174', image: null },
} as const;

/** Motorways and trunk roads are poured concrete; every other way is asphalt. */
const CONCRETE_CLASSES = ['motorway', 'motorway_link', 'trunk', 'trunk_link'] as const;
const RAIL_CLASSES = ['rail', 'transit', 'tram', 'light_rail', 'subway'] as const;

export function roadKindOf(roadClass: unknown): RoadKind {
  const value = typeof roadClass === 'string' ? roadClass : '';
  if ((CONCRETE_CLASSES as readonly string[]).includes(value)) {
    return 'concrete';
  }
  if ((RAIL_CLASSES as readonly string[]).includes(value)) {
    return 'rail';
  }
  return 'asphalt';
}

/** The same rule as a data-driven colour, for a layer carrying several classes. */
export function roadSurfaceColorExpression(casing = false): ExpressionSpecification {
  return [
    'match',
    ['get', 'class'],
    [...CONCRETE_CLASSES],
    casing ? ROAD_SURFACE.concrete.casing : ROAD_SURFACE.concrete.color,
    [...RAIL_CLASSES],
    casing ? ROAD_SURFACE.rail.casing : ROAD_SURFACE.rail.color,
    casing ? ROAD_SURFACE.asphalt.casing : ROAD_SURFACE.asphalt.color,
  ] as unknown as ExpressionSpecification;
}

/**
 * A tile of the surface itself: aggregate in a carriageway, not a pattern on it.
 *
 * Deterministic on purpose (a linear-congruential hash, never `Math.random`) so
 * the same street has the same grain on every reload, and opaque so a line
 * painted with it is a road rather than a translucent wash.
 */
export function roadGrainImage(kind: 'asphalt' | 'concrete', hour: TimeOfDay = 'day'): RgbaImage {
  const concrete = kind === 'concrete';
  const size = 128;
  const data = new Uint8ClampedArray(size * size * 4);
  const tint = hour === 'night' ? [0.42, 0.5, 0.66] : hour === 'dusk' ? [1, 0.84, 0.73] : [1, 1, 1];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const grit = groundHash(352, x, y);
      const patch = groundNoise(x, y, 5, 23, size);
      const aggregate = groundNoise(x, y, 29, 91, size);
      const chips = grit > 0.96 ? 22 : grit < 0.04 ? -14 : 0;
      const wear = (patch - 0.5) * 13 + (aggregate - 0.5) * 11 + (grit - 0.5) * 19 + chips;
      const value = concrete ? 176 + wear * 0.7 : 61 + wear;
      const at = (y * size + x) * 4;
      data[at] = value * tint[0];
      data[at + 1] = (value + (concrete ? -3 : 2)) * tint[1];
      data[at + 2] = (value + (concrete ? -8 : 5)) * tint[2];
      data[at + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

// ---------------------------------------------------------------------------
// Ground cover: a meadow's blades, and water that moves like water
// ---------------------------------------------------------------------------

/**
 * A tile of the ground itself, for the two surfaces a drive passes most.
 *
 * Both are PROCEDURAL for the same reason the road's grain is: the basemap
 * paints a park as one flat green and a river as one flat blue, which at street
 * level reads as a DIAGRAM of a park. A texture is the whole difference, and a
 * texture generated here needs no download and cannot 404.
 *
 * `grass` is OPAQUE — it is the meadow, so it replaces a park's own colour.
 * `tufts` is TRANSPARENT — it is blades laid over a green the page still tints
 * per kind (see `GREEN_COLOR`), because `fill-pattern` REPLACES a fill's colour
 * and a park, a garden and a verge are not the same green.
 *
 * Water is eight PHASES of one ripple field, because a still image is a puddle:
 * the page cycles the ids (see `WATER_PATTERN_MS`). Every wave number is an
 * integer, so each phase tiles across its own edge with no seam.
 */
export const GROUND_TEXTURE = {
  grass: 'drive-grass-field',
  tufts: 'drive-grass-tufts',
  sand: 'drive-sand-field',
  scrub: 'drive-scrub-field',
  water: [
    'drive-water-0',
    'drive-water-1',
    'drive-water-2',
    'drive-water-3',
    'drive-water-4',
    'drive-water-5',
    'drive-water-6',
    'drive-water-7',
  ] as const,
} as const;

/**
 * How long one ripple phase is held: water, not a stroboscope.
 *
 * Eight frames and a shorter hold, because four frames at a quarter of a wave
 * each was a jump cut: a ripple has to move by a fraction of its own length
 * between frames for the eye to read it as travelling, and the heaviest train
 * here moves one eighth of a wave per frame. The whole field cycles in about
 * three seconds.
 */
export const WATER_PATTERN_MS = 380;

/**
 * The shoreline: where the water meets the bank.
 *
 * A fill pattern stops dead at the polygon edge, which is what a lake looks
 * like in a diagram and never in a photograph — a bank is the one place water
 * is always brightest, because the ripple breaks against it and the shallow
 * ground shows through. Three `line` layers on the water source-layer draw the
 * SAME outline the fill is clipped to: a wide, soft wash, a breaker band that
 * only shows at the top of the breath, and the narrow foam line. They are
 * named here because the page and `applyTimeOfDay` both have to find them, and
 * the palette is per hour like every other ground tile.
 *
 * The widths are a SCREEN distance, like every fill pattern in this style, so
 * they are interposed by zoom rather than by metre: a bank seen across a lake
 * has to be a few pixels wide or it is not there at all. `shoreLineLayers`
 * builds the pair, which is also what lets the paint be pinned without WebGL.
 */
export const SHORE = {
  washLayer: 'drive-shore-wash',
  breakerLayer: 'drive-shore-breaker',
  foamLayer: 'drive-shore-foam',
  source: 'openmaptiles',
  sourceLayer: 'water',
  washDay: '#c7e4ec',
  washNight: '#203d4b',
  breakerDay: '#d8ecf2',
  breakerNight: '#557a8c',
  foamDay: '#eef7f8',
  foamNight: '#6d93a4',
} as const;

/**
 * Where the ripple is in its cycle, 0..1, wrapping at any phase.
 *
 * One breath per eight-phase cycle: the shoreline is the water's own edge, so
 * it has to move with the swell instead of being a border drawn once.
 */
function shoreBeat(phase: number): number {
  const count = GROUND_TEXTURE.water.length;
  const wrapped = ((phase % count) + count) % count;
  return 0.5 + 0.5 * Math.sin((wrapped / count) * Math.PI * 2);
}

/**
 * How hard the foam is breaking on a given phase, 0..1.
 *
 * The peak is deliberately high enough to read across a lake: a 2 px line at
 * 40 % over dark water disappears at a hundred metres, which is exactly where
 * a shoreline is most often seen. Night is quieter as well as darker — foam on
 * a night canal is grey, and a bright rim would read as a lit kerb.
 */
export function shoreFoamOpacity(phase: number, night = false): number {
  const beat = shoreBeat(phase);
  return night ? 0.24 + beat * 0.16 : 0.34 + beat * 0.22;
}

/**
 * How much of the wash is showing on a given phase, 0..1.
 *
 * The counter-beat to the foam: as a crest breaks, the pale band behind it
 * recedes, so the shoreline is one moving edge rather than two fixed lines.
 * That is also what keeps the widened bank from reading as a painted outline.
 */
export function shoreWashOpacity(phase: number, night = false): number {
  const beat = shoreBeat(phase);
  return night ? 0.19 - beat * 0.07 : 0.27 - beat * 0.09;
}

/**
 * How much of a SECOND breaker is showing, 0..1.
 *
 * A breaking wave is an EVENT, not a steady rim: this is zero for most of the
 * cycle and only rises over the top quarter of the breath, so the bank gets a
 * second, softer band on the phases where the foam is at its peak. One more
 * line at a different width is enough — the shape a wave leaves on a bank is a
 * band behind the band, not a second kind of foam.
 */
export function shoreBreakerStrength(phase: number): number {
  return Math.max(0, shoreBeat(phase) - 0.75) / 0.25;
}

/** How much of the breaker is showing: strength by day, quieter at night. */
export function shoreBreakerOpacity(phase: number, night = false): number {
  return shoreBreakerStrength(phase) * (night ? 0.12 : 0.18);
}

/**
 * The breaker's line width for a phase, as the zoom expression the map wants.
 *
 * A breaking wave SPREADS as it brightens, so this is the same three zoom
 * stops stretched by up to 30 % at the peak. It stays an expression rather
 * than a number, so the bank still widens with zoom; `startWater` swaps it
 * with the phase the same way it swaps the opacity.
 */
export function shoreBreakerWidth(phase: number): ExpressionSpecification {
  const stretch = 1 + 0.3 * shoreBreakerStrength(phase);
  const stop = (width: number): number => Math.round(width * stretch * 10) / 10;
  return ['interpolate', ['linear'], ['zoom'], 13, stop(4.5), 16, stop(3.5), 19, stop(6)];
}

/**
 * The three layers that draw a bank, for one hour and one ripple phase.
 *
 * Pure, so the paint can be pinned without a map: the foam is the narrow line,
 * the wash the wide blurred one under it, and both are on the `water`
 * source-layer so they follow the same rings the fill is clipped to. A line
 * layer on polygon geometry strokes EVERY ring — MapLibre's line bucket loops
 * over the feature's rings — so a lake's islands get the same foam as the bank
 * around them: an island is an interior ring (a hole) when the tile keeps it
 * that way, and otherwise the outer ring of the water wrapped around it. That
 * is why this needs no second set of geometry, and why none of the three may
 * carry a `filter`.
 */
export function shoreLineLayers(night: boolean, phase: number): LayerSpecification[] {
  return [
    {
      id: SHORE.washLayer,
      type: 'line',
      source: SHORE.source,
      'source-layer': SHORE.sourceLayer,
      minzoom: 13,
      paint: {
        'line-color': night ? SHORE.washNight : SHORE.washDay,
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 7, 16, 5, 19, 11],
        'line-opacity': shoreWashOpacity(phase, night),
        'line-blur': 3,
      },
    },
    {
      id: SHORE.breakerLayer,
      type: 'line',
      source: SHORE.source,
      'source-layer': SHORE.sourceLayer,
      minzoom: 13,
      paint: {
        'line-color': night ? SHORE.breakerNight : SHORE.breakerDay,
        'line-width': shoreBreakerWidth(phase),
        'line-opacity': shoreBreakerOpacity(phase, night),
        'line-blur': 1.2,
      },
    },
    {
      id: SHORE.foamLayer,
      type: 'line',
      source: SHORE.source,
      'source-layer': SHORE.sourceLayer,
      minzoom: 13,
      paint: {
        'line-color': night ? SHORE.foamNight : SHORE.foamDay,
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 2.4, 16, 2, 19, 3.2],
        'line-opacity': shoreFoamOpacity(phase, night),
        'line-blur': 0.5,
      },
    },
  ];
}

export type GroundRgb = readonly [number, number, number];

/** A deterministic hash in 0..1 — never `Math.random`, so a street never changes. */
export function groundHash(seed: number, x: number, y: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function groundClamp(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Two colours, `t` of the way from the first to the second. */
export function groundBlend(from: GroundRgb, to: GroundRgb, t: number): GroundRgb {
  const mix = groundClamp(t);
  return [
    from[0] + (to[0] - from[0]) * mix,
    from[1] + (to[1] - from[1]) * mix,
    from[2] + (to[2] - from[2]) * mix,
  ];
}

/**
 * Smoothly interpolated value noise on a lattice that WRAPS.
 *
 * The wrap is the point: a lattice of `cells` nodes over a tile that wrapped
 * at the tile edge instead of at `cells` would leave a visible line down every
 * tile edge, and a park is hundreds of tiles wide. Every caller passes a
 * divisor of the tile, so the pattern is seamless in both directions. `span`
 * is the tile's width: 64 everywhere but the world sea, whose tile is larger.
 */
export function groundNoise(x: number, y: number, cells: number, seed: number, span = 64): number {
  const scale = cells / span;
  const sx = x * scale;
  const sy = y * scale;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const tx = sx - x0;
  const ty = sy - y0;
  const ease = (t: number): number => t * t * (3 - 2 * t);
  const wrap = (n: number): number => ((n % cells) + cells) % cells;
  const at = (i: number, j: number): number => groundHash(seed, wrap(i), wrap(j));
  const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * ease(tx);
  const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * ease(tx);
  return top + (bottom - top) * ease(ty);
}

/**
 * A meadow: shaded roots, sun-bleached tips, and blades that stand up.
 *
 * Three noise scales do the work a photograph's detail would — coarse patches
 * of wear, a medium mottling, a fine tooth — and the short vertical dashes are
 * what stop the result reading as coloured static. Opaque, because this IS the
 * ground under a park rather than a wash over one.
 */
export function grassFieldImage(night = false): RgbaImage {
  const width = 64;
  const height = 64;
  const data = new Uint8ClampedArray(width * height * 4);
  const shade: GroundRgb = night ? [18, 32, 21] : [36, 64, 29];
  const base: GroundRgb = night ? [28, 46, 29] : [57, 93, 41];
  const sun: GroundRgb = night ? [42, 62, 39] : [99, 133, 58];
  const tip: GroundRgb = night ? [60, 84, 51] : [148, 170, 86];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const patch =
        0.58 * groundNoise(x, y, 4, 11) +
        0.3 * groundNoise(x, y, 8, 23) +
        0.12 * groundNoise(x, y, 16, 37);
      let colour = groundBlend(shade, base, (patch - 0.3) / 0.35);
      if (patch > 0.62) {
        colour = groundBlend(colour, sun, ((patch - 0.62) / 0.3) * 0.85);
      }
      // A blade is a three-pixel streak, not a dot: a meadow has a grain.
      const blade = groundHash(53, x, Math.floor(y / 3));
      if (blade > 0.9) {
        colour = groundBlend(colour, tip, ((blade - 0.9) / 0.1) * 0.7);
      }
      const at = (y * width + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * Blades on a transparent tile, for a green the page paints itself.
 *
 * `fill-pattern` REPLACES a fill's colour, so an opaque tile over an Overpass
 * park would throw away the kind's tint (`GREEN_COLOR`). Transparent pixels are
 * exactly what a pattern needs to behave like a texture OVER a colour.
 */
export function grassTuftImage(night = false): RgbaImage {
  const width = 32;
  const height = 32;
  const data = new Uint8ClampedArray(width * height * 4);
  const tones: GroundRgb[] = night
    ? [
        [32, 54, 34],
        [44, 68, 42],
        [56, 82, 48],
      ]
    : [
        [72, 110, 47],
        [95, 135, 57],
        [126, 158, 71],
      ];
  for (let blade = 0; blade < 16; blade += 1) {
    const baseX = 1 + Math.floor(groundHash(71 + blade, blade, 3) * 30);
    const tall = 9 + Math.floor(groundHash(89 + blade, blade, 7) * 15);
    const lean = (groundHash(97 + blade, blade, 11) - 0.5) * 7;
    const tone = tones[blade % tones.length] as GroundRgb;
    const bottom = 6 + Math.floor(groundHash(101 + blade, blade, 13) * 22);
    for (let step = 0; step < tall; step += 1) {
      const along = tall > 1 ? step / (tall - 1) : 1;
      // The tip leans further than the root, which is what a blade does.
      const x = Math.round(baseX + lean * along * along);
      const y = Math.round(bottom - step);
      if (x < 0 || x >= width || y < 0 || y >= height) {
        continue;
      }
      // A blade thins and fades towards its tip.
      const alpha = Math.round(255 * (1 - 0.55 * along));
      const at = (y * width + x) * 4;
      data[at] = tone[0];
      data[at + 1] = tone[1];
      data[at + 2] = tone[2];
      data[at + 3] = Math.max(data[at + 3] ?? 0, alpha);
      if (along < 0.34 && x + 1 < width) {
        const wide = at + 4;
        data[wide] = tone[0];
        data[wide + 1] = tone[1];
        data[wide + 2] = tone[2];
        data[wide + 3] = Math.max(data[wide + 3] ?? 0, Math.round(alpha * 0.75));
      }
    }
  }
  return { width, height, data };
}

/**
 * A beach: pale, dry, and rippled by the wind rather than mown.
 *
 * Opaque like the meadow, because a beach replaces the basemap's flat cream.
 * The grain is two scales of noise and the specks are shell and gravel — what
 * separates sand from a cream-coloured floor is that it never sits still.
 */
export function sandFieldImage(night = false): RgbaImage {
  const width = 64;
  const height = 64;
  const data = new Uint8ClampedArray(width * height * 4);
  const shade: GroundRgb = night ? [46, 42, 34] : [168, 152, 116];
  const base: GroundRgb = night ? [66, 61, 49] : [206, 190, 150];
  const sun: GroundRgb = night ? [88, 82, 66] : [238, 228, 194];
  const grit: GroundRgb = night ? [34, 31, 26] : [138, 124, 96];
  const TAU = Math.PI * 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const patch = 0.62 * groundNoise(x, y, 8, 61) + 0.38 * groundNoise(x, y, 32, 67);
      let colour = groundBlend(shade, base, (patch - 0.25) / 0.5);
      // Wind ripples: integer wave numbers, so the tile still meets itself.
      const ripple = Math.sin(((2 * x + y) / width) * TAU) * 0.5 + 0.5;
      colour = groundBlend(colour, sun, ripple * 0.22);
      const speck = groundHash(41, x, y);
      if (speck > 0.96) {
        colour = groundBlend(colour, grit, ((speck - 0.96) / 0.04) * 0.55);
      }
      const at = (y * width + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * Scrubland: dry ground with shrubs standing on it, not a lawn.
 *
 * The basemap files scrub, heath and shrubbery under `landcover` class grass
 * (measured in the tiles: `grass/scrub`, `grass/heath`, `grass/shrubbery`), so
 * without a texture of its own a heath and a mown verge are the same green.
 * Bush clumps at one noise scale, bleached dry patches at another, and a few
 * darker stems are the whole difference.
 */
export function scrubFieldImage(night = false): RgbaImage {
  const width = 64;
  const height = 64;
  const data = new Uint8ClampedArray(width * height * 4);
  const soil: GroundRgb = night ? [32, 32, 22] : [104, 98, 60];
  const dry: GroundRgb = night ? [46, 46, 30] : [148, 138, 86];
  const bush: GroundRgb = night ? [24, 38, 24] : [66, 84, 46];
  const stem: GroundRgb = night ? [16, 22, 14] : [58, 54, 30];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const ground = 0.65 * groundNoise(x, y, 4, 131) + 0.35 * groundNoise(x, y, 16, 137);
      let colour = groundBlend(soil, dry, (ground - 0.3) / 0.45);
      // A bush is a rounded clump of the coarser noise, dark under its leaves.
      const clump = groundNoise(x, y, 8, 149);
      if (clump > 0.58) {
        colour = groundBlend(colour, bush, ((clump - 0.58) / 0.42) * 0.85);
      }
      const twig = groundHash(157, x, Math.floor(y / 2));
      if (twig > 0.965) {
        colour = groundBlend(colour, stem, ((twig - 0.965) / 0.035) * 0.6);
      }
      const at = (y * width + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * How much of the daylight palette a given hour leaves on the ground.
 *
 * A multiplier rather than a second set of tiles: the builders already carry a
 * NIGHT palette (`grassFieldImage(true)`), and dusk had none — which is exactly
 * the hour that went wrong. MEASURED on the bench: a Tiergarten meadow at dusk
 * was pixel-identical to the same frame at midday (163,699 grass px and a
 * luminance sd of 14.11 on both), because both drew the day tiles while the sun,
 * the sky and the water had all moved to dusk.
 */
export interface GroundLight {
  /** Channel multipliers; 1 is unchanged, and the result is clamped to 0-255. */
  red: number;
  green: number;
  blue: number;
}

/** Daylight — and the night, whose palette the tiles already carry. */
export const DEFAULT_GROUND_LIGHT: GroundLight = { red: 1, green: 1, blue: 1 };

/**
 * The ground's tint for an hour.
 *
 * Dusk is a low sun of `#ffb27a` at 0.62 of the day's intensity, so the ground
 * is dimmer and the BLUE channel is what the hour takes away first — a meadow
 * keeps most of its red and loses half its blue, which is what makes a lawn at
 * sunset read warm rather than merely dark.
 *
 * Night answers the identity ON PURPOSE: `grassFieldImage(true)` is already a
 * night palette, and toning it again would double-darken a scene that is
 * measured. Day is the identity for the opposite reason: there is nothing to
 * change.
 */
export function groundLight(kind: TimeOfDay): GroundLight {
  if (kind === 'dusk') {
    return { red: 0.92, green: 0.72, blue: 0.56 };
  }
  return DEFAULT_GROUND_LIGHT;
}

/**
 * The colour of the ground under a city block — the basemap's cream, toned.
 *
 * OpenFreeMap's `liberty` paints the style's `background` as `#f8f4f0`, which is
 * the colour of a blank page: at the chase camera's height every metre the page
 * does not pave itself is a white void, and a sunny noon washes what is left out
 * completely (measured in a headed 1600x1000 session on 2026-12-13, where the
 * whole block either side of North Central Avenue read as paper). A block's
 * ground is concrete, asphalt and the shadow between them, so the base is a warm
 * grey that the meadows and the water are painted over — and it follows the hour,
 * or a night drive runs on a cream floor.
 */
export function groundBaseColor(kind: TimeOfDay): string {
  return kind === 'night' ? '#1b1f24' : kind === 'dusk' ? '#8b7f72' : '#b9b2a7';
}

/**
 * The block drawn OVER that base: a shade darker, so a city block reads as one.
 *
 * `liberty`'s `landuse_residential` is a translucent cream (`hsla(35,57%,88%,
 * 0.49)` from z12), and at the drive's zoom it covers every block: the base
 * colour underneath is invisible and the street is a wash of pale beige. Keeping
 * the layer — so the style's own block boundaries stay — and giving it a concrete
 * tone is what makes the difference between a plaza and a neighbourhood.
 */
export function groundBlockColor(kind: TimeOfDay): string {
  return kind === 'night' ? '#171b20' : kind === 'dusk' ? '#7f7468' : '#aca49a';
}

/**
 * A ground tile toned for the hour.
 *
 * Alpha is copied BYTE FOR BYTE, which is load-bearing for `grassTuftImage`: it
 * is the transparent blade tile laid over greens the page paints itself, so a
 * tint that filled its clear pixels would turn every garden into a meadow. An
 * identity light returns the image it was handed rather than a copy, so daylight
 * and night pay nothing — and `addImage`/`updateImage` still receive what the
 * builder produced, which is what the night measurement is pinned against.
 */
export function tintGroundImage(image: RgbaImage, light: GroundLight): RgbaImage {
  if (light.red === 1 && light.green === 1 && light.blue === 1) {
    return image;
  }
  const data = new Uint8ClampedArray(image.data.length);
  for (let at = 0; at < image.data.length; at += 4) {
    data[at] = (image.data[at] ?? 0) * light.red;
    data[at + 1] = (image.data[at + 1] ?? 0) * light.green;
    data[at + 2] = (image.data[at + 2] ?? 0) * light.blue;
    data[at + 3] = image.data[at + 3] ?? 255;
  }
  return { width: image.width, height: image.height, data };
}

/** Where the sun (or the moon) is, in the numbers a surface needs. */
export interface WaterSun {
  /** Compass degrees: 0 is north, 90 east. */
  azimuthDeg: number;
  /** Degrees above the horizon. */
  altitudeDeg: number;
  /** The light's own colour, so a sunset's glitter is gold and not white. */
  color?: string;
}

/** Daylight, and the answer for a caller that has no hour to hand. */
export const DEFAULT_SUN: WaterSun = {
  azimuthDeg: 210,
  altitudeDeg: 60,
  color: '#ffffff',
};

/** `#rrggbb` to three channels; anything else is `fallback`, never a throw. */
function groundColor(hex: string | undefined, fallback: GroundRgb): GroundRgb {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) {
    return fallback;
  }
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

/**
 * The sun's angle from the hour's own light, so water and shadows agree.
 *
 * MapLibre's light `position` is `[radial, azimuth, polar]`, and the polar angle
 * is measured from straight up — so the altitude is `90 - polar`. A caller that
 * has no light keeps the day's sun rather than a zeroed one, which would point
 * the glitter at the equator.
 */
export function sunFromLook(look: TimeOfDayLook): WaterSun {
  const position = look.light.position;
  if (!Array.isArray(position) || position.length < 3) {
    return DEFAULT_SUN;
  }
  const azimuth = Number(position[1]);
  const polar = Number(position[2]);
  if (!Number.isFinite(azimuth) || !Number.isFinite(polar)) {
    return DEFAULT_SUN;
  }
  return {
    azimuthDeg: azimuth,
    altitudeDeg: Math.max(3, 90 - polar),
    color: typeof look.light.color === 'string' ? look.light.color : '#ffffff',
  };
}

/**
 * One phase of a rippled water surface, as a tile that wraps.
 *
 * Five interfering wave trains at different angles give the interference a
 * surface has, and every wave number is an INTEGER so `sin(2π·k·x/64)` at
 * x = 64 equals its value at 0 — the tile meets itself exactly, and so does the
 * slope the glitter is computed from. The two lightest trains are CHOP: a
 * street-level view is a few metres of water, and swells alone leave nothing in
 * it finer than a fifth of the tile, which is what makes a flat blue read as a
 * blue floor.
 *
 * The glitter is a SPECULAR of the sun on those slopes, not noise: a facet
 * catches the light only where it faces the sun, so the angle decides WHERE the
 * sparkle sits (turn the sun and it crosses the water) and the altitude decides
 * how it reads — a high sun puts a few hard points on the ripples, a low one
 * spreads a wide glare and dims each point, which is what a sunset on a canal
 * looks like. A hash-placed speckle is the one thing this cannot be: it never
 * moved with anything.
 */
export function waterPatternImage(phase = 0, night = false, sun: WaterSun = DEFAULT_SUN): RgbaImage {
  const size = 64;
  const data = new Uint8ClampedArray(size * size * 4);
  const angle = ((phase % GROUND_TEXTURE.water.length) / GROUND_TEXTURE.water.length) * Math.PI * 2;
  const deep: GroundRgb = night ? [9, 22, 32] : [22, 56, 72];
  const mid: GroundRgb = night ? [14, 35, 48] : [34, 80, 98];
  const crest: GroundRgb = night ? [48, 78, 94] : [118, 166, 182];
  // The glare takes the LIGHT's colour: a white sun on blue water is white, and
  // a sunset's is gold, which is most of what makes a canal at dusk read.
  const foam = groundBlend(
    night ? [116, 146, 162] : [216, 234, 238],
    groundColor(sun.color, [255, 255, 255]),
    0.72,
  );
  // The sky the water is under, on the ripples turned AWAY from the sun: at
  // dusk a canal is gold on its shaded facets and not blue, because a shaded
  // facet is a mirror of the sky and not a darker piece of water.
  const sky = groundBlend(mid, foam, night ? 0.14 : 0.3);
  const TAU = Math.PI * 2;
  // [x wave number, y wave number, drift, weight], heaviest first.
  const trains: readonly (readonly [number, number, number, number])[] = [
    [2, 1, 1, 0.34],
    [1, -3, 1.4, 0.24],
    [5, -2, 1.8, 0.18],
    [-3, 4, 2.1, 0.14],
    [4, 9, 2.6, 0.1],
  ];
  const phaseAt = (x0: number, y0: number, train: readonly [number, number, number, number]): number =>
    ((train[0] * x0 + train[1] * y0) / size) * TAU + angle * train[2];
  const perPixel = TAU / size;
  // The steepest slope any facet reaches, so `facing` can be read as -1..1.
  const maxSlope = trains.reduce((total, train) => {
    return total + train[3] * Math.hypot(train[0], train[1]) * perPixel;
  }, 0);
  // The sharpest crest the field reaches, in the same units: a crest is where
  // the surface is bent tightest, so each train adds `weight·k²`.
  const maxCrest = trains.reduce((total, train) => {
    return total + train[3] * (train[0] * train[0] + train[1] * train[1]) * perPixel * perPixel;
  }, 0);
  const alt = groundClamp(sun.altitudeDeg / 90);
  // How steeply a facet must face the sun to catch it: the steepest 40 % of
  // the facets, whatever the hour. The ALTITUDE decides how bright the glare
  // is and the light's own colour what it is made of, which is what separates
  // a midday sparkle from a sunset on the same water.
  const share = 0.6;
  // FRESNEL, not a dimmer: water reflects almost everything at a grazing
  // angle, so the setting sun makes the BRIGHTEST glare of the day and a high
  // one puts a few hard points on the ripples.
  const brightness = Math.min(0.9, (night ? 0.55 : 1) * (0.55 + (1 - alt) * 0.55));
  const azimuth = (sun.azimuthDeg * Math.PI) / 180;
  // `y` grows SOUTH in a tile, so north is -y: the sun's horizontal direction.
  const sunX = Math.sin(azimuth);
  const sunY = -Math.cos(azimuth);
  // One pass for the surface, because the glitter's own scale is whatever the
  // facets of THIS wave field reach: a fixed divisor would leave a calm phase
  // with no sparkle and a steep one washed white.
  const levels = new Float32Array(size * size);
  const facings = new Float32Array(size * size);
  const crests = new Float32Array(size * size);
  let steepest = 0;
  for (let y0 = 0; y0 < size; y0 += 1) {
    for (let x0 = 0; x0 < size; x0 += 1) {
      let ripple = 0;
      let slopeX = 0;
      let slopeY = 0;
      let bend = 0;
      for (const train of trains) {
        const here = phaseAt(x0, y0, train);
        const wave = Math.sin(here);
        ripple += train[3] * wave;
        bend += train[3] * wave * (train[0] * train[0] + train[1] * train[1]) * perPixel * perPixel;
        const slope = train[3] * Math.cos(here) * perPixel;
        slopeX += slope * train[0];
        slopeY += slope * train[1];
      }
      const at = y0 * size + x0;
      levels[at] = groundClamp((ripple + 1) / 2);
      const facing = (slopeX * sunX + slopeY * sunY) / maxSlope;
      facings[at] = facing;
      // How tight a crest this pixel is on, 0 (a trough or a flat) to 1 (the
      // sharpest ridge the field can make): the negative Laplacian of the
      // surface, which is the same quantity a Jacobian foam test reads. It is
      // NOT the height — a swell one pixel tall and a hundred metres wide is
      // steep and never breaks.
      crests[at] = maxCrest > 0 ? groundClamp(bend / maxCrest) : 0;
      if (facing > steepest) {
        steepest = facing;
      }
    }
  }
  const threshold = steepest * share;
  const span = Math.max(0.0001, steepest - threshold);
  for (let y0 = 0; y0 < size; y0 += 1) {
    for (let x0 = 0; x0 < size; x0 += 1) {
      const at0 = y0 * size + x0;
      const level = levels[at0] ?? 0;
      const facing = facings[at0] ?? 0;
      const bent = crests[at0] ?? 0;
      let colour = groundBlend(deep, mid, level);
      if (level > 0.56) {
        colour = groundBlend(colour, crest, ((level - 0.56) / 0.44) * 0.9);
      }
      // The sunlit side of every ripple, before the hard points on it — and the
      // sky on the side turned away, which is a reflection, not a shadow. A
      // RIDGE is lit along its whole length (`bent`), which is what a wave
      // looks like from above: not a dot at its peak but a pale line.
      colour = groundBlend(colour, crest, groundClamp(bent) * 0.22);
      colour = groundBlend(colour, crest, groundClamp(facing) * 0.16);
      colour = groundBlend(colour, sky, groundClamp(-facing) * 0.18);
      // A WHITECAP: a crest high enough and bent tight enough to break. The
      // wrapping noise is what makes it a patch rather than a line along the
      // whole ridge, which is the one thing foam in real water never is.
      if (bent > 0.52 && level > 0.5) {
        const breaking = groundClamp((bent - 0.52) / 0.48);
        const patch = 0.35 + 0.65 * groundNoise(x0, y0, 16, 73);
        colour = groundBlend(colour, foam, breaking * patch * (night ? 0.35 : 0.5));
      }
      if (facing > threshold) {
        // A facet that catches the sun: full glare on the steepest one, and a
        // falloff over the band below it.
        const caught = Math.min(1, (facing - threshold) / span);
        const specular = Math.pow(caught, 1.6) * brightness;
        colour = groundBlend(colour, foam, Math.min(0.85, specular));
      }
      const at = at0 * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

/**
 * The whole world's sea: the same water at `WORLD_ZOOM`, where a street ripple
 * would be a shimmer of noise.
 *
 * The street tile earns its detail from five trains including one at nine wave
 * numbers, because at z16 a tile is a few metres of canal. At z1.4 the same
 * tile is thousands of kilometres across and repeats every 64 screen pixels,
 * so that detail weaves into cloth. This is the other end of the spectrum: a
 * tile four times as wide, so its repeat is four times as far apart and has
 * room for a whole swell between the repeats, with a low contrast palette and
 * no whitecaps or specular points at all — at this
 * scale a crest is a band of lighter water, not a glint. It carries the sea
 * through the far AND middle zooms, where open water is still a whole bay on
 * screen, then FADES OUT rather than vanishing on a threshold: an abrupt swap
 * would pop a whole ocean from one texture to another under the camera while
 * the page is flying in. Below `fadeFrom` the calm sea is what you see; above
 * `fadeTo` the street tile is the only water left, and `maxzoom` is the hard
 * ceiling above that. The ramp starts LATE — the calm sea is fully opaque
 * through z10, where open water is still a whole bay on screen, because a
 * 75 % calm sea over a 25 % street tile still showed the street's 64 px
 * diamonds through it. It ends before the city view begins (z13), so the calm
 * tile can never cover a street's own water.
 */
export const WORLD_WATER = {
  layer: 'drive-world-water',
  image: 'drive-water-world',
  source: 'openmaptiles',
  sourceLayer: 'water',
  fadeFrom: 10.8,
  fadeTo: 11.9,
  maxzoom: 12,
} as const;

/**
 * The calm sea's tile size, in pixels: four street tiles across.
 *
 * The street tile is 64 px and repeats every 64 screen pixels, which is what
 * wove into cloth across a bay. A 256 px tile repeats four times as far apart,
 * so the same low-contrast sea has room for wavelengths from a whole swell
 * down to a few pixels of texture without meeting itself on screen. One 256 KB
 * upload is the whole cost.
 */
export const WORLD_WATER_TILE = 256;

/**
 * One phase-less tile of the world's sea: broad, calm, and seamless.
 *
 * The mistake a bigger tile alone makes is that a field of sine bands is a
 * LATTICE: four times the period just makes four bigger diamonds, which the eye
 * finds at mid zoom more easily than the old fine weave. So the level here is
 * mostly wrapping value noise at four scales — irregular patches of light and
 * dark, with no straight bands to line up — and the swell trains that remain
 * are domain-warped by the sea's own slow currents. Nothing is left that lines
 * up with the copy next door, and every input wraps at the tile's edge.
 */
export function worldWaterImage(night = false): RgbaImage {
  const size = WORLD_WATER_TILE;
  const data = new Uint8ClampedArray(size * size * 4);
  const deep: GroundRgb = night ? [10, 26, 36] : [28, 62, 78];
  const mid: GroundRgb = night ? [16, 38, 50] : [46, 90, 108];
  const pale: GroundRgb = night ? [30, 54, 66] : [104, 146, 160];
  const TAU = Math.PI * 2;
  // [x wave number, y wave number, weight]. Lower weights than the street's,
  // because these are the texture ON the noise rather than the shape of the
  // sea; the wavelengths run from 71 px down to 16 px.
  const trains: readonly (readonly [number, number, number])[] = [
    [3, 2, 0.22],
    [4, -1, 0.2],
    [2, -5, 0.18],
    [6, 5, 0.14],
    [9, -7, 0.12],
    [13, 10, 0.08],
  ];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      // A slow current bends the swell by up to 22 px. The noise wraps, so the
      // warp is continuous across the tile edge and the sea still meets itself.
      const warpX = (groundNoise(x, y, 3, 907, size) - 0.5) * 44;
      const warpY = (groundNoise(x, y, 5, 613, size) - 0.5) * 44;
      const wx = x + warpX;
      const wy = y + warpY;
      let swell = 0;
      for (const train of trains) {
        swell += train[2] * Math.sin(((train[0] * wx + train[1] * wy) / size) * TAU);
      }
      // The sea's LEVEL is the noise: coarse patches of wind and cloud, a
      // medium mottle, and a fine grain, so there is no band to repeat. The
      // lattice sizes are NOT divisors of 64: 4, 8, 16 and 32 would each meet
      // themselves every 64 px, which made the whole 256 px tile 64-periodic
      // again — the street tile's old period, hidden in organic paint.
      const patch =
        0.34 * groundNoise(x, y, 3, 211, size) +
        0.24 * groundNoise(x, y, 5, 733, size) +
        0.16 * groundNoise(x, y, 9, 389, size) +
        0.1 * groundNoise(x, y, 17, 541, size);
      const level = groundClamp(0.42 * ((swell + 1) / 2) + 0.58 * patch);
      let colour = groundBlend(deep, mid, level);
      if (level > 0.62) {
        colour = groundBlend(colour, pale, ((level - 0.62) / 0.38) * 0.4);
      }
      const at = (y * size + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

/**
 * The globe sea as a layer: the calm tile, crossfaded out by zoom.
 *
 * `fill-opacity` is a zoom expression because the handover is a RAMP, not a
 * switch — the street tile is already painted underneath, so the ocean is one
 * image at 1 and the other at 0 with the two mixed in between. The layer stops
 * at `maxzoom`, which is above the ramp's end, so it is invisible before it is
 * gone and the street pattern is what a near wave is painted with.
 */
export function worldWaterLayer(): LayerSpecification {
  return {
    id: WORLD_WATER.layer,
    type: 'fill',
    source: WORLD_WATER.source,
    'source-layer': WORLD_WATER.sourceLayer,
    maxzoom: WORLD_WATER.maxzoom,
    paint: {
      'fill-pattern': WORLD_WATER.image,
      'fill-opacity': [
        'interpolate',
        ['linear'],
        ['zoom'],
        WORLD_WATER.fadeFrom,
        1,
        WORLD_WATER.fadeTo,
        0,
      ],
    },
  };
}

/**
 * How close a paintball's own flight came to a prop, in metres at the kerb.
 *
 * The room never hears about a bale, so whether a ball knocked one over is the
 * PAGE's own scenery rule — kept pure here so it is pinned without a WebGL
 * scene. A hop is a straight segment between two snapshots and a landing is a
 * segment of zero length, so one test answers both: the distance from the prop
 * to the nearest point of the ball's path.
 */
export function ballPassesProp(
  prev: { lat: number; lon: number },
  next: { lat: number; lon: number },
  prop: { lat: number; lon: number },
  radius: number = ARENA.paintKnockM,
): boolean {
  if (!Number.isFinite(radius) || radius < 0) {
    return false;
  }
  if (![prev.lat, prev.lon, next.lat, next.lon, prop.lat, prop.lon].every(Number.isFinite)) {
    return false;
  }
  const scale = 111_320 * Math.cos((prop.lat * Math.PI) / 180);
  const toMetres = (point: { lat: number; lon: number }): [number, number] => [
    (point.lon - prop.lon) * scale,
    (point.lat - prop.lat) * 111_320,
  ];
  const [ax, ay] = toMetres(prev);
  const [bx, by] = toMetres(next);
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  // The nearest point on the segment to the prop at the origin.
  const along = lengthSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq)) : 0;
  const nearX = ax + dx * along;
  const nearY = ay + dy * along;
  return Math.hypot(nearX, nearY) <= radius;
}

/**
 * The pavement beside the driven road, raised off it.
 *
 * PAGE-GENERATED, like the arena props: a Mapillary sequence is a series of
 * pictures, not a kerb line, so these strips are a pavement laid `innerM` off
 * the centre of the carriageway — an approximation this page owns rather than a
 * surveyed footway. It is raised `heightM` because a kerb you can see is the
 * whole reason a street reads at street level, and it is MITRED at a junction
 * (`mitredBand`) so two strips meet on the corner's bisector — an overlap, which
 * is what this had, is a pavement laid across the building on the inside.
 */
export const SIDEWALK = {
  /** The pavement's inner edge, off the centre line — clear of a lane. */
  innerM: 4.6,
  widthM: 1.7,
  /** Above the carriageway: a kerb, not a wall. */
  heightM: 0.18,
  color: '#a9a6a0',
  maxStrips: 1200,
} as const;

/**
 * How far a corner's miter may reach, in multiples of the band's own offset.
 *
 * A hairpin in the data — a sequence that doubles back, which a u-turn at a
 * junction produces — has a bisector that runs to infinity, and without a cap
 * one such corner would throw a spike of road a hundred metres down the street.
 */
const MITER_LIMIT = 2.5;

/**
 * A band along the route, offset `from` and `to` metres either side, mitred at
 * every vertex.
 *
 * A route is a series of pictures, so a corner in it is a corner in the street.
 * A band built as one rectangle PER SEGMENT ends square at both ends, and two
 * square ends meeting at an angle leave a fan of surface spread across the
 * inside of the corner: measured on the bench 2026-12-08, that fan laid the
 * carriageway (and the pavement beside it) straight over the building on the
 * inside of a junction, which is what "buildings in the middle of the road"
 * looked like. Offsetting per VERTEX instead makes every edge the true parallel
 * line, so the quads either side of a corner meet on the bisector and nothing is
 * laid beyond the street.
 */
function mitredBand(
  route: readonly { lat: number; lon: number }[],
  from: number,
  to: number,
  limit: number,
  properties: (index: number) => Record<string, string | number>,
): Feature<Polygon>[] {
  const features: Feature<Polygon>[] = [];
  // A sequence can repeat a point, or step a few centimetres, and the direction
  // between two of those is noise: its normal points anywhere, and a miter built
  // on two such normals is thrown out to the limit — measured on the bench
  // 2026-12-08, a 9.2 m street drew 13.8 m wide at one of them. Points closer
  // than half a metre are one point.
  const points: { lat: number; lon: number }[] = [];
  for (const point of route) {
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
      continue;
    }
    const last = points[points.length - 1];
    if (last && haversineMetres(last.lat, last.lon, point.lat, point.lon) < 0.5) {
      continue;
    }
    points.push(point);
  }
  if (points.length < 2) {
    return features;
  }
  const cosLat = Math.max(0.01, Math.cos(toRadians(points[0].lat)));
  const east = (lon: number) => lon * CITY.metresPerDegree * cosLat;
  const north = (lat: number) => lat * CITY.metresPerDegree;
  const count = points.length;
  // One unit normal per SEGMENT, pointing to the left of the way it runs.
  const normals: Array<{ x: number; y: number } | null> = [];
  for (let index = 0; index < count - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    const dx = east(b.lon) - east(a.lon);
    const dy = north(b.lat) - north(a.lat);
    const length = Math.hypot(dx, dy);
    normals.push(length > 0.01 ? { x: -dy / length, y: dx / length } : null);
  }
  const offsetAt = (offset: number) =>
    points.map((point, index) => {
      const before = index > 0 ? normals[index - 1] : null;
      const after = index < count - 1 ? normals[index] : null;
      let nx = 0;
      let ny = 0;
      if (before && after) {
        // (n1 + n2) / (1 + n1·n2) is the standard miter: unit length 1/cos(θ/2).
        const denominator = 1 + (before.x * after.x + before.y * after.y);
        if (denominator > 0.15) {
          nx = (before.x + after.x) / denominator;
          ny = (before.y + after.y) / denominator;
        } else {
          nx = after.x;
          ny = after.y;
        }
      } else {
        const end = after ?? before;
        nx = end?.x ?? 0;
        ny = end?.y ?? 0;
      }
      const length = Math.hypot(nx, ny);
      if (length > limit) {
        nx *= limit / length;
        ny *= limit / length;
      }
      return {
        lat: point.lat + (ny * offset) / CITY.metresPerDegree,
        lon: point.lon + (nx * offset) / (CITY.metresPerDegree * cosLat),
      };
    });
  const fromPoints = offsetAt(from);
  const toPoints = offsetAt(to);
  for (let index = 0; index < count - 1; index += 1) {
    if (!normals[index]) {
      continue;
    }
    const corners = [fromPoints[index], fromPoints[index + 1], toPoints[index + 1], toPoints[index]];
    if (!corners.every((corner) => Number.isFinite(corner.lat) && Number.isFinite(corner.lon))) {
      continue;
    }
    const ring: [number, number][] = corners.map((corner) => [corner.lon, corner.lat]);
    ring.push(ring[0]);
    features.push({
      type: 'Feature',
      properties: properties(index),
      geometry: { type: 'Polygon', coordinates: [ring] },
    });
  }
  return features;
}

export function sidewalkCollection(
  route: readonly { lat: number; lon: number }[],
): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  for (const side of [-1, 1] as const) {
    // Mitred like the carriageway, for the same reason: a square-ended strip at
    // a junction is a pavement laid across the building on the corner.
    const inner = side * SIDEWALK.innerM;
    const outer = side * (SIDEWALK.innerM + SIDEWALK.widthM);
    const strip = mitredBand(route, inner, outer, MITER_LIMIT, (index) => ({
      id: `walk-${index}-${side > 0 ? 'right' : 'left'}`,
      side: side > 0 ? 'right' : 'left',
      height: SIDEWALK.heightM,
      base: 0,
      color: SIDEWALK.color,
    }));
    for (const feature of strip) {
      if (features.length >= SIDEWALK.maxStrips) {
        break;
      }
      features.push(feature);
    }
  }
  return { type: 'FeatureCollection', features };
}

/**
 * The carriageway itself, as a flat band under the pavements.
 *
 * A drive is ON one of OpenStreetMap's ways, so the road under the car is that
 * way `SIDEWALK.innerM` either side of its centre — exactly the width the
 * pavement strips leave between them — and its surface comes from the way's own
 * class (`roadKindOf`), never from a guess. Flat, because a road is the ground.
 *
 * PAGE-DRAWN for the same reason the pavement is (a picture sequence is not a
 * kerb line), and it exists because the basemap's own road lines are not drawn
 * at every camera this page uses: measured on the bench 2026-12-04, NOT ONE of
 * the 68 line layers from the basemap's vector source answered a viewport query
 * at the page's street zoom (21.6), so the driven way had no surface at all and
 * read as a pedestrian plaza with kerbs floating beside it.
 */
export const CARRIAGEWAY = {
  /** The width the pavement strips leave: `SIDEWALK.innerM` either side. */
  halfWidthM: SIDEWALK.innerM,
  maxSegments: 1200,
} as const;

/** Bands follow the street through corners so worn wheel paths stay inside the lane. */
export function roadWearCollection(route: readonly { lat: number; lon: number }[]): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  const points = route.slice(0, CARRIAGEWAY.maxSegments + 1);
  const half = CARRIAGEWAY.halfWidthM;
  for (const sign of [-1, 1]) {
    const strip = (mid: number, width: number, color: string, opacity: number) => {
      const center = sign * mid;
      features.push(...mitredBand(points, center - width / 2, center + width / 2,
        MITER_LIMIT, () => ({ color, opacity })));
    };
    strip(half - 0.14, 0.28, '#10151a', 0.46);
    strip(half - 0.48, 0.12, '#efe9d9', 0.76);
    for (const tire of [-0.78, 0.78]) {
      strip(half / 2 + tire, 0.48, '#10171c', 0.14);
    }
  }
  return { type: 'FeatureCollection', features };
}

export function carriagewayCollection(
  route: readonly { lat: number; lon: number }[],
  kind: RoadKind = 'asphalt',
): FeatureCollection<Polygon> {
  const color = ROAD_SURFACE[kind].color;
  const features = mitredBand(
    route,
    -CARRIAGEWAY.halfWidthM,
    CARRIAGEWAY.halfWidthM,
    MITER_LIMIT,
    (index) => ({ id: `road-${index}`, kind, color }),
  );
  return { type: 'FeatureCollection', features: features.slice(0, CARRIAGEWAY.maxSegments) };
}

/**
 * The painted lane line down the middle of the carriageway.
 *
 * PAGE-DRAWN, like the band under it: the route is a sequence of pictures, and
 * a street's own markings are not in that data. It exists because 9.2 m of grey
 * is a strip rather than a street — and at the speed this page is driven, the
 * dashes going past are most of what makes it feel fast.
 *
 * Priced in METRES (3 m painted, 6 m gap: a US broken white line), never in
 * screen pixels, because a dash that kept its pixel length would double with
 * every zoom level and read as a motorway from the hood camera. The cycle is
 * carried across segment boundaries (`phase`), so a corner does not restart the
 * rhythm of the line.
 */
export const LANE_MARKING = {
  dashM: 3,
  gapM: 6,
  color: '#efe9d9',
  /** A route that circles the county must not become ten thousand dashes. */
  maxDashes: 900,
} as const;

export function laneMarkingCollection(
  route: readonly { lat: number; lon: number }[],
): FeatureCollection<LineString> {
  const features: Feature<LineString>[] = [];
  if (route.length < 2) {
    return { type: 'FeatureCollection', features };
  }
  const cycle = LANE_MARKING.dashM + LANE_MARKING.gapM;
  let phase = 0;
  for (let index = 0; index < route.length - 1; index += 1) {
    if (features.length >= LANE_MARKING.maxDashes) {
      break;
    }
    const from = route[index];
    const to = route[index + 1];
    if (!from || !to) {
      continue;
    }
    if (![from.lat, from.lon, to.lat, to.lon].every((value) => Number.isFinite(value))) {
      continue;
    }
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 0.5)) {
      continue;
    }
    const bearing = bearingBetween(from.lat, from.lon, to.lat, to.lon);
    let along = 0;
    while (along < span && features.length < LANE_MARKING.maxDashes) {
      const position = (phase + along) % cycle;
      if (position >= LANE_MARKING.dashM) {
        // In the gap: step to the start of the next dash.
        along += cycle - position;
        continue;
      }
      const length = Math.min(LANE_MARKING.dashM - position, span - along);
      if (!(length > 0.05)) {
        break;
      }
      const start = offsetPoint(from.lat, from.lon, along, bearing);
      const end = offsetPoint(from.lat, from.lon, along + length, bearing);
      features.push({
        type: 'Feature',
        properties: { id: `line-${index}-${along.toFixed(1)}` },
        geometry: {
          type: 'LineString',
          coordinates: [
            [start.lon, start.lat],
            [end.lon, end.lat],
          ],
        },
      });
      along += length;
    }
    phase = (phase + span) % cycle;
  }
  return { type: 'FeatureCollection', features };
}

/** OSM street props in one of the room's Overpass answers. */
export function parseStreetFurniture(payload: unknown): StreetFurniture[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const raw = (payload as { elements?: unknown }).elements;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: StreetFurniture[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const row = value as {
      type?: unknown;
      id?: unknown;
      lat?: unknown;
      lon?: unknown;
      tags?: Record<string, string>;
    };
    if (row.type !== 'node' || !Number.isFinite(row.lat) || !Number.isFinite(row.lon)) {
      continue;
    }
    const kind = furnitureKind(row.tags);
    if (!kind) {
      continue;
    }
    const id = String(row.id ?? `${row.lat}:${row.lon}:${kind}`);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push({ id, lat: row.lat as number, lon: row.lon as number, kind });
  }
  return out;
}

const NO_KNOCKS: ReadonlySet<string> = new Set<string>();

/**
 * How far over a knocked prop lies when nothing knows where its body went.
 *
 * A sprite is anchored at the prop's base, so a prop reported as knocked has to
 * be turned to lie down: 78° is on its side and still standing on the kerb it
 * was on. A prop the page's OWN physics threw carries its real tilt instead —
 * see `PropPose`.
 */
export const KNOCKED_TILT_DEG = 78;

/** Where a prop really is, after the page's physics threw it. */
export interface PropPose {
  lat: number;
  lon: number;
  /** 0 standing upright, 90 lying on its side — the sprite layer's rotation. */
  tiltDeg: number;
}

const NO_POSES: ReadonlyMap<string, PropPose> = new Map();

/** Props whose body the 3D layer draws, so no sprite may double them. */
const NO_MESHES: ReadonlySet<string> = new Set<string>();

/**
 * The street's props as one GeoJSON source.
 *
 * `knocked` says a prop has been hit (which fades its sprite and puts a lamp
 * out); `moved` says where the body that hit it came to rest. The two are
 * separate on purpose: a prop knocked over by a build with no physics still lies
 * down at its own kerb, while a thrown one is drawn where it landed at the angle
 * it landed at.
 */
export function streetFurnitureCollection(
  furniture: StreetFurniture[],
  knocked: ReadonlySet<string> = NO_KNOCKS,
  moved: ReadonlyMap<string, PropPose> = NO_POSES,
  meshed: ReadonlySet<string> = NO_MESHES,
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: furniture.map((item): Feature<Point> => {
      const pose = moved.get(item.id);
      const fell = knocked.has(item.id);
      return {
        type: 'Feature',
        properties: {
          id: item.id,
          kind: item.kind,
          label: FURNITURE_LABEL[item.kind],
          // A prop that has been driven into lies on the pavement from then on.
          knocked: fell,
          // A hydrant carries a body of its own in the 3D layer (see
          // scenery-model): the sprite gives way to it, exactly as a tree's
          // sprite gives way to its canopy, and a knocked one keeps its sprite.
          meshed: meshed.has(item.id),
          // The sprite's own rotation, which is the whole of "where it lies":
          // a body the page simulated reports its real tilt, and one it never
          // saw keeps the standing lie-down angle.
          rotate: pose ? pose.tiltDeg : fell ? KNOCKED_TILT_DEG : 0,
        },
        geometry: {
          type: 'Point',
          coordinates: pose ? [pose.lon, pose.lat] : [item.lon, item.lat],
        },
      };
    }),
  };
}

/**
 * What a prop costs when the car runs into it.
 *
 * A prop is not a building: a lamp goes over and the car carries on with the
 * speed knocked off it, because a bench that stops a car dead reads as a wall
 * in the wrong place. The radius is a car's own width plus the half metre a
 * sprite stands above its base, so a prop on the pavement is only hit by a car
 * that actually steered at it.
 */
export const PROP_HIT = {
  radiusM: 2.6,
  /** What is left of the speed after the knock — a bump, not a wall. */
  slowFactor: 0.55,
} as const;

/**
 * The prop the car has just run into, or null for a clear kerb.
 *
 * Only a prop still STANDING counts: a knocked one is something lying on the
 * pavement, and driving back over it is not a second crash. The nearest wins,
 * so a lamp in front of a tree is the lamp that goes over.
 */
export function knockedProp(
  furniture: readonly StreetFurniture[],
  lat: number,
  lon: number,
  knocked: ReadonlySet<string> = NO_KNOCKS,
  radiusM: number = PROP_HIT.radiusM,
): StreetFurniture | null {
  let best: StreetFurniture | null = null;
  let nearest = radiusM;
  for (const item of furniture) {
    if (knocked.has(item.id)) {
      continue;
    }
    const away = haversineMetres(lat, lon, item.lat, item.lon);
    if (away <= nearest) {
      nearest = away;
      best = item;
    }
  }
  return best;
}

/** What the HUD says when a prop goes over. */
export function knockLine(kind: StreetFurnitureKind): string {
  return `${FURNITURE_LABEL[kind]} knocked over`;
}

/**
 * Running a stop sign: the second thing on this street the police answer.
 *
 * A sign stands beside the carriageway, so the radius is the pavement between
 * the centre line and the sign rather than a collision distance — and the car
 * has to be moving, because a crawl past a sign with the brake down is a stop
 * however briefly it took. There is no "stopped for long enough" test to make:
 * this street has no traffic signal to obey, and a driver who slowed under 4 mph
 * past the sign is given the benefit of the doubt.
 */
export const STOP_SIGN = {
  /** From the centre line to a sign on the far side of a junction approach. */
  radiusM: 12,
  /** At or under this the car is stopping, not running it. */
  minMph: 4,
} as const;

/**
 * The stop sign the car has just run, or null for a clear approach.
 *
 * Only a sign still unseen counts, so one junction is one infraction however
 * many frames the car spends inside the radius — and the nearest wins, so a
 * pair of signs at a divided junction reports the one the car reached.
 */
export function ranStopSign(
  furniture: readonly StreetFurniture[],
  lat: number,
  lon: number,
  mph: number,
  seen: ReadonlySet<string> = NO_KNOCKS,
  radiusM: number = STOP_SIGN.radiusM,
): StreetFurniture | null {
  if (!(mph >= STOP_SIGN.minMph)) {
    return null;
  }
  let best: StreetFurniture | null = null;
  let nearest = radiusM;
  for (const item of furniture) {
    if (item.kind !== 'stop' || seen.has(item.id)) {
      continue;
    }
    const away = haversineMetres(lat, lon, item.lat, item.lon);
    if (away <= nearest) {
      nearest = away;
      best = item;
    }
  }
  return best;
}

/** What the HUD says when a sign is run. */
export function stopSignLine(): string {
  return 'Ran a stop sign';
}

import { type GreenArea, ringAreaM2 } from './city-drive-inset.util';
import type { TimeOfDay, TimeOfDayLook } from './city-drive-world.util';
import {
  type RoadIntersection,
  type FreewayExit,
  streetNameKey,
  parseIntersections,
  parseExits,
  mergeIntersections,
  mergeExits,
} from './city-drive-guide.util';

export * from './city-drive-guide.util';
export * from './city-drive-world.util';
export * from './city-drive-street.util';

export * from './city-drive-inset.util';

export * from './city-drive-buildings.util';
