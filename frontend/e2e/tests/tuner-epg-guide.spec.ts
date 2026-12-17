import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * On-air guide (PSIP) card in About → TV Tuner Admin — the EPG twin of
 * radio-ota.spec's shell-stub coverage.
 *
 * The webview consumes tuner_epg_fetch (the ~10–25 s mux read) and polls
 * tuner_epg_status for stage progress while the promise is in flight.
 * The stub answers both over the injected __TAURI_INTERNALS__ bridge:
 * the fetch resolves a small fixed PsipGuide after 600 ms so the busy,
 * progress and result states are all observable, and every status poll's
 * stage is recorded in __shellStub.stages.
 *
 * Pinned behaviors:
 *   1. Fetch → tuner_epg_fetch carries the entered RF channel, status
 *      polls run, and the guide renders now/next per virtual channel.
 *   2. Expanding a channel lists the full schedule (length, rating,
 *      title + description rows).
 *   3. A plain browser (no shell stub) hides the card entirely — the
 *      whole tuner tab degrades to "Desktop app required".
 */

/** Fixed mux guide (camelCase — mirrors serde's rename_all on PsipGuide). */
const GUIDE = {
  rf: 31,
  stationGpsSeconds: 1234567890,
  stationClockAgeDays: -7314,
  channels: [
    {
      vchannel: '33.1',
      shortName: 'KTVW-DT',
      sourceId: 6,
      programNumber: 3,
      events: [
        {
          eventId: 1,
          startOffsetSeconds: -1200,
          durationSeconds: 3600,
          title: 'Better Tomorrows',
          description: 'Drama series.',
          rating: 'TV-PG',
        },
        {
          eventId: 2,
          startOffsetSeconds: 2400,
          durationSeconds: 1800,
          title: 'Knives Out',
          description: null,
          rating: 'TV-14',
        },
      ],
    },
    {
      vchannel: '33.2',
      shortName: 'HSN',
      sourceId: 3,
      programNumber: 4,
      events: [
        {
          eventId: 3,
          startOffsetSeconds: 300,
          durationSeconds: 1800,
          title: 'Holiday trim',
          description: null,
          rating: null,
        },
      ],
    },
  ],
};

const STAGES = ['tuning', 'tables', 'eit', 'ett', 'done'];

const INIT_SHELL_STUB = `
  (() => {
    const calls = [];
    const stages = [];
    let stageIdx = 0;
    const invoke = (cmd, args = {}) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'tuner_epg_fetch':
          // Real reads hold the mux for ~10–25 s; a short delay keeps the
          // busy/progress window observable without slowing the suite.
          return new Promise((resolve) =>
            setTimeout(() => resolve(${JSON.stringify(GUIDE)}), 600),
          );
        case 'tuner_epg_status': {
          const stage = STAGES_PLACEHOLDER[Math.min(stageIdx, STAGES_PLACEHOLDER.length - 1)];
          stageIdx += 1;
          stages.push(stage);
          return Promise.resolve({ stage, done: 0, total: 0 });
        }
        case 'tuner_list':
          return Promise.resolve({ tuners: [], scanFiles: [], defaultScanFile: '' });
        case 'station_mappings_list':
        case 'tuner_channels_list':
          return Promise.resolve([]);
        case 'media_health':
          return Promise.resolve({ sessions: [], dongle: 'present', storeOk: true });
        case 'dvr_status':
          return Promise.resolve({ active: null, nextStartMs: null, ffmpeg: null });
        default:
          return Promise.resolve(null);
      }
    };
    const w = window;
    w.__TAURI_INTERNALS__ = { invoke, transformCallback: (cb) => cb };
    w.__TAURI_PLATFORM__ = w.__TAURI_PLATFORM__ ?? { type: 'linux' };
    w.__shellStub = { calls, stages };
  })();
`.replace(/STAGES_PLACEHOLDER/g, JSON.stringify(STAGES));

interface ShellStub {
  calls: { cmd: string; args: Record<string, unknown> }[];
  stages: string[];
}

function stub(page: import('@playwright/test').Page): Promise<ShellStub> {
  return page.evaluate(
    () =>
      (window as unknown as { __shellStub?: ShellStub }).__shellStub ?? {
        calls: [],
        stages: [],
      },
  );
}

test.describe('On-air guide (PSIP) card in TV Tuner Admin', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await page.addInitScript(INIT_SHELL_STUB);
  });

  test('fetch shows stage progress and renders now/next per channel', async ({ page }) => {
    await page.goto('/about?tab=tuners');

    const card = page.locator('.about-card', { has: page.getByRole('heading', { name: 'On-air guide (PSIP)' }) });
    await expect(card).toBeVisible();

    await card.getByLabel('RF channel').fill('31');
    await card.getByRole('button', { name: 'Fetch guide' }).click();

    // Busy state + the status poll's progress line while the read runs.
    await expect(card.getByRole('button', { name: 'Reading on-air guide…' })).toBeVisible();
    await expect
      .poll(async () => (await stub(page)).calls.some((c) => c.cmd === 'tuner_epg_status'))
      .toBe(true);

    // The fetch carried the entered RF channel.
    const fetch = (await stub(page)).calls.find((c) => c.cmd === 'tuner_epg_fetch');
    expect(fetch?.args['rf']).toBe(31);

    // Result renders: summary line + now/next pills (dead station clock →
    // relative labels). Event 1 started 20 min ago; event 2 follows.
    await expect(card.getByText('2 channels with schedule data')).toBeVisible();
    await expect(card.getByText('KTVW-DT')).toBeVisible();
    await expect(card.getByText('20 min ago — Better Tomorrows')).toBeVisible();
    await expect(card.getByText('next: Knives Out')).toBeVisible();
    await expect(card.getByText('HSN')).toBeVisible();
  });

  test('expanding a channel lists the full schedule with ratings', async ({ page }) => {
    await page.goto('/about?tab=tuners');
    const card = page.locator('.about-card', { has: page.getByRole('heading', { name: 'On-air guide (PSIP)' }) });
    await expect(card).toBeVisible();

    await card.getByLabel('RF channel').fill('31');
    await card.getByRole('button', { name: 'Fetch guide' }).click();
    await expect(card.getByText('20 min ago — Better Tomorrows')).toBeVisible();

    // Expand 33.1's full schedule.
    await card.getByRole('button', { name: 'All' }).first().click();
    await expect(card.getByText('TV-PG')).toBeVisible();
    await expect(card.getByText('60 min')).toBeVisible();
    await expect(card.getByText('Drama series.')).toBeVisible();

    // Collapse again.
    await card.getByRole('button', { name: 'Hide' }).first().click();
    await expect(card.getByText('Drama series.')).toHaveCount(0);
  });

});

test.describe('On-air guide card outside the desktop shell', () => {
  test.beforeEach(async ({ page }) => {
    // Own describe on purpose: the shared beforeEach above injects the
    // shell stub into EVERY test, which would turn this into a shell test.
    await mockApiDefaults(page);
  });

  test('plain browser hides the card (desktop shell required)', async ({ page }) => {
    // No init script: no __TAURI_INTERNALS__ → not a desktop shell.
    await page.goto('/about?tab=tuners');
    await expect(page.getByRole('heading', { name: 'On-air guide (PSIP)' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Desktop app required' })).toBeVisible();
  });
});
