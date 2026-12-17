// The car's velocity vector: the nose swings, the velocity stays, and the tyres
// bleed the sideways part off. These pin the behaviour a driver feels — a corner
// runs wide and settles, a release straightens up, less grip slides further —
// against the pure step, with no map or WebGL in sight.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DRIVE,
  SLIP_HOLD_MS,
  SLIP_HOLD_START,
  VEHICLE,
  holdSlip,
  lateralGrip,
  slipLine,
  stepVehicle,
} from '../src/app/services/drive.util.ts';

const DT = 1 / 60;

/** Run the step for `seconds`, holding the same input, and return the last frame. */
function drive(state, input, seconds, grip = 1) {
  let frame = { ...state, lateralMps: state.lateralMps ?? 0, moveBearing: state.bearing, moveMph: state.speedMph, slipDeg: 0 };
  for (let t = 0; t < seconds; t += DT) {
    frame = stepVehicle(frame, input, DT, DRIVE.maxMph, grip);
  }
  return frame;
}

const START = { speedMph: 0, bearing: 0, steer: 0 };
const CRUISE_54 = { speedMph: 54, bearing: 0, steer: 0, lateralMps: 0 };
const NONE = { throttle: 0, brake: 0, steering: 0 };

test('a car rolling straight carries no sideways velocity and no slip', () => {
  const frame = drive({ ...CRUISE_54 }, { throttle: 1, brake: 0, steering: 0 }, 2);
  assert.equal(frame.lateralMps, 0);
  assert.equal(frame.slipDeg, 0);
  assert.equal(frame.bearing, 0);
  assert.ok(Math.abs(frame.moveBearing) < 1e-9 || Math.abs(frame.moveBearing - 360) < 1e-9);
  assert.ok(Math.abs(frame.moveMph - frame.speedMph) < 1e-9, 'the whole velocity is forward');
});

test('the pedals and the ceiling are the old ones', () => {
  const full = drive(START, { throttle: 1, brake: 0, steering: 0 }, 10);
  assert.equal(full.speedMph, DRIVE.maxMph);
  // The brake brings the car to rest first and only then backs it up.
  const braking = drive({ ...CRUISE_54 }, { throttle: 0, brake: 1, steering: 0 }, 1.0);
  assert.ok(braking.speedMph > 0 && braking.speedMph < 54 - 40);
  const backing = drive({ ...CRUISE_54 }, { throttle: 0, brake: 1, steering: 0 }, 6);
  assert.equal(backing.speedMph, -DRIVE.reverseMph);
});

test('steady full lock at speed settles near the old 20 degree slide', () => {
  // Hold the speed, as a driver on the throttle would: otherwise the slide
  // bleeds the car down to where the tyres hold again.
  let frame = { ...CRUISE_54, moveBearing: 0, moveMph: 54, slipDeg: 0 };
  let peak = 0;
  for (let t = 0; t < 1.5; t += DT) {
    frame = stepVehicle(
      frame,
      { throttle: frame.speedMph < 54 ? 1 : 0, brake: 0, steering: 1 },
      DT,
    );
    peak = Math.max(peak, frame.slipDeg);
  }
  // The nose is right of the travel in a right-hand corner, which is positive.
  assert.ok(peak > 15 && peak < 28, `peak slip ${peak}`);
  assert.ok(frame.lateralMps < 0, 'the velocity is left of the nose in a right-hand corner');
  assert.ok(frame.bearing > 0, 'and the nose has come round');
});

test('a car at a crawl corners without sliding', () => {
  const frame = drive({ speedMph: 10, bearing: 0, steer: 0, lateralMps: 0 }, { throttle: 1, brake: 0, steering: 1 }, 1);
  assert.ok(Math.abs(frame.slipDeg) < 7, `slip ${frame.slipDeg}`);
});

test('the slide builds over time rather than appearing at once', () => {
  let frame = { ...CRUISE_54, moveBearing: 0, moveMph: 54, slipDeg: 0 };
  frame = stepVehicle(frame, { throttle: 0, brake: 0, steering: 1 }, DT);
  const first = Math.abs(frame.slipDeg);
  for (let t = 0; t < 1; t += DT) {
    frame = stepVehicle(frame, { throttle: 0, brake: 0, steering: 1 }, DT);
  }
  assert.ok(first < 2, `the first frame slips ${first}`);
  assert.ok(Math.abs(frame.slipDeg) > first * 5);
});

test('letting go of the wheel pulls the car back onto its line', () => {
  const turning = drive({ ...CRUISE_54 }, { throttle: 0, brake: 0, steering: 1 }, 1.2);
  assert.ok(Math.abs(turning.slipDeg) > 10);
  const straight = drive(turning, NONE, 2.5);
  assert.ok(Math.abs(straight.slipDeg) < 2, `still slipping ${straight.slipDeg}`);
  assert.ok(Math.abs(straight.lateralMps) < 0.5);
});

test('less grip turns the nose slower and slides further', () => {
  const dry = drive({ ...CRUISE_54 }, { throttle: 0, brake: 0, steering: 1 }, 1.5, 1);
  const wet = drive({ ...CRUISE_54 }, { throttle: 0, brake: 0, steering: 1 }, 1.5, 0.55);
  assert.ok(Math.abs(wet.slipDeg) > Math.abs(dry.slipDeg), `${wet.slipDeg} vs ${dry.slipDeg}`);
  assert.ok(wet.bearing < dry.bearing, 'a slick road is steered early');
});

test('a slide costs speed, and a straight run does not', () => {
  const straight = drive({ ...CRUISE_54 }, NONE, 1);
  const sliding = drive({ ...CRUISE_54 }, { throttle: 0, brake: 0, steering: 1 }, 1);
  assert.ok(sliding.speedMph < straight.speedMph);
});

test('sideways velocity handed to the car is carried, then taken back', () => {
  // A car knocked sideways at a standstill — what a wall scrape leaves behind.
  const knocked = { speedMph: 0, bearing: 0, steer: 0, lateralMps: 4 };
  const first = stepVehicle(knocked, NONE, DT);
  assert.ok(first.lateralMps > 3, 'it keeps sliding');
  assert.ok(Math.abs(first.moveBearing - 90) < 1, 'to the right of a north-facing nose');
  assert.ok(first.moveMph > 0);
  const later = drive(first, NONE, 1.5);
  assert.ok(Math.abs(later.lateralMps) < 0.01, 'and the tyres kill it at a crawl');
});

test('backing up round a corner mirrors the slip, and moves the car backwards', () => {
  const back = drive({ speedMph: -8, bearing: 0, steer: 0, lateralMps: 0 }, { throttle: 0, brake: 1, steering: 1 }, 0.8);
  assert.ok(back.speedMph < 0);
  assert.ok(back.moveMph < 0, 'the whole velocity is backwards');
  assert.ok(back.bearing > 180 && back.bearing < 360, 'a reversing car swings its nose the other way');
});

test('the state a caller from before the vector model passes still works', () => {
  const frame = stepVehicle({ speedMph: 30, bearing: 90, steer: 0 }, NONE, DT);
  assert.equal(frame.lateralMps, 0);
  assert.ok(frame.speedMph <= 30);
  assert.ok(Number.isFinite(frame.moveBearing));
});

test('a slide the HUD announced is still readable after the wheel comes back', () => {
  // The chip used to vanish in the frame the corner ended: the car straightens
  // at `steerReturnPerSec`, so the last announced degrees went by inside one
  // blink. Half a second past the slide is what makes the word readable.
  const slid = holdSlip(SLIP_HOLD_START, 12, 1_000);
  assert.equal(slid.deg, 12);
  assert.equal(slipLine(slid.deg), 'Drifting 12° right');
  const held = holdSlip(slid, 1, 1_000 + SLIP_HOLD_MS - 1);
  assert.equal(held.deg, 12, 'the chip still reads the slide that happened');
  assert.equal(slipLine(held.deg), 'Drifting 12° right');
  const over = holdSlip(held, 1, 1_000 + SLIP_HOLD_MS);
  assert.equal(over.deg, 1, 'and then it is the quiet frame it is');
  assert.equal(slipLine(over.deg), null);
  assert.equal(over.untilMs, 0);
});

test('a stopped car is not drifting, however the last angle read', () => {
  // A traffic car or a wall can stop the car with the nose still turned, and
  // `slipDeg` is `atan2(lateral, forward)`: a tiny forward speed left the chip
  // reading "Drifting 90° right" on a car that had already stopped.
  const slid = holdSlip(SLIP_HOLD_START, 90, 1_000);
  assert.equal(slipLine(slid.deg), 'Drifting 90° right');
  const parked = holdSlip(slid, 90, 1_100, false);
  assert.equal(parked.deg, 0);
  assert.equal(slipLine(parked.deg), null);
  assert.equal(parked.untilMs, 0, 'nothing left to hold');
});

test('a corner below the notice angle is never announced, held or not', () => {
  const quiet = holdSlip(SLIP_HOLD_START, VEHICLE.slipNoticeDeg - 0.5, 500);
  assert.equal(slipLine(quiet.deg), null);
  assert.equal(quiet.untilMs, 0, 'nothing to hold');
  // Junk is silence, not a made-up angle.
  assert.equal(slipLine(holdSlip(SLIP_HOLD_START, Number.NaN, 500).deg), null);
});

test('the tyres hold harder at a crawl than at speed, and the curve is continuous', () => {
  assert.equal(lateralGrip(0), VEHICLE.lateralGripLow);
  assert.ok(Math.abs(lateralGrip(40) - VEHICLE.lateralGripHigh) < 1e-9);
  let previous = lateralGrip(0);
  for (let mps = 0.5; mps <= 40; mps += 0.5) {
    const now = lateralGrip(mps);
    assert.ok(now <= previous + 1e-9, 'it only ever falls with speed');
    assert.ok(previous - now < 2, `no kink near ${mps} m/s`);
    previous = now;
  }
});
