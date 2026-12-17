import { nativeHlsConfig, pluginHttpCanFetch } from './native-hls-loader';

/**
 * Scheme routing only — the full Loader lifecycle runs against hls.js in
 * the desktop shell. The critical contract: plugin-http speaks http/https
 * ONLY, so asset:// (live tuner playlists), blob: and data: must take the
 * XHR fallback path. Routing asset:// into the plugin silently breaks OTA
 * live playback (requests fail with "URL scheme asset is not supported").
 */
describe('native-hls-loader scheme routing', () => {
  it('routes http(s) URLs through the Tauri http plugin', () => {
    expect(pluginHttpCanFetch('https://cdn.example.com/live/index.m3u8')).toBe(true);
    expect(pluginHttpCanFetch('http://example.org/seg0.ts')).toBe(true);
    expect(pluginHttpCanFetch('  HTTPS://EXAMPLE.COM/A.M3U8  ')).toBe(true);
  });

  it('routes custom-scheme URLs to the XHR fallback', () => {
    expect(pluginHttpCanFetch('asset://localhost/%2Fhome%2Fderek%2Flive%2Findex.m3u8')).toBe(false);
    expect(pluginHttpCanFetch('asset://localhost/rec.mp4')).toBe(false);
    expect(pluginHttpCanFetch('blob:https://example.com/550e8400-e29b')).toBe(false);
    expect(pluginHttpCanFetch('data:application/vnd.apple.mpegurl;base64,AAAA')).toBe(false);
    expect(pluginHttpCanFetch('')).toBe(false);
  });

  it('leaves a LAN tab on the stock loaders, so the gateway streams each request', async () => {
    // The shim fakes __TAURI_INTERNALS__ (so isNativeShell() is true), but its
    // plugin fetches travel one IPC round trip per ~4 KB chunk — 77 s for one
    // 6.7 MB segment. The shim rewrites a cross-origin XHR/fetch into
    // /__lan/proxy?url=…, where the gateway streams the whole body in ONE
    // response, so an empty config is the FAST path here.
    (window as any).__TAURI_INTERNALS__ = {};
    (window as any).__LAN_GATEWAY__ = true;
    try {
      const cfg = await nativeHlsConfig();
      expect(cfg).toEqual({});
    } finally {
      delete (window as any).__TAURI_INTERNALS__;
      delete (window as any).__LAN_GATEWAY__;
    }
  });

  it('routes the WebView2 asset twin to the XHR fallback too', () => {
    // Windows has no asset:// scheme: the Rust commands hand back the same
    // playlist as http://asset.localhost/… — http only in TEXT. The plugin's
    // Rust client would DNS-resolve that fake host while the webview's own
    // handler serves the file (bench: plugin fetch fails, webview XHR 200).
    expect(pluginHttpCanFetch('http://asset.localhost/C%3A%5Clive%5Clive.m3u8')).toBe(false);
    expect(pluginHttpCanFetch('http://asset.localhost/rec.mp4?cb=1')).toBe(false);
    // A real host that merely starts the same way still rides the plugin.
    expect(pluginHttpCanFetch('http://asset.example.com/live.m3u8')).toBe(true);
  });
});
