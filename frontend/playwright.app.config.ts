import { defineConfig, devices } from '@playwright/test';

/**
 * Browser suite for the running desktop app's LAN gateway (`:8780`).
 *
 * Unlike the dev-server suite (playwright.config.ts), this drives the REAL
 * app: lan_server.rs serves the bundled production UI with the IPC shim
 * injected, and every `invoke()` is executed by the live Tauri process.
 * There is no webServer block — the app must already be running (start it
 * with `npm run app:dev`, or launch the installed binary). Point the suite
 * elsewhere with THEDOREY_APP_URL.
 *
 * The ceilings below are for a LOADED box, and that is a measurement rather
 * than caution. The gateway shares ONE process with the tuners, the live
 * transcode, whisper batches and the AI workers, so a page that renders in
 * 0.3 s warm takes 8-12 s while a batch owns the cores; a 30 s test timeout
 * and a 10 s assertion then report a dozen failures that all pass on a re-run
 * (bench 2026-11-15: a deploy's own parity run 30 s after the restart — 12
 * failed in 4.6 min, every failure a timeout; the same suite on the settled
 * box, 17 tests in 32.7 s, and the deploy gate green). `global-setup.ts` waits
 * for the box to settle first, and these are what it falls back on: ceilings,
 * not expected costs, overridable per box.
 */
const baseURL = process.env.THEDOREY_APP_URL ?? 'http://127.0.0.1:8780';
const testTimeoutMs = Number(process.env.THEDOREY_APP_TEST_TIMEOUT_MS ?? 60_000);
const expectTimeoutMs = Number(process.env.THEDOREY_APP_EXPECT_TIMEOUT_MS ?? 20_000);

export default defineConfig({
  testDir: './e2e/app',
  // The My Lineup playback sweep plays every starred channel (live CDNs and the
  // shell's transcode sessions), and the paused-station check opens one too —
  // both belong to their own run, never this one. `npm run e2e:lineup` drives
  // them through playwright.lineup.config.ts.
  testIgnore: ['**/lineup-playback.spec.ts', '**/lineup-pause-hold.spec.ts'],
  globalSetup: './e2e/app/global-setup.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // The gateway shares one app process (tuners, playback, store); keep local
  // parallelism modest so browser loads do not contend with playback.
  workers: Number(process.env.PW_WORKERS ?? 2),
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report/app' }],
  ],
  timeout: testTimeoutMs,
  expect: { timeout: expectTimeoutMs },
  use: {
    baseURL,
    // A box whose renderer delivers no animation frames makes EVERY
    // `locator.click()` miss Playwright's stability check, which reads as a page
    // full of dead buttons. `deploy-headless.sh` asks
    // `frontend/scripts/browser-frame-check.mjs` first and sets this (under
    // `xvfb-run`) when the answer is zero — measured 2026-11-22: 0 frames
    // headless, 10 headed, the same spec passing in 2.0 s.
    headless: process.env.THEDOREY_E2E_HEADED !== '1',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: process.env.PW_VIDEO ?? 'on',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
