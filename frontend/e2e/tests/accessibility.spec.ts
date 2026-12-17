import { test, expect } from '../fixtures/test';
import AxeBuilder from '@axe-core/playwright';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * WCAG AA smoke checks per AGENTS.md requirements. Kept to critical/serious
 * violations so the suite doesn't churn on subjective/minor a11y nits.
 */
const routes = ['/', '/radio', '/radio/recordings', '/podcasts', '/podcasts/subscribed', '/feeds', '/subscriptions', '/iptv', '/iptv/recordings', '/about'];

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
});
