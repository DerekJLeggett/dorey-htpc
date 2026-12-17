import { describe, expect, it } from 'vitest';
import Hls, {
  type HlsConfig,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type PlaylistLoaderContext,
} from 'hls.js';
import { bustPlaylistCache } from './hls-playlist-cache.util';

/**
 * Records the URL it was called with, then reports success. The busted
 * loader mutates context.url before delegating, so the recorded url is
 * exactly what the transport layer would fetch.
 */
class FakeBaseLoader implements Loader<PlaylistLoaderContext> {
  static lastUrl = '';
  context: PlaylistLoaderContext | null = null;
  stats = stats();
  load(
    context: PlaylistLoaderContext,
    _config: LoaderConfiguration,
    callbacks: LoaderCallbacks<PlaylistLoaderContext>,
  ): void {
    FakeBaseLoader.lastUrl = context.url;
    callbacks.onSuccess({ url: context.url, data: '' }, stats(), context, null);
  }
  abort(): void { /* no-op */ }
  destroy(): void { /* no-op */ }
}

function stats() {
  const now = 0;
  return {
    aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
    loading: { start: now, first: now, end: now },
    parsing: { start: now, end: now },
    buffering: { start: now, first: now, end: now },
  };
}

const LOAD_CONFIG = {
  maxRetry: 0, timeout: 0, retryDelay: 0, maxRetryDelay: 0,
} as unknown as LoaderConfiguration;

const CALLBACKS: LoaderCallbacks<PlaylistLoaderContext> = {
  onSuccess: () => { /* no-op */ },
  onError: () => { /* no-op */ },
  onProgress: () => { /* no-op */ },
  onTimeout: () => { /* no-op */ },
};

function makeContext(type: string, url: string): PlaylistLoaderContext {
  return { type, url, responseType: 'text' } as unknown as PlaylistLoaderContext;
}

/** Install the buster over FakeBaseLoader and return a driver around the installed loader. */
function install(
  opts?: Parameters<typeof bustPlaylistCache>[2],
): { busted: Loader<PlaylistLoaderContext>; hls: Hls } {
  const hls = { config: {} as HlsConfig } as unknown as Hls;
  bustPlaylistCache(hls, FakeBaseLoader, opts);
  const Busted = hls.config.pLoader as unknown as new (
    config: HlsConfig,
  ) => Loader<PlaylistLoaderContext>;
  return { busted: new Busted({} as HlsConfig), hls };
}

describe('bustPlaylistCache', () => {
  it('appends a cache-buster to manifest and level (playlist) reloads', () => {
    const { busted } = install();
    for (const type of ['manifest', 'level'] as const) {
      busted.load(makeContext(type, 'asset://localhost/live.m3u8'), LOAD_CONFIG, CALLBACKS);
      expect(FakeBaseLoader.lastUrl).toMatch(/^asset:\/\/localhost\/live\.m3u8\?cb=\d+$/);
    }
  });

  it('keeps existing query params when busting', () => {
    const { busted } = install();
    busted.load(
      makeContext('level', 'asset://localhost/live.m3u8?x=1'),
      LOAD_CONFIG,
      CALLBACKS,
    );
    expect(FakeBaseLoader.lastUrl).toMatch(/^asset:\/\/localhost\/live\.m3u8\?x=1&cb=\d+$/);
  });

  it('leaves fragment and init-segment loads untouched', () => {
    const { busted } = install();
    busted.load(makeContext('fragment', 'asset://localhost/seg001.ts'), LOAD_CONFIG, CALLBACKS);
    expect(FakeBaseLoader.lastUrl).toBe('asset://localhost/seg001.ts');
  });

  it('scopes busting to custom schemes when assetSchemesOnly is set', () => {
    const { busted } = install({ assetSchemesOnly: true });
    busted.load(
      makeContext('level', 'https://cdn.example/dvr/index.m3u8'),
      LOAD_CONFIG,
      CALLBACKS,
    );
    expect(FakeBaseLoader.lastUrl).toBe('https://cdn.example/dvr/index.m3u8');

    busted.load(makeContext('level', 'asset://localhost/live.m3u8'), LOAD_CONFIG, CALLBACKS);
    expect(FakeBaseLoader.lastUrl).toMatch(/\?cb=\d+$/);
  });

  it('scopes busting to the asset protocol in either platform shape', () => {
    const { busted } = install({ assetSchemesOnly: true });
    // Windows/WebView2 twin: http in text, but served by the webview's asset
    // handler — it needs the same busting as asset:// (the Rust commands
    // build this shape on Windows).
    busted.load(
      makeContext('level', 'http://asset.localhost/C%3A%5Clive%5Clive.m3u8'),
      LOAD_CONFIG,
      CALLBACKS,
    );
    expect(FakeBaseLoader.lastUrl).toMatch(/^http:\/\/asset\.localhost\/C%3A%5Clive%5Clive\.m3u8\?cb=\d+$/);

    // Real http playlists — the LAN gateway's asset route and a CDN — keep
    // their real cache headers and any signed query untouched.
    for (const url of [
      'http://media-box:8780/__lan/asset/%2Fhome%2Fderek%2Flive.m3u8',
      'https://cdn.example/dvr/index.m3u8?sig=abc',
    ]) {
      busted.load(makeContext('level', url), LOAD_CONFIG, CALLBACKS);
      expect(FakeBaseLoader.lastUrl).toBe(url);
    }
  });

  it('busts every scheme by default (the radio behavior)', () => {
    const { busted } = install();
    busted.load(makeContext('level', 'https://cdn.example/live.m3u8'), LOAD_CONFIG, CALLBACKS);
    expect(FakeBaseLoader.lastUrl).toMatch(/\?cb=\d+$/);
  });

  it('with no explicit base loader, extends the loader the instance was configured with', () => {
    const hls = { config: { loader: FakeBaseLoader } as unknown as HlsConfig } as unknown as Hls;
    bustPlaylistCache(hls);
    expect(Object.getPrototypeOf(hls.config.pLoader as object)).toBe(FakeBaseLoader);
  });

  it('with no configuration at all, extends hls.js stock loader', () => {
    const hls = { config: {} as HlsConfig } as unknown as Hls;
    bustPlaylistCache(hls);
    expect(Object.getPrototypeOf(hls.config.pLoader as object)).toBe(Hls.DefaultConfig.loader);
  });
});
