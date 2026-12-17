#!/usr/bin/env node
/**
 * The chase camera must never aim through the building behind the car.
 *
 * The bug this pins was a corner, not a picture: the aim sat 48 m down the
 * street, but the EYE sits `LOOK.eyeHeightM · tan(pitch)` behind the car, and
 * that point can be inside a footprint when the car pulls up close to one. When
 * it was, MapLibre drew the near plane through the wall and the street
 * disappeared for a frame.
 *
 * `clearCameraCenter` walks the aim forward in 2 m steps (at most 12 m) until
 * the eye is outside the cached footprints. That is a geometry question, so this
 * check asks it geometrically: put the car 3 m from the middle of a real
 * building, facing away, and read where the page put the map's centre.
 *
 * It runs the DEV server rather than the built page, because the built bundle
 * has no `window.ng` to place the car with; the code that aims the camera is the
 * same in both builds (this is the same seam `scripts/hill-check.mjs` uses).
 *
 *   node scripts/camera-clearance-check.mjs                 # serves on 127.0.0.1:4301
 *   node scripts/camera-clearance-check.mjs --base http://127.0.0.1:4300
 *
 * Needs Playwright with Chromium (`npm i --no-save playwright` in drive/, then
 * `npx playwright install chromium`) and the map's building tiles, which is the
 * same network the page itself uses.
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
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
const base = option('base', 'http://127.0.0.1:4301');

/** A straight saved street in Phoenix, so the start asks no map service. */
const STAND = { lat: 33.44821, lon: -112.074 };
const roadPoints = [];
for (let index = 0; index <= 120; index += 1) {
  roadPoints.push({ lat: STAND.lat, lon: STAND.lon + (index - 60) * 0.00002 });
}
const savedRoad = [
  {
    key: `${STAND.lat.toFixed(3)},${STAND.lon.toFixed(3)}`,
    atMs: Date.now(),
    road: {
      name: 'Camera test street',
      highway: 'residential',
      points: roadPoints,
      distanceM: 260,
      segments: [{ fromM: 0, name: 'Camera test street', highway: 'residential' }],
      startDistanceM: 5,
      pois: [],
      green: [],
      intersections: [],
      exits: [],
      furniture: [],
    },
  },
];

/**
 * The two placements, both read off the page's own cache of footprints.
 *
 * `blocked` is a real building: the car is 3 m from the middle of the largest
 * footprint near the street, facing away, so the eye (2.3 m behind) is inside
 * it. `clear` is the same car 300 m north, where nothing is behind it. The
 * ordinary look-ahead is 48 m; the pushed one adds up to 12 m on top.
 */
const PLACE_THE_CAR = () => {
  const component = window.ng?.getComponent(document.querySelector('app-drive'));
  if (!component) {
    return { error: 'the drive page is not mounted' };
  }
  const map = component.cityMap;
  if (!map) {
    return { error: 'the map is not up' };
  }
  const point = component.cityPoint();
  const now = performance.now();
  const walls = component.wallsNear(map, point.lat, point.lon, now);
  if (!walls.length) {
    return { error: 'no footprints near the car' };
  }
  const mPerLat = 111_320;
  const mPerLon = 111_320 * Math.cos((point.lat * Math.PI) / 180);
  const distance = (aLat, aLon, bLat, bLon) =>
    Math.hypot((aLat - bLat) * mPerLat, (aLon - bLon) * mPerLon);
  /** A point the footprint really covers — the bbox middle may be a courtyard. */
  const interior = (wall) => {
    let best = null;
    for (let row = 1; row < 8; row += 1) {
      for (let column = 1; column < 8; column += 1) {
        const lat = wall.minLat + ((wall.maxLat - wall.minLat) * row) / 8;
        const lon = wall.minLon + ((wall.maxLon - wall.minLon) * column) / 8;
        if (!component.insideWalls([wall], lon, lat)) continue;
        // Keep the point with the most room to its north edge, but not one so
        // deep that the 12 m walk cannot leave it: the eye starts here and
        // moves north, and the push must be able to clear the wall.
        const marginM = (wall.maxLat - lat) * mPerLat;
        if (marginM < 2 || marginM > 9) continue;
        if (!best || marginM > best.marginM) best = { lat, lon, marginM };
      }
    }
    return best;
  };

  // The largest footprint near the street that has a real inside: a building
  // big enough that "the eye is inside" is not a coin toss on a sliver of shed.
  const sorted = walls
    .slice()
    .sort(
      (a, b) =>
        (b.maxLat - b.minLat) * (b.maxLon - b.minLon) -
        (a.maxLat - a.minLat) * (a.maxLon - a.minLon),
    );
  let spot = null;
  for (const wall of sorted) {
    const inside = interior(wall);
    if (inside) {
      spot = inside;
      break;
    }
  }
  if (!spot) {
    return { error: 'no footprint near the car has an inside point' };
  }
  // The eye's GROUND POINT is where the camera stands: at the driving tilt it
  // is `LOOK.eyeHeightM · tan(pitch)` behind the aim, which at 85° is 45.7 m —
  // and the aim is 48 m ahead, so the eye is 2.3 m AHEAD of the car. Put the
  // car 2.3 m south of the spot, facing north, and the eye stands on the spot.
  const bearing = 0;
  const carLat = spot.lat - 2.3 / mPerLat;
  const carLon = spot.lon;
  const eyeLat = carLat + 2.3 / mPerLat;
  const eyeLon = carLon;

  // The eye the fix is about: is it really inside the building?
  const eyeInside = component.insideWalls(walls, eyeLon, eyeLat);

  component.driveLat.set(carLat);
  component.driveLon.set(carLon);
  component.driveBearing.set(bearing);
  component.cityReady.set(true);
  component.paintCity(true);
  const blockedCenter = map.getCenter();
  const blockedAhead = distance(carLat, carLon, blockedCenter.lat, blockedCenter.lng);

  // The same car, north until its eye and its aim are both in the open: the
  // aim must then be the ordinary look-ahead. Walking out rather than assuming
  // 300 m is clear keeps the check honest on a dense block.
  let clearLat = carLat;
  let clearLon = carLon;
  for (let step = 0; step < 40; step += 1) {
    const near = component.wallsNear(map, clearLat, clearLon, performance.now());
    const eye = { lat: clearLat + 2.3 / mPerLat, lon: clearLon };
    const aim = { lat: clearLat + 48 / mPerLat, lon: clearLon };
    if (
      !component.insideWalls(near, eye.lon, eye.lat) &&
      !component.insideWalls(near, aim.lon, aim.lat)
    ) {
      break;
    }
    clearLat += 25 / mPerLat;
  }
  component.driveLat.set(clearLat);
  component.driveLon.set(clearLon);
  component.paintCity(true);
  const clearCenter = map.getCenter();
  const clearAhead = distance(clearLat, clearLon, clearCenter.lat, clearCenter.lng);

  return {
    eyeInside,
    blockedAhead: Math.round(blockedAhead * 10) / 10,
    clearAhead: Math.round(clearAhead * 10) / 10,
    pushed: Math.round((blockedAhead - clearAhead) * 10) / 10,
  };
};

let server = null;
async function startServer() {
  if (args.includes('--base')) {
    return;
  }
  const target = new URL(base);
  const port = target.port || '4301';
  const cli = resolve(root, 'drive/node_modules/@angular/cli/bin/ng.js');
  if (!existsSync(cli)) {
    throw new Error(`the Angular CLI is not installed at ${cli} — run npm ci in drive/`);
  }
  // Bind the name the check will ask for: the CLI's default is the localhost
  // name, which can resolve to ::1 where this asks 127.0.0.1.
  server = spawn(process.execPath, [cli, 'serve', '--port', port, '--host', target.hostname], {
    cwd: resolve(root, 'drive'),
    env: { ...process.env, BROWSER: 'none' },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(`the dev server exited with ${server.exitCode}`);
    }
    try {
      const answer = await fetch(`${base}/`);
      if (answer.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`the dev server never answered on ${base}`);
}

function stopServer() {
  if (!server || server.exitCode !== null) {
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    server.kill('SIGTERM');
  }
}

let browser = null;
try {
  await startServer();
  const { chromium } = loadPlaywright();
  // A small frame on purpose: this is a geometry question, and a software
  // WebGL runner draws the scene slowly.
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_EXE || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text().slice(0, 160)}`);
  });
  await page.addInitScript((saved) => {
    localStorage.setItem('thedorey.drive.roam', JSON.stringify(saved));
  }, savedRoad);
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForFunction(
    () => Boolean(window.ng?.getComponent(document.querySelector('app-drive'))?.cityMap),
    null,
    { timeout: 120_000 },
  );

  // A route first: a drive with an empty sequence is a different bug, and this
  // check is about the camera. The saved street answers for this corner.
  await page.evaluate(async () => {
    const component = window.ng.getComponent(document.querySelector('app-drive'));
    await component.startSolo('drive');
  });
  await page.waitForFunction(
    () => (window.ng.getComponent(document.querySelector('app-drive'))?.sequence?.() ?? []).length > 4,
    null,
    { timeout: 120_000 },
  );
  // Let the street's own paint settle, and the building tiles with it.
  await page.waitForTimeout(12_000);

  const placed = await page.evaluate(PLACE_THE_CAR);
  console.log('camera-clearance', JSON.stringify(placed));
  if (placed.error) {
    throw new Error(`${placed.error} (problems ${JSON.stringify(problems.slice(0, 3))})`);
  }
  if (!placed.eyeInside) {
    throw new Error(
      `the eye was never inside the footprint, so the check proved nothing (${JSON.stringify(placed)})`,
    );
  }
  if (placed.pushed < 2) {
    throw new Error(
      `the camera did not move off the wall (${JSON.stringify(placed)}) — expected at least 2 m of clearance`,
    );
  }
  if (placed.pushed > 12.5) {
    throw new Error(
      `the camera ran past its own 12 m limit (${JSON.stringify(placed)})`,
    );
  }
  console.log(
    `camera-clearance: OK — the eye was inside a building, and the aim moved ${placed.pushed} m forward ` +
      `(${placed.clearAhead} m in the clear either way)`,
  );
} catch (error) {
  const message = String(error?.message ?? error);
  console.error('camera-clearance: error:', message);
  // A job's log needs a token to read; an annotation is readable in the build.
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=camera-clearance::${message.replace(/\r?\n/g, ' ').slice(0, 900)}`);
  }
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  stopServer();
}
