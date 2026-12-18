#!/usr/bin/env node
/**
 * The boss-street boxes, checked against the desktop room that reads them.
 *
 * The list lives once, in `frontend/src-tauri/boss-streets.json`, and the Rust
 * room compiles it in with `include_str!`. This check asserts that the file is
 * valid (the boxes are the right shape and do not overlap) and that the room
 * still reads this one file rather than its own private copy.
 *
 *   node frontend/scripts/check-room-parity.mjs
 *
 * Exit 0 when the list is valid and read by the room, 1 with one line per problem.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bossBoxProblems } from './boss-streets-rule.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const streetsPath = resolve(root, 'src-tauri', 'boss-streets.json');
const rustPath = resolve(root, 'src-tauri', 'src', 'multiplayer.rs');

const problems = [];

if (!existsSync(streetsPath)) {
  problems.push(`the boss boxes are missing: ${streetsPath}`);
} else {
  let streets;
  try {
    streets = JSON.parse(readFileSync(streetsPath, 'utf8'));
  } catch (error) {
    problems.push(`the boss boxes do not parse: ${error.message}`);
  }
  if (streets !== undefined) {
    problems.push(...bossBoxProblems(streets));
  }
}

if (!existsSync(rustPath)) {
  problems.push(`the desktop room is missing: ${rustPath}`);
} else if (!readFileSync(rustPath, 'utf8').includes('boss-streets.json')) {
  problems.push(
    'the desktop room no longer reads boss-streets.json — it has its own copy again',
  );
}

if (problems.length) {
  console.error(`room-parity: FAIL — ${problems.length} problem(s)`);
  for (const problem of problems) {
    console.error(` - ${problem}`);
  }
  process.exit(1);
}

console.log('room-parity: OK — the boss-streets list is valid and read by the desktop room');
