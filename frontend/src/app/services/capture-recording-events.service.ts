import { Injectable, computed, effect, inject } from '@angular/core';
import { Router } from '@angular/router';

import { NativeMediaService } from './native-media.service';
import type { RadioMetaEvent } from './native-media.service';
import { IptvRecordingSchedulerService } from './iptv-recording-scheduler.service';
import { BrowserCapabilitiesService } from './browser-capabilities.service';
import { WebcodecsHlsRecordingService } from './webcodecs-hls-recording.service';
import { CaptureToastService } from './capture-toast.service';

/** Format bytes for toast detail lines (KB/MB/GB). */
function formatBytes(bytes: number): string {
  if (bytes <= 0) { return '0 B'; }
  if (bytes < 1024 * 1024) { return `${Math.max(1, Math.round(bytes / 1024))} KB`; }
  if (bytes < 1024 * 1024 * 1024) { return `${(bytes / (1024 * 1024)).toFixed(1)} MB`; }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Format a duration in seconds as m:ss / h:mm:ss. */
function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Fan-in for capture lifecycle events → the shared toast stack. Instantiated
 * once in the app shell; every engine reports here:
 *
 *  - Native media sessions (radio record / IPTV record in the desktop shell):
 *    `media://finished` via NativeMediaService. Started toasts are raised
 *    optimistically by the components that start the session.
 *  - EPG-scheduled recordings (both engines): IptvRecordingSchedulerService's
 *    notification feed — same events the bell dropdown shows, now also
 *    surfaced as toasts instead of OS-only notifications.
 *  - Browser IPTV recording (WebCodecs→OPFS): WebcodecsHlsRecordingService
 *    signals, so PWA users get the same save/failure feedback.
 *  - OTA HD Radio now-playing (`radio://meta` from nrsc5): song changes
 *    surface as toasts app-wide; the radio page itself is suppressed since
 *    its dial already shows the same line on screen.
 *
 * One place owns dedup + wording so the engines stay consistent.
 */
@Injectable({ providedIn: 'root' })
export class CaptureRecordingEventsService {
  private nativeMedia = inject(NativeMediaService);
  private router = inject(Router);
  private scheduler = inject(IptvRecordingSchedulerService);
  private capabilities = inject(BrowserCapabilitiesService);
  private webcodecs = inject(WebcodecsHlsRecordingService);
  private toasts = inject(CaptureToastService);

  /** Set once the wiring effects are registered (app shell constructor). */
  readonly wired = computed(() => this.wiredFlag);
  private wiredFlag = false;

  /**
   * `car://matches` → one bell row naming the cars a watch found.
   *
   * One row per burst, keyed, because a watch that finds five cars is one piece
   * of news and the next pass replaces it rather than stacking beside it.
   */
  private async watchCarMatches(): Promise<void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      await listen<import('../models/car-shopper.model').CarMatchesNotice>(
        'car://matches',
        (event) => {
          const notice = event.payload;
          if (!notice || !notice.total) {
            return;
          }
          const named = (notice.watches ?? [])
            .map(
              (row) =>
                `${row.count}${row.titles?.length ? ` (${row.titles.join(', ')})` : ''} for “${row.label}”`,
            )
            .join('; ');
          this.scheduler.noteSystemNotice(
            notice.total === 1 ? 'A car matched your watch' : `${notice.total} cars matched your watches`,
            `${named}. Kept in the car shopper — open it to see them.`,
            { key: 'car-matches' },
          );
        },
      );
    } catch {
      // A browser has no shell and holds no watches: there is nothing to hear.
    }
  }

  /**
   * `grocery://deals` → one bell row naming the offers a background pass found.
   *
   * A grocery history's whole use is being told when the shelf is under what was
   * paid, and the page that would show it is never open at the moment it
   * matters. The shell only announces an offer it has not announced in the last
   * month, so this event IS the news rather than a timer.
   */
  private async watchGroceryDeals(): Promise<void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      await listen<import('../models/kroger.model').GroceryDealNotice>(
        'grocery://deals',
        (event) => {
          const notice = event.payload;
          if (!notice || !notice.total) {
            return;
          }
          const items = notice.items ?? [];
          const named = items
            .slice(0, 3)
            .map((item) => {
              const now = item.current === null ? '' : `$${item.current.toFixed(2)}`;
              const was = item.lastPaid === null ? '' : ` (was $${item.lastPaid.toFixed(2)})`;
              return `${item.description} ${now}${was}`.replace(/\s+\(/, ' (');
            })
            .join(', ');
          const more = items.length > 3 ? ` and ${items.length - 3} more` : '';
          this.scheduler.noteSystemNotice(
            notice.total === 1
              ? 'A deal on something you buy often'
              : `${notice.total} deals on things you buy often`,
            `${named}${more} at the store that sold them. Kept in the grocery page — open it to see them.`,
            { key: 'grocery-deals' },
          );
        },
      );
    } catch {
      // A browser has no shell and keeps no history: there is nothing to hear.
    }
  }

  /**
   * `youtube://new` → one bell row naming the uploads a follow found.
   *
   * Following a channel happens on THIS box (a local row, no Google account), and
   * the page that would show a new upload is never open at the moment it arrives
   * — so the bell is the only surface that can keep the promise. One row per
   * burst, keyed, because a channel's launch day is one piece of news rather
   * than six; the shell's own wording names the profile that follows it, since
   * the follow list is per profile and the bell is not.
   */
  private async watchYoutubeUploads(): Promise<void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      await listen<import('../models/youtube.model').YoutubeNewNotice>(
        'youtube://new',
        (event) => {
          const notice = event.payload;
          if (!notice || !notice.total) {
            return;
          }
          const channels = notice.channels ?? [];
          const named = channels
            .slice(0, 2)
            .map((row) =>
              row.titles?.length
                ? `${row.title}: “${row.titles[0]}”`
                : `${row.title} (${row.count} new)`,
            )
            .join('; ');
          const more = channels.length > 2 ? ` and ${channels.length - 2} more` : '';
          const whose = (notice.profileName ?? '').trim()
            ? ` Followed in profile “${notice.profileName.trim()}”.`
            : '';
          this.scheduler.noteSystemNotice(
            notice.total === 1
              ? 'A channel you follow posted'
              : `${notice.total} new videos from channels you follow`,
            `${named}${more}. Kept on this box — open the YouTube page to watch.${whose}`,
            { key: 'youtube-new' },
          );
        },
      );
    } catch {
      // A browser has no shell and follows nothing: there is nothing to hear.
    }
  }

  /**
   * `adsb://dongle` → one bell row when the SDR comes back on the USB bus.
   *
   * The tracker and the tuner both read `dongle: absent` while the stick is
   * off the bus, and About's SDR USB link row counts the drops — but the
   * moment it is usable again is the fact that changes what a person does next,
   * and nothing is watching the bus for it. The shell only emits after a real
   * absence (a re-enumerating hub blinks constantly), so this event IS the news
   * rather than a timer, and the row is keyed so a stick that drops twice in an
   * evening keeps one line instead of stacking two.
   */
  private async watchDongleReturn(): Promise<void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      await listen<import('../models/adsb.model').AdsbDongleReturn>(
        'adsb://dongle',
        (event) => {
          const back = event.payload;
          if (!back) {
            return;
          }
          const minutes = Math.round((back.absentSecs ?? 0) / 60);
          const away = minutes >= 1 ? ` after about ${minutes} min off the bus` : '';
          this.scheduler.noteSystemNotice(
            'The SDR is back on the USB bus',
            `${back.product} re-enumerated on usb ${back.port}${away}. The aircraft tracker and the tuner can use it again — if it keeps dropping, the cable or port is the suspect and About → TV Tuner Admin names the drops.`,
            { key: 'adsb-dongle' },
          );
        },
      );
    } catch {
      // A browser has no shell and no SDR: there is nothing to hear.
    }
  }

  wire(): void {
    if (this.wiredFlag) {
      return;
    }
    this.wiredFlag = true;

    // --- Desktop shell: native media sessions (media://finished) ----------
    if (this.nativeMedia.available) {
      this.nativeMedia.ensureSessionEvents();
      // OTA HD Radio PSD feed → now-playing toasts. The radio page listens
      // to the same events for its dial; the listeners are independent.
      void this.nativeMedia.onRadioMeta((meta) => this.onHdMeta(meta));
      // The entity index is the one background worker that raises NO error when
      // it stops: every failed analysis is parked six hours, so a stalled index
      // looks exactly like a library with nothing new. The shell notices the
      // calendar itself and says so once a day — the bell, where "something
      // happened while you were not looking" is already kept (bench 2026-11-04).
      void this.nativeMedia.onEntitiesStalled?.((stall) => {
        // Two different silences, one bell. `failed` is a parked queue: the
        // analyses WERE attempted, each was parked six hours, so nothing is
        // being retried. `starved` is worse to diagnose and just as quiet —
        // nothing failed because no turn was ever taken, while the sources
        // wait. Either way the library reads as "no new stories", so the bell
        // is the only surface that can say otherwise.
        const count = stall.failed ?? 0;
        const backlog = stall.backlog ?? 0;
        const hours = stall.lastDoneMs
          ? Math.round((Date.now() - stall.lastDoneMs) / 3_600_000)
          : 0;
        const holders = stall.holders ?? [];
        const attached = holders.length
          ? `; ${holders.join(', ')} ${holders.length === 1 ? 'is' : 'are'} attached to this Ollama`
          : '';
        const detail =
          stall.reason === 'starved'
            ? `${backlog} source${backlog === 1 ? '' : 's'} waiting and nothing analysed for ${hours >= 1 ? `${hours} h` : 'over an hour'}${attached} — the model has had no turn for the index`
            // A PARKED queue is where another device holding the model is the
            // explanation as much as a starved one: the turns were attempted,
            // each came back with an error, and the same GPU work is the usual
            // reason. The names belong on this line too, or the bell reports a
            // symptom and hides its cause.
            : `nothing analysed for 2 days while ${count} source${count === 1 ? '' : 's'} wait for the model${attached} — ${stall.lastError || 'it did not answer'}`;
        // One row, kept current: the worker re-reports the same stall until the
        // queue moves, and a bell listing it once a day is a bell with nothing
        // else in it.
        this.scheduler.noteSystemNotice('Entity index stalled', detail, { key: 'entities-stall' });
      });
      // A scheduled airing the PROVIDER keeps freezing is the one recording
      // failure that is neither the box's fault nor a dead feed: the playlist
      // answers 200 and never advances, the shell restarts it, and the minutes
      // are lost while the programme is STILL ON. The row carries the sentence,
      // but nobody reads rows during the evening - so the bell says it now, and
      // points at the library where the capture it is costing will appear.
      void this.nativeMedia.onDvrStarved?.((starved) => {
        const kills = starved.kills ?? 2;
        const each = starved.minutesPerRestart;
        const detail =
          `${starved.title ?? 'A scheduled recording'} has been restarted ${kills} times — its stream froze and the provider kept answering.`
          + (each ? ` Each restart costs about ${Math.max(1, Math.round(each))} minutes of the airing.` : '')
          + ' It is still recording the rest, and the library row says which.';
        this.scheduler.noteSystemNotice('Recording starved', detail, {
          target: 'library',
          show: starved.title,
          key: `starved:${starved.scheduleId ?? starved.title ?? 'airing'}`,
        });
      });
      // A nightly job waits for a QUIET box, so a machine that records all
      // evening defers all of it in silence — the feed summaries simply stop
      // moving, with no error anywhere. The shell's watchdog names a job that
      // has waited a whole day, once a day, and this is the same bell the
      // entity stall uses: the surface for "this happened while nobody was
      // looking". Nothing is lost, so the row says so rather than alarming.
      void this.nativeMedia.onScheduleStarved?.((starved) => {
        const jobs = starved.jobs ?? [];
        if (!jobs.length) {
          return;
        }
        const hours = (since: number) =>
          `${Math.max(1, Math.round((Date.now() - since) / 3_600_000))} h`;
        const named = jobs
          .slice(0, 3)
          .map((job) => `${job.label} (waiting ${hours(job.waitingSinceMs)})`)
          .join('; ');
        const more = jobs.length > 3 ? ` and ${jobs.length - 3} more` : '';
        this.scheduler.noteSystemNotice(
          'Nightly work is waiting for a quiet box',
          `${named}${more} — the box has not been idle for ${starved.afterHours ?? 24} h, so the background work has not run. Nothing is lost: it runs the next time the box is quiet, and About → Media health shows the windows.`,
          { key: 'schedule-starved' },
        );
      });
      // A car watch is a background promise ("tell me when one turns up") and
      // the page that would show it is usually not open, so the bell is the only
      // surface that can keep it — the same shape the entity stall uses. It is
      // fired by the shell's worker, which spends one Auto.dev lookup per pass.
      void this.watchCarMatches();
      // The grocery history's background pass rings the same bell when a
      // product bought often is cheaper than what this box paid for it.
      void this.watchGroceryDeals();
      // A followed YouTube channel is the same promise with a free price tag: the
      // shell polls the public uploads feed, so this costs no quota and needs no
      // account — and the notice it files names the profile that follows it.
      void this.watchYoutubeUploads();
      // The SDR leaving the USB bus is silent in every other surface EXCEPT the
      // tracker's own status line, and its return is the moment a person can do
      // something about it — the bell is the only place that says so.
      void this.watchDongleReturn();
      // Injection context for effect(): wire() runs from the app shell
      // constructor.
      effect(() => {
        const fin = this.nativeMedia.lastSessionFinished();
        if (!fin || !fin.success) {
          if (fin && !fin.success) {
            this.toasts.pushGrouped(`native:${fin.channel}:${fin.sessionId}`, {
              tone: 'error',
              title: `${fin.title} — capture failed`,
              detail: fin.error ?? 'The recorder exited early; nothing was saved.',
            });
          }
          return;
        }
        if (fin.kind === 'live') {
          return; // ephemeral tuner playlists are never user-facing
        }
        this.toasts.pushGrouped(`native:${fin.channel}:${fin.sessionId}`, {
          tone: 'success',
          title: `${fin.title} saved`,
          detail: `${formatDuration(fin.durationSeconds)} · ${formatBytes(fin.sizeBytes)} · recordings library`,
          // Native captures live on disk (not OPFS) — the Play hook can't
          // reach them, so route to the Recordings page instead.
          action: { kind: 'open-library', label: 'Open library' },
        });
      });
      // NB: no early return — scheduled captures in the shell report through
      // the scheduler feed below (dvr:// events), manual captures through
      // media://finished above. The two event streams never overlap.
    }

  // --- EPG-scheduled recordings (native mirror + browser engine) --------
    effect(() => {
      const notifications = this.scheduler.notifications();
      const latest = notifications[0];
      if (!latest || this.lastSchedulerTs === latest.tsMs) {
        return;
      }
      this.lastSchedulerTs = latest.tsMs;
      const label = latest.showTitle || latest.channelName;
      // One key per schedule+status transition family: the "started" toast
      // morphs into "saved"/"failed" in place instead of stacking a second
      // toast for the same airing.
      const groupKey = `sched:${latest.scheduleId}`;
      if (latest.status === 'started') {
        this.toasts.pushGrouped(groupKey, {
          tone: 'success',
          title: `Recording ${label}`,
          detail: `Scheduled capture started on ${latest.channelName}`,
        });
      } else if (latest.status === 'completed') {
        this.toasts.pushGrouped(groupKey, {
          tone: 'success',
          title: `${label} saved`,
          detail: 'Scheduled recording saved to your recordings',
          // Recording files live in OPFS (playable via the hook).
          action: { kind: 'play-opfs', label: 'Play', fileName: latest.fileName ?? undefined },
        });
      } else if (latest.status === 'failed' || latest.status === 'missed') {
        this.toasts.pushGrouped(groupKey, {
          tone: 'error',
          title: `${label} — ${latest.status}`,
          detail: latest.detail ?? 'The scheduled recording did not complete.',
        });
      }
    });

    // --- Browser IPTV recording (WebCodecs→OPFS) --------------------------
    if (this.capabilities.iptvRecording) {
      let wasRecording = false;
      effect(() => {
        const recording = this.webcodecs.isRecording();
        const fileName = this.webcodecs.outputFileName();
        const error = this.webcodecs.lastError();
        if (wasRecording && !recording) {
          // Recording just ended. outputFileName still holds the finished
          // file; lastError distinguishes a real failure from a save.
          const groupKey = `webcodecs:${this.webcodecs.outputFileName() ?? 'session'}`;
          if (error && !fileName) {
            this.toasts.pushGrouped(groupKey, { tone: 'error', title: 'Recording failed', detail: error });
          } else if (fileName) {
            this.toasts.pushGrouped(groupKey, {
              tone: 'success',
              title: 'Recording saved',
              detail: `${fileName} · browser storage`,
              action: { kind: 'play-opfs', label: 'Play', fileName },
            });
          }
        }
        wasRecording = recording;
      });
    }
  }

  private lastSchedulerTs = 0;

  // --------------------------------------------------------------------
  // HD Radio now-playing (radio://meta events)
  // --------------------------------------------------------------------
  // nrsc5 announces the station name (SIS, once per tune) and song/artist
  // (PSD, on every track change) for HD Radio sessions — including
  // recordings, which outlive the radio page. Each song change becomes one
  // toast per session (update-in-place via the group key); repeats of the
  // current song and same-screen radio-page views are suppressed.
  private hdMetaSession = '';
  private hdChannel = '';
  private hdArtistName = '';
  private hdNowPlaying = '';
  /** Session+song of the last announcement (dedups PSD repeats). */
  private hdTrackKey = '';
  /** The still-open song toast (key/title/push time) for late artists. */
  private hdCurrentGroupKey: string | null = null;
  private hdCurrentTitle = '';
  private hdSongPushedAt = 0;

  /** Fan one radio://meta event into the toast stack (song changes only). */
  private onHdMeta(meta: RadioMetaEvent): void {
    if (meta.sessionId !== this.hdMetaSession) {
      // Fresh tune/record: last session's artist must not bleed into the
      // first song toast; its toast, if any, ages out on its own timer.
      this.hdMetaSession = meta.sessionId;
      this.hdChannel = '';
      this.hdArtistName = '';
      this.hdCurrentGroupKey = null;
    }
    if (meta.field === 'name') {
      this.hdChannel = meta.value;
      return; // static SIS id — never toasted on its own
    }
    if (meta.field === 'artist') {
      this.hdArtistName = meta.value;
      this.foldArtistIntoToast(meta.value);
      return;
    }
    if (meta.field !== 'song' || !meta.value) {
      return;
    }
    const trackKey = `${meta.sessionId}:${meta.value}`;
    const changed = trackKey !== this.hdTrackKey;
    const onRadioPage = this.router.url.startsWith('/radio');
    this.hdTrackKey = trackKey;
    this.hdNowPlaying = meta.value;
    if (!changed || onRadioPage) {
      // Repeats of the current song are no-ops; the radio page's dial
      // already shows this line on screen — don't double-surface it.
      return;
    }
    const artist = this.hdArtistName.trim();
    const station = this.hdChannel.trim() || 'HD Radio';
    this.hdCurrentGroupKey = `hd-meta:${meta.sessionId}`;
    this.hdCurrentTitle = station;
    this.hdSongPushedAt = Date.now();
    this.toasts.pushGrouped(this.hdCurrentGroupKey, {
      tone: 'success',
      title: station,
      detail: artist ? `${meta.value} — ${artist}` : meta.value,
      action: { kind: 'open-radio', label: 'Open radio' },
    });
  }

  /** Fold a late-arriving artist into the still-open song toast. */
  private foldArtistIntoToast(artistRaw: string): void {
    const artist = artistRaw.trim();
    const key = this.hdCurrentGroupKey;
    if (!artist || !key || Date.now() - this.hdSongPushedAt > 7000) {
      return; // no open toast (or too late to matter) — state only
    }
    this.toasts.pushGrouped(key, {
      tone: 'success',
      title: this.hdCurrentTitle,
      detail: `${this.hdNowPlaying} — ${artist}`,
      action: { kind: 'open-radio', label: 'Open radio' },
    });
  }
}
