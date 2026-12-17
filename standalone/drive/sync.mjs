#!/usr/bin/env node
/**
 * Vendor the drive page's source graph into this project.
 *
 * The page is written as part of TheDorey (Angular, TypeScript) and the point
 * of this project is to build the SAME page for the open web rather than a fork
 * of it — so the sources are COPIED here, never edited here. `src/app/**` is
 * generated: run this after pulling the app, commit the result, and the public
 * repo builds without the parent checkout.
 *
 * What it walks is the real graph: every relative `import`/`export … from`
 * (including `import type`, which the Angular build needs for the models) and
 * every `templateUrl`/`styleUrl` a component names. Bare specifiers are left
 * alone — they are `package.json`'s business, and a missing one is a build
 * error rather than a silent omission.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '..', '..', 'frontend', 'src', 'app');
const OUT = resolve(HERE, 'src', 'app');
const STYLES = resolve(HERE, '..', '..', 'frontend', 'src', 'styles.css');
// The page itself, in the APP's tree — the vendored copy does not exist yet.
const ROOT = join(APP, 'components', 'drive', 'drive.component.ts');

if (!existsSync(APP)) {
  console.error(`sync: the app is not at ${APP} — this script runs inside TheDorey's checkout.`);
  process.exit(1);
}

const IMPORTANT = /(?:from\s+|import\s*\(\s*)'([^']+)'/g;
const COMPONENT_URL = /(?:templateUrl|styleUrl|styleUrls)\s*:\s*(?:'([^']+)'|\[([^\]]+)\])/g;
const seen = new Set();
const queue = [ROOT];

const asFile = (base, specifier) => {
  const target = resolve(base, specifier);
  if (existsSync(target) && !target.endsWith(sep)) {
    return target;
  }
  if (existsSync(`${target}.ts`)) {
    return `${target}.ts`;
  }
  if (existsSync(join(target, 'index.ts'))) {
    return join(target, 'index.ts');
  }
  return null;
};

while (queue.length) {
  const file = queue.pop();
  if (!file || seen.has(file)) {
    continue;
  }
  seen.add(file);
  const text = readFileSync(file, 'utf8');
  const base = dirname(file);

  for (const match of text.matchAll(IMPORTANT)) {
    const specifier = match[1];
    if (!specifier.startsWith('.')) {
      continue;
    }
    const next = asFile(base, specifier);
    if (next) {
      queue.push(next);
    } else {
      console.warn(`sync: ${relative(APP, file)} imports ${specifier} and it was not found`);
    }
  }
  for (const match of text.matchAll(COMPONENT_URL)) {
    const names = match[1]
      ? [match[1]]
      : [...(match[2] ?? '').matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
    for (const name of names) {
      const next = asFile(base, name);
      if (next) {
        queue.push(next);
      }
    }
  }
}

rmSync(OUT, { recursive: true, force: true });
for (const file of seen) {
  const target = join(OUT, relative(APP, file));
  mkdirSync(dirname(target), { recursive: true });
  cpSync(file, target);
}
cpSync(STYLES, resolve(HERE, 'src', 'styles.css'));
// `styles.css` opens with two `@import './styles/…'` lines, so the split
// sheets travel with it — a page whose theme variables are missing is a page
// with no colours at all.
cpSync(join(dirname(STYLES), 'styles'), resolve(HERE, 'src', 'styles'), { recursive: true });

// `main.ts` is this project's, so its import is rewritten to the vendored tree.
const mainPath = resolve(HERE, 'src', 'main.ts');
const main = readFileSync(mainPath, 'utf8').replace(
  /from '.*components\/drive\/drive\.component'/,
  "from './app/components/drive/drive.component'",
);
writeFileSync(mainPath, main);

const ordered = [...seen].map((file) => relative(APP, file)).sort();
console.log(`sync: vendored ${ordered.length} file(s) from the app, plus styles.css`);
for (const file of ordered) {
  console.log(`  ${file}`);
}
