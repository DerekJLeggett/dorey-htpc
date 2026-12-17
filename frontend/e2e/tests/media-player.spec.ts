import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';
import { seedLocalMedia } from '../fixtures/local-media';
import { seedOpfsFiles } from '../fixtures/opfs-recordings';
import { mockFeedXml } from '../fixtures/feed-xml';

/**
 * Unified media player dashboard (/media) — embeds four local-first sections:
 *
 *   - TV Recordings (app-recordings-list): OPFS `iptv-recordings/` files
 *   - Radio Recordings (app-radio-recordings): IndexedDB `radio-recordings`
 *   - Podcasts (app-podcast-subscribed-list): IndexedDB `podcast-subscriptions`
 *   - Articles (app-subscriptions): IndexedDB `feed-subscriptions` + RSS XML
 *
 * The jar-era /iptv/recordings/history and /feed-subscriptions/my endpoints
 * were retired; data comes from the browser stores, not HTTP mocks.
 */

/** Radio recordings are local-first: IndexedDB rows rendered as track cards. */
const RADIO_RECORDINGS = [
  {
    id: 't-1',
    stationUuid: 'uuid-neon',
    stationName: 'Neon Sunrise',
    streamUrl: 'https://example-cdn.test/stream',
    fileName: 'neon-sunrise.webm',
    mimeType: 'audio/webm',
    durationSeconds: 234,
    sizeBytes: 987_654,
    createdAt: '2026-09-02T10:00:00.000Z',
  },
];

/** Subscribed podcasts are local-first: IndexedDB rows rendered as cards. */
const PODCAST_SUBSCRIPTIONS = [
  {
    id: 1,
    feedUrl: 'https://feeds.example.test/tech.xml',
    title: 'Tech Weekly',
    author: 'Ada Engineer',
    subscribedAt: '2026-09-01T09:00:00.000Z',
  },
];

/** RSS feed subscriptions are local-first too (IndexedDB), read via XML fetch. */
const FEED_SUBSCRIPTIONS = [
  {
    feedUrl: 'https://feeds.example.test/tech.xml',
    title: 'Tech Daily',
    description: 'Latest tech.',
    subscribedAt: '2026-09-01T09:00:00.000Z',
  },
];

test.describe('Unified media player dashboard', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await mockFeedXml(page);
    // Episodes fetch keyed by feed URL (public API), as in podcast-subscribed.spec.ts.
    await page.context().route('**/podcast-rss-proxy/episodes**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: '[]',
      }),
    );
    await seedLocalMedia(page, {
      'radio-recordings': RADIO_RECORDINGS,
      'podcast-subscriptions': PODCAST_SUBSCRIPTIONS,
      'feed-subscriptions': FEED_SUBSCRIPTIONS,
    });
  });

  test('renders all four media sections on the /media route', async ({ page }) => {
    await page.goto('/media');

    await expect(page.getByRole('heading', { name: 'Unified Media Player' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'TV Recordings' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Radio Recordings' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Podcasts' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Articles' })).toBeVisible();
  });

  test('loads data from the recordings and radio libraries inline', async ({ page }) => {
    // TV recordings come from OPFS; seed before opening the page so the
    // component's initial refresh() observes the files.
    await seedOpfsFiles(page, ['Morning News__News Channel_20260901_1200.mp4']);
    await page.goto('/media');

    // TV recordings section uses the compact variant: the embedded local-
    // recordings panel lists the OPFS capture (the full show grid lives on
    // /iptv/recordings only, so the same data isn't listed twice here).
    const morningNews = page.locator('.lir-list .lir-title').filter({ hasText: 'Morning News' });
    await expect(morningNews).toBeVisible();
    // The page-level grid must NOT render on /media (compact variant).
    await expect(page.locator('.show-tile')).toHaveCount(0);

    // Radio library section lists recorded tracks (title = station name;
    // the artist column repeats it, so scope to the title element).
    const trackList = page.locator('.rr-track-list');
    await expect(trackList.locator('.rr-track-title strong', { hasText: 'Neon Sunrise' })).toBeVisible();

    // Subscribed podcasts section lists subscriptions.
    await expect(page.getByText('Tech Weekly')).toBeVisible();
  });

  test('shows feed subscriptions in the articles reader', async ({ page }) => {
    // The embedded RSS reader hides its sidebar below 1100px, mirroring subscriptions.spec.ts.
    test.skip((page.viewportSize()?.width ?? 0) <= 1100, 'RSS reader sidebar needs a wide viewport');
    await page.goto('/media');

    const sidebar = page.locator('.feeds-nav');
    await expect(sidebar.getByRole('button', { name: /Tech Daily/ })).toBeVisible();
    await sidebar.getByRole('button', { name: /Tech Daily/ }).click();
    // The embedded reader renders its own channel header (h2.channel-name);
    // assert the feed loaded through it, scoped to the embedded reader so the
    // sidebar row button doesn't collide.
    await expect(
      page.locator('.rss-reader .channel-name', { hasText: 'Tech Daily' })
    ).toBeVisible();
  });
});
