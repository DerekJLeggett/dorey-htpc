import { describe, expect, it } from 'vitest';

import {
  MAX_TURN_SEC,
  MIN_STEP_M,
  PUSH_OUT_MAX_M,
  PUSH_OUT_STEP_M,
  STEER_DEAD_ZONE,
  SWEEP_STEP_M,
  TUCK_SCALES,
  WALL_SHUFFLE_DEG_PER_SEC,
  backOutOfFootprint,
  shuffleNose,
  sweepStops,
  tuckTowardWall,
  wallRefusesStep,
} from '../../services/collision-escape';

/** A wall `clearanceM` ahead: any step shorter than that is free. */
const wallAt = (clearanceM: number) => (stepM: number) => stepM < clearanceM;

describe('collision escape', () => {
  it('tucks a blocked step as close to the wall as fits', () => {
    // 0.86 m is one frame of travel at 70 mph. A wall 0.3 m away takes the
    // quarter step (0.215 m); the half step would be inside it.
    expect(tuckTowardWall(0.86, wallAt(0.3))).toBe(0.86 * 0.25);
    // Room for the half step: take it, nearest the wall.
    expect(tuckTowardWall(0.86, wallAt(0.6))).toBe(0.86 * 0.5);
  });

  it('never tucks longer than the step it replaces, nor to zero', () => {
    for (const clearance of [0.01, 0.1, 0.3, 1, 5]) {
      const stepM = 0.86;
      const tucked = tuckTowardWall(stepM, wallAt(clearance));
      if (tucked === null) continue;
      expect(tucked).toBeGreaterThan(0);
      expect(tucked).toBeLessThanOrEqual(stepM);
      // And it really was free, which is the only promise the caller needs.
      expect(wallAt(clearance)(tucked)).toBe(true);
    }
  });

  it('has nothing to tuck when the wall is flush or the step is a rounding error', () => {
    expect(tuckTowardWall(0.86, wallAt(0))).toBeNull();
    expect(tuckTowardWall(0.86, () => false)).toBeNull();
    expect(tuckTowardWall(MIN_STEP_M / 10, () => true)).toBeNull();
    expect(tuckTowardWall(Number.NaN, () => true)).toBeNull();
  });

  it('lists the tuck scales largest-first, so the car ends up flush', () => {
    for (let index = 1; index < TUCK_SCALES.length; index += 1) {
      expect(TUCK_SCALES[index]).toBeLessThan(TUCK_SCALES[index - 1]);
    }
  });

  it('sweeps a step in pieces no longer than half a car width', () => {
    expect(sweepStops(0)).toBe(1);
    expect(sweepStops(0.4)).toBe(1);
    expect(sweepStops(SWEEP_STEP_M)).toBe(1);
    expect(sweepStops(SWEEP_STEP_M + 0.01)).toBe(2);
    // One clamped frame at 120 mph: deeper than a garage or a row house.
    expect(sweepStops(4.3)).toBe(6);
    expect(sweepStops(-4.3)).toBe(6);
    expect(sweepStops(Number.NaN)).toBe(1);
    expect(sweepStops(4.3, 0)).toBe(1);
  });

  it('walks a car out of a footprint it is deep inside', () => {
    expect(backOutOfFootprint((back) => back >= 12)).toBe(-12);
    expect(backOutOfFootprint((back) => back >= PUSH_OUT_MAX_M)).toBe(-PUSH_OUT_MAX_M);
  });

  it('refuses a room step only when it puts a clear car into a wall', () => {
    // A clear car with a wall in the step is held, as it always was.
    expect(wallRefusesStep(0, 3)).toBe(true);
    expect(wallRefusesStep(0, 0)).toBe(false);
    // A car already touching a footprint is never held: the room has no reverse,
    // so a held car could only turn in place, and a corner-clipped body would be
    // welded there. Every forward step from a clipped corner adds overlap, which
    // is exactly why "adds overlap" was the wrong test.
    expect(wallRefusesStep(3, 3)).toBe(false);
    expect(wallRefusesStep(3, 1)).toBe(false);
    expect(wallRefusesStep(3, 6)).toBe(false);
    expect(wallRefusesStep(1, 2)).toBe(false);
    // A body that cannot be counted is not a wall.
    expect(wallRefusesStep(Number.NaN, 3)).toBe(false);
  });

  it('backs a car inside a footprint out by the shortest half-metre', () => {
    // 1.2 m in: the first half metre does not clear it, the third does.
    expect(backOutOfFootprint((back) => back >= 1.2)).toBe(-1.5);
    // Barely in: one nudge, not four metres.
    expect(backOutOfFootprint((back) => back >= 0.1)).toBe(-PUSH_OUT_STEP_M);
    // Deeper than the policy reaches: stay put rather than be thrown.
    expect(backOutOfFootprint((back) => back > PUSH_OUT_MAX_M + 1)).toBeNull();
  });

  it('pushes out backwards and inside its own limit', () => {
    for (const depth of [0, 0.4, 2.2, 3.9]) {
      const step = backOutOfFootprint((back) => back >= depth);
      expect(step).not.toBeNull();
      expect(step ?? 0).toBeLessThan(0);
      expect(Math.abs(step ?? 0)).toBeLessThanOrEqual(PUSH_OUT_MAX_M + PUSH_OUT_STEP_M);
    }
  });

  it('shuffles a held nose a few degrees a frame, not a turntable', () => {
    const dt = 1 / 60;
    const first = shuffleNose(90, -1, dt, () => true);
    expect(first).not.toBeNull();
    // 24°/s for one 60 Hz frame.
    expect(Math.abs(90 - (first ?? 90))).toBeLessThanOrEqual(WALL_SHUFFLE_DEG_PER_SEC * dt + 1e-9);
    expect(Math.abs(90 - (first ?? 90))).toBeLessThan(1);
  });

  it('turns a held steering axis a whole 24° in a second, either way', () => {
    for (const steering of [-1, 1]) {
      let bearing = 350; // deliberately across north, to catch a wrap bug
      let turned = 0;
      for (let frame = 0; frame < 60; frame += 1) {
        const next = shuffleNose(bearing, steering, 1 / 60, () => true);
        expect(next).not.toBeNull();
        // Shortest angular difference, the way a bearing is read.
        const delta = (((next ?? bearing) - bearing + 540) % 360) - 180;
        turned += delta;
        bearing = next ?? bearing;
        expect(bearing).toBeGreaterThanOrEqual(0);
        expect(bearing).toBeLessThan(360);
      }
      expect(Math.abs(turned - steering * WALL_SHUFFLE_DEG_PER_SEC)).toBeLessThan(0.5);
    }
  });

  it('does not turn a wheel that would turn into a building', () => {
    expect(shuffleNose(90, -1, 1 / 60, () => false)).toBeNull();
    // And a steering axis that is only noise is not a decision.
    expect(shuffleNose(90, STEER_DEAD_ZONE / 2, 1 / 60, () => true)).toBeNull();
    expect(shuffleNose(90, 0, 1 / 60, () => true)).toBeNull();
  });

  it('cannot whip the car round on a stalled frame', () => {
    const bearing = shuffleNose(10, 1, 30, () => true);
    expect(bearing).not.toBeNull();
    expect(Math.abs(10 - (bearing ?? 10))).toBeLessThanOrEqual(
      WALL_SHUFFLE_DEG_PER_SEC * MAX_TURN_SEC + 1e-9,
    );
  });
});
