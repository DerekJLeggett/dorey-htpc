import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

// All Tauri modules are dynamically imported by the bridge; vitest intercepts
// every one of them below.
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  convertFileSrc: vi.fn(),
}));

import { WebcodecsHlsRecordingService } from './webcodecs-hls-recording.service';
import { NativeMediaService } from './native-media.service';

/**
 * The desktop shell records IPTV via native ffmpeg (NativeMediaService →
 * iptv_timeshift_start / media_stop). The webview's WebCodecs→OPFS pipeline
 * must NEVER run there: WebKitGTK — the Linux shell's webview — cannot write
 * OPFS, so a shell recording used to fail outright or strand a 0-byte file.
 * These tests pin that contract from both sides.
 */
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

describe('IPTV recording engine selection', () => {
  beforeEach(() => {
    invoke.mockReset();
    // No resetTestEnvironment here: vitest runs spec files in shared
    // workers and resetting the platform pulls the rug out from under other
    // spec files in the same worker.
    TestBed.configureTestingModule({ providers: [] });
  });

  afterEach(() => {
    useShell(false);
  });

  it('refuses to record into OPFS inside the desktop shell', async () => {
    useShell(true);
    const svc = TestBed.inject(WebcodecsHlsRecordingService);
    await expect(
      svc.record({ playlistUrl: 'https://cdn.example/live.m3u8' }),
    ).rejects.toThrow(/handled natively in the desktop app/);
  });

  it('native capture start passes the title hint through', async () => {
    useShell(true);
    invoke.mockResolvedValue('media-1-1');
    const media = TestBed.inject(NativeMediaService);
    const id = await media.startTimeshift({
      streamUrl: 'https://cdn.example/live.m3u8',
      channelName: 'News',
      title: 'Morning News__News',
    });
    expect(id).toBe('media-1-1');
    expect(invoke).toHaveBeenCalledWith('iptv_timeshift_start', {
      streamUrl: 'https://cdn.example/live.m3u8',
      channelName: 'News',
      title: 'Morning News__News',
    });
  });

  it('native capture start works without a title hint', async () => {
    useShell(true);
    invoke.mockResolvedValue('media-1-2');
    const media = TestBed.inject(NativeMediaService);
    const id = await media.startTimeshift({
      streamUrl: 'https://cdn.example/live.m3u8',
      channelName: 'News',
    });
    expect(id).toBe('media-1-2');
    expect(invoke).toHaveBeenCalledWith('iptv_timeshift_start', {
      streamUrl: 'https://cdn.example/live.m3u8',
      channelName: 'News',
      title: null,
    });
  });

  it('is a no-op outside the shell (browser keeps the OPFS engine)', async () => {
    useShell(false);
    const media = TestBed.inject(NativeMediaService);
    await expect(
      media.startTimeshift({
        streamUrl: 'https://cdn.example/live.m3u8',
        channelName: 'News',
      }),
    ).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});
