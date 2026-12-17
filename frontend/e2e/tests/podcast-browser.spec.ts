import { test, expect } from '../fixtures/test';
import { mockApiDefaults, mockJson, watchRequest, PUBLIC_API } from '../fixtures/mock-api';

const FAKE_PODCAST = {
  id: 42,
  url: 'https://example-feed.test/feed.xml',
  link: 'https://example-feed.test',
  title: 'Test Podcast',
  episodeCount: 3,
  popularityScore: 10,
};

const FAKE_EPISODE_AUDIO_URL = 'https://example-cdn.test/episode-1.mp3';
const FAKE_FEED_URL = 'https://example-feed.test/feed.xml';

/** RSS shape the client-side episode parser (parsePodcastEpisodes) reads. */
function feedXml(items: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Test Podcast</title>${items}</channel></rss>`;
}

const AUDIO_FEED_XML = feedXml(`
  <item>
    <title>Episode 1</title>
    <link>${FAKE_EPISODE_AUDIO_URL}</link>
    <enclosure url="${FAKE_EPISODE_AUDIO_URL}" type="audio/mpeg" length="0"/>
  </item>`);

/**
 * Play-latest is fully in-app (no popup tabs): the button fetches the
 * podcast's feed and parses episodes client-side (the bundled catalog carries
 * no episode rows), then feeds the latest one to the in-app player, which
 * streams the media straight from the episode's own origin. The retired
 * /api/audio-proxy and jar-era /podcasts/audio paths are gone — the raw CDN
 * URL is the only thing requested.
 */
test.describe('Podcast browser play-latest routing', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await mockJson(page, `${PUBLIC_API}/podcasts/top**`, {
      content: [FAKE_PODCAST], currentPage: 0, totalItems: 1, totalPages: 1, size: 12, hasNext: false, hasPrevious: false,
    });
    await page.context().route(FAKE_FEED_URL, (route) =>
      void route.fulfill({
        status: 200,
        contentType: 'application/rss+xml',
        headers: { 'access-control-allow-origin': '*' },
        body: AUDIO_FEED_XML,
      }),
    );
  });

  test('subscriptions-first: the subscribed dashboard is the default view', async ({ page }) => {
    await page.goto('/podcasts');
    // Default view embeds the subscription dashboard; the catalog is hidden.
    await expect(page.locator('app-podcast-subscribed-list')).toBeVisible();
    await expect(page.locator('.pb-hero')).toHaveCount(0);
    await expect(page.locator('.pb-pagemode', { hasText: 'My Subscriptions' })).toHaveClass(/active/);
  });

  test('play latest streams the latest episode in-app from the episode origin', async ({ page }) => {
    const audioLoad = watchRequest(page, FAKE_EPISODE_AUDIO_URL);
    await page.context().route(FAKE_EPISODE_AUDIO_URL, (route) =>
      route.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' })
    );

    await page.goto('/podcasts');
    // Subscriptions-first: the discovery catalog lives behind Browse.
    await page.getByRole('button', { name: /Browse & Subscribe/i }).click();
    await page.getByRole('button', { name: /Play Latest/i }).first().click();

    await expect.poll(() => audioLoad.made(), { timeout: 10_000 }).toBe(true);

    // In-app playback: no popup/tab navigation, URL stays on /podcasts.
    let popupOpened = false;
    page.on('popup', () => { popupOpened = true; });
    await page.waitForTimeout(500);
    expect(popupOpened).toBe(false);
    await expect(page).toHaveURL(/\/podcasts/);
  });

  test('play latest renders the video picture for a video episode', async ({ page }) => {
    const videoFeedUrl = 'https://example-feed.test/video.xml';
    const videoPodcast = {
      ...FAKE_PODCAST,
      id: 43,
      url: videoFeedUrl,
      title: 'Video Podcast',
    };
    await mockJson(page, `${PUBLIC_API}/podcasts/top**`, {
      content: [videoPodcast], currentPage: 0, totalItems: 1, totalPages: 1, size: 12, hasNext: false, hasPrevious: false,
    });
    await page.context().route(videoFeedUrl, (route) =>
      void route.fulfill({
        status: 200,
        contentType: 'application/rss+xml',
        headers: { 'access-control-allow-origin': '*' },
        body: `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
  <title>Video Podcast</title>
  <item>
    <title>Video Episode</title>
    <link>https://example-cdn.test/watch/episode-1</link>
    <enclosure url="https://example-cdn.test/episode-1.mp4" type="video/mp4" length="0"/>
  </item>
</channel></rss>`,
      }),
    );
    await page.context().route('https://example-cdn.test/episode-1.mp4', (route) =>
      route.fulfill({ status: 200, contentType: 'video/mp4', body: '' }),
    );

    await page.goto('/podcasts');
    await page.getByRole('button', { name: /Browse & Subscribe/i }).click();
    await page.getByRole('button', { name: /Play Latest/i }).first().click();

    await expect(page.locator('.pnp-shell--video')).toBeVisible();
    await expect(page.locator('.pnp-video video')).toHaveAttribute('src', 'https://example-cdn.test/episode-1.mp4');
    await expect(page.locator('.pnp-icon')).toHaveText('📹');
  });

  test('shows an error toast when the podcast has no playable episode', async ({ page }) => {
    await page.context().route(FAKE_FEED_URL, (route) =>
      void route.fulfill({
        status: 200,
        contentType: 'application/rss+xml',
        headers: { 'access-control-allow-origin': '*' },
        body: feedXml(''),
      }),
    );

    await page.goto('/podcasts');
    await page.getByRole('button', { name: /Browse & Subscribe/i }).click();
    await page.getByRole('button', { name: /Play Latest/i }).first().click();

    await expect(page.locator('.pb-toast')).toHaveText('No playable episode found for this podcast.');
  });
});
