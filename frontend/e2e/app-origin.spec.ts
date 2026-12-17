import { test, expect } from '@playwright/test';

/**
 * The PWA as it is actually served: under `/app/` on the same origin as the
 * drive, not at the root of a host of its own.
 *
 * `playwright.origin.config.ts` serves the production build with
 * `--base-href /app/` through `e2e/serve-dist.mjs`, so this file is the only
 * place a wrong base, a worker at the wrong scope, or a deep link that 404s can
 * be seen before a deploy. Build first: `npx ng build --base-href /app/`.
 */
test.describe('the PWA under /app', () => {
  // The worker registers when the app is stable, which is seconds after load,
  // and a cold CI runner is slow.
  test.beforeEach(() => test.setTimeout(90_000));

  test('serves the page with a /app base and boots the app', async ({ page }) => {
    await page.goto('/app/');

    await expect
      .poll(() => page.evaluate(() => document.baseURI), { timeout: 30_000 })
      .toContain('/app/');
    expect(await page.evaluate(() => document.querySelector('app-root')?.children.length ?? 0)).toBeGreaterThan(0);
  });

  test('links a manifest this server can answer, scoped to /app/', async ({ page }) => {
    await page.goto('/app/');
    const manifest = await page.evaluate(async () => {
      const link = document.querySelector<HTMLLinkElement>('link[rel=manifest]');
      if (!link) return null;
      const response = await fetch(link.href);
      const body = response.ok ? await response.json() : null;
      // `scope` and `start_url` are relative in the manifest, so they must be
      // resolved against the manifest's own URL — the same file served at `/`
      // then scopes the whole site, which is the bug this gate exists for.
      const resolve = (value: string | undefined) => (value ? new URL(value, link.href).href : null);
      // Icons are fetched here, not just collected: a relative `src` resolves
      // against the manifest, and the manifest that ships at `/` resolves them
      // to `/icons/...` — a 404 whose only symptom is a blank install tile.
      const icons = await Promise.all(
        (Array.isArray(body?.icons) ? body.icons : [])
          .filter((icon: { src?: string }) => Boolean(icon?.src))
          .map(async (icon: { src: string }) => {
            const url = new URL(icon.src, link.href).href;
            const iconResponse = await fetch(url);
            return {
              url,
              status: iconResponse.status,
              type: iconResponse.headers.get('content-type') ?? '',
            };
          }),
      );
      return {
        status: response.status,
        type: response.headers.get('content-type') ?? '',
        url: link.href,
        scope: resolve(body?.scope),
        startUrl: resolve(body?.start_url),
        icons,
      };
    });

    expect(manifest, 'the page must declare a manifest').not.toBeNull();
    expect(manifest!.url).toContain('/app/');
    expect(manifest!.status).toBe(200);
    expect(manifest!.type).toMatch(/manifest\+json|application\/json/);
    // A root scope would let the PWA capture the drive's own URLs.
    expect(manifest!.scope, 'a manifest must declare a scope').not.toBeNull();
    expect(new URL(manifest!.scope!).pathname).toBe('/app/');
    expect(manifest!.startUrl, 'a manifest must declare a start_url').not.toBeNull();
    expect(new URL(manifest!.startUrl!).pathname).toBe('/app/');
    // The start URL must live inside the scope or the install opens outside it.
    expect(manifest!.startUrl!.startsWith(manifest!.scope!)).toBe(true);

    // Every icon the manifest names must be answered by this server, under the
    // prefix — the install prompt and the home-screen tile read these, and a
    // broken one is invisible everywhere else.
    expect(manifest!.icons.length, 'a manifest must declare icons').toBeGreaterThan(0);
    for (const icon of manifest!.icons) {
      expect(new URL(icon.url).pathname.startsWith('/app/'), `${icon.url} must resolve under /app/`).toBe(true);
      expect(icon.status, `${icon.url} must be served`).toBe(200);
      expect(icon.type, `${icon.url} must be served as an image`).toMatch(/^image\//);
    }
  });

  test('serves the worker itself at /app/, as JavaScript', async ({ request }) => {
    const response = await request.get('/app/ngsw-worker.js');

    expect(response.status()).toBe(200);
    // A browser refuses to register a worker served as text/plain, so the type
    // is the difference between caching and silently not caching.
    expect(response.headers()['content-type'] ?? '').toMatch(/javascript/);
  });

  test('registers the service worker at the /app scope', async ({ page }) => {
    await page.goto('/app/');

    const scope = await page.evaluate(() => navigator.serviceWorker.ready.then((registration) => registration.scope));
    // Derived from the page so the gate also holds against the deployed origin
    // (`ORIGIN_BASE=https://thedorey.com`), where the port is not 4210.
    expect(scope).toBe(`${new URL(page.url()).origin}/app/`);

    const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
    expect(controlled, 'the worker must control the page it served').toBe(true);

    const caches = await page.evaluate(() => window.caches.keys());
    expect(caches.some((name) => name.startsWith('ngsw:/app/')), `cache names: ${caches.join(', ')}`).toBe(true);
  });

  test('a deep link under /app resolves to the app, not a 404', async ({ page }) => {
    const response = await page.goto('/app/drive');

    expect(response?.status()).toBe(200);
    expect(await page.evaluate(() => location.pathname)).toBe('/app/drive');
    expect(await page.evaluate(() => document.querySelector('app-root')?.children.length ?? 0)).toBeGreaterThan(0);
  });
});
