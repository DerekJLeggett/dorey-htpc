#!/usr/bin/env node
// CI guard: every relative import in frontend source must resolve to a real
// file in this checkout. Catches the "source file hidden by .gitignore, never
// committed" failure mode (radio-recordings incident, 2026-09-12) seconds
// into the run — before npm ci and the full ng build.
//
// Usage: node scripts/check-imports.mjs   (cwd = thedoreyclient/frontend)
import { readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const ROOT = 'src';
// static `from './x'` plus dynamic `import('./x')` (route lazy loads)
const IMPORT_RE = /(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
// Non-module specifiers resolved by AOT, not module resolution.
const SKIP = /\.(css|scss|html|json)$/;

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.ts')) yield p;
  }
}

const missing = new Set();
let checked = 0;
for (const file of walk(ROOT)) {
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1];
    if (SKIP.test(spec)) continue;
    checked++;
    const base = resolve(dirname(file), spec);
    if (!existsSync(base) && !existsSync(base + '.ts') && !existsSync(join(base, 'index.ts'))) {
      missing.add(`${file} → ${spec}`);
    }
  }
}

if (missing.size) {
  for (const m of missing) console.error(`::error::unresolved relative import: ${m} (was it git-ignored upstream?)`);
  process.exit(1);
}
console.log(`Guard OK: ${checked} relative imports checked, all resolve.`);
