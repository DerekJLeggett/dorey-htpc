#!/usr/bin/env node
/**
 * Promote the STABLE subset of a generated POM draft into `e2e/app/poms/`.
 *
 * A draft is every control a crawl saw (499 locators on `/iptv`, most of them
 * one station row each), and committing that would be committing a snapshot.
 * What earns a place in a real POM is a locator that survives a re-render:
 * a `data-testid`, or a control whose accessible name is a stable noun
 * ("About", "Now Playing", "Back to shows"). The rest stays in the draft.
 *
 *   npm run explore:poms            # drafts
 *   npm run explore:poms:promote    # this: the reviewed subset, committed
 *
 * Each generated class exposes its getters AND an `all` map, so
 * `e2e/app/poms/poms.spec.ts` can assert every promoted locator still resolves
 * against the live app — a POM nobody exercises rots silently.
 *
 * Knobs:
 * - `EXPLORE_PROMOTE_ROUTES` — comma-separated routes (default: the drafts with
 *   the most locators, capped at 3).
 * - `EXPLORE_PROMOTE_MAX` — locators per page (default 30).
 */
import fs from 'node:fs';
import path from 'node:path';

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const hostSlug = new URL(target).hostname.replace(/[^\w.-]+/g, '_');
const draftsDir = path.join(process.cwd(), 'explore-out', hostSlug, 'poms');
const outDir = path.join(process.cwd(), 'e2e', 'app', 'poms');
const cap = Number(process.env.EXPLORE_PROMOTE_MAX ?? 30);

/** Names that mean the same thing on every build; a station row never does. */
const STABLE = new RegExp(
  '^(' +
    [
      'About', 'Home', 'Music', 'Radio', 'Podcasts', 'Feeds', 'IPTV', 'Now Playing',
      'Guide', 'More', 'Filters', 'Search', 'Close', 'Refresh', 'Settings', 'Back',
      'Back to shows', 'Play', 'Details', 'Subscribed', 'Entities', 'Remote', 'Upcoming',
      'Recorded Songs', 'Tuner Admin', 'Browse & Subscribe', 'My Lineup', 'Stop', 'Clear',
    ].join('|') +
    ')$',
  'i',
);

if (!fs.existsSync(draftsDir)) {
  console.error(`no drafts at ${draftsDir} — run \`npm run explore:poms\` first`);
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });

const camel = (text) =>
  text
    .replace(/['’]/g, '')
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, ch) => ch.toUpperCase())
    .replace(/^(.)/, (ch) => ch.toLowerCase())
    .replace(/[^a-zA-Z0-9]/g, '') || 'control';
const quoted = (text) => text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const draftFiles = fs
  .readdirSync(draftsDir)
  .filter((name) => name.endsWith('.pom.ts'))
  .map((name) => {
    const text = fs.readFileSync(path.join(draftsDir, name), 'utf8');
    const route = /readonly path = '([^']+)'/.exec(text)?.[1] ?? '/';
    const getters = [...text.matchAll(/get (\w+)\(\): Locator \{\s*return (.+?);\s*\}/gs)].map(
      (match) => ({ name: match[1], locator: match[2].trim() }),
    );
    return { name, route, text, getters };
  })
  .sort((a, b) => b.getters.length - a.getters.length);

/** The pages a spec actually drives; a draft's locator COUNT is not a reason. */
const DEFAULT_ROUTES = ['/iptv', '/music', '/about'];

const wanted = (process.env.EXPLORE_PROMOTE_ROUTES ?? '')
  .split(',')
  .map((r) => r.trim())
  .filter(Boolean);
const picked = (wanted.length
  ? draftFiles.filter((d) => wanted.some((r) => d.route.replace(/\/$/, '') === r.replace(/\/$/, '')))
  : DEFAULT_ROUTES.map((route) => draftFiles.find((d) => d.route === route)).filter(
      (d) => d !== undefined,
    )
).filter((d) => d.getters.length > 0);

const written = [];
for (const draft of picked) {
  const className =
    draft.route === '/'
      ? 'HomePage'
      : `${draft.route
          .split('/')
          .filter(Boolean)
          .map((part) => part.replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()))
          .join('')}Page`.replace(/^(.)/, (c) => c.toUpperCase());

  const chosen = [];
  const seen = new Set();
  for (const getter of draft.getters) {
    const stable = /getByTestId\(/.test(getter.locator) || STABLE.test(getter.name);
    if (!stable || seen.has(getter.name)) continue;
    seen.add(getter.name);
    chosen.push(getter);
    if (chosen.length >= cap) break;
  }
  if (!chosen.length) continue;

  const body = chosen
    .map(
      (getter) =>
        `  get ${getter.name}(): Locator {\n    return ${getter.locator};\n  }\n`,
    )
    .join('\n');
  const map = chosen.map((getter) => `      ${getter.name}: this.${getter.name},`).join('\n');
  const text = `// Promoted from a live crawl of ${target} (${draft.route}) — the STABLE subset
// only: a data-testid, or an accessible name that means the same thing on every
// build. Regenerate with \`npm run explore:poms:promote\`; \`poms.spec.ts\` proves
// every locator here still resolves against the running app.
import type { Locator, Page } from '@playwright/test';

export class ${className} {
  readonly path = '${draft.route}';

  /** Every promoted locator, for the spec that keeps this file honest. */
  readonly all: Record<string, Locator>;

  constructor(private readonly page: Page) {
    this.all = {
${map}
    };
  }

${body}}
`;
  const file = path.join(outDir, `${className.replace(/Page$/, '').toLowerCase()}.pom.ts`);
  fs.writeFileSync(file, text);
  written.push({ route: draft.route, className, file, count: chosen.length });
}

for (const item of written) {
  console.log(
    `${item.route.padEnd(20)} ${item.className.padEnd(18)} ${String(item.count).padStart(3)} locator(s) -> ${path.relative(process.cwd(), item.file)}`,
  );
}
console.log(`\n${written.length} POM(s) promoted into ${path.relative(process.cwd(), outDir)}`);
