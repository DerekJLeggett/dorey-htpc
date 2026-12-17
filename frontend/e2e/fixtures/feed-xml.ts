import type { Page } from '@playwright/test';

/**
 * RSS XML fixtures for BrowserFeedContentService, which fetches subscribed
 * feeds directly from the feed's own origin (browser fetch in the web app,
 * CORS-free via the Rust http plugin in the desktop shell) — no server
 * proxy. The retired /api/rss-proxy path is mocked here as well so the
 * specs stay independent of any fallback strategy.
 */

export const TECH_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Tech Daily</title>
  <description>Latest technology news.</description>
  <item>
    <title>New Chip Released</title>
    <link>https://feeds.example.test/tech/chip</link>
    <description>A faster processor is now shipping.</description>
    <pubDate>Mon, 21 Sep 2026 08:00:00 GMT</pubDate>
    <author>Ada Engineer</author>
    <category>Hardware</category>
  </item>
  <item>
    <title>Rust in Production</title>
    <link>https://feeds.example.test/tech/rust</link>
    <description>Teams share their experiences.</description>
    <pubDate>Sun, 20 Sep 2026 08:00:00 GMT</pubDate>
    <author>Ada Engineer</author>
  </item>
</channel></rss>`;

export const FOOD_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Food Blog</title>
  <description>Cooking and restaurants.</description>
</channel></rss>`;

const FEED_XMLS: Record<string, string> = {
  'https://feeds.example.test/tech.xml': TECH_XML,
  'https://feeds.example.test/food.xml': FOOD_XML,
};

/** Mock both fetch strategies BrowserFeedContentService tries, in order. */
export async function mockFeedXml(page: Page): Promise<void> {
  // 1. Direct fetch (works when the feed host sends permissive CORS headers).
  await page.context().route(/feeds\.example\.test\/(tech|food)\.xml/, (route) => {
    const url = route.request().url();
    const key = Object.keys(FEED_XMLS).find((feed) => url.endsWith(feed.split('/').pop() ?? '')) ?? '';
    void route.fulfill({
      status: 200,
      contentType: 'application/rss+xml',
      headers: { 'access-control-allow-origin': '*' },
      body: FEED_XMLS[key] ?? '',
    });
  });
  // 2. Public-API RSS proxy fallback: /api/rss-proxy?url=<feedUrl>.
  await page.context().route('**/rss-proxy**', (route) => {
    const feedUrl = new URL(route.request().url()).searchParams.get('url') ?? '';
    const xml = FEED_XMLS[feedUrl];
    void route.fulfill({
      status: xml ? 200 : 502,
      contentType: xml ? 'application/rss+xml' : 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: xml ?? '{}',
    });
  });
}
