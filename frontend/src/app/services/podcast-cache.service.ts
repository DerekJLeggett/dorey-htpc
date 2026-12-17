import { Injectable, signal, inject } from '@angular/core';

import { BrowserCapabilitiesService } from './browser-capabilities.service';
import { StoragePersistService } from './storage-persist.service';
import { NativeBridgeService } from './native-bridge.service';
import { LocalMediaDbService, LOCAL_MEDIA_STORES } from './local-media-db';

/**
 * Phase 2 of the browser-media migration (see
 * FFMPEG-WASM-MIGRATION-ASSESSMENT.md): offline podcast caching.
 *
 * - Downloads episode audio into the native filesystem when packaged
 *   (real files under the OS app-data dir via the Tauri shell) or into
 *   OPFS in plain browsers (bounded LRU by total bytes).
 * - Keeps playback positions + cached-episode index in IndexedDB.
 * - The service worker's Cache Storage keeps remaining for app shell needs.
 *
 * Enabled purely by platform capability (OPFS + IndexedDB available in
 * browsers, native filesystem in the packaged apps); no manual feature flag.
 */
@Injectable({ providedIn: 'root' })
export class PodcastCacheService {
  private static readonly STORE_EPISODES = LOCAL_MEDIA_STORES.podcastEpisodes;
  private static readonly STORE_POSITIONS = LOCAL_MEDIA_STORES.podcastPositions;
  private static readonly OPFS_DIR = 'podcast-episodes';
  /** Subdirectory of the native app-data dir holding episode audio. */
  private static readonly NATIVE_DIR = 'podcast-episodes';

  /** Default budget: 2 GB of cached episodes (LRU-evicted). */
  private static readonly MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;

  private capabilities = inject(BrowserCapabilitiesService);
  private persist = inject(StoragePersistService);
  private readonly db = inject(LocalMediaDbService);
  private bridge = inject(NativeBridgeService);
  /** Capability-driven: OPFS in browsers, the native filesystem in the
   *  packaged apps (real files under the OS app-data dir). */
  readonly enabled = signal(this.capabilities.podcastCaching || this.bridge.isNative);
  readonly cacheProgress = signal<{ id: string; percent: number } | null>(null);

  static get isSupported(): boolean {
    return !!navigator.storage?.getDirectory;
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  /** True when the episode audio is already on-device. */
  async isCached(episodeId: string): Promise<boolean> {
    const meta = await this.getEpisodeMeta(episodeId);
    if (!meta) { return false; }
    if (this.bridge.isNative) {
      return this.bridge.fileExists(`${PodcastCacheService.NATIVE_DIR}/${meta.fileName}`);
    }
    const handle = await this.getFileHandle(meta.fileName);
    if (!handle) { return false; }
    return (await this.getFileSize(handle)) > 0;
  }

  /**
   * Download the episode audio, streaming it into OPFS while reporting
   * progress. Media is fetched directly from the episode's own origin —
   * browsers get permissive CORS from podcast CDNs; the desktop shell goes
   * through the Rust http plugin (CORS-free).
   */
  async cacheEpisode(episode: CachedEpisodeInput): Promise<void> {
    if (!PodcastCacheService.isSupported) {
      throw new Error('OPFS not supported in this browser');
    }

    const target = episode.enclosureUrl ?? episode.id;
    // bridge.fetch routes through the Tauri http plugin in the native shell
    // (CORS-free) and window.fetch in browsers.
    const resp = await this.bridge.fetch(target);
    if (!resp.ok || !resp.body) {
      throw new Error(`Download failed (${resp.status})`);
    }

    const total = Number(resp.headers.get('content-length') ?? 0);
    const fileName = `ep-${this.safeId(episode.id)}.mp3`;
    let received = 0;

    if (this.bridge.isNative && resp.body) {
      // Native shell: stream straight to the real filesystem.
      const relPath = `${PodcastCacheService.NATIVE_DIR}/${fileName}`;
      try {
        received = await this.bridge.writeFileStream(relPath, resp.body, (bytes) => {
          if (total > 0) {
            this.cacheProgress.set({ id: episode.id, percent: Math.round((bytes / total) * 100) });
          }
        });
      } catch (err) {
        await this.bridge.removeFile(relPath);
        throw err;
      } finally {
        this.cacheProgress.set(null);
      }
    } else {
      // Browser: OPFS with bounded LRU budget.
      void this.persist.requestOnce();
      const dir = await this.opfsDir();
      const handle = await dir.getFileHandle(fileName, { create: true });
      const writable = await handle.createWritable();

      const reader = resp.body!.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) { break; }
          await writable.write(value);
          received += value.byteLength;
          if (total > 0) {
            this.cacheProgress.set({ id: episode.id, percent: Math.round((received / total) * 100) });
          }
        }
        await writable.close();
      } catch (err) {
        // Never leave a half-written cache entry behind
        await writable.abort?.().catch(() => undefined);
        await dir.removeEntry(fileName).catch(() => undefined);
        throw err;
      } finally {
        this.cacheProgress.set(null);
      }
    }

    await this.putEpisodeMeta({
      id: episode.id,
      podcastTitle: episode.podcastTitle,
      episodeTitle: episode.episodeTitle,
      enclosureUrl: episode.enclosureUrl ?? '',
      fileName,
      sizeBytes: received,
      cachedAt: new Date().toISOString(),
      lastPlayedAt: null,
      playbackPositionSeconds: 0,
      durationSeconds: episode.durationSeconds ?? null,
    });

    await this.enforceBudget();
  }

  /** Remove an episode from the on-device cache. */
  async uncacheEpisode(episodeId: string): Promise<void> {
    const meta = await this.getEpisodeMeta(episodeId);
    if (meta) {
      if (this.bridge.isNative) {
        await this.bridge.removeFile(`${PodcastCacheService.NATIVE_DIR}/${meta.fileName}`);
      } else {
        const dir = await this.opfsDir();
        await dir.removeEntry(meta.fileName).catch(() => undefined);
      }
      const db = await this.openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PodcastCacheService.STORE_EPISODES, 'readwrite');
        tx.objectStore(PodcastCacheService.STORE_EPISODES).delete(episodeId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }
  }

  /**
   * Resolve a playable URL: prefers the on-device copy, falls back to the
   * network stream URL (caller plays it directly from the episode's origin).
   */
  async resolvePlaybackUrl(episodeId: string, networkFallbackUrl: string): Promise<string> {
    const meta = await this.getEpisodeMeta(episodeId);
    if (meta) {
      if (this.bridge.isNative) {
        const url = await this.bridge.fileUrl(`${PodcastCacheService.NATIVE_DIR}/${meta.fileName}`);
        if (url) { return url; }
      } else {
        const handle = await this.getFileHandle(meta.fileName);
        if (handle) {
          const file = await handle.getFile();
          if (file.size > 0) {
            return URL.createObjectURL(file);
          }
        }
      }
    }
    return networkFallbackUrl;
  }

  /** True when the given URL is an OPFS blob (so the player shouldn't re-seek remotely). */
  isLocalBlobUrl(url: string): boolean {
    return url.startsWith('blob:');
  }

  // ---- playback positions -------------------------------------------------

  async savePosition(episodeId: string, positionSeconds: number, durationSeconds?: number): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PodcastCacheService.STORE_POSITIONS, 'readwrite');
      tx.objectStore(PodcastCacheService.STORE_POSITIONS).put({
        id: episodeId,
        positionSeconds,
        durationSeconds: durationSeconds ?? null,
        updatedAt: new Date().toISOString(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  async getPosition(episodeId: string): Promise<{ positionSeconds: number; durationSeconds: number | null } | null> {
    const db = await this.openDb();
    const result = await new Promise<any>((resolve, reject) => {
      const tx = db.transaction(PodcastCacheService.STORE_POSITIONS, 'readonly');
      const req = tx.objectStore(PodcastCacheService.STORE_POSITIONS).get(episodeId);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result
      ? { positionSeconds: result.positionSeconds ?? 0, durationSeconds: result.durationSeconds ?? null }
      : null;
  }

  /** List cached episodes, most-recently-cached first. */
  async listCached(): Promise<CachedEpisodeMeta[]> {
    const db = await this.openDb();
    const items = await new Promise<CachedEpisodeMeta[]>((resolve, reject) => {
      const tx = db.transaction(PodcastCacheService.STORE_EPISODES, 'readonly');
      const req = tx.objectStore(PodcastCacheService.STORE_EPISODES).getAll();
      req.onsuccess = () => resolve(req.result as CachedEpisodeMeta[]);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return items.sort((a, b) => b.cachedAt.localeCompare(a.cachedAt));
  }

  async storageEstimate(): Promise<{ usageBytes: number; quotaBytes: number }> {
    const est = await navigator.storage?.estimate?.();
    return { usageBytes: est?.usage ?? 0, quotaBytes: est?.quota ?? 0 };
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /** LRU eviction (browser OPFS only — native files are real user storage,
   *  managed by the user, not subject to an app quota). */
  private async enforceBudget(): Promise<void> {
    if (this.bridge.isNative) { return; }
    const items = await this.listCached();
    let total = items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
    if (total <= PodcastCacheService.MAX_CACHE_BYTES) { return; }

    const dir = await this.opfsDir();
    const db = await this.openDb();
    for (const item of items) { // sorted newest-first; evict from the tail
      if (total <= PodcastCacheService.MAX_CACHE_BYTES) { break; }
      await dir.removeEntry(item.fileName).catch(() => undefined);
      await new Promise<void>((resolve) => {
        const tx = db.transaction(PodcastCacheService.STORE_EPISODES, 'readwrite');
        tx.objectStore(PodcastCacheService.STORE_EPISODES).delete(item.id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      total -= item.sizeBytes ?? 0;
    }
    db.close();
  }

  private async opfsDir(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(PodcastCacheService.OPFS_DIR, { create: true });
  }

  private async getFileHandle(fileName: string): Promise<FileSystemFileHandle | null> {
    try {
      return await (await this.opfsDir()).getFileHandle(fileName);
    } catch {
      return null;
    }
  }

  private async getFileSize(handle: FileSystemFileHandle | null): Promise<number> {
    if (!handle) { return 0; }
    try { return (await handle.getFile()).size; } catch { return 0; }
  }

  private safeId(id: string): string {
    return id.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);
  }

  private async openDb(): Promise<IDBDatabase> {
    const db = await this.db.open();
    if (!db || !this.db.hasStore(db, PodcastCacheService.STORE_EPISODES)) {
      db?.close();
      throw new Error('Local podcast cache storage is unavailable in this browser');
    }
    return db;
  }

  private async getEpisodeMeta(episodeId: string): Promise<CachedEpisodeMeta | null> {
    const db = await this.openDb();
    const meta = await new Promise<CachedEpisodeMeta | null>((resolve, reject) => {
      const tx = db.transaction(PodcastCacheService.STORE_EPISODES, 'readonly');
      const req = tx.objectStore(PodcastCacheService.STORE_EPISODES).get(episodeId);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return meta;
  }

  private async putEpisodeMeta(meta: CachedEpisodeMeta): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PodcastCacheService.STORE_EPISODES, 'readwrite');
      tx.objectStore(PodcastCacheService.STORE_EPISODES).put(meta);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }
}

export interface CachedEpisodeInput {
  id: string;
  podcastTitle: string;
  episodeTitle: string;
  /** Raw episode audio URL (service routes it through the podcast proxy). */
  enclosureUrl?: string;
  durationSeconds?: number | null;
}

export interface CachedEpisodeMeta {
  id: string;
  podcastTitle: string;
  episodeTitle: string;
  enclosureUrl: string;
  fileName: string;
  sizeBytes: number;
  cachedAt: string;
  lastPlayedAt: string | null;
  playbackPositionSeconds: number;
  durationSeconds: number | null;
}
