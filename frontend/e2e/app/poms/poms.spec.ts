import { test, expect } from '@playwright/test';

/**
 * The promoted page objects, exercised against the LIVE app.
 *
 * `e2e/explore/promote-poms.mjs` promotes only the stable subset of a crawl's
 * controls (a `data-testid`, or an accessible name that means the same thing on
 * every build) into `e2e/app/poms/*.pom.ts`. Nothing else in the suite uses
 * those classes yet, and a POM nobody drives rots silently — a renamed button
 * would leave a file that only looks maintained.
 *
 * So this is the contract: for every promoted page, EVERY locator the class
 * exposes must resolve on its own route, and the route must render its header.
 * It asserts nothing about behaviour, which is why it is cheap and why it can
 * run in the remote suite without touching a tuner or the library.
 */
import { AboutPage } from './about.pom';
import { IptvPage } from './iptv.pom';
import { MusicPage } from './music.pom';

const PAGES = [
  { route: '/about', name: 'about', Page: AboutPage },
  { route: '/iptv', name: 'iptv', Page: IptvPage },
  { route: '/music', name: 'music', Page: MusicPage },
] as const;

for (const entry of PAGES) {
  test(`${entry.route}: every promoted locator still resolves`, async ({ page }) => {
    const response = await page.goto(entry.route, { waitUntil: 'load' });
    expect(response?.status(), `${entry.route} answered ${response?.status()}`).toBeLessThan(400);

    const pom = new entry.Page(page);
    const names = Object.keys(pom.all);
    expect(names.length, `${entry.name} exposes no locators`).toBeGreaterThan(0);

    const missing: string[] = [];
    for (const [name, locator] of Object.entries(pom.all)) {
      if ((await locator.count()) === 0) missing.push(name);
    }

    // Name every failure: "3 locators broke" sends the next person to the
    // generated file with no idea which control changed.
    expect(missing, `${missing.length} of ${names.length} locator(s) no longer resolve`).toEqual([]);
  });
}
