import { test, expect } from '@playwright/test';

/**
 * Entering a drive without building a route first.
 *
 * The page used to open on a preset and make every visitor press "Drive here",
 * so a reload was a rebuild. It is now a shortcut a fresh browser context can
 * exercise: the last corner is a small localStorage row. The test does not ask
 * Overpass — a public service in a gate would make a failure mean "the network
 * was slow" rather than "the page is wrong".
 */

const CORNER = { lat: 45, lon: -110 };
const STORED_ROAD = {
  key: '45.000,-110.000',
  atMs: Date.now(),
  road: {
    name: 'Resume Test Street',
    highway: 'primary',
    points: [
      { lat: 45.0, lon: -110.0 },
      { lat: 45.001, lon: -110.0 },
      { lat: 45.002, lon: -110.0 },
    ],
    distanceM: 222,
    segments: [{ fromM: 0, name: 'Resume Test Street', highway: 'primary' }],
    startDistanceM: 0,
  },
};

test('drives the last corner from the box’s own store, without a query', async ({ page }) => {
  test.setTimeout(120_000);
  const doc = JSON.stringify([STORED_ROAD]);
  // Seeded before the app boots: the page reads both stores in its constructor.
  await page.addInitScript(
    ({ roads, corner }) => {
      localStorage.setItem('thedorey.drive.roads', roads);
      localStorage.setItem('thedorey.drive.roam', roads);
      localStorage.setItem('thedorey.drive.corner', corner);
    },
    { roads: doc, corner: JSON.stringify(CORNER) },
  );

  await page.goto('/drive');
  // The landing is a picker; the exact corner and its saved street live under
  // More setup, which opens on the corner this box last drove.
  await page.locator('#drive-advanced').evaluate((element) => {
    (element as HTMLDetailsElement).open = true;
  });
  await expect(page.locator('#drive-lat')).toHaveValue('45.0000');
  await expect(page.locator('#drive-lon')).toHaveValue('-110.0000');
  await expect(page.locator('#drive-saved')).toContainText('Resume Test Street');
  // One press, and the stored street is DRIVEN instead of rebuilt: this must
  // not wait on a query to a public service.
  await page.locator('#drive-roam').click();
  await expect(page.locator('.drive-page--immersive')).toHaveCount(1, { timeout: 20_000 });
  await expect(page.locator('#drive-roam-note')).toContainText('Resume Test Street', {
    timeout: 20_000,
  });
  await expect(page.locator('#drive-roam-note')).toContainText('reused');
  // And the press finished, so no "why is it rebuilding" line is left behind.
  await expect(page.locator('#drive-roam-why')).toBeHidden();
});

test('says which automatic retry is running over the stage', async ({ page }) => {
  test.setTimeout(120_000);
  // The retry is 45 s away. Only that delay is shortened, so the test can watch
  // the retry while its own requests stay open.
  await page.addInitScript(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) =>
      real(fn, typeof ms === 'number' && ms >= 40_000 ? 2_000 : ms, ...args);
  });
  // The first press is refused, which arms the retry; from then on the requests
  // hang, so the retry's busy state lasts long enough to read.
  let hold = false;
  await page.route('**/api/interpreter**', async (route) => {
    if (!hold) {
      await route.abort('failed');
      return;
    }
    // Held open on purpose: no answer, so the press stays busy.
  });

  await page.goto('/drive');
  // The exact point is under More setup on the new landing.
  await page.locator('#drive-advanced').evaluate((element) => {
    (element as HTMLDetailsElement).open = true;
  });
  await page.fill('#drive-lat', '33.4484');
  await page.fill('#drive-lon', '-112.074');
  await page.locator('#drive-roam').click();
  await expect(page.locator('#drive-roam-note')).toContainText('Asks again on its own', {
    timeout: 20_000,
  });

  hold = true;
  const stage = page.locator('#drive-roam-note');
  await expect(stage).toContainText('Retrying on its own — retry 1 of 2', { timeout: 20_000 });
  // The stage carries the same reason the hidden setup panel would, and says it
  // is a retry rather than a press that just failed.
  await expect(stage).toContainText('has not been read here before');
  await expect(stage).toHaveAttribute('role', 'status');
  // The open setup panel carries the same sentence, so the two cannot disagree.
  await expect(page.locator('#drive-roam-why')).toContainText('Retrying on its own');
});

