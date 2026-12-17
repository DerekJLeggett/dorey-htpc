import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

import { PLAIN_HTTP_GUARD } from '../plain-http-guard.mjs';

/** Run the guard the way the remote script does, then say whether it got past. */
function run({ site, siteEnv, allow }) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-s']);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(
      [
        'set -uo pipefail',
        `SITE=${JSON.stringify(site)}`,
        `SITE_ENV=${JSON.stringify(siteEnv)}`,
        `ALLOW_PLAIN_HTTP=${JSON.stringify(allow)}`,
        PLAIN_HTTP_GUARD,
        'echo proceeded',
      ].join('\n') + '\n',
    );
  });
}

/** A box that already serves TLS: a site.env naming the live host. */
async function boxWithTls() {
  const dir = await mkdtemp(join(tmpdir(), 'drive-guard-'));
  const file = join(dir, 'site.env');
  await writeFile(file, 'SITE_ADDRESS=thedorey.com\nSITE_NAMES="thedorey.com www.thedorey.com"\n');
  return { file, done: () => rm(dir, { recursive: true, force: true }) };
}

test('a SITE-less deploy refuses and names the site it would have taken over', async () => {
  const box = await boxWithTls();
  const result = await run({ site: '', siteEnv: box.file, allow: '' });
  await box.done();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /refusing to take :80 from Caddy/);
  assert.match(result.stderr, /rerun with SITE_ADDRESS=thedorey\.com/);
  assert.doesNotMatch(result.stdout, /proceeded/, 'nothing after the guard may run');
});

test('ALLOW_PLAIN_HTTP=1 is the explicit way to drop TLS', async () => {
  const box = await boxWithTls();
  const result = await run({ site: '', siteEnv: box.file, allow: '1' });
  await box.done();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /proceeded/);
});

test('a box with no site.env is not protected and not blocked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drive-guard-'));
  const result = await run({ site: '', siteEnv: join(dir, 'absent.env'), allow: '' });
  await rm(dir, { recursive: true, force: true });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /proceeded/);
});

test('naming a site passes the guard', async () => {
  const box = await boxWithTls();
  const result = await run({ site: 'thedorey.com', siteEnv: box.file, allow: '' });
  await box.done();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /proceeded/);
});
