#!/usr/bin/env node
/**
 * Expand every show tile and check the count it advertises is the count it shows.
 *
 * This is the first assertion the harness makes with the app's OWN words: a
 * tile's accessible name is `Open <title>, N episodes`, so after opening it the
 * episode grid must hold N tiles. Nothing is seeded and nothing is mocked — the
 * numbers come from the box's real library, and a mismatch means the tile and
 * the detail view disagree about the same show.
 *
 *   npm run explore:shows
 *   EXPLORE_SHOWS_MAX=20 npm run explore:shows
 *
 * Read-only: pressing a tile opens a detail view inside the page (no tuner, no
 * recording, no mutation), and it returns via "← Back to shows" each time.
 *
 * Knobs:
 * - `THEDOREY_APP_URL` — default http://media-box:8780.
 * - `EXPLORE_SHOWS_MAX` — tiles to open (default 10; a large library costs a
 *   re-render per tile).
 * - `EXPLORE_SHOWS_ROUTE` — the library page (default /iptv/recordings).
 * - `EXPLORE_SETTLE_MS` — settle after each press (default 1200).
 *
 * Output: `explore-out/<host>/shows.md` + `shows.json`. Exit 1 on any mismatch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const hostSlug = new URL(target).hostname.replace(/[^\w.-]+/g, '_');
const outDir = path.join(process.cwd(), 'explore-out', hostSlug);
const route = process.env.EXPLORE_SHOWS_ROUTE ?? '/iptv/recordings';
const max = Number(process.env.EXPLORE_SHOWS_MAX ?? 10);
const settleMs = Number(process.env.EXPLORE_SETTLE_MS ?? 1200);
const cap = (s, n = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
/** A show title is pressed EXACTLY: `Hawaii Five-0` is a prefix of
 *  `Hawaii Five-0 KASW-DT3`, so a substring match pressed the neighbour's tile
 *  and reported "claims 1, shows 3" against a tile that was never opened. */
const exactTitle = (title) => new RegExp(`^${String(title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const results = [];

try {
  await page.goto(`${target}${route}`, { waitUntil: 'load', timeout: 45_000 });
  await page.waitForTimeout(2000);

  const tiles = await page.evaluate(() =>
    [...document.querySelectorAll('.show-tile[role="button"]')].map((el) => ({
      label: el.getAttribute('aria-label') ?? '',
      title: el.querySelector('.show-title')?.textContent?.trim() ?? '',
    })),
  );
  console.log(`${route}: ${tiles.length} show tile(s), opening ${Math.min(max, tiles.length)}`);

  for (const tile of tiles.slice(0, max)) {
    // The tile's own sentence is the claim: "Open <title>, N episodes".
    const claim = tile.label.match(/^Open (.+), (\d+) episodes?$/);
    const row = { title: tile.title, label: cap(tile.label, 120) };
    if (!claim) {
      row.error = 'tile label does not state a count';
      results.push(row);
      continue;
    }
    const expected = Number(claim[2]);
    try {
      // A FRESH load per tile, then press by its own title. Measured on
      // media-box: pressing the next tile straight after "← Back to shows"
      // timed out for every tile (the grid is still re-rendering when the
      // tiles reappear), and a reload removes the stale-handle question.
      await page.goto(`${target}${route}`, { waitUntil: 'load', timeout: 45_000 });
      await page.waitForSelector('.show-tile[role="button"]', { timeout: 15_000 });
      await page.waitForTimeout(settleMs);
      const tileLocator = page
        .locator('.show-tile[role="button"]')
        .filter({ has: page.locator('.show-title', { hasText: exactTitle(tile.title) }) })
        .first();
      await tileLocator.scrollIntoViewIfNeeded();
      await tileLocator.click({ timeout: 10_000 });
      await page.waitForSelector('.episodes-list', { timeout: 10_000 });
      await page.waitForTimeout(settleMs);
      const shown = await page.locator('.episodes-list .episode-tile').count();
      const heading = cap(await page.locator('.episodes-list h3').first().textContent(), 80);
      row.expected = expected;
      row.shown = shown;
      row.heading = heading;
      row.match = shown === expected;
      if (!row.match) row.mismatch = `tile says ${expected}, detail shows ${shown}`;
      if (heading && tile.title && !heading.toLowerCase().includes(tile.title.toLowerCase())) {
        row.headingMismatch = `opened "${heading}" for tile "${tile.title}"`;
      }
    } catch (err) {
      row.error = cap(err instanceof Error ? err.message : String(err), 180);
    }
    results.push(row);
    console.log(
      `  ${cap(tile.title, 28).padEnd(28)} ${row.error ? `ERROR ${row.error}` : row.match ? `${row.shown}/${row.expected} ok` : `MISMATCH ${row.shown}/${row.expected}`}`,
    );
  }
} finally {
  await browser.close();
}

const mismatches = results.filter((r) => r.error || r.match === false || r.headingMismatch);
const md = [
  `# Show tiles — ${hostSlug}`,
  '',
  `Route \`${route}\`: ${results.length} tile(s) opened at ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
  'Each tile advertises `Open <title>, N episodes`; the detail view must hold N episode tiles.',
  '',
  ...results.map((r) =>
    r.error
      ? `- **${r.title}** — could not open: ${r.error}`
      : `- ${r.match ? '✅' : '❌'} **${r.title}** — ${r.shown} shown / ${r.expected} claimed${r.mismatch ? ` (${r.mismatch})` : ''}${r.headingMismatch ? ` (${r.headingMismatch})` : ''}`,
  ),
  '',
  mismatches.length ? `**${mismatches.length} tile(s) disagree with their own detail view.**` : '**Every tile matched.**',
  '',
];
fs.writeFileSync(path.join(outDir, 'shows.md'), md.join('\n'));
fs.writeFileSync(path.join(outDir, 'shows.json'), JSON.stringify({ target, route, atMs: Date.now(), results }, null, 2));
console.log(`\n${results.length - mismatches.length}/${results.length} matched -> ${path.relative(process.cwd(), path.join(outDir, 'shows.md'))}`);
process.exit(mismatches.length ? 1 : 0);
