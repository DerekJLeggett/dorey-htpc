/**
 * Where the USS Arizona sits, and how big it is.
 *
 * The page draws ONE landmark that is not street furniture and not a car: a
 * battleship moored in the middle of Tempe Town Lake. It is placed the way a
 * real chart places a ship — a latitude, a longitude and a heading — rather than
 * dropped near the player, so it is in the same water whether the street on
 * screen is Mill Avenue, Rio Salado Parkway or a road two kilometres away.
 *
 * Nothing here knows about models: the mesh lives in `battleship-model` (which
 * imports the mesh builder, and whose imports are extensionless, so `node
 * --test` cannot load it). This file is arithmetic over degrees and metres, and
 * the tests pin the two things that would put a 185 m ship on dry land: that
 * every corner of the hull lies inside the lake's own bounding box, and that the
 * hull fits across a channel as wide as this one is.
 *
 * The berth: 33.4332, -111.9355 — mid-lake, between the New Mill Avenue bridge
 * and the north beach, where the waterway is ~250 m across and ~3.2 km long.
 * MEASURED from OpenStreetMap way 28751896 (`natural=water`, Tempe Town Lake,
 * read 2026-12-08): its bounding box is 33.43015…33.43671 N and
 * 111.94951…111.91024 W, and a north-south line through this longitude crosses
 * 33.43210…33.43436 of water.
 */
export interface LngLat {
  lat: number;
  lon: number;
}

export interface Berth extends LngLat {
  /** Degrees clockwise from north: the direction the bow points. */
  headingDeg: number;
}

/**
 * Arizona's overall length: 608 ft. Her beam is 97 ft.
 *
 * These are the ship's own numbers rather than a size that looks good on screen,
 * because everything else on this page is priced in metres — a car is 4.6 m and a
 * carriageway 9.2 m — and a landmark whose length is invented is a toy in a real
 * street.
 */
export const USS_ARIZONA_LENGTH_M = 185.4;
export const USS_ARIZONA_BEAM_M = 29.6;

/**
 * Her main battery's reach, in metres.
 *
 * The room's guns use 650 (`ARIZONA_RANGE_M`); the page needs the same number
 * for the battle assistant, because a 185 m ship is a contact long before she is
 * inside the car radar's 140 m ring.
 */
export const USS_ARIZONA_GUN_RANGE_M = 650;

/**
 * Where she lies: the middle of Tempe Town Lake, bow just north of west.
 *
 * The heading follows the lake rather than the compass: the waterway runs roughly
 * east-west, so a ship across it would be aground at both ends. 275° leaves the
 * bow about 16 m north of the stern, which reads as a ship at anchor that has
 * swung on her cable rather than as a model aligned to a grid.
 */
export const USS_ARIZONA_BERTH: Berth = {
  lat: 33.4332,
  lon: -111.9355,
  headingDeg: 275,
};

/**
 * How far from the berth the landmark is still drawn, in kilometres.
 *
 * Twelve is the distance at which a 185 m ship is a couple of pixels at the
 * page's chase zoom, and the drive is played in one city: a frame that is nowhere
 * near Tempe should not pay a draw call for her, and a driver who is passing the
 * lake cannot miss her.
 */
export const USS_ARIZONA_REACH_KM = 12;

/**
 * How close the camera must be for her plaque to be worth reading, in km.
 *
 * Closer than her draw reach on purpose: the plaque is for a driver on the lake
 * road, not for a page that can merely see a silhouette on the water.
 */
export const USS_ARIZONA_PLAQUE_KM = 1.6;

/**
 * How far she sits below her 1941 waterline, in metres.
 *
 * She is a wreck at Pearl Harbor but a ship at anchor here, and a hull drawn
 * precisely at its designed waterline reads as a model placed on a table. Two
 * metres down puts the boot-topping in the water and the freeboard where an eye
 * expects it, which is what "at anchor" looks like.
 */
export const USS_ARIZONA_DRAW_DEEPER_M = 2.0;

/**
 * The swing on her cable: a slow yaw and a slower roll, never in step.
 *
 * A 185 m ship at anchor is not still: she hunts about her chain over about a
 * minute, and she rolls a little with the water's own period. Both are small —
 * 2.4° of heading and 0.9° of heel — because a battleship that visibly turns is
 * a carousel, and the point is only that a still frame of her is not what the
 * lake looks like.
 */
export const USS_ARIZONA_SWING_DEG = 2.4;
export const USS_ARIZONA_SWING_MS = 52_000;
export const USS_ARIZONA_ROLL_DEG = 0.9;
export const USS_ARIZONA_ROLL_MS = 34_000;

export interface ShipMotion {
  /** Her heading at a moment: the berth's own, plus the swing. */
  headingDeg: number;
  /** Her heel, degrees; positive is to starboard. */
  rollDeg: number;
}

/**
 * Her pose at a moment, as plain arithmetic.
 *
 * Time is milliseconds and the two periods are deliberately coprime in feel
 * (52 s and 34 s), so the ship is never in the same attitude twice in a minute —
 * the same reason a real hull's yaw and roll do not agree.
 */
export function ussArizonaMotion(elapsedMs: number): ShipMotion {
  const t = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const swing = Math.sin((t / USS_ARIZONA_SWING_MS) * Math.PI * 2);
  const roll = Math.sin((t / USS_ARIZONA_ROLL_MS) * Math.PI * 2 + 1.1);
  return {
    headingDeg: USS_ARIZONA_BERTH.headingDeg + swing * USS_ARIZONA_SWING_DEG,
    rollDeg: roll * USS_ARIZONA_ROLL_DEG,
  };
}

/** One degree of latitude, metres. Constant enough at this scale. */
const METRES_PER_DEGREE_NORTH = 110_574;
/** One degree of longitude, metres, at a latitude. */
const METRES_PER_DEGREE_EAST_AT_EQUATOR = 111_320;

const RAD = Math.PI / 180;

export function metresPerDegreeEast(lat: number): number {
  return METRES_PER_DEGREE_EAST_AT_EQUATOR * Math.cos(lat * RAD);
}

/** A point `east` and `north` metres from another, which is all a berth needs. */
export function offsetMetres(from: LngLat, east: number, north: number): LngLat {
  const scale = metresPerDegreeEast(from.lat);
  return {
    lat: from.lat + north / METRES_PER_DEGREE_NORTH,
    lon: from.lon + east / (scale > 1e-6 ? scale : 1e-6),
  };
}

/** Metres between two points, flat enough for a lake and a reach. */
export function metresBetween(a: LngLat, b: LngLat): number {
  const east = (b.lon - a.lon) * metresPerDegreeEast((a.lat + b.lat) / 2);
  const north = (b.lat - a.lat) * METRES_PER_DEGREE_NORTH;
  return Math.hypot(east, north);
}

/**
 * The hull's four corners, from the berth and the heading.
 *
 * A ship is not a dot: whether she fits is a question about her widest and
 * longest points, so the caller gets all four rather than a centre and a guess.
 */
export function shipCorners(
  berth: Berth,
  lengthMetres = USS_ARIZONA_LENGTH_M,
  beamMetres = USS_ARIZONA_BEAM_M,
): { bow: LngLat; stern: LngLat; port: LngLat; starboard: LngLat; at: LngLat[] } {
  const heading = (Number.isFinite(berth.headingDeg) ? berth.headingDeg : 0) * RAD;
  // Forward and starboard, in the page's own convention: heading is clockwise
  // from north, so east = sin(heading) and north = cos(heading).
  const forward: [number, number] = [Math.sin(heading), Math.cos(heading)];
  const starboard: [number, number] = [Math.cos(heading), -Math.sin(heading)];
  const halfLength = Math.max(0, lengthMetres) / 2;
  const halfBeam = Math.max(0, beamMetres) / 2;
  const bow = offsetMetres(
    berth,
    forward[0] * halfLength,
    forward[1] * halfLength,
  );
  const stern = offsetMetres(
    berth,
    -forward[0] * halfLength,
    -forward[1] * halfLength,
  );
  const port = offsetMetres(berth, -starboard[0] * halfBeam, -starboard[1] * halfBeam);
  const star = offsetMetres(berth, starboard[0] * halfBeam, starboard[1] * halfBeam);
  const at = [
    offsetMetres(bow, starboard[0] * halfBeam, starboard[1] * halfBeam),
    offsetMetres(bow, -starboard[0] * halfBeam, -starboard[1] * halfBeam),
    offsetMetres(stern, starboard[0] * halfBeam, starboard[1] * halfBeam),
    offsetMetres(stern, -starboard[0] * halfBeam, -starboard[1] * halfBeam),
    port,
    star,
  ];
  return { bow, stern, port, starboard: star, at };
}

/**
 * How much ground the hull covers, north and east, in metres.
 *
 * The lake is 250 m wide where she lies: a 185 m ship along the channel has room
 * to swing, and the same ship across it does not. This is the arithmetic the
 * test holds that line with.
 */
export function shipSpanMetres(
  berth: Berth,
  lengthMetres = USS_ARIZONA_LENGTH_M,
  beamMetres = USS_ARIZONA_BEAM_M,
): { north: number; east: number } {
  const { at } = shipCorners(berth, lengthMetres, beamMetres);
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const point of at) {
    minLat = Math.min(minLat, point.lat);
    maxLat = Math.max(maxLat, point.lat);
    minLon = Math.min(minLon, point.lon);
    maxLon = Math.max(maxLon, point.lon);
  }
  return {
    north: (maxLat - minLat) * METRES_PER_DEGREE_NORTH,
    east: (maxLon - minLon) * metresPerDegreeEast(berth.lat),
  };
}

/**
 * Whether the ship is worth a draw call from where the camera is.
 *
 * The custom layer runs every frame the map paints; a landmark ten kilometres
 * away that covers three pixels is not worth the program state. This is the
 * page's own camera centre rather than the car's position, because the view can
 * be looking at the lake from a street that is not on it.
 */
export function shipInReach(centre: LngLat | null, berth: Berth, reachKm: number): boolean {
  if (!centre || !Number.isFinite(centre.lat) || !Number.isFinite(centre.lon)) {
    return false;
  }
  if (!Number.isFinite(berth.lat) || !Number.isFinite(berth.lon)) {
    return false;
  }
  const reach = Number.isFinite(reachKm) ? Math.max(0, reachKm) : 0;
  return metresBetween(centre, berth) <= reach * 1000;
}
