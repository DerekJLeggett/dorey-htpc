/**
 * The pure half of the AZ 511 traffic layer on `/world`.
 *
 * Cameras are points with a still image and road-weather stations are points
 * with a level of grip, so both become GeoJSON sources and a circle layer; the
 * only prose here is what a popup says. A weather station carries no roadway or
 * location — the API ties it to a camera by `source_id`, and the camera's name
 * is the only address it has.
 */
import type { Feature, FeatureCollection, LineString, Point } from 'geojson';
import type {
  ExpressionSpecification,
  FilterSpecification,
  LayerSpecification,
} from 'maplibre-gl';

import type {
  Az511Camera,
  Az511TrafficEvent,
  Az511WeatherStation,
} from '../models/az511.model';

// ---------------------------------------------------------------------------
// Alerts: the agency's own notices, which name regions and never a point
// ---------------------------------------------------------------------------

/** How long a headline is allowed to be before it is cut at a word. */
export const ALERT_HEADLINE_MAX = 180;

/** The least an alert needs to be drawn as a warning. */
export interface RoadAlert {
  message: string;
  regions: readonly string[];
  start_ms: number | null;
  end_ms: number | null;
  high_importance: boolean;
}

/**
 * The alerts in force at `nowMs`, the ones a driver should be told about first.
 *
 * An alert carries no coordinate — only the counties it affects — so there is
 * nothing to place and nothing to price by distance. What the stamps DO answer
 * is whether it is in force: a start in the future is not news yet and an end
 * that has passed is over. High importance leads, then the newest start, so a
 * closure notice outranks a routine reminder.
 */
export function activeAlerts<T extends RoadAlert>(alerts: readonly T[], nowMs: number): T[] {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  return (alerts ?? [])
    .filter((alert) => {
      if (!alert.message.trim()) return false;
      if (alert.start_ms !== null && Number.isFinite(alert.start_ms) && alert.start_ms > now) {
        return false;
      }
      if (alert.end_ms !== null && Number.isFinite(alert.end_ms) && alert.end_ms <= now) {
        return false;
      }
      return true;
    })
    .sort(
      (left, right) =>
        Number(right.high_importance) - Number(left.high_importance) ||
        (right.start_ms ?? 0) - (left.start_ms ?? 0),
    );
}

/** The alert's message on one line, cut at a word rather than mid-word. */
export function alertHeadline(alert: { message: string }): string {
  const clean = (alert.message ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= ALERT_HEADLINE_MAX) {
    return clean;
  }
  const cut = clean.lastIndexOf(' ', ALERT_HEADLINE_MAX);
  return `${clean.slice(0, cut > 60 ? cut : ALERT_HEADLINE_MAX).trimEnd()}…`;
}

/** `Maricopa, Pinal +12 more`, or null when the alert named no region. */
export function alertRegionsText(alert: { regions: readonly string[] }): string | null {
  const regions = (alert.regions ?? []).map((region) => region.trim()).filter(Boolean);
  if (!regions.length) {
    return null;
  }
  const shown = regions.slice(0, 3).join(', ');
  return regions.length > 3 ? `${shown} +${regions.length - 3} more` : shown;
}

/**
 * `until Nov 30, 4:11 PM`, or null when the notice carries no end.
 *
 * The window is the only part of an alert that says whether it is news, so the
 * wording lives here rather than on each page that draws it: `/world` and
 * `/drive` cannot word one deadline two ways, and a missing stamp says nothing
 * instead of inventing a time.
 */
export function alertUntilText(endMs: number | null | undefined): string | null {
  if (typeof endMs !== 'number' || !Number.isFinite(endMs) || endMs <= 0) {
    return null;
  }
  return `until ${new Date(endMs).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })}`;
}

export const CAMERA_SOURCE_ID = 'az511-cameras';
export const WEATHER_SOURCE_ID = 'az511-weather';
export const EVENT_SOURCE_ID = 'az511-events';
export const CAMERA_LAYER_ID = `${CAMERA_SOURCE_ID}-dots`;
export const CAMERA_CLUSTER_LAYER_ID = `${CAMERA_SOURCE_ID}-clusters`;
export const CAMERA_CLUSTER_COUNT_LAYER_ID = `${CAMERA_SOURCE_ID}-cluster-count`;
export const WEATHER_LAYER_ID = `${WEATHER_SOURCE_ID}-dots`;
export const EVENT_LAYER_ID = `${EVENT_SOURCE_ID}-dots`;

/** A cluster carries `point_count`; a real camera never does. */
const IS_CLUSTER = ['has', 'point_count'] as unknown as FilterSpecification;
const IS_CAMERA = ['!', ['has', 'point_count']] as unknown as FilterSpecification;

export type GripTone = 'good' | 'fair' | 'poor' | 'unknown';

/**
 * The station's own words folded onto three tones. Poor is tested first: a
 * grip reported as "not good — ice" carries the word good and is not good.
 */
export function gripTone(grip: string | null | undefined): GripTone {
  const text = (grip ?? '').trim().toLowerCase();
  if (!text) return 'unknown';
  if (
    ['poor', 'ice', 'icy', 'snow', 'slush', 'closed', 'hazard'].some((word) =>
      text.includes(word),
    )
  ) {
    return 'poor';
  }
  if (['fair', 'wet', 'damp', 'slippery'].some((word) => text.includes(word))) {
    return 'fair';
  }
  if (['good', 'dry', 'clear'].some((word) => text.includes(word))) return 'good';
  return 'unknown';
}

export function tempText(fahrenheit: number | null | undefined): string | null {
  if (typeof fahrenheit !== 'number' || !Number.isFinite(fahrenheit)) return null;
  return `${fahrenheit.toFixed(1)} °F`;
}

/** The weather station's own camera, which is where its name lives. */
export function cameraNameFor(
  station: Az511WeatherStation,
  cameras: Az511Camera[],
): string | null {
  if (!station.source_id) return null;
  const match = cameras.find((camera) => camera.source_id === station.source_id);
  return match ? match.name : null;
}

export function stationName(
  station: Az511WeatherStation,
  cameras: Az511Camera[],
): string {
  return cameraNameFor(station, cameras) ?? `Weather station ${station.id}`;
}

/** `Good grip · air 96.6 °F · surface 114.8 °F · wind 7.2 mph SW · 24% humidity`. */
export function weatherLine(
  station: Az511WeatherStation,
  cameras: Az511Camera[] = [],
): string {
  const pieces: string[] = [`${stationName(station, cameras)}`];
  if (station.grip) pieces.push(`${station.grip} grip`);
  const air = tempText(station.air_f);
  if (air) pieces.push(`air ${air}`);
  const surface = tempText(station.surface_f);
  if (surface) pieces.push(`surface ${surface}`);
  if (typeof station.wind_mph === 'number') {
    const direction = station.wind_dir ? ` ${station.wind_dir}` : '';
    pieces.push(`wind ${station.wind_mph.toFixed(1)} mph${direction}`);
  }
  if (typeof station.humidity_pct === 'number') {
    pieces.push(`${Math.round(station.humidity_pct)}% humidity`);
  }
  if (pieces.length === 1) pieces.push('no reading from this station');
  return pieces.join(' · ');
}

export function cameraLine(camera: Az511Camera): string {
  const pieces = [camera.roadway, camera.direction].filter(
    (piece) => !!piece && piece.trim() && piece.trim().toLowerCase() !== 'unknown',
  );
  return pieces.length ? pieces.join(' · ') : `Camera ${camera.id}`;
}

/** "5 min ago" — the weather API stamps seconds, the shell hands over ms. */
export function freshness(updatedMs: number | null, now: number = Date.now()): string {
  if (!updatedMs || !Number.isFinite(updatedMs)) return 'time not recorded';
  const seconds = Math.max(0, Math.round((now - updatedMs) / 1000));
  if (seconds < 120) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} h ago`;
}

/**
 * Great-circle miles between two points (haversine).
 *
 * The API gives latitude/longitude only, and "is there a camera on my route?"
 * is a distance question — so the panel measures it rather than asking the
 * service for a lookup it does not offer.
 */
export function distanceMiles(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
  // 3,958.7613 mi is the mean Earth radius; a camera's own lat/lon is not more
  // precise than that.
  return 3958.7613 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface NearbyCamera {
  camera: Az511Camera;
  miles: number;
}

/**
 * How many rows the list prints. Downtown Phoenix sits inside 355 cameras'
 * 25-mile radius (`camerasWithin`, bench 2026-11-23), and the panel is a route
 * check rather than an atlas — so the note NAMES what it left out instead of
 * the list presenting forty as the total.
 */
export const NEAR_LIMIT = 40;

function sortedNear(
  cameras: Az511Camera[],
  lat: number,
  lon: number,
  miles: number,
): NearbyCamera[] {
  return cameras
    .filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lon))
    .map((camera) => ({ camera, miles: distanceMiles(lat, lon, camera.lat, camera.lon) }))
    .filter((row) => row.miles <= miles)
    .sort((left, right) => left.miles - right.miles);
}

/** How many cameras are inside the radius — the total the note quotes. */
export function camerasWithin(
  cameras: Az511Camera[],
  lat: number,
  lon: number,
  miles = 25,
): number {
  return sortedNear(cameras, lat, lon, miles).length;
}

/**
 * The cameras within `miles` of a point, nearest first, at most `limit`.
 *
 * Sorted by distance rather than by the feed's own order, because the list is
 * read as "what will I pass next". A camera with no usable coordinate is never
 * in it.
 */
export function nearestCameras(
  cameras: Az511Camera[],
  lat: number,
  lon: number,
  options: { miles?: number; limit?: number } = {},
): NearbyCamera[] {
  return sortedNear(cameras, lat, lon, options.miles ?? 25).slice(
    0,
    options.limit ?? NEAR_LIMIT,
  );
}

/**
 * `0.86 mi` / `12.3 mi`.
 *
 * Two decimals under ten miles on purpose: four cameras along one tunnel are
 * four real rows (the feed names them all "I-10 @Tunnel EB") 0.1 mi apart, and
 * a list that prints `0.9 mi` twice reads as one camera listed twice.
 */
export function milesText(miles: number): string {
  if (!Number.isFinite(miles)) return '';
  return `${miles < 10 ? miles.toFixed(2) : miles.toFixed(1)} mi`;
}

export interface RouteCamera {
  camera: Az511Camera;
  /** Miles off the straight line between the two points. */
  milesOff: number;
  /** Miles from the start, so the list reads in the order you pass them. */
  milesAlong: number;
}

/**
 * The cameras within `miles` of the straight line from `from` to `to`, in the
 * order a driver passes them.
 *
 * The distance to a SEGMENT comes from three great-circle distances (the law
 * of cosines gives the position along it, the right triangle gives the
 * offset), so a camera BEHIND the start or PAST the destination is never "0.2
 * mi from the route" — a route check that listed yesterday's cameras would be
 * wrong on every trip. Two identical points are not a route and answer [].
 */
export function routeCameras(
  cameras: Az511Camera[],
  from: RoutePoint,
  to: RoutePoint,
  options: { miles?: number; limit?: number } = {},
): RouteCamera[] {
  return pathCameras(cameras, [from, to], options);
}

/**
 * The same check along a PATH: a straight line is the two-vertex case, and a
 * driving route is its every bend.
 *
 * Each leg is priced with the three-distance arithmetic above, and a camera is
 * kept at its NEAREST leg — so a camera beside the second bend is not "30 mi
 * from the route" because the first leg is far away. `milesAlong` accumulates
 * along the whole path, which keeps the list in the order a driver passes it
 * (`travelled` is added at the top of the loop, so a leg the camera misses
 * still advances the position).
 */
export function pathCameras(
  cameras: Az511Camera[],
  points: RoutePoint[],
  options: { miles?: number; limit?: number } = {},
): RouteCamera[] {
  if (points.length < 2) return [];
  const width = options.miles ?? 2;
  const spans: number[] = [];
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const span = distanceMiles(
      points[index - 1].lat,
      points[index - 1].lon,
      points[index].lat,
      points[index].lon,
    );
    if (!Number.isFinite(span)) return [];
    spans.push(span);
    total += span;
  }
  if (total < 0.1) return [];
  const out: RouteCamera[] = [];
  for (const camera of cameras) {
    if (!Number.isFinite(camera.lat) || !Number.isFinite(camera.lon)) continue;
    let bestOff = Number.POSITIVE_INFINITY;
    let bestAlong = Number.POSITIVE_INFINITY;
    let travelled = 0;
    for (let index = 1; index < points.length; index += 1) {
      const span = spans[index - 1];
      const base = travelled;
      travelled += span;
      if (span < 1e-6) continue;
      const from = points[index - 1];
      const to = points[index];
      const toStart = distanceMiles(from.lat, from.lon, camera.lat, camera.lon);
      const toEnd = distanceMiles(camera.lat, camera.lon, to.lat, to.lon);
      const along = (toStart * toStart + span * span - toEnd * toEnd) / (2 * span);
      // A hair either side of a leg is floating point, not a camera in the next
      // county: clamp, and drop only what is really outside that leg.
      if (!Number.isFinite(along) || along < -0.05 || along > span + 0.05) continue;
      const clamped = Math.min(span, Math.max(0, along));
      const off = Math.sqrt(Math.max(0, toStart * toStart - clamped * clamped));
      if (off < bestOff) {
        bestOff = off;
        bestAlong = base + clamped;
      }
    }
    if (bestOff > width) continue;
    out.push({ camera, milesOff: bestOff, milesAlong: bestAlong });
  }
  out.sort(
    (left, right) =>
      left.milesAlong - right.milesAlong || left.milesOff - right.milesOff,
  );
  return out.slice(0, options.limit ?? NEAR_LIMIT);
}

export const ROUTE_SOURCE_ID = 'az511-route';
export const ROUTE_LAYER_ID = `${ROUTE_SOURCE_ID}-line`;

/** One vertex of a route: two points for a straight check, every bend for a road. */
export interface RoutePoint {
  lat: number;
  lon: number;
}

/**
 * The line the corridor was measured around.
 *
 * A list of cameras "within 2 mi of the route" names a route nobody can see, so
 * the press also draws the ground it measured: two points for the straight
 * check, or every vertex of the driving route OSRM answered.
 */
export function routeCollection(points: RoutePoint[]): FeatureCollection<LineString> {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: points.map((point) => [point.lon, point.lat]),
        },
      },
    ],
  };
}

/** Cyan dashed, so it reads as a measured line rather than a road. */
export function routeLayer(): LayerSpecification {
  return {
    id: ROUTE_LAYER_ID,
    type: 'line',
    source: ROUTE_SOURCE_ID,
    paint: {
      'line-color': '#38bdf8',
      'line-width': 2.5,
      'line-dasharray': [2, 1.5],
    },
  };
}

export interface RouteTrip {
  name: string;
  toLat: number;
  toLon: number;
  /** The corridor width that was checked, in miles. */
  miles: number;
  /** Was the corridor following roads? Saved with the trip, so a press replays it. */
  roads?: boolean;
  /**
   * Where the trip STARTS, when the map knew it at save time.
   *
   * A trip is a journey, not just a destination: without this a press from the
   * sofa checks a corridor from wherever the map happens to be, which is a
   * different drive. A trip saved before this existed (or from a map with no
   * centre yet) still starts at the map's centre.
   */
  fromLat?: number;
  fromLon?: number;
  /**
   * What the LAST check of this trip answered: the route's own length and the
   * corridor's total (not the 40 rows the panel draws). A fact about a check,
   * never an estimate from the corridor width — the dashboard chip and the
   * row print only what the shell really answered.
   */
  lastMiles?: number;
  lastCameras?: number;
  lastCheckedMs?: number;
}

export const ROUTE_TRIPS_MAX = 12;

/**
 * A stored trip list, tolerant of a missing or half-written value: a page must
 * open on a box whose localStorage holds yesterday's shape.
 */
export function parseRouteTrips(text: string | null | undefined): RouteTrip[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: RouteTrip[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'].trim() : '';
    const toLat = Number(record['toLat']);
    const toLon = Number(record['toLon']);
    const miles = Number(record['miles']);
    if (!name || !Number.isFinite(toLat) || !Number.isFinite(toLon)) continue;
    const fromLat = Number(record['fromLat']);
    const fromLon = Number(record['fromLon']);
    const lastMiles = Number(record['lastMiles']);
    const lastCameras = Number(record['lastCameras']);
    const lastCheckedMs = Number(record['lastCheckedMs']);
    out.push({
      name,
      toLat,
      toLon,
      miles: Number.isFinite(miles) && miles > 0 ? miles : 2,
      ...(record['roads'] === true ? { roads: true } : {}),
      // The start is a PAIR or nothing: half a coordinate names no place.
      ...(Number.isFinite(fromLat) && Number.isFinite(fromLon)
        ? { fromLat, fromLon }
        : {}),
      ...(Number.isFinite(lastMiles) && lastMiles > 0 ? { lastMiles: Math.round(lastMiles) } : {}),
      ...(Number.isFinite(lastCameras) && lastCameras >= 0
        ? { lastCameras: Math.round(lastCameras) }
        : {}),
      ...(Number.isFinite(lastCheckedMs) && lastCheckedMs > 0
        ? { lastCheckedMs }
        : {}),
    });
  }
  return out.slice(0, ROUTE_TRIPS_MAX);
}

/** One row per NAME (case-insensitive), the newest first, capped. */
export function upsertRouteTrip(trips: RouteTrip[], trip: RouteTrip): RouteTrip[] {
  const key = trip.name.trim().toLowerCase();
  const name = trip.name.trim();
  const rest = trips.filter((row) => row.name.trim().toLowerCase() !== key);
  return [{ ...trip, name }, ...rest].slice(0, ROUTE_TRIPS_MAX);
}

/**
 * A trip being EDITED: the same row, under its (possibly new) name.
 *
 * Saving an edit has two facts a plain upsert gets wrong. A RENAME would leave
 * the old row behind, because the list is keyed by name — so the row the edit
 * started from is removed by its PREVIOUS name. And the last check's numbers
 * are a fact about the drive that was measured: they ride along only when the
 * end point has not moved, because a re-pointed trip has not been checked at
 * all and quoting yesterday's cameras for a different destination is a claim
 * nothing supports.
 */
export function replaceRouteTrip(
  trips: RouteTrip[],
  previousName: string,
  trip: RouteTrip,
): RouteTrip[] {
  const key = previousName.trim().toLowerCase();
  const previous = trips.find((row) => row.name.trim().toLowerCase() === key) ?? null;
  const sameEnd =
    previous !== null &&
    Math.abs(previous.toLat - trip.toLat) < 1e-6 &&
    Math.abs(previous.toLon - trip.toLon) < 1e-6;
  const carried: Partial<RouteTrip> =
    sameEnd && previous
      ? {
          ...(previous.lastMiles !== undefined && trip.lastMiles === undefined
            ? { lastMiles: previous.lastMiles }
            : {}),
          ...(previous.lastCameras !== undefined && trip.lastCameras === undefined
            ? { lastCameras: previous.lastCameras }
            : {}),
          ...(previous.lastCheckedMs !== undefined && trip.lastCheckedMs === undefined
            ? { lastCheckedMs: previous.lastCheckedMs }
            : {}),
        }
      : {};
  return upsertRouteTrip(
    trips.filter((row) => row !== previous),
    { ...trip, ...carried },
  );
}

/**
 * The trip a SPOKEN name means.
 *
 * Exact name first, then a trip whose name carries every word asked for
 * ("Tucson" is "Phoenix to Tucson"), then a unique start of a name. Anything
 * else is null — measuring the wrong drive is a fact nobody asked for, so the
 * caller ASKS instead of guessing.
 */
export function matchRouteTrip(trips: RouteTrip[], wanted: string): RouteTrip | null {
  const key = wanted.trim().toLowerCase();
  if (!key) return null;
  const exact = trips.find((trip) => trip.name.trim().toLowerCase() === key);
  if (exact) return exact;
  const words = key.split(/\s+/).filter(Boolean);
  const mentioned = trips.filter((trip) => {
    const name = trip.name.toLowerCase();
    return words.every((word) =>
      new RegExp(
        `(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`,
      ).test(name),
    );
  });
  if (mentioned.length === 1) return mentioned[0];
  if (mentioned.length > 1) return null;
  const prefixed = trips.filter((trip) => trip.name.trim().toLowerCase().startsWith(key));
  return prefixed.length === 1 ? prefixed[0] : null;
}

/**
 * The trips a spoken list of names means, in the order they were said.
 *
 * "Phoenix to Tucson and Flagstaff" and "Tucson, Flagstaff" are one question:
 * the planner writes both names into one string, and the separators it reaches
 * for are commas, `and`, `vs`/`versus`. Each phrase is resolved by
 * `matchRouteTrip`, so a shortened name still finds its row and an unknown word
 * resolves nothing rather than becoming a trip.
 */
export function matchRouteTrips(trips: RouteTrip[], text: string): RouteTrip[] {
  const chunks = text
    .split(/\s*(?:,|;|\+|&|\band\b|\bvs\.?\b|\bversus\b)\s*/i)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  const out: RouteTrip[] = [];
  for (const chunk of chunks) {
    const hit = matchRouteTrip(trips, chunk);
    if (hit && !out.some((row) => row.name === hit.name)) out.push(hit);
  }
  return out;
}

/** Third-party text goes into popup HTML, so it is escaped, not trusted. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A URL the popup may use as an image.
 *
 * The shell hands back a LOCAL file — `asset://…` on Linux/macOS, the same
 * protocol at `http://asset.localhost/…` on Windows, and the LAN gateway's
 * `/__lan/asset/…` for a browser tab — so an https-only test rejected every
 * still this app had just cached (bench 2026-11-23: the cache answered with a
 * real path and the popup still said no picture). A remote still is https or
 * nothing: `javascript:` and a plain-http remote are never rendered.
 */
export function safeImageUrl(url: string | null | undefined): string | null {
  const text = (url ?? '').trim();
  if (!text) return null;
  if (/^asset:\/\//i.test(text)) return text;
  if (/^https?:\/\/asset\.localhost\//i.test(text)) return text;
  if (text.startsWith('/__lan/asset/')) return text;
  if (/^https:\/\//i.test(text)) return text;
  return null;
}

function point(
  lon: number,
  lat: number,
  properties: Record<string, string | number | null>,
): Feature<Point> {
  return { type: 'Feature', properties, geometry: { type: 'Point', coordinates: [lon, lat] } };
}

export function cameraCollection(cameras: Az511Camera[]): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: cameras
      .filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lon))
      .map((camera) =>
        point(camera.lon, camera.lat, {
          id: camera.id,
          name: camera.name,
          roadway: camera.roadway,
          direction: camera.direction,
          image: safeImageUrl(camera.image_url),
        }),
      ),
  };
}

/**
 * The stills pinned ON the map, at each camera's own position.
 *
 * A still is the one AZ 511 fact a dot cannot show, and pressing 644 dots to
 * find out what a road looks like is the wrong shape for a map. The page pins a
 * small picture at every camera in view once it is zoomed in far enough for
 * pictures to be places rather than a mosaic.
 *
 * The selection is pure so the cap and the ordering are testable. The cap is
 * small on purpose: each still is a decoded 1920x1080 JPEG, and the middle of
 * the screen is what a person is looking at, so the nearest cameras to it win.
 */
export const CAMERA_PHOTO_MAX = 24;
export const CAMERA_PHOTO_MIN_ZOOM = 11;

export interface MapBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

function squaredOffset(camera: Az511Camera, lat: number, lon: number): number {
  const dLat = camera.lat - lat;
  const dLon = (camera.lon - lon) * Math.cos((lat * Math.PI) / 180);
  return dLat * dLat + dLon * dLon;
}

/**
 * The cameras whose stills belong on the map right now: inside the view, with a
 * usable https still, nearest the view's centre first, at most `limit`.
 *
 * A view that crossed the antimeridian wraps — MapLibre's `getBounds` reports
 * `west > east` there — so the longitude test is the one place that has to
 * handle it, or the map empties east of Fiji.
 */
export function camerasInView(
  cameras: Az511Camera[],
  bounds: MapBounds,
  limit = CAMERA_PHOTO_MAX,
): Az511Camera[] {
  const centreLat = (bounds.south + bounds.north) / 2;
  const centreLon = (bounds.west + bounds.east) / 2;
  const inside = cameras.filter(
    (camera) =>
      Number.isFinite(camera.lat) &&
      Number.isFinite(camera.lon) &&
      !!safeImageUrl(camera.image_url) &&
      camera.lat >= bounds.south &&
      camera.lat <= bounds.north &&
      (bounds.west <= bounds.east
        ? camera.lon >= bounds.west && camera.lon <= bounds.east
        : camera.lon >= bounds.west || camera.lon <= bounds.east),
  );
  inside.sort(
    (left, right) =>
      squaredOffset(left, centreLat, centreLon) -
      squaredOffset(right, centreLat, centreLon),
  );
  return inside.slice(0, Math.max(0, limit));
}

export function eventCollection(events: Az511TrafficEvent[]): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: (events ?? [])
      .filter((event) => Number.isFinite(event.lat) && Number.isFinite(event.lon))
      .map((event) =>
        point(event.lon, event.lat, {
          id: event.id,
          roadway: event.roadway,
          direction: event.direction,
          closure: event.closure ? 1 : 0,
        }),
      ),
  };
}

/** `I-10 · Eastbound`, or `Traffic event 12` when the feed named no road. */
export function eventLine(event: Az511TrafficEvent): string {
  const pieces = [event.roadway, event.direction].filter(
    (piece) => !!piece && piece.trim() && piece.trim().toLowerCase() !== 'unknown',
  );
  return pieces.length ? pieces.join(' · ') : `Traffic event ${event.id}`;
}

/** Red for a road that is shut, amber for every other incident. */
export function eventLayers(): LayerSpecification[] {
  const closed = ['==', ['get', 'closure'], 1] as unknown as ExpressionSpecification;
  return [
    {
      id: EVENT_LAYER_ID,
      type: 'circle',
      source: EVENT_SOURCE_ID,
      paint: {
        'circle-radius': ['case', closed, 10, 7] as unknown as ExpressionSpecification,
        'circle-color': ['case', closed, '#dc2626', '#f59e0b'] as unknown as ExpressionSpecification,
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    },
  ];
}

/**
 * A traffic event's popup: what happened, where, how many lanes and when it
 * was last reported. The feed's words are escaped, never trusted as HTML.
 */
export function eventPopupHtml(event: Az511TrafficEvent): string {
  const label = event.closure ? 'Road closed' : 'Traffic incident';
  const tone = event.closure ? 'poor' : 'fair';
  const rows: string[] = [];
  if (event.lanes) rows.push(event.lanes);
  const updated = freshness(event.updated_ms ?? event.reported_ms);
  if (updated !== 'time not recorded') rows.push(`Updated ${updated}`);
  const until = alertUntilText(event.ends_ms);
  if (until) rows.push(until);
  const description = event.description.trim()
    ? `<p class="az511-popup__meta">${escapeHtml(event.description)}</p>`
    : '';
  const details = rows.length
    ? `<p class="az511-popup__meta">${escapeHtml(rows.join(' · '))}</p>`
    : '';
  return `<div class="az511-popup">
    <strong>${escapeHtml(eventLine(event))}</strong>
    <p class="az511-popup__grip az511-popup__grip--${tone}">${label}</p>
    ${description}
    ${details}
    <p class="az511-popup__note">AZ 511 traffic event · Arizona DOT</p>
  </div>`;
}

export function weatherCollection(
  stations: Az511WeatherStation[],
  cameras: Az511Camera[] = [],
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: stations
      .filter((station) => Number.isFinite(station.lat) && Number.isFinite(station.lon))
      .map((station) =>
        point(station.lon, station.lat, {
          id: station.id,
          name: stationName(station, cameras),
          grip: station.grip,
          tone: gripTone(station.grip),
          line: weatherLine(station, cameras),
        }),
      ),
  };
}

export function cameraLayers(): LayerSpecification[] {
  return [
    {
      id: CAMERA_LAYER_ID,
      type: 'circle',
      source: CAMERA_SOURCE_ID,
      // 644 cameras at state zoom are one blue smear unless they group; the
      // dots are what is left after a cluster breaks apart.
      filter: IS_CAMERA,
      paint: {
        'circle-radius': 6,
        'circle-color': '#0ea5e9',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    },
  ];
}

/**
 * The groups a camera layer shows before it shows cameras.
 *
 * Arizona carries 644 of them, so at a state-wide zoom every dot covers three
 * others and none can be pressed. MapLibre's own clustering (the source is
 * created with `cluster: true`) hands each group a `point_count` and a
 * `cluster_id`, and these two layers draw the count: a ring, and the number in
 * it. `text-font` is OpenFreeMap liberty's own stack, which is the style the
 * page draws with.
 */
export function cameraClusterLayers(): LayerSpecification[] {
  return [
    {
      id: CAMERA_CLUSTER_LAYER_ID,
      type: 'circle',
      source: CAMERA_SOURCE_ID,
      filter: IS_CLUSTER,
      paint: {
        'circle-color': '#0284c7',
        'circle-opacity': 0.9,
        'circle-radius': [
          'step',
          ['get', 'point_count'],
          14,
          20,
          18,
          100,
          24,
        ] as unknown as ExpressionSpecification,
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    },
    {
      id: CAMERA_CLUSTER_COUNT_LAYER_ID,
      type: 'symbol',
      source: CAMERA_SOURCE_ID,
      filter: IS_CLUSTER,
      layout: {
        'text-field': ['get', 'point_count_abbreviated'] as unknown as ExpressionSpecification,
        'text-size': 12,
        'text-font': ['Noto Sans Regular'],
      },
      paint: {
        'text-color': '#ffffff',
      },
    },
  ];
}

/** Green / amber / red / grey by the station's own grip, never invented. */
export function weatherLayers(): LayerSpecification[] {
  const colour = [
    'match',
    ['get', 'tone'],
    'good',
    '#22c55e',
    'fair',
    '#f59e0b',
    'poor',
    '#ef4444',
    '#94a3b8',
  ] as unknown as ExpressionSpecification;
  return [
    {
      id: WEATHER_LAYER_ID,
      type: 'circle',
      source: WEATHER_SOURCE_ID,
      paint: {
        'circle-radius': 7,
        'circle-color': colour,
        'circle-stroke-color': '#0f172a',
        'circle-stroke-width': 1.5,
      },
    },
  ];
}

/**
 * The camera's popup: name, road, and the still — which is a LOCAL file the
 * shell's artwork cache already downloaded (`imageUrl`), never a remote `<img>`
 * a page could be tracked by. With no picture, it says so instead of leaving an
 * empty box.
 */
/** The station's readings, in the order a person reads them. */
function weatherRows(station: Az511WeatherStation): string[] {
  const rows: string[] = [];
  const air = tempText(station.air_f);
  const surface = tempText(station.surface_f);
  if (air) rows.push(`Air ${air}`);
  if (surface) rows.push(`Surface ${surface}`);
  if (typeof station.wind_mph === 'number') {
    rows.push(
      `Wind ${station.wind_mph.toFixed(1)} mph${station.wind_dir ? ` ${station.wind_dir}` : ''}`,
    );
  }
  if (typeof station.max_wind_mph === 'number') {
    rows.push(`Gusts ${station.max_wind_mph.toFixed(1)} mph`);
  }
  if (typeof station.humidity_pct === 'number') {
    rows.push(`Humidity ${Math.round(station.humidity_pct)}%`);
  }
  return rows;
}

/**
 * ONE popup for a site, because a road-weather station sits ON its camera's
 * own site: a per-layer handler meant the camera circle won the click and the
 * station's readings could never be opened at all (bench 2026-11-23, both
 * layers on). One press answers everything known about that spot — the still
 * and the readings — and neither half hides the other.
 */
export function sitePopupHtml(options: {
  name: string;
  camera?: Az511Camera | null;
  station?: Az511WeatherStation | null;
  imageUrl?: string | null;
}): string {
  const camera = options.camera ?? null;
  const station = options.station ?? null;
  const image = safeImageUrl(options.imageUrl);
  const picture = image
    ? `<img src="${escapeHtml(image)}" alt="Camera still: ${escapeHtml(options.name)}" />`
    : camera
      ? `<p class="az511-popup__note">No picture was returned for this camera (its view is disabled, or the still could not be fetched).</p>`
      : '';
  const road = camera
    ? `<p class="az511-popup__meta">${escapeHtml(cameraLine(camera))}</p>`
    : '';
  const grip = station?.grip
    ? `<p class="az511-popup__grip az511-popup__grip--${gripTone(station.grip)}">${escapeHtml(
        station.grip,
      )} grip</p>`
    : '';
  const rows = station ? weatherRows(station) : [];
  const readings = rows.length
    ? `<p class="az511-popup__meta">${escapeHtml(rows.join(' · '))}</p>`
    : '';
  const footer = station
    ? `Road weather · ${freshness(station.updated_ms)} · Arizona DOT`
    : 'Arizona DOT · az511.com';
  return `<div class="az511-popup">
    <strong>${escapeHtml(options.name)}</strong>
    ${road}
    ${grip}
    ${readings}
    ${picture}
    <p class="az511-popup__note">${escapeHtml(footer)}</p>
  </div>`;
}

export function cameraPopupHtml(camera: Az511Camera, imageUrl: string | null): string {
  return sitePopupHtml({ name: camera.name, camera, imageUrl });
}

export function weatherPopupHtml(
  station: Az511WeatherStation,
  cameras: Az511Camera[] = [],
  imageUrl: string | null = null,
): string {
  return sitePopupHtml({
    name: stationName(station, cameras),
    station,
    imageUrl,
  });
}
