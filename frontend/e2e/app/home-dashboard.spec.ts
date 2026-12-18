import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * The home dashboard's index cards, against the LIVE app.
 *
 * Every card is a render of one shell read — `entity_briefing`,
 * `entity_movers`, `entity_extraction_get`, `claim_check_summary` and
 * `recordings_list` — so the thing worth asserting is the CONTRACT: the numbers
 * and names on screen are the shell's own answer, not a fixture this spec made
 * up. A pillar that drifted from its command would still look plausible here,
 * which is exactly why the spec compares them.
 *
 * Nothing here presses a control that writes: the claim pills are a read (they
 * fetch stored checks), and the dashboard has no other action but Refresh. The
 * claims card is the one surface where a verdict can be opened, and pressing it
 * twice leaves the page as it found it.
 */

interface BriefingPoint {
  relation: string;
  byWhom: string;
  outlet: string;
  quote: string;
  synopsis: string;
}

interface BriefingEntity {
  key: string;
  name: string;
  sources: number;
  points: BriefingPoint[];
}

interface Briefing {
  entities: BriefingEntity[];
}

interface Mover {
  key: string;
  name: string;
  recent: number;
  previous: number;
}

interface IndexRead {
  history: { dayStartMs: number; analysed: number }[];
  quotes: { missing: number; sources: number; asked: number; lastMs: number } | null;
}

interface ClaimSummary {
  corroborated: number;
  contradicted: number;
  unverified: number;
  checkedSources: number;
  pendingSources: number;
}

interface ClaimRow {
  claim: string;
  verdict: string;
  rationale?: string;
}

interface RecordingRow {
  started_at?: string;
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
 * The profile the page is showing. The knowledge cards are read for the active
 * profile (a per-device choice), so the spec asks the page which one that is
 * instead of assuming the default.
 */
async function profileOf(page: Page): Promise<number> {
  const raw = await page.evaluate(() => localStorage.getItem('active_profile_id'));
  const id = Number(raw);
  return Number.isFinite(id) && id > 0 ? id : 1;
}

/** The page has painted (the header's age chip only exists after a read). */
async function loaded(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  await expect(page.locator('.dash-age')).toContainText('Updated');
}

const card = (page: Page, heading: string) =>
  page.locator(`section[aria-labelledby="${heading}"]`);

test.describe('The home dashboard', () => {
  test('draws the knowledge cards from the shell\u2019s own reads', async ({ page, request }) => {
    // Ten opening reads on a box that may be recording: the 60 s default is a
    // ceiling the app itself never needed (bench 2026-12-01: the failure was
    // `entity_briefing` still in flight, and it answers in 20-40 ms on its own).
    //
    // 300 s, not 120: MEASURED on the full live suite (2026-12-14, 0.2.1021,
    // ~20 parallel pages on a 6-thread box) this test hit 120 s with its
    // `entity_extraction_get` STILL in flight — twice, while the same test
    // alone answers in 4.4 s and the other 154 tests pass beside it. The read
    // queues behind every other page's opening pass, so the ceiling is for a
    // loaded box, not the page's own cost.
    test.setTimeout(300_000);
    await page.goto('/');
    await loaded(page);
    const profileId = await profileOf(page);
    const [briefing, movers, index] = await Promise.all([
      ipc<Briefing>(request, 'entity_briefing', {
        windowDays: 7,
        limit: 5,
        points: 1,
        profileId,
      }),
      ipc<Mover[]>(request, 'entity_movers', { windowDays: 7, limit: 6, profileId }),
      ipc<IndexRead>(request, 'entity_extraction_get', { profileId }),
    ]);

    // Every card the dashboard is made of is drawn — an empty one says so
    // rather than vanishing, because a missing section reads as a broken page.
    for (const heading of [
      'activity-heading',
      'library-heading',
      'music-heading',
      'podcast-heading',
      'index-heading',
      'news-heading',
      'movers-heading',
      'claims-heading',
      'failures-heading',
      'categories-heading',
      'dvr-heading',
    ]) {
      await expect(card(page, heading)).toBeVisible();
    }

    const news = card(page, 'news-heading');
    if (briefing.entities.length) {
      const first = briefing.entities[0];
      await expect(news.locator('.news-name').first()).toHaveText(first.name);
      await expect(news.locator('.news-item').first()).toContainText(
        `${first.sources} source`,
      );
      const point = first.points[0];
      const sentence = (point?.quote || point?.synopsis || '').trim();
      if (sentence) {
        // The card shows the sentence that put the name there, not a summary
        // this page wrote.
        const lead = sentence.split(/\s+/).slice(0, 4).join(' ');
        await expect(news.locator('.news-quote').first()).toContainText(lead);
      }
    } else {
      await expect(news).toContainText('Nothing named in the last week yet');
    }

    const rising = card(page, 'movers-heading');
    if (movers.length) {
      // The analysis worker re-reads this page when it files an analysis, so the
      // list can move between the shell read above and this assertion. The card
      // holds ONE answer, so it has to match one of the two reads bracketing
      // this point — and the names and deltas are then compared with the answer
      // it matched, because a count from one read beside a name from another
      // proves nothing.
      const moverRows = rising.locator('.mover-row');
      await expect(moverRows.first()).toBeVisible();
      const rendered = await moverRows.count();
      const moversNow = await ipc<Mover[]>(request, 'entity_movers', {
        windowDays: 7,
        limit: 6,
        profileId,
      });
      const shown =
        rendered === movers.length ? movers : rendered === moversNow.length ? moversNow : null;
      expect(
        shown,
        `the card lists ${rendered} movers, the shell answered ${movers.length} then ${moversNow.length}`,
      ).not.toBeNull();
      if (shown?.length) {
        await expect(moverRows.first().locator('.mover-name')).toHaveText(shown[0].name);
        await expect(moverRows.first().locator('.mover-delta')).toHaveText(
          `+${shown[0].recent - shown[0].previous}`,
        );
      }
    } else {
      await expect(rising).toContainText('Nothing is gaining attention this week');
    }

    // The growth chart's unit line is the shell's own week, summed from the
    // daily history the card is drawn from.
    const analysed = index.history.reduce((total, day) => total + day.analysed, 0);
    const knowledge = card(page, 'index-heading');
    if (analysed > 0) {
      await expect(knowledge.locator('.chart-unit')).toHaveText(
        `${analysed} source(s) in 7 days`,
      );
      await expect(knowledge.locator('.column')).toHaveCount(index.history.length);
    } else {
      await expect(knowledge).toContainText('Nothing analysed in the last week');
    }

    // The repair state (the quote backlog, the parked analyses) is stated on the
    // entities page WITH the queue it belongs to; the dashboard card is the
    // trend and its sources. A card that repeated the queue was three numbers
    // beside a chart, so the spec follows the sentence to where it now lives
    // rather than asserting a layout the page no longer has.
    await expect(knowledge.locator('.health-line')).toHaveCount(0);
    // The gap line is scoped to the LIST the page draws — the page sums the
    // `unquoted` counts of its own `entities_list` read — while `index.quotes`
    // is index-wide. A live box can hold unquoted mentions outside the rows on
    // screen, so comparing the two called a correct page a regression (bench
    // 2026-11-13). Compare like with like: the same read, same shape.
    const gapRows = (rows: Array<{ unquoted?: number }>) =>
      rows.reduce((sum, row) => sum + (row.unquoted ?? 0), 0);
    const list = await ipc<Array<{ unquoted?: number }>>(request, 'entities_list', {
      query: '',
      profileId,
    });
    if (gapRows(list) > 0) {
      await page.goto('/entities');
      // The backfill DRAINS this queue while the suite runs, so the read is taken
      // again here: an emptied list is a complete answer, and the line, when it
      // is drawn, must carry the sentence that explains itself.
      await expect
        .poll(
          async () => {
            const now = await ipc<Array<{ unquoted?: number }>>(request, 'entities_list', {
              query: '',
              profileId,
            });
            if (gapRows(now) === 0) {
              return 'drained';
            }
            return (await page.locator('.entity-quote-gap').count()) > 0 ? 'drawn' : 'missing';
          },
          { timeout: 20_000, intervals: [500, 1000, 2000] },
        )
        .not.toBe('missing');
      if ((await page.locator('.entity-quote-gap').count()) > 0) {
        await expect(page.locator('.entity-quote-gap').first()).toContainText(
          'mentions have no quote yet',
        );
      }
    }
  });

  test('matches the shell\u2019s verdict counts and opens one verdict', async ({
    page,
    request,
  }) => {
    await page.goto('/');
    await loaded(page);
    const profileId = await profileOf(page);
    const summary = await ipc<ClaimSummary>(request, 'claim_check_summary', { profileId });

    const claims = card(page, 'claims-heading');
    if (!summary.checkedSources) {
      // No check is not "no claims": the card must say which one it means.
      await expect(claims).toContainText('No claims checked yet');
      test.skip(true, 'no claim has been checked on this host yet');
    }

    const pills = claims.locator('.claim');
    await expect(pills).toHaveCount(3);
    await expect(pills.nth(0)).toHaveText(`${summary.corroborated} corroborated`);
    await expect(pills.nth(1)).toHaveText(`${summary.contradicted} contradicted`);
    await expect(pills.nth(2)).toHaveText(`${summary.unverified} unverified`);
    await expect(claims.locator('.chart-unit')).toHaveText(
      `${summary.corroborated + summary.contradicted + summary.unverified} check(s)`,
    );

    // Open a verdict that has claims, and compare the drill-down with the same
    // command the press fetched.
    const verdicts = [
      { name: 'corroborated' as const, count: summary.corroborated },
      { name: 'contradicted' as const, count: summary.contradicted },
      { name: 'unverified' as const, count: summary.unverified },
    ];
    const chosen = verdicts.find((v) => v.count > 0) ?? verdicts[0];
    const index = verdicts.indexOf(chosen);
    const rows = await ipc<ClaimRow[]>(request, 'claim_checks_list', {
      verdict: chosen.name,
      limit: 12,
      profileId,
    });

    await pills.nth(index).click();
    const detail = claims.locator('.claim-detail');
    await expect(detail).toBeVisible();
    await expect(detail.locator('.claim-item')).toHaveCount(rows.length);
    if (rows.length) {
      await expect(detail.locator('.claim-claim').first()).toHaveText(rows[0].claim);
    } else {
      await expect(detail).toContainText(`No ${chosen.name} claims yet`);
    }

    // A second press closes it, so the page is left as it was found.
    await pills.nth(index).click();
    await expect(claims.locator('.claim-detail')).toHaveCount(0);
  });

  test('prices the capture cards from the recording index it read', async ({
    page,
    request,
  }) => {
    // The library moves while a page is open: captures finish, a deploy cuts
    // one and the recovery pass resumes it. So the tile is compared against the
    // index BEFORE and AFTER the page's own read — it priced the library as it
    // was between the two, and asserting one instant made a recording finishing
    // during the run look like a page that counted wrong (bench 2026-11-11: 246
    // against 250 while four captures were in flight).
    const beforeRows = await ipc<RecordingRow[]>(request, 'recordings_list', { limit: 2000 });
    await page.goto('/');
    await loaded(page);
    const rows = await ipc<RecordingRow[]>(request, 'recordings_list', { limit: 2000 });

    // The first tile is the library's own row count, not a countdown of the
    // captures the charts happen to show.
    const captures = page.locator('.kpi').first();
    await expect(captures.locator('.kpi-label')).toHaveText('Captures');
    const shown = Number(await captures.locator('.kpi-value').innerText());
    const low = Math.min(beforeRows.length, rows.length);
    const high = Math.max(beforeRows.length, rows.length);
    expect(shown, `the tile read ${shown}, the index held ${low}-${high}`).toBeGreaterThanOrEqual(low);
    expect(shown, `the tile read ${shown}, the index held ${low}-${high}`).toBeLessThanOrEqual(high);

    // The activity chart's window is at least a fortnight, and adapts to
    // reach an older library rather than drawing a blank chart.
    const activity = card(page, 'activity-heading');
    const days = Number(
      (await activity.locator('h2').textContent())?.match(/last (\d+) days/)?.[1] ?? 0,
    );
    expect(days).toBeGreaterThanOrEqual(14);
    expect(days).toBeLessThanOrEqual(90);
    await expect(activity.locator('.column')).toHaveCount(days);
    await expect(activity.locator('.chart-unit')).toContainText('in the last');
  });

  /** The repairs card is the WEEK, and the About row is the record. Asserted
   *  against the host's own log, so a box that repaired nothing this week
   *  asserts the card's ABSENCE rather than a fabricated zero. */
  test('draws the repair card from the week the shell reports', async ({ page, request }) => {
    const repairs = await ipc<{ atMs: number }[] | null>(request, 'recovery_repair_log');
    await page.goto('/');
    await loaded(page);

    const repairCard = card(page, 'repairs-heading');
    // The card buckets by LOCAL CALENDAR DAY: today and the six days before it
    // (repair-trend.util's `repairTrend`). A rolling 7×24h window disagrees
    // with that as soon as a repair sits just outside the first calendar day
    // (2026-12-18: an entry on Dec 11 at 16:06 counted in the rolling window
    // but not in the card’s Dec 12–18 week), so the expectation must use the
    // same day boundary the page draws.
    const startOfDay = (atMs: number): number => {
      const date = new Date(atMs);
      date.setHours(0, 0, 0, 0);
      return date.getTime();
    };
    const dayAt = (base: number, offset: number): number => {
      const date = new Date(base);
      date.setDate(date.getDate() + offset);
      date.setHours(0, 0, 0, 0);
      return date.getTime();
    };
    const today = startOfDay(Date.now());
    const thisStart = dayAt(today, -6);
    const inWeek = (repairs ?? []).filter((repair) => {
      if (!(repair.atMs > 0)) return false;
      const day = startOfDay(repair.atMs);
      return day >= thisStart && day <= today;
    }).length;
    if (!inWeek) {
      // A zero nobody can act on is a card that only takes up space.
      await expect(repairCard).toHaveCount(0);
      return;
    }
    await expect(repairCard).toBeVisible();
    await expect(repairCard.locator('.dash-note')).toContainText(
      `${inWeek} repair${inWeek === 1 ? '' : 's'} in the last 7 days`,
    );
    // The card says the shape; the RECORD is one press away.
    await expect(repairCard.locator('a')).toHaveAttribute('href', /\/about/);
    // Seven columns whether or not every day has a repair: a gap in a week is
    // the fact the card exists to show, so a quiet day is a zero column.
    await expect(repairCard.locator('.column')).toHaveCount(7);
    await expect(repairCard.locator('.column-fill').first()).toBeAttached();
    // The comparison is computed from the SAME log this spec just read, so the
    // assertion follows the host: no repair in the seven days before leaves the
    // line absent, and any leaves it naming the week before.
    const lastStart = dayAt(today, -13);
    const lastWeek = (repairs ?? []).filter((repair) => {
      if (!(repair.atMs > 0)) return false;
      const day = startOfDay(repair.atMs);
      return day >= lastStart && day < thisStart;
    }).length;
    if (lastWeek === 0) {
      await expect(repairCard.locator('.dash-compare')).toHaveCount(0);
    } else {
      await expect(repairCard.locator('.dash-compare')).toContainText('week before');
    }
  });

  /** The Car shopper chip is a claim about the SHELL's sign-in, and `/cars` is
   *  where it is acted on — so it is compared with `facebook_status`, not with a
   *  string this spec believes. An unconfigured app draws no chip at all: "no
   *  app yet" is that page's business, not a chart page's. */
  test('names the Facebook account the Car shopper will hand a search to', async ({
    page,
    request,
  }) => {
    const status = await ipc<{
      configured: boolean;
      signedIn: boolean;
      expired: boolean;
      account: { name: string } | null;
    }>(request, 'facebook_status');

    await page.goto('/');
    await loaded(page);
    const chip = page.locator('.dash-facebook');
    if (!status.configured) {
      // No app on this box: the dashboard stays silent rather than announcing a
      // sign-in nobody set up.
      await expect(chip).toHaveCount(0);
      return;
    }
    await expect(chip).toBeVisible();
    await expect(chip).toContainText(
      status.signedIn
        ? (status.account?.name ?? 'Facebook signed in')
        : status.expired
          ? 'sign-in expired'
          : 'Facebook not signed in',
    );
    await expect(chip).toHaveAttribute('href', '/cars');
    // The tooltip is the page's whole sentence, so the chip is short without
    // becoming a second, cheaper opinion about the same account.
    await expect(chip).toHaveAttribute('title', /Facebook/);
  });


  /** Following a channel needs no account and no key, so this is the one
   *  YouTube fact a box that has never signed in can show — and the bell is a
   *  passing notice while the chip is still there an hour later. The count is
   *  compared with the shell's own list (a card cannot draw a follow it does not
   *  hold), and the follow it seeds is removed again in `finally`: a leftover row
   *  would poll a channel for ever and could ring somebody else's bell. */
  test('says which channels this profile follows, on a box never signed in', async ({
    page,
    request,
  }) => {
    const channelId = 'UCBJycsmduvYEL83R_U4JriQ';
    const title = 'Follow chip sweep';
    const before = await ipc<{ channelId: string }[]>(request, 'youtube_subscriptions', {
      profileId: 1,
    });
    // A follow is a LOCAL row, so the spec can create and destroy one without
    // touching a subscription on anybody's account or spending a unit of quota.
    const seeded = await ipc<{ channelId: string }>(request, 'youtube_subscribe', {
      profileId: 1,
      channelId,
      title,
      thumbnailUrl: null,
    });
    expect(seeded.channelId).toBe(channelId);
    try {
      const listed = await ipc<{ channelId: string }[]>(request, 'youtube_subscriptions', {
        profileId: 1,
      });
      const count = listed.filter((row) => !!row.channelId).length;

      await page.goto('/');
      await loaded(page);
      const chip = page.locator('.dash-youtube-follows');
      await expect(chip).toBeVisible();
      await expect(chip).toContainText(
        count === 1 ? '1 channel followed' : `${count} channels followed`,
      );
      await expect(chip).toHaveAttribute('href', '/youtube');
      // The price is what makes the number believable: no account, no quota.
      await expect(chip).toHaveAttribute('title', /no Google account/);
      await expect(chip).toHaveAttribute('title', /no quota/);
    } finally {
      await request.post('/__lan/ipc/youtube_unsubscribe', { data: { profileId: 1, channelId } });
    }

    // Forgetting it puts the chip back to what the box already followed, and a
    // box that follows nothing draws no chip at all rather than a zero.
    await page.goto('/');
    await loaded(page);
    const after = page.locator('.dash-youtube-follows');
    if (before.length === 0) {
      await expect(after).toHaveCount(0);
    } else {
      await expect(after).toContainText(
        before.length === 1 ? '1 channel followed' : `${before.length} channels followed`,
      );
    }
  });
});
