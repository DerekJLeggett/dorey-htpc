import { Injectable, signal, inject } from '@angular/core';

import { BrowserCapabilitiesService } from './browser-capabilities.service';
import { StoragePersistService } from './storage-persist.service';
import { LocalMediaDbService, LOCAL_MEDIA_STORES } from './local-media-db';
import { buildRecordingFileName } from './recording-filename.util';

/**
 * Local radio recording via browser APIs — Phase 1 of the
 * ffmpeg.wasm/local-storage migration (see FFMPEG-WASM-MIGRATION-ASSESSMENT.md).
 *
 * Records whatever the <audio> element is playing using MediaRecorder
 * (audio/webm;codecs=opus), stores blobs in OPFS (Origin Private File System)
 * and indexes them in IndexedDB. No backend, no thedoreyclient, no ffmpeg.
 *
 * Enabled purely by platform capability (MediaRecorder + OPFS available);
 * there is no manual feature flag anymore.
 */
@Injectable({ providedIn: 'root' })
export class LocalRadioRecordingService {
  private static readonly STORE = LOCAL_MEDIA_STORES.radioRecordings;

  /** Live recorder state */
  readonly isRecording = signal(false);
  readonly recordingStationUuid = signal<string | null>(null);
  readonly elapsedSeconds = signal(0);
  readonly lastError = signal<string | null>(null);
  /** Instance-readable mirror of the static capability check (template-friendly). */
  readonly isSupported = LocalRadioRecordingService.isSupported;

  private capabilities = inject(BrowserCapabilitiesService);
  private persist = inject(StoragePersistService);
  private readonly db = inject(LocalMediaDbService);

  /** Real platform capability (Phase 0 probe) — no manual flag anymore. */
  readonly enabled = signal(this.capabilities.radioRecording);

  private mediaRecorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private writeStream: FileSystemWritableFileStream | null = null;
  private opfsFileHandle: FileSystemFileHandle | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;

  static get isSupported(): boolean {
    return typeof MediaRecorder !== 'undefined'
      && !!navigator.storage?.getDirectory;
  }

  /**
   * Start recording the given <audio> element (must be actively playing the
   * station). The station identity is stored alongside the recording.
   */
  async start(audioEl: HTMLAudioElement, station: { uuid: string; name: string; url: string }): Promise<void> {
    this.lastError.set(null);
    if (this.isRecording()) {
      throw new Error('Already recording');
    }
    if (!LocalRadioRecordingService.isSupported) {
      throw new Error('MediaRecorder/OPFS not supported in this browser');
    }

    try {
      // captureStream keeps the audio path native (no re-encode by us;
      // MediaRecorder encodes to Opus via the browser's own encoder).
      await this.ensureCorsCleanCapture(audioEl);
      const stream = (audioEl as any).captureStream
        ? (audioEl as any).captureStream()
        : (audioEl as any).mozCaptureStream?.();
      if (!stream || stream.getAudioTracks().length === 0) {
        throw new Error('Cannot capture audio from the player');
      }

      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : 'audio/mp4';
      this.mediaRecorder = new MediaRecorder(stream, { mimeType });
      this.chunks = [];

      // Stream directly to OPFS to avoid holding the whole recording in memory.
      // Best-effort: make origin storage persistent so recordings survive
      // disk pressure (no-op if already granted).
      void this.persist?.requestOnce();
      this.opfsFileHandle = await this.createOpfsFile(station.name);
      this.writeStream = await (this.opfsFileHandle as any).createWritable();

      this.mediaRecorder.ondataavailable = async (e: BlobEvent) => {
        if (e.data && this.writeStream) {
          try {
            await this.writeStream.write(await e.data.arrayBuffer());
          } catch {
            this.chunks.push(e.data); // fall back to in-memory until finalize
          }
        }
      };

      this.mediaRecorder.onstop = () => void this.finalize(station);

      this.mediaRecorder.start(5000); // flush a chunk every 5s
      this.startedAt = Date.now();
      this.elapsedSeconds.set(0);
      this.recordingStationUuid.set(station.uuid);
      this.isRecording.set(true);
      this.timer = setInterval(
        () => this.elapsedSeconds.set(Math.floor((Date.now() - this.startedAt) / 1000)),
        1000,
      );

      // Ask for persistent storage so recordings aren't silently evicted.
      try { await navigator.storage?.persist?.(); } catch { /* optional */ }
    } catch (err: any) {
      this.lastError.set(err?.message ?? 'Failed to start recording');
      this.cleanupResources();
      // If we switched the element into CORS mode but failed afterwards,
      // revert it so normal playback is untouched.
      try {
        if (audioEl.crossOrigin === 'anonymous') {
          const srcNow = audioEl.currentSrc || audioEl.src;
          audioEl.crossOrigin = null;
          if (srcNow) { audioEl.src = srcNow; audioEl.load(); void audioEl.play().catch(() => undefined); }
        }
      } catch { /* best effort */ }
      throw err;
    }
  }

  /**
   * Cross-origin media without CORS headers taints the <audio> element, and
   * captureStream() of a tainted element yields SILENT tracks (the recording
   * looks fine but contains no audio). Re-load the stream with
   * crossOrigin='anonymous' before capturing; stations that serve CORS (most,
   * incl. laut.fm) keep playing, and the element stays CORS-clean afterwards.
   * If the CORS reload fails to play within the guard, the attribute is
   * reverted and normal playback restored, then the error propagates.
   */
  private async ensureCorsCleanCapture(audioEl: HTMLAudioElement): Promise<void> {
    const src = audioEl.currentSrc || audioEl.src;
    if (!src || src.startsWith('blob:') || audioEl.crossOrigin === 'anonymous') {
      return;
    }
    audioEl.crossOrigin = 'anonymous';
    // NOTE: assigning src the same value is a no-op in Chrome — load() is what
    // actually re-runs the media load algorithm (now in CORS mode).
    audioEl.src = src;
    audioEl.load();
    void audioEl.play().catch(() => undefined);
    const outcome = await new Promise<'ok' | 'fail'>((resolve) => {
      // 'playing' (not 'canplay'): captureStream() only yields audio tracks
      // once the media pipeline is actually rendering, which is after the
      // playing event, not the earlier canplay.
      const onOk = () => { cleanup(); resolve('ok'); };
      const onErr = () => { cleanup(); resolve('fail'); };
      const cleanup = () => {
        audioEl.removeEventListener('playing', onOk);
        audioEl.removeEventListener('error', onErr);
        clearTimeout(guard);
      };
      const guard = setTimeout(() => { cleanup(); resolve('fail'); }, 10000);
      audioEl.addEventListener('playing', onOk, { once: true });
      audioEl.addEventListener('error', onErr, { once: true });
    });
    if (outcome === 'ok') {
      // Small settle so the capture tracks are populated before captureStream().
      await new Promise((r) => setTimeout(r, 500));
    }
    if (outcome === 'fail') {
      // Station does not serve CORS headers: revert so playback keeps working.
      audioEl.crossOrigin = null;
      audioEl.src = src;
      audioEl.play().catch(() => undefined);
      throw new Error('Station stream is not CORS-readable; recording would be silent');
    }
  }

  async stop(): Promise<void> {
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop(); // onstop -> finalize()
    }
    this.isRecording.set(false);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async finalize(station: { uuid: string; name: string; url: string }): Promise<void> {
    try {
      await this.writeStream?.close();
    } catch { /* already closed */ }

    const durationSeconds = Math.floor((Date.now() - this.startedAt) / 1000);
    const size = await this.getFileSize(this.opfsFileHandle);
    await this.indexEntry({
      id: `${station.uuid}-${this.startedAt}`,
      stationUuid: station.uuid,
      stationName: station.name,
      streamUrl: station.url,
      fileName: this.opfsFileHandle?.name ?? '',
      mimeType: this.mediaRecorder?.mimeType ?? 'audio/webm',
      durationSeconds,
      sizeBytes: size,
      createdAt: new Date().toISOString(),
    });

    this.cleanupResources();
  }

  private cleanupResources(): void {
    this.mediaRecorder?.stream.getTracks().forEach((t) => t.stop());
    this.mediaRecorder = null;
    this.writeStream = null;
    this.chunks = [];
  }

  // ---------- OPFS ----------

  private async opfsDir(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle('radio-recordings', { create: true });
  }

  /** Descriptive name: `<Station>_YYYYMMDD_HHMM.webm` (legacy: radio-<uuid>-<ts>). */
  private async createOpfsFile(stationName: string): Promise<FileSystemFileHandle> {
    const dir = await this.opfsDir();
    const fileName = buildRecordingFileName({ show: stationName }, 'webm');
    return dir.getFileHandle(fileName, { create: true });
  }

  private async getFileSize(handle: FileSystemFileHandle | null): Promise<number> {
    if (!handle) { return 0; }
    try {
      const file = await handle.getFile();
      return file.size;
    } catch {
      return 0;
    }
  }

  // ---------- IndexedDB index ----------

  private async openDb(): Promise<IDBDatabase> {
    const db = await this.db.open();
    if (!db || !this.db.hasStore(db, LocalRadioRecordingService.STORE)) {
      db?.close();
      throw new Error('Local radio recording storage is unavailable in this browser');
    }
    return db;
  }

  private async indexEntry(entry: RadioRecordingMeta): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LocalRadioRecordingService.STORE, 'readwrite');
      tx.objectStore(LocalRadioRecordingService.STORE).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  /** List all locally recorded radio segments, newest first. */
  async list(): Promise<RadioRecordingMeta[]> {
    const db = await this.openDb();
    const items = await new Promise<RadioRecordingMeta[]>((resolve, reject) => {
      const tx = db.transaction(LocalRadioRecordingService.STORE, 'readonly');
      const req = tx.objectStore(LocalRadioRecordingService.STORE).getAll();
      req.onsuccess = () => resolve(req.result as RadioRecordingMeta[]);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Delete a recording: OPFS file + index row. */
  async delete(id: string): Promise<void> {
    const meta = (await this.list()).find((r) => r.id === id);
    if (meta) {
      try {
        const dir = await this.opfsDir();
        await dir.removeEntry(meta.fileName);
      } catch { /* file may already be gone */ }
    }
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LocalRadioRecordingService.STORE, 'readwrite');
      tx.objectStore(LocalRadioRecordingService.STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  /** Get a playable object URL for a recording (caller must revoke). */
  async getPlaybackUrl(id: string): Promise<string | null> {
    const meta = (await this.list()).find((r) => r.id === id);
    if (!meta) { return null; }
    try {
      const dir = await this.opfsDir();
      const handle = await dir.getFileHandle(meta.fileName);
      const file = await handle.getFile();
      return URL.createObjectURL(file);
    } catch {
      return null;
    }
  }

  /** Human-friendly storage usage for settings UIs. */
  async storageEstimate(): Promise<{ usageBytes: number; quotaBytes: number }> {
    const est = await navigator.storage?.estimate?.();
    return { usageBytes: est?.usage ?? 0, quotaBytes: est?.quota ?? 0 };
  }
}

export interface RadioRecordingMeta {
  id: string;
  stationUuid: string;
  stationName: string;
  streamUrl: string;
  fileName: string;
  mimeType: string;
  durationSeconds: number;
  sizeBytes: number;
  createdAt: string;
}
