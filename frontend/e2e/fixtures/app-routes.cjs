const fs = require('node:fs');
const path = require('node:path');

/**
 * Routes every test-adjacent tool treats as "declared by the app". Kept as a
 * tiny CommonJS module so both the Playwright guard (route-manifest.spec.ts,
 * transpiled to CJS) and the ESM coverage reporter can load it the same way.
 */

/**
 * Routes that MUST appear whenever the parser succeeds. If any of these is
 * missing, the parser is likely broken and route-drift signals are unreliable.
 */
const PARSER_SANITY_ANCHORS = ['/', '/iptv/recordings', '/pose-demo'];

/**
 * Extracts the app's declared routes from `src/app/app.routes.ts`. Returns
 * canonical pathnames such as `'/iptv/recordings'` and `'/'`.
 *
 * Parsing strategy: route objects use one line per `path:` literal. Bracket
 * depth is tracked across lines; braces are counted to the LEFT of each
 * `path:` so single-line objects (`{ path: '', ... }`) report the same nesting
 * depth as multi-line objects. The shallowest path lines are top-level routes
 * and deeper ones (e.g. `iptv`'s `children`) belong to the top-level route
 * they follow in the file. Keeps working while the file sticks to this Angular
 * object-literal layout.
 */
function readAppRoutes(sourceFile = path.resolve(process.cwd(), 'src', 'app', 'app.routes.ts')) {
  const content = fs.readFileSync(sourceFile, 'utf8');
  const candidates = [];
  let depth = 0;

  const countBraces = (segment) => {
    let delta = 0;
    for (const ch of segment) {
      if (ch === '{' || ch === '[') delta += 1;
      else if (ch === '}' || ch === ']') delta -= 1;
    }
    return delta;
  };

  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;

    const pathMatch = line.match(/path:\s*'([^']*)'/);
    if (pathMatch && pathMatch.index !== undefined) {
      const depthAtPath = depth + countBraces(line.slice(0, pathMatch.index));
      candidates.push({ path: pathMatch[1], depth: depthAtPath });
      depth = Math.max(0, depthAtPath + countBraces(line.slice(pathMatch.index)));
      continue;
    }
    depth = Math.max(0, depth + countBraces(line));
  }

  const topLevelDepth = candidates.length ? Math.min(...candidates.map((c) => c.depth)) : 0;
  const routes = [];
  let currentTop = '';

  for (const { path: p, depth: d } of candidates) {
    if (p === '**') continue; // wildcard redirect, not a real page
    if (d === topLevelDepth) {
      currentTop = p === '' ? '/' : `/${p}`;
      routes.push(currentTop);
    } else {
      // Child of the most recent top-level route (e.g. `recordings` under `iptv`).
      const parent = currentTop === '/' ? '' : currentTop;
      const joined = p === '' ? currentTop : `${parent}/${p}`;
      if (!routes.includes(joined)) routes.push(joined);
    }
  }

  return routes;
}

/**
 * Extracts `{ path, redirectTo }` aliases from `src/app/app.routes.ts` as a
 * Map of pathname → redirect target (e.g. `/settings/flags` → `/about`).
 *
 * Same line-oriented assumptions as readAppRoutes: the `redirectTo:` literal
 * sits inside the same route object as its `path:`, after it. Routes without
 * a redirect are absent from the map.
 */
function readRedirectRoutes(sourceFile = path.resolve(process.cwd(), 'src', 'app', 'app.routes.ts')) {
  const content = fs.readFileSync(sourceFile, 'utf8');
  const redirects = new Map();
  let lastPath = null;
  const record = (fromPath, rawTarget) => {
    if (fromPath === null || fromPath === '**') return;
    const from = fromPath === '' ? '/' : `/${fromPath}`;
    // Angular resolves a relative redirectTo against the parent route, which
    // for a top-level alias lands at the root (`gaming` -> `/gaming`).
    const target = rawTarget.startsWith('/') ? rawTarget : `/${rawTarget}`;
    redirects.set(from, target);
  };

  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const pathMatch = line.match(/path:\s*'([^']*)'/);
    if (pathMatch) {
      lastPath = pathMatch[1];
      // Single-line route objects carry redirectTo beside path (e.g. the
      // /twitch -> gaming alias); multi-line objects put it on a later line.
      const sameLine = line.match(/redirectTo:\s*'([^']*)'/);
      if (sameLine) record(lastPath, sameLine[1]);
      continue;
    }
    const redirectMatch = line.match(/redirectTo:\s*'([^']*)'/);
    if (redirectMatch) record(lastPath, redirectMatch[1]);
  }
  return redirects;
}

module.exports = { readAppRoutes, readRedirectRoutes, PARSER_SANITY_ANCHORS };
