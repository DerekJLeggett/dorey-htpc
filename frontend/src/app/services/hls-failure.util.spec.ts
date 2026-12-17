import { describe, expect, it } from 'vitest';
import Hls from 'hls.js';
import {
  hlsFailureMessage,
  isRetriableHlsFailure,
  stalledStreamMessage,
  stallWatchApplies,
  STALL_AFTER_MS,
  STALL_RECONNECT_MAX,
  STALL_WINDOW_MS,
} from './hls-failure.util';

describe('isRetriableHlsFailure', () => {
  it('retries the media playlist, not only the master playlist', () => {
    expect(isRetriableHlsFailure(Hls.ErrorDetails.LEVEL_LOAD_ERROR)).toBe(true);
    expect(isRetriableHlsFailure(Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT)).toBe(true);
    expect(isRetriableHlsFailure(Hls.ErrorDetails.LEVEL_PARSING_ERROR)).toBe(true);
    expect(isRetriableHlsFailure(Hls.ErrorDetails.MANIFEST_LOAD_ERROR)).toBe(true);
    expect(isRetriableHlsFailure(Hls.ErrorDetails.MANIFEST_PARSING_ERROR)).toBe(true);
  });

  it('matches the timeout spelling hls.js actually emits', () => {
    // hls.js reports `manifestLoadTimeOut` / `levelLoadTimeOut` (capital O) —
    // the hand-written `...LoadTimeout` literals never matched, so a stream
    // that merely timed out was shown as unplayable instead of retried.
    expect(Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT).toBe('levelLoadTimeOut');
    expect(isRetriableHlsFailure(Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT)).toBe(true);
    expect(isRetriableHlsFailure(Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT)).toBe(true);
    expect(isRetriableHlsFailure('levelLoadTimeout')).toBe(false);
    expect(isRetriableHlsFailure('manifestLoadTimeout')).toBe(false);
  });

  it('retries the SEGMENT failure a dropped stream actually reports', () => {
    // Mid-playback a stream dies on a segment fetch, not on a playlist load —
    // without these the player ended the session the moment the CDN reset.
    expect(isRetriableHlsFailure(Hls.ErrorDetails.FRAG_LOAD_ERROR)).toBe(true);
    expect(isRetriableHlsFailure(Hls.ErrorDetails.FRAG_LOAD_TIMEOUT)).toBe(true);
  });

  it('does not retry a decode or buffer failure', () => {
    expect(isRetriableHlsFailure(Hls.ErrorDetails.BUFFER_APPEND_ERROR)).toBe(false);
    expect(isRetriableHlsFailure(Hls.ErrorTypes.MEDIA_ERROR)).toBe(false);
    expect(isRetriableHlsFailure(undefined)).toBe(false);
    expect(isRetriableHlsFailure(null)).toBe(false);
  });
});

describe('hlsFailureMessage', () => {
  const levelLoadError = { details: 'levelLoadError', type: 'networkError' };

  it('never puts a bare hls.js detail in front of the viewer', () => {
    const message = hlsFailureMessage(levelLoadError);
    expect(message).not.toContain('levelLoadError');
    expect(message).toMatch(/offline|unavailable/i);
  });

  it('names the HTTP status the media playlist answered with', () => {
    expect(hlsFailureMessage({ ...levelLoadError, response: { code: 403 } })).toContain('HTTP 403');
    expect(hlsFailureMessage({ ...levelLoadError, response: { code: 404 } })).toContain('HTTP 404');
  });

  it('keeps the wording the viewer already showed for manifest failures', () => {
    expect(
      hlsFailureMessage({ details: Hls.ErrorDetails.MANIFEST_LOAD_ERROR, response: { code: 403 } }),
    ).toContain('geo-restricted or requires a referer');
    expect(hlsFailureMessage({ details: Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT })).toBe(
      'This channel took too long to respond — it may be offline or very slow right now.',
    );
    expect(hlsFailureMessage({ details: Hls.ErrorDetails.MANIFEST_PARSING_ERROR })).toContain(
      'broadcast format may not be HLS',
    );
  });

  it('never calls a paused player a stalled stream', () => {
    // A pause stops `timeupdate`/`progress`, so the armed timer was never
    // cleared: it fired, re-attached hls.js and pressed play, and a paused live
    // station resumed about twelve seconds after the press (bench 2026-11-14).
    expect(stallWatchApplies(false, false), 'a playing stream is watched').toBe(true);
    expect(stallWatchApplies(true, false), 'a held picture is not stalled').toBe(false);
    expect(stallWatchApplies(true, true)).toBe(false);
    expect(stallWatchApplies(false, true)).toBe(false);
  });

  it('bounds a silently stalled stream per window', () => {
    // The numbers are the policy: a stream may go quiet for a few seconds and
    // be re-attached a couple of times, but a second stall inside the window
    // is a dead channel, not bad luck.
    expect(STALL_RECONNECT_MAX).toBeLessThanOrEqual(3);
    expect(STALL_AFTER_MS).toBeGreaterThanOrEqual(5_000);
    expect(STALL_WINDOW_MS).toBeGreaterThanOrEqual(60_000);
    expect(stalledStreamMessage()).toContain('offline');
  });

  it('falls back to the raw detail only for the cases it cannot word', () => {
    expect(hlsFailureMessage({ details: 'internalException' })).toBe(
      'Unable to play this stream: internalException',
    );
    expect(hlsFailureMessage({})).toBe('Unable to play this stream: unknown error');
  });
});
