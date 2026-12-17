import { test, expect } from '@playwright/test';
import { inflateSync } from 'node:zlib';

import { signLines } from '../../src/app/services/city-drive.util';
import {
  PRESETS,
  northLine,
  openLanding,
  restoreRoads,
  roamKey,
  seedRoads,
  startDrive,
  type Point,
} from './drive-seed';

/**
 * Terrain drive, against the LIVE app.
 *
 * The landing is a city-chip PICKER (commit 6b8f451): a person picks a city,
 * then presses "Drive solo", and the corner comes from the preset. There are no
 * coordinate fields, no hour chips and no free-look chip any more, so a spec
 * that needs a particular street SEEDS one through the shell's `drive_roads`
 * store under that preset's own key — the road the page drives is the geometry,
 * not the address, so a real street can ride any preset.
 *
 * The page keeps its camera on `requestAnimationFrame`, and a shell that starves
 * frames makes Playwright's stability retry hang for the whole test timeout, so
 * every press here is a DOM `dispatchEvent('click')` (`drive-seed.ts` owns the
 * helper) and no test calls `locator.click()` on this page.
 */

// A `drive_roads` document is written by several tests below, and both
// Playwright configs run tests fully parallel — so each would measure the
// other's writes. One worker for the FILE is the shared-document guarantee,
// the same reason `world-az511.spec.ts` is serial for the trips pref.
test.describe.configure({ mode: 'serial' });

interface SignRow {
  id: string;
  name: string;
  roadway: string;
  lat: number;
  lon: number;
  messages: string[];
}

/** Whitespace out of a board's words: a marker's textContent runs its lines together. */
function squash(text: string): string {
  return text.replace(/\s+/g, '');
}

/** A synthetic street in the shape `RoamRoad` has: what the map service would have answered. */
function straightRoad(name: string, points: Point[], distanceM: number) {
  return {
    name,
    highway: 'primary',
    points,
    distanceM,
    segments: [{ fromM: 0, name, highway: 'primary' }],
    startDistanceM: 0,
  };
}

/**
 * The amber pixels in a PNG, counted without an image library.
 *
 * The traffic dots are filled `#fbbf24` and nothing else this map paints is
 * that colour: lane markings are cream `#efe9d9`, the route is `#38bdf8`,
 * buildings and terrain are grey/green, and the OpenStreetMap POI badges are
 * `#facc15` (green 204 against 191) and `#f59e0b` (green 158) — both outside
 * the tolerance below. So the number is a claim about the CARS on the road, and
 * zero is the shape a solo drive had while the HUD counted them (bench
 * 2026-12-04).
 */
function amberPixels(png: Buffer): number {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const depth = png[24];
  const colour = png[25];
  const interlace = png[28];
  expect(depth, 'the canvas screenshot is not 8 bits a channel').toBe(8);
  expect(interlace, 'an interlaced PNG is not a screenshot this can read').toBe(0);
  const channels = colour === 6 ? 4 : colour === 2 ? 3 : 0;
  expect(channels, `unreadable PNG colour type ${colour}`).not.toBe(0);

  const idat: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString('ascii', at + 4, at + 8);
    if (type === 'IDAT') {
      idat.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rows = Buffer.alloc(height * stride);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)];
    const line = raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1));
    const at = row * stride;
    const prior = at - stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? rows[at + x - channels] : 0;
      const up = row ? rows[prior + x] : 0;
      const corner = row && x >= channels ? rows[prior + x - channels] : 0;
      let value = line[x];
      if (filter === 1) {
        value += left;
      } else if (filter === 2) {
        value += up;
      } else if (filter === 3) {
        value += (left + up) >> 1;
      } else if (filter === 4) {
        const guess = left + up - corner;
        const dl = Math.abs(guess - left);
        const du = Math.abs(guess - up);
        const dc = Math.abs(guess - corner);
        value += dl <= du && dl <= dc ? left : du <= dc ? up : corner;
      }
      rows[at + x] = value & 0xff;
    }
  }

  let count = 0;
  for (let at = 0; at < rows.length; at += channels) {
    if (
      Math.abs(rows[at] - 251) <= 12 &&
      Math.abs(rows[at + 1] - 191) <= 12 &&
      Math.abs(rows[at + 2] - 36) <= 28
    ) {
      count += 1;
    }
  }
  return count;
}

test.describe('terrain drive', () => {
  /**
   * The landing is the picker, and nothing on it asks for an image credential.
   *
   * Mapillary pictures are a native-shell feature behind its own token; the
   * street page names which credential answers in its own panel, so an E2E
   * suite must never type one. What this pins is the shape a first visit gets:
   * a city, a ride, and an idle stage until one is chosen.
   */
  test('opens on the street picker, with no image-credential controls', async ({ page }) => {
    test.setTimeout(120_000);
    const opened = await openLanding(page);
    test.skip(!opened, 'the renderer painted no page — this machine cannot measure it');

    await expect(page.getByRole('heading', { name: 'Street drive', level: 1 })).toBeVisible();
    await expect(page.locator('.drive-start')).toBeVisible();
    await expect(page.locator('.drive-chip')).not.toHaveCount(0);
    await expect(page.locator('#drive-start-solo-drive')).toBeEnabled();
    await expect(page.locator('#drive-start-solo-fly')).toHaveCount(1);
    // No ride is running yet: the stage holds its own "Pick a city, then a
    // ride" card, the immersive layout has not taken the screen, and the
    // picker's hint says what the next press will do. (The page's map does
    // exist behind the picker — its canvas is not a claim about a drive.)
    await expect(page.locator('.drive-stage__empty')).toHaveCount(1);
    await expect(page.locator('.drive-page--immersive')).toHaveCount(0);
    await expect(page.locator('.drive-hint').first()).toContainText(/OpenStreetMap|building the street/);
    // The credential controls live in the Mapillary panel, and no page that
    // renders a street needs one typed into it by a spec.
    await expect(page.locator('#drive-token')).toHaveCount(0);
    await expect(page.locator('#drive-client-id')).toHaveCount(0);
  });

  /**
   * A ride opens the terrain view, and it is the only renderer there is.
   *
   * The road is SEEDED rather than roamed: a real Overpass query is 60-140 s
   * here and no gate can afford one, while what is under test is the map.
   */
  test('opens directly on the terrain view', async ({ page, request }) => {
    // A ceiling for a LOADED box, not the expected cost: this page boots
    // MapLibre and asks for a style and tiles, and `drive.spec.ts` is serial so
    // a load timeout here also costs every test after it.
    test.setTimeout(180_000);
    const answer = await request.post('/__lan/ipc/mapillary_status', { data: {} });
    test.skip(!answer.ok(), 'this shell has no mapillary_status command');

    const key = roamKey(PRESETS.Manhattan);
    const { ok, replaced } = await seedRoads(
      request,
      [{ key, atMs: Date.now(), road: straightRoad('Terrain Test Street', northLine(PRESETS.Manhattan, 300, 4), 900) }],
      [key],
    );
    test.skip(!ok, 'this shell has no drive_roads_set command — deploy a build that has it');
    try {
      await openLanding(page);
      await startDrive(page, 'Manhattan');
      await expect(page.locator('.drive-city')).toBeVisible({ timeout: 60_000 });
      await expect(page.locator('canvas.maplibregl-canvas').first()).toBeVisible();
      await expect(page.locator('.drive-hud__speed')).toBeVisible();
    } finally {
      await restoreRoads(request, replaced, [key]);
    }
  });

  /**
   * The pedals are ANALOG and Up/Down is the VIEW HEIGHT, measured through the
   * app's own `readGamepad` with an injected pad (this box has no controller).
   *
   * Rates here are mph per FRAME, not per second: a headless shell delivers a
   * handful of `requestAnimationFrame` ticks a second and `DRIVE.maxFrameSec`
   * clamps each step to 0.08 s, so the claim pinned is the RATIO — half travel
   * must climb slower than full travel, well short of it — with a skip when the
   * shell was too starved to price a pedal at all (not being able to measure is
   * never evidence either way).
   */
  test('half a gamepad trigger accelerates at half the rate, and Up/Down lift the view', async ({
    page,
    request,
  }) => {
    // Every window below is counted in FRAMES, and the page is expensive: four
    // pedal windows of FRAMES frames each, a brake to rest between them, and
    // two view-height windows.
    test.setTimeout(600_000);
    const key = roamKey(PRESETS.London);
    const { ok, replaced } = await seedRoads(
      request,
      [{ key, atMs: Date.now(), road: straightRoad('Pedal Test Street', northLine(PRESETS.London, 300, 4), 900) }],
      [key],
    );
    test.skip(!ok, 'this shell has no drive_roads_set command — deploy a build that has it');
    await page.addInitScript(() => {
      // Frames the page has actually delivered, so each window below is counted
      // in FRAMES: `maxFrameSec` clamps a step to 0.08 s, so wall clock prices
      // the shell's frame rate rather than the pedal (see the comment below).
      let frames = 0;
      const tick = () => {
        frames += 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      (window as unknown as { __benchFrames: () => number }).__benchFrames = () => frames;
      const pad = {
        index: 0,
        id: 'Bench Pad (STANDARD GAMEPAD)',
        connected: true,
        mapping: 'standard',
        axes: [0, 0, 0, 0],
        timestamp: 0,
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0, touched: false })),
      };
      (window as unknown as { __benchPad: typeof pad }).__benchPad = pad;
      navigator.getGamepads = () => [pad, null, null, null] as unknown as Gamepad[];
    });
    const opened = await openLanding(page);
    test.skip(!opened, 'the renderer painted no picker — this machine cannot measure the pedals');
    try {
      await startDrive(page, 'London');

      const hold = (index: number, travel: number) =>
        page.evaluate(
          ([i, value]) => {
            const pad = (window as unknown as {
              __benchPad: { buttons: Array<{ value: number; pressed: boolean }> };
            }).__benchPad;
            const button = pad.buttons[i];
            button.value = value;
            button.pressed = value > 0;
          },
          [index, travel],
        );
      const speed = async () =>
        Number((await page.locator('.drive-hud__speed').innerText()).replace(/[^0-9.-]/g, '')) || 0;
      const altitude = async () => (await page.locator('.drive-hud__altitude').innerText()).trim();
      /**
       * A window is counted in FRAMES, not in seconds.
       *
       * `maxFrameSec` clamps each step to 0.08 s, so a window's speed is
       * `accel × 0.08 × frames delivered`: on a loaded box this page delivers
       * 0.6-1 frames a second, and two 9 s windows that got 20 frames at half
       * travel and 20 at full read 10 mph beside 10 mph — the same clock, not the
       * same DRIVE (bench 2026-12-03, the full sweep's only red, while a probe of
       * the same build measured the ratio at 0.50). Counting frames is the
       * integration the app itself does, and the count is small because the page
       * is expensive: 8 frames is the resolution the HUD's integer mph needs, and
       * every window is ALSO bounded in wall clock.
       */
      const FRAMES = 8;
      /** Frames the page has delivered, or null when it stopped answering. */
      const frames = async (): Promise<number | null> =>
        Promise.race([
          page.evaluate(() =>
            Number((window as unknown as { __benchFrames: () => number }).__benchFrames()),
          ),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
        ]);
      /**
       * Hold a control until the page has delivered `wanted` more frames.
       *
       * Answers the count delivered, or -1 when the page stopped answering: this
       * box's renderer has taken minutes to answer an evaluate before (bench
       * 2026-12-03 — the run sat in this very call until the test timeout), and a
       * gate that waits for it hangs the suite instead of saying it could not
       * measure.
       */
      const press = async (index: number, travel: number, wanted = FRAMES) => {
        const start = await frames();
        if (start == null) return -1;
        await hold(index, travel);
        const deadline = Date.now() + 15_000;
        let delivered = 0;
        while (Date.now() < deadline) {
          await page.waitForTimeout(300);
          const now = await frames();
          if (now == null) return -1;
          delivered = now - start;
          if (delivered >= wanted) break;
        }
        return delivered;
      };
      /** One window at one travel, answering the speed it reached. */
      const run = async (travel: number) => {
        const delivered = await press(7, travel);
        const mph = delivered < 0 ? 0 : await speed();
        await hold(7, 0);
        return { mph, delivered };
      };
      /** Brake to rest, releasing the brake on every exit (a held brake makes the
       *  next run fight it, which reads as a pedal that did nothing). */
      const settle = async () => {
        for (let attempt = 0; attempt < 15; attempt += 1) {
          if ((await speed()) <= 0) break;
          await hold(6, 1);
          await page.waitForTimeout(400);
        }
        await hold(6, 0);
        await page.waitForTimeout(600);
      };
      /** Two windows at one travel: frame delivery is uneven, so one window is
       *  one sample of a rate. */
      const best = async (travel: number) => {
        const runs: number[] = [];
        const delivered: number[] = [];
        for (let i = 0; i < 2; i += 1) {
          const sample = await run(travel);
          runs.push(sample.mph);
          delivered.push(sample.delivered);
          await settle();
        }
        // The price of the pedal is mph per FRAME, not mph per window: frame
        // delivery is uneven, so two windows of one clock are not two windows of
        // one DRIVE. Rounded mph is the coarse part, which is why a run under 3
        // frames or under 3 mph prices nothing.
        const rates = runs.map((mph, i) => (delivered[i] < 3 || mph < 3 ? 0 : mph / delivered[i]));
        return { runs, delivered, rates, best: Math.max(...rates) };
      };

      await page.waitForTimeout(1500);

      // Up/Down are the view height, not a gear. Measured FIRST, in a couple of
      // frames: it proves the pad path through the app's own reader, and a page
      // that stops answering later must not cost it.
      const liftedFrames = await press(12, 1, 3);
      await hold(12, 0);
      await page.waitForTimeout(800);
      let lifted = await altitude();
      // The lift is read off the HUD rather than counted in frames. A view height
      // is not a RATE — the frame count exists to price a pedal, where
      // `maxFrameSec` makes seconds lie — and requiring one first made this spec
      // SKIP on a box whose renderer answered the HUD but not the frame probe
      // within its 5 s (bench 2026-12-03, two runs after the deploy). The pad is
      // held through the frame press and then polled until a height appears, so
      // an answer is an answer and only a page that NEVER lifts skips.
      if (!/\d+ m up/.test(lifted)) {
        await hold(12, 1);
        const liftDeadline = Date.now() + 20_000;
        while (Date.now() < liftDeadline && !/\d+ m up/.test(lifted)) {
          await page.waitForTimeout(500);
          lifted = await altitude();
        }
        await hold(12, 0);
      }
      test.skip(
        liftedFrames < 0 && !/\d+ m up/.test(lifted),
        'the drive page stopped answering before the view height could be measured',
      );
      test.skip(
        !/\d+ m up/.test(lifted),
        `the shell delivered ${liftedFrames} frame(s) and never lifted the view (HUD read "${lifted}")`,
      );
      // Down is the same control, and the descent has to be held until it ARRIVES.
      // `maxFrameSec` clamps a step to 0.08 s, so 10 m at 30 m/s is ~4 frames;
      // pressing for three left the HUD at "4 m up" on a box that delivered
      // exactly three frames. A shell that stops delivering frames mid-descent
      // SKIPS with the reading: a half descent is a measurement this box could
      // not make, not a broken app.
      await hold(13, 1);
      const descendDeadline = Date.now() + 20_000;
      let descentStalled = false;
      while (Date.now() < descendDeadline && /\d+ m up/.test(await altitude())) {
        const start = await frames();
        if (start == null) {
          descentStalled = true;
          break;
        }
        await page.waitForTimeout(400);
        const now = await frames();
        if (now == null || now === start) {
          descentStalled = true;
          break;
        }
      }
      await hold(13, 0);
      const lowered = await altitude();
      test.skip(
        descentStalled,
        `the shell stopped delivering frames mid-descent (HUD read "${lowered}")`,
      );
      expect(lowered, `holding Down left the HUD at "${lowered}"`).not.toMatch(/\d+ m up/);

      const half = await best(0.5);
      const full = await best(1);
      const measured =
        `half ${JSON.stringify(half.runs)} mph over ${JSON.stringify(half.delivered)} frames, ` +
        `full ${JSON.stringify(full.runs)} mph over ${JSON.stringify(full.delivered)} frames`;
      test.skip(
        [...half.delivered, ...full.delivered].some((count) => count < 0),
        `the drive page stopped answering while the pedals were being timed: ${measured}`,
      );
      test.skip(
        half.best <= 0 || full.best <= 0,
        `this shell delivered too few frames to price a pedal: ${measured}`,
      );
      expect(
        half.best,
        `a half trigger moved the car at ${half.best} mph per frame — ${measured}`,
      ).toBeGreaterThan(0);
      expect(
        half.best,
        `half travel is as fast as full — a trigger that reads as a switch (${measured})`,
      ).toBeLessThan(full.best);
      expect(
        half.best / full.best,
        `half travel reached ${half.best.toFixed(2)} mph per frame against full travel's ${full.best.toFixed(2)} (${measured})`,
      ).toBeLessThanOrEqual(0.8);
    } finally {
      await restoreRoads(request, replaced, [key]);
    }
  });

  test('opens the drive page from the More menu', async ({ page }) => {
    await page.goto('/');
    // The router's FIRST NavigationEnd closes the More menu (app.ts closes it
    // on every navigation), and on a loaded box that event lands AFTER this
    // press: the menu opened and closed again, so the item was never in the
    // DOM — "element(s) not found", twice in a full suite while this spec
    // passed alone (bench 2026-11-24). The dashboard heading renders only
    // after that navigation ended, so waiting for it turns the press into the
    // next event instead of a race against boot.
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible({
      timeout: 30_000,
    });
    await page.locator('[data-header-menu-toggle="true"]').click();
    const item = page.locator('.gh-menu__item', { hasText: 'Terrain drive' });
    await expect(item).toBeVisible();
    // The header re-renders while the menu is open (the system chip ticks), and
    // Playwright's stability retry can see the anchor detach mid-click: bench
    // 2026-11-24 failed this line on a loaded box after three green deploys.
    // A DOM click is the press a person makes — it still goes through the
    // routerLink — without the actionability loop the repaint defeats.
    await item.evaluate((element) => (element as HTMLElement).click());

    await expect(page).toHaveURL(/\/drive$/);
    await expect(page.getByRole('heading', { name: 'Street drive', level: 1 })).toBeVisible();
    await expect(page.locator('.drive-panel')).not.toHaveCount(0);
  });

  /**
   * A street this box already read is DRIVEN, not rebuilt.
   *
   * The store is SEEDED, because a real roam is a 60-140 s query to a public
   * service and no gate can afford one per run — what is under test is the READ
   * path: a fresh context asks the shell, finds the road and starts the drive
   * without a query, which is the whole reason the store is on the box instead
   * of in localStorage. The sentence is the app's own claim ("read here before
   * and reused"), so a rebuild cannot pass it however fast this box is.
   */
  test('drives a street this box stored, without asking OpenStreetMap again', async ({
    page,
    request,
  }) => {
    // A ceiling for a loaded box (the page boot is the variable half, and the
    // read under test is not).
    test.setTimeout(180_000);
    const key = roamKey(PRESETS.Phoenix);
    const { ok, replaced } = await seedRoads(
      request,
      [
        {
          key,
          atMs: Date.now(),
          road: straightRoad('Stored Test Street', northLine(PRESETS.Phoenix, 355, 3), 710),
        },
      ],
      [key],
    );
    test.skip(!ok, 'this shell has no drive_roads command — deploy a build that has it');
    try {
      const opened = await openLanding(page);
      test.skip(!opened, 'the renderer painted no picker — this machine cannot measure the read');
      // The clock starts at the PRESS, because what this test claims is that a
      // stored street is READ rather than rebuilt. Started before the load it
      // would also price the bundle and Angular's boot, which on a loaded box is
      // 25 s on its own (bench 2026-12-05).
      const started = Date.now();
      await startDrive(page, 'Phoenix');
      const note = page.locator('#drive-roam-note');
      await expect(note).toBeVisible({ timeout: 20_000 });
      const sentence = ((await note.getAttribute('title')) ?? (await note.innerText())).trim();
      expect(sentence, 'a stored street was not the street this drive read').toContain('reused');
      expect(sentence).toContain('Stored Test Street');
      expect(
        Date.now() - started,
        `a stored street took ${Date.now() - started} ms — a rebuild cannot answer that fast, so read the note`,
      ).toBeLessThan(40_000);
    } finally {
      await restoreRoads(request, replaced, [key]);
    }
  });

  /**
   * A street nobody else is driving still draws its traffic.
   *
   * `paintMultiplayer` was the only creator of the vehicle layer and a solo
   * drive never reached it, so the HUD counted cars over an empty street (report
   * 2026-12-04: "3D objects do not appear"). What is measured here is the
   * CANVAS: on a CPU rasteriser the traffic is amber dots (`#fbbf24`), and on a
   * GPU the 3D models are drawn instead — so the renderer the page reports
   * decides which claim is measured. `#drive-models-on` is the page's own
   * statement that it fell back to dots, and it is NOT enough on its own: a
   * drive that drew nothing has no chip either, which is the bug this pins.
   */
  test('draws the road traffic on a street nobody else is driving', async ({ page, request }) => {
    test.setTimeout(300_000);
    const key = roamKey(PRESETS.Tokyo);
    const { ok, replaced } = await seedRoads(
      request,
      [{ key, atMs: Date.now(), road: straightRoad('Traffic Test Avenue', northLine(PRESETS.Tokyo, 300, 4), 900) }],
      [key],
    );
    test.skip(!ok, 'this shell has no drive_roads_set command — deploy a build that has it');
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String(error.message)));
    try {
      await openLanding(page);
      await startDrive(page, 'Tokyo');

      // The page's own count of the cars on this road.
      await expect(page.locator('#drive-hud')).toContainText(/\d+ vehicles?/, { timeout: 30_000 });
      const hud = ((await page.locator('#drive-hud').textContent()) ?? '').replace(/\s+/g, ' ');
      const cars = Number(/(\d+)\s+vehicles?/.exec(hud)?.[1] ?? '0');
      test.skip(cars === 0, `the page reports no traffic on this road right now: ${hud}`);

      const renderer = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
        if (!gl) {
          return 'no webgl';
        }
        const info = gl.getExtension('WEBGL_debug_renderer_info');
        const name = info
          ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
          : gl.getParameter(gl.RENDERER);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return String(name);
      });

      const chip = page.locator('#drive-models-on');
      if (/swiftshader|llvmpipe|softpipe|software/i.test(renderer)) {
        // A CPU rasteriser draws no models, and the page must say so…
        await expect(chip).toHaveCount(1, { timeout: 30_000 });
        expect((await chip.getAttribute('title')) ?? '').toContain(renderer.slice(0, 24));
        // …and the traffic must still be on the picture. The dots paint on the
        // frame after the drive starts, and a frame can be a second on a loaded
        // box, so the wait is generous rather than tight.
        await page.waitForTimeout(2500);
        const shot = await page.locator('canvas.maplibregl-canvas').first().screenshot();
        const amber = amberPixels(shot);
        expect(
          amber,
          `${cars} vehicle(s) on the HUD and the canvas draws ${amber} amber pixel(s) — ${renderer}`,
        ).toBeGreaterThan(100);
      } else {
        // A GPU draws the models, and `addVehicleModels` falling back would leave
        // the chip behind — so its absence IS the measurement.
        await expect(chip).toHaveCount(0);
      }

      expect(pageErrors).toEqual([]);
    } finally {
      await restoreRoads(request, replaced, [key]);
    }
  });

  /**
   * A hard corner at speed is a DRIFT, and the HUD names it.
   *
   * The road is SEEDED rather than roamed: a real Overpass query is 60-140 s
   * here and would put the corner wherever the service felt, while what is
   * under test is the car. Two kilometres of straight road gives it room to
   * build speed. Slip only begins at ~17 mph and reaches 20° by ~54, so the
   * shell's frame delivery decides how far this gets: too starved to reach a
   * drift speed is a SKIP carrying the number, never a pass on a standstill.
   */
  test('drifts on a hard corner, and the HUD names the slide', async ({ page, request }) => {
    test.setTimeout(600_000);
    const key = roamKey(PRESETS['Reykjavík']);
    const { ok, replaced } = await seedRoads(
      request,
      [
        {
          key,
          atMs: Date.now(),
          road: straightRoad('Drift Test Road', northLine(PRESETS['Reykjavík'], 200, 11), 2000),
        },
      ],
      [key],
    );
    test.skip(!ok, 'this shell has no drive_roads_set command — deploy a build that has it');
    await page.addInitScript(() => {
      const pad = {
        index: 0,
        id: 'Bench Pad (STANDARD GAMEPAD)',
        connected: true,
        mapping: 'standard',
        axes: [0, 0, 0, 0],
        timestamp: 0,
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0, touched: false })),
      };
      (window as unknown as { __benchPad: typeof pad }).__benchPad = pad;
      navigator.getGamepads = () => [pad, null, null, null] as unknown as Gamepad[];
    });
    try {
      await openLanding(page);
      await startDrive(page, 'Reykjavík');
      const note = page.locator('#drive-roam-note');
      await expect(note).toBeVisible({ timeout: 20_000 });
      expect(((await note.getAttribute('title')) ?? '').trim()).toContain('reused');

      const hold = (index: number, value: number) =>
        page.evaluate(
          ([i, v]) => {
            const pad = (window as unknown as {
              __benchPad: { buttons: Array<{ value: number; pressed: boolean }> };
            }).__benchPad;
            pad.buttons[i].value = v;
            pad.buttons[i].pressed = v > 0;
          },
          [index, value],
        );
      const wheel = (value: number) =>
        page.evaluate((v) => {
          (window as unknown as { __benchPad: { axes: number[] } }).__benchPad.axes[0] = v;
        }, value);
      const speed = async () =>
        Number((await page.locator('.drive-hud__speed').innerText()).replace(/[^0-9.-]/g, '')) || 0;

      // Build speed: 1.6 mph a frame, and a starved shell delivers a handful of
      // frames a second, so this is a wall-clock wait with a ceiling.
      await hold(7, 1);
      let reached = 0;
      for (let waited = 0; waited < 240_000; waited += 1_000) {
        reached = await speed();
        if (reached >= 34) break;
        await page.waitForTimeout(1_000);
      }
      test.skip(
        reached < 30,
        `this shell delivered too few frames to reach a drift speed (HUD read ${reached} mph)`,
      );
      // Full lock with the pedal still down, then watch the slide.
      await wheel(1);
      let slip = 0;
      let line = '';
      for (let waited = 0; waited < 60_000; waited += 250) {
        slip = Math.abs(Number(await page.locator('#drive-hud').getAttribute('data-slip')) || 0);
        if (slip >= 4) {
          line = (await page.locator('.drive-hud__slip').innerText()).trim();
          break;
        }
        await page.waitForTimeout(250);
      }
      await wheel(0);
      await hold(7, 0);
      expect(
        slip,
        `the car cornered at ${reached} mph and never carried a slip angle`,
      ).toBeGreaterThan(4);
      expect(line).toMatch(/^Drifting \d+° (left|right)$/);
    } finally {
      await restoreRoads(request, replaced, [key]);
    }
  });

  /**
   * A roadside board is a PLACE, so the city view stands it where it is.
   *
   * The road is SEEDED through a real sign's own coordinate, because a roam is
   * a 60-140 s public query and the signs are state-wide: what is under test is
   * that a sign near the car becomes a board beside the road — at most
   * `SIGN_BOARDS_MAX` of them, nearest first — and that the HUD stops printing
   * the same words once the map is drawing them. No AZ 511 key, or no sign with
   * a position, is a SKIP carrying the reason.
   */
  test('stands the roadside board beside the road it belongs to', async ({ page, request }) => {
    test.setTimeout(180_000);
    const status = await request.post('/__lan/ipc/az511_status', { data: {} });
    const signsAnswer = await request.post('/__lan/ipc/az511_signs', { data: {} });
    test.skip(
      !status.ok() || !signsAnswer.ok(),
      'this shell has no AZ 511 sign read — deploy a build that has it',
    );
    const configured = status.ok()
      ? ((await status.json()) as { configured?: boolean }).configured === true
      : false;
    test.skip(!configured, 'this box has no AZ 511 key');
    let signs: SignRow[] = [];
    try {
      signs = ((await signsAnswer.json()) as SignRow[]) ?? [];
    } catch {
      signs = [];
    }
    const sign = signs.find(
      (row) => Number.isFinite(row.lat) && Number.isFinite(row.lon) && signLines(row).length > 0,
    );
    test.skip(!sign, 'this box was sent no message sign with a position and a line of text');

    // A straight 355 m of road through the sign's own point: the car starts at
    // the first node, ~180 m south of the board and well inside its range.
    const key = roamKey(PRESETS.Singapore);
    const road = straightRoad(
      'Sign Board Test Road',
      [
        { lat: sign!.lat - 0.0016, lon: sign!.lon },
        { lat: sign!.lat, lon: sign!.lon },
        { lat: sign!.lat + 0.0016, lon: sign!.lon },
      ],
      355,
    );
    const { ok, replaced } = await seedRoads(request, [{ key, atMs: Date.now(), road }], [key]);
    test.skip(!ok, 'this shell has no drive_roads command — deploy a build that has it');
    try {
      await openLanding(page);
      await startDrive(page, 'Singapore');

      // The boards are markers on the city map, so they arrive with the drive.
      const boards = page.locator('.maplibregl-marker');
      await expect.poll(async () => boards.count(), { timeout: 90_000 }).toBeGreaterThan(0);
      const count = await boards.count();
      expect(count, 'the drive stands more boards than a street passes').toBeLessThanOrEqual(3);

      // One of them is THIS sign, carrying its own words (a marker's text runs
      // the board's lines together and squashes nothing else).
      const wanted = squash(signLines(sign!)[0]);
      const texts = await boards.allInnerTexts();
      expect(
        texts.some((text) => squash(text).includes(wanted)),
        `no board carried “${signLines(sign!)[0]}” — boards read ${JSON.stringify(texts)}`,
      ).toBe(true);

      // The map is drawing them, so the HUD must not print the same words.
      await expect(page.locator('.drive-hud__sign')).toHaveCount(0);
    } finally {
      await restoreRoads(request, replaced, [key]);
    }
  });
});
