import Hls from 'hls.js';

/**
 * hls.js details that mean "the stream is not answering yet" (worth one more
 * bounded re-attach) rather than "this stream cannot be played", the sentence
 * to show the viewer when it really is over, and the budget for a stream that
 * goes QUIET mid-playback (no hls.js error at all — see STALL_AFTER_MS).
 *
 * A live channel usually fails LATER than the master playlist: the manifest
 * loads, then the MEDIA playlist does not (`levelLoadError`) — the shape of a
 * FAST CDN hiccup, an expired token or a channel that just went offline. That
 * case was neither retried nor worded, so the player died on the spot showing
 * hls.js's internal token (report 2026-10-27: "During live IPTV playback, got
 * Unable to play this stream: levelLoadError").
 *
 * The details come from the constants, never hand-written literals: hls.js
 * spells its timeouts `manifestLoadTimeOut` / `levelLoadTimeOut`, so the
 * literal `manifestLoadTimeout` that used to sit in the viewer never matched
 * and a timing-out stream was called unplayable instead of retried.
 */
const RETRIABLE: string[] = [
  Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
  Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT,
  Hls.ErrorDetails.MANIFEST_PARSING_ERROR,
  Hls.ErrorDetails.LEVEL_LOAD_ERROR,
  Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT,
  Hls.ErrorDetails.LEVEL_PARSING_ERROR,
  // A live stream that drops MID-PLAYBACK fails on a segment, not on a
  // playlist: `fragLoadError`/`fragLoadTimeout` are how a CDN reset or a dead
  // feed reaches the player once playback has started. Retrying those is what
  // makes a dropped stream come back instead of ending the session.
  Hls.ErrorDetails.FRAG_LOAD_ERROR,
  Hls.ErrorDetails.FRAG_LOAD_TIMEOUT,
];

/** Re-attaches allowed per stall WINDOW (the window is what makes it bounded). */
/**
 * Whether the stall watch should be watching AT ALL: a paused or finished
 * element is not a stalled stream.
 *
 * hls.js keeps filling a paused element's buffer and the element fires no
 * `timeupdate`/`progress` while it is held, so a pause longer than
 * STALL_AFTER_MS looked exactly like a stream that had gone quiet — and the
 * re-attach pressed play on the viewer's behalf, so a paused live station
 * started playing again about twelve seconds after the press (bench 2026-11-14,
 * reported as "it only stays paused for a few seconds").
 */
export function stallWatchApplies(paused: boolean, ended: boolean): boolean {
  return !paused && !ended;
}

export const STALL_RECONNECT_MAX = 2;
/** Sliding window the attempts above are counted in — a stream that stalls
 *  over and over is offline, not unlucky. */
export const STALL_WINDOW_MS = 3 * 60_000;
/** How long a live stream may take NO new media before it counts as stalled. */
export const STALL_AFTER_MS = 12_000;

/**
 * The sentence for a stream that stalled and did not come back. A silent stall
 * has no hls.js detail to name, so this is the whole message.
 */
export function stalledStreamMessage(): string {
  return 'The channel stopped sending video and did not recover — it may be offline right now.';
}

/** True for a fatal detail a player may re-attach for (the caller bounds it). */
export function isRetriableHlsFailure(details: string | undefined | null): boolean {
  return !!details && RETRIABLE.includes(details);
}

/** The slice of hls.js's error payload these decisions read. */
export interface HlsFailureLike {
  details?: string;
  type?: string;
  response?: { code?: number };
}

const RESTRICTED =
  'the stream is likely geo-restricted or requires a referer this player cannot send';

/**
 * Human-readable explanation for a fatal HLS error. Every sentence says what
 * happened to THIS stream (and names the HTTP status when the server gave
 * one); the raw detail is only the trailing hint for the unmapped cases.
 */
export function hlsFailureMessage(data: HlsFailureLike): string {
  const details = data.details || data.type || 'unknown error';
  const status = data.response?.code;
  if (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR) {
    if (status === 403 || status === 401) {
      return `This channel refused the connection (HTTP ${status}) — ${RESTRICTED}.`;
    }
    if (status && status >= 400) {
      return `The channel's stream is currently unavailable (HTTP ${status} from the server).`;
    }
    // No HTTP status at all → CORS or network-level failure.
    return 'This stream could not be loaded — it may be offline, geo-restricted, or the CDN does not allow direct browser playback (CORS).';
  }
  if (data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT) {
    return 'This channel took too long to respond — it may be offline or very slow right now.';
  }
  if (data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR) {
    return 'This channel returned a stream playlist this player could not read — the broadcast format may not be HLS.';
  }
  // The master playlist was fine: the channel is listed and reachable, but the
  // stream it points at did not arrive.
  if (data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR) {
    if (status === 403 || status === 401) {
      return `The channel's stream refused the connection (HTTP ${status}) — ${RESTRICTED}.`;
    }
    if (status && status >= 400) {
      return `The channel is listed but its stream is unavailable right now (HTTP ${status} from the server).`;
    }
    return 'The channel answered, but its stream did not load — it may be offline right now.';
  }
  if (data.details === Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT) {
    return 'The channel answered, but its stream is not responding — it may be offline or very slow right now.';
  }
  return `Unable to play this stream: ${details}`;
}
