import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

import { DOWNLOADS_INSTALL } from '../downloads-install.mjs';

/** A temp directory with a tarball made from `staged` and an empty web root. */
async function box(staged) {
  const dir = await mkdtemp(join(tmpdir(), 'drive-downloads-'));
  const src = join(dir, 'src');
  for (const name of staged) {
    const path = join(src, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, name);
  }
  await mkdir(join(dir, 'www'), { recursive: true });
  await writeFile(join(dir, 'www', 'index.html'), 'shell');

  const tar = spawn('tar', ['-czf', '../payload.tgz', '-C', '.', ...staged], { cwd: src });
  let errors = '';
  tar.stderr.on('data', (chunk) => (errors += chunk));
  const status = await new Promise((resolve, reject) => {
    tar.on('error', reject);
    tar.on('close', resolve);
  });
  assert.equal(status, 0, errors);
  return dir;
}

/** Run the block the way the remote script does, on relative paths. */
async function install(dir) {
  const child = spawn('bash', ['-s'], { cwd: dir });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  child.stdin.end(
    [
      'set -euo pipefail',
      'SUDO=',
      'ARCHIVE=payload.tgz',
      'WEBROOT=www',
      'LIST=listing.txt',
      DOWNLOADS_INSTALL,
      'echo installed',
    ].join('\n') + '\n',
  );
  return done;
}

test('the installers are unpacked, and a previous version is replaced', async () => {
  // Enough members that a listing piped into `grep -q` would see tar killed by
  // SIGPIPE before it had finished: that is the 2026-12-13 deploy.
  const staged = [
    'downloads/TheDorey_0.2.883_x64-setup.exe',
    'downloads/TheDorey_0.2.883_x64-setup.nsis.zip',
    'downloads/latest.json',
    ...Array.from({ length: 80 }, (_, index) => `downloads/filler-${index}.bin`),
    'app/index.html',
  ];
  const dir = await box(staged);
  await mkdir(join(dir, 'www', 'downloads'), { recursive: true });
  await writeFile(join(dir, 'www', 'downloads', 'TheDorey_0.2.882_x64-setup.exe'), 'old');
  // Published by the frontend deploy into the same directory: a drive deploy
  // must not take them with it (the Linux link 404'd for exactly this reason).
  for (const name of [
    'thedorey-desktop-amd64.deb',
    'thedorey-desktop-amd64.deb.sig',
    'thedorey-desktop-aarch64.deb',
    'legacy-jar-era.apk',
  ]) {
    await writeFile(join(dir, 'www', 'downloads', name), name);
  }

  const result = await install(dir);
  const served = await readdir(join(dir, 'www', 'downloads'));
  await rm(dir, { recursive: true, force: true });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(served.length, 87, served.join(' '));
  assert.ok(served.includes('TheDorey_0.2.883_x64-setup.nsis.zip'));
  assert.ok(!served.includes('TheDorey_0.2.882_x64-setup.exe'), 'the old installer stays behind');
  for (const kept of [
    'thedorey-desktop-amd64.deb',
    'thedorey-desktop-amd64.deb.sig',
    'thedorey-desktop-aarch64.deb',
    'legacy-jar-era.apk',
  ]) {
    assert.ok(served.includes(kept), `${kept} was deleted by the drive deploy`);
  }
});

test('a download with no installer leaves the live feed and its archive alone', async () => {
  // The origin's latest.json names the Windows installer it was published
  // with. A deploy that brings no installer has nothing to replace it with, so
  // deleting the archive would turn the live feed into a 404.
  const dir = await box(['downloads/thedorey-desktop-amd64.deb', 'downloads/latest.json']);
  await mkdir(join(dir, 'www', 'downloads'), { recursive: true });
  for (const name of ['TheDorey_0.2.883_x64-setup.exe', 'TheDorey_0.2.883_x64-setup.exe.sig']) {
    await writeFile(join(dir, 'www', 'downloads', name), name);
  }

  const result = await install(dir);
  const served = await readdir(join(dir, 'www', 'downloads'));
  await rm(dir, { recursive: true, force: true });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(served.sort(), [
    'TheDorey_0.2.883_x64-setup.exe',
    'TheDorey_0.2.883_x64-setup.exe.sig',
    'latest.json',
    'thedorey-desktop-amd64.deb',
  ]);
});

test('an archive with no downloads leaves the origin as it was', async () => {
  const dir = await box(['app/index.html']);
  await mkdir(join(dir, 'www', 'downloads'), { recursive: true });
  await writeFile(join(dir, 'www', 'downloads', 'kept.exe'), 'kept');

  const result = await install(dir);
  const served = await readdir(join(dir, 'www', 'downloads'));
  const listing = await readdir(dir);
  await rm(dir, { recursive: true, force: true });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /installed/);
  assert.deepEqual(served, ['kept.exe']);
  assert.ok(!listing.includes('listing.txt'), 'the listing is removed');
});
