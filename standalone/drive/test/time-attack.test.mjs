/**
 * The solo time attack: when the clock starts, when it stops, what counts as a
 * record, and how a stored one is read back.
 *
 * The component drives the page; this drives the same arithmetic without one,
 * so a whole mile is a few microseconds and the edge cases (a run that never
 * moved, a second slower run, a stored zero) are testable at all.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TIME_ATTACK_METRES,
  TIME_ATTACK_START_M,
  parseTimeAttackBest,
  stepTimeAttack,
  timeAttackClock,
  timeAttackStart,
} from '../src/app/components/drive/time-attack.ts';
import { DRIVE } from '../src/app/services/drive.util.ts';

/** A clock that is already running. */
const running = (startedAtMs, elapsedMs = 0) => ({
  startedAtMs,
  elapsedMs,
  resultMs: null,
});

test('the mile is the HUD’s own mile', () => {
  assert.equal(TIME_ATTACK_METRES, DRIVE.metresPerMile);
  assert.equal(TIME_ATTACK_START_M, 1);
});

test('the clock reads minutes, seconds and tenths', () => {
  assert.equal(timeAttackClock(0), '0:00.0');
  assert.equal(timeAttackClock(999), '0:00.9');
  assert.equal(timeAttackClock(7_420), '0:07.4');
  assert.equal(timeAttackClock(61_200), '1:01.2');
  assert.equal(timeAttackClock(3_599_900), '59:59.9');
  assert.equal(timeAttackClock(-1), '0:00.0');
  assert.equal(timeAttackClock(Number.NaN), '0:00.0');
});

test('the clock starts on the first metre, not on the press', () => {
  const parked = stepTimeAttack(timeAttackStart(), 0.4, 1_000, null);
  assert.equal(parked.state.startedAtMs, null);
  assert.equal(parked.state.elapsedMs, 0);

  const start = stepTimeAttack(timeAttackStart(), TIME_ATTACK_START_M, 1_000, null);
  assert.equal(start.state.startedAtMs, 1_000);
  assert.equal(start.state.elapsedMs, 0);
  assert.equal(start.resultMs, null);
});

test('the clock runs while the mile is driven', () => {
  const step = stepTimeAttack(running(1_000), 800, 6_500, null);
  assert.equal(step.state.startedAtMs, 1_000);
  assert.equal(step.state.elapsedMs, 5_500);
  assert.equal(step.state.resultMs, null);
  assert.equal(step.resultMs, null);
  assert.equal(step.bestMs, null);
});

test('the mile stops the clock and, with no record, becomes one', () => {
  const step = stepTimeAttack(running(1_000), TIME_ATTACK_METRES, 36_000, null);
  assert.equal(step.resultMs, 35_000);
  assert.equal(step.state.resultMs, 35_000);
  assert.equal(step.state.startedAtMs, null);
  assert.equal(step.bestMs, 35_000);
});

test('a slower mile keeps the record; a faster one takes it', () => {
  const slower = stepTimeAttack(running(1_000), TIME_ATTACK_METRES, 41_000, 35_000);
  assert.equal(slower.resultMs, 40_000);
  assert.equal(slower.bestMs, null);

  const faster = stepTimeAttack(running(1_000), TIME_ATTACK_METRES, 30_000, 35_000);
  assert.equal(faster.resultMs, 29_000);
  assert.equal(faster.bestMs, 29_000);
});

test('a tie does not take the record', () => {
  const tie = stepTimeAttack(running(1_000), TIME_ATTACK_METRES, 36_000, 35_000);
  assert.equal(tie.resultMs, 35_000);
  assert.equal(tie.bestMs, null);
});

test('a finished mile does not run again until a restart', () => {
  const done = { startedAtMs: null, elapsedMs: 35_000, resultMs: 35_000 };
  const step = stepTimeAttack(done, 5_000, 99_000, 35_000);
  assert.deepEqual(step.state, done);
  assert.equal(step.resultMs, null);
  assert.equal(step.bestMs, null);
});

test('a restart is a zeroed clock', () => {
  assert.deepEqual(timeAttackStart(), {
    startedAtMs: null,
    elapsedMs: 0,
    resultMs: null,
  });
});

test('a stored record is a time or nothing', () => {
  assert.equal(parseTimeAttackBest('35533'), 35_533);
  assert.equal(parseTimeAttackBest(' 35533.6 '), 35_534);
  assert.equal(parseTimeAttackBest('1200'), 1_200);
  assert.equal(parseTimeAttackBest('0'), null);
  assert.equal(parseTimeAttackBest(''), null);
  assert.equal(parseTimeAttackBest('   '), null);
  assert.equal(parseTimeAttackBest('abc'), null);
  assert.equal(parseTimeAttackBest('-3'), null);
  assert.equal(parseTimeAttackBest(null), null);
  assert.equal(parseTimeAttackBest(undefined), null);
});
