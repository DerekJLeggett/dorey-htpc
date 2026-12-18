import { test, expect } from '../fixtures/test';
import type { Page } from '@playwright/test';
import { mockApiDefaults } from '../fixtures/mock-api';

const FAKE_STATION = {
  stationUuid: 'test-station-uuid',
  name: 'Test Radio Station',
  url: 'https://example-cdn.test/stream.mp3',
  homepage: 'https://example.test',
  favicon: '',
  country: 'Testland',
  language: 'english',
  tags: 'test',
  codec: 'MP3',
  bitrate: 128,
  votes: 10,
};

/** Raw Radio-Browser directory row (the app queries the directory directly). */
const FAKE_DIRECTORY_ROW = {
  stationuuid: FAKE_STATION.stationUuid,
  name: FAKE_STATION.name,
  url: FAKE_STATION.url,
  url_resolved: FAKE_STATION.url,
  homepage: FAKE_STATION.homepage,
  favicon: FAKE_STATION.favicon,
  country: FAKE_STATION.country,
  language: FAKE_STATION.language,
  tags: FAKE_STATION.tags,
  codec: FAKE_STATION.codec,
  bitrate: FAKE_STATION.bitrate,
  votes: FAKE_STATION.votes,
  lastcheckok: 1,
};

test.describe('Radio browser playback routing', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await page.context().route('https://de1.api.radio-browser.info/json/**', (route) => {
      if (route.request().url().includes('/json/tags')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FAKE_DIRECTORY_ROW]) });
    });
  });

  /**
   * Play the first station of the browse tab. The page opens in My Lineup,
   * which lists starred stations only — a fresh context has none, so the test
   * must switch to 🌐 Internet first.
   */
  async function playFirstStation(page: Page): Promise<void> {
    await page.locator('.rb-mode-btn').filter({ hasText: 'Browse & Subscribe' }).click();
    await page.locator('.rb-btn-play').first().click();
  }

  test('play streams the station URL in the in-app player', async ({ page }) => {
    // Playback is unconditional now: the <audio> element streams the station
    // URL directly (no thedoreyclient reachability gate, no jar /radio/play).
    await page.context().route(FAKE_STATION.url, (route) =>
      route.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' }),
    );

    await page.goto('/radio');
    await playFirstStation(page);

    const nowPlaying = page.locator('.rb-now-playing');
    await expect(nowPlaying).toBeVisible();
    // The name line specifically: the station name also appears in the bar's
    // homepage link, so a bare getByText matches two elements (strict mode).
    await expect(nowPlaying.locator('.rb-np-name')).toHaveText('Test Radio Station');

    // The playback element lives in the page template (hidden), NOT projected
    // into the bar: the node is swapped for every MediaSource attach, and a
    // node created inside a nested @if never reaches the bar's slot. It is the
    // only element carrying a src (the tuner cards' elements stay src-less).
    const src = await page.locator('audio[src]').first().getAttribute('src');
    expect(src).toBe(FAKE_STATION.url);
  });

  test('play does not call the retired jar radio-play endpoint', async ({ page }) => {
    // Regression guard: the old flow POSTed to {PRIVATE_API}/radio/play via
    // the jar. That endpoint is gone from the client code.
    const jarPlayCall = { made: false };
    page.on('request', (req) => {
      if (req.url().includes('/client-api/radio/play') || req.url().includes(':8080/api/radio/play')) {
        jarPlayCall.made = true;
      }
    });
    await page.context().route(FAKE_STATION.url, (route) =>
      route.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' }),
    );

    await page.goto('/radio');
    await playFirstStation(page);

    await expect(page.locator('.rb-now-playing')).toBeVisible();
    expect(jarPlayCall.made).toBe(false);
  });

  test('stop hides the now-playing panel', async ({ page }) => {
    await page.context().route(FAKE_STATION.url, (route) =>
      route.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' }),
    );

    await page.goto('/radio');
    await playFirstStation(page);
    await expect(page.locator('.rb-now-playing')).toBeVisible();

    await page.locator('.rb-now-playing').getByRole('button', { name: 'Stop' }).click();
    await expect(page.locator('.rb-now-playing')).toHaveCount(0);
  });
});
