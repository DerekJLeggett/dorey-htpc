/**
 * Who is this, across a reload and across a night — without accounts.
 *
 * A visitor needs a name that is the SAME tomorrow if a leaderboard is going to
 * mean anything, and the page is vendored (see the README), so the identity is
 * issued and read entirely by the host: a `Set-Cookie` on the page, and the same
 * cookie on the websocket handshake, which a browser sends because the socket is
 * same-origin. The page never learns it exists.
 *
 * It is a 128-bit random value, so it cannot be guessed — the only way to act as
 * somebody is to already hold their key. It is NOT authentication: a client
 * chooses its own cookies, so a person can mint a new key whenever they like and
 * be a stranger with a clean record. Sybil resistance needs an account or an
 * invite; what this buys is that nobody can impersonate a player they have not
 * already compromised, and that two people with the same display name are two
 * rows.
 */
import { randomBytes } from 'node:crypto';

export const COOKIE_NAME = 'drive_player';
/** 32 lowercase hex characters: what this module issues, and all it accepts. */
export const KEY_PATTERN = /^[a-f0-9]{32}$/;
const KEY_MAX_AGE_S = 60 * 60 * 24 * 365;

export function newPlayerKey() {
  return randomBytes(16).toString('hex');
}

/** @param {unknown} value */
export function isPlayerKey(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

/**
 * One cookie's value out of a `Cookie` header.
 *
 * Parsed by hand because the host has no dependencies and needs exactly one
 * name: split on `;`, split each pair on the FIRST `=`, and trim. A cookie whose
 * value is not a well-formed key is treated as absent — a junk identity is worse
 * than an anonymous one, because it would key a leaderboard row.
 */
/**
 * @param {unknown} header
 * @param {string} [name]
 */
export function readCookie(header, name = COOKIE_NAME) {
  if (typeof header !== 'string' || !header) {
    return null;
  }
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) {
      continue;
    }
    if (part.slice(0, at).trim() !== name) {
      continue;
    }
    const value = part.slice(at + 1).trim();
    return isPlayerKey(value) ? value : null;
  }
  return null;
}

/** The identity a request carries, or null if it has none this host issued. */
/** @param {any} request */
export function playerKeyOf(request) {
  return readCookie(request?.headers?.cookie);
}

/**
 * The `Set-Cookie` for a key.
 *
 * `HttpOnly` because no script needs it (the socket sends it), `SameSite=Lax` so
 * a link from somewhere else still arrives with the reader's own row, and
 * `Secure` whenever the page was — a cookie set over http and then sent over
 * https would be refused by the browser and the player would silently restart
 * their record.
 */
/**
 * @param {string} key
 * @param {{ secure?: boolean }} [options]
 */
export function playerCookie(key, { secure = false } = {}) {
  const parts = [
    `${COOKIE_NAME}=${key}`,
    'Path=/',
    `Max-Age=${KEY_MAX_AGE_S}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
