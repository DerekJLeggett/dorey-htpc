/**
 * A corrupt stats file must not take the host down: the store sets it aside,
 * starts empty, and `/stats` still answers by cookie. This file imports the
 * server in its own process so the module-level store is fresh.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { COOKIE_NAME } from '../identity.mjs';

const KEY = 'd'.repeat(32);

test('a corrupt stats file is set aside and /stats still answers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-http-corrupt-'));
  const file = join(dir, 'stats.json');
  writeFileSync(file, '{ this is not the record it should be');
  process.env.DRIVE_STATS = '1';
  process.env.DRIVE_STATS_FILE = file;
  process.env.DRIVE_LOG = '0';
  process.env.DRIVE_ROOM = '0';

  const { handleRequest, statsStore } = await import('../server.mjs');
  assert.ok(existsSync(file), 'the import left the broken file alone');
  const STATS = statsStore();
  assert.ok(STATS, 'stats are on for this test');
  assert.equal(STATS.size, 0, 'a broken file is not a crash');
  assert.ok(
    readdirSync(dir).some((name) => name.includes('.corrupt-')),
    'the broken file was kept aside, not overwritten',
  );
  assert.equal(existsSync(file), false, 'and the live path is free for a clean write');

  t.after(() => {
    STATS.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const server = createServer(handleRequest);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  const before = await fetch(`${origin}/stats`, {
    headers: { cookie: `${COOKIE_NAME}=${KEY}` },
  });
  assert.deepEqual(await before.json(), { known: false, you: null });

  STATS.record({ key: KEY, name: 'Ada', sessions: 1, mapRadiusM: 2 * 1609.344 });
  const after = await fetch(`${origin}/stats`, {
    headers: { cookie: `${COOKIE_NAME}=${KEY}` },
  });
  const body = await after.json();
  assert.equal(body.known, true);
  assert.equal(body.you.name, 'Ada');
  assert.ok(Math.abs(body.you.mapRadiusM - 2 * 1609.344) < 1e-6);
});
