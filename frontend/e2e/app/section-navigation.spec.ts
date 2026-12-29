import { expect, test, type Locator } from '@playwright/test';

// Exercise a failed lazy image even when the directory's artwork is healthy.
// Only the current page is affected. The station and show data are real.
async function checkArtwork(card: Locator, fallback: string) {
  await card.scrollIntoViewIfNeeded();
  const image = card.locator('img').first();
  if (await image.count()) {
    await image.dispatchEvent('error');
  }
  await expect.soft(card.locator(fallback)).toBeVisible();
  await expect.soft(card.locator(fallback)).toHaveText(/\S/);
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test.describe(`Media navigation at ${viewport.width}px`, () => {
    test.use({ viewport });

    test('station controls, artwork and section scroll position', async ({ page }) => {
      await page.goto('/radio', { waitUntil: 'domcontentloaded' });
      await page.locator('[title^="Browse the Radio"]').click();
      const radio = page.locator('.rb-card');
      // The external directory can be offline. Still check the shell navigation.
      await radio.first().waitFor({ timeout: 8000 }).catch(() => {});
      if (await radio.count()) {
        await checkArtwork(radio.first(), '.rb-card-initial');
        const clipped = await radio.locator('.rb-card-actions :is(button,a)').evaluateAll(controls =>
          controls.filter(control => {
            const bounds = control.closest('.rb-card')!.getBoundingClientRect();
            const rect = control.getBoundingClientRect();
            return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
              rect.bottom > bounds.bottom + 1;
          }).map(control => control.outerHTML.slice(0, 100)));
        expect.soft(clipped).toEqual([]);
      } else {
        test.info().annotations.push({ type: 'coverage', description: 'No stations returned' });
      }

      const main = page.locator('#main-content');
      await main.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.locator('.gh-tab[href="/podcasts"]').click();
      await expect(page.locator('.pb-pagemodes')).toBeVisible();
      await expect.soft(main).toHaveJSProperty('scrollTop', 0);
      await page.locator('.pb-pagemode').last().click();
      const show = page.locator('.pb-card[role="button"]').first();
      await show.waitFor({ timeout: 8000 }).catch(() => {});
      if (await show.count()) {
        await checkArtwork(show, '.pb-card__art-fallback');
      } else {
        test.info().annotations.push({ type: 'coverage', description: 'No shows returned' });
      }
      await main.evaluate(el => { el.scrollTop = el.scrollHeight; });
      if (viewport.width <= 640) {
        await page.locator('.phone-more').click();
        await page.locator('.phone-sections [href="/gaming"]').click();
      } else {
        await page.locator('.gh-tab[href="/gaming"]').click();
      }
      await expect(page.locator('.tw app-section-hero')).toBeInViewport();
      await expect(main).toHaveJSProperty('scrollTop', 0);
    });

    test('D-pad stays in the radio filter drawer and Back restores the trigger', async ({ page }) => {
      await page.goto('/radio', { waitUntil: 'domcontentloaded' });
      await page.locator('[title^="Browse the Radio"]').click();
      const trigger = page.locator('.global-header [aria-label="Show or hide filters"]');
      await trigger.press('Enter');
      const drawer = page.locator('.rb-filters-drawer');
      await expect(drawer.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(drawer.locator(':focus')).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(drawer).not.toBeVisible();
      await expect(trigger).toBeFocused();
    });
  });
}
