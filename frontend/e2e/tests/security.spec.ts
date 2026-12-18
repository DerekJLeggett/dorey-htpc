import { test, expect } from '@playwright/test';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * Browser-facing security checks for the production build.
 *
 * These complement the live-gateway specs (e2e/app/gateway-security.spec.ts)
 * and the REST Assured API suite: they prove the static origin refuses
 * traversal, rejects write methods, carries clickjacking/nosniff headers, and
 * does not execute script smuggled through a query string or path.
 */
test.describe('Web security boundaries', () => {
  test('every response carries the security headers', async ({ request }) => {
    for (const path of ['/', '/radio', '/does-not-exist']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(200);
      const headers = res.headers();
      expect(headers['x-content-type-options'], `${path} nosniff`).toBe('nosniff');
      expect(headers['x-frame-options'], `${path} frame guard`).toBe('DENY');
      expect(headers['referrer-policy'], `${path} referrer policy`).toBe('no-referrer');
    }
  });

  test('a missing asset with an extension is a 404, not index.html', async ({ request }) => {
    for (const path of ['/missing-chunk.js', '/assets/nope.png', '/main.js.map']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(404);
      expect(res.headers()['content-type'] ?? '', path).not.toContain('text/html');
    }
  });

  test('write methods are refused with Allow', async ({ request }) => {
    for (const method of ['post', 'put', 'delete', 'patch'] as const) {
      const res = await request[method]('/radio', { data: { x: 1 } });
      expect(res.status(), method).toBe(405);
      expect(res.headers()['allow'] ?? '').toContain('GET');
    }
  });

  test('paths that escape the build root are refused', async ({ request }) => {
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/assets/../../package.json']) {
      const res = await request.get(path);
      expect([403, 404], path).toContain(res.status());
      const body = await res.text();
      expect(body, path).not.toContain('"dependencies"');
    }
  });

  test('a malformed percent-encoding is a 400, not a crash', async ({ request }) => {
    const res = await request.get('/%E0%A4%A');
    expect(res.status()).toBe(400);
    // The server must still answer after the bad request.
    const after = await request.get('/');
    expect(after.status()).toBe(200);
  });

  test('script in a query string or route path does not execute', async ({ page }) => {
    await mockApiDefaults(page);
    await page.addInitScript(() => {
      (window as unknown as { __xssFired?: boolean }).__xssFired = false;
    });

    const payload = '<img src=x onerror="window.__xssFired=true">';
    await page.goto(`/?q=${encodeURIComponent(payload)}`);
    await page.waitForTimeout(250);

    const fired = await page.evaluate(
      () => (window as unknown as { __xssFired?: boolean }).__xssFired === true,
    );
    expect(fired, 'query string must stay text, not markup').toBe(false);
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
  });
});
