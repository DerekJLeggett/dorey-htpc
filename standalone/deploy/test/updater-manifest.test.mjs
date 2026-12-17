import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findInstaller, findUpdater, updaterManifest } from '../updater-manifest.mjs';

function staging(files) {
  const directory = mkdtempSync(join(tmpdir(), 'updater-test-'));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(directory, name), body);
  }
  return directory;
}

test('a signed archive is found, newest version first', () => {
  const directory = staging({
    'TheDorey_0.2.880_x64-setup.nsis.zip': 'old',
    'TheDorey_0.2.880_x64-setup.nsis.zip.sig': 'b2xk',
    'TheDorey_0.2.882_x64-setup.nsis.zip': 'new',
    'TheDorey_0.2.882_x64-setup.nsis.zip.sig': 'bmV3\n',
  });
  const updater = findUpdater(directory);
  assert.deepEqual(updater, {
    archive: 'TheDorey_0.2.882_x64-setup.nsis.zip',
    signature: 'bmV3',
    version: '0.2.882',
  });
  rmSync(directory, { recursive: true, force: true });
});

test('an unsigned archive is not a candidate', () => {
  const directory = staging({ 'TheDorey_0.2.882_x64-setup.nsis.zip': 'new' });
  assert.equal(findUpdater(directory), null);
  rmSync(directory, { recursive: true, force: true });
});

test('a missing directory is not a candidate', () => {
  assert.equal(findUpdater(join(tmpdir(), 'no-such-updater-dir-1234')), null);
});

test('a signed setup.exe is a candidate, and 0.2.1018 beats 0.2.883', () => {
  // Tauri 2.10 signs the installer; the older `.nsis.zip` beside it must not
  // win, though it sorts above 0.2.1018 as text.
  const directory = staging({
    'TheDorey_0.2.883_x64-setup.nsis.zip': 'zip',
    'TheDorey_0.2.883_x64-setup.nsis.zip.sig': 'b2xk',
    'TheDorey_0.2.1018_x64-setup.exe': 'exe',
    'TheDorey_0.2.1018_x64-setup.exe.sig': 'bmV3\n',
  });
  assert.deepEqual(findUpdater(directory), {
    archive: 'TheDorey_0.2.1018_x64-setup.exe',
    signature: 'bmV3',
    version: '0.2.1018',
  });
  rmSync(directory, { recursive: true, force: true });
});

test('the fixed installer copy is the newest by version, not by name', () => {
  const directory = staging({
    'TheDorey_0.2.883_x64-setup.exe': 'old',
    'TheDorey_0.2.1018_x64-setup.exe': 'new',
  });
  assert.deepEqual(findInstaller(directory), {
    exe: 'TheDorey_0.2.1018_x64-setup.exe',
    version: '0.2.1018',
  });
  assert.equal(findInstaller(join(tmpdir(), 'no-such-installer-dir-1234')), null);
  rmSync(directory, { recursive: true, force: true });
});

test('the feed names the archive and its signature', () => {
  const manifest = updaterManifest({
    archive: 'TheDorey_0.2.882_x64-setup.nsis.zip',
    signature: 'c2ln',
    version: '0.2.882',
    site: 'thedorey.com',
    notes: 'TheDorey 0.2.882',
    date: new Date('2026-12-13T00:00:00.000Z'),
  });
  assert.deepEqual(manifest, {
    version: '0.2.882',
    notes: 'TheDorey 0.2.882',
    pub_date: '2026-12-13T00:00:00.000Z',
    platforms: {
      'windows-x86_64': {
        signature: 'c2ln',
        url: 'https://thedorey.com/downloads/TheDorey_0.2.882_x64-setup.nsis.zip',
      },
    },
  });
});

test('a feed cannot be built from a version, site or signature that is not one', () => {
  const base = { archive: 'TheDorey_0.2.882_x64-setup.nsis.zip', signature: 'c2ln', version: '0.2.882', site: 'thedorey.com' };
  assert.throws(() => updaterManifest({ ...base, version: 'latest' }), /not x\.y\.z/);
  assert.throws(() => updaterManifest({ ...base, site: 'not a site' }), /not a host name/);
  assert.throws(() => updaterManifest({ ...base, signature: '  ' }), /signature is empty/);
  assert.throws(() => updaterManifest({ ...base, archive: 'setup.exe' }), /neither a \.nsis\.zip nor a -setup\.exe/);
  // The signed installer is a valid target too — it is what Tauri 2.10 signs.
  assert.equal(
    updaterManifest({ ...base, archive: 'TheDorey_0.2.882_x64-setup.exe' }).platforms['windows-x86_64'].url,
    'https://thedorey.com/downloads/TheDorey_0.2.882_x64-setup.exe',
  );
});
