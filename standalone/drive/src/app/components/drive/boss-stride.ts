/**
 * The walkers' step, as arithmetic.
 *
 * Kept out of `boss-model` for the reason the collision rules live in
 * `collision-escape`: the model file imports the mesh builder, whose own imports
 * are extensionless, so `node --test` cannot load it. Everything here is a sine
 * and a corner of a foot, so the test can walk a monster for six seconds and
 * check the two things a still frame cannot show: that the legs take turns, and
 * that no foot ever goes through the road.
 *
 * Units are the model's own size (height), which is 0…1 for all three monsters.
 */
export type StrideKind = 'phoenix' | 'godzilla' | 'kong';

export interface BossStride {
  /** Rock about the model's lateral axis, degrees. */
  pitchDeg: number;
  /** Lift off the road, in model units, before the model is scaled. */
  bob: number;
  /** Arm swing about the vertical axis, degrees. Mirrored, so the arms oppose. */
  armDeg: number;
  /** The +x leg's swing about its hip, degrees; positive is forward. */
  legDeg: number;
}

/**
 * How one walker stands: where its hip is, how far its foot reaches, how hard it
 * strides.
 *
 * The toe and heel distances are what make the bob honest. The foot is a rigid
 * slab on the end of a rigid leg, so swinging the leg swings its corners into
 * the road; `bossStride` lifts the body by exactly the deepest of them.
 */
interface LegRig {
  /** The hip's height above the road: the centre of the leg's own top ring. */
  hip: number;
  /** How far the toe and the heel sit forward of that hip. */
  toe: number;
  heel: number;
  /**
   * The leg's own half-width at the ankle. Its base ring is a horizontal disc,
   * so a swing tilts it into the road even where the foot does not reach — the
   * heel end of that disc is the lowest thing on the back swing.
   */
  legRadius: number;
  /** Stride rate, radians per second. */
  rate: number;
  /** Amplitude of the body's rock, degrees. */
  pitchDeg: number;
  /** Amplitude of the arm swing, degrees. */
  armDeg: number;
  /** Swing forward and back, degrees. The forward half is the long one. */
  forwardDeg: number;
  backDeg: number;
}

const RAD = Math.PI / 180;

/** A bird's legs are part of its body: it beats, it does not step. */
const STILL: LegRig = {
  hip: 0,
  toe: 0,
  heel: 0,
  legRadius: 0,
  rate: 1,
  pitchDeg: 0,
  armDeg: 0,
  forwardDeg: 0,
  backDeg: 0,
};

/**
 * A 30 m animal is not in a hurry: Godzilla takes a stride every three seconds,
 * and Kong, half its size and twice as wound up, one every two.
 */
const RIGS: Record<StrideKind, LegRig> = {
  phoenix: STILL,
  godzilla: {
    hip: 0.46,
    // The claws reach 0.24 ahead of the ankle, past the foot's own front edge.
    toe: 0.24,
    heel: 0.08,
    legRadius: 0.118,
    rate: 2.1,
    pitchDeg: 2.4,
    armDeg: 7,
    forwardDeg: 14,
    backDeg: 5,
  },
  kong: {
    hip: 0.36,
    toe: 0.17,
    heel: 0.1,
    legRadius: 0.115,
    rate: 3,
    pitchDeg: 3.4,
    armDeg: 20,
    forwardDeg: 18,
    backDeg: 6,
  },
};

function secondsOf(elapsedMs: number): number {
  return Number.isFinite(elapsedMs) ? elapsedMs / 1000 : 0;
}

/**
 * One leg's swing at a moment, degrees; positive is forward.
 *
 * The legs are the same curve half a cycle apart, which is what makes them take
 * turns. The forward half is the big one: a rigid leg lifts its toe when it
 * swings forward and digs it in when it swings back, and a big back swing would
 * have to be paid for by a body that climbed a metre with every step.
 */
export function bossLegDegrees(kind: StrideKind, elapsedMs: number, side: 1 | -1): number {
  const rig = RIGS[kind];
  if (!rig.forwardDeg) {
    return 0;
  }
  const phase = secondsOf(elapsedMs) * rig.rate + (side === -1 ? Math.PI : 0);
  const wave = Math.sin(phase);
  return wave >= 0 ? rig.forwardDeg * wave : rig.backDeg * wave;
}

/**
 * Heights of the four foot corners — a toe and a heel per foot — before the bob.
 *
 * The foot hangs at the end of a leg of length `hip`; the swing turns it about
 * the hip, then the body's rock turns the whole animal about the road, and what
 * is left is how far each corner sits above the asphalt. The lowest of the four
 * is what the bob has to pay back.
 */
function footHeights(kind: StrideKind, pitchDeg: number, elapsedMs: number): number[] {
  const rig = RIGS[kind];
  const cosPitch = Math.cos(pitchDeg * RAD);
  const sinPitch = Math.sin(pitchDeg * RAD);
  const heights: number[] = [];
  for (const side of [1, -1] as const) {
    const swing = bossLegDegrees(kind, elapsedMs, side) * RAD;
    const cosSwing = Math.cos(swing);
    const sinSwing = Math.sin(swing);
    for (const reach of [rig.toe, -rig.heel, -rig.legRadius]) {
      // Forward is -y, and at rest a corner sits `reach` ahead of the hip and
      // `hip` below it, so it starts at (-reach, -hip) from the pivot.
      const y = -reach * cosSwing - rig.hip * sinSwing;
      const lifted = rig.hip + reach * sinSwing - rig.hip * cosSwing;
      // The rock turns y into z with a PLUS: a positive pitch leans the nose
      // (which is at -y) down, so the corner ahead of the hip drops with it.
      heights.push(y * sinPitch + lifted * cosPitch);
    }
  }
  return heights;
}

/**
 * The step at a moment of the clock.
 *
 * The bob is not decoration: it is exactly the depth of the deepest foot corner,
 * so the lowest foot rests on the road while the other is off it. That is also
 * why a walker's body rises and falls with its stride rather than on a timer —
 * the lift comes out of the geometry instead of a number somebody tuned.
 */
export function bossStride(kind: StrideKind, elapsedMs: number): BossStride {
  const rig = RIGS[kind];
  if (!rig.forwardDeg) {
    return { pitchDeg: 0, bob: 0, armDeg: 0, legDeg: 0 };
  }
  const phase = secondsOf(elapsedMs) * rig.rate;
  const pitchDeg = rig.pitchDeg * Math.sin(phase);
  const corners = footHeights(kind, pitchDeg, elapsedMs);
  return {
    pitchDeg,
    bob: Math.max(0, -Math.min(...corners)),
    armDeg: rig.armDeg * Math.sin(phase),
    legDeg: bossLegDegrees(kind, elapsedMs, 1),
  };
}

/**
 * How long a footfall stays visible after the foot lands, in milliseconds.
 *
 * Short enough that a three-second stride does not smear one landing into the
 * next, long enough to read at the chase camera: a puff that vanishes in three
 * frames is a flicker, not a foot.
 */
export const FOOTFALL_MS = 430;

export interface BossFootfall {
  /** 0…1: 1 at the instant the foot lands, easing to 0 by `FOOTFALL_MS`. */
  strength: number;
  /** The foot's centre on the model's own ground plane; forward is -y. */
  forward: number;
}

/**
 * Where a foot lands, and how much of the landing is left to draw.
 *
 * A rigid leg's stride touches down at the FAR end of its swing — the moment the
 * foot has reached as far forward as it goes — so the plant is the forward peak
 * of `bossLegDegrees`, not a second clock that could drift away from the leg.
 * Squared decay rather than linear: a landing is an impact, so it is loudest in
 * its first tenth and spends the rest fading out.
 *
 * The forward offset is the hip's own foot position after the swing, so the dust
 * is thrown exactly where the leg has put its foot rather than under the pelvis.
 */
export function bossFootfall(kind: StrideKind, elapsedMs: number, side: 1 | -1): BossFootfall {
  const rig = RIGS[kind];
  if (!rig.forwardDeg) {
    return { strength: 0, forward: 0 };
  }
  const phase = secondsOf(elapsedMs) * rig.rate + (side === -1 ? Math.PI : 0);
  const cycleMs = ((Math.PI * 2) / rig.rate) * 1000;
  const landed = ((phase - Math.PI / 2) / (Math.PI * 2)) * cycleMs;
  const sinceMs = ((landed % cycleMs) + cycleMs) % cycleMs;
  const strength =
    sinceMs >= FOOTFALL_MS ? 0 : (1 - sinceMs / FOOTFALL_MS) ** 2;
  const swing = bossLegDegrees(kind, elapsedMs, side) * RAD;
  return { strength, forward: -rig.hip * Math.sin(swing) };
}

/**
 * The feet's heights after the bob, for the test: four corners, two per foot.
 *
 * After the bob the lowest is on the road and none is under it, which is the
 * invariant the leg mesh and the leg matrix are built to keep.
 */
export function bossFootHeights(kind: StrideKind, elapsedMs: number): number[] {
  const rig = RIGS[kind];
  if (!rig.forwardDeg) {
    return [0, 0, 0, 0];
  }
  const pitchDeg = rig.pitchDeg * Math.sin(secondsOf(elapsedMs) * rig.rate);
  const corners = footHeights(kind, pitchDeg, elapsedMs);
  const bob = Math.max(0, -Math.min(...corners));
  return corners.map((height) => height + bob);
}
