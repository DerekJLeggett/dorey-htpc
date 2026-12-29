import { Injectable, computed, effect, inject, signal } from '@angular/core';

import { WebcodecsHlsRecordingService } from './webcodecs-hls-recording.service';
import { BrowserRecorderFactory } from './browser-recorder-factory.service';
import { NativeMediaService } from './native-media.service';
import type { DvrScheduleRow, DvrSeriesRuleRow } from './native-media.service';
import { RecordingIndexService } from './recording-index.service';
import { LocalMediaDbService, LOCAL_MEDIA_STORES } from './local-media-db';
import {
  describeTunerConflict,
  findTunerConflicts,
  TunerConflictGroup,
  TunerConflictReport,
} from './tuner-conflict.util';
import { isAtscChannelUrl, otaStreamUnits } from './playback-url.util';

/**
 * The host's OTA concurrency limit as the deferral logic needs it: the slots
 * the box can really run at once, and the physical tuner count behind them
 * (they differ when the ENCODE path, not the dongles, is the bottleneck — a
 * Pi 4B has two tuners and one safe concurrent capture).
 */
interface OtaLimit {
  capacity: number;
  tuners: number;
  /** Units the host can spend at once (0 when it reports none). */
  units?: number;
  /** Units already spent by running sessions. */
  usedUnits?: number;
  /** Units the airing being refused would have cost. */
  costUnits?: number;
}

/**
 * Local EPG-scheduled IPTV recordings — one engine, the browser's own:
 *
 * Schedules and series rules are STORE-FIRST: when the Tauri media store is
 * reachable (desktop shell or a LAN client through the /__lan/ipc proxy)
 * rows live in the shell's SQLite store (dvr_schedules / series_rules
 * tables) — shared by every device on the LAN, and retrievable through the
 * same Tauri app the recordings themselves are captured and listed by.
 * Plain browsers without the bridge keep the IndexedDB fallback (shared DB
 * `thedorey-local-media` — see local-media-db.ts, the single schema owner).
 * Pre-store IndexedDB rows are imported into the store once, the first time
 * it is reachable.
 *
 * A timer engine records the channel's HLS playlist with
 * WebcodecsHlsRecordingService — or, in shell contexts, the native ffmpeg
 * capture (iptv_timeshift_start). Recordings only run while the app is open
 * in some tab; windows that pass entirely while closed become 'missed'.
 */

export type IptvScheduleStatus =
  | 'scheduled'
  | 'recording'
  | 'completed'
  | 'failed'
  | 'missed'
  | 'cancelled';

export interface IptvScheduledRecording {
  id: string;
  stationId: string;
  programId: number;
  showTitle: string;
  episodeTitle?: string;
  description?: string;
  channelName: string;
  streamUrl: string;
  /** EPG window, epoch ms (UTC). */
  startTimeMs: number;
  endTimeMs: number;
  createdAtMs: number;
  status: IptvScheduleStatus;
  /** `${stationId}::${showTitle}` when created by a series rule. */
  seriesKey?: string | null;
  /** OPFS file name once a recording actually produced bytes. */
  fileName?: string | null;
  error?: string | null;
  startedAtMs?: number | null;
  /**
   * The shell ended this capture from outside (a deploy, the stall reaper, the
   * OOM killer) rather than the stream failing — `error` alone cannot say which.
   */
  stoppedOutside?: boolean;
  /**
   * The shell's signature table has a sentence for this row's error ("the app
   * exited while this capture was running"). Absent when nothing matches, so
   * the row's own wording stands.
   */
  cause?: string | null;
}

export interface IptvRecordingNotification {
  tsMs: number;
  /**
   * 'conflict': the airing just scheduled cannot get a tuner.
   * 'system': a notice about the shell itself, not a recording. The feed is
   * where "something happened while you were not looking" is kept, and a
   * stalled entity index is exactly that — it raises no error when it stops.
   */
  status: 'started' | 'completed' | 'failed' | 'missed' | 'duplicate' | 'deferred' | 'conflict' | 'system';
  scheduleId: string;
  showTitle: string;
  channelName: string;
  detail?: string;
  /** OPFS file name for completed recordings — enables play-from-bell. */
  fileName?: string | null;
  /**
   * Where a `system` notice is answered. 'library' is a deploy that cut a
   * recording: the airing was resumed at startup, so the capture it interrupted
   * is in the recordings library, not on the entity index. Absent means the
   * entity index, which is what every notice before this field was about.
   */
  target?: 'entities' | 'library';
  /**
   * The show a `system` notice is ABOUT, when it concerns one capture: a deploy
   * that cut an airing names it, and the library opens that show's episodes
   * instead of a grid of two hundred tiles.
   */
  show?: string;
  /** When it happened: a deploy's stamp, which identifies the resumed capture. */
  atMs?: number;
  /**
   * Dedupe key. A notice that keeps reporting (a starved index re-reports while
   * nothing changes; the next deploy supersedes the last) replaces its own row
   * rather than stacking a second one.
   */
  key?: string;
}

export interface IptvSeriesRule {
  key: string;
  stationId: string;
  showTitle: string;
  enabled: boolean;
  createdAtMs: number;
}

export interface SeriesCandidate {
  rule: IptvSeriesRule;
  entries: Array<{
    programId: number;
    title: string;
    episodeTitle?: string;
    startTimeMs: number;
    endTimeMs: number;
  }>;
  streamUrl: string;
  channelName: string;
  /** Station carrying these airings; defaults to the rule's own station. */
  stationId?: string;
}

/** Episode identity across stations: show + episode title, when the guide has one. */
export function episodeIdentity(show: string, episodeTitle?: string): string | null {
  const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const ep = norm(episodeTitle ?? '');
  const title = norm(show);
  return ep && title ? `${title}|${ep}` : null;
}

const SCHEDULE_STORE = LOCAL_MEDIA_STORES.iptvSchedules;
const SERIES_STORE = LOCAL_MEDIA_STORES.iptvSeries;
const COMPLETION_SLACK_MS = 5 * 1000; // record a few seconds past the EPG end
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * Concurrent browser captures. Each is a whole fetch+poll+transmux loop in one
 * tab, so two is the practical ceiling — beyond that they starve each other
 * and none finishes on time. An airing that cannot get a slot yet stays
 * 'scheduled' and retries every 15 s while its window is open.
 */
const MAX_BROWSER_RECORDINGS = 2;

/** One-time IndexedDB → server-store import flag (per browser). */
const DVR_IMPORT_KEY = 'iptv_schedules_server_imported';

/**
 * The bell's SYSTEM notices, written through — because the restart is the next
 * thing that happens.
 *
 * A deploy cuts a recording and stops the unit doing it; the app resumes the
 * airing at startup and raises the notice about the cut on the launch AFTER that
 * (the deploy only writes its record once the new build answers). One more
 * restart and an in-memory feed loses it, while the deploy stamp correctly
 * refuses to ring for the same deploy again — so the only evidence of the
 * interruption was in a list that no longer existed. Recording events stay in
 * memory on purpose: they describe a capture a live page watched, and restoring
 * them would toast yesterday's saves a second time.
 */
const BELL_SYSTEM_KEY = 'thedorey.bell.systemNotices';

/** System notices kept across restarts (the feed itself holds 50). */
const BELL_SYSTEM_MAX = 20;

@Injectable({ providedIn: 'root' })
export class IptvRecordingSchedulerService {
  /**
   * One recorder per browser capture. The injected singleton used to be this
   * engine, and its "one recording at a time" flag serialized overlapping
   * scheduled shows (see BrowserRecorderFactory).
   */
  private readonly recorderFactory = inject(BrowserRecorderFactory);
  private readonly nativeMedia = inject(NativeMediaService);
  private readonly recordingIndex = inject(RecordingIndexService);
  private readonly db = inject(LocalMediaDbService);

  readonly schedules = signal<IptvScheduledRecording[]>([]);
  readonly seriesRules = signal<IptvSeriesRule[]>([]);
  readonly loaded = signal(false);
  readonly queueUnavailable = signal(false);
  private reloadSequence = 0;
  private appliedReload = 0;

  async refreshQueue(): Promise<void> {
    await Promise.all([this.reload(), this.refreshTunerCount(true)]);
  }

  async moveAiring(id: string, next: IptvScheduledRecording): Promise<void> {
    await this.nativeMedia.dvrMoveAiring(id, toStoreSchedule(next));
    await this.reload();
  }
  /** Recent lifecycle events — in-app feed even when OS notifications are denied. */
  readonly notifications = signal<IptvRecordingNotification[]>([]);
  /** Events not yet seen in the bell dropdown (reset by markNotificationsRead). */
  readonly unreadNotificationCount = signal(0);

  /** Every airing recording right now — the browser engine runs several. */
  readonly activeSchedules = computed(() =>
    this.schedules().filter((s) => s.status === 'recording')
  );
  readonly activeSchedule = computed(() => this.activeSchedules()[0] ?? null);
  readonly upcoming = computed(() =>
    this.schedules()
      .filter((s) => s.status === 'scheduled' || s.status === 'recording')
      .sort((a, b) => a.startTimeMs - b.startTimeMs)
  );

  /**
   * Physical OTA tuners the host reports (media_health). 0 = unknown, which
   * disables the conflict check rather than guessing a capacity.
   */
  readonly tunerCount = signal(0);

  /**
   * OTA recordings the host can actually run at once
   * (`media_health.otaCapacity`): the tuner count capped by the encode path.
   * 0/absent = unknown (older shell, plain browser) — the tuner count is then
   * the only limit known and is used as-is.
   */
  readonly otaCapacity = signal(0);

  /**
   * Network captures the host runs at once (`media_health.iptvCapacity`): an
   * IPTV airing claims no tuner, so this — not the dongle count — is the bound a
   * schedule of streaming channels can over-subscribe, and the engine defers
   * past it with a reason on the row. 0/absent = unknown (older shell, plain
   * browser): no warning is invented for a host that claims no limit.
   */
  readonly iptvCapacity = signal(0);

  /**
   * The host's ENCODE budget in units (`media_health.otaUnits` / `otaUnitsUsed`
   * / `otaHdUnits` / `otaProgramUnits`), 0 = not reported.
   *
   * Slots alone cannot price an airing: a 480i subchannel costs a third of an
   * HD main, so a host that carries ONE HD channel still runs two SD captures.
   * Every limit the user sees — the chip, the conflict warning, the pre-start
   * check — spends these, or it would refuse a start the engine runs happily.
   */
  readonly otaUnits = signal(0);
  readonly otaUnitsUsed = signal(0);
  readonly otaHdUnits = signal(0);
  readonly otaProgramUnits = signal<Record<string, number>>({});

  /**
   * Tuner-holding sessions right now — a live TV view, or the tuner session
   * behind a running OTA capture — from the same `media_health` read as the
   * count. This is what makes a shortage explainable: "1 of 1 tuner in use
   * now: CBS 5" instead of a warning with no visible cause.
   */
  readonly tunerBusy = signal<Array<{ title: string; channel: string }>>([]);

  /**
   * Live views the shell STOPPED because their client stopped checking in, from
   * the same `media_health` read as the tuner count (newest first).
   *
   * The session is already gone from `sessions`, so this is the only thing that
   * can explain a picture that ended on its own — and a stream nobody is
   * watching is exactly what the recorder's slots are competing with, which is
   * the other reason it belongs here rather than only in About. Empty on a
   * shell that predates the sweep.
   */
  readonly idleViewsFreed = signal<
    Array<{ atMs: number; kind: string; title: string; channel: string }>
  >([]);

  /**
   * The host's OTA headroom, when the next full-HD channel no longer fits, else
   * null.
   *
   * This is what a viewer needs BEFORE a start is refused: the header chip (and
   * any LAN tab, which reads the same `media_health`) can say who holds the box
   * instead of the refusal arriving with no warning. `sdOnly` is the honest
   * middle state — an SD subchannel still fits where an HD channel does not, so
   * the chip must not claim the machine is full. Null when there is room, or
   * when the host reports no limit — 0 means unknown, and an unknown host never
   * gets one invented for it.
   */
  readonly otaSlotStatus = computed<
    | {
        capacity: number;
        holders: Array<{ title: string; channel: string }>;
        /** An SD subchannel still fits; another HD channel does not. */
        sdOnly: boolean;
      }
    | null
  >(() => {
    const holders = this.tunerBusy();
    if (holders.length === 0) {
      return null;
    }
    const units = this.otaUnits();
    const hd = this.otaHdUnits();
    if (units > 0 && hd > 0) {
      const used = this.otaUnitsUsed();
      if (used + hd <= units) {
        return null;
      }
      return { capacity: Math.max(1, Math.floor(units / hd)), holders, sdOnly: used < units };
    }
    const capacity = this.otaCapacity() || this.tunerCount();
    if (capacity <= 0 || holders.length < capacity) {
      return null;
    }
    return { capacity, holders, sdOnly: false };
  });

  /**
   * Upcoming airings that overlap more of themselves than the host can run —
   * the shows the user has to choose between. TWO bounds, one list: OTA rows
   * against the tuner/encode budget, IPTV rows against the recorder's stream
   * slots (an http stream claims no tuner, and twelve of them at once is its
   * own kind of over-subscription).
   */
  readonly tunerConflicts = computed<TunerConflictReport>(() =>
    findTunerConflicts(
      this.upcoming().map((s) => ({
        id: s.id,
        showTitle: s.showTitle,
        channelName: s.channelName,
        streamUrl: s.streamUrl,
        startMs: s.startTimeMs,
        endMs: s.endTimeMs,
      })),
      this.otaCapacity() || this.tunerCount(),
      this.tunerCount(),
      {
        units: this.otaUnits(),
        hdUnits: this.otaHdUnits(),
        programUnits: this.otaProgramUnits(),
      },
      this.iptvCapacity(),
    ),
  );

  /**
   * The conflict group an airing landed in, if any.
   *
   * Read right after `schedule()` resolves: it has already reloaded the rows and
   * refreshed the capacity, so the answer is the one the notification carries —
   * the viewer shows it AT THE PRESS that created the airing (see
   * `recordConflictPanel`), because "cancel one of these" is a decision about
   * the thing just scheduled, not a chore for a page visited later.
   */
  conflictFor(scheduleId: string): TunerConflictGroup | undefined {
    return this.tunerConflicts().groups.find((group) =>
      group.recordings.some((row) => row.id === scheduleId),
    );
  }

  private armedTimer: ReturnType<typeof setTimeout> | null = null;
  private tunerCountFetchedAt = 0;
  private wakeChain: Promise<void> = Promise.resolve();
  private initialized = false;

  /** Schedule id → native capture session id while a native recording runs. */
  private nativeSessionIdBySchedule = new Map<string, string>();

  /** Schedule id → its own WebCodecs recorder while a browser capture runs. */
  private readonly browserRecorders = new Map<string, WebcodecsHlsRecordingService>();

  /** True while a native capture is in flight (blocks starting another). */
  private nativeBusy(): boolean {
    return this.nativeSessionIdBySchedule.size > 0;
  }

  /**
   * media://finished finalizes the matching native capture row. Class-field
   * effect so it is created inside the injection context; lives as long as
   * the (root-provided) service.
   */
  private readonly nativeFinishedEffect = effect(() => {
    const fin = this.nativeMedia.lastSessionFinished();
    if (!fin) { return; }
    void this.completeNativeSchedule(fin.sessionId, fin);
  });

  /** Newest system notice the user has actually seen (epoch ms). */
  private systemNoticesReadAtMs = 0;

  constructor() {
    this.restoreSystemNotices();
    void this.initialize();
  }

  async initialize(): Promise<void> {
    if (this.initialized) { return; }
    this.initialized = true;
    try {
      await this.reload();
      // Tuner capacity drives the conflict warning; ask early so the first
      // scheduling click can already flag an over-subscribed evening.
      await this.refreshTunerCount(true);
      if (typeof window !== 'undefined') {
        window.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') { void this.wake(); }
        });
        window.addEventListener('focus', () => { void this.wake(); });
      }
    } catch {
      // Storage unavailable — scheduling UI degrades but manual recording works.
    }
    this.pollStore();
    void this.wake();
  }

  /**
   * Store-backed mode: the native DVR engine (media.rs DvrEngine) owns the
   * schedule lifecycle — it marks rows recording/completed in the store and
   * finalizes captures from its own watcher, all without this webview. The
   * task engine above deliberately does not touch those rows, so the ONLY
   * way the UI (recordings modal, notifications) learns an engine-held
   * capture started or finished is re-reading the store. Poll it; a few
   * seconds of latency is fine (scale of pre-recorded media). Rows tracks
   * across the poll: a row moving scheduled → recording → completed here
   * reuses the same notifications the task engine pushes.
   */
  private storePollTimer: ReturnType<typeof setInterval> | null = null;

  private pollStore(): void {
    if (!this.storeBacked || this.storePollTimer) { return; }
    this.storePollTimer = setInterval(() => {
      // Schedule ids contain ':' (st:42:1690000000000) — separate the pair
      // at the LAST colon instead of the first.
      const before = new Map(this.schedules().map((s) => [s.id, s.status]));
      void (async () => {
        if (!this.storeBacked) {
          if (this.storePollTimer) { clearInterval(this.storePollTimer); this.storePollTimer = null; }
          return;
        }
        // Reload first, diff against the askew snapshot: only engine-caused
        // transitions (rows we are NOT tracking) push notifications — rows
        // this page drives (startSchedule/cancel/completion) already
        // notified inline, and re-notifying doubles the bell entries.
        const tracked = this.nativeSessionIdBySchedule;
        const prev = before;
        await this.reload();
        for (const s of this.schedules()) {
          if (tracked.has(s.id)) { continue; }
          const was = prev.get(s.id);
          if (was && was !== s.status && s.status !== 'cancelled') {
            this.pushNotification(
              s.status === 'recording' ? 'started'
                : s.status === 'completed' ? 'completed'
                : s.status === 'failed' ? 'failed'
                : s.status === 'missed' ? 'missed'
                : 'deferred',
              s,
              s.error ?? undefined,
              s.status === 'completed' ? (s.fileName ?? undefined) : undefined,
            );
          }
        }
      })().catch(() => undefined);
    }, 5_000);
  }

  // ------------------------------------------------------------------
  // Public API (used by the IPTV viewer)
  // ------------------------------------------------------------------

  /**
   * Schedule one airing. Duplicates are refused: same airing (station +
   * program + start) already scheduled/recording returns the existing row
   * and pushes a notification — the user sees why nothing new appeared.
   */
  async schedule(input: {
    stationId: string;
    programId: number;
    showTitle: string;
    episodeTitle?: string;
    description?: string;
    channelName: string;
    streamUrl: string;
    startTimeMs: number;
    endTimeMs: number;
    seriesKey?: string | null;
  }, options?: {
    /**
     * Skip the per-airing conflict notification. A series sweep creates many
     * airings in one pass and speaks once per over-subscribed window instead
     * (see warnOnSeriesConflicts) — one bell entry per episode is noise.
     */
    quietConflict?: boolean;
  }): Promise<IptvScheduledRecording> {
    const existing = this.schedules().find(
      (s) => s.stationId === input.stationId
        && s.startTimeMs === input.startTimeMs
        && s.status !== 'cancelled'
    );
    if (existing) {
      this.pushNotification(
        'duplicate',
        existing,
        `“${existing.showTitle}” on ${existing.channelName} is already scheduled — not recorded twice`,
      );
      return existing;
    }

    const rec: IptvScheduledRecording = {
      ...input,
      id: `${input.stationId}:${input.programId}:${input.startTimeMs}`,
      createdAtMs: Date.now(),
      status: 'scheduled',
      seriesKey: input.seriesKey ?? null,
      fileName: null,
      error: null,
      startedAtMs: null,
    };
    await this.put(rec);
    await this.reload();
    void this.wake();
    if (!options?.quietConflict) {
      await this.warnOnTunerConflict(rec.id);
    }
    return rec;
  }

  /**
   * Ask the shell how many physical OTA tuners the host has. Cached for a
   * minute: the count only moves when hardware is plugged in, and every
   * series sweep would otherwise add an IPC round-trip per episode.
   */
  async refreshTunerCount(force = false): Promise<number> {
    if (!this.nativeMedia.available) {
      this.tunerCount.set(0);
      this.tunerBusy.set([]);
      this.idleViewsFreed.set([]);
      return 0;
    }
    if (!force && Date.now() - this.tunerCountFetchedAt < 60_000) {
      return this.tunerCount();
    }
    try {
      const health = await this.nativeMedia.healthSnapshot();
      const reported = Number(health?.tuners ?? 0);
      this.tunerCount.set(Number.isFinite(reported) && reported > 0 ? reported : 0);
      // The engine's real OTA ceiling (tuners capped by the encode path); a
      // shell too old to report it leaves 0 = unknown, and the tuner count
      // below stays the only limit(same behaviour as before this field).
      const capacity = Number(health?.otaCapacity ?? 0);
      this.otaCapacity.set(Number.isFinite(capacity) && capacity > 0 ? capacity : 0);
      // ...and the same budget in UNITS, plus what each measured programme
      // costs: pricing an airing is the only way to know whether it fits.
      const positive = (v: unknown) => {
        const n = Number(v ?? 0);
        return Number.isFinite(n) && n > 0 ? n : 0;
      };
      this.otaUnits.set(positive(health?.otaUnits));
      this.otaUnitsUsed.set(Number(health?.otaUnitsUsed ?? 0) || 0);
      this.otaHdUnits.set(positive(health?.otaHdUnits));
      this.otaProgramUnits.set(health?.otaProgramUnits ?? {});
      // Network captures are bounded by their own slot count
      // (media::network_capture_capacity): a dozen IPTV captures at once is how
      // an OTA capture gets starved, and it is what the warning below counts.
      this.iptvCapacity.set(positive(health?.iptvCapacity));
      // 'live' sessions are the DVB adapter owners: a live view, and the
      // tuner session behind every OTA capture. Radio ('radio-live') uses the
      // SDR dongle, not a tuner, so it never counts here.
      this.tunerBusy.set(
        (health?.sessions ?? [])
          .filter((s) => s.kind === 'live')
          .map((s) => ({ title: s.title || s.channel, channel: s.channel })),
      );
      // What the lease janitor stopped for nobody. Read here rather than in a
      // second IPC: the library forces THIS read on open, which is the moment
      // someone asks why a stream is not playing any more.
      this.idleViewsFreed.set(health?.idleViewsFreed ?? []);
    } catch {
      // Keep the last known count: a failed probe must not invent a capacity
      // (0 = unknown, no warning) nor flap a working one away.
    }
    this.tunerCountFetchedAt = Date.now();
    return this.tunerCount();
  }

  /**
   * Tell the user, right when they schedule it, that the airing has no tuner
   * to start on. Deliberately not a refusal: nothing is cancelled for them —
   * the Scheduled Recordings modal lists the overlapping shows with a cancel
   * button on each, so the choice of which to lose stays with the user.
   */
  private async warnOnTunerConflict(scheduleId: string): Promise<void> {
    await this.refreshTunerCount();
    const message = this.tunerConflicts().byId.get(scheduleId);
    if (!message) {
      return;
    }
    const rec = this.schedules().find((s) => s.id === scheduleId);
    if (!rec) {
      return;
    }
    this.pushNotification('conflict', rec, message);
  }

  /**
   * Cancel a schedule. Future airings become 'cancelled' (kept so series sync
   * does not immediately re-create them); an in-flight recording is stopped
   * and its partial output is kept.
   */
  async cancel(id: string): Promise<void> {
    const current = this.schedules().find((s) => s.id === id);
    if (!current) { return; }
    const rec = { ...current };
    // Mutate the row FIRST and persist the mutated object — patching the
    // signal while `put(rec)` writes the stale original lets reload()
    // restore the old status (the row would flip back to 'recording').
    if (rec.status === 'recording') {
      const nativeId = this.nativeSessionIdBySchedule.get(rec.id);
      if (nativeId) {
        this.nativeSessionIdBySchedule.delete(rec.id);
        void this.nativeMedia.stop(nativeId);
      } else if (this.storeBacked) {
        // Engine-owned native capture: the engine holds the session id
        // (never returned to the webview). Route the stop through the
        // command; the shell's watcher finalizes the row as a partial.
        await this.nativeMedia.dvrScheduleStopCapture(rec.id);
      } else {
        // Browser engine: stop THIS airing's recorder only — the other
        // overlapping capture keeps going.
        this.browserRecorders.get(rec.id)?.stop();
        this.browserRecorders.delete(rec.id);
      }
      rec.status = 'completed';
    } else {
      rec.status = 'cancelled';
    }
    await this.put(rec);
    await this.reload();
    void this.wake();
  }

  /** Enable (or re-enable) a series rule and return it. */
  async enableSeries(stationId: string, showTitle: string): Promise<IptvSeriesRule> {
    const rule: IptvSeriesRule = {
      key: `${stationId}::${showTitle}`,
      stationId,
      showTitle,
      enabled: true,
      createdAtMs: Date.now(),
    };
    await this.putSeries(rule);
    await this.reload();
    return rule;
  }

  async disableSeries(key: string): Promise<void> {
    const rule = this.seriesRules().find((r) => r.key === key);
    if (rule) {
      rule.enabled = false;
      await this.putSeries(rule);
      await this.cancelSeriesAirings(key);
      await this.reload();
    }
  }

  async deleteSeries(key: string): Promise<void> {
    await this.cancelSeriesAirings(key);
    await this.deleteFromStore(SERIES_STORE, key);
    await this.reload();
  }

  /**
   * A series that is off has no airings left on the books.
   *
   * Every row a series sweep booked carries the rule's key, so cancelling the
   * series cancels exactly what it queued and nothing else: another rule, a
   * hand-scheduled airing, and this show's own ad-hoc booking all lack that
   * key. Only `scheduled` rows move — a capture already recording is stopped
   * from its own row (`cancel`), because turning a series off must not kill a
   * programme mid-scene.
   *
   * Store-backed mode does this in the shell (`dvr_series_set_enabled` /
   * `dvr_series_delete` cancel the rows in the same press, so the sweep's own
   * bookings are covered too), which is why this half is the browser engine's:
   * it has no sweep worker, but the rows its `syncSeries` booked live in
   * IndexedDB and would otherwise keep recording after the rule was turned off.
   */
  private async cancelSeriesAirings(key: string): Promise<void> {
    if (this.storeBacked) { return; }
    const rows = this.schedules().filter(
      (s) => s.seriesKey === key && s.status === 'scheduled',
    );
    for (const rec of rows) {
      rec.status = 'cancelled';
      await this.put(rec);
    }
  }

  isSeriesEnabled(stationId: string, showTitle: string): boolean {
    const rule = this.seriesRules().find(
      (r) => r.stationId === stationId && r.showTitle === showTitle
    );
    return !!rule?.enabled;
  }

  /**
   * Create schedules for new airings covered by enabled series rules.
   * Candidates are built by the caller (it owns stream-URL resolution and the
   * loaded EPG timeline). Already-scheduled/cancelled/completed airings are
   * skipped, so calling this after every EPG load is cheap and idempotent.
   */
  async syncSeries(candidates: SeriesCandidate[]): Promise<number> {
    let created = 0;
    // Airings THIS sweep created — the conflict warning speaks about these
    // only, once per over-subscribed window, after the sweep (a per-episode
    // notification buried the bell under one alert per scheduled showing).
    const createdIds: string[] = [];
    const existing = this.schedules();
    // Rows created during THIS sweep — the candidate list can carry the same
    // airing twice (two timelines, one frequency) and schedule() only sees
    // the store after each await.
    const madeThisSweep = new Set<string>();
    // An episode already booked (or recorded) from ANY station is never
    // booked again; failed/missed/cancelled rows don't count.
    const episodesHeld = new Set<string>();
    for (const s of existing) {
      if (s.status === 'cancelled' || s.status === 'failed' || s.status === 'missed') { continue; }
      const id = episodeIdentity(s.showTitle, s.episodeTitle);
      if (id) { episodesHeld.add(id); }
    }
    for (const c of candidates) {
      if (!c.rule.enabled || !c.streamUrl) { continue; }
      const stationId = c.stationId ?? c.rule.stationId;
      for (const e of c.entries) {
        if (e.endTimeMs <= Date.now() + 60 * 1000) { continue; } // already over
        const episodeId = episodeIdentity(e.title, e.episodeTitle);
        if (episodeId && episodesHeld.has(episodeId)) { continue; }
        // Duplicate airing: same station + program, or same station +
        // title + start (EPG rows without a program id). Non-cancelled
        // rows only — a cancelled airing must stay cancellable.
        const dup = existing.some(
          (s) => s.stationId === stationId
            && s.status !== 'cancelled'
            && (
              (e.programId > 0 && s.programId === e.programId && s.startTimeMs === e.startTimeMs)
              || (s.showTitle === e.title && s.startTimeMs === e.startTimeMs)
            )
        ) || madeThisSweep.has(`${e.programId}:${e.startTimeMs}:${e.title}`);
        if (dup) { continue; }
        const made = await this.schedule({
          stationId,
          programId: e.programId,
          showTitle: e.title,
          episodeTitle: e.episodeTitle || undefined,
          channelName: c.channelName,
          streamUrl: c.streamUrl,
          startTimeMs: e.startTimeMs,
          endTimeMs: e.endTimeMs,
          seriesKey: c.rule.key,
        }, { quietConflict: true });
        madeThisSweep.add(`${e.programId}:${e.startTimeMs}:${e.title}`);
        if (episodeId) { episodesHeld.add(episodeId); }
        createdIds.push(made.id);
        created++;
      }
    }
    if (createdIds.length > 0) {
      await this.warnOnSeriesConflicts(createdIds);
    }
    return created;
  }

  /**
   * One warning per over-subscribed window a series sweep produced.
   *
   * The sweep itself is quiet; this pass names each window its new airings
   * landed in and points at the place where the user picks the casualty
   * (Scheduled Recordings, one Cancel button per show). Deliberately not a
   * refusal: a rule the user enabled is honoured, they just have to choose
   * which of two clashing showings to lose.
   */
  private async warnOnSeriesConflicts(createdIds: readonly string[]): Promise<void> {
    const mine = new Set(createdIds);
    // Fresh capacity, not the minute-old cache: a sweep after plugging in a
    // second tuner must not warn about a shortage that no longer exists.
    await this.refreshTunerCount(true);
    const groups = this.tunerConflicts().groups.filter((g) =>
      g.recordings.some((r) => mine.has(r.id)),
    );
    for (const group of groups) {
      const lead = group.recordings.find((r) => mine.has(r.id)) ?? group.recordings[0];
      const rec = this.schedules().find((s) => s.id === lead.id);
      if (!rec) { continue; }
      this.pushNotification(
        'conflict',
        rec,
        `${describeTunerConflict(group)} Your series rules scheduled these — cancel one in Scheduled Recordings.`,
      );
    }
  }

  /** True when an airing (by program id, or title+start) is scheduled/recording. */
  getRecordingStateFor(
    show: { id?: number; programId?: number; title?: string; startTimeMs?: number },
  ): 'recording' | 'scheduled' | null {
    for (const rec of this.upcoming()) {
      const showId = Number(show.id ?? show.programId ?? 0);
      if (showId && rec.programId && rec.programId === showId) {
        return rec.status === 'recording' ? 'recording' : 'scheduled';
      }
      const sameTitle = !!show.title && rec.showTitle === show.title;
      const sameStart = !!show.startTimeMs && rec.startTimeMs === show.startTimeMs;
      if (sameTitle && sameStart) {
        return rec.status === 'recording' ? 'recording' : 'scheduled';
      }
    }
    return null;
  }

  // ------------------------------------------------------------------
  // Timer engine
  // ------------------------------------------------------------------

  /** Re-evaluate all schedules: start what's due, miss what's past, arm the timer. */
  wake(): Promise<void> {
    this.wakeChain = this.wakeChain.then(() => this.wakeInner()).catch(() => undefined);
    return this.wakeChain;
  }

  private async wakeInner(): Promise<void> {
    if (this.armedTimer) { clearTimeout(this.armedTimer); this.armedTimer = null; }
    const now = Date.now();

    // Shell reachable → the NATIVE DVR engine owns the schedule lifecycle
    // (it records headlessly and finalizes rows from its capture watcher —
    // see media.rs DvrEngine). This timer engine must not second-guess it:
    // an engine-owned row in 'recording' is real even with no webview-side
    // session tracked here, and 'missed'/'failed' transitions here would
    // clobber engine truth (the "interrupted (page reloaded)" false alarms).
    // The web engine still handles: the browser-only path (no shell) and
    // user actions (cancel below is explicit and checks session tracking).
    if (this.storeBacked) {
      // A capture this page started natively and is tracking: still managed
      // (media://finished finalizes it). But no due/missed/start scheduling.
      return;
    }
    // Native captures are tracked by session id AND probed via
    // media_session_alive (the webcodecs engine only has its own flag).
    for (const active of this.activeSchedules()) {
      const nativeId = this.nativeSessionIdBySchedule.get(active.id);
      let nativeDead = false;
      if (nativeId) {
        const alive = await this.nativeMedia.sessionAlive(nativeId);
        if (alive === false) {
          this.nativeSessionIdBySchedule.delete(active.id);
          nativeDead = true;
        }
      }
      if (nativeDead || (!nativeId && !this.browserRecorders.has(active.id))) {
        active.status = active.startedAtMs ? 'failed' : 'missed';
        active.error = 'interrupted (page reloaded or browser closed)';
        this.pushNotification(active.status, active, active.error);
        await this.put(active);
        await this.reload();
      }
    }

    // Missed: window passed entirely without a recording.
    for (const s of this.schedules()) {
      if (s.status === 'scheduled' && s.endTimeMs <= now) {
        s.status = 'missed';
        s.error = 'recording window passed while the app was closed';
        this.pushNotification('missed', s, s.error);
        await this.put(s);
      }
    }
    await this.reload();

    if (this.nativeBusy()) {
      // A manual native capture is in flight. Re-check shortly so a due
      // schedule starts as soon as it frees — a bare return here stranded
      // the row in 'scheduled' until some unrelated wake.
      this.armedTimer = setTimeout(() => void this.wake(), 15 * 1000);
      return;
    }

    // Every due airing that fits gets its own recorder, so overlapping IPTV
    // shows record together instead of queueing behind one another.
    const room = MAX_BROWSER_RECORDINGS - this.browserRecorders.size;
    const due = room > 0
      ? this.schedules()
          .filter((s) => s.status === 'scheduled'
            && s.startTimeMs <= now && s.endTimeMs > now
            && !this.browserRecorders.has(s.id))
          .slice(0, room)
      : [];
    if (due.length > 0) {
      for (const rec of due) {
        void this.startSchedule(rec);
      }
      return;
    }

    // Re-check shortly if a schedule is mid-window but waited for a slot (or
    // for a manual recording to finish).
    const midWindow = this.schedules().find(
      (s) => s.status === 'scheduled' && s.startTimeMs <= now && s.endTimeMs > now + 30 * 1000
    );
    if (midWindow) {
      this.armedTimer = setTimeout(() => void this.wake(), 15 * 1000);
      return;
    }

    this.armNextTimer(now);
  }

  private armNextTimer(now: number): void {
    const next = this.schedules()
      .filter((s) => s.status === 'scheduled')
      .sort((a, b) => a.startTimeMs - b.startTimeMs)[0];
    if (!next) { return; }
    const delay = Math.min(Math.max(next.startTimeMs - now, 0) + 250, MAX_TIMER_MS);
    this.armedTimer = setTimeout(() => void this.wake(), delay);
  }

  private async startSchedule(rec: IptvScheduledRecording): Promise<void> {
    if (this.nativeBusy() || this.browserRecorders.has(rec.id)
      || this.browserRecorders.size >= MAX_BROWSER_RECORDINGS) {
      return;
    }
    const now = Date.now();
    if (rec.endTimeMs - now < 5 * 1000) {
      rec.status = 'missed';
      rec.error = 'wake arrived too late in the recording window';
      this.pushNotification('missed', rec, rec.error);
      await this.put(rec);
      await this.reload();
      this.armNextTimer(Date.now());
      return;
    }
    // OTA rows are checked against the host's limit BEFORE the start: with the
    // encoder as the bottleneck the shell still sees a free tuner and would
    // begin a capture the box cannot carry.
    if (isAtscChannelUrl(rec.streamUrl)) {
      const limit = await this.otaLimit(rec);
      if (limit) {
        await this.deferForOtaLimit(rec, limit);
        return;
      }
    }
    rec.status = 'recording';
    rec.startedAtMs = now;
    rec.error = null;
    this.pushNotification('started', rec);
    await this.put(rec);
    await this.reload();

    const maxSeconds = Math.ceil((rec.endTimeMs - now + COMPLETION_SLACK_MS) / 1000);
    if (this.nativeMedia.available) {
      // Native engine (desktop shell AND LAN gateway clients): rolling ffmpeg
      // capture into the recordings library — the same engine manual
      // recording uses. The browser WebCodecs path refuses to run in shell
      // contexts, which made every scheduled show die with "Recording is
      // handled natively in the desktop app".
      const nativeId = await this.nativeMedia.startTimeshift({
        streamUrl: rec.streamUrl,
        channelName: rec.channelName || 'IPTV',
        title: [rec.showTitle, rec.channelName].filter(Boolean).join('__') || undefined,
      });
      if (!nativeId) {
        const reason = this.nativeMedia.lastInvokeError() ?? 'native capture refused to start';
        // The host is at its OTA limit: put the row back to 'scheduled' and
        // re-check soon — as soon as a slot frees up the show records
        // (mid-window), instead of being failed outright.
        const limit = await this.otaLimit(rec);
        if (limit) {
          await this.deferForOtaLimit(rec, limit);
          return;
        }
        rec.status = 'failed';
        rec.error = reason;
        this.pushNotification('failed', rec, rec.error);
        await this.put(rec);
        await this.reload();
        this.armNextTimer(Date.now());
        return;
      }
      this.nativeSessionIdBySchedule.set(rec.id, nativeId);
      // Completion is event-driven (media://finished → nativeFinishedEffect);
      // this liveness poll is the safety net if the event never arrives.
      const deadline = rec.endTimeMs + COMPLETION_SLACK_MS + 120 * 1000;
      const poll = setInterval(() => {
        void (async () => {
          if (!this.nativeSessionIdBySchedule.has(rec.id)) { clearInterval(poll); return; }
          if (Date.now() >= deadline) {
            clearInterval(poll);
            await this.finalizeNativeIfStuck(rec.id, rec.endTimeMs);
            return;
          }
          const alive = await this.nativeMedia.sessionAlive(nativeId);
          if (alive === false) {
            clearInterval(poll);
            await this.finalizeNativeIfStuck(rec.id, rec.endTimeMs);
          }
        })();
      }, 15 * 1000);
      return;
    }
    const recorder = this.recorderFactory.create();
    this.browserRecorders.set(rec.id, recorder);
    try {
      const fileName = await recorder.record({
        playlistUrl: rec.streamUrl,
        maxSeconds,
        // Descriptive file name: Show_Channel_YYYYMMDD_HHMM.mp4
        fileNameHint: { show: rec.showTitle, channel: rec.channelName },
      });
      rec.status = fileName ? 'completed' : 'failed';
      rec.fileName = fileName;
      if (!fileName) { rec.error = recorder.lastError() ?? 'recorder produced no output'; }
    } catch (err: any) {
      rec.status = 'failed';
      rec.error = String(err?.message ?? err).slice(0, 200);
    } finally {
      // Free the slot before the row is written: the next due airing may
      // start from the wake below.
      this.browserRecorders.delete(rec.id);
    }
    this.pushNotification(
      rec.status === 'completed' ? 'completed' : 'failed',
      rec,
      rec.error ?? undefined,
      rec.status === 'completed' ? rec.fileName : null,
    );
    rec.startedAtMs = rec.startedAtMs ?? Date.now();
    await this.put(rec);
    await this.reload();
    this.armNextTimer(Date.now());
  }

  // ------------------------------------------------------------------
  // Native capture completion (media://finished / liveness safety net)
  // ------------------------------------------------------------------

  /**
   * Finalize a native capture row from a media://finished payload. The event
   * is global (not per-schedule), so it only applies to a row we are
   * actively tracking; unmatched sessions (manual recordings, radio) are
   * ignored.
   */
  private async completeNativeSchedule(
    sessionId: string,
    fin: {
      fileName: string | null;
      success: boolean;
      error: string | null;
    },
  ): Promise<void> {
    const id = [...this.nativeSessionIdBySchedule.entries()]
      .find(([, sid]) => sid === sessionId)?.[0];
    if (!id) { return; }
    this.nativeSessionIdBySchedule.delete(id);
    const rec = this.schedules().find((s) => s.id === id) ?? (await this.getFromStore(id));
    if (!rec) { return; }
    // stop()/cancel() already marked it completed — keep that decision.
    if (rec.status !== 'recording') { return; }
    rec.status = fin.success ? 'completed' : 'failed';
    rec.fileName = fin.fileName;
    rec.error = fin.success ? null : (fin.error ?? 'capture failed');
    this.pushNotification(
      rec.status === 'completed' ? 'completed' : 'failed',
      rec,
      rec.error ?? undefined,
      rec.status === 'completed' ? rec.fileName : null,
    );
    await this.put(rec);
    await this.reload();
    this.armNextTimer(Date.now());
  }

  /**
   * Safety net when the finished event was lost (gateway SSE hiccup, event
   * fired before the effect subscribed): mark the row from the recordings
   * index — the native capture writes files with the title hint we passed.
   */
  private async finalizeNativeIfStuck(scheduleId: string, endMs: number): Promise<void> {
    if (!this.nativeSessionIdBySchedule.has(scheduleId)) { return; }
    this.nativeSessionIdBySchedule.delete(scheduleId);
    const rec = this.schedules().find((s) => s.id === scheduleId) ?? (await this.getFromStore(scheduleId));
    if (!rec || rec.status !== 'recording') { return; }
    const fileName = await this.findRecordedFile(rec.showTitle, rec.channelName, endMs);
    // Stored as the file NAME (not the full path) to match the OPFS branch.
    const baseName = fileName?.split(/[\\/]/).pop() ?? null;
    rec.status = baseName ? 'completed' : 'failed';
    rec.fileName = baseName;
    rec.error = baseName ? null : 'native capture ended without confirmation';
    this.pushNotification(
      rec.status === 'completed' ? 'completed' : 'failed',
      rec,
      rec.error ?? undefined,
      rec.status === 'completed' ? rec.fileName : null,
    );
    await this.put(rec);
    await this.reload();
    this.armNextTimer(Date.now());
  }

  /** Look up a finished capture file by title/channel hint in the recordings index. */
  private async findRecordedFile(
    showTitle: string,
    channelName: string,
    endMs: number,
  ): Promise<string | null> {
    try {
      const recordings = await this.recordingIndex.listRecent(200);
      if (!recordings?.length) { return null; }
      const needle = [showTitle, channelName].filter(Boolean).join('__').toLowerCase();
      const hit = recordings.find((r) => {
        const name = String(r.filePath ?? '').toLowerCase();
        if (needle && !name.includes(needle)) { return false; }
        const started = Date.parse(r.startedAt ?? '');
        return Number.isNaN(started) || started >= endMs - 10 * 60 * 1000;
      });
      return hit?.filePath ?? null;
    } catch {
      return null;
    }
  }

  /** Raw-IDB fallback read when the row is not in the signal yet. */
  private async getFromStore(id: string): Promise<IptvScheduledRecording | null> {
    try {
      const dbh = await this.db.open();
      if (!dbh || !this.db.hasStore(dbh, SCHEDULE_STORE)) { return null; }
      return await new Promise<IptvScheduledRecording | null>((resolve, reject) => {
        const tx = dbh.transaction(SCHEDULE_STORE, 'readonly');
        const rq = tx.objectStore(SCHEDULE_STORE).get(id);
        rq.onsuccess = () => resolve((rq.result as IptvScheduledRecording) ?? null);
        rq.onerror = () => reject(rq.error);
      });
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------
  // Notifications
  // ------------------------------------------------------------------

  /** Record an event in the in-app feed; mirror it to the OS when allowed. */
  private pushNotification(
    status: IptvRecordingNotification['status'],
    rec: Pick<IptvScheduledRecording, 'id' | 'showTitle' | 'channelName'>,
    detail?: string,
    fileName?: string | null,
    extra?: Partial<IptvRecordingNotification>,
  ): void {
    const n: IptvRecordingNotification = {
      tsMs: Date.now(), status, scheduleId: rec.id,
      showTitle: rec.showTitle, channelName: rec.channelName,
      detail: detail,
      fileName: fileName ?? null,
      ...extra,
    };
    // A KEYED notice replaces its own row: a starved index re-reports while
    // nothing changes, and three identical rows are a feed nobody can read.
    const previous = n.key
      ? this.notifications().find((row) => row.key === n.key)
      : undefined;
    const rest = previous
      ? this.notifications().filter((row) => row !== previous)
      : this.notifications();
    this.notifications.set([n, ...rest].slice(0, 50));
    // Still unread when the row it replaced had been READ: a new stall after the
    // last one was seen is news, not a refresh of something already dismissed.
    if (!previous || previous.tsMs <= this.systemNoticesReadAtMs) {
      this.unreadNotificationCount.update((c) => c + 1);
    }
    this.notifyOs(n);
    // Only the system half is written through: a recording event is about a
    // capture this page watched, and its own page shows the outcome.
    if (status === 'system') {
      this.persistSystemNotices();
    }
  }

  /**
   * The host's OTA limit when it is already reached, else null.
   *
   * Consulted BEFORE a start as well as after a refusal: a box whose encoder is
   * the bottleneck still has a free dongle, so the pipeline would happily begin
   * a second capture its CPU cannot carry — and only this side knows that.
   *
   * The limit is spent in UNITS when the shell reports them, priced for the
   * airing in hand (`rec`): on a one-HD-slot host a measured 480i subchannel
   * still fits beside another, and a slot count would refuse it before the
   * engine ever got the chance. `otaCapacity` (tuners capped by the encode
   * path) remains the answer for a shell too old to report units.
   */
  private async otaLimit(rec?: { streamUrl: string }): Promise<OtaLimit | null> {
    try {
      const health = await this.nativeMedia.healthSnapshot();
      if (!health) { return null; }
      const tuners = Number(health.tuners ?? 0);
      const capacity = Number(health.otaCapacity ?? 0) || tuners;
      const live = (health.sessions ?? []).filter((s) => s.kind === 'live').length;
      const units = Number(health.otaUnits ?? 0);
      const hdUnits = Number(health.otaHdUnits ?? 0);
      if (units > 0 && hdUnits > 0 && rec) {
        const used = Number(health.otaUnitsUsed ?? 0) || 0;
        const cost = otaStreamUnits(rec.streamUrl, hdUnits, health.otaProgramUnits);
        if (used + cost <= units) {
          return null;
        }
        return {
          capacity: Math.max(1, Math.floor(units / hdUnits)),
          tuners,
          units,
          usedUnits: used,
          costUnits: cost,
        };
      }
      return capacity > 0 && live >= capacity ? { capacity, tuners } : null;
    } catch {
      return null;
    }
  }

  /**
   * Hand a row back to 'scheduled' because the host is at its OTA limit: as
   * soon as a capture ends (or the user deletes one) the same airing records
   * mid-window, instead of being failed outright.
   */
  private async deferForOtaLimit(rec: IptvScheduledRecording, limit: OtaLimit): Promise<void> {
    rec.status = 'scheduled';
    rec.startedAtMs = null;
    // An SD-priced airing (measured 480i) is the honest explanation when the
    // box is between its slots: it will start where a full-HD one would not.
    const sdPriced =
      (limit.costUnits ?? 0) > 0 &&
      (limit.units ?? 0) > 0 &&
      (limit.costUnits ?? 0) < (limit.units ?? 0) &&
      (limit.usedUnits ?? 0) + (limit.costUnits ?? 0) > (limit.units ?? 0);
    const capacity = limit.capacity < limit.tuners
      ? `waiting for a free OTA slot: this machine records at most ${limit.capacity} OTA ${limit.capacity === 1 ? 'show' : 'shows'} at a time, and one is already running`
      : 'waiting for a free tuner: every tuner is busy with another recording';
    const reason = sdPriced
      ? `${capacity} (a 480i subchannel fills the gap smaller than a full-HD channel does)`
      : capacity;
    // The reason travels ON the row (the library and the Scheduled Recordings
    // modal print it), not only in the notification: a row that waits in
    // silence for its whole window is the report this exists to answer. The
    // start path clears it.
    rec.error = reason;
    await this.put(rec);
    await this.reload();
    this.pushNotification('deferred', rec, reason);
    this.armedTimer = setTimeout(() => void this.wake(), 30 * 1000);
  }

  /** Best-effort OS notification — never throws, silent when denied/unsupported. */
  private notifyOs(n: IptvRecordingNotification): void {
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') { return; }
      const body = n.status === 'system'
        ? (n.detail ?? n.showTitle)
        : n.status === 'started'
        ? `Now recording on ${n.channelName}`
        : n.status === 'completed'
          ? `Saved to your recordings`
          : n.status === 'conflict'
            ? `Choose which overlapping show to cancel: ${n.detail ?? 'not enough tuners'}`
            : (n.detail ?? n.status);
      const title = n.status === 'system' ? `⚠ ${n.showTitle}`
        : n.status === 'started' ? `⏺ ${n.showTitle}`
        : n.status === 'completed' ? `✓ ${n.showTitle} recorded`
        : n.status === 'duplicate' ? `⏭ ${n.showTitle} — already scheduled`
        : n.status === 'deferred' ? `⏳ ${n.showTitle} — waiting for a tuner`
        : n.status === 'conflict' ? `⚠ ${n.showTitle} — not enough tuners`
        : `⚠ ${n.showTitle} — ${n.status}`;
      const notification = new Notification(
        title,
        { body, tag: `iptv-rec-${n.scheduleId}-${n.status}`, icon: 'icons/icon-192x192.png' },
      );
      // Auto-dismiss informational ones; failures stay until clicked.
      if (n.status !== 'failed' && n.status !== 'missed' && n.status !== 'system') {
        setTimeout(() => notification.close(), 8000);
      }
      notification.onclick = () => {
        window.focus();
        notification.close();
        // Clicking a completed notification opens the recording.
        if (n.status === 'completed' && n.fileName) {
          try { (window as any).__playLocalRecording?.(n.fileName); } catch { /* ignore */ }
        }
      };
    } catch { /* notification API unavailable */ }
  }

  /**
   * A notice about the shell itself, not a recording — the bell keeps it with
   * an unread badge. The entity index is the case this exists for: every failed
   * analysis is parked six hours, so a worker that cannot get the model looks
   * exactly like a library with nothing new, and nothing raises an error.
   */
  noteSystemNotice(
    title: string,
    detail: string,
    opts: {
      target?: 'entities' | 'library';
      show?: string;
      atMs?: number;
      key?: string;
    } = {},
  ): void {
    const show = opts.show?.trim();
    const atMs = Number(opts.atMs ?? 0);
    this.pushNotification(
      'system',
      { id: 'system', showTitle: title, channelName: '' },
      detail,
      null,
      {
        target: opts.target ?? 'entities',
        show: show || undefined,
        atMs: atMs > 0 ? atMs : undefined,
        key: opts.key,
      },
    );
  }

  /**
   * Empty the feed, on the user's ask.
   *
   * The system half is written through to disk, so a bell the user cleared must
   * write the empty record too — otherwise a restart hands back the notices they
   * just dismissed, which reads as the Clear button not working.
   */
  clearNotifications(): void {
    this.notifications.set([]);
    this.unreadNotificationCount.set(0);
    this.systemNoticesReadAtMs = Date.now();
    this.persistSystemNotices();
  }

  /**
   * Forget ONE entry, on the user's ask.
   *
   * "Clear" takes the whole feed, and the system half is written through, so
   * without this the only way to be rid of last week's deploy notice was to
   * lose every row with it — including one the user still wanted. The row
   * OBJECT is the identity: a keyed notice replaces its row with a new object,
   * so a stale press cannot delete the notice that superseded it.
   */
  dismissNotification(target: IptvRecordingNotification): void {
    if (!this.notifications().includes(target)) { return; }
    this.notifications.set(this.notifications().filter((n) => n !== target));
    // Only a row that was still UNREAD leaves the badge lower: dismissing
    // something already seen changes nothing about how many are new.
    if (target.tsMs > this.systemNoticesReadAtMs) {
      this.unreadNotificationCount.update((c) => Math.max(0, c - 1));
    }
    if (target.status === 'system') { this.persistSystemNotices(); }
  }

  /** Called when the user opens the bell dropdown — clears the badge. */
  markNotificationsRead(): void {
    this.unreadNotificationCount.set(0);
    // Read-ness is part of the record, or a restart would resurrect the badge
    // for a notice the user already saw.
    this.systemNoticesReadAtMs = Date.now();
    this.persistSystemNotices();
  }

  /** Restore the persisted system notices; a corrupt record is no record. */
  private restoreSystemNotices(): void {
    try {
      const raw = localStorage.getItem(BELL_SYSTEM_KEY);
      if (!raw) { return; }
      const parsed = JSON.parse(raw) as {
        items?: IptvRecordingNotification[];
        readAtMs?: number;
      };
      const items = (parsed.items ?? [])
        .filter((n) => n && n.status === 'system' && Number.isFinite(n.tsMs))
        .slice(0, BELL_SYSTEM_MAX);
      if (items.length === 0) { return; }
      const readAt = Number(parsed.readAtMs ?? 0) || 0;
      this.notifications.set(items);
      // Restored AND unread — a notice from a previous run is exactly the kind
      // nobody would think to open the dropdown to look for.
      this.unreadNotificationCount.set(items.filter((n) => n.tsMs > readAt).length);
    } catch {
      // No storage, or a half-written record: the bell still fills as events
      // arrive, and nothing else depends on the file.
    }
  }

  /** Write the system half of the feed through (newest first, capped). */
  private persistSystemNotices(): void {
    try {
      const items = this.notifications()
        .filter((n) => n.status === 'system')
        .slice(0, BELL_SYSTEM_MAX);
      localStorage.setItem(
        BELL_SYSTEM_KEY,
        JSON.stringify({ items, readAtMs: this.systemNoticesReadAtMs }),
      );
    } catch {
      // A webview with no storage keeps the in-memory feed only.
    }
  }

  /** Request OS notification permission. MUST be called from a user gesture. */
  async requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
    try {
      if (typeof Notification === 'undefined') { return 'unsupported'; }
      if (Notification.permission !== 'default') { return Notification.permission; }
      return await Notification.requestPermission();
    } catch { return 'unsupported'; }
  }

  // ------------------------------------------------------------------
  // Storage (store-first: Tauri SQLite, IndexedDB fallback)
  // ------------------------------------------------------------------

  /** True when schedules are backed by the Tauri media store. */
  private get storeBacked(): boolean {
    return this.nativeMedia.available;
  }

  private async reload(): Promise<void> {
    const sequence = ++this.reloadSequence;
    if (this.storeBacked) {
      const [scheduleRows, ruleRows] = await Promise.all([
        this.nativeMedia.dvrSchedulesList(),
        this.nativeMedia.dvrSeriesList(),
      ]);
      // A slow poll can finish after the next one starts. Only discard it
      // if a newer response has already arrived, or a slow host never updates.
      if (sequence <= this.appliedReload) return;
      this.appliedReload = sequence;
      this.queueUnavailable.set(scheduleRows === null);
      if (scheduleRows !== null) {
        this.schedules.set(
          scheduleRows.map(fromStoreSchedule).sort((a, b) => b.startTimeMs - a.startTimeMs),
        );
        if (ruleRows !== null) this.seriesRules.set(ruleRows.map(fromStoreRule).sort((a, b) => a.createdAtMs - b.createdAtMs));
        this.loaded.set(true);
        await this.importIndexedDbOnce();
        return;
      }
      // A temporary outage must not replace the host queue with stale browser rows.
      return;
    }
    const [schedules, rules] = await Promise.all([
      this.getAll<IptvScheduledRecording>(SCHEDULE_STORE),
      this.getAll<IptvSeriesRule>(SERIES_STORE),
    ]);
    this.schedules.set(
      schedules.sort((a, b) => b.startTimeMs - a.startTimeMs)
    );
    this.seriesRules.set(rules.sort((a, b) => a.createdAtMs - b.createdAtMs));
    this.loaded.set(true);
  }

  /**
   * Pre-store IndexedDB rows are imported into the store once, the first
   * time it is reachable — matching the podcast/feed subscription import
   * contract. Guarded by a per-browser localStorage flag so an empty store
   * is never repeatedly re-seeded from a stale local copy.
   */
  private async importIndexedDbOnce(): Promise<void> {
    if (this.importDone()) { return; }
    try {
      const [schedules, rules] = await Promise.all([
        this.getAll<IptvScheduledRecording>(SCHEDULE_STORE),
        this.getAll<IptvSeriesRule>(SERIES_STORE),
      ]);
      for (const rule of rules) {
        await this.nativeMedia.dvrSeriesEnable(rule.key, rule.stationId, rule.showTitle);
        if (!rule.enabled) {
          await this.nativeMedia.dvrSeriesSetEnabled(rule.key, false);
        }
      }
      for (const rec of schedules) {
        await this.nativeMedia.dvrScheduleCreate(toStoreSchedule(rec));
      }
      this.markImportDone();
      if (schedules.length > 0 || rules.length > 0) {
        await this.reload();
      }
    } catch {
      // Import is best-effort; retry on the next reload while unflagged.
    }
  }

  private importDone(): boolean {
    try { return localStorage.getItem(DVR_IMPORT_KEY) === '1'; } catch { return true; }
  }

  private markImportDone(): void {
    try { localStorage.setItem(DVR_IMPORT_KEY, '1'); } catch { /* ignore */ }
  }

  private async openDb(): Promise<IDBDatabase> {
    const db = await this.db.open();
    if (!db || !this.db.hasStore(db, SCHEDULE_STORE)) {
      db?.close();
      throw new Error('Local IPTV schedule storage is unavailable in this browser');
    }
    return db;
  }

  private async getAll<T>(storeName: string): Promise<T[]> {
    const db = await this.openDb();
    try {
      return await new Promise<T[]>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result as T[]);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  private async put(value: IptvScheduledRecording | IptvSeriesRule): Promise<void> {
    if ('key' in value && 'showTitle' in value) {
      await this.putSeries(value);
      return;
    }
    if (this.storeBacked) {
      const ok = await this.nativeMedia.dvrScheduleCreate(toStoreSchedule(value));
      if (ok) return;
      await this.reload();
      throw new Error('The recording server did not confirm the change. Check the queue before retrying.');
    }
    await this.putInto(SCHEDULE_STORE, value);
  }

  private async putSeries(value: IptvSeriesRule): Promise<void> {
    if (this.storeBacked) {
      const ok = await this.nativeMedia.dvrSeriesEnable(value.key, value.stationId, value.showTitle);
      if (ok && value.enabled) { return; }
      if (ok) {
        await this.nativeMedia.dvrSeriesSetEnabled(value.key, false);
        return;
      }
    }
    await this.putInto(SERIES_STORE, value);
  }

  private async putInto(storeName: string, value: unknown): Promise<void> {
    const db = await this.openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value as any);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  private async deleteFromStore(storeName: string, key: string): Promise<void> {
    if (this.storeBacked) {
      const ok = storeName === SERIES_STORE
        ? await this.nativeMedia.dvrSeriesDelete(key)
        : await this.nativeMedia.dvrScheduleDelete(key);
      if (ok) { return; }
    }
    const db = await this.openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
}

// ----------------------------------------------------------------------------
// Store row ↔ local row mappers (Rust store's snake_case shapes)
// ----------------------------------------------------------------------------

/** Local schedule row → Rust store row (dvr_schedules shape). */
function toStoreSchedule(rec: IptvScheduledRecording): DvrScheduleRow {
  return {
    id: rec.id,
    station_id: rec.stationId,
    program_id: rec.programId,
    show_title: rec.showTitle,
    episode_title: rec.episodeTitle ?? null,
    description: rec.description ?? null,
    channel_name: rec.channelName,
    stream_url: rec.streamUrl,
    start_time_ms: rec.startTimeMs,
    end_time_ms: rec.endTimeMs,
    created_at_ms: rec.createdAtMs,
    status: rec.status,
    series_key: rec.seriesKey ?? null,
    file_path: rec.fileName ?? null,
    size_bytes: null,
    error: rec.error ?? null,
  };
}

/** Rust store row (dvr_schedules shape) → local schedule row. */
function fromStoreSchedule(row: DvrScheduleRow): IptvScheduledRecording {
  return {
    id: row.id,
    stationId: row.station_id,
    programId: row.program_id,
    showTitle: row.show_title,
    episodeTitle: row.episode_title ?? undefined,
    description: row.description ?? undefined,
    channelName: row.channel_name,
    streamUrl: row.stream_url,
    startTimeMs: row.start_time_ms,
    endTimeMs: row.end_time_ms,
    createdAtMs: row.created_at_ms,
    status: row.status as IptvScheduleStatus,
    seriesKey: row.series_key,
    // The engine writes the FULL capture path into file_path; the UI (and
    // the OPFS branch) display the bare file name.
    fileName: row.file_path?.split(/[\\/]/).pop() ?? null,
    error: row.error,
    startedAtMs: null,
    // The shell's judgement, not a re-match of the error text here: an AC-3
    // refusal also ends in a kill note, and only the signature table orders
    // those. A row the shell did not classify is not an outside stop.
    stoppedOutside: row.stoppedOutside === true,
    cause: row.cause ?? null,
  };
}

/** Local series rule → Rust store row (series_rules shape). */
function toStoreRule(rule: IptvSeriesRule): DvrSeriesRuleRow {
  return {
    key: rule.key,
    station_id: rule.stationId,
    show_title: rule.showTitle,
    enabled: rule.enabled,
    created_at_ms: rule.createdAtMs,
  };
}

/** Rust store row (series_rules shape) → local series rule. */
function fromStoreRule(row: DvrSeriesRuleRow): IptvSeriesRule {
  return {
    key: row.key,
    stationId: row.station_id,
    showTitle: row.show_title,
    enabled: row.enabled,
    createdAtMs: row.created_at_ms,
  };
}
