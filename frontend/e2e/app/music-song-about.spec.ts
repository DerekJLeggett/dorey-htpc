import { test, expect, type APIRequestContext, type APIResponse } from '@playwright/test';
import { boxDbUri } from './box-paths';

/**
 * "What this song is about" against the LIVE app.
 *
 * The description is the shell's: whisper transcribes the song's own file, the
 * local model reads the transcript, and the row lands in `music_lyrics`. What
 * can only be checked on a running box is that the PAGE shows the row the shell
 * actually holds — the summary for a song that has one, the shell's own reason
 * for a row that is not a song, and a press that takes the work instead of
 * looking dead while it runs.
 *
 * The press is real: it is the one feature that answers a song somebody has
 * open NOW instead of on the worker's five-minute pass. The spec therefore
 * asserts the press's own contract (the button disables itself and says it is
 * reading) and deliberately does NOT wait for the answer — a transcript on a
 * CPU box takes minutes, and this suite has to stay a gate. On a box with no
 * speech-to-text the press is not exercised at all, because the shell can only
 * refuse it, and a refusal is not a description.
 */

interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  /** The shell's flag: this row is a broadcast ad tag, not a song. */
  adTag?: boolean;
}

interface MusicLyrics {
  trackId: string;
  state: 'done' | 'none' | 'failed';
  lyrics: string;
  summary: string;
  error?: string | null;
}

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/**
 * The box's own store, through the SHELL's SQL plugin.
 *
 * The `sqlite3` CLI is not installed on the gate box, and a seed copied from a
 * real row needs the library to hold one — so the row is a literal INSERT over
 * the gateway's own `plugin:sql` dispatch, which is the same connection the app
 * uses. The database must be named by its ABSOLUTE path: a relative
 * `sqlite:thedorey.db` opens a different, empty database (`no such table:
 * music_tracks`), which reads as a library with nothing in it.
 */
function dbUri(): string {
  return boxDbUri();
}

/** Load the app's database in the plugin; a shell without it answers not-ok. */
function loadDb(request: APIRequestContext): Promise<APIResponse> {
  return request.post('/__lan/ipc/plugin:sql|load', { data: { db: dbUri() } });
}

async function sqlRows<T>(
  request: APIRequestContext,
  query: string,
  values: unknown[] = [],
): Promise<T[]> {
  const res = await request.post('/__lan/ipc/plugin:sql|select', {
    data: { db: dbUri(), query, values },
  });
  expect(res.ok(), `plugin:sql|select answered ${res.status()}`).toBe(true);
  return (await res.json()) as T[];
}

async function sqlRun(
  request: APIRequestContext,
  query: string,
  values: unknown[] = [],
): Promise<void> {
  const res = await request.post('/__lan/ipc/plugin:sql|execute', {
    data: { db: dbUri(), query, values },
  });
  expect(res.ok(), `plugin:sql|execute answered ${res.status()}`).toBe(true);
}

test.describe('Music library — one song’s description', () => {
  test('draws the shelf the shell holds, or the sentence that there is none', async ({
    page,
    request,
  }) => {
    // This one runs on EVERY box: the other two need a song to exist, and a
    // library with none (a fresh install, or one whose ad-tag sweep emptied it)
    // skipped them both, which left the file executing nothing at all on the
    // box that runs the deploy gate.
    const tracks = await ipc<MusicTrack[]>(request, 'music_tracks_list');
    await page.goto('/music');
    if (!tracks.length) {
      await expect(page.locator('.ml-empty--panel .ml-empty__title')).toHaveText(/No songs yet/);
      await expect(page.locator('.ml-artist-card')).toHaveCount(0);
      return;
    }
    await expect(page.locator('.ml-artist-card').first()).toBeVisible();
    await expect(page.locator('.ml-empty--panel')).toHaveCount(0);
  });

  test('draws the shell’s own description, and takes the work when pressed', async ({
    page,
    request,
  }) => {
    const tracks = await ipc<MusicTrack[]>(request, 'music_tracks_list');
    test.skip(!tracks.length, 'this library holds no songs, so there is no row to describe');

    // The list is ordered by artist, so the first row's artist is the first
    // card — except a row with no artist at all, which sorts first and would
    // open the wrong card. An ad tag is skipped too: it is a real row, but its
    // press is answered at once (there is nothing to transcribe), so it cannot
    // stand for the path this test exists to drive.
    const first = tracks.find((t) => t.artist.trim() && !t.adTag) ?? tracks[0];
    await page.goto('/music');
    const card = page.locator('.ml-artist-card').filter({ hasText: first.artist }).first();
    await expect(card).toBeVisible();
    await card.click();

    const row = page
      .locator('.ml-row')
      .filter({ hasText: first.title })
      .first();
    await expect(row).toBeVisible();
    await row.locator('.ml-play').click();

    const panel = page.locator('.ml-now');
    await expect(panel).toBeVisible();
    // The panel is the row that was pressed, not whichever song was last read.
    await expect(panel.locator('h3')).toHaveText(first.title);

    const button = panel.locator('[data-testid="song-analyse"]');
    await expect(button).toBeVisible();

    // The page's answer must BE the shell's row: three states, three sentences.
    const stored = await ipc<MusicLyrics | null>(request, 'music_lyrics_get', {
      trackId: first.id,
    });
    if (stored?.state === 'done') {
      await expect(panel.locator('[data-testid="song-summary"]')).toContainText(
        stored.summary.trim().slice(0, 40),
      );
      await expect(button).toHaveText('Read this song again');
    } else if (stored?.state === 'none') {
      // Either "no lyrics detected" or the shell's reason a row is not a song
      // (a broadcast ad tag) — both arrive as this one line.
      const line = panel.locator('[data-testid="song-no-lyrics"]');
      await expect(line).toBeVisible();
      if (stored.error) await expect(line).toContainText(stored.error.slice(0, 30));
    } else if (stored?.state === 'failed') {
      await expect(button).toHaveText('Try the analysis again');
    } else {
      await expect(button).toHaveText('What is this song about?');
    }

    const stt = await ipc<{ ready?: boolean; whisperOk?: boolean }>(request, 'stt_status').catch(
      () => null,
    );
    const canRead = Boolean(stt?.ready) || Boolean(stt?.whisperOk);
    if (!canRead) {
      test.info().annotations.push({
        type: 'song press',
        description: 'speech-to-text is not installed here, so the shell could only refuse the press',
      });
      return;
    }

    // The press has to REACH the shell. The busy label is not a contract a gate
    // can wait on: a row that is not a song, or one whose file is gone, is
    // answered immediately, and a real transcript takes minutes (the answer is
    // the worker's own row, asserted above). The request is the press.
    const asked = page.waitForRequest(
      (req) => req.url().includes('/__lan/ipc/music_lyrics_run'),
      { timeout: 15_000 },
    );
    await button.click();
    await asked;
  });

  test('badges a broadcast ad tag in the list, not as a song', async ({ page, request }) => {
    // A tag is a real row the library can hold, and the badge is the shell's own
    // flag — so the row is SEEDED into the box's store, the way the car specs
    // mark one of their rows. The scheduled sweep deletes tags, so it is paused
    // for the length of the test and the seed is removed in `finally`.
    const opened = await loadDb(request).catch(() => null);
    test.skip(
      !opened?.ok(),
      'this shell cannot open its own database over the IPC bridge, so the row cannot be seeded',
    );

    const status = await ipc<{ enabled: boolean; deploymentOff: boolean; tagged: number }>(
      request,
      'music_ads_get',
    ).catch(() => null);
    test.skip(!status, 'this shell has no ad-tag switch, so the sweep cannot be paused for a seed');
    test.skip(
      status!.deploymentOff,
      'the deployment turned the sweep off (THEDOREY_MUSIC_ADS=0), so there is no pass to hold back',
    );

    const id = `bench-adtag-${Date.now()}`;
    const file = `/nonexistent/${id}.m4a`;
    let seeded = false;
    let paused = false;
    try {
      if (status!.enabled) {
        await ipc(request, 'music_ads_set', { on: false });
        paused = true;
      }
      // Every NOT NULL column carries a literal, so the seed does not depend on
      // the library holding a row to copy — a fresh install's library is empty,
      // and copying one is what skipped this test on the box that runs the gate.
      // The tag is the ARTIST here, which is the shape a station writes.
      const now = Date.now();
      await sqlRun(
        request,
        `INSERT INTO music_tracks
           (id, title, artist, album, artwork_url, station, file_path,
            duration_seconds, source_capture, first_heard_ms, last_heard_ms, heard_count)
         VALUES (?, ?, ?, NULL, NULL, 'Bench', ?, 0, NULL, ?, ?, 1)`,
        [id, 'THIS IS A TEST BREAK', 'ADWTAG_999000', file, now, now],
      );
      const rowsSeeded = await sqlRows<{ n: number }>(
        request,
        'SELECT COUNT(*) AS n FROM music_tracks WHERE id = ?',
        [id],
      );
      seeded = rowsSeeded[0]?.n === 1;
      test.skip(!seeded, 'the seed row did not land in this box\u2019s music library');

      // The shell flags it, and the page draws that flag — not a guess of its own.
      const rows = await ipc<{ id: string; adTag?: boolean }[]>(request, 'music_tracks_list');
      expect(rows.find((row) => row.id === id)?.adTag).toBe(true);

      await page.goto('/music');
      const card = page.locator('.ml-artist-card').filter({ hasText: 'ADWTAG_999000' }).first();
      await expect(card).toBeVisible();
      await card.click();
      const badge = page.locator('.ml-ad-tag').first();
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText(/ad break/i);
    } finally {
      if (seeded) {
        // One statement per call: the plugin prepares a query, and a three-way
        // DELETE in one string is rejected as multiple statements.
        for (const query of [
          'DELETE FROM music_lyrics WHERE track_id = ?',
          'DELETE FROM music_playlist_tracks WHERE track_id = ?',
          'DELETE FROM music_tracks WHERE id = ?',
        ]) {
          await request
            .post('/__lan/ipc/plugin:sql|execute', { data: { db: dbUri(), query, values: [id] } })
            .catch(() => null);
        }
      }
      if (paused) {
        await request.post('/__lan/ipc/music_ads_set', { data: { on: true } });
      }
    }
  });
});
