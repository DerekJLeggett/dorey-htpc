import { Injectable, effect, inject, signal } from '@angular/core';

import { IptvRecordingSchedulerService } from './iptv-recording-scheduler.service';
import { LocalIptvRecordingsService } from './local-iptv-recordings.service';
import { NativeBridgeService } from './native-bridge.service';
import { NativeMediaService } from './native-media.service';
import { RecordingIndexService } from './recording-index.service';
import {
  RetentionCandidate,
  RetentionPolicy,
  browserSpacePressure,
  excessForSeries,
  getKeepCount,
  isProtected,
  isWatched,
  loadPolicy,
  pickForSpace,
} from './recording-retention.util';

export interface RetentionEvent {
  tsMs: number;
  name: string;
  reason: 'series-limit' | 'low-disk';
}

interface Entry extends RetentionCandidate {
  name: string;
  native: boolean;
  filePath: string;
}

const HEADROOM_BYTES = 2 * 1024 ** 3;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/** TiVo-style cleanup: per-series episode limits, then oldest-first when disk runs low. */
@Injectable({ providedIn: 'root' })
export class DvrRetentionService {
  private readonly scheduler = inject(IptvRecordingSchedulerService);
  private readonly index = inject(RecordingIndexService);
  private readonly bridge = inject(NativeBridgeService);
  private readonly nativeMedia = inject(NativeMediaService);
  private readonly local = inject(LocalIptvRecordingsService);

  readonly events = signal<RetentionEvent[]>([]);
  private running = false;

  constructor() {
    let lastCompleted = -1;
    // A newly completed recording is the moment a series limit can be exceeded.
    effect(() => {
      const completed = this.scheduler.schedules().filter((s) => s.status === 'completed').length;
      if (completed !== lastCompleted) {
        lastCompleted = completed;
        void this.enforce();
      }
    });
    if (typeof window !== 'undefined') {
      setInterval(() => void this.enforce(), SWEEP_INTERVAL_MS);
    }
  }

  async enforce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let entries = await this.gather();
      const deleted = new Set<string>();

      const bySeries = new Map<string, Entry[]>();
      for (const e of entries) {
        if (e.seriesKey) bySeries.set(e.seriesKey, [...(bySeries.get(e.seriesKey) ?? []), e]);
      }
      for (const [key, list] of bySeries) {
        for (const e of excessForSeries(list, getKeepCount(key)) as Entry[]) {
          if (await this.remove(e, 'series-limit')) deleted.add(e.id);
        }
      }
      entries = entries.filter((e) => !deleted.has(e.id));

      const policy = loadPolicy();
      if (!policy.autoDeleteLowDisk) return;
      const needed = await this.lowDiskBytesNeeded(policy);
      if (needed === null || needed <= 0) return;
      for (const e of pickForSpace(entries, needed) as Entry[]) {
        await this.remove(e, 'low-disk');
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Bytes cleanup must free, or null when nothing needs freeing.
   *
   * Desktop: real disk free space against the policy's `minFreeGb` floor, plus
   * a headroom margin. Browser: the origin's storage QUOTA is the budget —
   * `quota - usage` can be read as free space, but a profile capped at a few
   * GiB can never satisfy a GB-scale disk floor, and measuring against it
   * deleted the whole library on every sweep (see browserSpacePressure).
   */
  private async lowDiskBytesNeeded(policy: RetentionPolicy): Promise<number | null> {
    if (this.bridge.isNative) {
      const free = await this.freeBytes();
      if (free === null) return null;
      const min = policy.minFreeGb * 1024 ** 3;
      return free >= min ? null : min + HEADROOM_BYTES - free;
    }
    const budget = await this.quotaUsage();
    return budget ? browserSpacePressure(budget.quota, budget.usage) : null;
  }

  /** Free disk space (desktop shell only). */
  private async freeBytes(): Promise<number | null> {
    const d = await this.nativeMedia.recordingsDiskSpace().catch(() => null);
    return d ? d.free_bytes : null;
  }

  /** The origin's storage budget (browser mode). */
  private async quotaUsage(): Promise<{ quota: number; usage: number } | null> {
    try {
      const est = await navigator.storage.estimate();
      return est.quota != null && est.usage != null ? { quota: est.quota, usage: est.usage } : null;
    } catch {
      return null;
    }
  }

  private async gather(): Promise<Entry[]> {
    const schedules = this.scheduler.schedules();
    const active = schedules.find((s) => s.status === 'recording');
    const activeFloor = active ? (active.startedAtMs ?? active.startTimeMs) - 120_000 : null;
    const byFile = new Map(schedules.filter((s) => s.fileName).map((s) => [s.fileName as string, s]));
    const out: Entry[] = [];

    if (this.bridge.isNative) {
      for (const e of await this.index.listRecent(2000)) {
        if (e.kind !== 'iptv') continue;
        const name = e.filePath.split(/[\\/]/).pop() ?? e.filePath;
        const startMs = new Date(e.startedAt).getTime() || 0;
        if (active?.fileName === name || (activeFloor !== null && startMs >= activeFloor)) continue;
        out.push(this.entry(e.filePath, name, startMs, e.sizeBytes ?? 0, true, byFile.get(name)?.seriesKey));
      }
    } else {
      await this.local.refresh();
      for (const r of this.local.recordings()) {
        if (active?.fileName === r.name) continue;
        out.push(this.entry(r.name, r.name, r.createdAt.getTime(), r.sizeBytes, false, byFile.get(r.name)?.seriesKey));
      }
    }
    return out;
  }

  private entry(
    id: string, name: string, startMs: number, sizeBytes: number, native: boolean, seriesKey?: string | null,
  ): Entry {
    return {
      id, name, startMs, sizeBytes, native, filePath: id,
      seriesKey: seriesKey ?? null,
      watched: isWatched(id),
      protected: isProtected(id),
    };
  }

  private async remove(e: Entry, reason: RetentionEvent['reason']): Promise<boolean> {
    try {
      if (e.native) {
        const fsMod = await import('@tauri-apps/plugin-fs');
        await fsMod.remove(e.filePath);
        await this.index.forget(e.filePath);
      } else {
        await this.local.delete(e.name);
      }
      this.events.update((cur) => [{ tsMs: Date.now(), name: e.name, reason }, ...cur].slice(0, 50));
      return true;
    } catch (err) {
      console.warn('[retention] delete failed:', e.name, err);
      return false;
    }
  }
}
