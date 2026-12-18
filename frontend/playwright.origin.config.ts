import { defineConfig, devices } from '@playwright/test';

/**
 * The `/app/` origin gate: the production build served under the same prefix
 * the box uses, instead of the dev server on :4200.
 *
 *   npx ng build --base-href /app/
 *   npx playwright test -c playwright.origin.config.ts
 *
 * Against the deployed origin, with no build and no local server:
 *
 *   ORIGIN_BASE=https://thedorey.com npx playwright test -c playwright.origin.config.ts
 *
 * `ORIGIN_BASE` is the whole origin, not just the prefix — the spec asserts a
 * `/app/` scope, so a host that serves the app at its root should fail here.
 *
 * Its own config rather than a project in playwright.config.ts because that
 * suite boots the dev server, where the service worker is not registered and a
 * base-href mistake cannot appear.
 */
const remoteBase = process.env.ORIGIN_BASE?.replace(/\/*$/, '/');
const baseURL = remoteBase ?? 'http://127.0.0.1:4210/app/';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'app-origin.spec.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  timeout: 90_000,
  use: { baseURL, video: process.env.PW_VIDEO ?? 'on' },
  // A deployed origin is served by someone else: no webServer, and no local
  // build to mount.
  ...(remoteBase
    ? {}
    : {
        webServer: {
          command: 'node e2e/serve-dist.mjs',
          // `serve-dist.mjs` strips BASE, so every asset resolves where the box
          // puts it and anything outside /app/ is a 404 rather than a silent
          // fallback.
          env: { BASE: '/app/', PORT: '4210' },
          url: 'http://127.0.0.1:4210/app/',
          reuseExistingServer: !process.env.CI,
          timeout: 30_000,
        },
      }),
  // All three engines: the worker's scope and the base href are platform
  // behaviour, not Chromium's, and WebKit is the one that ships on iOS.
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
