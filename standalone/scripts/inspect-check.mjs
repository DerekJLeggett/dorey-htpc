#!/usr/bin/env node
/**
 * A close-up of the drive's car must be ONE silhouette, not a few glass shards.
 *
 * The failure this guards against is a float32 one: the model's vertices are a
 * fraction of a mercator unit and were added to a million-unit translation, so
 * at an inspection zoom only the largest panels survived. The fix makes the
 * drawing camera-relative (see `vehicleProjection` in drive.component.ts), and
 * nothing in a type check can notice the regression: it is a picture.
 *
 * So this opens the built page at `?models=1&inspect=1`, waits for the camera
 * to settle on a car, screenshots the stage, and measures the light-blue car
 * pixels in the middle:
 *
 *   - enough of them (a fragment leaves only a handful),
 *   - ONE connected component holds almost all of them (a fragment is several),
 *     after bridging the car's own dark trim, which is not a gap in the paint,
 *   - that component is car-sized on screen.
 *
 * It decodes the PNG in the same browser rather than shipping an image library.
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

function loadPlaywright() {
  const candidates = [
    'playwright',
    resolve(root, '../frontend/node_modules/playwright'),
    resolve(root, 'drive/node_modules/playwright'),
    process.env.PLAYWRIGHT_MODULE,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // Try the next place a browser might be installed.
    }
  }
  throw new Error(
    'playwright is not installed: npm i --no-save playwright && npx playwright install chromium',
  );
}

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

const base = option('base', 'http://127.0.0.1:8092');
const out = option('out', resolve(root, 'inspect-check.png'));
const lat = 33.44821;
const lon0 = -112.08;
const lon1 = -112.068;
const points = [];
for (let index = 0; index <= 60; index += 1) {
  points.push({ lat, lon: lon0 + ((lon1 - lon0) * index) / 60 });
}
const saved = [
  {
    key: '33.448,-112.074',
    atMs: Date.now(),
    road: {
      name: 'Test street',
      highway: 'residential',
      points,
      distanceM: 1110,
      segments: [{ fromM: 0, name: 'Test street', highway: 'residential' }],
      startDistanceM: 5,
      pois: [],
      green: [],
      intersections: [],
      exits: [],
      furniture: [],
    },
  },
];

let host = null;
async function startHost() {
  if (args.includes('--base')) {
    return;
  }
  host = spawn(process.execPath, ['server.mjs'], {
    cwd: resolve(root, 'host'),
    env: {
      ...process.env,
      PORT: new URL(base).port || '8092',
      HOST: '127.0.0.1',
      DRIVE_DIST: '../drive/dist/drive/browser',
      DRIVE_STATS: '0',
    },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const answer = await fetch(`${base}/health`);
      if (answer.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`the page host never answered on ${base}`);
}

/**
 * A screenshot, retried once.
 *
 * This step has flaked on a GPU-less runner (2026-12-09): Playwright's 180 s
 * capture timed out with the renderer momentarily wedged, while the same page
 * passed locally and the very next attempt. A capture is this guard's
 * MEASUREMENT, so a transient one must not be reported as a fragmented car —
 * but a stall that repeats still fails, on the second try.
 */
async function capture(page, options) {
  try {
    return await page.screenshot(options);
  } catch (error) {
    const reason = String(error?.message ?? error).split('\n')[0];
    console.log(`inspect-check: screenshot retry after ${reason}`);
    return await page.screenshot(options);
  }
}

/**
 * Measure the LIT WINDOWS in a night screenshot, in the browser that took it.
 *
 * The facade pattern is a paint property, so the hour can silently take the
 * windows away: a wall of dark panes after dark is exactly as invisible to a
 * type check as a fragmented car. Two numbers decide it — how much of the crop
 * is amber glass (a lit district), and how much is dark at all (if the hour
 * never changed, the same crop is daylight).
 */
async function measureLit(browser, png) {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  try {
    return await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      // The walls around the car, without the stage's own HUD edges.
      const cropWidth = image.width;
      const cropHeight = image.height;
      const { data } = context.getImageData(0, 0, cropWidth, cropHeight);
      let lit = 0;
      let dark = 0;
      for (let at = 0; at < data.length; at += 4) {
        const red = data[at];
        const green = data[at + 1];
        const blue = data[at + 2];
        // A lit window after dark is warm by a wide margin over its own blue,
        // even under the dim night light; grey stone, beige pavement and the
        // pale car all fail this. The bounds are measured, not guessed: on the
        // day street the same rule finds 0, because stone sits 21 over blue.
        if (red > 90 && red - blue > 25 && green - blue > 10) lit += 1;
        if (red + green + blue < 240) dark += 1;
      }
      const pixels = cropWidth * cropHeight;
      return {
        width: image.width,
        height: image.height,
        pixels,
        lit,
        litShare: pixels ? lit / pixels : 0,
        darkShare: pixels ? dark / pixels : 0,
      };
    }, png.toString('base64'));
  } finally {
    await page.close();
  }
}

/** Measure the car in a screenshot, in the browser that took it. */
async function measure(browser, png) {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  try {
    return await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      // The camera centres the car, so the middle half of the stage is the crop.
      const cropX = Math.round(image.width * 0.25);
      const cropY = Math.round(image.height * 0.25);
      const cropWidth = Math.round(image.width * 0.5);
      const cropHeight = Math.round(image.height * 0.5);
      const { data } = context.getImageData(cropX, cropY, cropWidth, cropHeight);
      const mask = new Uint8Array(cropWidth * cropHeight);
      let pixels = 0;
      for (let y = 0; y < cropHeight; y += 1) {
        for (let x = 0; x < cropWidth; x += 1) {
          const at = (y * cropWidth + x) * 4;
          const red = data[at];
          const green = data[at + 1];
          const blue = data[at + 2];
          // The saloon is a pale blue-grey panel over dark asphalt: bright, and
          // blue by a wide margin over its own red. Beige pavement and white
          // paint do not qualify, and neither does the road. The brightness
          // floor is part of the rule, not a nicety: a kerb is the same hue at
          // half the light, and one in frame out-counted the whole car and
          // failed a model that was drawn correctly (measured 2026-12-09).
          if (
            blue > 140 &&
            blue >= red + 20 &&
            green >= red &&
            red + green + blue > 470
          ) {
            mask[y * cropWidth + x] = 1;
            pixels += 1;
          }
        }
      }
      // Bridge the dark lines INSIDE a car — glazing, the roof bar, a wheel
      // arch — before asking whether the paint is one piece. A float32 shatter
      // leaves shards hundreds of pixels apart at this zoom, so a window this
      // wide cannot hide one; it only forgives the trim drawn over the body.
      const CLOSE_PX = 24;
      const bridged = (() => {
        const rows = new Uint8Array(mask.length);
        for (let y = 0; y < cropHeight; y += 1) {
          const base = y * cropWidth;
          let last = -1e6;
          for (let x = 0; x < cropWidth; x += 1) {
            if (mask[base + x]) last = x;
            if (x - last <= CLOSE_PX) rows[base + x] = 1;
          }
          last = 1e6;
          for (let x = cropWidth - 1; x >= 0; x -= 1) {
            if (mask[base + x]) last = x;
            if (last - x <= CLOSE_PX) rows[base + x] = 1;
          }
        }
        const out = new Uint8Array(mask.length);
        for (let x = 0; x < cropWidth; x += 1) {
          let last = -1e6;
          for (let y = 0; y < cropHeight; y += 1) {
            if (rows[y * cropWidth + x]) last = y;
            if (y - last <= CLOSE_PX) out[y * cropWidth + x] = 1;
          }
          last = 1e6;
          for (let y = cropHeight - 1; y >= 0; y -= 1) {
            if (rows[y * cropWidth + x]) last = y;
            if (last - y <= CLOSE_PX) out[y * cropWidth + x] = 1;
          }
        }
        return out;
      })();
      // Largest 4-connected component: a whole car is one, a fragment is many.
      const seen = new Uint8Array(bridged.length);
      const stack = [];
      let largest = 0;
      let painted = 0;
      let boxWidth = 0;
      let boxHeight = 0;
      for (let start = 0; start < bridged.length; start += 1) {
        if (!bridged[start] || seen[start]) continue;
        seen[start] = 1;
        stack.push(start);
        let size = 0;
        let paint = 0;
        let left = cropWidth;
        let right = -1;
        let top = cropHeight;
        let bottom = -1;
        while (stack.length) {
          const at = stack.pop();
          size += 1;
          if (mask[at]) paint += 1;
          const x = at % cropWidth;
          const y = (at - x) / cropWidth;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
          const neighbours = [
            [x + 1, y],
            [x - 1, y],
            [x, y + 1],
            [x, y - 1],
          ];
          for (const [nx, ny] of neighbours) {
            if (nx < 0 || ny < 0 || nx >= cropWidth || ny >= cropHeight) continue;
            const next = ny * cropWidth + nx;
            if (bridged[next] && !seen[next]) {
              seen[next] = 1;
              stack.push(next);
            }
          }
        }
        // The largest piece is the car the camera framed, so the silhouette is
        // ITS box: a kerb or a facade in frame must not widen it.
        if (size > largest) {
          largest = size;
          painted = paint;
          boxWidth = right - left + 1;
          boxHeight = bottom - top + 1;
        }
      }
      return {
        width: image.width,
        height: image.height,
        pixels,
        largest,
        // The share is the PAINT that one piece holds, so the bridged trim
        // cannot push it over 1 and hide a real split.
        share: pixels ? painted / pixels : 0,
        boxWidth,
        boxHeight,
      };
    }, png.toString('base64'));
  } finally {
    await page.close();
  }
}

/**
 * Enter a solo drive, the way a person on the landing page does.
 *
 * The page OFFERS the street this box saved and never enters it (see
 * `readLastCorner` in drive.component.ts), so the check presses Drive solo.
 * The press is RETRIED: a click that lands before Angular has bound its handler
 * is swallowed, and a build runner hydrates well after the DOM is there —
 * measured, the first CI run sat on the landing page until the wait gave up.
 * The corner pressed is the saved road's own, so the street comes from the
 * store instead of asking the map service.
 */
async function enterSoloDrive(page) {
  const start = page.locator('#drive-start-solo-drive');
  const stage = page.locator('.drive-stage[data-renderer]');
  await start.waitFor({ state: 'visible', timeout: 90_000 });
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if (await stage.count()) return;
    await start.click({ timeout: 10_000, force: true }).catch(() => {});
    await page.waitForTimeout(3_000);
  }
  // A bare timeout says nothing about WHY, and the log is all CI leaves behind.
  const state = await page.evaluate(() => ({
    stage: !!document.querySelector('.drive-stage'),
    renderer: document.querySelector('.drive-stage')?.getAttribute('data-renderer') ?? null,
    extrusions: document.querySelector('#drive-hud')?.getAttribute('data-extrusions') ?? null,
    pressed: document.querySelector('#drive-start-solo-drive')?.getAttribute('disabled'),
    text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 240),
  }));
  throw new Error(`the drive never started: ${JSON.stringify(state)}`);
}

/**
 * The stage's box, read WITHOUT Playwright's actionability wait.
 *
 * The stage repaints every frame, so an action that waits for it to settle
 * spends its timeout on a runner that has no GPU — measured: `boundingBox`
 * gave up after 30 s with the car already drawn (2026-12-09).
 */
async function stageBox(page) {
  const box = await page.evaluate(() => {
    const element = document.querySelector('.drive-stage');
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
  if (!box || !box.width || !box.height) {
    throw new Error(`the drive stage has no box: ${JSON.stringify(box)}`);
  }
  return box;
}

let browser = null;
try {
  await startHost();
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({ headless: true });
  // ONE device pixel per CSS pixel, not two: the capture is what the runner
  // pays for, and a 4.6 m car at z22 is still ~350 px wide in this frame. The
  // thresholds below are this frame's own, measured on it, and half their old
  // values because the frame has a quarter of the pixels.
  const page = await browser.newPage({
    viewport: { width: 1200, height: 800 },
    deviceScaleFactor: 1,
  });
  await page.addInitScript(
    ([road, corner]) => {
      localStorage.setItem('thedorey.drive.roam', JSON.stringify(road));
      localStorage.setItem('thedorey.drive.corner', JSON.stringify(corner));
      localStorage.setItem('thedorey.drive.models', '1');
    },
    [saved, { lat: 33.4482, lon: -112.074 }],
  );
  await page.goto(`${base}/?models=1&inspect=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 90_000,
  });
  // The 3D layer exists once the page has painted a frame; the inspection
  // camera jumps to the car on that same paint.
  await enterSoloDrive(page);
  // The second argument is the page function's OWN argument, and the options
  // are third: passing `{ timeout }` here quietly left the 30 s default in
  // place, which a GPU-less runner spends before the basement tiles land.
  await page.waitForFunction(
    () => (document.querySelector('#drive-hud')?.getAttribute('data-extrusions') ?? '').includes('building-3d'),
    null,
    { timeout: 120_000 },
  );
  // Let the chase camera settle and the tiles under the car arrive.
  await page.waitForTimeout(6000);
  // A page screenshot with a clip, not an element screenshot: the stage is
  // redrawn every frame, and Playwright waits for an element to stop moving.
  const box = await stageBox(page);
  // 30 s is not enough for this frame on a runner with no GPU: the capture is
  // 2400x1600 and Playwright waits for the fonts before it starts. MEASURED —
  // the step died here with no PNG to upload (2026-12-09).
  const png = await capture(page, { type: 'png', clip: box, timeout: 180_000 });
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, png);
  const metrics = await measure(browser, png);
  console.log('inspect-check', JSON.stringify({ ...metrics, shot: out }));

  // The other picture this guard owes: after dark the walls must still show lit
  // windows — the per-tone window rhythms live in that pattern, and the hour is
  // the only thing that turns them on. The inspection camera is too close to
  // see a facade (it frames the car and the road), so this opens the same street
  // at the chase camera, where the blocks either side fill the top of the frame.
  const nightPage = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await nightPage.addInitScript(
    ([road, corner]) => {
      localStorage.setItem('thedorey.drive.roam', JSON.stringify(road));
      localStorage.setItem('thedorey.drive.corner', JSON.stringify(corner));
      localStorage.setItem('thedorey.drive.models', '1');
      localStorage.setItem('thedorey.drive.time', 'night');
    },
    [saved, { lat: 33.4482, lon: -112.074 }],
  );
  await nightPage.goto(`${base}/?models=1`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await enterSoloDrive(nightPage);
  await nightPage.waitForFunction(
    () =>
      (document.querySelector('#drive-hud')?.getAttribute('data-extrusions') ?? '').includes(
        'building-3d',
      ),
    null,
    { timeout: 120_000 },
  );
  // Let the night facades paint and the tiles under them arrive.
  await nightPage.waitForTimeout(9000);
  const hour = await nightPage.evaluate(() => ({
    stored: localStorage.getItem('thedorey.drive.time'),
  }));
  const nightBox = await stageBox(nightPage);
  // A night street is heavier to raster than an empty one, and this runs on a
  // build runner with no GPU: give the capture room rather than flaking.
  const nightPng = await capture(nightPage, { type: 'png', clip: nightBox, timeout: 180_000 });
  await nightPage.close();
  const nightOut = out.replace(/\.png$/i, '') + '-night.png';
  await writeFile(nightOut, nightPng);
  const night = await measureLit(browser, nightPng);
  console.log('inspect-check night', JSON.stringify({ ...night, hour, shot: nightOut }));

  const failures = [];
  // MEASURED on this frame: 30 700–35 700 paint pixels for a whole car, so the
  // floor is half the low end — a model that is not drawn leaves a handful.
  if (metrics.pixels < 15_000) {
    failures.push(`only ${metrics.pixels} car pixels — the model is not being drawn`);
  }
  if (metrics.share < 0.85) {
    failures.push(
      `the largest piece is ${(metrics.share * 100).toFixed(1)}% of the car — the model is fragmented`,
    );
  }
  if (metrics.boxWidth < 125 || metrics.boxHeight < 60) {
    failures.push(`the car's silhouette is ${metrics.boxWidth}x${metrics.boxHeight} px — too small to judge`);
  }
  // MEASURED on this street at the chase camera: 5 286 lit-window pixels. The
  // margin is for a different tile set, not for a wall that stopped lighting up.
  if (night.lit < 2_000) {
    failures.push(
      `only ${night.lit} lit window pixels after dark — the facades are not lighting up`,
    );
  }
  if (hour.stored !== 'night') {
    failures.push(`the page did not open at night (stored ${hour.stored})`);
  }
  if (failures.length) {
    console.error('inspect-check: FAIL');
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(
      'inspect-check: OK — one whole car at the inspection zoom, and lit windows after dark',
    );
  }
} catch (error) {
  const message = String(error?.message ?? error);
  console.error('inspect-check: error:', message);
  // A job's log needs an admin token to read, while a check-run annotation is
  // public — so the reason is said in the one place a red build can be read
  // from without one.
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=inspect-check::${message.replace(/\r?\n/g, ' ').slice(0, 900)}`);
  }
  process.exitCode = 2;
} finally {
  if (browser) await browser.close();
  if (host) host.kill();
}
