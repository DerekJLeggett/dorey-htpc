import { Injectable, computed, effect, inject, signal } from '@angular/core';

import { NativeMediaService } from './native-media.service';
import { IptvRecordingSchedulerService } from './iptv-recording-scheduler.service';
import { BrowserCapabilitiesService } from './browser-capabilities.service';
import { WebcodecsHlsRecordingService } from './webcodecs-hls-recording.service';

/** One active capture, as surfaced by the header REC chip. */
export interface ActiveCapture {
  /** Stable id (native session id or engine key). */
  id: string;
  /** Human label — channel/show title. */
  label: string;
  /** Epoch ms when this capture started (drives elapsed time). */
  startedAtMs: number;
}

/**
 * App-wide "is anything recording right now?" state — drives the header
 * indicator dot. Every capture engine registers here:
 *
 *  - Native media sessions (shell IPTV/radio record): media://started and
 *    media://finished events are folded into an active-session map.
 *  - EPG-scheduled recordings (both engines): the scheduler's activeSchedules
 *    (every row in 'recording' status — the browser engine records several
 *    overlapping airings at once, the native engine one per tuner).
 *  - Browser IPTV recording (WebCodecs→OPFS): the recorder's isRecording.
 */
@Injectable({ providedIn: 'root' })
export class CaptureActivityService {
  private nativeMedia = inject(NativeMediaService);
  private scheduler = inject(IptvRecordingSchedulerService);
  private capabilities = inject(BrowserCapabilitiesService);
  private webcodecs = inject(WebcodecsHlsRecordingService);

  /** Native media sessions currently capturing (id → {label, startedAtMs}). */
  private readonly activeNativeSessions = signal<Map<string, { label: string; startedAtMs: number }>>(new Map());

  /** Active captures across all engines (for the REC chip tooltip). */
  readonly activeCaptures = computed<ActiveCapture[]>(() => {
    const list: ActiveCapture[] = [];
    for (const [id, info] of this.activeNativeSessions()) {
      list.push({ id, label: info.label, startedAtMs: info.startedAtMs });
    }
    for (const scheduled of this.scheduler.activeSchedules()) {
      list.push({
        id: `sched-${scheduled.id}`,
        label: scheduled.showTitle,
        startedAtMs: scheduled.startedAtMs ?? Date.now(),
      });
    }
    if (this.capabilities.iptvRecording && this.webcodecs.isRecording()) {
      list.push({ id: 'webcodecs', label: 'Browser recording', startedAtMs: Date.now() - this.webcodecs.elapsedSeconds() * 1000 });
    }
    return list;
  });

  /** Number of captures running right now, across all engines. */
  readonly activeCount = computed(() => this.activeCaptures().length);

  /** True when at least one capture is running. */
  readonly isCapturing = computed(() => this.activeCount() > 0);

  wire(): void {
    if (this.wiredFlag) {
      return;
    }
    this.wiredFlag = true;

    if (this.nativeMedia.available) {
      this.nativeMedia.ensureSessionEvents();
      // Injection context: wire() runs from the app shell constructor.
      effect(() => {
        const started = this.nativeMedia.lastSessionStarted();
        if (!started) { return; }
        this.activeNativeSessions.update((map) => {
          const next = new Map(map);
          next.set(started.sessionId, {
            label: started.title || started.channel || 'Recording',
            startedAtMs: Date.now(),
          });
          return next;
        });
      });
      effect(() => {
        const finished = this.nativeMedia.lastSessionFinished();
        if (!finished) { return; }
        this.activeNativeSessions.update((map) => {
          if (!map.has(finished.sessionId)) { return map; }
          const next = new Map(map);
          next.delete(finished.sessionId);
          return next;
        });
      });
    }
  }

  private wiredFlag = false;
}
