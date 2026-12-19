import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';

import type { UpcomingGuide, UpcomingTitle } from '../../models/upcoming-guide.model';
import { NativeMediaService } from '../../services/native-media.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { IptvRecordingSchedulerService } from '../../services/iptv-recording-scheduler.service';
import type { TunerConflictGroup } from '../../services/tuner-conflict.util';
import { UpcomingComponent } from './upcoming.component';

const NOW = 1_800_000_000_000;

function title(n: number, over: Partial<UpcomingTitle> = {}): UpcomingTitle {
  const start = NOW + n * 3_600_000;
  return {
    key: `show-${n}`,
    title: `Show ${n}`,
    kind: 'movie',
    genres: ['Drama'],
    rating: 'TV-14',
    description: `About show ${n}`,
    programId: `p${n}`,
    airings: [
      {
        stationId: 'DEMO.us@SD',
        channelName: 'Demo',
        startMs: start,
        endMs: start + 7_200_000,
        recordable: true,
        streamUrl: 'atsc://rf=1;program=1',
      },
    ],
    ...over,
  };
}

function guide(titles: UpcomingTitle[], over: Partial<UpcomingGuide> = {}): UpcomingGuide {
  return {
    nowMs: NOW,
    days: 14,
    lineups: ['DEMO-OTA'],
    captureEndMs: null,
    titles,
    genres: [],
    ratings: [],
    totalTitles: titles.length,
    offset: 0,
    truncated: false,
    ...over,
  };
}

/** Let the load's own promise chain (and the poster chunks behind it) run. */
async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** Two OTA airings on a one-tuner box: the group the panel lists. */
function conflictGroup(): TunerConflictGroup {
  const row = (id: string, showTitle: string, offset: number) => ({
    id,
    showTitle,
    channelName: 'ION',
    streamUrl: 'atsc://rf=1;program=1',
    startMs: NOW + offset,
    endMs: NOW + offset + 3_600_000,
  });
  return {
    startMs: NOW,
    endMs: NOW + 3_600_000,
    tuners: 1,
    capacity: 1,
    limitedBy: 'tuners',
    recordings: [row('sid-1', 'Bull', 0), row('sid-2', 'NCIS', 600_000)],
  };
}

/** One queue row, in the shape the shell's schedule list sends. */
function queued(over: Record<string, unknown> = {}) {
  return {
    id: 'sid-9',
    stationId: 'DEMO.us@SD',
    programId: 0,
    showTitle: 'Blue Bloods',
    channelName: 'Demo',
    streamUrl: 'atsc://rf=1;program=1',
    startTimeMs: NOW - 3 * 3_600_000,
    endTimeMs: NOW - 2 * 3_600_000,
    createdAtMs: NOW - 4 * 3_600_000,
    status: 'missed',
    seriesKey: null,
    fileName: null,
    error: 'no free tuner — 1 of 1 in use: CBS 5',
    startedAtMs: null,
    ...over,
  };
}

function render(media: Record<string, unknown> = {}, scheduler: Record<string, unknown> = {}) {
  TestBed.configureTestingModule({
    providers: [
      // The trouble panel links to the library, so the component imports
      // RouterLink: a router provider is part of rendering it at all.
      provideRouter([]),
      // The shared AI panel injects the bridge; no model in unit tests.
      { provide: NativeBridgeService, useValue: { isDesktop: false } },
      {
        provide: NativeMediaService,
        useValue: {
          upcomingGuide: vi.fn(),
          sdEpgProgramDetail: vi.fn(),
          sdArtworkStatus: vi.fn().mockResolvedValue(null),
          ...media,
        },
      },
      {
        provide: IptvRecordingSchedulerService,
        useValue: {
          // Capacity 0 = unknown, the state the page treats as "no bound".
          refreshTunerCount: vi.fn().mockResolvedValue(undefined),
          schedules: () => [],
          seriesRules: () => [],
          schedule: vi.fn().mockResolvedValue({ id: 'sid-1' }),
          cancel: vi.fn().mockResolvedValue(undefined),
          conflictFor: () => undefined,
          otaCapacity: () => 0,
          tunerCount: () => 0,
          otaUnits: () => 0,
          otaHdUnits: () => 0,
          otaProgramUnits: () => 0,
          iptvCapacity: () => 0,
          ...scheduler,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(UpcomingComponent);
  fixture.detectChanges();
  return { fixture, component: fixture.componentInstance };
}

describe('UpcomingComponent', () => {
  it('writes the poster map once per chunk, not once per image', async () => {
    const titles = Array.from({ length: 12 }, (_, i) => title(i));
    const detail = vi.fn().mockResolvedValue({
      artwork: [{ mime: 'image/jpeg', dataBase64: 'AAAA' }],
    });
    const { component } = render({
      upcomingGuide: vi.fn().mockResolvedValue(guide(titles)),
      sdEpgProgramDetail: detail,
    });
    const merge = vi.spyOn(
      component as unknown as { mergePosters(found: Record<string, string>): void },
      'mergePosters',
    );

    await flush();

    // Twelve lookups (POSTER_BUDGET allows more than this page holds), but the
    // grid is only re-checked once per POSTER_CHUNK = 6 of them.
    expect(detail).toHaveBeenCalledTimes(12);
    expect(merge).toHaveBeenCalledTimes(2);
    expect(Object.keys(component.posters())).toHaveLength(12);
  });

  it('shows the plot the guide carried for each title', async () => {
    const { fixture } = render({
      upcomingGuide: vi
        .fn()
        .mockResolvedValue(guide([title(1, { description: 'Paul Atreides rises.' })])),
    });

    await flush();
    fixture.detectChanges();

    const plot = fixture.nativeElement.querySelector('.up-plot') as HTMLElement | null;
    expect(plot?.textContent?.trim()).toBe('Paul Atreides rises.');
    // The full text is on the element, because the tile clamps the paragraph.
    expect(plot?.getAttribute('title')).toBe('Paul Atreides rises.');
  });

  it('draws an airing list only while its drawer is open', async () => {
    const base = title(1);
    const first = base.airings[0];
    const two = {
      ...base,
      airings: [
        first,
        {
          ...first,
          startMs: first.startMs + 86_400_000,
          endMs: first.endMs + 86_400_000,
        },
      ],
    };
    const { fixture } = render({
      upcomingGuide: vi.fn().mockResolvedValue(guide([two])),
    });

    await flush();
    fixture.detectChanges();

    // Closed: the summary still says how many showings there are, but the rows
    // are not built — a Series window's 300 tiles used to put ~40,000 elements
    // on the page, and the chip's press paid for every one of them.
    const details = fixture.nativeElement.querySelector(
      'details.up-airings',
    ) as HTMLDetailsElement;
    expect(details.querySelector('summary')?.textContent).toContain('2 airings');
    expect(details.querySelectorAll('.up-airing__ok')).toHaveLength(0);
    // The two choices are on the tile itself, never behind the drawer: somebody
    // deciding whether to record this showing should not have to open a list to
    // find out how.
    const actions = fixture.nativeElement.querySelectorAll('.up-actions button');
    expect(actions).toHaveLength(2);
    expect(actions[0].textContent).toContain('Record current airing');
    expect(actions[1].textContent).toContain('Record series');
    expect(details.querySelector('.up-series__btn')).toBeNull();

    // Opening is the drawer's own event; the rows appear and the choices stay
    // where they were.
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    fixture.detectChanges();
    expect(details.querySelectorAll('.up-airing__ok')).toHaveLength(2);
    expect(details.querySelector('.up-series__btn')).toBeNull();
  });

  it('names the series rule that already booked the airing it shows', async () => {
    const base = title(1, { title: 'Bull' });
    const first = base.airings[0];
    const { fixture } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([base])) },
      {
        // Tonight's showing, already taken by this tile's OWN series rule.
        schedules: () => [
          queued({
            stationId: first.stationId,
            startTimeMs: first.startMs,
            endTimeMs: first.endMs,
            status: 'scheduled',
            seriesKey: 'demo.us@sd::bull',
            error: null,
          }),
        ],
      },
    );
    await flush();
    fixture.detectChanges();

    const button = fixture.nativeElement.querySelector('.up-rec') as HTMLButtonElement;
    // "Already scheduled" beside "Record series" read as two names for one
    // thing; the tile says whose booking it is.
    expect(button.textContent).toContain('Booked by series');
    expect(button.disabled).toBe(true);
    expect((fixture.nativeElement.querySelector('.up-why') as HTMLElement).textContent).toContain(
      'series rule already booked this airing',
    );
    // The drawer's own row says which booking holds it.
    expect(fixture.componentInstance.airingLabel(first)).toBe('series rule ✓');
  });

  it('leaves a hand-booked airing saying only that it is scheduled', async () => {
    const base = title(1, { title: 'Bull' });
    const first = base.airings[0];
    const { fixture } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([base])) },
      {
        schedules: () => [
          queued({
            stationId: first.stationId,
            startTimeMs: first.startMs,
            endTimeMs: first.endMs,
            status: 'scheduled',
            seriesKey: null,
            error: null,
          }),
        ],
      },
    );
    await flush();
    fixture.detectChanges();

    const button = fixture.nativeElement.querySelector('.up-rec') as HTMLButtonElement;
    expect(button.textContent).toContain('Already scheduled');
    expect(button.disabled).toBe(true);
    expect((fixture.nativeElement.querySelector('.up-why') as HTMLElement).textContent).toContain(
      'already in the queue',
    );
    expect(fixture.componentInstance.airingLabel(first)).toBe('scheduled ✓');
  });

  it('books the airing the tile names instead of a later one it could book instead', async () => {
    const base = title(1, { title: 'Bull' });
    const first = base.airings[0];
    const later = {
      ...first,
      startMs: first.startMs + 86_400_000,
      endMs: first.endMs + 86_400_000,
    };
    const schedule = vi.fn().mockResolvedValue(null);
    const { fixture } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([{ ...base, airings: [first, later] }])) },
      {
        // A busy tuner for the airing the tile names, a free one tomorrow. The
        // old button climbed to tomorrow's showing, so "record this film"
        // silently recorded a different airing than the one on screen.
        otaCapacity: () => 1,
        tunerCount: () => 1,
        schedule,
        schedules: () => [
          queued({
            stationId: 'OTHER.us@SD',
            startTimeMs: first.startMs,
            endTimeMs: first.endMs,
            status: 'scheduled',
            error: null,
          }),
        ],
      },
    );
    await flush();
    fixture.detectChanges();

    const button = fixture.nativeElement.querySelector('.up-rec') as HTMLButtonElement;
    expect(button.textContent).toContain('Record current airing');
    // The clash does not withdraw the choice — it explains it, and the press is
    // where the person says which show to give up.
    expect(button.disabled).toBe(false);
    expect((fixture.nativeElement.querySelector('.up-why') as HTMLElement).textContent).toContain(
      'clashes',
    );

    button.click();
    await flush();

    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule.mock.calls[0][0].startTimeMs).toBe(first.startMs);
    expect(schedule.mock.calls[0][0].stationId).toBe(first.stationId);
  });

  it('answers the clash a press creates, without cancelling anything for the user', async () => {
    const group = conflictGroup();
    const cancel = vi.fn().mockResolvedValue(undefined);
    const { fixture } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([title(1, { title: 'NCIS' })])) },
      {
        // One tuner, one slot: the airing fits the plan, and the shell's own
        // answer after booking is what says it clashes.
        otaCapacity: () => 1,
        tunerCount: () => 1,
        schedule: vi.fn().mockResolvedValue({ id: 'sid-2' }),
        conflictFor: (id: string) => (id === 'sid-2' ? group : undefined),
        cancel,
      },
    );
    await flush();
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('.up-rec') as HTMLButtonElement).click();
    await flush();
    fixture.detectChanges();

    const panel = fixture.nativeElement.querySelector('.up-conflict') as HTMLElement | null;
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('Not enough tuners');
    // Every airing in the window is listed, and the one just booked is MARKED
    // rather than filtered out — a list of "the others" has no subject.
    expect(panel!.querySelectorAll('.up-conflict__row')).toHaveLength(2);
    expect(panel!.querySelector('.up-conflict__row--mine')?.textContent).toContain('NCIS');
    expect(panel!.querySelector('.up-conflict__badge')?.textContent).toContain('just booked');
    // Nothing is cancelled for them: the choice is theirs.
    expect(cancel).not.toHaveBeenCalled();
  });

  it('cancels the airing the user gives up and re-prices what is left', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    let group: TunerConflictGroup | undefined = conflictGroup();
    const { fixture, component } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([title(1, { title: 'NCIS' })])) },
      {
        otaCapacity: () => 1,
        tunerCount: () => 1,
        schedule: vi.fn().mockResolvedValue({ id: 'sid-2' }),
        conflictFor: (id: string) => (id === 'sid-2' ? group : undefined),
        cancel: vi.fn(async (id: string) => {
          await cancel(id);
          // Giving up the OTHER airing clears the window.
          group = undefined;
        }),
      },
    );
    await flush();
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('.up-rec') as HTMLButtonElement).click();
    await flush();
    fixture.detectChanges();

    // "Cancel this one" on the other airing.
    const buttons = fixture.nativeElement.querySelectorAll('.up-conflict__cancel');
    (buttons[0] as HTMLButtonElement).click();
    await flush();
    fixture.detectChanges();

    expect(cancel).toHaveBeenCalledWith('sid-1');
    // The window is clear, so the panel goes and the page says why.
    expect(fixture.nativeElement.querySelector('.up-conflict')).toBeNull();
    expect(component.notice()).toContain('no longer clashes');
  });

  it('lists the airings the queue could not record, and cancels the one picked', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const { fixture } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([title(1)])) },
      { schedules: () => [queued()], cancel },
    );
    await flush();
    fixture.detectChanges();

    const panel = fixture.nativeElement.querySelector('.up-trouble') as HTMLElement | null;
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('attention');
    expect(panel!.textContent).toContain('Blue Bloods');
    expect(panel!.textContent).toContain('did not record');
    expect(panel!.textContent).toContain('no free tuner — 1 of 1 in use: CBS 5');
    expect(panel!.querySelector('.up-trouble__more')?.getAttribute('href')).toBe(
      '/iptv/recordings',
    );
    // ...and the row itself leads to the show whose airing did not record,
    // rather than leaving the reader to find it among two hundred tiles.
    const open = panel!.querySelector('.up-trouble__open') as HTMLAnchorElement | null;
    expect(decodeURIComponent(open?.getAttribute('href') ?? '')).toContain('show=Blue Bloods');
    // ...and the airing it names: the library plays the capture that began at
    // that stamp, so the row lands on the episode rather than on the show's
    // whole list beside eight others.
    expect(open?.getAttribute('href') ?? '').toMatch(/[?&]at=\d+/);
    expect(open?.textContent).toContain('Open in the library');

    (panel!.querySelector('.up-trouble__cancel') as HTMLButtonElement).click();
    await flush();
    expect(cancel).toHaveBeenCalledWith('sid-9');
  });

  it('books the next airing of a show whose own airing did not record', async () => {
    const schedule = vi.fn().mockResolvedValue({ id: 'sid-10' });
    const next = title(2, { title: 'Blue Bloods', key: 'show-blue' });
    const read = vi.fn(async (input: { query?: string | null }) =>
      input.query ? guide([next]) : guide([title(1)]),
    );
    const { fixture, component } = render(
      { upcomingGuide: read },
      { schedules: () => [queued()], schedule, cancel: vi.fn().mockResolvedValue(undefined) },
    );
    await flush();
    fixture.detectChanges();

    // The panel used to answer a dead airing with one press, Cancel — which
    // gave up the booking and handed nothing back.
    const fix = fixture.nativeElement.querySelector('.up-trouble__fix') as HTMLButtonElement;
    expect(fix.textContent).toContain('Record the next airing');
    // A row that is already over has nothing left to give up, so the second
    // press says what it really does.
    expect(
      (fixture.nativeElement.querySelector('.up-trouble__cancel') as HTMLButtonElement).textContent,
    ).toContain('Dismiss');

    fix.click();
    await flush();
    fixture.detectChanges();

    // The guide was asked for the show's own title, and the booking is its next
    // startable airing — not the missed one, and not a guess.
    expect(read.mock.calls.some((call) => call[0]?.query === 'Blue Bloods')).toBe(true);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule.mock.calls[0][0].showTitle).toBe('Blue Bloods');
    expect(schedule.mock.calls[0][0].startTimeMs).toBe(next.airings[0].startMs);
    expect(component.notice()).toContain('Booked the next');
  });

  it('passes over a showing that clashes for one that fits', async () => {
    const base = title(1, { title: 'Blue Bloods' });
    const first = base.airings[0];
    const second = {
      ...first,
      startMs: first.startMs + 86_400_000,
      endMs: first.endMs + 86_400_000,
    };
    const next = { ...base, key: 'show-blue', airings: [first, second] };
    const schedule = vi.fn().mockResolvedValue({ id: 'sid-12' });
    const read = vi.fn(async (input: { query?: string | null }) =>
      input.query ? guide([next]) : guide([title(1)]),
    );
    const { fixture, component } = render(
      { upcomingGuide: read },
      {
        // One tuner, already busy for the first showing's own window.
        otaCapacity: () => 1,
        tunerCount: () => 1,
        schedule,
        schedules: () => [
          queued({
            id: 'sid-other',
            stationId: 'OTHER.us@SD',
            startTimeMs: first.startMs,
            endTimeMs: first.endMs,
            status: 'scheduled',
            error: null,
          }),
          queued(),
        ],
      },
    );
    await flush();
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('.up-trouble__fix') as HTMLButtonElement).click();
    await flush();
    fixture.detectChanges();

    // "Record the next airing" books a showing that can actually run, and says
    // which one it let go rather than silently booking into a clash.
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule.mock.calls[0][0].startTimeMs).toBe(second.startMs);
    expect(component.notice()).toContain('passing over the earlier showing');
  });

  it('offers the series rule when the guide has nothing left to book', async () => {
    const enableSeries = vi.fn().mockResolvedValue(undefined);
    const sweep = vi.fn().mockResolvedValue({
      rules: 1,
      wanted: 2,
      booked: 1,
      already: 0,
      unresolved: 0,
      clashes: 0,
      capped: 0,
      deferred: 0,
    });
    const read = vi.fn(async (input: { query?: string | null }) =>
      // The search answers NO title: the guide no longer carries the show.
      input.query ? guide([]) : guide([title(1)]),
    );
    const { fixture, component } = render(
      { upcomingGuide: read, dvrSeriesSweep: sweep },
      { schedules: () => [queued()], enableSeries },
    );
    await flush();
    fixture.detectChanges();

    // Nothing to book: the press says so and OFFERS the standing rule, which
    // is the one thing that still keeps the show.
    (fixture.nativeElement.querySelector('.up-trouble__fix') as HTMLButtonElement).click();
    await flush();
    fixture.detectChanges();
    expect(component.notice()).toContain('no further airing');
    expect(fixture.nativeElement.querySelector('.up-trouble__series')).not.toBeNull();

    (fixture.nativeElement.querySelector('.up-trouble__series') as HTMLButtonElement).click();
    await flush();
    fixture.detectChanges();

    expect(enableSeries).toHaveBeenCalledWith('DEMO.us@SD', 'Blue Bloods');
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(component.notice()).toContain('Series rule on');
    // The offer is spent once it has been taken.
    expect(fixture.nativeElement.querySelector('.up-trouble__series')).toBeNull();
  });

  it('says how long a waiting airing has left to start', async () => {
    const until = Date.now() + 42 * 60_000;
    const { fixture } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([title(1)])) },
      {
        schedules: () => [
          queued({
            status: 'scheduled',
            error: 'no free tuner — 1 of 1 in use: CBS 5',
            startTimeMs: Date.now() - 60_000,
            endTimeMs: until,
          }),
        ],
      },
    );
    await flush();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.up-trouble__row') as HTMLElement;
    // Waiting-to-start with no deadline leaves "is this still savable?" open.
    expect(row.textContent).toContain('waiting to start');
    expect(row.querySelector('.up-trouble__left')?.textContent).toMatch(/left to start/);
    // ...and a failure that is already over draws no deadline at all.
    expect(fixture.nativeElement.querySelectorAll('.up-trouble__left')).toHaveLength(1);
  });

  it('says so instead of booking when the guide carries nothing more of the show', async () => {
    const schedule = vi.fn().mockResolvedValue(null);
    const read = vi.fn(async (input: { query?: string | null }) =>
      input.query ? guide([title(2, { title: 'Something Else' })]) : guide([title(1)]),
    );
    const { fixture, component } = render(
      { upcomingGuide: read },
      { schedules: () => [queued()], schedule },
    );
    await flush();
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('.up-trouble__fix') as HTMLButtonElement).click();
    await flush();
    fixture.detectChanges();

    expect(schedule).not.toHaveBeenCalled();
    expect(component.notice()).toContain('no further airing');
  });

  it('lists the series airings still waiting for a slot, and offers no cancel', async () => {
    const { fixture } = render({
      upcomingGuide: vi.fn().mockResolvedValue(guide([title(1)])),
      dvrSeriesSweepState: vi.fn().mockResolvedValue({
        atMs: NOW,
        report: { rules: 1, wanted: 3, booked: 1, already: 0, unresolved: 0, clashes: 1, capped: 0, deferred: 1 },
        rules: [],
        deferredAirings: [
          {
            ruleKey: 'ION.us@SD::Bull',
            showTitle: 'Bull',
            stationId: 'ION.us@SD',
            channelName: 'ION',
            streamUrl: 'atsc://rf=1;program=1',
            startMs: Date.now() + 3_600_000,
            endMs: Date.now() + 7_200_000,
          },
          {
            // Its window has closed: the sweep is not waiting for anything.
            // Relative to now, like the live filter — the page drops a closed
            // window whatever clock the record was written on.
            ruleKey: 'OLD.us@SD::Old Show',
            showTitle: 'Old Show',
            stationId: 'OLD.us@SD',
            channelName: 'Old',
            streamUrl: 'atsc://rf=1;program=1',
            startMs: Date.now() - 7_200_000,
            endMs: Date.now() - 3_600_000,
          },
        ],
      }),
    });
    await flush();
    fixture.detectChanges();

    const panel = fixture.nativeElement.querySelector('.up-trouble--deferred') as HTMLElement | null;
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('waiting for a free slot');
    expect(panel!.textContent).toContain('Bull');
    expect(panel!.textContent).not.toContain('Old Show');
    // Nothing is booked yet, so there is nothing to cancel.
    expect(panel!.querySelector('button')).toBeNull();
  });

  it('draws no trouble panel for a queue with nothing to answer', async () => {
    const { fixture } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([title(1)])) },
      { schedules: () => [queued({ status: 'completed', error: null })] },
    );
    await flush();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.up-trouble')).toBeNull();
  });

  it('clears a genre the chosen kind does not offer, and says why', async () => {
    // The shell scopes the genre list to the kind being browsed, so Movies can
    // offer Soap and Series cannot. Keeping a filter the new list does not hold
    // answers "nothing matches this window" under a dropdown with no such
    // option — a stale filter that reads as an empty guide.
    const read = vi.fn(async (query: { kind?: string; genre?: string | null }) =>
      query.kind === 'series'
        ? guide([title(2, { kind: 'series' })], { genres: [{ label: 'Drama', count: 9 }] })
        : guide([title(1)], { genres: [{ label: 'Soap', count: 4 }] }),
    );
    const { component } = render({ upcomingGuide: read });
    await flush();

    component.setGenre('Soap');
    await flush();
    expect(component.genre()).toBe('Soap');

    component.setKind('series');
    await flush(8);

    expect(component.genre()).toBeNull();
    // The re-read asked for the kind with the filter gone, rather than leaving
    // a request that could only match nothing.
    const last = read.mock.calls.at(-1)![0];
    expect(last.kind).toBe('series');
    expect(last.genre).toBeNull();
    expect(component.notice()).toContain('Soap');
    expect(component.notice()).toContain('cleared');
  });

  it('probes the tuners on the first read only', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const { component } = render(
      { upcomingGuide: vi.fn().mockResolvedValue(guide([title(1)])) },
      { refreshTunerCount: refresh },
    );

    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenLastCalledWith(true);

    // A filter change and a "load more" both ride the scheduler's own cache: a
    // forced probe per read was an extra tuner IPC per keystroke.
    component.reload();
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenLastCalledWith(false);

    component.loadMore();
    await flush();
    expect(refresh).toHaveBeenLastCalledWith(false);
  });
});
