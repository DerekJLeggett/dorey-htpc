import '@angular/compiler';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { RecordingsListComponent } from './recordings-list.component';
import { LocalIptvRecordingsService } from '../../services/local-iptv-recordings.service';
import { IptvRecordingSchedulerService } from '../../services/iptv-recording-scheduler.service';
import { NativeMediaService } from '../../services/native-media.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { ActivatedRoute, Router } from '@angular/router';

/**
 * The recordings library's SD enrichment (artwork + cast + genres +
 * descriptions + per-episode titles). Rows carry a scheduled sdProgramId
 * only when the DVR schedule store saved the capture; manual IPTV captures
 * resolve through the title search instead, and episodes without sidecar
 * episode titles get them from the SD capture's airing rasterizer.
 */

// Real JPEG magic bytes — image-payload.util rejects non-image payloads.
const JPEG_B64 = '/9j/4Q==';

const TITLE_STORE = 'recordings.sd-title-lookup:';

/**
 * What the current `?show=`/`?at=` link says. The bell's deploy notice sets both:
 * the show it interrupted, and the instant that identifies the resumed capture.
 */
const routeQuery = { show: null as string | null, at: null as string | null, resumed: null as string | null };

/** Router calls the page made — the narrowed view is written into the URL. */
const navCalls: unknown[][] = [];

beforeEach(() => {
  localStorage.removeItem(TITLE_STORE);
  routeQuery.show = null;
  routeQuery.at = null;
  routeQuery.resumed = null;
  navCalls.length = 0;
  noticeFeed = [];
});

/** The bell's feed as this page reads it (deploy notices name a capture). */
let noticeFeed: Array<Record<string, unknown>> = [];

function sdDetailStub() {
  return {
    artwork: [{ mime: 'image/jpeg', dataBase64: JPEG_B64, aspect: null, width: null, height: null, category: null, tier: null }],
    cast: [{ name: 'Dan Stevens', personId: null, role: 'Actor', imageBase64: null }],
    genres: ['Drama'],
    description: 'Series description from SD.',
  };
}

const noopStation = {
  stationId: 'X.us@SD', callsign: 'X', displayName: null, affiliate: null,
  logoUrl: null, channum: null, atscMajor: null, atscMinor: null,
  uhfVhf: null, ota: true, scheduleRows: 0,
};

async function createComponent(
  nativeOverrides: Record<string, unknown>,
  bridgeOverrides: Record<string, unknown> = {},
  schedulerOverrides: Record<string, unknown> = {},
) {
  await TestBed.configureTestingModule({
    imports: [RecordingsListComponent],
    providers: [
      { provide: LocalIptvRecordingsService, useValue: { recordings: () => [], refresh: async () => undefined, playRequest: () => null } },
      // Retention's effect reads schedules() at bootstrap; an empty list keeps
      // it inert (a bare {} throws in the effect flush after the test).
      {
        provide: IptvRecordingSchedulerService,
        useValue: {
          schedules: () => [],
          seriesRules: () => [],
          // No tuner count reported = no warning (0 means "unknown").
          tunerConflicts: () => ({ tuners: 0, capacity: 0, limitedBy: 'tuners', byId: new Map(), groups: [] }),
          tunerBusy: () => [],
          idleViewsFreed: () => [],
          // The library marks the capture a deploy resumed from this feed.
          notifications: () => noticeFeed,
          markNotificationsRead: () => undefined,
          refreshTunerCount: async () => 0,
          cancel: async () => undefined,
          ...schedulerOverrides,
        },
      },
      { provide: NativeMediaService, useValue: {
        available: true,
        favoritesList: async () => [],
        recordingSdMetaLoad: async () => null,
        // No batch answer means the per-row read: the path every older shell takes.
        recordingSdMetaLoadMany: async () => null,
        recordingSdMetaSave: async () => '/sidecar',
        // Background enrichment runs after refreshLocal() in every test;
        // inert defaults keep it from rejecting outside the test body.
        sdEpgStations: async () => [],
        sdEpgProgramSearch: async () => [],
        sdEpgProgramDetail: async () => null,
        sdEpgProgramAiring: async () => null,
        iptvShowArt: async () => null,
        recordingPosterFrame: async () => null,
        // Retention's background enforce pass asks for free space; without a
        // stub its rejection surfaces as an unhandled error after the tests.
        recordingsDiskSpace: async () => null,
        // The page reads the organizer's stored survey on load: no pass has
        // run in a test unless the test says so.
        libraryOrganizeAuto: async () => null,
        ...nativeOverrides,
      } },
      // Desktop-only AI surface; the defaults keep it off for SD tests.
      // Transcript cues and the shell's automatic post-mortems are async side
      // reads fired on refresh/playback: inert defaults keep them from
      // rejecting outside a test body.
      { provide: NativeBridgeService, useValue: {
        isDesktop: false,
        // A shell present: sidecar READS (the automatic AI results) are
        // gated on this, not on the host-only AI surface.
        isNative: true,
        recordingTranscriptCues: async () => [],
        recordingFailureDiagnosis: async () => ({
          diagnosis: null,
          cause: null,
          stoppedOutside: false,
        }),
        // The automatic pipeline's sidecars are read on refresh: absent files
        // are the normal state for a fresh library.
        recordingAiMetaLoad: async () => null,
        recordingThumbnailLoad: async () => null,
        ...bridgeOverrides,
      } },
      {
        provide: ActivatedRoute,
        useValue: {
          snapshot: {
            queryParamMap: {
              get: (key: string) => (key === 'show' ? routeQuery.show
                : key === 'at' ? routeQuery.at
                : key === 'resumed' ? routeQuery.resumed : null),
            },
          },
        },
      },
      {
        provide: Router,
        useValue: {
          navigate: (...args: unknown[]) => {
            navCalls.push(args);
            return Promise.resolve(true);
          },
        },
      },
    ],
  }).compileComponents();
  return TestBed.createComponent(RecordingsListComponent).componentInstance;
}

const titleKey = (display: string) => display.toLowerCase().replace(/[^a-z0-9]/g, '');
const plainRec = (id: string, showTitle: string, extra: Record<string, unknown> = {}) => ({
  id, showTitle, channelName: '', startTime: '2026-10-13T08:22:00Z', ...extra,
});

/**
 * The library's sidecars are read ONCE per load, not once per row.
 *
 * A sidecar is a small JSON file beside the capture, and a per-row read made
 * 200 captures cost 200 IPC round trips before a single kind, genre or rating
 * could be drawn — the page's entry fee (measured 5.5-8.2 s to the first priced
 * tile over the LAN gateway). The batch answer is positional, so a row must end
 * up with ITS OWN sidecar, never a neighbour's.
 */
describe('RecordingsListComponent — sidecar reads', () => {
  const nativeRow = (filePath: string, showTitle: string) => ({
    id: filePath, filePath, fileName: filePath.split('/').pop(), showTitle,
    channelName: 'A&E', startTime: '2026-11-09T18:00:00Z', size: 1024, native: true,
  });

  it('reads the whole library in one call and gives each row its own sidecar', async () => {
    const rows = [
      nativeRow('/rec/a.mp4', 'Duck Dynasty'),
      nativeRow('/rec/b.mp4', 'Bull'),
      nativeRow('/rec/c.mp4', 'The Rifleman'),
    ];
    const answers = [
      { v: 3, programId: 'SH-A', genres: ['Reality'], entityType: 'Series', rating: 'TVPG', images: [] },
      { v: 3, programId: 'SH-B', genres: ['Drama'], entityType: 'Series', rating: 'TV14', images: [] },
      { v: 3, programId: 'SH-C', genres: ['Western'], entityType: 'Series', rating: 'TVPG', images: [] },
    ];
    const batch = vi.fn(async () => answers);
    const single = vi.fn(async () => null);
    const component = await createComponent({
      recordingSdMetaLoadMany: batch,
      recordingSdMetaLoad: single,
    });
    (component as any).recordings = signal(rows);

    await (component as any).sideloadSidecars();

    expect(batch).toHaveBeenCalledTimes(1);
    expect((batch.mock.calls[0] as any[])[0]).toEqual(['/rec/a.mp4', '/rec/b.mp4', '/rec/c.mp4']);
    expect(single).not.toHaveBeenCalled();
    // Positional: row 2 wears row 2's genres, not row 1's.
    expect(component.detailFor(rows[0] as any)?.genres).toEqual(['Reality']);
    expect(component.detailFor(rows[1] as any)?.genres).toEqual(['Drama']);
    expect(component.detailFor(rows[1] as any)?.rating).toBe('TV14');
    expect(component.detailFor(rows[2] as any)?.genres).toEqual(['Western']);
  });

  it('falls back to one read per row on a shell that cannot batch', async () => {
    const rows = [nativeRow('/rec/a.mp4', 'Duck Dynasty'), nativeRow('/rec/b.mp4', 'Bull')];
    const single = vi.fn(async (path: string) => ({
      v: 3, programId: `SH-${path.split('/').pop()}`, genres: ['Reality'], images: [],
    }));
    const component = await createComponent({
      recordingSdMetaLoadMany: undefined,
      recordingSdMetaLoad: single,
    });
    (component as any).recordings = signal(rows);

    await (component as any).sideloadSidecars();

    expect(single).toHaveBeenCalledTimes(rows.length);
    expect(component.detailFor(rows[0] as any)?.genres).toEqual(['Reality']);
  });
});

/**
 * One show is one tile, and the count on that tile is what the grid opens.
 *
 * Both sides read the SAME rows, so they can only disagree at the row key: the
 * detail's `@for` tracks it, and two rows sharing a key render ONCE — silently,
 * because NG0955 is compiled out of a production build. Bench 2026-11-10:
 * `Open Duck Dynasty, 8 episodes` opened 5 tiles, `The Rifleman, 5` opened 1.
 */
describe('RecordingsListComponent — one tile per show per file', () => {
  const nativeRow = (filePath: string, showTitle: string, startTime = '2026-11-09T18:48:00Z') => ({
    id: filePath, filePath, fileName: filePath.split('/').pop(), showTitle, startTime, size: 1024,
  });

  it('counts a capture the index lists twice once, so the count is what the grid opens', async () => {
    const component = await createComponent({});
    const rows = component.dedupeRows([
      nativeRow('/rec/DD/a.mp4', 'Duck Dynasty  Duck Dynasty'),
      nativeRow('/rec/DD/a.mp4', 'Duck Dynasty  Duck Dynasty', '2026-11-09T12:59:00Z'),
      nativeRow('/rec/DD/b.mp4', 'Duck Dynasty  Duck Dynasty'),
    ]);

    expect(rows.length).toBe(2);
    const groups = component.groupByShowTitle(rows);
    expect(groups.length).toBe(1);
    expect(groups[0].recordings.length).toBe(2);
  });

  it('draws one tile for a show whose files repeat its own name', async () => {
    const component = await createComponent({});
    const groups = component.groupByShowTitle([
      nativeRow('/rec/DD/a.mp4', 'Duck Dynasty'),
      nativeRow('/rec/DD/b.mp4', 'Duck Dynasty  Duck Dynasty'),
      nativeRow('/rec/TWD/a.mp4', 'The Walking Dead'),
      nativeRow('/rec/TWD/b.mp4', 'The Walking Dead  The Walking Dead Universe'),
    ]);

    // The repeat is one show; a title that merely STARTS the same way is not.
    expect(groups.map((g) => g.title)).toEqual([
      'Duck Dynasty',
      'The Walking Dead',
      'The Walking Dead The Walking Dead Universe',
    ]);
  });
});

describe('RecordingsListComponent — SD enrichment', () => {
  /**
   * The bell's deploy notice links here with `?show=`: the airing the update
   * interrupted was resumed at startup, so the row IS in this library — but it
   * sits among two hundred tiles, and a notice that lands on the grid leaves the
   * user to find the capture it is talking about.
   */
  it('opens the show a `?show=` link names', async () => {
    const component = await createComponent({});
    (component as any).recordings = signal([
      plainRec('r1', 'Duck Dynasty'),
      plainRec('r2', 'Bull'),
    ]);
    routeQuery.show = 'duck dynasty';

    (component as any).applyShowLink();

    // Matched by normalized title, and the group's OWN spelling is selected.
    expect(component.selectedShow()).toBe('Duck Dynasty');
  });

  it('ignores a `?show=` link for a show the library does not have', async () => {
    const component = await createComponent({});
    (component as any).recordings = signal([plainRec('r1', 'Bull')]);
    routeQuery.show = 'Man Down';

    (component as any).applyShowLink();

    // The grid is the honest answer: a pruned capture must not open a dead show.
    expect(component.selectedShow()).toBeNull();
  });

  /**
   * `?at=` is the deploy's stamp, and the capture it cut is the one that BEGAN
   * then (the app resumes the airing at startup). So the link plays that episode
   * rather than leaving the user to work out which row of eight it was.
   */
  it('plays the capture that began when the deploy cut the airing', async () => {
    const component = await createComponent({});
    (component as any).recordings = signal([
      plainRec('old', 'Duck Dynasty', { startTime: '2026-11-05T08:00:00Z' }),
      plainRec('resumed', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' }),
      plainRec('later', 'Duck Dynasty', { startTime: '2026-11-05T11:00:00Z' }),
    ]);
    const play = vi.spyOn(component as any, 'startPlayback').mockResolvedValue(undefined);
    routeQuery.show = 'Duck Dynasty';
    routeQuery.at = String(Date.parse('2026-11-05T09:31:00Z'));

    (component as any).applyShowLink();

    expect(component.selectedShow()).toBe('Duck Dynasty');
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ id: 'resumed' }));
  });

  /**
   * A capture that RAN THROUGH the stamp is that airing, whatever its start
   * says: a joined recording begins at its first part and can run for hours,
   * so start-to-start distance gave up on exactly the long ones — an attention
   * row for a film two hours in opened the show list and played nothing.
   */
  it('plays a long capture whose own window covers the stamp', async () => {
    const component = await createComponent({});
    (component as any).recordings = signal([
      plainRec('film', 'Bull', { startTime: '2026-11-05T06:00:00Z', durationSeconds: 5 * 3600 }),
      plainRec('later', 'Bull', { startTime: '2026-11-05T14:00:00Z' }),
    ]);
    const play = vi.spyOn(component as any, 'startPlayback').mockResolvedValue(undefined);
    routeQuery.show = 'Bull';
    // Two and a half hours into the film, and hours from any start stamp.
    routeQuery.at = String(Date.parse('2026-11-05T08:30:00Z'));

    (component as any).applyShowLink();

    expect(component.selectedShow()).toBe('Bull');
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ id: 'film' }));
  });

  it('opens the show but plays nothing when no capture starts near the stamp', async () => {
    const component = await createComponent({});
    (component as any).recordings = signal([
      plainRec('old', 'Duck Dynasty', { startTime: '2026-11-05T08:00:00Z' }),
    ]);
    const play = vi.spyOn(component as any, 'startPlayback').mockResolvedValue(undefined);
    routeQuery.show = 'Duck Dynasty';
    // A day off: an old deploy, or a capture that has been pruned since.
    routeQuery.at = String(Date.parse('2026-11-06T09:31:00Z'));

    (component as any).applyShowLink();

    // The list is the honest answer; guessing an episode is not.
    expect(component.selectedShow()).toBe('Duck Dynasty');
    expect(play).not.toHaveBeenCalled();
  });

  /**
   * The notice is a MOMENT (it is read, and dismissed, long before anyone
   * watches the capture); the row is the record. So the library marks the
   * capture a deploy resumed, and says which episode it was from the row itself.
   */
  it('marks the capture a deploy resumed, and leaves the other episodes alone', async () => {
    const component = await createComponent({});
    const at = Date.parse('2026-11-05T09:31:00Z');
    // A notice that has been READ (the chip is gone; the persisted feed is not).
    noticeFeed = [{
      tsMs: Date.now(), status: 'system', scheduleId: 'system', channelName: '',
      showTitle: 'Update 0.2.434 cut 1 recording',
      detail: 'Duck Dynasty (Duck Dynasty) — the airing continues at startup',
      target: 'library', show: 'Duck Dynasty', atMs: at,
    }];

    const resumed = plainRec('resumed', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' });
    const older = plainRec('old', 'Duck Dynasty', { startTime: '2026-11-05T08:00:00Z' });
    (component as any).recordings = signal([resumed, older]);

    expect(component.resumedNote(resumed)).toContain('0.2.434');
    expect(component.resumedNote(older)).toBeNull();
  });

  /**
   * The per-row marker is only visible once a show is open. The grid is where
   * "which of my shows did that update take?" is asked, so the tile carries it.
   */
  it('marks the show tile whose episode an update resumed', async () => {
    const at = Date.parse('2026-11-05T09:31:00Z');
    const component = await createComponent({}, {
      deployCuts: async () => [
        { atMs: at, host: 'media-box', version: '0.2.442', unit: 'the unit',
          outcome: 'cut', waitedSecs: 0,
          recordings: ['Duck Dynasty (Duck Dynasty) — ends 10:00'] },
      ],
    });
    (component as any).recordings = signal([
      plainRec('resumed', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' }),
      plainRec('older', 'Duck Dynasty', { startTime: '2026-11-05T08:00:00Z' }),
    ]);
    await (component as any).loadDeployCuts();

    const group = component.visibleGroups()[0];
    expect(component.showResumedCount(group)).toBe(1);
    expect(component.showResumedNote(group)).toContain('0.2.442');
    // A show nothing cut carries no tile marker at all.
    expect(component.showResumedNote({ title: 'Chicago Fire', recordings: [] })).toBeNull();

  });

  /**
   * The tile marker is a way INTO the narrowed view: a tile opens eight
   * episodes, and the one an update cut is somewhere among them — so the press
   * opens ITS show already narrowed rather than every resumed capture on the
   * box, and it must not also fire the tile's own click.
   */
  it('opens a show already narrowed to the episode an update resumed', async () => {
    const at = Date.parse('2026-11-05T09:31:00Z');
    const component = await createComponent({}, {
      deployCuts: async () => [
        { atMs: at, host: 'media-box', version: '0.2.442', unit: 'the unit',
          outcome: 'cut', waitedSecs: 0,
          recordings: ['Duck Dynasty (Duck Dynasty) — ends 10:00'] },
      ],
    });
    (component as any).recordings = signal([
      plainRec('resumed', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' }),
      plainRec('older', 'Duck Dynasty', { startTime: '2026-11-05T08:00:00Z' }),
      plainRec('bull', 'Bull', { startTime: '2026-11-05T09:00:00Z' }),
    ]);
    await (component as any).loadDeployCuts();
    const group = component.visibleGroups().find((g: any) => g.title === 'Duck Dynasty');
    const press = { stopPropagation: vi.fn(), preventDefault: vi.fn() };

    component.openShowResumed(group, press as unknown as Event);

    expect(press.stopPropagation).toHaveBeenCalled();
    expect(component.onlyResumed()).toBe(true);
    expect(component.selectedShow()).toBe('Duck Dynasty');
    const shown = component.visibleGroups().find((g: any) => g.title === 'Duck Dynasty');
    expect(shown?.recordings.map((r: any) => r.id)).toEqual(['resumed']);
    // The URL carries both halves, so a reload lands on the same one-episode view.
    expect(navCalls[navCalls.length - 1][1]).toMatchObject({
      queryParams: { show: 'Duck Dynasty', resumed: '1' },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    expect(component.filtersActive()).toBe(true);
    component.clearFilters();
    expect(component.onlyResumed()).toBe(false);
    expect(component.filtersActive()).toBe(false);
    expect(navCalls.at(-1)?.[1]).toMatchObject({ queryParams: { resumed: null } });
  });

  /**
   * The bell can be cleared, the airing cannot be un-interrupted: the host's
   * deploy record still says an update cut this capture, long after the notice
   * that announced it has been dismissed.
   */
  it('keeps the marker once the notice is gone, from the deploy record', async () => {
    const at = Date.parse('2026-11-05T09:31:00Z');
    const component = await createComponent({}, {
      deployCuts: async () => [
        { atMs: at, host: 'media-box', version: '0.2.434', unit: 'thedorey-headless',
          outcome: 'cut', waitedSecs: 0,
          recordings: ['Duck Dynasty (Duck Dynasty) — ends 10:00'] },
      ],
    });
    expect(noticeFeed).toEqual([]);
    const resumed = plainRec('resumed', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' });
    (component as any).recordings = signal([resumed]);
    // One read on open; the rows are in place before it resolves.
    await (component as any).loadDeployCuts();
    expect(component.resumedNote(resumed)).toContain('0.2.434');

    // A deploy that merely WAITED cut nothing, so it marks nothing.
    (component as any).deployCuts.set([
      { atMs: at, host: 'media-box', version: '0.2.435', unit: 'the unit',
        outcome: 'waited', waitedSecs: 96,
        recordings: ['Duck Dynasty (Duck Dynasty) — ends 10:00'] },
    ]);
    expect(component.resumedNote(resumed)).toBeNull();
  });

  /** A notice about another show must not mark this one, however close in time. */
  it('marks nothing when the notice names a different show', async () => {
    const component = await createComponent({});
    const at = Date.parse('2026-11-05T09:31:00Z');
    noticeFeed = [{
      tsMs: Date.now(), status: 'system', scheduleId: 'system', channelName: '',
      showTitle: 'Update 0.2.434 cut 1 recording',
      detail: 'Bull (ION) — the airing continues at startup',
      target: 'library', show: 'Bull', atMs: at,
    }];
    const row = plainRec('duck', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' });
    (component as any).recordings = signal([row]);

    expect(component.resumedNote(row)).toBeNull();
  });

  /**
   * The marker is a fact about ONE row, so the library can narrow itself to
   * those rows: a week of deploys leaves a dozen, scattered through a dozen
   * shows, and "what did the updates interrupt?" has no other answer.
   */
  it('narrows the library to the resumed captures on request, and back', async () => {
    const component = await createComponent({});
    const at = Date.parse('2026-11-05T09:31:00Z');
    noticeFeed = [{
      tsMs: Date.now(), status: 'system', scheduleId: 'system', channelName: '',
      showTitle: 'Update 0.2.434 cut 1 recording',
      detail: 'Duck Dynasty — the airing continues at startup',
      target: 'library', show: 'Duck Dynasty', atMs: at,
    }];
    const resumed = plainRec('resumed', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' });
    const older = plainRec('old', 'Duck Dynasty', { startTime: '2026-11-05T08:00:00Z' });
    const other = plainRec('bull', 'Bull', { startTime: '2026-11-05T09:00:00Z' });
    (component as any).recordings = signal([resumed, older, other]);

    expect(component.resumedCount()).toBe(1);
    expect(component.visibleGroups().length).toBe(2);

    component.toggleResumedFilter();
    expect(component.visibleGroups().length).toBe(1);
    expect(component.visibleGroups()[0].title).toBe('Duck Dynasty');
    expect(component.visibleGroups()[0].recordings.map((r: any) => r.id)).toEqual(['resumed']);

    component.toggleResumedFilter();
    expect(component.visibleGroups().length).toBe(2);
  });

  /**
   * The narrowed view is a URL, not a hidden mode: a reload, a bookmark and a
   * link pasted to somebody else all open the same library, and the chip's own
   * press keeps the address bar honest.
   */
  it('no longer narrows the library from a resumed link', async () => {
    const component = await createComponent({});
    (component as any).recordings = signal([
      plainRec('a', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' }),
      plainRec('b', 'Bull', { startTime: '2026-11-05T09:00:00Z' }),
    ]);
    routeQuery.resumed = '1';

    // The markers and the chip that undid them are gone from the page, so the
    // address bar must not open a filtered library nobody can leave.
    expect((component as any).applyResumedLink).toBeUndefined();
    expect(component.visibleGroups().length).toBe(2);
  });

  /**
   * A week of deploys marks rows across a dozen shows: the narrowed view groups
   * them by the build that cut each capture, newest deploy first, so "which of
   * these did last night's update take?" is answered on the page.
   */
  it('groups the narrowed view by the deploy that cut each capture', async () => {
    const older = Date.parse('2026-11-03T09:31:00Z');
    const newer = Date.parse('2026-11-05T09:31:00Z');
    const component = await createComponent({}, {
      deployCuts: async () => [
        { atMs: newer, host: 'media-box', version: '0.2.436', unit: 'the unit',
          outcome: 'cut', waitedSecs: 0,
          recordings: ['Duck Dynasty (Duck Dynasty) — ends 10:00'] },
        { atMs: older, host: 'media-box', version: '0.2.434', unit: 'the unit',
          outcome: 'cut', waitedSecs: 0,
          recordings: ['Bull (ION) — ends 09:30'] },
      ],
    });
    (component as any).recordings = signal([
      plainRec('duck', 'Duck Dynasty', { startTime: '2026-11-05T09:28:00Z' }),
      plainRec('bull', 'Bull', { startTime: '2026-11-03T09:28:00Z' }),
      plainRec('plain', 'Chicago Fire', { startTime: '2026-11-04T20:00:00Z' }),
    ]);
    await (component as any).loadDeployCuts();

    const sections = component.resumedDeployGroups();
    expect(sections.map((s) => s.version)).toEqual(['0.2.436', '0.2.434']);
    expect(sections[0].label).toBe('0.2.436 cut 1 capture');
    expect(sections[0].groups.map((g: any) => g.title)).toEqual(['Duck Dynasty']);
    expect(sections[0].groups[0].recordings.map((r: any) => r.id)).toEqual(['duck']);
    // A row nothing marked belongs to no section at all.
    expect(sections.flatMap((s) => s.groups.flatMap((g: any) => g.recordings.map((r: any) => r.id))))
      .toEqual(['duck', 'bull']);
  });

  /** The marker's sentence is answered by the host's own record: one press away. */
  it('points the marker at the deploy record', async () => {
    const component = await createComponent({});
    component.openDeployRecord();
    expect(navCalls.length).toBe(1);
    expect(navCalls[0][0]).toEqual(['/about']);
    expect(navCalls[0][1]).toMatchObject({
      queryParams: { tab: 'tuners', drawer: 'media-health', focus: 'deploy-cuts' },
    });
  });

  /**
   * The notice is a moment and the host's record keeps twenty entries; the
   * capture's own sidecar is the only account that lasts as long as the media,
   * and it also knows when the airing's parts were rejoined.
   */
  it("names the deploy from the capture's own sidecar, and its rejoined parts", async () => {
    const component = await createComponent({
      recordingDeployCut: async () => ({ version: '0.2.441', atMs: Date.now(), parts: 3 }),
    });
    const at = Date.parse('2026-11-05T09:31:00Z');
    (component as any).deployCuts.set([
      { atMs: at, host: 'media-box', version: '0.2.439', unit: 'the unit',
        outcome: 'cut', waitedSecs: 0,
        recordings: ['Duck Dynasty (Duck Dynasty) — ends 10:00'] },
    ]);
    const row = plainRec('sidecar', 'Duck Dynasty', {
      startTime: '2026-11-05T09:28:00Z', native: true, filePath: '/rec/Duck.mp4',
    });
    (component as any).recordings = signal([row]);

    await (component as any).loadDeployCutMarks([row]);

    const note = component.resumedNote(row)!;
    // The sidecar is about this row; the record's nearest stamp is a guess.
    expect(note).toContain('0.2.441');
    expect(note).not.toContain('0.2.439');
    expect(note).toContain('3 parts were rejoined into this one recording');
  });

  /**
   * The page reads the whole library's marks in ONE call, and a row it marks
   * does not have to be `native === true` — which a row read over the LAN
   * bridge is not, so the marker About showed used to be missing from the
   * library exactly where the library is the only place a person looks.
   */
  it('marks a LAN row from the batched read, without a read per row', async () => {
    const perRow = vi.fn(async () => null);
    const component = await createComponent(
      { recordingDeployCut: perRow },
      {
        deployCutCaptures: async () => [
          {
            version: '0.2.507',
            atMs: Date.parse('2026-11-11T03:00:00Z'),
            filePath: '/rec/Shared.mp4',
            title: 'The Rifleman',
            parts: 2,
            startedAt: '2026-11-11T02:42:00Z',
          },
        ],
      },
    );
    const row = plainRec('lan', 'The Rifleman', {
      startTime: '2026-11-11T02:42:00Z',
      filePath: '/rec/Shared.mp4',
    });
    (component as any).recordings = signal([row]);

    await (component as any).loadDeployCutMarks([row]);

    // One IPC for the page, and the row says which build cut it and that the
    // file is several parts rejoined.
    expect(perRow).not.toHaveBeenCalled();
    const note = component.resumedNote(row)!;
    expect(note).toContain('0.2.507');
    expect(note).toContain('2 parts were rejoined into this one recording');
  });


  it('resolves rows without a scheduled id through the title search and attaches art/description', async () => {
    const search = vi.fn(async () => [{ programId: 'SH123', title: 'The Early Edition' }]);
    const component = await createComponent({
      sdEpgProgramSearch: search,
      sdEpgProgramDetail: async () => sdDetailStub(),
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: async () => null,
    });
    (component as any).recordings = signal([plainRec('r1', 'The Early Edition')]);

    await (component as any).loadProgramDetails();

    const detail = component.detailFor(plainRec('r1', 'The Early Edition'))!;
    expect(detail).not.toBeNull();
    expect(detail.images[0]).toBe(`data:image/jpeg;base64,${JPEG_B64}`);
    expect(detail.description).toBe('Series description from SD.');
    expect(detail.cast[0].name).toBe('Dan Stevens');
    // Resolved pair persists for the next session.
    const saved = JSON.parse(localStorage.getItem(TITLE_STORE) || '{}');
    expect(saved[titleKey('The Early Edition')]).toBe('SH123');
  });

  it('caches search misses (in-memory + persisted) and stops re-querying them', async () => {
    const search = vi.fn(async () => []);
    const component = await createComponent({
      sdEpgProgramSearch: search,
      sdEpgProgramDetail: async () => null,
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: async () => null,
    });
    (component as any).recordings = signal([plainRec('r1', 'Unknown Show 42')]);

    await (component as any).loadProgramDetails();
    await (component as any).loadProgramDetails();

    expect(search).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(localStorage.getItem(TITLE_STORE) || '{}');
    expect(saved[titleKey('Unknown Show 42')]).toBe('');
  });

  it('restores persisted title resolutions across sessions without re-searching', async () => {
    localStorage.setItem(TITLE_STORE, JSON.stringify({ [titleKey('Jeopardy')]: 'SH000023480000' }));
    const search = vi.fn(async () => { throw new Error('must not search'); });
    const component = await createComponent({
      sdEpgProgramSearch: search,
      sdEpgProgramDetail: async () => sdDetailStub(),
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: async () => null,
    });
    (component as any).recordings = signal([plainRec('r1', 'Jeopardy')]);

    await (component as any).loadProgramDetails();

    expect(search).not.toHaveBeenCalled();
    expect(component.detailFor(plainRec('r1', 'Jeopardy'))!.images[0])
      .toBe(`data:image/jpeg;base64,${JPEG_B64}`);
  });

  it('never puts the channel brand logo in the show-poster slot', async () => {
    const component = await createComponent({
      sdEpgProgramSearch: async () => [],
      sdEpgProgramDetail: async () => null,
      sdEpgStations: async () => [{
        stationId: 'KGPXDT.us@SD', callsign: 'KGPXDT', displayName: 'ION Television Network',
        affiliate: 'ION Mystery', logoUrl: 'https://sd-s3/img/ION.png', channum: '33.3',
        atscMajor: 33, atscMinor: 3, uhfVhf: 33, ota: true, scheduleRows: 100,
      }],
      sdEpgProgramAiring: () => null,
    });
    const rec = plainRec('r1', 'Unmatched Series', { channelName: 'ION Mystery' });
    (component as any).recordings = signal([rec]);

    await (component as any).loadProgramDetails();
    await (component as any).loadShowArt();

    // The logo is still available as the LAST-resort episode-tile fallback…
    expect(component.stationLogoFor('ion mystery')).toBe('https://sd-s3/img/ION.png');
    // …but the show poster is the show's, never the network's.
    expect(component.showPoster({ recordings: [rec] })).toBeNull();
    expect(component.showPosterFrame({ recordings: [rec] })).toBeNull();
    // Short-name guard: tiny strings never match anything.
    expect(component.stationLogoFor('io')).toBeNull();
  });

  it('uses the local guide\'s programme art for library rows with no SD series art', async () => {
    const guide = vi.fn(
      async (_queries: Array<{ title?: string | null; channel?: string | null; atMs?: number | null }>) =>
        ['https://iptv-epg.org/images/joker', null],
    );
    const component = await createComponent({
      sdEpgProgramSearch: async () => [],
      sdEpgProgramDetail: async () => null,
      sdEpgStations: async () => [noopStation],
      iptvShowArt: guide,
    });
    const joker = plainRec('r1', 'Joker', {
      native: true, kind: 'iptv', channelName: 'Cinemax Hits', size: 900_000,
      filePath: '/rec/Joker__Cinemax_Hits_1.mp4', startTime: '2026-10-22T01:17:20Z',
    });
    const doc = plainRec('r2', 'Untitled Documentary', {
      native: true, kind: 'iptv', channelName: 'MovieSphere Gold', size: 900_000,
      filePath: '/rec/Doc__MovieSphere_Gold_1.mp4', startTime: '2026-10-22T00:59:55Z',
    });
    (component as any).recordings = signal([joker, doc]);

    await (component as any).loadProgramDetails();
    await (component as any).loadShowArt();

    // One batched lookup with the row's title/channel/start.
    expect(guide).toHaveBeenCalledOnce();
    expect(guide.mock.calls[0][0]).toEqual([
      { title: 'Joker', channel: 'Cinemax Hits', atMs: Date.parse('2026-10-22T01:17:20Z') },
      { title: 'Untitled Documentary', channel: 'MovieSphere Gold', atMs: Date.parse('2026-10-22T00:59:55Z') },
    ]);
    expect(component.showArtFor(joker)).toBe('https://iptv-epg.org/images/joker');
    expect(component.showPoster({ recordings: [joker] })).toBe('https://iptv-epg.org/images/joker');
    // A guide miss stays empty (the grid then tries a capture frame).
    expect(component.showArtFor(doc)).toBeNull();
    expect(component.showPoster({ recordings: [doc] })).toBeNull();
  });

  it('prefers an existing vision thumbnail for the tile over any logo', async () => {
    const component = await createComponent({}, { isDesktop: true });
    const rec = plainRec('r1', 'Bad Moms', {
      native: true, kind: 'iptv', filePath: '/rec/Bad_Moms_1.mp4', size: 900_000,
    });
    (component as any).thumbUrls = signal({ r1: 'asset://localhost/Bad_Moms.thumb.jpg' });

    expect(component.showPosterFrame({ recordings: [rec] })).toBe('asset://localhost/Bad_Moms.thumb.jpg');
    // With show artwork present the frame never wins.
    (component as any).showArts = signal({ r1: 'https://iptv-epg.org/images/bad-moms' });
    expect(component.showPosterFrame({ recordings: [rec] })).toBeNull();
  });

  it('falls back to a frame from the capture, and never for audio-only rows', async () => {
    const frame = vi.fn(async (filePath: string) =>
      filePath.includes('Bad_Moms') ? '/rec/Bad_Moms.poster.jpg' : null);
    const component = await createComponent(
      { sdEpgProgramSearch: async () => [], sdEpgProgramDetail: async () => null, iptvShowArt: async () => [null, null], recordingPosterFrame: frame },
      { isDesktop: true, nativePathUrl: async (p: string) => `asset://localhost/${encodeURIComponent(p)}` },
    );
    const movie = plainRec('r1', 'Bad Moms', {
      native: true, kind: 'iptv', channelName: 'Moviesphere',
      filePath: '/rec/Bad_Moms_1.mp4', startTime: '2026-10-21T20:00:00Z', size: 400_000,
    });
    // Internet-stream captures are indexed as 'radio-ts' (a live.m3u8, no
    // video frames) — an exact 'radio' check used to spend the poster budget
    // on them and starve the actual shows.
    const radio = plainRec('r2', 'Morning Show', {
      native: true, kind: 'radio-ts', channelName: 'TS',
      filePath: '/rec/radio-1/live.m3u8', startTime: '2026-10-21T20:00:00Z', size: 1_000,
    });
    (component as any).recordings = signal([movie, radio]);

    await (component as any).loadProgramDetails();
    await (component as any).loadShowArt();
    await (component as any).loadPosterFrames();

    expect(frame).toHaveBeenCalledOnce();
    expect(frame).toHaveBeenCalledWith('/rec/Bad_Moms_1.mp4');
    expect(component.posterFrameFor(movie)).toContain('Bad_Moms.poster.jpg');
    expect(component.showPosterFrame({ recordings: [movie] })).toContain('Bad_Moms.poster.jpg');
    // Radio captures have no video frames — no extraction, no poster.
    expect(component.posterFrameFor(radio)).toBeNull();

    // A row that already has guide art never pays for a frame extraction.
    const withArt = plainRec('r3', 'Joker', {
      native: true, kind: 'iptv', channelName: 'Cinemax Hits',
      filePath: '/rec/Joker_1.mp4', startTime: '2026-10-22T01:17:20Z', size: 900,
    });
    (component as any).recordings = signal([withArt]);
    (component as any).showArts = signal({ r3: 'https://iptv-epg.org/images/joker' });
    frame.mockClear();
    await (component as any).loadPosterFrames();
    expect(frame).not.toHaveBeenCalled();
  });

  it('labels episodes with the SD airing title and season/episode numbers', async () => {
    const airing = vi.fn(async () => ({
      programId: 'EP063463760004',
      episodeTitle: 'A Number in the System',
      description: 'Dorry receives a twisted procedure',
      seasonNumber: 2,
      episodeNumber: 7,
    }));
    const component = await createComponent({
      sdEpgProgramSearch: async () => [],
      sdEpgProgramDetail: async () => ({ artwork: [], cast: [], genres: [], description: 'Series desc' }),
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: airing,
    });
    // DVR row: scheduled id present, but no sidecar episode title/description.
    (component as any).recordings = signal([
      plainRec('r1', 'The Terror: Devil in Silver', { sdProgramId: 'SH063463760000' }),
    ]);

    await (component as any).loadProgramDetails();

    const meta = component.airingFor({ id: 'r1' });
    expect(meta?.episodeTitle).toBe('A Number in the System');
    expect(meta?.description).toBe('Dorry receives a twisted procedure');
    expect(meta?.seasonNumber).toBe(2);
    expect(meta?.episodeNumber).toBe(7);
    expect(component.episodeLabelFor({ id: 'r1' })).toBe('S02E07 · A Number in the System');
    (component as any).airingsByRow.update((rows: any) => ({
      ...rows,
      r2: {
        episodeTitle: 'S6 E4 - The Pilot',
        description: null,
        seasonNumber: 6,
        episodeNumber: 4,
      },
    }));
    expect(component.episodeLabelFor({ id: 'r2' })).toBe('S06E04 · The Pilot');
    // Queried rows are recorded even on a miss (null), so refreshes don't re-pay.
    expect(Object.keys((component as any).airingsByRow())).toContain('r1');
  });

  it('persists enrichment to the recording sidecar after resolution', async () => {
    const save = vi.fn(async (_filePath: string, _payload: unknown) => '/recordings/X.mp4.sd.json');
    const component = await createComponent({
      sdEpgProgramSearch: async () => [{ programId: 'SH123', title: 'The Early Edition' }],
      sdEpgProgramDetail: async () => ({
        ...sdDetailStub(), entityType: 'series', rating: 'TV-14',
      }),
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: async () => ({
        programId: 'EP1', episodeTitle: 'Pilot', description: 'Ep desc',
        seasonNumber: 1, episodeNumber: 1,
      }),
      recordingSdMetaSave: save,
    });
    (component as any).recordings = signal([
      plainRec('r1', 'The Early Edition', { native: true, filePath: '/recordings/X.mp4' }),
    ]);

    await (component as any).loadProgramDetails();

    expect(save).toHaveBeenCalledOnce();
    const payload = JSON.parse(JSON.stringify(save.mock.calls[0][1]));
    expect(payload.programId).toBe('SH123');
    expect(payload.images[0]).toBe(`data:image/jpeg;base64,${JPEG_B64}`);
    expect(payload.episodeTitle).toBe('Pilot');
    expect(payload.episodeDescription).toBe('Ep desc');
    expect(payload.seasonNumber).toBe(1);
    expect(payload.episodeNumber).toBe(1);
    expect(payload.seasonEpisodeLookupAttempted).toBe(true);
    // v3 carries the kind and the content rating: once the capture window rolls
    // past the airing the sidecar is the ONLY record of either, and the
    // library's type/rating filters read them from there.
    expect(payload.v).toBe(3);
    expect(payload.genres).toEqual(['Drama']);
    expect(payload.entityType).toBe('series');
    expect(payload.rating).toBe('TV-14');
  });

  it('restores enrichment from the recording sidecar when live SD is unavailable', async () => {
    const search = vi.fn(async () => { throw new Error('must not search'); });
    const airing = vi.fn(async () => { throw new Error('must not fetch airing'); });
    const component = await createComponent({
      sdEpgProgramSearch: search,
      sdEpgProgramDetail: async () => null, // capture gone/off: live detail fails
      sdEpgProgramAiring: airing,
      recordingSdMetaLoad: async () => ({
        v: 2,
        programId: 'SH123',
        title: 'The Early Edition',
        images: [`data:image/jpeg;base64,${JPEG_B64}`],
        cast: [{ name: 'Dan Stevens', role: 'Actor', headshot: null }],
        genres: ['Drama'],
        description: 'Stored description',
        episodeTitle: 'Pilot',
        episodeDescription: 'Stored ep desc',
        seasonNumber: 1,
        episodeNumber: 1,
      }),
      sdEpgStations: async () => [noopStation],
    });
    (component as any).recordings = signal([
      plainRec('r1', 'The Early Edition', { native: true, filePath: '/recordings/X.mp4' }),
    ]);

    await (component as any).loadProgramDetails();

    // The searches/airing don't re-fire (sidecar seeds the ids + episode
    // meta); the failed live detail attempt leaves the sidecar data intact.
    expect(search).not.toHaveBeenCalled();
    expect(airing).not.toHaveBeenCalled();
    expect(component.detailFor(plainRec('r1', 'The Early Edition'))!.images[0])
      .toBe(`data:image/jpeg;base64,${JPEG_B64}`);
    expect(component.airingFor({ id: 'r1' })).toEqual({
      episodeTitle: 'Pilot', description: 'Stored ep desc',
      seasonNumber: 1, episodeNumber: 1,
    });
    expect(component.episodeLabelFor({ id: 'r1' })).toBe('S01E01 · Pilot');
  });
});

describe('RecordingsListComponent', () => {
  it('groups recordings by the backend showName when showTitle is missing', async () => {
    await TestBed.configureTestingModule({
      imports: [RecordingsListComponent],
      providers: [
        {
          // Shared by both the component under test and its embedded
          // <app-local-iptv-recordings> child (whose constructor refreshes
          // and reads signals).
          provide: LocalIptvRecordingsService,
          useValue: {
            recordings: () => [],
            refresh: async () => undefined,
            playRequest: () => null,
          },
        },
        // Retention's effect reads schedules() at bootstrap; an empty list keeps
      // it inert (a bare {} throws in the effect flush after the test).
      {
        provide: IptvRecordingSchedulerService,
        useValue: {
          schedules: () => [],
          seriesRules: () => [],
          notifications: () => noticeFeed,
          tunerConflicts: () => ({ tuners: 0, capacity: 0, limitedBy: 'tuners', byId: new Map(), groups: [] }),
          tunerBusy: () => [],
          idleViewsFreed: () => [],
          refreshTunerCount: async () => 0,
          cancel: async () => undefined,
        },
      },
      ],
    }).compileComponents();

    const component = TestBed.createComponent(RecordingsListComponent).componentInstance;

    const groups = component.groupByShowTitle([
      {
        fileName: 'CNN_20260205T020000Z.mp4',
        filePath: '/recordings/CNN/NNN.mp4',
        showName: 'CNN News',
        size: 123,
        lastModified: '2026-02-05T02:00:00Z',
      },
      {
        fileName: 'CNN_20260206T020000Z.mp4',
        filePath: '/recordings/CNN/NNN2.mp4',
        showName: 'CNN News',
        size: 123,
        lastModified: '2026-02-06T02:00:00Z',
      },
    ]);

    expect(groups.length).toBe(1);
    expect(groups[0].title).toBe('CNN News');
    expect(groups[0].recordings.length).toBe(2);
  });
});

describe('RecordingsListComponent — AI analyses', () => {
  const VTT = [
    'WEBVTT',
    '',
    '00:00:05.000 --> 00:00:08.000',
    'Host: welcome back',
    '',
    '00:02:10.000 --> 00:02:14.000',
    'Ad: try the new sandwich',
    '',
  ].join('\n');

  const radioRec = (extra: Record<string, unknown> = {}) => ({
    id: 'r1',
    native: true,
    kind: 'radio',
    filePath: '/rec/Show_1.mp4',
    showTitle: 'Morning Show',
    channelName: '94.5 FM',
    size: 1024,
    durationSeconds: 600,
    ...extra,
  });

  it('shows the analysis the shell wrote, without calling a model', async () => {
    const analyze = vi.fn();
    const component = await createComponent(
      {},
      { isDesktop: true, ollamaAnalyzeRecording: analyze, recordingAiMetaLoad: async () => metaStub },
    );
    const rec = radioRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadPersistedAi();

    expect(analyze).not.toHaveBeenCalled();
    expect(component.analysisFor(rec)).toBe('Topics:\n- library');
    // The long summary is the pipeline's; the metadata prompt's one-liner is
    // only the fallback for captures tagged before the pipeline existed.
    expect(component.summaryFor(rec)).toBe('The council funded a library after a long debate.');
  });

  it('falls back to the metadata summary when no long summary exists', async () => {
    const legacy = { ...metaStub } as Record<string, unknown>;
    delete legacy['transcriptSummary'];
    delete legacy['analysis'];
    const component = await createComponent(
      {},
      { isDesktop: true, recordingAiMetaLoad: async () => legacy },
    );
    const rec = radioRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadPersistedAi();

    expect(component.summaryFor(rec)).toBe('The council funded a library.');
    expect(component.analysisFor(rec)).toBeUndefined();
  });

  it('diagnoses a failed capture from its row and keeps the log as evidence', async () => {
    const diagnose = vi.fn(async () => ({
      diagnosis: 'Likely cause: disk full.\nNext steps:\n- free space',
      logExcerpt: 'No space left on device',
      logSource: 'Show_1.err.log',
    }));
    const component = await createComponent({}, { isDesktop: true, ollamaDiagnoseRecording: diagnose });
    const rec = radioRec({ size: 0 });

    expect(component.isFailedCapture(rec)).toBe(true);
    await component.diagnoseRecording(rec);

    // The shell reads the log itself — the row (not log text) is the payload.
    expect(diagnose).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'radio',
        title: 'Morning Show',
        channel: '94.5 FM',
        filePath: '/rec/Show_1.mp4',
        sizeBytes: 0,
        durationSeconds: 600,
      }),
    );
    expect(component.diagnosisFor(rec)?.logSource).toBe('Show_1.err.log');
    expect(component.diagnosisFor(rec)?.logExcerpt).toContain('No space left');
  });

  it('surfaces a diagnosis failure on the row instead of a fake cause', async () => {
    const component = await createComponent(
      {},
      {
        isDesktop: true,
        ollamaDiagnoseRecording: vi.fn(async () => {
          throw new Error('ollama unreachable');
        }),
      },
    );
    const rec = radioRec({ size: 0 });

    await component.diagnoseRecording(rec);

    expect(component.diagnosisFor(rec)).toBeUndefined();
    expect(component.diagnoseErrorFor(rec)).toBe('Diagnosis failed — is Ollama running?');
  });

  /// The shell diagnoses a failed capture on its own and stores the answer
  /// beside the file; the row must show it without anyone pressing a button.
  it('shows the automatic post-mortem stored beside a failed capture', async () => {
    const load = vi.fn(async () => ({
      diagnosis: {
        diagnosis: 'Likely cause: the stream URL moved.\nNext steps:\n- re-map the channel',
        logExcerpt: 'HTTP error 404',
        logSource: 'Show_1.err.log',
        model: 'ornith:latest',
        generatedMs: 1_792_627_200_000,
        kind: 'capture',
        error: 'ffmpeg exited with an error',
      },
      cause: null,
      stoppedOutside: false,
    }));
    const component = await createComponent(
      {},
      { isDesktop: true, recordingFailureDiagnosis: load },
    );
    const rec = radioRec({ size: 0 });

    await (component as any).loadAutoDiagnoses([rec]);

    expect(load).toHaveBeenCalledWith('/rec/Show_1.mp4', null);
    expect(component.autoDiagnosisFor(rec)?.diagnosis).toContain('the stream URL moved');
    expect(component.autoDiagnosisFor(rec)?.logSource).toBe('Show_1.err.log');
  });

  /// A deploy, the stall reaper or the OOM killer ends a capture with a SIGNAL,
  /// which leaves ffmpeg no stderr — so the row's own error reads as an
  /// unexplained crash. The chip comes from the stored post-mortem, and only
  /// for those: a capture that failed on the STREAM must not wear it.
  it('labels a capture the app stopped from outside, not one the stream broke', async () => {
    const sidecars: Record<string, unknown> = {
      '/rec/Deploy_1.mp4': {
        diagnosis:
          'Likely cause: The recorder was stopped from outside — ffmpeg did not fail on the stream.',
        logExcerpt: null,
        logSource: null,
        model: null,
        generatedMs: 1_792_627_200_000,
        kind: 'capture',
        error: 'ffmpeg was killed by signal 9 (SIGKILL)',
      },
      '/rec/Stream_1.mp4': {
        diagnosis: "Likely cause: Codec 'ac3' is not supported by the bitstream filter 'aac_adtstoasc'.",
        logExcerpt: "Codec 'ac3' is not supported",
        logSource: 'Stream_1.err.log',
        model: null,
        generatedMs: 1_792_627_200_000,
        kind: 'capture',
        error: 'ffmpeg exited with an error',
      },
    };
    const component = await createComponent(
      {},
      {
        isDesktop: true,
        recordingFailureDiagnosis: async (filePath: string) => ({
          diagnosis: sidecars[filePath] ?? null,
          cause: null,
          stoppedOutside: false,
        }),
      },
    );
    const stopped = radioRec({ id: 'deploy', filePath: '/rec/Deploy_1.mp4', size: 1024, status: 'failed' });
    const broken = radioRec({ id: 'stream', filePath: '/rec/Stream_1.mp4', size: 1024, status: 'failed' });

    await (component as any).loadAutoDiagnoses([stopped, broken]);

    expect(component.outsideStop(stopped)).toBe(true);
    expect(component.outsideStop(broken)).toBe(false);
    // The row says it in one place, as a warning: the media that landed plays.
    const notice = component.captureNotice(stopped);
    expect(notice?.tone).toBe('warning');
    expect(notice?.text).toContain('Stopped from outside');
    expect(notice?.text).toContain('not the stream');
    expect(notice?.title).toContain('stall reaper');
    // A stream failure keeps its own reason and its error colour.
    const brokenNotice = component.captureNotice(broken);
    expect(brokenNotice?.tone).toBe('error');
    expect(brokenNotice?.text).toContain('Capture failed');
    // The row is still explainable — the chip adds the difference, it does not
    // replace the reason.
    expect(component.autoDiagnosisFor(broken)?.logSource).toBe('Stream_1.err.log');
    // A row with no sidecar yet (the pass has not reached it) is not labelled.
    expect(component.outsideStop(radioRec({ id: 'fresh', size: 0 }))).toBe(false);
    expect(component.outsideStopHint).toContain('stall reaper');
    expect(component.outsideStopHint).toContain('OOM killer');
  });

  /// Rules first, model second: the shell's signature table names a failure
  /// without any post-mortem, so a row that went wrong reads as its CAUSE at
  /// once instead of showing "SIGKILL — no stderr at all" (or nothing) until a
  /// model gets round to it.
  it('shows the rules sentence for a failed capture before any post-mortem exists', async () => {
    const answers: Record<string, unknown> = {
      '/rec/Deploy_2.mp4': {
        diagnosis: null,
        cause: 'The recorder was stopped from outside — ffmpeg did not fail on the stream.',
        stoppedOutside: true,
      },
      '/rec/Codec_2.mp4': {
        diagnosis: null,
        cause: "The recorder forced an AAC-only bitstream filter onto an AC-3 track.",
        stoppedOutside: false,
      },
      '/rec/Unknown_2.mp4': { diagnosis: null, cause: null, stoppedOutside: false },
    };
    const component = await createComponent(
      {},
      {
        isDesktop: true,
        recordingFailureDiagnosis: async (filePath: string) =>
          answers[filePath] ?? { diagnosis: null, cause: null, stoppedOutside: false },
      },
    );
    const killNote = 'SIGKILL — no stderr at all: an external kill';
    const dropped = radioRec({
      id: 'deploy2',
      filePath: '/rec/Deploy_2.mp4',
      size: 1024,
      status: 'failed',
      captureError: killNote,
    });
    const codec = radioRec({
      id: 'codec2',
      filePath: '/rec/Codec_2.mp4',
      size: 0,
      captureError: "Codec 'ac3' is not supported by the bitstream filter 'aac_adtstoasc'",
    });
    const unknown = radioRec({
      id: 'unknown2',
      filePath: '/rec/Unknown_2.mp4',
      size: 0,
      captureError: 'something nobody has met yet',
    });

    await (component as any).loadAutoDiagnoses([dropped, codec, unknown]);

    // The row's error rode along, which is what the table answered from.
    expect(component.autoDiagnosisFor(dropped)).toBeUndefined();
    expect(component.outsideStop(dropped)).toBe(true);
    expect(component.captureNotice(dropped)?.text).toContain('Stopped from outside');

    // The badge carries the cause; the raw ffmpeg text stays as the tooltip.
    const codecNotice = component.captureNotice(codec);
    expect(codecNotice?.tone).toBe('error');
    expect(codecNotice?.text).toContain('AAC-only bitstream filter');
    expect(codecNotice?.title).toContain('aac_adtstoasc');

    // No signature matched: the raw error stands, unembellished.
    expect(component.causeFor(unknown)).toBeUndefined();
    expect(component.captureNotice(unknown)?.text).toContain('something nobody has met yet');
  });


  /// Playback rides the same whisper sidecar the library reads: the cue that
  /// belongs to the current position is on screen while the capture plays.
  it('shows the transcript cue for the current playback position', async () => {
    const cues = [
      { startMs: 0, endMs: 4_000, text: 'Welcome to the Morning Show' },
      { startMs: 62_000, endMs: 65_000, text: 'Traffic on the 10 is slow' },
    ];
    const component = await createComponent(
      {},
      { isDesktop: true, recordingTranscriptCues: async () => cues },
    );
    const rec = radioRec();

    (component as any).startPlaybackUrl('asset://localhost/Show_1.mp4', rec);
    await (component as any).loadPlaybackCues(rec);
    expect(component.playbackCues().length).toBe(2);

    component.playbackCurrentTime.set(63);
    expect(component.activePlaybackCue()?.text).toBe('Traffic on the 10 is slow');
    component.playbackCurrentTime.set(30);
    expect(component.activePlaybackCue()).toBeNull();

    (component as any).stopPlayback();
    expect(component.playbackCues()).toEqual([]);
  });

  it('only marks zero-byte native captures as failed', async () => {
    const component = await createComponent({});
    expect(component.isFailedCapture(radioRec({ size: 0 }))).toBe(true);
    expect(component.isFailedCapture(radioRec())).toBe(false);
    expect(component.isFailedCapture({ size: 0 })).toBe(false);
  });

  it('shows the shell capture verdict for a partial capture, quoting its reason', async () => {
    const component = await createComponent({});

    // The Housemaid shape: 58 MB / 10 min of a 2 h window. Playable file,
    // nothing in size or duration to flag it — only the shell's verdict.
    const partial = radioRec({
      size: 58_910_673,
      durationSeconds: 599,
      status: 'failed',
      captureError: '[tcp @ 3] Failed to resolve hostname tvsen7.aynascope.net',
    });
    const notice = component.captureNotice(partial);
    expect(notice?.tone).toBe('error');
    expect(notice?.text).toContain('Failed to resolve hostname');

    // Recovered-after-app-exit captures are a warning, not a failure.
    const interrupted = radioRec({ status: 'interrupted', captureError: 'capture ended early — 10 min of video for a 116 min window' });
    expect(component.captureNotice(interrupted)?.tone).toBe('warning');
    expect(component.captureNotice(interrupted)?.text).toContain('ended early');

    // A clean capture (and a legacy NULL-status row) says nothing.
    expect(component.captureNotice(radioRec({ status: 'completed' }))).toBeNull();
    expect(component.captureNotice(radioRec())).toBeNull();
    // Browser-side rows are not shell captures at all.
    expect(component.captureNotice({ size: 0, status: 'failed' })).toBeNull();

    // Zero bytes keeps the old wording even without a shell verdict.
    expect(component.captureNotice(radioRec({ size: 0 }))?.text).toContain('no media was written');
  });

  const metaStub = {
    title: null,
    summary: 'The council funded a library.',
    transcriptSummary: 'The council funded a library after a long debate.',
    analysis: 'Topics:\n- library',
    topics: ['library', 'Transit'],
    tags: ['library', 'weather'],
    people: ['Ana Ruiz'],
    places: ['Phoenix'],
    organizations: ['City Council'],
    language: 'en',
    ads: [{ at: '00:02:10.000', note: "Bob's Auto Parts" }],
    music: [],
    model: 'qwen3.5',
    generatedAtMs: 1,
  };

  it('shows the tags the shell persisted, deduped case-insensitively', async () => {
    const component = await createComponent(
      {},
      { isDesktop: true, recordingAiMetaLoad: async () => metaStub },
    );
    const rec = radioRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadPersistedAi();

    expect(component.aiMetaFor(rec)?.ads[0].note).toBe("Bob's Auto Parts");
    // "library" appears in topics and tags; chips carry it once.
    expect(component.aiFacets(rec)).toEqual(['library', 'Transit', 'weather']);
  });

  it('leaves a capture with no AI document blank instead of asking a model', async () => {
    const tag = vi.fn();
    const component = await createComponent(
      {},
      { isDesktop: true, ollamaRecordingMetadata: tag, recordingAiMetaLoad: async () => null },
    );
    const rec = radioRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadPersistedAi();

    expect(tag).not.toHaveBeenCalled();
    expect(component.aiMetaFor(rec)).toBeUndefined();
    expect(component.aiFacets(rec)).toEqual([]);
    expect(component.summaryFor(rec)).toBeUndefined();
  });

  it('restores persisted AI metadata and thumbnails without a model run', async () => {
    const tag = vi.fn();
    const component = await createComponent(
      {},
      {
        isDesktop: true,
        ollamaRecordingMetadata: tag,
        recordingAiMetaLoad: async () => metaStub,
        recordingThumbnailLoad: async () => ({
          thumbPath: '/rec/TV_1.thumb.jpg', caption: 'A news desk.', frameIndex: 2, cached: true,
        }),
        nativePathUrl: async () => 'asset://localhost/%2Frec%2FTV_1.thumb.jpg',
      },
    );
    const radio = radioRec();
    const tv = {
      id: 'tv1', native: true, kind: 'tv', filePath: '/rec/TV_1.mp4', fileName: 'TV_1.mp4', size: 900,
    };
    (component as any).nativeRecordings = signal([radio, tv]);

    await (component as any).loadPersistedAi();

    expect(tag).not.toHaveBeenCalled();
    expect(component.aiMetaFor(radio)?.summary).toContain('library');
    expect(component.aiMetaFor(tv)?.summary).toContain('library');
    expect(component.thumbnailFor(tv)?.caption).toBe('A news desk.');
    expect(component.thumbnailUrlFor(tv)).toContain('TV_1.thumb.jpg');
    // Radio captures have no video frames: no thumbnail load is attempted.
    expect(component.thumbnailFor(radio)).toBeUndefined();
  });

  it('shows the caption of the thumbnail the shell picked', async () => {
    const make = vi.fn();
    const component = await createComponent(
      {},
      {
        isDesktop: true,
        ollamaRecordingThumbnail: make,
        recordingThumbnailLoad: async () => ({
          thumbPath: '/rec/TV_1.thumb.jpg', caption: 'A presenter at a desk.', frameIndex: 1, cached: true,
        }),
        nativePathUrl: async () => 'asset://localhost/thumb.jpg',
      },
    );
    const tv = { id: 'tv1', native: true, kind: 'tv', filePath: '/rec/TV_1.mp4', size: 900 };
    (component as any).nativeRecordings = signal([tv]);

    await (component as any).loadPersistedAi();

    expect(make).not.toHaveBeenCalled();
    expect(component.thumbnailUrlFor(tv)).toBe('asset://localhost/thumb.jpg');
    expect(component.thumbnailFor(tv)?.caption).toContain('presenter');
  });

  it('asks for no thumbnail when the shell has not produced one', async () => {
    const make = vi.fn();
    const component = await createComponent(
      {},
      { isDesktop: true, ollamaRecordingThumbnail: make, recordingThumbnailLoad: async () => null },
    );
    const tv = { id: 'tv1', native: true, kind: 'tv', filePath: '/rec/TV_1.mp4', size: 900 };
    (component as any).nativeRecordings = signal([tv]);

    await (component as any).loadPersistedAi();

    expect(make).not.toHaveBeenCalled();
    expect(component.thumbnailFor(tv)).toBeUndefined();
  });

  it('searches transcripts by meaning with local embeddings', async () => {
    const search = vi.fn(async () => [{
      filePath: '/rec/Show_2.mp4',
      fileName: 'Show_2.mp4',
      score: 0.82,
      ts: '00:12:30.000',
      text: 'the council approved new housing near the station',
    }]);
    const component = await createComponent(
      {},
      { isDesktop: true, ollamaTranscriptSearch: search },
    );
    // Fake timers AFTER creation: Angular's effects need the real scheduler
    // at bootstrap; only the debounce below is faked.
    vi.useFakeTimers();
    try {
      component.onSemanticSearch('housing policy');
      await vi.advanceTimersByTimeAsync(600);

      expect(search).toHaveBeenCalledWith('housing policy', 12);
      expect(component.semanticHits().length).toBe(1);
      expect(component.semanticHits()[0].score).toBeCloseTo(0.82);
      expect(component.semanticError()).toBeNull();

      // A missing embedding model is surfaced, never reported as "no results".
      search.mockRejectedValueOnce("embedding model 'nomic-embed-text' unavailable");
      component.onSemanticSearch('housing policy');
      await vi.advanceTimersByTimeAsync(600);
      expect(component.semanticHits()).toEqual([]);
      expect(component.semanticError()).toContain('nomic-embed-text');
    } finally {
      vi.useRealTimers();
    }
  });
});

const videoMeta = {
  title: null,
  summary: 'Council news.',
  transcriptSummary: 'The council funded a library after a long debate.',
  analysis: 'Topics:\n- library',
  topics: ['library'], tags: [], people: [], places: [], organizations: [],
  language: 'en', ads: [], music: [], model: 'qwen3.5', generatedAtMs: 1,
};

describe('RecordingsListComponent — post-recording AI on video', () => {
  const VTT = [
    'WEBVTT',
    '',
    '00:00:05.000 --> 00:00:08.000',
    'Host: welcome back',
    '',
  ].join('\n');

  /** A TV/IPTV capture: same library row shape as radio, minus the kind. */
  const videoRec = (extra: Record<string, unknown> = {}) => ({
    id: 'v1',
    native: true,
    kind: 'iptv',
    filePath: '/rec/TV_1.mp4',
    fileName: 'TV_1.mp4',
    showTitle: 'Evening News',
    channelName: '12.1',
    size: 900_000,
    durationSeconds: 1800,
    ...extra,
  });

  it('shows a TV capture\'s AI summary from the shell document', async () => {
    const summarize = vi.fn();
    const component = await createComponent(
      {},
      {
        isDesktop: true,
        ollamaSummarizeRecording: summarize,
        recordingAiMetaLoad: async () => ({ ...videoMeta }),
      },
    );
    const rec = videoRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadPersistedAi();

    // Video rows used to be excluded from every AI action; the pipeline treats
    // a TV capture exactly like a radio one (whisper reads the mp4 audio).
    expect(summarize).not.toHaveBeenCalled();
    expect(component.summaryFor(rec)).toContain('council funded a library');
  });

  it('shows analysis and tags for a TV capture like a radio one', async () => {
    const component = await createComponent(
      {},
      { isDesktop: true, recordingAiMetaLoad: async () => ({ ...videoMeta }) },
    );
    const rec = videoRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadPersistedAi();

    expect(component.analysisFor(rec)).toContain('library');
    expect(component.aiFacets(rec)).toEqual(['library']);
  });

  it('expands the transcript on demand and reads the sidecar once', async () => {
    const readTranscript = vi.fn(async () => VTT);
    const component = await createComponent(
      {
        radioRecordingTranscript: readTranscript,
        recordingTranscriptSource: async () => 'whisper',
      },
      { isDesktop: true },
    );
    const rec = videoRec();

    expect(component.transcriptOpenFor(rec)).toBe(false);
    await component.toggleTranscript(rec);

    expect(component.transcriptOpenFor(rec)).toBe(true);
    expect(component.transcriptFor(rec)).toContain('welcome back');
    expect(readTranscript).toHaveBeenCalledTimes(1);

    // Collapsing keeps the text cached; expanding again re-reads nothing.
    await component.toggleTranscript(rec);
    expect(component.transcriptOpenFor(rec)).toBe(false);
    await component.toggleTranscript(rec);
    expect(readTranscript).toHaveBeenCalledTimes(1);
  });

  it('says the transcript is still coming instead of offering a button', async () => {
    const component = await createComponent(
      { recordingTranscriptSource: async () => null },
      { isDesktop: true },
    );
    const rec = videoRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadTranscriptIndex([rec]);

    expect(component.transcriptKnown(rec)).toBe(false);
    // The template's honest hint, not an action: nothing is triggered here.
    expect(component.hasCaptureMedia(rec)).toBe(true);
  });

  it('shows no transcript panel for a capture that wrote no media', async () => {
    const source = vi.fn(async () => 'whisper');
    const component = await createComponent(
      { recordingTranscriptSource: source },
      { isDesktop: true },
    );
    const failed = videoRec({ size: 0 });
    (component as any).nativeRecordings = signal([failed]);

    await (component as any).loadTranscriptIndex([failed]);

    expect(component.hasCaptureMedia(failed)).toBe(false);
    expect(source).not.toHaveBeenCalled();
  });

  it('labels a broadcast-captions transcript with its source', async () => {
    const component = await createComponent(
      {
        radioRecordingTranscript: async () => VTT,
        recordingTranscriptSource: async () => 'captions',
      },
      { isDesktop: true },
    );
    const rec = videoRec();

    await component.toggleTranscript(rec);

    expect(component.transcriptFor(rec)).toContain('welcome back');
    expect(component.transcriptSourceFor(rec)).toBe('captions');
  });

  it('shows which language the programme\'s captions were in', async () => {
    // Ocean's Twelve: Cinemax broadcast SPANISH captions on the service
    // ffmpeg decodes by default, on an English channel.
    const component = await createComponent(
      {
        radioRecordingTranscript: async () => VTT,
        recordingTranscriptSource: async () => 'captions',
        recordingTranscriptLanguage: async () => 'es',
      },
      { isDesktop: true },
    );
    const rec = videoRec();

    await component.toggleTranscript(rec);

    expect(component.transcriptBadge(rec)).toBe('CC · ES');
  });

  it('reads the transcript badge from the shell on refresh, loading no text', async () => {
    let language = 'es';
    const readTranscript = vi.fn(async () => VTT);
    const component = await createComponent(
      {
        radioRecordingTranscript: readTranscript,
        recordingTranscriptSource: async () => 'captions',
        recordingTranscriptLanguage: async () => language,
      },
      { isDesktop: true },
    );
    const rec = videoRec();
    (component as any).nativeRecordings = signal([rec]);

    await (component as any).loadTranscriptIndex([rec]);

    expect(component.transcriptKnown(rec)).toBe(true);
    expect(component.transcriptBadge(rec)).toBe('CC · ES');
    expect(readTranscript).not.toHaveBeenCalled();

    // The shell rebuilt the captions in the preferred language; the next
    // refresh picks the new language up (no button involved).
    language = 'en';
    (component as any).setTranscriptSource(rec, null);
    await (component as any).loadTranscriptIndex([rec]);
    expect(component.transcriptBadge(rec)).toBe('CC · EN');
  });

  it('labels a whisper transcript', async () => {
    const component = await createComponent(
      {
        radioRecordingTranscript: async () => VTT,
        recordingTranscriptSource: async () => 'whisper',
      },
      { isDesktop: true },
    );
    const rec = videoRec();

    await component.toggleTranscript(rec);

    expect(component.transcriptSourceFor(rec)).toBe('whisper');
  });

  it('still opens a transcript when the shell cannot report its source', async () => {
    // Older shell / plain browser: no source call at all — a label must never
    // cost the text.
    const component = await createComponent(
      { radioRecordingTranscript: async () => VTT },
      { isDesktop: true },
    );
    const rec = videoRec();

    await component.toggleTranscript(rec);

    expect(component.transcriptFor(rec)).toContain('welcome back');
    expect(component.transcriptSourceFor(rec)).toBeUndefined();
  });
});

/**
 * "Organize library" moves every capture into a per-show folder and rewrites
 * library rows, so the page must never do it on one press: the first press is
 * the shell's dry run, the second applies that exact plan.
 */
describe('RecordingsListComponent — airings that need an explanation', () => {
  const now = Date.now();
  const deferred = {
    id: 'deferred-1',
    showTitle: 'Bull',
    channelName: 'ION',
    streamUrl: 'atsc://rf=24;program=1',
    startTimeMs: now + 10 * 60_000,
    endTimeMs: now + 70 * 60_000,
    status: 'scheduled' as const,
    error: 'this machine can carry 1 OTA capture at a time (2 tuners, but each one is a full HD transcode) — in use now: CBS 5; stop one before starting another',
    
  };
  const missed = {
    id: 'missed-1',
    showTitle: 'NCIS',
    channelName: 'WXYZ',
    streamUrl: 'atsc://rf=33;program=1',
    startTimeMs: now - 3 * 60 * 60_000,
    endTimeMs: now - 2 * 60 * 60_000,
    status: 'missed' as const,
    error: 'recording window passed while this machine was already recording the most it can carry at once',
  };
  const plain = {
    id: 'plain-1',
    showTitle: 'Jeopardy',
    channelName: 'KTVK',
    streamUrl: 'atsc://rf=10;program=1',
    startTimeMs: now + 5 * 60 * 60_000,
    endTimeMs: now + 6 * 60 * 60_000,
    status: 'scheduled' as const,
    error: null,
  };
  const done = { ...plain, id: 'done-1', showTitle: 'Wheel', status: 'completed' as const };

  async function render(schedules: unknown[]) {
    const cancel = vi.fn(async () => undefined);
    await TestBed.configureTestingModule({
      imports: [RecordingsListComponent],
      providers: [
        {
          provide: LocalIptvRecordingsService,
          useValue: { recordings: () => [], refresh: async () => undefined, playRequest: () => null },
        },
        {
          provide: IptvRecordingSchedulerService,
          useValue: {
            schedules: () => schedules,
            seriesRules: () => [],
            notifications: () => noticeFeed,
            tunerConflicts: () => ({ tuners: 0, capacity: 0, limitedBy: 'tuners', byId: new Map(), groups: [] }),
            tunerBusy: () => [],
            idleViewsFreed: () => [],
            refreshTunerCount: async () => 2,
            cancel,
          },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(RecordingsListComponent);
    fixture.detectChanges();
    return { el: fixture.nativeElement as HTMLElement, cancel };
  }

  /**
   * A deferred airing, a missed one and a failed one are the ENGINE's business:
   * it retries, rebooks and repairs them on its own schedule, and the reason
   * lives in Scheduled Recordings and in About. Opening the library is not the
   * moment a viewer wants a report on the scheduler.
   */
  it('keeps a deferred or missed airing off the library page', async () => {
    const { el } = await render([deferred, missed, plain, done]);

    expect(el.querySelector('.dvr-trouble-panel')).toBeNull();
    expect(el.textContent).not.toContain('needs attention');
  });
});

/**
 * "Suggested for you" is the DVR reading this library's own taste against the
 * stored guide. The page never books anything on its own: it shows the queue
 * and presses a button, and the shell re-checks the guide before writing a row
 * (so a stale suggestion is refused, not recorded as nothing).
 */
describe('RecordingsListComponent — suggested recordings', () => {
  const KEY = 'IONTV.us@1793000000000';
  const queue = (overrides: Record<string, unknown> = {}) => ({
    generatedMs: 1_760_000_000_000,
    mode: 'suggest',
    model: 'llama3.2:3b',
    tasteShows: [{ title: 'Bull', count: 3 }],
    genres: [{ genre: 'Drama', count: 4 }],
    candidates: [
      {
        key: KEY,
        stationId: 'IONTV.us',
        channel: 'ION Plus',
        title: 'Bull',
        episodeTitle: 'S6 E4',
        start: '2026-10-28T19:00:00Z',
        end: '2026-10-28T20:00:00Z',
        at: 1_793_000_000_000,
        category: 'Drama',
        score: 65,
        reason: 'you have recorded “Bull” before',
        basis: 'show',
      },
    ],
    booked: [],
    note: '1 airing(s) in the next day match your library — record one with a press.',
    ...overrides,
  });

  it('shows the stored queue and names why each airing is on it', async () => {
    const component = await createComponent({ autoRecordStatus: async () => queue() });

    await component.loadAutoRecord();

    const rows = component.autoRecordSuggestions();
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Bull');
    expect(component.suggestionBasisLabel(rows[0].basis)).toBe('in your library');
    expect(component.suggestionBasisLabel('series')).toBe('series rule');
    expect(component.suggestionBasisLabel('genre')).toBe('new — genre you watch');
  });

  it('books one with a press and says what the shell did', async () => {
    const accept = vi.fn(async () => ({ booked: true, title: 'Bull', channel: 'ION Plus' }));
    const component = await createComponent({
      autoRecordStatus: async () => queue(),
      autoRecordAccept: accept,
    });
    await component.loadAutoRecord();

    await component.acceptSuggestion(component.autoRecordSuggestions()[0]);

    expect(accept).toHaveBeenCalledWith(KEY);
    expect(component.autoRecordNotice()).toContain('Queued “Bull”');
    expect(component.autoRecordBusy()).toBe(false);
  });

  it('repeats the shell\'s reason when an airing can no longer be booked', async () => {
    const component = await createComponent({
      autoRecordStatus: async () => queue(),
      autoRecordAccept: async () => ({
        booked: false,
        reason: 'that airing is no longer in the stored guide — the guide keeps about a day',
      }),
    });
    await component.loadAutoRecord();

    await component.acceptSuggestion(component.autoRecordSuggestions()[0]);

    expect(component.autoRecordNotice()).toContain('no longer in the stored guide');
  });

  it('drops a dismissed suggestion from the panel on the spot', async () => {
    const dismiss = vi.fn(async () => true);
    const component = await createComponent({
      autoRecordStatus: async () => queue(),
      autoRecordDismiss: dismiss,
    });
    await component.loadAutoRecord();

    await component.dismissSuggestion(component.autoRecordSuggestions()[0]);

    expect(dismiss).toHaveBeenCalledWith(KEY);
    expect(component.autoRecordSuggestions()).toHaveLength(0);
  });

  it('switches the mode and reads the state back from the shell', async () => {
    const setMode = vi.fn(async () => 'auto');
    const component = await createComponent({
      autoRecordStatus: async () => queue({ mode: 'off' }),
      autoRecordModeSet: setMode,
    });
    await component.loadAutoRecord();
    expect(component.autoRecord()?.mode).toBe('off');

    await component.setAutoRecordMode('auto');

    expect(setMode).toHaveBeenCalledWith('auto');
    expect(component.autoRecordNotice()).toContain('records the strongest');
    // A stored pass predates the switch, so the mode is re-read from the shell.
    expect(setMode).toHaveBeenCalledTimes(1);
  });

  it('stays out of the way when the shell cannot answer', async () => {
    const component = await createComponent({ available: false });

    await component.loadAutoRecord();

    expect(component.autoRecord()).toBeNull();
    expect(component.autoRecordSuggestions()).toEqual([]);
  });
});

/**
 * "Now Playing" is the recordings.
 *
 * Every one of these panels used to sit above the tiles with an explanation
 * nobody had asked for: a tuner conflict, a stream the host stopped, the series
 * sweep's last pass, the organizer's survey. They are maintenance — work the app
 * does, or has already done, on its own — and opening a library to find a show
 * should not mean scrolling past them to reach one.
 */
describe('RecordingsListComponent — the recordings come first', () => {
  it('is the recordings: no maintenance above the tiles', async () => {
    await TestBed.configureTestingModule({
      imports: [RecordingsListComponent],
      providers: [
        { provide: LocalIptvRecordingsService, useValue: { recordings: () => [], refresh: async () => undefined, playRequest: () => null } },
        {
          provide: IptvRecordingSchedulerService,
          useValue: {
            schedules: () => [],
            seriesRules: () => [],
            notifications: () => [],
            // A conflict, a stopped stream and a full tuner set that the page
            // must NOT turn into panels.
            tunerConflicts: () => ({
              tuners: 1,
              capacity: 1,
              limitedBy: 'tuners' as const,
              byId: new Map(),
              groups: [{
                startMs: 0,
                endMs: 60_000,
                tuners: 1,
                capacity: 1,
                limitedBy: 'tuners' as const,
                recordings: [],
              }],
            }),
            tunerBusy: () => [{ title: 'CBS 5', channel: 'CBS 5' }],
            idleViewsFreed: () => [{ atMs: 1, kind: 'live', title: 'KPNX', channel: 'KPNX' }],
            refreshTunerCount: async () => 1,
            cancel: async () => undefined,
          },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(RecordingsListComponent);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;

    for (const selector of ['.tuner-conflict-panel', '.freed-views-panel', '.series-sweep-panel', '.organize-panel']) {
      expect(el.querySelector(selector), selector).toBeNull();
    }
    // The library itself is what is left.
    expect(el.querySelector('.recordings-page-title')?.textContent).toContain('Now Playing');
    // The transcripts search is the only thing above the tiles.
    expect(el.querySelector('.transcript-search-panel')).not.toBeNull();
  });
});


/**
 * The library's filters: film / series / sport, genre, and the guide's content
 * rating. Every value comes from metadata the tiles already fetch (SD program
 * details + the organizer's stored genre), so a capture the guide never placed
 * is "Other" rather than a guess — and a filter nothing carries is not offered.
 */
describe('RecordingsListComponent library filters', () => {
  it('filters by type, genre and the guide rating, and offers only what exists', async () => {
    const component = await createComponent({
      sdEpgProgramDetail: async (id: string) => ({
        ...sdDetailStub(),
        entityType: id === 'SH-FILM' ? 'movie' : 'episode',
        rating: id === 'SH-FILM' ? 'PG-13' : 'TV-14',
        genres: id === 'SH-FILM' ? ['Action', 'Movie'] : ['Drama'],
      }),
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: async () => null,
    });
    const film = plainRec('r1', 'Bad Moms', {
      native: true, kind: 'iptv', sdProgramId: 'SH-FILM', channelName: 'Moviesphere',
      filePath: '/rec/Bad_Moms_1.mp4', startTime: '2026-10-21T20:00:00Z', size: 400_000,
    });
    const episode = plainRec('r2', 'The Early Edition', {
      native: true, kind: 'iptv', sdProgramId: 'SH-SERIES', channelName: 'ION',
      filePath: '/rec/Early_Edition_1.mp4', startTime: '2026-10-20T20:00:00Z', size: 500_000,
    });
    (component as any).recordings = signal([film, episode]);
    await (component as any).loadProgramDetails();

    // SD's own entityType decides the kind…
    expect(component.kindOf(film)).toBe('Movie');
    expect(component.kindOf(episode)).toBe('Series');
    // …and a format word is a KIND, never a genre chip.
    expect(component.genresOf(film)).toEqual(['Action']);
    expect(component.ratingOf(film)).toBe('PG-13');
    expect(component.ratingOf(episode)).toBe('TV-14');

    expect(component.filterOptions().kinds.map((k) => k.value).sort())
      .toEqual(['Movie', 'Series']);
    expect(component.filterOptions().genres.map((g) => g.value).sort())
      .toEqual(['Action', 'Drama']);
    expect(component.filterOptions().ratings.map((r) => r.value).sort())
      .toEqual(['PG-13', 'TV-14']);

    component.setKindFilter('Movie');
    expect(component.captureTiles().map((rec: any) => rec.id)).toEqual(['r1']);
    component.setKindFilter('all');
    component.setGenreFilter('drama');
    expect(component.captureTiles().map((rec: any) => rec.id)).toEqual(['r2']);
    component.setGenreFilter('all');
    component.setRatingFilter('PG-13');
    expect(component.captureTiles().map((rec: any) => rec.id)).toEqual(['r1']);
    expect(component.filtersActive()).toBe(true);
    // The show grid is narrowed by the same rows, so a filter cannot leave a
    // tile counting episodes it excluded.
    expect(component.visibleGroups().map((g: any) => g.title)).toEqual(['Bad Moms']);

    component.clearFilters();
    expect(component.filtersActive()).toBe(false);
    expect(component.captureTiles().map((rec: any) => rec.id).sort()).toEqual(['r1', 'r2']);
    // Newest first — the order a person acts in.
    expect(component.captureTiles().map((rec: any) => rec.id)).toEqual(['r1', 'r2']);
  });

  it('calls a capture the guide never placed Other, and keeps the stored genre', async () => {
    const component = await createComponent({
      sdEpgProgramDetail: async () => null,
      sdEpgProgramSearch: async () => [],
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: async () => null,
    });
    const unknown = plainRec('r1', 'Mystery Capture', {
      native: true, kind: 'iptv', filePath: '/rec/a.mp4',
    });
    const placed = plainRec('r2', 'Joker', {
      native: true, kind: 'iptv', filePath: '/rec/b.mp4', genre: 'Crime drama',
    });
    (component as any).recordings = signal([unknown, placed]);
    await (component as any).loadProgramDetails();

    expect(component.kindOf(unknown)).toBe('Other');
    // The organizer's stored genre outlives the guide it came from.
    expect(component.genresOf(placed)).toEqual(['Crime drama']);
    // Nothing to rate is not a rating.
    expect(component.ratingOf(unknown)).toBeNull();
    expect(component.filterOptions().ratings).toEqual([]);
    expect(component.filterOptions().genres.map((g) => g.value)).toEqual(['Crime drama']);
  });

  it('gives a show tile the pills its episodes agree on, and none they do not', async () => {
    const component = await createComponent({
      sdEpgProgramDetail: async (id: string) => ({
        ...sdDetailStub(),
        entityType: id === 'SH-FILM' ? 'movie' : 'episode',
        rating: id === 'SH-FILM' ? 'PG-13' : 'TV-14',
        genres: id === 'SH-FILM' ? ['Action'] : ['Drama'],
      }),
      sdEpgStations: async () => [noopStation],
      sdEpgProgramAiring: async () => null,
    });
    const first = plainRec('r1', 'Bad Moms', {
      native: true, kind: 'iptv', sdProgramId: 'SH-FILM', channelName: 'Moviesphere',
      filePath: '/rec/Bad_Moms_1.mp4', startTime: '2026-10-21T20:00:00Z', size: 400_000,
    });
    const second = plainRec('r2', 'Bad Moms', {
      native: true, kind: 'iptv', sdProgramId: 'SH-FILM', channelName: 'Moviesphere',
      filePath: '/rec/Bad_Moms_2.mp4', startTime: '2026-10-19T20:00:00Z', size: 400_000,
    });
    const episode = plainRec('r3', 'Bull', {
      native: true, kind: 'iptv', sdProgramId: 'SH-SERIES', channelName: 'ION',
      filePath: '/rec/Bull_1.mp4', startTime: '2026-10-18T20:00:00Z', size: 500_000,
    });
    (component as any).recordings = signal([first, second, episode]);
    await (component as any).loadProgramDetails();

    // Two captures of one film agree on its kind, genre and rating.
    expect(component.showPills({ title: 'Bad Moms', recordings: [first, second] }))
      .toEqual({ kind: 'Movie', rating: 'PG-13', genres: ['Action'] });
    // A group whose episodes disagree says nothing rather than one row's guess.
    expect(component.showPills({ title: 'Mixed', recordings: [first, episode] }))
      .toEqual({ kind: null, rating: null, genres: expect.any(Array) });
    // A capture nothing has placed advertises no kind at all.
    const unplaced = plainRec('r4', 'Mystery Capture', {
      native: true, kind: 'iptv', filePath: '/rec/Mystery.mp4',
    });
    expect(component.showPills({ title: 'Mystery Capture', recordings: [unplaced] }))
      .toEqual({ kind: null, rating: null, genres: [] });
  });
});

/**
 * An expired guide: the SD capture no longer covers the airing, so the sidecar
 * beside the media is the only record of what the programme WAS. The kind and
 * the content rating live there (v3), which is what lets the library's filters
 * keep working on a capture nobody can re-query.
 */
describe('RecordingsListComponent library filters — an expired guide', () => {
  it('keeps the kind and rating a sidecar recorded, with no artwork at all', async () => {
    const component = await createComponent(
      {
        sdEpgProgramDetail: async () => null,
        sdEpgProgramSearch: async () => [],
        sdEpgStations: async () => [noopStation],
        sdEpgProgramAiring: async () => null,
        recordingSdMetaLoad: async () => ({
          v: 3,
          programId: 'SH-OLD',
          title: 'Old Movie',
          images: [],
          cast: [],
          genres: ['Action'],
          description: null,
          entityType: 'movie',
          rating: 'R',
        }),
        recordingSdMetaSave: async () => '/sidecar',
      },
    );
    const row = plainRec('r1', 'Old Movie', {
      native: true, kind: 'iptv', filePath: '/rec/old.mp4',
    });
    (component as any).recordings = signal([row]);
    await (component as any).loadProgramDetails();

    // Art-less, and still enough for every filter the page draws.
    expect(component.detailFor(row)).toBeTruthy();
    expect(component.kindOf(row)).toBe('Movie');
    expect(component.ratingOf(row)).toBe('R');
    expect(component.genresOf(row)).toEqual(['Action']);
    expect(component.filterOptions().ratings.map((r) => r.value)).toEqual(['R']);
    expect(component.filterOptions().kinds.map((k) => k.value)).toEqual(['Movie']);
  });
});
