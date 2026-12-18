import { test, expect } from '../fixtures/test';
import { mockApiDefaults, watchRequest } from '../fixtures/mock-api';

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

const CATALOG_ROW = {
  id: FAKE_PODCAST.id,
  kind: 'podcast',
  feedUrl: FAKE_FEED_URL,
  siteUrl: FAKE_PODCAST.link,
  feedTitle: FAKE_PODCAST.title,
  feedDescription: 'A test podcast',
  fetchStatus: 'ok',
  popularity: FAKE_PODCAST.popularityScore,
  feedItemCount: FAKE_PODCAST.episodeCount,
  itunesAuthor: 'Test Author',
  feedLanguage: 'en',
};

/**
 * The discovery catalog ships in the shell now (`rss_catalog_feeds`), and the
 * feed fetch rides the shell's HTTP plugin. Stub both so a plain browser test
 * can still browse and play.
 */
const INIT_PODCAST_SHELL_STUB = `
  (() => {
    const w = window;
    w.__podcastCatalogRows = w.__podcastCatalogRows || ${JSON.stringify([CATALOG_ROW])};
    w.__feedXml = w.__feedXml || ${JSON.stringify(AUDIO_FEED_XML)};
    const pending = new Map();
    const bodyReads = new Map();
    let rid = 1;
    const invoke = (cmd, args = {}) => {
      switch (cmd) {
        case 'rss_catalog_feeds':
          return Promise.resolve(w.__podcastCatalogRows);
        case 'rss_catalog_categories':
          return Promise.resolve([]);
        case 'plugin:http|fetch': {
          const id = rid++;
          pending.set(id, { url: String((args.clientConfig || {}).url || '') });
          return Promise.resolve(id);
        }
        case 'plugin:http|fetch_send': {
          const rec = pending.get(args.rid) || { url: '' };
          const bodyRid = rid++;
          pending.set(bodyRid, rec);
          return Promise.resolve({
            status: 200,
            statusText: 'OK',
            url: rec.url,
            headers: [['content-type', 'application/rss+xml']],
            rid: bodyRid,
          });
        }
        case 'plugin:http|fetch_read_body': {
          const reads = (bodyReads.get(args.rid) ?? 0) + 1;
          bodyReads.set(args.rid, reads);
          if (reads === 1) {
            const bytes = new TextEncoder().encode(w.__feedXml);
            const out = new Uint8Array(bytes.length + 1);
            out.set(bytes, 0);
            out[bytes.length] = 0;
            return Promise.resolve(out);
          }
          return Promise.resolve(new Uint8Array([1]));
        }
        case 'plugin:http|fetch_cancel':
        case 'plugin:http|fetch_cancel_body':
          return Promise.resolve();
        default:
          return Promise.resolve(null);
      }
    };
    w.__TAURI_INTERNALS__ = { invoke, transformCallback: (cb) => cb };
  })();
`;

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
    await page.addInitScript(INIT_PODCAST_SHELL_STUB);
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
    const videoXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
  <title>Video Podcast</title>
  <item>
    <title>Video Episode</title>
    <link>https://example-cdn.test/watch/episode-1</link>
    <enclosure url="https://example-cdn.test/episode-1.mp4" type="video/mp4" length="0"/>
  </item>
</channel></rss>`;
    await page.addInitScript(({ rows, xml }) => {
      (window as unknown as { __podcastCatalogRows?: unknown }).__podcastCatalogRows = rows;
      (window as unknown as { __feedXml?: string }).__feedXml = xml;
    }, {
      rows: [{
        ...CATALOG_ROW,
        id: videoPodcast.id,
        feedUrl: videoFeedUrl,
        feedTitle: videoPodcast.title,
        medium: 'video',
      }],
      xml: videoXml,
    });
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
    await page.addInitScript((xml) => {
      (window as unknown as { __feedXml?: string }).__feedXml = xml;
    }, feedXml(''));

    await page.goto('/podcasts');
    await page.getByRole('button', { name: /Browse & Subscribe/i }).click();
    await page.getByRole('button', { name: /Play Latest/i }).first().click();

    await expect(page.locator('.pb-toast')).toHaveText('No playable episode found for this podcast.');
  });
});
