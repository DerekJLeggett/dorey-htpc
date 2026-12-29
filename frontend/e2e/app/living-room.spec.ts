import { expect, test } from '@playwright/test';

for (const width of [1440, 390]) {
  test.describe('Living room at ' + width, () => {
    test.use({viewport: {width, height: 844}, hasTouch: width === 390});
    test('display settings persist on this device', async ({page}) => {
      await page.goto('/', {waitUntil: 'domcontentloaded'});
      await page.locator(width === 390 ? '.phone-more' : 'button[aria-label="More"]').click();
      await page.getByText('TV display settings', {exact: true}).click();
      await page.getByRole('button', {name: '2%', exact: true}).click();
      await page.getByRole('button', {name: 'Close TV display settings'}).click();
      await page.reload({waitUntil: 'domcontentloaded'});
      await expect(page.locator('html')).toHaveClass(/living-room/);
      await expect(page.locator('html')).toHaveCSS('--tv-inset', '2vw');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });

    test('music continues when browsing and leaves room for the phone nav', async ({page}) => {
      await page.goto('/music', {waitUntil: 'domcontentloaded'});
      await page.locator('.ml-artist-card').first().click();
      await page.locator('.ml-play').first().click();
      const position = (selector: string) => page.locator(selector).evaluate((el: HTMLMediaElement) => el.currentTime);
      await expect.poll(() => position('.ml-audio')).toBeGreaterThan(1);
      const start = await position('.ml-audio');
      await page.locator('.gh-tab[href="/podcasts"]').click();
      await expect.poll(() => position('.deck audio')).toBeGreaterThan(start);
      if (width === 390) {
        const main = await page.locator('main').boundingBox();
        const bar = await page.locator('.deck').boundingBox();
        const nav = await page.locator('.gh-nav').boundingBox();
        expect(Math.abs(main!.y + main!.height - bar!.y)).toBeLessThan(2);
        expect(bar!.y + bar!.height).toBeLessThanOrEqual(nav!.y + 1);
      }
      // The weather pill is loaded asynchronously and floats above the page.
      if (width === 390) await page.locator('.vicinity-forecast__pill').waitFor({timeout: 8000}).catch(() => {});
      await page.locator('.deck .title').click();
      await page.getByLabel('Playback speed').selectOption('1.25');
      await expect(page.locator('.deck audio')).toHaveJSProperty('playbackRate', 1.25);
      await page.getByRole('button', {name: 'Stop playback', exact: true}).click();
    });

    test('recording details and persistent transport', async ({page}) => {
      // Use real recordings but leave the viewer's Continue Watching history untouched.
      await page.route('**/__lan/ipc/favorite_set', route => route.fulfill({json: null}));
      await page.goto('/', {waitUntil: 'domcontentloaded'});
      await page.locator('.recent-shows .info').first().click();
      await expect(page.locator('#detail-title')).not.toBeEmpty();
      await page.locator('.detail .actions a').click();
      await expect.poll(() => page.locator('.iptv-video-player').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
      await page.locator('.dock-recording').click();
      const video = page.locator('.deck video');
      await expect(video).toBeVisible();
      await page.locator('.gh-tab[href="/podcasts"]').click();
      await expect(page.locator('.pb-pagemodes')).toBeVisible();
      const time = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(time);
      await page.locator('.deck .play').click();
      await expect(video).toHaveJSProperty('paused', true);
      await page.locator('.deck .title').click();
      await expect(page.locator('.deck.large')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.deck.large')).toHaveCount(0);
      await page.getByRole('button', {name: 'Stop playback', exact: true}).click();
      await expect(video).toHaveCount(0);
    });
  });
}
