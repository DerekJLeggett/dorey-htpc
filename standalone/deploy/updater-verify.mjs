import { createHash, createPublicKey, verify as verifyBytes } from 'node:crypto';

/**
 * The crypto Tauri's updater does before it runs an installer.
 *
 * `tauri-plugin-updater` fetches `latest.json`, downloads the `.nsis.zip` it
 * names, and checks the feed's `signature` against the minisign public key
 * compiled into the app. A signature that does not verify is a refused update,
 * so the feed is only worth publishing if it verifies — this is the same check,
 * in Node, so it can be run before (or after) a deploy instead of by installing
 * a build and watching it say "signature error".
 *
 * The formats:
 *
 *   - the pubkey in `tauri.conf.json` is base64 of a 2-line minisign public key
 *     (`untrusted comment: …`, then a 42-byte blob: 2 algorithm bytes, 8 key-id
 *     bytes, 32 Ed25519 key bytes);
 *   - the feed's `signature` (and the build's `.sig` file) is base64 of a 4-line
 *     minisign signature: comment, 74-byte blob (2 algorithm bytes, 8 key-id
 *     bytes, 64 signature bytes), `trusted comment: …`, 64-byte global
 *     signature.
 *
 * Tauri signs with minisign's prehashed mode (`ED`): the file signature covers
 * BLAKE2b-512 of the archive, not the archive itself. The legacy unhashed mode
 * (`Ed`) covers the bytes directly and is accepted too, because a feed does not
 * get to choose its algorithm — the verifier has to know both.
 */

// The DER prefix of an Ed25519 SubjectPublicKeyInfo: the minisign blob stores
// the bare 32-byte key, and node:crypto wants the envelope.
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const PUBLIC_KEY_BYTES = 42;
const SIGNATURE_BYTES = 74;
const GLOBAL_SIGNATURE_BYTES = 64;
const TRUSTED_COMMENT = 'trusted comment:';

function lines(encoded, what) {
  const text = Buffer.from(String(encoded).trim(), 'base64').toString('utf8');
  const rows = text
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter(Boolean);
  if (!rows[0]?.startsWith('untrusted comment:')) {
    throw new Error(`the ${what} does not start with a minisign untrusted comment`);
  }
  return rows;
}

/** The pubkey `tauri.conf.json` carries, as bytes node:crypto can use. */
export function readPublicKey(encoded) {
  const rows = lines(encoded, 'public key');
  const blob = Buffer.from(rows[rows.length - 1], 'base64');
  if (blob.length !== PUBLIC_KEY_BYTES) {
    throw new Error(`the public key blob is ${blob.length} bytes, not ${PUBLIC_KEY_BYTES}`);
  }
  return {
    keyId: blob.subarray(2, 10).toString('hex'),
    key: createPublicKey({
      key: Buffer.concat([ED25519_SPKI, blob.subarray(10)]),
      format: 'der',
      type: 'spki',
    }),
  };
}

/** A feed `signature` or a build's `.sig` file, its four parts named. */
export function readSignature(encoded) {
  const rows = lines(encoded, 'signature');
  const blob = Buffer.from(rows[1] ?? '', 'base64');
  const comment = rows[2] ?? '';
  const globalSignature = Buffer.from(rows[3] ?? '', 'base64');
  if (blob.length !== SIGNATURE_BYTES) {
    throw new Error(`the signature blob is ${blob.length} bytes, not ${SIGNATURE_BYTES}`);
  }
  if (!comment.startsWith(TRUSTED_COMMENT)) {
    throw new Error('the signature has no trusted comment');
  }
  if (globalSignature.length !== GLOBAL_SIGNATURE_BYTES) {
    throw new Error(`the global signature is ${globalSignature.length} bytes, not ${GLOBAL_SIGNATURE_BYTES}`);
  }
  const algorithm = blob.subarray(0, 2).toString('latin1');
  if (algorithm !== 'ED' && algorithm !== 'Ed') {
    throw new Error(`the signature algorithm is "${algorithm}", not minisign's Ed or ED`);
  }
  return {
    algorithm,
    keyId: blob.subarray(2, 10).toString('hex'),
    signature: blob.subarray(10),
    trustedComment: comment.slice(TRUSTED_COMMENT.length).trim(),
    globalSignature,
  };
}

/**
 * True only for a signature this public key made over these bytes.
 *
 * Throws instead of returning false: the caller is a deploy check, and "why
 * not" — the wrong key, a changed archive, a broken comment — is the useful
 * part of the answer.
 */
export function verifyUpdate({ data, signature, publicKey }) {
  const sig = typeof signature === 'string' ? readSignature(signature) : signature;
  const pub = typeof publicKey === 'string' ? readPublicKey(publicKey) : publicKey;
  if (sig.keyId !== pub.keyId) {
    throw new Error(`the signature is by key ${sig.keyId}, but the app trusts ${pub.keyId}`);
  }
  const signed = sig.algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : data;
  if (!verifyBytes(null, signed, pub.key, sig.signature)) {
    throw new Error('the file signature does not match these bytes');
  }
  // The global signature is minisign's proof that the trusted comment (the
  // timestamp, the file name) came with the signature rather than from whoever
  // served the feed.
  const trusted = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, 'utf8')]);
  if (!verifyBytes(null, trusted, pub.key, sig.globalSignature)) {
    throw new Error('the trusted-comment signature does not match');
  }
  return { keyId: sig.keyId, algorithm: sig.algorithm, trustedComment: sig.trustedComment };
}

/** `fetch` as a loader: the feed's url, as bytes. */
export async function fetchArchive(url) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * A whole feed, checked: the version names the file it links, the file is what
 * the origin serves, and the signature is by the key the app trusts.
 *
 * `load` is injected so a test can verify a feed without a network, and so the
 * same check can run against a local build (`--archive`) as against the origin.
 */
export async function verifyFeed({ feed, publicKey, load = fetchArchive }) {
  const platform = feed?.platforms?.['windows-x86_64'];
  if (!platform) {
    throw new Error('the feed has no windows-x86_64 platform');
  }
  if (!/^\d+\.\d+\.\d+$/.test(feed.version ?? '')) {
    throw new Error(`the feed's version "${feed.version}" is not x.y.z`);
  }
  const url = new URL(platform.url);
  if (url.protocol !== 'https:') {
    throw new Error(`the feed's url is ${url.protocol}, not https:`);
  }
  const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
  // Two publishers exist: `deploy.mjs` names the signed `.nsis.zip`, and the
  // frontend deploy names the installer itself. Tauri's NSIS updater runs
  // either, so both are accepted here.
  if (!name.endsWith('.nsis.zip') && !name.endsWith('-setup.exe')) {
    throw new Error(`the feed names "${name}", which is neither a .nsis.zip nor a -setup.exe`);
  }
  // The installer under the fixed `thedorey-desktop-x64-setup.exe` name
  // carries no version; when the file does name one, it has to be the feed's.
  const named = /(\d+\.\d+\.\d+)/.exec(name)?.[1];
  if (named && named !== feed.version) {
    throw new Error(`the feed says ${feed.version} but names ${name}`);
  }
  const data = await load(url);
  const verified = verifyUpdate({ data, signature: platform.signature, publicKey });
  return { version: feed.version, url: platform.url, bytes: data.length, ...verified };
}
