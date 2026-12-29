import { POSE_RENDER_DELAY_MS } from '../../services/multiplayer-motion.util';
import { fromLocal, SANDBOX, SANDBOX_KINDS, type SandboxKind, type SandboxPose } from './sandbox-model';

interface Frame {
  tick: number;
  at: number;
  rows: number[][];
}

type Origin = { lat: number; lon: number };
type Impact = (kind: SandboxKind, mph: number) => void;

// The row index is the persistent prop ID. Never filter individual rows,
// which would move every subsequent pose onto the wrong body.
function valid(rows: unknown): rows is number[][] {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= SANDBOX.maxProps &&
    rows.every(r => Array.isArray(r) && r.length === 10 && r.every(Number.isSafeInteger) &&
      r[0] >= 0 && r[0] < SANDBOX_KINDS.length &&
      Math.max(Math.abs(r[1]), Math.abs(r[2]), Math.abs(r[3])) < 2 ** 31 &&
      Math.abs(Math.hypot(r[4], r[5], r[6], r[7]) - 10000) < 3 &&
      r[8] >= 0 && r[9] >= 0 && r[9] <= 255);
}

/** Sample the same delayed room timeline as the car camera. No local simulation. */
export class RoomSandbox {
  private readonly frames: Frame[] = [];
  private poses: SandboxPose[] = [];
  private origin?: Origin;
  private heard = 0;

  reset(): void {
    this.frames.length = 0;
    this.poses = [];
    this.origin = undefined;
    this.heard = 0;
  }

  push(origin: Origin, tick: number, at: number, rows: unknown): void {
    if (!valid(rows)) {
      this.reset();
      return;
    }
    const previous = this.frames.at(-1);
    if (previous && (tick < previous.tick || this.origin?.lat !== origin.lat ||
        this.origin.lon !== origin.lon || previous.rows.length !== rows.length)) this.reset();
    if (this.frames.at(-1)?.tick === tick) return;
    if (!this.frames.length) {
      this.origin = origin;
      this.heard = tick; // A join is a baseline, not a replay of old collisions.
      this.poses = rows.map((row, i) => ({
        id: 'room-prop-' + i, kind: SANDBOX_KINDS[row[0]],
        lat: origin.lat, lon: origin.lon, eastM: 0, northM: 0, upM: 0,
        rotation: {x:0, y:0, z:0, w:1},
      }));
    }
    this.frames.push({tick, at, rows});
    if (this.frames.length > 8) this.frames.shift();
  }

  sample(now: number, listener: Origin, impact: Impact): SandboxPose[] {
    const time = now - POSE_RENDER_DELAY_MS;
    while (this.frames.length > 1 && this.frames[1].at <= time) this.frames.shift();
    const a = this.frames[0], b = this.frames[1] ?? a;
    if (!a || !this.origin) return [];
    const t = Math.max(0, Math.min(1, (time - a.at) / Math.max(1, b.at - a.at)));
    let loudest = 0;
    let kind: SandboxKind | undefined;
    for (let i = 0; i < a.rows.length; i++) {
      const p = this.poses[i], x = a.rows[i], y = b.rows[i];
      p.eastM = (x[1] + (y[1] - x[1]) * t) / 1000;
      p.upM = (x[2] + (y[2] - x[2]) * t) / 1000;
      p.northM = (x[3] + (y[3] - x[3]) * t) / 1000;
      const geo = fromLocal(this.origin.lat, this.origin.lon, p.eastM, p.northM);
      p.lat = geo.lat;
      p.lon = geo.lon;
      // Interpolate on the shorter quaternion arc. The model matrix normalizes it.
      const weight = x[4]*y[4]+x[5]*y[5]+x[6]*y[6]+x[7]*y[7] < 0 ? -t : t;
      p.rotation.x = ((1-t)*x[4] + weight*y[4])/10000;
      p.rotation.y = ((1-t)*x[5] + weight*y[5])/10000;
      p.rotation.z = ((1-t)*x[6] + weight*y[6])/10000;
      p.rotation.w = ((1-t)*x[7] + weight*y[7])/10000;
      if (x[8] > this.heard && x[8] <= a.tick) {
        const distance = 111320 * Math.hypot(p.lat-listener.lat,
          (p.lon-listener.lon)*Math.cos(listener.lat*Math.PI/180));
        const volume = x[9] * (1 - distance / 55);
        if (volume > loudest) {
          loudest = volume;
          kind = p.kind;
        }
      }
    }
    this.heard = a.tick;
    if (kind) impact(kind, loudest);
    return this.poses;
  }
}
