import {
  resolveBackendUrl,
  normalizeBroadcastChannelUrl,
  isAtscChannelUrl,
  otaProgramKey,
  otaStreamUnits,
} from './playback-url.util';

// These tests assert the browser (non-shell) branch. Vitest workers share
// globals across spec files, and shell specs set `__TAURI_INTERNALS__`
// without cleanup — pin the precondition here so the branch is deterministic.
beforeEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

describe('resolveBackendUrl', () => {
  it('anchors /api/ paths at the same-origin root unchanged (no jar rewriting)', () => {
    expect(
      resolveBackendUrl('/api/iptv/recordings/live-dvr/playlist/abc123/index.m3u8', ''),
    ).toBe('/api/iptv/recordings/live-dvr/playlist/abc123/index.m3u8');
  });

  it('anchors paths at an explicit server root as-is', () => {
    expect(
      resolveBackendUrl('/api/iptv/recordings/live-dvr/playlist/abc123/index.m3u8', 'http://media-box:8080'),
    ).toBe('http://media-box:8080/api/iptv/recordings/live-dvr/playlist/abc123/index.m3u8');
  });

  it('normalizes trailing slashes on the root', () => {
    expect(resolveBackendUrl('/api/x/y.m3u8', 'http://media-box:8080/')).toBe(
      'http://media-box:8080/api/x/y.m3u8',
    );
    expect(resolveBackendUrl('/api/x/y.m3u8', 'http://media-box:8080///')).toBe(
      'http://media-box:8080/api/x/y.m3u8',
    );
  });

  it('resolves other relative paths against the root unchanged', () => {
    expect(resolveBackendUrl('iptv/recordings/xyz/playlist.m3u8', '')).toBe('/iptv/recordings/xyz/playlist.m3u8');
    expect(resolveBackendUrl('/foo/bar', '')).toBe('/foo/bar');
    expect(resolveBackendUrl('/foo/bar', 'http://media-box:8080')).toBe('http://media-box:8080/foo/bar');
  });

  it('passes absolute http(s) URLs through untouched', () => {
    const abs = 'https://upstream.example.com/live/stream.m3u8?token=1';
    expect(resolveBackendUrl(abs, 'http://media-box:8080')).toBe(abs);
    expect(resolveBackendUrl('HTTP://EXAMPLE.COM/A/B', '')).toBe('HTTP://EXAMPLE.COM/A/B');
  });
});

describe('normalizeBroadcastChannelUrl', () => {
  it('rewrites legacy jar tuner URLs to the atsc:// scheme', () => {
    // Shape saved by the retired thedoreyclient jar (gateway + direct).
    expect(normalizeBroadcastChannelUrl('http://127.0.0.1:8081/client-api/iptv/atsc/15/1'))
      .toBe('atsc://rf=15;program=1');
    expect(normalizeBroadcastChannelUrl('http://localhost:8080/api/iptv/atsc/8/3'))
      .toBe('atsc://rf=8;program=3');
  });

  it('rewrites bare gateway-shaped atsc paths', () => {
    expect(normalizeBroadcastChannelUrl('/client-api/iptv/atsc/33/4')).toBe('atsc://rf=33;program=4');
    expect(normalizeBroadcastChannelUrl('/api/iptv/atsc/29/8')).toBe('atsc://rf=29;program=8');
  });

  it('leaves real atsc:// URLs, CDN streams, and other schemes untouched', () => {
    expect(normalizeBroadcastChannelUrl('atsc://rf=31;program=7')).toBe('atsc://rf=31;program=7');
    expect(normalizeBroadcastChannelUrl('https://cdn.example.com/live/index.m3u8'))
      .toBe('https://cdn.example.com/live/index.m3u8');
    expect(normalizeBroadcastChannelUrl('http://example.com/not-iptv/atsc/1/2')).toBe(
      'http://example.com/not-iptv/atsc/1/2',
    );
  });

  it('trims whitespace and tolerates a missing URL', () => {
    expect(normalizeBroadcastChannelUrl('  atsc://rf=3;program=1  ')).toBe('atsc://rf=3;program=1');
    expect(normalizeBroadcastChannelUrl('')).toBe('');
  });
});

describe('isAtscChannelUrl', () => {
  it('detects the canonical and normalized atsc schemes, case-insensitively', () => {
    expect(isAtscChannelUrl('atsc://rf=29;program=3')).toBe(true);
    expect(isAtscChannelUrl('ATSC://RF=29;PROGRAM=3')).toBe(true);
    expect(isAtscChannelUrl('https://cdn.example.com/index.m3u8')).toBe(false);
    expect(isAtscChannelUrl('')).toBe(false);
  });
});

describe('otaProgramKey', () => {
  it('reads the rf/program pair the shell remembers a measurement under', () => {
    expect(otaProgramKey('atsc://rf=8;program=4')).toBe('rf=8;program=4');
    expect(otaProgramKey('  ATSC://RF=8;PROGRAM=4  ')).toBe('rf=8;program=4');
  });

  it('is null for anything that is not a tuner channel', () => {
    expect(otaProgramKey('https://cdn.test/live.m3u8')).toBeNull();
    expect(otaProgramKey('atsc://rf=8')).toBeNull();
    expect(otaProgramKey('')).toBeNull();
  });
});

describe('otaStreamUnits', () => {
  it('prices a measured programme from the map and the rest as HD', () => {
    expect(otaStreamUnits('atsc://rf=8;program=4', 3, { 'rf=8;program=4': 1 })).toBe(1);
    expect(otaStreamUnits('atsc://rf=8;program=5', 3, { 'rf=8;program=4': 1 })).toBe(3);
  });

  it('claims nothing when the host reports no budget', () => {
    expect(otaStreamUnits('atsc://rf=8;program=4', 0, { 'rf=8;program=4': 1 })).toBe(0);
  });
});
