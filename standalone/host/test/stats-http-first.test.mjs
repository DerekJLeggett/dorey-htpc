/**
 * The FIRST leaderboard read in a fresh process must know who is asking.
 *
 * The store is opened lazily, and the caller's key used to be read only after
 * that open — so `/leaderboard.json` answered `you: null` on the first lobby
 * visit and the player's rank appeared only on a reload (found 2026-12-13).
 * `playerKeyOf` is a header read, not a store open, so it belongs before the
 * lazy open as well.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { COOKIE_NAME } from '../identity.mjs';

const KEY = 'e'.repeat(32);
const ID = createHash('sha256').update(KEY).digest('hex').slice(0, 16);

test('the first leaderboard read already names the caller and their place', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-first-'));
  const file = join(dir, 'stats.json');
  const now = Date.now();
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      updatedMs: now,
      players: [
        {
          id: ID,
          name: 'Ada',
          firstSeenMs: now - 1_000,
          lastSeenMs: now,
          playedMs: 1_000,
          sessions: 1,
          points: 60,
          bestScore: 42,
          laps: 6,
        },
      ],
    }),
  );
  process.env.DRIVE_STATS = '1';
  process.env.DRIVE_STATS_FILE = file;
  process.env.DRIVE_LOG = '0';
  process.env.DRIVE_ROOM = '0';

  const { handleRequest, statsStore } = await import('../server.mjs');
  const server = createServer(handleRequest);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
    statsStore()?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  // No earlier stats route in this process: this is the request that used to
  // answer with nobody.
  const response = await fetch(`${origin}/leaderboard.json?by=best`, {
    headers: { cookie: `${COOKIE_NAME}=${KEY}` },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.you?.name, 'Ada', 'the first read knows who asked');
  assert.equal(body.you?.rank, 1, 'and where they stand');
  assert.equal(body.you?.bestScore, 42, 'with the record the store holds');
});
