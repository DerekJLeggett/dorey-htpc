#!/usr/bin/env node
/**
 * The public host for `standalone/drive`.
 *
 * It does five things and deliberately nothing else:
 *
 * 1. serves the built page (with a SPA fallback and honest MIME types),
 * 2. answers `/config.js`, which is where the page learns what its host has,
 * 3. proxies ONE third-party read that a plain page cannot make itself: a
 *    brand logo from Google's favicon service, which refuses a browser's
 *    cross-origin `fetch` (measured 2026-12-06: the first roam from a browser
 *    logged `…/s2/favicons… blocked by CORS policy`). Never an open proxy —
 *    the URL is reduced to a host and a path that are compared, not trusted,
 * 4. runs a room, because the desktop shell's is LAN-only (see below),
 * 5. keeps a player's record — time in the room, points, laps, hits and a
 *    leaderboard — under an identity this host issues and the page never sees
 *    (`identity.mjs`, `stats.mjs`). A browser only gets a row by holding the
 *    cookie it was given; the numbers in it are the room's own.
 *
 * The two optional halves:
 *
 * - No AZ 511 traffic UNLESS a key is set. The feed needs a developer key, so
 *   it is read HERE and shaped by `az511.mjs` (a port of the shell's rules);
 *   the page then reads this host's `/api/az511/*` and the key never reaches
 *   the browser. With no key those routes answer `configured: false` and a
 *   sentence naming where keys come from. `DRIVE_TRAFFIC_API` points the page
 *   at a DIFFERENT base instead (an external proxy), which is why the routes
 *   below are documented rather than required:
 *
 *   GET  {DRIVE_TRAFFIC_API}/status  → {configured, source, note}
 *   GET  {DRIVE_TRAFFIC_API}/events  → Az511TrafficEvent[]
 *   GET  {DRIVE_TRAFFIC_API}/signs   → Az511MessageSign[]
 *   GET  {DRIVE_TRAFFIC_API}/alerts  → Az511Alert[]
 *
 * - And a ROOM, because the desktop shell's is LAN-only and a public page has
 *   no shell behind it. `room.mjs` is the free-for-all ported with the same
 *   physics and the same wire as `multiplayer.rs`; this file mounts it at
 *   `/room` (websocket) and `/room/status` (the lobby's plain read), and
 *   `DRIVE_ROOM_URL` names an external room instead. Without it the page draws
 *   its drive and says its host did not configure a room.
 *
 * Usage:  node server.mjs   (PORT=8090 HOST=0.0.0.0 node server.mjs)
 */
import { feed as az511Feed, status as az511Status } from './az511.mjs';
import { newPlayerKey, playerCookie, playerKeyOf } from './identity.mjs';
import { leaderboardBody, leaderboardHtml, ownRowBody } from './leaderboard.mjs';
import { loadRoadStore, prebuiltAt, refreshRoadStore } from './roads.mjs';
import { MATCH_TICKS, RoomHub, TICK_MS, attachRoom } from './room.mjs';
import { StatsStore } from './stats.mjs';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DIST = resolve(process.env.DRIVE_DIST ?? join(HERE, '..', 'drive', 'dist', 'drive', 'browser'));
const PORT = Number(process.env.PORT ?? 8090);
const HOST = process.env.HOST ?? '127.0.0.1';
const TRAFFIC_API = (process.env.DRIVE_TRAFFIC_API ?? '').trim();
const ROOM = (process.env.DRIVE_ROOM_URL ?? '').trim();
/** What the page is told its API base is: an external proxy, else this host. */
const API_BASE = TRAFFIC_API || '/api';
const AZ511_KEYED = Boolean((process.env.AZ511_API_KEY ?? '').trim());
/**
 * The room this host runs itself, unless one is configured elsewhere.
 *
 * `DRIVE_ROOM_URL` names an EXTERNAL room (a service with its own authority),
 * and then this host starts none — two rooms on one page is a lobby that reads
 * one and joins the other. `DRIVE_ROOM=0` switches the hosted room off without
 * naming a replacement, which is a host that draws a drive and no lobby.
 */
const ROOM_ENABLED = String(process.env.DRIVE_ROOM ?? '1') !== '0';
/**
 * The player record. On by default, because a leaderboard that nobody turned on
 * is the feature not existing; `DRIVE_STATS=0` is a host that keeps nothing.
 *
 * The default file lives beside the host so a bare `node server.mjs` writes
 * somewhere findable; a container points it at a mounted volume (`/app/data`),
 * which is what makes the record outlive a deploy.
 */
const STATS_ON = String(process.env.DRIVE_STATS ?? '1') !== '0';
const STATS_FILE = (process.env.DRIVE_STATS_FILE ?? join(HERE, 'data', 'stats.json')).trim();
/** @type {import('./stats.mjs').StatsStore | null} */
let STATS = null;
/** @type {number | null} */
let STATS_OPENED_AT = null;

/**
 * The record, opened on first use. Importing this module for a test reads no
 * stats file; a direct run opens it the first time a page, socket or report
 * needs it, which is the request that was going to read it anyway.
 */
export function statsStore() {
  if (!STATS_ON) {
    return null;
  }
  if (!STATS) {
    STATS = new StatsStore({ file: STATS_FILE });
    STATS_OPENED_AT = Date.now();
  }
  return STATS;
}

// Closing is the owner's job, and it must not open a store that never lived.
statsStore.closeIfOpen = () => {
  STATS?.close();
};

/** The startup banner's stats line, honest before and after the lazy open. */
export function statsBanner() {
  if (!STATS_ON) {
    return 'off';
  }
  return STATS ? `${STATS.size} players in ${STATS.file}` : `ready at ${STATS_FILE}`;
}

/** The health read: whether the lazy record has been opened yet. */
/**
 * A probe-friendly age: `167 ms`, `42s`, `3m 10s`, `2h 05m`.
 *
 * @param {number} ms
 */
function ageText(ms) {
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  const total = Math.round(ms / 1000);
  if (total < 60) {
    return `${total}s`;
  }
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) {
    return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${String(rest).padStart(2, '0')}m` : `${hours}h`;
}

export function statsHealth() {
  if (!STATS_ON) {
    return false;
  }
  if (!STATS) {
    return {
      file: STATS_FILE,
      players: 0,
      opened: false,
      openedAt: null,
      openedForMs: null,
      openedFor: null,
    };
  }
  return {
    file: STATS.file,
    players: STATS.size,
    opened: true,
    openedAt: STATS_OPENED_AT,
    // The relative form is what a probe usually wants; the absolute one stays
    // so a log line can still be matched to a clock.
    openedForMs: STATS_OPENED_AT === null ? 0 : Math.max(0, Date.now() - STATS_OPENED_AT),
    openedFor: STATS_OPENED_AT === null ? '0 ms' : ageText(Math.max(0, Date.now() - STATS_OPENED_AT)),
  };
}
/**
 * The street's opponents: how good they are, and how many the street holds.
 *
 * `DRIVE_BOT_LEVEL` is `rookie`, `pro` (the default) or `ace`. The count is not
 * configured because it follows the room: one human races three bots, four
 * humans race each other and nobody at all leaves the street empty.
 */
const BOT_LEVEL = (process.env.DRIVE_BOT_LEVEL ?? '').trim();
/** The default map: the radius in miles the street's boundary is drawn at. */
const MAP_RADIUS_MI = (process.env.DRIVE_MAP_RADIUS_MI ?? '').trim();
/**
 * How long a round lasts: five minutes unless a host says otherwise.
 *
 * A public room wants the five minutes the page prints; a private host testing
 * a rotation, or a friend's small room, may want one. The room clamps whatever
 * arrives to a minute..an hour, so a typo cannot make a round a second long.
 */
const MATCH_MINUTES = Number((process.env.DRIVE_MATCH_MINUTES ?? '').trim());
const MATCH_TICKS_OPTION =
  Number.isFinite(MATCH_MINUTES) && MATCH_MINUTES > 0
    ? Math.round((MATCH_MINUTES * 60_000) / TICK_MS)
    : undefined;
/** What the room will actually run: the default five minutes, clamped 1–60. */
const ROUND_MINUTES = MATCH_TICKS_OPTION
  ? Number(Math.min(60, Math.max(1, MATCH_MINUTES)).toFixed(2))
  : 5;
/**
 * How long a dragged result must sit over the scoreboard before the board's
 * ring shows. The page handles the hover itself; this only hands it down, and
 * a host that likes a twitchier (or calmer) ring can say so. Clamped to five
 * seconds so a typo cannot leave the ring effectively off.
 */
const VICTORY_HOVER_MS = (() => {
  const text = (process.env.DRIVE_VICTORY_HOVER_MS ?? '').trim();
  // Number('') is 0: an unset variable must mean the default, not no delay.
  const raw = text ? Number(text) : Number.NaN;
  return Number.isFinite(raw) && raw >= 0 ? Math.min(5_000, Math.round(raw)) : 150;
})();
const ROUND_MS = (MATCH_TICKS_OPTION ?? MATCH_TICKS) * TICK_MS;
/** Opponents on by default; `DRIVE_BOTS=0` is a host that wants an empty street. */
const BOTS_ON = String(process.env.DRIVE_BOTS ?? '1') !== '0';
const ROOM_HUB =
  ROOM_ENABLED && !ROOM
    ? new RoomHub({
        stats: statsStore,
        bots: BOTS_ON,
        botLevel: BOT_LEVEL || undefined,
        radiusMiles: MAP_RADIUS_MI ? Number(MAP_RADIUS_MI) : undefined,
        matchTicks: MATCH_TICKS_OPTION,
      })
    : null;
/**
 * One access line per request. On by default, because a public host whose only
 * trace is a process that is still up cannot answer "what happened at 21:04".
 * `DRIVE_LOG=0` silences it for an operator who wants the banner only.
 */
const LOG_REQUESTS = String(process.env.DRIVE_LOG ?? '1') !== '0';
/**
 * The prebuilt streets, read once at startup.
 *
 * The default sits beside this file, so a bare `node server.mjs` and a deploy
 * that copies `host/` both find it; `DRIVE_ROADS_FILE` is for an operator with
 * streets somewhere else. A missing or unreadable file is an empty store — a
 * page that waits for Overpass, which is what it did before this existed.
 */
const ROADS_FILE = (process.env.DRIVE_ROADS_FILE ?? join(HERE, 'prebuilt-roads.json')).trim();
/**
 * The published branch a scheduled job refreshes the store on, if any.
 *
 * The store is a map snapshot; without this, a box would serve the streets it
 * was deployed with until somebody ran the script by hand. The host reads the
 * branch at start and twice a day, keeps the working store on any failure, and
 * needs no redeploy to follow the map.
 */
const ROADS_URL = (process.env.DRIVE_ROADS_URL ?? '').trim();
/** @type {ReturnType<typeof loadRoadStore> | null} */
let ROADS = null;

/** Loaded on first use: importing this module for a test reads no roads file. */
function roadsStore() {
  ROADS ??= loadRoadStore(ROADS_FILE);
  return ROADS;
}

const MIME = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.pbf': 'application/x-protobuf',
}));

/** The logo service, and only it: a host and a path, both compared literally. */
const LOGO_HOST = 'www.google.com';
const LOGO_PATH = '/s2/favicons';
/**
 * The favicon proxy is the one route that makes THIS host spend a third
 * party's bandwidth, so it is the one route with a budget: sixty reads a minute
 * per caller. A page needs a handful — one per brand in the inset legend — and
 * a loop needs the answer to stop. The budget is counted before the allowlist
 * is checked, so a scan that is refused still costs its caller a slot.
 */
const LOGO_LIMIT = 60;
const LOGO_WINDOW_MS = 60_000;
const logoBudgets = new Map();
/**
 * Favicons the service does not have, and when that was learned.
 *
 * A domain with no favicon answers 404, and a 404 is a broken image in the
 * page and an error line in the console on every visit (measured 2026-12-11:
 * `/api/logo?url=…centricophx.com…` on the first frame of a Phoenix drive).
 * The absence is a fact worth remembering for a few minutes, and the answer is
 * a blank image rather than a failure: the badge falls back to its kind's mark
 * either way, and nothing about a brand logo is worth a console error.
 */
const LOGO_MISS_MS = 5 * 60_000;
const logoMisses = new Map();
/** A 1x1 transparent PNG: a favicon that does not exist, drawn as nothing. */
const BLANK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYGD4DwABBAEAX+Xl4QAAAABJRU5ErkJggg==',
  'base64',
);

/** @param {import('node:http').ServerResponse} response */
function sendBlankLogo(response) {
  response.writeHead(200, {
    'content-type': 'image/png',
    'content-length': String(BLANK_PNG.length),
    'cache-control': 'public, max-age=300',
  });
  response.end(BLANK_PNG);
}

/** @param {string} ip */
function logoBudget(ip) {
  const now = Date.now();
  const row = logoBudgets.get(ip);
  if (!row || row.resetAt <= now) {
    if (logoBudgets.size > 5_000) {
      for (const [key, value] of logoBudgets) {
        if (value.resetAt <= now) logoBudgets.delete(key);
      }
    }
    logoBudgets.set(ip, { count: 1, resetAt: now + LOGO_WINDOW_MS });
    return { ok: true, retryAfter: 0 };
  }
  if (row.count >= LOGO_LIMIT) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((row.resetAt - now) / 1_000)) };
  }
  row.count += 1;
  return { ok: true, retryAfter: 0 };
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} type
 * @param {string | Buffer} body
 */
const send = (res, status, type, body) => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
};

/**
 * Whether the browser reached this host over TLS.
 *
 * Behind Caddy the socket is plain http, and `X-Forwarded-Proto` is the only
 * honest answer; locally there is no proxy and the socket knows. Both callers
 * need it: the socket URL (a page handed `ws://` on an https origin is blocked
 * as mixed content) and the identity cookie (a `Secure` cookie set over http is
 * refused, which would silently restart a player's record on every visit).
 */
/** @param {import('node:http').IncomingMessage} request */
const secureRequest = (request) => {
  const forwarded = String(request.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return forwarded
    ? forwarded === 'https'
    : Boolean(/** @type {any} */ (request.socket).encrypted);
};

/**
 * The room URL, built per request because it carries the host the page was
 * served from (a preview deployment, a proxy, an https origin all differ).
 *
 * The page's client swaps `ws` → `http` and asks `/status` on the same origin,
 * so the URL must be `ws(s)://<the host that served this page>/room` — never a
 * configured internal address the browser cannot reach.
 */
/** @param {import('node:http').IncomingMessage} request */
const roomUrlFor = (request) => {
  if (ROOM) {
    return ROOM;
  }
  if (!ROOM_HUB) {
    return '';
  }
  const host = request.headers.host ?? `${HOST}:${PORT}`;
  return `${secureRequest(request) ? 'wss' : 'ws'}://${host}/room`;
};

/** @param {string} roomUrl */
const configScript = (roomUrl) => {
  const globals = {
    __THEDOREY_DRIVE_ASSETS__: '/api',
    // This host serves the traffic shapes itself, so the base is its own `/api`
    // — which is also where the favicon proxy lives.
    __THEDOREY_DRIVE_API__: API_BASE,
    __THEDOREY_DRIVE_ROOM__: roomUrl,
    __THEDOREY_DRIVE_VICTORY_HOVER_MS__: VICTORY_HOVER_MS,
  };
  const lines = Object.entries(globals).map(
    ([name, value]) => `window.${name} = ${JSON.stringify(value)};`,
  );
  return `${lines.join('\n')}\n`;
};

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 */
async function proxyLogo(request, response) {
  const budget = logoBudget(clientIp(request));
  if (!budget.ok) {
    response.writeHead(429, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': String(budget.retryAfter),
    });
    return response.end('too many logos');
  }
  const raw = new URL(request.url ?? '/', `http://${request.headers.host ?? HOST}`).searchParams.get('url');
  if (!raw) {
    return send(response, 400, 'text/plain; charset=utf-8', 'no url');
  }
  let target;
  try {
    target = new URL(raw);
  } catch {
    return send(response, 400, 'text/plain; charset=utf-8', 'not a url');
  }
  // Exactly this service: a proxy anyone can point anywhere is a different
  // program, and this one exists for brand favicons only.
  if (target.protocol !== 'https:' || target.hostname !== LOGO_HOST || target.pathname !== LOGO_PATH) {
    return send(response, 403, 'text/plain; charset=utf-8', 'only the favicon service is proxied');
  }
  const missedAt = logoMisses.get(target.href);
  if (missedAt && Date.now() - missedAt < LOGO_MISS_MS) {
    return sendBlankLogo(response);
  }
  try {
    const upstream = await fetch(target, {
      headers: { accept: 'image/*', 'user-agent': 'TheDoreyDrive/0.1 (+standalone host)' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!upstream.ok) {
      // A 404 from the service is "this domain has no favicon", not a fault of
      // this host: remember it and answer with a blank image.
      if (upstream.status === 404) {
        if (logoMisses.size > 500) {
          logoMisses.clear();
        }
        logoMisses.set(target.href, Date.now());
        return sendBlankLogo(response);
      }
      return send(response, 404, 'text/plain; charset=utf-8', `favicon service answered ${upstream.status}`);
    }
    const body = Buffer.from(await upstream.arrayBuffer());
    response.writeHead(200, {
      'content-type': upstream.headers.get('content-type') ?? 'image/png',
      'content-length': String(body.length),
      'cache-control': 'public, max-age=86400',
    });
    response.end(body);
  } catch (error) {
    send(response, 502, 'text/plain; charset=utf-8', `could not read the favicon: ${String(error)}`);
  }
}

/**
 * @param {string} pathname
 * @param {import('node:http').ServerResponse} response
 */
function serveStatic(pathname, response) {
  const wanted = pathname === '/' ? '/index.html' : pathname;
  const file = normalize(join(DIST, wanted));
  // Never outside the build: a `..` that escapes is not a page.
  if (!file.startsWith(DIST + sep) && file !== DIST) {
    return false;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    return false;
  }
  response.writeHead(200, {
    'content-type': MIME.get(extname(file).toLowerCase()) ?? 'application/octet-stream',
    // A hashed bundle may be cached for ever; everything else is checked.
    'cache-control': /[.-][a-z0-9]{8,}\./i.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(file).pipe(response);
  return true;
}

/** The caller's address, from the proxy's header when there is one. */
/** @param {import('node:http').IncomingMessage} request */
const clientIp = (request) => {
  const forwarded = String(request.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return forwarded || request.socket.remoteAddress || '-';
};

/**
 * One request, one line, JSON so a collector can read it.
 *
 * The QUERY STRING is deliberately absent: AZ 511 takes its key as a query
 * parameter and an external traffic proxy may too, so a URL is not a safe thing
 * to reprint. So is the Cookie header — it carries the player key.
 */
/**
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {string} path
 * @param {number} startedAt
 */
const accessLog = (request, response, path, startedAt) => {
  if (!LOG_REQUESTS) {
    return;
  }
  console.log(
    JSON.stringify({
      event: 'request',
      time: new Date().toISOString(),
      method: request.method,
      path,
      status: response.statusCode,
      ms: Math.round(performance.now() - startedAt),
      ip: clientIp(request),
    }),
  );
};

/**
 * The host's one request handler, exported so a test can serve it without the
 * host's port, its room or its real stats file.
 */
/**
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 */
export async function handleRequest(request, response) {
  const startedAt = performance.now();
  // Undecoded on purpose: it is a label, not a route, and it never includes the
  // query string or anything a client could use to forge a log line.
  const loggedPath = (request.url ?? '/').split('?')[0].slice(0, 200);
  response.on('finish', () => accessLog(request, response, loggedPath, startedAt));

  // Cross-origin isolation, so the page's local Whisper can use threaded WASM
  // (SharedArrayBuffer) and WebGPU's compute path instead of the single-thread
  // fallback. Every asset this host serves is same-origin, and the page's map
  // and weather fetches are CORS reads; the one third-party image (Google's
  // favicon service) is already proxied under /api/logo, so require-corp does
  // not strand a resource.
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // Nothing here should be sniffed into a type it is not, framed by another
  // page, or used to reach a camera and a card reader. The microphone and the
  // location stay on: the battle assistant listens and "roam here" asks where
  // the car is. The CSP is deliberately only the two directives that cannot
  // break the page — a script-src for MapLibre, its blob: workers, the WASM
  // runtime and the map CDNs is a policy that needs its own measurement.
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'");
  response.setHeader('Permissions-Policy', 'camera=(), payment=(), geolocation=(self), microphone=(self)');
  // Only over TLS: a browser that is handed HSTS on plain http ignores it, and
  // a cached one would make a plain-http host unreachable. Behind Caddy the
  // forwarded scheme is the honest answer (see `secureRequest`).
  if (secureRequest(request)) {
    response.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }

  // The request line is whatever the client sent, and two ordinary shapes throw:
  // `GET // HTTP/1.1` parses as a protocol-relative URL with no host, and a bad
  // escape (`/%E0`) refuses to decode. Both were an uncaught `TypeError` that
  // ended the process — measured 2026-12-07, one `curl http://host//` killed the
  // deployed host and systemd had to restart it. An unreadable request is that
  // request's 400, never the room's.
  let url;
  let pathname;
  try {
    // A LEADING `//` must be collapsed before the parser sees it: to `new URL`
    // the target is protocol-relative, so `//` has no host and throws, while
    // `//config.js` silently names host `config.js` and serves the page — a
    // script answered with HTML, which is worse than the refusal it replaced.
    const target = (request.url ?? '/').replace(/^\/{2,}/, '/');
    url = new URL(target, `http://${request.headers.host ?? HOST}`);
    // Repeated slashes are one path: `//config.js` is a page request in HTTP's
    // grammar, and serving the page for it would be a script answered with HTML.
    pathname = decodeURIComponent(url.pathname).replace(/\/{2,}/g, '/');
  } catch {
    return send(response, 400, 'text/plain; charset=utf-8', 'bad request');
  }

  /**
   * Who this is, for the record — and only the record.
   *
   * A visitor without a key is given one here, on the page's own response, and
   * the websocket handshake carries it back automatically because it is
   * same-origin. Nothing in the game depends on it: a browser with cookies off
   * drives exactly as before and simply has no row to come back to. `/api/` is
   * skipped so a logo request or a bundle does not mint an identity.
   */
  // A page view mints an identity, so that is what opens the record; health and
  // other API reads must be able to look at it without opening it.
  const pageView =
    request.method === 'GET' && !pathname.startsWith('/api/') && !pathname.includes('.');
  // The stats routes are about THIS caller, so their cookie is read before the
  // lazy store opens: computing the key from `STATS` alone answered `you: null`
  // on the first lobby visit in a fresh process (the store opens a line later),
  // and the player's own rank only appeared after a reload.
  const statsRead =
    pathname === '/leaderboard' ||
    pathname === '/leaderboard.json' ||
    pathname === '/stats';
  let playerKey = STATS || pageView || statsRead ? playerKeyOf(request) : null;
  if ((STATS || pageView) && !playerKey && request.method === 'GET' && !pathname.startsWith('/api/')) {
    playerKey = newPlayerKey();
    response.setHeader(
      'set-cookie',
      playerCookie(playerKey, { secure: secureRequest(request) }),
    );
  }

  if (pathname === '/config.js') {
    return send(response, 200, 'text/javascript; charset=utf-8', configScript(roomUrlFor(request)));
  }
  // The leaderboard: one plain page, and the same rows as JSON for anything
  // that would rather draw its own. Neither is a snapshot — it reads the
  // store, which is what the room wrote down.
  const stats =
    STATS ||
    (pathname === '/leaderboard' || pathname === '/leaderboard.json' || pathname === '/stats'
      ? statsStore()
      : null);
  if (stats && (pathname === '/leaderboard' || pathname === '/leaderboard.json')) {
    const body = leaderboardBody(stats, {
      by: url.searchParams.get('by'),
      limit: url.searchParams.get('limit'),
      key: playerKey,
      roundMs: ROUND_MS,
      hoverMs: VICTORY_HOVER_MS,
    });
    if (pathname === '/leaderboard.json') {
      return send(response, 200, 'application/json; charset=utf-8', JSON.stringify(body));
    }
    return send(
      response,
      200,
      'text/html; charset=utf-8',
      leaderboardHtml(body, {
        updatedMs: stats.now(),
        roundMinutes: ROUND_MINUTES,
        hoverMs: VICTORY_HOVER_MS,
      }),
    );
  }
  // What this browser has done, without exposing anybody else's key: the
  // answer is by cookie, so there is nothing to forge and nothing to probe.
  if (stats && pathname === '/stats') {
    return send(
      response,
      200,
      'application/json; charset=utf-8',
      JSON.stringify(ownRowBody(stats, playerKey)),
    );
  }
  // The lobby's read: who is in the room before joining it. Never a socket.
  if (pathname === '/room/status' && ROOM_HUB) {
    return send(response, 200, 'application/json; charset=utf-8', ROOM_HUB.statusJson());
  }
  if (pathname === '/health') {
    return send(response, 200, 'application/json; charset=utf-8', JSON.stringify({
      ok: existsSync(join(DIST, 'index.html')),
      dist: DIST,
      // "traffic" is whether a feed can ANSWER (a key or an external proxy),
      // not whether the routes exist: with no key they exist and say so.
      traffic: AZ511_KEYED || Boolean(TRAFFIC_API),
      az511: AZ511_KEYED,
      room: Boolean(ROOM || ROOM_HUB),
      // What the record is, or false when this host keeps none. The file is
      // named because "my leaderboard is empty" is usually "the volume is not
      // mounted where I think it is".
      stats: statsHealth(),
    }));
  }
  if (pathname.startsWith('/api/az511/')) {
    const kind = pathname.slice('/api/az511/'.length);
    if (kind === 'status') {
      return send(response, 200, 'application/json; charset=utf-8', JSON.stringify(az511Status()));
    }
    if (kind === 'events' || kind === 'signs' || kind === 'alerts') {
      try {
        const rows = await az511Feed(kind);
        return send(response, 200, 'application/json; charset=utf-8', JSON.stringify(rows));
      } catch (error) {
        // The page draws `error` verbatim: a status and a sentence a person can
        // act on, never a bare "failed".
        const code = Number(error?.status) || 502;
        return send(response, code, 'application/json; charset=utf-8', JSON.stringify({
          error: String(error?.message ?? error),
        }));
      }
    }
    return send(response, 404, 'application/json; charset=utf-8', JSON.stringify({
      error: `no AZ 511 feed named ${kind}`,
    }));
  }
  // The named corners this host already has, so the first press there is a
  // drive instead of a minute on a public service. READ-ONLY by design: the
  // store ships with the host and an anonymous write would let one visitor
  // choose every other visitor's street (see `roads.mjs`).
  if (pathname === '/api/roads') {
    const latText = url.searchParams.get('lat');
    const lonText = url.searchParams.get('lon');
    const lat = latText === null ? NaN : Number(latText);
    const lon = lonText === null ? NaN : Number(lonText);
    const rows = prebuiltAt(roadsStore(), lat, lon);
    // A short public cache: the store changes on a deploy, not per request.
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=300',
    });
    return response.end(JSON.stringify({ roads: rows }));
  }
  if (pathname === '/api/logo') {
    return proxyLogo(request, response);
  }
  if (serveStatic(pathname, response)) {
    return;
  }
  // A page route (`/drive`, a shareable corner) has no file of its own, and the
  // app routes nowhere — every path is the same page.
  if (request.method === 'GET' && !pathname.includes('.')) {
    if (serveStatic('/index.html', response)) {
      return;
    }
  }
  send(response, 404, 'text/plain; charset=utf-8', 'not found');
}

const server = createServer(handleRequest);

// A request that is not even a request is still something an operator wants to
// see — the malformed leading `//` that once killed this process arrived here.
server.on('clientError', (/** @type {NodeJS.ErrnoException} */ error, socket) => {
  if (LOG_REQUESTS) {
    console.warn(
      JSON.stringify({ event: 'client-error', time: new Date().toISOString(), code: error.code }),
    );
  }
  if (!socket.writable || error.code === 'ECONNRESET') {
    socket.destroy();
    return;
  }
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});
// A slowloris is cheap to send and expensive to hold: the defaults (60 s of
// headers, 300 s a request) are generous for a page that answers in
// milliseconds. The websocket is already upgraded and is not bounded by these.
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;

if (ROOM_HUB) {
  // The identity on a socket is the cookie the page was served with. It is not
  // in the join message: a page's claim about who it is would be worth nothing.
  attachRoom(server, ROOM_HUB, { keyOf: (request) => (statsStore() ? playerKeyOf(request) : null) });
}

/**
 * Stop the way a container stops: SIGTERM, then write the room down.
 *
 * A session that is still being driven is in memory and nowhere else; without
 * this, every `docker compose up` would quietly forget the last few minutes of
 * whoever was playing. The timer is the escape hatch for a socket that will not
 * finish, so a shutdown cannot hang a deploy.
 */
const shutdown = () => {
  ROOM_HUB?.stop();
  STATS?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
// An exception that reached the loop is not something to swallow and keep
// serving from: say what it was with its stack, then let systemd restart a
// clean process. Without the line, the only trace is systemd's exit code.
process.on('uncaughtException', (error) => {
  console.error(
    JSON.stringify({
      event: 'uncaught',
      time: new Date().toISOString(),
      error: String(error?.stack ?? error),
    }),
  );
  process.exit(1);
});

/** Bind the port: a direct run does this, an import for tests does not. */
function startServer() {
  server.listen(PORT, HOST, () => {
    console.log(`drive host on http://${HOST}:${PORT}`);
    console.log(`  dist:    ${DIST}${existsSync(join(DIST, 'index.html')) ? '' : '  (NOT BUILT — npm run build in drive/)'}`);
    console.log(`  traffic: ${TRAFFIC_API ? `proxied from ${TRAFFIC_API}` : AZ511_KEYED ? 'AZ 511 via AZ511_API_KEY' : 'no key — the page says the feed is not configured'}`);
    console.log(
      `  room:    ${ROOM || (ROOM_HUB ? `ws://${HOST}:${PORT}/room (this host)` : 'off')}`,
    );
    console.log(
      `  round:   ${ROUND_MINUTES} min of play · DRIVE_MATCH_MINUTES (1–60)`,
    );
    console.log(
      `  ring:    ${VICTORY_HOVER_MS} ms of hover before the scoreboard rings · DRIVE_VICTORY_HOVER_MS (0–5000)`,
    );
    console.log(
      `  stats:   ${statsBanner()}`,
    );
    console.log(`  logos:   /api/logo → ${LOGO_HOST}${LOGO_PATH}`);
    console.log(`  log:     ${LOG_REQUESTS ? 'one JSON line per request (DRIVE_LOG=0 to mute)' : 'off'}`);
    console.log(
      `  roads:   ${roadsStore().length} prebuilt · ${ROADS_URL ? `refreshed from ${ROADS_URL}` : 'deployed copy only (DRIVE_ROADS_URL is unset)'}`,
    );
    if (ROADS_URL) {
      startRoadRefresh();
    }
  });
}

const startedDirectly =
  Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;
if (startedDirectly) {
  startServer();
}

/**
 * Follow the published store in the background, twice a day.
 *
 * The deployed copy is the fallback; a refresh that fails keeps it, and the
 * only thing an operator sees is a line when the store really changed. The
 * first read is here rather than at import so the host starts at once and a
 * slow branch cannot hold the port.
 */
function startRoadRefresh() {
  const every = 12 * 60 * 60 * 1000;
  const refresh = async () => {
    const next = await refreshRoadStore({ url: ROADS_URL, base: roadsStore() });
    if (next === ROADS) {
      return;
    }
    ROADS = next;
    console.log(
      JSON.stringify({ event: 'roads-refreshed', time: new Date().toISOString(), rows: ROADS.length }),
    );
  };
  void refresh();
  const timer = setInterval(refresh, every);
  timer.unref();
}
