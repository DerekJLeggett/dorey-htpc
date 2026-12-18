import { test, expect } from '@playwright/test';

/**
 * Entering a drive without building a route first.
 *
 * The landing is a city picker: press a city chip and then "Drive solo". A
 * street this browser already saved for that preset's corner is driven straight
 * away, without asking the public map service. The test does not ask Overpass —
 * a public service in a gate would make a failure mean "the network was slow"
 * rather than "the page is wrong".
 */

const PRESET = 'Phoenix';
/** Phoenix's key in the page's own store: 3 decimals, the width of a city block. */
const CORNER_KEY = '33.448,-112.074';
const STORED_ROAD = {
  key: CORNER_KEY,
  atMs: Date.now(),
  road: {
    name: 'Resume Test Street',
    highway: 'primary',
    points: [
      { lat: 33.4484, lon: -112.074 },
      { lat: 33.4485, lon: -112.074 },
      { lat: 33.4486, lon: -112.074 },
    ],
    distanceM: 222,
    segments: [{ fromM: 0, name: 'Resume Test Street', highway: 'primary' }],
    startDistanceM: 0,
  },
};

async function choosePreset(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/drive', { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const landing = page.locator('.drive-start');
  await expect(landing).toBeVisible({ timeout: 60_000 });
  await page.locator('.drive-chip', { hasText: PRESET }).first().dispatchEvent('click');
  await page.locator('#drive-start-solo-drive').dispatchEvent('click');
}

test('drives a city preset from the browser’s saved street, without a query', async ({ page }) => {
  test.setTimeout(120_000);
  const doc = JSON.stringify([STORED_ROAD]);
  // Seeded before the app boots: the page reads its stores when it starts.
  await page.addInitScript(
    ({ roads }) => {
      localStorage.setItem('thedorey.drive.roads', roads);
      localStorage.setItem('thedorey.drive.roam', roads);
    },
    { roads: doc },
  );
  const queries: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/interpreter')) {
      queries.push(request.url());
    }
  });

  await choosePreset(page);
  // One press, and the saved street is DRIVEN instead of rebuilt: this must
  // not wait on a query to a public service.
  await expect(page.locator('.drive-page--immersive')).toHaveCount(1, { timeout: 20_000 });
  const note = page.locator('#drive-roam-note');
  await expect(note).toContainText('Resume Test Street', { timeout: 20_000 });
  await expect(note).toContainText('reused');
  expect(queries).toEqual([]);
});

test('says which automatic retry is running over the stage', async ({ page }) => {
  test.setTimeout(120_000);
  // The retry is 45 s away. Only that delay is shortened, so the test can watch
  // the retry while its own requests stay open.
  await page.addInitScript(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) =>
      real(fn, typeof ms === 'number' && ms >= 40_000 ? 5_000 : ms, ...args);
  });
  // The first press is refused, which arms the retry; from then on the requests
  // hang, so the retry's busy state lasts long enough to read.
  let hold = false;
  await page.route(/\/api\/interpreter/, async (route) => {
    if (!hold) {
      await route.abort('failed');
      return;
    }
    // Held open on purpose: no answer, so the retry stays busy.
  });

  await choosePreset(page);
  const stage = page.locator('#drive-roam-note');
  await expect(stage).toHaveAttribute('title', /Asks again on its own/, {
    timeout: 20_000,
  });
  await expect(stage).toContainText('Asks again on its own');

  hold = true;
  // The stage carries the reason the hidden setup panel would, and says it is
  // a retry rather than a press that just failed.
  await expect(stage).toContainText('Retrying on its own — retry 1 of 2', { timeout: 20_000 });
  await expect(stage).toContainText('has not been read here before');
  await expect(stage).toHaveAttribute('role', 'status');
});
