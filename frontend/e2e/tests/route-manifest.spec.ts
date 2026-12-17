import { test, expect } from '../fixtures/test';
import { readAppRoutes, readRedirectRoutes, PARSER_SANITY_ANCHORS } from '../fixtures/app-routes.cjs';
import { mockApiDefaults } from '../fixtures/mock-api';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Route drift guard, run against the production build (playwright.routes.config.ts).
 *
 * 1. Every route declared in src/app/app.routes.ts must boot in the built app.
 * 2. Every declared route must appear in the coverage reports of the last
 *    runs — the union of e2e-coverage/coverage.json and any extra reports
 *    listed in ROUTE_COVERAGE_JSON (colon-separated paths). At least one spec
 *    anywhere must actually visit each route.
 *
 * Adding a route to app.routes.ts without adding it to the navigation smoke
 * (or a dedicated spec) fails this guard.
 */
const DEFAULT_COVERAGE = path.resolve(process.cwd(), 'e2e-coverage', 'coverage.json');
const coverageEnv = process.env.ROUTE_COVERAGE_JSON;
const coveragePaths = (coverageEnv ? coverageEnv.split(':') : [])
  .map((p) => path.resolve(p))
  .concat([DEFAULT_COVERAGE])
  .filter((p, i, all) => all.indexOf(p) === i);

test.describe('Route drift guard', () => {
  const appRoutes = readAppRoutes();

  test('app route source parses to a sane route set', () => {
    // If the parser ever breaks (returns nothing), the other tests would pass
    // vacuously — fail loudly instead. Anchors are shared with the coverage
    // reporter so reports can flag a silent parse break too.
    expect(appRoutes.length).toBeGreaterThan(0);
    for (const anchor of PARSER_SANITY_ANCHORS) {
      expect(appRoutes, `parser sanity anchor ${anchor} missing`).toContain(anchor);
    }
  });

  test('every declared route boots in the built app', async ({ page }) => {
    // Boots every declared route sequentially — needs more than the default
    // 30s (13 routes × boot+settle; firefox is the slowest engine here).
    test.setTimeout(120_000);
    await mockApiDefaults(page);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    // Declared redirectTo aliases land on their target (e.g. /settings/flags
    // → /about). The router applies redirects asynchronously after boot, so
    // wait for the URL to settle on the target instead of sampling it once —
    // a single sample raced the redirect and failed on opposite sides per
    // engine (webkit saw the target, firefox the origin).
    const redirects = readRedirectRoutes();

    for (const route of appRoutes) {
      const expected = redirects.get(route) ?? route;
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('app-root')).toBeAttached();
      await page.waitForURL((u) => u.pathname === expected, { timeout: 5_000 });
      expect(new URL(page.url()).pathname, `unexpected redirect for ${route}`).toBe(expected);
    }

    // WebKit surfaces cross-origin XHR noise as pageerrors even when routes are
    // mocked; those aren't route-boot failures. Real JS exceptions still fail.
    const realErrors = pageErrors.filter((e) => !/XMLHttpRequest cannot load|access control checks/i.test(e));
    expect(realErrors, `uncaught page errors while booting routes:\n${realErrors.join('\n')}`).toEqual([]);
  });

  test('coverage reports cover every declared route', () => {
    test.skip(
      process.env.E2E_GATE_RUN === '1',
      'gate runs only produce axe/route coverage; the strict drift match needs full-suite coverage (npm run e2e:routes)'
    );
    const existing = coveragePaths.filter((p) => fs.existsSync(p));
    test.skip(
      existing.length === 0,
      `no coverage report found at ${coveragePaths.join(', ')} - run \`npm run e2e\` (or point ROUTE_COVERAGE_JSON at one) before this guard`
    );

    // Union of every supplied report: a route counts as covered if ANY run
    // (full suite, desktop gate, mobile gate, ...) visited it.
    const visited = new Set<string>();
    for (const p of existing) {
      const report = JSON.parse(fs.readFileSync(p, 'utf8'));
      for (const r of report.routes ?? []) visited.add(r.route);
    }
    const missing = appRoutes.filter((route) => !visited.has(route));

    expect(missing, [
      `routes declared in src/app/app.routes.ts are never visited by the suite:`,
      ...missing.map((r) => `  - ${r}`),
      `Add them to the navigation smoke list or a dedicated spec so browser coverage follows.`,
    ].join('\n')).toEqual([]);
  });
});
