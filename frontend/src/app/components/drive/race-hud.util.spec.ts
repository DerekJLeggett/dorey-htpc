import { describe, expect, it } from 'vitest';

import {
  RACE_LAPS,
  raceGateFeatures,
  raceLapText,
  racePlace,
  racePositionText,
} from './race-hud.util';

const ROUTE = [
  { lat: 33.0, lon: -112.0 },
  { lat: 33.001, lon: -112.0 },
  { lat: 33.002, lon: -112.0 },
  { lat: 33.003, lon: -112.0 },
  { lat: 33.004, lon: -112.0 },
  { lat: 33.005, lon: -112.0 },
  { lat: 33.006, lon: -112.0 },
  { lat: 33.007, lon: -112.0 },
  { lat: 33.008, lon: -112.0 },
  { lat: 33.009, lon: -112.0 },
  { lat: 33.01, lon: -112.0 },
];

describe('racePlace', () => {
  it('ranks by laps, then gates, then points, as the room does', () => {
    const rows = [
      { id: 'me', lap: 1, checkpoint: 2, score: 9 },
      { id: 'lead', lap: 2, checkpoint: 0, score: 0 },
      { id: 'gate', lap: 1, checkpoint: 3, score: 0 },
    ];
    expect(racePlace(rows, 'me')).toEqual({ position: 3, field: 3 });
    expect(racePlace(rows, 'lead')).toEqual({ position: 1, field: 3 });
    expect(racePlace(rows, 'gate')).toEqual({ position: 2, field: 3 });
  });

  it('keeps an exact tie in seat order, so the board does not shuffle', () => {
    const rows = [
      { id: 'a', lap: 1, checkpoint: 1, score: 2 },
      { id: 'b', lap: 1, checkpoint: 1, score: 2 },
    ];
    expect(racePlace(rows, 'a')?.position).toBe(1);
    expect(racePlace(rows, 'b')?.position).toBe(2);
  });

  it('answers nothing for a page that is not in the field', () => {
    expect(racePlace([{ id: 'a', lap: 0, score: 0 }], null)).toBeNull();
    expect(racePlace([{ id: 'a', lap: 0, score: 0 }], 'me')).toBeNull();
    expect(racePlace([], 'me')).toBeNull();
  });

  it('reads a missing or junk number as zero rather than NaN', () => {
    const rows = [
      { id: 'me', lap: Number.NaN, checkpoint: undefined, score: Number.NaN },
      { id: 'other', lap: 0, checkpoint: 0, score: 0 },
    ];
    expect(racePlace(rows, 'me')).toEqual({ position: 1, field: 2 });
  });
});

describe('raceLapText', () => {
  it('names the lap being driven, from the laps completed', () => {
    expect(raceLapText(0)).toBe(`Lap 1 of ${RACE_LAPS}`);
    expect(raceLapText(2)).toBe(`Lap ${RACE_LAPS} of ${RACE_LAPS}`);
  });

  it('never reads past the race, or below its first lap', () => {
    expect(raceLapText(9)).toBe(`Lap ${RACE_LAPS} of ${RACE_LAPS}`);
    expect(raceLapText(-3)).toBe(`Lap 1 of ${RACE_LAPS}`);
    expect(raceLapText(Number.NaN)).toBe(`Lap 1 of ${RACE_LAPS}`);
  });

  it('takes a different length, so the wording is not a constant', () => {
    expect(raceLapText(1, 5)).toBe('Lap 2 of 5');
  });
});

describe('racePositionText', () => {
  it('words a place, and says nothing without one', () => {
    expect(racePositionText({ position: 3, field: 5 })).toBe('P3 of 5');
    expect(racePositionText(null)).toBe('');
  });
});

describe('raceGateFeatures', () => {
  it('marks every gate the room counts, the last as the finish', () => {
    const gates = raceGateFeatures(ROUTE);
    expect(gates.length).toBeGreaterThan(1);
    expect(gates[0].properties.gate).toBe(1);
    expect(gates[0].properties.label).toBe('1');
    const last = gates[gates.length - 1];
    expect(last.properties.start).toBe(true);
    expect(last.properties.label).toBe('FINISH');
    expect(last.geometry.coordinates).toEqual([-112.0, 33.01]);
  });

  it('answers nothing for a street the room would not count', () => {
    expect(raceGateFeatures([])).toEqual([]);
    expect(raceGateFeatures(ROUTE.slice(0, 2))).toEqual([]);
  });

  it('drops a gate with no usable coordinate instead of drawing it at 0,0', () => {
    const broken = ROUTE.map((point, index) =>
      index === 5 ? { lat: Number.NaN, lon: point.lon } : point,
    );
    const gates = raceGateFeatures(broken);
    expect(gates.every((gate) => Number.isFinite(gate.geometry.coordinates[1]))).toBe(true);
  });
});
