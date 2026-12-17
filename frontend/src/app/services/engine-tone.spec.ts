// The engine bed's arithmetic: what the hum, the road, the brake and the tyres
// are worth from what the car is doing.
//
// These are the numbers `EngineSound` only ramps toward, so they are pinned
// without an AudioContext: if a layer goes silent, never fades out, or asks for
// a gain a graph cannot use, that is a test failure rather than a drive that
// quietly lost a channel.
import { describe, expect, it } from 'vitest';

import { DRIVE, ENGINE, engineTone } from './drive.util';

const inRange = (value: number) => {
  expect(value).toBeGreaterThanOrEqual(0);
  expect(value).toBeLessThanOrEqual(1);
};

describe('engine tone', () => {
  it('silences a parked car with the pedal up', () => {
    const tone = engineTone({ speedMph: 0 });
    expect(tone.gain).toBe(0);
    expect(tone.windGain).toBe(0);
    expect(tone.screechGain).toBe(0);
    expect(tone.brakeGain).toBe(0);
  });

  it('hears a rev at a standstill, and opens the filter', () => {
    const idle = engineTone({ speedMph: 0, throttle: 1 });
    const quiet = engineTone({ speedMph: 0, throttle: 0.1 });
    expect(idle.gain).toBeGreaterThan(quiet.gain); // a pressed throttle is louder
    expect(idle.filterHz).toBeGreaterThan(quiet.filterHz); // and brighter
    expect(idle.freqHz).toBeGreaterThan(quiet.freqHz);
    inRange(idle.gain);
  });

  it('rises wind with speed, starting above walking pace', () => {
    expect(engineTone({ speedMph: ENGINE.windMinMph }).windGain).toBe(0);
    const slow = engineTone({ speedMph: 30 }).windGain;
    const fast = engineTone({ speedMph: 90 }).windGain;
    expect(slow).toBeGreaterThan(0);
    expect(fast).toBeGreaterThan(slow * 2); // 90 mph sounds much busier than 30
    const flat = engineTone({ speedMph: DRIVE.maxMph }).windGain;
    expect(flat).toBeLessThanOrEqual(ENGINE.windMaxGain);
    expect(flat).toBeGreaterThan(0);
    inRange(flat);
  });

  it('squeals the tyres only while the car is really sliding', () => {
    expect(engineTone({ speedMph: 40, slipDeg: 2 }).screechGain).toBe(0); // a straight line
    expect(engineTone({ speedMph: 10, slipDeg: 30 }).screechGain).toBe(0); // walking pace
    const slide = engineTone({ speedMph: 40, slipDeg: 12 }).screechGain;
    const hoon = engineTone({ speedMph: 40, slipDeg: 30 }).screechGain;
    expect(slide).toBeGreaterThan(0);
    expect(hoon).toBeGreaterThanOrEqual(slide);
    expect(hoon).toBeLessThanOrEqual(ENGINE.screechMaxGain);
    inRange(hoon);
  });

  it('keeps the brake’s speed gate, and every layer a gain', () => {
    expect(engineTone({ speedMph: 0, brake: 1 }).brakeGain).toBe(0); // a parked brake is a pad
    const braking = engineTone({ speedMph: 40, brake: 1, throttle: 0.5, slipDeg: 20 });
    expect(braking.brakeGain).toBeGreaterThan(0);
    for (const [name, value] of Object.entries(braking)) {
      expect(Number.isFinite(value)).toBe(true);
      if (name.endsWith('Gain')) {
        inRange(value);
      }
    }
    expect(braking.filterHz).toBeGreaterThanOrEqual(ENGINE.filterIdleHz);
    expect(braking.filterHz).toBeLessThanOrEqual(ENGINE.filterMaxHz);
  });

  it('makes no noise from nonsense input rather than NaN', () => {
    const tone = engineTone({ speedMph: Number.NaN, throttle: Number.NaN, slipDeg: Number.NaN });
    expect(tone.gain).toBe(0);
    expect(tone.windGain).toBe(0);
    expect(tone.screechGain).toBe(0);
    expect(Number.isFinite(tone.freqHz)).toBe(true);
    expect(Number.isFinite(tone.filterHz)).toBe(true);
  });
});
