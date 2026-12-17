import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * The grocery page against the LIVE app.
 *
 * Three things are only observable on a running box. The shell owns the Kroger
 * client pair, so the page's state is a fact about MACHINE CONFIGURATION that
 * the page must agree with without ever displaying — `kroger_status` answers
 * "configured" and never the pair. And a LAN tab on a phone is where a
 * shopper stands in an aisle, so the page has to survive 412px.
 *
 * Nothing here spends a shopping call, signs in, or writes: no search is
 * pressed and no cart command is called.
 */

interface KrogerStatus {
  configured: boolean;
  hasId: boolean;
  hasSecret: boolean;
  fromEnv: boolean;
  note: string | null;
}

interface DealStatus {
  enabled: boolean;
  chosen: boolean | null;
  envOff: boolean;
  hours: number;
  lastPassMs: number | null;
  nextDueMs: number | null;
  watched: number;
  announced: number;
}

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Opens the page on DOM CONTENT LOADED, not on `load`.
 *
 * The main project sets no `navigationTimeout`, so a `goto` inherits the test
 * timeout: a first navigation whose `load` event never fires (a proxied
 * artwork or a route chunk still in flight behind the box's gateway) consumes
 * the whole ceiling and reports a bare "Test timeout" with no operation named
 * — bench 2026-12-14 on 0.2.1021, where the first grocery test died at 120 s
 * with `main` empty in its snapshot while the five after it, on a warm cache,
 * passed in 1.5 s each. Every readiness claim on this page is a locator
 * assertion below, and those retry on their own, so nothing is skipped by
 * waiting for less than `load` — a page that really does not render now fails
 * NAMING the heading instead of timing out anonymously.
 */
function openGrocery(page: Page) {
  return page.goto('/grocery', { waitUntil: 'domcontentloaded' });
}

test.describe('Grocery', () => {
  // A shell read plus a page load can cost more than the suite's 60 s ceiling on
  // a box whose workers hold the cores: bench 2026-12-03 timed this test out at
  // exactly 60 s in the full sweep, while it passed in 2 s alone and again
  // beside the pedal spec. The ceiling is for a LOADED box, not an expected
  // cost — and 120 s was still not enough on 2026-12-14, when the full gate's
  // first navigation in this file died at 120 s with the shell painted and
  // `main` empty (the lazy /grocery chunk had not arrived) while the same test
  // answered in 676 ms alone and its five siblings, on that same loaded box,
  // took 49 s and 72 s for their own loads. 240 s is headroom over those
  // measured loads, not a guess: every assertion below is unchanged, so a page
  // that really does not render still fails naming the heading.
  test.describe.configure({ timeout: 240_000 });

  test('the page draws the same setup state the shell reports', async ({ page, request }) => {
    const status = await ipc<KrogerStatus>(request, 'kroger_status');

    await openGrocery(page);
    await expect(page.getByRole('heading', { name: 'Grocery' })).toBeVisible();

    if (status.configured) {
      // A configured box goes straight to the shelf — asking for the pair again
      // would read as if the save had not worked.
      await expect(page.locator('#grocery-setup')).toHaveCount(0);
      await expect(page.locator('#grocery-zip')).toBeVisible();
    } else {
      await expect(page.locator('#grocery-setup')).toBeVisible();
      await expect(page.locator('#grocery-zip')).toHaveCount(0);
      // The reason on screen is the SHELL's sentence, not a page-local guess.
      if (status.note) {
        const first = normalise(status.note).split(' ').slice(0, 6).join(' ');
        await expect(page.locator('#grocery-setup')).toContainText(first);
      }
    }
  });

  /**
   * The client pair is a credential, and no page may be able to read it back —
   * not the desktop window, and not a LAN tab that reached the same gateway.
   * `kroger_status` answers booleans, and the setup field is always empty.
   */
  test('never puts the Kroger secret on screen, or in an answer', async ({ page, request }) => {
    const res = await request.post('/__lan/ipc/kroger_status', { data: {} });
    expect(res.ok()).toBe(true);
    const body = await res.text();
    expect(body).not.toMatch(/"clientSecret"|"client_secret"|"secret":\s*"[^"]{6,}/);

    const status = JSON.parse(body) as Record<string, unknown>;
    for (const key of ['configured', 'hasId', 'hasSecret', 'fromEnv']) {
      expect(typeof status[key], `${key} must be a boolean, not the value`).toBe('boolean');
    }

    await openGrocery(page);
    await expect(page.getByRole('heading', { name: 'Grocery' })).toBeVisible();
    const secretField = page.locator('#grocery-secret');
    if ((await secretField.count()) > 0) {
      await expect(secretField).toHaveValue('');
      await expect(secretField).toHaveAttribute('type', 'password');
    }
    const text = normalise((await page.locator('main.app-content').innerText()) ?? '');
    expect(text).not.toContain('client_secret');
  });

  /**
   * The background pass is a fact about the BOX, so the page must say what the
   * shell says — and this spec never presses the switch: a press writes a pref
   * and would leave the box watching (or not) after the run.
   *
   * The stamp is the sentence that separates "nothing is on offer" from
   * "nothing has looked": a box whose pass found no deals and one whose worker
   * never ran are identical without it.
   */
  test('says what the deal watch did, in the terms the shell answers', async ({ page, request }) => {
    const status = await ipc<DealStatus>(request, 'grocery_deal_status');
    expect(typeof status.enabled).toBe('boolean');
    expect(status.hours, 'a pace of zero hours would be a busy loop').toBeGreaterThanOrEqual(1);
    // A next pass exists exactly when one has run: "due now" is not true of a
    // worker with no clock yet, and that rule lives in the shell.
    expect(status.nextDueMs === null).toBe(status.lastPassMs === null);

    await openGrocery(page);
    await expect(page.getByRole('heading', { name: 'Grocery' })).toBeVisible();

    const configured = (await ipc<KrogerStatus>(request, 'kroger_status')).configured;
    if (!configured) {
      // The row lives on the history card, which a box with no client pair does
      // not draw — the answer above is then the whole fact.
      return;
    }

    const line = page.locator('#grocery-deal-watch-line');
    await expect(line).toBeVisible();
    const toggle = page.locator('#grocery-deal-switch');
    if (status.envOff) {
      // A deployment veto is a sentence AND a disabled switch: a press that
      // cannot lift it must not look pressable.
      await expect(line).toContainText('THEDOREY_GROCERY_DEALS=0');
      await expect(toggle).toBeDisabled();
      return;
    }
    if (status.enabled) {
      await expect(line).toContainText(`every ${status.hours} h`);
    } else {
      await expect(line).toContainText('is off');
    }
    await expect(toggle).toHaveAttribute('aria-pressed', String(status.enabled));
  });

  /**
   * The shelf half, on the LIVE app: a check prices what the history says is
   * bought often, every row can be asked again on its own, and the product panel
   * draws the gallery the store kept.
   *
   * Nothing here writes: no cart command, no store stamp, and the ZIP is only
   * typed into the page. The check AND the re-price are third-party calls, so a
   * shelf that refuses is a SKIP naming the answer — never a red gate for a
   * provider having a bad afternoon.
   */
  test('prices the history, re-reads one row, and draws a product page', async ({ page, request }) => {
    test.slow();
    const status = await ipc<KrogerStatus>(request, 'kroger_status');
    test.skip(!status.configured, 'this box has no Kroger client pair');
    const history = await ipc<{ frequent: unknown[] }>(request, 'grocery_purchases', {
      limit: 400,
    });
    test.skip(
      !history.frequent.length,
      'nothing in the history has been bought twice, so there is nothing to price',
    );

    await openGrocery(page);
    await expect(page.getByRole('heading', { name: 'Grocery' })).toBeVisible();
    await page.locator('#grocery-zip').fill('85345');
    await page.locator('#grocery-find').click();
    const store = page.locator('.grocery__store').first();
    await expect(store).toBeVisible({ timeout: 60_000 });
    await store.click();
    await page.locator('#grocery-check-deals').click();

    const rows = page.locator('#grocery-deals-list .grocery__item');
    const answered = await rows
      .first()
      .waitFor({ timeout: 180_000 })
      .then(() => true)
      .catch(() => false);
    if (!answered) {
      const note = normalise(
        await page
          .locator('#grocery-deals-note')
          .innerText()
          .catch(() => 'the page said nothing'),
      );
      test.skip(true, `the shelf priced nothing: ${note}`);
    }
    // One press per row is the whole point: a check is a snapshot, and a promo
    // expires.
    expect(await page.locator('.grocery__recheck').count()).toBeGreaterThan(0);

    await page.locator('.grocery__detail-open').first().click();
    const detail = page.locator('#grocery-product-detail');
    await expect(detail.locator('.grocery__detail-title')).toBeVisible({ timeout: 90_000 });
    // The panel belongs to the row it was opened from, not to the foot of the
    // list — "images appear at the bottom after clicking on details" was this.
    expect(await page.locator('.grocery__item:has(#grocery-product-detail)').count()).toBe(1);

    // The gallery: every angle the store kept, and a press that swaps the big
    // picture — the reason a person opens this at all.
    const thumbs = detail.locator('.grocery__detail-thumb');
    if ((await thumbs.count()) > 1) {
      const shot = detail.locator('.grocery__detail-shot');
      const first = await shot.getAttribute('src');
      await thumbs.nth(1).click();
      await expect(thumbs.nth(1)).toHaveAttribute('aria-pressed', 'true');
      await expect
        .poll(async () => shot.getAttribute('src'), { timeout: 10_000 })
        .not.toBe(first);
    }

    // Now the row's own re-price, from the same page the details came from.
    await page.locator('.grocery__detail-open').first().click();
    await page.locator('.grocery__recheck').first().click();
    const note = page.locator('#grocery-price-note');
    await expect(note).toBeVisible({ timeout: 150_000 });
    expect(normalise(await note.innerText()).length).toBeGreaterThan(20);
  });

  /** The shelf's own search is the page's primary action: somebody looking for
   *  an item must not scroll past the cart, the purchase history and the receipt
   *  importer to find it — which is exactly what "grocery items do not appear"
   *  reported, because the box WAS configured and the search was simply last. */
  test('offers the shelf search above the cart and the purchase history', async ({ page }) => {
    await openGrocery(page);
    await expect(page.getByRole('heading', { name: 'Grocery' })).toBeVisible();

    // The page paints its heading BEFORE the shell answers whether Kroger is
    // configured, so wait for one of the two halves: a count taken at the
    // heading is a race, and the first version of this test skipped on a
    // configured box for exactly that reason (0.2.777's parity run, `- 62`).
    await expect(page.locator('#grocery-term, #grocery-setup')).toBeVisible();
    const term = page.locator('#grocery-term');
    if ((await term.count()) === 0) {
      test.skip(true, 'this box has no Kroger app configured, so there is no shelf to search');
      return;
    }
    const termBox = await term.boundingBox();
    expect(termBox, 'the search field must be drawn').not.toBeNull();

    for (const [name, locator] of [
      ['cart', page.locator('#grocery-cart')],
      ['history', page.locator('#grocery-history')],
      ['importer', page.locator('#grocery-import')],
    ] as const) {
      if ((await locator.count()) === 0) continue;
      const box = await locator.boundingBox();
      expect(termBox!.y, `the shelf search must sit above the ${name}`).toBeLessThan(box!.y);
    }
  });

  /** A shopper stands in an aisle with a phone: no sideways scroll, and the
   *  page answers under the fixed bar rather than paying the header twice. */
  test('fits a phone: no sideways scroll, and content under the bar', async ({ page }) => {
    await page.setViewportSize({ width: 412, height: 900 });
    await openGrocery(page);
    await expect(page.getByRole('heading', { name: 'Grocery' })).toBeVisible();

    const measured = await page.evaluate(() => {
      const header = document.querySelector('.global-header') as HTMLElement | null;
      const main = (document.querySelector('main.app-content') ?? document.body) as HTMLElement;
      const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      let top: number | null = null;
      let node: Node | null = walker.nextNode();
      while (node) {
        if ((node.textContent ?? '').trim()) {
          const el = node.parentElement;
          const rect = el?.getBoundingClientRect();
          if (rect && rect.width > 0 && rect.height > 0) {
            top = rect.top;
            break;
          }
        }
        node = walker.nextNode();
      }
      return {
        headerBottom: header ? header.getBoundingClientRect().bottom : 0,
        firstTop: top,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        text: (main.textContent ?? '').trim().length,
      };
    });

    expect(measured.text, 'the page must have something to read').toBeGreaterThan(20);
    expect(measured.firstTop, 'a first text leaf must exist').not.toBeNull();
    // 130px is the same ceiling the other phone specs use: a page may owe its
    // own heading a little room, but not a second copy of the header.
    expect(measured.firstTop! - measured.headerBottom).toBeLessThanOrEqual(130);
    expect(measured.overflow).toBeLessThanOrEqual(0);
  });
});
