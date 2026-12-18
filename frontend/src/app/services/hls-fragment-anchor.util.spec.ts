import Hls from 'hls.js';
import { anchorHlsFragments, isEncodedAssetPlaylist } from './hls-fragment-anchor.util';

/**
 * Minimal loader stub: records the context URL the anchored loader hands it.
 * The real base loader would fetch; here we only assert the rewrite.
 */
function makeRecordingLoader(loaded: string[]) {
  return class {
    load(context: { url: string }): void {
      loaded.push(context.url);
    }
    abort(): void { /* noop */ }
    destroy(): void { /* noop */ }
  };
}

/** Drive the installed fLoader with a fragment URL, return the rewritten URL. */
function loadFragment(hls: Hls, url: string): string | null {
  const loader = hls.config.fLoader as unknown as
    | { new (config: Hls['config']): { load(c: { url: string }): void } }
    | undefined;
  if (!loader) { return null; }
  const instance = { url };
  // hls.js constructs loaders with the instance config.
  new loader(hls.config).load(instance);
  return instance.url;
}

/** Drive the installed pLoader with a playlist URL, return the rewritten URL. */
function loadPlaylist(hls: Hls, url: string): string | null {
  const loader = hls.config.pLoader as unknown as
    | { new (config: Hls['config']): { load(c: { url: string }): void } }
    | undefined;
  if (!loader) { return null; }
  const instance = { url };
  new loader(hls.config).load(instance);
  return instance.url;
}

describe('anchorHlsFragments', () => {
  it('detects the encoded asset playlist shapes (asset://, asset.localhost, /__lan/asset/)', () => {
    expect(isEncodedAssetPlaylist('asset://localhost/%2Fhome%2Fderek%2Flive%2Ff31%2Findex.m3u8')).toBe(true);
    expect(isEncodedAssetPlaylist('http://asset.localhost/%2Fhome%2Fderek%2Flive%2Findex.m3u8')).toBe(true);
    expect(isEncodedAssetPlaylist('http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive%2Findex.m3u8')).toBe(true);
    expect(isEncodedAssetPlaylist('https://cdn.example/live/index.m3u8')).toBe(false);
    expect(isEncodedAssetPlaylist('http://media-box:8780/api/iptv/recordings/hls-play?file=x')).toBe(false);
  });

  it('re-anchors relative segment names onto the encoded playlist directory', () => {
    const hls = new Hls();
    const playlist = 'asset://localhost/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ff31%2Findex.m3u8';
    anchorHlsFragments(hls, playlist);
    const out = loadFragment(hls, 'http://asset.localhost/seg000.ts');
    expect(out).toBe(
      'asset://localhost/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ff31%2F' +
      encodeURIComponent('seg000.ts'),
    );
    hls.destroy();
  });

  it('keeps the fragment query string (byte-range suffixes) when anchoring', () => {
    const hls = new Hls();
    const playlist = 'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive%2Findex.m3u8';
    anchorHlsFragments(hls, playlist);
    const out = loadFragment(hls, 'http://media-box:8780/seg003.ts?range=0-1000');
    expect(out).toBe(
      'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive%2F' +
      encodeURIComponent('seg003.ts?range=0-1000'),
    );
    hls.destroy();
  });

  it('encodes each fragment name exactly once, preserving its query string', () => {
    const hls = new Hls();
    const playlist = 'asset://localhost/%2Fhome%2Fderek%2Flive%2Findex.m3u8';
    anchorHlsFragments(hls, playlist);
    // Real-world shape: hls.js hands the loader a bare (directory-dropped)
    // name — the rewrite lands it back in the playlist's directory.
    const out = loadFragment(hls, 'asset://localhost/seg003.ts?range=0-1000');
    expect(out).toBe(
      'asset://localhost/%2Fhome%2Fderek%2Flive%2F' + encodeURIComponent('seg003.ts?range=0-1000'),
    );
    hls.destroy();
  });

  it('anchors a Windows (WebView2) playlist, whose separators are %5C', () => {
    const hls = new Hls();
    // The Windows twin: the Rust side percent-encodes the whole path, so the
    // directory separator is %5C — a %2F-only cut resolved the base to
    // "http://asset.localhost/" and every fragment 403'd (bench 2026-10-16).
    const playlist =
      'http://asset.localhost/C%3A%5CUsers%5Cderek%5CMusic%5Cthedorey-recordings%5Cradio-ts-1%5Clive.m3u8';
    anchorHlsFragments(hls, playlist);
    const out = loadFragment(hls, 'http://asset.localhost/seg000.ts');
    expect(out).toBe(
      'http://asset.localhost/C%3A%5CUsers%5Cderek%5CMusic%5Cthedorey-recordings%5Cradio-ts-1%5C' +
      encodeURIComponent('seg000.ts'),
    );
    hls.destroy();
  });

  it('re-anchors fragments on the LAN, where playlist AND fragment URLs are relative', () => {

    const hls = new Hls();
    // Real LAN shape: hls.js resolves "seg000.ts" against the relative
    // encoded playlist and hands the loader a root-relative path —
    // new URL() cannot parse that (no base), which was the 403 bug.
    const playlist =
      '/__lan/asset/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ftv%2Findex.m3u8';
    anchorHlsFragments(hls, playlist);
    const out = loadFragment(hls, '/seg000.ts?x=1');
    expect(out).toBe(
      '/__lan/asset/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ftv%2F' +
      encodeURIComponent('seg000.ts?x=1'),
    );
    // Bare names (no leading slash) land in the same place.
    const bare = loadFragment(hls, 'seg001.ts');
    expect(bare).toBe(
      '/__lan/asset/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ftv%2F' +
      encodeURIComponent('seg001.ts'),
    );
    hls.destroy();
  });

  it('does nothing without an anchorable playlist URL', () => {
    const hls = new Hls();
    // Plain http(s) playlists resolve fragments correctly on their own; the
    // name-only rewrite would break subdirectory segment layouts.
    anchorHlsFragments(hls, 'https://cdn.example/live.m3u8');
    expect(hls.config.fLoader).toBeUndefined();
    expect(hls.config.pLoader).toBeUndefined();
    hls.destroy();
  });

  it('re-anchors adaptive master variant playlists onto the encoded dir', () => {
    const hls = new Hls();
    const playlist =
      'asset://localhost/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ftv%2Fmaster.m3u8';
    anchorHlsFragments(hls, playlist);
    // The initial manifest URL is already anchored — idempotent.
    expect(loadPlaylist(hls, playlist)).toBe(playlist);
    // hls.js resolved the bare variant name against the encoded master URL
    // and dropped the directory; the loader puts it back.
    expect(loadPlaylist(hls, 'asset://localhost/mid.m3u8')).toBe(
      'asset://localhost/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ftv%2F' +
      encodeURIComponent('mid.m3u8'),
    );
    // A cache-buster query stays a query, not part of the encoded filename.
    expect(loadPlaylist(hls, 'asset://localhost/lo.m3u8?cb=123')).toBe(
      'asset://localhost/%2Fhome%2Fderek%2F.local%2Fshare%2Fthedorey%2Flive%2Ftv%2F' +
      encodeURIComponent('lo.m3u8') + '?cb=123',
    );
    hls.destroy();
  });

  it('re-anchors LAN master variants, including server-anchored ones', () => {
    const hls = new Hls();
    const playlist =
      'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive%2Ftv%2Fmaster.m3u8';
    anchorHlsFragments(hls, playlist);
    // Relative resolution on the LAN collapses to the gateway root.
    expect(loadPlaylist(hls, 'http://media-box:8780/mid.m3u8')).toBe(
      'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive%2Ftv%2F' +
      encodeURIComponent('mid.m3u8'),
    );
    // Native-HLS clients get server-anchored children with %2E/%2D escapes;
    // anchoring must decode once and not double-escape.
    expect(
      loadPlaylist(
        hls,
        'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive%2Ftv%2Fmid%2Em3u8',
      ),
    ).toBe('http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive%2Ftv%2Fmid.m3u8');
    hls.destroy();
  });

  it('re-anchors server-anchored LAN URLs without nesting the directory', () => {
    // The LAN gateway now serves playlists with already-anchored children
    // (rewrite_asset_hls_playlist, for native-HLS clients). hls.js still
    // hands those absolute URLs to the loader — extracting the name after
    // the last %2F (not the last plain slash) must re-anchor onto the same
    // directory, never a nested copy.
    const hls = new Hls();
    const playlist = '/__lan/asset/%2Fhome%2Fderek%2Flive%2Findex.m3u8';
    anchorHlsFragments(hls, playlist);
    const out = loadFragment(
      hls,
      '/__lan/asset/%2Fhome%2Fderek%2Flive%2Fseg000.ts',
    );
    expect(out).toBe(
      '/__lan/asset/%2Fhome%2Fderek%2Flive%2F' + encodeURIComponent('seg000.ts'),
    );
    hls.destroy();
  });

  it('does not double-encode server-anchored names (gateway escapes . and -)', () => {
    // The served shape: rewrite_asset_hls_playlist emits NON_ALPHANUMERIC
    // escapes, so a real child reads …%2Fseg000%2Ets (and dirs %2D). The
    // name must be decoded once before re-encoding — verbatim re-encoding
    // produced %252E and every hls.js segment 404'd on the LAN while native
    // (single-escape) clients worked.
    const hls = new Hls();
    const playlist =
      'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2FMusic%2Flive%2Dmedia%2D1791251724638%2D4%2Findex.m3u8';
    anchorHlsFragments(hls, playlist);
    const out = loadFragment(
      hls,
      'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2FMusic%2Flive%2Dmedia%2D1791251724638%2D4%2Fseg000%2Ets',
    );
    expect(out).toBe(
      'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2FMusic%2Flive%2Dmedia%2D1791251724638%2D4%2Fseg000.ts',
    );
    expect(out).not.toContain('%25');
    hls.destroy();
  });
});
