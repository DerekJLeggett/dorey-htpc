import { test, expect } from '../fixtures/test';
import { mockApiDefaults, mockJson, PUBLIC_API } from '../fixtures/mock-api';

const FAKE_FEED = {
  id: 7,
  feedUrl: 'https://example-feed.test/feed.xml',
  feedTitle: 'Test Feed',
  feedDescription: 'A feed used for e2e testing',
  fetchStatus: 'success',
};

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Test Feed</title>
  <item>
    <title>Sample Article</title>
    <link>https://example-feed.test/article-1</link>
    <description>Hello from the sample article.</description>
    <pubDate>Mon, 01 Sep 2026 12:00:00 GMT</pubDate>
  </item>
</channel></rss>`;

test.describe('Feed browser view-articles routing', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await mockJson(page, `${PUBLIC_API}/feeds**`, {
      feeds: [FAKE_FEED], currentPage: 0, totalItems: 1, totalPages: 1,
    });
  });

  test('subscriptions-first: the reader is the default view', async ({ page }) => {
    await page.goto('/feeds');
    // Default view embeds the subscriptions reader; the catalog loads lazily.
    await expect(page.locator('.rss-reader')).toBeVisible();
    await expect(page.locator('.fb-hero')).toHaveCount(0);
    await expect(page.locator('.fb-pagemode', { hasText: 'My Feeds' })).toHaveClass(/active/);
  });

  test('direct fetch with CORS: view renders the parsed articles in a new tab', async ({ page }) => {
    // The app fetches the feed directly from its own origin (feed hosts send
    // permissive CORS; the /api/rss-proxy path was retired) and renders the
    // parsed articles in a new tab.
    await page.context().route(FAKE_FEED.feedUrl, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/xml',
        headers: { 'access-control-allow-origin': '*' },
        body: SAMPLE_RSS,
      }),
    );

    await page.goto('/feeds');
    // Subscriptions-first: the discovery catalog lives behind Browse.
    await page.getByRole('button', { name: /Browse & Subscribe/i }).click();
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('button', { name: /View articles/i }).first().click(),
    ]);
    await popup.waitForLoadState('domcontentloaded');

    await expect(popup.getByRole('link', { name: 'Sample Article' })).toBeVisible();
  });

  test('direct fetch blocked: the new tab navigates to the raw feed URL', async ({ page }) => {
    // Cross-origin fetch fails (no CORS from the feed host): the already
    // opened tab falls back to the raw feed URL — a feed-reader extension
    // formats it; otherwise the browser shows the raw XML. Stub that URL so
    // the outcome is deterministic: abort the in-page fetch request but serve
    // the fallback document navigation, then assert the popup landed on it.
    await page.context().route(FAKE_FEED.feedUrl, (route) => {
      if (route.request().resourceType() === 'fetch' || route.request().resourceType() === 'xhr') {
        return route.abort('connectionrefused');
      }
      return route.fulfill({ status: 200, contentType: 'application/xml', body: SAMPLE_RSS });
    });

    await page.goto('/feeds');
    await page.getByRole('button', { name: /Browse & Subscribe/i }).click();
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('button', { name: /View articles/i }).first().click(),
    ]);
    await popup.waitForLoadState('domcontentloaded');

    await expect(popup).toHaveURL(FAKE_FEED.feedUrl);
  });
});
