import { Injectable, inject, signal } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';

/**
 * Local recording index, backed by SQLite in the packaged desktop app via
 * tauri-plugin-sql (`sqlite:thedorey.db` under the OS app-data dir).
 *
 * In plain browsers (and on platforms without the plugin) everything degrades
 * gracefully: `available` is false and every call is a no-op, so callers can
 * fire-and-forget `indexRecording` without branching.
 *
 * Schema (created lazily on first open):
 *   recordings(
 *     id INTEGER PRIMARY KEY AUTOINCREMENT,
 *     file_path TEXT UNIQUE NOT NULL,   -- absolute path or OPFS-relative name
 *     kind TEXT NOT NULL,               -- 'iptv' | 'radio' | 'podcast'
 *     title TEXT, channel TEXT,
 *     started_at TEXT NOT NULL,         -- ISO 8601
 *     duration_seconds INTEGER,
 *     size_bytes INTEGER,
 *     container TEXT                    -- 'mp4' | 'webm' | 'ts' | ...
 *   )
 */
@Injectable({ providedIn: 'root' })
export class RecordingIndexService {
  private static readonly DB_PATH = 'sqlite:thedorey.db';

  private bridge = inject(NativeBridgeService);
  private dbPromise: Promise<SqlDatabase | null> | null = null;

  /** True once the plugin confirmed a working SQLite connection. */
  readonly available = signal(false);
  private initializing = false;

  /** Lazily open (and migrate) the database. Null when unavailable. */
  private async db(): Promise<SqlDatabase | null> {
    // Native shell AND LAN clients: the shim bridges plugin-sql over the
    // gateway, so a LAN browser reads the HOST's recording index — the old
    // isDesktopShell() gate made "TV Recordings" show only browser OPFS
    // files on LAN clients. Plain browsers still degrade to no-op.
    if (!this.bridge.isNative) {
      return null;
    }
    if (!this.dbPromise) {
      this.initializing = true;
      this.dbPromise = (async () => {
        try {
          const mod = await import('@tauri-apps/plugin-sql');
          // Schema (incl. the CREATE TABLE) is applied Rust-side as migration
          // v1 (see src-tauri/src/lib.rs); load() runs the pending migrations.
          // The plugin resolves a relative path under app_config_dir, but the
          // Rust store (reconcile, DVR, captures) writes to app_data_dir — an
          // absolute path puts both on the same file. Falls back to the
          // relative path if the data dir can't be resolved.
          let dbPath = RecordingIndexService.DB_PATH;
          try {
            const pathMod = await import('@tauri-apps/api/path');
            const base = await pathMod.appDataDir();
            if (base) {
              dbPath = `sqlite:${base.replace(/[\\/]+$/, '')}/thedorey.db`;
            }
          } catch {
            // keep relative path
          }
          const db = await mod.default.load(dbPath);
          this.available.set(true);
          return db as SqlDatabase;
        } catch (err) {
          console.warn('[recording-index] sqlite unavailable:', err);
          this.available.set(false);
          return null;
        } finally {
          this.initializing = false;
        }
      })();
    }
    return this.dbPromise;
  }

  /** Diagnostic flag for the About page while the first open is in flight. */
  get isInitializing(): boolean {
    return this.initializing;
  }

  /**
   * Open the database now (lazily) and report whether SQLite actually works.
   * Used by the About page so the library status reflects a real open rather
   * than staying "unavailable" until the first recording is indexed.
   */
  async probe(): Promise<boolean> {
    const db = await this.db();
    return db !== null && this.available();
  }

  /**
   * Record a finished recording. Fire-and-forget: failures only log — the
   * recording itself is already on disk and must never be surfaced as an
   * error because indexing hiccupped.
   */
  async indexRecording(entry: RecordingIndexEntry): Promise<void> {
    const db = await this.db();
    if (!db) {
      return;
    }
    try {
      await db.execute(
        `INSERT INTO recordings
           (file_path, kind, title, channel, started_at, duration_seconds, size_bytes, container)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT(file_path) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           channel = excluded.channel,
           started_at = excluded.started_at,
           duration_seconds = excluded.duration_seconds,
           size_bytes = excluded.size_bytes,
           container = excluded.container`,
        [
          entry.filePath,
          entry.kind,
          entry.title ?? null,
          entry.channel ?? null,
          entry.startedAt,
          entry.durationSeconds ?? null,
          entry.sizeBytes ?? null,
          entry.container ?? null,
        ],
      );
    } catch (err) {
      console.warn('[recording-index] failed to index', entry.filePath, err);
    }
  }

  /** Most recent recordings first, bounded. Empty when unavailable. */
  async listRecent(limit = 100): Promise<RecordingIndexEntry[]> {
    const db = await this.db();
    if (!db) {
      return [];
    }
    try {
      const rows = await db.select<RecordingRow[]>(
        `SELECT file_path, kind, title, channel, started_at,
                duration_seconds, size_bytes, container, status, error
         FROM recordings
         ORDER BY started_at DESC
         LIMIT $1`,
        [limit],
      );
      return rows.map((r) => ({
        filePath: r.file_path,
        kind: r.kind as RecordingKind,
        title: r.title ?? undefined,
        channel: r.channel ?? undefined,
        startedAt: r.started_at,
        durationSeconds: r.duration_seconds ?? undefined,
        sizeBytes: r.size_bytes ?? undefined,
        container: r.container ?? undefined,
        status: r.status ?? undefined,
        error: r.error ?? undefined,
      }));
    } catch (err) {
      console.warn('[recording-index] list failed:', err);
      return [];
    }
  }

  /**
   * Patch just the size of an indexed recording (e.g. after an ffmpeg remux
   * rewrote the file). Unlike re-running indexRecording, this never touches
   * the other columns — the UPSERT there would null out title/channel.
   */
  async updateSize(filePath: string, sizeBytes: number): Promise<void> {
    const db = await this.db();
    if (!db) {
      return;
    }
    try {
      await db.execute('UPDATE recordings SET size_bytes = $1 WHERE file_path = $2', [
        sizeBytes,
        filePath,
      ]);
    } catch (err) {
      console.warn('[recording-index] updateSize failed:', filePath, err);
    }
  }

  /** Remove an entry (does not delete the file). */
  async forget(filePath: string): Promise<void> {
    const db = await this.db();
    if (!db) {
      return;
    }
    try {
      await db.execute('DELETE FROM recordings WHERE file_path = $1', [filePath]);
    } catch (err) {
      console.warn('[recording-index] forget failed:', err);
    }
  }
}

export type RecordingKind = 'iptv' | 'radio' | 'podcast';

export interface RecordingIndexEntry {
  /** Absolute path (native) or OPFS-relative file name (browser). */
  filePath: string;
  kind: RecordingKind;
  title?: string;
  channel?: string;
  /** ISO 8601. */
  startedAt: string;
  durationSeconds?: number;
  sizeBytes?: number;
  container?: string;
  /**
   * Capture verdict from the shell: 'completed' | 'failed' |
   * 'interrupted'. Undefined on rows written before the shell tracked it.
   */
  status?: string;
  /** Why a capture was marked failed/interrupted (short, human-readable). */
  error?: string;
}

interface RecordingRow {
  file_path: string;
  kind: string;
  title: string | null;
  channel: string | null;
  started_at: string;
  duration_seconds: number | null;
  size_bytes: number | null;
  container: string | null;
  status: string | null;
  error: string | null;
}

/** Structural type so tests can stub the plugin module without Angular. */
interface SqlDatabase {
  execute(query: string, bindValues?: unknown[]): Promise<{ rowsAffected: number; lastInsertId?: number }>;
  select<T>(query: string, bindValues?: unknown[]): Promise<T>;
}
