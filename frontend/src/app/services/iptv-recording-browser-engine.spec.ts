import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { IptvRecordingSchedulerService } from './iptv-recording-scheduler.service';
import { LocalMediaDbService } from './local-media-db';
import { RecordingIndexService } from './recording-index.service';
import { BrowserRecorderFactory } from './browser-recorder-factory.service';

/**
 * The BROWSER recording engine (no shell): overlapping scheduled IPTV shows
 * must record at the same time. It used to run through the root
 * WebcodecsHlsRecordingService singleton, whose `record()` refuses while
 * `isRecording()` is set — so the second airing waited for the first and was
 * marked 'missed' when its window closed first. Each capture now owns a
 * recorder (BrowserRecorderFactory), bounded by MAX_BROWSER_RECORDINGS.
 */

/** In-memory stand-in for the shared local-media IndexedDB. */
class FakeStore {
  rows = new Map<string, any>();
  getAll() {
    const req: any = { result: [...this.rows.values()] };
    setTimeout(() => req.onsuccess?.(), 0);
    return req;
  }
  get(key: string) {
    const req: any = { result: this.rows.get(key) };
    setTimeout(() => req.onsuccess?.(), 0);
    return req;
  }
  put(value: any) {
    this.rows.set(value.id ?? value.key, value);
  }
  delete(key: string) {
    this.rows.delete(key);
  }
}

class FakeDb {
  private stores = new Map<string, FakeStore>();
  objectStoreNames = { contains: (_: string) => true } as any;
  store(name: string): FakeStore {
    let s = this.stores.get(name);
    if (!s) { s = new FakeStore(); this.stores.set(name, s); }
    return s;
  }
  transaction(name: string, _mode: string) {
    const store = this.store(name);
    const tx: any = { objectStore: () => store, error: null };
    setTimeout(() => tx.oncomplete?.(), 0);
    return tx;
  }
  close(): void { /* the fake has no connection state */ }
}

/** A recorder whose `record()` only settles when the test (or stop()) says. */
function fakeRecorder() {
  const rec = {
    started: false,
    stopped: false,
    /** The stream it was handed — which AIRING this recorder serves. */
    playlistUrl: null as string | null,
    settle: null as null | ((fileName: string | null) => void),
    record: vi.fn(async (opts: unknown) => {
      rec.started = true;
      rec.playlistUrl = (opts as { playlistUrl?: string } | undefined)?.playlistUrl ?? null;
      return await new Promise<string | null>((resolve) => { rec.settle = resolve; });
    }),
    stop: vi.fn(() => {
      rec.stopped = true;
      rec.settle?.(null);
    }),
    lastError: () => 'fake recorder stopped without output',
  };
  return rec;
}

function useShell(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) {
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
  } else {
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
  }
}

function scheduleRow(id: string, over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id,
    stationId: `st-${id}`,
    programId: id.length,
    showTitle: `Show ${id}`,
    channelName: `Channel ${id}`,
    streamUrl: `https://cdn.test/${id}.m3u8`,
    startTimeMs: now - 60_000,
    endTimeMs: now + 60 * 60_000,
    createdAtMs: now - 120_000,
    status: 'scheduled',
    seriesKey: null,
    fileName: null,
    error: null,
    startedAtMs: null,
    ...over,
  };
}

async function setup(rows: ReturnType<typeof scheduleRow>[]) {
  useShell(false);
  const db = new FakeDb();
  for (const row of rows) {
    db.store('iptv-schedules').put({ ...row });
  }
  const created: Array<ReturnType<typeof fakeRecorder>> = [];
  await TestBed.configureTestingModule({
    providers: [
      { provide: LocalMediaDbService, useValue: { open: async () => db as any, hasStore: () => true } },
      { provide: RecordingIndexService, useValue: { listRecent: async () => [] } },
      {
        provide: BrowserRecorderFactory,
        useValue: { create: () => { const r = fakeRecorder(); created.push(r); return r; } },
      },
    ],
  }).compileComponents();
  const svc = TestBed.inject(IptvRecordingSchedulerService);
  return { svc, created, db };
}

describe('browser recording engine — overlapping captures', () => {
  beforeEach(() => {
    useShell(false);
  });

  it('starts two overlapping IPTV airings at once, each on its own recorder', async () => {
    const { svc, created } = await setup([scheduleRow('a'), scheduleRow('b')]);

    await vi.waitFor(() => expect(created.length).toBe(2));
    expect(created[0].started).toBe(true);
    expect(created[1].started).toBe(true);
    expect(created[0]).not.toBe(created[1]);
    // Both rows are honestly in the 'recording' state, and both are surfaced
    // (the header REC chip lists every active capture).
    await vi.waitFor(() => expect(svc.activeSchedules().length).toBe(2));
  });

  it('leaves a third airing scheduled while the recorder slots are full', async () => {
    const { svc, created } = await setup([scheduleRow('a'), scheduleRow('b')]);
    await vi.waitFor(() => expect(created.length).toBe(2));

    const third = await svc.schedule({
      stationId: 'st-c',
      programId: 3,
      showTitle: 'Show c',
      channelName: 'Channel c',
      streamUrl: 'https://cdn.test/c.m3u8',
      startTimeMs: Date.now() - 60_000,
      endTimeMs: Date.now() + 60 * 60_000,
    });

    // No third recorder — the cap holds, and the row waits mid-window
    // instead of being failed or forgotten.
    expect(created.length).toBe(2);
    await vi.waitFor(() =>
      expect(svc.schedules().find((s) => s.id === third.id)?.status).toBe('scheduled'));
  });

  it('cancelling one recording stops only that recorder', async () => {
    const { svc, created } = await setup([scheduleRow('a'), scheduleRow('b')]);
    await vi.waitFor(() => expect(created.length).toBe(2));
    await vi.waitFor(() => expect(svc.activeSchedules().length).toBe(2));
    const second = svc.activeSchedules().find((s) => s.id === 'b')!;

    // Which recorder is 'b' depends on the order the engine started the two
    // rows, and that is NOT the fixture order: both airings are overdue with
    // the same start time, while `reload()` sorts newest-airing-first — so a
    // `Date.now()` tick between the two `scheduleRow()` calls puts 'b' first
    // (this spec flaked on exactly that, 2026-10-27). Identify each recorder
    // by the stream it was handed instead of by its position in `created`.
    const recorderFor = (id: string) =>
      created.find((r) => r.playlistUrl?.endsWith(`/${id}.m3u8`));
    await vi.waitFor(() => {
      expect(recorderFor('a'), 'airing a has a recorder').toBeTruthy();
      expect(recorderFor('b'), 'airing b has a recorder').toBeTruthy();
    });

    await svc.cancel(second.id);

    expect(recorderFor('b')!.stopped).toBe(true);
    expect(recorderFor('a')!.stopped, 'the other capture keeps running').toBe(false);
  });
});
