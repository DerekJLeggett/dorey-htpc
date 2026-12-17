// The walkers' step: the legs take turns, and no foot goes under the road.
//
// The stride lives in `boss-stride.ts` because the model file imports the mesh
// builder. These are the rules a still frame cannot show: a leg that never
// moves, a leg that moves with its partner, and a foot that sinks through the
// asphalt on the back swing.
import { describe, expect, it } from 'vitest';

import {
  FOOTFALL_MS,
  bossFootHeights,
  bossFootfall,
  bossLegDegrees,
  bossStride,
  type StrideKind,
} from './boss-stride';

const WALKERS = ['godzilla', 'kong'] as const;
const WALKER_RATES: Record<(typeof WALKERS)[number], number> = { godzilla: 2.1, kong: 3 };
const ALL: StrideKind[] = ['phoenix', ...WALKERS];

describe('boss stride', () => {
  it('beats the phoenix’s wings and does not step', () => {
    for (const ms of [0, 250, 1000, 4321]) {
      expect(bossStride('phoenix', ms)).toEqual({ pitchDeg: 0, bob: 0, armDeg: 0, legDeg: 0 });
      expect(bossLegDegrees('phoenix', ms, 1)).toBe(0);
      expect(bossFootHeights('phoenix', ms).every((height) => height === 0)).toBe(true);
    }
  });

  it('takes the legs in turns rather than moving them as one', () => {
    for (const kind of WALKERS) {
      let moving = 0;
      for (let ms = 0; ms < 6000; ms += 17) {
        const right = bossLegDegrees(kind, ms, 1);
        const left = bossLegDegrees(kind, ms, -1);
        // One forward while the other is back, at every instant. A product, not
        // a sign: sin(π) is 1e-16, and a float that small is not a direction.
        expect(right * left).toBeLessThanOrEqual(0);
        if (Math.abs(right) > 1) {
          moving += 1;
        }
      }
      expect(moving).toBeGreaterThan(300); // of 353 samples
    }
  });

  it('reaches a step forward further than it pushes back', () => {
    for (const kind of WALKERS) {
      let forward = 0;
      let back = 0;
      for (let ms = 0; ms < 6000; ms += 3) {
        const degrees = bossLegDegrees(kind, ms, 1);
        forward = Math.max(forward, degrees);
        back = Math.min(back, degrees);
      }
      expect(forward).toBeGreaterThanOrEqual(10);
      expect(-back).toBeLessThan(forward * 0.5);
    }
  });

  it('never puts a foot under the road, and rests the lowest on it', () => {
    for (const kind of WALKERS) {
      for (let ms = 0; ms < 6000; ms += 7) {
        const feet = bossFootHeights(kind, ms);
        // Three corners a foot: the toe, the heel, and the ankle rim behind it.
        expect(feet.length).toBe(6);
        const lowest = Math.min(...feet);
        expect(lowest).toBeGreaterThan(-1e-9);
        // The bob is the deepest corner exactly, so the body settles onto the
        // planted foot instead of hovering above it.
        expect(Math.abs(lowest)).toBeLessThan(1e-9);
      }
    }
  });

  it('settles the body by centimetres, not by a body length', () => {
    for (const kind of WALKERS) {
      let lowest = Infinity;
      let highest = -Infinity;
      for (let ms = 0; ms < 6000; ms += 5) {
        const { bob } = bossStride(kind, ms);
        lowest = Math.min(lowest, bob);
        highest = Math.max(highest, bob);
      }
      expect(lowest).toBe(0); // it lifts at rest by nothing
      expect(highest).toBeGreaterThan(0.002);
      expect(highest).toBeLessThan(0.04);
    }
  });

  it('lands each foot at the far end of its swing, and fades the dust', () => {
    for (const kind of WALKERS) {
      const cycleMs = ((Math.PI * 2) / WALKER_RATES[kind]) * 1000;
      // The plant is a quarter cycle in: the swing's forward peak.
      const plant = bossFootfall(kind, cycleMs / 4, 1);
      expect(plant.strength).toBeGreaterThan(0.99);
      // Forward of the hip, because the foot has just reached ahead of it.
      expect(plant.forward).toBeLessThan(0);
      // A later frame of the same landing is weaker, and it is over by the end.
      const later = bossFootfall(kind, cycleMs / 4 + FOOTFALL_MS / 2, 1);
      expect(later.strength).toBeGreaterThan(0);
      expect(later.strength).toBeLessThan(plant.strength);
      expect(bossFootfall(kind, cycleMs / 4 + FOOTFALL_MS, 1).strength).toBe(0);
    }
  });

  it('never lands both feet at once, and makes a landing a moment not a smear', () => {
    for (const kind of WALKERS) {
      const cycleMs = ((Math.PI * 2) / WALKER_RATES[kind]) * 1000;
      let rightFrames = 0;
      let samples = 0;
      for (let ms = 0; ms < 6000; ms += 7) {
        const right = bossFootfall(kind, ms, 1).strength;
        const left = bossFootfall(kind, ms, -1).strength;
        // Half a stride apart and shorter than half a stride each, so a moment
        // with two puffs on the road is not a stride this rig can make.
        expect(right > 0 && left > 0).toBe(false);
        if (right > 0) {
          rightFrames += 1;
        }
        samples += 1;
      }
      // Each foot's dust is on screen for `FOOTFALL_MS` of its own cycle: a
      // landing is a moment, not a trail behind the foot.
      const expected = FOOTFALL_MS / cycleMs;
      expect(Math.abs(rightFrames / samples - expected)).toBeLessThan(0.02);
    }
  });

  it('throws no dust for the phoenix, and lands nothing on a bad clock', () => {
    for (const ms of [0, 250, 1000, 4321]) {
      expect(bossFootfall('phoenix', ms, 1)).toEqual({ strength: 0, forward: 0 });
    }
    for (const kind of ALL) {
      for (const clock of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const fall = bossFootfall(kind, clock, 1);
        expect(Number.isFinite(fall.strength)).toBe(true);
        expect(Number.isFinite(fall.forward)).toBe(true);
      }
    }
  });

  it('repeats its step, and stands still on a bad clock', () => {
    for (const kind of WALKERS) {
      const periodMs = ((Math.PI * 2) / WALKER_RATES[kind]) * 1000;
      const first = bossStride(kind, 1234);
      const second = bossStride(kind, 1234 + periodMs);
      expect(Math.abs(first.pitchDeg - second.pitchDeg)).toBeLessThan(1e-9);
      expect(Math.abs(first.legDeg - second.legDeg)).toBeLessThan(1e-9);
      expect(Math.abs(first.armDeg - second.armDeg)).toBeLessThan(1e-9);
      expect(Math.abs(first.bob - second.bob)).toBeLessThan(1e-9);
    }
    for (const kind of ALL) {
      for (const clock of [Number.NaN, Number.POSITIVE_INFINITY, 0]) {
        const step = bossStride(kind, clock);
        expect(Number.isFinite(step.bob)).toBe(true);
        expect(Number.isFinite(step.legDeg)).toBe(true);
        expect(Number.isFinite(step.pitchDeg)).toBe(true);
      }
    }
  });
});
