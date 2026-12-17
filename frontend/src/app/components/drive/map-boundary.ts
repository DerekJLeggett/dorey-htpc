/**
 * The edge of a map: a corridor around its street.
 *
 * A map is the street plus the ground either side of it. The boundary is every
 * point within `MAP_RADIUS_M` of the route, not a circle around one middle: a
 * street that runs twenty miles would otherwise leave its own far end outside
 * the map, and a driver who took a side road would be timed out for being far
 * from a centre they can see. The room enforces the same corridor
 * (`routeAwayM` / `clampToRoute` in `host/room.mjs`), so the line the page draws
 * is the line the car is held at.
 *
 * Everything here is flat-earth arithmetic on purpose. It matches the room's
 * local frame, and a boundary is a gameplay line, not a survey.
 */
export interface MapPose {
  lat: number;
  lon: number;
}

/** Five statute miles: the map's reach either side of the street, in metres. */
export const MAP_RADIUS_M = 5 * 1609.344;
/**
 * A room (or the street it is handed) may pick a tighter or wider map.
 *
 * The settings sheet's own bounds (`services/map-radius.ts`) are the same one
 * and twenty miles. Kept as numbers here so this file stays a leaf module: the
 * Node tests load it directly, and an extensionless Angular import would not
 * resolve there.
 */
export const MAP_MIN_RADIUS_M = 1 * 1609.344;
export const MAP_MAX_RADIUS_M = 20 * 1609.344;
/**
 * The shoulder past the corridor: a fast car may carry a drift this far outside,
 * where the countdown starts. Past it the step is held, so "outside" is a
 * recoverable mistake rather than a hole in the map.
 */
export const MAP_MARGIN_M = 40;
/** How long a car may sit outside before the map brings it back. */
export const MAP_RETURN_MS = 5_000;
/** How close to the corridor edge counts as "at the edge" for the HUD. */
export const MAP_EDGE_NOTICE_M = 40;

const METRES_PER_DEGREE = 111_320;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function metresPerDegreeLon(lat: number): number {
  return METRES_PER_DEGREE * Math.max(0.01, Math.cos(toRadians(lat)));
}

/** Flat metres between two points, in the same frame the room uses. */
export function mapAwayM(a: MapPose, b: MapPose): number {
  const north = (b.lat - a.lat) * METRES_PER_DEGREE;
  const east = (b.lon - a.lon) * metresPerDegreeLon(a.lat);
  return Math.hypot(north, east);
}

/** The nearest point on the route's polyline, and how far away it is. */
export interface RouteNear {
  lat: number;
  lon: number;
  away: number;
  /** The segment it was found on, so a caller can tell a road from an end. */
  index: number;
}

/**
 * The closest point on the street to a pose.
 *
 * Segment projection, not vertex distance: the nearest road to a car between
 * two samples is the tarmac under it, and a corridor measured to the samples
 * would scallop along a long straight.
 */
export function nearestOnRoute(
  route: readonly MapPose[],
  point: MapPose,
): RouteNear | null {
  if (!route.length) {
    return null;
  }
  if (route.length === 1) {
    return { lat: route[0].lat, lon: route[0].lon, away: mapAwayM(route[0], point), index: 0 };
  }
  let best: RouteNear | null = null;
  for (let index = 1; index < route.length; index += 1) {
    const from = route[index - 1];
    const to = route[index];
    if (!Number.isFinite(from?.lat) || !Number.isFinite(to?.lat)) {
      continue;
    }
    const cos = metresPerDegreeLon(from.lat);
    const bx = (to.lon - from.lon) * cos;
    const by = (to.lat - from.lat) * METRES_PER_DEGREE;
    const px = (point.lon - from.lon) * cos;
    const py = (point.lat - from.lat) * METRES_PER_DEGREE;
    const length2 = bx * bx + by * by;
    const t = length2 <= 1e-9 ? 0 : Math.min(Math.max((px * bx + py * by) / length2, 0), 1);
    const lat = from.lat + (to.lat - from.lat) * t;
    const lon = from.lon + (to.lon - from.lon) * t;
    const away = Math.hypot(px - bx * t, py - by * t);
    if (!best || away < best.away) {
      best = { lat, lon, away, index };
    }
  }
  return best;
}

/** How far a pose is from the street, in metres: the corridor's own distance. */
export function routeAwayM(route: readonly MapPose[], point: MapPose): number {
  return nearestOnRoute(route, point)?.away ?? Infinity;
}

/**
 * The same pose, pulled back to the corridor's edge if it went past it.
 *
 * Radial projection from the nearest road point, so the tangential part of a
 * step survives: a car at the edge slides along it and keeps the nose it can
 * steer back in with. At the ends of the street the nearest point is an
 * endpoint, and the corridor closes as a half-disc.
 */
export function clampToRoute(
  route: readonly MapPose[],
  point: MapPose,
  radiusM: number,
): MapPose {
  const near = nearestOnRoute(route, point);
  if (!near || near.away <= radiusM) {
    return { lat: point.lat, lon: point.lon };
  }
  const cos = metresPerDegreeLon(near.lat);
  const north = (point.lat - near.lat) * METRES_PER_DEGREE;
  const east = (point.lon - near.lon) * cos;
  const away = Math.hypot(north, east) || 1;
  const scale = radiusM / away;
  return {
    lat: near.lat + (north * scale) / METRES_PER_DEGREE,
    lon: near.lon + (east * scale) / cos,
  };
}

/** The bearing from a car to the nearest road: the way back into the map. */
export function routeBearing(route: readonly MapPose[], point: MapPose): number | null {
  const near = nearestOnRoute(route, point);
  if (!near) {
    return null;
  }
  const north = (near.lat - point.lat) * METRES_PER_DEGREE;
  const east = (near.lon - point.lon) * metresPerDegreeLon(point.lat);
  if (Math.hypot(north, east) < 0.5) {
    return null;
  }
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}

interface Heading {
  east: number;
  north: number;
}

/** What the HUD's edge chip needs: where the street is, and how near the edge. */
export interface EdgeGuidance {
  /** `near` and `outside` are the states where the arrow points at the street. */
  level: 'far' | 'near' | 'outside';
  /** Metres from the car to the street's centre line. */
  streetM: number;
  /** Degrees the street lies off the nose: 0 ahead, +90 to the right. */
  off: number;
}

/**
 * The street, relative to the car's nose.
 *
 * The chip's arrow is drawn on the SCREEN, and this page's map is car-up (the
 * camera bears down the nose), so an arrow turned by an ABSOLUTE compass
 * bearing points somewhere else entirely: a car heading east with its street to
 * the south had the arrow at the top of the screen. `off` is the rotation the
 * arrow actually needs, and it is also the one number that says "turn left"
 * without asking a driver to hold a compass in their head. Null when there is no
 * street to point at.
 */
export function edgeGuidance(input: {
  awayM: number;
  radiusM: number;
  toRoad: number | null;
  bearing: number;
}): EdgeGuidance | null {
  if (
    input.toRoad === null ||
    !Number.isFinite(input.toRoad) ||
    !Number.isFinite(input.awayM) ||
    !Number.isFinite(input.radiusM)
  ) {
    return null;
  }
  const room = input.radiusM - input.awayM;
  const bearing = Number.isFinite(input.bearing) ? input.bearing : 0;
  return {
    level: room <= 0 ? 'outside' : room <= MAP_EDGE_NOTICE_M ? 'near' : 'far',
    streetM: Math.max(0, input.awayM),
    off: ((input.toRoad - bearing + 540) % 360) - 180,
  };
}

/** The steering word for an edge angle: the arrow's meaning in one word. */
export type EdgeTurn = 'ahead' | 'right' | 'behind' | 'left';

/**
 * Which way the street is, in words.
 *
 * The arrow is exact and unreadable at a glance — a driver mid-corner needs the
 * word beside it. The end bands are generous (a street 20° off the nose is
 * ahead, not a turn) because a word that flickers between two bands is worse
 * than a coarse one.
 */
export function edgeTurnWord(off: number): EdgeTurn {
  if (!Number.isFinite(off)) {
    return 'ahead';
  }
  const angle = (((off % 360) + 540) % 360) - 180;
  const abs = Math.abs(angle);
  if (abs <= 25) {
    return 'ahead';
  }
  if (abs >= 155) {
    return 'behind';
  }
  return angle > 0 ? 'right' : 'left';
}

/**
 * The chip's words once the street, not the edge, is the subject.
 *
 * Kept out of the template because it is copy a driver acts on: the arrow is
 * exact and the sentence is what they read at a glance, so both are pinned by
 * `map-boundary.test.mjs` rather than by a screenshot.
 */
export function edgeReturnText(input: {
  level: 'near' | 'outside';
  off: number;
  streetM: number;
  leftMs: number | null;
}): string {
  const metres = Math.max(1, Math.round(input.streetM));
  const word = edgeTurnWord(input.off);
  const place =
    word === 'ahead' ? 'ahead' : word === 'behind' ? 'behind you' : `on your ${word}`;
  if (input.leftMs !== null) {
    const seconds = Math.max(1, Math.ceil(input.leftMs / 1000));
    return `Return — street ${metres} m ${place} · ${seconds}s`;
  }
  if (input.level === 'outside') {
    return `Past the map edge — street ${metres} m ${place}`;
  }
  return word === 'ahead'
    ? `Street ahead — ${metres} m`
    : `Turn ${word === 'behind' ? 'around' : word} — street ${metres} m`;
}

/** The unit direction of one route segment, in the local flat frame. */
function headingBetween(from: MapPose, to: MapPose): Heading {
  const east = (to.lon - from.lon) * metresPerDegreeLon(from.lat);
  const north = (to.lat - from.lat) * METRES_PER_DEGREE;
  const length = Math.hypot(east, north) || 1;
  return { east: east / length, north: north / length };
}

/** Rotate a direction counter-clockwise, in degrees. */
function rotateHeading(heading: Heading, angleDeg: number): Heading {
  const angle = toRadians(angleDeg);
  return {
    east: heading.east * Math.cos(angle) - heading.north * Math.sin(angle),
    north: heading.east * Math.sin(angle) + heading.north * Math.cos(angle),
  };
}

/** The signed turn between two directions, in degrees; left is positive. */
function turnBetween(from: Heading, to: Heading): number {
  const cross = from.east * to.north - from.north * to.east;
  const dot = from.east * to.east + from.north * to.north;
  return (Math.atan2(cross, dot) * 180) / Math.PI;
}

/** A point `metres` from `at` along a direction, as `[lon, lat]`. */
function offsetFrom(at: MapPose, heading: Heading, metres: number): [number, number] {
  const cos = metresPerDegreeLon(at.lat);
  return [
    at.lon + (heading.east * metres) / cos,
    at.lat + (heading.north * metres) / METRES_PER_DEGREE,
  ];
}

/**
 * The corridor's outline, as GeoJSON `[lon, lat]` parts.
 *
 * Both sides of the street, offset by the radius, joined by arcs around each
 * vertex and closed with half-discs at the ends. The arc matters: the radius is
 * usually much longer than the spacing between samples, so the true edge turns
 * around a corner's own disc rather than cutting the corner on a straight
 * chord. Drawing that chord is what folded the old outline in on itself at a
 * hairpin.
 *
 * Where the street doubles back within the corridor's own width, the offset
 * points of one leg lie inside the other leg's corridor; those are pruned, and
 * a part simply ends there. The merged blob has no boundary inside it, so a
 * gap is the honest drawing, and a dashed line reads it as one edge.
 */
export function routeBufferParts(
  route: readonly MapPose[],
  radiusM: number = MAP_RADIUS_M,
  arcSegments = 16,
): [number, number][][] {
  const points = route.filter(
    (point) => Number.isFinite(point?.lat) && Number.isFinite(point?.lon),
  );
  if (points.length < 2) {
    return [];
  }
  const count = Math.max(2, Math.floor(arcSegments));
  const headings = points.slice(1).map((point, index) => headingBetween(points[index], point));
  const turns = headings.slice(1).map((heading, index) => turnBetween(headings[index], heading));

  const side = (sign: 1 | -1): [number, number][] => {
    const out: [number, number][] = [
      offsetFrom(points[0], rotateHeading(headings[0], 90 * sign), radiusM),
    ];
    for (let index = 0; index < headings.length; index += 1) {
      out.push(offsetFrom(points[index + 1], rotateHeading(headings[index], 90 * sign), radiusM));
      if (index >= headings.length - 1) {
        continue;
      }
      // An almost straight vertex needs no arc; a hairpin needs the full set.
      const steps = Math.min(
        count,
        Math.max(1, Math.round((count * Math.abs(turns[index])) / 180)),
      );
      for (let step = 1; step < steps; step += 1) {
        const angle = 90 * sign + (turns[index] * step) / steps;
        out.push(offsetFrom(points[index + 1], rotateHeading(headings[index], angle), radiusM));
      }
      out.push(
        offsetFrom(points[index + 1], rotateHeading(headings[index + 1], 90 * sign), radiusM),
      );
    }
    return out;
  };

  const left = side(1);
  const right = side(-1).reverse();
  const last = points[points.length - 1];
  const lastHeading = headings[headings.length - 1];
  const first = points[0];
  const firstHeading = headings[0];
  const ring: [number, number][] = [...left];
  // Round the far end, from the left side to the right.
  for (let step = 0; step <= count; step += 1) {
    ring.push(offsetFrom(last, rotateHeading(lastHeading, 90 - (180 * step) / count), radiusM));
  }
  ring.push(...right);
  // Round the near end, from the right side back to the left.
  for (let step = 0; step <= count; step += 1) {
    ring.push(offsetFrom(first, rotateHeading(firstHeading, 270 - (180 * step) / count), radiusM));
  }
  return splitOutside(ring, points, radiusM);
}

/**
 * Keep the stretches of the ring that are actually on the corridor's edge.
 *
 * A point that is inside the radius of some OTHER part of the street is not on
 * the boundary (the corridor overlaps itself there), so it is dropped. The
 * surviving stretches are separate parts; the ring's seam is rejoined when the
 * first and last points both survive.
 */
function splitOutside(
  ring: readonly [number, number][],
  route: readonly MapPose[],
  radiusM: number,
): [number, number][][] {
  const outside = (point: [number, number]): boolean =>
    routeAwayM(route, { lat: point[1], lon: point[0] }) >= radiusM - 2;
  const parts: [number, number][][] = [];
  let run: [number, number][] = [];
  for (const point of ring) {
    if (outside(point)) {
      run.push(point);
    } else if (run.length) {
      if (run.length >= 2) {
        parts.push(run);
      }
      run = [];
    }
  }
  const tailValid = run.length >= 2;
  if (tailValid) {
    parts.push(run);
  }
  if (parts.length > 1 && tailValid && outside(ring[0])) {
    parts[0] = [...parts[parts.length - 1], ...parts[0]];
    parts.pop();
  }
  return parts;
}

/** A radius in metres from a configurable number of miles. */
export function mapRadiusFromMiles(
  miles: string | number | null | undefined,
  fallbackM: number = MAP_RADIUS_M,
): number {
  const value = typeof miles === 'string' ? Number(miles.trim()) : miles;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallbackM;
  }
  return Math.min(MAP_MAX_RADIUS_M, Math.max(MAP_MIN_RADIUS_M, value * 1609.344));
}

const COMPASS_POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

/** The eight-wind name for a bearing, for the HUD's edge marker. */
export function compassPoint(bearingDeg: number): string {
  const turn = (((bearingDeg % 360) + 360) % 360) / 45;
  return COMPASS_POINTS[Math.round(turn) % 8];
}
