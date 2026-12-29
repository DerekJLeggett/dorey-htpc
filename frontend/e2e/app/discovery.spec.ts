import { expect, test } from '@playwright/test';

// Integration checks for an indexed LAN library. Each test gets fresh browser storage.
for (const width of [1440,390]) {
  test.describe('Discovery at '+width,()=>{
    test.use({viewport:{width,height:844},hasTouch:width===390,isMobile:width===390});
    test('global search, suggestions and profile-local recent searches',async({page})=>{
      await page.goto('/',{waitUntil:'domcontentloaded'});
      const hub = page.locator('app-media-hub');
      const first = hub.locator('.recent-shows .caption b').first();
      await expect(first).toBeVisible();
      const title = await first.innerText();
      await page.keyboard.press('Control+k');
      const field = hub.getByRole('searchbox');
      await expect(field).toBeFocused();
      await field.fill(title.slice(0,Math.max(1,title.length-2)));
      const hint = hub.getByRole('group',{name:'Suggestions'}).getByRole('button',{name:title,exact:true});
      await hint.click();
      await expect(field).toHaveValue(title);
      await hub.getByRole('group',{name:'Search sources'}).getByRole('button',{name:'Recordings'}).click();
      await expect(hub.locator('.tiles .caption b').first()).toHaveText(title);
      expect(await page.locator('main').evaluate(el=>el.scrollWidth)).toBeLessThanOrEqual(width);
      await page.reload({waitUntil:'domcontentloaded'});
      await field.click();
      const history = hub.getByRole('group',{name:'Recent searches'});
      await expect(history).toContainText(title);
      await history.getByText('Clear history').click();
      await expect(history).toHaveCount(0);
    });

    test('returns only short enough recordings and clears with Back',async({page})=>{
      await page.goto('/',{waitUntil:'domcontentloaded'});
      const hub = page.locator('app-media-hub');
      const field = hub.getByRole('searchbox');
      await expect(hub.locator('.recent-shows')).toBeVisible();
      await field.fill('unwatched movies under 120 minutes');
      const times = hub.locator('.tiles .runtime');
      await expect(times.first()).toBeVisible();
      const durations = await times.allTextContents();
      expect(durations.every(t=>!/[2-9]h/.test(t))).toBe(true);
      await field.press('Escape');
      await expect(hub.locator('.recent-shows')).toBeVisible();
    });
  });
}
