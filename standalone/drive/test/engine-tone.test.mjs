// The engine bed's arithmetic: what the hum, the road, the brake and the tyres
// are worth from what the car is doing.
//
// These are the numbers `EngineSound` only ramps toward, so they are pinned
// without an AudioContext: if a layer goes silent, never fades out, or asks for
// a gain a graph cannot use, that is a test failure rather than a drive that
// quietly lost a channel.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DRIVE, ENGINE, engineTone } from '../src/app/services/drive.util.ts';

const inRange = (value) => assert.ok(value >= 0 && value <= 1, `gain ${value} is not 0–1`);

test('a parked car with the pedal up is silent', () => {
  const tone = engineTone({ speedMph: 0 });
  assert.equal(tone.gain, 0);
  assert.equal(tone.windGain, 0);
  assert.equal(tone.screechGain, 0);
  assert.equal(tone.brakeGain, 0);
});

test('revving at a standstill is heard, and opens the filter', () => {
  const idle = engineTone({ speedMph: 0, throttle: 1 });
  const quiet = engineTone({ speedMph: 0, throttle: 0.1 });
  assert.ok(idle.gain > quiet.gain, 'a pressed throttle is louder than a tickle');
  assert.ok(idle.filterHz > quiet.filterHz, 'a rev is brighter as well as louder');
  assert.ok(idle.freqHz > quiet.freqHz);
  inRange(idle.gain);
});

test('wind rises with speed and starts above walking pace', () => {
  assert.equal(engineTone({ speedMph: ENGINE.windMinMph }).windGain, 0);
  const slow = engineTone({ speedMph: 30 }).windGain;
  const fast = engineTone({ speedMph: 90 }).windGain;
  assert.ok(slow > 0);
  assert.ok(fast > slow * 2, `90 mph should sound much busier than 30 (${fast} vs ${slow})`);
  const flat = engineTone({ speedMph: DRIVE.maxMph }).windGain;
  assert.ok(flat <= ENGINE.windMaxGain && flat > 0);
  inRange(flat);
});

test('tyres only squeal while the car is really sliding', () => {
  assert.equal(engineTone({ speedMph: 40, slipDeg: 2 }).screechGain, 0, 'a straight line is quiet');
  assert.equal(
    engineTone({ speedMph: 10, slipDeg: 30 }).screechGain,
    0,
    'a slide at walking pace is a scrape, not a squeal',
  );
  const slide = engineTone({ speedMph: 40, slipDeg: 12 }).screechGain;
  const hoon = engineTone({ speedMph: 40, slipDeg: 30 }).screechGain;
  assert.ok(slide > 0);
  assert.ok(hoon >= slide);
  assert.ok(hoon <= ENGINE.screechMaxGain);
  inRange(hoon);
});

test('the brake keeps its speed gate and every layer stays a gain', () => {
  assert.equal(engineTone({ speedMph: 0, brake: 1 }).brakeGain, 0, 'a parked brake is a pad');
  const braking = engineTone({ speedMph: 40, brake: 1, throttle: 0.5, slipDeg: 20 });
  assert.ok(braking.brakeGain > 0);
  for (const [name, value] of Object.entries(braking)) {
    assert.ok(Number.isFinite(value), `${name} is not a number`);
    if (name.endsWith('Gain')) inRange(value);
  }
  assert.ok(braking.filterHz >= ENGINE.filterIdleHz && braking.filterHz <= ENGINE.filterMaxHz);
});

test('nonsense input makes no noise rather than NaN', () => {
  const tone = engineTone({ speedMph: Number.NaN, throttle: Number.NaN, slipDeg: Number.NaN });
  assert.equal(tone.gain, 0);
  assert.equal(tone.windGain, 0);
  assert.equal(tone.screechGain, 0);
  assert.ok(Number.isFinite(tone.freqHz));
  assert.ok(Number.isFinite(tone.filterHz));
});
