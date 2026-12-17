import { describe, expect, it } from 'vitest';

import { DRIVE, stepVehicle } from '../../services/drive.util';
import {
  STUNT,
  STUNT_CHAIN_START,
  awardNearMiss,
  chainFor,
  stepStuntChain,
} from './stunt-chain';
import type { StuntChainState, StuntSample } from './stunt-chain';

const frame = (over: Partial<StuntSample> = {}): StuntSample => ({
  dtSec: 0.1,
  speedMph: 40,
  slipDeg: 0,
  airMetres: 0,
  broken: false,
  ...over,
});

describe('stunt chain', () => {
  it('pays a slide the tyres call a drift, and steps the multiplier up', () => {
    // The chip says "Drifting" from 4°, and the car carries 5.9° at 30 mph of
    // full lock: an 8° floor made the chain disagree with the HUD.
    let state: StuntChainState = STUNT_CHAIN_START;
    let now = 1_000;
    for (let index = 0; index < 60; index += 1) {
      state = stepStuntChain(state, frame({ slipDeg: 20 }), now).state;
      now += 100;
    }
    expect(state.points).toBeGreaterThan(200);
    expect(state.chain).toBeGreaterThanOrEqual(2);
    expect(STUNT.driftMinDeg).toBe(4);

    // A corner at 25 mph is below the drift's floor, at 30 mph it is not.
    const crawl = stepStuntChain(STUNT_CHAIN_START, frame({ speedMph: 25, slipDeg: 2.5 }), 1_000);
    expect(crawl.gained).toBe(0);
    const corner = stepStuntChain(STUNT_CHAIN_START, frame({ speedMph: 30, slipDeg: 6 }), 1_000);
    expect(corner.gained).toBeGreaterThan(0);
  });

  it('lets a pass cash in the chain without building it', () => {
    const warm: StuntChainState = {
      ...STUNT_CHAIN_START,
      chain: 3,
      chainPoints: STUNT.pointsPerStep * 2,
      untilMs: 2_000,
    };
    const pass = awardNearMiss(warm, 1_600);
    expect(pass.kind).toBe('nearmiss');
    expect(pass.gained).toBe(STUNT.nearMissPoints * 3);
    expect(pass.state.chainPoints).toBe(STUNT.pointsPerStep * 2);
    expect(pass.chainUp).toBe(false);
    // A lapsed chain is closed by the pass rather than revived.
    const stale = awardNearMiss({ ...warm, untilMs: 1_000 }, 2_000);
    expect(stale.ended).toBe(true);
    expect(stale.state.chain).toBe(1);
  });

  it('reaches the first multiplier on one street corner, not the cap', () => {
    let vehicle = { speedMph: 30, bearing: 0, steer: 0, lateralMps: 0 };
    let state: StuntChainState = STUNT_CHAIN_START;
    let now = 1_000;
    for (let index = 0; index < 600 && Math.abs(vehicle.bearing) < 90; index += 1) {
      const car = stepVehicle(
        vehicle,
        { throttle: true, brake: false, steering: 1 },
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
      state = stepStuntChain(
        state,
        {
          dtSec: 1 / 60,
          speedMph: car.speedMph,
          slipDeg: car.slipDeg,
          airMetres: 0,
          broken: false,
        },
        now,
      ).state;
      now += 1000 / 60;
    }
    expect(Math.abs(vehicle.bearing)).toBeGreaterThanOrEqual(90);
    expect(state.chain).toBeGreaterThanOrEqual(2);
    expect(state.chain).toBeLessThan(STUNT.maxChain);
  });

  it('links two bends taken close together into one chain', () => {
    // An S-bend: 90° right, a moment's straightening, 90° left. The window is
    // 2.6 s, so the first corner's points must still be live when the second
    // starts, and the second must pay at the multiplier the first built.
    let vehicle = { speedMph: 30, bearing: 0, steer: 0, lateralMps: 0 };
    let state: StuntChainState = STUNT_CHAIN_START;
    let now = 1_000;
    let ended = false;
    const chains: number[] = [];

    const step = (steering: number) => {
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
      const frameStep = stepStuntChain(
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
      state = frameStep.state;
      ended = ended || frameStep.ended;
      now += 1000 / 60;
      chains.push(state.chain);
    };

    const corner = (steering: number) => {
      const goal = vehicle.bearing + steering * 90;
      for (let index = 0; index < 400 && Math.abs(vehicle.bearing - goal) > 0.5; index += 1) {
        step(steering);
      }
    };

    corner(1);
    expect(state.chain).toBeGreaterThanOrEqual(2);
    const afterFirst = state.chain;
    const firstDone = chains.length;
    for (let index = 0; index < 72; index += 1) step(0);
    corner(-1);

    expect(ended).toBe(false);
    expect(chains.slice(firstDone).every((chain) => chain >= afterFirst)).toBe(true);
    expect(state.chain).toBeGreaterThan(afterFirst);
  });

  it('caps the multiplier and fills the bar at the cap', () => {
    expect(chainFor(0)).toBe(1);
    expect(chainFor(STUNT.pointsPerStep)).toBe(2);
    expect(chainFor(STUNT.pointsPerStep * 100)).toBe(STUNT.maxChain);
  });
});
