/**
 * The drive's signage: a blade at every crossing, a signal where the junction
 * has one, and a guide sign a mile before a freeway exit.
 *
 * The landing view is a city picker with no coordinate fields, so each street
 * is SEEDED under a preset's key and driven by pressing that preset. The road
 * is the geometry the page drives, which is exactly what a real roam would
 * have handed it.
 */
import { expect, test, type Page } from '@playwright/test';
import {
  metresNorth,
  northLine,
  openLanding,
  PRESETS,
  restoreRoads,
  roamKey,
  seedRoads,
  startDrive,
  storedRoads,
} from './drive-seed';

// Both Playwright configs run fully parallel, and every test here writes the
// box's ONE `drive_roads` document: serial mode is the shared-document
// guarantee `drive-civic.spec.ts` makes for the same reason.
test.describe.configure({ mode: 'serial' });

/** The street is Phoenix, the freeway Tempe: one preset per corner. */
const STREET_NAME = 'Phoenix';
const FREEWAY_NAME = 'Tempe';
const STREET = PRESETS[STREET_NAME];
const FREEWAY = PRESETS[FREEWAY_NAME];
const STREET_KEY = roamKey(STREET);
const FREEWAY_KEY = roamKey(FREEWAY);

/** A surface street: three crossings, the middle one signalised. */
function streetRoad() {
  return {
    name: 'Signage Test Avenue',
    highway: 'primary',
    points: northLine(STREET, 450, 3),
    distanceM: 900,
    segments: [{ fromM: 0, name: 'Signage Test Avenue', highway: 'primary' }],
    startDistanceM: 0,
    pois: [],
    intersections: [
      {
        id: 'way/3101',
        lat: metresNorth(STREET.lat, 300),
        lon: STREET.lon,
        alongM: 300,
        crossName: 'First Street',
        signal: false,
      },
      {
        id: 'way/3102',
        lat: metresNorth(STREET.lat, 450),
        lon: STREET.lon,
        alongM: 450,
        crossName: 'Second Street',
        signal: true,
      },
      {
        id: 'way/3103',
        lat: metresNorth(STREET.lat, 620),
        lon: STREET.lon,
        alongM: 620,
        crossName: 'Third Street',
        signal: false,
      },
    ],
    exits: [],
  };
}

/** A freeway: four numbered exits along three kilometres, no crossings. */
function freewayRoad() {
  const exits = [900, 1500, 2200, 2900].map((alongM, index) => ({
    id: `node/32${index}`,
    lat: metresNorth(FREEWAY.lat, alongM),
    lon: FREEWAY.lon,
    alongM,
    ref: String(12 + index),
    name: ['Broadway Road', 'University Drive', 'Rural Road', null][index],
  }));
  return {
    name: 'Signage Test Freeway',
    highway: 'motorway',
    points: northLine(FREEWAY, 400, 8),
    distanceM: 2800,
    segments: [{ fromM: 0, name: 'Signage Test Freeway', highway: 'motorway' }],
    startDistanceM: 0,
    pois: [],
    intersections: [],
    exits,
  };
}

let page: Page;
let seeded = false;
let replaced: Array<{ key?: string }> = [];

const KEYS = [STREET_KEY, FREEWAY_KEY];

test.beforeAll(async ({ browser, request }) => {
  page = await browser.newPage();
  page.setDefaultTimeout(90_000);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('thedorey.drive.time', 'day');
      localStorage.setItem('thedorey.drive.imagery', '0');
    } catch {
      /* a page with no storage still drives; it just forgets the hour */
    }
  });
  const now = Date.now();
  const result = await seedRoads(
    request,
    [
      { key: STREET_KEY, atMs: now, road: streetRoad() },
      { key: FREEWAY_KEY, atMs: now, road: freewayRoad() },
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

/** The signage tally the page answers, once the street's signs have landed. */
async function signage(): Promise<string> {
  const hud = page.locator('#drive-hud');
  await expect(hud).toHaveAttribute('data-signage', /.*/, { timeout: 30_000 });
  return (await hud.getAttribute('data-signage')) ?? '';
}

test('stands a blade at every crossing, and a signal only where the junction has one', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);

  await openLanding(page);
  await startDrive(page, STREET_NAME);
  // Three crossings, one of them signalised: the tally is the page's own count
  // of what it stood up, and the markers are that same set.
  await expect
    .poll(signage, { timeout: 60_000, message: 'the page never said what signage it stood up' })
    .toBe('3 crossings · 1 signalled');
  await expect(page.locator('.drive-blade')).toHaveCount(3);
  await expect(page.locator('.drive-overhead-signal')).toHaveCount(1);
  // The blade names the CROSS street, never the avenue it stands on.
  const names = await page.locator('.drive-blade').allInnerTexts();
  expect(names.sort()).toEqual(['First Street', 'Second Street', 'Third Street']);
  await expect(page.locator('.drive-gantry')).toHaveCount(0);
});

test('puts a guide sign a mile before an exit, and an exit sign at the ramp', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);

  await openLanding(page);
  await startDrive(page, FREEWAY_NAME);
  // Four exits: the two a mile out from the later ones carry an advance sign,
  // and every ramp gets the exit-direction sign at 120 m.
  await expect
    .poll(signage, { timeout: 60_000, message: 'the page never said what signage it stood up' })
    .toBe('2 guide signs · 4 exit signs');
  await expect(page.locator('.drive-gantry')).toHaveCount(2);
  await expect(page.locator('.drive-exit-sign')).toHaveCount(4);
  await expect(page.locator('.drive-overhead-signal')).toHaveCount(0);
  // A guide sign lists the exits AHEAD with their distance, in the order the
  // drive meets them; an exit sign names its own ramp. The first gantry is the
  // one a mile before EXIT 14 (EXIT 13 is already nearer than a mile, so it has
  // no advance sign of its own), and it also carries the next one.
  const guide = (await page.locator('.drive-gantry').first().innerText()).toUpperCase();
  expect(guide).toContain('EXIT 14');
  expect(guide).toContain('EXIT 15');
  expect(guide).toMatch(/\d+\.\d MI/);
  const ramp = (await page.locator('.drive-exit-sign').first().innerText()).toUpperCase();
  expect(ramp).toContain('EXIT 12');
  expect(ramp).toContain('BROADWAY ROAD');
});
