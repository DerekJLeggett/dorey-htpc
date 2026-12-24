import { offsetPoint } from './city-drive.util';
import { haversineMetres } from './drive.util';

/**
 * A room's pose, drawn between its snapshots.
 *
 * The free-for-all server answers at 20 Hz and the page paints at whatever the
 * display gives it. Writing each snapshot straight into the camera is what made
 * a room feel broken: at 60 mph every 50 ms moves the car 1.34 m in one frame,
 * and the map's own camera is re-aimed with it, so the world jumped 20 times a
 * second while the HUD said 60. This buffers the poses and hands back the one
 * that belongs to `now − delay`, which is the standard way a client hides a
 * snapshot rate: motion at the display's rate, a fixed small lag behind the
 * server.
 *
 * Two bounds matter. The delay must be longer than a snapshot interval or the
 * buffer is always empty (120 ms = 2.4 snapshots at 20 Hz), and extrapolation
 * must be SHORT: a room that stalls must not fly the car into the next county,
 * so a pose is projected at its own speed for at most `POSE_EXTRAPOLATE_MS` and
 * then held.
 */

export interface PoseSample {
  atMs: number;
  lat: number;
  lon: number;
  bearing: number;
  speedMph: number;
  lateralMps?: number;
  /**
   * Metres above the street, for a flier.
   *
   * Smoothed with the rest of the pose: a camera that took each snapshot's
   * height straight would step 20 times a second while the street slid past, so
   * a climb is as continuous as the travel is. Absent reads as 0 (a car).
   */
  altitude?: number;
}

/** 20 Hz × 1.5 s; older poses are never sampled. */
export const POSE_BUFFER_MAX = 40;
/** How far behind the newest snapshot the drawn pose sits. */
export const POSE_RENDER_DELAY_MS = 120;
/** How long a pose may be projected past the newest snapshot. */
export const POSE_EXTRAPOLATE_MS = 400;
/** A pose older than this is dropped rather than kept for ever. */
const POSE_KEEP_MS = 4_000;

const MPH_TO_METRES_PER_SEC = 0.44704;

function bearingBetween(from: number, to: number, t: number): number {
  const delta = ((to - from + 540) % 360) - 180;
  return (from + delta * t + 360) % 360;
}

function usable(sample: PoseSample): boolean {
  return (
    Number.isFinite(sample.atMs) &&
    Number.isFinite(sample.lat) &&
    Number.isFinite(sample.lon) &&
    Math.abs(sample.lat) <= 85 &&
    Math.abs(sample.lon) <= 180
  );
}

/** A row that carries a pose, which a `PoseTrack` can draw between snapshots. */
export interface DrawablePose {
  lat: number;
  lon: number;
  bearing: number;
  speedMph: number;
  altitude?: number;
}

/**
 * One row with its pose replaced by the track's sampled pose at `nowMs`.
 *
 * Every other field (name, health, mode, turret) stays the newest row's own.
 * A row with no track yet, or an empty one, is answered as itself.
 */
export function drawnPose<T extends DrawablePose>(
  row: T,
  track: PoseTrack | undefined,
  nowMs: number,
): T {
  const drawn = track?.sample(nowMs);
  if (!drawn) return row;
  return {
    ...row,
    lat: drawn.lat,
    lon: drawn.lon,
    bearing: drawn.bearing,
    speedMph: drawn.speedMph,
    altitude: drawn.altitude ?? row.altitude,
  };
}

export class PoseTrack {
  private samples: PoseSample[] = [];

  constructor(private readonly resetDistanceM?: number) {}

  push(sample: PoseSample): void {
    if (!usable(sample)) return;
    const last = this.samples[this.samples.length - 1];
    // A replayed or out-of-order snapshot is dropped: the buffer is ordered by
    // arrival, and one stale pose inside the window would bend the motion.
    if (last && sample.atMs <= last.atMs) return;
    // A lap reset or respawn can jump across the entire course. Sampling
    // intermediate points would send the camera through unrelated blocks.
    if (last && this.resetDistanceM !== undefined &&
        haversineMetres(last.lat, last.lon, sample.lat, sample.lon) > this.resetDistanceM) {
      this.clear();
    }
    this.samples.push({ ...sample, bearing: ((sample.bearing % 360) + 360) % 360 });
    if (this.samples.length > POSE_BUFFER_MAX) {
      this.samples.splice(0, this.samples.length - POSE_BUFFER_MAX);
    }
    const cutoff = this.samples[this.samples.length - 1].atMs - POSE_KEEP_MS;
    while (this.samples.length > 1 && this.samples[0].atMs < cutoff) this.samples.shift();
  }

  clear(): void {
    this.samples = [];
  }

  get size(): number {
    return this.samples.length;
  }

  /** The newest pose the room sent, for a caller that wants no delay at all. */
  latest(): PoseSample | null {
    return this.samples.length ? this.samples[this.samples.length - 1] : null;
  }

  /**
   * The pose to draw at `nowMs`, `delayMs` behind the newest snapshot.
   *
   * One sample is answered as itself (a client that just joined has nothing to
   * interpolate yet), a target before the buffer answers the oldest pose, and a
   * target past the newest is projected along its own bearing for at most
   * `POSE_EXTRAPOLATE_MS`.
   */
  sample(nowMs: number, delayMs = POSE_RENDER_DELAY_MS): PoseSample | null {
    if (!this.samples.length) return null;
    const newest = this.samples[this.samples.length - 1];
    const target = nowMs - delayMs;
    if (this.samples.length === 1 || target >= newest.atMs) {
      const gapMs = Math.max(0, Math.min(target - newest.atMs, POSE_EXTRAPOLATE_MS));
      if (gapMs <= 0) return { ...newest };
      const forward = newest.speedMph * MPH_TO_METRES_PER_SEC;
      const lateral = newest.lateralMps ?? 0;
      const metres = Math.hypot(forward, lateral) * gapMs / 1000;
      const heading = newest.bearing + Math.atan2(lateral, forward) * 180 / Math.PI;
      const point = offsetPoint(newest.lat, newest.lon, metres, heading);
      return { ...newest, lat: point.lat, lon: point.lon };
    }
    if (target <= this.samples[0].atMs) return { ...this.samples[0] };
    for (let i = 1; i < this.samples.length; i += 1) {
      const after = this.samples[i];
      if (after.atMs < target) continue;
      const before = this.samples[i - 1];
      const span = after.atMs - before.atMs;
      const t = span > 0 ? (target - before.atMs) / span : 1;
      const fromAltitude = before.altitude ?? 0;
      const toAltitude = after.altitude ?? 0;
      return {
        atMs: target,
        lat: before.lat + (after.lat - before.lat) * t,
        lon: before.lon + (after.lon - before.lon) * t,
        bearing: bearingBetween(before.bearing, after.bearing, t),
        speedMph: before.speedMph + (after.speedMph - before.speedMph) * t,
        lateralMps: before.lateralMps === undefined || after.lateralMps === undefined
          ? undefined
          : before.lateralMps + (after.lateralMps - before.lateralMps) * t,
        altitude: fromAltitude + (toAltitude - fromAltitude) * t,
      };
    }
    return { ...newest };
  }
}
