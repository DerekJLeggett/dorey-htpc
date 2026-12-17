import { Injectable, signal, untracked } from '@angular/core';

/** What a toast's action button does when activated. */
export type CaptureToastAction =
  | 'play-opfs'
  | 'open-library'
  | 'open-iptv'
  | 'open-radio'
  | 'install-update';

/** One ephemeral capture toast (bottom-right stack). */
export interface CaptureToast {
  id: number;
  tone: 'success' | 'error';
  title: string;
  detail: string;
  /**
   * Optional primary action. Completed recordings get "Play" (browser OPFS
   * via the __playLocalRecording hook) or "Open library" (native captures,
   * whose files live on disk and open the Recordings page).
   */
  action?: { kind: CaptureToastAction; label: string; fileName?: string };
  /** Toasts sharing a groupKey update in place instead of stacking. */
  groupKey?: string;
}

/** Success toasts auto-dismiss; failures stay until the user closes them. */
const SUCCESS_TTL_MS = 6000;
/** Max simultaneous toasts (oldest dropped). */
const MAX_VISIBLE = 3;

/**
 * App-wide capture toast stack — the single in-app surface for "recording
 * started / saved / failed" events from every capture engine (native media
 * sessions, the Rust DVR scheduler, and the browser WebCodecs engine).
 * Components render it via CaptureToastsComponent; services push via push().
 */
@Injectable({ providedIn: 'root' })
export class CaptureToastService {
  private nextId = 0;
  private hideTimers = new Map<number, ReturnType<typeof setTimeout>>();

  readonly toasts = signal<CaptureToast[]>([]);

  /** Last activated action (consumed by the app shell's router wiring). */
  readonly lastAction = signal<{ kind: CaptureToastAction; fileName?: string; at: number } | null>(null);

  push(toast: Omit<CaptureToast, 'id'>): void {
    const id = ++this.nextId;
    this.toasts.update((list) => [...list, { ...toast, id }].slice(-MAX_VISIBLE));
    if (toast.tone === 'success') {
      const timer = setTimeout(() => this.dismiss(id), SUCCESS_TTL_MS);
      this.hideTimers.set(id, timer);
    }
  }

  /**
   * Push, or update-in-place when an open toast carries the same group key.
   * Repeated events for one channel (started → saved, or a failed channel
   * retrying) collapse into a single toast instead of stacking duplicates:
   * the existing toast's text/action are replaced, its tone may flip, and a
   * success keeps (or restarts) its auto-dismiss timer. Returns the id.
   */
  pushGrouped(groupKey: string, toast: Omit<CaptureToast, 'id'>): number {
    // untracked: callers push from inside reactive effects (the
    // media://finished toast effect in capture-recording-events.service
    // runs during Angular's synchronize pass). Reading `this.toasts()` here
    // made the effect DEPEND on the signal it WRITES — every write re-dirtied
    // the effect mid-CD and detectChangesInViewWhileDirty looped forever,
    // wedging the whole main thread (found by CDP stack dump, 2026-10).
    const existing = untracked(() => this.toasts().find((t) => t.groupKey === groupKey));
    if (!existing) {
      this.toasts.update((list) =>
        [...list, { ...toast, id: ++this.nextId, groupKey }].slice(-MAX_VISIBLE),
      );
    } else {
      this.toasts.update((list) =>
        list.map((t) => (t.id === existing.id ? { ...t, ...toast, id: t.id, groupKey } : t)),
      );
    }
    const id = existing?.id ?? this.nextId;
    const prevTimer = this.hideTimers.get(id);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.hideTimers.delete(id);
    }
    if (toast.tone === 'success') {
      this.hideTimers.set(id, setTimeout(() => this.dismiss(id), SUCCESS_TTL_MS));
    }
    return id;
  }

  /** Activate a toast's action: dismisses the toast and records the intent. */
  activate(id: number): void {
    const toast = this.toasts().find((t) => t.id === id);
    const action = toast?.action;
    this.dismiss(id);
    if (action) {
      this.lastAction.set({ kind: action.kind, fileName: action.fileName, at: Date.now() });
    }
  }

  dismiss(id: number): void {
    const timer = this.hideTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.hideTimers.delete(id);
    }
    this.toasts.update((list) => list.filter((t) => t.id !== id));
  }
}
