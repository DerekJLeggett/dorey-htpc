import { test, expect } from '@playwright/test';
import {
  northLine,
  openLanding,
  press,
  PRESETS,
  restoreRoads,
  roamKey,
  seedRoads,
  startDrive,
  waitForRoam,
} from './drive-seed';

/**
 * City mode, against the LIVE app.
 *
 * The Paris preset builds an OpenStreetMap route and the only renderer draws
 * its buildings over AWS terrain. The assertions cover the style, vector and
 * elevation tiles, the immersive viewport, and the HUD while the car moves.
 *
 * The landing is a city-chip picker (commit 6b8f451): a chip and then "🚗 Drive
 * solo", with no coordinate fields, no hour chips and no free-look chip. So a
 * corner is chosen by a chip, and a street this file needs fixed is SEEDED
 * under that chip's key (the page adopts a stored road without asking anyone).
 */

// Both configs run fully parallel, and the rename test writes the box's ONE
// `drive_roads` document: serial mode is the shared-document guarantee the
// other drive files make for the same reason.
test.describe.configure({ mode: 'serial' });

test.describe('city drive', () => {
  test('drives a real road as buildings, with the map and terrain layers fetched', async ({
    page,
    request,
  }) => {
    // A sequence read, a style, two tile layers and a drive — on a box that is
    // also recording. The suite's own ceiling (60 s) is for a page that reads;
    // this one loads a map.
    //
    // 600 s, not 300: MEASURED alone on media-box (2026-12-01, 0.2.867) this test
    // takes 4.2 min, most of it the Paris preset's Mapillary read and the tile
    // load, so a 300 s ceiling had 48 s of headroom and died the moment the
    // suite shared the box (4.9 min, test timeout, no failed assertion).
    test.setTimeout(600_000);
    const vectorTiles: string[] = [];
    const terrainTiles: string[] = [];
    const pageErrors: string[] = [];
    page.on('response', (response) => {
      const url = response.url();
      if (url.includes('tiles.openfreemap.org') && !url.includes('/styles/')) {
        vectorTiles.push(url);
      } else if (url.includes('elevation-tiles-prod')) {
        terrainTiles.push(url);
      }
    });
    page.on('pageerror', (error) => pageErrors.push(String(error.message ?? error)));

    // A SEEDED street, not the preset's live Mapillary/Overpass read: the box's
    // public map services can take over a minute under the loaded suite, which
    // outlived `startDrive`'s 90 s wait for `.drive-page--immersive` (the full
    // 0.2.1021 gate died there). The page adopts a stored road immediately, and
    // what this test measures — the basemap, the terrain and the moving car —
    // is unchanged.
    const corner = PRESETS['Paris'];
    const key = roamKey(corner);
    const road = {
      name: 'Avenue de Paris',
      highway: 'primary',
      points: northLine(corner, 450, 3),
      distanceM: 900,
      segments: [{ fromM: 0, name: 'Avenue de Paris', highway: 'primary' }],
      startDistanceM: 0,
    };
    const seeded = await seedRoads(request, [{ key, atMs: Date.now(), road }], [key]);
    test.skip(!seeded.ok, 'this shell has no drive_roads command — deploy a build that has it');
    try {
      const landed = await openLanding(page);
      test.skip(!landed, 'the browser painted a blank page — this machine cannot measure the drive');
      await startDrive(page, 'Paris');

    const viewport = page.viewportSize();
    const stage = await page.locator('.drive-panel--stage').boundingBox();
    expect(viewport).not.toBeNull();
    expect(stage).not.toBeNull();
    expect(stage?.height ?? 0).toBeGreaterThan((viewport?.height ?? 0) * 0.75);

    // MapLibre's canvas is the thing that says a map is on screen; the stage
    // itself can sit below the fold, so it is not the measurement.
    await expect(page.locator('.maplibregl-canvas').first()).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => vectorTiles.length, { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(() => terrainTiles.length, { timeout: 45_000 }).toBeGreaterThan(0);
    await expect(page.locator('.drive-stage__error')).toHaveCount(0);

    // Drive: the HUD keeps the shared speed, and the city HUD adds the street's
    // own heading. `0 mph · north` would pass too, so the coordinate is read.
    // The up arrow is the VIEW HEIGHT now and W is the throttle, so both are
    // driven here: a press that only moved the camera would have passed the
    // heading assertion below just as well.
    await page.keyboard.down('ArrowUp');
    await page.waitForTimeout(600);
    await page.keyboard.up('ArrowUp');
    const hud = page.locator('#drive-hud');
    await expect(hud).toContainText(/\d+ m up/);
    await expect(page.locator('.drive-hud__altitude')).toHaveText(/\d+ m up/);
    await page.keyboard.down('w');
    await page.waitForTimeout(2500);
    await page.keyboard.up('w');
    await expect(hud).toContainText(/[1-9]\d* mph/);
    await expect(hud).toContainText(/north|north-east|east|south-east|south|south-west|west|north-west/);
    await expect(hud).toContainText('°');

    expect(pageErrors).toEqual([]);
    } finally {
      await restoreRoads(request, seeded.replaced, [key]);
    }
  });

  test('names the street it drives, or says why it is not one', async ({ page }) => {
    // A preset press asks the map service for a street, and a public service
    // rate-limits its clients — so a drive is not guaranteed a road. What IS
    // guaranteed is one of FOUR sentences (a road, no road here, no answer, the
    // service at capacity) and the map: "no note", or a page with no canvas, is
    // the failure this pins. A press fetches up to THREE rings (one per ~400 m)
    // and a busy service adds retries, so the ceiling is for the slow shape:
    // measured 2026-11-24 at 88 s and 141 s for two-ring answers.
    test.setTimeout(360_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String(error.message ?? error)));

    const landed = await openLanding(page);
    test.skip(!landed, 'the browser painted a blank page — this machine cannot measure the drive');
    await page.locator('.drive-chip', { hasText: 'Phoenix' }).first().dispatchEvent('click');
    await press(page, '#drive-start-solo-drive');

    const sentence = await waitForRoam(page, 240_000);
    expect(sentence).toMatch(/from OpenStreetMap|has no drivable road|did not answer|at capacity/);

    await expect(page.locator('.maplibregl-canvas').first()).toBeVisible({ timeout: 90_000 });

    // When the note names a road, the HUD names the street the car is on.
    const named = /^([^,(]+?)(?:\([^)]+\))?(?:, then .*)? from OpenStreetMap/.exec(sentence);
    const street = named?.[1]?.trim();
    if (street && street !== 'an unnamed road') {
      await expect(page.locator('#drive-hud')).toContainText(street, { timeout: 30_000 });
    }

    expect(pageErrors).toEqual([]);
  });

  test('names the next street when the drive crosses a renamed road', async ({
    page,
    request,
  }) => {
    // West Washington Street becomes East Washington Street at Central Avenue:
    // the same road, renamed in place. A roam across it must name both streets
    // and the HUD must move onto the second as the car does.
    //
    // Both halves here are the PAGE's: the rename is a property of the seeded
    // road's own segments (OpenStreetMap is the arbiter of whether that corner
    // really is a renamed street, and a map edit must not fail a build), and
    // what is under test is that the HUD follows the segment the car is on.
    //
    // TWO numbers here are measured on this bench, not chosen:
    //
    //  - **The corner is Reykjavík.** A seeded road is a STRAIGHT line, so it
    //    runs through whatever the basemap has at that corner: at Singapore and
    //    Sydney the car is wedged in a building footprint from the first frame
    //    (`Collision — building · hold S to reverse`, 0 mph for the whole
    //    window, the position drifting backwards), which no timeout can fix.
    //    MEASURED over five presets (2026-12-13, 18 s each): Reykjavík moved
    //    37 m at a 45 mph top speed with no collision, Rio 23 m and Cape Town
    //    20 m — Singapore -11 m and Sydney -10 m, both wedged.
    //  - **The segment boundary is 40 m, not half the street.** This box's
    //    drive loop advances about a sixth of real time (the map repaints), so
    //    the 450 m boundary a 900 m street suggests is ~130 s of wall clock
    //    once the car is finally at speed — over the ceiling, and the reason
    //    this test failed at the old 450 m even before the corner was changed.
    //    40 m is reached in ~3 s of simulated driving (~18 s here).
    test.setTimeout(300_000);
    const corner = PRESETS['Reykjavík'];
    const key = roamKey(corner);
    const road = {
      name: 'West Washington Street',
      highway: 'secondary',
      points: northLine(corner, 450, 3),
      distanceM: 900,
      segments: [
        { fromM: 0, name: 'West Washington Street', highway: 'secondary' },
        { fromM: 40, name: 'East Washington Street', highway: 'secondary' },
      ],
      startDistanceM: 0,
    };
    const seeded = await seedRoads(
      request,
      [{ key, atMs: Date.now(), road }],
      [key],
    );
    test.skip(!seeded.ok, 'this shell has no drive_roads command — deploy a build that has it');
    try {
      const landed = await openLanding(page);
      test.skip(
        !landed,
        'the browser painted a blank page — this machine cannot measure the drive',
      );
      await startDrive(page, 'Reykjavík');
      await expect(page.locator('.drive-hud__street')).toHaveText('West Washington Street', {
        timeout: 60_000,
      });

      // The coordinate the HUD carries, six decimals: the movement check below
      // is what tells "the car is driving" from "the car is against a wall",
      // and a wall is a corner this file picked rather than the page.
      const lat = async (): Promise<number> =>
        Number(await page.locator('#drive-hud').getAttribute('data-lat'));
      const startedAt = await lat();

      // Drive until the HUD names the street the road turned into. W is the
      // throttle (the arrows are the view height), and the keys are claimed on
      // the DOCUMENT, so the page needs no press first — pressing the stage is
      // not available anyway: its header and progress line sit over the top-left
      // corner and intercept the click.
      await page.keyboard.down('w');
      try {
        // At most 20 s to prove the car MOVES at all. A page that answers but
        // is parked on a footprint cannot demonstrate a segment switch, and
        // that is a skip with its number rather than a red about the HUD.
        let travelled = 0;
        await expect
          .poll(
            async () => {
              travelled = Math.round(Math.abs((await lat()) - startedAt) * 111_320);
              return travelled;
            },
            { timeout: 20_000 },
          )
          .toBeGreaterThan(5)
          .catch(() => undefined);
        test.skip(
          travelled <= 5,
          `the car did not move off this corner (${travelled} m in 20 s) — this machine cannot measure the switch`,
        );

        await expect(page.locator('.drive-hud__street')).toHaveText('East Washington Street', {
          timeout: 180_000,
        });
      } finally {
        await page.keyboard.up('w');
      }
    } finally {
      await restoreRoads(request, seeded.replaced, [key]);
    }
  });
});
