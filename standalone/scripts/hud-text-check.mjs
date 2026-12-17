#!/usr/bin/env node
/**
 * The HUD's words, read off a real page through real bends.
 *
 * Four bugs this pins, all of them text rather than pictures:
 *
 * 1. `×2` was unreachable. A 90° corner at a street's speed carried a slide
 *    that paid less than one multiplier step (`stunt-chain.ts`), so a driver
 *    who took the corner properly saw the chip still say ×1. The fix is priced
 *    in `drive/test/stunt-chain.test.mjs`; this drives the page round an
 *    S-shaped street and reads the chip the browser is actually showing.
 * 2. The Drifting chip vanished in the frame the slide ended — the car
 *    straightens at `steerReturnPerSec`, so the last announced degrees went by
 *    between two frames. `holdSlip` keeps the last angle up for
 *    `SLIP_HOLD_MS`; this watches the chip stay after the angle is gone, then
 *    go quiet.
 * 3. The hold then outlived the CAR: a stop with the nose still turned left the
 *    chip reading "Drifting 90° right" over a stationary car (a traffic car
 *    stopped the drive in the first version of this check). The chip clears in
 *    the frame the car stops; this brakes the car to rest and reads the DOM.
 * 4. Two bends had to LINK. The multiplier lapses after 2.6 s with nothing
 *    added, so an S-bend with a short link must carry the first corner's points
 *    into the second and pay the second at that multiplier. A chain that reset
 *    between them would still show ×2 somewhere; this reads the chip climb.
 *
 * It runs the DEV server, because the built bundle has no `window.ng` to place
 * the car with, and it CLOCKS the page's own `tick` at 60 Hz rather than
 * waiting for requestAnimationFrame: a software-WebGL runner paints seconds
 * per frame, and what is being checked is the HUD's arithmetic, not its paint
 * time (the same seam `scripts/hill-check.mjs` uses). The last read is the DOM
 * itself, so the template's `@if` and bindings are part of what passes.
 *
 * The street is a STUB in the saved-roam store — 150 m north, a 40 m link east,
 * then 150 m north, so two 90° bends sit two seconds apart — and the check asks
 * no map service and always drives the same corners. It sits out in the desert
 * on purpose: a corner in the middle of a city would have real extrusions
 * across it, and a wall would end the chain before the bubble did. Traffic, the
 * solo opponents and the patrol are cleared for the measured run: they change
 * every run and one of them pulled the car over mid-bend, which is a stop and
 * not a chain.
 *
 *   node scripts/hud-text-check.mjs                 # serves on 127.0.0.1:4304
 *   node scripts/hud-text-check.mjs --base http://127.0.0.1:4300
 *
 * Needs Playwright with Chromium (`npm i --no-save playwright` in drive/, then
 * `npx playwright install chromium`).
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
const base = option('base', 'http://127.0.0.1:4304');

/**
 * An S street: 150 m north, a 40 m link east, then 150 m north again.
 *
 * The first bend is the ×2 corner. The link is short on purpose — the chain's
 * window is 2.6 s and 40 m at a street's speed is about two — so the second
 * bend has to be paid at the multiplier the first one built. Two corners a
 * street apart would each start again at ×1, which is a tally, not a chain.
 */
const STAND = { lat: 33.6004, lon: -112.3002 };
const LEG_M = 150;
const LINK_M = 40;
const STEP_M = 10;
/** The second bend's distance along the street, metres. */
const BEND2_S = LEG_M + LINK_M;
const ROAD_M = LEG_M + LINK_M + LEG_M;
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((STAND.lat * Math.PI) / 180);

const roadPoints = [];
for (let m = 0; m <= LEG_M; m += STEP_M) {
  roadPoints.push({ lat: STAND.lat + m / M_PER_DEG_LAT, lon: STAND.lon });
}
for (let m = STEP_M; m <= LINK_M; m += STEP_M) {
  roadPoints.push({ lat: STAND.lat + LEG_M / M_PER_DEG_LAT, lon: STAND.lon + m / M_PER_DEG_LON });
}
for (let m = STEP_M; m <= LEG_M; m += STEP_M) {
  roadPoints.push({
    lat: STAND.lat + (LEG_M + m) / M_PER_DEG_LAT,
    lon: STAND.lon + LINK_M / M_PER_DEG_LON,
  });
}

const savedRoad = [
  {
    key: `${STAND.lat.toFixed(3)},${STAND.lon.toFixed(3)}`,
    atMs: Date.now(),
    road: {
      name: 'HUD bend street',
      highway: 'residential',
      points: roadPoints,
      distanceM: ROAD_M,
      segments: [{ fromM: 0, name: 'HUD bend street', highway: 'residential' }],
      startDistanceM: 3,
      pois: [],
      green: [],
      intersections: [],
      exits: [],
      furniture: [],
    },
  },
];

let server = null;
async function startServer() {
  if (args.includes('--base')) {
    return;
  }
  const target = new URL(base);
  const port = target.port || '4304';
  const cli = resolve(root, 'drive/node_modules/@angular/cli/bin/ng.js');
  if (!existsSync(cli)) {
    throw new Error(`the Angular CLI is not installed at ${cli} — run npm ci in drive/`);
  }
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

/**
 * Drive the street by hand, one clocked frame at a time.
 *
 * The steering is a keyboard's: full lock one way or the other until the nose
 * is within a few degrees of a point 14 m up the road. That is what a driver
 * does with A and D, and it is what makes a bend a real corner rather than a
 * scripted rotation — the car has to arrive with speed for the slide to count.
 *
 * `startAt` continues a run on the SAME clock, from where the previous call
 * parked: the chain lapses by time, so a phase that restarted the clock would
 * end the chain it is supposed to carry. `stopChain` is the multiplier the
 * phase is driving at; `startChain` is what it began with, so the first rise
 * above it can be placed on the street.
 */
const DRIVE_THE_BEND = ({ points, frames, legMetres, stopChain, startAt, startChain }) => {
  const component = window.ng?.getComponent(document.querySelector('app-drive'));
  if (!component) {
    return { ready: false };
  }
  const mPerLat = 111_320;
  const mPerLon = mPerLat * Math.cos((points[0].lat * Math.PI) / 180);
  const local = points.map((point) => ({
    x: (point.lon - points[0].lon) * mPerLon,
    y: (point.lat - points[0].lat) * mPerLat,
  }));
  const legs = [];
  let total = 0;
  for (let index = 1; index < local.length; index += 1) {
    const a = local[index - 1];
    const b = local[index];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    legs.push({ a, b, len, start: total });
    total += len;
  }
  const project = (x, y) => {
    let best = { s: 0, d: Infinity };
    for (const leg of legs) {
      if (!leg.len) continue;
      const dx = leg.b.x - leg.a.x;
      const dy = leg.b.y - leg.a.y;
      const t = Math.max(
        0,
        Math.min(1, ((x - leg.a.x) * dx + (y - leg.a.y) * dy) / (leg.len * leg.len)),
      );
      const px = leg.a.x + dx * t;
      const py = leg.a.y + dy * t;
      const d = Math.hypot(x - px, y - py);
      if (d < best.d) best = { s: leg.start + leg.len * t, d };
    }
    return best;
  };
  const pointAt = (s) => {
    const at = Math.max(0, Math.min(total, s));
    for (const leg of legs) {
      if (at <= leg.start + leg.len || leg === legs[legs.length - 1]) {
        const t = leg.len ? (at - leg.start) / leg.len : 0;
        return { x: leg.a.x + (leg.b.x - leg.a.x) * t, y: leg.a.y + (leg.b.y - leg.a.y) * t };
      }
    }
    return local[local.length - 1];
  };
  const wrap = (deg) => ((deg + 540) % 360) - 180;

  component.soloFlying.set(false);
  component.flightAltitude.set(0);
  component.running.set(true);
  if (component.raf) {
    cancelAnimationFrame(component.raf);
    component.raf = 0;
  }
  // Nothing on the road but the car. Traffic is placed by the second, the solo
  // opponents race the same street, and the patrol can pull her over mid-bend
  // (it did, on the single-bend version of this run): all three decide a chain
  // that is supposed to be about the corners. The page's own switches are used
  // rather than new ones, so the car and the clock are the only things driving.
  component.stopPolice?.();
  component.roadPlacements = () => [];
  // The desert's real extrusions are not part of a stub street: the car runs
  // wide out of a ninety at 45 mph, and a house there would be a stop, not a
  // corner. Walls are the one thing this run does not price.
  component.buildingCollisionAt = () => null;
  if (component.vehicle3d) component.vehicle3d.traffic = [];
  component.soloBots = [];
  component.collision.set(null);
  if (startAt === null) {
    // Arrive at the bend at a street's speed: the approach is 150 m, which is
    // enough for the pedal to have done its work by the time the corner comes.
    component.speed.set(46);
  }

  let at = startAt === null ? performance.now() : startAt;
  let chain = 1;
  let chainAt = null;
  let slipChip = null;
  let collision = null;
  let framed = 0;
  let bendSeen = false;
  const trace = [];
  let topMph = 0;
  let sAtChain = null;
  let offRoadAtChain = null;
  let mAtRise = null;
  let chainAtRise = null;
  let lapsed = false;
  let wasUp = false;
  for (let frame = 0; frame < frames; frame += 1) {
    const lat = component.driveLat();
    const lon = component.driveLon();
    if (lat === null || lon === null) {
      break;
    }
    const heading = component.driveBearing();
    // The first bend is the point of the run: note when the nose has turned.
    if (!bendSeen && Math.abs(wrap(heading - 0)) > 45) {
      bendSeen = true;
    }
    const x = (lon - points[0].lon) * mPerLon;
    const y = (lat - points[0].lat) * mPerLat;
    const where = project(x, y);
    const target = pointAt(where.s + 14);
    const bearing = (Math.atan2(target.x - x, target.y - y) * 180) / Math.PI;
    const error = wrap(bearing - heading);
    component.hold('right', error > 4);
    component.hold('left', error < -4);
    // A street's speed, not the dial's ceiling: a 90° bend taken flat out is a
    // wall, and the multiplier is what a corner at 45-55 mph is worth.
    const mph = Math.abs(component.speed());
    component.hold('throttle', mph < 42);
    component.hold('brake', mph > 58);
    at += 1000 / 60;
    component.tick(at);
    if (component.raf) {
      cancelAnimationFrame(component.raf);
      component.raf = 0;
    }
    framed = frame + 1;
    const current = component.stuntChain();
    chain = Math.max(chain, current);
    // The multiplier returning to ×1 after it was up is a lapsed chain: the
    // corners did not link, whatever the chip shows later.
    if (wasUp && current < 2) lapsed = true;
    wasUp = wasUp || current >= 2;
    if (chainAt === null && current >= stopChain && component.slipText()) {
      chainAt = frame;
      sAtChain = Math.round(where.s);
      offRoadAtChain = Math.round(where.d);
    }
    if (mAtRise === null && current > startChain) {
      // The ODOMETER, not the projection: a car twenty metres wide of the
      // corner is almost the same distance from both legs, so the projected
      // route distance flips 40 m at the bend. `travelled` is the path she
      // actually drove, which is what "at the second bend" means.
      mAtRise = Math.round(component.travelled?.() ?? where.s);
      chainAtRise = current;
    }
    if (!collision && component.collision()) collision = component.collision();
    if (component.slipText()) slipChip = component.slipText();
    topMph = Math.max(topMph, Math.abs(component.speed()));
    if (frame % 20 === 0 || frame < 24) {
      trace.push({
        f: frame,
        mph: Math.round(component.speed()),
        deg: Math.round(component.slipDeg()),
        chain: current,
        power: Math.round(component.stuntPower() * 100),
        s: Math.round(where.s),
        d: Math.round(where.d),
        travelled: Math.round(component.travelled?.() ?? -1),
      });
    }
    if (chainAt !== null) break;
    // The street is only 340 m: past its end there is no bend to drive.
    if (where.s > total - 8) break;
  }

  // Park exactly where the slide is. `hold` restarts the page's own loop, so a
  // press left held here would have the browser driving on while the chips are
  // read; a release does not, and the clock stops on this frame.
  component.hold('right', false);
  component.hold('left', false);
  component.hold('throttle', false);
  component.hold('brake', false);
  // The page's own timers (traffic, the room preview) kick the loop back to
  // life, so `running` is what actually parks it: a stopped tick returns before
  // it can re-arm itself, which a cancel alone does not.
  component.running.set(false);
  if (component.raf) {
    cancelAnimationFrame(component.raf);
    component.raf = 0;
  }

  return {
    ready: true,
    frames: framed,
    endAt: at,
    chain,
    chainAt,
    chainAtRise,
    lapsed,
    slipChip,
    slipDeg: Math.round(component.slipDeg() * 10) / 10,
    speedMph: Math.round(component.speed()),
    bendSeen,
    sAtChain,
    mAtRise,
    offRoadAtChain,
    topMph: Math.round(topMph),
    trace,
    offRoadM: Math.round(project(
      (component.driveLon() - points[0].lon) * mPerLon,
      (component.driveLat() - points[0].lat) * mPerLat,
    ).d),
    legMetres,
  };
};

/** The HUD as the browser is painting it, while the loop is parked. */
const READ_HUD = () => {
  const hud = document.querySelector('#drive-hud');
  const chip = hud?.querySelector('.drive-hud__slip');
  const stunt = hud?.querySelector('.drive-hud__stunt');
  return {
    slip: chip?.textContent?.trim() ?? null,
    slipLabel: chip?.getAttribute('role') ?? null,
    stunt: stunt?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
    chain: stunt?.getAttribute('data-stunt-chain') ?? null,
    kind: stunt?.getAttribute('data-stunt-kind') ?? null,
  };
};

/**
 * A stopped car: the slide is over, and the held chip must go with it.
 *
 * The car is parked at the end of the bend with the chip still up, so setting
 * the speed to zero and stepping a few frames is exactly the frame a driver at
 * a red light sees. The read is the DOM, not the signal, because the template's
 * `@if` is part of what must go quiet.
 */
const STOP_THE_CAR = () => {
  const component = window.ng.getComponent(document.querySelector('app-drive'));
  component.hold('right', false);
  component.hold('left', false);
  component.hold('throttle', false);
  component.hold('brake', false);
  component.running.set(true);
  component.speed.set(0);
  component.lateralMps = 0;
  let at = performance.now();
  for (let frame = 0; frame < 4; frame += 1) {
    at += 1000 / 60;
    component.tick(at);
    if (component.raf) {
      cancelAnimationFrame(component.raf);
      component.raf = 0;
    }
  }
  component.running.set(false);
  const hud = document.querySelector('#drive-hud');
  return {
    text: component.slipText(),
    chip: hud?.querySelector('.drive-hud__slip')?.textContent?.trim() ?? null,
    speed: Math.round(component.speed()),
  };
};

/** The wheel comes back: the angle goes quiet, the chip is supposed to wait. */
const RELEASE_THE_WHEEL = () => {
  const component = window.ng.getComponent(document.querySelector('app-drive'));
  component.hold('right', false);
  component.hold('left', false);
  component.hold('throttle', false);
  // A clear, unpoliced road for this phase. The bend run can be PULLED OVER: the
  // solo patrol catches the car after a corner and zeroes its speed, and a STOP
  // is now exactly when the chip is supposed to go quiet (see `STOP_THE_CAR`),
  // so it would hide the hold being tested here. The page's own `stopPolice`,
  // `roadPlacements` and solo opponents are cleared rather than re-tuned, so the
  // car and the clock are the only things left driving.
  component.stopPolice?.();
  component.roadPlacements = () => [];
  // The second bend leaves the car wide of the street, and walls there are real
  // buildings — a stop, which `STOP_THE_CAR` tests, not the hold. The road is
  // where a release happens, so the walls are stubbed for these few hundred
  // frames instead of moving her.
  component.buildingCollisionAt = () => null;
  // What the last frame already handed the model layer is cleared too, or the
  // bumper answers a car that is no longer placed.
  if (component.vehicle3d) component.vehicle3d.traffic = [];
  component.soloBots = [];
  component.collision.set(null);
  // The stop is undone: the wheel coming back is a moving car straightening
  // out, which is the frame the chip has to survive.
  component.speed.set(40);
  // The bend run parked the loop; the wheel coming back is another drive.
  component.running.set(true);
  let at = performance.now();
  let glide = null;
  let silentAfterMs = null;
  let lastSlid = false;
  const trace = [];
  // Long enough for the hold to run out and then some: 300 frames is 5 s, and
  // the hold is half a second.
  for (let frame = 0; frame < 300; frame += 1) {
    at += 1000 / 60;
    component.tick(at);
    if (component.raf) {
      cancelAnimationFrame(component.raf);
      component.raf = 0;
    }
    const deg = Math.abs(component.slipDeg());
    const text = component.slipText();
    if (frame % 10 === 0) {
      trace.push({
        f: frame,
        mph: Math.round(component.speed()),
        deg: Math.round(deg),
        text,
        collision: component.collision(),
      });
    }
    lastSlid = deg >= 4 || lastSlid;
    if (!glide && lastSlid && deg < 4) {
      glide = { frame, deg: Math.round(deg * 10) / 10, text };
    }
    if (glide && !text) {
      silentAfterMs = Math.round(((frame - glide.frame) * 1000) / 60);
      break;
    }
  }
  component.running.set(false);
  return { glide, silentAfterMs, trace };
};

let browser = null;
try {
  await startServer();
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_EXE || undefined,
  });
  // A small frame on purpose: a software WebGL runner draws this scene slowly,
  // and the HUD is a simulation question, not a picture one.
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

  // `startSolo` drives the chosen city, and the saved street answers a corner:
  // point the press at the desert the S was built in, so the store answers it.
  await page.evaluate(
    async ({ lat, lon }) => {
      const component = window.ng.getComponent(document.querySelector('app-drive'));
      component.soloCity.set({ ...component.soloCity(), name: 'HUD bend street', lat, lon });
      await component.startSolo('drive');
    },
    { lat: STAND.lat, lon: STAND.lon },
  );
  await page.waitForFunction(
    () => (window.ng.getComponent(document.querySelector('app-drive'))?.sequence?.() ?? []).length > 4,
    null,
    { timeout: 120_000 },
  );
  // Let the street's own paint settle before the clocked drive starts.
  await page.waitForTimeout(8_000);

  const parked = await page.evaluate(() => {
    const hud = document.querySelector('#drive-hud');
    return {
      speed: hud?.querySelector('.drive-hud__speed')?.textContent?.trim() ?? null,
      score: hud?.querySelector('.drive-hud__score')?.textContent?.trim() ?? null,
      points: (window.ng.getComponent(document.querySelector('app-drive'))?.sequence?.() ?? []).length,
    };
  });

  // The first bend, read on screen: ×2 has to land in the corner.
  const drive = await page.evaluate(DRIVE_THE_BEND, {
    points: roadPoints,
    frames: 1400,
    legMetres: ROAD_M,
    stopChain: 2,
    startAt: null,
    startChain: 1,
  });
  if (!drive.ready) {
    throw new Error('the page had no drive component to read');
  }

  // The DOM, while the chip is up: the template's own bindings, not just the
  // signals behind them. Nothing is ticking, so this is the frame the drive
  // stopped on.
  await page.waitForTimeout(150);
  const shown = await page.evaluate(READ_HUD);

  // The second bend continues the SAME run and the same clock: the chain is
  // alive when this starts, which is the whole claim. `stopChain` is one above
  // what the first bend reached, so the chip has to climb.
  const link = await page.evaluate(DRIVE_THE_BEND, {
    points: roadPoints,
    frames: 1800,
    legMetres: ROAD_M,
    stopChain: Number(shown.chain) + 1,
    startAt: drive.endAt + 1000 / 60,
    startChain: Number(shown.chain),
  });
  await page.waitForTimeout(150);
  const shown2 = await page.evaluate(READ_HUD);

  const released = await page.evaluate(RELEASE_THE_WHEEL);
  const stopped = await page.evaluate(STOP_THE_CAR);

  const report = { parked, drive, shown, link, shown2, released, stopped };
  console.log('hud-text', JSON.stringify(report));

  if (!/^\d+ mph\b/.test(parked.speed ?? '')) {
    throw new Error(`the speed chip did not read like a speed: ${JSON.stringify(parked.speed)}`);
  }
  if (!/^Solo score \d+ pts$/.test(parked.score ?? '')) {
    throw new Error(`the solo score chip did not read like a score: ${JSON.stringify(parked.score)}`);
  }
  if (!drive.bendSeen || drive.sAtChain === null) {
    throw new Error(`the car never turned the bend (${JSON.stringify(drive)})`);
  }
  if (Math.abs(drive.sAtChain - LEG_M) > 30) {
    throw new Error(
      `×2 landed at ${drive.sAtChain} m, not in the bend at ${LEG_M} m ` +
        `(${JSON.stringify(drive.trace.slice(-4))})`,
    );
  }
  if (drive.offRoadAtChain > 25) {
    throw new Error(
      `×2 landed with the car ${drive.offRoadAtChain} m off the street — that is not a corner taken`,
    );
  }
  if (drive.chain < 2) {
    throw new Error(
      `the bend never reached ×2 (chain ${drive.chain} after ${drive.frames} frames, ` +
        `slip ${drive.slipDeg}° at ${drive.speedMph} mph)`,
    );
  }
  if (!/^Drifting \d+° (left|right)$/.test(drive.slipChip ?? '')) {
    throw new Error(`the slide had no words: ${JSON.stringify(drive.slipChip)}`);
  }
  if (!/^Drifting \d+° (left|right)$/.test(shown.slip ?? '')) {
    throw new Error(`the HUD's drift chip was not on screen: ${JSON.stringify(shown.slip)}`);
  }
  if (!/^×\d+ ?(Drift|Air|Landing|Near miss|Chain)$/.test((shown.stunt ?? '').replace(/\s+/g, ''))) {
    throw new Error(`the HUD's chain chip was not on screen: ${JSON.stringify(shown.stunt)}`);
  }
  if (Number(shown.chain) < 2) {
    throw new Error(`the chain chip read ×${shown.chain} on screen`);
  }
  // The linking: the same chain, fed at the second corner, still on screen.
  if (!link.ready || link.chainAt === null) {
    throw new Error(
      `the second bend never paid (${JSON.stringify({ ...link, trace: link.trace?.slice(-4) })})`,
    );
  }
  if (link.lapsed) {
    throw new Error(
      `the chain lapsed between the bends (last chain ${link.chain}, ` +
        `${JSON.stringify(link.trace?.slice(-4))})`,
    );
  }
  if (link.mAtRise === null || Math.abs(link.mAtRise - BEND2_S) > 30) {
    throw new Error(
      `the multiplier rose after ${link.mAtRise} m of road, not at the second bend at ` +
        `${BEND2_S} m (${JSON.stringify(link.trace?.slice(-4))})`,
    );
  }
  if (link.chainAtRise === null || link.chainAtRise <= Number(shown.chain)) {
    throw new Error(
      `the second bend paid ×${link.chainAtRise}, not above the ×${shown.chain} the first built`,
    );
  }
  if (!/^Drifting \d+° (left|right)$/.test(shown2.slip ?? '')) {
    throw new Error(`the second bend had no drift chip on screen: ${JSON.stringify(shown2.slip)}`);
  }
  if (Number(shown2.chain) <= Number(shown.chain)) {
    throw new Error(
      `the chain chip read ×${shown2.chain} after the second bend, not above ×${shown.chain}`,
    );
  }
  if (!released.glide || !released.glide.text) {
    throw new Error(
      `the chip went quiet in the same frame the slide did (${JSON.stringify(released)}) — ` +
        'expected the last angle to be held',
    );
  }
  if (released.silentAfterMs === null || released.silentAfterMs < 300) {
    throw new Error(
      `the held chip did not last like a hold (${JSON.stringify(released)})`,
    );
  }
  if (stopped.speed !== 0) {
    throw new Error(`the car did not stop (${JSON.stringify(stopped)})`);
  }
  if (stopped.text !== null || stopped.chip !== null) {
    throw new Error(
      `the drift chip outlived the car (${JSON.stringify(stopped)}) — ` +
        'a stopped car is not drifting',
    );
  }

  console.log(
    `hud-text: OK — ×${shown.chain} mid-first-bend, then ×${shown2.chain} after the second ` +
      `(linked at ${link.mAtRise} m of road, no lapse), "${shown2.slip}", the chip still read ` +
      `"${released.glide.text}" ${released.silentAfterMs} ms after the angle went quiet, ` +
      'and it was gone again once the car stopped',
  );
} catch (error) {
  const message = String(error?.message ?? error);
  console.error('hud-text: error:', message);
  // A job's log needs a token to read; an annotation is readable in the build.
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=hud-text::${message.replace(/\r?\n/g, ' ').slice(0, 900)}`);
  }
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  stopServer();
}
