import { expect, test } from '@playwright/test';

// Requires a LAN library with scheduled and completed recordings.
for (const width of [1440,390]) {
  test.describe('DVR at '+width,()=>{
    test.use({viewport:{width,height:844},hasTouch:width===390,isMobile:width===390});
    test('schedule, alternate airings and storage planning',async({page})=>{
      await page.route(/ipc\/dvr_(move_airing|schedule_create|schedule_set_status)/,
        route=>route.fulfill({status:409,body:'Test rejection'}));
      await page.goto('/dvr',{waitUntil:'domcontentloaded'});
      const planner = page.locator('app-dvr-planner');
      const fit = async()=>expect(await page.locator('main').evaluate(el=>el.scrollWidth)).toBeLessThanOrEqual(width);
      const row = planner.locator('article').filter({hasText:'Other airings'}).first();
      await expect(row).toBeVisible();
      await fit();
      const title = await row.locator('strong').innerText();
      await planner.getByRole('searchbox').fill(title);
      await expect(row.locator('strong')).toHaveText(title);
      await row.getByRole('button').click();
      const dialog = planner.getByRole('dialog');
      await expect(dialog.locator('h2')).toHaveText(title);
      await expect(dialog).not.toContainText('Checking the guide');
      await expect(dialog).not.toContainText('Guide unavailable');
      await dialog.getByLabel('Close other airings').click();
      await planner.getByText('Attention',{exact:true}).click();
      await expect(planner.getByText('Scheduling conflicts')).toBeVisible();
      await fit();
      await planner.getByText('Storage',{exact:true}).click();
      await expect(planner.locator('progress')).toBeVisible();
      await expect(planner.locator('select')).toHaveValue('10');
      await planner.locator('select').selectOption('50');
      await fit();
      const file = planner.locator('article').first();
      await file.getByRole('checkbox').check();
      await expect(planner.locator('.tools strong')).not.toContainText('0.00 GiB');
      await file.getByRole('button').click();
      await expect(file.getByRole('checkbox')).toBeDisabled();
      await expect(planner.locator('.tools strong')).toContainText('0.00 GiB');
      await file.getByRole('button').click();
      await expect(file.getByRole('checkbox')).toBeEnabled();
    });
  });
}
