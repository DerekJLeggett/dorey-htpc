#!/usr/bin/env node
/**
 * Turn nightly regression reports into ONE GitHub issue per new regression,
 * and write a small dashboard of what the nightly checks found.
 *
 * Reads every report that exists:
 *   frontend/explore-out/<host>/regressions.md   (crawl diff)
 *   lineup-out/regressions.md                    (lineup sweep)
 *   parity-out/regressions.md                    (live-app parity gate)
 *   --report <path>                              (extra, repeatable)
 *
 * A regression is identified by kind + where + a stable detail. For timings
 * (slower load, longer task, slow resource) the numbers are dropped so the same
 * route does not open a new issue every night. The id is written into the
 * issue body as `<!-- regression-id: ... -->`; a later run that finds the same
 * id stays quiet. Nothing is filed twice.
 *
 * Without GITHUB_REPOSITORY (or --repo) and a token (GITHUB_TOKEN, GH_TOKEN or
 * THEDOREY_GITHUB_TOKEN) it is a dry run: it writes the dashboard and prints
 * which issues it would open. Never fails a check run on a missing token.
 *
 * Output: `frontend/explore-out/dashboard.md`
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

const label = option('label', 'regression');
const repository = option('repo', process.env.GITHUB_REPOSITORY ?? '');
const token =
  process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.THEDOREY_GITHUB_TOKEN || '';
const apiBase = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const dryRun = flag('dry-run') || !token || !repository;

// --- collect reports -------------------------------------------------------
const reportFiles = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--report' && args[i + 1]) reportFiles.push(resolve(root, args[i + 1]));
}
reportFiles.push(join(root, 'parity-out', 'regressions.md'));
reportFiles.push(join(root, 'lineup-out', 'regressions.md'));
const exploreDir = join(root, 'frontend', 'explore-out');
if (existsSync(exploreDir)) {
  for (const name of readdirSync(exploreDir).sort()) {
    const dir = join(exploreDir, name);
    if (name === 'model-runs') continue;
    try {
      if (statSync(dir).isDirectory()) reportFiles.push(join(dir, 'regressions.md'));
    } catch {
      // A vanished entry is not a report.
    }
  }
}

// --- parse regression rows -------------------------------------------------
// Only these sections are regressions. Baseline and "fixed" sections are left
// out on purpose: they are information, not work to open.
const REGRESSION_GROUPS = new Map([
  ['new axe', 'new axe'],
  ['new console error', 'new console error'],
  ['new bad response', 'new bad response'],
  ['new failed request', 'new failed request'],
  ['slower load', 'slower load'],
  ['longer task', 'longer task'],
  ['slow resource', 'slow resource'],
  ['parity failure', 'parity failure'],
  ['new failure', 'new failure'],
  ['new failure(s)', 'new failure'],
]);

function parseReport(file) {
  const items = [];
  let group = null;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const header = /^##\s+(.+?)(?:\s+\(\d+\))?\s*$/.exec(raw);
    if (header) {
      group = REGRESSION_GROUPS.get(header[1].trim().toLowerCase()) ?? null;
      continue;
    }
    if (!group) continue;
    const row = /^-\s+(?:`([^`]+)`|(.+?))\s+—\s+(.*)$/.exec(raw);
    if (!row) continue;
    items.push({
      kind: group,
      where: (row[1] ?? row[2]).trim(),
      detail: row[3].trim(),
    });
  }
  return items;
}

const stableDetail = (item) => {
  if (item.kind === 'slower load' || item.kind === 'longer task') return '';
  if (item.kind === 'slow resource') {
    return item.detail.replace(/^\d+ms\s+/, '').replace(/\s+\(\d+ B\)$/, '');
  }
  return item.detail;
};

const fingerprint = (item) =>
  createHash('sha1').update(`${item.kind}|${item.where}|${stableDetail(item)}`).digest('hex').slice(0, 16);

const found = [];
const seen = new Set();
for (const file of reportFiles) {
  if (!existsSync(file)) continue;
  const source = relative(root, file).split('\\').join('/');
  for (const item of parseReport(file)) {
    const id = fingerprint(item);
    if (seen.has(id)) continue;
    seen.add(id);
    found.push({ item, id, source });
  }
}

// --- GitHub API ------------------------------------------------------------
async function gh(path, init = {}) {
  const res = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'thedorey-regression-issues',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function loadExisting() {
  const byId = new Map();
  for (let page = 1; page <= 5; page += 1) {
    const rows = await gh(
      `/repos/${repository}/issues?state=all&labels=${encodeURIComponent(label)}` +
        `&per_page=100&page=${page}`,
    );
    for (const issue of rows) {
      if (issue.pull_request) continue;
      const marker = /<!--\s*regression-id:\s*([a-f0-9]+)\s*-->/.exec(issue.body ?? '');
      if (marker) byId.set(marker[1], issue);
    }
    if (rows.length < 100) break;
  }
  return byId;
}

function issueBody({ item, id, source }) {
  const run =
    process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY}` +
        `/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null;
  return [
    `<!-- regression-id: ${id} -->`,
    'A nightly check reported a new regression.',
    '',
    `- Kind: ${item.kind}`,
    `- Where: \`${item.where}\``,
    `- Detail: ${item.detail}`,
    `- Source: \`${source}\``,
    run ? `- Run: ${run}` : null,
    '',
    'This issue was opened once for this regression. Later runs stay quiet while it is on record.',
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

const titleFor = ({ item }) => {
  const title = `[${label}] ${item.kind}: ${item.where}`;
  return title.length > 110 ? `${title.slice(0, 107)}...` : title;
};

let existing = new Map();
let filingError = null;
if (!dryRun) {
  try {
    existing = await loadExisting();
  } catch (error) {
    filingError = error.message;
    console.error(`[regressions] could not read existing issues: ${error.message}`);
  }
}

for (const entry of found) {
  const known = existing.get(entry.id);
  if (known) {
    entry.issue = known;
    continue;
  }
  if (dryRun || filingError) continue;
  try {
    entry.issue = await gh(`/repos/${repository}/issues`, {
      method: 'POST',
      body: JSON.stringify({
        title: titleFor(entry),
        body: issueBody(entry),
        labels: [label],
      }),
    });
    existing.set(entry.id, entry.issue);
    console.log(`[regressions] opened #${entry.issue.number}: ${titleFor(entry)}`);
  } catch (error) {
    filingError = error.message;
    console.error(`[regressions] could not open an issue for ${entry.item.where}: ${error.message}`);
  }
}

// --- dashboard -------------------------------------------------------------
const trends = [];
for (const name of existsSync(exploreDir) ? readdirSync(exploreDir).sort() : []) {
  if (name === 'model-runs') continue;
  const csv = join(exploreDir, name, 'trend.csv');
  if (!existsSync(csv)) continue;
  const lines = readFileSync(csv, 'utf8').trim().split(/\r?\n/);
  if (lines.length < 2) continue;
  const header = lines[0].split(',');
  const byStamp = new Map();
  for (const line of lines.slice(1)) {
    const values = line.split(',');
    const row = Object.fromEntries(header.map((key, i) => [key, values[i] ?? '']));
    if (!byStamp.has(row.stamp)) byStamp.set(row.stamp, []);
    byStamp.get(row.stamp).push(row);
  }
  const stamps = [...byStamp.keys()].sort().slice(-2);
  trends.push({
    host: name,
    rows: stamps.map((stamp) => {
      const list = byStamp.get(stamp);
      const sum = (key) => list.reduce((n, row) => n + (Number(row[key]) || 0), 0);
      return {
        stamp,
        routes: list.length,
        seriousAxe: sum('seriousAxe'),
        consoleErrors: sum('consoleErrors'),
        badResponses: sum('badResponses'),
        slowestLoad: Math.max(0, ...list.map((row) => Number(row.loadMs) || 0)),
      };
    }),
  });
}

const lineupFile = join(root, 'lineup-out', 'latest.json');
let lineup = null;
if (existsSync(lineupFile)) {
  try {
    const rows = JSON.parse(readFileSync(lineupFile, 'utf8'));
    const entries = Object.entries(rows);
    lineup = {
      total: entries.length,
      ok: entries.filter(([, verdict]) => verdict === 'ok').length,
      bad: entries.filter(([, verdict]) => verdict !== 'ok').map(([name, verdict]) => `${name} (${verdict})`),
    };
  } catch {
    lineup = null;
  }
}

const esc = (text) => String(text).replace(/\|/g, '\\|');
const md = [];
md.push('# Nightly checks dashboard', '', `Generated ${new Date().toISOString().slice(0, 16)} UTC.`, '');
md.push('## New regressions', '');
if (found.length === 0) {
  md.push('No new regression in any report.');
} else {
  md.push('| Kind | Where | Detail | Issue |', '|---|---|---|---|');
  for (const entry of found) {
    const issue = entry.issue
      ? `#${entry.issue.number}`
      : dryRun
        ? 'dry run'
        : 'not filed (see log)';
    md.push(
      `| ${esc(entry.item.kind)} | \`${esc(entry.item.where)}\` | ${esc(entry.item.detail)} | ${issue} |`,
    );
  }
}
md.push('', '## Crawl trend', '');
if (trends.length === 0) {
  md.push('No crawl trend yet (`frontend/explore-out/<host>/trend.csv`).');
} else {
  md.push(
    '| Host | Stamp | Routes | Serious axe | Console errors | Bad responses | Slowest load |',
    '|---|---|---|---|---|---|---|',
  );
  for (const trend of trends) {
    for (const row of trend.rows) {
      md.push(
        `| ${esc(trend.host)} | ${row.stamp} | ${row.routes} | ${row.seriousAxe} | ` +
          `${row.consoleErrors} | ${row.badResponses} | ${row.slowestLoad} ms |`,
      );
    }
  }
}
md.push('', '## Lineup sweep', '');
if (!lineup) {
  md.push('No lineup snapshot yet (`lineup-out/latest.json`).');
} else {
  md.push(`${lineup.ok} of ${lineup.total} station(s) ok.`);
  if (lineup.bad.length) {
    md.push('', ...lineup.bad.slice(0, 10).map((row) => `- ${esc(row)}`));
    if (lineup.bad.length > 10) md.push(`- and ${lineup.bad.length - 10} more (see lineup-out/regressions.md)`);
  }
}

const dashboardPath = join(exploreDir, 'dashboard.md');
mkdirSync(exploreDir, { recursive: true });
writeFileSync(dashboardPath, `${md.join('\n')}\n`);

const opened = found.filter((entry) => entry.issue).length;
console.log(
  `[regressions] ${found.length} regression(s) from ${reportFiles.filter(existsSync).length} report(s), ` +
    `${opened} with an issue${dryRun ? ' (dry run — nothing filed)' : ''}`,
);
console.log(
  `[regressions] dashboard -> ${relative(root, dashboardPath).split(sep).join('/')}`,
);
if (dryRun) {
  for (const entry of found.filter((item) => !item.issue)) {
    console.log(`  would open: ${titleFor(entry)}`);
  }
}
if (filingError) process.exit(1);
