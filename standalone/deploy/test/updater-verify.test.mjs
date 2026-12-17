import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import { readPublicKey, readSignature, verifyFeed, verifyUpdate } from '../updater-verify.mjs';

const KEY_ID = Buffer.from('0102030405060708', 'hex');

/**
 * A minisign keypair, in the shape the release key has.
 *
 * Neither the real key nor a fixture of it belongs in a test: these are made
 * fresh, so nothing here is a signature that would be accepted by a shipped app.
 */
function keypair(keyId = KEY_ID) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const publicBlob = Buffer.concat([Buffer.from('Ed'), keyId, raw]);
  return {
    privateKey,
    keyId,
    publicKey: Buffer.from(
      `untrusted comment: minisign public key ${keyId.toString('hex').toUpperCase()}\n${publicBlob.toString('base64')}\n`,
    ).toString('base64'),
  };
}

/** What `tauri signer sign` writes for `data`. */
function signatureFor(data, privateKey, { algorithm = 'ED', trustedComment = 'timestamp:0\tfile:test', keyId = KEY_ID } = {}) {
  const message = algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : data;
  const signed = sign(null, message, privateKey);
  const blob = Buffer.concat([Buffer.from(algorithm, 'latin1'), keyId, signed]);
  const global = sign(null, Buffer.concat([signed, Buffer.from(trustedComment)]), privateKey);
  return Buffer.from(
    `untrusted comment: signature from minisign secret key\n${blob.toString('base64')}\ntrusted comment: ${trustedComment}\n${global.toString('base64')}\n`,
  ).toString('base64');
}

const feedFor = (signature, version = '0.2.883', name = `TheDorey_${version}_x64-setup.nsis.zip`) => ({
  version,
  notes: '',
  pub_date: '2026-12-13T00:00:00.000Z',
  platforms: {
    'windows-x86_64': {
      signature,
      url: `https://thedorey.com/downloads/${name}`,
    },
  },
});

test('a prehashed ED signature verifies, and names the key', () => {
  const keys = keypair();
  const data = Buffer.from('the installer bytes');
  const result = verifyUpdate({
    data,
    signature: signatureFor(data, keys.privateKey),
    publicKey: keys.publicKey,
  });
  assert.equal(result.algorithm, 'ED');
  assert.equal(result.keyId, KEY_ID.toString('hex'));
  assert.equal(result.trustedComment, 'timestamp:0\tfile:test');
});

test('a legacy unhashed Ed signature verifies over the bytes themselves', () => {
  const keys = keypair();
  const data = Buffer.from('the installer bytes');
  const signature = signatureFor(data, keys.privateKey, { algorithm: 'Ed' });
  assert.equal(readSignature(signature).algorithm, 'Ed');
  assert.equal(verifyUpdate({ data, signature, publicKey: keys.publicKey }).algorithm, 'Ed');
});

test('a changed archive, a foreign key and a swapped comment are all refused', () => {
  const keys = keypair();
  const other = keypair(Buffer.from('1112131415161718', 'hex'));
  const data = Buffer.from('the installer bytes');
  const signature = signatureFor(data, keys.privateKey);

  assert.throws(
    () => verifyUpdate({ data: Buffer.from('the installer bytez'), signature, publicKey: keys.publicKey }),
    /file signature does not match/,
  );
  assert.throws(
    () => verifyUpdate({ data, signature, publicKey: other.publicKey }),
    /by key 0102030405060708, but the app trusts 1112131415161718/,
  );
  const lines = Buffer.from(signature, 'base64').toString('utf8').split('\n');
  lines[2] = 'trusted comment: timestamp:1\tfile:other.zip';
  assert.throws(
    () => verifyUpdate({ data, signature: Buffer.from(lines.join('\n')).toString('base64'), publicKey: keys.publicKey }),
    /trusted-comment signature does not match/,
  );
});

test('a feed is checked whole: version, url and archive', async () => {
  const keys = keypair();
  const data = Buffer.from('the installer bytes');
  const feed = feedFor(signatureFor(data, keys.privateKey));
  const result = await verifyFeed({ feed, publicKey: keys.publicKey, load: async () => data });
  assert.equal(result.version, '0.2.883');
  assert.equal(result.bytes, data.length);
  assert.equal(result.url, 'https://thedorey.com/downloads/TheDorey_0.2.883_x64-setup.nsis.zip');
});

test('a feed that names a different version, a non-https url or not a zip is refused', async () => {
  const keys = keypair();
  const data = Buffer.from('the installer bytes');
  const signature = signatureFor(data, keys.privateKey);
  const load = async () => data;

  const mismatched = feedFor(signature, '0.2.883', 'TheDorey_0.2.882_x64-setup.nsis.zip');
  await assert.rejects(verifyFeed({ feed: mismatched, publicKey: keys.publicKey, load }), /says 0.2.883 but names/);

  const plain = feedFor(signature);
  plain.platforms['windows-x86_64'].url = 'http://thedorey.com/downloads/TheDorey_0.2.883_x64-setup.nsis.zip';
  await assert.rejects(verifyFeed({ feed: plain, publicKey: keys.publicKey, load }), /not https/);

  const wrongFile = feedFor(signature, '0.2.883', 'notes.txt');
  await assert.rejects(
    verifyFeed({ feed: wrongFile, publicKey: keys.publicKey, load }),
    /neither a \.nsis\.zip nor a -setup\.exe/,
  );

  const noPlatform = feedFor(signature);
  delete noPlatform.platforms['windows-x86_64'];
  await assert.rejects(verifyFeed({ feed: noPlatform, publicKey: keys.publicKey, load }), /no windows-x86_64/);
});

test('the frontend deploy\'s fixed installer name is a valid feed target', async () => {
  const keys = keypair();
  const data = Buffer.from('the installer bytes');
  const feed = feedFor(signatureFor(data, keys.privateKey));
  // deploy-frontend.yml publishes the installer under this name, which cannot
  // carry the version — the feed's own `version` is the only source then.
  feed.platforms['windows-x86_64'].url = 'https://thedorey.com/downloads/thedorey-desktop-x64-setup.exe';
  const result = await verifyFeed({ feed, publicKey: keys.publicKey, load: async () => data });
  assert.equal(result.version, '0.2.883');
});

test('a key blob that is not minisign is refused rather than guessed at', () => {
  assert.throws(() => readPublicKey(Buffer.from('not minisign text').toString('base64')), /untrusted comment/);
  assert.throws(
    () => readPublicKey(Buffer.from('untrusted comment: x\nAAAA\n').toString('base64')),
    /public key blob is 3 bytes/,
  );
});
