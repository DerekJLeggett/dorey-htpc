// Dependency audit guard — fail fast when a deprecated DIRECT dependency
// (or one superseded by a known successor) is introduced into package.json.
//
// Transitive deprecation warnings (e.g. karma→glob@7) are toolchain noise and
// intentionally out of scope: this only inspects dependencies/devDependencies.
//
// Exit 0 = clean, exit 1 = violation(s) found. Run in CI before npm ci so a
// bad dependency costs seconds, not a full install+build.
import fs from 'node:fs';

// Successor map: key = deprecated package, value = the package that replaces it.
const SUPERSEDED_BY = {
  'mp4-muxer': 'mediabunny',
  'music-metadata-browser': 'music-metadata',
  'ts-custom-error': 'music-metadata', // pulled transitively by old music-metadata; direct dep is a smell
};

// Deliberate allowances — never remove without a code search for the import.
const ALLOW = [
  'buffer', // browser Buffer polyfill used by main.ts (no deprecated successor issue)
];

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const direct = new Set([
  ...Object.keys(pkg.dependencies || {}),
  ...Object.keys(pkg.devDependencies || {}),
]);

const problems = [];

for (const dep of direct) {
  if (ALLOW.includes(dep)) continue;
  if (SUPERSEDED_BY[dep]) {
    problems.push(
      `DEPRECATED: "${dep}" is superseded by "${SUPERSEDED_BY[dep]}" — migrate and remove it.`,
    );
  }
}

// Special-case: anything still named with the deprecated successor present? fine.
// Conversely, if a deprecated dep is gone but its successor was never added, nothing to check.

// npm's own deprecation notices can't be read here without an install, so also
// flag direct deps that npm has flagged deprecated in the lockfile metadata.
const lockPath = new URL('../package-lock.json', import.meta.url);
if (fs.existsSync(lockPath)) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    for (const [k, v] of Object.entries(lock.packages || {})) {
      if (!k.startsWith('node_modules/') || k.slice('node_modules/'.length).includes('/')) continue;
      const name = k.slice('node_modules/'.length);
      if (!direct.has(name) || ALLOW.includes(name) || SUPERSEDED_BY[name]) continue;
      if (v.deprecated) {
        problems.push(`DEPRECATED (npm): "${name}@${v.version}" — ${String(v.deprecated).slice(0, 140)}`);
      }
    }
  } catch {
    // Unreadable lockfile: the SUPERSEDED_BY map above still guards the known cases.
  }
}

if (problems.length) {
  for (const p of problems) console.error(`::error::${p}`);
  process.exit(1);
}

console.log(`deps audit: ${direct.size} direct dependencies, no deprecated entries.`);
