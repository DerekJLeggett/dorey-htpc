// The walkers' step: the legs take turns, and no foot goes under the road.
//
// The stride lives in `boss-stride.ts` because the model file imports the mesh
// builder, which `node --test` cannot load. These are the rules a still frame
// cannot show: a leg that never moves, a leg that moves with its partner, and a
// foot that sinks through the asphalt on the back swing.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FOOTFALL_MS,
  bossFootHeights,
  bossFootfall,
  bossLegDegrees,
  bossStride,
} from '../src/app/components/drive/boss-stride.ts';

const WALKERS = ['godzilla', 'kong'];

test('the phoenix beats its wings and does not step', () => {
  for (const ms of [0, 250, 1000, 4321]) {
    assert.deepEqual(bossStride('phoenix', ms), { pitchDeg: 0, bob: 0, armDeg: 0, legDeg: 0 });
    assert.equal(bossLegDegrees('phoenix', ms, 1), 0);
    assert.ok(bossFootHeights('phoenix', ms).every((height) => height === 0));
  }
});

test('the legs take turns rather than moving as one', () => {
  for (const kind of WALKERS) {
    let moving = 0;
    for (let ms = 0; ms < 6000; ms += 17) {
      const right = bossLegDegrees(kind, ms, 1);
      const left = bossLegDegrees(kind, ms, -1);
      // One forward while the other is back, at every instant. A product, not a
      // sign: sin(π) is 1e-16, and a float that small is not a direction.
      assert.ok(right * left <= 0, `${kind} at ${ms}ms: ${right} / ${left}`);
      if (Math.abs(right) > 1) {
        moving += 1;
      }
    }
    assert.ok(moving > 300, `${kind} only stepped in ${moving} of 353 samples`);
  }
});

test('a step reaches forward further than it pushes back', () => {
  for (const kind of WALKERS) {
    let forward = 0;
    let back = 0;
    for (let ms = 0; ms < 6000; ms += 3) {
      const degrees = bossLegDegrees(kind, ms, 1);
      forward = Math.max(forward, degrees);
      back = Math.min(back, degrees);
    }
    assert.ok(forward >= 10, `${kind} only reaches ${forward}° forward`);
    assert.ok(-back < forward * 0.5, `${kind} pushes ${back}° back against ${forward}° forward`);
  }
});

test('a foot never goes under the road, and the lowest one rests on it', () => {
  for (const kind of WALKERS) {
    for (let ms = 0; ms < 6000; ms += 7) {
      const feet = bossFootHeights(kind, ms);
      // Three corners a foot: the toe, the heel, and the ankle rim behind it.
      assert.equal(feet.length, 6);
      const lowest = Math.min(...feet);
      assert.ok(lowest > -1e-9, `${kind} at ${ms}ms put a foot ${lowest} under the road`);
      // The bob is the deepest corner exactly, so the body settles onto the
      // planted foot instead of hovering above it.
      assert.ok(Math.abs(lowest) < 1e-9, `${kind} at ${ms}ms floats ${lowest} above the road`);
    }
  }
});

test('the body settles by centimetres, not by a body length', () => {
  for (const kind of WALKERS) {
    let lowest = Infinity;
    let highest = -Infinity;
    for (let ms = 0; ms < 6000; ms += 5) {
      const { bob } = bossStride(kind, ms);
      lowest = Math.min(lowest, bob);
      highest = Math.max(highest, bob);
    }
    assert.ok(lowest === 0, `${kind} lifts at rest by ${lowest}`);
    assert.ok(highest > 0.002 && highest < 0.04, `${kind} bobs ${highest} of its own height`);
  }
});

test('each foot lands at the far end of its swing, and the dust fades', () => {
  for (const kind of WALKERS) {
    const rates = { godzilla: 2.1, kong: 3 };
    const cycleMs = ((Math.PI * 2) / rates[kind]) * 1000;
    // The plant is a quarter cycle in: the swing's forward peak.
    const plant = bossFootfall(kind, cycleMs / 4, 1);
    assert.ok(plant.strength > 0.99, `${kind} plants at only ${plant.strength}`);
    // Forward of the hip, because the foot has just reached ahead of it.
    assert.ok(plant.forward < 0, `${kind} lands ${plant.forward} behind its hip`);
    // A later frame of the same landing is weaker, and it is over by the end.
    const later = bossFootfall(kind, cycleMs / 4 + FOOTFALL_MS / 2, 1);
    assert.ok(later.strength > 0 && later.strength < plant.strength, kind);
    assert.equal(bossFootfall(kind, cycleMs / 4 + FOOTFALL_MS, 1).strength, 0);
  }
});

test('two feet are never both landing, and a landing is a moment not a smear', () => {
  const rates = { godzilla: 2.1, kong: 3 };
  for (const kind of WALKERS) {
    const cycleMs = ((Math.PI * 2) / rates[kind]) * 1000;
    let rightFrames = 0;
    let samples = 0;
    for (let ms = 0; ms < 6000; ms += 7) {
      const right = bossFootfall(kind, ms, 1).strength;
      const left = bossFootfall(kind, ms, -1).strength;
      // Half a stride apart and shorter than half a stride each, so a moment
      // with two puffs on the road is not a stride this rig can make.
      assert.ok(!(right > 0 && left > 0), `${kind} lands both feet at ${ms}ms`);
      if (right > 0) {
        rightFrames += 1;
      }
      samples += 1;
    }
    // Each foot's dust is on screen for `FOOTFALL_MS` of its own cycle: a
    // landing is a moment, not a trail behind the foot.
    const expected = FOOTFALL_MS / cycleMs;
    assert.ok(
      Math.abs(rightFrames / samples - expected) < 0.02,
      `${kind} dusts for ${rightFrames / samples} of the stride, not ${expected}`,
    );
  }
});

test('the phoenix throws no dust, and a bad clock lands nothing', () => {
  for (const ms of [0, 250, 1000, 4321]) {
    assert.deepEqual(bossFootfall('phoenix', ms, 1), { strength: 0, forward: 0 });
  }
  for (const kind of ['phoenix', ...WALKERS]) {
    for (const clock of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const fall = bossFootfall(kind, clock, 1);
      assert.ok(Number.isFinite(fall.strength), `${kind} strength at ${clock}`);
      assert.ok(Number.isFinite(fall.forward), `${kind} forward at ${clock}`);
    }
  }
});

test('the step is periodic, and a bad clock stands still', () => {
  const rates = { godzilla: 2.1, kong: 3 };
  for (const kind of WALKERS) {
    const periodMs = ((Math.PI * 2) / rates[kind]) * 1000;
    const first = bossStride(kind, 1234);
    const second = bossStride(kind, 1234 + periodMs);
    assert.ok(Math.abs(first.pitchDeg - second.pitchDeg) < 1e-9, kind);
    assert.ok(Math.abs(first.legDeg - second.legDeg) < 1e-9, kind);
    assert.ok(Math.abs(first.armDeg - second.armDeg) < 1e-9, kind);
    assert.ok(Math.abs(first.bob - second.bob) < 1e-9, kind);
  }
  for (const kind of ['phoenix', ...WALKERS]) {
    for (const clock of [Number.NaN, Number.POSITIVE_INFINITY, 0]) {
      const step = bossStride(kind, clock);
      assert.ok(Number.isFinite(step.bob), `${kind} bob at ${clock}`);
      assert.ok(Number.isFinite(step.legDeg), `${kind} leg at ${clock}`);
      assert.ok(Number.isFinite(step.pitchDeg), `${kind} pitch at ${clock}`);
    }
  }
});
