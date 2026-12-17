import { Injectable, inject } from '@angular/core';

import { NativeMediaService } from './native-media.service';

/**
 * Keep-alive for live sessions the shell would otherwise keep running after
 * the client that started them is gone.
 *
 * A live view (an IPTV transcode, a streaming-radio pause/rewind buffer, a
 * live caption capture) exists only because somebody is looking at it. The
 * player's own teardown stops it — but a closed browser tab, a crashed page
 * or a kiosk reload runs no teardown at all, and the shell kept transcoding
 * for nobody until the next restart (bench 2026-11-02: a `radio-ts` transcode
 * of BBC America was still holding its session after its tab was gone).
 *
 * So the client proves it is still there: `hold()` starts a 30 s heartbeat,
 * `release()` stops it, and the shell's janitor
 * (`media::sweep_idle_views`) stops a leased session nobody has heard from for
 * a few minutes. Only sessions a client has HELD are eligible — a session
 * started by a script or an older build is never swept.
 *
 * One timer for everything: the beats are id-independent, and a page
 * usually holds at most a view or two (the buffer and its caption capture).
 */
export const LEASE_HEARTBEAT_MS = 30_000;

@Injectable({ providedIn: 'root' })
export class LiveSessionLeaseService {
  private readonly native = inject(NativeMediaService);
  private readonly held = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Hold a session open; a null/blank id is a no-op (the caller has none). */
  hold(id: string | null | undefined): void {
    const key = String(id ?? '').trim();
    if (!key) { return; }
    this.held.add(key);
    // Beat at once: a lease that only starts 30 s in would leave the first
    // window unleased, and the janitor measures from the last beat.
    void this.native.keepAlive(key);
    this.startTimer();
  }

  /** The view ended (or moved to another session): stop beating this one. */
  release(id: string | null | undefined): void {
    const key = String(id ?? '').trim();
    if (!key) { return; }
    this.held.delete(key);
    if (!this.held.size) { this.stopTimer(); }
  }

  /** Everything this page holds (a route change or a full teardown). */
  releaseAll(): void {
    this.held.clear();
    this.stopTimer();
  }

  /** Session ids currently held (tests and diagnostics). */
  sessions(): string[] {
    return [...this.held];
  }

  private startTimer(): void {
    if (this.timer) { return; }
    this.timer = setInterval(() => {
      for (const id of [...this.held]) {
        void this.native.keepAlive(id).then((alive) => {
          // A session the shell no longer has cannot come back: drop it
          // rather than beating a dead id for the life of the page.
          if (!alive) { this.release(id); }
        });
      }
    }, LEASE_HEARTBEAT_MS);
  }

  private stopTimer(): void {
    if (!this.timer) { return; }
    clearInterval(this.timer);
    this.timer = null;
  }
}
