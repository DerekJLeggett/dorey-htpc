import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../fixtures/test';

/**
 * Hermetic check of the LAN web gateway's browser shim (src-tauri/src/
 * lan_shim.js — the exact JS the :8780 web interface injects into every
 * page). In a real chromium it must rewrite webview-only media URLs —
 * `asset://localhost/<encoded path>` and its Windows twin
 * `http(s)://asset.localhost/...` — into same-origin /__lan/asset/ requests,
 * which lan_server.rs answers with the same asset-scope + Range semantics as
 * the asset protocol. Without the rewrite a LAN browser cannot fetch the
 * scheme at all (chromium refuses non-http(s) fetch/XHR/media requests), so
 * tuner/OTA playback dies on the web interface.
 *
 * No app or hardware needed: every request is fulfilled via route
 * interception; only the real browser URL plumbing is under test.
 */

/**
 * The shim lives outside the e2e dir (it is embedded into the Rust binary via
 * include_str!) — read the exact bytes the packaged app serves.
 */
function loadShimSource(): string {
  for (const rel of ['src-tauri/src/lan_shim.js', '../src-tauri/src/lan_shim.js']) {
    try {
      return fs.readFileSync(path.resolve(process.cwd(), rel), 'utf-8');
    } catch { /* try next candidate */ }
  }
  throw new Error(`lan_shim.js not found relative to cwd ${process.cwd()}`);
}

const SHIM = loadShimSource();

const LIVE_PLAYLIST = '/home/user/.local/share/thedorey/live/f31/index.m3u8';
const M3U8_BODY = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-ENDLIST\n';
const enc = (p: string) => encodeURIComponent(p);
const assetUrl = (path: string, tail = '') =>
  `asset://localhost/${enc(path)}${tail}`;
const rewrittenUrl = (path: string, tail = '') =>
  `/__lan/asset/${enc(path)}${tail}`;

test.describe('LAN gateway shim URL rewrite', () => {
  test.beforeEach(async ({ page }) => {
    // Serve the shim under the same path lan_server.rs exposes, plus a
    // minimal host page that loads it (the dev server is never reached —
    // interception fulfills before the network).
    await page.route(/\/__lan\/shim\.js$/, (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript', body: SHIM }));
    await page.route(/\/lan-shim-e2e$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><head><script src="/__lan/shim.js"></script></head><body>lan-shim-e2e</body></html>',
      }));
    await page.goto('/lan-shim-e2e');
    // Precondition: the shim installed the internals the Angular app needs.
    await expect
      .poll(() => page.evaluate(() => !!(window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__']))
      .toBe(true);
  });

  test('redirects fetch() of asset:// playlist URLs to /__lan/asset/', async ({ page }) => {
    const hits: string[] = [];
    await page.route(/\/__lan\/asset\//, async (route) => {
      hits.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: M3U8_BODY });
    });
    const res = await page.evaluate(async (u) => {
      const r = await fetch(u);
      return r.text();
    }, assetUrl(LIVE_PLAYLIST, '?cb=9'));
    expect(res).toBe(M3U8_BODY);
    // Without the rewrite this fetch throws (asset: is not fetchable), so a
    // hit recorded at the gateway path with the cache-buster intact proves
    // the redirect happened inside the real browser.
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain(`http://localhost:4200${rewrittenUrl(LIVE_PLAYLIST)}?cb=9`);
  });

  test('redirects the hls.js XHR loader path (custom-scheme fallback)', async ({ page }) => {
    const hits: string[] = [];
    await page.route(/\/__lan\/asset\//, async (route) => {
      hits.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: M3U8_BODY });
    });
    const res = await page.evaluate(
      (u) =>
        new Promise<{ status: number; text: string; err?: string }>((resolve) => {
          const xhr = new XMLHttpRequest();
          xhr.open('GET', u, true);
          xhr.onloadend = () => resolve({ status: xhr.status, text: String(xhr.responseText) });
          xhr.onerror = () => resolve({ status: 0, text: '', err: 'network error' });
          xhr.send();
        }),
      assetUrl(LIVE_PLAYLIST),
    );
    expect(res.err).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.text).toBe(M3U8_BODY);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain(rewrittenUrl(LIVE_PLAYLIST));
  });

  test('rewrites the Windows twin to /__lan/asset and remote http(s) to /__lan/proxy', async ({ page }) => {
    const assetHits: string[] = [];
    const proxyHits: string[] = [];
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    await page.route(/\/__lan\/asset\//, async (route) => {
      assetHits.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: M3U8_BODY });
    });
    // The gateway's streaming proxy: every cross-origin http(s) fetch is
    // rewritten here, so 3rd parties see the Tauri host, never the LAN
    // browser (IPTV stations, radio streams, podcast audio).
    await page.route(/\/__lan\/proxy\?url=/, async (route) => {
      proxyHits.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: M3U8_BODY });
    });

    const twin = await page.evaluate(async (u) => (await fetch(u)).text(),
      `http://asset.localhost/${enc(LIVE_PLAYLIST)}`);
    expect(twin).toBe(M3U8_BODY);
    expect(assetHits.some((u) => u.includes(rewrittenUrl(LIVE_PLAYLIST)))).toBe(true);

    await page.evaluate(async (u) => (await fetch(u)).text(),
      'https://streams.example/remote/index.m3u8');
    expect(proxyHits).toHaveLength(1);
    expect(proxyHits[0]).toContain(
      '/__lan/proxy?url=' + encodeURIComponent('https://streams.example/remote/index.m3u8'));
    // Never a direct 3rd-party request out of the page.
    expect(requests.some((u) => u.startsWith('https://streams.example'))).toBe(false);
    expect(assetHits).toHaveLength(1); // no /__lan/asset hit for the remote URL
  });

  test('keeps a Windows drive path absolute (no fake leading slash)', async ({ page }) => {
    // A Windows shell mints http://asset.localhost/C%3A%5CUsers%5C…; decoding
    // gives "C:\Users\…", which is already absolute. The shim used to
    // prefix '/' (making "/C:\…"), and lan_server's asset-scope check
    // answered 403 — no tuner/OTA/radio-ts playlist played on a Windows
    // host's LAN page, so the radio equalizer (mounted only once the TS
    // buffer joins) never appeared.
    const hits: string[] = [];
    await page.route(/\/__lan\/asset\//, async (route) => {
      hits.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        body: M3U8_BODY,
      });
    });
    const winPath = 'C:\\Users\\user\\Music\\thedorey-recordings\\radio-ts-1\\live.m3u8';
    const body = await page.evaluate(async (u) => (await fetch(u)).text(),
      `http://asset.localhost/${enc(winPath)}?cb=1`);
    expect(body).toBe(M3U8_BODY);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain(`http://localhost:4200/__lan/asset/${enc(winPath)}?cb=1`);
    expect(hits[0]).not.toContain(`/__lan/asset/${enc('/' + winPath)}`);
  });

  test('rewrites media element src assignment (video/audio + source)', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    await page.route(/\/__lan\/asset\//, (route) =>
      route.fulfill({ status: 200, contentType: 'video/mp4', body: '' }));

    await page.evaluate((u) => {
      const v = document.createElement('video');
      v.setAttribute('data-e2e', 'lan-video');
      v.src = u;
      v.load();
      document.body.appendChild(v);
    }, assetUrl(LIVE_PLAYLIST));

    // The setter rewrote before assignment, so the DOM stores the gateway URL…
    const attr = await page.evaluate(
      () => document.querySelector('video')?.getAttribute('src') ?? '',
    );
    expect(attr).toBe(rewrittenUrl(LIVE_PLAYLIST));
    // …and chromium's media stack actually requests it from the gateway
    // (it never sees the asset: scheme, which it could not fetch anyway).
    await expect
      .poll(() => requests.some((u) => u.includes('/__lan/asset/')))
      .toBe(true);
    expect(requests.some((u) => u.startsWith('asset://'))).toBe(false);
  });
});
