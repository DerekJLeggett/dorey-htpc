import { test, expect } from '../fixtures/test';
import AxeBuilder from '@axe-core/playwright';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * WCAG AA smoke checks per AGENTS.md requirements. Kept to critical/serious
 * violations so the suite doesn't churn on subjective/minor a11y nits.
 *
 * Routes cover every navigation entry plus the newer library/gaming pages. The
 * gate runs the production build in three desktop engines (playwright.a11y.config.ts)
 * and the phone matrix (npm run e2e:a11y:mobile), so both the shared layout and
 * narrow viewports are checked with real axe.
 */
const routes = [
  '/',
  '/radio',
  '/radio/recordings',
  '/music',
  '/podcasts',
  '/podcasts/subscribed',
  '/feeds',
  '/subscriptions',
  '/iptv',
  '/iptv/recordings',
  '/upcoming',
  '/gaming',
  '/remote',
  '/about',
];

test.describe('Accessibility (axe)', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
  });

  for (const path of routes) {
    test(`${path} has no critical/serious axe violations`, async ({ page }) => {
      await page.goto(path);
      await page.waitForTimeout(250);

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();

      const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
      const summary = blocking.map((v) => `${v.id} (${v.impact}): ${v.help} — ${v.nodes.length} node(s)`).join('\n');

      expect(blocking, summary).toEqual([]);
    });
  }

  test('the document declares a language and a title on every route', async ({ page }) => {
    for (const path of routes) {
      await page.goto(path);
      await expect(page.locator('html')).toHaveAttribute('lang', /.+/);
      expect(await page.title(), `${path} must have a non-empty title`).not.toBe('');
    }
  });
});
