import { Injectable, signal } from '@angular/core';

import { parseRecordingFileName } from './recording-filename.util';

/**
 * Lists and plays IPTV recordings captured in-browser by
 * WebcodecsHlsRecordingService (OPFS directory `iptv-recordings/`).
 *
 * File names carry the metadata: new files are
 * `<Show>_<Channel>_YYYYMMDD_HHMM.mp4` (see recording-filename.util.ts);
 * legacy files are `iptv-<timestamp>.mp4` — both are parsed here.
 * Duration/size come from the file itself; no separate index needed.
 */
@Injectable({ providedIn: 'root' })
export class LocalIptvRecordingsService {
  private static readonly DIR = 'iptv-recordings';

  readonly supported = !!navigator.storage?.getDirectory;
  readonly recordings = signal<LocalIptvRecording[]>([]);
  readonly loading = signal(false);
  /** Set when playback is requested from outside the recordings page (bell). */
  readonly playRequest = signal<IptvPlayRequest | null>(null);

  /** Ask the recordings UI to play a file (navigates there first). */
  requestPlay(fileName: string): void {
    this.playRequest.set({ fileName, token: Date.now() });
  }

  async refresh(): Promise<void> {
    if (!this.supported) { return; }
    this.loading.set(true);
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(LocalIptvRecordingsService.DIR, { create: true });
      const items: LocalIptvRecording[] = [];
      for await (const [name, handle] of (dir as any).entries()) {
        if (handle.kind !== 'file' || !name.endsWith('.mp4')) { continue; }
        const file: File = await handle.getFile();
        const parsed = parseRecordingFileName(name, new Date(file.lastModified));
        const fallbackTs = Number(/iptv-(\d+)\.mp4/.exec(name)?.[1] ?? 0);
        const createdAt = parsed.descriptive || fallbackTs === 0
          ? parsed.date
          : new Date(fallbackTs);
        items.push({
          name,
          createdAt: isNaN(createdAt.getTime()) || createdAt.getTime() <= 0
            ? new Date(file.lastModified)
            : createdAt,
          showTitle: parsed.show || undefined,
          channelName: parsed.channel || undefined,
          sizeBytes: file.size,
          durationSeconds: await this.probeDuration(file),
        });
      }
      items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      this.recordings.set(items);
    } catch {
      this.recordings.set([]);
    } finally {
      this.loading.set(false);
    }
  }

  /** Object URL for playback (caller revokes via revokeUrl). */
  async getPlaybackUrl(name: string): Promise<string | null> {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(LocalIptvRecordingsService.DIR);
      const handle = await dir.getFileHandle(name);
      return URL.createObjectURL(await handle.getFile());
    } catch {
      return null;
    }
  }

  revokeUrl(url: string): void {
    if (url.startsWith('blob:')) { URL.revokeObjectURL(url); }
  }

  /** Raw File handle (e.g. for downloads). Throws when missing. */
  async getFile(name: string): Promise<File> {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(LocalIptvRecordingsService.DIR);
    const handle = await dir.getFileHandle(name);
    return handle.getFile();
  }

  async delete(name: string): Promise<void> {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(LocalIptvRecordingsService.DIR);
      await dir.removeEntry(name);
      await this.refresh();
    } catch {
      // already gone
    }
  }

  /** Read moov-duration from the fMP4 file; falls back to 0 (unknown). */
  private async probeDuration(file: File): Promise<number> {
    try {
      const mod: any = await import('mp4box');
      // esbuild-based builder interop: dynamic imports of CJS packages expose
      // the module on `default` (webpack copied named props instead).
      const MP4Box: any = mod?.default ?? mod;
      return await new Promise<number>((resolve) => {
        const mp4File = MP4Box.createFile();
        const timeout = setTimeout(() => resolve(0), 2000);
        mp4File.onReady = (info: any) => {
          clearTimeout(timeout);
          const dur = (info?.duration ?? 0) / (info?.timescale || 1);
          resolve(Number.isFinite(dur) ? Math.round(dur) : 0);
        };
        mp4File.onError = () => { clearTimeout(timeout); resolve(0); };
        file.arrayBuffer().then((buf) => {
          (buf as any).fileStart = 0;
          try { mp4File.appendBuffer(buf as any); mp4File.flush(); } catch { resolve(0); }
        }).catch(() => { clearTimeout(timeout); resolve(0); });
      });
    } catch {
      return 0;
    }
  }
}

export type IptvPlayRequest = {
  /** OPFS file name to play. */
  fileName: string;
  /** Monotonic token so repeat requests for the same file re-trigger. */
  token: number;
};

export interface LocalIptvRecording {
  name: string;
  createdAt: Date;
  /** Show/program title parsed from the file name (descriptive names only). */
  showTitle?: string;
  /** Channel name parsed from the file name (descriptive names only). */
  channelName?: string;
  sizeBytes: number;
  durationSeconds: number;
}
