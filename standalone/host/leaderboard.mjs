/**
 * The leaderboard, as JSON for a client and as one plain page for a person.
 *
 * Server-rendered on purpose: the page itself is vendored from the app (the
 * README's first rule), so a leaderboard drawn by the drive would be a screen
 * this host cannot change. A table served from here is the host's own, works
 * with scripting off, and cannot drift from the numbers it reports.
 *
 * Everything a visitor typed is escaped. A display name is 18 characters of
 * whatever somebody chose, and this is the one place it is rendered as HTML.
 */
import { SORTS } from './stats.mjs';

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;

/** One duration, in the units a person reads it in. */
/** @param {number} ms */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
  if (total < 60) {
    return `${Math.round(total)} s`;
  }
  const minutes = Math.floor(total / 60);
  const seconds = Math.round(total % 60);
  if (minutes < 60) {
    return seconds ? `${minutes} m ${seconds} s` : `${minutes} m`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} m` : `${hours} h`;
}

/** @param {unknown} value */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The ordering a request asked for, defaulting rather than failing. */
/** @param {any} raw */
export function sortOf(raw) {
  return SORTS.has(raw) ? raw : 'time';
}

/** @param {any} raw */
export function limitOf(raw) {
  const number = Number(raw);
  if (!Number.isFinite(number) || number <= 0) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, Math.floor(number));
}

/**
 * The JSON body: the ordering, the rows, and what this reader himself has done.
 *
 * `you` is by cookie, so the same page can say "you are 14th" without the client
 * sending an id it could forge. `you: null` is a reader this host has never
 * seen, which is not an empty leaderboard and is not reported as one.
 *
 * @param {import('./stats.mjs').StatsStore} store
 * @param {{ by?: string | null, limit?: string | number | null, key?: string | null }} [options]
 */
export function leaderboardBody(
  store,
  { by = 'time', limit = DEFAULT_LIMIT, key = null, roundMs = null, hoverMs = null } = {},
) {
  const order = sortOf(by);
  const players = store.leaderboard({ by: order, limit: limitOf(limit) });
  const mine = store.rowOf(key);
  return {
    by: order,
    limit: limitOf(limit),
    // The host's round length, so a client reading this board can quote it.
    ...(Number.isFinite(roundMs) && roundMs > 0 ? { roundMs: Math.round(roundMs) } : {}),
    // The host's ring delay, for a client that draws its own scoreboard note.
    ...(Number.isFinite(hoverMs) && hoverMs >= 0 ? { hoverMs: Math.round(hoverMs) } : {}),
    players,
    you: mine
      ? {
          id: mine.id,
          name: mine.name,
          rank:
            1 +
            [...store.players.values()].filter(
              (row) => (SORTS.get(order) ?? SORTS.get('time') ?? (() => 0))(row, mine) < 0,
            ).length,
          playedMs: mine.playedMs,
          sessions: mine.sessions,
          points: mine.points,
          bestScore: mine.bestScore,
          laps: mine.laps,
        }
      : null,
  };
}

const TABS = [
  ['time', 'Time in the room'],
  ['points', 'Points'],
  ['best', 'Best room'],
  ['laps', 'Laps'],
  ['map', 'Map size (best)'],
];

/** The room's default corridor: a row that never left it has no map story. */
const DEFAULT_MAP_RADIUS_M = 5 * 1609.344;

/** The caption under a driver's name, or null when every round was the default. */
/** @param {any} row */
function mapLine(row) {
  const lastM = Number(row.mapRadiusM) || 0;
  const bestM = Number(row.bestMapRadiusM) || 0;
  /** @param {number} metres */
  const off = (metres) => metres > 0 && Math.abs(metres - DEFAULT_MAP_RADIUS_M) > 1;
  if (!row.mapFix && !off(lastM) && !off(bestM)) {
    return null;
  }
  // A default last round says nothing about a driver who once played big: show
  // the best instead of the room default.
  const size =
    !off(lastM) && off(bestM)
      ? `${(bestM / 1609.344).toFixed(1)} mi (best)`
      : bestM > 0 && Math.abs(bestM - lastM) > 1
        ? `last ${(lastM / 1609.344).toFixed(1)} mi · best ${(bestM / 1609.344).toFixed(1)} mi`
        : `${(lastM / 1609.344).toFixed(1)} mi`;
  return `${size}${row.mapFix ? ` · fixed by ${escapeHtml(row.mapFix.name)}` : ''}`;
}

/** The /stats answer: this cookie's own row, or a known:false for a stranger. */
/**
 * @param {import('./stats.mjs').StatsStore} store
 * @param {string | null} key
 */
export function ownRowBody(store, key) {
  const row = store.rowOf(key);
  return {
    known: Boolean(row),
    you: row
      ? {
          name: row.name,
          playedMs: row.playedMs,
          sessions: row.sessions,
          points: row.points,
          bestScore: row.bestScore,
          laps: row.laps,
          hits: row.hits,
          wrecks: row.wrecks,
          shots: row.shots,
          lastSeenMs: row.lastSeenMs,
          mapRadiusM: row.lastMapRadiusM,
          bestMapRadiusM: row.bestMapRadiusM,
          mapFix: row.lastMapFix,
        }
      : null,
  };
}

/**
 * The page.
 *
 * Refreshing itself every 30 s is what keeps a printed leaderboard from being a
 * lie by the second tick; `<meta http-equiv>` is the one way to do that without
 * a line of script.
 */
/**
 * @param {{ players: Array<Record<string, any>>, by?: string, you?: Record<string, any> | null }} body
 * @param {{ updatedMs?: number, roundMinutes?: number, hoverMs?: number }} [options]
 */
export function leaderboardHtml(
  body,
  { updatedMs = Date.now(), roundMinutes = 5, hoverMs = 150 } = {},
) {
  const rows = body.players
    .map((row) => {
      const map = mapLine(row);
      return `<tr>
      <td class="rank">${row.rank}</td>
      <td class="name">${escapeHtml(row.name)}${body.you && row.id === body.you.id ? ' <span class="you">you</span>' : ''}${
        map ? `<small class="map">${map}</small>` : ''
      }</td>
      <td>${formatDuration(row.playedMs)}</td>
      <td>${row.sessions}</td>
      <td>${row.points}</td>
      <td>${row.bestScore}</td>
      <td>${row.laps}</td>
      <td>${row.hits}</td>
      <td>${row.wrecks}</td>
      <td>${row.foeWrecks}</td>
    </tr>`;
    })
    .join('\n');
  const tabs = TABS.map(
    ([sort, label]) =>
      `<a href="/leaderboard?by=${sort}"${sort === body.by ? ' class="on"' : ''}>${label}</a>`,
  ).join('\n      ');
  const mine = body.you
    ? `<p class="you-row">You are <strong>#${body.you.rank}</strong> on this board — ${formatDuration(body.you.playedMs)} in the room over ${body.you.sessions} session${body.you.sessions === 1 ? '' : 's'}.</p>`
    : '<p class="you-row">This browser has no record here yet. Join a room and your time starts counting.</p>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Leaderboard — street drive</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 2rem 1.25rem 4rem; background: #0b0e14; color: #e8edf4;
         font: 15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  main { max-width: 56rem; margin: 0 auto; }
  h1 { font-size: 1.5rem; margin: 0 0 .25rem; letter-spacing: -.01em; }
  .say { margin: 0 0 1.5rem; color: #93a1b5; max-width: 44rem; }
  nav { display: flex; flex-wrap: wrap; gap: .5rem; margin: 0 0 1.25rem; }
  nav a { padding: .35rem .7rem; border-radius: 999px; border: 1px solid #253041;
          color: #b9c6d8; text-decoration: none; font-size: .85rem; }
  nav a.on { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { text-align: right; padding: .5rem .6rem; border-bottom: 1px solid #1b2432; }
  th:first-child, td:first-child { text-align: left; width: 3rem; color: #7e8ca1; }
  th:nth-child(2), td:nth-child(2) { text-align: left; }
  thead th { font-size: .75rem; text-transform: uppercase; letter-spacing: .06em; color: #7e8ca1; font-weight: 600; }
  tbody tr:hover { background: #111823; }
  .you { font-size: .7rem; text-transform: uppercase; letter-spacing: .06em; color: #7dd3a8;
         border: 1px solid #2c6b52; border-radius: 999px; padding: 0 .35rem; }
  .map { display: block; color: #7e8ca1; font-size: .72rem; }
  .legend { margin: .75rem 0 0; color: #7e8ca1; font-size: .78rem; }
  .you-row { margin: 1.25rem 0 0; color: #93a1b5; }
  footer { margin-top: 2rem; color: #64748b; font-size: .8rem; }
  a { color: #8ab4f8; }
</style>
</head>
<body>
<main>
  <h1>Street drive leaderboard</h1>
  <p class="say">Every number here was decided by the room, not by the page: it integrates the car, scores the hits and pays the laps. Time is time in the room — a browser left on the join screen is not on the clock. A round here lasts ${roundMinutes === 1 ? '1 minute' : `${roundMinutes} minutes`}. A result dragged over the scoreboard rings it after ${hoverMs} ms of hover.</p>
  <nav>
      ${tabs}
  </nav>
  <table>
    <thead>
      <tr><th>#</th><th>Driver</th><th>Time</th><th>Runs</th><th>Points</th><th>Best</th><th>Laps</th><th>Hits</th><th>Wrecks</th><th>🔥</th></tr>
    </thead>
    <tbody>
${rows || '<tr><td colspan="10">Nobody has played yet.</td></tr>'}
    </tbody>
  </table>
  ${body.by === 'map' ? '<p class="legend"><strong>Last</strong> is the most recent round\'s corridor; <strong>best</strong> is the largest you have played. A correction names the host who took a resize back.</p>' : ''}
  ${mine}
  <footer>Updated ${new Date(updatedMs).toISOString().replace('T', ' ').slice(0, 19)} UTC · 🔥 is phoenix wrecks · <a href="/">drive</a> · <a href="/leaderboard.json?by=${body.by}">this board as JSON</a></footer>
</main>
</body>
</html>
`;
}
