import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * Browse & subscribe against the LIVE app.
 *
 * A followed channel is the DEFAULT view (the shape IPTV, radio and podcasts
 * already use), so this pins the other half: YouTube's own categories as pills,
 * the channels inside one, and the follow card stepping out of the way while
 * browsing. It presses a standard pill — one search, which the shell keeps for a
 * day — and never a Follow: a follow outlives the run and would poll a channel
 * for ever.
 */

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

test.describe('YouTube browse', () => {
  test('draws the shell’s categories as coloured pills, and the channels inside one', async ({
    page,
    request,
  }) => {
    const status = await ipc<{ searchable: boolean }>(request, 'youtube_status');
    test.skip(!status.searchable, 'this box has neither a key nor an account, so a browse cannot run');

    await page.goto('/youtube');
    const followCard = page.locator('[aria-label="Channels you follow"]');
    await expect(followCard).toBeVisible();

    await page.locator('#yt-tab-browse').click();
    const pills = page.locator('.yt-pill');
    await expect(pills.first()).toBeVisible({ timeout: 30_000 });

    // A pill with no colour is a filter; the colours are the feature.
    const tones = await pills.evaluateAll((els) =>
      [...new Set(els.map((e) => [...e.classList].find((c) => c.startsWith('yt-pill--t')) ?? ''))]
        .filter(Boolean),
    );
    expect(tones.length).toBeGreaterThan(1);

    // The shell is the record of WHICH categories exist, so the DOM is a subset
    // of its answer and never a list this page made up.
    const categories = await ipc<{ id: string; title: string }[]>(request, 'youtube_categories');
    expect(categories.length).toBeGreaterThan(0);
    const labels = (await pills.allInnerTexts()).map((row) => row.trim());
    for (const label of labels) {
      expect(categories.map((c) => c.title)).toContain(label);
    }

    // The card above is NOT also on screen: a browse pane over the follow list
    // reads as two pages at once, which is what the first live probe caught.
    await expect(followCard).toBeHidden();

    await pills.filter({ hasText: labels[0] }).first().click();
    const channels = page.locator('.yt-chan');
    await expect(channels.first()).toBeVisible({ timeout: 60_000 });
    const rows = await channels.count();
    expect(rows).toBeGreaterThan(0);
    // Every CARD is either already followed or offers the press that follows it
    // — never both, and never neither — and it draws exactly one thing in its
    // art box: the picture or the letter, never an empty tile.
    let withPicture = 0;
    for (let i = 0; i < rows; i += 1) {
      const row = channels.nth(i);
      expect((await row.locator('.yt__btn').count()) + (await row.locator('.yt-chan__on').count())).toBe(1);
      const art = row.locator('.yt-chan__art');
      expect(await art.count()).toBe(1);
      const pics = await art.locator('img.yt-chan__thumb').count();
      const letters = await art.locator('.yt-chan__initial').count();
      expect(pics + letters, `card ${i} drew neither a picture nor a letter`).toBe(1);
      withPicture += pics;
    }
    // A browse answer NAMES a thumbnail for every row, so a grid of bare letters
    // is a wire the page could not read rather than a quiet fallback: the shell
    // sent `thumbnail_url` while the page read `thumbnailUrl`, and this assertion
    // is what says so without opening the page by hand (bench 2026-11-18).
    expect(withPicture, 'the grid must draw the pictures the shell named').toBeGreaterThan(0);

    // "Full width" is a relationship, not a pixel count, and the page pays its
    // own padding — so the first version of this compared the grid with the
    // page's BORDER box and failed a correct page by exactly that 89px (bench
    // 2026-11-18: `.yt` 1280, its section's content box 1191, the grid 1189).
    // Two relationships are what the 1180px cap broke: the page fills the
    // content column it is given, and the grid fills its section's content box.
    const filled = await page.evaluate(() => {
      const pageBox = document.querySelector('.yt');
      const mainBox = document.querySelector('main.app-content');
      const grid = document.querySelector('.yt-channels');
      const section = grid?.closest('section') ?? null;
      if (!pageBox || !grid || !section) return null;
      const cs = getComputedStyle(section);
      const sectionBox = section.getBoundingClientRect();
      const gridBox = grid.getBoundingClientRect();
      const contentWidth =
        sectionBox.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      return {
        // The CONTENT box: `main.app-content` is the scroller, so the browse
        // grid makes it taller than the viewport and its scrollbar takes 10px
        // of the width a child may use. A border-box read says 1280 while the
        // page correctly fills 1270, which failed this assertion on every run
        // that fell back to a headed browser (headless hides scrollbars) —
        // bench 2026-11-23, measured `mainBorder 1280 / mainClient 1270 /
        // .yt 1270` on the browse tab. A 1180px cap is still 90px short of
        // this, so the cap this exists to catch still fails.
        column: mainBox?.clientWidth ?? 0,
        page: pageBox.getBoundingClientRect().width,
        gap: contentWidth - (gridBox.right - (sectionBox.left + parseFloat(cs.paddingLeft))),
      };
    });
    expect(filled, 'the page, its section and the grid all have a box').toBeTruthy();
    if (filled) {
      // The retired cap was 1180px, so a capped page on this 1280px viewport
      // misses `column` by 100px and this fails — a relationship that a pixel
      // count could not express on another screen size.
      expect(filled.page, 'the page fills the content column, not a 1180px cap').toBeGreaterThan(
        filled.column - 2,
      );
      // Sub-pixel column rounding leaves a pixel or two; a cap or a nested
      // narrow container leaves tens.
      expect(filled.gap, 'the grid reaches its section’s content edge').toBeLessThanOrEqual(4);
    }

    // One page is one answer, and the shell names the cursor for the next: the
    // press and `nextPageToken` are the SAME fact, so a button that appears
    // without a cursor (or a cursor with no way to ask for it) fails here. The
    // read is the page already cached, so it spends nothing.
    const pressed = categories.find((c) => c.title === labels[0]);
    const firstPage = await ipc<{ nextPageToken: string | null }>(request, 'youtube_browse', {
      categoryId: pressed?.id,
      title: labels[0],
    });
    await expect(page.locator('#yt-load-more')).toHaveCount(firstPage.nextPageToken ? 1 : 0);

    // Back to the default view: the follow list returns and the pane unmounts.
    await page.locator('#yt-tab-following').click();
    await expect(followCard).toBeVisible();
    await expect(pills).toHaveCount(0);
  });
});
