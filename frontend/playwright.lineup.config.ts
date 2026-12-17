import { defineConfig, devices } from '@playwright/test';

/**
 * The My Lineup playback sweep, run by hand against the LIVE app.
 *
 * `playwright.app.config.ts` ignores this spec on purpose: it opens every
 * starred channel in turn (live CDNs, and the shell's own transcode sessions),
 * which must never happen inside the parity run. This config runs it alone,
 * with ONE worker — the viewer plays one channel at a time and the shell serves
 * one transcode at a time, so parallel stations would measure each other.
 *
 * Like the app suite there is no webServer block: start the app first
 * (`npm run app:dev`, or the installed binary) or point THEDOREY_APP_URL at a
 * host's gateway.
 */
const baseURL = process.env.THEDOREY_APP_URL ?? 'http://127.0.0.1:8780';

export default defineConfig({
  testDir: './e2e/app',
  testMatch: ['lineup-playback.spec.ts', 'lineup-pause-hold.spec.ts'],
  globalSetup: './e2e/app/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  // Setup (opening /iptv, listing My Lineup) is bounded here; the spec raises
  // its own timeout once it knows how many stations it is going to play, so a
  // missing selector fails in seconds instead of hanging the sweep.
  timeout: 15 * 60_000,
  reporter: [['list']],
  use: {
    baseURL,
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
    // A loaded box can produce no animation frames, which makes every
    // `locator.click()` die on Playwright's stability check — the failure the
    // app suite already answers with HEADED. Same knob, same reason, so the
    // sweep runs under `xvfb-run` with `THEDOREY_E2E_HEADED=1`.
    headless: process.env.THEDOREY_E2E_HEADED !== '1',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } },
    },
  ],
});
