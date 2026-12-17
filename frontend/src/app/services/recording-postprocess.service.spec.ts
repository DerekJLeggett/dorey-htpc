import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// runFfmpeg + fs plugin are dynamically imported; intercept both here. The
// fs module stub covers remove/stat/rename — the whole lifecycle of the remux.
const { runFfmpeg, fsRemove, fsStat, fsRename, ffmpegStatus } = vi.hoisted(() => ({
  runFfmpeg: vi.fn(),
  fsRemove: vi.fn(),
  fsStat: vi.fn(),
  fsRename: vi.fn(),
  ffmpegStatus: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  remove: (...a: unknown[]) => fsRemove(...a),
  stat: (...a: unknown[]) => fsStat(...a),
  rename: (...a: unknown[]) => fsRename(...a),
}));

import { TestBed } from '@angular/core/testing';
import { RecordingPostprocessService } from './recording-postprocess.service';
import { NativeBridgeService } from './native-bridge.service';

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

const fakeBridge = { isNative: true, runFfmpeg, ffmpegStatus };

describe('RecordingPostprocessService', () => {
  beforeEach(() => {
    useNativeDesktop(true);
    localStorage.clear();
    runFfmpeg.mockReset();
    fsRemove.mockReset().mockResolvedValue(undefined);
    fsStat.mockReset();
    fsRename.mockReset().mockResolvedValue(undefined);
    ffmpegStatus.mockReset().mockResolvedValue({ ffmpeg: 'ffmpeg version 6', ffprobe: null });
  });

  afterEach(() => {
    useNativeDesktop(false);
  });

  async function makeService(): Promise<RecordingPostprocessService> {
    await TestBed.configureTestingModule({
      providers: [
        RecordingPostprocessService,
        { provide: NativeBridgeService, useValue: fakeBridge },
      ],
    }).compileComponents();
    return TestBed.inject(RecordingPostprocessService);
  }

  it('is enabled by default and persists the toggle', async () => {
    const svc = await makeService();
    expect(svc.enabled()).toBe(true);

    svc.setEnabled(false);
    expect(svc.enabled()).toBe(false);
    expect(localStorage.getItem('recordings.postprocess.enabled')).toBe('0');

    svc.setEnabled(true);
    expect(localStorage.getItem('recordings.postprocess.enabled')).toBe('1');
  });

  it('canRun() is false outside a desktop shell (no ffmpeg probe either)', async () => {
    useNativeDesktop(false);
    const svc = await makeService();
    await expect(svc.canRun()).resolves.toBe(false);
    expect(ffmpegStatus).not.toHaveBeenCalled();
  });

  it('canRun() probes ffmpeg once and caches the result', async () => {
    const svc = await makeService();
    await svc.canRun();
    await svc.canRun();
    expect(ffmpegStatus).toHaveBeenCalledTimes(1);
  });

  it('faststartRemux() runs a copy-codec remux to a temp file then swaps it in', async () => {
    runFfmpeg.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    fsStat.mockResolvedValue({ size: 4321 });

    const svc = await makeService();
    const size = await svc.faststartRemux('/rec/Show_Chan_20260919_1200.mp4');

    expect(size).toBe(4321);
    expect(runFfmpeg).toHaveBeenCalledWith([
      '-y',
      '-i', '/rec/Show_Chan_20260919_1200.mp4',
      '-c', 'copy',
      '-movflags', '+faststart',
      '/rec/Show_Chan_20260919_1200.faststart-tmp.mp4',
    ]);
    // original removed, temp renamed over it
    expect(fsRemove).toHaveBeenCalledWith('/rec/Show_Chan_20260919_1200.mp4');
    expect(fsRename).toHaveBeenCalledWith(
      '/rec/Show_Chan_20260919_1200.faststart-tmp.mp4',
      '/rec/Show_Chan_20260919_1200.mp4',
    );
    expect(svc.lastResult()).toBe('ok');
  });

  it('keeps the original and cleans the temp file when ffmpeg fails', async () => {
    runFfmpeg.mockResolvedValue({ code: 1, stdout: '', stderr: 'boom' });

    const svc = await makeService();
    const size = await svc.faststartRemux('/rec/a.mp4');

    expect(size).toBeNull();
    // temp file removed, original NOT removed, no rename
    expect(fsRemove).toHaveBeenCalledWith('/rec/a.faststart-tmp.mp4');
    expect(fsRemove).not.toHaveBeenCalledWith('/rec/a.mp4');
    expect(fsRename).not.toHaveBeenCalled();
    expect(svc.lastResult()).toBe('failed');
  });

  it('skips non-mp4 paths without invoking ffmpeg', async () => {
    const svc = await makeService();
    await expect(svc.faststartRemux('/rec/a.ts')).resolves.toBeNull();
    expect(runFfmpeg).not.toHaveBeenCalled();
    expect(svc.lastResult()).toBe('skipped');
  });

  it('skips when disabled', async () => {
    const svc = await makeService();
    svc.setEnabled(false);
    await expect(svc.faststartRemux('/rec/a.mp4')).resolves.toBeNull();
    expect(runFfmpeg).not.toHaveBeenCalled();
    expect(svc.lastResult()).toBe('skipped');
  });

  it('skips when ffmpeg is missing', async () => {
    ffmpegStatus.mockResolvedValue({ ffmpeg: null, ffprobe: null });
    const svc = await makeService();
    await expect(svc.faststartRemux('/rec/a.mp4')).resolves.toBeNull();
    expect(runFfmpeg).not.toHaveBeenCalled();
    expect(svc.lastResult()).toBe('skipped');
  });
});
