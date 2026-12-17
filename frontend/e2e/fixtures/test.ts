import { test as baseTest, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Shared `page` fixture that records every route a test visits (initial goto,
 * Angular router pushState/replaceState navigations, and back/forward) and
 * attaches them to the test result as `visited-routes`.
 *
 * The e2e coverage reporter reads those attachments, so route coverage in
 * e2e-coverage/coverage.md reflects real page visits instead of scanning
 * spec sources.
 */
export const test = baseTest.extend<{ page: Page }>({
  page: async ({ page }, use, testInfo) => {
    await page.addInitScript(() => {
      const routes = new Set<string>();
      const record = (url?: string | URL | null) => {
        try {
          if (window.location.protocol.startsWith('http')) {
            routes.add(new URL(url ?? window.location.href, window.location.href).pathname);
          }
        } catch {
          // Ignore unparseable URLs (e.g. about:blank documents).
        }
      };
      const origPush = history.pushState.bind(history);
      const origReplace = history.replaceState.bind(history);
      history.pushState = (...args: Parameters<typeof history.pushState>) => {
        record();
        const ret = origPush(...args);
        record();
        return ret;
      };
      history.replaceState = (...args: Parameters<typeof history.replaceState>) => {
        record();
        const ret = origReplace(...args);
        record();
        return ret;
      };
      window.addEventListener('popstate', () => record());
      (window as unknown as { __visitedRoutes?: Set<string> }).__visitedRoutes = routes;
    });

    await use(page);

    try {
      const visited = await page.evaluate(
        () =>
          Array.from(
            (window as unknown as { __visitedRoutes?: Set<string> }).__visitedRoutes ?? []
          )
      );
      if (visited.length > 0) {
        await testInfo.attach('visited-routes', {
          body: JSON.stringify([...new Set(visited)].sort()),
          contentType: 'application/json',
        });
      }
    } catch {
      // The page closed or crashed before teardown; skip route tracking.
    }
  },
});

export { expect };
export type { Page };
