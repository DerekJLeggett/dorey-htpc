// The stunt chain's arithmetic: what a drift, an air and a near miss are worth,
// and when a chain stops being one.
//
// The HUD and the solo score both read these numbers, so they are pinned
// without WebGL: a state, a frame of driving, and a clock the test owns.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STUNT,
  STUNT_CHAIN_START,
  awardNearMiss,
  chainFor,
  stepStuntChain,
  stuntLabel,
  stuntPower,
} from '../src/app/components/drive/stunt-chain.ts';
import { DRIVE, slipDeg, stepVehicle } from '../src/app/services/drive.util.ts';

const frame = (over = {}) => ({ dtSec: 0.1, speedMph: 40, slipDeg: 0, airMetres: 0, broken: false, ...over });

test('a hard drift feeds the chain and raises the multiplier', () => {
  let state = STUNT_CHAIN_START;
  let now = 1_000;
  let lastKind = null;
  for (let index = 0; index < 60; index += 1) {
    const step = stepStuntChain(state, frame({ slipDeg: 20 }), now);
    state = step.state;
    now += 100;
    if (step.kind) lastKind = step.kind;
  }
  assert.equal(lastKind, 'drift');
  // 12 + (20 - 4) * 2.4 = 50.4 points a second before the multiplier.
  assert.ok(state.points > 200, `a six-second drift earned ${state.points}`);
  assert.ok(state.chain >= 2, `the multiplier climbed to ${state.chain}`);
  assert.ok(stuntPower(state) >= 0 && stuntPower(state) <= 1);
});

test('a chain lapses after its window, and the points are kept', () => {
  const first = stepStuntChain(STUNT_CHAIN_START, frame({ slipDeg: 24 }), 1_000);
  assert.ok(first.state.chainPoints > 0);
  const quiet = stepStuntChain(first.state, frame({ speedMph: 0 }), 1_000 + STUNT.windowMs + 1);
  assert.equal(quiet.ended, true);
  assert.equal(quiet.state.chain, 1);
  assert.equal(quiet.state.chainPoints, 0);
  assert.equal(quiet.state.points, first.state.points);
});

test('a collision ends the chain where it stands', () => {
  let state = STUNT_CHAIN_START;
  let now = 1_000;
  for (let index = 0; index < 40; index += 1) {
    state = stepStuntChain(state, frame({ slipDeg: 26 }), now).state;
    now += 100;
  }
  assert.ok(state.chain >= 2);
  const broken = stepStuntChain(state, frame({ slipDeg: 26, broken: true }), now);
  assert.equal(broken.ended, true);
  assert.equal(broken.state.chain, 1);
  assert.equal(broken.state.chainPoints, 0);
  assert.equal(broken.gained, 0);
  // The next frame starts a new chain at ×1.
  const restart = stepStuntChain(broken.state, frame({ slipDeg: 26 }), now + 100);
  assert.equal(restart.state.chain, 1);
  assert.ok(restart.gained > 0);
});

test('air feeds while it lasts and pays a landing bonus once', () => {
  const up = stepStuntChain(STUNT_CHAIN_START, frame({ airMetres: 3 }), 1_000);
  assert.equal(up.kind, 'air');
  assert.ok(up.gained > 0);
  const down = stepStuntChain(up.state, frame({ airMetres: 0 }), 1_100);
  assert.equal(down.kind, 'landing');
  assert.equal(down.gained, Math.round(3 * STUNT.airLandingPerM));
  const after = stepStuntChain(down.state, frame({ airMetres: 0 }), 1_200);
  assert.equal(after.gained, 0);
  assert.equal(after.kind, null);
});

test('a pass is worth its burst times the multiplier it lands in', () => {
  const warm = { ...STUNT_CHAIN_START, chain: 3, chainPoints: 420, untilMs: 2_000 };
  const pass = awardNearMiss(warm, 1_500);
  assert.equal(pass.kind, 'nearmiss');
  assert.equal(pass.gained, STUNT.nearMissPoints * 3);
  assert.equal(pass.state.points, pass.gained);
});

test('a pass cashes in the chain but does not build it', () => {
  // A real drive (bench 2026-12-11, throttle held down a street of traffic)
  // reached ×8 in fourteen seconds: every pass added `40 × chain` to the
  // chain's own total, so free traffic fed the cap without a corner. A pass is
  // paid at the multiplier and refreshes the window, and stops there.
  const warm = { ...STUNT_CHAIN_START, chain: 3, chainPoints: STUNT.pointsPerStep * 2, untilMs: 2_000 };
  const pass = awardNearMiss(warm, 1_600);
  assert.equal(pass.gained, STUNT.nearMissPoints * 3);
  assert.equal(pass.state.chain, 3);
  assert.equal(pass.state.chainPoints, STUNT.pointsPerStep * 2);
  assert.equal(pass.chainUp, false);
  assert.equal(pass.state.untilMs, 1_600 + STUNT.windowMs);
});

test('a lapsed chain refuses a pass rather than reviving it', () => {
  const stale = { ...STUNT_CHAIN_START, chain: 4, chainPoints: 700, untilMs: 1_000 };
  const pass = awardNearMiss(stale, 2_000);
  assert.equal(pass.ended, true);
  assert.equal(pass.gained, 0);
  assert.equal(pass.state.chain, 1);
});

test('a slide at the speed the tyres call a drift is paid for', () => {
  // The car carries 5.9° at 30 mph of full lock, and the HUD already says
  // "Drift" from 4°; the chain's floor is that same number, where an 8° floor
  // meant a corner the tyres and the chip both called a drift paid nothing.
  assert.ok(slipDeg(1, 30 / 2.23694) >= STUNT.driftMinDeg);
  assert.ok(slipDeg(1, 25 / 2.23694) < STUNT.driftMinDeg);

  const crawl = stepStuntChain(STUNT_CHAIN_START, frame({ speedMph: 25, slipDeg: 2.5 }), 1_000);
  assert.equal(crawl.gained, 0);
  const corner = stepStuntChain(STUNT_CHAIN_START, frame({ speedMph: 30, slipDeg: 6 }), 1_000);
  assert.ok(corner.gained > 0);
});

test('one flat-out street corner reaches the first multiplier', () => {
  // The body's own step rather than a made-up slide: a 90° corner held at full
  // lock with the throttle down is the most a street offers. At a 30 mph entry
  // it lasts 2.7 s and paid 67 points, so the old 180-point step meant the
  // multiplier could not rise on any corner — the chip was decoration.
  let vehicle = { speedMph: 30, bearing: 0, steer: 0, lateralMps: 0 };
  let state = STUNT_CHAIN_START;
  let now = 1_000;
  for (let index = 0; index < 600 && Math.abs(vehicle.bearing) < 90; index += 1) {
    const step = stepVehicle(
      vehicle,
      { throttle: true, brake: false, steering: 1 },
      1 / 60,
      DRIVE.maxMph,
      1,
    );
    vehicle = {
      speedMph: step.speedMph,
      bearing: step.bearing,
      steer: step.steer,
      lateralMps: step.lateralMps,
    };
    state = stepStuntChain(
      state,
      {
        dtSec: 1 / 60,
        speedMph: step.speedMph,
        slipDeg: step.slipDeg,
        airMetres: 0,
        broken: false,
      },
      now,
    ).state;
    now += 1000 / 60;
  }
  assert.ok(Math.abs(vehicle.bearing) >= 90, 'the corner really turned');
  assert.ok(
    state.chain >= 2,
    `one corner reached ×${state.chain} with ${state.chainPoints.toFixed(0)} points`,
  );
  // One corner is the first step, not a shortcut to the cap.
  assert.ok(state.chain < STUNT.maxChain, `one corner reached ×${state.chain}`);
});

test('two bends taken close together link into one chain', () => {
  // A chain is a RUN of driving, not a tally of corners: the window is 2.6 s,
  // so an S-bend with a short link between the two corners must carry the
  // first corner's points into the second, and the second must pay at the
  // multiplier the first built. Driven a street apart the chain would lapse and
  // each corner would start again at ×1 — that is the difference this pins.
  let vehicle = { speedMph: 30, bearing: 0, steer: 0, lateralMps: 0 };
  let state = STUNT_CHAIN_START;
  let now = 1_000;
  let ended = false;
  const chains = [];

  const frame = (steering) => {
    const car = stepVehicle(
      vehicle,
      { throttle: true, brake: false, steering },
      1 / 60,
      DRIVE.maxMph,
      1,
    );
    vehicle = {
      speedMph: car.speedMph,
      bearing: car.bearing,
      steer: car.steer,
      lateralMps: car.lateralMps,
    };
    const step = stepStuntChain(
      state,
      {
        dtSec: 1 / 60,
        speedMph: car.speedMph,
        slipDeg: car.slipDeg,
        airMetres: 0,
        broken: false,
      },
      now,
    );
    state = step.state;
    ended = ended || step.ended;
    now += 1000 / 60;
    chains.push(state.chain);
  };

  /** Full lock until the nose has turned 90° from where this corner began. */
  const corner = (steering) => {
    const goal = vehicle.bearing + steering * 90;
    for (let index = 0; index < 400 && Math.abs(vehicle.bearing - goal) > 0.5; index += 1) {
      frame(steering);
    }
  };

  corner(1);
  assert.ok(state.chain >= 2, `the first bend reached ×${state.chain}`);
  const afterFirst = state.chain;
  const firstDone = chains.length;

  // The link between the bends: the wheel comes back for a moment, which is
  // what a driver does before the next corner. 1.2 s is about 16 m at 30 mph.
  for (let index = 0; index < 72; index += 1) frame(0);

  corner(-1);
  assert.equal(ended, false, 'the chain lapsed in the link between the bends');
  assert.ok(
    chains.slice(firstDone).every((chain) => chain >= afterFirst),
    `the multiplier fell below ×${afterFirst} between the bends: ${chains.slice(firstDone).join(',')}`,
  );
  assert.ok(
    state.chain > afterFirst,
    `the second bend did not pay at the first one's multiplier (×${afterFirst} → ×${state.chain})`,
  );
});

test('the multiplier is capped, and its bar is full at the cap', () => {
  assert.equal(chainFor(0), 1);
  assert.equal(chainFor(STUNT.pointsPerStep), 2);
  assert.equal(chainFor(STUNT.pointsPerStep * 100), STUNT.maxChain);
  assert.equal(stuntPower({ ...STUNT_CHAIN_START, chain: STUNT.maxChain }), 1);
  assert.equal(stuntLabel('nearmiss'), 'Near miss');
  assert.equal(stuntLabel(null), 'Chain');
});
