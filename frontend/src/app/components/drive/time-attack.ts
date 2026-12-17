/**
 * The solo time attack's clock, kept apart from the page.
 *
 * One measured mile from the drop: the odometer's own 1609.344 m, timed from
 * the first metre the car moves to the mile. This module owns only the
 * arithmetic — which frame starts the clock, when it stops, and whether the run
 * beat the record — so `node --test` can drive a whole mile in microseconds and
 * the component only has to hold the signals.
 *
 * It has no imports on purpose: `solo-bots.ts` and `stunt-chain.ts` are leaves
 * for the same reason, and a leaf is what a test can load without a browser.
 */

/** The distance a time attack measures: one statute mile, the HUD's own mile. */
export const TIME_ATTACK_METRES = 1609.344;

/** How far the car must move before the clock starts — a rounding slack. */
export const TIME_ATTACK_START_M = 1;

/** What the clock knows between frames. */
export interface TimeAttackState {
  /** `performance.now()` of the attempt's first metre, or null before it. */
  startedAtMs: number | null;
  /** The time on the clock, in milliseconds. */
  elapsedMs: number;
  /** The finished time, or null while the mile is still being driven. */
  resultMs: number | null;
}

/** A fresh attempt: zero on the clock, the record kept by the caller. */
export function timeAttackStart(): TimeAttackState {
  return { startedAtMs: null, elapsedMs: 0, resultMs: null };
}

export interface TimeAttackStep {
  state: TimeAttackState;
  /** The time this step just completed, or null. */
  resultMs: number | null;
  /** The new record to store, or null when the mile was not beaten. */
  bestMs: number | null;
}

/**
 * One frame of the clock.
 *
 * The start is the first metre, not the press that began the street: a driver
 * reading the street for ten seconds is not losing a race they never entered.
 * A finished state is final — only `timeAttackStart()` begins another attempt.
 */
export function stepTimeAttack(
  state: TimeAttackState,
  travelledM: number,
  nowMs: number,
  bestMs: number | null,
): TimeAttackStep {
  if (state.resultMs !== null) {
    return { state, resultMs: null, bestMs: null };
  }
  const distance = Number.isFinite(travelledM) ? travelledM : 0;
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  let startedAtMs = state.startedAtMs;
  if (startedAtMs === null) {
    if (distance < TIME_ATTACK_START_M) {
      return { state, resultMs: null, bestMs: null };
    }
    startedAtMs = now;
  }
  const elapsedMs = Math.max(0, now - startedAtMs);
  if (distance < TIME_ATTACK_METRES) {
    return {
      state: { startedAtMs, elapsedMs, resultMs: null },
      resultMs: null,
      bestMs: null,
    };
  }
  const resultMs = Math.max(1, Math.round(elapsedMs));
  const best = Number.isFinite(bestMs) && Number(bestMs) > 0 ? Number(bestMs) : null;
  return {
    state: { startedAtMs: null, elapsedMs: resultMs, resultMs },
    resultMs,
    bestMs: best === null || resultMs < best ? resultMs : null,
  };
}

/** A clock a person reads: `0:07.4`, `1:12.9` — tenths, because a mile is short. */
export function timeAttackClock(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const minutes = Math.floor(total / 60_000);
  const seconds = Math.floor((total % 60_000) / 1_000);
  const tenths = Math.floor((total % 1_000) / 100);
  return `${minutes}:${String(seconds).padStart(2, '0')}.${tenths}`;
}

/** A stored record, or null: '0', a blank and junk are not times. */
export function parseTimeAttackBest(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return null;
  }
  const stored = Number(raw);
  return Number.isFinite(stored) && stored > 0 ? Math.round(stored) : null;
}
