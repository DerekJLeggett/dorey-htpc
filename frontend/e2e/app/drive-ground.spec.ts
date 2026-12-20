import { test, expect } from '@playwright/test';
import type { APIRequestContext, Page, Response } from '@playwright/test';
import {
  northLine,
  openLanding,
  PRESETS,
  restoreRoads,
  roamKey,
  seedRoads,
  setDrivePrefs,
  startDrive,
  type PresetName,
} from './drive-seed';

/**
 * The ground under the street: the procedural meadow, sand, scrub, blades and
 * water, against the LIVE app.
 *
 * Two claims a screenshot alone cannot settle, plus the numbers that make them
 * checkable:
 *
 *  - **The tiles are really on the layers.** `addImage` succeeding is not a
 *    layer wearing the pattern — a basemap that refuses a `fill-pattern` keeps
 *    its own flat green and nothing on screen says so. The HUD's `data-ground`
 *    is what the MAP answers (`getPaintProperty` per surface), so a ground that
 *    fell back reads as a missing name.
 *  - **The ground is GROUND, not a flat fill.** A beach band is more than a
 *    fifth sand but not ONLY sand (sand beside water is what a shore is, and an
 *    all-sand band is the coarse beach polygon before the street's tiles land),
 *    and a park band more than a tenth grass, with thousands of distinct tones: a
 *    flat `fill-color` is one tone and none of either.
 *  - **Dusk tones the ground instead of drawing the noon tiles after dark.**
 *    Measured on this bench before the tint: day and dusk frames were
 *    pixel-identical while the sun, the sky and the water had all moved. So the
 *    check is RELATIVE — dusk is dimmer and warmer than the day it replaced — and
 *    returning to Day has to return the day's own numbers, which is what makes
 *    the hour a switch rather than a one-way door.
 *
 * The street is SEEDED through `drive_roads_set` under a PRESET's key and
 * driven by pressing that chip: the landing is a city picker with no coordinate
 * fields, and a real roam is a public query of 40-140 s while what is under
 * test is the paint. The seeded GEOMETRY is the real corner (a beach at
 * Zandvoort, a meadow at Vondelpark) — a stored road is what the page drives.
 *
 * The hour is a RELOAD, not a press: `thedorey.drive.time` and
 * `thedorey.drive.imagery` are read once when the page initialises, and the
 * hour chips are gone with the old landing.
 *
 * Band boxes are read off the MAP CANVAS, and only the ground is measured: the
 * hood camera aims down a 12 m carriageway, so a centre band is asphalt and
 * chrome, while the panels, the HUD, the note and the pads sit over the edges of
 * the frame. Left and right of the road is what a texture is on — and the bands
 * are read FROM THE CANVAS, not from a screenshot, for two measured reasons:
 *
 *  - A page screenshot carries the panels drawn over the map. At this suite's
 *    1280x720 the HUD covers the whole left band: 0.2.924 measured 45.6 % sand
 *    with the panels hidden and 9.5 % with them drawn, which was a panel in the
 *    sample rather than a beach.
 *  - This suite runs headless, and a headless Chromium that delivers no composite
 *    frame never answers a screenshot — on 0.2.924 every one here sat until its
 *    120 s timeout (the spec died at its 300 s ceiling) while the map was still
 *    drawing into its own canvas, and the same readings settle 8 s in.
 *
 * So `getContext` is patched before the app loads to keep the map's drawing
 * buffer, and the canvas is read at any moment. It is the map's own frame.
 */

// Every test writes the box's `drive_roads` document, and both Playwright
// configs run fully parallel — serial mode is the shared-document guarantee,
// the same one `drive.spec.ts` makes.
test.describe.configure({ mode: 'serial' });

/**
 * A beach (Zandvoort) and a park (Vondelpark): two surfaces, two measurements.
 *
 * The GEOMETRY is the real corner; the KEY is a preset chip, because that is
 * the only way the landing can start a drive. The park point is the MEADOW at
 * 52.3601, 4.8742 and not the park's southern edge this spec first used: at
 * 1280x720 that corner frames a building, and the right band measured 0 % grass
 * over 189 tones (a wall) — MEASURED on 0.2.924, the same frame here reads
 * 12.8 % grass over 3,852 tones.
 */
const BEACH = { lat: 52.38231, lon: 4.53059 };
const PARK = { lat: 52.3601, lon: 4.8742 };
const BEACH_PRESET: PresetName = 'Cape Town';
const PARK_PRESET: PresetName = 'Sydney';
const BEACH_KEY = roamKey(PRESETS[BEACH_PRESET]);
const PARK_KEY = roamKey(PRESETS[PARK_PRESET]);

/**
 * A beach band: sand BESIDE something else, textured.
 *
 * The upper bound is not decoration. MEASURED on 0.2.924, a roam that starts ~3 s
 * after a previous one draws the coarse beach polygon over the whole street —
 * BOTH bands read 100 % sand at luminance 181 for about 20 s, until the z19 tiles
 * replace it — and that frame is stable, so a "more than a fifth sand" claim
 * accepts it and the dusk comparison then prices its warmth (49) against a real
 * dusk's (41). The detailed frame is 48.4 % sand on this band (the rest sea, sky
 * and road), which is what a beach IS: sand beside water. A page that painted
 * sand over everything would fail here, on its own number.
 */
const isBeachBand = (stats: BandStats): boolean =>
  stats.sandShare > 0.2 && stats.sandShare < 0.9 && stats.tones > 400;

/** A straight 1.8 km road due north: the camera looks along it, ground either side. */
function road(p: { lat: number; lon: number }, name: string) {
  return {
    name,
    highway: 'primary',
    points: northLine(p, 900, 3),
    distanceM: 1800,
    segments: [{ fromM: 0, name, highway: 'primary' }],
    startDistanceM: 0,
  };
}

interface BandStats {
  pixels: number;
  grassShare: number;
  sandShare: number;
  waterShare: number;
  mean: [number, number, number];
  luminance: number;
  tones: number;
}

let page: Page;
let seeded = false;
let replaced: Array<{ key?: string }> = [];

test.beforeAll(async ({ browser, request }) => {
  page = await browser.newPage();
  page.setDefaultTimeout(90_000);
  // Daylight and the ground tiles, never an aerial photograph: this file
  // measures the page's own textures. The `getContext` patch is what lets the
  // map's canvas be READ back (a WebGL context without a preserved drawing
  // buffer gives `toDataURL` an empty image), which is the only pixel path this
  // headless renderer answers.
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
      attributes?: unknown,
    ) {
      if (type === 'webgl2' || type === 'webgl') {
        return (original as any).call(this, type, {
          ...((attributes as object) ?? {}),
          preserveDrawingBuffer: true,
        });
      }
      return (original as any).call(this, type, attributes);
    } as typeof original;
    try {
      // DEFAULTS only, never overrides: this script runs on every load, and
      // `setHour` changes the hour as a RELOAD — an unconditional write here
      // put `day` back on the dusk leg and measured two noon frames (bench
      // 2026-12-14: dusk luminance 106.7 against day 106.8).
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
  const result = await seedRoads(
    request,
    [
      { key: BEACH_KEY, atMs: Date.now(), road: road(BEACH, 'Ground Beach Road') },
      { key: PARK_KEY, atMs: Date.now(), road: road(PARK, 'Ground Park Road') },
    ],
    [BEACH_KEY, PARK_KEY],
  );
  seeded = result.ok;
  replaced = result.replaced;
});

test.afterAll(async ({ request }) => {
  await page?.close().catch(() => undefined);
  await restoreRoads(request, replaced, [BEACH_KEY, PARK_KEY]);
});

/**
 * A bounded navigation plus the drive. A renderer that never painted leaves a
 * blank document and NO control can be used, which is this machine being unable
 * to measure rather than the page refusing to draw.
 */
async function enter(preset: PresetName): Promise<void> {
  const landed = await openLanding(page);
  test.skip(!landed, 'the browser painted a blank page — this machine cannot measure the drive');
  await startDrive(page, preset);
  await groundSettled();
}

/**
 * The frame the page really draws, after a drive's tiles have landed.
 *
 * MEASURED on 0.2.924 at 1280x720, reading the canvas every 2 s for 24 s after a
 * seeded roam: the beach band read 5.7 % sand for the first ~3 s, then settled at
 * 48.4 % / 654 tones / luminance 108.2 and stayed byte-identical for the next
 * 22 s. A press 2 s after a SECOND roam measured 100 % sand at luminance 181 for
 * ~6 s — tiles and ground textures landing under a camera that had just moved —
 * and that mid-load frame is what a first read used to take, because it was
 * steady between two polls: the dusk comparison then priced that frame's warmth
 * (49) against a real dusk's (41) and called the tint missing. So the wait is a
 * floor AND the map's own quiet, not a guess at how slow a box is:
 * `GROUND_SETTLE_MS` after the drive starts (the final frame is there 4 s in)
 * and 2.5 s in which the basemap fetched nothing.
 */
const GROUND_SETTLE_MS = 10_000;
const BASEMAP_FETCH = /openfreemap|amazonaws|elevation|\.pbf|\.png/i;

async function groundSettled(): Promise<void> {
  const started = Date.now();
  let lastTile = started;
  const onResponse = (response: Response): void => {
    if (BASEMAP_FETCH.test(response.url())) {
      lastTile = Date.now();
    }
  };
  page.on('response', onResponse);
  try {
    while (Date.now() - started < 40_000) {
      if (Date.now() - started >= GROUND_SETTLE_MS && Date.now() - lastTile >= 2_500) {
        return;
      }
      await page.waitForTimeout(250);
    }
  } finally {
    page.off('response', onResponse);
  }
}

/**
 * The two verges beside the road, as fractions of the MAP CANVAS (so the read
 * needs no layout and no composite): a left band beyond the HUD's column and a
 * right band above the pads.
 *
 * The left band starts at 0.38, not 0.52: the hood camera now aims 19 m ahead
 * from a 2 m eye (see `CITY_HOOD`), which puts the shore (sand, then sea) in
 * rows 38-62 % of the frame. MEASURED on 0.2.1037 with the flat terrain mesh
 * dropped: the left 20 % of this band is 56 % sand and 5 % sea over 1,900
 * tones, while the old 52-76 % band held only the sidewalk and the near kerb
 * (5.7 % sand).
 */
const BANDS = [
  { name: 'left', x: 0, y: 0.38, width: 0.2, height: 0.24 },
  { name: 'right', x: 0.8, y: 0.42, width: 0.2, height: 0.33 },
];

/** The two verges, read from the map's own drawing buffer and classified. */
async function groundBands(): Promise<Array<{ name: string; stats: BandStats }>> {
  const capture = await page.evaluate((bands) => {
    const canvas = document.querySelector('.maplibregl-canvas') as HTMLCanvasElement | null;
    if (!canvas) {
      return null;
    }
    return { data: canvas.toDataURL('image/png'), bands };
  }, BANDS);
  expect(capture, 'the page has no map canvas to measure the ground in').not.toBeNull();
  const measured = (await page.evaluate(async (shot) => {
    const image = new Image();
    image.src = shot.data;
    await image.decode();
    const canvasEl = document.createElement('canvas');
    canvasEl.width = image.width;
    canvasEl.height = image.height;
    const ctx = canvasEl.getContext('2d');
    if (!ctx) {
      return null;
    }
    ctx.drawImage(image, 0, 0);
    return shot.bands.map((band) => {
      const x = Math.round(band.x * image.width);
      const y = Math.round(band.y * image.height);
      const w = Math.round(band.width * image.width);
      const h = Math.round(band.height * image.height);
      const px = ctx.getImageData(x, y, w, h).data;
      let n = 0;
      let grass = 0;
      let sand = 0;
      let water = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      let lum = 0;
      const tones = new Set<number>();
      for (let at = 0; at < px.length; at += 4) {
        const R = px[at];
        const G = px[at + 1];
        const B = px[at + 2];
        r += R;
        g += G;
        b += B;
        lum += 0.2126 * R + 0.7152 * G + 0.0722 * B;
        tones.add((R << 16) | (G << 8) | B);
        if (G > R + 6 && G > B + 6 && G > 40) grass += 1;
        if (R > G + 2 && G > B && R > 60 && R - B > 20) sand += 1;
        if (B > R + 10 && B > G + 4) water += 1;
        n += 1;
      }
      return {
        name: band.name,
        stats: {
          pixels: n,
          grassShare: +(grass / n).toFixed(4),
          sandShare: +(sand / n).toFixed(4),
          waterShare: +(water / n).toFixed(4),
          mean: [Math.round(r / n), Math.round(g / n), Math.round(b / n)],
          luminance: +(lum / n).toFixed(1),
          tones: tones.size,
        },
      };
    });
  }, capture!)) as Array<{ name: string; stats: BandStats }> | null;
  expect(measured, 'the map canvas could not be decoded in the page').not.toBeNull();
  return measured as Array<{ name: string; stats: BandStats }>;
}

/**
 * The hour, as a RELOAD plus a fresh drive on the same seeded street.
 *
 * There are no hour chips on the landing any more, and the pref is read once
 * when the page initialises — so the switch is a load. The drive is then
 * re-entered at the same corner, which is what keeps the band comparable.
 */
async function setHour(hour: 'day' | 'dusk' | 'night', preset: PresetName): Promise<void> {
  await setDrivePrefs(page, { time: hour });
  await startDrive(page, preset);
  await groundSettled();
  await page.waitForTimeout(2_000);
}

/** The band named `name`, or a failure that says which bands there were. */
function band(
  shots: Array<{ name: string; stats: BandStats }>,
  name: string,
): BandStats {
  const found = shots.find((shot) => shot.name === name);
  expect(found, `no ${name} band was measured`).toBeDefined();
  return (found as { stats: BandStats }).stats;
}

/**
 * A band read from a SETTLED frame, or its last reading if it never settles.
 *
 * The ground textures are swapped when the hour changes, and the map repaints a
 * tile or two after it, so a read 2 s after the load can still be the previous
 * hour's light. This polls until the reading makes the caller's claim AND has
 * stopped changing between two reads, and returns that frame. A page that
 * really draws no sand still fails, on the number it read.
 */
async function measuredBand(
  name: string,
  holds: (stats: BandStats) => boolean,
  attempts = 12,
): Promise<BandStats> {
  let stats = band(await groundBands(), name);
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    await page.waitForTimeout(1_500);
    const next = band(await groundBands(), name);
    const steady =
      Math.abs(next.luminance - stats.luminance) < 1 &&
      Math.abs(next.sandShare - stats.sandShare) < 0.01 &&
      Math.abs(next.grassShare - stats.grassShare) < 0.01;
    stats = next;
    if (steady && holds(stats)) {
      return stats;
    }
  }
  return stats;
}

test('textures every ground surface the basemap carries, and says which ones', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(300_000);
  await enter(BEACH_PRESET);
  // The HUD carries the layers the map really painted, and they land when the
  // style does — AFTER the drive has started. A single read here measured an
  // empty attribute on a loaded box (0.2.922's gate, 15.0 min in) while the
  // page was still styling, so wait for the claim instead of reading the first
  // instant it could be asked. It still cannot pass without the attribute.
  await expect(page.locator('#drive-hud')).toHaveAttribute('data-ground', /grass/, {
    timeout: 60_000,
  });
  const ground = await page.locator('#drive-hud').getAttribute('data-ground');
  const painted = String(ground)
    .split(',')
    .filter((name) => name.length > 0);
  // A meadow, its blades and its water are the three the page adds and sets on
  // every style; sand needs the basemap's own beach layer, which `liberty` has.
  expect(painted).toContain('grass');
  expect(painted).toContain('blades');
  expect(painted).toContain('water');
  expect(painted).toContain('sand');
  // Nothing invented: every name is one of the surfaces this page paints.
  const known = new Set(['grass', 'park', 'sand', 'scrub', 'blades', 'water', 'river']);
  expect(painted.filter((name) => !known.has(name))).toEqual([]);
});

test('paints sand at a beach, and tones it for dusk instead of drawing noon after dark', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(600_000);
  // A LOADED page, not a second roam on the one the previous test drove: the
  // two are not the same frame on this bench. MEASURED (2026-12-05, 0.2.927): a
  // roam started seconds after another on the same page drew the coarse beach
  // polygon over the whole street — the left band 100 % sand at luminance 181,
  // both bands textured — and it was still that frame 55 s later, while a
  // reloaded page at the same corner and the same camera (`data-camera`
  // identical, 21.43/85/658) drew the 48.4 % shore over 654 tones in 1-4 s.
  // `setHour` reloads, which is exactly that fresh page.
  await setHour('day', BEACH_PRESET);
  const day = await measuredBand('left', isBeachBand);
  // MEASURED on 0.2.924 at this suite's 1280x720, read from the map's canvas:
  // 48.4 % of the left band is sand over 654 distinct tones, and it is sand at
  // luminance 108 with warmth (R - B) 21. A flat `fill-color` beach is one tone
  // and no sand at all, and the coarse polygon is ALL sand (100 % at luminance
  // 181 — see `isBeachBand`), so these three separate a beach from both.
  expect(day.sandShare, 'the beach was not drawn as sand').toBeGreaterThan(0.2);
  expect(
    day.sandShare,
    'the band is sand and nothing else — that is the coarse polygon, not a shore',
  ).toBeLessThan(0.9);
  expect(day.tones, 'the beach band has no texture in it').toBeGreaterThan(400);

  await setHour('dusk', BEACH_PRESET);
  const dusk = await measuredBand(
    'left',
    (stats) => stats.tones > 400 && stats.luminance < day.luminance * 0.95,
  );
  // MEASURED, day -> dusk on the same band: luminance 108.2 -> 89.2 (a 13 %
  // drop) and warmth (R - B) 21 -> 41. Before the tint the two frames were
  // pixel-identical.
  expect(dusk.luminance, 'dusk is not dimmer than the day it replaced').toBeLessThan(
    day.luminance * 0.95,
  );
  expect(
    dusk.mean[0] - dusk.mean[2],
    'dusk is not warmer than the day it replaced',
  ).toBeGreaterThan(day.mean[0] - day.mean[2] + 4);

  // And back: daylight is not a state the page can only enter once.
  await setHour('day', BEACH_PRESET);
  const back = await measuredBand('left', isBeachBand);
  expect(Math.abs(back.sandShare - day.sandShare)).toBeLessThan(0.03);
  expect(Math.abs(back.luminance - day.luminance)).toBeLessThan(2);
});

test('paints a meadow at a park, and tones that for dusk too', async () => {
  test.skip(!seeded, 'this shell has no drive_roads command — deploy a build that has it');
  test.setTimeout(420_000);
  // A loaded page, for the reason the test above gives: a second roam on one
  // page can keep the frame the previous drive left it on.
  await setHour('day', PARK_PRESET);
  const day = await measuredBand(
    'right',
    (stats) => stats.grassShare > 0.1 && stats.tones > 500,
  );
  // MEASURED on 0.2.924 at 1280x720, read from the map's canvas: 13.3 % of the
  // right band is grass over 2,130 tones, and the same meadow read 13.3 % on two
  // separate loads (23.7 % / 2,540 was the 1440x1000 screenshot frame).
  expect(day.grassShare, 'the park was not drawn as grass').toBeGreaterThan(0.1);
  expect(day.tones, 'the meadow band has no texture in it').toBeGreaterThan(500);

  await setHour('dusk', PARK_PRESET);
  const dusk = await measuredBand(
    'right',
    (stats) => stats.tones > 500 && stats.luminance < day.luminance * 0.95,
  );
  // MEASURED, day -> dusk: luminance 90.3 -> 68.7 (a 24 % drop), warmth -4 -> 31.
  expect(dusk.luminance, 'the meadow was not toned for dusk').toBeLessThan(
    day.luminance * 0.95,
  );
  expect(
    dusk.mean[0] - dusk.mean[2],
    'the meadow is no warmer at dusk than at noon',
  ).toBeGreaterThan(day.mean[0] - day.mean[2] + 4);
});
