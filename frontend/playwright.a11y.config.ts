import { defineConfig, devices } from '@playwright/test';

// Marks these as gate runs so the route-guard's strict coverage match (which
// needs a full-suite report) skips here; its boot/parser-sanity checks still run.
process.env.E2E_GATE_RUN = '1';

/**
 * Config for the accessibility gate (`npm run e2e:a11y` desktop engines,
 * `npm run e2e:a11y:mobile` for the phone matrix).
 *
 * Runs the axe checks against the production build served statically (no
 * Angular dev server). The desktop script covers one project per rendering
 * engine for fast signal; the mobile script is the slower phone-matrix job.
 * The full five-project axe matrix also still runs inside `npm run e2e`.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: ['**/accessibility.spec.ts', '**/route-manifest.spec.ts'],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: Number(process.env.PW_WORKERS ?? (process.env.CI ? 2 : 0)) || undefined,
  reporter: [
    ['list'],
    // Writes e2e-coverage/coverage.md + coverage.json for this gate's run so it
    // can be published to GitHub Pages next to the full-suite report.
    ['./e2e/reporters/coverage-reporter.mjs', {}],
  ],
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: 'http://localhost:4200',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: process.env.PW_VIDEO ?? 'on',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'Mobile Chrome', use: { ...devices['Pixel 7'] } },
    { name: 'Mobile Safari', use: { ...devices['iPhone 14'] } },
  ],
  webServer: {
    command: 'npm run build && node e2e/serve-dist.mjs',
    url: 'http://localhost:4200',
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
  },
});