import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  northLine,
  openLanding,
  PRESETS,
  restoreRoads,
  roamKey,
  seedRoads,
  setDrivePrefs,
  startDrive,
} from './drive-seed';

/**
 * The ground under the street, and the buildings standing on it, against the
 * LIVE app.
 *
 * Two facts a screenshot cannot settle:
 *
 *  - the AERIAL photograph is daylight only, so the hour decides it — a night
 *    load asks for no Esri tile at all while a day load does, and going back to
 *    night stops asking;
 *  - a wall set also needs its ROOF CAP, because MapLibre paints an
 *    extrusion's top face the colour of its walls, and `data-extrusions` names
 *    every wall and cap the page is drawing.
 *
 * MEASURED on 0.2.905/.908: `data-facade` reported `rebuild` for a night-to-day
 * PRESS, which was the switch the old hour chips drove. The landing has no hour
 * chips any more (both the hour and the imagery are preferences read once when
 * the page initialises), so the hour is now a RELOAD and the `rebuild` claim is
 * gone with the switch that caused it: what survives is what a viewer sees —
 * the walls wear the window facade in both hours (the day image is concrete
 * with a quarter of its windows lit, the night one dark masonry), the ground
 * layer is visible by day, and at night the layer is hidden.
 *
 * The street is SEEDED through `drive_roads_set` under a preset's key and
 * driven by pressing that chip: a real roam is a public query of 40-140 s, and
 * what is under test is the paint, not the road.
 */

// Every test writes the box's `drive_roads` document, and both Playwright
// configs run fully parallel — serial mode is the shared-document guarantee,
// the same one `drive.spec.ts` makes.
test.describe.configure({ mode: 'serial' });

const PRESET_NAME = 'Rio';
const CORNER = PRESETS[PRESET_NAME];
const KEY = roamKey(CORNER);
const FACADE = 'drive-building-facade';

/** A straight 1.8 km street: enough for the map, and no corner to steer. */
const ROAD = {
  name: 'Imagery Test Road',
  highway: 'primary',
  points: northLine(CORNER, 900, 3),
  distanceM: 1800,
  segments: [{ fromM: 0, name: 'Imagery Test Road', highway: 'primary' }],
  startDistanceM: 0,
};

let page: Page;
let seeded = false;
let replaced: Array<{ key?: string }> = [];

test.beforeAll(async ({ browser, request }) => {
  page = await browser.newPage();
  page.setDefaultTimeout(90_000);
  const result = await seedRoads(request, [{ key: KEY, atMs: Date.now(), road: ROAD }], [KEY]);
  seeded = result.ok;
  replaced = result.replaced;
});

test.afterAll(async ({ request }) => {
  await page?.close().catch(() => undefined);
  await restoreRoads(request, replaced, [KEY]);
});

/**
 * The one navigation, bounded. A renderer that never painted leaves a blank
 * document and NO control can be used, which is this machine being unable to
 * measure rather than the page refusing to draw.
 */
async function openPage(): Promise<boolean> {
  const landed = await openLanding(page);
  if (!landed) {
    test.skip(true, 'the browser painted a blank page — this machine cannot measure the drive');
  }
  return landed;
}

test('holds the lit windows and no aerial ground at night, and asks for the ground by day', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(420_000);
  const esri: string[] = [];
  const pageErrors: string[] = [];
  // REQUESTS, not responses: the claim is "a hidden layer is not ASKED for
  // tiles", and a response that lands seconds after the night load belongs to a
  // request made while the photograph was still up. MEASURED on 0.2.904 (a
  // loaded box): responses read 17 at the Day settle and 21 six seconds later,
  // which compared a tail with a request count; the same run's requests stop at
  // the press.
  page.on('request', (request) => {
    if (request.url().includes('arcgisonline.com')) {
      esri.push(request.url());
    }
  });
  page.on('pageerror', (error) => pageErrors.push(String(error.message ?? error)));

  await openPage();
  await setDrivePrefs(page, { time: 'night', imagery: '1' });
  await startDrive(page, PRESET_NAME);

  const hud = page.locator('#drive-hud');
  // A photograph is daylight, so a night page must hold the lit windows and
  // must not have asked for a single aerial tile.
  await expect(hud).toHaveAttribute('data-pattern', FACADE, { timeout: 60_000 });
  await expect(hud).toHaveAttribute('data-imagery', 'none');
  expect(esri.length, 'a night page asked for the aerial ground').toBe(0);

  // Daylight, from a fresh load in that hour.
  await setDrivePrefs(page, { time: 'day' });
  await startDrive(page, PRESET_NAME);
  await expect(hud).toHaveAttribute('data-pattern', FACADE, { timeout: 30_000 });
  await expect(hud).toHaveAttribute('data-imagery', 'visible', { timeout: 30_000 });
  // A tile the day load started is still in flight for a while: MEASURED on
  // 0.2.899 the count read 16 six seconds in and 22 four seconds after that. So
  // the layer is allowed to go QUIET first, and only then is the night load
  // expected to add nothing — otherwise this asserts the renderer's tail, not
  // the visibility.
  const settleTiles = async (quietMs: number): Promise<number> => {
    let last = esri.length;
    let quiet = 0;
    for (let tick = 0; tick < 40 && quiet < quietMs; tick++) {
      await page.waitForTimeout(1000);
      if (esri.length === last) {
        quiet += 1000;
      } else {
        quiet = 0;
        last = esri.length;
      }
    }
    return last;
  };
  // Wait for the first tile before the quiet window starts. The map can take a
  // few seconds to ask on a loaded box, and a quiet timer that begins
  // immediately reports 0 for a page that was about to fetch (2026-12-18:
  // failed in the parallel suite, passed alone on the same build).
  await expect.poll(() => esri.length, { timeout: 30_000 }).toBeGreaterThan(0);
  const dayTiles = await settleTiles(5000);
  expect(dayTiles, 'a day page never asked for the aerial ground').toBeGreaterThan(0);

  // And the hour is a switch, not a one-way door: night hides the ground again,
  // and a hidden raster layer must stop asking for tiles.
  await setDrivePrefs(page, { time: 'night' });
  await startDrive(page, PRESET_NAME);
  await expect(hud).toHaveAttribute('data-imagery', 'none', { timeout: 30_000 });
  await expect(hud).toHaveAttribute('data-pattern', FACADE, { timeout: 30_000 });
  // The load hides the layer; the REQUESTS that were already created still
  // arrive, because Playwright's protocol events queue behind a busy renderer.
  // MEASURED on 0.2.904: 17 at the Day settle and 20 six seconds after Night,
  // all three created while the photograph was still up. So the count is
  // allowed to go QUIET first, and then the quiet has to HOLD — a layer that
  // keeps asking never reaches a quiet window and its count keeps climbing.
  const afterNight = await settleTiles(4000);
  await page.waitForTimeout(6000);
  expect(esri.length, 'a hidden aerial layer was still asked for tiles').toBe(afterNight);

  expect(pageErrors).toEqual([]);
});

test('draws a roof cap for every wall set it extrudes', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);
  // The first test leaves a street being driven, so this re-enters it through
  // the page's own Menu and chip rather than assuming the ride is still up.
  await openPage();
  await startDrive(page, PRESET_NAME);
  // The cap is a second extrusion over the walls: MapLibre paints an
  // extrusion's top face the same colour as its sides, so without it a roof
  // reads as a lid of wall.
  await expect(page.locator('#drive-hud')).toHaveAttribute(
    'data-extrusions',
    /drive-basemap-roofs/,
    { timeout: 60_000 },
  );
  await expect(page.locator('#drive-hud')).toHaveAttribute('data-extrusions', /building-3d/);
});
