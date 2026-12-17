import { test, expect } from '@playwright/test';

/**
 * The gateway's IPC bridge: every browser `invoke()` POSTs to
 * `/__lan/ipc/<command>` and the live Tauri process executes it with the same
 * handler the desktop webview uses. These tests prove the wire contract (and
 * its security boundaries) against the real app.
 */

test.describe('LAN gateway IPC', () => {
  test('POST executes a real app command and returns JSON', async ({ request }) => {
    const res = await request.post('/__lan/ipc/lan_candidates', { data: {} });
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('application/json');

    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    // EVERY candidate, not just the first: an `if (length > 0)` guard made this
    // a test of the first row only, and on a box with no LAN address it asserted
    // nothing at all while still going green.
    for (const candidate of body as unknown[]) {
      expect(candidate).toEqual(
        expect.objectContaining({ url: expect.any(String), source: expect.any(String) }),
      );
    }
  });

  test('the page shim round-trips invoke() through the gateway', async ({ page }) => {
    await page.goto('/');
    const hits: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/__lan/ipc/')) hits.push(req.url());
    });

    const result = await page.evaluate(async () =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
        }
      ).__TAURI_INTERNALS__.invoke('lan_candidates'),
    );

    expect(Array.isArray(result)).toBe(true);
    expect(hits.some((u) => u.includes('/__lan/ipc/lan_candidates'))).toBe(true);
  });

  test('IPC commands are POST-only', async ({ request }) => {
    const res = await request.get('/__lan/ipc/lan_candidates');
    expect(res.status()).toBe(405);
    expect(await res.text()).toContain('POST-only');
  });

  test('host-only commands are refused over the LAN', async ({ request }) => {
    const res = await request.post('/__lan/ipc/open_app_window', { data: { url: '/x' } });
    expect(res.status()).toBe(403);
    expect((await res.text()).toLowerCase()).toContain('not available over lan');

    // External links open on the CLIENT's browser, never on the host's.
    const external = await request.post('/__lan/ipc/open_external_url', {
      data: { url: 'https://example.com/' },
    });
    expect(external.status()).toBe(403);
    expect((await external.text()).toLowerCase()).toContain('not available over lan');

    // Plugin prefixes that act on the host machine are denied too.
    const plugin = await request.post('/__lan/ipc/plugin%3Aprocess%7Crestart', { data: {} });
    expect(plugin.status()).toBe(403);
  });

  test('the library writers cannot change anything from a LAN client', async ({ request }) => {
    // `library_organize` IS reachable — the recordings page drives it over the
    // LAN like any other app command — so its safety is the DRY RUN, not the
    // deny list: a client that forgets `dryRun` gets a report and no moves.
    const dry = await request.post('/__lan/ipc/library_organize', {
      data: { action: 'consolidate' },
    });
    expect(dry.status()).toBe(200);
    expect((await dry.json()).dryRun).toBe(true);

    // The one IRREVERSIBLE action is not: `delete_failed` deletes media, and
    // the gateway's only access control is private-IP + same-origin with no
    // per-user auth, so it stays a desktop decision.
    const wipe = await request.post('/__lan/ipc/library_organize', {
      data: { action: 'delete_failed', dryRun: true },
    });
    expect(wipe.status()).toBe(403);
    expect((await wipe.text()).toLowerCase()).toContain('desktop action');

    // The defect filer is an MCP tool only: it lives inside the
    // `--mcp-server` child, so there is no IPC command for a LAN tab to call
    // (and no way to spawn the child — the plugin:process prefix is denied).
    const defect = await request.post('/__lan/ipc/report_capture_failure', {
      data: { filePath: '/tmp/nope.mp4' },
    });
    expect(defect.status()).toBe(500);
    expect(await defect.text()).toContain('not found');
  });

  test('unknown commands and malformed bodies fail without touching the app', async ({ request }) => {
    const unknown = await request.post('/__lan/ipc/definitely_not_a_command', { data: {} });
    expect(unknown.status()).toBe(500);
    expect(await unknown.text()).toContain('not found');

    // Buffer, not a string: Playwright JSON-serializes `data` strings when
    // the content type is application/json, which would make this valid JSON.
    const bad = await request.post('/__lan/ipc/lan_candidates', {
      data: Buffer.from('{not json'),
      headers: { 'content-type': 'application/json' },
    });
    expect(bad.status()).toBe(400);
    expect(await bad.text()).toContain('invalid JSON');
  });
});
