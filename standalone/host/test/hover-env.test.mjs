/**
 * The hover ring's delay lives in the page, but the host hands it down. These
 * tests spawn the real server, so the env var is proven through the same path a
 * deployment uses: the config script the page loads, the banner an operator
 * reads, and the note on the leaderboard.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));

/** A port the OS has just promised is free, then let go of. */
async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Spawn the real host with one hover delay (or none) and hand back what it said. */
async function startHost(t, hover) {
  const dir = mkdtempSync(join(tmpdir(), 'drive-hover-'));
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'index.html'), '<!doctype html>');
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DRIVE_DIST: join(dir, 'dist'),
      DRIVE_STATS_FILE: join(dir, 'stats.json'),
      DRIVE_ROOM: '0',
      DRIVE_LOG: '0',
      ...(hover === null ? {} : { DRIVE_VICTORY_HOVER_MS: hover }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    if (child.exitCode === null) {
      await new Promise((resolve) => child.once('exit', resolve));
    }
    rmSync(dir, { recursive: true, force: true });
  });

  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host did not start: ${out}`)), 15_000);
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      if (out.includes('drive host on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`host exited ${code} before it listened: ${out}`));
    });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    output: () => out,
  };
}

test('a host hands DRIVE_VICTORY_HOVER_MS to the page, the banner and the board', { timeout: 30_000 }, async (t) => {
  const host = await startHost(t, '500');

  const config = await (await fetch(`${host.base}/config.js`)).text();
  assert.match(config, /window\.__THEDOREY_DRIVE_VICTORY_HOVER_MS__ = 500;/);
  assert.match(host.output(), /ring:\s+500 ms of hover before the scoreboard rings/);

  const board = await (await fetch(`${host.base}/leaderboard`)).text();
  assert.match(board, /rings it after 500 ms of hover/);
  const json = await (await fetch(`${host.base}/leaderboard.json`)).json();
  assert.equal(json.hoverMs, 500, 'the JSON board carries the ring delay');
});

test('with the variable unset, the page and the board name 150 ms', { timeout: 30_000 }, async (t) => {
  const host = await startHost(t, null);
  const config = await (await fetch(`${host.base}/config.js`)).text();
  assert.match(config, /window\.__THEDOREY_DRIVE_VICTORY_HOVER_MS__ = 150;/);
  assert.match(host.output(), /ring:\s+150 ms of hover before the scoreboard rings/);
  const board = await (await fetch(`${host.base}/leaderboard`)).text();
  assert.match(board, /rings it after 150 ms of hover/);
  const json = await (await fetch(`${host.base}/leaderboard.json`)).json();
  assert.equal(json.hoverMs, 150);
});

test('an empty DRIVE_VICTORY_HOVER_MS means the 150 ms default', { timeout: 30_000 }, async (t) => {
  const host = await startHost(t, '');
  const config = await (await fetch(`${host.base}/config.js`)).text();
  assert.match(config, /window\.__THEDOREY_DRIVE_VICTORY_HOVER_MS__ = 150;/);
  assert.match(host.output(), /ring:\s+150 ms of hover before the scoreboard rings/);
  const board = await (await fetch(`${host.base}/leaderboard`)).text();
  assert.match(board, /rings it after 150 ms of hover/);
  const json = await (await fetch(`${host.base}/leaderboard.json`)).json();
  assert.equal(json.hoverMs, 150);
});

test('the hover delay is clamped to 0–5000 ms', { timeout: 40_000 }, async (t) => {
  const off = await startHost(t, '0');
  const offConfig = await (await fetch(`${off.base}/config.js`)).text();
  assert.match(offConfig, /window\.__THEDOREY_DRIVE_VICTORY_HOVER_MS__ = 0;/);
  assert.match(off.output(), /ring:\s+0 ms of hover before the scoreboard rings/);

  const huge = await startHost(t, '99999');
  const hugeConfig = await (await fetch(`${huge.base}/config.js`)).text();
  assert.match(hugeConfig, /window\.__THEDOREY_DRIVE_VICTORY_HOVER_MS__ = 5000;/);
  assert.match(huge.output(), /ring:\s+5000 ms of hover before the scoreboard rings/);
});
