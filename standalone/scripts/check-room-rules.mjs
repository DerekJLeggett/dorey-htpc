#!/usr/bin/env node
/**
 * The room's shared rules, checked against the lock this repository ships with.
 *
 * The numbers are the lock; the three boss boxes are the one shared rule that
 * is not a number, so they are checked as data below, by the same validator
 * TheDorey's parity check uses (`boss-streets-rule.mjs`).
 *
 * The page's room exists twice: this one, which the open-web host runs, and the
 * Rust one inside the desktop app. They cannot be one file — different runtimes —
 * but they must not disagree about the fight they are running. The parent
 * checkout holds both and compares them (`frontend/scripts/check-room-parity.mjs`);
 * this repository has no Rust tree, so it checks itself against
 * `host/room-rules.lock.json` instead: the numbers that were agreed the last time
 * the two were in step.
 *
 * A rule that changed here and not there now fails HERE, on the public build,
 * instead of quietly shipping a different game from the desktop's.
 *
 *   node scripts/check-room-rules.mjs
 *
 * Exit 0 when the room still declares every agreed number and reads the one
 * boss-box list, 1 with one line per difference. No dependency is imported, so
 * CI can afford it on every push.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bossBoxProblems } from './boss-streets-rule.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const roomPath = resolve(root, 'host', 'room.mjs');
const lockPath = resolve(root, 'host', 'room-rules.lock.json');

for (const [label, path] of [
  ['the room', roomPath],
  ['the rule lock', lockPath],
]) {
  if (!existsSync(path)) {
    console.error(`room-rules: ${label} is not at ${path}`);
    process.exit(1);
  }
}

const roomSource = readFileSync(roomPath, 'utf8');
const room = new Map();
for (const match of roomSource.matchAll(
  /export const ([A-Z][A-Z0-9_]*)\s*=\s*(-?[\d_.]+)\s*;/g,
)) {
  const value = Number(match[2].replace(/_/g, ''));
  if (Number.isFinite(value)) {
    room.set(match[1], value);
  }
}

const { rules } = JSON.parse(readFileSync(lockPath, 'utf8'));
const problems = [];
for (const [name, agreed] of Object.entries(rules)) {
  if (!room.has(name)) {
    problems.push(`${name}: the lock has ${agreed}, but the room no longer declares it`);
    continue;
  }
  const value = room.get(name);
  if (Math.abs(value - agreed) > 1e-9) {
    problems.push(`${name}: the lock has ${agreed}, the room says ${value}`);
  }
}

// How many of the problems above are a changed rule, which is what the lock's
// own advice can fix; a boss-box problem is a different edit.
const lockProblems = problems.length;

// The streets that raise a monster are not numbers, so they are not in the
// lock above: what keeps them honest is that there is only ONE list, and the
// room reads it. A room that quietly went back to its own array would still
// pass every rule here and raise a different monster on this build than the
// desktop room does.
const streetsPath = resolve(root, 'host', 'boss-streets.json');
let streets;
if (!existsSync(streetsPath)) {
  problems.push(`the boss boxes are missing: ${streetsPath}`);
} else {
  try {
    streets = JSON.parse(readFileSync(streetsPath, 'utf8'));
  } catch (error) {
    problems.push(`the boss boxes do not parse: ${error.message}`);
  }
  if (!roomSource.includes('boss-streets.json')) {
    problems.push('the room no longer reads boss-streets.json — it has its own copy again');
  }
}
if (streets !== undefined) {
  problems.push(...bossBoxProblems(streets));
}
const boxCount = Array.isArray(streets) ? streets.length : 0;

const ruleCount = Object.keys(rules).length;
if (problems.length) {
  console.error(
    `room-rules: FAIL — ${problems.length} problem(s) across ${ruleCount} agreed rule(s) and ${boxCount} boss box(es)`,
  );
  for (const problem of problems) {
    console.error(` - ${problem}`);
  }
  if (lockProblems > 0) {
    console.error(
      'If the change is intended, re-run in TheDorey: node frontend/scripts/check-room-parity.mjs --write-lock standalone/host/room-rules.lock.json',
    );
  }
  process.exit(1);
}

console.log(`room-rules: OK — ${ruleCount} agreed rule(s) and ${boxCount} boss box(es) still declared`);
