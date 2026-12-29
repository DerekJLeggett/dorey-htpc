import { expect, test } from '@playwright/test';

// Keep layout writes out of the household's real profile during deployment checks.
test('remote can reorder, save and cancel changes to the homepage', async ({ page }) => {
  let layout: string | undefined;
  await page.route(/\/__lan\/ipc\/(favorites_list|favorite_set)$/, async route => {
    const args = route.request().postDataJSON();
    if (args.kind !== 'home-layout-v1') return route.continue();
    if (route.request().url().endsWith('/favorite_set')) {
      layout = args.name;
      return route.fulfill({ json: null });
    }
    return route.fulfill({ json: layout ? [{ station_id: 'layout', name: layout }] : [] });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const customize = page.getByRole('button', { name: 'Customize home' });
  const editor = page.locator('dialog.home-editor');
  await customize.press('Enter');
  await expect(editor).toBeVisible();
  await page.keyboard.press('ArrowDown');
  const feature = editor.getByRole('button', { name: 'Featured recordings' });
  await expect(feature).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  const up = editor.getByRole('button', { name: 'Move Recently recorded up' });
  await expect(up).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(up).toHaveAttribute('aria-disabled', 'true');
  await expect(up).toBeFocused();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => layout).toBeTruthy();
  await page.evaluate(() => localStorage.removeItem('thedorey.home.v1.1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.customize')).toBeVisible();
  await expect(page.locator('.cinema')).toHaveCount(0);
  await customize.click();
  await expect(feature).toHaveAttribute('aria-pressed', 'false');
  await expect(up).toHaveAttribute('aria-disabled', 'true');
  await editor.getByRole('button', { name: 'Reset' }).click();
  await page.keyboard.press('Escape');
  await expect(editor).not.toBeVisible();
  await expect(customize).toBeFocused();
  await expect(page.locator('.cinema')).toHaveCount(0);
  await customize.click();
  await editor.getByRole('button', { name: 'Reset' }).click();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.cinema')).toBeVisible();
});

test.describe('Phone navigation', () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true });
  test('fits a narrow screen and reaches all sections from the bottom bar', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const nav = page.locator('.gh-nav');
    await expect(nav.locator('.gh-tab:visible')).toHaveCount(5);
    await expect(page.locator('app-media-hub')).toBeVisible();
    expect(await page.locator('main').evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    for (const path of ['iptv', 'radio', 'podcasts', 'music', 'gaming', 'youtube', 'feeds', 'about']) {
      const mainTab = nav.locator(`[href="/${path}"]`);
      if (await mainTab.isVisible()) {
        await mainTab.tap();
      } else {
        await nav.locator('.phone-more').tap();
        await page.locator(`.phone-sections [href="/${path}"]`).tap();
      }
      await expect(page).toHaveURL('/' + path);
    }
    await nav.locator('.phone-home').tap();
    await expect(page.locator('app-media-hub')).toBeVisible();
  });
});
