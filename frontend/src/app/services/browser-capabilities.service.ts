import { Injectable, signal } from '@angular/core';

/**
 * A single source of truth for "can this browser do this locally?"
 *
 * Feature-detection is synchronous and static for the lifetime of the page.
 * UI and services consult this service instead of hand-rolling their own
 * checks. There are exactly two end-user modes — browser PWA (everything
 * local, capability-gated) and the Tauri shell (media handled natively) — so
 * no remote backend is probed here anymore: the old thedoreyclient
 * reachability check was retired along with the 'server' recording engine.
 */
@Injectable({ providedIn: 'root' })
export class BrowserCapabilitiesService {
  // ---- synchronous platform feature detection ---------------------------
  readonly mediaRecorderSupported = typeof MediaRecorder !== 'undefined';
  readonly opfsSupported = !!navigator.storage?.getDirectory;
  readonly indexedDbSupported = !!window.indexedDB;
  readonly webCodecsSupported =
    typeof (window as any).VideoDecoder === 'function' &&
    typeof (window as any).AudioEncoder === 'function';

  /** Phase 1: in-browser radio recording (MediaRecorder + OPFS). */
  readonly radioRecording = this.mediaRecorderSupported && this.opfsSupported;
  /** Phase 2: offline podcast cache + playback positions (OPFS + IndexedDB). */
  readonly podcastCaching = this.opfsSupported && this.indexedDbSupported;
  /** Phase 3: IPTV recording via WebCodecs + OPFS. */
  readonly iptvRecording = this.webCodecsSupported && this.opfsSupported;

  // ---- storage status -----------------------------------------------------
  readonly persisted = signal(false);
  readonly storageUsage = signal<{ usageBytes: number; quotaBytes: number } | null>(null);

  constructor() {
    void this.refreshStorageStatus();
    console.info(
      '[capabilities]',
      {
        mediaRecorder: this.mediaRecorderSupported,
        opfs: this.opfsSupported,
        indexedDb: this.indexedDbSupported,
        webCodecs: this.webCodecsSupported,
        radioRecording: this.radioRecording,
        podcastCaching: this.podcastCaching,
        iptvRecording: this.iptvRecording,
      },
    );
  }

  /**
   * Strategy helper: should this capability use the browser-local
   * implementation? True when the platform supports it.
   */
  preferLocal(capability: 'radioRecording' | 'podcastCaching' | 'iptvRecording'): boolean {
    return this[capability] === true;
  }

  /** Re-read storage persistence + usage (after a persist() request). */
  async refreshStorageStatus(persistedOverride?: boolean): Promise<void> {
    try {
      if (typeof persistedOverride === 'boolean') {
        this.persisted.set(persistedOverride);
      } else if (navigator.storage?.persisted) {
        this.persisted.set(await navigator.storage.persisted());
      }
      const est = await navigator.storage?.estimate?.();
      if (est) {
        this.storageUsage.set({ usageBytes: est.usage ?? 0, quotaBytes: est.quota ?? 0 });
      }
    } catch {
      // storage API unavailable
    }
  }

  usageText(): string {
    const usage = this.storageUsage();
    if (!usage || usage.quotaBytes <= 0) { return 'usage unknown'; }
    const mb = usage.usageBytes / 1024 / 1024;
    const gbQuota = usage.quotaBytes / 1024 / 1024 / 1024;
    const fmt = (v: number) => (v >= 1024 ? (v / 1024).toFixed(1) + ' GB' : Math.round(v) + ' MB');
    return `${fmt(mb)} of ${fmt(gbQuota)} available`;
  }
}
