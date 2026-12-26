/**
 * The gates a room's loop is counted in, and which one is next.
 *
 * The ROOM owns the count (`updateCheckpoints` in `host/room.mjs`), so the maths
 * here is that function's: five indices along the shared route, the last being
 * its end, and a 9 m ball. A page that aimed at its own idea of the next gate
 * would point a driver at a place the room was not watching, and the first sign
 * of it would be a clean run that still read "lap 0".
 */

export interface RoutePoint {
  lat: number;
  lon: number;
}

/** Five checkpoints along the route, the last being its end. */
export function checkpointIndices(route: readonly RoutePoint[]): number[] {
  if (route.length < 2) return []; const last = Math.max(route.length - 1, 0);
  const step = Math.ceil(route.length / 5);
  const out: number[] = [];
  for (let part = 1; part <= 4; part += 1) {
    const index = Math.min(part * step, last);
    if (index > 0) {
      out.push(index);
    }
  }
  out.push(last);
  return out.filter((index, at) => at === 0 || index !== out[at - 1]);
}

/** The next gate, as the HUD draws it. */
export interface CheckpointAim {
  /** 1-based, so "Gate 2/5" is the second gate of the lap. */
  gate: number;
  /** How many gates a lap is: the room's own five. */
  gates: number;
  /** The room's lap count for this driver. */
  lap: number;
  /** Flat metres to the gate, from the room's last pose for this car. */
  metres: number;
  /** How far off the nose the gate is: 0 straight ahead, +90 off the right. */
  off: number;
}

/** The gate this driver is driving at, or null when the room is not counting. */
export function checkpointAim(input: {
  route: readonly RoutePoint[];
  lat: number;
  lon: number;
  bearing: number;
  checkpoint: number;
  lap: number;
}): CheckpointAim | null {
  // The room does not count gates on a street shorter than three points, and a
  // page must not invent a gate the room would never credit.
  if (input.route.length < 3) {
    return null;
  }
  const gates = checkpointIndices(input.route);
  const at = Number.isFinite(input.checkpoint) ? input.checkpoint : 0;
  const gate = Math.min(gates.length - 1, Math.max(0, Math.round(at)));
  const point = input.route[gates[gate]];
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
    return null;
  }
  const bearing = input.bearing;
  return {
    gate: gate + 1,
    gates: gates.length,
    lap: Number.isFinite(input.lap) ? Math.max(0, Math.round(input.lap)) : 0,
    metres: flatMetres(input.lat, input.lon, point.lat, point.lon),
    off: Number.isFinite(bearing)
      ? ((bearingTo(input.lat, input.lon, point.lat, point.lon) - bearing + 540) % 360) - 180
      : 0,
  };
}

/** Flat metres between two points, in the room's own local frame. */
function flatMetres(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return Math.hypot(north, east);
}

/** The bearing from one point to another, degrees clockwise from north. */
function bearingTo(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}
