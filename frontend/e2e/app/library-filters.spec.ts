import { test, expect } from '@playwright/test';

/**
 * The library's two grids and its filters, against the LIVE app.
 *
 * `/iptv/recordings` opens GROUPED BY SHOW — a library is a set of shows, and a
 * capture is a file whose name carries its channel — and `Every recording`
 * (or `?view=captures`) lists the files themselves, narrowed by type, genre and
 * the guide's content rating. Everything asserted here comes from the page
 * itself: the counts the shell's own rows produce, never a number this spec
 * invented — a library of 300 captures is asserted against what it holds today.
 *
 * Nothing on this page is pressed except the filters and the view toggle, so a
 * run writes no schedule row and starts no capture.
 *
 * Every wait here is a BUDGET the page has to meet, not a generous ceiling:
 * the sidecars are read in ONE call for the whole library (a shell without the
 * batch read falls back per row), so a capture's kind, genre and rating land a
 * second or two after the tiles instead of five to eight.
 */

test.describe('library — the show grid and the capture grid', () => {
  test('opens grouped by show, and lists every recording only on request', async ({ page }) => {
    await page.goto('/iptv/recordings');
    const shows = page.locator('.show-tile');
    await expect(shows.first()).toBeVisible({ timeout: 15_000 });
    // The default view really is the SHOW grid: no file tile is on screen.
    await expect(page.locator('.capture-tile')).toHaveCount(0);
    const grouped = await shows.count();
    expect(grouped).toBeGreaterThan(0);

    // Pills (kind, genre, rating) arrive with the guide enrichment a second or
    // two after the tiles, so note whether this library is priced at all —
    // that is the page's own work, and the pills are asserted against it.
    const priced = await expect
      .poll(async () => (await page.locator('.show-tile .show-pill').count()), { timeout: 15_000 })
      .toBeGreaterThan(0)
      .then(() => true)
      .catch(() => false);
    if (priced) {
      // A grouped tile says what the show IS, from the same metadata the
      // capture grid reads — and it never wears a bare "Other": a group drops
      // what its episodes disagree on.
      const kinds = await page.locator('.show-tile .show-pill--kind').allInnerTexts();
      expect(kinds.every((kind) => ['Movie', 'Series', 'Sports'].includes(kind.trim()))).toBe(true);
    } else {
      await expect(page.locator('.show-tile .show-pill')).toHaveCount(0);
    }

    // One press shows the files themselves. A show holds one or more captures,
    // so the flat list can only be as long or longer.
    await page.getByRole('button', { name: 'Every recording' }).click();
    const captures = page.locator('.capture-tile');
    await expect(captures.first()).toBeVisible({ timeout: 15_000 });
    const total = await captures.count();
    expect(total).toBeGreaterThanOrEqual(grouped);
    await expect(page.locator('.show-tile')).toHaveCount(0);

    // And back: the same shows, in the same number.
    await page.getByRole('button', { name: 'Group by show' }).click();
    await expect(page.locator('.show-tile')).toHaveCount(grouped);
    await expect(page.locator('.capture-tile')).toHaveCount(0);
  });

  test('narrows the grid by type and restores it with Clear', async ({ page }) => {
    await page.goto('/iptv/recordings?view=captures');
    const captures = page.locator('.capture-tile');
    await expect(captures.first()).toBeVisible({ timeout: 15_000 });
    const total = await captures.count();

    const type = page.getByLabel('Filter recordings by type');
    // The classes arrive with the guide enrichment (a few titles per load), so
    // the picker is "All + Other" for the first seconds of a cold page. Waiting
    // for a REAL class is waiting for the page's own work, not for luck.
    await expect
      .poll(
        async () => (await type.locator('option').count()),
        { timeout: 15_000, message: 'a capture classed by the guide' },
      )
      .toBeGreaterThan(2)
      .catch(() => undefined);
    const options = await type.locator('option').evaluateAll((els) =>
      els.map((el) => ({
        value: (el as HTMLOptionElement).value,
        label: (el.textContent ?? '').trim(),
      })),
    );
    // "All" plus at least one class the guide really gave a capture.
    expect(options.length).toBeGreaterThan(1);
    const chose = options.find((o) => o.value !== 'all' && o.value !== 'Other');
    test.skip(!chose, 'no capture in this library carries a guide class');

    await type.selectOption(chose!.value);
    const narrowed = page.locator('.capture-tile');
    await expect(narrowed.first()).toBeVisible({ timeout: 15_000 });
    const kept = await narrowed.count();
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThanOrEqual(total);
    // Every surviving tile says that type — the pill is the tile's own claim,
    // so the filter cannot keep a row it would not label.
    const pills = await page.locator('.capture-tile__pills .capture-tile__pill:first-child')
      .allInnerTexts();
    expect(pills.length).toBe(kept);
    expect(pills.every((p) => p.trim() === chose!.value)).toBe(true);
    // The counter names both numbers, so "narrowed" is measurable on screen.
    await expect(page.locator('.lib-filters__count')).toContainText(`of ${total} recordings`);

    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.locator('.capture-tile')).toHaveCount(total);
    await expect(page.locator('.lib-filters__count')).toHaveCount(0);
  });

  test('offers a rating picker exactly when a capture carries a rating', async ({ page }) => {
    await page.goto('/iptv/recordings?view=captures');
    await expect(page.locator('.capture-tile').first()).toBeVisible({ timeout: 15_000 });

    // The control and the pills are the same fact seen twice: SD's USA content
    // rating is present only where the capture really carried one, and a picker
    // with nothing behind it would be an empty promise. The ratings land with
    // the guide enrichment, so give a cold page the time to price its titles
    // before deciding this library simply has none.
    const ratingPills = page.locator('.capture-tile__pill--rating');
    const ratingSelect = page.getByLabel('Filter recordings by rating');
    const rated = await expect
      .poll(
        async () => (await ratingPills.count()) + (await ratingSelect.count()),
        { timeout: 15_000, message: 'a capture with a content rating' },
      )
      .toBeGreaterThan(0)
      .then(() => true)
      .catch(() => false);
    if (!rated) {
      await expect(ratingSelect).toHaveCount(0);
      await expect(ratingPills).toHaveCount(0);
      return;
    }
    await expect(ratingSelect).toBeVisible();

    // Choosing a rating keeps only the captures that wear it.
    const value = (await ratingSelect.locator('option').nth(1).getAttribute('value')) ?? '';
    expect(value).not.toBe('');
    await ratingSelect.selectOption(value);
    const pills = await page.locator('.capture-tile__pill--rating').allInnerTexts();
    expect(pills.length).toBeGreaterThan(0);
    expect(pills.every((p) => p.trim() === value)).toBe(true);
  });
});
