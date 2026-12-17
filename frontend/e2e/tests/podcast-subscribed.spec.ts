import { test, expect } from '../fixtures/test';
import { mockApiDefaults, watchRequest } from '../fixtures/mock-api';
import { seedLocalMedia } from '../fixtures/local-media';

/**
 * Subscribed-podcasts dashboard.
 *
 * Architecture note: subscription rows live in IndexedDB (`thedorey-local-media`,
 * store `podcast-subscriptions`). Episodes are fetched by PodcastService
 * directly from each subscription's feed URL and parsed client-side (the
 * /api/podcast-rss-proxy/episodes endpoint was retired with the jar). The
 * mini-player's <audio> element streams the enclosure URL from the episode's
 * own origin — podcast CDNs send permissive CORS — so the retired
 * /api/audio-proxy and jar-era /podcasts/audio proxy paths never appear.
 */

const SUBS = [
  {
    id: 101,
    feedUrl: 'https://feeds.example.test/tech.xml',
    title: 'Tech Weekly',
    author: 'Ada Engineer',
    image: 'https://img.example.test/tech.png',
    description: 'The latest in software and hardware.',
    subscribedAt: '2026-08-01T00:00:00.000Z',
  },
  {
    id: 102,
    feedUrl: 'https://feeds.example.test/cooking.xml',
    title: 'Cooking Show',
    author: 'Chef Sam',
    image: 'https://img.example.test/cooking.png',
    description: 'Recipes from around the world.',
    subscribedAt: '2026-08-02T00:00:00.000Z',
  },
];

const EPISODES: Record<string, Array<{ title: string; link: string; audioUrl?: string; pubDate?: string }>> = {
  'https://feeds.example.test/tech.xml': [
    { title: 'Episode Alpha', link: 'https://feeds.example.test/tech/alpha', audioUrl: 'https://audio-cdn.test/alpha.mp3', pubDate: '2026-08-30T08:00:00Z' },
    { title: 'Episode Beta', link: 'https://feeds.example.test/tech/beta', audioUrl: 'https://audio-cdn.test/beta.mp3', pubDate: '2026-08-23T08:00:00Z' },
  ],
  'https://feeds.example.test/cooking.xml': [
    { title: 'Episode One', link: 'https://feeds.example.test/cooking/one', audioUrl: 'https://audio-cdn.test/one.mp3', pubDate: '2026-08-28T08:00:00Z' },
  ],
};

/** Build a minimal RSS 2.0 doc with enclosures — the shape PodcastService's
 *  client-side episode parser (parsePodcastEpisodes) expects. */
function rssXml(
  channelTitle: string,
  items: Array<{ title: string; link: string; audioUrl?: string; pubDate?: string }>,
): string {
  const itemsXml = items.map((it) => `
  <item>
    <title>${it.title}</title>
    <link>${it.link}</link>
    ${it.audioUrl ? `<enclosure url="${it.audioUrl}" type="audio/mpeg" length="0"/>` : ''}
    ${it.pubDate ? `<pubDate>${it.pubDate}</pubDate>` : ''}
  </item>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>${channelTitle}</title>${itemsXml}
</channel></rss>`;
}

test.describe('Subscribed podcasts dashboard', () => {
  // Audio mini-player flows are timing-sensitive; keep extra retries.
  test.describe.configure({ retries: 3 });

  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    // Subscription rows come from IndexedDB, not HTTP.
    await seedLocalMedia(page, { 'podcast-subscriptions': SUBS });
    // Episodes come from the feeds themselves: PodcastService fetches each
    // subscription's feed URL directly and parses the XML client-side (the
    // /api/podcast-rss-proxy/episodes endpoint was retired with the jar).
    await page.context().route(/feeds\.example\.test\/(tech|cooking)\.xml/, (route) => {
      const url = route.request().url();
      const feedUrl = Object.keys(EPISODES).find((f) => url.startsWith(f)) ?? '';
      void route.fulfill({
        status: 200,
        contentType: 'application/rss+xml',
        headers: { 'access-control-allow-origin': '*' },
        body: rssXml(feedUrl.endsWith('tech.xml') ? 'Tech Weekly' : 'Cooking Show', EPISODES[feedUrl] ?? []),
      });
    });
  });

  test('lists subscriptions with stats and recent episodes', async ({ page }) => {
    await page.goto('/podcasts/subscribed');

    await expect(page.getByRole('heading', { name: 'Your Subscribed Shows' })).toBeVisible();
    await expect(page.locator('.stat-card').filter({ hasText: 'Subscriptions' }).getByText('2')).toBeVisible();
    // Episode stat reflects episodeCount of the subscription rows (0), not
    // the fetched recent episodes; see totalEpisodeCount in the component.
    await expect(page.locator('.stat-card').filter({ hasText: 'Episodes' }).getByText('0')).toBeVisible();

    await expect(page.getByText('Tech Weekly')).toBeVisible();
    await expect(page.getByText('Cooking Show')).toBeVisible();

    // IndexedDB orders rows by primary key (feedUrl), so Cooking Show sorts
    // first and is the default-expanded card.
    await expect(page.getByText('Episode One')).toBeVisible();
    const techCard = page.locator('.podcast-card').filter({ hasText: 'Tech Weekly' });
    await techCard.getByRole('button', { name: 'Expand episodes' }).click();
    await expect(page.getByText('Episode Alpha')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Episode Alpha' })).toHaveAttribute('href', 'https://feeds.example.test/tech/alpha');
  });

  test('expands and collapses episodes per podcast', async ({ page }) => {
    await page.goto('/podcasts/subscribed');

    // Tech Weekly sorts second in IndexedDB key order, so it starts collapsed.
    const techCard = page.locator('.podcast-card').filter({ hasText: 'Tech Weekly' });
    await techCard.getByRole('button', { name: 'Expand episodes' }).click();

    await expect(techCard.getByText('Episode Alpha')).toBeVisible();

    await techCard.getByRole('button', { name: 'Collapse episodes' }).click();
    await expect(techCard.getByText('Episode Alpha')).toHaveCount(0);
  });

  test('searches podcasts and episodes', async ({ page }) => {
    await page.goto('/podcasts/subscribed');

    await page.getByPlaceholder('Find a show, creator, or episode').fill('Cooking');

    await expect(page.locator('.podcast-card')).toHaveCount(1);
    await expect(page.getByText('Cooking Show')).toBeVisible();
    await expect(page.getByText('Tech Weekly')).toHaveCount(0);

    // Searching an episode title matches its podcast.
    await page.getByPlaceholder('Find a show, creator, or episode').fill('Episode Alpha');
    await expect(page.locator('.podcast-card')).toHaveCount(1);
    await expect(page.getByText('Tech Weekly')).toBeVisible();

    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(page.locator('.podcast-card')).toHaveCount(2);
  });

  test('play latest opens the mini player for the selected episode', async ({ page }) => {
    await page.goto('/podcasts/subscribed');

    await page.locator('.podcast-card').filter({ hasText: 'Tech Weekly' }).getByRole('button', { name: 'Play latest' }).click();

    await expect(page.locator('.mini-player')).toBeVisible();
    await expect(page.locator('.mini-player__label')).toHaveText('Now playing');
    await expect(page.locator('.mini-player__info strong')).toHaveText('Episode Alpha');
  });

  test('episode audio streams from the episode origin, not a retired proxy', async ({ page }) => {
    // Regression guard: the mini player streams the enclosure URL from the
    // episode's own origin (podcast CDNs send permissive CORS). The retired
    // /api/audio-proxy and jar-era /podcasts/audio proxy paths must never
    // appear in the audio src again.
    await page.context().route('https://audio-cdn.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' }),
    );
    const audioRequest = watchRequest(page, 'https://audio-cdn.test/alpha.mp3');

    await page.goto('/podcasts/subscribed');
    await page.locator('.podcast-card').filter({ hasText: 'Tech Weekly' }).getByRole('button', { name: 'Play latest' }).click();

    await expect(page.locator('.mini-player')).toBeVisible();
    await expect.poll(() => audioRequest.made()).toBe(true);

    const src = await page.locator('.mini-player__audio').getAttribute('src');
    expect(src).toBe('https://audio-cdn.test/alpha.mp3');
    expect(src).not.toContain('audio-proxy');
    expect(src).not.toContain('podcasts/audio');
  });

  test('unsubscribe removes the podcast locally', async ({ page }) => {
    await page.goto('/podcasts/subscribed');

    await page.locator('.podcast-card').filter({ hasText: 'Cooking Show' }).getByRole('button', { name: 'Unsubscribe' }).click();

    await expect(page.getByText('Cooking Show')).toHaveCount(0);
    await expect(page.locator('.stat-card').filter({ hasText: 'Subscriptions' }).getByText('1')).toBeVisible();
  });
});

test.describe('Video podcast mini player', () => {
  const VIDEO_SUB = [
    {
      id: 103,
      feedUrl: 'https://feeds.example.test/videocast.xml',
      title: 'Video Cast',
      author: 'Video Host',
      image: 'https://img.example.test/video.png',
      description: 'A show published as video.',
      subscribedAt: '2026-08-03T00:00:00.000Z',
    },
  ];

  const VIDEO_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
  <title>Video Cast</title>
  <item>
    <title>Video Episode</title>
    <link>https://feeds.example.test/videocast/ep1</link>
    <enclosure url="https://media-cdn.test/video-ep1.mp4" type="video/mp4" length="0"/>
    <pubDate>2026-08-31T08:00:00Z</pubDate>
  </item>
</channel></rss>`;

  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await seedLocalMedia(page, { 'podcast-subscriptions': VIDEO_SUB });
    await page.context().route('https://feeds.example.test/videocast.xml', (route) =>
      void route.fulfill({
        status: 200,
        contentType: 'application/rss+xml',
        headers: { 'access-control-allow-origin': '*' },
        body: VIDEO_FEED,
      }),
    );
    await page.context().route('https://media-cdn.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'video/mp4', body: '' }),
    );
  });

  test('plays a video episode in the mini player instead of the audio element', async ({ page }) => {
    await page.goto('/podcasts/subscribed');

    await page.locator('.podcast-card').filter({ hasText: 'Video Cast' }).getByRole('button', { name: 'Play latest' }).click();

    await expect(page.locator('.mini-player')).toBeVisible();
    await expect(page.locator('.mini-player__video')).toBeVisible();
    await expect(page.locator('.mini-player__audio')).toHaveCount(0);
    await expect(page.locator('.mini-player__video')).toHaveAttribute('src', 'https://media-cdn.test/video-ep1.mp4');
  });
});
