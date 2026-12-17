import { Injectable, inject, signal } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';
import { isDesktopShell } from './platform-info';

/**
 * Post-processing for finished desktop recordings, via ffmpeg
 * (`bridge.runFfmpeg()` — the single shell-plugin spawn seam, scoped to the
 * ffmpeg/ffprobe binaries in capabilities/desktop-native.json).
 *
 * The remux is format-preserving (`-c copy`): packets are copied between MP4
 * containers, nothing is re-encoded. `-movflags +faststart` rewrites the file
 * so the moov atom sits at the front, letting webview media elements start
 * playback and seeking before the whole file is read — a real difference for
 * the large fMP4 files the recorder produces (the in-memory fastStart flag of
 * the muxer only helps browsers that buffer whole files; local playback via
 * the asset protocol still benefits from a front-loaded moov).
 *
 * Failure policy: the recording on disk is never touched on failure — the
 * remux writes to a sibling temp file and only replaces the original after a
 * clean ffmpeg exit. A failed remux logs and leaves the original playable.
 */
@Injectable({ providedIn: 'root' })
export class RecordingPostprocessService {
  private static readonly ENABLED_KEY = 'recordings.postprocess.enabled';
  private static readonly TMP_SUFFIX = '.faststart-tmp.mp4';

  private bridge = inject(NativeBridgeService);

  /** User toggle (About → Desktop App). Default on. */
  readonly enabled = signal(this.readEnabled());
  /** True while a remux is running (About + recorder status). */
  readonly running = signal(false);
  /** Last outcome for the About page: null = none yet. */
  readonly lastResult = signal<'ok' | 'skipped' | 'failed' | null>(null);

  private ffmpegAvailable: boolean | null = null;

  private readEnabled(): boolean {
    try {
      const raw = localStorage.getItem(RecordingPostprocessService.ENABLED_KEY);
      return raw === null ? true : raw === '1';
    } catch {
      return true;
    }
  }

  setEnabled(on: boolean): void {
    this.enabled.set(on);
    try {
      localStorage.setItem(RecordingPostprocessService.ENABLED_KEY, on ? '1' : '0');
    } catch { /* persistence is best-effort */ }
  }

  /** True when a remux would actually run here (desktop + ffmpeg present). */
  async canRun(): Promise<boolean> {
    if (!this.bridge.isNative || !isDesktopShell()) {
      return false;
    }
    if (this.ffmpegAvailable === null) {
      const status = await this.bridge.ffmpegStatus();
      this.ffmpegAvailable = !!status.ffmpeg;
    }
    return this.ffmpegAvailable;
  }

  /**
   * Remux a finished recording with faststart. Never throws; resolves with
   * the final file size (null when skipped or when the original was kept).
   */
  async faststartRemux(filePath: string): Promise<number | null> {
    if (!this.enabled()) {
      this.lastResult.set('skipped');
      return null;
    }
    if (!(await this.canRun())) {
      this.lastResult.set('skipped');
      return null;
    }
    if (!filePath.toLowerCase().endsWith('.mp4')) {
      this.lastResult.set('skipped');
      return null;
    }

    this.running.set(true);
    const tmp = filePath.slice(0, -'.mp4'.length) + RecordingPostprocessService.TMP_SUFFIX;
    try {
      const fsMod = await import('@tauri-apps/plugin-fs');
      const out = await this.bridge.runFfmpeg([
        '-y',
        '-i', filePath,
        '-c', 'copy',
        '-movflags', '+faststart',
        tmp,
      ]);
      if (!out || out.code !== 0) {
        // Keep the original; drop any partial temp file.
        await fsMod.remove(tmp).catch(() => undefined);
        console.warn(
          '[recording-postprocess] ffmpeg remux failed (code', out?.code, '):',
          (out?.stderr ?? '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 400),
        );
        this.lastResult.set('failed');
        return null;
      }
      const stat = await fsMod.stat(tmp);
      const sizeBytes = Number(stat?.size ?? 0);
      await fsMod.remove(filePath).catch(() => undefined);
      await fsMod.rename(tmp, filePath);
      this.lastResult.set('ok');
      return sizeBytes > 0 ? sizeBytes : null;
    } catch (err) {
      console.warn('[recording-postprocess] remux threw:', err);
      this.lastResult.set('failed');
      return null;
    } finally {
      this.running.set(false);
    }
  }
}
