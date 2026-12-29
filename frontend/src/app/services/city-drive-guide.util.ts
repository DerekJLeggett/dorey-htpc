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
  RoamPoint,
  RoamRoad,
  RoamSegment,
  StreetFurniture,
  bearingBetween,
  noise,
  toRadians,
} from './city-drive.util';

// ---------------------------------------------------------------------------
// Signage: what a junction says, and what a freeway signs before an exit
// ---------------------------------------------------------------------------

/**
 * How close a named crossing way must come to the drive to be a junction.
 *
 * A way is a line, and the drive runs along the middle of its own: a street
 * whose nearest vertex is 20 m off is the street at the corner, while one 60 m
 * away is the next block and signs nothing here.
 */
export const INTERSECTION_M = 26;
/** A `traffic_signals` node this close to the crossing is that junction's own. */
export const INTERSECTION_SIGNAL_M = 32;
/** The most junctions one drive names, so a long avenue cannot flood the page. */
export const INTERSECTION_MAX = 24;
/** Two crossings closer together than this are one junction, not two. */
const INTERSECTION_MERGE_M = 30;
/** How far off the line an exit node may sit and still be this freeway's. */
export const EXIT_OFF_M = 70;
/**
 * How far before an exit the advance guide sign stands.
 *
 * A mile is what a US freeway uses for the first advance sign, and it is also
 * the distance at which three exits' names still read from a moving car.
 */
export const ADVANCE_SIGN_M = 1609;
/** How far before the ramp the exit-direction sign stands. */
export const EXIT_SIGN_M = 120;
/** How many upcoming exits one guide sign lists. */
export const GUIDE_SIGN_EXITS = 3;
/** The most overhead signs one drive puts up, so a long freeway stays a drive. */
export const GUIDE_SIGNS_MAX = 12;
/** How far to the right of the centre line a street-name blade stands. */
export const BLADE_ACROSS_M = 8.5;

/**
 * How far off the line a signal's POLE stands. The arm reaches back over the
 * carriageway from it, so the head hangs above the lane rather than beside it.
 */
export const SIGNAL_ACROSS_M = 7;

/** A surface-street junction the drive passes, and the street that crosses it. */
export interface RoadIntersection {
  id: string;
  lat: number;
  lon: number;
  /** Distance along the drive, in metres from its first point. */
  alongM: number;
  /** The crossing street's own OpenStreetMap name, as it is spelled there. */
  crossName: string;
  /** Whether a `traffic_signals` node stands at this junction. */
  signal: boolean;
}

/** A freeway exit the drive passes, read from its `motorway_junction` node. */
export interface FreewayExit {
  id: string;
  lat: number;
  lon: number;
  alongM: number;
  /** The exit number the signposts carry (`12`, `12B`), or null for none. */
  ref: string | null;
  /** What the exit leads to, from `name` or `destination`. */
  name: string | null;
}

/** A name folded for comparison: case, runs of space and a full stop are noise. */
export function streetNameKey(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/\./g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface LocalOffset {
  north: number;
  east: number;
}

/** A point's offset in metres from another, on the flat ground of a street. */
function localOffset(fromLat: number, fromLon: number, lat: number, lon: number): LocalOffset {
  const cosLat = Math.max(0.01, Math.cos(toRadians((fromLat + lat) / 2)));
  return {
    north: (lat - fromLat) * CITY.metresPerDegree,
    east: (lon - fromLon) * CITY.metresPerDegree * cosLat,
  };
}

/**
 * Where a point falls along the drive's own line, and how far off it.
 *
 * The projection is onto each SEGMENT, not onto its vertices: a cross street's
 * nearest vertex can be 40 m from a road it meets at right angles, and an exit
 * node sits a few metres off the carriageway by design.
 */
export function alongPath(
  points: readonly RoamPoint[],
  lat: number,
  lon: number,
): { alongM: number; offM: number } {
  let best = { alongM: 0, offM: Infinity };
  let travelled = 0;
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 0.01)) {
      continue;
    }
    const point = localOffset(from.lat, from.lon, lat, lon);
    const segment = localOffset(from.lat, from.lon, to.lat, to.lon);
    const length2 = segment.east * segment.east + segment.north * segment.north;
    const along =
      length2 > 0
        ? Math.max(
            0,
            Math.min(1, (point.east * segment.east + point.north * segment.north) / length2),
          )
        : 0;
    const offEast = point.east - segment.east * along;
    const offNorth = point.north - segment.north * along;
    const offM = Math.hypot(offEast, offNorth);
    if (offM < best.offM) {
      best = { alongM: travelled + span * along, offM };
    }
    travelled += span;
  }
  return best;
}

/** The point on the drive `alongM` from its start, and the way it runs there. */
export function pathAt(
  points: readonly RoamPoint[],
  alongM: number,
): { lat: number; lon: number; bearing: number } | null {
  if (!points.length) {
    return null;
  }
  if (points.length === 1) {
    return { lat: points[0].lat, lon: points[0].lon, bearing: 0 };
  }
  let travelled = 0;
  const target = Math.max(0, alongM);
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 0.01)) {
      continue;
    }
    if (travelled + span >= target || index === points.length - 1) {
      const blend = Math.max(0, Math.min(1, (target - travelled) / span));
      return {
        lat: from.lat + (to.lat - from.lat) * blend,
        lon: from.lon + (to.lon - from.lon) * blend,
        bearing: bearingBetween(from.lat, from.lon, to.lat, to.lon),
      };
    }
    travelled += span;
  }
  const last = points[points.length - 1];
  return { lat: last.lat, lon: last.lon, bearing: 0 };
}

/** A point `acrossM` to the right of the drive at `alongM`. */
export function roadsideAt(
  points: readonly RoamPoint[],
  alongM: number,
  acrossM: number,
): { lat: number; lon: number } | null {
  const at = pathAt(points, alongM);
  if (!at) {
    return null;
  }
  return offsetPoint(at.lat, at.lon, Math.abs(acrossM), at.bearing + (acrossM > 0 ? 90 : -90));
}

/** How many lanes a way is worth: a wider road is the one that names a junction. */
function wayRank(highway: string): number {
  switch (highway) {
    case 'motorway':
    case 'trunk':
      return 0;
    case 'primary':
      return 1;
    case 'secondary':
      return 2;
    case 'tertiary':
      return 3;
    default:
      return 4;
  }
}

/**
 * The crossings along the drive, and whether a signal stands at each.
 *
 * A junction is a NAMED way that comes within `INTERSECTION_M` of the line, so
 * the name on a blade is the street's own and never the road it is being read
 * from. Two readings of one corner (the two halves of a divided avenue, a way
 * split at the junction) merge into one, preferring the signalised, wider one.
 */
export function parseIntersections(
  payload: unknown,
  points: readonly RoamPoint[],
  furniture: readonly StreetFurniture[] = [],
  ownNames: ReadonlySet<string> = new Set<string>(),
): RoadIntersection[] {
  const elements = (payload as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements) || points.length < 2) {
    return [];
  }
  interface Candidate extends RoadIntersection {
    /** A wider street is the one that names a corner read twice. */
    rank: number;
  }
  const signals = furniture.filter((item) => item.kind === 'traffic_signals');
  const candidates: Candidate[] = [];
  for (const raw of elements) {
    const way = raw as {
      type?: unknown;
      id?: unknown;
      tags?: Record<string, string>;
      geometry?: { lat?: number; lon?: number }[];
    };
    if (way.type !== 'way' || !Array.isArray(way.geometry) || way.geometry.length < 2) {
      continue;
    }
    const highway = (way.tags?.['highway'] ?? '').trim().toLowerCase();
    if (!DRIVABLE.has(highway)) {
      continue;
    }
    const name = (way.tags?.['name'] ?? '').trim();
    const key = streetNameKey(name);
    if (!key || ownNames.has(key)) {
      continue;
    }
    let nearest: { lat: number; lon: number; alongM: number; offM: number } | null = null;
    for (const vertex of way.geometry) {
      if (typeof vertex?.lat !== 'number' || typeof vertex?.lon !== 'number') {
        continue;
      }
      const at = alongPath(points, vertex.lat, vertex.lon);
      if (!nearest || at.offM < nearest.offM) {
        nearest = { lat: vertex.lat, lon: vertex.lon, alongM: at.alongM, offM: at.offM };
      }
    }
    if (!nearest || nearest.offM > INTERSECTION_M) {
      continue;
    }
    const signal = signals.some(
      (item) =>
        haversineMetres(item.lat, item.lon, nearest.lat, nearest.lon) <=
        INTERSECTION_SIGNAL_M,
    );
    candidates.push({
      id: String(way.id ?? `${nearest.lat}:${nearest.lon}`),
      lat: nearest.lat,
      lon: nearest.lon,
      alongM: nearest.alongM,
      crossName: name,
      signal,
      rank: wayRank(highway),
    });
  }
  candidates.sort((a, b) => a.alongM - b.alongM);
  const out: RoadIntersection[] = [];
  for (const candidate of candidates) {
    const prior = out[out.length - 1];
    if (prior && candidate.alongM - prior.alongM <= INTERSECTION_MERGE_M) {
      // One corner read twice: keep the signalised reading, then the wider
      // street, and otherwise the first the map listed.
      const better =
        candidate.signal !== prior.signal
          ? candidate.signal
          : (candidate as Candidate).rank < (prior as Candidate).rank;
      if (better) {
        out[out.length - 1] = candidate;
      }
      continue;
    }
    out.push(candidate);
  }
  return out.slice(0, INTERSECTION_MAX);
}

/** The exits the drive passes, in drive order, deduped. */
export function parseExits(payload: unknown, points: readonly RoamPoint[]): FreewayExit[] {
  const elements = (payload as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements) || points.length < 2) {
    return [];
  }
  const out: FreewayExit[] = [];
  for (const raw of elements) {
    const row = raw as {
      type?: unknown;
      id?: unknown;
      lat?: unknown;
      lon?: unknown;
      tags?: Record<string, string>;
    };
    if (row.type !== 'node' || !Number.isFinite(row.lat) || !Number.isFinite(row.lon)) {
      continue;
    }
    if ((row.tags?.['highway'] ?? '').trim().toLowerCase() !== 'motorway_junction') {
      continue;
    }
    const lat = row.lat as number;
    const lon = row.lon as number;
    const at = alongPath(points, lat, lon);
    if (at.offM > EXIT_OFF_M) {
      continue;
    }
    const ref = (row.tags?.['ref'] ?? '').trim() || null;
    const named = (row.tags?.['name'] ?? row.tags?.['destination'] ?? '').trim();
    out.push({
      id: String(row.id ?? `${lat}:${lon}`),
      lat,
      lon,
      alongM: at.alongM,
      ref,
      name: named ? named.split(';')[0].trim() || null : null,
    });
  }
  out.sort((a, b) => a.alongM - b.alongM || (a.ref ?? '').localeCompare(b.ref ?? ''));
  const deduped: FreewayExit[] = [];
  for (const exit of out) {
    const prior = deduped[deduped.length - 1];
    if (prior && Math.abs(exit.alongM - prior.alongM) < 40 && exit.ref === prior.ref) {
      continue;
    }
    deduped.push(exit);
  }
  return deduped;
}

/** Two rings of one drive name the same corner once, on the same path. */
export function mergeIntersections(
  existing: readonly RoadIntersection[],
  incoming: readonly RoadIntersection[],
): RoadIntersection[] {
  const merged = new Map(existing.map((row) => [row.id, row]));
  for (const row of incoming) {
    merged.set(row.id, row);
  }
  return [...merged.values()]
    .sort((a, b) => a.alongM - b.alongM)
    .slice(0, INTERSECTION_MAX);
}

/** Two rings of one drive name the same exit once. */
export function mergeExits(
  existing: readonly FreewayExit[],
  incoming: readonly FreewayExit[],
): FreewayExit[] {
  const merged = new Map(existing.map((row) => [row.id, row]));
  for (const row of incoming) {
    merged.set(row.id, row);
  }
  return [...merged.values()]
    .sort((a, b) => a.alongM - b.alongM)
    .slice(0, INTERSECTION_MAX);
}

/** What the HUD says the map is really carrying, for the signage read-back. */
export function signageTally(
  intersections: readonly RoadIntersection[],
  signs: readonly OverheadSign[],
): string {
  const signals = intersections.filter((row) => row.signal).length;
  const guide = signs.filter((row) => row.kind === 'guide').length;
  const exits = signs.length - guide;
  const parts: string[] = [];
  if (intersections.length) {
    parts.push(`${intersections.length} crossings`);
    if (signals) {
      parts.push(`${signals} signalled`);
    }
  }
  if (guide) {
    parts.push(`${guide} guide sign${guide === 1 ? '' : 's'}`);
  }
  if (exits) {
    parts.push(`${exits} exit sign${exits === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

/** Distance as a sign writes it: one decimal to ten miles, whole miles after. */
export function milesText(metres: number): string {
  const miles = Math.max(0, Number.isFinite(metres) ? metres : 0) / 1609.344;
  if (miles < 0.05) {
    return 'now';
  }
  if (miles < 9.95) {
    return `${miles.toFixed(1)} mi`;
  }
  return `${Math.round(miles)} mi`;
}

/** What a guide sign calls an exit, whether or not the map numbered it. */
export function exitNumber(ref: string | null | undefined): string {
  const clean = (ref ?? '').trim().toUpperCase();
  return clean ? `EXIT ${clean}` : 'EXIT';
}

/** One overhead sign, and the exact words it carries. */
export interface OverheadSign {
  id: string;
  lat: number;
  lon: number;
  /** A guide sign lists the exits ahead; an exit sign names the ramp. */
  kind: 'guide' | 'exit';
  /** The sign's words, top to bottom. */
  lines: string[];
  exitRef: string | null;
  /** Distance along the drive where the sign stands, when it came from one. */
  alongM?: number;
}

/**
 * The overhead signs a freeway carries for its exits.
 *
 * Two per exit, and each answers a different question. The ADVANCE sign stands a
 * mile out for the exits in the order a driver meets them — what the next three
 * are and how far each is — which is the sign that actually lets somebody pick
 * a lane. The EXIT sign stands at the ramp itself: the number, and the road it
 * leads to. A drive that starts too late for an advance sign (the exit is
 * already nearer than a mile) simply has none; nothing is placed at a negative
 * distance to pretend otherwise.
 */
export function overheadSigns(
  points: readonly RoamPoint[],
  exits: readonly FreewayExit[],
): OverheadSign[] {
  const ordered = exits
    .filter((exit) => Number.isFinite(exit.alongM) && exit.alongM > 0)
    .slice()
    .sort((a, b) => a.alongM - b.alongM);
  const signs: OverheadSign[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const exit = ordered[index];
    if (signs.length >= GUIDE_SIGNS_MAX) {
      break;
    }
    const advanceM = exit.alongM - ADVANCE_SIGN_M;
    if (advanceM >= 40) {
      const place = pathAt(points, advanceM);
      if (place) {
        const ahead = ordered.slice(index, index + GUIDE_SIGN_EXITS);
        signs.push({
          id: `guide:${exit.id}`,
          lat: place.lat,
          lon: place.lon,
          kind: 'guide',
          alongM: advanceM,
          exitRef: exit.ref,
          lines: ahead.map((row) => {
            const name = row.name ? ` ${row.name}` : '';
            return `${exitNumber(row.ref)}${name} · ${milesText(row.alongM - advanceM)}`;
          }),
        });
      }
    }
    const rampM = exit.alongM - EXIT_SIGN_M;
    if (rampM >= 20) {
      const place = pathAt(points, rampM);
      if (place) {
        signs.push({
          id: `exit:${exit.id}`,
          lat: place.lat,
          lon: place.lon,
          kind: 'exit',
          alongM: rampM,
          exitRef: exit.ref,
          lines: [exitNumber(exit.ref), ...(exit.name ? [exit.name] : [])],
        });
      }
    }
  }
  return signs.slice(0, GUIDE_SIGNS_MAX);
}

export * from './city-drive-signs.util';

/**
 * Whether an answer is the service REFUSING TO QUEUE rather than a bad query.
 *
 * Overpass answers its own capacity with 502 and a body saying every query
 * worker is busy; 503/504 are the same shape behind a mirror, and 429 is the
 * per-client limit. Those are worth one more ask, and worth their own sentence
 * — where a 400 means this app's query is wrong and no retry helps.
 */
export function overpassBusy(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * Reject if `promise` has not settled inside `ms`.
 *
 * The request itself is not cancelled — the page only stops waiting on it, so
 * every roam ends in a sentence (`RoamOutcome 'no-answer'`) instead of a button
 * that never comes back.
 */
export function deadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** A roam's cache key: 3 decimals is ~110 m, the width of a city block. */
export function roamCacheKey(lat: number, lon: number): string {
  return `${lat.toFixed(3)},${lon.toFixed(3)}`;
}

/** A cached roam is reused for `FREE_ROAM.cacheMs`; a clock that moved back is not. */
export function roamCacheFresh(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= 0 && age < FREE_ROAM.cacheMs;
}

/**
 * A street this box stored is reused for `FREE_ROAM.savedTtlMs` without asking
 * the map service again; a clock that moved back is not evidence it is fresh.
 */
export function savedRoadFresh(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= 0 && age < FREE_ROAM.savedTtlMs;
}

/**
 * A stored street is old enough to check quietly: it still drives, and the map
 * is asked in the background rather than in front of the press.
 */
export function savedRoadNeedsRefresh(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= FREE_ROAM.refreshAfterMs;
}

/**
 * What the next press will spend its time on, decided before it starts.
 *
 * The button says "Building route…" for every press, which is true and tells a
 * driver nothing: a street read a moment ago answers in a frame, while a corner
 * this browser has never read is a query to a public service that can take a
 * minute. Naming the basis is what makes the wait (or its absence) legible —
 * and it is worked out in ONE place, so the sentence and the branch that
 * actually runs cannot disagree.
 */
export type RoamPlan = 'memory' | 'stored' | 'stale' | 'new' | 'forced';

/** Which of the sources a roam is about to use. */
export function roamPlan(
  input: {
    /** The cache stamp, only when it belongs to THIS corner. */
    cachedAtMs: number | null;
    /** The stored street's stamp for this corner, if one is saved. */
    savedAtMs: number | null;
    /** "Read this street again": the map is asked whatever is stored. */
    force: boolean;
  },
  nowMs: number,
): RoamPlan {
  if (input.force) {
    return 'forced';
  }
  if (input.cachedAtMs !== null && roamCacheFresh(input.cachedAtMs, nowMs)) {
    return 'memory';
  }
  if (input.savedAtMs === null) {
    return 'new';
  }
  return savedRoadFresh(input.savedAtMs, nowMs) ? 'stored' : 'stale';
}

/** What a press is doing, in the page's own words, while the button is busy. */
export function roamPlanNote(plan: RoamPlan, savedAtMs: number | null): string {
  const when = savedAtMs ? ` on ${new Date(savedAtMs).toISOString().slice(0, 10)}` : '';
  switch (plan) {
    case 'memory':
      return 'Reusing the street read a moment ago — no map request this time.';
    case 'stored':
      return `Reusing the street saved${when} — no map request now; a copy over a day old is re-checked in the background. Press “Read this street again” to ask the map anyway.`;
    case 'stale':
      return `The saved street${when} is not fresh enough to reuse, so OpenStreetMap is being asked again — this can take a minute or two.`;
    case 'forced':
      return 'Asking OpenStreetMap again because you pressed “Read this street again” — this can take a minute or two.';
    default:
      return 'This corner has not been read here before, so OpenStreetMap is being asked for the road — this can take a minute or two.';
  }
}

/**
 * What the next press will cost, written BEFORE it starts.
 *
 * The button says "Drive here" whether the street is on this box or a minute
 * away on a public service, so a driver choosing a corner could not tell which
 * press was a drive and which was a wait. The sentence is the plan the press
 * will actually take, in one line — and it changes by itself once a quiet read
 * (or a prebuilt street) lands in the store.
 */
export function pressTimeNote(savedAtMs: number | null, nowMs: number): string {
  if (savedAtMs !== null && savedRoadFresh(savedAtMs, nowMs)) {
    return 'A saved street answers this corner — the press starts at once.';
  }
  return savedAtMs === null
    ? 'No saved street at this corner yet — OpenStreetMap can take a minute or two.'
    : 'The saved street here is old, so the press re-reads it — this can take a minute or two.';
}

/**
 * Where the streets a roam found are kept, so the same corner still drives
 * when the map service is down.
 *
 * Overpass is a public service that refuses to queue for hours at a time
 * (bench 2026-11-30: every press that day was a refusal, and even a
 * single-hydrant query hung), and what it said about a street does not change
 * between that refusal and the press. So the answer is worth keeping — it is
 * stale OSM data rather than a claim about now, which is why the note dates it.
 */
export const ROAM_SAVES_KEY = 'thedorey.drive.roam';

/**
 * The corner a reload opens on.
 *
 * A reload used to land on the default preset, so every visit began by choosing
 * the same corner and waiting for a route the page had already driven once. The
 * last corner that really drove is a small fact worth keeping: with the saved
 * street behind it, reopening the page is a resume rather than a query.
 */
export const DRIVE_CORNER_KEY = 'thedorey.drive.corner';

/** A point the page can drive from. */
export interface DriveCorner {
  lat: number;
  lon: number;
}

/** The remembered corner, or null for a store that is missing or holds junk. */
export function parseDriveCorner(text: string | null | undefined): DriveCorner | null {
  if (!text) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const row = parsed as { lat?: unknown; lon?: unknown } | null;
  if (!row || typeof row !== 'object') {
    return null;
  }
  if (typeof row.lat !== 'number' || !Number.isFinite(row.lat) || Math.abs(row.lat) > 85) {
    return null;
  }
  if (typeof row.lon !== 'number' || !Number.isFinite(row.lon) || Math.abs(row.lon) > 180) {
    return null;
  }
  return { lat: row.lat, lon: row.lon };
}

/** One street a press found, with the corner it answers for. */
export interface SavedRoad {
  /** `roamCacheKey`: 3 decimals, the width of a city block. */
  key: string;
  atMs: number;
  road: RoamRoad;
}

function isSavedRoad(value: unknown): value is SavedRoad {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const row = value as { key?: unknown; atMs?: unknown; road?: unknown };
  if (typeof row.key !== 'string' || !row.key.trim()) {
    return false;
  }
  if (typeof row.atMs !== 'number' || !Number.isFinite(row.atMs)) {
    return false;
  }
  const road = row.road as { points?: unknown } | null | undefined;
  return (
    !!road &&
    typeof road === 'object' &&
    Array.isArray(road.points) &&
    road.points.length >= 2
  );
}

/** The saved streets a box holds, newest first; junk reads as none of them. */
export function parseSavedRoads(text: string | null | undefined): SavedRoad[] {
  if (!text) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter(isSavedRoad).slice(0, FREE_ROAM.savedMax);
}

/** One street per corner, newest first and capped: a store is not a library. */
export function saveRoadLine(
  saved: readonly SavedRoad[],
  key: string,
  road: RoamRoad,
  atMs: number,
): SavedRoad[] {
  const kept = saved.filter((row) => row.key !== key);
  return [{ key, atMs, road }, ...kept].slice(0, FREE_ROAM.savedMax);
}

/** The street this corner drives, from a box that has one saved. */
export function savedRoadFor(saved: readonly SavedRoad[], key: string): SavedRoad | null {
  return saved.find((row) => row.key === key) ?? null;
}

/**
 * The streets a saved row drives, for the list on the page.
 *
 * `Unnamed street` rather than an empty cell: the row is still a drive, and a
 * blank line reads as a broken entry.
 */
export function savedRoadNames(saved: { road: RoamRoad }): string {
  const names = roadStreetNames(saved.road);
  return names.length ? names.join(', ') : 'Unnamed street';
}

/**
 * A saved street forgotten, by the corner it answers for.
 *
 * The list is keyed by CORNER and not by row position because the corner is the
 * identity a press asks with: forgetting the row that is no longer there is a
 * no-op, and forgetting one row must never renumber the others.
 */
export function forgetSavedRoad(
  saved: readonly SavedRoad[],
  key: string,
): SavedRoad[] {
  return saved.filter((row) => row.key !== key);
}

/**
 * A saved row's corner in the words the page's other coordinates use.
 *
 * The key is `lat,lon` at three decimals — the width of a city block, and the
 * spelling the store asks with — so it is read back into a degree sentence here
 * rather than shown as a bare pair.
 */
export function cornerText(key: string): string {
  const [latText, lonText] = key.split(',');
  const lat = Number(latText);
  const lon = Number(lonText);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return key;
  }
  return `${Math.abs(lat).toFixed(3)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(3)}° ${lon < 0 ? 'W' : 'E'}`;
}

/** A row the drive machinery can walk, with no picture behind it. */
function roamRow(id: string, lat: number, lon: number): StreetImage {
  return {
    id,
    lat,
    lon,
    miles: null,
    compass_angle: null,
    captured_at_ms: null,
    sequence: null,
    thumb_url: null,
    large_url: null,
    is_pano: false,
  };
}

/** A road as drive rows, in drive order. */
export function roadRows(road: RoamRoad): StreetImage[] {
  const rows = road.points.map((point, index) => roamRow(`road-${index}`, point.lat, point.lon));
  return rows.length >= 2 ? rows : [];
}

/**
 * The stand-in route: a straight line from the point typed, stepped so the
 * drive's metres and the city view have something to interpolate.
 */
export function straightRows(
  lat: number,
  lon: number,
  bearingDeg = 0,
  metres: number = FREE_ROAM.straightMetres,
): StreetImage[] {
  const out: StreetImage[] = [];
  for (let travelled = 0; travelled <= metres; travelled += FREE_ROAM.stepM) {
    const point = offsetPoint(lat, lon, travelled, bearingDeg);
    out.push(roamRow(`roam-${travelled}`, point.lat, point.lon));
  }
  return out;
}

/**
 * What a press got: a road, the street this box stored from an earlier read, the
 * street saved from when the service DID answer (an outage replay), a service
 * that answered with nothing, one at capacity, or silence.
 */
export type RoamOutcome = 'road' | 'stored' | 'saved' | 'no-road' | 'no-answer' | 'busy';

/**
 * The streets a roam runs along, in drive order, unnamed ones skipped.
 *
 * A road that changes its name at a junction is still the road, so the page
 * names both rather than pretending the drive never left the first one.
 */
export function roadStreetNames(road: {
  name: string | null;
  segments?: RoamSegment[];
}): string[] {
  const segments: RoamSegment[] = road.segments?.length
    ? road.segments
    : [{ fromM: 0, name: road.name, highway: null }];
  const names: string[] = [];
  for (const segment of segments) {
    const name = segment.name?.trim();
    if (name && names[names.length - 1] !== name) {
      names.push(name);
    }
  }
  return names;
}

/** Which street the car is on, `metres` into a roam. */
export function streetAt(
  segments: RoamSegment[],
  metres: number,
): string | null {
  let name: string | null = null;
  for (const segment of segments) {
    if (segment.fromM > metres) {
      break;
    }
    name = segment.name;
  }
  return name;
}

/**
 * The CLASS of the street a drive is on at `metres`, for the traffic model.
 *
 * The same walk `streetAt` does, one field over: a motorway carries more traffic
 * than a residential street at the same hour. A segment that names no class does
 * not ERASE the road it belongs to — an unknown stretch of a primary is still on
 * a primary — which is the one difference from the name lookup above.
 */
export function roadClassAt(segments: RoamSegment[], metres: number): string | null {
  let highway: string | null = segments[0]?.highway ?? null;
  for (const segment of segments) {
    if (segment.fromM > metres) {
      break;
    }
    if (segment.highway) {
      highway = segment.highway;
    }
  }
  return highway;
}

/**
 * What a roam actually produced, in one sentence.
 *
 * Five outcomes and five sentences: a road, the street this box stored from an
 * earlier read (dated, because the map was not asked), a service that ANSWERED and holds
 * no drivable way, a service that did not answer at all, and a service that
 * answered to say it is at capacity. Calling the last two "no road here" sends a
 * person looking for coverage that was never asked about (bench 2026-11-24: the
 * second press in a minute was refused and the page claimed OpenStreetMap had
 * nothing within 120 m of a downtown Phoenix corner), and "did not answer" for a
 * 502 reads as a broken box rather than a public service having a bad hour.
 */
export function roamNote(
  outcome: RoamOutcome,
  road: {
    name: string | null;
    highway: string | null;
    segments?: RoamSegment[];
    startDistanceM?: number;
  } | null,
  options: {
    /** When the street being replayed was read from OpenStreetMap. */
    savedAtMs?: number | null;
    /** How long until this page asks again by itself, if it will. */
    retryInMs?: number | null;
  } = {},
): string {
  if ((outcome === 'road' || outcome === 'stored' || outcome === 'saved') && road) {
    const streets = roadStreetNames(road);
    const label = !streets.length
      ? 'an unnamed road'
      : streets.length <= 2
        ? streets.join(', then ')
        : `${streets[0]}, then ${streets.length - 1} more streets`;
    const kind = road.highway ? ` (${road.highway.replace(/_/g, ' ')})` : '';
    if (outcome === 'stored') {
      // The map was not asked this time: the street is what this box read
      // before, so it is dated and says so rather than reading like a fresh
      // answer — and the press that asks anyway is named, because a rebuilt
      // junction is exactly what a person would be looking at it for.
      const when = options.savedAtMs
        ? ` on ${new Date(options.savedAtMs).toISOString().slice(0, 10)}`
        : '';
      return `${label}${kind} from OpenStreetMap${when} — read here before and reused, so the map service was not asked again. Read this street again to re-query it; no Mapillary pictures here, so the city view only.`;
    }
    if (outcome === 'saved') {
      // A replayed street is a fact about the LAST time this corner got an
      // answer, so it is dated rather than presented as what the map says now.
      const day = options.savedAtMs
        ? ` on ${new Date(options.savedAtMs).toISOString().slice(0, 10)}`
        : '';
      return `${label}${kind} — saved from OpenStreetMap${day}, because the service is not answering now. The buildings are real and this is the street this corner had then.`;
    }
    // The fetch ring reaches further than the road has to be, so a road can be
    // found a street away. Saying how far it starts is the difference between
    // a drive and a car that teleported.
    const away =
      road.startDistanceM && road.startDistanceM > FREE_ROAM.nearM
        ? ` — the nearest one is ${Math.round(road.startDistanceM)} m from the point you typed`
        : '';
    return `${label}${kind} from OpenStreetMap${away} — no Mapillary pictures here, so the city view only.`;
  }
  if (outcome === 'no-road') {
    return `a straight line from the point you typed — OpenStreetMap has no drivable road within ${FREE_ROAM.radiusM} m, so the buildings are real and the route is not.`;
  }
  // A service that is at capacity or silent is not a fact about the road, and
  // the retry sentence is only printed when one is really armed.
  const retry = options.retryInMs
    ? ` Asks again on its own in ${Math.round(options.retryInMs / 1000)} s, so no press is needed.`
    : '';
  if (outcome === 'busy') {
    return `a straight line from the point you typed — OpenStreetMap's query service is at capacity right now, so this is not a road. Press Roam again in a minute.${retry}`;
  }
  return `a straight line from the point you typed — OpenStreetMap's query service did not answer, so this is not a road. Press Roam again in a minute.${retry}`;
}

/**
 * Whether a roam's automatic retry is still worth making.
 *
 * A retry exists to replace a drive nobody has BEGUN: the page opened (or a
 * preset was pressed) while the public service was down, so a straight line is
 * standing in for a road. A drive the person has moved is theirs — restarting
 * it puts the car back at 0, resets the camera to the hood and re-runs the whole
 * roam under their hands. MEASURED (bench 2026-12-01, media-box, 0.2.874): a
 * `drive-city` run's own video shows the note promising "Asks again on its own
 * in 45 s" and then "in 90 s" while the camera chip went chase -> hood with no
 * press, because the armed retry had arrived mid-drive; the same seconds threw
 * away the distance the car had covered. The press that failed (`aria-pressed`
 * still false after the second one) landed on the drive the retry had reset.
 */
export function roamRetryWanted(travelledMetres: number, looking = false): boolean {
  // A LOOK counts as use too, and that half was missing: the camera can be
  // turned to the horizon, to the ground and all the way round without the car
  // moving, so the travelled check alone let the armed retry restart the drive
  // under a viewer's hands and snap the look back down the road (bench
  // 2026-12-02, the night probe: free look went off by itself mid-turn at the
  // Eiffel Tower, `lookActive` cleared by `startDrive`). A look in progress is
  // somebody using this page even at zero metres.
  return !looking && !(travelledMetres > 0);
}
