import { defineConfig, devices } from '@playwright/test';

/**
 * Cross-browser e2e suite for the Angular frontend.
 * Run `npm run e2e:install` once to download browser binaries.
 */
export default defineConfig({
  testDir: './e2e',
  // Axe checks are owned by the dedicated gates (playwright.a11y.config.ts,
  // run against the production build), and the route-drift guard has its own
  // config (playwright.routes.config.ts); keep both out of the dev-server suite.
  // e2e/app is the live-app LAN-gateway suite (playwright.app.config.ts) — it
  // needs the desktop app on :8780, not this dev server. app-origin.spec.ts is
  // the /app/ gate against the production build (playwright.origin.config.ts):
  // the dev server serves no /app/ and registers no worker, so running it here
  // would only be a 404.
  // `**/*.test.mjs` is `node --test`'s: Playwright's default testMatch claims
  // `*.test.mjs` too, and importing one only wastes the load (`node:test`
  // registers with Node's runner, so Playwright reports nothing and exits 0).
  // scripts/check-playwright-hygiene.mjs holds this line in place.
  testIgnore: [
    '**/accessibility.spec.ts',
    '**/security.spec.ts',
    '**/route-manifest.spec.ts',
    '**/app/**',
    '**/app-origin.spec.ts',
    '**/*.test.mjs',
  ],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // The suite boots the Angular dev server in-process (webServer below).
  // Uncapped local parallelism starves it of CPU and it dies mid-run with a
  // cascade of ERR_CONNECTION_REFUSED (observed 2026-09-22), so a hard cap
  // applies everywhere. CI used 2 already; PW_WORKERS overrides on a box that
  // has the CPU for more.
  workers: Number(process.env.PW_WORKERS ?? 2),
  // Nightly scheduled CI runs set FAIL_ON_FLAKY=1 so retried (flaky) tests
  // fail the run instead of passing quietly.
  failOnFlakyTests: process.env.FAIL_ON_FLAKY === '1',
  reporter: [
    ['html', { open: 'never' }],
    ['list'],
    ['json', { outputDir: 'tmp-plays' }],
    // Writes e2e-coverage/coverage.md + coverage.json after every run.
    ['./e2e/reporters/coverage-reporter.mjs', {}],
  ],
  timeout: 30_000,
  // Dev-server suite: each route's first navigation triggers an on-demand Vite
  // compile (the IPTV viewer alone is ~4k lines), and with 2 workers compiling
  // concurrently renders can take >10s even though the same assertion passes
  // in 3.5s in isolation. The a11y gate (prod build) keeps its own 5s config.
  expect: { timeout: 15_000 },
  use: {
    baseURL: 'http://localhost:4200',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    // Record every run so a failure (and the promo capture) has the actual
    // steps. PW_VIDEO=retain-on-failure or off trims the artifacts when needed.
    video: process.env.PW_VIDEO ?? 'on',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'Mobile Chrome', use: { ...devices['Pixel 7'] } },
    { name: 'Mobile Safari', use: { ...devices['iPhone 14'] } },
  ],
  webServer: [
    {
      command: 'npm start',
      url: 'http://localhost:4200',
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      stdout: 'pipe', // Only emit logs on stderr when piping output to another command
    },
  ],
});
