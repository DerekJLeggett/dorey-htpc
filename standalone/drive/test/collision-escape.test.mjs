// The policies that keep a car from being stuck on a building.
//
// The drive's collision test is a MapLibre query, so these rules are written as
// arithmetic in `collision-escape.ts` and checked here against a wall that is
// just a number: clearance in metres, or a bearing that is blocked.
import test from 'node:test';
import assert from 'node:assert/strict';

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
} from '../src/app/services/collision-escape.ts';

/** A wall `clearanceM` ahead: any step shorter than that is free. */
const wallAt = (clearanceM) => (stepM) => stepM < clearanceM;

test('a blocked step is tucked as close to the wall as fits', () => {
  // 0.86 m is one frame of travel at 70 mph. A wall 0.3 m away takes the
  // quarter step (0.215 m); the half step would be inside it.
  assert.equal(tuckTowardWall(0.86, wallAt(0.3)), 0.86 * 0.25);
  // Room for the half step: take it, nearest the wall.
  assert.equal(tuckTowardWall(0.86, wallAt(0.6)), 0.86 * 0.5);
});

test('a tuck is never longer than the step it replaces, nor zero', () => {
  for (const clearance of [0.01, 0.1, 0.3, 1, 5]) {
    const stepM = 0.86;
    const tucked = tuckTowardWall(stepM, wallAt(clearance));
    if (tucked === null) continue;
    assert.ok(tucked > 0 && tucked <= stepM, `${tucked} of ${stepM}`);
    // And it really was free, which is the only promise the caller needs.
    assert.ok(wallAt(clearance)(tucked));
  }
});

test('nothing to tuck when the wall is flush or the step is a rounding error', () => {
  assert.equal(tuckTowardWall(0.86, wallAt(0)), null);
  assert.equal(tuckTowardWall(0.86, () => false), null);
  const tiny = MIN_STEP_M / 10;
  assert.equal(tuckTowardWall(tiny, () => true), null);
  assert.equal(tuckTowardWall(Number.NaN, () => true), null);
});

test('the tuck list is largest-first, so the car ends up flush', () => {
  for (let index = 1; index < TUCK_SCALES.length; index += 1) {
    assert.ok(TUCK_SCALES[index] < TUCK_SCALES[index - 1]);
  }
});

test('a step is swept in pieces no longer than half a car width', () => {
  assert.equal(sweepStops(0), 1);
  assert.equal(sweepStops(0.4), 1);
  assert.equal(sweepStops(SWEEP_STEP_M), 1);
  assert.equal(sweepStops(SWEEP_STEP_M + 0.01), 2);
  // One clamped frame at 120 mph: deeper than a garage or a row house.
  assert.equal(sweepStops(4.3), 6);
  // A reverse step sweeps by its own length, and nonsense is one piece.
  assert.equal(sweepStops(-4.3), 6);
  assert.equal(sweepStops(Number.NaN), 1);
  assert.equal(sweepStops(4.3, 0), 1);
});

test('a car deep inside a footprint can still be walked out of it', () => {
  // Past the old four-metre limit, which is the weld: nothing on the controls
  // moved a car whose nearest edge was five metres away.
  assert.equal(backOutOfFootprint((back) => back >= 12), -12);
  // And the reach stops at the policy's own limit, not at a building's size.
  assert.equal(backOutOfFootprint((back) => back >= PUSH_OUT_MAX_M), -PUSH_OUT_MAX_M);
});

test('a room refuses a step only when it puts a clear car into a wall', () => {
  // A clear car with a wall in the step is held, as it always was.
  assert.equal(wallRefusesStep(0, 3), true);
  assert.equal(wallRefusesStep(0, 0), false);
  // A car already touching a footprint is never held: the room has no reverse,
  // so a held car could only turn in place, and a corner-clipped body would be
  // welded there. Every forward step from a clipped corner adds overlap, which
  // is exactly why "adds overlap" was the wrong test.
  assert.equal(wallRefusesStep(3, 3), false);
  assert.equal(wallRefusesStep(3, 1), false);
  assert.equal(wallRefusesStep(3, 6), false);
  assert.equal(wallRefusesStep(1, 2), false);
  // A body that cannot be counted is not a wall.
  assert.equal(wallRefusesStep(Number.NaN, 3), false);
});

test('a car inside a footprint is backed out by the shortest half-metre', () => {
  // 1.2 m in: the first half metre does not clear it, the third does.
  assert.equal(backOutOfFootprint((back) => back >= 1.2), -1.5);
  // Barely in: one nudge, not four metres.
  assert.equal(backOutOfFootprint((back) => back >= 0.1), -PUSH_OUT_STEP_M);
  // Deeper than the policy reaches: stay put rather than be thrown.
  assert.equal(backOutOfFootprint((back) => back > PUSH_OUT_MAX_M + 1), null);
});

test('a push-out is always backwards and inside its own limit', () => {
  for (const depth of [0, 0.4, 2.2, 3.9]) {
    const step = backOutOfFootprint((back) => back >= depth);
    assert.ok(step !== null && step < 0, `${step}`);
    assert.ok(Math.abs(step) <= PUSH_OUT_MAX_M + PUSH_OUT_STEP_M);
  }
});

test('a held car shuffles its nose a few degrees a frame, not a turntable', () => {
  const dt = 1 / 60;
  const first = shuffleNose(90, -1, dt, () => true);
  assert.ok(first !== null);
  // 24°/s for one 60 Hz frame.
  assert.ok(Math.abs(90 - first) <= WALL_SHUFFLE_DEG_PER_SEC * dt + 1e-9);
  assert.ok(Math.abs(90 - first) < 1);
});

test('a held steering axis turns the nose a whole 24° in a second, either way', () => {
  for (const steering of [-1, 1]) {
    let bearing = 350; // deliberately across north, to catch a wrap bug
    let turned = 0;
    for (let frame = 0; frame < 60; frame += 1) {
      const next = shuffleNose(bearing, steering, 1 / 60, () => true);
      assert.ok(next !== null);
      // Shortest angular difference, the way a bearing is read.
      const delta = ((next - bearing + 540) % 360) - 180;
      turned += delta;
      bearing = next;
      assert.ok(bearing >= 0 && bearing < 360, `${bearing} left 0..360`);
    }
    assert.ok(Math.abs(turned - steering * WALL_SHUFFLE_DEG_PER_SEC) < 0.5, `${turned}`);
  }
});

test('a wheel that would turn into a building does not turn', () => {
  assert.equal(shuffleNose(90, -1, 1 / 60, () => false), null);
  // And a steering axis that is only noise is not a decision.
  assert.equal(shuffleNose(90, STEER_DEAD_ZONE / 2, 1 / 60, () => true), null);
  assert.equal(shuffleNose(90, 0, 1 / 60, () => true), null);
});

test('a stalled frame cannot whip the car round', () => {
  const bearing = shuffleNose(10, 1, 30, () => true);
  assert.ok(bearing !== null);
  assert.ok(Math.abs(10 - bearing) <= WALL_SHUFFLE_DEG_PER_SEC * MAX_TURN_SEC + 1e-9);
});
