#!/usr/bin/env node
/**
 * Page-object drafts from the crawl's DOM snapshots — deterministic, reviewable.
 *
 * Why not let the model write these: a POM is a mechanical projection of the
 * DOM (role, accessible name, region), and the crawl already has it. A model
 * adds names, not facts, and a plausible-but-wrong locator in a committed POM
 * breaks every spec that uses it. So the extractor is code; a human reviews
 * the drafts and copies what they want into `e2e/app/`.
 *
 *   npm run explore:poms
 *
 * Reads `explore-out/<host>/*.json`, writes `explore-out/<host>/poms/<slug>.pom.ts`
 * (one class per route, grouped by the region each control sits in). Locators
 * are accessibility-first (`getByRole` with the measured accessible name), and
 * `data-testid` wins where the page has one, because it survives a copy edit.
 */
import fs from 'node:fs';
import path from 'node:path';

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const hostSlug = new URL(target).hostname.replace(/[^\w.-]+/g, '_');
const outDir = path.join(process.cwd(), 'explore-out', hostSlug);
const pomsDir = path.join(outDir, 'poms');

if (!fs.existsSync(path.join(outDir, 'index.json'))) {
  console.error(`no crawl at ${outDir} — run \`npm run explore:crawl\` first`);
  process.exit(1);
}
fs.mkdirSync(pomsDir, { recursive: true });

const camel = (text) =>
  text
    .replace(/['’]/g, '')
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, ch) => ch.toUpperCase())
    .replace(/^(.)/, (ch) => ch.toLowerCase())
    .replace(/[^a-zA-Z0-9]/g, '') || 'control';
const quoted = (text) => text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const className = (route) => {
  const parts = route.split('/').filter(Boolean);
  const base = parts.length ? parts.map((p) => p.replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())).join('') : 'Home';
  return `${base.replace(/^(.)/, (c) => c.toUpperCase())}Page`;
};

const index = JSON.parse(fs.readFileSync(path.join(outDir, 'index.json'), 'utf8'));
/** Git Bash turns `/radio` into `C:/Program Files/Git/radio`; recover the tail. */
const normalizeRoute = (raw) => {
  let route = String(raw ?? '').replace(/\\/g, '/').trim();
  if (!route) return '';
  const gitBash = route.match(/\/Git\/(.+)$/i);
  if (gitBash) route = gitBash[1];
  return route.startsWith('/') ? route : `/${route}`;
};

const routes = (process.env.EXPLORE_POM_ROUTES ?? '')
  .split(',')
  .map(normalizeRoute)
  .filter(Boolean);
const picked = routes.length ? routes : index.routes.map((r) => r.route);

const written = [];
for (const route of picked) {
  const slug = route === '/' ? 'root' : route.replace(/^\/+/, '').replace(/[^\w.]+/g, '-');
  const file = path.join(outDir, `${slug}.json`);
  if (!fs.existsSync(file)) continue;
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const controls = (record.dom?.controls ?? []).filter((c) => !c.disabled);

  /** One getter per (region, control), deduped by the locator it would produce. */
  const byRegion = new Map();
  const used = new Set();
  for (const control of controls) {
    const role = control.role || (control.tag === 'a' ? 'link' : control.tag === 'button' ? 'button' : null);
    const locator = control.testId
      ? `this.page.getByTestId('${quoted(control.testId)}')`
      : role
        ? `this.page.getByRole('${role}', { name: '${quoted(control.name)}', exact: true })`
        : `this.page.getByText('${quoted(control.name)}', { exact: true })`;
    if (used.has(locator)) continue;
    used.add(locator);
    let name = camel(control.name);
    if (used.has(`name:${name}`)) {
      let n = 2;
      while (used.has(`name:${name}${n}`)) n += 1;
      name = `${name}${n}`;
    }
    used.add(`name:${name}`);
    const region = control.section ?? 'page';
    const bucket = byRegion.get(region) ?? [];
    bucket.push({ name, locator, control });
    byRegion.set(region, bucket);
  }

  const body = [...byRegion.entries()].map(([region, entries]) => {
    const members = entries
      .map(
        (entry) =>
          `  /** ${entry.control.tag}${entry.control.type ? `[type=${entry.control.type}]` : ''}` +
          `${entry.control.href ? ` → ${entry.control.href}` : ''} */\n` +
          `  get ${entry.name}(): Locator {\n    return ${entry.locator};\n  }\n`,
      )
      .join('\n');
    return `  // ${region}\n${members}`;
  });

  const header = [
    '// DRAFT — generated from a live crawl of ' + index.target + ' at ' +
      new Date(record.atMs ?? index.atMs).toISOString().slice(0, 16).replace('T', ' ') +
      ' UTC.',
    '// Review the locators against the page before moving this into `e2e/app/`.',
    '// Accessibility-first on purpose: a renamed aria-label fails a test instead',
    '// of silently clicking the wrong control.',
    "import type { Locator, Page } from '@playwright/test';",
    '',
    `export class ${className(route)} {`,
    `  readonly path = '${route}';`,
    '',
    '  constructor(private readonly page: Page) {}',
    '',
  ];
  const text =
    header.join('\n') +
    (body.length ? body.join('\n') : '  // no interactive controls were visible in this snapshot') +
    '}\n';
  const out = path.join(pomsDir, `${className(route).replace(/Page$/, '').toLowerCase() || 'home'}.pom.ts`);
  fs.writeFileSync(out, text);
  written.push({ route, file: out, getters: used.size - byRegion.size });
}

for (const item of written) {
  console.log(`${item.route.padEnd(22)} ${item.getters} locator(s) -> ${path.relative(process.cwd(), item.file)}`);
}
console.log(`\n${written.length} draft(s) in ${path.relative(process.cwd(), pomsDir)} — review, then move the ones you keep.`);
