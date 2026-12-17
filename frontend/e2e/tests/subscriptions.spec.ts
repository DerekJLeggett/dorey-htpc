import { test, expect, Page } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';
import { seedLocalMedia } from '../fixtures/local-media';
import { mockFeedXml } from '../fixtures/feed-xml';

/**
 * RSS reader subscriptions.
 *
 * Architecture note (post-jar): subscription rows live in IndexedDB
 * (`thedorey-local-media`, store `feed-subscriptions`) and feed content is
 * fetched + parsed in the browser (BrowserFeedContentService) directly from
 * the feed's own origin — no server proxy (the /api/rss-proxy path was
 * retired with the jar; it is still mocked here defensively).
 */

const SUBSCRIPTIONS = [
  {
    feedUrl: 'https://feeds.example.test/tech.xml',
    title: 'Tech Daily',
    description: 'Latest technology news.',
    subscribedAt: '2026-09-01T09:00:00.000Z',
  },
  {
    feedUrl: 'https://feeds.example.test/food.xml',
    title: 'Food Blog',
    description: 'Cooking and restaurants.',
    subscribedAt: '2026-09-02T09:00:00.000Z',
  },
];

const viewportWidth = (page: Page): number => page.viewportSize()?.width ?? 0;

/**
 * Feed buttons render in the sidebar nav (.feeds-nav) on wide viewports and
 * as chips in the in-pane feed bar (.mobile-feed-bar) below 640px — the
 * sidebar is hidden there. Tests branch on viewport instead of hardcoding
 * either container.
 */
function feedButton(page: Page, name: RegExp) {
  if (viewportWidth(page) > 640) {
    return page.locator('.feeds-nav').getByRole('button', { name });
  }
  return page.locator('.mobile-feed-bar').getByRole('button', { name });
}

test.describe('RSS reader subscriptions', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await mockFeedXml(page);
  });

  test('lists feeds and prompts to pick one', async ({ page }) => {
    // IndexedDB seeding is cumulative (no per-test reset), so each test seeds
    // its own rows; the empty-state test below simply seeds none.
    await seedLocalMedia(page, { 'feed-subscriptions': SUBSCRIPTIONS });
    await page.goto('/subscriptions');

    // "Pick a feed" is a styled <p> (pane-empty__title), not a heading.
    await expect(page.locator('.pane-empty__title', { hasText: 'Pick a feed' })).toBeVisible();
    // The embedded local-subscriptions panel lists the same feeds; scope to
    // the viewport-appropriate feed list to keep the locators unique.
    await expect(feedButton(page, /Tech Daily/)).toBeVisible();
    await expect(feedButton(page, /Food Blog/)).toBeVisible();

    if (viewportWidth(page) > 640) {
      // Wide layout: the feeds live in the sidebar reader brand header.
      await expect(page.getByRole('heading', { name: 'My Reader' })).toBeVisible();
    } else {
      // Phone layout: feeds are reachable through the in-pane feed bar.
      await expect(page.locator('.mobile-feed-bar')).toBeVisible();
    }
  });

  test('selecting a feed shows its articles and expanding one reads it in place', async ({ page }) => {
    const width = viewportWidth(page);
    await seedLocalMedia(page, { 'feed-subscriptions': SUBSCRIPTIONS });
    await page.goto('/subscriptions');

    await feedButton(page, /Tech Daily/).click();

    await expect(page.locator('.channel-name', { hasText: 'Tech Daily' })).toBeVisible();
    const article = page.getByRole('button', { name: /New Chip Released/ });
    await expect(article).toBeVisible();

    // Expanding shows the full article body in place (no side reader pane).
    await article.click();
    const expanded = page.locator('.article-card.expanded');
    await expect(expanded).toBeVisible();
    await expect(expanded.locator('.article-card__body')).toContainText('A faster processor is now shipping.');
    await expect(expanded.getByRole('link', { name: 'Read original article' })).toHaveAttribute(
      'href',
      'https://feeds.example.test/tech/chip'
    );

    // Layout contract: the article pane owns every column the (retired) side
    // reader used to hold, and the expanded body is real prose — serif, in a
    // centered reading measure rather than stretched across the pane.
    const tracks = await page
      .locator('.rss-reader')
      .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').filter(Boolean).length);
    expect(tracks).toBe(width > 640 ? 2 : 1);

    const body = expanded.locator('.article-card__body');
    await expect(body).toHaveCSS('font-family', /Georgia/);
    const bodyBox = (await body.boundingBox())!;
    const cardBox = (await expanded.boundingBox())!;
    expect(bodyBox.width).toBeLessThan(cardBox.width - 32);
    const leftInset = bodyBox.x - cardBox.x;
    const rightInset = cardBox.x + cardBox.width - (bodyBox.x + bodyBox.width);
    expect(Math.abs(leftInset - rightInset)).toBeLessThan(8);

    if (width > 1100) {
      const paneBox = (await page.locator('.articles-pane').boundingBox())!;
      const readerBox = (await page.locator('.rss-reader').boundingBox())!;
      // No empty third column: the article pane takes most of the reader.
      expect(paneBox.width).toBeGreaterThan(readerBox.width * 0.6);
    }

    // Collapsing returns the card to its compact summary.
    await article.click();
    await expect(page.locator('.article-card.expanded')).toHaveCount(0);

    if (width > 1100) {
      // Picking another feed clears the selection; its empty state is a styled <p>.
      await feedButton(page, /Food Blog/).click();
      await expect(page.getByRole('heading', { level: 1, name: 'New Chip Released' })).toHaveCount(0);
    }
  });

  test('filters the feed list by name', async ({ page }) => {
    // The search box lives in the sidebar, which is hidden below 640px (phones use the feed bar).
    test.skip(viewportWidth(page) <= 640, 'Feed search box only exists in the wide sidebar');
    await seedLocalMedia(page, { 'feed-subscriptions': SUBSCRIPTIONS });
    await page.goto('/subscriptions');

    await page.getByPlaceholder('Search feeds').fill('food');

    const sidebar = page.locator('.feeds-nav');
    await expect(sidebar.getByRole('button', { name: /Food Blog/ })).toBeVisible();
    await expect(sidebar.getByRole('button', { name: /Tech Daily/ })).toHaveCount(0);

    await page.getByPlaceholder('Search feeds').fill('no-such-feed');
    await expect(page.locator('.feeds-nav').getByText('No feeds match "no-such-feed"')).toBeVisible();
  });

  test('shows an empty state when there are no subscriptions', async ({ page }) => {
    await page.goto('/subscriptions');

    // "Pick a feed" is a styled <p> (pane-empty__title), not a heading.
    await expect(page.locator('.pane-empty__title', { hasText: 'Pick a feed' })).toBeVisible();
    if (viewportWidth(page) > 640) {
      await expect(page.locator('.feeds-nav').getByText('No subscriptions yet')).toBeVisible();
    } else {
      await expect(page.locator('.mobile-feed-bar')).toHaveCount(0);
    }
  });
});
