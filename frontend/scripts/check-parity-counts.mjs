#!/usr/bin/env node
/**
 * The parity suite's per-file counts, checked against the TREE.
 *
 * The deploy gate prices each spec file's EXECUTED tests against
 * `e2e/app/parity-counts.txt`, which needs a live app; that is why it runs on a
 * box (`./scripts/deploy-headless.sh --parity-only`). What needs no app is
 * whether the baseline still describes the files that are here: a spec deleted
 * or renamed leaves its line behind, and a spec added without a line is simply
 * never priced — both read as a green run, which is the failure this closes.
 *
 * The baseline names files by BASENAME (`4 about-media-health.spec.ts`), which
 * is the shape the deploy's own `find … -printf '%f'` comparison reads, so that
 * is what is matched here — and two specs sharing a basename is a problem, not
 * a coincidence, because the gate could not then tell them apart.
 *
 * It runs in seconds with no `npm install` (no dependency is imported), so CI
 * can afford it on every push: `.github/workflows/frontend-checks.yml`.
 *
 *   node frontend/scripts/check-parity-counts.mjs
 *   node frontend/scripts/check-parity-counts.mjs --counts e2e/app/x.txt
 *
 * Exit 0 when the tree and the baseline agree, 1 with one line per problem.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = process.argv.slice(2);

function arg(name, fallback) {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
}

const appDir = resolve(root, arg('app-dir', join('e2e', 'app')));
const countsPath = resolve(root, arg('counts', join('e2e', 'app', 'parity-counts.txt')));
const configPath = resolve(root, arg('config', 'playwright.remote.config.ts'));

const problems = [];

/** `**\/name.spec.ts` and friends, matched against a path relative to frontend/. */
function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function ignoredGlobs() {
  let text;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    problems.push(`no ${relative(root, configPath)} — the exemption list could not be read`);
    return [];
  }
  const globs = [];
  for (const block of text.matchAll(/testIgnore\s*:\s*\[([^\]]*)\]/g)) {
    for (const quoted of block[1].matchAll(/['"`]([^'"`]+)['"`]/g)) {
      globs.push(quoted[1]);
    }
  }
  // The config DOES exempt something and the parser found nothing: fail loudly
  // rather than silently exempting nothing, or every exempt spec would be
  // reported as unpriced.
  if (/testIgnore\s*:/.test(text) && !globs.length) {
    problems.push(
      `${relative(root, configPath)}: testIgnore is set but no globs were parsed — update this check`,
    );
  }
  return globs.map(globToRegExp);
}

function specFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...specFiles(full));
    } else if (entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

const ignored = ignoredGlobs();
const files = specFiles(appDir)
  .map((full) => relative(root, full).split(sep).join('/'))
  .sort();

// Basename -> the one file that carries it (the baseline's own key).
const byBase = new Map();
const runs = [];
for (const rel of files) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  if (byBase.has(base)) {
    problems.push(
      `${base} names two specs (${byBase.get(base)} and ${rel}) — the baseline cannot tell them apart`,
    );
  } else {
    byBase.set(base, rel);
  }
  if (!ignored.some((re) => re.test(rel))) runs.push(base);
}

const priced = new Map();
let text;
try {
  text = readFileSync(countsPath, 'utf8');
} catch {
  problems.push(
    `no ${relative(root, countsPath)} — the deploy gate would price nothing; write it with ` +
      `THEDOREY_DEPLOY_PARITY_COUNTS=write ./scripts/deploy-headless.sh --parity-only`,
  );
  text = '';
}
for (const line of text.split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  const match = trimmed.match(/^(\d+)\s+(\S.*)$/);
  if (!match) {
    problems.push(`unreadable baseline line: ${trimmed}`);
    continue;
  }
  const count = Number(match[1]);
  const name = match[2].trim();
  if (!(count >= 1)) {
    problems.push(`${name}: a count of ${count} prices nothing`);
  }
  if (priced.has(name)) {
    problems.push(`${name}: listed twice`);
  }
  priced.set(name, count);
}

for (const base of runs) {
  if (!priced.has(base)) {
    problems.push(`not priced: ${byBase.get(base)} — the gate cannot notice it losing tests`);
  }
}
for (const name of priced.keys()) {
  const rel = byBase.get(name);
  if (!rel) {
    problems.push(`stale entry: ${name} — that spec is not in the tree any more`);
  } else if (!runs.includes(name)) {
    problems.push(`priced but exempt: ${rel} — the config does not run it here`);
  }
}

if (problems.length) {
  for (const problem of problems) {
    console.error(`! ${problem}`);
  }
  console.error(
    `[parity-counts] ${problems.length} problem(s): ${runs.length} spec file(s) run here, ` +
      `${priced.size} priced, ${ignored.length} exemption(s)`,
  );
  process.exit(1);
}
console.log(
  `[parity-counts] ${runs.length} spec file(s) run here and every one is priced ` +
    `(${ignored.length} exempt by the config, ${priced.size} entries in ` +
    `${relative(root, countsPath)})`,
);
console.log('[parity-counts] the counts themselves come from a live run on a box:');
console.log('[parity-counts]   THEDOREY_DEPLOY_PACKAGE=server ./scripts/deploy-headless.sh --parity-only');
