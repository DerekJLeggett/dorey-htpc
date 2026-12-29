import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

// All Tauri modules are dynamically imported by the bridge; vitest intercepts
// every one of them below (same seam as iptv-recording-engine.spec.ts).
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  convertFileSrc: vi.fn(),
}));

import {
  IptvRecordingSchedulerService,
} from './iptv-recording-scheduler.service';
import type { DvrScheduleRow } from './native-media.service';

/**
 * The store-backed scheduler contract: rows live in the shell's SQLite store
 * (dvr_schedules) once the Tauri bridge is up, mapped from/to the store's
 * snake_case shape; the 5 s store-poll must surface ENGINE-caused status
 * flips (scheduled → recording → completed, decided in media.rs) in the
 * schedules signal — the only window onto the native DVR engine's lifecycle.
 */
function useShell(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) {
    // vitest's @tauri-apps/api mock is in place, but the REAL module reads
    // window.__TAURI_INTERNALS__.invoke — provide both so whichever path the
    // bridge takes lands on the same vi.fn.
    (w['__TAURI_INTERNALS__'] as Record<string, unknown>) = {
      invoke: (cmd: string, args?: Record<string, unknown>) => invoke(cmd, args),
      transformCallback: (cb: unknown) => cb,
    };
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
  } else {
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
  }
}

function row(over: Partial<DvrScheduleRow> = {}): DvrScheduleRow {
  return {
    id: 'KAET83.us@SD:42:1000',
    station_id: 'KAET83.us@SD',
    program_id: 42,
    show_title: 'Desert Skies',
    episode_title: 'The Monsoon',
    description: 'Airing now.',
    channel_name: 'Arizona PBS (KAET-DT3)',
    stream_url: 'atsc://rf=15;program=1',
    start_time_ms: 1000,
    end_time_ms: 1_900_000,
    created_at_ms: 500,
    status: 'scheduled',
    series_key: null,
    file_path: null,
    size_bytes: null,
    error: null,
    ...over,
  };
}

describe('IptvRecordingSchedulerService store-backed mode', () => {
  let storeRows: DvrScheduleRow[];

  beforeEach(() => {
    invoke.mockReset();
    TestBed.configureTestingModule({ providers: [] });
    useShell(true);
    storeRows = [row()];
    invoke.mockImplementation((cmd: string) => {
      switch (cmd) {
        case 'dvr_schedules_list':
          return Promise.resolve(storeRows.map((r) => ({ ...r })));
        case 'dvr_series_list':
          return Promise.resolve([]);
        case 'recordings_list':
          return Promise.resolve([]);
        case 'media_health':
          return Promise.resolve({ sessions: [], dongle: 'absent', tuners: 1, storeOk: true });
        default:
          return Promise.resolve(null);
      }
    });
  });

  afterEach(() => {
    useShell(false);
  });

  it('retains the host queue and rejects changes during an outage', async () => {
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules()).toHaveLength(1));
    invoke.mockRejectedValue(new Error('offline'));
    await svc.refreshQueue();
    expect(svc.queueUnavailable()).toBe(true);
    await expect(svc.cancel(row().id)).rejects.toThrow();
    expect(svc.schedules()[0].status).toBe('scheduled');
  });

  it('accepts slow polls but never rolls back to an older response', async () => {
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules()).toHaveLength(1));
    const release: Array<(rows: DvrScheduleRow[]) => void> = [];
    invoke.mockImplementation((cmd: string) => cmd === 'dvr_schedules_list'
      ? new Promise<DvrScheduleRow[]>(resolve => release.push(resolve))
      : Promise.resolve(cmd === 'dvr_series_list' ? [] : null));
    const first = svc.refreshQueue();
    const second = svc.refreshQueue();
    await vi.waitFor(() => expect(release).toHaveLength(2));
    release[0]([row({ status: 'recording' })]);
    await first;
    expect(svc.schedules()[0].status).toBe('recording');
    const third = svc.refreshQueue();
    await vi.waitFor(() => expect(release).toHaveLength(3));
    release[2]([row({ status: 'completed' })]);
    await third;
    release[1]([row({ status: 'recording' })]);
    await second;
    expect(svc.schedules()[0].status).toBe('completed');
  });

  it('loads schedules from the Tauri store on initialize', async () => {
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    // The constructor's initialize() is async — wait for its reload to land.
    await vi.waitFor(() => expect(svc.schedules().length).toBeGreaterThan(0));
    expect(svc.schedules().map((s) => s.id)).toEqual(['KAET83.us@SD:42:1000']);
    expect(svc.schedules()[0].showTitle).toBe('Desert Skies');
    expect(invoke.mock.calls.some((c) => c[0] === 'dvr_schedules_list')).toBe(true);
  });

  /**
   * A deploy cut a recording and the notice that says so is raised on the launch
   * AFTER it (the deploy writes its record once the new build answers), so the
   * next restart is exactly what would lose it — while the deploy stamp
   * correctly refuses to ring for the same deploy again. The system half of the
   * feed is therefore written through, WITH read-ness: a notice nobody had
   * opened must still show a badge after the restart, and one already seen must
   * not come back as new.
   */
  it('keeps the bell\'s system notices across a restart, badge and all', async () => {
    localStorage.removeItem('thedorey.bell.systemNotices');
    const first = TestBed.inject(IptvRecordingSchedulerService);
    first.noteSystemNotice('Update 0.2.428 cut 2 recordings', 'Duck Dynasty (ION) — ends 18:00');

    const stored = JSON.parse(localStorage.getItem('thedorey.bell.systemNotices') || '{}');
    expect(stored.items?.length).toBe(1);
    expect(stored.items[0].status).toBe('system');
    expect(stored.items[0].showTitle).toContain('0.2.428');

    // The restart: a fresh instance, the same record — and it is UNREAD, which
    // is the only thing that makes a notice from a previous run visible at all.
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [] });
    const second = TestBed.inject(IptvRecordingSchedulerService);
    expect(second.notifications().length).toBe(1);
    expect(second.notifications()[0].showTitle).toContain('0.2.428');
    expect(second.unreadNotificationCount()).toBe(1);

    // Seen once; the next start must not resurrect the badge over it.
    second.markNotificationsRead();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [] });
    const third = TestBed.inject(IptvRecordingSchedulerService);
    expect(third.notifications().length).toBe(1);
    expect(third.unreadNotificationCount()).toBe(0);
  });

  /**
   * Clearing the feed is a dismissal, so it has to reach the record too: the
   * system notices live on disk now, and an empty in-memory list alone would be
   * handed back in full by the next start — which reads as Clear not working.
   * The target travels with the notice because the bell's buttons are chosen
   * from it (a deploy-cut notice opens the library, not the entity index).
   */
  it('empties the feed for good when the bell is cleared', async () => {
    localStorage.removeItem('thedorey.bell.systemNotices');
    const first = TestBed.inject(IptvRecordingSchedulerService);
    first.noteSystemNotice(
      'Update 0.2.428 cut 1 recording',
      'Duck Dynasty (Duck Dynasty) — the airing continues at startup',
      { target: 'library' },
    );
    expect(first.notifications().length).toBe(1);
    expect(first.notifications()[0].target).toBe('library');

    first.clearNotifications();
    expect(first.notifications()).toEqual([]);
    expect(first.unreadNotificationCount()).toBe(0);

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [] });
    const second = TestBed.inject(IptvRecordingSchedulerService);
    expect(second.notifications()).toEqual([]);
    expect(second.unreadNotificationCount()).toBe(0);
  });

  /**
   * A stall re-reports while nothing changes, and each deploy supersedes the
   * last. Keyed, so the feed keeps ONE row about it — three identical rows are a
   * bell nobody can read — and a report that arrives after the last one was read
   * still rings, because that is a new stall rather than a refresh.
   */
  it('keeps one row for a notice that keeps reporting, and rings when it is news', () => {
    const scheduler = TestBed.inject(IptvRecordingSchedulerService);

    scheduler.noteSystemNotice('Entity index stalled', '6,071 sources waiting', { key: 'entities-stall' });
    scheduler.noteSystemNotice('Entity index stalled', '6,100 sources waiting', { key: 'entities-stall' });

    expect(scheduler.notifications().length).toBe(1);
    // The newest wording wins: the row is the CURRENT state of the stall.
    expect(scheduler.notifications()[0].detail).toBe('6,100 sources waiting');
    expect(scheduler.unreadNotificationCount()).toBe(1);

    scheduler.markNotificationsRead();
    expect(scheduler.unreadNotificationCount()).toBe(0);

    scheduler.noteSystemNotice('Entity index stalled', '6,140 sources waiting', { key: 'entities-stall' });
    expect(scheduler.notifications().length).toBe(1);
    expect(scheduler.unreadNotificationCount()).toBe(1);
  });

  /**
   * One row can go without the rest. The system half is written through, so the
   * removal has to reach the record as well, and the badge only drops for a row
   * that was still UNREAD — dismissing something already seen is not news that
   * stopped being news.
   */
  it('forgets one entry on request, and only lowers the badge for an unread one', () => {
    localStorage.removeItem('thedorey.bell.systemNotices');
    const scheduler = TestBed.inject(IptvRecordingSchedulerService);
    scheduler.noteSystemNotice('Update 0.2.430 cut 1 recording', 'Duck Dynasty (ION) — ends 18:00');
    scheduler.noteSystemNotice('Entity index stalled', '6,100 sources waiting', { key: 'entities-stall' });
    expect(scheduler.unreadNotificationCount()).toBe(2);

    // The newest row goes — it is unread, so the badge follows it down.
    const [newest, oldest] = scheduler.notifications();
    scheduler.dismissNotification(newest);
    expect(scheduler.notifications().length).toBe(1);
    expect(scheduler.unreadNotificationCount()).toBe(1);

    // The read one leaves the feed and leaves the badge at zero (not below).
    scheduler.markNotificationsRead();
    scheduler.dismissNotification(oldest);
    expect(scheduler.notifications()).toEqual([]);
    expect(scheduler.unreadNotificationCount()).toBe(0);
    expect(JSON.parse(localStorage.getItem('thedorey.bell.systemNotices') || '{}').items).toEqual([]);
  });

  it('maps the store row: camelCase fields, full file_path basenamed', async () => {
    storeRows = [row({
      status: 'completed',
      file_path: '/home/user/Recordings/Desert Skies__Arizona PBS (KAET-DT3)_20261012_0800.mp4',
    })];
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules().length).toBeGreaterThan(0));
    const rec = svc.schedules()[0];
    expect(rec.status).toBe('completed');
    expect(rec.streamUrl).toBe('atsc://rf=15;program=1');
    expect(rec.startTimeMs).toBe(1000);
    expect(rec.endTimeMs).toBe(1_900_000);
    expect(rec.episodeTitle).toBe('The Monsoon');
    // UI displays the bare file name, not the full capture path.
    expect(rec.fileName).toBe('Desert Skies__Arizona PBS (KAET-DT3)_20261012_0800.mp4');
  });

  it('surfaces engine status flips through the store poll', { timeout: 20_000 }, async () => {
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules().length).toBeGreaterThan(0), { timeout: 8_000 });
    expect(svc.schedules()[0].status).toBe('scheduled');
    // The ENGINE (media.rs DvrEngine) flips the row in the store: from the
    // webview's perspective the dvr_schedules_list answer just changes. The
    // poll re-reads every 5 s of real time; vi.waitFor rides the async chain
    // instead of guessing the tick.
    storeRows = [row({ status: 'recording' })];
    await vi.waitFor(() => expect(svc.schedules()[0].status).toBe('recording'), { timeout: 8_000 });
    // ...and the finalization: completed, with the save file named.
    storeRows = [row({
      status: 'completed',
      file_path: '/home/user/Recordings/Desert Skies__Arizona PBS (KAET-DT3).mp4',
    })];
    await vi.waitFor(() => expect(svc.schedules()[0].status).toBe('completed'), { timeout: 8_000 });
    expect(svc.schedules()[0].fileName).toBe('Desert Skies__Arizona PBS (KAET-DT3).mp4');
  });

  it('flags overlapping OTA rows as a tuner conflict from the reported count', async () => {
    const start = Date.now() + 60_000;
    storeRows = [
      row({ id: 'a', start_time_ms: start, end_time_ms: start + 3_600_000 }),
      row({ id: 'b', start_time_ms: start + 1_800_000, end_time_ms: start + 5_400_000 }),
      // A CDN stream needs no tuner and must never join the conflict.
      row({ id: 'c', stream_url: 'https://cdn.test/x.m3u8', start_time_ms: start, end_time_ms: start + 3_600_000 }),
    ];
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules().length).toBe(3));
    await vi.waitFor(() => expect(svc.tunerCount()).toBe(1));

    const report = svc.tunerConflicts();
    expect([...report.byId.keys()].sort()).toEqual(['a', 'b']);
    expect(report.groups[0].recordings.map((r) => r.id)).toEqual(['a', 'b']);
    expect(report.byId.get('a')).toContain('only 1 tuner is available');
  });

  it('names the sessions holding the tuners right now', async () => {
    // A live TV view owns an adapter; a radio session rides the SDR dongle
    // and must never be reported as a tuner user.
    invoke.mockImplementation((cmd: string) => {
      switch (cmd) {
        case 'dvr_schedules_list':
          return Promise.resolve(storeRows.map((r) => ({ ...r })));
        case 'dvr_series_list':
          return Promise.resolve([]);
        case 'media_health':
          return Promise.resolve({
            sessions: [
              { id: 'live-1', kind: 'live', title: 'CBS 5', channel: 'CBS 5', producing: true },
              { id: 'radio-1', kind: 'radio-live', title: '94.5 FM', channel: '94.5 FM', producing: true },
            ],
            dongle: 'busy',
            tuners: 1,
            storeOk: true,
          });
        default:
          return Promise.resolve(null);
      }
    });
    const svc = TestBed.inject(IptvRecordingSchedulerService);

    await vi.waitFor(() => expect(svc.tunerCount()).toBe(1));
    expect(svc.tunerBusy()).toEqual([{ title: 'CBS 5', channel: 'CBS 5' }]);
  });

  it('warns when the airing just scheduled has no free tuner', async () => {
    const start = Date.now() + 60_000;
    storeRows = [row({ id: 'a', start_time_ms: start, end_time_ms: start + 3_600_000 })];
    invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'dvr_schedules_list':
          return Promise.resolve(storeRows.map((r) => ({ ...r })));
        case 'dvr_series_list':
          return Promise.resolve([]);
        case 'media_health':
          return Promise.resolve({ sessions: [], dongle: 'absent', tuners: 1, storeOk: true });
        case 'dvr_schedule_create': {
          const s = args?.['schedule'] as DvrScheduleRow;
          if (!storeRows.some((r) => r.id === s.id)) { storeRows.push(s); }
          return Promise.resolve(true);
        }
        default:
          return Promise.resolve(null);
      }
    });
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.tunerCount()).toBe(1));

    const rec = await svc.schedule({
      stationId: 'KPHO.us@SD',
      programId: 7,
      showTitle: 'News at Noon',
      channelName: 'CBS 5',
      streamUrl: 'atsc://rf=17;program=1',
      startTimeMs: start + 10 * 60_000,
      endTimeMs: start + 70 * 60_000,
    });

    // Nothing is cancelled for the user — the warning points at the modal,
    // where each overlapping show has its own cancel button.
    const conflict = svc.notifications().find((n) => n.status === 'conflict');
    expect(conflict?.scheduleId).toBe(rec.id);
    expect(conflict?.detail).toContain('only 1 tuner is available');
  });

  it('a series sweep warns once per over-subscribed window, not per episode', async () => {
    const start = Date.now() + 60_000;
    // One already-scheduled OTA airing, and a rule that adds two more inside
    // the same hour: three overlapping shows on one tuner.
    storeRows = [row({ id: 'existing', start_time_ms: start, end_time_ms: start + 3_600_000 })];
    invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'dvr_schedules_list':
          return Promise.resolve(storeRows.map((r) => ({ ...r })));
        case 'dvr_series_list':
          return Promise.resolve([]);
        case 'media_health':
          return Promise.resolve({ sessions: [], dongle: 'absent', tuners: 1, storeOk: true });
        case 'dvr_schedule_create': {
          const s = args?.['schedule'] as DvrScheduleRow;
          if (!storeRows.some((r) => r.id === s.id)) { storeRows.push(s); }
          return Promise.resolve(true);
        }
        default:
          return Promise.resolve(null);
      }
    });
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.tunerCount()).toBe(1));

    const created = await svc.syncSeries([{
      rule: {
        key: 'KPHO.us@SD::News at Noon',
        stationId: 'KPHO.us@SD',
        showTitle: 'News at Noon',
        enabled: true,
        createdAtMs: Date.now(),
      },
      channelName: 'CBS 5',
      streamUrl: 'atsc://rf=17;program=1',
      entries: [
        { programId: 1, title: 'News at Noon', startTimeMs: start + 5 * 60_000, endTimeMs: start + 35 * 60_000 },
        { programId: 2, title: 'News at Noon', startTimeMs: start + 25 * 60_000, endTimeMs: start + 55 * 60_000 },
      ],
    }]);

    expect(created).toBe(2);
    // One bell entry for the WINDOW (the sweep is quiet per-airing): two
    // per-episode alerts for one shortage is the noise this consolidation
    // exists to remove.
    const conflicts = svc.notifications().filter((n) => n.status === 'conflict');
    expect(conflicts.length).toBe(1);
    expect(conflicts[0].detail).toContain('3 OTA recordings overlap');
    expect(conflicts[0].detail).toContain('only 1 tuner is available');
    expect(conflicts[0].detail).toContain('series rules');
  });

  it('schedules written from the webview reach the store', async () => {
    invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'dvr_schedules_list':
          return Promise.resolve(storeRows.map((r) => ({ ...r })));
        case 'dvr_series_list':
          return Promise.resolve([]);
        case 'dvr_schedule_create': {
          const s = args?.['schedule'] as DvrScheduleRow;
          if (!storeRows.some((r) => r.id === s.id)) { storeRows.push(s); }
          return Promise.resolve(true);
        }
        default:
          return Promise.resolve(null);
      }
    });
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules().length).toBeGreaterThan(0));
    await svc.schedule({
      stationId: 'KPHO.us@SD',
      programId: 7,
      showTitle: 'News at Noon',
      channelName: 'CBS 5',
      streamUrl: 'atsc://rf=17;program=1',
      startTimeMs: Date.now() - 1000,
      endTimeMs: Date.now() + 10 * 60 * 1000,
    });
    const created = storeRows.find((r) => r.station_id === 'KPHO.us@SD');
    expect(created).toBeTruthy();
    expect(created!.show_title).toBe('News at Noon');
    expect(created!.stream_url).toBe('atsc://rf=17;program=1');
    expect(svc.schedules().some((s) => s.showTitle === 'News at Noon')).toBe(true);
  });

  describe('series sweep never books an episode twice', () => {
    const rule = {
      key: 'KPHO.us@SD::Desert Skies',
      stationId: 'KPHO.us@SD',
      showTitle: 'Desert Skies',
      enabled: true,
      createdAtMs: 0,
    };

    async function sweep(held: Partial<DvrScheduleRow>[], stationId?: string): Promise<{ created: number; rows: DvrScheduleRow[] }> {
      const start = Date.now() + 3_600_000;
      storeRows = held.map((h, i) => row({ id: `held-${i}`, program_id: 100 + i, start_time_ms: start + i * 1000, end_time_ms: start + 1_800_000, ...h }));
      invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
        switch (cmd) {
          case 'dvr_schedules_list':
            return Promise.resolve(storeRows.map((r) => ({ ...r })));
          case 'dvr_series_list':
            return Promise.resolve([]);
          case 'media_health':
            return Promise.resolve({ sessions: [], dongle: 'absent', tuners: 4, storeOk: true });
          case 'dvr_schedule_create': {
            const s = args?.['schedule'] as DvrScheduleRow;
            if (!storeRows.some((r) => r.id === s.id)) { storeRows.push(s); }
            return Promise.resolve(true);
          }
          default:
            return Promise.resolve(null);
        }
      });
      const svc = TestBed.inject(IptvRecordingSchedulerService);
      await vi.waitFor(() => expect(svc.tunerCount()).toBe(4));
      const created = await svc.syncSeries([{
        rule,
        stationId,
        channelName: 'Other',
        streamUrl: 'atsc://rf=20;program=1',
        entries: [{
          programId: 555,
          title: 'Desert Skies',
          episodeTitle: 'The Monsoon',
          startTimeMs: start + 7_200_000,
          endTimeMs: start + 9_000_000,
        }],
      }]);
      return { created, rows: storeRows };
    }

    it('skips an episode already booked from another station', async () => {
      const r = await sweep([{ station_id: 'KAET83.us@SD', status: 'scheduled' }], 'KPBS.us@SD');
      expect(r.created).toBe(0);
    });

    it('skips an episode already recorded', async () => {
      const r = await sweep([{ status: 'completed' }], 'KPBS.us@SD');
      expect(r.created).toBe(0);
    });

    it.each(['cancelled', 'failed', 'missed'] as const)('a %s booking does not block the episode', async (status) => {
      const r = await sweep([{ status }], 'KPBS.us@SD');
      expect(r.created).toBe(1);
      expect(r.rows.some((x) => x.station_id === 'KPBS.us@SD')).toBe(true);
    });

    it('books on the rule\'s own station when none is given', async () => {
      const r = await sweep([]);
      expect(r.created).toBe(1);
      expect(r.rows[0].station_id).toBe('KPHO.us@SD');
    });
  });
});

/**
 * The header OTA-slot chip's data: the host's capture slots, but only once
 * every one is taken — and only from the host's OWN report (0 = unknown, never
 * a limit invented on the client). A LAN tab reads the same media_health, so a
 * browser sees who holds the one slot a small box has before it is refused.
 */
describe('IptvRecordingSchedulerService OTA slot status', () => {
  beforeEach(() => {
    invoke.mockReset();
    TestBed.configureTestingModule({ providers: [] });
    useShell(true);
  });

  afterEach(() => {
    useShell(false);
  });

  function withHealth(health: Record<string, unknown>, rows: DvrScheduleRow[] = []): void {
    invoke.mockImplementation((cmd: string) => {
      switch (cmd) {
        case 'dvr_schedules_list':
          return Promise.resolve(rows.map((r) => ({ ...r })));
        case 'dvr_series_list':
          return Promise.resolve([]);
        case 'recordings_list':
          return Promise.resolve([]);
        case 'media_health':
          return Promise.resolve(health);
        default:
          return Promise.resolve(null);
      }
    });
  }

  it('names what holds the box once every slot is taken', async () => {
    withHealth({
      sessions: [{ id: 'm1', kind: 'live', title: 'KPNX 12.2', channel: 'LIVE-OTA', producing: true }],
      dongle: 'present',
      tuners: 2,
      otaCapacity: 1,
      storeOk: true,
    });
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await svc.refreshTunerCount(true);

    expect(svc.otaSlotStatus()).toEqual({
      capacity: 1,
      holders: [{ title: 'KPNX 12.2', channel: 'LIVE-OTA' }],
      sdOnly: false,
    });
  });

  it('reports SD-only headroom while an SD capture holds part of the budget', async () => {
    // A Pi 4B: one HD slot = 3 units. A 480i session spends 1 of them, so a
    // full-HD channel has to wait — but another 480i subchannel still fits, and
    // the chip must not claim the box is full.
    withHealth({
      sessions: [{ id: 'm1', kind: 'live', title: 'LAFF TV', channel: 'LIVE-OTA', producing: true }],
      dongle: 'present',
      tuners: 2,
      otaCapacity: 1,
      otaUnits: 3,
      otaUnitsUsed: 1,
      otaHdUnits: 3,
      otaProgramUnits: { 'rf=15;program=3': 1 },
      storeOk: true,
    });
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await svc.refreshTunerCount(true);

    expect(svc.otaSlotStatus()).toEqual({
      capacity: 1,
      holders: [{ title: 'LAFF TV', channel: 'LIVE-OTA' }],
      sdOnly: true,
    });

    // An HD capture (3 units) leaves nothing: the honest "busy" state.
    withHealth({
      sessions: [{ id: 'm1', kind: 'live', title: 'KPNX 12.2', channel: 'LIVE-OTA', producing: true }],
      dongle: 'present',
      tuners: 2,
      otaCapacity: 1,
      otaUnits: 3,
      otaUnitsUsed: 3,
      otaHdUnits: 3,
      otaProgramUnits: {},
      storeOk: true,
    });
    await svc.refreshTunerCount(true);
    expect(svc.otaSlotStatus()?.sdOnly).toBe(false);
  });

  it('pairs two measured SD airings that a slot count alone would refuse', async () => {
    // The conflict warning must spend the same units as the engine: two 480i
    // subchannels fit a one-HD-slot box, so warning about them would be false.
    const at = Date.now();
    const rows = [
      row({ id: 'sd-a', stream_url: 'atsc://rf=15;program=3', start_time_ms: at, end_time_ms: at + 3_600_000 }),
      row({ id: 'sd-b', stream_url: 'atsc://rf=18;program=3', start_time_ms: at + 60_000, end_time_ms: at + 3_600_000 }),
    ];
    withHealth({
      sessions: [],
      dongle: 'present',
      tuners: 2,
      otaCapacity: 1,
      otaUnits: 3,
      otaUnitsUsed: 0,
      otaHdUnits: 3,
      otaProgramUnits: { 'rf=15;program=3': 1, 'rf=18;program=3': 1 },
      storeOk: true,
    }, rows);
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules().length).toBe(2));
    await svc.refreshTunerCount(true);

    expect(svc.tunerConflicts().groups).toEqual([]);

    // The same two airings, unmeasured (both priced HD): a real conflict again.
    withHealth({
      sessions: [],
      dongle: 'present',
      tuners: 2,
      otaCapacity: 1,
      otaUnits: 3,
      otaUnitsUsed: 0,
      otaHdUnits: 3,
      otaProgramUnits: {},
      storeOk: true,
    }, rows);
    await svc.refreshTunerCount(true);
    expect(svc.tunerConflicts().groups.length).toBe(1);
  });

  it('warns when a schedule stacks more IPTV streams than the recorder runs', async () => {
    // Three streaming airings overlapping, two stream slots: an IPTV row claims
    // no tuner, so only the host's own stream bound makes this a conflict — the
    // "twelve IPTV captures at once" report (bench 2026-10-27).
    const at = Date.now();
    const rows = [
      row({ id: 's-a', stream_url: 'https://cdn.test/a.m3u8', start_time_ms: at, end_time_ms: at + 3_600_000 }),
      row({ id: 's-b', stream_url: 'https://cdn.test/b.m3u8', start_time_ms: at + 60_000, end_time_ms: at + 3_600_000 }),
      row({ id: 's-c', stream_url: 'https://cdn.test/c.m3u8', start_time_ms: at + 120_000, end_time_ms: at + 3_600_000 }),
    ];
    withHealth(
      { sessions: [], dongle: 'present', tuners: 2, otaCapacity: 2, iptvCapacity: 2, storeOk: true },
      rows,
    );
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules().length).toBe(3));
    await svc.refreshTunerCount(true);

    expect(svc.iptvCapacity()).toBe(2);
    const report = svc.tunerConflicts();
    expect(report.groups.length).toBe(1);
    expect(report.groups[0].limitedBy).toBe('streams');
    expect(report.groups[0].capacity).toBe(2);
    expect(report.byId.get('s-a')).toContain('3 IPTV recordings overlap');

    // A shell that reports no stream bound claims nothing for them.
    withHealth(
      { sessions: [], dongle: 'present', tuners: 2, otaCapacity: 2, storeOk: true },
      rows,
    );
    await svc.refreshTunerCount(true);
    expect(svc.iptvCapacity()).toBe(0);
    expect(svc.tunerConflicts().groups).toEqual([]);
  });

  it('stays quiet with room to spare, and counts the tuners when the shell reports none', async () => {
    withHealth({ sessions: [], dongle: 'present', tuners: 2, otaCapacity: 2, storeOk: true });
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await svc.refreshTunerCount(true);
    expect(svc.otaSlotStatus()).toBeNull();

    // An older shell without otaCapacity: the tuner count is the only limit known.
    withHealth({
      sessions: [{ id: 'm1', kind: 'live', title: 'ABC15', channel: 'LIVE-OTA', producing: true }],
      dongle: 'present',
      tuners: 1,
      storeOk: true,
    });
    await svc.refreshTunerCount(true);
    expect(svc.otaSlotStatus()).toEqual({
      capacity: 1,
      holders: [{ title: 'ABC15', channel: 'LIVE-OTA' }],
      sdOnly: false,
    });

    // Radio rides the SDR dongle, not a tuner: it never holds an OTA slot.
    withHealth({
      sessions: [{ id: 'r1', kind: 'radio-live', title: 'KEZ', channel: 'FM 99.9', producing: true }],
      dongle: 'present',
      tuners: 1,
      otaCapacity: 1,
      storeOk: true,
    });
    await svc.refreshTunerCount(true);
    expect(svc.otaSlotStatus()).toBeNull();
  });

  /// The shell decides whether a failed capture was stopped from OUTSIDE (its
  /// signature table orders a content failure above the kill note); the row has
  /// to carry that flag through, because the reason text cannot be re-read here.
  it('carries the shell\'s outside-stop flag onto the schedule row', async () => {
    withHealth(
      { sessions: [], dongle: 'present', tuners: 2, otaCapacity: 2, storeOk: true },
      [
        row({ id: 'cut', status: 'failed', error: 'SIGKILL — no stderr at all', stoppedOutside: true }),
        row({ id: 'broken', status: 'failed', error: "Codec 'ac3' is not supported" }),
        row({
          id: 'named',
          status: 'failed',
          error: 'capture produced no data',
          cause: 'The app exited while this capture was running, so the recorder stopped with it.',
        }),
      ],
    );
    const svc = TestBed.inject(IptvRecordingSchedulerService);
    await vi.waitFor(() => expect(svc.schedules().length).toBe(3));

    const byId = new Map(svc.schedules().map((s) => [s.id, s]));
    expect(byId.get('cut')?.stoppedOutside).toBe(true);
    // Absent in the shell's answer means "not an outside stop", never undefined
    // truthiness (a row nobody classified must not wear the sentence).
    expect(byId.get('broken')?.stoppedOutside).toBe(false);
    // The same read carries the rules' sentence, so the "needs attention"
    // panel can say what broke instead of quoting the engine's row wording.
    expect(byId.get('named')?.cause).toContain('The app exited while this capture was running');
    // Nothing matched: the row has no cause, and the engine's error stands.
    expect(byId.get('broken')?.cause).toBeNull();
  });
});
