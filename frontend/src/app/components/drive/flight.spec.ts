import { describe, expect, it } from 'vitest';

import {
  FLIGHT_BANK_DEG,
  FLIGHT_LEAN_DEG,
  FLIGHT_MAX_PITCH,
  FLIGHT_MIN_PITCH,
  flightAimPitch,
  flightBankDeg,
  flightLeanDeg,
  stepHillAir,
} from '../../services/drive.util';
import type { HillAirState } from '../../services/drive.util';

const DT = 1 / 60;

function air(): HillAirState {
  return { airborne: false, altitudeM: 0, climbMps: 0, groundM: null, riseMps: 0 };
}

function over(grounds: number[], mph: number): HillAirState {
  let state = air();
  for (const ground of grounds) {
    state = stepHillAir(state, ground, mph, DT);
  }
  return state;
}

describe('flight', () => {
  it('looks straight forward by default', () => {
    expect(flightAimPitch(0)).toBe(FLIGHT_MAX_PITCH);
    expect(flightAimPitch(Number.NaN)).toBe(FLIGHT_MAX_PITCH);
  });

  it('tips the aim down with a nose-down attitude, inside the map', () => {
    const down = flightAimPitch(-10);
    expect(down).toBeLessThan(FLIGHT_MAX_PITCH);
    expect(down).toBeGreaterThanOrEqual(FLIGHT_MIN_PITCH);
    expect(flightAimPitch(6)).toBe(FLIGHT_MAX_PITCH);
    expect(flightAimPitch(20)).toBe(FLIGHT_MAX_PITCH);
    expect(flightAimPitch(-100)).toBe(FLIGHT_MIN_PITCH);
  });

  it('leans a few degrees into a strafe, both ways', () => {
    expect(flightBankDeg(0)).toBe(0);
    expect(flightBankDeg(1)).toBe(FLIGHT_BANK_DEG);
    expect(flightBankDeg(-1)).toBe(-FLIGHT_BANK_DEG);
    // A lean, not a turn: the plane is sliding sideways, so the roll stays small.
    expect(FLIGHT_BANK_DEG).toBeGreaterThan(0);
    expect(FLIGHT_BANK_DEG).toBeLessThanOrEqual(15);
  });

  it('leans the nose down going forward and up going back', () => {
    expect(flightLeanDeg(0, 0)).toBe(0);
    expect(flightLeanDeg(1, 0)).toBe(-FLIGHT_LEAN_DEG);
    expect(flightLeanDeg(0, 1)).toBe(FLIGHT_LEAN_DEG);
    expect(FLIGHT_LEAN_DEG).toBeGreaterThan(0);
    expect(FLIGHT_LEAN_DEG).toBeLessThanOrEqual(6);
  });

  it('keeps a car on flat ground on it', () => {
    let state = stepHillAir(air(), 400, 80, DT);
    for (let frame = 0; frame < 120; frame += 1) {
      state = stepHillAir(state, 400, 80, DT);
    }
    expect(state.airborne).toBe(false);
    expect(state.altitudeM).toBe(0);
  });

  it('launches a fast car over a crest', () => {
    const climbed = over([400, 400.3, 400.6], 80);
    expect(climbed.airborne).toBe(false);
    const crest = stepHillAir(climbed, 399.9, 80, DT);
    expect(crest.airborne).toBe(true);
    expect(crest.altitudeM).toBeGreaterThan(0);
    expect(crest.climbMps).toBeGreaterThan(0);
  });

  it('crests a slow car without flying', () => {
    const climbed = over([400, 400.3, 400.6], 20);
    const crest = stepHillAir(climbed, 399.9, 20, DT);
    expect(crest.airborne).toBe(false);
    expect(crest.altitudeM).toBe(0);
  });

  it('does not treat a downhill without a climb before it as a jump', () => {
    let state = stepHillAir(air(), 400, 80, DT);
    state = stepHillAir(state, 399.95, 80, DT);
    expect(state.airborne).toBe(false);
    expect(state.altitudeM).toBe(0);
  });

  it('throws the car off quantised ground: a plateau, then one step down', () => {
    // What the map's DEM really looks like at 60 fps: the same height for many
    // frames, then a 1.6 m step. Read frame to frame, the rise is 0 exactly at
    // the top and the crest was invisible — measured on Russian Hill at 58 mph.
    const plateau = (metres: number) => Array.from({ length: 18 }, () => metres);
    const grounds = [
      ...plateau(400),
      ...plateau(401.6),
      ...plateau(403.2),
      ...plateau(401.6),
      ...plateau(400),
    ];
    let state = air();
    let flew = false;
    let highest = 0;
    for (const ground of grounds) {
      state = stepHillAir(state, ground, 58, DT);
      flew ||= state.airborne;
      highest = Math.max(highest, state.altitudeM);
    }
    expect(flew).toBe(true);
    expect(highest).toBeGreaterThan(1);
  });

  it('does not crest on a step down with no climb before it', () => {
    const plateau = (metres: number) => Array.from({ length: 20 }, () => metres);
    let state = air();
    let flew = false;
    for (const ground of [...plateau(400), ...plateau(398.4)]) {
      state = stepHillAir(state, ground, 58, DT);
      flew ||= state.airborne;
    }
    expect(flew).toBe(false);
  });

  it('forgets a climb older than the window', () => {
    const plateau = (metres: number, frames: number) =>
      Array.from({ length: frames }, () => metres);
    let state = air();
    let flew = false;
    // Up 3.2 m, then 60 m flat (the climb leaves the 40 m window), then a step
    // down: the car is on a plateau, not rolling off the hill it climbed.
    for (const ground of [
      ...plateau(400, 40),
      ...plateau(403.2, 20),
      ...plateau(403.2, 110),
      ...plateau(401.6, 20),
    ]) {
      state = stepHillAir(state, ground, 58, DT);
      flew ||= state.airborne;
    }
    expect(flew).toBe(false);
  });

  it('brings it down with gravity, never through the road', () => {
    const crest = stepHillAir(over([400, 400.3, 400.6], 80), 399.9, 80, DT);
    let state = crest;
    let highest = state.altitudeM;
    for (let frame = 0; frame < 300 && state.airborne; frame += 1) {
      state = stepHillAir(state, 399.9, 80, DT);
      expect(state.altitudeM).toBeGreaterThanOrEqual(0);
      highest = Math.max(highest, state.altitudeM);
    }
    expect(state.airborne).toBe(false);
    expect(state.altitudeM).toBe(0);
    // A crest is a hop, not a flight: the launch is capped at 6 m/s.
    expect(highest).toBeLessThan(5);
  });
});
