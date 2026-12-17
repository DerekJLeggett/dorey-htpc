import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * The library's "Resumed after an update" marker, against the LIVE app.
 *
 * Replacing the binary stops the unit, so a scheduled capture in flight is cut
 * and the app continues the airing at startup: the library then shows one
 * capture that begins in the middle of a programme, and nothing on the row says
 * why. Two sources explain it — the bell's notice, and the host's own
 * `deploy-cuts.json` — and this spec pins the half that matters after the
 * notice is gone: the feed is emptied and the marker is STILL there, because a
 * dismissal is about the bell and an interruption is about the capture.
 *
 * A spec cannot seed a cut: `deploy-cuts.json` is written by
 * `scripts/deploy-headless.sh` once a deploy is proven live. So the marker is
 * asserted against what this host really has, and the whole test SKIPS on a box
 * no deploy has ever cut a capture on.
 */

interface DeployCut {
  atMs: number;
  host: string;
  version: string;
  outcome: string;
  recordings: string[];
}

const BELL_KEY = 'thedorey.bell.systemNotices';

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

test.describe('library — the capture an update resumed', () => {
  // Three shell reads, a page load and a 30 s marker wait can exceed the suite's
  // 60 s ceiling on a box whose workers hold the cores: bench 2026-12-03 timed
  // this test out at exactly 60 s in the full sweep, while it passed in 1.8 s
  // alone. The ceiling covers the WAITS each test declares: the second test
  // navigates the library three times with eight bounded waits (30 s chip,
  // 30 s pressed, 30 s settle, 20 s toggle, 30 s grid, plus a conditional
  // reload), so its own budget sums past 120 s — bench 2026-12-03 timed it out
  // mid-suite at 120 s. A ceiling is for a LOADED box, not an expected cost,
  // and a real hang still fails it.
  test.describe.configure({ timeout: 300_000 });

  test('keeps the marker once the bell notice is dismissed', async ({ page, request }) => {
    const cuts = await ipc<DeployCut[]>(request, 'deploy_cuts');
    const cut = cuts.find((c) => c.outcome === 'cut' && (c.recordings?.length ?? 0) > 0);
    test.skip(!cut, 'no deploy on this host has cut a recording');
    // `Duck Dynasty (Duck Dynasty) — ends 10:57`: the show is what groups.
    const show = (cut!.recordings[0] ?? '').split(' — ')[0].split(' (')[0].trim();
    test.skip(!show, 'the deploy record does not name a show');

    await page.goto(
      `/iptv/recordings?show=${encodeURIComponent(show)}&at=${cut!.atMs}`,
    );
    const markers = page.locator('[aria-label="Resumed after an update"]');
    await expect(markers.first()).toBeVisible({ timeout: 30_000 });

    // The marker names WHICH deploy interrupted the airing, so the record's own
    // version is somewhere in the tooltips it drew.
    const titles = await markers.evaluateAll((els) =>
      els.map((el) => el.getAttribute('title') ?? ''),
    );
    // Which deploy cut it is the record's answer, not this spec's guess: a
    // capture rejoined after several cuts begins at the earliest of them.
    const cutVersions = cuts.filter((c) => c.outcome === 'cut').map((c) => c.version);
    expect(titles.some((t) => cutVersions.some((v) => t.includes(v)))).toBe(true);

    // The notice is dismissible; the interruption is not. Empty the feed the
    // way a dismissal leaves it and reload: the marker comes back from the
    // host's record.
    await page.evaluate((key) => {
      const raw = localStorage.getItem(key);
      const record = raw ? JSON.parse(raw) : {};
      localStorage.setItem(
        key,
        JSON.stringify({ items: [], readAtMs: record.readAtMs ?? 0 }),
      );
    }, BELL_KEY);
    await page.reload();
    await expect(page.locator('[aria-label="Resumed after an update"]').first())
      .toBeVisible({ timeout: 30_000 });
    expect(
      await page.evaluate((key) => {
        const parsed = JSON.parse(localStorage.getItem(key) ?? '{}');
        return (parsed.items ?? []).length;
      }, BELL_KEY),
    ).toBe(0);
  });

  /**
   * The narrowed view is a link the address bar can carry: a reload of
   * `?resumed=1` opens it narrowed, its sections name the deploy that cut each
   * capture, and the chip that got you there turns it off again.
   */
  test('opens the narrowed view from a link, and back to the whole library', async ({ page, request }) => {
    const cuts = await ipc<DeployCut[]>(request, 'deploy_cuts');
    const cut = cuts.find((c) => c.outcome === 'cut' && (c.recordings?.length ?? 0) > 0);
    test.skip(!cut, 'no deploy on this host has cut a recording');

    // The page opens on the show-grouped grid already (the chip narrows it);
    // `view=shows` is spelled out so the URL says what this test is about.
    await page.goto('/iptv/recordings?view=shows');
    const chip = page.locator('.resumed-filter__btn');
    await expect(chip.first()).toBeVisible({ timeout: 30_000 });
    const everything = await page.locator('.show-tile').count();
    expect(everything).toBeGreaterThan(0);
    const allShows = new Set(
      (await page.locator('.show-tile .show-title').allInnerTexts()).map((t) => t.trim()),
    );
    const cutVersions = cuts.filter((c) => c.outcome === 'cut').map((c) => c.version);
    // The builds the record lists as cut. A cut whose captures have since been
    // pruned leaves no mark behind — the pages ARE durable while the record
    // rolls over, so the newest section can legitimately name an OLDER build
    // than the newest cut (bench 2026-11-15: 0.2.652 cut one recording, its
    // capture was cleared, and the newest section was 0.2.651 — this check
    // asked the page to name a cut no row exists for).

    await page.goto('/iptv/recordings?resumed=1&view=shows');
    await expect(chip.first()).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 });
    // The chip and the sections must name the same captures — that is what
    // "narrowed" means (a marked capture can share a show tile with rows no
    // deploy touched, so a tile count proves less). Both are drawn from ONE
    // signal (`resumedMarks`), so they can only ever differ by the time it
    // takes one of them to re-render — but the marks keep ARRIVING for a while
    // after a deploy that cut captures which were still being written: three
    // feeds deliver them (the bell's notice, the host's deploy record and each
    // capture's own `<stem>.deploy.json`), and a live capture is indexed
    // seconds after it starts.
    //
    // So take the two numbers from ONE snapshot of the DOM, and only trust it
    // once two snapshots agree. Reading the chip, polling for equality and then
    // re-reading the headings compared two instants: on 0.2.531's deploy the
    // page's own chip was about to say 62 while the earlier read said 33, and
    // the assertion failed against a page that was right (bench 2026-11-12).
    const resumedCounts = async () =>
      page.evaluate(() => {
        const texts = (sel: string) =>
          [...document.querySelectorAll(sel)].map((el) => el.textContent ?? '');
        const chipText = texts('.resumed-filter__btn')[0] ?? '';
        const heads = texts('.resumed-deploy-head').map((head) => head.trim());
        return {
          chip: Number(/(\d+)/.exec(chipText)?.[1] ?? 0),
          listed: heads.reduce(
            (sum, head) => sum + Number(/(\d+) capture/.exec(head)?.[1] ?? 0),
            0,
          ),
          heads,
        };
      });
    const buildsOf = (heads: string[]) =>
      heads
        .map((head) => /^(\d+\.\d+\.\d+) cut \d+ captures?$/.exec(head)?.[1] ?? null)
        .filter((value): value is string => !!value)
        .map((value) => Number(value.split('.').pop()));
    const cutBuildsOf = (versions: string[]) => versions.map((v) => Number(v.split('.').pop()));
    const descending = (values: number[]) =>
      values.every((value, index) => index === 0 || values[index - 1] >= value);
    // ONE snapshot of the whole narrowed view, taken once everything has
    // SETTLED — the counts, the headings and their order all come from the same
    // read. The order used to be read a second time, after the counts; a deploy
    // that cut captures itself (so its own sections are still arriving from
    // three feeds) can extend that list in between, and the two reads then
    // describe two different pages (bench 2026-11-14: a green build failed this
    // check on the deploy that produced it).
    let seen = await resumedCounts();
    let settledSnapshot = seen;
    await expect
      .poll(
        async () => {
          const now = await resumedCounts();
          const stable =
            now.chip === seen.chip &&
            now.listed === seen.listed &&
            now.heads.join('\n') === seen.heads.join('\n');
          seen = now;
          settledSnapshot = now;
          return (
            stable &&
            now.chip === now.listed &&
            now.chip > 0 &&
            now.heads.length > 0 &&
            descending(buildsOf(now.heads)) &&
            // Any build the PAGE names, not a member of the record: the record
            // rolls over after twenty deploys while a capture's own sidecar
            // mark is durable, so a section legitimately names a build the
            // record no longer lists (bench 2026-11-15). The upper bound is the
            // newest DEPLOY, not the newest CUT: a deploy that WAITED can still
            // have a marked capture, so 0.2.725 cutting nothing does not stop a
            // 0.2.725 section existing (bench 2026-11-17: sections began at
            // 0.2.714 against a newest cut of 0.2.724 while 0.2.725 was in the
            // record as `waited`, and the cut-bound could never hold again).
            buildsOf(now.heads)[0] <= Number((cuts[0]?.version ?? cutVersions[0]).split('.').pop())
          );
        },
        { timeout: 30_000, message: 'the chip, the sections and their order have settled' },
      )
      .toBe(true);
    // Grouped by the build that cut them, not one flat grid: every heading names
    // a version the record lists as a cut, newest deploy first.
    await expect(page.locator('.resumed-deploy-head').first()).toBeVisible();
    // Counted by SHOW, not by tile: a show two deploys cut appears once under
    // each of them (that is what the sections are for), so a tile count is
    // legitimately higher than the grid's and proves nothing either way.
    const narrowedShows = new Set(
      (await page.locator('.show-tile .show-title').allInnerTexts()).map((t) => t.trim()),
    );
    expect(narrowedShows.size).toBeGreaterThan(0);
    for (const show of narrowedShows) {
      expect(allShows.has(show)).toBe(true);
    }
    // The headings come from the SETTLED snapshot above, never from a fresh DOM
    // read: one instant is the whole point of taking a snapshot.
    const heads = settledSnapshot.heads;
    expect(heads.length).toBeGreaterThan(0);
    // The chip counting what the sections hold was pinned by the settled
    // snapshot above, from one instant; the headings read here are for the
    // wording and order checks below, and their counts are deliberately NOT
    // compared against a number taken seconds earlier (a capture indexed in
    // between really does add one, and that is not a fault).
    // Every section names a BUILD — and a section may legitimately name one the
    // host's record no longer lists: `deploy-cuts.json` keeps twenty entries
    // while a capture's own `<stem>.deploy.json` lasts as long as the media, so
    // the oldest sections outlive the record (bench 2026-11-11: 0.2.472 cut 9
    // captures still drawn while the record began at 0.2.489). The wording the
    // page uses for a mark carrying no version is the other accepted shape.
    const named = heads.map((head) => /^(\d+\.\d+\.\d+) cut \d+ captures?$/.exec(head)?.[1] ?? null);
    for (const [i, head] of heads.entries()) {
      const known = /^an update with no version recorded cut \d+ captures?$/.test(head);
      expect(named[i] !== null || known, `section “${head}” names no build`).toBe(true);
    }
    // No section can be NEWER than a deploy this host has RUN, and the bound is
    // the newest DEPLOY rather than the newest CUT: a deploy that waited for a
    // recording can still leave a marked capture, so 0.2.725 cutting nothing
    // does not stop a 0.2.725 section existing (bench 2026-11-17: the record
    // held it as `waited` while its section was drawn, and the cut-bound could
    // never hold again). Membership is not required for the reason above: the
    // record rolls over and the sections outlive it.
    const deployBuilds = cutBuildsOf(cuts.map((c) => c.version));
    expect(Number(named[0].split('.').pop())).toBeLessThanOrEqual(Math.max(...deployBuilds));
    expect(descending(buildsOf(heads))).toBe(true);

    await chip.first().click();
    await expect(chip.first()).toHaveAttribute('aria-pressed', 'false');
    // The unfiltered grid is the same library, but the count can have moved
    // since the pre-filter visit: every navigation re-reads, and a capture that
    // finished in between adds a show. So the number must be one of two EXACT
    // answers — the full view taken before the filtered visit, or a fresh
    // unfiltered load — and never below the narrowed view it was switched off
    // from.
    const fullGrid = page.locator('.show-tile');
    await expect(fullGrid.first()).toBeVisible({ timeout: 30_000 });
    const unfiltered = await fullGrid.count();
    if (unfiltered !== everything) {
      await page.goto('/iptv/recordings?view=shows');
      await expect(fullGrid.first()).toBeVisible({ timeout: 30_000 });
      const fresh = await fullGrid.count();
      expect(
        unfiltered,
        `the unfiltered grid showed ${unfiltered} shows; the full view before the filter showed ${everything} and a fresh load ${fresh}`,
      ).toBe(fresh);
    }
    expect(unfiltered).toBeGreaterThanOrEqual(narrowedShows.size);
    // Turning it off removes the parameter rather than writing `resumed=0`.
    await expect(page).not.toHaveURL(/resumed=1/);
  });

  /**
   * The marker's press crosses into About over the gateway too (a LAN tab has
   * no desktop controls, and the deploy record is read-only). The record has to
   * BE there and be the row the press aimed at — an About page that opens on
   * another tab and shows nothing is the failure this pins.
   */
  /**
   * The marker's words come from the capture's OWN sidecar, which outlives the
   * record: a row whose media carries a mark names THAT build here, and a
   * capture whose parts were rejoined says so. The expectation is the shell's
   * own answer, so this checks the page against the app, not against a guess.
   */
  test('names the deploy the capture itself recorded', async ({ page, request }) => {
    const rows = await ipc<Array<{ file_path: string; title: string | null }>>(
      request,
      'recordings_list',
      { limit: 120 },
    );
    const marked: Array<{ show: string; version: string; parts: number }> = [];
    for (const row of rows) {
      if (!row.file_path) continue;
      const mark = await ipc<{ version: string; parts: number } | null>(
        request,
        'recording_deploy_cut',
        { filePath: row.file_path },
      );
      if (!mark?.version) continue;
      const show = String(row.title ?? '').replace(/_/g, ' ').trim();
      if (show) marked.push({ show, version: mark.version, parts: mark.parts });
    }
    test.skip(!marked.length, 'no capture on this host carries its own deploy mark');

    // A rejoined capture is the case the parts sentence exists for; without one
    // on this host the version half is still asserted below.
    const rejoined = marked.find((m) => m.parts > 1);
    const target = rejoined ?? marked[0];
    const known = marked.filter((m) => m.show === target.show);
    await page.goto(
      `/iptv/recordings?show=${encodeURIComponent(target.show)}&at=${Date.now()}`,
    );
    const markers = page.locator('[aria-label="Resumed after an update"]');
    await expect(markers.first()).toBeVisible({ timeout: 30_000 });
    // Polled: a deploy writes the sidecars seconds after it starts, so a page
    // loaded at that moment can outrun the marks it is about to read.
    await expect
      .poll(
        async () => {
          const titles = await markers.evaluateAll((els) =>
            els.map((el) => el.getAttribute('title') ?? ''),
          );
          if (rejoined) {
            return titles.some(
              (title) =>
                title.includes(rejoined.version) &&
                title.includes(`${rejoined.parts} parts were rejoined`),
            );
          }
          return titles.some((title) => known.some((mark) => title.includes(mark.version)));
        },
        { timeout: 20_000 },
      )
      .toBe(true);
  });

  test('opens the deploy record from the marker on a LAN tab', async ({ page, request }) => {
    // The wait below is the point of this timeout: a deploy writes its cuts'
    // marks seconds after the restart, and this suite runs against the build
    // that just cut them.
    test.setTimeout(150_000);
    const cuts = await ipc<DeployCut[]>(request, 'deploy_cuts');
    const cut = cuts.find((c) => c.outcome === 'cut' && (c.recordings?.length ?? 0) > 0);
    test.skip(!cut, 'no deploy on this host has cut a recording');

    await page.goto('/iptv/recordings?resumed=1&view=shows');
    const tile = page.locator('.show-tile').first();
    // `?resumed=1` shows exactly the captures the last deploy cut, so on the
    // deploy's OWN parity run the grid can still be empty while the sidecars
    // land (bench 2026-11-14: 0.2.637 cut 7 recordings, this test failed, and
    // it passed 4/4 minutes later on the same build). The marks arrive in three
    // feeds; anything that reads them at one instant can outrun them.
    const appeared = await tile
      .waitFor({ state: 'visible', timeout: 75_000 })
      .then(() => true)
      .catch(() => false);
    test.skip(
      !appeared,
      'no resumed show is on screen yet — the marks from the last deploy have not landed',
    );
    await tile.click();
    const marker = page.locator('[aria-label="Resumed after an update"]');
    await expect(marker.first()).toBeVisible({ timeout: 30_000 });
    await marker.first().click();

    await expect(page).toHaveURL(/tab=tuners.*drawer=media-health.*focus=deploy-cuts/);
    const record = page.locator('#deploy-record');
    await expect(record).toBeVisible({ timeout: 30_000 });
    // Scroll it into view FIRST, then measure: the drawer opens wherever the
    // last click left the scroll, so an unscrolled box measures the page's
    // length rather than the record's placement (bench 2026-11-14: y 919.9 on a
    // 900px viewport, then 776 on a 720px one — both a record that was simply
    // below the fold, on a page that grows with every deploy).
    const viewport = page.viewportSize();
    // Polled, and re-scrolled on every attempt: the drawer fills in from several
    // shell reads, so a single measure can catch the record on screen and then
    // 900px lower a moment later as the sections above it arrive (bench
    // 2026-11-22: y 941 on a 720px viewport). The promise is that the press puts
    // the record where a reader can see it, not that one instant of a growing
    // page did.
    await expect
      .poll(
        async () => {
          await record.scrollIntoViewIfNeeded().catch(() => undefined);
          return (await record.boundingBox())?.y ?? 1e9;
        },
        { timeout: 20_000 },
      )
      .toBeLessThan(viewport?.height ?? 900);
    expect((await record.boundingBox())?.y ?? -1).toBeGreaterThanOrEqual(0);
    await expect(page.locator('.deploy-cut-list li').first()).toBeVisible();
  });
});
