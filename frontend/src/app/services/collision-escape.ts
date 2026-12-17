/**
 * What a car does when a building stops it — the DECISIONS, with no map in them.
 *
 * The drive's collision test is a MapLibre query (`buildingCollisionAt` in the
 * component), so the policy on top of it used to live in the tick where nothing
 * could check it: the bench found the three ways a car could be left stuck and
 * the fixes were all in the same hundred lines of `tick`. This module is those
 * policies as arithmetic — how much of a blocked step to still take, how far to
 * back a car out of a footprint, how far to shuffle its nose — so a test can
 * drive a wall that is just a number.
 *
 * No imports on purpose: it is plain maths, and a `node --test` file can read it
 * straight from the TypeScript.
 */

/** Fractions of a blocked step the car may still take to end up FLUSH. */
export const TUCK_SCALES: readonly number[] = [0.5, 0.25, 0.1];

/**
 * Metres a push-out backs the car per trial, and the furthest it will go.
 *
 * Half a metre is a step a driver reads as a nudge off the wall. The limit used
 * to be four metres, which assumed a car could only ever be a frame's travel
 * inside a footprint — false for a car that is SEATED inside one, pushed in by a
 * late tile, or left inside by the wide end of a sweep: every direction answers
 * "wall", the push-out finds nothing within four metres of a big building's
 * centre, and the car never moves again however long the throttle is held (the
 * bench's "stuck" that has no chip to explain it). Forty metres is the half
 * diagonal of a city block — the furthest a car can be from an edge while still
 * standing in one — and it is a SEARCH, not a jump: the car is nudged
 * `PUSH_OUT_STEP_M` a frame towards the ground that was found.
 */
export const PUSH_OUT_STEP_M = 0.5;
export const PUSH_OUT_MAX_M = 40;

/**
 * Degrees per second a car held by a wall may shuffle its nose round.
 *
 * The room's own `WALL_TURN_DEG_PER_SEC`, for the room's own reason: the nose is
 * priced by speed (`stepVehicle`) and a wall stops the speed, so without this a
 * car at rest against a building can never steer away from it. A slow shuffle,
 * never a turntable.
 */
export const WALL_SHUFFLE_DEG_PER_SEC = 24;

/**
 * The most ground one frame may cross between body samples, in metres.
 *
 * The body is five points, so a step used to be tested only where it ENDED. At
 * 120 mph a clamped frame is 4.3 m (`DRIVE.maxFrameSec`), which is deeper than a
 * garage, a row house or the corner of a block between two samples: the car
 * finished the frame inside the footprint with nothing having "entered" it, and
 * from there the entry test says it was always there. Sweeping the step in
 * pieces shorter than the car's own half-width asks whether anything solid lay
 * under the path, which is the question a wall actually answers.
 */
export const SWEEP_STEP_M = 0.75;

/**
 * How many equal pieces a step is swept in: at least one, and finite.
 *
 * A turn is not a move — `travelM` is 0 for a shuffle — so it is one piece, the
 * body where it now stands. A reverse step sweeps by its own length.
 */
export function sweepStops(travelM: number, stepM: number = SWEEP_STEP_M): number {
  if (!Number.isFinite(travelM) || !(stepM > 0)) {
    return 1;
  }
  return Math.max(1, Math.ceil(Math.abs(travelM) / stepM));
}

/** Below this a step is a rounding error, not a move. */
export const MIN_STEP_M = 0.001;

/** A steering axis under this is not a decision the driver made. */
export const STEER_DEAD_ZONE = 0.05;

/** The longest frame a turn is priced on, in seconds: a stall must not spin. */
export const MAX_TURN_SEC = 0.05;

/**
 * The largest fraction of a blocked step that still fits, or null for none.
 *
 * A blocked step used to be dropped WHOLE, so the car ended the frame as deep
 * into the footprint as one frame of travel (0.86 m at 70 mph) — embedded, not
 * merely stopped. `clearAt` answers "would a step of this many metres leave the
 * body out of every footprint?", so the answer here is the longest step that
 * does, and the car finishes flush against the wall instead of inside it.
 */
export function tuckTowardWall(
  stepM: number,
  clearAt: (stepM: number) => boolean,
): number | null {
  if (!Number.isFinite(stepM)) {
    return null;
  }
  for (const scale of TUCK_SCALES) {
    const step = stepM * scale;
    if (Math.abs(step) < MIN_STEP_M) {
      return null;
    }
    if (clearAt(step)) {
      return step;
    }
  }
  return null;
}

/**
 * Back a car that is INSIDE a footprint out the way it came in, in metres.
 *
 * The collision test can miss a crossing — a tile that lands under a car that
 * was clear, or a frame that slips between two of its samples — and a body whose
 * centre is inside a footprint answers "wall" to every direction there is:
 * forward, sideways, and the shuffle. The answer is the SHORTEST back-step that
 * clears, and negative because it is backwards; how much of it the car takes is
 * the caller's business (`pushOutOfBuilding` nudges by `PUSH_OUT_STEP_M` a
 * frame), so a car deep inside a block walks out instead of being welded there
 * or thrown the whole way at once.
 */
export function backOutOfFootprint(clearAt: (backM: number) => boolean): number | null {
  for (let back = PUSH_OUT_STEP_M; back <= PUSH_OUT_MAX_M + PUSH_OUT_STEP_M / 2; back += PUSH_OUT_STEP_M) {
    if (clearAt(back)) {
      return -back;
    }
  }
  return null;
}

/**
 * The bearing a held car's nose shuffles to this frame, or null for no turn.
 *
 * `clearAtBearing` is asked whether the body would be free at that bearing, so a
 * wheel can never rotate a corner into the wall it is standing against. A steady
 * steering axis turns the nose at `WALL_SHUFFLE_DEG_PER_SEC`; a frame that ran
 * long is priced at `MAX_TURN_SEC` so a stalled tab cannot whip the car round.
 */
export function shuffleNose(
  bearingDeg: number,
  steering: number,
  dtSec: number,
  clearAtBearing: (bearingDeg: number) => boolean,
): number | null {
  if (!(Math.abs(steering) >= STEER_DEAD_ZONE) || !Number.isFinite(bearingDeg)) {
    return null;
  }
  const turn =
    Math.sign(steering) *
    WALL_SHUFFLE_DEG_PER_SEC *
    Math.min(Math.max(Number.isFinite(dtSec) ? dtSec : 0, 0), MAX_TURN_SEC);
  const trial = (((bearingDeg + turn) % 360) + 360) % 360;
  return clearAtBearing(trial) ? trial : null;
}

/**
 * Whether a step should be refused on top of a car that may already be inside.
 *
 * A room has no map of its own, so the page answers for it (`roomWallAhead`) and
 * the only thing the room can do with the answer is HOLD: a vetoed car keeps its
 * position and its speed. That is the right answer to a step driving into a
 * building, and a weld for a car that is already touching one — a corner clipped
 * by a wide body, a footprint under a tile that landed late, a tick of lag at
 * the wall — because a held car can never step back out and every forward step
 * from a clipped corner adds overlap.
 *
 * So the veto is about ENTERING, not about standing in: a car with no part of
 * its body in a footprint is stopped before the step that would put one there,
 * and a car that is already overlapping is never held. The room has no reverse
 * and cannot be pushed, so holding an overlapping car would leave it turning in
 * place forever; letting it drive is the only way it can leave the corner it
 * clipped. The cost is that a car which slipped in can cross the rest of that
 * footprint — rarer, and recoverable, where a weld is neither.
 */
export function wallRefusesStep(insideNow: number, insideAhead: number): boolean {
  // Nonsense holds nothing: a car that cannot be measured must still drive.
  if (!Number.isFinite(insideNow) || !Number.isFinite(insideAhead)) {
    return false;
  }
  return insideNow === 0 && insideAhead > 0;
}
