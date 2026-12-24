import { defineConfig, devices } from '@playwright/test';

/**
 * ONE suite for the whole live-app browser surface, driven from ANOTHER machine.
 *
 * `e2e/app/**` is the only part of `e2e/` that belongs here: every spec drives
 * the deployed app through its LAN gateway, where `invoke()` executes in the
 * real Tauri process — so the shim, IPC round-trips, proxy identity stripping,
 * asset scope, HLS rewrite and desktop parity are all under test. The
 * `e2e/tests/**` specs mock the retired central API and assert plain-browser
 * fallbacks; they need the dev server, not a box, and are ignored here.
 *
 * There is NO webServer block on purpose: the app must already be running, and
 * `e2e/app/global-setup.ts` fails in seconds naming the URL it tried when
 * nothing answers.
 *
 * ```bash
 * npm run e2e:remote          # the bench box (media-box), out of the box
 * THEDOREY_APP_URL=http://other-host:8780 npm run e2e:remote   # any other host
 * ```
 *
 * Knobs, all optional:
 * - `THEDOREY_APP_URL` — the gateway to drive (default http://media-box:8780).
 * - `THEDOREY_REMOTE_ALL_ENGINES=1` — add Firefox/WebKit (3x the runtime, and a
 *   TV box serves one app process; chromium alone proves the LAN contract).
 * - `THEDOREY_REMOTE_LINEUP=1` — also play every starred channel. It takes up
 *   to 15 minutes, opens live CDNs and the shell's own transcodes, and leaves
 *   the box playing something, which is why it is opt-in rather than a gate.
 */
/**
 * The box this suite is configured for: media-box, reachable by name (`media-box`
 * resolves to 192.0.2.237 through the LAN's `.home.local` mDNS, so a DHCP
 * lease change does not break the run). `THEDOREY_APP_URL` names another host.
 */
const DEFAULT_TARGET = 'http://media-box:8780';

/**
 * Resolve the target ONCE and publish it as `THEDOREY_APP_URL`.
 *
 * `global-setup.ts` is shared with the local app config and defaults to
 * 127.0.0.1, so a remote run that relied on this file's own default would probe
 * THIS machine's gateway, fail, and read as "the box is down" — while every
 * spec would have driven media-box. One origin, named in one place, for the setup
 * probe and for the browser alike.
 */
const baseURL = (process.env.THEDOREY_APP_URL ?? DEFAULT_TARGET).replace(/\/+$/, '');
process.env.THEDOREY_APP_URL = baseURL;
const allEngines = process.env.THEDOREY_REMOTE_ALL_ENGINES === '1';
const includeLineup = process.env.THEDOREY_REMOTE_LINEUP === '1';
/**
 * Ceilings for a LOADED box, not expected costs.
 *
 * The gateway shares ONE process with the tuners, the live transcode, whisper
 * batches and the AI workers, so a page that renders in 0.3 s warm takes 8-12 s
 * while a batch owns the cores. A 30 s test / 10 s assertion then reports a
 * dozen failures that all pass on a re-run — measured 2026-11-15 on a deploy's
 * own parity run 30 s after its restart: 12 failed in 4.6 min, every one of them
 * a timeout, and the same suite on the settled box in 32.7 s. `global-setup.ts`
 * waits for the box to settle first; these are what it falls back on.
 * THEDOREY_DEPLOY_PACKAGE: this is the config the DEPLOY gate uses, so these two
 * numbers decide whether a busy box reads as a regression.
 */
const testTimeoutMs = Number(process.env.THEDOREY_APP_TEST_TIMEOUT_MS ?? 60_000);
const expectTimeoutMs = Number(process.env.THEDOREY_APP_EXPECT_TIMEOUT_MS ?? 20_000);

/** Desktop engines. Chromium is the LAN contract; the others are opt-in. */
const engines = [
  { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ...(allEngines
    ? [
        { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
        { name: 'webkit', use: { ...devices['Desktop Safari'] } },
      ]
    : []),
];

export default defineConfig({
  testDir: './e2e/app',
  globalSetup: './e2e/app/global-setup.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // The box runs ONE app process shared by every worker (tuners, store, live
  // playback), so parallelism stays modest: browser loads must not contend
  // with a capture or a transcode that is already running there.
  workers: Number(process.env.PW_WORKERS ?? 2),
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report/remote' }],
    // `scripts/full-live-nightly.sh` asks for a JSON report so it can list every
    // skipped test with its skip reason on the scheduled full run.
    ...(process.env.THEDOREY_JSON_REPORT
      ? [['json', { outputFile: process.env.THEDOREY_JSON_REPORT }] as const]
      : []),
  ],
  timeout: testTimeoutMs,
  expect: { timeout: expectTimeoutMs },
  metadata: { target: baseURL, suite: 'remote live-app' },
  use: {
    baseURL,
    // The DEPLOY gate drives this file, so it is the one that must survive a box
    // whose renderer produces no animation frames (every `locator.click()` then
    // times out on its stability check and a green build reads as a regression).
    // `run_parity` sets THEDOREY_E2E_HEADED=1 with `xvfb-run` when
    // `frontend/scripts/browser-frame-check.mjs` answers zero frames.
    headless: process.env.THEDOREY_E2E_HEADED !== '1',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: process.env.PW_VIDEO ?? 'on',
  },
  projects: [
    ...engines.map((engine) => ({
      ...engine,
      // Both lineup specs are a suite of their own (see below and
      // playwright.lineup.config.ts): they open live channels, and this run
      // shares the box with a dozen other workers — a held station measured
      // 5 s of clock drift here while it holds to nothing alone.
      testIgnore: ['**/lineup-playback.spec.ts', '**/lineup-pause-hold.spec.ts'],
    })),
    ...(includeLineup
      ? [
          {
            name: 'lineup',
            testMatch: ['**/lineup-playback.spec.ts', '**/lineup-pause-hold.spec.ts'],
            fullyParallel: false,
            // It raises its own timeout once it knows how many stations it
            // plays; the outer bound only stops a wedged box hanging the run.
            timeout: 15 * 60_000,
            use: {
              ...devices['Desktop Chrome'],
              actionTimeout: 20_000,
              navigationTimeout: 45_000,
              // A recording started by the app calls play() with no gesture.
              launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] },
              trace: 'off',
              screenshot: 'off',
              video: 'off',
            },
          },
        ]
      : []),
  ],
});
