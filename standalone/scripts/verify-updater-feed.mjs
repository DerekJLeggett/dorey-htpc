#!/usr/bin/env node
/**
 * Does the updater feed the origin serves verify against the app's own key?
 *
 * This is the check `tauri-plugin-updater` performs in an installed app — the
 * feed's signature against the pubkey compiled into `tauri.conf.json` — run
 * from here instead, so a broken feed can be found without installing a build
 * and watching it answer "signature error". It is what confirmed 0.2.883 after
 * the release key changed; see `deploy/updater-verify.mjs` for the formats.
 *
 *   node scripts/verify-updater-feed.mjs
 *   node scripts/verify-updater-feed.mjs --feed https://thedorey.com/downloads/latest.json
 *   node scripts/verify-updater-feed.mjs --archive ../frontend/src-tauri/target/release/bundle/nsis/TheDorey_0.2.884_x64-setup.nsis.zip
 *
 * `--archive` checks a build that is not deployed yet: same feed signature, the
 * local file's bytes. Exit 0 and `RESULT PASS`, or 1 and the reason.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fetchArchive, readPublicKey, verifyFeed, verifyUpdate } from '../deploy/updater-verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : fallback;
};

const feedUrl = option('--feed', 'https://thedorey.com/downloads/latest.json');
const confPath = option('--conf', resolve(root, '..', 'frontend', 'src-tauri', 'tauri.conf.json'));
const archive = option('--archive', '');

const conf = JSON.parse(readFileSync(confPath, 'utf8'));
const encoded = conf?.plugins?.updater?.pubkey;
if (!encoded) {
  console.error(`verify: no plugins.updater.pubkey in ${confPath}`);
  process.exit(1);
}
const publicKey = readPublicKey(encoded);
console.log(`pubkey: ${publicKey.keyId} (${confPath})`);

try {
  const response = await fetch(feedUrl, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`${feedUrl} answered ${response.status}`);
  }
  const feed = await response.json();
  console.log(`feed:   ${feed.version} ${feedUrl}`);

  if (archive) {
    const data = readFileSync(archive);
    const platform = feed?.platforms?.['windows-x86_64'];
    if (!platform) {
      throw new Error('the feed has no windows-x86_64 platform');
    }
    const verified = verifyUpdate({ data, signature: platform.signature, publicKey });
    console.log(`archive: ${archive} (${data.length} bytes, file signature and trusted comment)`);
    console.log(`signed: ${verified.keyId} by minisign ${verified.algorithm}`);
  } else {
    const verified = await verifyFeed({ feed, publicKey, load: fetchArchive });
    console.log(`archive: ${verified.url} (${verified.bytes} bytes, file signature and trusted comment)`);
    console.log(`signed: ${verified.keyId} by minisign ${verified.algorithm}`);
  }
  console.log('RESULT PASS');
} catch (error) {
  console.error(`RESULT FAIL: ${error.message}`);
  process.exit(1);
}
