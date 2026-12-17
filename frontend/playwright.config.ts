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
  // applies everywhere. CI used 2 already.
  workers: process.env.CI ? 2 : 2,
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
    video: 'retain-on-failure',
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
    // The drive's room, for the join test. The dev server proxies `/room`
    // (proxy.conf.json), so the page and its lobby are same-origin even though
    // the room is the standalone host's own process.
    {
      command: 'node ../standalone/host/server.mjs',
      url: 'http://127.0.0.1:8791/health',
      env: { HOST: '127.0.0.1', PORT: '8791', DRIVE_STATS: '0' },
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      stdout: 'pipe',
    },
  ],
});
