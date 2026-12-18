import { defineConfig, devices } from '@playwright/test';

/**
 * Config for the route-drift guard (`npm run e2e:routes`).
 *
 * Boots the production build statically and verifies that every route declared
 * in src/app/app.routes.ts renders, and that the last full-suite coverage
 * report (e2e-coverage/coverage.json or $ROUTE_COVERAGE_JSON) actually visits
 * each of those routes.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/route-manifest.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: [['list']],
  timeout: 60_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: 'http://localhost:4200',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: process.env.PW_VIDEO ?? 'on',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run build && node e2e/serve-dist.mjs',
    url: 'http://localhost:4200',
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
  },
});
