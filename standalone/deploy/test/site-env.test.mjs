import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

import { SITE_ENV_WRITE } from '../site-env.mjs';

/** Write a site.env the way the deploy does, then report what the shell sees. */
function write({ site, names }) {
  const dir = mkdtempSync(join(tmpdir(), 'drive-env-'));
  const file = join(dir, 'site.env');

  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-s']);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) =>
      resolve({ file, status, stdout, stderr, done: () => rm(dir, { recursive: true, force: true }) }),
    );
    child.stdin.end(
      [
        'set -uo pipefail',
        `SITE=${JSON.stringify(site)}`,
        `names=${JSON.stringify(names)}`,
        `SITE_ENV=${JSON.stringify(file)}`,
        'SUDO=',
        SITE_ENV_WRITE,
        // What an operator does after reading the file on the box.
        'set -a; . "$SITE_ENV"; set +a',
        'printf "ADDRESS=%s\\nNAMES=%s\\n" "$SITE_ADDRESS" "$SITE_NAMES"',
      ].join('\n') + '\n',
    );
  });
}

test('two names are written quoted and survive being sourced', async () => {
  const result = await write({ site: 'thedorey.com', names: 'thedorey.com www.thedorey.com' });
  try {
    assert.equal(result.status, 0, result.stderr);
    const written = await readFile(result.file, 'utf8');
    assert.equal(written, 'SITE_ADDRESS=thedorey.com\nSITE_NAMES="thedorey.com www.thedorey.com"\n');
    // The failure this guards: `www.thedorey.com: command not found`.
    assert.match(result.stdout, /ADDRESS=thedorey\.com/);
    assert.match(result.stdout, /NAMES=thedorey\.com www\.thedorey\.com/);
  } finally {
    await result.done();
  }
});

test('a single name is quoted too', async () => {
  const result = await write({ site: 'drive.example', names: 'drive.example' });
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(result.file, 'utf8'), 'SITE_ADDRESS=drive.example\nSITE_NAMES="drive.example"\n');
    assert.match(result.stdout, /NAMES=drive\.example/);
  } finally {
    await result.done();
  }
});
