import { test, expect } from '../fixtures/test';
import { mockApiDefaults, watchRequest, PRIVATE_API } from '../fixtures/mock-api';
import { seedIptvFavorites, stubIptvShell } from '../fixtures/iptv-shell';

const FAKE_CHANNEL = {
  stationId: 'test-station-1',
  channelName: 'Test Channel',
  channelNumber: '1.1',
  logoUrl: '',
  streamUrl: 'https://example-cdn.test/stream/playlist.m3u8',
  epg: [],
};

test.describe('IPTV viewer playback routing', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    // The lineup comes from the SHELL now (bundled catalog + locally stored
    // guide); the public timeline endpoint is retired, and a browser has no
    // catalog at all, so these rows can only be served by an IPC stub.
    await stubIptvShell(page, [FAKE_CHANNEL]);
    // The viewer's default channel mode is 'lineup', which lists favorited
    // stations only — a fresh profile shows an empty grid. Seed the fake
    // channel as a favorite so it renders.
    await seedIptvFavorites(page, ['test-station-1']);
  });

  /** The channel trigger differs per layout: desktop EPG grid uses a clickable
   *  sticky <td> carrying the aria-label; mobile cards use a real button. */
  function channelTrigger(page: import('@playwright/test').Page): import('@playwright/test').Locator {
    const button = page.getByRole('button', { name: `Channel ${FAKE_CHANNEL.channelName}` });
    const cell = page.getByRole('cell', { name: `Channel ${FAKE_CHANNEL.channelName}` });
    return button.or(cell);
  }

  test('clicking a channel plays the stream in-app without backend proxying', async ({ page }) => {
    // Direct http(s) streams always play straight from the CDN in this tab
    // now (thedoreyclient's buffered live/start flow is retired), so the
    // player modal must open and NO backend call may be made.
    const liveStart = watchRequest(page, `${PRIVATE_API}/iptv/recordings/live/start`);

    await page.goto('/iptv');
    await expect(channelTrigger(page).first()).toBeVisible();
    // Click the channel cell near its edge: the centre holds the channel-info
    // button, which opens the encyclopedia card instead of playing.
    const cell = page.getByRole('cell', { name: `Channel ${FAKE_CHANNEL.channelName}` });
    if (await cell.count()) {
      await cell.first().click({ position: { x: 6, y: 6 } });
    } else {
      await channelTrigger(page).first().click();
    }

    // The in-page player opens for the channel's stream.
    await expect(page.locator('.iptv-modal-overlay')).toBeVisible();
    await expect(page).toHaveURL(/\/iptv/);
    await expect.poll(() => liveStart.made()).toBe(false);
  });

  test('when no stream URL is resolvable, clicking a channel never calls the backend and stays in this tab', async ({ page }) => {
    const liveStart = watchRequest(page, `${PRIVATE_API}/iptv/recordings/live/start`);
    // A channel with no usable stream URL surfaces an in-app error instead of
    // reaching out to any backend.
    await stubIptvShell(page, [{ ...FAKE_CHANNEL, streamUrl: '' }]);

    await page.goto('/iptv');

    let popupOpened = false;
    page.on('popup', () => { popupOpened = true; });

    await expect(channelTrigger(page).first()).toBeVisible();
    const cell = page.getByRole('cell', { name: `Channel ${FAKE_CHANNEL.channelName}` });
    if (await cell.count()) {
      await cell.first().click({ position: { x: 6, y: 6 } });
    } else {
      await channelTrigger(page).first().click();
    }
    // Give the reachability check + fallback logic time to run.
    await page.waitForTimeout(500);

    expect(liveStart.made()).toBe(false);
    expect(popupOpened).toBe(false);
    // The click should keep us on the iptv route (no new-tab / navigation fallback).
    await expect(page).toHaveURL(/\/iptv/);
  });
});
