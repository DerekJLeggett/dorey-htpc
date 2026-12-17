import { describe, expect, it } from 'vitest';

import type { UpcomingAiring, UpcomingTitle } from '../../models/upcoming-guide.model';
import type {
  IptvScheduledRecording,
  IptvSeriesRule,
} from '../../services/iptv-recording-scheduler.service';
import {
  UpcomingLimits,
  airingState,
  artworkStatusLine,
  captureWindowNote,
  pageSignature,
  pickNote,
  pickPoster,
  planAll,
  recordPick,
  recordPlan,
  scheduledAiringKeys,
  seriesRuleIndex,
  seriesRuleKey,
  seriesRulesByTitle,
  seriesRulesFor,
  seriesRuleState,
} from './upcoming-guide.util';

function airing(over: Partial<UpcomingAiring> = {}): UpcomingAiring {
  return {
    stationId: 'KPNX.us@SD',
    channelName: 'KPNX',
    startMs: 1_000_000,
    endMs: 1_000_000 + 7_200_000,
    recordable: true,
    streamUrl: 'atsc://rf=12;program=1',
    ...over,
  };
}

function title(over: Partial<UpcomingTitle> = {}): UpcomingTitle {
  return {
    key: 'dune',
    title: 'Dune',
    kind: 'movie',
    genres: ['Action', 'Adventure'],
    rating: 'PG-13',
    description: null,
    programId: 'MV0001',
    airings: [airing()],
    ...over,
  };
}

function booked(over: Partial<IptvScheduledRecording> = {}): IptvScheduledRecording {
  return {
    id: 'other:0:0',
    stationId: 'KNXV.us@SD',
    programId: 0,
    showTitle: 'Bull',
    channelName: 'KNXV',
    streamUrl: 'atsc://rf=15;program=1',
    startTimeMs: 0,
    endTimeMs: 0,
    createdAtMs: 0,
    status: 'scheduled',
    ...over,
  };
}

/**
 * These fixtures use small integer stamps, and `recordPick` skips an airing
 * that is already starting (it could not be recorded from its head). A clock
 * before them keeps every "future" case genuinely future.
 */
const FUTURE = -60_000;

const UNKNOWN_LIMITS: UpcomingLimits = {
  otaCapacity: 0,
  tuners: 0,
  units: 0,
  hdUnits: 0,
  programUnits: {},
  streamCapacity: 0,
};

describe('the earliest airing without a scheduling conflict', () => {
  it('skips an earlier airing no channel can record', () => {
    const show = title({
      airings: [
        airing({ stationId: 'A.us@SD', recordable: false, streamUrl: null, startMs: 1_000 }),
        airing({ stationId: 'B.us@SD', startMs: 2_000 }),
      ],
    });
    const pick = recordPick(show, [], UNKNOWN_LIMITS, FUTURE);
    expect(pick.airing?.stationId).toBe('B.us@SD');
    expect(pick.reason).toBe('');
  });

  it('climbs past an airing that clashes with what is already booked', () => {
    const limits: UpcomingLimits = { ...UNKNOWN_LIMITS, otaCapacity: 1, tuners: 1 };
    const show = title({
      airings: [
        airing({ startMs: 10_000, endMs: 20_000 }),
        airing({ startMs: 30_000, endMs: 40_000 }),
      ],
    });
    const existing = [booked({ startTimeMs: 12_000, endTimeMs: 25_000 })];
    const pick = recordPick(show, existing, limits, FUTURE);
    expect(pick.airing?.startMs).toBe(30_000);
    expect(pick.blocked).toHaveLength(1);
    expect(pick.blocked[0].airing.startMs).toBe(10_000);
    expect(pick.blocked[0].reason).toMatch(/overlap/);
  });

  it('never invents a conflict for a host that reports no capacity', () => {
    const show = title({
      airings: [
        airing({ startMs: 10_000, endMs: 20_000 }),
        airing({ startMs: 30_000, endMs: 40_000 }),
      ],
    });
    const existing = [booked({ startTimeMs: 12_000, endTimeMs: 25_000 })];
    const pick = recordPick(show, existing, UNKNOWN_LIMITS, FUTURE);
    expect(pick.airing?.startMs).toBe(10_000);
    expect(pick.blocked).toHaveLength(0);
  });

  it('says an airing is already scheduled instead of double-booking it', () => {
    const show = title({ airings: [airing({ startMs: 10_000, endMs: 20_000 })] });
    const existing = [
      booked({
        stationId: 'KPNX.us@SD',
        startTimeMs: 10_000,
        endTimeMs: 20_000,
      }),
    ];
    const pick = recordPick(show, existing, UNKNOWN_LIMITS, FUTURE);
    expect(pick.alreadyScheduled).toBe(true);
    expect(pick.airing?.startMs).toBe(10_000);
  });

  it('reports every clash when nothing fits, and nothing when all are past', () => {
    const limits: UpcomingLimits = { ...UNKNOWN_LIMITS, otaCapacity: 1, tuners: 1 };
    const existing = [booked({ startTimeMs: 9_000, endTimeMs: 41_000 })];
    const clashing = recordPick(
      title({
        airings: [
          airing({ startMs: 10_000, endMs: 20_000 }),
          airing({ startMs: 30_000, endMs: 40_000 }),
        ],
      }),
      existing,
      limits,
      FUTURE,
    );
    expect(clashing.airing).toBeNull();
    expect(clashing.blocked).toHaveLength(2);
    expect(clashing.reason).toMatch(/clashes/);

    const past = recordPick(
      title({ airings: [airing({ startMs: 1_000, endMs: 2_000 })] }),
      [],
      UNKNOWN_LIMITS,
      5_000_000,
    );
    expect(past.airing).toBeNull();
    expect(past.reason).toBe('no future airing is left');
  });

  it('prefers a poster, then a portrait image, then anything', () => {
    const image = (category: string | null, aspect: string | null) => ({
      dataBase64: '',
      mime: 'image/jpeg',
      aspect,
      width: null,
      height: null,
      category,
      tier: null,
    });
    expect(pickPoster([image('Banner', '16x9'), image('Poster', '2x3')])?.category).toBe('Poster');
    expect(pickPoster([image('Banner', '16x9'), image(null, '2x3')])?.aspect).toBe('2x3');
    expect(pickPoster([image('Banner', '16x9')])?.category).toBe('Banner');
    expect(pickPoster([])).toBeNull();
  });
});

describe('the artwork downloader’s own record', () => {
  type Status = Parameters<typeof artworkStatusLine>[0];
  const NOW = 1_000_000;
  const status = (over: Record<string, unknown> = {}): Status =>
    ({
      root: '/home/user/.xmltv/SD-artwork',
      exists: true,
      programs: 34_000,
      newestMs: NOW,
      ageHours: 0,
      lastRun: null,
      ...over,
    }) as Status;

  it('says nothing while the fetch is healthy', () => {
    expect(artworkStatusLine(null, NOW)).toBeNull();
    expect(artworkStatusLine(status(), NOW)).toBeNull();
  });

  it('names the daily image limit when the last run was stopped by it', () => {
    const line = artworkStatusLine(
      status({
        lastRun: {
          atMs: NOW,
          state: 'aborted',
          images: 730,
          reason: 'Maximum image downloads reached.',
        },
      }),
      NOW,
    );
    expect(line).toMatch(/daily image limit/);
    expect(line).toMatch(/resumes after 00:00 UTC/);
  });

  it('reports a quiet tree, a host that never fetched, and a run in flight', () => {
    expect(artworkStatusLine(status({ newestMs: NOW - 96 * 3_600_000 }), NOW)).toMatch(
      /has not run since/,
    );
    expect(artworkStatusLine(status({ exists: false, programs: 0 }), NOW)).toMatch(
      /has not been downloaded on this host yet/,
    );
    expect(
      artworkStatusLine(status({ lastRun: { atMs: NOW, state: 'running', images: 42 } }), NOW),
    ).toMatch(/running now \(42 images so far\)/);
  });
});

describe('recording every airing of a title', () => {
  it('books each showing and refuses one that clashes with a showing it just booked', () => {
    const limits: UpcomingLimits = { ...UNKNOWN_LIMITS, otaCapacity: 1, tuners: 1 };
    const show = title({
      airings: [
        airing({ stationId: 'A.us@SD', startMs: 10_000, endMs: 20_000 }),
        airing({ stationId: 'B.us@SD', startMs: 30_000, endMs: 40_000 }),
        // Overlaps the one above and lands on a third channel: one slot, so it
        // cannot be booked by the same press.
        airing({ stationId: 'C.us@SD', startMs: 35_000, endMs: 50_000 }),
      ],
    });
    const plan = recordPlan(show, [], limits, FUTURE);
    expect(plan.bookable.map((entry) => entry.stationId)).toEqual(['A.us@SD', 'B.us@SD']);
    expect(plan.blocked).toHaveLength(1);
    expect(plan.blocked[0].airing.stationId).toBe('C.us@SD');
    expect(plan.reason).toBe('');
  });

  it('counts an airing already on the books instead of booking it again', () => {
    const show = title({
      airings: [
        airing({ startMs: 10_000, endMs: 20_000 }),
        airing({ stationId: 'B.us@SD', startMs: 30_000, endMs: 40_000 }),
      ],
    });
    const existing = [booked({ stationId: 'KPNX.us@SD', startTimeMs: 10_000, endTimeMs: 20_000 })];
    const plan = recordPlan(show, existing, UNKNOWN_LIMITS, FUTURE);
    expect(plan.already.map((entry) => entry.startMs)).toEqual([10_000]);
    expect(plan.bookable.map((entry) => entry.startMs)).toEqual([30_000]);
  });

  it('says when a title has nothing left to book', () => {
    const show = title({
      airings: [airing({ stationId: 'A.us@SD', recordable: false, streamUrl: null })],
    });
    expect(recordPlan(show, [], UNKNOWN_LIMITS, FUTURE).reason).toMatch(/no tuner mapping/);
  });

  it('prices a page of titles exactly as each title is priced alone', () => {
    const limits: UpcomingLimits = { ...UNKNOWN_LIMITS, otaCapacity: 1, tuners: 1 };
    const shows = [
      title({ key: 'a', airings: [airing({ startMs: 10_000, endMs: 20_000 })] }),
      title({
        key: 'b',
        airings: [
          airing({ stationId: 'B.us@SD', startMs: 15_000, endMs: 25_000 }),
          airing({ stationId: 'C.us@SD', startMs: 40_000, endMs: 50_000 }),
        ],
      }),
    ];
    const existing = [booked({ startTimeMs: 12_000, endTimeMs: 18_000 })];
    const page = planAll(shows, existing, limits, 0);
    for (const show of shows) {
      expect(page.get(show.key)).toEqual(recordPlan(show, existing, limits, 0));
    }
  });

  it('ignores the schedule outside the airing it is pricing', () => {
    const limits: UpcomingLimits = { ...UNKNOWN_LIMITS, otaCapacity: 1, tuners: 1 };
    const show = title({ airings: [airing({ startMs: 100_000, endMs: 110_000 })] });
    const clash = booked({ startTimeMs: 105_000, endTimeMs: 115_000 });
    // A month of other bookings, none of which overlap this airing: narrowing
    // the sweep to the overlap must reach the same verdict and the same words.
    const elsewhere = Array.from({ length: 200 }, (_, index) =>
      booked({
        stationId: `S${index}.us@SD`,
        startTimeMs: 105_000 + (index + 1) * 20_000,
        endTimeMs: 115_000 + (index + 1) * 20_000,
      }),
    );
    const quiet = recordPlan(show, [clash], limits, 0);
    const busy = recordPlan(show, [clash, ...elsewhere], limits, 0);
    expect(busy.bookable).toHaveLength(quiet.bookable.length);
    expect(busy.already).toHaveLength(quiet.already.length);
    expect(busy.blocked).toHaveLength(quiet.blocked.length);
    expect(busy.blocked[0]?.reason).toBe(quiet.blocked[0]?.reason);
  });
});

describe('the note under a tile', () => {
  it('names the airing it climbed past, before the press', () => {
    const limits: UpcomingLimits = { ...UNKNOWN_LIMITS, otaCapacity: 1, tuners: 1 };
    const show = title({
      airings: [
        airing({ startMs: 10_000, endMs: 20_000 }),
        airing({ startMs: 30_000, endMs: 40_000 }),
      ],
    });
    const existing = [booked({ startTimeMs: 12_000, endTimeMs: 25_000 })];
    const note = pickNote(recordPick(show, existing, limits, FUTURE));
    expect(note).toMatch(/^Skipped /);
    expect(note).toMatch(/overlap/);
  });

  it('stays quiet when the earliest airing is free', () => {
    expect(pickNote(recordPick(title(), [], UNKNOWN_LIMITS, FUTURE))).toBe('');
  });

  it('explains a title nothing can book', () => {
    const past = pickNote(
      recordPick(
        title({ airings: [airing({ startMs: 1_000, endMs: 2_000 })] }),
        [],
        UNKNOWN_LIMITS,
        5_000_000,
      ),
    );
    expect(past).toBe('no future airing is left');
  });
});

describe('what is already in the queue', () => {
  const row = (
    stationId: string,
    startTimeMs: number,
    status: 'scheduled' | 'cancelled' = 'scheduled',
  ): IptvScheduledRecording => ({
    id: `${stationId}:${startTimeMs}`,
    stationId,
    programId: 0,
    showTitle: 'Dune',
    channelName: 'KPNX',
    streamUrl: 'atsc://rf=18;program=3',
    startTimeMs,
    endTimeMs: startTimeMs + 3_600_000,
    createdAtMs: 0,
    status,
  });

  it('marks the airings on the books, and a cancelled one is bookable again', () => {
    const held = scheduledAiringKeys([
      row('KPNX.us@SD', 10_000),
      row('KNXV.us@SD', 30_000, 'cancelled'),
    ]);
    expect(held.size).toBe(1);
    expect(
      airingState(airing({ stationId: 'KPNX.us@SD', startMs: 10_000 }), held),
    ).toBe('scheduled');
    expect(
      airingState(airing({ stationId: 'KNXV.us@SD', startMs: 30_000 }), held),
    ).toBe('recordable');
    // Same station, another start: a different airing.
    expect(
      airingState(airing({ stationId: 'KPNX.us@SD', startMs: 50_000 }), held),
    ).toBe('recordable');
  });

  it('calls an airing with no channel it can start "no stream"', () => {
    expect(
      airingState(
        airing({ stationId: 'CH1.us@SD', recordable: false, streamUrl: null }),
        new Set<string>(),
      ),
    ).toBe('no stream');
  });
});

describe('a page read is one question', () => {
  it('carries every filter and the offset, ignoring surrounding spaces', () => {
    expect(pageSignature(14, 'movie', null, null, '', 0)).toBe(
      '14|movie||||0',
    );
    expect(pageSignature(14, 'movie', 'Action', 'TV-14', ' dune ', 300)).toBe(
      '14|movie|Action|TV-14|dune|300',
    );
    expect(pageSignature(14, 'movie', null, null, '', 0)).not.toBe(
      pageSignature(14, 'movie', null, null, '', 300),
    );
    expect(pageSignature(14, 'movie', null, null, '  dune ', 0)).toBe(
      pageSignature(14, 'movie', null, null, 'dune', 0),
    );
  });
});

describe('a series rule follows the show, not the namespace', () => {
  const rule = (stationId: string, enabled = true): IptvSeriesRule => ({
    key: `${stationId}::Bull`,
    stationId,
    showTitle: 'Bull',
    enabled,
    createdAtMs: 0,
  });

  it('matches a catalog id and the guide mint for one station, and nothing else', () => {
    expect(seriesRuleKey('IONPlus.us', 'Bull')).toBe(
      seriesRuleKey('IONPLUS.us@SD', 'bull'),
    );
    expect(seriesRuleKey('IONPlus.us', 'Bull')).not.toBe(
      seriesRuleKey('IONTV.us', 'Bull'),
    );
  });

  it('finds the rules for a title across its channels, enabled first', () => {
    const index = seriesRuleIndex([
      rule('IONPlus.us', false),
      rule('IONTV.us'),
    ]);
    const found = seriesRulesFor(index, 'Bull');
    expect(found).toHaveLength(2);
    expect(found[0].enabled).toBe(true);
    expect(seriesRulesFor(index, 'Bull Run')).toHaveLength(0);
  });

  it('resolves each title\'s rules once, keyed by the tile and enabled first', () => {
    const index = seriesRuleIndex([
      rule('IONPlus.us', false),
      rule('IONTV.us'),
    ]);
    const titles = [title({ key: 'bull', title: 'Bull' }), title({ key: 'dune', title: 'Dune' })];
    const byTitle = seriesRulesByTitle(index, titles);
    expect(byTitle.get('bull')).toHaveLength(2);
    expect(byTitle.get('bull')?.[0].enabled).toBe(true);
    // A title nothing follows gets no entry at all, so its tile says nothing
    // rather than "0 channels".
    expect(byTitle.has('dune')).toBe(false);
  });

  it('says on, paused, or nothing at all', () => {
    expect(seriesRuleState([rule('IONPlus.us')])).toBe('on');
    expect(seriesRuleState([rule('IONPlus.us', false)])).toBe('paused');
    expect(seriesRuleState([])).toBe('off');
  });
});

describe('capture depth', () => {
  it('says when the guide capture stops short of the chosen window', () => {
    const note = captureWindowNote(
      {
        nowMs: 0,
        days: 30,
        lineups: [],
        captureEndMs: 4 * 86_400_000,
        titles: [],
        genres: [],
        ratings: [],
        totalTitles: 0,
        offset: 0,
        truncated: false,
      },
      0,
    );
    expect(note).toMatch(/ends in 4 days/);
  });

  it('says nothing is missing when the capture covers the window', () => {
    expect(
      captureWindowNote(
        {
          nowMs: 0,
          days: 7,
          lineups: [],
          captureEndMs: 9 * 86_400_000,
          titles: [],
          genres: [],
          ratings: [],
          totalTitles: 0,
          offset: 0,
          truncated: false,
        },
        0,
      ),
    ).toMatch(/covers the whole 7-day window/);
  });
});
