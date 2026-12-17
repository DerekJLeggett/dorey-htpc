import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Fails when a `node:test` file would be loaded by a Playwright config.
 *
 * Playwright's default `testMatch` is `**\/*.@(spec|test).?(c|m)[jt]s?(x)`, so a
 * file named `e2e/serve-dist.test.mjs` matches it. Playwright then imports the
 * file: the `node:test` calls register against Node's runner rather than
 * Playwright's, no test is reported, and the run still exits 0 — a file that is
 * executed by every Playwright worker, or silently skipped, and that no gate
 * account for. `node --test` owns those files; the Playwright configs must not.
 *
 * Configuration is read statically from `playwright*.config.ts` (testDir,
 * testMatch, testIgnore), and the globs are compared with the same semantics
 * Playwright uses: paths are relative to `testDir`, `**\/` may match nothing,
 * `*` does not cross a slash, and `@(a|b)` / `?(a|b)` are alternations.
 *
 *   node scripts/check-playwright-hygiene.mjs
 */

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Playwright's default when a config sets no `testMatch`. */
const DEFAULT_TEST_MATCH = ['**/*.@(spec|test).?(c|m)[jt]s?(x)'];

/** Files a test runner owns by importing node's own runner. */
const NODE_TEST_IMPORT = /\bfrom\s+['"]node:test['"]|require\(\s*['"]node:test['"]\s*\)/;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          // `**\/x` matches `x` as well as `a/x`.
          source += '(?:[^/]+/)*';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if ((char === '@' || char === '?') && glob[i + 1] === '(') {
      const end = glob.indexOf(')', i);
      const alternatives = glob
        .slice(i + 2, end)
        .split('|')
        .map(escapeRegExp)
        .join('|');
      source += `(?:${alternatives})${char === '?' ? '?' : ''}`;
      i = end;
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    if (char === '[') {
      const end = glob.indexOf(']', i);
      source += glob.slice(i, end + 1);
      i = end;
      continue;
    }
    source += escapeRegExp(char);
  }
  return new RegExp(`^${source}$`);
}

const stringLiterals = (block) => [...block.matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2]);

function readString(source, key) {
  const match = source.match(new RegExp(`${key}:\\s*(?:'([^']*)'|"([^"]*)")`));
  return match ? (match[1] ?? match[2]) : null;
}

function readList(source, key) {
  const match = source.match(new RegExp(`${key}:\\s*(\\[[\\s\\S]*?\\]|'[^']*'|"[^"]*")`));
  return match ? stringLiterals(match[1]) : null;
}

function walk(directory) {
  const found = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else found.push(full);
  }
  return found;
}

const nodeTestFiles = walk(path.join(rootDir, 'e2e')).filter((file) =>
  NODE_TEST_IMPORT.test(fs.readFileSync(file, 'utf8')),
);

const configFiles = fs
  .readdirSync(rootDir)
  .filter((name) => /^playwright.*\.config\.ts$/.test(name))
  .sort();

const problems = [];
const checked = [];

for (const name of configFiles) {
  const source = fs.readFileSync(path.join(rootDir, name), 'utf8');
  const testDir = readString(source, 'testDir') ?? './e2e';
  const matches = (readList(source, 'testMatch') ?? DEFAULT_TEST_MATCH).map(globToRegExp);
  const ignores = (readList(source, 'testIgnore') ?? []).map(globToRegExp);
  const relativeDir = path.relative(rootDir, path.resolve(rootDir, testDir));

  for (const file of nodeTestFiles) {
    const relative = path.relative(path.resolve(rootDir, testDir), file);
    if (relative.startsWith('..')) continue;
    const posix = relative.split(path.sep).join('/');
    const picked =
      matches.some((glob) => glob.test(posix)) && !ignores.some((glob) => glob.test(posix));
    if (picked) {
      problems.push(`${name} (testDir "./${relativeDir.split(path.sep).join('/')}") would run ${posix}`);
    }
  }

  checked.push(`${name}: testDir "./${relativeDir.split(path.sep).join('/')}"`);
}

if (nodeTestFiles.length === 0) {
  console.log('[playwright hygiene] no node:test files under e2e/');
} else {
  console.log(
    `[playwright hygiene] ${nodeTestFiles.length} node:test file(s) checked against ${configFiles.length} config(s)`,
  );
}

if (problems.length > 0) {
  console.error('[playwright hygiene] these files are owned by `node --test`, not Playwright:');
  for (const problem of problems) console.error(`  ${problem}`);
  console.error('  add them to that config\'s testIgnore (e.g. "**/*.test.mjs").');
  process.exit(1);
}

console.log(`[playwright hygiene] ok — ${checked.length} config(s) leave node:test files alone`);
