#!/usr/bin/env node
// Builds the self-contained IPTV station snapshot bundled into the desktop app.
//
// Source: iptv-org's public static dataset (no API key, no central server):
//   https://iptv-org.github.io/api/{channels,feeds,streams,logos,countries}.json
//
// Output: src-tauri/resources/iptv-catalog.json.gz — one compact station row
// per iptv-org channel that has at least one stream, grouped by country. The
// app reads this offline; `iptv_catalog_refresh` can replace it later from the
// same upstream data.
//
// Usage: node scripts/build-iptv-catalog.mjs [--out path]

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const API = 'https://iptv-org.github.io/api';
const DEFAULT_OUT = resolve(
  new URL('../frontend/src-tauri/resources/iptv-catalog.json.gz', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
);

const outArg = process.argv.indexOf('--out');
const outPath = outArg > 0 ? resolve(process.argv[outArg + 1]) : DEFAULT_OUT;

const getJson = async (name) => {
  const res = await fetch(`${API}/${name}.json`);
  if (!res.ok) throw new Error(`${name}.json: HTTP ${res.status}`);
  return res.json();
};

console.log('Fetching iptv-org datasets…');
const [channels, feeds, streams, logos, countries] = await Promise.all([
  getJson('channels'),
  getJson('feeds'),
  getJson('streams'),
  getJson('logos'),
  getJson('countries'),
]);
console.log(
  `  channels=${channels.length} feeds=${feeds.length} streams=${streams.length} logos=${logos.length} countries=${countries.length}`,
);

/** channel id -> ranked logo URLs */
const logosByChannel = new Map();
for (const logo of logos) {
  if (!logo.channel || !logo.url) continue;
  const score = (logo.in_use ? 2 : 0) + (logo.feed == null ? 1 : 0);
  const candidates = logosByChannel.get(logo.channel) ?? [];
  if (!candidates.some((candidate) => candidate.url === logo.url)) {
    candidates.push({ url: logo.url, score });
  }
  logosByChannel.set(logo.channel, candidates);
}
for (const candidates of logosByChannel.values()) {
  candidates.sort((a, b) => b.score - a.score);
}

/** channel id -> Set(ISO 639-3) */
const langByChannel = new Map();
for (const feed of feeds) {
  if (!feed.channel || !Array.isArray(feed.languages)) continue;
  const set = langByChannel.get(feed.channel) ?? new Set();
  for (const lang of feed.languages) set.add(lang);
  langByChannel.set(feed.channel, set);
}

/** channel id -> [{url, score}] */
const streamsByChannel = new Map();
const feedById = new Map(feeds.map((f) => [`${f.channel}@${f.id}`, f]));
for (const stream of streams) {
  if (!stream.channel || !stream.url) continue;
  const feed = stream.feed ? feedById.get(`${stream.channel}@${stream.feed}`) : null;
  const score =
    (feed?.is_main ? 4 : 0) +
    (stream.quality ? 2 : 0) +
    (stream.labels?.length ? -2 : 0);
  const list = streamsByChannel.get(stream.channel) ?? [];
  if (!list.some((s) => s.url === stream.url)) list.push({ url: stream.url, score });
  streamsByChannel.set(stream.channel, list);
}

// iptv-org writes the UK as "UK"; the app + EPG feeds use ISO "GB".
const normalizeCountry = (code) => {
  const upper = String(code ?? '').toUpperCase();
  return upper === 'UK' ? 'GB' : upper;
};
const byCountry = new Map();
const stations = [];
for (const channel of channels) {
  const candidates = streamsByChannel.get(channel.id);
  if (!candidates?.length || !channel.country) continue;
  const country = normalizeCountry(channel.country);
  const urls = candidates.sort((a, b) => b.score - a.score).map((s) => s.url);
  const logoCandidates = (logosByChannel.get(channel.id) ?? [])
    .slice(0, 6)
    .map((candidate) => candidate.url);
  const station = {
    id: channel.id,
    name: channel.name,
    country,
    categories: channel.categories ?? [],
    languages: [...(langByChannel.get(channel.id) ?? [])].sort(),
    logo: logoCandidates[0] ?? null,
    logoCandidates,
    streams: urls,
  };
  stations.push(station);
  byCountry.set(country, (byCountry.get(country) ?? 0) + 1);
}

stations.sort((a, b) => a.name.localeCompare(b.name));

const countryRows = countries
  .map((c) => ({
    code: normalizeCountry(c.code),
    name: c.name,
    flag: c.flag ?? null,
    languages: c.languages ?? [],
    stations: byCountry.get(normalizeCountry(c.code)) ?? 0,
  }))
  .filter((c) => c.stations > 0)
  .sort((a, b) => a.name.localeCompare(b.name));

const snapshot = {
  generated: new Date().toISOString(),
  source: 'iptv-org.github.io/api',
  countries: countryRows,
  stations,
};

const raw = Buffer.from(JSON.stringify(snapshot));
const gz = gzipSync(raw, { level: 9 });
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, gz);

console.log(
  `Wrote ${outPath}\n  stations=${stations.length} countries=${countryRows.length} raw=${(raw.length / 1e6).toFixed(1)}MB gz=${(gz.length / 1e6).toFixed(2)}MB`,
);
