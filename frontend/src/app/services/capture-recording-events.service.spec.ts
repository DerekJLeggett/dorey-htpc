import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { CaptureRecordingEventsService } from './capture-recording-events.service';
import { CaptureToastService } from './capture-toast.service';
import { IptvRecordingSchedulerService } from './iptv-recording-scheduler.service';
import { NativeBridgeService } from './native-bridge.service';
import { NativeMediaService } from './native-media.service';
import type { RadioMetaEvent } from './native-media.service';

/**
 * The HD Radio now-playing fan-in: nrsc5's SIS/PSD feed (radio://meta
 * events) surfaces song changes as app-wide toasts — except while the user
 * is on /radio, whose dial already shows the same line. The other fan-in
 * inputs (media://finished, EPG scheduler, WebCodecs) are covered by
 * ota-radio.component.spec.ts / iptv-recording-engine.spec.ts behaviorally;
 * here they are just stubs so the HD section can be driven directly.
 */
describe('CaptureRecordingEventsService HD now-playing toasts', () => {
  let toasts: CaptureToastService;
  /** Handler registered via onRadioMeta — invoked directly by the tests. */
  let metaHandler: ((meta: RadioMetaEvent) => void) | null = null;
  let url = '/iptv';
  /** Handler registered via onDvrStarved — invoked directly below. */
  let starvedHandler: ((starved: {
    scheduleId?: string;
    title?: string;
    kills?: number;
    minutesPerRestart?: number;
    filePath?: string;
  }) => void) | null = null;
  /** Handler registered via onScheduleStarved — invoked directly below. */
  let scheduleHandler: ((starved: {
    afterHours?: number;
    jobs?: Array<{ key: string; label: string; waitingSinceMs: number }>;
  }) => void) | null = null;
  /** Handler registered via onEntitiesStalled — invoked directly below. */
  let stallHandler: ((stall: {
    reason?: 'failed' | 'starved';
    failed?: number;
    lastMs?: number;
    lastError?: string;
    model?: string;
    backlog?: number;
    lastDoneMs?: number;
    holders?: string[];
  }) => void) | null = null;

  function fakeNativeMedia(): Record<string, unknown> {
    return {
      available: true,
      ensureSessionEvents: vi.fn(),
      lastSessionFinished: () => null,
      onRadioMeta: vi.fn((h: (meta: RadioMetaEvent) => void) => {
        metaHandler = h;
        return Promise.resolve(() => {});
      }),
      onDvrStarved: vi.fn((h: (starved: {
        scheduleId?: string;
        title?: string;
        kills?: number;
        minutesPerRestart?: number;
        filePath?: string;
      }) => void) => {
        starvedHandler = h;
        return Promise.resolve(() => {});
      }),
      onScheduleStarved: vi.fn((h: (starved: {
        afterHours?: number;
        jobs?: Array<{ key: string; label: string; waitingSinceMs: number }>;
      }) => void) => {
        scheduleHandler = h;
        return Promise.resolve(() => {});
      }),
      onEntitiesStalled: vi.fn((h: (stall: {
        reason?: 'failed' | 'starved';
        failed?: number;
        lastMs?: number;
        lastError?: string;
        model?: string;
        backlog?: number;
        lastDoneMs?: number;
        holders?: string[];
      }) => void) => {
        stallHandler = h;
        return Promise.resolve(() => {});
      }),
      // Profile surface: no store in this test → the service falls back to
      // its implicit Default profile.
      profilesList: vi.fn().mockResolvedValue(null),
      profileCreate: vi.fn().mockResolvedValue(null),
      profileUpdate: vi.fn().mockResolvedValue(false),
      profileDelete: vi.fn().mockResolvedValue(false),
    };
  }

  beforeEach(() => {
    metaHandler = null;
    stallHandler = null;
    starvedHandler = null;
    scheduleHandler = null;
    url = '/iptv';
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        { provide: NativeMediaService, useValue: fakeNativeMedia() },
        {
          provide: NativeBridgeService,
          useValue: { isNative: true },
        },
        {
          provide: Router,
          useValue: { get url() { return url; } },
        },
      ],
    });
    toasts = TestBed.inject(CaptureToastService);
  });

  afterEach(() => {
    // vitest runs spec files in shared workers: clearing the toast stack
    // keeps suite-order leaks from failing other files' assertions.
    for (const t of toasts.toasts()) {
      toasts.dismiss(t.id);
    }
  });

  function wire(): CaptureRecordingEventsService {
    const svc = TestBed.inject(CaptureRecordingEventsService);
    // wire() registers effect()s, so it must run in an injection context —
    // in the app the shell constructor provides it; the test mirrors that.
    TestBed.runInInjectionContext(() => svc.wire());
    expect(metaHandler).toBeTruthy();
    return svc;
  }

  function lastToast() {
    const list = toasts.toasts();
    return list[list.length - 1] ?? null;
  }

  it('toasts a song change with station, song and artist, plus an open-radio action', () => {
    wire();
    metaHandler!({ sessionId: 'hd-1', field: 'name', value: 'BIG 94.5' });
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Bohemian Rhapsody' });
    metaHandler!({ sessionId: 'hd-1', field: 'artist', value: 'Queen' });

    const t = lastToast();
    expect(t).toBeTruthy();
    expect(t!.title).toBe('BIG 94.5');
    expect(t!.detail).toBe('Bohemian Rhapsody — Queen');
    expect(t!.action?.kind).toBe('open-radio');
    expect(t!.tone).toBe('success');
  });

  /**
   * The bell is where "something happened while you were not looking" is kept,
   * and a stalled entity index raises no error anywhere: every failed analysis
   * is parked six hours, so nothing else ever says it (bench 2026-11-04).
   */
  it('puts a stalled entity index in the bell, with the count and the reason', () => {
    wire();
    expect(stallHandler).toBeTruthy();
    const scheduler = TestBed.inject(IptvRecordingSchedulerService);

    stallHandler!({
      failed: 4,
      lastMs: 1,
      lastError: 'qwen2.5-coder-8k:latest did not answer within 900 s of analysis work',
      model: 'qwen2.5-coder-8k:latest',
    });

    const notice = scheduler.notifications()[0];
    expect(notice.status).toBe('system');
    expect(notice.showTitle).toBe('Entity index stalled');
    expect(notice.detail).toContain('4 sources wait for the model');
    expect(notice.detail).toContain('did not answer within 900 s');
    expect(scheduler.unreadNotificationCount()).toBe(1);
  });

  /**
   * The OTHER silence: nothing failed because no turn was ever taken. A bell
   * that only reports parked failures stays quiet through exactly that — the
   * state the bench sat in for days, where every surface read "no new stories".
   */
  it('names a starved index by its backlog, not by a failure', () => {
    wire();
    const scheduler = TestBed.inject(IptvRecordingSchedulerService);
    stallHandler!({
      reason: 'starved',
      backlog: 6071,
      lastDoneMs: Date.now() - 3 * 3_600_000,
      holders: ['192.0.2.237 (5 socket(s))'],
    });

    const notice = scheduler.notifications()[0];
    expect(notice.status).toBe('system');
    expect(notice.showTitle).toBe('Entity index stalled');
    expect(notice.detail).toContain('6071 sources waiting');
    expect(notice.detail).toContain('nothing analysed for 3 h');
    // The device holding the GPU is named: "the index is broken" and "something
    // else owns the model" are different mornings.
    expect(notice.detail).toContain('192.0.2.237 (5 socket(s)) is attached to this Ollama');
    expect(notice.detail).toContain('no turn for the index');
    expect(scheduler.unreadNotificationCount()).toBe(1);
  });

  /**
   * A PARKED queue is the other shape of the same silence, and the same device
   * explains it: the turns were attempted, each came back with an error, and a
   * model serving somebody else's GPU work is what that looks like from here.
   */
  it('names the holder on a parked queue too', () => {
    wire();
    const scheduler = TestBed.inject(IptvRecordingSchedulerService);
    stallHandler!({
      reason: 'failed',
      failed: 4,
      backlog: 4,
      lastDoneMs: Date.now() - 50 * 3_600_000,
      lastError: 'the model did not answer',
      holders: ['192.0.2.237 (5 socket(s))'],
    });

    const notice = scheduler.notifications()[0];
    expect(notice.detail).toContain('4 sources wait for the model');
    expect(notice.detail).toContain('192.0.2.237 (5 socket(s)) is attached to this Ollama');
  });

  /**
   * The one recording failure that is neither the box's nor a dead feed: the
   * playlist answers 200 and never advances, so the shell restarts the airing
   * and the minutes go while the programme is still ON. The row carries the
   * sentence, but nobody reads rows during the evening - media-box's Walking Dead
   * kept 38 of 56 minutes that way all night (bench 2026-11-12).
   */
  /**
   * The gate's own silence: every heavy worker waits for a QUIET box, so a
   * machine that records all evening defers the lot and nothing raises. A
   * feed summary that stopped moving in September looks exactly like a feed
   * with no new stories, which is why the watchdog names it in the bell.
   */
  it('rings the bell when nightly work has waited a day for a quiet box', () => {
    wire();
    const scheduler = TestBed.inject(IptvRecordingSchedulerService);
    scheduleHandler!({
      afterHours: 24,
      jobs: [
        {
          key: 'feed_sync:2',
          label: 'RSS feed sync (profile 2)',
          waitingSinceMs: Date.now() - 26 * 3_600_000,
        },
        {
          key: 'podcast_sync:2',
          label: 'Podcast discovery (profile 2)',
          waitingSinceMs: Date.now() - 25 * 3_600_000,
        },
      ],
    });

    const notice = scheduler.notifications()[0];
    expect(notice.status).toBe('system');
    expect(notice.showTitle).toContain('Nightly work');
    expect(notice.detail).toContain('RSS feed sync (profile 2) (waiting 26 h)');
    expect(notice.detail).toContain('Podcast discovery (profile 2) (waiting 25 h)');
    // The box, not the work, is the problem — and the row says nothing was lost.
    expect(notice.detail).toContain('has not been idle for 24 h');
    expect(notice.detail).toContain('Nothing is lost');
    // One row per KIND of news, however many jobs are waiting.
    expect(scheduler.unreadNotificationCount()).toBe(1);

    // A payload with no jobs is not an event: a bell needs something to say.
    scheduleHandler!({ afterHours: 24, jobs: [] });
    expect(scheduler.notifications().length).toBe(1);
  });

  it('rings the bell for an airing the provider keeps freezing, per airing', () => {
    wire();
    const scheduler = TestBed.inject(IptvRecordingSchedulerService);
    starvedHandler!({
      scheduleId: 'IONPlus.us:1:2',
      title: 'The Walking Dead',
      kills: 3,
      minutesPerRestart: 3.5,
    });

    const notice = scheduler.notifications()[0];
    expect(notice.status).toBe('system');
    expect(notice.showTitle).toBe('Recording starved');
    expect(notice.detail).toContain('The Walking Dead has been restarted 3 times');
    expect(notice.detail).toContain('Each restart costs about 4 minutes');
    expect(notice.detail).toContain('still recording the rest');
    expect(scheduler.unreadNotificationCount()).toBe(1);

    // A different airing is a different loss, so it gets its own row (the list
    // is newest first, so the first one is looked up by its words).
    starvedHandler!({ scheduleId: 'IONPlus.us:9:9', title: 'Duck Dynasty', kills: 2 });
    expect(scheduler.notifications().length).toBe(2);
    const second = scheduler.notifications().find((n) => (n.detail ?? '').includes('Duck Dynasty'));
    expect(second).toBeTruthy();
    expect(second!.showTitle).toBe('Recording starved');
    expect(second!.detail).toContain('Duck Dynasty has been restarted 2 times');
    // No measurement, no invented cost: a shell that reports no minutes says
    // nothing about minutes.
    expect(second!.detail).not.toContain('Each restart costs');
  });

  it('suppresses song changes while the user is on the radio page', () => {
    url = '/radio';
    wire();
    metaHandler!({ sessionId: 'hd-1', field: 'name', value: 'BIG 94.5' });
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Bohemian Rhapsody' });
    metaHandler!({ sessionId: 'hd-1', field: 'artist', value: 'Queen' });

    expect(toasts.toasts()).toEqual([]);
  });

  it('repeats of the current song do not stack toasts (group key + track dedup)', () => {
    wire();
    metaHandler!({ sessionId: 'hd-1', field: 'name', value: 'BIG 94.5' });
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Same Song' });
    metaHandler!({ sessionId: 'hd-1', field: 'artist', value: 'A' });
    const first = lastToast();
    expect(first).toBeTruthy();

    // PSD re-announces the same song periodically; the group key collapses
    // them and identical track keys are dropped outright.
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Same Song' });
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Same Song' });
    expect(toasts.toasts().length).toBe(1);
    expect(lastToast()!.id).toBe(first!.id);
  });

  it('folds a late-arriving artist into the still-open song toast', () => {
    wire();
    metaHandler!({ sessionId: 'hd-1', field: 'name', value: 'BIG 94.5' });
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Track B' });
    const songOnly = lastToast()!;
    expect(songOnly.detail).toBe('Track B');

    metaHandler!({ sessionId: 'hd-1', field: 'artist', value: 'The Bandalos' });
    expect(lastToast()!.id).toBe(songOnly.id);
    expect(lastToast()!.detail).toBe('Track B — The Bandalos');
  });

  it('resets per-session state on a fresh tune: no artist bleed into the next song', () => {
    wire();
    metaHandler!({ sessionId: 'hd-1', field: 'name', value: 'BIG 94.5' });
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Track B' });
    metaHandler!({ sessionId: 'hd-1', field: 'artist', value: 'The Bandalos' });

    metaHandler!({ sessionId: 'hd-2', field: 'name', value: 'KUPD' });
    metaHandler!({ sessionId: 'hd-2', field: 'song', value: 'Next Track' });

    const t = lastToast();
    expect(t!.title).toBe('KUPD');
    expect(t!.detail).toBe('Next Track');
  });

  it('falls back to a generic station title when SIS has not arrived yet', () => {
    wire();
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Early Bird' });
    const t = lastToast();
    expect(t!.title).toBe('HD Radio');
    expect(t!.detail).toBe('Early Bird');
  });

  it('records the open-radio action for the shell router wiring', () => {
    wire();
    metaHandler!({ sessionId: 'hd-1', field: 'song', value: 'Track C' });
    const t = lastToast()!;
    toasts.activate(t.id);
    expect(toasts.lastAction()!.kind).toBe('open-radio');
  });
});
