/**
 * Use says what a wall is: a hospital, a pharmacy and a café, each painted from
 * the OpenStreetMap place that named it.
 *
 * The landing is a city picker with no coordinate fields, so every corner is a
 * PRESET and its street is seeded under that preset's key. One preset per
 * corner is what lets three corners live in one file.
 */
import { expect, test, type Page } from '@playwright/test';
import {
  openLanding,
  PRESETS,
  restoreRoads,
  roamKey,
  seedRoads,
  setDrivePrefs,
  startDrive,
  storedRoads,
} from './drive-seed';

test.describe.configure({ mode: 'serial' });

/** Three corners: a hospital, a hospital with a pharmacy, and a café alone. */
const HOSPITAL_NAME = 'Phoenix';
const PHARMACY_NAME = 'Tempe';
const CAFE_NAME = 'Manhattan';
const HOSPITAL = PRESETS[HOSPITAL_NAME];
const PHARMACY = PRESETS[PHARMACY_NAME];
const CAFE = PRESETS[CAFE_NAME];

const HOSPITAL_KEY = roamKey(HOSPITAL);
const PHARMACY_KEY = roamKey(PHARMACY);
const CAFE_KEY = roamKey(CAFE);

const east = (p: { lat: number }, metres: number): number =>
  metres / (111320 * Math.cos((p.lat * Math.PI) / 180));
const north = (metres: number): number => metres / 111320;

/** A ring `widthM` east-west and `depthM` north of a point, in lon/lat. */
function ring(
  c: { lat: number; lon: number },
  widthM: number,
  depthM: number,
): Array<{ lat: number; lon: number }> {
  // A 20 m offset so the footprint starts beside the road rather than on it.
  const lon0 = c.lon + east(c, 20);
  return [
    { lat: c.lat, lon: lon0 },
    { lat: c.lat, lon: lon0 + east(c, widthM) },
    { lat: c.lat + north(depthM), lon: lon0 + east(c, widthM) },
    { lat: c.lat + north(depthM), lon: lon0 },
    { lat: c.lat, lon: lon0 },
  ];
}

/** A straight road due north: the camera looks along it, ground either side. */
function road(p: { lat: number; lon: number }, name: string, pois: unknown[]) {
  return {
    name,
    highway: 'primary',
    points: [
      { lat: p.lat, lon: p.lon },
      { lat: p.lat + 0.004, lon: p.lon },
      { lat: p.lat + 0.008, lon: p.lon },
    ],
    distanceM: 890,
    segments: [{ fromM: 0, name, highway: 'primary' }],
    startDistanceM: 0,
    pois,
  };
}

let page: Page;
let seeded = false;
let replaced: Array<{ key?: string }> = [];

const KEYS = [HOSPITAL_KEY, PHARMACY_KEY, CAFE_KEY];

test.beforeAll(async ({ browser, request }) => {
  page = await browser.newPage();
  page.setDefaultTimeout(90_000);
  // Daylight and the drawn ground, never an aerial photograph: this file asks
  // whether the walls are painted, and an hour of its own would repaint them.
  await page.addInitScript(() => {
    try {
      // Defaults only: this runs on every load, and the hour switch below is a
      // reload — an unconditional write here would make the dusk leg a noon
      // frame (the same defect the ground file records).
      if (localStorage.getItem('thedorey.drive.time') === null) {
        localStorage.setItem('thedorey.drive.time', 'day');
      }
      if (localStorage.getItem('thedorey.drive.imagery') === null) {
        localStorage.setItem('thedorey.drive.imagery', '0');
      }
    } catch {
      /* a page with no storage still drives; it just forgets the hour */
    }
  });

  const now = Date.now();
  const result = await seedRoads(
    request,
    [
      {
        key: HOSPITAL_KEY,
        atMs: now,
        // A hospital with its own footprint, and a café tagged on a NODE
        // inside it: the suite is a suite, not a second building.
        road: road(HOSPITAL, 'Civic Hospital Road', [
          {
            id: 'way/2001',
            lat: HOSPITAL.lat + north(40),
            lon: HOSPITAL.lon + east(HOSPITAL, 90),
            kind: 'hospital',
            name: 'Civic General Hospital',
            website: null,
            // A tagged BUILDING, not a plot: `civicBuildingCollection` drops an
            // untagged outline over CIVIC_FOOTPRINT_MAX_M2 (3000 m²) as grounds,
            // and a hospital building is tagged `building=hospital` in OSM.
            building: true,
            footprint: ring(HOSPITAL, 150, 120),
            height: 34,
            minHeight: 0,
          },
          {
            id: 'node/2002',
            lat: HOSPITAL.lat + north(40),
            lon: HOSPITAL.lon + east(HOSPITAL, 90),
            kind: 'cafe',
            name: 'Civic Garden Café',
            website: null,
          },
        ]),
      },
      {
        key: PHARMACY_KEY,
        atMs: now,
        // Two uses, two footprints: each one gets its own wall.
        road: road(PHARMACY, 'Civic Pharmacy Road', [
          {
            id: 'way/2011',
            lat: PHARMACY.lat + north(40),
            lon: PHARMACY.lon + east(PHARMACY, 90),
            kind: 'hospital',
            name: 'Civic General Hospital',
            website: null,
            building: true,
            footprint: ring(PHARMACY, 120, 100),
            height: 28,
            minHeight: 0,
          },
          {
            id: 'way/2012',
            lat: PHARMACY.lat + north(40),
            lon: PHARMACY.lon + east(PHARMACY, 240),
            kind: 'pharmacy',
            name: 'Civic Pharmacy',
            website: null,
            building: true,
            footprint: ring(
              { lat: PHARMACY.lat, lon: PHARMACY.lon + east(PHARMACY, 180) },
              60,
              60,
            ),
            height: 9,
            minHeight: 0,
          },
        ]),
      },
      {
        key: CAFE_KEY,
        atMs: now,
        // A café with no footprint at all: a place, not a building.
        road: road(CAFE, 'Civic Café Road', [
          {
            id: 'node/2021',
            lat: CAFE.lat + north(40),
            lon: CAFE.lon + east(CAFE, 90),
            kind: 'cafe',
            name: 'Civic Street Café',
            website: null,
          },
        ]),
      },
    ],
    KEYS,
  );
  seeded = result.ok && (await storedRoads(request)).length > 0;
  replaced = result.replaced;
});

test.afterAll(async ({ request }) => {
  await page?.close().catch(() => undefined);
  await restoreRoads(request, replaced, KEYS);
});

/** The civic tally the MAP answers, once the street's paint has landed. */
async function civic(): Promise<string> {
  const hud = page.locator('#drive-hud');
  await expect(hud).toHaveAttribute('data-civic', /.*/, { timeout: 30_000 });
  return (await hud.getAttribute('data-civic')) ?? '';
}

/** The tally parsed into kind -> count, so a claim can be about a kind. */
function tally(drawn: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of drawn.split(',').filter((part) => part.length > 0)) {
    const [kind, count] = entry.split(':');
    counts[kind] = Number(count);
  }
  return counts;
}

test('paints a wall for a building with a footprint, and not for a place on a node', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);
  await openLanding(page);
  await startDrive(page, HOSPITAL_NAME);
  // A café tagged on a node INSIDE the hospital's outline is a suite in an
  // office block: the page paints one building, not two, so the tally is exactly
  // the hospital. A café counted here is the node that reached the paint.
  await expect
    .poll(civic, { timeout: 60_000, message: 'the map never answered which walls it painted' })
    .toBe('hospital:1');
});

test('paints a wall for every use a footprint carries', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);
  await openLanding(page);
  await startDrive(page, PHARMACY_NAME);
  // Two footprints, two uses: each gets the wall of its own kind, and the tally
  // is built from the same collection the source was handed, so nothing is
  // invented. Ordered by CIVIC_KINDS, which puts a hospital before a pharmacy.
  await expect
    .poll(async () => (await civic()).length > 0, {
      timeout: 60_000,
      message: 'the map never answered which walls it painted',
    })
    .toBe(true);
  const counts = tally(await civic());
  expect(counts, 'the two-footprint street did not get both of its walls').toEqual({
    hospital: 1,
    pharmacy: 1,
  });
});

test('clears the last corner’s hospital on a street with no civic footprint', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);
  // The FIRST street is the one with the hospital, so the clear is a corner
  // that had one and lost it — not a street that never had any.
  await openLanding(page);
  await startDrive(page, HOSPITAL_NAME);
  await expect
    .poll(civic, { timeout: 60_000, message: 'the map never painted the first corner’s hospital' })
    .toBe('hospital:1');
  // The next ride is a different corner: a café with no footprint is a place,
  // not a building, so the source is emptied rather than the previous corner's
  // hospital standing on the map.
  await startDrive(page, CAFE_NAME);
  await expect
    .poll(civic, { timeout: 60_000, message: 'the previous corner’s hospital was left standing' })
    .toBe('');
});

test('keeps the walls through the hour that re-tints them, and back to day', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);
  // The hour is a preference read when the page initialises, so each hour is
  // its own LOAD: dusk first, then day, on the same seeded corner.
  await openLanding(page);
  await startDrive(page, PHARMACY_NAME);
  await expect
    .poll(async () => Object.keys(tally(await civic())).length, {
      timeout: 60_000,
      message: 'the map never painted the two-footprint street',
    })
    .toBe(2);

  // Dusk re-tints the SAME tile (`updateImage`), so a wall that came back as no
  // tile would leave the layer unpainted and the tally empty. The on-screen tones
  // are NOT measured here: the camera's framing is not attributable run to run.
  await setDrivePrefs(page, { time: 'dusk' });
  await startDrive(page, PHARMACY_NAME);
  await expect
    .poll(async () => Object.keys(tally(await civic())).length, {
      timeout: 60_000,
      message: 'dusk dropped the walls instead of re-tinting them',
    })
    .toBe(2);

  await setDrivePrefs(page, { time: 'day' });
  await startDrive(page, PHARMACY_NAME);
  await expect
    .poll(async () => (await civic()).split(',').filter((part) => part.length > 0).length, {
      timeout: 60_000,
      message: 'daylight did not bring the walls back',
    })
    .toBe(2);
});
