import { test, expect } from '@playwright/test';

/**
 * Access boundaries of the live LAN gateway: cross-origin refusal (blocks
 * DNS-rebinding pages), peer checks, and the asset-scope guard shared with
 * the desktop `asset://` protocol.
 */

test.describe('LAN gateway access boundaries', () => {
  test('refuses cross-origin requests', async ({ request }) => {
    const res = await request.get('/', { headers: { origin: 'http://evil.example' } });
    expect(res.status()).toBe(403);
    expect(await res.text()).toContain('cross-origin');
  });

  test('serves same-origin requests', async ({ request, baseURL }) => {
    // The origin follows the configured gateway (THEDOREY_APP_URL), never a
    // hardcoded 127.0.0.1:8780 — against a real LAN host the fixed header made
    // this look like a cross-origin probe and 403'd, reading as a gateway bug.
    const origin = new URL(baseURL ?? 'http://127.0.0.1:8780').origin;
    const res = await request.get('/', { headers: { origin } });
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('text/html');
  });

  test('asset requests only serve absolute in-scope paths', async ({ request }) => {
    const relative = await request.get('/__lan/asset/notabsolute');
    expect(relative.status()).toBe(403);
    expect(await relative.text()).toContain('asset scope');

    const traversal = await request.get(`/__lan/asset/${encodeURIComponent('../secret.txt')}`);
    expect(traversal.status()).toBe(403);
    expect(await traversal.text()).toContain('asset scope');
  });
});
