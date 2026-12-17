#!/usr/bin/env node
/**
 * A hosted round, end to end, without waiting out its five minutes.
 *
 * The pieces are the product's own: a real `RoomHub` with the real match clock,
 * a real websocket (`attachRoom`), the real stats store and the BUILT page. The
 * only shortcut is the one `host/test/room.test.mjs` already takes — the room's
 * `tick` is moved to the last tick of its match, so the next tick ends the round
 * the way a real one does: points are flushed to the record, then the result is
 * published. From there everything is the path a player takes:
 *
 * - the page receives the ended snapshot and draws the victory card,
 * - the card's own-result line names the player's place in the round and on the
 *   host's board, which means the round-end refresh reached `/leaderboard.json`,
 * - the host's `/leaderboard.json` carries the seat with its sessions written.
 *
 * It uses a saved street at the Phoenix chip's rounded corner, so the join needs
 * no map service, and it takes a free port of its own.
 *
 *   node scripts/round-check.mjs            # the shortcut: the match's last tick
 *   node scripts/round-check.mjs --minutes 1  # a real one-minute round, to the bell
 *
 * `--minutes N` (1–60) gives the room that round length and waits for the real
 * clock, which is slower than the shortcut by nature: the host's timer is
 * wall-clock, and a headless software renderer can stretch it. Without it the
 * round is advanced to its last tick, which is the same end-of-round path a
 * timer takes.
 *
 * Needs a build in `drive/dist` (`npm run build` in `drive/`) and Playwright
 * with Chromium (`npm i --no-save playwright` in `drive/`, then
 * `npx playwright install chromium`).
 */
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { newPlayerKey, playerCookie, playerKeyOf } from '../host/identity.mjs';
import { leaderboardBody, ownRowBody } from '../host/leaderboard.mjs';
import { MATCH_TICKS, RoomHub, TICK_MS, attachRoom, startMatch } from '../host/room.mjs';
import { StatsStore } from '../host/stats.mjs';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = resolve(root, 'drive/dist/drive/browser');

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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

/** A straight street at the Phoenix chip's own rounded corner (3 decimals). */
const PHOENIX = { lat: 33.4484, lon: -112.074 };
const roadPoints = [];
for (let m = 0; m <= 600; m += 20) {
  roadPoints.push({ lat: PHOENIX.lat + m / 111_320, lon: PHOENIX.lon });
}
const savedRoad = [
  {
    key: `${PHOENIX.lat.toFixed(3)},${PHOENIX.lon.toFixed(3)}`,
    atMs: Date.now(),
    road: {
      name: 'Round check street',
      highway: 'residential',
      points: roadPoints,
      distanceM: 600,
      segments: [{ fromM: 0, name: 'Round check street', highway: 'residential' }],
      startDistanceM: 3,
      pois: [],
      green: [],
      intersections: [],
      exits: [],
      furniture: [],
    },
  },
];

if (!existsSync(join(DIST, 'index.html'))) {
  console.error(`round-check: no build at ${DIST} — run npm run build in drive/ first`);
  process.exit(1);
}

/** `--minutes 1` or `--minutes=1`; absent means the tick shortcut. */
function flag(name) {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0) {
    return process.argv[at + 1] ?? '';
  }
  const joined = process.argv.find((argument) => argument.startsWith(`--${name}=`));
  return joined ? joined.slice(name.length + 3) : null;
}

const minutesArg = flag('minutes');
const matchMinutes = minutesArg === null ? null : Number(minutesArg);
if (
  minutesArg !== null &&
  (!Number.isFinite(matchMinutes) || matchMinutes < 1 || matchMinutes > 60)
) {
  console.error('round-check: --minutes takes 1–60 (the room\'s own clamp)');
  process.exit(1);
}

const stats = new StatsStore({ file: join(mkdtempSync(join(tmpdir(), 'round-check-')), 'stats.json') });
const hub = new RoomHub({
  stats,
  bots: true,
  matchTicks: matchMinutes ? Math.round((matchMinutes * 60_000) / TICK_MS) : MATCH_TICKS,
}).start();

/** @param {import('node:http').ServerResponse} response */
function send(response, status, type, body) {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  response.end(body);
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const pathname = decodeURIComponent(url.pathname).replace(/\/{2,}/g, '/');
  const port = server.address()?.port;

  // A page view mints the identity the record is kept under; the socket and
  // `/stats` both send it back because they are same-origin.
  if (request.method === 'GET' && !pathname.startsWith('/api/') && !pathname.includes('.')) {
    if (!playerKeyOf(request)) {
      response.setHeader('set-cookie', playerCookie(newPlayerKey()));
    }
  }
  if (pathname === '/config.js') {
    return send(
      response,
      200,
      'text/javascript; charset=utf-8',
      [
        "window.__THEDOREY_DRIVE_ASSETS__='/api';",
        "window.__THEDOREY_DRIVE_API__='/api';",
        `window.__THEDOREY_DRIVE_ROOM__='ws://127.0.0.1:${port}/room';`,
        '',
      ].join('\n'),
    );
  }
  if (pathname === '/leaderboard.json') {
    return send(
      response,
      200,
      'application/json; charset=utf-8',
      JSON.stringify(
        leaderboardBody(stats, {
          by: url.searchParams.get('by'),
          limit: url.searchParams.get('limit'),
          key: playerKeyOf(request),
        }),
      ),
    );
  }
  if (pathname === '/stats') {
    return send(
      response,
      200,
      'application/json; charset=utf-8',
      JSON.stringify(ownRowBody(stats, playerKeyOf(request))),
    );
  }
  if (pathname === '/health') {
    return send(response, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
  }
  const wanted = pathname === '/' ? '/index.html' : pathname;
  const file = normalize(join(DIST, wanted));
  if (file.startsWith(DIST + sep) && existsSync(file) && statSync(file).isFile()) {
    response.writeHead(200, {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
    });
    return response.end(readFileSync(file));
  }
  if (!pathname.includes('.')) {
    response.writeHead(200, { 'content-type': MIME['.html'] });
    return response.end(readFileSync(join(DIST, 'index.html')));
  }
  send(response, 404, 'text/plain; charset=utf-8', 'not found');
});

attachRoom(server, hub, { keyOf: (request) => playerKeyOf(request) });
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;

let browser = null;
let breakHold = null;
try {
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({
    headless: true,
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
  });
  const context = await browser.newContext({ viewport: { width: 900, height: 620 } });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  await page.addInitScript((saved) => {
    localStorage.setItem('thedorey.drive.roam', JSON.stringify(saved));
  }, savedRoad);
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.waitForSelector('#drive-start-melee-drive', { timeout: 90_000 });
  // The victory card lives only for the round's break. Software rendering can
  // freeze the page long enough to miss it, so every version of the card is
  // recorded as it appears and the check reads the ledger, not the live DOM.
  // Installed after load because the document element does not exist yet when
  // an init script runs.
  await page.evaluate(() => {
    window.__victory = [];
    const grab = () => {
      const card = document.querySelector('.drive-victory');
      if (!card) return;
      const view = {
        round: card.getAttribute('data-victory-round'),
        state: card.getAttribute('data-victory-state'),
        winner: card.querySelector('.drive-victory__card h2')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        line: card.querySelector('.drive-victory__you-line')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        rows: card.querySelectorAll('.drive-victory__board li').length,
      };
      const last = window.__victory[window.__victory.length - 1];
      if (!last || JSON.stringify(last) !== JSON.stringify(view)) {
        window.__victory.push(view);
      }
    };
    new MutationObserver(grab).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    grab();
  });
  await page.evaluate(() => document.querySelector('#drive-start-melee-drive').click());
  await page.waitForSelector('.drive-scoreboard', { timeout: 90_000 });
  const joined = await page.evaluate(() => ({
    clock: document.querySelector('.drive-scoreboard__clock')?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
    state: document.querySelector('.drive-scoreboard__clock')?.getAttribute('data-match-state') ?? null,
    count: document.querySelector('.drive-scoreboard strong')?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
  }));

  // Either wait out a real round, or take the match's last tick and let the
  // room's own tick end it: in both cases the seat is written down and the
  // page receives the result snapshot.
  if (matchMinutes) {
    console.log(`round-check: playing a real ${matchMinutes}-minute round…`);
    const deadline = Date.now() + matchMinutes * 180_000 + 120_000;
    while (Date.now() < deadline && hub.room.match?.state === 'live') {
      const clock = await page.evaluate(
        () =>
          document.querySelector('.drive-scoreboard__clock')?.textContent?.replace(/\s+/g, ' ').trim() ??
          '(no clock)',
      );
      console.log(`  ${clock} · room tick ${hub.room.tick}/${hub.room.match?.endsAtTick}`);
      await page.waitForTimeout(15_000);
    }
    await page.waitForSelector('.drive-victory', { timeout: 30_000 });
  } else {
    hub.room.tick = (hub.room.match?.endsAtTick ?? MATCH_TICKS) - 1;
    hub.tick();
  }
  const room = {
    state: hub.room.match?.state,
    round: hub.room.match?.round,
    players: hub.room.players.size,
  };

  await page.waitForSelector('.drive-victory', { timeout: 30_000 });
  // The ended view, not a later one: after the break the room clears the
  // street and the card can be repainted for whoever is still seated.
  await page.waitForFunction(
    () =>
      (window.__victory ?? []).some(
        (view) => view.state === 'ended' && /on this host/.test(view.line),
      ),
    null,
    { timeout: 30_000, polling: 250 },
  );
  const card = await page.evaluate(
    () =>
      (window.__victory ?? []).find(
        (view) => view.state === 'ended' && /on this host/.test(view.line),
      ) ?? null,
  );
  if (!card) throw new Error('no victory card recorded an own-result line');

  const cookies = await context.cookies(base);
  const cookie = cookies.find((entry) => entry.name === 'drive_player');
  const body = await (
    await fetch(`${base}/leaderboard.json?by=best&limit=10`, {
      headers: { cookie: `drive_player=${cookie?.value ?? ''}` },
    })
  ).json();

  if (joined.state !== 'live') throw new Error(`joined round is ${joined.state}`);
  const afterRound = new Set(['ended', 'awaiting-map']);
  if (matchMinutes ? !afterRound.has(room.state) : room.state !== 'ended') {
    throw new Error(`room state is ${room.state}`);
  }
  if (card.state !== 'ended') throw new Error(`victory state is ${card.state}`);
  if (card.round !== String(room.round)) throw new Error('the card and the room name different rounds');
  if (!card.winner) throw new Error('the card names no result');
  if (!/^You finished #\d+ of \d+ — \d+ pts · lap \d+/.test(card.line ?? '')) {
    throw new Error(`own-result line reads ${card.line}`);
  }
  if (!/#\d+ on this host · best \d+ pts/.test(card.line ?? '')) {
    throw new Error(`own-result line has no host place/best: ${card.line}`);
  }
  if (!body.you || body.you.rank < 1) throw new Error('the host has no row for this player');
  if (body.you.sessions < 1) throw new Error('the end-of-round flush wrote no session');
  for (const problem of problems) {
    throw new Error(problem);
  }

  // The room clears a finished round after its break and the card folds into a
  // corner chip with it. Hold the break while the card is measured, so every
  // layout below judges one ended card instead of racing the room's clock.
  breakHold = setInterval(() => {
    if (hub.room.match?.state === 'ended') hub.room.match.endedAtTick = hub.room.tick;
  }, 500);

  // A real round ends on its own bell, and the page folds the card into its
  // chip five seconds later — before the checks below reach it. The chip opens
  // the same result again, so measure that rather than a missing card.
  if (!(await page.evaluate(() => !!document.querySelector('.drive-victory__card')))) {
    await page.evaluate(() => document.querySelector('.drive-victory__chip')?.click());
    await page.waitForFunction(() => !!document.querySelector('.drive-victory__card'), null, {
      timeout: 10_000,
      polling: 100,
    });
  }

  // The card on phones. Portrait must not overflow; a short landscape viewport
  // must keep its actions in reach, because there the card scrolls and the row
  // rides its bottom edge rather than waiting for someone to scroll to it. The
  // board's own note has to name the same delay the card does.
  // A desktop pointer keeps the Esc chip and has room for the row on one line.
  const desktop = await page.evaluate(() => {
    const card = document.querySelector('.drive-victory__card');
    const esc = card.querySelector('.drive-victory__esc');
    const close = card.querySelector('.drive-victory__dismiss').getBoundingClientRect();
    const keys = card.querySelector('.drive-victory__keys');
    return {
      esc: esc ? getComputedStyle(esc).display : 'missing',
      keys: keys ? getComputedStyle(keys).display : 'missing',
      close: { w: Math.round(close.width), h: Math.round(close.height) },
    };
  });
  if (desktop.esc === 'none' || desktop.esc === 'missing') {
    throw new Error('the desktop card hides its Esc chip');
  }
  if (desktop.keys === 'none' || desktop.keys === 'missing') {
    throw new Error('the desktop card hides its Shift+R hint');
  }
  if (desktop.close.h > 50) {
    throw new Error(`the desktop Close wraps (${desktop.close.w}×${desktop.close.h})`);
  }

  // Every action at once, the way a player who has used the card sees it: the
  // hint retired, its help reopened, and the card moved off its corner so the
  // reset shows. The five-action card is the portrait that gets measured.
  // The break card eases between its wide and folded (live) shapes, and a
  // measurement taken mid-ease reads a card that never exists on screen. Run
  // the measurements without that transition so each one is a settled layout.
  await page.addStyleTag({
    content: '.drive-victory, .drive-victory * { transition: none !important; }',
  });

  await page.setViewportSize({ width: 320, height: 700 });
  await page.evaluate(() => document.querySelector('.drive-victory__hint-close')?.click());
  await page.waitForTimeout(100);
  await page.evaluate(() => document.querySelector('.drive-victory__help')?.click());
  await page.waitForTimeout(100);
  // Only a pinned card is draggable, and a moved card is what grows a reset.
  await page.evaluate(() => document.querySelector('.drive-victory__pin')?.click());
  await page.waitForTimeout(100);
  const cardBox = await page.locator('.drive-victory__card').boundingBox();
  if (cardBox) {
    await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(30, 30, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(300);
  }

  // A coarse pointer is what gives the hint's × its thumb-sized target; the
  // layouts below, which run on a desktop pointer, only prove it stays there. Measure it
  // here, while the reopened hint is certainly up, then hand the pointer back
  // so the layouts below are the desktop-pointer ones.
  let touchHint = null;
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await page.waitForTimeout(200);
    touchHint = await page.evaluate(() => {
      const box = document.querySelector('.drive-victory__hint-close')?.getBoundingClientRect();
      return {
        coarse: matchMedia('(pointer: coarse)').matches,
        w: box ? Math.round(box.width) : 0,
        h: box ? Math.round(box.height) : 0,
      };
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  } catch (error) {
    throw new Error(`coarse-pointer emulation failed: ${String(error?.message ?? error)}`);
  }
  if (!touchHint.coarse) throw new Error('touch emulation did not flip pointer: coarse');
  if (touchHint.w < 26 || touchHint.h < 26) {
    throw new Error(`the touch hint × is ${touchHint.w}×${touchHint.h}, not a thumb target`);
  }
  await page.waitForTimeout(150);

  const measureCard = () =>
    page.evaluate(() => {
      const card = document.querySelector('.drive-victory__card');
      const c = card.getBoundingClientRect();
      const measure = (selector) => {
        const el = card.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          w: Math.round(r.width),
          h: Math.round(r.height),
          inside:
            r.left >= c.left - 1 &&
            r.right <= c.right + 1 &&
            r.top >= c.top - 1 &&
            r.bottom <= c.bottom + 1,
        };
      };
      const close = card.querySelector('.drive-victory__dismiss').getBoundingClientRect();
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        cardWidth: Math.round(c.width),
        esc: (() => {
          const el = card.querySelector('.drive-victory__esc');
          return el ? getComputedStyle(el).display : 'missing';
        })(),
        keys: (() => {
          const el = card.querySelector('.drive-victory__keys');
          return el ? getComputedStyle(el).display : 'missing';
        })(),
        scrollWidth: document.documentElement.scrollWidth,
        card: {
          top: Math.round(c.top),
          bottom: Math.round(c.bottom),
          left: Math.round(c.left),
          right: Math.round(c.right),
        },
        overflow: card.scrollWidth - card.clientWidth,
        close: { top: Math.round(close.top), bottom: Math.round(close.bottom) },
        // The hint sits in the scrolling part of the card, so at 320 px of
        // height it can be above the fold; the action row is the sticky one.
        buttons: {
          close: measure('.drive-victory__dismiss'),
          pin: measure('.drive-victory__pin'),
          reset: measure('.drive-victory__reset'),
          help: measure('.drive-victory__help'),
          hint: measure('.drive-victory__hint-close'),
        },
        note:
          document
            .querySelector('.drive-scoreboard__note')
            ?.textContent?.replace(/\s+/g, ' ')
            .trim() ?? null,
      };
    });

  const layouts = {};
  // The five-action portrait card is measured while the drag still stands: a
  // moved card is what grows the reset. That drag also snaps the card to a
  // corner, and the snap offset follows it across viewports, so the card is
  // put back to rest before anything else is measured.
  await page.setViewportSize({ width: 320, height: 700 });
  await page.waitForTimeout(200);
  layouts.portrait = await measureCard();
  await page.evaluate(() => document.querySelector('.drive-victory__reset')?.click());
  await page.waitForTimeout(250);

  for (const [label, width, height] of [
    ['landscape', 640, 320],
    ['small', 280, 700],
    // 700 px is where the phone rules stop: the last width they cover and the
    // first they do not, so a row that only fits below cannot slip through.
    ['boundary', 700, 700],
    ['just-over', 701, 700],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(200);
    layouts[label] = await measureCard();
  }

  for (const label of ['portrait', 'landscape', 'small', 'boundary', 'just-over']) {
    const layout = layouts[label];
    if (layout.scrollWidth > layout.width + 1) {
      throw new Error(`${label}: the page scrolls sideways (${layout.scrollWidth} > ${layout.width})`);
    }
    if (layout.card.left < -1 || layout.card.right > layout.width + 1) {
      throw new Error(
        `${label}: the card leaves the viewport (${JSON.stringify(layout.card)})`,
      );
    }
    if (layout.overflow > 1) {
      throw new Error(`${label}: the card overflows by ${layout.overflow} px`);
    }
    // A phone has no keyboard: both key hints must be gone below 700 px and
    // back at 701, where the same card still has a row that fits.
    const phone = layout.width <= 700;
    for (const name of ['esc', 'keys']) {
      if (phone && layout[name] !== 'none') {
        throw new Error(`${label}: the ${name} key hint shows on a phone (${layout[name]})`);
      }
      if (!phone && (layout[name] === 'none' || layout[name] === 'missing')) {
        throw new Error(`${label}: the desktop card hides its ${name} key hint`);
      }
    }
    for (const [name, button] of Object.entries(layout.buttons)) {
      // Reset only exists while the card sits away from its corner.
      if (!button && (name !== 'reset' || label === 'portrait')) {
        throw new Error(`${label}: ${name} is missing`);
      }
    }
    // The hint's row scrolls with the card, so on a short screen it can sit
    // above the fold; the action row is the one that must stay in the card.
    const actions = label === 'portrait' ? ['close', 'pin', 'reset', 'help'] : ['close', 'pin', 'help'];
    for (const name of actions) {
      if (!layout.buttons[name].inside) {
        throw new Error(
          `${label}: ${name} ${JSON.stringify(layout.buttons[name])} leaves the card ${JSON.stringify(layout.card)}`,
        );
      }
    }
    for (const name of ['close', 'pin']) {
      const button = layout.buttons[name];
      if (button.w < 20 || button.h < 18) throw new Error(`${label}: ${name} is ${button.w}×${button.h}`);
      // A wrapped label makes the whole row two lines high on a phone.
      if (button.h > 50) {
        throw new Error(
          `${label}: ${name} wraps (${button.w}×${button.h}) in ${layout.width}×${layout.height}, card ${layout.card.left}–${layout.card.right}, ` +
            `buttons ${JSON.stringify(layout.buttons)}`,
        );
      }
    }
    if (!/rings after 150 ms/.test(layout.note ?? '')) {
      throw new Error(`${label}: the board note does not name the delay (${layout.note})`);
    }
  }
  // The folded result — the pill in the corner once the next round runs — is
  // built here from the card's own aside classes and Angular's scoped
  // attribute, because it only exists while a live round does. It has to stay
  // on screen at phone widths, where a long winner line could otherwise push
  // its "view result" off the edge.
  const measureChip = () =>
    page.evaluate(() => {
      const host = document.querySelector('.drive-victory');
      const scope = [...host.attributes]
        .map((attribute) => attribute.name)
        .find((name) => name.startsWith('_ngcontent'));
      const aside = document.createElement('aside');
      aside.className = 'drive-victory drive-victory--chip';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'drive-victory__chip';
      button.textContent = '🏆 A long winner name took round 1 · 1 pts · view result';
      if (scope) {
        aside.setAttribute(scope, '');
        button.setAttribute(scope, '');
      }
      aside.appendChild(button);
      host.parentElement.appendChild(aside);
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return {
          left: Math.round(r.left),
          right: Math.round(r.right),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      };
      const chip = {
        width: window.innerWidth,
        height: window.innerHeight,
        page: document.documentElement.scrollWidth,
        button: box(button),
      };
      aside.remove();
      return chip;
    });

  const chips = {};
  for (const [label, width, height] of [
    ['portrait', 320, 700],
    ['landscape', 640, 320],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(200);
    chips[label] = await measureChip();
    const chip = chips[label];
    if (chip.page > chip.width + 1) {
      throw new Error(`chip ${label}: the page scrolls sideways (${chip.page} > ${chip.width})`);
    }
    if (chip.button.left < -1 || chip.button.right > chip.width + 1) {
      throw new Error(`chip ${label}: the pill leaves the viewport (${JSON.stringify(chip.button)})`);
    }
    if (chip.button.top < -1 || chip.button.bottom > chip.height + 1) {
      throw new Error(`chip ${label}: the pill is below the fold (${JSON.stringify(chip.button)})`);
    }
    if (chip.button.h < 28) throw new Error(`chip ${label}: the pill is only ${chip.button.h} px tall`);
  }

  // The real chip, not a stand-in: a live round on the room and the card
  // unpinned, so the page folds it itself. The card the driver taps has to stay
  // on screen at 320 px and the tap has to bring every final standing back.
  clearInterval(breakHold);
  breakHold = null;
  await page.evaluate(() => {
    const pin = document.querySelector('.drive-victory__pin');
    if (pin?.getAttribute('aria-pressed') === 'true') pin.click();
  });
  const roundNow = hub.room.match.round;
  // The room's own next bell, not a doctored state: scores reset and the clock
  // runs again, and the frozen result is what a driver would still be reading.
  if (!startMatch(hub.room)) throw new Error('the room did not start another round');
  await page.setViewportSize({ width: 320, height: 700 });
  // The fold is a five-second timer in the page, so the chip is polled rather
  // than waited for as a selector: it is the page's own render, not a state the
  // check can set.
  await page.waitForFunction(
    () => {
      const chip = document.querySelector('.drive-victory__chip');
      if (!chip) return false;
      const box = chip.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && getComputedStyle(chip).visibility !== 'hidden';
    },
    null,
    { timeout: 20_000, polling: 200 },
  );
  const liveChip = await page.evaluate(() => {
    const chip = document.querySelector('.drive-victory__chip');
    const box = chip.getBoundingClientRect();
    return {
      text: chip.textContent.replace(/\s+/g, ' ').trim(),
      round: chip.closest('.drive-victory')?.dataset.victoryRound,
      w: Math.round(box.width),
      h: Math.round(box.height),
      left: Math.round(box.left),
      right: Math.round(box.right),
      page: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    };
  });
  await page.screenshot({ path: resolve(root, 'scripts/tmp-chip.png') });
  if (!/view result/.test(liveChip.text)) {
    throw new Error(`the folded chip does not offer the result: ${liveChip.text}`);
  }
  if (liveChip.round !== String(roundNow)) {
    throw new Error(`the chip names round ${liveChip.round}, the room ${roundNow}`);
  }
  if (liveChip.page > liveChip.viewport + 1) {
    throw new Error(`the live chip scrolls the page (${liveChip.page} > ${liveChip.viewport})`);
  }
  if (liveChip.left < -1 || liveChip.right > liveChip.viewport + 1) {
    throw new Error(`the live chip leaves the viewport (${liveChip.left}–${liveChip.right})`);
  }
  if (liveChip.h < 28) throw new Error(`the live chip is only ${liveChip.h} px tall`);

  await page.evaluate(() => document.querySelector('.drive-victory__chip')?.click());
  await page.waitForFunction(() => !!document.querySelector('.drive-victory__card'), null, {
    timeout: 5_000,
    polling: 100,
  });
  await page.waitForTimeout(250);
  const expanded = await page.evaluate(() => {
    const card = document.querySelector('.drive-victory__card');
    const box = card?.getBoundingClientRect();
    return {
      rows: document.querySelectorAll('.drive-victory__board li').length,
      chip: !!document.querySelector('.drive-victory__chip'),
      pin: document.querySelector('.drive-victory__pin')?.getAttribute('aria-pressed'),
      card: box && {
        left: Math.round(box.left),
        right: Math.round(box.right),
        top: Math.round(box.top),
        bottom: Math.round(box.bottom),
        w: Math.round(box.width),
        h: Math.round(box.height),
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  });
  if (expanded.chip) throw new Error('the chip is still up after the tap');
  const reopened = expanded.card;
  if (!reopened || reopened.w < 1 || reopened.h < 1) {
    throw new Error(`the expanded card has no box (${JSON.stringify(reopened)})`);
  }
  if (reopened.left < -1 || reopened.right > expanded.viewport.width + 1) {
    throw new Error(`the expanded card leaves the screen (${JSON.stringify(reopened)})`);
  }
  if (expanded.rows !== card.rows) {
    throw new Error(`the expanded card shows ${expanded.rows} of ${card.rows} standings`);
  }
  if (expanded.pin !== 'false') throw new Error('the expanded card came back pinned');

  const short = layouts.landscape;
  if (short.close.top < 0 || short.close.bottom > short.height + 1) {
    throw new Error(`landscape: Close needs a scroll (${JSON.stringify(short.close)})`);
  }

  console.log(
    `round-check: OK — ${joined.count}, ` +
      (matchMinutes ? `a real ${matchMinutes}-minute round` : "ended on the room's own tick") +
      ` (${card.rows} standings), and "${card.line}"` +
      ` · 320 px: card ${layouts.portrait.card.left}–${layouts.portrait.card.right}, ` +
      `close ${layouts.portrait.buttons.close.w}×${layouts.portrait.buttons.close.h}; ` +
      `landscape close at ${short.close.top}–${short.close.bottom}/${short.height}; ` +
      `boundary card ${layouts.boundary.cardWidth} px, close ` +
      `${layouts.boundary.buttons.close.w}×${layouts.boundary.buttons.close.h}, ` +
      `touch hint × ${touchHint.w}×${touchHint.h}, desktop Esc ${desktop.esc}, ` +
      `chip ${chips.portrait.button.w}×${chips.portrait.button.h}/${chips.landscape.button.w}×${chips.landscape.button.h}, ` +
      `live chip ${liveChip.w}×${liveChip.h} opened ${expanded.rows} standings`,
  );
} catch (error) {
  console.error('round-check: error:', String(error?.message ?? error));
  if (browser) {
    const pages = browser.contexts().flatMap((context) => context.pages());
    for (const page of pages) {
      console.error(
        'round-check: page state:',
        JSON.stringify({
          ledger: await page.evaluate(() => window.__victory ?? null).catch(() => 'unavailable'),
          url: page.url(),
        }),
      );
    }
  }
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  clearInterval(breakHold);
  hub.stop();
  server.closeAllConnections?.();
  server.close();
  stats.close();
}
