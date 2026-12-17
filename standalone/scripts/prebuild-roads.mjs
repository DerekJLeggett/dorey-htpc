#!/usr/bin/env node
/**
 * Prebuild the named corners' streets, so no visitor waits for Overpass.
 *
 * A roam asks a public service for the nearest road, and a real answer costs
 * 60-140 s (bench 2026-11-24). The host can answer that once for everybody:
 * this script drives the page itself at each named city, lets the page parse
 * the road exactly as it will in a browser, and writes the rows into
 * `host/prebuilt-roads.json` — the store `host/server.mjs` serves at `/roads`.
 *
 * It is an operator's tool, not part of a request path:
 *
 *   node scripts/prebuild-roads.mjs                 # all named cities
 *   node scripts/prebuild-roads.mjs --cities Phoenix,Tempe
 *   node scripts/prebuild-roads.mjs --base http://127.0.0.1:4300
 *
 * Re-run it when the store should follow the map again. A city the service
 * could not answer is reported and left out; the rest of the store is written.
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

/** The same places the page offers, so a preset press is the one prebuilt. */
const CITIES = [
  { name: 'Phoenix', lat: 33.4484, lon: -112.074 },
  { name: 'Tempe', lat: 33.4332, lon: -111.9355 },
  { name: 'Manhattan', lat: 40.758, lon: -73.9855 },
  { name: 'London', lat: 51.5074, lon: -0.1278 },
  { name: 'Paris', lat: 48.8586, lon: 2.2945 },
  { name: 'Tokyo', lat: 35.6595, lon: 139.7005 },
  { name: 'Sydney', lat: -33.8688, lon: 151.2093 },
  { name: 'Rio', lat: -22.9519, lon: -43.2105 },
  { name: 'Cape Town', lat: -33.9249, lon: 18.4241 },
  { name: 'Singapore', lat: 1.2834, lon: 103.8607 },
  { name: 'Reykjavík', lat: 64.1466, lon: -21.9426 },
];

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const base = option('base', 'http://127.0.0.1:4302');
const outFile = resolve(root, 'host/prebuilt-roads.json');

function cornerKey(lat, lon) {
  return `${lat.toFixed(3)},${lon.toFixed(3)}`;
}

const only = option('cities', '')
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);
const wanted = only.length ? CITIES.filter((city) => only.includes(city.name.toLowerCase())) : CITIES;
if (!wanted.length) {
  throw new Error(`no named city matches --cities ${only.join(',')}`);
}

let server = null;
async function startServer() {
  if (args.includes('--base')) {
    return;
  }
  const target = new URL(base);
  const cli = resolve(root, 'drive/node_modules/@angular/cli/bin/ng.js');
  if (!existsSync(cli)) {
    throw new Error(`the Angular CLI is not installed at ${cli} — run npm ci in drive/`);
  }
  server = spawn(process.execPath, [cli, 'serve', '--port', target.port || '4302', '--host', target.hostname], {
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
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
  page.on('pageerror', () => {});

  // A city that answers is written AT ONCE: a later city failing, or a killed
  // run, must not throw away streets that were already built.
  const byKey = new Map();
  if (existsSync(outFile)) {
    try {
      const existing = JSON.parse(readFileSync(outFile, 'utf8'));
      for (const row of Array.isArray(existing) ? existing : existing.roads ?? []) {
        if (row?.key) byKey.set(row.key, row);
      }
    } catch {
      // An unreadable old store is replaced by what this run builds.
    }
  }
  const flush = () =>
    writeFileSync(
      outFile,
      `${JSON.stringify({ builtAt: new Date().toISOString(), roads: [...byKey.values()] }, null, 2)}\n`,
    );
  const missed = [];
  for (const city of wanted) {
    // A reload per city: `roamBusy` is false for a moment before a press starts,
    // so a fresh page is the only race-free way to know this street is the new one.
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await page.waitForFunction(
      () => Boolean(window.ng?.getComponent(document.querySelector('app-drive'))),
      null,
      { timeout: 120_000 },
    );
    // Give the map a moment: pressing the instant the component exists raced the
    // first style load, which is where the first run reported a straight line.
    await page.waitForTimeout(2_000);
    await page.evaluate((place) => {
      window.ng.getComponent(document.querySelector('app-drive')).applyPreset(place);
    }, city);
    const key = cornerKey(city.lat, city.lon);
    let row = null;
    try {
      // Wait for the SAVED street, not merely for a finished press: a straight
      // line is a press that finished and found nothing, and the page retries
      // that on its own (`FREE_ROAM.autoRetryAttempts`).
      await page.waitForFunction(
        (corner) => {
          const rows = JSON.parse(localStorage.getItem('thedorey.drive.roam') ?? '[]');
          return rows.some((entry) => entry.key === corner);
        },
        key,
        { timeout: 300_000 },
      );
      row = await page.evaluate((corner) => {
        const rows = JSON.parse(localStorage.getItem('thedorey.drive.roam') ?? '[]');
        return rows.find((entry) => entry.key === corner) ?? null;
      }, key);
    } catch {
      const state = await page.evaluate(() => {
        const component = window.ng.getComponent(document.querySelector('app-drive'));
        return { straight: component.roamStraight(), label: component.roamLabel(), why: component.stageRoamWhy() };
      });
      missed.push(city.name);
      console.log(`${city.name}: no saved street in 300 s — left out (${JSON.stringify(state).slice(0, 220)})`);
      continue;
    }
    if (!row) {
      missed.push(city.name);
      console.log(`${city.name}: the page drove it without saving it — left out`);
      continue;
    }
    byKey.set(key, row);
    flush();
    console.log(
      `${city.name}: ${row.road.name ?? 'unnamed'} · ${Math.round(row.road.distanceM ?? 0)} m · ${row.road.points.length} points`,
    );
  }

  if (!byKey.size) {
    throw new Error('no city produced a street; the store was not written');
  }
  console.log(`\n${byKey.size} prebuilt street(s) in ${outFile}`);
  if (missed.length) {
    console.log(`missing: ${missed.join(', ')}`);
  }
} catch (error) {
  console.error('prebuild-roads: error:', String(error?.message ?? error));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  stopServer();
}
