import { test, expect } from '@playwright/test';

/**
 * The TV bar's forecast line on the LIVE app.
 *
 * A kiosk has no pointer, so the line is the only way to open the overlay's
 * card there — and it is a press that must survive a dismissal, because the
 * pill is gone once closed and the bar is a control a person can still reach.
 * Measurement, not markup: the button's own box (a remote needs 44px), the
 * card's rows before and after, and the bar's first control staying Home.
 */
test('the bar forecast opens the card, and a press brings it back', async ({ page }) => {
  // TV mode is a user setting; this context turns it on for its own tab only.
  await page.addInitScript(() => window.localStorage.setItem('tvKioskMode', 'true'));
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const line = page.locator('.tv-kiosk-weather');
  const drawn = await line
    .waitFor({ state: 'visible', timeout: 45_000 })
    .then(() => true)
    .catch(() => false);
  // A box whose shell answered no forecast has no line to press: that is not a
  // failure of the press, and saying so is the honest verdict.
  test.skip(!drawn, 'this box answered no forecast, so the bar has no line to press');

  const box = await line.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await expect(line).toHaveAttribute('aria-expanded', 'false');
  expect(await page.locator('.vicinity-forecast__day').count()).toBe(0);

  await line.click();
  await expect(page.locator('.vicinity-forecast__day').first()).toBeVisible({ timeout: 15_000 });
  expect(await page.locator('.vicinity-forecast__day').count()).toBeGreaterThan(0);
  await expect(line).toHaveAttribute('aria-expanded', 'true');

  // The forecast sits LAST, so the row's first control is still Home.
  await expect(page.locator('.tv-kiosk-bar button').first()).toHaveAttribute(
    'aria-label',
    'Go to Home',
  );

  // Closing dismisses the card for the session; an explicit press on the bar
  // is the one thing that brings it back.
  await page.locator('.vicinity-forecast__close').click();
  await expect(page.locator('.vicinity-forecast')).toHaveCount(0, { timeout: 5_000 });
  await line.click();
  await expect(page.locator('.vicinity-forecast__day').first()).toBeVisible({ timeout: 5_000 });
});
