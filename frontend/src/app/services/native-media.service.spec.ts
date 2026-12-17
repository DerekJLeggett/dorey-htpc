import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

// All Tauri modules are dynamically imported by the service; vitest
// intercepts every one of them below.
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}));

import { NativeMediaService } from './native-media.service';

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

/**
 * Unit-return commands (station_mapping_put/delete — Rust `Result<(), String>`)
 * resolve null on SUCCESS. The service must treat resolution as success and
 * only report failure when the invoke throws — a `!== null` check used to
 * misread every successful mapping save as "Failed to save the mapping."
 */
describe('NativeMediaService unit-return mapping commands', () => {
  let svc: NativeMediaService;

  beforeEach(() => {
    useNativeDesktop(true);
    invoke.mockReset();
    // No resetTestEnvironment here: vitest runs spec files in shared
    // workers and resetting the platform pulls the rug out from under other
    // spec files in the same worker.
    TestBed.configureTestingModule({ providers: [] });
    svc = TestBed.inject(NativeMediaService);
  });

  afterEach(() => {
    useNativeDesktop(false);
  });

  it('putStationMapping resolves true when the shell resolves null (success)', async () => {
    invoke.mockResolvedValue(null);
    await expect(
      svc.putStationMapping({
        scannedChannelId: 'rf12-1',
        stationId: 'KPHZ',
        channelUrl: 'http://127.0.0.1:8081/client-api/iptv/atsc/12/1',
        channelName: null,
        confidence: 'manual',
      }),
    ).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'station_mapping_put',
      expect.objectContaining({ scannedChannelId: 'rf12-1', stationId: 'KPHZ' }),
    );
  });

  it('putStationMapping resolves false and records the shell error on failure', async () => {
    invoke.mockRejectedValue('db locked');
    await expect(
      svc.putStationMapping({
        scannedChannelId: 'rf12-1',
        stationId: 'KPHZ',
        channelUrl: 'http://127.0.0.1:8081/client-api/iptv/atsc/12/1',
      }),
    ).resolves.toBe(false);
    expect(svc.lastInvokeError()).toBe('db locked');
  });

  it('deleteStationMapping resolves true on null success and false on error', async () => {
    invoke.mockResolvedValue(null);
    await expect(svc.deleteStationMapping('KPHZ')).resolves.toBe(true);

    invoke.mockRejectedValue(new Error('no such station'));
    await expect(svc.deleteStationMapping('KPHZ')).resolves.toBe(false);
    expect(svc.lastInvokeError()).toBe('no such station');
  });

  it('mapping calls are safe no-ops outside the desktop shell', async () => {
    useNativeDesktop(false);
    await expect(
      svc.putStationMapping({
        scannedChannelId: 'x',
        stationId: 'y',
        channelUrl: 'u',
      }),
    ).resolves.toBe(false);
    await expect(svc.deleteStationMapping('x')).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });
});

/**
 * `available` is the flag every page's load gates on, so it must answer ONE
 * question: does a shell answer my commands? It used to answer "is this a
 * desktop OS", and a page reporting a mobile platform therefore did no work at
 * all — no error, no failed request, nothing pending, just an empty screen
 * (bench 2026-11-13: an Android UA on the LAN gateway drew 0 channels).
 */
describe('NativeMediaService availability', () => {
  afterEach(() => {
    useNativeDesktop(false);
  });

  it('a mobile shell still has the commands, and a plain browser does not', () => {
    const w = window as unknown as Record<string, unknown>;
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'android' };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [] });
    expect(TestBed.inject(NativeMediaService).available).toBe(true);

    // A plain browser has no shell behind it — that is the only false case.
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [] });
    expect(TestBed.inject(NativeMediaService).available).toBe(false);
  });
});
