// Flying is not driving with a taller camera: the stick strafes with a slight
// lean, the nose leans a few degrees with the pedals, the camera looks straight
// forward, and a fast car leaves a crest instead of being glued to it.
//
// The failures these guard are quiet ones — a camera that looks at the ground
// by default, a bank that reads as a turn, a crest that either never launches
// or launches at walking pace — so each is a test rather than a tuning note.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FLIGHT_BANK_DEG,
  FLIGHT_LEAN_DEG,
  FLIGHT_MAX_PITCH,
  FLIGHT_MIN_PITCH,
  flightAimPitch,
  flightBankDeg,
  flightLeanDeg,
  stepHillAir,
} from '../src/app/services/drive.util.ts';

const DT = 1 / 60;

function air() {
  return { airborne: false, altitudeM: 0, climbMps: 0, groundM: null, riseMps: 0 };
}

function over(grounds, mph) {
  let state = air();
  for (const ground of grounds) {
    state = stepHillAir(state, ground, mph, DT);
  }
  return state;
}

test('a flier looks straight forward by default', () => {
  assert.equal(flightAimPitch(0), FLIGHT_MAX_PITCH);
  assert.equal(flightAimPitch(Number.NaN), FLIGHT_MAX_PITCH);
});

test('a nose-down attitude tips the aim down, and the aim stays in the map', () => {
  const down = flightAimPitch(-10);
  assert.ok(down < FLIGHT_MAX_PITCH && down >= FLIGHT_MIN_PITCH, `nose down kept ${down}`);
  assert.equal(flightAimPitch(6), FLIGHT_MAX_PITCH);
  assert.equal(flightAimPitch(20), FLIGHT_MAX_PITCH);
  assert.equal(flightAimPitch(-100), FLIGHT_MIN_PITCH);
});

test('the stick leans a few degrees into a strafe, both ways', () => {
  assert.equal(flightBankDeg(0), 0);
  assert.equal(flightBankDeg(1), FLIGHT_BANK_DEG);
  assert.equal(flightBankDeg(-1), -FLIGHT_BANK_DEG);
  // A lean, not a turn: the plane is sliding sideways, so the roll stays small.
  assert.ok(FLIGHT_BANK_DEG > 0 && FLIGHT_BANK_DEG <= 15, `bank is ${FLIGHT_BANK_DEG}°`);
});

test('forward leans the nose down, and back leans it up', () => {
  assert.equal(flightLeanDeg(0, 0), 0);
  assert.equal(flightLeanDeg(1, 0), -FLIGHT_LEAN_DEG);
  assert.equal(flightLeanDeg(0, 1), FLIGHT_LEAN_DEG);
  assert.ok(FLIGHT_LEAN_DEG > 0 && FLIGHT_LEAN_DEG <= 6, `lean is ${FLIGHT_LEAN_DEG}°`);
});

test('a car on flat ground stays on it', () => {
  let state = stepHillAir(air(), 400, 80, DT);
  for (let frame = 0; frame < 120; frame += 1) {
    state = stepHillAir(state, 400, 80, DT);
  }
  assert.equal(state.airborne, false);
  assert.equal(state.altitudeM, 0);
});

test('a fast car over a crest leaves the road', () => {
  const climbed = over([400, 400.3, 400.6], 80);
  assert.equal(climbed.airborne, false, 'it left the ground on the way up');
  const crest = stepHillAir(climbed, 399.9, 80, DT);
  assert.equal(crest.airborne, true);
  assert.ok(crest.altitudeM > 0, `crest altitude ${crest.altitudeM}`);
  assert.ok(crest.climbMps > 0, `crest climb ${crest.climbMps}`);
});

test('a slow car crests without flying', () => {
  const climbed = over([400, 400.3, 400.6], 20);
  const crest = stepHillAir(climbed, 399.9, 20, DT);
  assert.equal(crest.airborne, false);
  assert.equal(crest.altitudeM, 0);
});

test('a downhill without a climb before it is not a jump', () => {
  let state = stepHillAir(air(), 400, 80, DT);
  state = stepHillAir(state, 399.95, 80, DT);
  assert.equal(state.airborne, false);
  assert.equal(state.altitudeM, 0);
});

test('quantised ground still throws the car: a plateau, then one step down', () => {
  // What the map's DEM really looks like at 60 fps: the same height for many
  // frames, then a 1.6 m step. Read frame to frame, the rise is 0 exactly at the
  // top and the crest was invisible — measured on Russian Hill at 58 mph.
  const plateau = (metres) => Array.from({ length: 18 }, () => metres);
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
  assert.equal(flew, true, 'a real crest was not a crest');
  assert.ok(highest > 1, `the crest lifted the car ${highest} m`);
});

test('a step down without a climb before it is not a crest', () => {
  const plateau = (metres) => Array.from({ length: 20 }, () => metres);
  let state = air();
  let flew = false;
  for (const ground of [...plateau(400), ...plateau(398.4)]) {
    state = stepHillAir(state, ground, 58, DT);
    flew ||= state.airborne;
  }
  assert.equal(flew, false);
});

test('a climb older than the window is forgotten', () => {
  const plateau = (metres, frames) => Array.from({ length: frames }, () => metres);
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
  assert.equal(flew, false);
});

test('gravity brings it down, and it never sinks through the road', () => {
  const crest = stepHillAir(over([400, 400.3, 400.6], 80), 399.9, 80, DT);
  let state = crest;
  let highest = state.altitudeM;
  for (let frame = 0; frame < 300 && state.airborne; frame += 1) {
    state = stepHillAir(state, 399.9, 80, DT);
    assert.ok(state.altitudeM >= 0, `sank to ${state.altitudeM} m`);
    highest = Math.max(highest, state.altitudeM);
  }
  assert.equal(state.airborne, false);
  assert.equal(state.altitudeM, 0);
  // A crest is a hop, not a flight: the launch is capped at 6 m/s.
  assert.ok(highest < 5, `the crest threw the car ${highest} m`);
});
