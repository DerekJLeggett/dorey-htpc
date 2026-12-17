import { describe, expect, it } from 'vitest';

import {
  TIME_ATTACK_METRES,
  TIME_ATTACK_START_M,
  parseTimeAttackBest,
  stepTimeAttack,
  timeAttackClock,
  timeAttackStart,
} from './time-attack';

describe('time attack', () => {
  it('starts the clock on the first metre, not on the press', () => {
    // A driver reading the street for ten seconds is not losing a race they
    // never entered: the press only loads the road.
    let state = timeAttackStart();
    const parked = stepTimeAttack(state, 0, 10_000, null);
    expect(parked.state.startedAtMs).toBeNull();
    expect(parked.state.elapsedMs).toBe(0);

    const rolling = stepTimeAttack(state, TIME_ATTACK_START_M, 12_000, null);
    expect(rolling.state.startedAtMs).toBe(12_000);
    state = rolling.state;

    const later = stepTimeAttack(state, 100, 13_500, null);
    expect(later.state.elapsedMs).toBe(1_500);
    expect(later.resultMs).toBeNull();
  });

  it('stops at the mile and keeps the finished time', () => {
    let state = stepTimeAttack(timeAttackStart(), 1, 1_000, null).state;
    const short = stepTimeAttack(state, TIME_ATTACK_METRES - 1, 8_000, null);
    expect(short.resultMs).toBeNull();
    expect(short.state.resultMs).toBeNull();
    state = short.state;

    const done = stepTimeAttack(state, TIME_ATTACK_METRES, 8_400, null);
    expect(done.resultMs).toBe(7_400);
    expect(done.state.resultMs).toBe(7_400);
    expect(done.state.elapsedMs).toBe(7_400);

    // A finished attempt is final: driving on does not re-time it.
    const after = stepTimeAttack(done.state, TIME_ATTACK_METRES * 3, 20_000, 7_400);
    expect(after.resultMs).toBeNull();
    expect(after.bestMs).toBeNull();
    expect(after.state.resultMs).toBe(7_400);
  });

  it('rounds the result and never reports a zero', () => {
    const instant = stepTimeAttack(
      { startedAtMs: 5_000, elapsedMs: 0, resultMs: null },
      TIME_ATTACK_METRES,
      5_000,
      null,
    );
    expect(instant.resultMs).toBe(1);

    const rounded = stepTimeAttack(
      { startedAtMs: 0, elapsedMs: 0, resultMs: null },
      TIME_ATTACK_METRES,
      7_400.6,
      null,
    );
    expect(rounded.resultMs).toBe(7_401);
  });

  it('records a best only when the mile was beaten', () => {
    const run = (ms: number, best: number | null) =>
      stepTimeAttack({ startedAtMs: 0, elapsedMs: 0, resultMs: null }, TIME_ATTACK_METRES, ms, best);

    expect(run(7_400, null).bestMs).toBe(7_400);
    expect(run(7_400, 8_000).bestMs).toBe(7_400);
    expect(run(7_400, 7_400).bestMs).toBeNull();
    expect(run(7_400, 7_000).bestMs).toBeNull();
    // A stored record of 0 is not a record, so the first mile sets one.
    expect(run(7_400, 0).bestMs).toBe(7_400);
  });

  it('treats a nonsense frame as standing still', () => {
    const state = stepTimeAttack(timeAttackStart(), Number.NaN, Number.NaN, null);
    expect(state.state.startedAtMs).toBeNull();
    expect(state.resultMs).toBeNull();

    const started = stepTimeAttack({ startedAtMs: 1_000, elapsedMs: 0, resultMs: null }, 50, 900, null);
    expect(started.state.elapsedMs).toBe(0);
  });

  it('reads a clock the way a person does', () => {
    expect(timeAttackClock(0)).toBe('0:00.0');
    expect(timeAttackClock(7_400)).toBe('0:07.4');
    expect(timeAttackClock(72_900)).toBe('1:12.9');
    expect(timeAttackClock(600_000)).toBe('10:00.0');
    // A negative or unreadable clock is zero, never "-1:-1.-1".
    expect(timeAttackClock(-5_000)).toBe('0:00.0');
    expect(timeAttackClock(Number.NaN)).toBe('0:00.0');
  });

  it('accepts a stored record only when it is a time', () => {
    expect(parseTimeAttackBest('7400')).toBe(7_400);
    expect(parseTimeAttackBest('7400.6')).toBe(7_401);
    expect(parseTimeAttackBest(null)).toBeNull();
    expect(parseTimeAttackBest(undefined)).toBeNull();
    expect(parseTimeAttackBest('')).toBeNull();
    expect(parseTimeAttackBest('   ')).toBeNull();
    expect(parseTimeAttackBest('0')).toBeNull();
    expect(parseTimeAttackBest('-7400')).toBeNull();
    expect(parseTimeAttackBest('a mile')).toBeNull();
  });
});
