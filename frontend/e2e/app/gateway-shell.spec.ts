import { test, expect } from '@playwright/test';

/**
 * HTTP contract of the desktop app's LAN gateway (src-tauri/src/lan_server.rs)
 * as a browser would see it: embedded UI, shim injection, MIME handling and
 * SPA deep links. Runs against the live app — see playwright.app.config.ts.
 */

const SHIM_TAG = '<script src="/__lan/shim.js"></script>';

test.describe('LAN gateway shell', () => {
  test('serves the app shell with the IPC shim injected exactly once', async ({ request }) => {
    const res = await request.get('/');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('text/html');

    const html = await res.text();
    expect(html.match(/<script src="\/__lan\/shim\.js"><\/script>/g)).toHaveLength(1);
    // The shim must land in <head>, before the Angular bootstrap scripts.
    expect(html.indexOf(SHIM_TAG)).toBeGreaterThan(-1);
    expect(html.indexOf(SHIM_TAG)).toBeLessThan(html.indexOf('</head>'));
    expect(html).toContain('<base href="/">');
  });

  test('SPA deep links fall back to the shell (with the shim)', async ({ request }) => {
    for (const route of ['/about', '/recordings', '/does-not-exist']) {
      const res = await request.get(route);
      expect(res.status(), route).toBe(200);
      expect(res.headers()['content-type'], route).toContain('text/html');
      expect(await res.text(), route).toContain(SHIM_TAG);
    }
  });

  test('non-HTML assets are served verbatim with real MIME types', async ({ request }) => {
    const manifest = await request.get('/manifest.webmanifest');
    expect(manifest.status()).toBe(200);
    expect(manifest.headers()['content-type']).toContain('application/manifest+json');
    const manifestBody = await manifest.text();
    expect(() => JSON.parse(manifestBody)).not.toThrow();
    expect(manifestBody).not.toContain('__lan/shim.js');

    // Use the JS bundle the shell actually references: the desktop build
    // (`tauri` angular configuration, used by tauri.desktop.conf.json) turns
    // the service worker OFF, so /ngsw-worker.js is not part of this artifact
    // and the gateway correctly answers it with the SPA fallback.
    const shell = await (await request.get('/')).text();
    const bundlePath = shell.match(/<script src="([^"]*main[^"]*\.js)"/)?.[1];
    expect(bundlePath, 'shell references a main bundle').toBeTruthy();
    const bundle = await request.get(bundlePath!);
    expect(bundle.status()).toBe(200);
    expect(bundle.headers()['content-type']).toContain('javascript');
    expect(await bundle.text()).not.toContain(SHIM_TAG);

    const shim = await request.get('/__lan/shim.js');
    expect(shim.status()).toBe(200);
    expect(shim.headers()['content-type']).toContain('javascript');
    expect(shim.headers()['cache-control']).toContain('no-store');
    expect(await shim.text()).toContain('__TAURI_INTERNALS__');
  });

  test('the loaded page exposes the shim and marks itself a LAN client', async ({ page }) => {
    // `domcontentloaded`, not `load`: the shim is a `<head>` script and the probe
    // reads two globals, so a late image or bundle request must not be able to
    // spend the 60 s test timeout (bench 2026-12-13, the full parity run).
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('script[src="/__lan/shim.js"]')).toHaveCount(1);

    const probe = await page.evaluate(() => ({
      lan: (window as unknown as { __LAN_GATEWAY__?: boolean }).__LAN_GATEWAY__ === true,
      invoke: typeof (
        window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }
      ).__TAURI_INTERNALS__?.invoke,
    }));
    expect(probe.lan).toBe(true);
    expect(probe.invoke).toBe('function');
  });
});
