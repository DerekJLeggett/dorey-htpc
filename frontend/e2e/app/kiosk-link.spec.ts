import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * An external link leaves the app, and HOW it leaves depends on the screen it
 * was pressed on — so this file measures the shape the origin actually has
 * rather than skipping the one it does not.
 *
 * The box's own screen is a FULL kiosk (`--kiosk`: no tab strip, no toolbar),
 * and there an external link takes the WHOLE tab: the site gets its own real
 * origin, which is the only thing that fixes the sites that refuse to be framed
 * (Kroger's MSAL flow, Facebook, anything sending `X-Frame-Options`). The
 * launcher passes `--homepage`, so a fresh load of the gateway is Home.
 *
 * A LAN tab (a phone, a laptop, this suite run from another machine) is left to
 * the BROWSER, which is the correct answer there: it has tabs, so the site
 * opens in one of its own and the app stays exactly where it was. That is a
 * different contract, not a missing one — and it is the shape a gate driven
 * from another machine can always measure, which is why neither branch skips.
 *
 * The third-party page is STUBBED: the hand-off is what this pins, and a bench
 * box must not need the internet (or Facebook's consent wall) to answer.
 */

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

interface Screen {
  /** The origin to drive. */
  origin: string;
  /** True when that origin is the box's OWN screen (a loopback hostname). */
  kiosk: boolean;
}

/**
 * The origin to drive, and whether it is the box's own screen.
 *
 * The gate may name the box by its ROUTABLE address (`deploy --local` picks the
 * LAN IP) while the runner IS that box, and the kiosk shape is the page served
 * on loopback — so before concluding this is a remote tab, try this runner's
 * own loopback on the same port. A genuine remote run
 * (`THEDOREY_APP_URL=http://media-box:8780` from a laptop) finds nothing there and
 * drives the LAN origin, where the browser's own hand-off is what is measured.
 */
async function screenUnderTest(
  request: APIRequestContext,
  baseURL: string | undefined,
): Promise<Screen> {
  const base = new URL(baseURL ?? 'http://127.0.0.1:8780');
  if (LOOPBACK.has(base.hostname)) return { origin: base.origin, kiosk: true };
  const candidate = `http://127.0.0.1:${base.port || '8780'}`;
  try {
    const res = await request.get(`${candidate}/`, { timeout: 5_000 });
    if (res.ok()) {
      // The gateway's shell carries its shim as an EXTERNAL script
      // (`<script src="/__lan/shim.js">`), so the marker is that tag — the
      // global `__TAURI_INTERNALS__` is defined by it, not written into the HTML.
      // A page without either is some other server that happens to hold the port.
      const body = await res.text();
      if (body.includes('/__lan/shim.js') || body.includes('__TAURI_INTERNALS__')) {
        return { origin: candidate, kiosk: true };
      }
    }
  } catch {
    // Nothing on this runner's loopback: this is a remote run, which is normal.
  }
  return { origin: base.origin, kiosk: false };
}

/**
 * The site the link points at, stubbed for the WHOLE context.
 *
 * A LAN tab opens it in a tab of its own, and a route installed on the page
 * would not cover that page — the context is the scope that reaches both.
 */
const stubStory = (page: Page) =>
  page.context().route('https://example.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<h1 id="probe">STORY</h1>' }),
  );

/**
 * Put an external anchor on the page exactly like a feed article's link, and
 * pin it where a real press can reach it.
 *
 * `target="_blank"` on purpose: that is the anchor the kiosk must NOT turn into
 * a second Chromium window (cage cannot show or leave one), and the one a LAN
 * tab is right to open in a tab of its own.
 */
const addExternalLink = (page: Page) =>
  page.evaluate(() => {
    const anchor = document.createElement('a');
    anchor.id = 'probe-link';
    anchor.href = 'https://example.com/story';
    anchor.target = '_blank';
    anchor.textContent = 'read the original';
    // A probe element, not app markup: fixed and on top so a real press cannot
    // be intercepted by the fixed header or clipped by the content scroller.
    anchor.style.cssText =
      'position:fixed;left:8px;top:50%;z-index:2147483647;padding:8px;background:#fff;color:#000';
    document.body.appendChild(anchor);
  });

/** Press it the way the app's own capture listener sees a press (kiosk shape). */
const pressExternalLink = (page: Page) =>
  page.evaluate(() => (document.getElementById('probe-link') as HTMLAnchorElement).click());

/**
 * Press it as a PERSON does, which is what a popup needs: `window.open` from a
 * script with no user activation is blocked, and a dispatched click has none.
 */
const clickExternalLink = async (page: Page): Promise<Page> => {
  const popup = page.waitForEvent('popup', { timeout: 20_000 });
  await page.locator('#probe-link').click();
  return popup;
};

test.describe('Kiosk link hand-off', () => {
  test('takes the whole tab on the box’s own screen, and a tab of its own on a LAN tab', async ({
    page,
    request,
    baseURL,
  }) => {
    const screen = await screenUnderTest(request, baseURL);
    await stubStory(page);
    await page.goto(`${screen.origin}/`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
    await addExternalLink(page);

    if (screen.kiosk) {
      await pressExternalLink(page);
      await page.waitForURL(/example\.com/, { timeout: 20_000 });

      const reached = new URL(page.url());
      expect(reached.pathname).toBe('/story');
      // The site is really rendering, and the app is GONE — not framed, not
      // behind a bar: the previous `/external` viewer would have kept both.
      await expect(page.locator('#probe')).toHaveText('STORY');
      await expect(page.locator('.global-header')).toHaveCount(0);
      await expect(page.locator('app-root')).toHaveCount(0);
      return;
    }

    // A LAN tab is left to the browser: the site gets a tab of its own and the
    // app stays exactly where it was, header and all.
    const before = page.url();
    const popup = await clickExternalLink(page);
    await popup.waitForURL(/example\.com/, { timeout: 20_000 });
    expect(new URL(popup.url()).pathname).toBe('/story');
    await expect(popup.locator('#probe')).toHaveText('STORY');
    expect(page.url()).toBe(before);
    await expect(page.locator('.global-header')).toHaveCount(1);
    await popup.close();
  });

  test('is home again after a fresh load of the gateway', async ({ page, request, baseURL }) => {
    const screen = await screenUnderTest(request, baseURL);
    await stubStory(page);
    await page.goto(`${screen.origin}/`, { waitUntil: 'networkidle' });
    await addExternalLink(page);

    if (screen.kiosk) {
      await pressExternalLink(page);
      await page.waitForURL(/example\.com/, { timeout: 20_000 });
    } else {
      const popup = await clickExternalLink(page);
      await popup.waitForURL(/example\.com/, { timeout: 20_000 });
      await popup.close();
    }

    // Home is the browser's own (`--homepage` / Alt+Home) on the kiosk, and a
    // plain load of the gateway everywhere else: either way a fresh load is the
    // app, with no history to unwind.
    await page.goto(`${screen.origin}/`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();

    // And the bar is the way home for a person with a remote and no keyboard:
    // its first control is a BUTTON (`aria-label="Go to Home"`), because a
    // `<a>` is not what the D-pad default lands on.
    await page.goto('/about', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Go to Home' }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  });
});
