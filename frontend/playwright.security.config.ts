import { defineConfig, devices } from '@playwright/test';

// Marks these as gate runs so the route-guard's strict coverage match skips
// here; its boot/parser-sanity checks still run.
process.env.E2E_GATE_RUN = '1';

/**
 * Config for the security gate (`npm run e2e:security`).
 *
 * Runs the browser-level security checks against the production build served
 * statically by e2e/serve-dist.mjs (no Angular dev server). The static server
 * now carries the same security headers and method/path guards the LAN gateway
 * applies, so a regression in either layer fails here.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: ['**/security.spec.ts'],
  testIgnore: ['**/*.test.mjs'],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: Number(process.env.PW_WORKERS ?? (process.env.CI ? 2 : undefined)) || undefined,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report/security' }],
  ],
  timeout: 30_000,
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
