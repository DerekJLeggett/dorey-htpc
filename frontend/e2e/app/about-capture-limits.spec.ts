import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * About → Connection & Storage → the two limits that are not the CPU.
 *
 * They sit under the concurrent-stream limit on purpose, and they answer
 * different questions:
 *
 *  - **Per provider** — how many internet channels one streaming address is
 *    asked for at once. The total limit prices this machine; this one prices
 *    what a provider will serve, and its absence was measured (three Pluto
 *    airings captured 410 s of 1 680, 1 094 of 1 500 and 2 283 of 3 240).
 *  - **Rewind window** — minutes of internet radio kept on disk so a listen
 *    can be paused. Disk as well as time, so it belongs to the box.
 *
 * Both are read-only checks: the values belong to whoever owns the machine, so
 * the spec compares the controls with the shell's own `*_get` and presses
 * nothing that writes.
 */

interface Setting {
  effective: number;
  chosen: number | null;
  default: number;
  envSet: boolean;
}

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

async function openCaptureSettings(page: Page): Promise<void> {
  await page.goto('/about?tab=connection');
  await expect(page.locator('#capture-cap')).toBeVisible();
}

test.describe('About → capture limits and the radio buffer', () => {
  test('the provider limit and the rewind window read what the shell enforces', async ({
    page,
    request,
  }) => {
    const host = await ipc<Setting>(request, 'iptv_host_cap');
    const buffer = await ipc<Setting>(request, 'radio_buffer');

    // The shell answers a number for both, and the shipped default is 2 per
    // provider: the row must not invent a bound a box was never given.
    expect(typeof host.effective).toBe('number');
    expect(host.default).toBe(2);
    expect(typeof buffer.effective).toBe('number');
    expect(buffer.effective).toBeGreaterThan(0);

    await openCaptureSettings(page);
    const hostRow = page.locator('#host-cap');
    await expect(hostRow).toBeVisible();
    await expect(hostRow).toHaveValue(String(host.chosen ?? host.effective));
    // The sentence names the bound in force and what it is NOT.
    const hostHint = page
      .locator('.url-editor-row', { hasText: 'Concurrent recordings per provider' })
      .locator('.default-hint');
    await expect(hostHint).toContainText(
      host.effective === 0 ? 'no limit' : `Running now: ${host.effective}`,
    );
    await expect(hostHint).toContainText('0 removes the bound');

    const bufferRow = page.locator('#radio-rewind');
    await expect(bufferRow).toBeVisible();
    await expect(bufferRow).toHaveValue(String(buffer.chosen ?? buffer.effective));
    const values = await bufferRow
      .locator('option')
      .evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));
    for (const preset of ['15', '30', '60', '120']) {
      expect(values, `the presets include ${preset} minutes`).toContain(preset);
    }
    // An odd stored window keeps a row of its own, or the select would render
    // blank while the shell keeps the buffer it was told to keep.
    if (buffer.chosen !== null && !values.includes(String(buffer.chosen))) {
      expect(values).toContain(String(buffer.chosen));
    }
    const bufferHint = page
      .locator('.url-editor-row', { hasText: 'Internet radio rewind window' })
      .locator('.default-hint');
    await expect(bufferHint).toContainText(`Running now: ${buffer.effective} minutes`);
    await expect(bufferHint).toContainText(`default ${buffer.default}`);
  });
});
