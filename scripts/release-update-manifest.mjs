#!/usr/bin/env node
// Build latest.json for a GitHub Release so the Tauri updater can read it from
// https://github.com/DerekJLeggett/dorey-htpc/releases/latest/download/latest.json.
//
// Usage: node scripts/release-update-manifest.mjs <tag> <release-dir>
//
// Scans the staged release directory for installer files and their .sig files
// (when the updater signing key is configured), then writes
// <release-dir>/latest.json with one entry per platform that has an artifact.
import fs from 'node:fs';
import path from 'node:path';

const REPO = 'DerekJLeggett/dorey-htpc';
const [, , tag, releaseDir] = process.argv;

if (!tag || !releaseDir) {
  console.error('usage: release-update-manifest.mjs <tag> <release-dir>');
  process.exit(2);
}

const version = tag.replace(/^v/, '');
const files = fs.readdirSync(releaseDir);
const downloadBase = `https://github.com/${REPO}/releases/download/${tag}`;

// Tauri updater platform keys and the installer each one updates from.
const platforms = {
  'linux-x86_64': /^TheDorey_.*_amd64\.deb$/,
  'linux-aarch64': /^TheDorey_.*_arm64\.deb$/,
  'windows-x86_64': /^TheDorey_.*_x64-setup\.exe$/,
  'darwin-aarch64': /^TheDorey_.*_aarch64\.app\.tar\.gz$/,
  'darwin-x86_64': /^TheDorey_.*_x64\.app\.tar\.gz$/,
};

const entries = {};
let unsigned = 0;

for (const [platform, pattern] of Object.entries(platforms)) {
  const file = files.find((name) => pattern.test(name));
  if (!file) continue;

  const sigFile = `${file}.sig`;
  const sigPath = path.join(releaseDir, sigFile);
  let signature = '';
  if (fs.existsSync(sigPath)) {
    signature = fs.readFileSync(sigPath, 'utf8').trim();
  } else {
    unsigned += 1;
  }
  entries[platform] = {
    signature,
    url: `${downloadBase}/${file}`,
  };
}

if (Object.keys(entries).length === 0) {
  console.error(`No updater installer artifacts found in ${releaseDir}`);
  process.exit(1);
}

const manifest = {
  version,
  pub_date: new Date().toISOString(),
  platforms: entries,
};

const out = path.join(releaseDir, 'latest.json');
fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Wrote ${out} for ${version} (${Object.keys(entries).length} platform(s)${unsigned ? `, ${unsigned} unsigned` : ''})`);
