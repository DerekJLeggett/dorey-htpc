/**
 * The public build's own guard (`scripts/check-room-rules.mjs`), run against a
 * copy of the tree so a failure is exercised without touching the real files.
 *
 * The check's whole job is to fail: a room that drifted from the desktop's must
 * break the build. A guard that only ever runs on a healthy tree is a guard
 * nobody has seen work, so each failure branch here gets a mutated sandbox.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const files = [
  ['scripts', 'check-room-rules.mjs'],
  ['scripts', 'boss-streets-rule.mjs'],
  ['host', 'room.mjs'],
  ['host', 'room-rules.lock.json'],
  ['host', 'boss-streets.json'],
];

/** A throwaway copy of everything the guard reads, removed when the test ends. */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [folder, name] of files) {
    mkdirSync(join(dir, folder), { recursive: true });
    cpSync(resolve(project, folder, name), join(dir, folder, name));
  }
  return dir;
}

function run(dir) {
  return spawnSync(process.execPath, ['scripts/check-room-rules.mjs'], {
    cwd: dir,
    encoding: 'utf8',
  });
}

test('a tree in step passes, and the boxes are counted', (t) => {
  const result = run(sandbox(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /3 boss box\(es\) still declared/);
});

test('a missing boss list fails, and names the file', (t) => {
  const dir = sandbox(t);
  rmSync(join(dir, 'host', 'boss-streets.json'));
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the boss boxes are missing/);
});

test('two cities over one street fail, and both are named', (t) => {
  const dir = sandbox(t);
  const path = join(dir, 'host', 'boss-streets.json');
  const streets = JSON.parse(readFileSync(path, 'utf8'));
  // Godzilla's box becomes Phoenix's: `bossOfRoute` takes the first match, so
  // one of the two cities could never raise its monster.
  Object.assign(streets[1], {
    minLat: streets[0].minLat,
    maxLat: streets[0].maxLat,
    minLon: streets[0].minLon,
    maxLon: streets[0].maxLon,
  });
  writeFileSync(path, `${JSON.stringify(streets, null, 2)}\n`);
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /phoenix and godzilla claim the same street/);
});

test('a foe no room can raise fails, and names it', (t) => {
  const dir = sandbox(t);
  const path = join(dir, 'host', 'boss-streets.json');
  const streets = JSON.parse(readFileSync(path, 'utf8'));
  streets[0].boss = 'mothra';
  writeFileSync(path, `${JSON.stringify(streets, null, 2)}\n`);
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /names a foe no room can run: mothra/);
});

test('a list that lost one of its cities fails', (t) => {
  const dir = sandbox(t);
  const path = join(dir, 'host', 'boss-streets.json');
  const streets = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, `${JSON.stringify(streets.slice(0, 2), null, 2)}\n`);
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /should list at least the three cities/);
});

test('malformed boss boxes fail, and say why', (t) => {
  const dir = sandbox(t);
  writeFileSync(join(dir, 'host', 'boss-streets.json'), '{ not json');
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the boss boxes do not parse/);
});

test('an inverted box fails, and names the city', (t) => {
  const dir = sandbox(t);
  const path = join(dir, 'host', 'boss-streets.json');
  const streets = JSON.parse(readFileSync(path, 'utf8'));
  streets[0].minLon = streets[0].maxLon + 1;
  writeFileSync(path, `${JSON.stringify(streets, null, 2)}\n`);
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /inverted box for phoenix/);
});
