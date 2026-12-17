/**
 * `/stats` over a real HTTP request: the handler is exported so a test can
 * serve it on a throwaway port, with a throwaway stats file, without binding
 * the host's own port or touching its real record.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { COOKIE_NAME } from '../identity.mjs';

const KEY = 'c'.repeat(32);

test('GET /stats answers a cookie with its own map row', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-http-'));
  process.env.DRIVE_STATS = '1';
  process.env.DRIVE_STATS_FILE = join(dir, 'stats.json');
  process.env.DRIVE_LOG = '0';
  process.env.DRIVE_ROOM = '0';
  const dist = mkdtempSync(join(tmpdir(), 'drive-http-dist-'));
  writeFileSync(join(dist, 'main.js'), 'console.log(1);');
  process.env.DRIVE_DIST = dist;

  const { handleRequest, statsStore, statsBanner, statsHealth } = await import('../server.mjs');
  assert.equal(existsSync(process.env.DRIVE_STATS_FILE), false, 'the import opened no file');
  assert.ok(statsBanner().startsWith('ready at '), 'the banner names the unopened store');
  assert.ok(statsBanner().includes(process.env.DRIVE_STATS_FILE));
  const health = statsHealth();
  assert.equal(health.opened, false, 'health says it is not open yet');
  assert.equal(health.openedAt, null, 'and has no open time');
  assert.equal(health.openedForMs, null, 'nor a relative one');
  assert.equal(health.openedFor, null, 'nor a text one');

  const server = createServer(handleRequest);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  // A static asset has a dot and is not a page: it must not open the record.
  const asset = await fetch(`${origin}/missing.png`);
  assert.equal(asset.status, 404);
  assert.equal(statsHealth().opened, false, 'an asset request leaves the record closed');
  assert.equal(existsSync(process.env.DRIVE_STATS_FILE), false);
  const served = await fetch(`${origin}/main.js`);
  assert.equal(served.status, 200, 'an existing asset is served');
  assert.equal(statsHealth().opened, false, 'and still does not open the record');

  const STATS = statsStore();
  assert.ok(statsBanner().includes('players in'), 'then the count and the file');
  assert.equal(statsHealth().opened, true, 'and health says it is open');
  assert.equal(typeof statsHealth().openedAt, 'number', 'with the moment it opened');
  assert.equal(typeof statsHealth().openedForMs, 'number', 'and how long ago it was');
  assert.match(statsHealth().openedFor, /^\d+ ms$|^\d+s$|^\d+m( \d+s)?$|^\d+h( \d{2}m)?$/, 'and the same age in text');
  assert.ok(STATS, 'stats are on for this test');
  t.after(() => {
    STATS.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dist, { recursive: true, force: true });
  });
  STATS.record({
    key: KEY,
    name: 'Ada',
    sessions: 1,
    mapRadiusM: 2 * 1609.344,
    mapFix: { id: 'p1', name: 'Ada', radiusM: 2 * 1609.344 },
  });

  const response = await fetch(`${origin}/stats`, {
    headers: { cookie: `${COOKIE_NAME}=${KEY}` },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.known, true);
  assert.equal(body.you.name, 'Ada');
  assert.ok(Math.abs(body.you.mapRadiusM - 2 * 1609.344) < 1e-6);
  assert.ok(Math.abs(body.you.bestMapRadiusM - 2 * 1609.344) < 1e-6);
  assert.equal(body.you.mapFix.name, 'Ada');

  const stranger = await fetch(`${origin}/stats`);
  assert.deepEqual(await stranger.json(), { known: false, you: null });
});


