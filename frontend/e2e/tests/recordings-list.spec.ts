import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';
import { seedOpfsFiles } from '../fixtures/opfs-recordings';

/**
 * The recordings library is local-first: finished captures live in this
 * browser's OPFS directory `iptv-recordings/` (WebCodecsHlsRecordingService
 * writes them; LocalIptvRecordingsService lists them). The jar-era
 * /iptv/recordings/history endpoint was retired with the jar, so the data is
 * seeded into OPFS — not mocked over HTTP.
 */

/** Descriptive file names carry show/channel metadata (recording-filename.util.ts). */
const MORNING_NEWS_1 = 'Morning News__News Channel_20260901_1200.mp4';
const MORNING_NEWS_2 = 'Morning News__News Channel_20260902_1200.mp4';
const LATE_NIGHT_1 = 'Late Night Talk__Talk TV_20260902_2300.mp4';

test.describe('IPTV recordings library', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
  });

  test('groups recordings by show title with episode counts', async ({ page }) => {
    await seedOpfsFiles(page, [MORNING_NEWS_1, MORNING_NEWS_2, LATE_NIGHT_1]);
    await page.goto('/iptv/recordings');

    // The header is a styled <p class="recordings-page-title">, not a heading.
    // Its text became "Now Playing" when the DVR-retention panel landed under
    // it (77b35e7); the old "Available Recordings" no longer exists anywhere.
    await expect(page.locator('.recordings-page-title', { hasText: 'Now Playing' })).toBeVisible();

    const morningNews = page.locator('.show-tile').filter({ hasText: 'Morning News' });
    const lateNight = page.locator('.show-tile').filter({ hasText: 'Late Night Talk' });

    await expect(morningNews.locator('.show-title')).toHaveText('Morning News');
    await expect(morningNews.locator('.show-episodes-count')).toHaveText('2 episodes');
    await expect(lateNight.locator('.show-episodes-count')).toHaveText('1 episode');
  });

  test('drills into a show and starts playback of a recording', async ({ page }) => {
    await seedOpfsFiles(page, [MORNING_NEWS_1, MORNING_NEWS_2]);
    await page.goto('/iptv/recordings');

    await page.locator('.show-tile').filter({ hasText: 'Morning News' }).click();

    // Episodes view replaces the show grid.
    await expect(page.getByRole('heading', { name: 'Morning News' })).toBeVisible();
    await expect(page.locator('.episode-tile')).toHaveCount(2);
    await expect(page.getByRole('button', { name: /Back to shows/ })).toBeVisible();

    // Playback resolves the OPFS file to a blob: URL in the in-page player.
    await page.locator('.episode-tile').first().getByRole('button', { name: 'Play' }).click();
    await expect(page.locator('.iptv-modal-overlay')).toBeVisible();
    await expect(page.locator('video.iptv-video-player')).toHaveAttribute('src', /^blob:/);
  });

  test('going back from a show returns to the grouped grid', async ({ page }) => {
    await seedOpfsFiles(page, [MORNING_NEWS_1, LATE_NIGHT_1]);
    await page.goto('/iptv/recordings');

    await page.locator('.show-tile').filter({ hasText: 'Late Night Talk' }).click();
    await expect(page.getByRole('heading', { name: 'Late Night Talk' })).toBeVisible();

    await page.getByRole('button', { name: /Back to shows/ }).click();

    await expect(page.locator('.show-tile')).toHaveCount(2);
    await expect(page.getByRole('heading', { name: 'Late Night Talk' })).toHaveCount(0);
  });

  test('shows an empty state when no recordings exist', async ({ page }) => {
    await seedOpfsFiles(page, []);
    await page.goto('/iptv/recordings');

    // Both the page's own grid and the embedded local-recordings panel render
    // their empty states; the page-level text is the authoritative one.
    await expect(page.getByText('No recordings available.')).toBeVisible();
  });

  test('deleting a recording removes it from the library', async ({ page }) => {
    await seedOpfsFiles(page, [MORNING_NEWS_1, LATE_NIGHT_1]);
    await page.goto('/iptv/recordings');

    page.on('dialog', (dialog) => void dialog.accept());
    await page.locator('.show-tile').filter({ hasText: 'Morning News' }).click();
    // Housekeeping actions (Delete among them) live behind the per-episode
    // drawer: a tile shows only Play and Details on purpose.
    await page.locator('.episode-tile').first().getByRole('button', { name: /Details/ }).click();
    await page.locator('.episode-tile').first().getByRole('button', { name: 'Delete' }).click();

    // The grid refreshes: the show disappears once its only episode is gone.
    await expect(page.locator('.show-tile').filter({ hasText: 'Morning News' })).toHaveCount(0);
  });
});
