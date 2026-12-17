import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';
import { seedLocalMedia } from '../fixtures/local-media';

/**
 * Radio recordings library — now entirely local.
 *
 * Tracks are this browser's OPFS radio recordings (LocalRadioRecordingService
 * → IndexedDB `radio-recordings` + OPFS blobs); playlists live in
 * localStorage (`radio-playlists-local`). The thedoreyclient library API
 * (/radio/library/*) no longer exists, so these specs exercise the local
 * flows: seeded IndexedDB rows render as track cards, and playlist
 * create/edit/delete round-trips through localStorage.
 */

const RECORDINGS = [
  {
    id: 'rec-1',
    stationUuid: 'uuid-1',
    stationName: 'Jazz Cats',
    fileName: 'jazz-cats-session.webm',
    durationSeconds: 305,
    sizeBytes: 1_234_567,
    createdAt: '2026-09-01T10:00:00.000Z',
  },
  {
    id: 'rec-2',
    stationUuid: 'uuid-2',
    stationName: 'Synthetic Waves',
    fileName: 'synth-set.webm',
    durationSeconds: 234,
    sizeBytes: 987_654,
    createdAt: '2026-09-02T10:00:00.000Z',
  },
];

const PLAYLISTS_KEY = 'radio-playlists-local';

test.describe('Radio recordings library', () => {
  // Playlist flows (selection → save → form reset → delete) touch async OPFS
  // loads plus localStorage; give them extra retries.
  test.describe.configure({ retries: 3 });

  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    // Tracks come from the app's own IndexedDB store.
    await seedLocalMedia(page, { 'radio-recordings': RECORDINGS });
    // Start with one saved playlist.
    await page.addInitScript(
      ([key, playlists]) => {
        localStorage.setItem(key, playlists);
      },
      [PLAYLISTS_KEY, JSON.stringify([
        { id: 'p-1', name: 'Morning Mix', description: 'For the commute', trackIds: ['rec-1', 'rec-2'], createdAt: '2026-09-03T09:00:00.000Z' },
      ])],
    );
  });

  test('lists recorded tracks and existing playlists', async ({ page }) => {
    await page.goto('/radio/recordings');

    await expect(page.getByRole('heading', { name: 'Recorded Songs and Playlists' })).toBeVisible();
    await expect(page.getByText('2 items')).toBeVisible();
    const trackList = page.locator('.rr-track-list');
    await expect(trackList.locator('.rr-track-card').filter({ hasText: 'Jazz Cats' })).toBeVisible();
    await expect(trackList.locator('.rr-track-card').filter({ hasText: 'Synthetic Waves' })).toBeVisible();

    const morningMix = page.locator('.rr-playlist-card').filter({ hasText: 'Morning Mix' });
    await expect(morningMix).toBeVisible();
    await expect(morningMix.getByText('2 tracks')).toBeVisible();
    // Playlist preview lists "<artist> - <title>" per track (title = station
    // name for local recordings).
    await expect(morningMix.getByText('Jazz Cats - Jazz Cats')).toBeVisible();
  });

  test('filters tracks by search query', async ({ page }) => {
    await page.goto('/radio/recordings');

    await page.getByPlaceholder('Search artist, title, genre...').fill('Jazz');

    await expect(page.locator('.rr-track-card')).toHaveCount(1);
    await expect(page.locator('.rr-track-card').filter({ hasText: 'Jazz Cats' })).toBeVisible();
    await expect(page.locator('.rr-track-card').filter({ hasText: 'Synthetic Waves' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Clear Filters' }).click();
    await expect(page.locator('.rr-track-card')).toHaveCount(2);
  });

  test('filters tracks by artist dropdown', async ({ page }) => {
    await page.goto('/radio/recordings');

    await page.getByLabel('Filter tracks by artist').selectOption('Synthetic Waves');

    await expect(page.locator('.rr-track-card')).toHaveCount(1);
    await expect(page.locator('.rr-track-card').filter({ hasText: 'Synthetic Waves' })).toBeVisible();
  });

  test('creates a playlist from selected tracks', async ({ page }) => {
    await page.goto('/radio/recordings');

    await page.locator('.rr-track-card').filter({ hasText: 'Jazz Cats' }).locator('input[type="checkbox"]').check();
    await page.locator('.rr-track-card').filter({ hasText: 'Synthetic Waves' }).locator('input[type="checkbox"]').check();
    await page.getByLabel('Playlist name').fill('Road Trip');
    await page.getByLabel('Description').fill('Long drives');

    await page.getByRole('button', { name: 'Save Playlist' }).click();

    const roadTrip = page.locator('.rr-playlist-card').filter({ hasText: 'Road Trip' });
    await expect(roadTrip).toBeVisible();
    await expect(roadTrip.getByText('2 tracks')).toBeVisible();

    // Composer resets after save.
    await expect(page.getByLabel('Playlist name')).toHaveValue('');
    await expect(page.locator('.rr-playlist-card')).toHaveCount(2);
  });

  test('editing a playlist pre-fills the composer', async ({ page }) => {
    await page.goto('/radio/recordings');

    await page.locator('.rr-playlist-card').filter({ hasText: 'Morning Mix' }).getByRole('button', { name: 'Edit' }).click();

    await expect(page.getByRole('heading', { name: 'Edit Playlist' })).toBeVisible();
    await expect(page.getByLabel('Playlist name')).toHaveValue('Morning Mix');
    await expect(page.getByLabel('Description')).toHaveValue('For the commute');
  });

  test('deletes a playlist from localStorage', async ({ page }) => {
    await page.goto('/radio/recordings');

    await page.locator('.rr-playlist-card').filter({ hasText: 'Morning Mix' }).getByRole('button', { name: 'Delete' }).click();

    await expect(page.locator('.rr-playlist-card')).toHaveCount(0);
    const stored = await page.evaluate((key) => localStorage.getItem(key), PLAYLISTS_KEY);
    expect(JSON.parse(stored ?? '[]')).toEqual([]);
  });
});
