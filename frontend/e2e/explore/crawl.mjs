#!/usr/bin/env node
/**
 * Deterministic exploratory crawl of the LIVE app, for a local model to read.
 *
 * The split matters: a local 3B model decodes at ~4 t/s on the bench and fails
 * at browser tool-calling, so nothing here is left to a model. Every fact this
 * writes — axe violations, console/network errors, timings, focus order, the
 * interactive DOM — is MEASURED by code against the running gateway.
 * `review.mjs` then asks a local model to rank and word findings from those
 * facts, and `poms.mjs` turns the DOM snapshots into page-object drafts. The
 * model never drives the browser, so it cannot invent a violation.
 *
 *   npm run explore:crawl                       # media-box, every declared route
 *   EXPLORE_ROUTES=/radio,/about npm run explore:crawl
 *   EXPLORE_CLICK=1 npm run explore:crawl       # ALSO press benign controls
 *
 * Knobs:
 * - `THEDOREY_APP_URL` — gateway to crawl (default http://media-box:8780).
 * - `EXPLORE_ROUTES` — comma-separated paths; default = every route the app
 *   declares (`e2e/fixtures/app-routes.cjs`, the same list the axe gate uses).
 * - `EXPLORE_SETTLE_MS` — how long to let a page settle before measuring
 *   (default 2500; the LAN shim polls the shell, so `networkidle` never comes).
 * - `EXPLORE_AXE=0` — skip axe (e.g. the page's CSP refused the injection).
 * - `EXPLORE_THEME` — `light` or `dark` forces the theme for every route and
 *   writes the run under `explore-out/<host>-<theme>/`, so the two themes never
 *   diff against each other. Unset = the page's own default (OS preference).
 * - `EXPLORE_CLICK=1` — walk the route like a user: press each benign control
 *   once in a fresh page and record what changed. OFF by default, because this
 *   box is a real TV server: a stray press can start a recording.
 * - `EXPLORE_CLICKS` — controls to press per route (default 4).
 *
 * Output: `explore-out/<host>/<route>.json`, `explore-out/<host>/index.json`.
 * Gitignored — it is a snapshot of one box at one moment, not source.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const require = createRequire(import.meta.url);
const { readAppRoutes } = require('../fixtures/app-routes.cjs');

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const host = new URL(target).hostname;
const hostSlug = host.replace(/[^\w.-]+/g, '_');
const settleMs = Number(process.env.EXPLORE_SETTLE_MS ?? 2500);
const clicksPerRoute = Number(process.env.EXPLORE_CLICKS ?? 4);
const walk = process.env.EXPLORE_CLICK === '1';
const axeEnabled = process.env.EXPLORE_AXE !== '0';
const rawTheme = (process.env.EXPLORE_THEME ?? '').trim().toLowerCase();
const theme = rawTheme === 'light' || rawTheme === 'dark' ? rawTheme : null;

/** Pressing one of these on a live TV box has side effects, so never do it. */
const DESTRUCTIVE = new RegExp(
  [
    'delete', 'remove', 'clear', 'reset', 'erase', 'purge', 'uninstall',
    'record', 'sweep', 'refresh', 'rescan', 'scan', 'install', 'restart',
    'stop', 'update', 'save', 'unstar', 'unsubscribe', 'sign out', 'log out',
    'turn off', 'power', 'reboot', 'shutdown', 'transcribe', 'organize',
    'repair', 'cancel',
  ].join('|'),
  'i',
);

/**
 * Git Bash rewrites an argument that starts with `/` into a Windows path before
 * a native binary sees it (`EXPLORE_ROUTES=/radio` arrives as
 * `C:/Program Files/Git/radio`), so recover the tail after the shell's prefix.
 */
function normalizeRoute(raw) {
  let route = String(raw ?? '').replace(/\\/g, '/').trim();
  if (!route) return '';
  const gitBash = route.match(/\/Git\/(.+)$/i);
  if (gitBash) route = gitBash[1];
  return route.startsWith('/') ? route : `/${route}`;
}

const chosen = (process.env.EXPLORE_ROUTES ?? '')
  .split(',')
  .map(normalizeRoute)
  .filter(Boolean);
/** Every route the app declares — a baseline has to cover all of it. */
const declared = readAppRoutes();
const routes = chosen.length ? chosen : declared;

const outDir = path.join(process.cwd(), 'explore-out', theme ? `${hostSlug}-${theme}` : hostSlug);
fs.mkdirSync(outDir, { recursive: true });

/** One flat, filesystem-safe name per route: `/settings/flags` -> `settings-flags`. */
const routeSlug = (route) =>
  route === '/' ? 'root' : route.replace(/^\/+/, '').replace(/[^\w.]+/g, '-');
const fileFor = (route) => path.join(outDir, `${routeSlug(route)}.json`);

/** The last crawl's record for this route, when there is one. */
function readPreviousRoute(route) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(route), 'utf8'));
  } catch {
    return null;
  }
}
const cap = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** The url inside a `<status> <url>` / `<method> <url> :: <error>` row. */
function urlOfRow(row) {
  const match = String(row).match(/https?:\/\/\S+|\/\S+/);
  return match ? match[0].replace(/[),;]+$/, '') : null;
}

/** Which built chunk the page loads ASKS for that call, when the crawl can tell. */
function askedBy(record, row) {
  const url = urlOfRow(row);
  const refs = (url && record.badStatusRefs?.[url]) || [];
  return refs.length ? ` (asked for by ${refs.join(', ')})` : '';
}

/**
 * Which of the page's own built chunks asks for a call that failed.
 *
 * A row says `404 <url>`; that names the missing file, not the code that wanted
 * it. The bundle the gateway serves is same-origin, so the crawl can read the
 * scripts the page actually loaded and find the one carrying the url as a
 * literal — the answer to "where is this requested from?" without opening the
 * main chunk by hand. A url built at runtime (a template string, an environment
 * value) matches nothing, which is recorded as no reference rather than guessed
 * at.
 */
async function attributeBadCalls(page, rows) {
  const targets = [...new Set(rows.map(urlOfRow).filter(Boolean))];
  if (!targets.length) return {};
  return page.evaluate(async (urls) => {
    const scripts = [
      ...new Set(
        performance
          .getEntriesByType('resource')
          .filter((entry) => entry.initiatorType === 'script' && entry.name.endsWith('.js'))
          .map((entry) => entry.name),
      ),
    ];
    const sources = [];
    for (const src of scripts.slice(0, 80)) {
      try {
        const res = await fetch(src);
        if (res.ok) sources.push([src, await res.text()]);
      } catch {
        // A chunk that will not re-read is not evidence about anything.
      }
    }
    const out = {};
    for (const url of urls) {
      let path;
      try {
        path = new URL(url, location.href).pathname;
      } catch {
        continue;
      }
      const needle = path.length > 12 ? path : (path.split('/').filter(Boolean).pop() ?? path);
      const hits = sources
        .filter(([, text]) => text.includes(needle))
        .map(([src]) => src.split('/').pop());
      if (hits.length) out[url] = hits.slice(0, 3);
    }
    return out;
  }, targets);
}

/**
 * How many controls this route LOST since the last crawl of it.
 *
 * A page that renders and throws is caught elsewhere; a page that renders with
 * no buttons is the failure a screenshot-level glance and an error count both
 * miss (a component that stopped binding, a guard that now hides a section).
 * A quarter of the controls — and at least three — is a change of shape rather
 * than a filter that hides one button, so that is the bar.
 */
function controlsLost(previous, record) {
  const before = previous?.dom?.counts?.controls;
  const now = record?.dom?.counts?.controls;
  if (typeof before !== 'number' || typeof now !== 'number') return null;
  if (record.error || before < 4) return null;
  const lost = before - now;
  if (lost < Math.max(3, Math.ceil(before / 4))) return null;
  return { before, now, lost, names: missingControls(previous, record) };
}

/**
 * WHICH controls went, by name, from the previous record's own list.
 *
 * "lost 4 of 5" says a page shrank; it does not say whether the four that went
 * are the four that matter. The record already keeps every visible control
 * with the name a person would read, so the diff costs nothing — but the list
 * is capped at 400 while the COUNT is not, so a page that hit the cap cannot
 * be diffed honestly and names nothing rather than blaming the overflow.
 */
function missingControls(previous, record) {
  const before = previous?.dom?.controls;
  if (!Array.isArray(before) || !before.length) return [];
  if (before.length < (previous?.dom?.counts?.controls ?? 0)) return [];
  const left = new Map();
  for (const control of record?.dom?.controls ?? []) {
    const name = String(control?.name ?? '').trim();
    if (name) left.set(name, (left.get(name) ?? 0) + 1);
  }
  const gone = [];
  for (const control of before) {
    const name = String(control?.name ?? '').trim();
    if (!name) continue;
    const remaining = left.get(name) ?? 0;
    if (remaining > 0) {
      left.set(name, remaining - 1);
      continue;
    }
    if (!gone.includes(name)) gone.push(name);
  }
  return gone;
}

/**
 * A call the page's OWN built chunk asks for that the bundle does not contain.
 *
 * The attribution says which chunk carries the url as a literal. When that call
 * is a same-origin 404, the bundle is asking for a file it does not ship — a
 * build defect that no retry fixes, not a flaky third party. A cross-origin 404
 * is somebody else's server, and an unattributed 404 is only named: a url built
 * at runtime proves nothing about the bundle.
 */
function bundleGaps(record) {
  const rows = [...(record.badStatus ?? []), ...(record.failedRequests ?? [])];
  return rows.filter((row) => {
    const url = urlOfRow(row);
    if (!url || !row.startsWith('404')) return false;
    if (!(record.badStatusRefs?.[url] ?? []).length) return false;
    return url.startsWith('/') || url.startsWith(target);
  });
}

/** Describe `document.activeElement` — the focus-order reading. */
function describeActive() {
  const el = document.activeElement;
  if (!el || el === document.body) {
    return { tag: 'body', name: null };
  }
  const text = (
    el.getAttribute('aria-label') ||
    el.getAttribute('placeholder') ||
    el.textContent ||
    ''
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return {
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role'),
    name: text || null,
    inChrome: !!el.closest('header, .global-header, .kiosk-bar'),
  };
}

async function newPage(context) {
  const page = await context.newPage();
  const facts = { console: [], pageErrors: [], failed: [], badStatus: [] };
  const seen = new Set();
  const note = (list, text) => {
    const clean = cap(text, 220);
    if (!clean || seen.has(`${list}:${clean}`)) return;
    seen.add(`${list}:${clean}`);
    facts[list].push(clean);
  };
  page.on('console', (msg) => {
    if (msg.type() === 'error') note('console', msg.text());
  });
  page.on('pageerror', (err) => note('pageErrors', err.message));
  page.on('requestfailed', (req) =>
    note('failed', `${req.method()} ${req.url()} :: ${req.failure()?.errorText ?? 'failed'}`),
  );
  page.on('response', (res) => {
    if (res.status() >= 400) note('badStatus', `${res.status()} ${res.url()}`);
  });
  await page.addInitScript(() => {
    window.__longTasks = [];
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__longTasks.push(Math.round(entry.duration));
      }).observe({ entryTypes: ['longtask'] });
    } catch {
      // longtask is Chromium-only; a missing observer is a missing metric.
    }
    window.__lcp = 0;
    try {
      new PerformanceObserver((list) => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) window.__lcp = Math.round(last.startTime);
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch {
      // LCP unsupported in this engine/build.
    }
  });
  return { page, facts };
}

/** Everything that can be measured without a model's help. */
async function measure(page, facts, route) {
  const perf = await page.evaluate(() => {
    // The FIVE slowest resources by duration. A route whose load is slow while
    // its resource count and byte total are unchanged is a TRANSFER that took
    // long, not page work, and without this list the row cannot say which one
    // (2026-11-10: `/about` alternated between 0.3 s and 3.1 s over the same
    // 92 resources / 2.70 MB, and nothing recorded what was slow).
    const slowResources = performance
      .getEntriesByType('resource')
      .filter((r) => (r.duration ?? 0) > 150)
      .sort((a, b) => b.duration - a.duration)
      .slice(0, 5)
      .map((r) => ({
        url: r.name.replace(location.origin, '').slice(0, 120),
        ms: Math.round(r.duration),
        bytes: r.transferSize || 0,
      }));
    const nav = performance.getEntriesByType('navigation')[0] ?? {};
    const resources = performance.getEntriesByType('resource');
    const longTasks = window.__longTasks ?? [];
    return {
      domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd ?? 0),
      loadMs: Math.round(nav.loadEventEnd ?? 0),
      resourceCount: resources.length,
      transferBytes: resources.reduce((sum, r) => sum + (r.transferSize || 0), 0),
      domNodes: document.getElementsByTagName('*').length,
      longTaskCount: longTasks.length,
      longestTaskMs: longTasks.length ? Math.max(...longTasks) : 0,
      lcpMs: window.__lcp ?? 0,
      jsHeapBytes: performance.memory?.usedJSHeapSize ?? null,
      slowResources,
    };
  });

  let axe = null;
  if (axeEnabled) {
    try {
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      axe = {
        violations: results.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          nodes: v.nodes.length,
          targets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
          summary: cap(v.nodes[0]?.failureSummary, 220),
        })),
        passes: results.passes.length,
        incomplete: results.incomplete.length,
      };
    } catch (err) {
      // A page CSP that refuses the injection is a fact about the run, not a
      // clean bill of health — record it so the review cannot read silence as
      // "no violations".
      axe = { error: cap(err instanceof Error ? err.message : String(err), 200), violations: [] };
    }
  }

  const focus = [];
  try {
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      document.body.focus();
    });
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab');
      focus.push(await page.evaluate(describeActive));
    }
  } catch (err) {
    focus.push({ error: cap(err instanceof Error ? err.message : String(err), 120) });
  }

  const dom = await page.evaluate(() => {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const region = (el) => {
      const box = el.closest('section, [role="region"], fieldset');
      if (!box) return null;
      const label = box.getAttribute('aria-label');
      if (label) return clean(label);
      const by = box.getAttribute('aria-labelledby');
      if (by) {
        const node = document.getElementById(by);
        if (node) return clean(node.textContent);
      }
      const heading = box.querySelector('h1,h2,h3,h4');
      return heading ? clean(heading.textContent) : null;
    };
    const selector =
      'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], ' +
      '[role="tab"], [role="link"], [role="checkbox"], [role="switch"], ' +
      '[role="searchbox"], [role="combobox"], [role="menuitem"]';
    const all = [...document.querySelectorAll(selector)];
    const controls = all
      .filter(visible)
      .map((el) => {
        const tag = el.tagName.toLowerCase();
        const id = el.getAttribute('id');
        const forLabel = id
          ? document.querySelector(`label[for="${CSS.escape(id)}"]`)
          : null;
        const named =
          el.getAttribute('aria-label') ||
          forLabel?.textContent ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          el.textContent ||
          '';
        return {
          tag,
          type: el.getAttribute('type'),
          role: el.getAttribute('role'),
          name: clean(named),
          testId: el.getAttribute('data-testid'),
          href: tag === 'a' ? el.getAttribute('href') : null,
          disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
          section: region(el),
        };
      })
      .filter((c) => c.name.length > 0);
    const headings = [...document.querySelectorAll('h1,h2,h3')]
      .filter(visible)
      .map((h) => ({ level: Number(h.tagName[1]), text: clean(h.textContent) }))
      .slice(0, 40);
    return {
      title: document.title,
      headings,
      controls: controls.slice(0, 400),
      counts: { controls: controls.length, interactive: all.length },
    };
  });

  const bodyText = await page.evaluate(() => document.body.innerText.length).catch(() => 0);

  return { route, url: page.url(), axe, perf, focus, dom, bodyText, facts };
}

/** Walk one control: fresh page, one press, what changed. */
async function pressOnce(context, route, control) {
  const { page, facts } = await newPage(context);
  const result = { control: { tag: control.tag, role: control.role, name: control.name }, route };
  try {
    await page.goto(`${target}${route}`, { waitUntil: 'load', timeout: 45_000 });
    await page.waitForTimeout(settleMs);
    const before = await page.evaluate(() => ({
      path: location.pathname,
      text: document.body.innerText.length,
    }));
    const role = control.role || (control.tag === 'a' ? 'link' : control.tag === 'button' ? 'button' : null);
    if (!role) {
      result.skipped = 'no role to press it by';
      return result;
    }
    const locator = page.getByRole(role, { name: control.name, exact: true }).first();
    if (!(await locator.count().catch(() => 0))) {
      result.skipped = 'control not found by role+name';
      return result;
    }
    await locator.click({ timeout: 5_000 });
    await page.waitForTimeout(1200);
    const after = await page.evaluate(() => ({
      path: location.pathname,
      text: document.body.innerText.length,
      dialogs: document.querySelectorAll('[role="dialog"], .modal.show').length,
    }));
    result.after = {
      path: after.path,
      routeChanged: after.path !== before.path,
      textDelta: after.text - before.text,
      dialogOpened: after.dialogs > 0,
    };
    result.consoleErrors = facts.console;
    result.pageErrors = facts.pageErrors;
  } catch (err) {
    result.error = cap(err instanceof Error ? err.message : String(err), 160);
  } finally {
    await page.close().catch(() => {});
  }
  return result;
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  ignoreHTTPSErrors: true,
});
if (theme) {
  // Runs before the app's own scripts on every navigation, so ThemeService
  // reads the stored value instead of the OS colour-scheme preference.
  await context.addInitScript((wanted) => {
    try {
      localStorage.setItem('app-theme', wanted);
      document.documentElement.setAttribute('data-theme', wanted);
    } catch {
      // A page that refuses storage keeps its own default theme.
    }
  }, theme);
}
const summary = [];
const startedAt = Date.now();

try {
  for (const route of routes) {
    const { page, facts } = await newPage(context);
    const record = { route, target, theme, atMs: Date.now() };
    // The last crawl of THIS route is its baseline shape. Read before the new
    // record overwrites the file.
    const previous = readPreviousRoute(route);
    try {
      await page.goto(`${target}${route}`, { waitUntil: 'load', timeout: 45_000 });
      await page.waitForTimeout(settleMs);
      Object.assign(record, await measure(page, facts, route));
      delete record.facts;
      record.console = facts.console;
      record.pageErrors = facts.pageErrors;
      record.failedRequests = facts.failed;
      record.badStatus = facts.badStatus;
      // …and WHICH built chunk asks for a call that failed, so the row is
      // actionable: `404 /chunk-X.js` names the missing file, not the code that
      // requested it (2026-11-10).
      record.badStatusRefs = await attributeBadCalls(page, [
        ...record.badStatus,
        ...record.failedRequests,
      ]);

      if (walk) {
        const candidates = record.dom.controls
          .filter((c) => !c.disabled && !DESTRUCTIVE.test(c.name))
          .filter((c) => c.tag === 'button' || c.role === 'button' || c.role === 'tab' || (c.tag === 'a' && (c.href ?? '').startsWith('/')))
          .slice(0, clicksPerRoute);
        record.clicks = [];
        for (const control of candidates) {
          record.clicks.push(await pressOnce(context, route, control));
        }
      }
    } catch (err) {
      record.error = cap(err instanceof Error ? err.message : String(err), 220);
      record.console = facts.console;
      record.pageErrors = facts.pageErrors;
      record.failedRequests = facts.failed;
      record.badStatus = facts.badStatus;
    } finally {
      await page.close().catch(() => {});
    }

    fs.writeFileSync(fileFor(route), JSON.stringify(record, null, 2));
    const violations = record.axe?.violations?.length ?? 0;
    summary.push({
      route,
      ok: !record.error,
      // Why this route produced no usable picture. A record that exists with an
      // error is a GAP the route COUNT cannot show (`history.mjs` counts the
      // file, not whether the page loaded), so the reason travels with the row
      // and a crawl that only half-loaded can name what it missed (2026-11-10).
      error: record.error ?? null,
      axe: record.axe?.error ? 'error' : violations,
      axeSerious: (record.axe?.violations ?? []).filter((v) => v.impact === 'critical' || v.impact === 'serious').length,
      consoleErrors: record.console?.length ?? 0,
      failedRequests: record.failedRequests?.length ?? 0,
      badStatus: record.badStatus?.length ?? 0,
      bundleGaps: bundleGaps(record),
      pageErrors: record.pageErrors ?? [],
      controlsLost: controlsLost(previous, record),
      loadMs: record.perf?.loadMs ?? null,
      longestTaskMs: record.perf?.longestTaskMs ?? null,
      domNodes: record.perf?.domNodes ?? null,
      clicks: record.clicks?.length ?? 0,
    });
    console.log(
      `${plan(route)} axe=${summary.at(-1).axe} console=${summary.at(-1).consoleErrors} ` +
        `bad=${summary.at(-1).badStatus} load=${summary.at(-1).loadMs}ms`,
    );
    // A count is not an attribution: the record already keeps each bad
    // response as `<status> <url>` and each failure as `<method> <url> ::
    // <error>`, so the RUN says which request broke instead of leaving it in
    // a JSON nobody re-reads (2026-11-10).
    for (const row of (record.badStatus ?? []).slice(0, 3)) {
      console.log(`   ! ${row}${askedBy(record, row)}`);
    }
    for (const row of (record.failedRequests ?? []).slice(0, 3)) {
      console.log(`   ! ${row}${askedBy(record, row)}`);
    }
  }
} finally {
  await browser.close();
}

function plan(route) {
  return route.padEnd(22, ' ');
}

const failed = summary.filter((entry) => entry.error);
for (const entry of failed) {
  console.log(`  ! ${entry.route} did not load — ${entry.error}`);
}
if (failed.length) {
  console.log(`${failed.length} route(s) did not load: the rows above are errors, not measurements.`);
}

// A same-origin 404 a built chunk ASKS for is the bundle referencing a file it
// does not ship: the run fails (exit 2) so a CI step — or a person skimming the
// output — sees a build defect without reading every route's rows.
const gaps = summary.flatMap((entry) =>
  (entry.bundleGaps ?? []).map((row) => ({ route: entry.route, row })),
);
if (gaps.length) {
  for (const gap of gaps.slice(0, 5)) {
    console.log(`  ! ${gap.route} asks for a file the bundle does not contain: ${gap.row}`);
  }
  console.log(
    `${gaps.length} request(s) a built chunk asks for are missing from the bundle — failing the run.`,
  );
  process.exitCode = 2;
}

// An uncaught exception is a page that RENDERED and then threw: the facts it
// produced are not a measurement anyone can trust, so the run fails the same
// way a missing bundle file does. A route that never loaded is already its own
// failure and is not counted twice here.
const threw = summary.flatMap((entry) =>
  (entry.pageErrors ?? []).map((row) => ({ route: entry.route, row })),
);
if (threw.length) {
  for (const item of threw.slice(0, 5)) {
    console.log(`  ! ${item.route} threw: ${item.row}`);
  }
  console.log(`${threw.length} uncaught page error(s) — failing the run.`);
  process.exitCode = 2;
}

// A route that lost its controls still RENDERS, which is why nothing else
// catches it: the page is there, the buttons are not.
const shrunk = summary.filter((entry) => entry.controlsLost);
if (shrunk.length) {
  for (const entry of shrunk) {
    const { lost, before, now, names } = entry.controlsLost;
    // The names are what a person acts on: "4 of 5" is a number, and
    // "Alpha, Bravo, Charlie, Delta" is the section that stopped rendering.
    const named = (names ?? []).slice(0, 5);
    const rest = Math.max(0, lost - named.length);
    const which = named.length
      ? `: ${named.join(', ')}${rest ? ` +${rest} more` : ''}`
      : '';
    console.log(
      `  ! ${entry.route} lost ${lost} of ${before} controls since the last crawl (now ${now})${which}`,
    );
  }
  console.log(`${shrunk.length} route(s) lost controls — failing the run.`);
  process.exitCode = 2;
}

const index = {
  target,
  host,
  theme,
  atMs: startedAt,
  finishedAt: Date.now(),
  walked: walk,
  // What `history.mjs` needs to refuse a baseline: a run ASKED for a subset
  // (`EXPLORE_ROUTES`) is legitimate, while one that fell short of the
  // declared list silently is a partial picture and must never become the
  // previous crawl (2026-11-10: an interrupted crawl left a two-route
  // baseline, and every route it had not reached read as a new regression).
  declared: declared.length,
  // The list, not just the count: `history.mjs` names the routes a partial run
  // never reached, which is the part a person can act on.
  declaredRoutes: declared,
  subset: chosen.length > 0,
  requestedRoutes: chosen.length ? chosen : null,
  routes: summary,
};
fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index, null, 2));
console.log(`\n${summary.length} route(s) -> ${path.relative(process.cwd(), outDir)}`);
console.log(`next: npm run explore:review  (local model reads these facts)`);
