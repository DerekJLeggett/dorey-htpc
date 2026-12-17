import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

test.describe('App navigation', () => {
  // Slowest spec in the suite (hover-driven dropdown navigation across every
  // route); give it extra retries beyond the CI-wide setting.
  test.describe.configure({ retries: 3 });

  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
  });

  test('home page loads with the expected title', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/TheDorey/);
    await expect(page.locator('app-root')).toBeAttached();
  });

  const routes: Array<{ path: string; label: string }> = [
    { path: '/radio', label: 'radio browser' },
    { path: '/radio/recordings', label: 'radio recordings library' },
    { path: '/podcasts', label: 'podcast browser' },
    { path: '/podcasts/subscribed', label: 'subscribed podcasts' },
    { path: '/feeds', label: 'feed browser' },
    { path: '/subscriptions', label: 'rss reader subscriptions' },
    { path: '/iptv', label: 'iptv viewer' },
    { path: '/iptv/recordings', label: 'iptv recordings library' },
    { path: '/media', label: 'unified media player' },
    { path: '/about', label: 'about page' },
  ];

  for (const { path, label } of routes) {
    test(`navigates to ${label} (${path}) without uncaught page errors`, async ({ page }) => {
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(path);
      await expect(page.locator('body')).toBeVisible();
      // Give the component a moment to finish its initial (mocked) data loads.
      await page.waitForTimeout(250);

      expect(pageErrors, `Uncaught errors on ${path}:\n${pageErrors.join('\n')}`).toEqual([]);
    });
  }

  test('unknown routes redirect to the home page', async ({ page }) => {
    await page.goto('/this-route-does-not-exist');
    await expect(page).toHaveURL('/');
  });
});
