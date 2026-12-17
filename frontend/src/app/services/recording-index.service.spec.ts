import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The plugin module is dynamically imported by the service; vitest intercepts
// the import and hands back this stub. `load` must resolve to an object with
// execute/select — the two methods the service ever calls.
const { load, execute, select } = vi.hoisted(() => ({
  load: vi.fn(),
  execute: vi.fn(),
  select: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-sql', () => ({
  default: { load: (...args: unknown[]) => load(...args) },
}));

import { TestBed } from '@angular/core/testing';
import { RecordingIndexService } from './recording-index.service';
import { NativeBridgeService } from './native-bridge.service';

/** Native desktop globals so the service's gating lets the plugin through. */
function useNativeDesktop(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) {
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
  } else {
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
  }
}

/** LAN gateway client: shimmed IPC, no injected platform (UA-derived). */
function useLanClient(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) {
    w['__TAURI_INTERNALS__'] = {};
    w['__LAN_GATEWAY__'] = true;
    delete w['__TAURI_PLATFORM__'];
  } else {
    delete w['__LAN_GATEWAY__'];
  }
}

const fakeBridge = { isNative: true };

describe('RecordingIndexService', () => {
  beforeEach(() => {
    useNativeDesktop(true);
    load.mockReset();
    execute.mockReset();
    select.mockReset();
  });

  afterEach(() => {
    useNativeDesktop(false);
  });

  async function makeService(): Promise<RecordingIndexService> {
    await TestBed.configureTestingModule({
      providers: [
        RecordingIndexService,
        { provide: NativeBridgeService, useValue: fakeBridge },
      ],
    }).compileComponents();
    return TestBed.inject(RecordingIndexService);
  }

  it('probe() opens the database and flips available()', async () => {
    load.mockResolvedValue({ execute, select });
    execute.mockResolvedValue({ rowsAffected: 0 });

    const svc = await makeService();
    expect(svc.available()).toBe(false);
    await expect(svc.probe()).resolves.toBe(true);
    expect(svc.available()).toBe(true);
    expect(load).toHaveBeenCalledWith('sqlite:thedorey.db');
  });

  it('probe() is false and never loads outside a Tauri shell (plain browser)', async () => {
    // The gate is bridge.isNative (injected fake): a plain browser has no
    // shim, so the service must degrade to a no-op without touching sql.
    useNativeDesktop(false);
    fakeBridge.isNative = false;
    try {
      const svc = await makeService();
      await expect(svc.probe()).resolves.toBe(false);
      expect(load).not.toHaveBeenCalled();
    } finally {
      fakeBridge.isNative = true;
    }
  });

  it('probe() opens the host index from a LAN gateway client too', async () => {
    // The gateway shim bridges plugin-sql over IPC, so a LAN browser reads
    // the HOST's recordings — this is what makes "TV Recordings" work in
    // the Edge-on-the-LAN setup instead of showing only browser OPFS files.
    useLanClient(true);
    load.mockResolvedValue({ execute, select });
    execute.mockResolvedValue({ rowsAffected: 0 });

    const svc = await makeService();
    await expect(svc.probe()).resolves.toBe(true);
    expect(load).toHaveBeenCalledWith('sqlite:thedorey.db');
    useLanClient(false);
  });

  it('probe() is false when the plugin fails to load', async () => {
    load.mockRejectedValue(new Error('no sqlite'));
    const svc = await makeService();
    await expect(svc.probe()).resolves.toBe(false);
    expect(svc.available()).toBe(false);
  });

  it('indexRecording() binds all columns and upserts on file_path', async () => {
    load.mockResolvedValue({ execute, select });
    execute.mockResolvedValue({ rowsAffected: 1 });

    const svc = await makeService();
    await svc.probe();
    await svc.indexRecording({
      filePath: '/rec/Show_Chan_20260919_1200.mp4',
      kind: 'iptv',
      title: 'Show',
      channel: 'Chan',
      startedAt: '2026-09-19T12:00:00Z',
      durationSeconds: 42,
      sizeBytes: 1234,
      container: 'mp4',
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, binds] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO recordings');
    expect(sql).toContain('ON CONFLICT(file_path) DO UPDATE');
    expect(binds).toEqual([
      '/rec/Show_Chan_20260919_1200.mp4',
      'iptv',
      'Show',
      'Chan',
      '2026-09-19T12:00:00Z',
      42,
      1234,
      'mp4',
    ]);
  });

  it('indexRecording() swallows failures (fire-and-forget contract)', async () => {
    load.mockResolvedValue({ execute, select });
    execute.mockRejectedValue(new Error('disk full'));

    const svc = await makeService();
    await svc.probe();
    await expect(
      svc.indexRecording({
        filePath: '/rec/x.mp4',
        kind: 'iptv',
        startedAt: '2026-09-19T12:00:00Z',
      }),
    ).resolves.toBeUndefined();
  });

  it('listRecent() maps snake_case rows to camelCase entries', async () => {
    load.mockResolvedValue({ execute, select });
    select.mockResolvedValue([
      {
        file_path: '/rec/a.mp4',
        kind: 'iptv',
        title: 'A',
        channel: 'C1',
        started_at: '2026-09-19T10:00:00Z',
        duration_seconds: 60,
        size_bytes: 10,
        container: 'mp4',
      },
      {
        file_path: '/rec/b.mp4',
        kind: 'radio',
        title: null,
        channel: null,
        started_at: '2026-09-19T11:00:00Z',
        duration_seconds: null,
        size_bytes: null,
        container: null,
      },
    ]);

    const svc = await makeService();
    await svc.probe();
    const rows = await svc.listRecent(5);

    expect(select).toHaveBeenCalledWith(expect.stringContaining('LIMIT $1'), [5]);
    expect(rows).toEqual([
      {
        filePath: '/rec/a.mp4',
        kind: 'iptv',
        title: 'A',
        channel: 'C1',
        startedAt: '2026-09-19T10:00:00Z',
        durationSeconds: 60,
        sizeBytes: 10,
        container: 'mp4',
      },
      {
        filePath: '/rec/b.mp4',
        kind: 'radio',
        title: undefined,
        channel: undefined,
        startedAt: '2026-09-19T11:00:00Z',
        durationSeconds: undefined,
        sizeBytes: undefined,
        container: undefined,
      },
    ]);
  });

  it('updateSize() patches only size_bytes (never title/channel)', async () => {
    load.mockResolvedValue({ execute, select });
    execute.mockResolvedValue({ rowsAffected: 1 });

    const svc = await makeService();
    await svc.probe();
    await svc.updateSize('/rec/a.mp4', 999);

    const [sql, binds] = execute.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toBe('UPDATE recordings SET size_bytes = $1 WHERE file_path = $2');
    expect(binds).toEqual([999, '/rec/a.mp4']);
  });

  it('forget() deletes by file path', async () => {
    load.mockResolvedValue({ execute, select });
    execute.mockResolvedValue({ rowsAffected: 1 });

    const svc = await makeService();
    await svc.probe();
    await svc.forget('/rec/a.mp4');

    const [sql, binds] = execute.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toBe('DELETE FROM recordings WHERE file_path = $1');
    expect(binds).toEqual(['/rec/a.mp4']);
  });
});
