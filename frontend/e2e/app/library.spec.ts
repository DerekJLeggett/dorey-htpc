import { expect, test } from '@playwright/test';

// Integration checks against an indexed Minime library, with progress writes isolated.
for (const width of [1440,390]) {
  test.describe('My Library at '+width,()=>{
    test.use({viewport:{width,height:844},hasTouch:width===390,isMobile:width===390});
    test.beforeEach(async({page})=>{
      await page.route('**/__lan/ipc/favorite_set',r=>r.fulfill({json:null}));
      await page.goto('/',{waitUntil:'domcontentloaded'});
      await page.locator(width===390?'.phone-more':'[data-header-menu-toggle]').click();
      await page.getByRole('menuitem',{name:'My Library'}).click();
      await expect(page.locator('app-library header button')).toBeEnabled();
      await expect(page.locator('app-library .tile').first()).toBeVisible();
    });
    test('search, filters and recording playback',async({page})=>{
      const library = page.locator('app-library');
      const first = library.locator('.tile').first();
      await library.locator('nav button').filter({hasText:'TV shows'}).click();
      await first.click();
      const title = await library.locator('h2').innerText();
      await expect(library.locator('article a').first()).toHaveAttribute('href',/at=\d+/);
      await page.keyboard.press('Escape');
      await expect(first).toBeFocused();
      await library.getByRole('searchbox').fill(title);
      await library.getByRole('button',{name:'Filters',exact:true}).click();
      await library.getByLabel('Source',{exact:true}).selectOption('DVR');
      await expect(library.locator('.tile strong').first()).toHaveText(title);
      expect(await page.evaluate(()=>document.querySelector('main')!.scrollWidth)).toBeLessThanOrEqual(width);
      await first.click();
      await library.locator('article a').first().click();
      await expect.poll(()=>page.locator('.iptv-video-player').evaluate((v:HTMLVideoElement)=>v.currentTime)).toBeGreaterThan(0);
    });
    test('title groups retain separate airing links and episode search',async({page})=>{
      const library = page.locator('app-library');
      const group = library.locator('.tile').filter({hasText:/\d+ recordings/}).first();
      await library.locator('nav button').filter({hasText:'TV shows'}).click();
      await group.click();
      const links = await library.locator('article a').evaluateAll(nodes=>nodes.map(a=>a.getAttribute('href')));
      expect(new Set(links).size).toBeGreaterThan(1);
      const episode = await library.locator('article strong').first().innerText();
      await page.keyboard.press('Escape');
      await library.getByRole('searchbox').fill(episode);
      await expect(library.locator('.tile').first()).toBeVisible();
      await library.locator('.tile').first().click();
      await expect(library.locator('article strong').first()).toHaveText(episode);
    });
    test('music pagination and playback',async({page})=>{
      const library = page.locator('app-library');
      await library.locator('nav button').filter({hasText:'Music'}).click();
      await library.locator('.more').click();
      await expect(library.locator('.tile')).toHaveCount(48);
      await library.locator('.tile').first().click();
      await library.getByRole('link',{name:'Play track'}).click();
      await expect.poll(()=>page.locator('.ml-audio').evaluate((a:HTMLAudioElement)=>a.currentTime)).toBeGreaterThan(0);
    });
    test('opens the selected Steam game',async({page})=>{
      const library = page.locator('app-library');
      await library.locator('nav button').filter({hasText:'Games'}).click();
      await library.locator('.tile').first().click();
      const title = await library.locator('h2').innerText();
      await library.getByRole('link',{name:'Open in Gaming'}).click();
      await expect(page.locator('.steam-detail')).toContainText(title);
    });
  });
}
