import { test, expect } from '@playwright/test';

/**
 * Desktop parity from a real browser: the gateway-backed page is a LAN
 * client, but every desktop-gated panel still renders with live host data
 * (Ollama probe, tuner tools, MCP server config, recording directory) because
 * `invoke()` executes in the running app. No API mocking here on purpose.
 */

type Internals = {
  invoke: (cmd: string, args?: unknown) => Promise<unknown>;
};

test.describe('Desktop parity over the LAN', () => {
  test('About → Connection & Storage renders live host-backed panels', async ({ page }) => {
    // domcontentloaded: this reads panel text, not subresources, and waiting
    // for `load` spent the whole 60 s timeout on a loaded box.
    await page.goto('/about', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('app-root')).toBeVisible();

    const connection = page.getByRole('tab', { name: 'Connection & Storage' });
    await expect(connection).toBeVisible();
    await connection.click();

    // MCP panel: needs mcp_servers_load to succeed over the gateway. A
    // storage error or an endless "Reading MCP config…" would leave it here.
    const mcp = page.locator('.mcp-tools');
    await expect(mcp).toBeVisible();
    await expect(page.getByRole('heading', { name: 'MCP tools' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add MCP server' })).toBeVisible();
    await expect(page.getByText('Reading MCP config…')).toHaveCount(0);
    await expect(mcp.locator('.storage-error')).toHaveCount(0);

    // Ollama status is filled by the host probe, not a hardcoded browser value.
    const ollamaLine = page.locator('.status-line', { hasText: 'Local AI (Ollama)' });
    await expect(ollamaLine).toBeVisible();
    await expect(ollamaLine.locator('.status-pill')).not.toHaveText('Checking…');
  });

  test("the home page names the box's sound and display route", async ({ page }) => {
    await page.goto('/');
    // `av_status` is a shell read (two pactl calls + sysfs, no video probe):
    // the chip is what tells a kiosk viewer that the sound went to the TV.
    const chip = page.locator('.output-chip');
    await expect(chip).toBeVisible({ timeout: 20_000 });
    await expect(chip).toContainText(/sound/i);
    await expect(chip).toContainText(/display|HDMI|DP-|1920|1280|3840/i);
  });

  test('host-backed commands answer from the page shim', async ({ page }) => {
    // `domcontentloaded`, not `load`: this test reads `__TAURI_INTERNALS__` and
    // one invoke, and nothing it asserts depends on a late resource. Waiting
    // for `load` spent the whole 60 s test timeout on a loaded box (bench
    // 2026-12-13, twice, while the same navigation painted in seconds).
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const probe = await page.evaluate(async () => {
      const internals = (
        window as unknown as { __TAURI_INTERNALS__: Internals }
      ).__TAURI_INTERNALS__;
      const dir = (await internals.invoke('recording_dir')) as {
        path?: string;
        isDefault?: boolean;
      };
      return {
        lan: (window as unknown as { __LAN_GATEWAY__?: boolean }).__LAN_GATEWAY__ === true,
        path: dir?.path,
        isDefault: dir?.isDefault,
      };
    });

    expect(probe.lan).toBe(true);
    expect(typeof probe.path).toBe('string');
    expect(probe.path?.length).toBeGreaterThan(0);
    expect(typeof probe.isDefault).toBe('boolean');
  });
});
