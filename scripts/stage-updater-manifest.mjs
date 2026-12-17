#!/usr/bin/env node
// Update the staged updater manifest (frontend/public/downloads/latest.json)
// with one platform entry, preserving the others.
//
// Why a helper: latest.json is assembled from builds on different machines —
// the amd64 deb + Windows sig land via deploy-frontend.yml, the arm64 deb via
// scripts/build-desktop-deb-arm64.sh (local) — and each build must add its
// platform without clobbering the rest. A stale manifest from a previous
// version is fine (same version everywhere); a missing platform entry is
// worse (that arch's updater sees no update until the next full deploy).
//
// Usage:
//   node scripts/stage-updater-manifest.mjs <version> <platform> <url-file> [sig-file]
//   node scripts/stage-updater-manifest.mjs --read <platform>   # prints the version
//
// Platform keys follow the Tauri updater convention (updater-plugin ≥2.10
// installs deb updates directly): linux-x86_64, linux-aarch64, windows-x86_64.
// url-file is relative to the manifest's downloads/ dir (e.g. thedorey-desktop-aarch64.deb).
import fs from 'node:fs';
import path from 'node:path';

const STAGE_DIR = path.resolve('frontend/public/downloads');
const MANIFEST = path.join(STAGE_DIR, 'latest.json');
const UPDATES_BASE_URL = 'https://thedorey.com/downloads';

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  } catch {
    // Missing or corrupt manifest: start fresh; the deploy workflow's
    // windows-x86_64 entry is re-injected at deploy time from the .sig artifact.
    return { platforms: {} };
  }
}

function writeManifest(manifest) {
  fs.mkdirSync(STAGE_DIR, { recursive: true });
  const out = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(MANIFEST, out);
  JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); // fail here, not on the Pi
}

/**
 * The signature must land byte-for-byte: the updater hands it straight to the
 * minisign check, so a wrapped or re-escaped value is simply "unverifiable".
 * It used to be JSON.stringify'd here and then escaped again by the manifest
 * writer, which shipped every entry this script stages (linux-x86_64 from
 * build-desktop-deb.sh, linux-aarch64 from the arm64 cross-build) with literal
 * quotes in the signature while the deploy workflow's windows-x86_64 entry —
 * injected raw — stayed correct.
 */
function assertSignatureRoundTrip(platform, expected) {
  const written = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const actual = written.platforms?.[platform]?.signature;
  if (actual !== expected) {
    console.error(
      `signature for ${platform} did not round-trip into ${MANIFEST}\n` +
      `  expected: ${JSON.stringify(expected.slice(0, 24))}…\n` +
      `  written:  ${JSON.stringify(String(actual).slice(0, 24))}…`,
    );
    process.exit(1);
  }
}

const [, , mode, platform, urlFile, sigFile] = process.argv;

if (mode === '--read') {
  const m = readManifest();
  process.stdout.write(m.version || '');
  process.exit(0);
}

if (!mode || !platform || !urlFile) {
  console.error('usage: stage-updater-manifest.mjs <version> <platform> <url-file> [sig-file]');
  console.error('       stage-updater-manifest.mjs --read <platform>');
  process.exit(2);
}

const manifest = readManifest();
// RAW signature text: JSON.stringify below escapes it for the file. Quoting it
// here as well double-encoded it (see assertSignatureRoundTrip).
const sig = sigFile ? fs.readFileSync(sigFile, 'utf8').trim() : '';

manifest.version = mode;
manifest.notes = `TheDorey ${mode}`;
manifest.pub_date = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
manifest.platforms = manifest.platforms || {};
manifest.platforms[platform] = {
  signature: sig,
  url: `${UPDATES_BASE_URL}/${urlFile}`,
};

writeManifest(manifest);
assertSignatureRoundTrip(platform, sig);
console.log(`Staged: ${MANIFEST} (${platform} → ${urlFile}, version ${mode})`);
