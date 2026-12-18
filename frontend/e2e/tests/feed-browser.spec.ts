import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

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

const INIT_SHELL_STUB = `
  (() => {
    window.__feedFetchBlocked = false;
    const xml = ${JSON.stringify(SAMPLE_RSS)};
    let rid = 1;
    const pending = new Map();
    const bodyReads = new Map();
    const invoke = (cmd, args = {}) => {
      switch (cmd) {
        case 'rss_catalog_feeds':
          return Promise.resolve(${JSON.stringify([FAKE_FEED])});
        case 'rss_catalog_categories':
          return Promise.resolve([]);
        case 'plugin:http|fetch': {
          const id = rid++;
          pending.set(id, { blocked: !!window.__feedFetchBlocked });
          return Promise.resolve(id);
        }
        case 'plugin:http|fetch_send': {
          const rec = pending.get(args.rid) || { blocked: true };
          const bodyRid = rid++;
          pending.set(bodyRid, rec);
          return Promise.resolve({
            status: rec.blocked ? 500 : 200,
            statusText: rec.blocked ? 'ERROR' : 'OK',
            url: ${JSON.stringify(FAKE_FEED.feedUrl)},
            headers: [['content-type', 'application/xml']],
            rid: bodyRid,
          });
        }
        case 'plugin:http|fetch_read_body': {
          const reads = (bodyReads.get(args.rid) ?? 0) + 1;
          bodyReads.set(args.rid, reads);
          if (reads === 1) {
            const bytes = new TextEncoder().encode(xml);
            const out = new Uint8Array(bytes.length + 1);
            out.set(bytes, 0);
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
    window.__TAURI_INTERNALS__ = { invoke, transformCallback: (cb) => cb };
  })();
`;

test.describe('Feed browser view-articles routing', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    // The discovery catalog ships in the shell now; stub its IPC call so the
    // Browse view has the fixture feed.
    await page.addInitScript(INIT_SHELL_STUB);
  });

  test('subscriptions-first: the reader is the default view', async ({ page }) => {
    await page.goto('/feeds');
    // Default view embeds the subscriptions reader; the catalog loads lazily.
    await expect(page.locator('.rss-reader')).toBeVisible();
    await expect(page.locator('.fb-hero')).toHaveCount(0);
    await expect(page.locator('.fb-pagemode', { hasText: 'My Feeds' })).toHaveClass(/active/);
  });

  test('direct fetch with CORS: view renders the parsed articles in a new tab', async ({ page }) => {
    // The shell's HTTP bridge returns the feed body, and the app renders the
    // parsed articles in a new tab.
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
    // The feed fetch fails: the already opened tab falls back to the raw feed
    // URL. Stub that URL so the outcome is deterministic: fail the in-page
    // fetch but serve the fallback document navigation, then assert the popup
    // landed on it.
    await page.context().route(FAKE_FEED.feedUrl, (route) =>
      route.fulfill({ status: 200, contentType: 'application/xml', body: SAMPLE_RSS }),
    );

    await page.goto('/feeds');
    await page.evaluate(() => {
      (window as unknown as { __feedFetchBlocked?: boolean }).__feedFetchBlocked = true;
    });
    await page.getByRole('button', { name: /Browse & Subscribe/i }).click();
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('button', { name: /View articles/i }).first().click(),
    ]);
    await popup.waitForLoadState('domcontentloaded');

    await expect(popup).toHaveURL(FAKE_FEED.feedUrl);
  });
});
