#!/usr/bin/env node
// Builds the self-contained RSS feed catalog shipped in the desktop app.
//
// The app's discovery list (~418 feeds) comes from the same public feed
// metadata the backend publishes. This script snapshots it once at build
// time so Browse & Subscribe works with no server: feed rows (title,
// description, logo, category, probe status) and the category list are
// written to src-tauri/resources/rss-catalog.json.gz and compiled into the
// binary by `include_bytes!`.
//
// Usage: node scripts/build-rss-catalog.mjs [--api https://thedorey.com/api/feeds]

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const outArg = process.argv.indexOf('--out');
const DEFAULT_OUT = resolve(
  new URL('../frontend/src-tauri/resources/rss-catalog.json.gz', import.meta.url).pathname
    .replace(/^\/([A-Za-z]:)/, '$1'),
);
const outPath = outArg > 0 ? resolve(process.argv[outArg + 1]) : DEFAULT_OUT;

const apiArg = process.argv.indexOf('--api');
const API = apiArg > 0 ? process.argv[apiArg + 1].replace(/\/$/, '') : 'https://thedorey.com/api/feeds';
const PAGE_SIZE = 500;

const getJson = async (url) => {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};

/** Keep only the fields the discovery UI consumes. */
const feedRow = (f) => ({
  id: Number(f.id) || 0,
  feedUrl: String(f.feedUrl ?? ''),
  feedTitle: f.feedTitle ?? null,
  feedDescription: f.feedDescription ?? null,
  logoUrl: f.logoUrl ?? null,
  categoryId: f.categoryId == null ? null : Number(f.categoryId),
  fetchStatus: f.fetchStatus ?? 'unknown',
  corsStatus: f.corsStatus ?? null,
  feedLanguage: f.feedLanguage ?? null,
  feedGenerator: f.feedGenerator ?? null,
  feedItemCount: f.feedItemCount == null ? null : Number(f.feedItemCount),
  lastFetched: f.lastFetched ?? null,
  lastError: f.lastError ?? null,
});

console.log(`Fetching feed catalog from ${API} …`);
const feeds = [];
let page = 0;
let total = Infinity;
while (feeds.length < total) {
  const response = await getJson(`${API}?page=${page}&size=${PAGE_SIZE}&sortBy=feedTitle&sortDir=asc`);
  const rows = Array.isArray(response.feeds) ? response.feeds : [];
  total = Number(response.totalItems) || rows.length;
  feeds.push(...rows.map(feedRow).filter((f) => f.feedUrl.length > 0));
  console.log(`  page ${page}: ${rows.length} rows (${feeds.length}/${total})`);
  if (rows.length === 0 || rows.length < PAGE_SIZE) break;
  page += 1;
}

const categories = (await getJson(`${API}/categories`))
  .map((c) => ({ id: Number(c.id) || 0, name: String(c.name ?? '').trim() }))
  .filter((c) => c.name.length > 0)
  .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));

feeds.sort(
  (a, b) =>
    (a.feedTitle ?? a.feedUrl).localeCompare(b.feedTitle ?? b.feedUrl, 'en', { sensitivity: 'base' }),
);

const snapshot = {
  generated: new Date().toISOString(),
  source: API,
  categories,
  feeds,
};

const raw = Buffer.from(JSON.stringify(snapshot));
const gz = gzipSync(raw, { level: 9 });
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, gz);

console.log(
  `Wrote ${outPath}\n  feeds=${feeds.length} categories=${categories.length} ` +
    `raw=${(raw.length / 1024).toFixed(0)}KB gz=${(gz.length / 1024).toFixed(0)}KB`,
);
