import { expect, test } from '@playwright/test';

/**
 * The satellite layer, and the hybrid over it, on the running app.
 *
 * Keyless and read-only: the imagery is Esri's public tile service, so this
 * needs no account and presses nothing that writes. What it pins is the pair
 * of things no static check can see — that the layer really ASKS for
 * photographs (a layer whose tiles all fail leaves the button honest and the
 * map wrong), and that the reference overlay is asked for at the URL that
 * ANSWERS. `services/Reference/` is part of that path: the same service at the
 * root 404s every tile while the photograph under it loads, which drew a
 * "hybrid" with no names on it and looked like an opacity problem.
 *
 * The URL has to be DECODED before it is read. A page served by this box's
 * gateway does not fetch a third-party tile directly: it goes through the
 * shell's streaming proxy, `/__lan/proxy?url=<percent-encoded address>` (the
 * same path every remote artwork load takes), so the raw string holds
 * `%2Fservices%2FReference%2F` and a substring test on it is false for a tile
 * that is perfectly correct. Measured on the dev app 2026-12-03: 12 label
 * tiles, all 200, all of them that shape.
 *
 * "Asks for no more tiles" is counted on REQUESTS, never on responses, and the
 * baseline is taken only once the requests have SETTLED. A first version
 * snapshotted the response count the instant after the off press while the
 * layer it was turning off still had tiles in flight, so a perfectly correct
 * toggle read as 13 tiles becoming 24 (0.2.890's own gate, 2026-12-03) — the
 * snapshot described a load in progress, not what the map asked for next.
 */
const pathOf = (url: string): string => {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
};
test('draws Esri imagery, the hybrid labels over it, and drops both when off', async ({
  page,
}) => {
  const imagery: string[] = [];
  const labels: string[] = [];
  const refused: string[] = [];
  // Every tile the map ASKS for, which is the claim the last assertion makes.
  const asked: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('arcgisonline.com')) asked.push(req.url());
  });
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('arcgisonline.com')) return;
    if (!res.ok()) refused.push(`${res.status()} ${url}`);
    if (url.includes('World_Imagery')) imagery.push(url);
    if (url.includes('World_Boundaries_and_Places')) labels.push(url);
  });

  /** The request count once the map has stopped asking (1.5 s with nothing new). */
  const settled = async (): Promise<number> => {
    let last = -1;
    let same = 0;
    for (let i = 0; i < 60; i++) {
      const now = asked.length;
      same = now === last ? same + 1 : 0;
      last = now;
      if (same >= 3) return now;
      await page.waitForTimeout(500);
    }
    return last;
  };

  await page.goto('/world', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();

  // ON by default, and it has to reach the tile service.
  await expect(page.locator('#world-satellite')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => imagery.length, { timeout: 30_000 }).toBeGreaterThan(0);

  // The hybrid: Esri's boundaries and places, from the folder that serves them.
  await page.locator('#world-satellite-labels').click();
  await expect(page.locator('#world-satellite-labels')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => labels.length, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(
    labels.every((url) =>
      pathOf(url).includes('/services/Reference/World_Boundaries_and_Places/'),
    ),
  ).toBe(true);

  // Off: both switches say so, the labels control is disabled (labels over
  // nothing are boundaries on a basemap that already draws them), and the map
  // asks for no more tiles.
  const before = await settled();
  await page.locator('#world-satellite').click();
  await expect(page.locator('#world-satellite')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#world-satellite-labels')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#world-satellite-labels')).toBeDisabled();
  await page.waitForTimeout(2_000);
  expect(asked.length).toBe(before);

  expect(refused).toEqual([]);

  // Remembered per profile: a reload opens in the state the press left, and a
  // press back to ON is remembered the same way. The box is left ON, which is
  // what a first visit gets.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();
  await expect(page.locator('#world-satellite')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#world-satellite-labels')).toBeDisabled();
  await page.locator('#world-satellite').click();
  await expect(page.locator('#world-satellite')).toHaveAttribute('aria-pressed', 'true');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();
  await expect(page.locator('#world-satellite')).toHaveAttribute('aria-pressed', 'true');
});
