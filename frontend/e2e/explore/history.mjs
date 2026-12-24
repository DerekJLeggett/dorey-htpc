#!/usr/bin/env node
/**
 * Snapshot every crawl and diff it against the previous one — "what is NEW".
 *
 * A crawl is a picture; a nightly run is a series. This keeps each crawl under
 * `explore-out/<host>/history/<stamp>/` and compares it with the one before, so
 * a fresh serious axe violation or a suddenly slow route is named instead of
 * being buried in a snapshot nobody re-reads.
 *
 *   npm run explore:crawl && node e2e/explore/history.mjs
 *
 * A crawl only becomes the baseline a later run diffs against when it covered
 * every route the app declares; a `EXPLORE_ROUTES` subset is diffed but never
 * recorded, and a run that fell short of the declared list exits 1 without
 * writing anything — naming the routes it never reached, because "3 of 17" is a
 * count and the useful answer is which 14 to re-crawl.
 *
 * Exit code 1 when something REGRESSED (so a scheduler can do something with
 * it): a new serious/critical axe rule on a route, a new console error, load
 * time up >50 % and >300 ms, or the longest task up >200 ms. A single resource
 * that took `EXPLORE_SLOW_RESOURCE_MS` (default 1000 ms) to ARRIVE also fails,
 * naming the url: `/about` alternated between 0.3 s and 3.0 s over identical
 * bytes (2026-11-10) and a slow row with no named resource invites a hunt that
 * ends in `about.component.ts`. Improvements and a first-ever baseline exit 0.
 *
 * Knobs:
 * - `THEDOREY_APP_URL` — which host's snapshots to use (default media-box).
 * - `EXPLORE_HISTORY_KEEP` — snapshots retained (default 30, oldest pruned).
 * - `EXPLORE_THEME` — `light` or `dark` reads `explore-out/<host>-<theme>/`,
 *   the folder `crawl.mjs` writes for a forced theme.
 *
 * Output: `regressions.md`, `trend.csv` (one row per route per run).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readAppRoutes } = require('../fixtures/app-routes.cjs');

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const hostSlug = new URL(target).hostname.replace(/[^\w.-]+/g, '_');
const rawTheme = (process.env.EXPLORE_THEME ?? '').trim().toLowerCase();
const theme = rawTheme === 'light' || rawTheme === 'dark' ? rawTheme : null;
const outDir = path.join(process.cwd(), 'explore-out', theme ? `${hostSlug}-${theme}` : hostSlug);
const keep = Math.max(2, Number(process.env.EXPLORE_HISTORY_KEEP ?? 30));
/** A resource slower than this is reported as a regression, by name. */
const slowResourceMs = Math.max(1, Number(process.env.EXPLORE_SLOW_RESOURCE_MS ?? 1000));
const indexFile = path.join(outDir, 'index.json');

if (!fs.existsSync(indexFile)) {
  console.error(`no crawl at ${outDir} — run \`npm run explore:crawl\` first`);
  process.exit(1);
}

const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
const slugOf = (route) =>
  route === '/' ? 'root' : route.replace(/^\/+/, '').replace(/[^\w.]+/g, '-');
const stamp = new Date(index.atMs ?? Date.now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
const historyDir = path.join(outDir, 'history');
const snapDir = path.join(historyDir, stamp);

// A baseline must be a WHOLE crawl, and this is the only place that can tell.
// A run asked for a subset (`EXPLORE_ROUTES`) is a real run — it is diffed —
// but recording it would make two routes "the previous crawl" for the next full
// run, and every route the subset skipped would then read as new axe violations
// and console errors (bench 2026-11-10: exactly that made four phantom
// regressions). A crawl that FELL SHORT of the declared list is worse than
// useless as a baseline, so it records nothing and fails instead.
// The crawl records the list it was asked to cover; an index from an older
// crawl.mjs only has the count, so the app's own declaration fills in the names.
const declaredRoutes = Array.isArray(index.declaredRoutes) && index.declaredRoutes.length
  ? index.declaredRoutes
  : (() => {
      try {
        return readAppRoutes();
      } catch {
        return [];
      }
    })();
const declared = Number(index.declared ?? 0) || declaredRoutes.length;
const subset = index.subset === true || (index.requestedRoutes?.length ?? 0) > 0;
const covered = index.routes?.length ?? 0;
const coveredRoutes = new Set((index.routes ?? []).map((entry) => entry.route));
const missingRoutes = declaredRoutes.filter((route) => !coveredRoutes.has(route));
if (!subset && declared > 0 && covered < declared) {
  const named = missingRoutes.slice(0, 8).join(', ');
  const rest = missingRoutes.length > 8 ? ` (+${missingRoutes.length - 8} more)` : '';
  console.error(
    `only ${covered} of the ${declared} declared route(s) were crawled — that is a partial run, ` +
      'not a baseline, so nothing was recorded.' +
      (named ? ` Missing: ${named}${rest}.` : '') +
      ' Re-run `npm run explore:crawl` to completion.',
  );
  process.exit(1);
}
// A route that was ATTEMPTED and failed to load is the other kind of gap: its
// record exists, so the count above calls it covered, while everything inside
// it describes an error page. Naming it (and refusing the baseline) is the same
// argument as the partial-run guard: a baseline made of error rows would make
// the run that fixes them report every axe rule it really has as NEW.
const failedRoutes = (index.routes ?? []).filter((entry) => entry.error);
if (!subset && failedRoutes.length) {
  const named = failedRoutes
    .slice(0, 8)
    .map((entry) => `${entry.route} (${entry.error})`)
    .join(', ');
  const rest = failedRoutes.length > 8 ? ` (+${failedRoutes.length - 8} more)` : '';
  console.error(
    `${failedRoutes.length} route(s) did not load, so this crawl is not a baseline and ` +
      `nothing was recorded: ${named}${rest}. Re-run \`npm run explore:crawl\` once they load.`,
  );
  process.exit(1);
}
if (subset && failedRoutes.length) {
  console.log(`! ${failedRoutes.length} route(s) did not load — their rows are errors, not measurements`);
}
if (subset) {
  console.log(`subset crawl (${covered} route(s)) — diffed, not recorded as a baseline`);
}

// Snapshot THIS crawl. Re-running the same crawl overwrites its own stamp,
// which keeps the diff idempotent instead of comparing a run with itself.
if (!subset) {
  fs.mkdirSync(snapDir, { recursive: true });
  fs.copyFileSync(indexFile, path.join(snapDir, 'index.json'));
  for (const entry of index.routes) {
    const file = path.join(outDir, `${slugOf(entry.route)}.json`);
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(snapDir, `${slugOf(entry.route)}.json`));
  }
}
// A subset run reads its own output directly: it wrote no snapshot.
const currentDir = subset ? outDir : snapDir;

const snapshots = fs.existsSync(historyDir)
  ? fs
      .readdirSync(historyDir)
      .filter((name) => fs.statSync(path.join(historyDir, name)).isDirectory())
      .sort()
  : [];
const previous = snapshots.filter((name) => name !== stamp).at(-1);

const readRoute = (dir, route) => {
  const file = path.join(dir, `${slugOf(route)}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const axeMap = (record) =>
  new Map((record?.axe?.violations ?? []).map((v) => [v.id, String(v.impact ?? 'minor')]));
const isSerious = (impact) => impact === 'serious' || impact === 'critical';
const countSerious = (record) =>
  (record?.axe?.violations ?? []).filter((v) => isSerious(v.impact)).length;

/** The url inside a `<status> <url>` / `<method> <url> :: <error>` row. */
const urlOfRow = (row) => {
  const match = String(row).match(/https?:\/\/\S+|\/\S+/);
  return match ? match[0].replace(/[),;]+$/, '') : null;
};
/**
 * Which built chunk asks for that call. The crawl records it per url
 * (`badStatusRefs`) by reading the scripts the page loaded, so a named row can
 * say where it comes from; a runtime-built url matches nothing and adds nothing.
 */
const askedBy = (record, row) => {
  const url = urlOfRow(row);
  const refs = (url && record?.badStatusRefs?.[url]) || [];
  return refs.length ? ` (asked for by ${refs.join(', ')})` : '';
};

const changes = [];
const regressions = [];
for (const entry of index.routes) {
  const now = readRoute(currentDir, entry.route);
  const before = previous ? readRoute(path.join(historyDir, previous), entry.route) : null;
  if (!now) continue;

  if (!previous) continue;
  if (!before) {
    changes.push({ route: entry.route, kind: 'new route', detail: 'not in the previous crawl' });
    continue;
  }

  const nowAxe = axeMap(now);
  const beforeAxe = axeMap(before);
  for (const [id, impact] of nowAxe) {
    if (beforeAxe.has(id)) continue;
    const line = { route: entry.route, kind: 'new axe', detail: `${id} (${impact})` };
    changes.push(line);
    if (isSerious(impact)) regressions.push(line);
  }
  for (const [id] of beforeAxe) {
    if (!nowAxe.has(id)) changes.push({ route: entry.route, kind: 'axe fixed', detail: id });
  }

  const nowConsole = new Set(now.console ?? []);
  const beforeConsole = new Set(before.console ?? []);
  for (const text of nowConsole) {
    if (beforeConsole.has(text)) continue;
    const line = { route: entry.route, kind: 'new console error', detail: text };
    changes.push(line);
    regressions.push(line);
  }

  const loadBefore = before.perf?.loadMs ?? 0;
  const loadNow = now.perf?.loadMs ?? 0;
  if (loadBefore > 0 && loadNow > loadBefore * 1.5 && loadNow - loadBefore > 300) {
    const line = {
      route: entry.route,
      kind: 'slower load',
      detail: `${loadBefore}ms -> ${loadNow}ms`,
    };
    changes.push(line);
    regressions.push(line);
  }
  const taskBefore = before.perf?.longestTaskMs ?? 0;
  const taskNow = now.perf?.longestTaskMs ?? 0;
  if (taskNow - taskBefore > 200) {
    const line = {
      route: entry.route,
      kind: 'longer task',
      detail: `${taskBefore}ms -> ${taskNow}ms`,
    };
    changes.push(line);
    regressions.push(line);
  }
  // The crawl records its five slowest resources (>150 ms); anything that spent
  // a second or more in transit is the row's own explanation, so it fails the run
  // instead of sitting in a JSON nobody re-reads.
  for (const slow of now.perf?.slowResources ?? []) {
    if ((slow.ms ?? 0) < slowResourceMs) continue;
    const line = {
      route: entry.route,
      kind: 'slow resource',
      detail: `${slow.ms}ms ${slow.url} (${slow.bytes} B)`,
    };
    changes.push(line);
    regressions.push(line);
  }
  // A count is not an attribution. The crawl keeps each bad response and each
  // failed request as `<status> <url>` / `<method> <url> :: <error>`, so the
  // diff names the CALL that broke instead of a number that grew — "2 -> 4"
  // sends the reader hunting through a record they were not told about
  // (2026-11-10). Rows already present in the previous crawl are not news.
  const rowList = (value) => (Array.isArray(value) ? value.map(String) : []);
  const newRows = (beforeRows, nowRows) => {
    const seen = new Set(beforeRows);
    return nowRows.filter((row) => !seen.has(row));
  };
  const nameRows = (rows, record) =>
    rows
      .slice(0, 3)
      .map((row) => `${row}${askedBy(record, row)}`)
      .join('; ') + (rows.length > 3 ? ` (+${rows.length - 3} more)` : '');
  const badBefore = rowList(before.badStatus);
  const badNow = rowList(now.badStatus);
  const newBad = newRows(badBefore, badNow);
  if (newBad.length) {
    const line = {
      route: entry.route,
      kind: 'new bad response',
      detail: `${badBefore.length} -> ${badNow.length}: ${nameRows(newBad, now)}`,
    };
    changes.push(line);
    regressions.push(line);
  }
  const failedBefore = rowList(before.failedRequests);
  const failedNow = rowList(now.failedRequests);
  const newFailed = newRows(failedBefore, failedNow);
  if (newFailed.length) {
    const line = {
      route: entry.route,
      kind: 'new failed request',
      detail: `${failedBefore.length} -> ${failedNow.length}: ${nameRows(newFailed, now)}`,
    };
    changes.push(line);
    regressions.push(line);
  }
}

// Trend: one row per route per run, so a slow drift shows up even on nights
// where nothing crosses a threshold.
const csvFile = path.join(outDir, 'trend.csv');
const header = 'stamp,route,seriousAxe,axeTotal,consoleErrors,badResponses,loadMs,lcpMs,longestTaskMs,domNodes';
const rows = index.routes.map((entry) => {
  const record = readRoute(currentDir, entry.route) ?? {};
  return [
    stamp,
    entry.route,
    countSerious(record),
    (record.axe?.violations ?? []).length,
    (record.console ?? []).length,
    (record.badStatus ?? []).length,
    record.perf?.loadMs ?? '',
    record.perf?.lcpMs ?? '',
    record.perf?.longestTaskMs ?? '',
    record.perf?.domNodes ?? '',
  ].join(',');
});
if (!fs.existsSync(csvFile)) fs.writeFileSync(csvFile, `${header}\n`);
fs.appendFileSync(csvFile, `${rows.join('\n')}\n`);

const md = [
  `# Crawl regressions — ${index.host}`,
  '',
  subset
    ? `SUBSET run (${covered} route(s)) against ${previous ?? 'nothing yet'} — diffed, not recorded as a baseline.`
    : previous
      ? `Comparing ${stamp} against ${previous}.`
      : 'First crawl recorded as the baseline — nothing to compare with yet.',
  '',
];
if (previous) {
  if (!changes.length) md.push('Nothing changed: no new axe rule, console error, bad response or timing.');
  for (const group of ['new axe', 'new console error', 'new bad response', 'new failed request', 'slower load', 'longer task', 'slow resource', 'new route', 'axe fixed']) {
    const items = changes.filter((c) => c.kind === group);
    if (!items.length) continue;
    md.push(`## ${group} (${items.length})`, '');
    for (const item of items) md.push(`- \`${item.route}\` — ${item.detail}`);
    md.push('');
  }
  md.push(regressions.length ? `**${regressions.length} regression(s).**` : '**No regressions.**', '');
} else {
  // A baseline still NAMES what it found. "First crawl recorded" over four
  // requests that 404'd is a green run that says nothing about the calls, and
  // the rows that explain them are already in the record (2026-11-10). They
  // are not regressions — nothing moved — so the exit code is untouched.
  const carried = (key) =>
    index.routes.flatMap((entry) => {
      const record = readRoute(currentDir, entry.route) ?? {};
      return (Array.isArray(record[key]) ? record[key] : []).map(
        (row) => `- \`${entry.route}\` — ${row}${askedBy(record, row)}`,
      );
    });
  for (const [key, label] of [
    ['badStatus', 'bad response'],
    ['failedRequests', 'failed request'],
  ]) {
    const items = carried(key);
    if (!items.length) continue;
    md.push(
      `## carried ${label}(s) (${items.length})`,
      '',
      'Pre-existing — this is the baseline, so none of these is a regression; the next run names which are NEW.',
      '',
      ...items,
      '',
    );
  }
}
fs.writeFileSync(path.join(outDir, 'regressions.md'), md.join('\n'));

// Prune the oldest snapshots, keeping the baseline the diff needs.
const prunable = snapshots.slice(0, Math.max(0, snapshots.length - keep));
for (const old of prunable) {
  if (old === previous) continue;
  fs.rmSync(path.join(historyDir, old), { recursive: true, force: true });
}

console.log(
  subset
    ? `subset run: ${changes.length} change(s), ${regressions.length} regression(s) against ` +
        `${previous ?? 'nothing yet'} — not recorded as a baseline`
    : previous
      ? `${changes.length} change(s), ${regressions.length} regression(s) since ${previous} -> ` +
          path.relative(process.cwd(), path.join(outDir, 'regressions.md'))
      : `baseline recorded at ${stamp} — the next run diffs against it`,
);
for (const item of regressions.slice(0, 8)) console.log(`  ! ${item.route}: ${item.kind} — ${item.detail}`);
process.exit(regressions.length ? 1 : 0);
