#!/usr/bin/env node
/**
 * Bump the desktop version and sign the archive the updater feed will name.
 *
 * Two things have to agree before a deploy publishes an update, and nothing in
 * a build makes them agree on its own:
 *
 *   1. the version in `tauri.conf.json` (which names the installer and the
 *      `.nsis.zip`) and the archive that was actually built. The version is
 *      NOT typed by hand here: it is `0.2.<git rev-list --count HEAD>`, and
 *      `scripts/sync-app-version.sh` is the one place that writes it;
 *   2. the `.sig` beside that archive, which is the feed's `signature` — and a
 *      build only writes one when it could reach the signing key.
 *
 * `tauri build` is not run here: it decrypts the key in an interactive step
 * that has hung under a non-interactive shell (2026-12-13). This does the two
 * steps that drift instead, and refuses an archive the config does not name.
 *
 *   node scripts/release-desktop.mjs --sync-version  # 0.2.<build count>, then build
 *   node scripts/release-desktop.mjs                 # sign the newest archive
 *   node scripts/release-desktop.mjs --check         # verify, write nothing
 *
 * The key is the release key (`~/.tauri/thedorey.key` by default, `--key`);
 * its password comes from `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, empty if unset.
 * The signature is checked against the pubkey in the config before this exits.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareVersions } from '../deploy/updater-manifest.mjs';
import { readPublicKey, verifyUpdate } from '../deploy/updater-verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : fallback;
};

const confPath = option('--conf', resolve(root, '..', 'frontend', 'src-tauri', 'tauri.conf.json'));
const tauriDir = dirname(confPath);
const bundleDir = join(tauriDir, 'target', 'release', 'bundle', 'nsis');
const keyPath = option('--key', join(homedir(), '.tauri', 'thedorey.key'));
const syncVersion = process.argv.includes('--sync-version');
const check = process.argv.includes('--check');
const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '';

const fail = (message) => {
  console.error(`release: ${message}`);
  process.exit(1);
};
const say = (message) => console.log(`release: ${message}`);

const conf = JSON.parse(readFileSync(confPath, 'utf8'));
const current = conf.version;

if (syncVersion) {
  // The tree's own rule: 0.2.<git rev-list --count HEAD>. Writing a version by
  // hand here is how tauri.conf.json sat at 0.2.0 while every deploy shipped
  // it, and how the crate's version fell behind the bundle's.
  const sync = resolve(root, '..', 'scripts', 'sync-app-version.sh');
  if (!existsSync(sync)) fail(`no version script at ${sync}`);
  const result = spawnSync('bash', [sync], { stdio: 'inherit', cwd: resolve(root, '..') });
  if (result.error) fail(`sync-app-version: ${result.error.message}`);
  if (result.status !== 0) fail(`sync-app-version exited ${result.status}`);
  const version = JSON.parse(readFileSync(confPath, 'utf8')).version;
  say(`tauri.conf.json is ${version}; build it, then run this again to sign`);
  process.exit(0);
}

if (!existsSync(bundleDir)) fail(`no bundle directory at ${bundleDir} — build the app first`);
// Tauri 2.10 signs the installer itself (`-setup.exe`); older builds signed a
// `.nsis.zip` that wraps it. Version order, not name order: `0.2.883` sorts
// above `0.2.1018` as text.
const candidates = readdirSync(bundleDir)
  .filter((name) => name.endsWith('-setup.exe') || name.endsWith('.nsis.zip'))
  .map((name) => ({ name, version: /(\d+\.\d+\.\d+)/.exec(name)?.[1] ?? null }))
  .filter((candidate) => candidate.version)
  .sort((a, b) => compareVersions(a.version, b.version));
const newest = candidates[candidates.length - 1];
if (!newest) fail(`no installer in ${bundleDir} — build the app first`);
const archive = newest.name;
const version = newest.version;
const archivePath = join(bundleDir, archive);
// A `.nsis.zip` always sits beside the installer it wraps; a signed installer
// is its own installer.
const installer =
  archive.endsWith('.nsis.zip') ? `${archive.replace(/\.nsis\.zip$/, '')}.exe` : archive;

if (version !== current) {
  fail(`the newest installer is ${archive}, but tauri.conf.json says ${current} — rebuild, or sync to ${version}`);
}
if (!existsSync(join(bundleDir, installer))) {
  fail(`${installer} is missing beside ${archive} — the About page would link a different build`);
}

const publicKey = readPublicKey(conf.plugins?.updater?.pubkey ?? '');
const signaturePath = `${archivePath}.sig`;
const data = readFileSync(archivePath);

if (check) {
  if (!existsSync(signaturePath)) fail(`no ${archive}.sig to check`);
  const verified = verifyUpdate({ data, signature: readFileSync(signaturePath, 'utf8'), publicKey });
  say(`${archive} verifies against ${verified.keyId} (minisign ${verified.algorithm})`);
  process.exit(0);
}

if (!existsSync(keyPath)) fail(`no signing key at ${keyPath} — set --key`);
const cli = join(root, '..', 'frontend', 'node_modules', '.bin', 'tauri');
if (!existsSync(cli)) fail(`no tauri CLI at ${cli} — npm install in frontend/`);
say(`signing ${archive} with ${keyPath}`);
const signed =
  process.platform === 'win32'
    ? spawnSync('bash', [cli, 'signer', 'sign', '-f', keyPath, '-p', password, archivePath], { stdio: 'inherit' })
    : spawnSync(cli, ['signer', 'sign', '-f', keyPath, '-p', password, archivePath], { stdio: 'inherit' });
if (signed.error) fail(`tauri signer: ${signed.error.message}`);
if (signed.status !== 0) fail(`tauri signer exited ${signed.status}`);

const verified = verifyUpdate({ data, signature: readFileSync(signaturePath, 'utf8'), publicKey });
say(`${installer} and ${archive} agree with ${version}; signature verifies against ${verified.keyId}`);
say('deploy publishes them, and latest.json names this archive');
