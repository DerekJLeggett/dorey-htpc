import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

import {
  attentionInputFromWire,
  attentionRows,
} from '../../src/app/services/dvr-attention.util';

/**
 * About → TV Tuner Admin → Media health, against the LIVE app.
 *
 * Two records live in this drawer and both answer a question nothing else on
 * the box can:
 *
 *  - **Stopped streams** — a live view whose client stopped checking in is
 *    stopped by the lease janitor (~3 minutes) and recorded in
 *    `<app-data>/freed-views.json`. The session is gone from the list above by
 *    the time anyone looks, so this is the explanation for a picture that
 *    stopped on its own. Clear forgets it; a shell that cannot clear says so.
 *  - **Deploy record** — replacing the binary stops the unit, so a scheduled
 *    capture in flight is cut. The app resumes the airing at startup, the
 *    library shows one continuous capture, and this file (written by
 *    `scripts/deploy-headless.sh`) is the only place the interruption is named.
 *
 * A spec cannot SEED a stopped stream: the janitor only sweeps a leased view
 * after 180 s of silence on a 60 s tick, so the row is asserted against what
 * this host really has and the CLEAR round-trip is asserted unconditionally —
 * after the press the record reads empty, which is the state the next reader
 * finds. The non-empty render (pills, and Clear dropping them) is pinned in
 * `about.desktop.spec.ts`, where a freed view can be handed to the component.
 *
 * The press DOES clear the host's record, so it is attached to the report
 * first: a diagnostic read once, and the report is the copy that survives.
 */

interface MediaHealth {
  sessions?: unknown[];
  idleViewsFreed?: Array<{ atMs: number; kind: string; title: string; channel: string }>;
}

interface DeployCut {
  atMs: number;
  host: string;
  version: string;
  unit: string;
  outcome: string;
  waitedSecs: number;
  recordings: string[];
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
 * Local midnight 13 days back — the window `repairTrend`'s fourteen bars cover.
 *
 * The bars bucket by LOCAL day (`startOfDay`), so their oldest bucket is today's
 * midnight minus thirteen days. `now - 14 * 86_400_000` is that instant fourteen
 * days ago instead, which holds one repair MORE than the bars do — measured on
 * this box, where a repair filed on the morning the window began made this spec
 * read 17 against the page's 16.
 */
function repairsTrendStart(now: number = Date.now()): number {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const from = new Date(today);
  from.setDate(from.getDate() - 13);
  return from.getTime();
}

interface ScheduleStatusAnswer {
  idleNow: boolean;
  busyReason: string | null;
  idlePct: number | null;
  samples: Array<{ atMs: number; idle: boolean }>;
  jobs: Array<{ key: string; label: string; due: boolean; waitingSinceMs: number | null }>;
}

async function openMediaHealth(page: Page): Promise<void> {
  await page.goto('/about');
  const tuners = page.getByRole('tab', { name: 'TV Tuner Admin' });
  await expect(tuners).toBeVisible();
  await tuners.click();
  await page.getByRole('button', { name: /Media health/ }).click();
  // The label is inside the `mediaHealth()` branch: waiting for it is waiting
  // for the drawer's own read (media_health + the deploy record) to land.
  await expect(page.locator('.status-stopped-streams')).toBeVisible();
}

test.describe('About → Media health records', () => {
  test('the Stopped streams row reads the host record and Clear empties it', async ({
    page,
    request,
  }, testInfo) => {
    const before = await ipc<MediaHealth>(request, 'media_health');
    const freed = before.idleViewsFreed ?? [];
    // A diagnostic a person reads once — keep it in the report before the press
    // below forgets it on the box.
    await testInfo.attach('freed-views.json', {
      contentType: 'application/json',
      body: JSON.stringify(freed, null, 2),
    });

    await openMediaHealth(page);
    const row = page.locator('.status-stopped-streams');
    await expect(row).toContainText('Stopped streams');
    // The row is drawn whether or not there is anything to show: a section that
    // only exists after an incident is one nobody knows to look for.
    await expect(row.locator('.status-pill')).toHaveCount(freed.length || 1);

    const clear = row.locator('button', { hasText: 'Clear' });
    await expect(clear).toBeVisible();

    if (!freed.length) {
      // Nothing has been stopped since the record was last cleared, so there is
      // nothing to press: the row says `none` and the button is disabled with
      // the reason, rather than pretending a press would do something. The
      // command is still exercised over the real bridge — a LAN client clears
      // this record too — and must answer a count, never an error.
      await expect(row.locator('.status-pill')).toHaveText(['none']);
      await expect(clear).toBeDisabled();
      await expect(clear).toHaveAttribute('title', /Nothing to clear/);
      expect(await ipc<number>(request, 'freed_views_clear')).toBe(0);
      return;
    }

    await expect(clear).toBeEnabled();
    await clear.click();
    await expect(row.locator('.status-note')).toHaveText(
      new RegExp(`^cleared ${freed.length} stopped stream`),
    );
    await expect(row.locator('.status-pill')).toHaveText(['none']);
    await expect(clear).toBeDisabled();

    // The command really emptied the record, not just the page: the shim's read
    // is the same one the drawer uses, and the file behind it is written by the
    // shell. `freed_views_clear` is LAN-reachable on purpose (a record, not a
    // control) and answers a count, never an error.
    await expect
      .poll(async () => (await ipc<MediaHealth>(request, 'media_health')).idleViewsFreed?.length)
      .toBe(0);
    expect(await ipc<number>(request, 'freed_views_clear')).toBe(0);

    // And it stays empty after a reload: the record outlives the process, so a
    // page that lost it would be reading memory the clear never touched.
    await openMediaHealth(page);
    await expect(page.locator('.status-stopped-streams')).toContainText('none');
    await expect(page.locator('.status-stopped-streams button')).toBeDisabled();
  });

  test('the analysis queue is readable here and its stall stamp is resettable', async ({
    page,
    request,
  }) => {
    const extraction = await ipc<{ backlog: number }>(request, 'entity_extraction_get');
    await openMediaHealth(page);

    // The entity index is the one worker in this drawer that raises NOTHING when
    // it stops (no failed session, no error string), so its queue is drawn above
    // the tuner rows — the same sentence the AI card and the entities page show.
    const queue = page.locator('.mh-queue');
    if (extraction.backlog > 0) {
      await expect(queue).toBeVisible();
      await expect(queue).toContainText(
        extraction.backlog === 1
          ? '1 source waiting'
          : `${extraction.backlog.toLocaleString('en-US')} sources waiting`,
      );
    } else {
      // A drained queue says nothing at all: silence, not "0 sources waiting".
      await expect(queue).toHaveCount(0);
    }

    // The notice is once a day, so the stamp is the only way to see it twice.
    // Pressed for real, on this host: the shell clears it and answers with the
    // queue it found, and the page says which of the three situations that was.
    await page.goto('/about?tab=connection');
    const reset = page.getByRole('button', { name: /Clear stall notice stamp/ });
    await expect(reset).toBeVisible();
    await reset.click();
    // The row's OWN hook, not "the last muted paragraph on the page": this tab
    // has several (the knowledge graph's lines, the Facebook row's redirect),
    // and a later one legitimately sits below this notice.
    await expect(page.locator('[data-stall-notice]')).toContainText(
      /stamp cleared|this shell cannot clear/,
    );
  });

  test('the Deploy record names what each update did to a recording', async ({
    page,
    request,
  }) => {
    const cuts = await ipc<DeployCut[] | null>(request, 'deploy_cuts');
    // Read-only over the gateway (a LAN tab is where a kiosk box is inspected
    // without a shell): the answer is the file's own entries, newest first.
    expect(Array.isArray(cuts)).toBe(true);

    await openMediaHealth(page);
    const row = page.locator('.status-deploy-cuts');
    await expect(row).toContainText('Deploy record');
    if (!cuts?.length) {
      // An empty record means NO deploy has run here since this record
      // existed — a quiet deploy is an entry of its own, with outcome `none`.
      await expect(row).toContainText('no deploy has run here since this record existed');
      await expect(page.locator('.deploy-cut-list')).toHaveCount(0);
      return;
    }
    const items = page.locator('.deploy-cut-list .repairs-item');
    await expect(items).toHaveCount(cuts.length);
    await expect(items.first()).toContainText(cuts[0].version);
    // Every outcome has words. A deploy that cut nothing still says so, which
    // is what keeps an empty file meaningful.
    for (const cut of cuts) {
      expect(['cut', 'waited', 'none', 'unknown']).toContain(cut.outcome);
    }
    // The sentence is the answer, so it is asserted against the host's own
    // rows rather than merely "something rendered".
    const newest = items.first();
    if (cuts[0].outcome === 'cut') {
      await expect(newest).toContainText(
        cuts[0].recordings.length === 1
          ? 'cut a recording'
          : `cut ${cuts[0].recordings.length} recordings`,
      );
    } else if (cuts[0].outcome === 'none') {
      await expect(newest).toContainText('no recording in flight');
    } else if (cuts[0].outcome === 'waited') {
      await expect(newest).toContainText(`waited ${cuts[0].waitedSecs}s`);
    } else if (cuts[0].outcome === 'unknown') {
      await expect(newest).toContainText('could not ask');
    }
  });

  /**
   * The gate every heavy worker waits on. A box that records all evening defers
   * the nightly work and says nothing, so the drawer carries the record: whether
   * the box is free NOW, what the last day looked like, and what is waiting.
   * Asserted against the host's own `schedule_status`, because a chart the page
   * invented would be worse than no chart at all.
   */
  test('draws the background gate the box is keeping', async ({ page, request }) => {
    const schedule = await ipc<ScheduleStatusAnswer | null>(request, 'schedule_status');
    await openMediaHealth(page);

    const row = page.locator('.mh-schedule');
    if (!schedule) {
      // A build that cannot answer draws no block: "cannot say" and "everything
      // is running" must not look alike.
      await expect(row).toHaveCount(0);
      return;
    }

    await expect(row).toBeVisible();
    // The pill and the sentence are read from the SAME render, never from the
    // shell's answer above: a load average moves between a read and a paint
    // (this box sits around 13 on 6 cores while a suite runs), and comparing the
    // number the shell quoted with the number the page drew compares two
    // instants. The shell's wording is checked without its measurement, which is
    // the half that is the app's.
    const busyLine = page.locator('.mh-schedule-busy');
    const busy = (await busyLine.count()) > 0;
    await expect(row.locator('.status-pill')).toHaveText(busy ? 'busy' : 'idle');
    if (busy) {
      // The sentence is one of the shell's own three, and its load figure
      // belongs to whichever instant painted it — the answer read above is a
      // different instant, so comparing the numbers compares the box to itself.
      await expect(busyLine).toHaveText(
        /the box is loaded \(\d+\.\d+ on \d+ cores?\)|a capture or a live view is running|someone is waiting on the model/,
      );
    }

    // Twenty-four hours, one bar each; an unsampled hour is a gap, not a zero.
    await expect(page.locator('.mh-schedule-bar')).toHaveCount(24);
    if (schedule.idlePct != null) {
      await expect(row).toContainText(`idle ${Math.round(schedule.idlePct)}%`);
    }

    const jobs = page.locator('.mh-schedule-job');
    await expect(jobs).toHaveCount(schedule.jobs.length);
    if (schedule.jobs.length) {
      // The drawer lists the shell's own labels, in the shell's own order.
      await expect(jobs.first()).toContainText(schedule.jobs[0].label);
      const waiting = schedule.jobs.filter((job) => job.due && job.waitingSinceMs != null);
      await expect(page.locator('.mh-schedule-job--waiting')).toHaveCount(waiting.length);
    }
  });

  /** The other record that outlives the header's chip: a capture the recovery
   *  pass repaired on its own. Its row said `completed` before the pass looked,
   *  so nothing else on any surface would ever mention it — which is why the row
   *  is drawn whether or not there is anything on it, and why `none` is worded
   *  instead of left blank. */
  test('lists the partial captures the recovery pass repaired', async ({ page, request }) => {
    type Repair = {
      atMs: number;
      title: string;
      file: string;
      note: string;
      cause: string | null;
      version?: string | null;
      unit?: string | null;
    };
    const repairs = await ipc<Repair[] | null>(request, 'recovery_repair_log');
    // Read-only, so a LAN tab (the TV, a phone) may ask it too.
    expect(Array.isArray(repairs)).toBe(true);

    await page.goto('/about?tab=connection');
    const row = page.locator('.repairs-row');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Recent repairs');

    if (!repairs?.length) {
      // "Nothing has needed repair" is an answer; a blank row is not.
      await expect(row).toContainText('No partial recording has needed repair');
      await expect(row.locator('.repairs-item')).toHaveCount(0);
      return;
    }

    const items = row.locator('.repairs-item');
    await expect(items).toHaveCount(repairs.length);
    // Newest first, and the words are the PASS'S OWN: the note counts the
    // minutes that landed, the cause is the rules' sentence for what stopped the
    // recorder. Neither is a page-local guess, which is the whole point of the
    // record — the library cannot tell a source drop from an app exit.
    const newest = items.first();
    await expect(newest).toContainText(repairs[0].title);
    await expect(newest).toContainText(repairs[0].note);
    if (repairs[0].cause) {
      await expect(newest.locator('.repairs-cause')).toContainText(repairs[0].cause);
    } else {
      // An entry written before the field existed carries no cause, and the page
      // must not invent one.
      await expect(newest.locator('.repairs-cause')).toHaveCount(0);
    }
    if (repairs[0].version) {
      // Which build repaired it: the process has been restarted by a deploy
      // since, so the row is the only thing on this page that dates the pass.
      await expect(newest.locator('.repairs-build')).toContainText(repairs[0].version);
    } else {
      await expect(newest.locator('.repairs-build')).toHaveCount(0);
    }
    // And what the capture became: its row is in the library, so the record can
    // open the show instead of naming one nothing on this page can show.
    await expect(newest.locator('.repairs-open')).toHaveCount(1);

    // The record spans weeks, so "what was cut last night?" is a window as much
    // as a show: the picker counts each window from the log and narrows to it.
    const windowSelect = row.locator('#repairs-window-filter');
    await expect(windowSelect).toBeVisible();
    const dayAgo = Date.now() - 24 * 3_600_000;
    const recent = repairs.filter((repair) => repair.atMs > 0 && repair.atMs > dayAgo).length;
    await windowSelect.selectOption('24');
    await expect(items).toHaveCount(recent);
    await expect(row.locator('.repairs-filtered')).toContainText(
      `${recent} of ${repairs.length} repair(s) in the last 24 h`,
    );
    await windowSelect.selectOption('0');
    await expect(items).toHaveCount(repairs.length);

    // The record as a SHAPE. A show cut every night is a hundred rows of one
    // name, and nothing in a newest-first, capped list says "every night":
    // fourteen days of bars carry the shape and one sentence carries the run.
    // Asserted against the host's own rows, so a window with nothing in it is
    // worded as that rather than left blank.
    await expect(row.locator('.repairs-trend-bar')).toHaveCount(14);
    const inWindow = repairs.filter(
      (repair) => repair.atMs > 0 && repair.atMs >= repairsTrendStart(),
    ).length;
    await expect(row.locator('.repairs-trend-line')).toContainText(
      inWindow ? `${inWindow} repair` : 'no repair in the last 14 days',
    );

    // One show cut again and again is one story: when the record holds more than
    // one show the picker names them with their counts and narrows the list, and
    // reading it writes nothing.
    const newestTitle = (repairs[0].title ?? '').trim();
    const shows = new Set(
      repairs.map((repair) => (repair.title ?? '').trim()).filter(Boolean),
    );
    if (newestTitle && shows.size > 1) {
      const filter = row.locator('#repairs-show-filter');
      await expect(filter).toBeVisible();
      const cut = repairs.filter((repair) => (repair.title ?? '').trim() === newestTitle);
      await filter.selectOption(newestTitle);
      await expect(items).toHaveCount(cut.length);
      await expect(row.locator('.repairs-filtered')).toContainText(
        `${cut.length} of ${repairs.length} repair(s) came from ${newestTitle}`,
      );
    } else {
      // Nothing to narrow: a picker over one show is a control that decides nothing.
      await expect(row.locator('#repairs-show-filter')).toHaveCount(0);
    }
  });

  /**
   * The DVR queue, in the drawer a headless box is read with.
   *
   * Coming up's panel and this block are ONE computation (`attentionRows`), so
   * the check is against the host's own `dvr_schedules_list` rather than "some
   * rows rendered": a second filter that quietly disagreed with the page it
   * links to is exactly the failure this catches, and a box with nothing wrong
   * must say `none` instead of drawing an empty section.
   */
  test("lists the queue that needs attention, computed from the host's own rows", async ({
    page,
    request,
  }) => {
    type Row = Parameters<typeof attentionInputFromWire>[0];
    const readQueue = async () =>
      attentionRows(
        (await ipc<Row[]>(request, 'dvr_schedules_list')).map(attentionInputFromWire),
        Date.now(),
      );

    let want = (await readQueue()).map((row) => row.title);
    await openMediaHealth(page);
    const block = page.locator('#recordings-needing-attention');
    await expect(block).toContainText('Recordings needing attention');
    const list = page.locator('ul[aria-label="Scheduled recordings that need attention"]');
    const drawn = async () =>
      (await list.locator('li strong').allTextContents()).map((text) => text.trim());

    if (!want.length) {
      // `none` is an answer: a healthy queue is said out loud, and no list is
      // drawn for it.
      await expect(block.locator('.status-pill')).toHaveText(['none']);
      await expect(list).toHaveCount(0);
      return;
    }

    // A capture that fails while this runs is a NEWER failure than the one the
    // page painted from, so a mismatch is re-read from the shell before it is
    // read as a page drawing another queue.
    await expect
      .poll(
        async () => {
          const shown = await drawn();
          if (shown.join('\u0000') === want.join('\u0000')) {
            return true;
          }
          want = (await readQueue()).map((row) => row.title);
          return shown.join('\u0000') === want.join('\u0000');
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    await expect(block.locator('.status-pill')).toHaveText([String(want.length)]);
    // The rows carry the same sentence Coming up's panel does, and a waiting
    // row leads with the deadline its own window leaves.
    const waiting = (await readQueue()).filter((row) => row.waiting);
    if (waiting.length) {
      await expect(list.locator('li').first()).toContainText('waiting to start');
    }
    // The heading's way out lands on the page that books the next airing.
    await expect(block.locator('a.status-note')).toHaveAttribute('href', /\/upcoming$/);
  });
});

/**
 * The repair record's SHAPE, in the drawer that keeps the other records.
 *
 * It is the same `<app-data>/recovery/repairs.json` the Connection tab lists,
 * so this asserts against the host's own log: a box that has repaired nothing
 * draws NO block (silence is the answer, not an empty section), and one with
 * repairs draws fourteen bars, the run sentence and the newest rows the shape
 * was drawn from. Seedable on a bench with `repairs.json` + a reload; the shape
 * assertions hold either way.
 */
test.describe('About → Media health → the repair record', () => {
  test('draws the repair week and its newest rows from the host log', async ({ page, request }) => {
    const repairs = await ipc<Array<{ atMs: number; title?: string; note?: string }> | null>(
      request,
      'recovery_repair_log',
    );
    await openMediaHealth(page);

    const block = page.locator('.mh-repairs');
    if (!repairs || repairs.length === 0) {
      await expect(block).toHaveCount(0);
      await expect(page.locator('.mh-repair-row')).toHaveCount(0);
      return;
    }

    await expect(block).toBeVisible();
    await expect(page.locator('.mh-repairs + .repairs-trend .repairs-trend-bar')).toHaveCount(14);
    // The head of the record, not a second copy of the list: five at most.
    await expect(page.locator('.mh-repair-row')).toHaveCount(Math.min(5, repairs.length));
    const newestTitle = (repairs[0].title ?? '').trim();
    if (newestTitle) {
      await expect(page.locator('.mh-repair-row').first()).toContainText(newestTitle);
    }
    const inWindow = repairs.filter(
      (repair) => repair.atMs > 0 && repair.atMs >= repairsTrendStart(),
    ).length;
    await expect(page.locator('.mh-repairs-line')).toContainText(
      inWindow ? `${inWindow} repair` : 'no repair in the last 14 days',
    );
    // The repairs sentence has its OWN class. `.mh-queue` is the entity index's
    // line, which a box with work waiting legitimately draws — asserting it was
    // ABSENT here failed a green build the moment the index had something to say
    // (0.2.739's own deploy, when `.mh-queue` resolved to the queue's sentence and
    // this test was reading it as the repairs line). What this pins is that the
    // repair sentence is not wearing the queue's class.
    await expect(page.locator('.mh-queue .mh-repairs-line')).toHaveCount(0);
  });
});

/**
 * About → Connection & Storage → the IR receivers, against the live shell.
 *
 * A box can carry a tuner receiver its driver refuses beside a USB dongle that
 * works, and About used to describe `rc0` alone — the dead one — because the
 * probe read the first rc device. The card now draws EVERY receiver the shell
 * reports, best first. Asserted against `hardware_status` itself, so the page
 * can neither invent a receiver nor silently drop one, and a single-receiver
 * box is asserted to keep the plain label (device plumbing in a person's row
 * is noise when there is nothing to disambiguate).
 */
test.describe('About → Connection & Storage → IR receivers', () => {
  test('draws every receiver hardware_status reports, best first', async ({ page, request }) => {
    type Ir = {
      device: string;
      name: string | null;
      protocols: string;
      enabled: string[];
      missing: string[];
      keymapRead: boolean;
      keymapTool?: boolean;
    };
    const hardware = await ipc<{
      receivers?: Ir[] | null;
      ir?: Ir | null;
      keymapBoot?: boolean | null;
    }>(request, 'hardware_status');

    await page.goto('/about?tab=connection');
    const card = page.locator('.about-card').filter({ hasText: 'Hardware acceleration' });
    await expect(card).toBeVisible();

    // A shell older than `receivers` reports one object; both shapes are a list.
    const receivers = hardware.receivers?.length
      ? hardware.receivers
      : hardware.ir
        ? [hardware.ir]
        : [];
    const rows = card.locator('.status-line').filter({ hasText: 'IR remote' });

    if (!receivers.length) {
      // No receiver on this box (or no rc support): no row, and nothing on the
      // card claiming a remote is attached.
      await expect(rows).toHaveCount(0);
      return;
    }

    await expect(rows).toHaveCount(receivers.length);
    if (receivers.length > 1) {
      for (const [i, receiver] of receivers.entries()) {
        // The row names its device only when there is more than one to tell apart,
        // and the ORDER is the shell's own (best first).
        await expect(rows.nth(i)).toContainText(receiver.device);
      }
    } else {
      await expect(rows.first()).not.toContainText('· rc');
    }

    // The pill is the shell's verdict for that receiver, not a page-local guess:
    // unreadable keymap → the enabled decoder (or the raw protocol list), readable
    // → `keymap bound`, and a readable one missing keys → how many. Whether the
    // remap survives a reboot rides the SAME pill — it is a fact about the box,
    // so it is said even when this user cannot read the keymap — on the LEADER
    // only, because the unit is one per box. A shell that cannot answer adds no
    // suffix, and no separate row exists to disagree with the pill.
    const leader = receivers[0];
    const pill = rows.first().locator('.status-pill');
    const boot = hardware.keymapBoot;
    const suffix = boot == null ? '' : ` · remap ${boot ? 'at boot' : 'this boot only'}`;
    if (!leader.keymapRead) {
      await expect(pill).toHaveText(
        `${leader.enabled.length ? leader.enabled.join(', ') : leader.protocols}${suffix}`,
      );
    } else if (!leader.missing.length) {
      await expect(pill).toHaveText(
        `${leader.enabled.join(', ') || 'no protocol'} · keymap bound${suffix}`,
      );
    } else {
      await expect(pill).toHaveText(`${leader.missing.length} key(s) missing${suffix}`);
    }
    await expect(card.locator('.status-line').filter({ hasText: 'Keymap at boot' })).toHaveCount(0);
  });
});
