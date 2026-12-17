#!/usr/bin/env node
/**
 * The two room chips, read off the frontend's own page in a real browser.
 *
 * The drive page grew two pieces of guidance that only exist on screen: the
 * room's next GATE (`checkpoint-guide.ts` and the `drive-hud__checkpoint` chip)
 * and the return line once the car is near or past the map EDGE
 * (`map-boundary.ts`'s `edgeReturnText` and the `drive-hud__map-edge` chip).
 * Their maths is unit-tested and their words are pinned, but a pinned string is
 * not a chip: the template's `@if`, its data attributes and the arrow's
 * rotation are what a driver sees, and this reads them out of the DOM.
 *
 * The seam, stated plainly: a live gate needs a ROOM, and the room the page
 * talks to lives on another host (the websocket at `:8782`). This check does
 * not start one. It feeds the SERVICE'S OWN signals — `status`, `playerId`,
 * `route`, `players`, and the published `map` — the same values the socket
 * would hand it, so the component's real computeds (`checkpointGuide`,
 * `mapEdgeText`, `edgeGuidance`) and the real template run; only the transport
 * is stubbed. The car is placed 60 m off the street for the edge states rather
 * than driven there.
 *
 * Each state is fed and READ IN ONE SYNCHRONOUS STEP. The page owns timers
 * (traffic, the room preview) that re-arm its loop and re-seat the car from its
 * own pose, so a read a few milliseconds later can be a different frame than
 * the one that was set up; nothing can run between the signals and the DOM read
 * below.
 *
 *   node scripts/hud-chips-check.mjs                    # serves on 127.0.0.1:4207
 *   node scripts/hud-chips-check.mjs --base http://127.0.0.1:4200
 *
 * Needs Playwright with Chromium (already a dev dependency here).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { chromium } from 'playwright';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const base = option('base', 'http://127.0.0.1:4207');

/** The same stub street the standalone HUD check drives: 150 m, 40 m, 150 m. */
const STAND = { lat: 33.6004, lon: -112.3002 };
const ROAD_M = 340;
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((STAND.lat * Math.PI) / 180);
/** The car's lane for the edge states: 60 m west of the street. */
const OFF_LAT = STAND.lat + 70 / M_PER_DEG_LAT;
const OFF_LON = STAND.lon - 60 / M_PER_DEG_LON;

const roadPoints = [];
for (let m = 0; m <= 150; m += 10) {
  roadPoints.push({ lat: STAND.lat + m / M_PER_DEG_LAT, lon: STAND.lon });
}
for (let m = 10; m <= 40; m += 10) {
  roadPoints.push({ lat: STAND.lat + 150 / M_PER_DEG_LAT, lon: STAND.lon + m / M_PER_DEG_LON });
}
for (let m = 10; m <= 150; m += 10) {
  roadPoints.push({
    lat: STAND.lat + (150 + m) / M_PER_DEG_LAT,
    lon: STAND.lon + 40 / M_PER_DEG_LON,
  });
}

const savedRoad = [
  {
    key: `${STAND.lat.toFixed(3)},${STAND.lon.toFixed(3)}`,
    atMs: Date.now(),
    road: {
      name: 'HUD chip street',
      highway: 'residential',
      points: roadPoints,
      distanceM: ROAD_M,
      segments: [{ fromM: 0, name: 'HUD chip street', highway: 'residential' }],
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
  const port = target.port || '4207';
  const cli = resolve('node_modules/@angular/cli/bin/ng.js');
  if (!existsSync(cli)) {
    throw new Error(`the Angular CLI is not installed at ${cli} — run npm ci`);
  }
  server = spawn(process.execPath, [cli, 'serve', '--port', port, '--host', target.hostname], {
    env: { ...process.env, BROWSER: 'none' },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(`the dev server exited with ${server.exitCode}`);
    }
    try {
      const answer = await fetch(`${base}/drive`);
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
 * Feed a room, then read the chips — three states, one synchronous step each.
 *
 * The room is the service's own signals, so everything above them is the real
 * page: `checkpointAim`, `mapEdgeLevel`, `edgeReturnText` and the template.
 * `running` is what actually parks the loop: a stopped tick returns before it
 * can re-arm itself.
 */
const RUN_THE_CHIPS = ({ route, lat, lon, offLat, offLon }) => {
  const host = document.querySelector('app-drive');
  const component = host ? window.ng?.getComponent(host) : null;
  if (!component) {
    return { ready: false };
  }
  // The chip's words without its arrow: the arrow is a sibling `<span>` (its
  // rotation is read separately), and a raw textContent would start with "↑".
  const wordsOf = (chip, arrow) => {
    if (!chip) {
      return null;
    }
    return [...chip.childNodes]
      .filter((node) => !(node.nodeType === 1 && node.matches?.(arrow)))
      .map((node) => node.textContent ?? '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
  };
  const chips = () => {
    const hud = document.querySelector('#drive-hud');
    const gate = hud?.querySelector('.drive-hud__checkpoint');
    const edge = hud?.querySelector('.drive-hud__map-edge');
    return {
      gate: wordsOf(gate, '.drive-hud__checkpoint-arrow'),
      gateAttrs: gate
        ? {
            gate: gate.getAttribute('data-checkpoint-gate'),
            gates: gate.getAttribute('data-checkpoint-gates'),
            metres: gate.getAttribute('data-checkpoint-metres'),
            off: gate.getAttribute('data-checkpoint-off'),
          }
        : null,
      gateArrow:
        gate?.querySelector('.drive-hud__checkpoint-arrow')?.getAttribute('style') ?? null,
      edge: wordsOf(edge, '.drive-hud__map-edge-arrow'),
      edgeAttrs: edge
        ? {
            edge: edge.getAttribute('data-map-edge'),
            level: edge.getAttribute('data-map-edge-level'),
          }
        : null,
      edgeArrow: edge?.querySelector('.drive-hud__map-edge-arrow')?.getAttribute('style') ?? null,
    };
  };
  const paint = () => window.ng.applyChanges(component);

  component.running.set(false);
  if (component.raf) {
    cancelAnimationFrame(component.raf);
    component.raf = 0;
  }
  component.speed.set(0);

  const room = component.multiplayer;
  room.status.set('online');
  room.playerId.set('probe-driver');
  room.route.set(route);
  room.players.set([
    {
      id: 'probe-driver',
      name: 'Probe',
      lat,
      lon,
      bearing: component.driveBearing(),
      health: 100,
      checkpoint: 0,
      lap: 0,
      mode: 'drive',
    },
  ]);
  paint();
  const gate = { ...chips(), text: component.checkpointText() };

  const place = (radiusM) => {
    component.driveLat.set(offLat);
    component.driveLon.set(offLon);
    component.driveBearing.set(0);
    room.map.set({ centre: { lat: offLat, lon: offLon }, radiusM, key: `probe-${radiusM}` });
    paint();
    return {
      ...chips(),
      level: component.mapEdgeLevel(),
      text: component.mapEdgeText(),
      turn: Math.round(component.mapEdgeTurn()),
    };
  };

  // 60 m off the street: a 90 m map is 30 m short of holding the car, and a
  // 20 m one leaves it well outside.
  return { ready: true, gate, near: place(90), outside: place(20) };
};

let browser = null;
try {
  await startServer();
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
  await page.goto(`${base}/drive`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForFunction(
    () => {
      const host = document.querySelector('app-drive');
      return Boolean(host && window.ng?.getComponent(host)?.cityMap);
    },
    null,
    { timeout: 120_000 },
  );

  // A solo drive on the saved street: it owns `sequence()`, which is the route
  // both chips measure against. The room stub replaces the count above it.
  await page.evaluate(
    async ({ lat, lon }) => {
      const component = window.ng.getComponent(document.querySelector('app-drive'));
      component.soloCity.set({ ...component.soloCity(), name: 'HUD chip street', lat, lon });
      await component.startSolo('drive');
    },
    { lat: STAND.lat, lon: STAND.lon },
  );
  await page.waitForFunction(
    () => {
      const host = document.querySelector('app-drive');
      const component = host ? window.ng?.getComponent(host) : null;
      return (component?.sequence?.() ?? []).length > 4;
    },
    null,
    { timeout: 120_000 },
  );
  await page.waitForTimeout(6_000);

  const chips = await page.evaluate(RUN_THE_CHIPS, {
    route: roadPoints,
    lat: STAND.lat,
    lon: STAND.lon,
    offLat: OFF_LAT,
    offLon: OFF_LON,
  });
  const report = { ...chips, problems };
  console.log('hud-chips', JSON.stringify(report));

  if (!chips.ready) {
    throw new Error('the page had no drive component to feed');
  }
  // A chip drawn by a page that threw is not a chip this check can trust. The
  // page does log refused connections while its room host is absent: those are
  // the transport this check stubs on purpose, and they are reported above.
  const thrown = problems.filter((problem) => problem.startsWith('pageerror:'));
  if (thrown.length) {
    throw new Error(`the page threw while the chips were read: ${thrown.join(' | ')}`);
  }
  // The gate: the first of the room's five, with its range and tap count.
  if (!/^⛳ Gate \d+\/\d+ · [\d.]+ (m|mi) · lap \d+$/.test(chips.gate.gate ?? '')) {
    throw new Error(`the gate chip was not on screen: ${JSON.stringify(chips.gate.gate)}`);
  }
  if (chips.gate.gateAttrs?.gate !== '1' || chips.gate.gateAttrs?.gates !== '5') {
    throw new Error(`the gate chip named the wrong gate: ${JSON.stringify(chips.gate.gateAttrs)}`);
  }
  if (!/rotate\(-?\d+deg\)/.test(chips.gate.gateArrow ?? '')) {
    throw new Error(`the gate arrow was not turned: ${JSON.stringify(chips.gate.gateArrow)}`);
  }
  // Near the edge the sentence changes subject to the street back to the map.
  if (chips.near.edgeAttrs?.level !== 'near') {
    throw new Error(`the near-edge chip did not render (${JSON.stringify(chips.near)})`);
  }
  if (!/^Turn (left|right) — street \d+ m$/.test(chips.near.edge ?? '')) {
    throw new Error(`the near-edge words were not the return line: ${JSON.stringify(chips.near.edge)}`);
  }
  if (!/rotate\(-?\d+deg\)/.test(chips.near.edgeArrow ?? '')) {
    throw new Error(`the edge arrow was not turned: ${JSON.stringify(chips.near.edgeArrow)}`);
  }
  // Past it, the chip is the red warning and still names the way back.
  if (chips.outside.edgeAttrs?.edge !== 'outside') {
    throw new Error(`the past-the-edge chip did not render (${JSON.stringify(chips.outside)})`);
  }
  if (
    !/^Past the map edge — street \d+ m (ahead|behind you|on your (left|right))$/.test(
      chips.outside.edge ?? '',
    )
  ) {
    throw new Error(
      `the past-the-edge words were not the return line: ${JSON.stringify(chips.outside.edge)}`,
    );
  }

  console.log(
    `hud-chips: OK — "${chips.gate.gate}" on screen, then "${chips.near.edge}" ` +
      `at ${chips.near.turn}° with level ${chips.near.level}, and ` +
      `"${chips.outside.edge}" with level ${chips.outside.level}`,
  );
} catch (error) {
  const message = String(error?.message ?? error);
  console.error('hud-chips: error:', message);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  stopServer();
}
