/**
 * Anchor a backend-relative playback path for media elements.
 *
 * Under the two-mode contract there is no LAN jar topology anymore: roots
 * are same-origin ('') or the user-configured server URL (desktop shell).
 * Absolute http(s) URLs pass through untouched; relative paths resolve
 * against the root as-is.
 *
 * Media elements and hls.js bypass HttpClient entirely, so in the Tauri
 * shell the returned URL must already be absolute (no fetch layer exists
 * to anchor a root-relative path at the server).
 */

import { isNativeShell, resolveForNative } from './native-http.util';

export function resolveBackendUrl(playbackUrl: string, root: string): string {
  if (/^https?:\/\//i.test(playbackUrl)) {
    return playbackUrl;
  }
  const cleanRoot = (root ?? '').replace(/\/+$/, '');
  const path = playbackUrl.startsWith('/') ? playbackUrl : '/' + playbackUrl;
  const resolved = `${cleanRoot}${path}`;
  if (isNativeShell() && !/^https?:\/\//i.test(resolved)) {
    return resolveForNative(resolved) ?? resolved;
  }
  return resolved;
}

/**
 * Normalize a broadcast station's play URL to the canonical `atsc://` scheme.
 *
 * Station mappings saved by the retired thedoreyclient jar stored the tuner
 * channel as an HTTP URL of the jar's streaming endpoint, e.g.
 * `http://127.0.0.1:8081/client-api/iptv/atsc/15/1` (RF 15, program 1) or a
 * gateway-shaped `/api/iptv/atsc/N/P`. Those endpoints died with the jar, so
 * leaving them intact makes broadcast stations stream like IPTV (hls.js
 * fetches a dead localhost URL and fails) instead of routing through the
 * native tuner pipeline. Rewrite both shapes to `atsc://rf=N;program=P` —
 * the scheme the desktop shell's `tuner_live_start` understands. Genuine
 * http(s) CDN streams pass through unchanged.
 */
export function normalizeBroadcastChannelUrl(url: string): string {
  const trimmed = (url ?? '').trim();
  const jarMatch = /^(?:https?:\/\/[^/]+)?\/(?:client-)?api\/iptv\/atsc\/(\d+)\/(\d+)\/?$/i.exec(
    trimmed,
  );
  if (jarMatch) {
    return `atsc://rf=${jarMatch[1]};program=${jarMatch[2]}`;
  }
  return trimmed;
}

/** True when a play URL selects a physical tuner channel rather than a CDN stream. */
export function isAtscChannelUrl(url: string): boolean {
  return (url ?? '').trim().toLowerCase().startsWith('atsc://');
}

/**
 * The `rf=N;program=M` a live session is remembered under — the shell's format
 * memory (`media_health.otaProgramUnits`, keyed the same way in media.rs).
 *
 * This is what lets a client price an airing BEFORE it starts: the shell
 * measures each programme's raster once (`rf=8;program=4` → 704x480), and an SD
 * subchannel costs a third of an HD main. Null for anything that is not a tuner
 * URL or carries no rf/program pair.
 */
export function otaProgramKey(url: string): string | null {
  const trimmed = (url ?? '').trim().toLowerCase();
  const rest = trimmed.startsWith('atsc://') ? trimmed.slice('atsc://'.length) : null;
  if (rest === null) {
    return null;
  }
  let rf: string | null = null;
  let program: string | null = null;
  for (const part of rest.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) {
      continue;
    }
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 'rf') {
      rf = value;
    } else if (key === 'program') {
      program = value;
    }
  }
  return rf && program ? `rf=${rf};program=${program}` : null;
}

/**
 * Encode units one airing costs the host's OTA budget.
 *
 * `hdUnits` is the shell's price for an unmeasured capture (`media_health.
 * otaHdUnits`), the measurement map its price for a programme it has actually
 * probed. Everything unknown is HD-priced: a budget may not promise what it has
 * not measured. 0 (no budget reported) means the caller claims nothing.
 */
export function otaStreamUnits(
  url: string,
  hdUnits: number,
  programUnits?: Record<string, number>,
): number {
  if (!(hdUnits > 0)) {
    return 0;
  }
  const key = otaProgramKey(url);
  const measured = key ? programUnits?.[key] : undefined;
  return measured && measured > 0 ? measured : hdUnits;
}
