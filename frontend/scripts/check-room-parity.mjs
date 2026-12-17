#!/usr/bin/env node
/**
 * The two rooms' shared numbers, checked against each other.
 *
 * This page's room ships TWICE — `standalone/host/room.mjs` for the open-web
 * host and `frontend/src-tauri/src/multiplayer.rs` for the desktop app —
 * because they are two runtimes (Node and Rust), not one file that can be
 * shared. That split is deliberate; what must not happen is the two drifting
 * apart in silence, because a cruiser that chases at 120 on one host and 110 on
 * the other is the same game played differently depending on where you joined,
 * and neither suite would notice.
 *
 * So both files keep the RULE NAMES identical — `POLICE_CHASE_MPH`,
 * `SHOT_SPEED_MPS`, `HIT_DAMAGE` — and this compares them by name. A rule that
 * lives in only one of them is not a failure (the engines are not the same
 * code); a rule that lives in both must say the same number.
 *
 *   node frontend/scripts/check-room-parity.mjs
 *   node frontend/scripts/check-room-parity.mjs --room ../standalone/host/room.mjs
 *
 * Exit 0 when the shared names agree, 1 with one line per disagreement.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bossBoxProblems } from '../../standalone/scripts/boss-streets-rule.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = process.argv.slice(2);

function arg(name, fallback) {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
}

const roomPath = resolve(root, arg('room', resolve(root, '..', 'standalone', 'host', 'room.mjs')));
const rustPath = resolve(root, arg('rust', resolve(root, 'src-tauri', 'src', 'multiplayer.rs')));

for (const [label, path] of [
  ['the web room', roomPath],
  ['the desktop room', rustPath],
]) {
  if (!existsSync(path)) {
    console.error(`room-parity: ${label} is not at ${path}`);
    console.error(
      'room-parity: this check runs in TheDorey\'s checkout, next to `standalone/`.',
    );
    process.exit(1);
  }
}

/** Every numeric rule a file declares, by name. */
function rules(text, pattern) {
  const found = new Map();
  for (const match of text.matchAll(pattern)) {
    const value = Number(match[2].replace(/_/g, ''));
    if (Number.isFinite(value)) {
      found.set(match[1], value);
    }
  }
  return found;
}

// `export const NAME = 40;` in the JS room, `const NAME: f64 = 40.0;` in Rust.
// A private Rust rule counts too: the point is the NUMBER, not the visibility.
const web = rules(readFileSync(roomPath, 'utf8'), /export const ([A-Z][A-Z0-9_]*)\s*=\s*(-?[\d_.]+)\s*;/g);
const desktop = rules(
  readFileSync(rustPath, 'utf8'),
  /const ([A-Z][A-Z0-9_]*):\s*(?:f64|u64|u32|u8|usize|i64|i32)\s*=\s*(-?[\d_.]+)\s*;/g,
);

const shared = [...web.keys()].filter((name) => desktop.has(name)).sort();
const problems = [];
const EPSILON = 1e-9;
for (const name of shared) {
  const left = web.get(name);
  const right = desktop.get(name);
  if (Math.abs(left - right) > EPSILON) {
    problems.push(`${name}: the web room says ${left}, the desktop room says ${right}`);
  }
}

// A rename on one side empties the comparison and reads as a pass, which is the
// failure this check exists to catch — so the sample size is asserted too.
const MINIMUM = 20;
if (shared.length < MINIMUM) {
  problems.push(
    `only ${shared.length} rule name(s) exist in both rooms (expected at least ${MINIMUM}) — ` +
      'a rename on one side would hide every disagreement',
  );
}

// The cities that raise a monster are not numbers, so they are not in the rule
// lock below: what keeps them honest is that there is only ONE list. Assert
// that both rooms still read it, and that it says what the code expects — a
// room that quietly went back to a private array would pass every number here
// and still raise a different monster from the other one.
const streetsPath = resolve(root, '..', 'standalone', 'host', 'boss-streets.json');
if (!existsSync(streetsPath)) {
  problems.push(`the boss boxes are missing: ${streetsPath}`);
} else {
  // A malformed list is a problem to report, not an exception that hides every
  // other disagreement in a stack trace. The boxes themselves are validated by
  // the same rule the public build runs, so the two checks cannot disagree
  // about what a valid box is.
  let streets;
  try {
    streets = JSON.parse(readFileSync(streetsPath, 'utf8'));
  } catch (error) {
    problems.push(`the boss boxes do not parse: ${error.message}`);
  }
  if (streets !== undefined) {
    problems.push(...bossBoxProblems(streets));
  }
  for (const [label, text] of [
    ['the web room', readFileSync(roomPath, 'utf8')],
    ['the desktop room', readFileSync(rustPath, 'utf8')],
  ]) {
    if (!text.includes('boss-streets.json')) {
      problems.push(`${label} no longer reads boss-streets.json — it has its own copy again`);
    }
  }
}

if (problems.length) {
  console.error(`room-parity: FAIL — ${problems.length} problem(s) across ${shared.length} shared rule(s)`);
  for (const problem of problems) {
    console.error(` - ${problem}`);
  }
  process.exit(1);
}

console.log(`room-parity: OK — ${shared.length} shared rule(s) agree between both rooms`);

// `--write-lock` records the agreed numbers in a file the PUBLISHED repo can
// check on its own: `standalone/.github/workflows/ci.yml` has no Rust tree to
// compare against, so it verifies `host/room.mjs` against this lock instead.
// The lock is generated, never edited — regenerating it is the deliberate act
// that follows a rule change, which is exactly the review point wanted.
const lockPath = arg('write-lock', null);
if (lockPath) {
  const lock = {
    note: 'Generated by frontend/scripts/check-room-parity.mjs --write-lock. Do not edit by hand.',
    rules: Object.fromEntries(shared.map((name) => [name, web.get(name)])),
  };
  // Relative to TheDorey's root, the same base the room paths above use.
  const target = resolve(root, '..', lockPath);
  writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`room-parity: wrote ${shared.length} rule(s) to ${target}`);
}
