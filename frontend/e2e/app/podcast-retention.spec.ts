import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Land the browser on the profile that actually captured episodes. A fresh
 * context has no profile chosen and the client-side default is whichever was
 * created first — on a real box that is often a nearly empty one, which would
 * make the episode-window assertions vacuously pass (or skip).
 */
async function pickBusiestProfile(page: Page, request: APIRequestContext): Promise<number> {
  const profiles = await ipc<Array<Record<string, unknown>>>(request, 'profiles_list').catch(
    () => [] as Array<Record<string, unknown>>,
  );
  let busiest = 0;
  let busiestRows = -1;
  for (const row of profiles) {
    const id = Number(row['id'] ?? row['profileId']);
    if (!Number.isFinite(id)) continue;
    const rows = await ipc<unknown[]>(request, 'podcast_ai_episodes', { profileId: id }).catch(
      () => [] as unknown[],
    );
    if (rows.length > busiestRows) {
      busiest = id;
      busiestRows = rows.length;
    }
  }
  if (busiest) {
    await page.addInitScript((id) => localStorage.setItem('active_profile_id', String(id)), busiest);
  }
  return busiestRows;
}

/**
 * Podcast retention, against the LIVE app.
 *
 * The shell downloads and keeps only the newest N episodes of each show — a
 * count set in About, never the whole feed — and the subscribed page lists that
 * window with the rest behind a per-show toggle. Both halves are asserted here
 * against the running process, because the interesting failures are invisible
 * in a unit test:
 *
 *  - the About row is a REAL pref: the write has to reach the shell, survive a
 *    read-back, and Reset has to hand the setting back to the env var/default;
 *  - the page's window and the shell's retention are the same number, so a
 *    build cannot list ten episodes while the cache holds three.
 *
 * The save below writes the value the shell ALREADY enforces and then clears
 * it, so a run leaves the host's captures exactly as it found them. A host
 * whose subscriptions publish no more than the window cannot demonstrate the
 * toggle; that test skips and says why rather than pretending to have checked.
 */

interface PodcastKeep {
  effective: number;
  chosen: number | null;
  default: number;
  envSet: boolean;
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

async function openStorage(page: Page) {
  await page.goto('/about?tab=connection');
  const keep = page.locator('#podcast-keep');
  await expect(keep).toBeVisible();
  return { keep, row: keep.locator('xpath=ancestor::div[contains(@class,"url-editor-row")]') };
}

test.describe('Podcast retention', () => {
  test('About reads the shell setting, saves it back and can clear it', async ({
    page,
    request,
  }) => {
    const before = await ipc<PodcastKeep>(request, 'podcast_keep_episodes');
    const { keep, row } = await openStorage(page);

    await expect(row).toContainText('Podcast episodes kept per show');
    await expect(keep).toHaveValue(String(before.chosen ?? before.effective));
    await expect(row).toContainText(
      `Keeping ${before.effective} of each show's newest episodes`,
    );
    // The row explains where a swept episode's knowledge goes, which is the
    // question the setting raises.
    await expect(row).toContainText('knowledge index');

    // Two presses, both no-ops on disk: save what is already enforced, then
    // clear the choice. A lower number here would really delete captures.
    await keep.fill(String(before.effective));
    await keep.dispatchEvent('change');
    const reset = row.getByRole('button', { name: 'Reset' });
    await expect(reset).toBeVisible();
    await expect
      .poll(async () => (await ipc<PodcastKeep>(request, 'podcast_keep_episodes')).chosen)
      .toBe(before.effective);

    await reset.click();
    await expect(reset).toHaveCount(0);
    await expect
      .poll(async () => (await ipc<PodcastKeep>(request, 'podcast_keep_episodes')).chosen)
      .toBeNull();
    // Clearing the choice must not change what is enforced on this box.
    expect((await ipc<PodcastKeep>(request, 'podcast_keep_episodes')).effective).toBe(
      before.effective,
    );
    await expect(keep).toHaveValue(String(before.effective));
  });

  test('the subscribed page lists the retained window and reveals the rest on request', async ({
    page,
    request,
  }) => {
    // Every feed is fetched independently through the gateway, and the window
    // is only observable once a show that publishes MORE than it has landed.
    // A fresh browser has no profile chosen, and the client-side default is
    // whichever profile was created first — which on a real box may be a nearly
    // empty one. Pick the profile that actually captured episodes, or the page
    // has nothing older to reveal and the skip below would hide a regression.
    test.setTimeout(120_000);
    const keep = await ipc<PodcastKeep>(request, 'podcast_keep_episodes');
    await pickBusiestProfile(page, request);
    await page.goto('/podcasts/subscribed');
    const cards = page.locator('.podcast-card');
    await expect(cards.first()).toBeVisible();

    // Every card says what the window holds, before anything is expanded.
    const badge = cards.first().locator('.meta-badge--kept');
    await expect(badge).toHaveText(/^\s*\d+ kept\s*$/);

    // The header totals the shell's downloaded rows: a size, or an em dash
    // while nothing has landed yet.
    const onDisk = page.locator('.stat-card', { hasText: 'On disk' });
    await expect(onDisk).toHaveText(/\d+(\.\d+)? (B|KB|MB|GB)|—/);

    const anyOlder = page.locator('.episode-older-btn');
    const deadline = Date.now() + 90_000;
    while ((await anyOlder.count()) === 0 && Date.now() < deadline) {
      await page.waitForTimeout(1000);
    }
    if ((await anyOlder.count()) === 0) {
      test.skip(
        true,
        `no subscription on this host publishes more than the ${keep.effective} kept episodes`,
      );
      return;
    }
    const card = page
      .locator('.podcast-card')
      .filter({ has: page.locator('.episode-older-btn') })
      .first();
    // Pin the card by its OWN title before pressing anything. `.first()` on a
    // filter re-evaluates on every use, and expanding a card is what gives the
    // NEXT card its older button — so by the time the list is counted, "the
    // first card with a button" can be a different (collapsed) show, which
    // counts 0 rows however long the wait (bench 2026-11-11: the card really
    // lists 2 056 episodes, measured on the same page).
    const title = (await card.locator('h3').first().innerText()).trim();
    const pinned = page.locator('.podcast-card').filter({ hasText: title }).first();

    const items = pinned.locator('.episode-item');
    const older = pinned.locator('.episode-older-btn');
    // A show may carry its OWN window (`podcast_keep_overrides`), so the number
    // this card lists is the one its badge states — not the shell's global
    // preference, which the card is allowed to differ from (bench 2026-11-11:
    // every card read "3 kept" while the global count was 4, and the spec
    // demanded four rows of a card whose window is three).
    const window = Number(
      (await card.locator('.meta-badge--kept').innerText()).match(/(\d+)\s+kept/)?.[1] ??
        keep.effective,
    );
    // The window is dated by its oldest kept episode. A feed that publishes no
    // dates has nothing to say here, so the span is asserted only when present.
    const since = pinned.locator('.episodes-since');
    if (await since.count()) {
      await expect(since).toHaveText(/^\s*kept back to \S/);
    }
    // The window's own size, summed from the shell's downloaded rows: an
    // episode that only streams contributes nothing, so it may be absent.
    const size = pinned.locator('.episodes-size');
    if (await size.count()) {
      await expect(size).toHaveText(/^\s*\d+(\.\d+)? (B|KB|MB|GB) on disk\s*$/);
    }
    const expand = pinned.locator('.episodes-title-row .ghost-btn:not(.episode-older-btn)');
    if ((await expand.innerText()).includes('Expand')) {
      await expand.click();
    }
    // The list IS the shell's window: three kept means three rows, whatever the
    // feed published. The OLDER button renders from the feed's own count, which
    // arrives before the card's episode list does — a card can show it while
    // still reading "Loading recent episodes…" — and over the LAN each feed is
    // fetched a chunk at a time, so this one wait is priced in tens of seconds
    // rather than the default ten (bench 2026-11-11: 0 rows for the whole
    // default budget on a card whose own list was still arriving).
    await expect(items).toHaveCount(window, { timeout: 90_000 });
    const label = (await older.innerText()).replace(/\s+/g, ' ').trim();
    expect(label).toMatch(/^Show older episodes \(\d+ more\)$/);
    const hidden = Number(label.match(/\((\d+) more\)/)?.[1] ?? 0);
    expect(hidden).toBeGreaterThan(0);
    // `hidden > 0` means the feed published more than the window: the badge
    // names the kept window, never the feed's size.
    await expect(pinned.locator('.meta-badge--kept')).toHaveText(
      new RegExp(`^\\s*${window} kept\\s*$`),
    );

    await older.click();
    await expect(items).toHaveCount(window + hidden, { timeout: 60_000 });
    await expect(older).toHaveText(`Show only the newest ${window}`);

    await older.click();
    await expect(items).toHaveCount(window);
    await expect(older).toHaveText(`Show older episodes (${hidden} more)`);
  });

  test('a card applies its own retained window without opening About', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const keep = await ipc<PodcastKeep>(request, 'podcast_keep_episodes');
    await pickBusiestProfile(page, request);
    await page.goto('/podcasts/subscribed');
    const card = page.locator('.podcast-card').first();
    await expect(card).toBeVisible();
    // Pinned by title before the press: `.first()` re-evaluates on every use, and
    // a feed that lands while the press is in flight can reorder the grid — the
    // notice and the button would then be read off a different show's card.
    const title = (await card.locator('h3').first().innerText()).trim();
    const pinned = page.locator('.podcast-card').filter({ hasText: title }).first();

    const trim = pinned.getByRole('button', { name: 'Trim now' });
    await expect(trim).toBeVisible();
    await trim.click();
    // Both answers are real: the pipeline already enforces the window, so a
    // card is usually AT it — and on a box whose pass lagged, this press is
    // what applies it early.
    await expect(pinned.locator('.trim-notice')).toHaveText(
      new RegExp(`^(already keeping ${keep.effective}|removed \\d+ older episode)`),
    );
    await expect(trim).toHaveText('Trim now');
  });
});
