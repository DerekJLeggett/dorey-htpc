import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';

import { EqualizerComponent } from '../equalizer/equalizer.component';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { RadioPlayerService } from '../../services/radio-player.service';
import { ArtistInfoService, type ArtistInfo } from '../../services/artist-info.service';
import { WikimediaService, type StationInfo } from '../../services/wikimedia.service';
import { SongIdentifyService } from '../../services/song-identify.service';
import { NativeBridgeService, type OllamaTaskKind } from '../../services/native-bridge.service';
import { artistSearchUrl, songSearchUrl } from '../../services/song-links.util';
import { enrichmentHoldDecision, enrichmentSettleDecision, ENRICHMENT_EMPTY_GRACE_MS } from '../../services/enrichment-hold.util';
import { lastCues, vttSeconds, type CaptionCue } from '../../services/radio-captions.util';

/**
 * The Radio page's SINGLE now-playing bar — internet streams and the OTA
 * tuner both render through it (whichever holds RadioPlayerService):
 * station name, album art, the song/artist link shelf, an equalizer on the
 * active audio element, and per-source controls (play/pause vs. the OTA HD
 * subchannel row).
 *
 * The bar is also ENRICHED: an expandable detail panel gets the song's
 * album artwork (iTunes lookup) plus the artist's photo and bio (Wikipedia
 * REST) through ArtistInfoService, and a live voice-to-text transcript
 * shows the whisper ST cues (RadioPlayerService.sttCues — fed by whichever
 * source holds the player: the internet-stream capture or the OTA tuner's
 * session daemon).
 *
 * The internet <audio> element itself stays in RadioBrowserComponent (its
 * stall/recovery wiring lives there) and is projected into the
 * `[np-audio-host]` slot; the equalizer binds through the service's
 * published element refs. Mounted wherever radio plays — the Radio page
 * AND About → Tuner Admin.
 */
@Component({
  selector: 'app-radio-now-playing',
  standalone: true,
  imports: [CommonModule, EqualizerComponent, ProxiedArtworkDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './radio-now-playing.component.html',
  styleUrls: ['./radio-now-playing.component.css'],
})
export class RadioNowPlayingComponent {
  readonly player = inject(RadioPlayerService);
  private readonly artistInfo = inject(ArtistInfoService);
  private readonly wikimedia = inject(WikimediaService);
  private readonly songIdentify = inject(SongIdentifyService);
  private readonly bridge = inject(NativeBridgeService);

  /**
   * Enriched detail panel (art + bio + link shelf): OPEN by default — the
   * enrichment is the bar's showpiece, so hiding it is a per-playback
   * choice ("Hide" collapses for this station/source; the next claim
   * opens it again).
   */
  private readonly detailHiddenByUser = signal(false);
  readonly detailOpen = computed(() => !this.detailHiddenByUser());
  toggleDetail(): void {
    this.detailHiddenByUser.update((v) => !v);
  }

  /** Viewport coords of the open art context menu (null = closed). */
  readonly logoMenu = signal<{ x: number; y: number } | null>(null);

  /**
   * Right-click the now-playing art: OTA stations keep cycling art through
   * the session, and HD Radio's logo-ish station images are worth pinning —
   * offer "Set as station logo" (persisted by the OTA component's control).
   * Native right-click menus on the webview don't include it, so this is a
   * lightweight in-app menu; other sources fall through to the default menu.
   */
  onArtContextMenu(event: MouseEvent): void {
    const np = this.player.nowPlaying();
    if (!np || np.source !== 'ota' || !np.controls.setLogo) {
      return; // internet art stays a plain image
    }
    event.preventDefault();
    const x = Math.min(event.clientX, window.innerWidth - 190);
    const y = Math.min(event.clientY, window.innerHeight - 60);
    this.logoMenu.set({ x, y });
  }

  applySetLogo(): void {
    this.player.nowPlaying()?.controls.setLogo?.();
    this.closeLogoMenu();
  }

  closeLogoMenu(): void {
    this.logoMenu.set(null);
  }

  /** Any click outside the menu dismisses it; Escape too. */
  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.logoMenu() !== null) {
      this.closeLogoMenu();
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.closeLogoMenu();
  }

  // ── Enrichment: album art + artist photo + bio ─────────────────────────
  /**
   * The enrichment for the CURRENT song/artist pair (null while nothing
   * loaded or nothing to load). The effect below fetches on every song/
   * artist change with a small debounce so a fast ICY ticker (or a scan
   * through HD subchannels... song changes every ~3 min) doesn't fire a
   * catalog request per tick, and only the latest pair's result wins.
   */
  readonly artistInfoState = signal<ArtistInfoLoaded>({ info: null, loading: false });
  private artistInfoToken = 0;

  /**
   * Artist-level enrichment retained across track metadata turbulence:
   * ads and station promos rewrite PSD/ICY metadata MID-SONG (the artist
   * field often goes blank or becomes the station name), and wiping on
   * every song/artist change never restored — the ad pair catalogs to
   * nothing. The rules in `enrichment-hold.util` decide when to hold;
   * here the retained artist and its settled lookup live.
   */
  private lastArtistKey = '';
  private retainedArtist: { key: string; info: ArtistInfo } | null = null;
  /** The time-boxed blank commit for unknown-artist settles (an ad with a
   *  real-name artist catalogs to nothing; the retained panel survives a
   *  grace window first). Superseded by any newer effect run via token. */
  private pendingEmptyTimer: ReturnType<typeof setTimeout> | null = null;

  /** Normalized artist/station-name key (trim + lowercase). */
  private static metaKey(value: string | undefined | null): string {
    return (value ?? '').trim().toLowerCase();
  }

  /** Album art for the bar's main slot: the source's own art first (station
   *  logo / HD album art), the catalog's track artwork as the fill-in. */
  readonly displayArt = computed(() => {
    const np = this.player.nowPlaying();
    return np?.artUrl || this.artistInfoState().info?.songArtwork || null;
  });

  /** Rolling transcript tail for the voice-to-text panel (5–6 cues). */
  readonly sttStrip = computed(() => lastCues(this.player.sttCues().slice(), 6));

  /** The transcript's scrollable cue box (pinned to the newest cue below). */
  private readonly sttCuesBoxRef = viewChild<ElementRef<HTMLDivElement>>('sttCuesBox');

  // ── Song line: real metadata first, caption-identified fallback ────────
  /**
   * Many feeds don't carry titles at all — the bar then reads WHAT IS
   * PLAYING from the whisper transcript (sung lyrics → LRCLIB match,
   * `song-identify.service`). Real broadcast metadata always wins: the
   * identified pair lives in the service-level `songIdentity` and is
   * never written into the snapshot, so the OTA fan-in and ICY polls
   * can't fight it.
   */
  readonly effectiveSong = computed(
    () => this.player.nowPlaying()?.song?.trim() || this.player.songIdentity()?.title || '');
  readonly effectiveArtist = computed(
    () => this.player.nowPlaying()?.artist?.trim() || this.player.songIdentity()?.artist || '');
  /** Provenance for the song line: set when it came from captions. */
  readonly identified = computed(() => {
    const np = this.player.nowPlaying();
    return np?.song ? null : this.player.songIdentity();
  });

  /**
   * Candidate lyric lines for one identification probe. The transcript is
   * segmented into "runs" (cues less than 8 s apart — a song's phrases are
   * sung continuously) and the three longest lines of the CURRENT run win,
   * longest-first: a long distinctive line separates songs far better
   * than interjections like "yeah".
   */
  private static cueCandidates(cues: CaptionCue[]): string[] {
    const texts: string[] = [];
    for (let i = cues.length - 1; i >= 0; i--) {
      const start = vttSeconds(cues[i].start);
      if (Number.isFinite(start) && i < cues.length - 1) {
        const end = vttSeconds(cues[i].end);
        if (Number.isFinite(end) && vttSeconds(cues[i + 1].start) - end > 8) {
          break; // a time gap ≥ a phrase: previous song-run ended above
        }
      }
      texts.push(cues[i].text.replace(/\s+/g, ' ').trim());
    }
    return texts.reverse().sort((a, b) => b.length - a.length).slice(0, 3);
  }

  /**
   * Non-vocal-music indicator: once captions have flowed at all (so the
   * pipeline is past its whisper warm-up) and the transcript has gone
   * quiet for a couple of minutes while ST is live, the station is very
   * likely playing music without an identifiable vocal — plenty pure
   * instrumental windows (fuzzed as "no speech" by the daemon's VAD).
   * A ticking signal re-evaluates the wall-clock test every 10 s while
   * the transcript lives.
   */
  private readonly sttTick = signal(0);
  private lastCueArrivalAt = 0;
  readonly musicLikely = computed(() => {
    this.sttTick();
    if (!this.player.sttActive() || this.player.sttCues().length === 0) {
      return false;
    }
    return Date.now() - this.lastCueArrivalAt > 100_000;
  });

  /** Has anything to say in the detail panel (song, artist, or bio)? */
  readonly hasDetailContent = computed(
    () => !!(this.effectiveSong() || this.effectiveArtist()));

  // ── Station card: the encyclopedia's take on the claimed station ───────
  /**
   * Station-level metadata (article extract, official site, Wikipedia link)
   * is separate from the song enrichment: it answers "what am I listening
   * to?" when no song is tagged, and it keeps working through ad breaks
   * that blank the artist fields. Keyed by source + station name, so an HD
   * subchannel or an internet/OTA switch re-resolves (the cache inside
   * WikimediaService absorbs the repeats).
   */
  readonly stationInfoState = signal<{ info: StationInfo | null; loading: boolean }>({
    info: null,
    loading: false,
  });
  private stationInfoToken = 0;
  private lastStationKey = '';

  constructor() {
    // ── Automatic caption-based identification (LRCLIB lyric match) ──
    // Runs while ST is live, the station's own metadata is silent, and the
    // transcript carries a candidate lyric run. One probe per cue-update
    // at most (the service rate-limits and negative-caches internally, so
    // DJ chatter has no catalog cost). Real metadata never gets touched.
    let identifying = false;
    effect(() => {
      const np = this.player.nowPlaying();
      const active = this.player.sttActive();
      const cues = this.player.sttCues().slice();
      if (this.player.songIdentity() !== null && (np?.song || !active)) {
        // Real metadata landed, or the ST feed is gone: the fallback must
        // not outlive its evidence window.
        this.player.songIdentity.set(null);
      }
      if (!np || np.song || !active || cues.length === 0 || identifying) {
        return;
      }
      // An ad/proxy holds the enrichment while the artist field is junk —
      // matching AD SPEECH against LRCLIB lyrics buys nothing (the service
      // negative-caches misses, dial-rate-limits engines) and can pin a
      // stale lyric run (“the song that just ended”) under a wordless
      // track; the transcript probes resume when real metadata returns.
      if (this.enrichmentHoldDecision().hold) {
        return;
      }
      const run = RadioNowPlayingComponent.cueCandidates(cues);
      if (run.length === 0) {
        return;
      }
      identifying = true;
      void this.songIdentify
        .identifyFromLines(run)
        .finally(() => {
          identifying = false;
        })
        .then((hit) => {
          if (!hit || this.player.nowPlaying()?.song) {
            return; // still no station metadata? the fallback applies
          }
          this.player.songIdentity.set(hit);
        });
    });

    // Track cue arrivals for the music-vs-speech window and tick a wall-
    // clock signal while the transcript lives (computed values need a
    // dependency that moves to re-evaluate a time comparison).
    effect(() => {
      const cues = this.player.sttCues();
      if (cues.length > 0) {
        this.lastCueArrivalAt = Date.now();
      }
    });
    effect((onCleanup) => {
      // The wall-clock ticker serves BOTH the music-likely window (STT
      // cue silence) and the timeshift chip (a paused listener drifts
      // behind live at 1 s per second). It also re-syncs the pause
      // label if the element's state changed under us.
      if (!this.player.sttActive() && !this.player.timeShifted()) {
        return;
      }
      const ticker = setInterval(() => {
        this.sttTick.update((n) => n + 1);
        const el = this.tsElement();
        if (el) {
          this.pausedView.set(el.paused);
          if (this.player.timeShifted() && el.paused) {
            this.behindSec.set(this.behindSec() + 10);
          }
        }
      }, 10_000);
      onCleanup(() => clearInterval(ticker));
    });

    // Debounced enrichment fetch keyed to song+artist, with RETENTION for
    // ad/promo turbulence. The metadata polls refresh every 15 s (ICY) —
    // the cache in ArtistInfoService keeps that from re-hitting the
    // catalogs; the token guard drops superseded pairs so a slow first
    // answer never paints over a newer song; the hold rules keep an ad
    // break from blanking the artist photo/bio/art the user is mid-read.
    effect(() => {
      const song = this.effectiveSong();
      const artist = this.effectiveArtist();
      const artistKey = RadioNowPlayingComponent.metaKey(artist);
      const stationKey = RadioNowPlayingComponent.metaKey(this.player.nowPlaying()?.name);
      // HOLD rules (ads / station promos / station-name artist stamps) —
      // see enrichment-hold.util; a hold keeps the shown enrichment and
      // fires no lookup until real metadata returns.
      // Hold rules shared with the caption-identify effect (see below): a
      // held/ad state must not spend lyric probes either.
      const decision = this.enrichmentHoldDecision();
      if (decision.hold) {
        return;
      }

      const token = ++this.artistInfoToken;
      if (!song && !artist) {
        this.artistInfoState.set({ info: null, loading: false });
        return;
      }
      // Same artist, new track: bio/photo carry over while the (cached per
      // pair) lookup refines the artwork — no blank flash between songs.
      const sameArtist = decision.sameArtist;
      if (!sameArtist) {
        this.artistInfoState.set({ info: null, loading: true });
      }
      const timer = setTimeout(() => {
        void this.artistInfo.lookup(song, artist).then((info) => {
          if (token !== this.artistInfoToken) {
            return; // a newer song took over while we were fetching
          }
          if (sameArtist) {
            // Artist fields the new lookup dropped fall back to the last
            // settled data for this artist (bio/photo survive a track
            // switch that catalogs missed); song-level fields stay fresh.
            info = {
              ...(this.retainedArtist?.key === artistKey ? this.retainedArtist.info : {}),
              ...info,
            };
          }
          const hasField = !!(info.artistImage || info.bio || info.songArtwork || info.wikiUrl);
          const settle = enrichmentSettleDecision({
            hasField,
            retainedKey: this.retainedArtist?.key ?? null,
          });
          if (!settle.commitNow) {
            // Unknown "artist" (real-name ad catalogs to nothing) with a
            // retained panel on screen: hold it for the grace window, then
            // commit the blank — a real artist inside the window supersedes
            // via the token guard. empty timer replaces a pending one.
            this.scheduleEmptyCommit();
            return;
          }
          this.clearEmptyCommit();
          if (hasField) {
            this.lastArtistKey = artistKey;
            this.artistInfoState.set({ info, loading: false });
            this.retainedArtist = { key: artistKey, info };
          } else {
            this.lastArtistKey = '';
            this.artistInfoState.set({ info: null, loading: false });
          }
        });
      }, 700);
      // No cleanup API needed on effect destruction paths — the token guard
      // makes any late settle a no-op; the timer is short-lived by design.
      void timer;
    });

    // Pin the transcript to its newest cue: whenever the strip changes (or
    // the panel first renders), snap the box to its bottom — the listener
    // reads what is being SAID now, older lines scroll out (and remain
    // reachable by hand since the box scrolls on overflow). The effect is
    // on the strip's length+last-cue identity, not its array identity
    // (every poll rewrites the arrays; length+tail is the actual change).
    effect(() => {
      const tail = this.sttStrip();
      const box = this.sttCuesBoxRef()?.nativeElement;
      if (!box) {
        return;
      }
      void tail.length + (tail.at(-1)?.text ?? '');
      requestAnimationFrame(() => {
        box.scrollTop = box.scrollHeight;
      });
    });

    // Station card lookup: fires when the claimed station changes, and
    // only then (metadata patches within one session keep the same name).
    // The token drops a late answer from a station the listener already
    // left; an empty answer is still rendered as "no card", not retried
    // in a loop.
    effect(() => {
      const np = this.player.nowPlaying();
      const name = (np?.name ?? '').trim();
      const key = `${np?.source ?? ''}::${name.toLowerCase()}`;
      if (!name) {
        this.lastStationKey = '';
        this.stationInfoState.set({ info: null, loading: false });
        return;
      }
      if (key === this.lastStationKey) {
        return;
      }
      this.lastStationKey = key;
      const token = ++this.stationInfoToken;
      this.stationInfoState.set({ info: null, loading: true });
      void this.wikimedia.lookupStation(name).then((info) => {
        if (token !== this.stationInfoToken) {
          return;
        }
        this.stationInfoState.set({ info, loading: false });
      });
    });

    // Close the detail panel when the player changes hands or empties —
    // metadata patches within one source keep it open. The effect re-runs
    // on every snapshot write but only COLLAPSES the panel when the source
    // identity actually changed.
    let prevSource: string | null = null;
    effect(() => {
      const source = this.player.nowPlaying()?.source ?? null;
      if (source !== prevSource) {
        prevSource = source;
        // Default visibility for the NEW claim (open) — a manual hide only
        // covered the previous playback.
        this.detailHiddenByUser.set(false);
        // The identified fallback belongs to ITS source: a station change
        // must not carry the last station's lyric match over the read-out.
        this.player.songIdentity.set(null);
        // Ditto the retained enrichment: a new station must not show the
        // previous station's artist bio through an ad-break hold.
        this.lastArtistKey = '';
        this.retainedArtist = null;
        this.clearEmptyCommit();
      }
    });
  }

  /** Hold-rule evaluation shared by the enrichment effect and the caption
   *  identify effect (which refuses to probe while an ad holds the bar). */
  private enrichmentHoldDecision(): ReturnType<typeof enrichmentHoldDecision> {
    return enrichmentHoldDecision({
      artistKey: RadioNowPlayingComponent.metaKey(this.effectiveArtist()),
      stationKey: RadioNowPlayingComponent.metaKey(this.player.nowPlaying()?.name) || null,
      retainedKey: this.retainedArtist?.key ?? null,
      lastArtistKey: this.lastArtistKey,
    });
  }

  /** Time-box a blank commit: keep the retained enrichment while the
   *  grace runs; the newest token supersedes it when real metadata lands. */
  private scheduleEmptyCommit(): void {
    this.clearEmptyCommit();
    const token = this.artistInfoToken;
    this.pendingEmptyTimer = setTimeout(() => {
      if (token !== this.artistInfoToken) {
        return;
      }
      this.artistInfoState.set({ info: null, loading: false });
      this.retainedArtist = null;
      this.lastArtistKey = '';
    }, ENRICHMENT_EMPTY_GRACE_MS);
  }

  private clearEmptyCommit(): void {
    if (this.pendingEmptyTimer) {
      clearTimeout(this.pendingEmptyTimer);
      this.pendingEmptyTimer = null;
    }
  }

  /** Link-out URLs for the active song/artist (whichever source holds the bar). */
  readonly shelfArtistUrl = computed(() => artistSearchUrl(this.effectiveArtist()));
  readonly shelfSongUrl = computed(() =>
    songSearchUrl(this.effectiveSong(), this.effectiveArtist() || null));

  // ── Timeshift controls: pause/play, ±10 s ff/rew, go-live ────────────
  /** The held source's element (works on the direct path too — pause
   *  always, but rewind depth then depends on what's already downloaded). */
  readonly tsElement = computed(() => {
    const np = this.player.nowPlaying();
    if (!np) return null;
    return np.source === 'ota'
      ? this.player.otaAudioElement()
      : this.player.internetAudioElement();
  });

  /** Mirrors the element's paused state (click-driven; the 10 s ticker
   *  below re-syncs it if the element's state changed under us). */
  readonly pausedView = signal(false);

  private bufferedEnd(el: HTMLMediaElement): number {
    if (el.buffered.length === 0) return el.currentTime;
    return el.buffered.end(el.buffered.length - 1);
  }

  togglePauseTs(): void {
    const el = this.tsElement();
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => undefined);
      this.pausedView.set(false);
    } else {
      el.pause();
      this.pausedView.set(true);
      // Paused is by definition behind (the buffer keeps rolling on disk
      // while the element holds still).
      this.player.timeShifted.set(true);
    }
  }

  /**
   * Rough distance behind live for the chip: each rewind adds its 10;
   * a paused listener falls a tick behind every 10 wall-clock seconds
   * (the broadcast keeps rolling). Reset on the live join.
   */
  readonly behindSec = signal(0);

  /** Skip ±10 s within the buffered window; lands on live edge clears it. */
  skipTs(seconds: number): void {
    const el = this.tsElement();
    if (!el) return;
    if (seconds < 0) {
      el.currentTime = Math.max(0, el.currentTime + seconds);
      this.player.timeShifted.set(true);
      this.behindSec.set(this.behindSec() - seconds);
      return;
    }
    const target = Math.min(this.bufferedEnd(el) - 0.3, el.currentTime + seconds);
    el.currentTime = Math.max(el.currentTime, target);
    // Joining (or passing) the live edge ends the timeshift state.
    if (this.player.timeShifted() && el.currentTime >= this.bufferedEnd(el) - 0.4) {
      this.joinLive();
    }
  }

  private joinLive(): void {
    this.player.timeShifted.set(false);
    this.behindSec.set(0);
  }

  /** Catch-up: resume and sit at the window's edge (the live join). */
  goLive(): void {
    const el = this.tsElement();
    if (!el) return;
    el.currentTime = this.bufferedEnd(el) - 0.35;
    void el.play().catch(() => undefined);
    this.pausedView.set(false);
    this.joinLive();
  }

  /**
   * Transport keys while focus is INSIDE the now-playing bar. Deliberately
   * inline rather than document-wide: the radio page's station list uses the
   * same arrows, so a player claiming them everywhere would trap the D-pad.
   * Left/Right are the bar's own ±10 s ff/rew; Space/Enter toggle playback
   * when one of the bar's controls does not own the key.
   */
  onBarKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || !this.tsElement()) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'SELECT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    ) {
      return;
    }
    switch (event.key) {
      case 'ArrowLeft':
        this.skipTs(-10);
        event.preventDefault();
        break;
      case 'ArrowRight':
        this.skipTs(10);
        event.preventDefault();
        break;
      case ' ':
      case 'Enter':
        // A focused button/link activates itself; toggling too would be one
        // press doing two things.
        if (target && (target.tagName === 'BUTTON' || target.tagName === 'A')) return;
        this.togglePauseTs();
        event.preventDefault();
        break;
      default:
        break;
    }
  }

  /** Clicking the station/song text is click-to-pause, like a video picture. */
  onBarSurfaceClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('button, a, input, select, textarea, label')) return;
    this.togglePauseTs();
  }

  /** ST toggle from the bar: only the internet source can start its own
   *  capture this way (OTA runs its whisper daemon with the session). */
  toggleStreamStt(): void {
    this.player.nowPlaying()?.controls.toggleStt?.();
  }

  toggleTranscript(): void {
    this.player.sttOn.update((v) => !v);
  }

  /** Desktop shell only — Ollama runs on this machine. */
  readonly aiAvailable = this.bridge.isDesktop;
  readonly aiResult = signal<{ label: string; text: string } | null>(null);
  readonly aiBusy = signal(false);
  readonly aiError = signal<string | null>(null);
  readonly aiLanguage = signal('Spanish');
  readonly aiQuestion = signal('');

  private static readonly AI_LABELS: Record<OllamaTaskKind, string> = {
    summary: 'Summary',
    classify: 'Segment',
    keypoints: 'Key points',
    translate: 'Translation',
    ask: 'Answer',
  };

  async runAiTask(kind: OllamaTaskKind): Promise<void> {
    if (this.aiBusy()) {
      return;
    }
    const arg = kind === 'translate' ? this.aiLanguage() : kind === 'ask' ? this.aiQuestion() : undefined;
    const text = this.player
      .sttCues()
      .map((c) => c.text)
      .join(' ');
    this.aiBusy.set(true);
    this.aiError.set(null);
    try {
      const out = await this.bridge.ollamaTranscriptTask(kind, text, arg);
      this.aiResult.set({ label: RadioNowPlayingComponent.AI_LABELS[kind], text: out });
    } catch (e) {
      this.aiResult.set(null);
      this.aiError.set(typeof e === 'string' ? e : 'AI task failed — is Ollama running?');
    } finally {
      this.aiBusy.set(false);
    }
  }

  setAiLanguage(event: Event): void {
    this.aiLanguage.set((event.target as HTMLInputElement | HTMLSelectElement).value);
  }

  setAiQuestion(event: Event): void {
    this.aiQuestion.set((event.target as HTMLInputElement).value);
  }

  /** Volume slider → the shared preference (both elements mirror it).
   *  Moving the slider while muted unmutes — the user obviously wanted
   *  to hear it. */
  onVolumeChange(event: Event): void {
    const value = parseFloat((event.target as HTMLInputElement).value);
    this.player.volume.set(Number.isNaN(value) ? 1 : value);
    if (value > 0 && this.player.muted()) {
      this.player.muted.set(false);
    }
  }

  /** 🔊/🔇 the active element (both source mirrors read this state). */
  toggleMuted(): void {
    this.player.toggleMuted();
  }

  /** Broken album art / favicon: drop the img, the letter fallback shows. */
  hideArt(event: Event): void {
    (event.target as HTMLImageElement).style.display = 'none';
  }
}

/** One enrichment fetch's settled state for the detail panel. */
interface ArtistInfoLoaded {
  info: import('../../services/artist-info.service').ArtistInfo | null;
  loading: boolean;
}
