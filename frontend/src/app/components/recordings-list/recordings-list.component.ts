import { MediaDockService } from '../../services/media-dock.service';
import { ViewingService } from '../../services/viewing.service';
import { captureTitle, normalizeShowTitle } from '../../services/recording-title.util';
import { Component, Input, Output, EventEmitter, ChangeDetectionStrategy, OnInit, OnDestroy, signal, computed, inject, effect, ViewChild, ElementRef, viewChild } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { VideoControlsComponent } from '../video-controls/video-controls.component';
import { LocalIptvRecordingsService, LocalIptvRecording } from '../../services/local-iptv-recordings.service';
import { downloadBlob } from '../../services/file-download.util';
import {
  parseLegacyRecordingFilename,
  parseRecordingFileName,
  recordingTimestampLabel,
} from '../../services/recording-filename.util';
import { IptvRecordingSchedulerService } from '../../services/iptv-recording-scheduler.service';
import { LocalIptvRecordingsComponent } from '../../services/local-iptv-recordings.component';
import { DesktopRecordingsComponent } from '../desktop-recordings/desktop-recordings.component';
import { RecordingIndexService, RecordingIndexEntry } from '../../services/recording-index.service';
import {
  DeployCut,
  FailureDiagnosis,
  NativeBridgeService,
  OllamaAutoDiagnosis,
  RecordingAiMeta,
  RecordingSemanticHit,
  RecordingThumbnail,
  SimilarRecording,
  TranscriptCue,
} from '../../services/native-bridge.service';
import {
  AutoRecordStatus,
  AutoRecordSuggestion,
  NativeMediaService,
  SdStationInfo,
} from '../../services/native-media.service';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { imageDataUrl } from '../iptv-viewer/image-payload.util';
import { loadRecordingMeta } from '../../services/recording-meta.util';
import { isProtected, markWatched, setProtected } from '../../services/recording-retention.util';
import { cuesToTranscript, parseVttCues } from '../../services/radio-captions.util';
import { suggestionBasisLabel as basisLabel } from '../../services/suggestion-basis.util';
import { isOutsideStop, OUTSIDE_STOP_HINT, OUTSIDE_STOP_LINE } from '../../services/capture-stop.util';
import { CommonModule } from '@angular/common';

export interface RecordingDetail {
  images: string[];
  cast: Array<{ name: string; role: string | null; headshot: string | null }>;
  genres: string[];
  /** Series-level description (per-airing ones ride the row itself). */
  description: string | null;
  /** SD `entityType` — movie | series | episode | sports. Absent on a sidecar
   *  written before the library filtered by it. */
  entityType?: string | null;
  /** SD USA content rating (`TV-14`, `PG-13`…). Absent when the guide had none. */
  rating?: string | null;
}

/** What a capture IS, in the words the filter chips use. */
export type LibraryKind = 'all' | 'Movie' | 'Series' | 'Sports' | 'Other';

/** Guide categories that describe FORMAT rather than subject: they decide the
 *  kind, and are never offered as a genre chip. */
const FORMAT_WORDS = new Set(['movie', 'movies', 'film', 'films', 'series', 'special', 'episode']);


@Component({
  selector: 'app-recordings-list',
  standalone: true,
  imports: [CommonModule, ProxiedArtworkDirective, LocalIptvRecordingsComponent, DesktopRecordingsComponent, VideoControlsComponent],
  templateUrl: './recordings-list.component.html',
  styleUrls: ['./recordings-list.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RecordingsListComponent implements OnInit, OnDestroy {
  /**
   * 'full' (default) renders the standalone page: compact panel + show grid +
   * player. 'compact' renders only the embedded panels (local/desktop
   * recordings) — used by the unified media page so the same OPFS/SQLite data
   * isn't listed twice on one screen.
   */
  @Input() variant: 'full' | 'compact' = 'full';
  selectedShow = signal<string | null>(null);
  private static readonly RESUME_EPSILON_SECONDS = 5;
  private static readonly SEEK_TIMELINE_TIMEOUT_MS = 1300;
  // Standalone state
  loading = signal(true);
  error = signal<string | null>(null);
  /** Native (desktop-shell / LAN-host) recordings from the SQLite index. */
  private nativeRecordings = signal<any[]>([]);
  /**
   * One row per capture FILE.
   *
   * The library's own count and the grid under it have to agree, and the only
   * thing between them is the row key: the detail's `@for` tracks `rowKey`,
   * so two rows with the same key render ONCE — silently, because NG0955 is
   * compiled out of a production build. The index can hold a path twice (a
   * join re-indexes the parts it replaced, and the disk reconcile adds an
   * unindexed file beside a row that already names it), and the symptom is a
   * tile that advertises more episodes than it can open: bench 2026-11-10,
   * `Open Duck Dynasty, 8 episodes` opened 5, `The Rifleman, 5` opened 1,
   * while every IDENTICAL label pairs on this box resolved fine. Dropping the
   * repeat here makes the count the truth rather than a promise.
   */
  recordings = computed<any[]>(() => this.dedupeRows([
    ...this.nativeRecordings(),
    ...this.localRecordings.recordings().map((r) => this.toRecordingRow(r)),
  ]));

  /** The rows the library draws: one per capture file, first occurrence wins. */
  dedupeRows(rows: any[]): any[] {
    const seen = new Set<string>();
    return rows.filter((row) => {
      const key = this.rowKey(row);
      if (!key) { return true; }
      if (seen.has(key)) { return false; }
      seen.add(key);
      return true;
    });
  }
  groupedRecordings = computed(() => this.groupByShowTitle(this.recordings()));

  // ---------------------------------------------------------------------
  // Filters: what a capture IS (film / series / sport), its genre and the
  // guide's content rating. Every one of these reads metadata the library
  // ALREADY fetched for its tiles (SD program details, plus the organizer's
  // stored genre), so filtering costs no extra read — and a capture the
  // guide never placed is "Other" rather than a guess.
  // ---------------------------------------------------------------------

  readonly kindFilter = signal<LibraryKind>('all');
  readonly genreFilter = signal<string>('all');
  readonly ratingFilter = signal<string>('all');

  /**
   * The show-grouped grid (the default), or one tile per capture.
   *
   * A library is a set of SHOWS: opening on two hundred file tiles makes the
   * reader do the grouping the page already knows how to do — and a capture is
   * named `<Show>__<Channel>`, so one show splits into two or three tiles. The
   * flat list is one press away, and `?view=captures` opens it directly.
   */
  readonly viewMode = signal<'shows' | 'captures'>('shows');

  private kindWords(rec: any): string[] {
    const detail = this.detailFor(rec);
    return [
      String(detail?.entityType ?? ''),
      ...(detail?.genres ?? []),
      ...String(rec?.genre ?? '').split(/[,&/]/),
    ]
      .map((word) => String(word ?? '').trim().toLowerCase())
      .filter(Boolean);
  }

  /**
   * Movie, series, sport — or nothing the guide ever said.
   *
   * SD's own `entityType` decides first (it is the provider's word, not a
   * guess); otherwise the guide's categories do, with the SAME vocabulary the
   * organizer reads a genre from. Never the file name or the title: a film
   * called "Series 7" is not a series.
   */
  kindOf(rec: any): Exclude<LibraryKind, 'all'> {
    const entity = String(this.detailFor(rec)?.entityType ?? '').trim().toLowerCase();
    if (entity === 'movie') return 'Movie';
    if (entity === 'series' || entity === 'episode') return 'Series';
    if (entity === 'sports') return 'Sports';
    const words = this.kindWords(rec);
    if (words.includes('movie') || words.includes('movies') || words.includes('film')) return 'Movie';
    if (words.includes('series') || words.includes('episode')) return 'Series';
    if (words.includes('sports') || words.includes('sport')) return 'Sports';
    return 'Other';
  }

  /** The genre chips a capture wears: the guide's categories, then the
   *  organizer's stored genre for rows whose guide has expired. Format words
   *  are dropped — "Movie" is a kind, not a genre. */
  genresOf(rec: any): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (raw: string) => {
      const label = String(raw ?? '').trim();
      const key = label.toLowerCase();
      if (!key || FORMAT_WORDS.has(key) || seen.has(key)) return;
      seen.add(key);
      out.push(label);
    };
    for (const genre of this.detailFor(rec)?.genres ?? []) push(genre);
    for (const genre of String(rec?.genre ?? '').split(/[,&/]/)) push(genre);
    return out.slice(0, 3);
  }

  /** SD's USA content rating, or nothing — never an invented one. */
  ratingOf(rec: any): string | null {
    const code = String(this.detailFor(rec)?.rating ?? '').trim();
    return code || null;
  }

  readonly filtersActive = computed(
    () => this.kindFilter() !== 'all'
      || this.genreFilter() !== 'all'
      || this.ratingFilter() !== 'all'
      || this.onlyResumed(),
  );

  private matchesFilters(rec: any): boolean {
    const kind = this.kindFilter();
    if (kind !== 'all' && this.kindOf(rec) !== kind) return false;
    const genre = this.genreFilter();
    if (genre !== 'all'
      && !this.genresOf(rec).some((g) => g.toLowerCase() === genre.toLowerCase())) return false;
    const rating = this.ratingFilter();
    if (rating !== 'all' && this.ratingOf(rec) !== rating) return false;
    return true;
  }

  readonly filteredRecordings = computed(() => {
    const rows = this.recordings() as any[];
    if (!this.filtersActive()) return rows;
    return rows.filter((rec) => this.matchesFilters(rec));
  });

  /** What the filter selects offer, with counts of what they would reach. */
  readonly filterOptions = computed(() => {
    const kinds = new Map<string, number>();
    const genres = new Map<string, number>();
    const ratings = new Map<string, number>();
    const bump = (map: Map<string, number>, key: string) =>
      map.set(key, (map.get(key) ?? 0) + 1);
    for (const rec of this.recordings() as any[]) {
      bump(kinds, this.kindOf(rec));
      for (const genre of this.genresOf(rec)) bump(genres, genre);
      const rating = this.ratingOf(rec);
      if (rating) bump(ratings, rating);
    }
    const rows = (map: Map<string, number>) =>
      [...map.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
    return { kinds: rows(kinds), genres: rows(genres), ratings: rows(ratings) };
  });

  /** One tile per capture: the page's listing, newest first. */
  readonly captureTiles = computed(() => {
    const marks = this.resumedMarks();
    const show = this.selectedShow();
    const narrowed = this.onlyResumed();
    return (this.filteredRecordings() as any[])
      .filter((rec) => !show
        || this.normalizeShowTitle(this.extractRecordingTitle(rec)) === show)
      .filter((rec) => !narrowed || marks.has(this.rowKey(rec)))
      .sort((a, b) => this.recordingTimeMs(b) - this.recordingTimeMs(a));
  });

  setKindFilter(value: string): void { this.kindFilter.set(value as LibraryKind); }
  setGenreFilter(value: string): void { this.genreFilter.set(value); }
  setRatingFilter(value: string): void { this.ratingFilter.set(value); }

  clearFilters(): void {
    if (this.onlyResumed()) this.toggleResumedFilter();
    this.kindFilter.set('all');
    this.genreFilter.set('all');
    this.ratingFilter.set('all');
  }

  /** Switch between the capture grid and the show-grouped one. */
  toggleView(): void {
    const next = this.viewMode() === 'captures' ? 'shows' : 'captures';
    this.viewMode.set(next);
    void this.router?.navigate([], {
      relativeTo: this.route ?? undefined,
      queryParams: { view: next === 'captures' ? 'captures' : null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** A capture tile's heading and its one meta line. */
  captureTitle(rec: any): string {
    return String(rec?.showTitle ?? rec?.fileName ?? rec?.title ?? rec?.channelName ?? 'Recording');
  }

  captureMeta(rec: any): string {
    return [
      rec?.channelName ? String(rec.channelName) : '',
      rec?.size ? this.formatFileSize(rec.size) : '',
      this.getRecordingTimestamp(rec) ?? '',
    ].filter(Boolean).join(' · ');
  }
  /** Whisper transcripts of native radio recordings, keyed by row id.
   *  Absent key = not loaded; '' = batch ran but produced no transcript
   *  (whisper-less deployment) so the panel can say so honestly. */
  private transcriptTexts = signal<Record<string, string | undefined>>({});
  transcriptLoading = signal<string | null>(null);
  playbackUrl = signal<string | null>(null);
  isPlaying = signal(false);
  playbackPaused = signal(false);
  playbackCurrentTime = signal(0);
  playbackDuration = signal(0);
  seekTimelineVisible = signal(false);
  playbackProgressPercent = computed(() => {
    const duration = this.playbackDuration();
    if (!Number.isFinite(duration) || duration <= 0) {
      return 0;
    }
    const pct = (this.playbackCurrentTime() / duration) * 100;
    return Math.max(0, Math.min(100, pct));
  });
  shouldShowTimelineOverlay = computed(() => this.playbackPaused() || this.seekTimelineVisible());
  currentRecording = signal<any | null>(null);
  /**
   * Timed transcript cues of the capture being played (its whisper `.vtt`
   * sidecar). Playback shows the cue that belongs to the current position —
   * the recording carries its transcript, so the text is readable while
   * listening instead of only in the library panel.
   */
  readonly playbackCues = signal<TranscriptCue[]>([]);
  readonly activePlaybackCue = computed(() => {
    const cues = this.playbackCues();
    if (!cues.length) {
      return null;
    }
    const nowMs = this.playbackCurrentTime() * 1000;
    for (const cue of cues) {
      if (nowMs >= cue.startMs && nowMs <= cue.endMs) {
        return cue;
      }
    }
    return null;
  });
  private readonly blobUrls = new Set<string>();
  @ViewChild('videoPlayer') videoPlayer?: ElementRef<HTMLVideoElement>;
  /** Same element as a signal, so the shared transport overlay binds to it. */
  readonly videoElQuery = viewChild<ElementRef<HTMLVideoElement>>('videoPlayer');
  readonly videoEl = computed(() => this.videoElQuery()?.nativeElement ?? null);
  // Accordion state
  expandedGroups = signal<Record<string, boolean>>({});
  private seekTimelineTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly globalPlaybackKeydownHandler = (event: KeyboardEvent) => {
    if (!this.playbackUrl()) {
      return;
    }
    this.onVideoKeydown(event);
  };
  private readonly voicePlayShowHandler = (event: Event) => {
    const customEvent = event as CustomEvent<{ title?: string; episodeNumber?: number | null }>;
    const title = (customEvent.detail?.title ?? '').trim();
    if (!title) {
      return;
    }
    this.playShowByVoiceTitle(title, customEvent.detail?.episodeNumber ?? null);
  };
  private index = inject(RecordingIndexService);
  private bridge = inject(NativeBridgeService);
  private nativeMedia = inject(NativeMediaService);

  /** No shell behind this page: the library's files live on the recording box. */
  protected readonly shellless = !this.nativeMedia.available;
  // Optional: the page is also mounted by specs and embeds with no router, and a
  // deep link is a nicety — losing it must never cost the library.
  private route: ActivatedRoute | null = inject(ActivatedRoute, { optional: true });
  /** Writes the narrowed view into the URL; absent in a bare unit harness. */
  private router: Router | null = inject(Router, { optional: true });

  /** A file a shell request asked to play, waiting for the library to load. */
  private pendingPlay: string | null = null;
  /** The request token already acted on, so one ask plays once. */
  private playedRequestToken = 0;

  /**
   * `play_recording_on_screen`: put ONE named capture on this screen.
   *
   * A kiosk has no pointer and the library is a grid of tiles behind a remote,
   * so this is the only scripted way to play a specific file — including the
   * shell's own `play_recording_on_screen` command and the 60p measurement that
   * needed it. The request rides a signal, not a route parameter, so a second
   * ask for the SAME capture plays again instead of looking like a navigation
   * the open page would ignore.
   */
  private readonly playRequestEffect = effect(() => {
    // Read both signals (that is what the effect tracks); the work lives in one
    // method so the tests can call it without a change-detection pass.
    void this.nativeMedia.playOnScreenRequest?.();
    void this.loading();
    this.playRequestedCapture();
  });

  /** Take the newest shell request, once, and play it. */
  private playRequestedCapture(): void {
    const req = this.nativeMedia.playOnScreenRequest?.();
    if (!req || this.loading() || req.token === this.playedRequestToken) {
      return;
    }
    this.playedRequestToken = req.token;
    this.pendingPlay = req.filePath;
    this.playPendingCapture();
  }

  /** Desktop shell? The GB floor is a disk setting — browsers clean up on quota pressure. */
  readonly isNativeShell = inject(NativeBridgeService).isNative;



  /**
   * Show artwork for the grid — the SHOW, not the channel's network logo.
   *
   * Three sources, best first: Schedules Direct series art (already in the
   * `detailFor` path), the airing's saved icon, and the locally collected
   * IPTV guide's `<programme><icon>`. When none of them answers, the shell
   * extracts a frame from the capture itself (`loadPosterFrames`); the
   * network logo is only the last resort for a row with no video at all.
   */
  private showArts = signal<Record<string, string | undefined>>({});
  private posterFrames = signal<Record<string, string | undefined>>({});
  /** Rows already asked for a frame this session (never re-run ffmpeg). */
  private posterAttempted = new Set<string>();
  /** ffmpeg poster extractions per page load; later loads continue the list
   *  (every cached poster answers instantly, so the budget advances). */
  private static readonly POSTER_FRAME_BUDGET = 40;

  /** The guide's `<programme><icon>` for a row (remote art: proxy it). */
  showArtFor(rec: any): string | null {
    return this.showArts()[this.transcriptKey(rec)] ?? null;
  }

  /** A frame from the capture, already an asset-protocol URL. */
  posterFrameFor(rec: any): string | null {
    return this.posterFrames()[this.transcriptKey(rec)] ?? null;
  }

  /** Best artwork the row already has (SD art → saved icon → guide icon). */
  private posterArtFor(rec: any): string | null {
    return this.detailFor(rec)?.images[0] ?? rec?.iconUrl ?? this.showArtFor(rec);
  }

  /**
   * Ask the local guide for show artwork behind each library row that has no
   * SD series art. One batched call; a miss stays absent so the grid falls
   * through to a capture frame rather than the network logo.
   */
  private async loadShowArt(): Promise<void> {
    if (!this.nativeMedia.available) return;
    const rows = this.recordings().filter(
      (rec) => this.posterLookupApplies(rec) && !rec?.iconUrl && !this.detailFor(rec)?.images.length,
    );
    if (!rows.length) return;
    const art = await this.nativeMedia
      .iptvShowArt(
        rows.map((rec) => ({
          title: rec?.showTitle ?? null,
          channel: rec?.channelName ?? null,
          atMs: Date.parse(String(rec?.startTime ?? '')) || null,
        })),
      )
      .catch(() => null);
    if (!art) return;
    const next: Record<string, string | undefined> = {};
    rows.forEach((rec, i) => {
      if (art[i]) next[this.transcriptKey(rec)] = art[i] as string;
    });
    if (Object.keys(next).length) {
      this.showArts.update((m) => ({ ...m, ...next }));
    }
  }

  /** Rows a show-art lookup can serve: finished native video captures. */
  private posterLookupApplies(rec: any): boolean {
    return (
      rec?.native === true &&
      !this.isFailedCapture(rec) &&
      !this.isRadioRecording(rec) &&
      String(rec?.filePath ?? '').length > 0
    );
  }

  /**
   * Fallback poster: one frame from the capture itself, extracted once by
   * the shell and cached as `<stem>.poster.jpg`. Only rows with no artwork at
   * all pay for it, one ffmpeg seek at a time, bounded per page load.
   */
  private async loadPosterFrames(): Promise<void> {
    if (!this.bridge.isDesktop) return;
    const pending = this.recordings().filter(
      (rec) =>
        this.posterLookupApplies(rec) &&
        !rec?.iconUrl &&
        !this.detailFor(rec)?.images.length &&
        !this.showArtFor(rec) &&
        !this.thumbnailUrlFor(rec) &&
        !this.posterAttempted.has(this.transcriptKey(rec)),
    );
    let budget = RecordingsListComponent.POSTER_FRAME_BUDGET;
    for (const rec of pending) {
      if (budget-- <= 0) break;
      const key = this.transcriptKey(rec);
      this.posterAttempted.add(key);
      const path = await this.nativeMedia
        .recordingPosterFrame(String(rec?.filePath ?? ''))
        .catch(() => null);
      if (!path) continue;
      const url = await this.bridge.nativePathUrl(path);
      if (url) this.posterFrames.update((m) => ({ ...m, [key]: url }));
    }
  }



  /**
   * Native audio captures. The index carries several kinds for them — OTA
   * FM/HD sessions land as 'radio', internet-stream sessions as 'radio-ts'
   * (their `live.m3u8` has no video frames at all) — so the prefix is the
   * discriminator; an exact match left radio-ts rows looking like TV shows
   * and spent the poster budget extracting frames that never exist.
   */
  isRadioRecording(rec: any): boolean {
    return rec?.native === true && String(rec?.kind ?? '').toLowerCase().startsWith('radio');
  }

  /**
   * Any finished native capture with media on disk: radio (mp4/m4a) AND
   * TV/IPTV video. Whisper reads the audio track, so transcripts, AI
   * summaries, analysis and tags work the same for a TV recording as for a
   * radio one (only the AI *thumbnail* needs video frames).
   */
  hasCaptureMedia(rec: any): boolean {
    return rec?.native === true && !this.isFailedCapture(rec);
  }

  /** Template-facing row key (global String() isn't callable from templates). */
  transcriptKey(rec: any): string {
    return String(rec?.id ?? rec?.filePath ?? '');
  }

  transcriptFor(rec: any): string | undefined {
    return this.transcriptTexts()[this.transcriptKey(rec)];
  }

  // ── Transcript display (the shell writes it; this only shows it) ──────

  /** Provenance of a capture's transcript: the programme's own broadcast
   *  captions, or machine transcription. Loaded from the shell on refresh —
   *  a file read, not a model run. Undefined = no transcript yet. */
  private transcriptSources = signal<
    Record<string, 'captions' | 'whisper' | undefined>
  >({});
  /** Language of a caption transcript, from the shell (`en`, `es`, …). */
  private transcriptLanguages = signal<Record<string, string | undefined>>({});
  /** Rows whose transcript panel is expanded (display state only). */
  private transcriptOpen = signal<Record<string, boolean>>({});

  transcriptSourceFor(rec: any): 'captions' | 'whisper' | undefined {
    return this.transcriptSources()[this.transcriptKey(rec)];
  }

  transcriptLanguageFor(rec: any): string | undefined {
    return this.transcriptLanguages()[this.transcriptKey(rec)];
  }

  /** "CC · ES" when the programme's captions were Spanish, else "CC". */
  transcriptBadge(rec: any): string {
    if (this.transcriptSourceFor(rec) !== 'captions') {
      return 'whisper';
    }
    const lang = this.transcriptLanguageFor(rec);
    return lang ? `CC · ${lang.toUpperCase()}` : 'CC';
  }

  private setTranscriptSource(rec: any, source: 'captions' | 'whisper' | null): void {
    const key = this.transcriptKey(rec);
    this.transcriptSources.update((m) => ({ ...m, [key]: source ?? undefined }));
  }

  private setTranscriptLanguage(rec: any, language: string | null): void {
    const key = this.transcriptKey(rec);
    this.transcriptLanguages.update((m) => ({
      ...m,
      [key]: language ?? undefined,
    }));
  }

  /** A transcript exists beside the capture, so there is something to show. */
  transcriptKnown(rec: any): boolean {
    return this.transcriptSourceFor(rec) !== undefined;
  }

  transcriptOpenFor(rec: any): boolean {
    return this.transcriptOpen()[this.transcriptKey(rec)] === true;
  }

  /** Rows whose detail drawer (summary, cast, AI, transcript, actions) is
   *  open. Collapsed by default: an episode tile is "what it is + Play", and
   *  a series with twenty episodes stays scannable. */
  private episodeOpen = signal<Record<string, boolean>>({});

  episodeDetailsOpenFor(rec: any): boolean {
    return this.episodeOpen()[this.transcriptKey(rec)] === true;
  }

  toggleEpisodeDetails(rec: any): void {
    const key = this.transcriptKey(rec);
    const open = !this.episodeDetailsOpenFor(rec);
    this.episodeOpen.update((m) => ({ ...m, [key]: open }));
  }

  /** Both the text and where it came from; the label is per transcript,
   *  never a guess from the capture's kind. */
  private async loadTranscript(rec: any): Promise<{
    text: string | null;
    source: 'captions' | 'whisper' | null;
  }> {
    const filePath = String(rec?.filePath ?? '');
    // The provenance call is optional (`?.`): older shells and test doubles
    // predate it, and a missing label must never cost the transcript itself.
    const source = await (async () => {
      try {
        return (await this.nativeMedia.recordingTranscriptSource?.(filePath)) ?? null;
      } catch {
        return null;
      }
    })();
    const language = await (async () => {
      try {
        return (await this.nativeMedia.recordingTranscriptLanguage?.(filePath)) ?? null;
      } catch {
        return null;
      }
    })();
    const text = await this.nativeMedia.radioRecordingTranscript(filePath);
    this.setTranscriptSource(rec, source);
    this.setTranscriptLanguage(rec, language);
    return { text, source };
  }

  /**
   * Expand or collapse the transcript. The text is read once, on the first
   * expand: a long capture's .vtt is not worth loading for a row nobody
   * opened. The shell writes the sidecar on its own schedule, so there is no
   * request here — only a read.
   */
  async toggleTranscript(rec: any): Promise<void> {
    const key = this.transcriptKey(rec);
    const open = !this.transcriptOpenFor(rec);
    this.transcriptOpen.update((m) => ({ ...m, [key]: open }));
    if (!open || this.transcriptTexts()[key] !== undefined) {
      return;
    }
    if (this.transcriptLoading() === key) {
      return;
    }
    this.transcriptLoading.set(key);
    try {
      const { text } = await this.loadTranscript(rec);
      const body = text ? cuesToTranscript(parseVttCues(text)) : '';
      this.transcriptTexts.update((m) => ({ ...m, [key]: body }));
    } catch {
      this.transcriptTexts.update((m) => ({ ...m, [key]: '' }));
    } finally {
      this.transcriptLoading.set(null);
    }
  }

  /**
   * Source + language for every capture that has neither loaded yet. Two
   * cheap sidecar reads per row, so the panel can say "CC · ES" or "whisper"
   * (and whether it exists at all) without loading any transcript text.
   */
  private async loadTranscriptIndex(rows: any[]): Promise<void> {
    if (!this.nativeMedia.available) return;
    const pending = rows.filter(
      (r) =>
        r?.native === true &&
        String(r?.filePath ?? '').length > 0 &&
        !this.isFailedCapture(r) &&
        this.transcriptSources()[this.transcriptKey(r)] === undefined,
    );
    for (const rec of pending) {
      const filePath = String(rec.filePath);
      try {
        const source = (await this.nativeMedia.recordingTranscriptSource?.(filePath)) ?? null;
        if (!source) continue;
        const language = (await this.nativeMedia.recordingTranscriptLanguage?.(filePath)) ?? null;
        this.setTranscriptSource(rec, source);
        this.setTranscriptLanguage(rec, language);
      } catch {
        /* older shell: it simply shows no transcript badge */
      }
    }
  }

  /**
   * Read each capture's own deploy mark.
   *
   * Its own pass, because the two guards differ: a row that already has a
   * transcript source is skipped by `loadTranscriptIndex`, and its deploy mark
   * would then never be read at all.
   *
   * ONE read for the page first (`deploy_cut_captures`, the same reader About's
   * Deploy record uses), falling back to a sidecar read per row on a shell that
   * predates it. Two reasons it is the batch that leads: a library of two
   * hundred rows otherwise makes two hundred IPC calls, and the per-row read is
   * guarded on `rec.native === true` — which a row read over the LAN bridge is
   * not, so the marker About showed was missing from the library exactly where
   * the library is the only place a person looks. A row the batch does not name
   * carries no mark, so nothing is guessed at.
   */
  private async loadDeployCutMarks(rows: any[]): Promise<void> {
    if (!this.nativeMedia.available) return;
    if (this.bridge.isNative && typeof this.bridge.deployCutCaptures === 'function') {
      const marks = await this.bridge.deployCutCaptures().catch(() => []);
      const byPath = new Map<string, { version: string; parts: number }>();
      for (const mark of marks ?? []) {
        const filePath = String(mark?.filePath ?? '').trim();
        if (!filePath) continue;
        byPath.set(filePath, {
          version: String(mark.version ?? '').trim(),
          parts: Number(mark.parts ?? 0) || 0,
        });
      }
      if (byPath.size) {
        const found: Record<string, { version: string; parts: number }> = {};
        for (const rec of rows) {
          const filePath = String(rec?.filePath ?? '').trim();
          const mark = filePath ? byPath.get(filePath) : undefined;
          if (!mark) continue;
          const key = this.transcriptKey(rec);
          this.deployCutChecked.add(key);
          found[key] = mark;
        }
        this.deployCutMarks.update((m) => ({ ...m, ...found }));
      }
      // The shell answered for the whole library, so a row it did not name has
      // no mark — there is nothing left to read one row at a time.
      return;
    }
    for (const rec of rows) {
      if (rec?.native !== true) continue;
      const filePath = String(rec?.filePath ?? '').trim();
      if (!filePath) continue;
      const key = this.transcriptKey(rec);
      if (this.deployCutChecked.has(key)) continue;
      this.deployCutChecked.add(key);
      try {
        const mark = (await this.nativeMedia.recordingDeployCut?.(filePath)) ?? null;
        if (!mark) continue;
        this.deployCutMarks.update((m) => ({
          ...m,
          [key]: { version: mark.version, parts: mark.parts },
        }));
      } catch {
        /* an older shell has no such command: the record still answers */
      }
    }
  }

  /** Drop a row's cached text so the next expand re-reads the sidecar. */
  private reloadTranscriptText(rec: any): void {
    const key = this.transcriptKey(rec);
    this.transcriptTexts.update((m) => {
      if (m[key] === undefined) return m;
      const next = { ...m };
      delete next[key];
      return next;
    });
  }

  /** Transcript search (recordings-page search box): debounced Rust-side
   *  scan of the radio captures' whisper .txt sidecars. */
  transcriptSearch = signal('');
  transcriptHits = signal<Array<{ filePath: string; fileName: string; ts: string; text: string }>>([]);
  private transcriptSearchTimer: ReturnType<typeof setTimeout> | null = null;

  onTranscriptSearch(value: string): void {
    this.transcriptSearch.set(value);
    if (this.transcriptSearchTimer !== null) {
      clearTimeout(this.transcriptSearchTimer);
    }
    // Sub-second debounce: every keystroke would otherwise spawn a
    // directory scan + full-file reads on the shell side.
    this.transcriptSearchTimer = setTimeout(() => {
      void (async () => {
        const q = value.trim();
        if (!q) {
          this.transcriptHits.set([]);
          return;
        }
        const hits = await this.nativeMedia.radioTranscriptSearch(q);
        this.transcriptHits.set(hits ?? []);
      })().catch(() => this.transcriptHits.set([]));
    }, 300);
  }

  playTranscriptHit(hit: { filePath: string; fileName: string }): void {
    // Native-shaped row: startPlayback routes straight through the asset
    // protocol (bridge.recordingFileUrl), no OPFS lookup.
    void this.startPlayback({
      native: true,
      filePath: hit.filePath,
      fileName: hit.fileName,
      kind: 'radio',
    });
  }

  /** AI explanations of failed captures, keyed like transcripts. */
  private diagnoses = signal<Record<string, FailureDiagnosis | undefined>>({});
  diagnoseLoading = signal<string | null>(null);
  diagnoseError = signal<{ key: string; message: string } | null>(null);
  readonly aiAvailable = this.bridge.isDesktop;
  /** A shell is present (desktop webview OR a LAN tab): its sidecars are
   *  readable, so the automatic results can be displayed there too. */
  readonly shellAvailable = this.bridge.isNative;

  // ---- Automatic failure analysis (shell-side post-mortems) -------------
  //
  // The shell diagnoses a failed capture as soon as it fails and stores the
  // answer in `<capture>.diagnosis.json`. The library reads those sidecars on
  // refresh (and live from `failure://diagnosis`), so a failed row explains
  // itself without anyone pressing "Diagnose failure".
  private autoDiagnoses = signal<Record<string, OllamaAutoDiagnosis | undefined>>({});
  /** The signature table's sentence per capture, from the same read. */
  private ruleCauses = signal<Record<string, string | undefined>>({});
  /** Captures the shell judged ended from OUTSIDE (a deploy, the reaper, OOM). */
  private ruleStops = signal<Record<string, boolean>>({});
  private failureUnlisten: (() => void) | null = null;
  /** Listener for `recording://ai` (the shell's automatic post-processing). */
  private aiUnlisten: (() => void) | null = null;

  autoDiagnosisFor(rec: any): OllamaAutoDiagnosis | undefined {
    return this.autoDiagnoses()[this.transcriptKey(rec)];
  }

  private async loadAutoDiagnoses(rows: any[]): Promise<void> {
    if (!this.bridge.isDesktop) {
      return;
    }
    // Both failure shapes carry a sidecar: a zero-byte capture and a partial
    // one the shell marked `failed` (a flaky source kept some bytes).
    const failed = rows
      .filter(
        (r) =>
          r?.native &&
          r?.filePath &&
          (this.isFailedCapture(r) || r.status === 'failed'),
      )
      .slice(0, 25);
    if (!failed.length) {
      return;
    }
    const entries = await Promise.all(
      failed.map(async (r) => {
        // The row's own error rides along: the shell's signature table answers
        // from it even when no post-mortem has been written yet.
        const answer = await this.bridge.recordingFailureDiagnosis(
          String(r.filePath),
          r.captureError ?? null,
        );
        return [this.transcriptKey(r), answer] as const;
      }),
    );
    const next: Record<string, OllamaAutoDiagnosis | undefined> = {};
    const causes: Record<string, string | undefined> = {};
    const stops: Record<string, boolean> = {};
    for (const [key, answer] of entries) {
      if (answer.diagnosis) {
        next[key] = answer.diagnosis;
      }
      if (answer.cause) {
        causes[key] = answer.cause;
      }
      if (answer.stoppedOutside) {
        stops[key] = true;
      }
    }
    if (Object.keys(next).length) {
      this.autoDiagnoses.update((m) => ({ ...m, ...next }));
    }
    if (Object.keys(causes).length) {
      this.ruleCauses.update((m) => ({ ...m, ...causes }));
    }
    if (Object.keys(stops).length) {
      this.ruleStops.update((m) => ({ ...m, ...stops }));
    }
  }

  private async listenFailureDiagnoses(): Promise<void> {
    if (!this.bridge.isDesktop) {
      return;
    }
    try {
      const { listen } = await import('@tauri-apps/api/event');
      this.failureUnlisten = await listen<{
        filePath: string;
        diagnosis: OllamaAutoDiagnosis;
      }>('failure://diagnosis', (event) => {
        const payload = event.payload;
        if (!payload?.filePath || !payload.diagnosis) {
          return;
        }
        this.autoDiagnoses.update((m) => ({
          ...m,
          [String(payload.filePath)]: payload.diagnosis,
        }));
      });
    } catch {
      /* plain browser: no shell events */
    }
  }

  /** Long summary the automatic pipeline wrote; the metadata document's
   *  own `summary` is the fallback for captures tagged before the pipeline
   *  existed. */
  summaryFor(rec: any): string | undefined {
    const meta = this.aiMetaFor(rec);
    return meta?.transcriptSummary ?? meta?.summary ?? undefined;
  }

  /** Structured analysis (topics, ad/music breaks, moments). */
  analysisFor(rec: any): string | undefined {
    return this.aiMetaFor(rec)?.analysis ?? undefined;
  }

  /** True for an indexed capture that wrote no media (a failed record). */
  isFailedCapture(rec: any): boolean {
    return rec?.native === true && Number(rec?.size ?? 0) === 0;
  }

  /**
   * The capture's own verdict, for rows the shell marked. A recording that
   * lost most of its window to a flaky source is still playable, so size and
   * duration alone read as a normal (if short) recording — only the shell's
   * status says it went wrong.
   */
  captureNotice(rec: any): { tone: 'error' | 'warning'; text: string; title?: string } | null {
    if (rec?.native !== true) return null;
    const reason = String(rec?.captureError ?? '').trim();
    if (this.isFailedCapture(rec) || rec?.status === 'failed') {
      // A capture the app itself stopped (a deploy, a frozen provider, the OOM
      // killer) reads as an unexplained SIGKILL otherwise — the post-mortem is
      // the only place that says which it was. Still a warning, not an error:
      // the media that landed is playable.
      if (this.outsideStop(rec)) {
        return {
          tone: 'warning',
          text: OUTSIDE_STOP_LINE,
          title: this.outsideStopHint,
        };
      }
      const cause = this.causeFor(rec);
      if (cause) {
        // The app's own sentence, with the raw error kept as the tooltip: the
        // badge has room for the answer, not for an ffmpeg argument dump.
        return { tone: 'error', text: `Capture failed — ${cause}`, title: reason || undefined };
      }
      return {
        tone: 'error',
        text: reason
          ? `Capture failed — ${reason}`
          : 'Capture failed — no media was written',
      };
    }
    if (rec?.status === 'interrupted') {
      return {
        tone: 'warning',
        text: reason ? `Capture ended early — ${reason}` : 'Capture ended early',
      };
    }
    return null;
  }

  /**
   * The stored post-mortem says the recorder was stopped from OUTSIDE (a
   * deploy, the stall reaper, the OOM killer) rather than failing on the
   * stream. Tooltip text is {@link OUTSIDE_STOP_HINT}.
   */
  outsideStop(rec: any): boolean {
    // The shell classifies the row's error on the same read that fetches the
    // post-mortem, so a capture whose post-mortem has not been written yet
    // still says which it was; the stored one stays authoritative afterwards.
    return (
      this.ruleStops()[this.transcriptKey(rec)] === true ||
      isOutsideStop(this.autoDiagnosisFor(rec)?.diagnosis)
    );
  }

  /**
   * The signature table's sentence for this capture, when the shell named one
   * and no post-mortem has been written yet. Rules first, model second: the
   * badge says what actually happened while the background pass is still
   * queued behind a model load (or a box with none).
   */
  causeFor(rec: any): string | undefined {
    if (this.autoDiagnosisFor(rec)) {
      return undefined;
    }
    return this.ruleCauses()[this.transcriptKey(rec)];
  }

  readonly outsideStopHint = OUTSIDE_STOP_HINT;


  diagnosisFor(rec: any): FailureDiagnosis | undefined {
    return this.diagnoses()[this.transcriptKey(rec)];
  }

  diagnoseErrorFor(rec: any): string | null {
    const err = this.diagnoseError();
    return err && err.key === this.transcriptKey(rec) ? err.message : null;
  }

  /**
   * Ask local AI why a capture failed. The row's metadata goes to the shell;
   * the shell reads the capture's own stderr log (per-capture
   * `<stem>.err.log`) and returns both the explanation and the evidence.
   */
  async diagnoseRecording(rec: any): Promise<void> {
    const key = this.transcriptKey(rec);
    if (this.diagnoseLoading() !== null) {
      return;
    }
    this.diagnoseLoading.set(key);
    this.diagnoseError.set(null);
    try {
      const diagnosis = await this.bridge.ollamaDiagnoseRecording({
        kind: rec?.kind ?? null,
        title: rec?.showTitle ?? null,
        channel: rec?.channelName ?? null,
        filePath: rec?.filePath ?? null,
        sizeBytes: typeof rec?.size === 'number' ? rec.size : null,
        durationSeconds:
          typeof rec?.durationSeconds === 'number' ? rec.durationSeconds : null,
        error: rec?.error ?? null,
      });
      this.diagnoses.update((m) => ({ ...m, [key]: diagnosis }));
    } catch (e) {
      this.diagnoseError.set({
        key,
        message: typeof e === 'string' ? e : 'Diagnosis failed — is Ollama running?',
      });
    } finally {
      this.diagnoseLoading.set(null);
    }
  }

  clearDiagnosis(rec: any): void {
    this.diagnoses.update((m) => {
      const next = { ...m };
      delete next[this.transcriptKey(rec)];
      return next;
    });
  }

  // ---------------------------------------------------------------------
  // AI catalogue metadata (`<capture>.ai.json`, persisted by the shell)
  // ---------------------------------------------------------------------

  // ---------------------------------------------------------------------
  // AI catalogue metadata (`<capture>.ai.json`, persisted by the shell)
  // ---------------------------------------------------------------------

  private aiMetas = signal<Record<string, RecordingAiMeta | undefined>>({});

  aiMetaFor(rec: any): RecordingAiMeta | undefined {
    return this.aiMetas()[this.transcriptKey(rec)];
  }

  /** Topic/tag chips for the tile (the shell already bound the list length). */
  aiFacets(rec: any): string[] {
    const meta = this.aiMetaFor(rec);
    if (!meta) return [];
    const out: string[] = [];
    for (const item of [...meta.topics, ...meta.tags]) {
      if (!out.some((s) => s.toLowerCase() === item.toLowerCase())) out.push(item);
      if (out.length === 6) break;
    }
    return out;
  }

  /** A TV/IP-TV capture (has video frames a thumbnail can be sampled from). */
  isVideoRecording(rec: any): boolean {
    return rec?.native === true && !this.isRadioRecording(rec) && !this.isFailedCapture(rec);
  }

  // ---------------------------------------------------------------------
  // Vision thumbnails (`<stem>.thumb.jpg` + `<capture>.ai.thumb.json`)
  // ---------------------------------------------------------------------

  // ---------------------------------------------------------------------
  // Vision thumbnails (`<stem>.thumb.jpg` + `<capture>.ai.thumb.json`)
  // ---------------------------------------------------------------------

  private thumbs = signal<Record<string, RecordingThumbnail | undefined>>({});
  private thumbUrls = signal<Record<string, string | undefined>>({});

  thumbnailFor(rec: any): RecordingThumbnail | undefined {
    return this.thumbs()[this.transcriptKey(rec)];
  }

  thumbnailUrlFor(rec: any): string | undefined {
    return this.thumbUrls()[this.transcriptKey(rec)];
  }

  // ---------------------------------------------------------------------
  // "More like this" (embedding similarity over AI catalogue metadata)
  // ---------------------------------------------------------------------

  private similarSets = signal<Record<string, SimilarRecording[] | undefined>>({});
  similarLoading = signal<string | null>(null);
  similarError = signal<{ key: string; message: string } | null>(null);

  similarFor(rec: any): SimilarRecording[] | undefined {
    return this.similarSets()[this.transcriptKey(rec)];
  }

  similarErrorFor(rec: any): string | null {
    const err = this.similarError();
    return err && err.key === this.transcriptKey(rec) ? err.message : null;
  }

  /**
   * Rank sibling captures by the similarity of their AI metadata (one
   * embedding call, cached shell-side). Toggles: a second click hides the
   * list without re-querying. Only tagged captures can be matched, so an
   * untagged library honestly returns an empty list.
   */
  async toggleSimilar(rec: any): Promise<void> {
    if (!this.aiAvailable) return;
    const key = this.transcriptKey(rec);
    if (this.similarSets()[key] !== undefined) {
      this.similarSets.update((m) => {
        const next = { ...m };
        delete next[key];
        return next;
      });
      return;
    }
    if (this.similarLoading() !== null) return;
    const filePath = String(rec?.filePath ?? '');
    if (!filePath) return;
    this.similarLoading.set(key);
    this.similarError.set(null);
    try {
      const hits = await this.bridge.recordingsSimilar(filePath, 6);
      this.similarSets.update((m) => ({ ...m, [key]: hits }));
    } catch (e) {
      this.similarError.set({
        key,
        message:
          typeof e === 'string'
            ? e
            : 'Similarity needs Ollama running with an embedding model pulled.',
      });
    } finally {
      this.similarLoading.set(null);
    }
  }

  playSimilar(hit: SimilarRecording): void {
    void this.startPlayback({
      native: true,
      filePath: hit.filePath,
      fileName: hit.fileName,
      kind: null,
    });
  }

  /**
   * Load persisted AI metadata/thumbnails for the library (no model run). The
   * shell generates them; this view only reads the sidecars the automatic
   * pipeline wrote.
   */
  private async loadPersistedAi(): Promise<void> {
    // Sidecar READS work over the LAN gateway too (a TV browser shows the same
    // summary, tags and poster), so this is gated on a shell being present
    // rather than on the host-only AI surface.
    if (!this.bridge.isNative) return;
    for (const rec of this.nativeRecordings()) {
      if (this.isFailedCapture(rec)) continue;
      const filePath = String(rec?.filePath ?? '');
      if (!filePath) continue;
      await this.loadAiFor(rec);
    }
  }

  /** One row's AI document + thumbnail (`force` re-reads an already-loaded
   *  row after the pipeline reports new work). */
  private async loadAiFor(rec: any, force = false): Promise<void> {
    const key = this.transcriptKey(rec);
    const filePath = String(rec?.filePath ?? '');
    if (!filePath) return;
    if (force || this.aiMetas()[key] === undefined) {
      const meta = await this.bridge.recordingAiMetaLoad(filePath).catch(() => null);
      if (meta) this.aiMetas.update((m) => ({ ...m, [key]: meta }));
    }
    if (this.isVideoRecording(rec) && (force || this.thumbs()[key] === undefined)) {
      const thumb = await this.bridge.recordingThumbnailLoad(filePath).catch(() => null);
      if (!thumb) return;
      const url = await this.bridge.nativePathUrl(thumb.thumbPath);
      this.thumbs.update((m) => ({ ...m, [key]: thumb }));
      this.thumbUrls.update((m) => ({ ...m, [key]: url ?? undefined }));
    }
  }

  /**
   * The shell announces each capture it finishes post-processing
   * (`recording://ai`), so an open library shows the transcript, summary,
   * analysis, tags and thumbnail as they land — no reload, no model call here.
   */
  private async listenRecordingAi(): Promise<void> {
    if (!this.bridge.isNative) return;
    try {
      const { listen } = await import('@tauri-apps/api/event');
      this.aiUnlisten = await listen<{ filePath: string }>('recording://ai', (event) => {
        const filePath = String(event.payload?.filePath ?? '');
        if (!filePath) return;
        const rec =
          this.nativeRecordings().find((r) => String(r?.filePath ?? '') === filePath) ??
          { native: true, filePath };
        this.reloadTranscriptText(rec);
        this.setTranscriptSource(rec, null);
        void this.refreshTranscriptRow(rec).then(() => this.loadAiFor(rec, true));
      });
    } catch {
      /* plain browser: no shell events */
    }
  }

  /** Re-read just one row's transcript provenance (the sidecar changed). */
  private async refreshTranscriptRow(rec: any): Promise<void> {
    const filePath = String(rec?.filePath ?? '');
    if (!filePath || !this.nativeMedia.available) return;
    try {
      const source = (await this.nativeMedia.recordingTranscriptSource?.(filePath)) ?? null;
      if (!source) return;
      const language = (await this.nativeMedia.recordingTranscriptLanguage?.(filePath)) ?? null;
      this.setTranscriptSource(rec, source);
      this.setTranscriptLanguage(rec, language);
    } catch {
      /* older shell: nothing to refresh */
    }
  }

  // ---------------------------------------------------------------------
  // Semantic transcript search (local embeddings)
  // ---------------------------------------------------------------------

  semanticQuery = signal('');
  semanticHits = signal<RecordingSemanticHit[]>([]);
  semanticLoading = signal(false);
  semanticError = signal<string | null>(null);
  private semanticTimer: ReturnType<typeof setTimeout> | null = null;
  /** Guards against an older, slower search overwriting a newer one. */
  private semanticSeq = 0;

  /**
   * Search the library by meaning, not substring: paraphrases and
   * differently-worded mentions still match. Embedding is local, so the
   * first search on a cold cache can take a few seconds on a slow box.
   */
  onSemanticSearch(value: string): void {
    this.semanticQuery.set(value);
    if (this.semanticTimer !== null) clearTimeout(this.semanticTimer);
    this.semanticTimer = setTimeout(() => {
      void (async () => {
        const q = value.trim();
        if (!q) {
          this.semanticSeq++;
          this.semanticHits.set([]);
          this.semanticError.set(null);
          this.semanticLoading.set(false);
          return;
        }
        if (!this.aiAvailable) {
          this.semanticError.set('Semantic search needs the desktop app (local embeddings).');
          return;
        }
        const seq = ++this.semanticSeq;
        this.semanticLoading.set(true);
        this.semanticError.set(null);
        try {
          const hits = await this.bridge.ollamaTranscriptSearch(q, 12);
          if (seq === this.semanticSeq) this.semanticHits.set(hits);
        } catch (e) {
          if (seq !== this.semanticSeq) return;
          this.semanticHits.set([]);
          this.semanticError.set(
            typeof e === 'string'
              ? e
              : 'Semantic search failed — is Ollama running with an embedding model pulled?',
          );
        } finally {
          if (seq === this.semanticSeq) this.semanticLoading.set(false);
        }
      })();
    }, 500);
  }

  playSemanticHit(hit: RecordingSemanticHit): void {
    void this.startPlayback({
      native: true,
      filePath: hit.filePath,
      fileName: hit.fileName,
      kind: 'radio',
    });
  }

  /** Bumped when a row's own protection changes, so the template re-reads it. */
  private retentionRev = signal(0);

  isRecProtected(rec: any): boolean {
    this.retentionRev();
    return isProtected(String(rec.id ?? rec.filePath));
  }

  toggleProtect(rec: any): void {
    const id = String(rec.id ?? rec.filePath);
    setProtected(id, !isProtected(id));
    this.retentionRev.update((n) => n + 1);
  }

  /** SD artwork + cast keyed by SD program id. */
  programDetails = signal<Record<string, RecordingDetail>>({});

  /** Show title → SD program id, resolved by title search for rows that
   *  carry no scheduled sdProgramId (manual / local IPTV recordings).
   *  Persisted: ~2.4 s per title against the 109k-row live capture map is
   *  paid once per title, ever — hits (and empty-string misses) restore
   *  instantly on the next session. */
  private readonly titleLookupStore = 'recordings.sd-title-lookup:';
  private titleMatches = signal<Record<string, string>>({});
  /** Titles that searched and honestly didn't match — skip re-queries. */
  private titleMisses = new Set<string>();
  /** SD capture station art keyed by lowercase brand name — best-effort
   *  channel-logo fallback for tiles whose series didn't resolve. */
  private stationLogos = signal<Map<string, string>>(new Map());
  private stationLogosLoaded = false;

  /** Recording show title → SD lookup key (alnum only, FFmpeg titles
   *  carry dots/pipes that won't appear in guide titles). */
  private titleKey(value: string | undefined): string {
    return (value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  /** Load the persisted title → programId map (misses as ''). */
  private restoreTitleLookup(): void {
    try {
      const raw = localStorage.getItem(this.titleLookupStore);
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<string, string>;
      for (const [key, id] of Object.entries(saved)) {
        if (id) this.titleMatches.update((m) => ({ ...m, [key]: id }));
        else this.titleMisses.add(key);
      }
    } catch { /* private mode / corrupt */ }
  }

  private persistTitleLookup(): void {
    try {
      const merged = { ...JSON.parse(localStorage.getItem(this.titleLookupStore) || '{}') } as Record<string, string>;
      for (const key of [...Object.keys(this.titleMatches()), ...this.titleMisses]) {
        merged[key] = this.titleMatches()[key] ?? '';
      }
      localStorage.setItem(this.titleLookupStore, JSON.stringify(merged));
    } catch { /* private mode / quota */ }
  }

  /** A row's SD program id: scheduled metadata first, else the title match. */
  private programIdFor(rec: any): string | null {
    return (rec?.sdProgramId as string | undefined)
      ?? this.titleMatches()[this.titleKey(rec?.showTitle)]
      ?? null;
  }

  detailFor(rec: any): RecordingDetail | null {
    const id = this.programIdFor(rec);
    return id ? this.programDetails()[id] ?? null : null;
  }

  /** The value most of `values` agree on, or null when they split — a show
   *  tile must not wear one episode's answer as if it were the show's. */
  private static dominant<T>(values: readonly T[]): T | null {
    if (!values.length) return null;
    const counts = new Map<T, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    let best: T | null = null;
    let bestCount = 0;
    for (const [value, count] of counts) {
      if (count > bestCount) {
        best = value;
        bestCount = count;
      }
    }
    // STRICTLY more than half: a tie says the episodes disagree.
    return bestCount * 2 > values.length ? best : null;
  }

  /** The pills a show tile wears: the kind and rating its episodes agree on and
   *  the genres most of them share (two at most). 'Other' is dropped rather
   *  than advertised — a group nothing has placed should say nothing, and the
   *  capture tiles inside it already say what they know. */
  showPills(group: any): { kind: LibraryKind | null; rating: string | null; genres: string[] } {
    const rows = (group?.recordings ?? []) as any[];
    const kinds = rows.map((rec) => this.kindOf(rec)).filter((kind) => kind !== 'Other');
    const ratings = rows
      .map((rec) => this.ratingOf(rec))
      .filter((rating): rating is string => !!rating);
    const genreCounts = new Map<string, number>();
    const genreLabels = new Map<string, string>();
    for (const rec of rows) {
      for (const genre of this.genresOf(rec)) {
        const key = genre.toLowerCase();
        genreLabels.set(key, genreLabels.get(key) ?? genre);
        genreCounts.set(key, (genreCounts.get(key) ?? 0) + 1);
      }
    }
    const genres = [...genreCounts.entries()]
      .sort((a, b) => b[1] - a[1] || (genreLabels.get(a[0]) ?? a[0]).localeCompare(genreLabels.get(b[0]) ?? b[0]))
      .slice(0, 2)
      .map(([key]) => genreLabels.get(key) ?? key);
    return {
      kind: RecordingsListComponent.dominant(kinds),
      rating: RecordingsListComponent.dominant(ratings),
      genres,
    };
  }

  /** Poster for a show tile: SD series art, the airing's icon, or the local
   *  guide's programme art — the SHOW, never the network logo. */
  showPoster(group: any): string | null {
    for (const rec of group.recordings) {
      const img = this.posterArtFor(rec);
      if (img) return img;
    }
    return null;
  }

  /**
   * Tile image when no show artwork exists: a frame from the capture — the
   * vision-chosen thumbnail when one was generated, else the plain poster
   * frame. Either way it is the SHOW, not the network logo.
   */
  showPosterFrame(group: any): string | null {
    for (const rec of group.recordings) {
      if (this.posterArtFor(rec)) continue;
      const frame = this.thumbnailUrlFor(rec) ?? this.posterFrameFor(rec);
      if (frame) return frame;
    }
    return null;
  }

  /**
   * Best-effort channel logo from the capture's station metadata (IPTV
   * guide names usually carry the network brand — "Grit", "ION Mystery")).
   * Exact normalized name first, then containment either way (brand names
   * appear inside guide titles like "ION Mystery HD"). Data-URL-free:
   * these ride the artwork proxy funnel like any remote art.
   */
  stationLogoFor(channelName: string | undefined): string | null {
    const name = String(channelName ?? '').trim().toLowerCase();
    // Sub-3-char names never match: 'io' would hit every 'ION…' brand and
    // recycle the wrong logo.
    if (name.length < 3) return null;
    const logos = this.stationLogos();
    const direct = logos.get(name);
    if (direct) return direct;
    for (const [key, logo] of logos) {
      if (key.length >= 3 && (key.includes(name) || name.includes(key))) {
        return logo;
      }
    }
    return null;
  }

  /** Fan the station metadata into the brand-name → logo map (once). */
  private async loadStationLogos(): Promise<void> {
    if (this.stationLogosLoaded) return;
    this.stationLogosLoaded = true;
    const stations = await this.nativeMedia.sdEpgStations().catch(() => null);
    if (!stations || !stations.length) return;
    const map = new Map<string, string>();
    for (const s of stations as SdStationInfo[]) {
      if (!s.logoUrl) continue;
      for (const name of [s.displayName, s.affiliate, s.callsign]) {
        const key = name?.trim().toLowerCase();
        if (key && !map.has(key)) map.set(key, s.logoUrl);
      }
    }
    this.stationLogos.set(map);
  }

  /**
   * SD metadata plumbing for the recordings library — three passes over
   * the rows, each bounded and idempotent per row so refreshes stay
   * cheap:
   * 1. Scheduled-id details (the DVR sidecar metadata path).
   * 2. Title fallback (SD series search) for rows with no scheduled id.
   * 3. Per-episode airings (title, description, season and episode) for
   *    rows that ended up with a series id but no complete SD metadata.
   * Channel-logo fallback only matters on the desktop shell; plain
   * browsers simply see none — same as when no SD artwork exists.
   */
  private async loadProgramDetails(): Promise<void> {
    if (!this.nativeMedia.available) return;
    this.restoreTitleLookup();
    // Sidecars land FIRST so rows resolved last time don't re-pay the
    // title search / detail queries (offline sessions lean on them); the
    // live passes below still overwrite the seeded maps when the capture
    // can answer — fresher beats cached.
    await this.sideloadSidecars();
    const known = this.programDetails();
    const ids = [...new Set(this.recordings().map((r) => this.programIdFor(r)))]
      .filter((id): id is string => !!id
        && (known[id] === undefined || this.sidecarSeededIds.has(id))
        && !this.detailFetched.has(id));
    await this.pool(ids, RecordingsListComponent.DETAIL_CONCURRENCY, (id) => this.loadDetailFor(id));
    // Pass 2: rows with no scheduled sdProgramId (manual / local IPTV
    // captures) resolve their series by display title against the
    // capture's search (titles tolerate substring + space-as-%). Bounded
    // per load; results — hits AND misses — persist so the ~2.4 s per
    // title is paid once, ever.
    const pending = new Map<string, string>();
    for (const rec of this.recordings()) {
      if (this.detailFor(rec)) continue;
      const display = String(rec?.showTitle ?? '').trim();
      const key = this.titleKey(display);
      if (!key || this.titleMisses.has(key) || pending.has(key)) continue;
      pending.set(key, display);
    }
    const searches = [...pending.entries()].slice(0, RecordingsListComponent.TITLE_SEARCH_PER_LOAD);
    await this.pool(searches, RecordingsListComponent.DETAIL_CONCURRENCY, async ([key, display]) => {
      const hits = await this.nativeMedia.sdEpgProgramSearch(display, 1).catch(() => null);
      const id = hits?.[0]?.programId;
      if (!id) {
        this.titleMisses.add(key);
        this.persistTitleLookup();
        return;
      }
      this.titleMatches.update((m) => ({ ...m, [key]: id }));
      this.persistTitleLookup();
      await this.loadDetailFor(id);
    });
    // Aired-through helpers awaited (cheap: one station fan + ~2 ms per
    // airing row) so the load completes as one internally-consistent step.
    await this.loadStationLogos();
    await this.loadAiringMeta();
    // Persist what this pass resolved: recorded sidecars (`<file>.sd.json`
    // next to the media) keep the metadata available across restarts once
    // the capture window has rolled past the airing.
    await this.saveSidecars();
  }

  // ------------------------------------------------------------------
  // Per-recording SD metadata SIDEcars (`<file>.sd.json` next to the
  // media, via recording_sd_meta_load/save). Live SD queries stay the
  // fresher source — they run first and own the in-memory maps; sidecars
  // fill the gaps, most importantly once the capture no longer covers
  // the ~7-day window an episode aired in.
  // ------------------------------------------------------------------

  /** Rows whose sidecar was consulted this session. rec ids (file paths)
   *  are stable per row, so the sets survive refresh enumerations. */
  private sidecarProcessed = new Set<string>();
  /** Detail ids fetched (or attempted) this session — refreshes don't
   *  re-query them. */
  private detailFetched = new Set<string>();
  /** Detail maps seeded from a sidecar (live detail re-fetched over them
   *  when the capture can answer; kept when it can't). */
  private sidecarSeededIds = new Set<string>();
  /** Rows with a live sidecar (loaded this session, or written just now). */
  private sidecarLoadedRows = new Set<string>();
  /** Sidecar schema version per row, so a v2 payload written before the kind
   *  and rating fields existed is upgraded once the capture can still fill
   *  them. */
  private sidecarVersions = new Map<string, number>();
  /** Rows whose sidecar needs an initial write or an episode-metadata upgrade. */
  private needsSidecarWrite = new Set<string>();

  /*
   * How many shell reads the enrichment passes keep in flight.
   *
   * Every one of these calls is an independent answer about ONE row, and the
   * gateway answers each on its own — but the passes used to await them one at
   * a time, so a 200-capture library paid the SUM of 200 sidecar reads before a
   * single kind, genre or rating could be drawn. Measured on the bench
   * (2026-11-11, live library over the LAN gateway): the first priced tile
   * arrived 5.5-8.2 s after the tiles themselves. Kept modest on purpose — this
   * is a background fill, and it shares a box with captures and transcodes.
   */
  private static readonly SIDECAR_CONCURRENCY = 8;
  private static readonly DETAIL_CONCURRENCY = 4;
  /** Per-load budgets, unchanged: a cold library fills in over a few visits. */
  private static readonly TITLE_SEARCH_PER_LOAD = 8;
  private static readonly AIRING_LOOKUP_PER_LOAD = 8;

  /** Run `fn` over `items` with at most `limit` in flight (in order). */
  private async pool<T>(
    items: readonly T[],
    limit: number,
    fn: (item: T) => Promise<void>,
  ): Promise<void> {
    let next = 0;
    const workers = Array.from(
      { length: Math.max(1, Math.min(limit, items.length)) },
      async () => {
        while (next < items.length) {
          const item = items[next++];
          await fn(item);
        }
      },
    );
    await Promise.all(workers);
  }

  /** Seed the in-memory enrichment from each native row's sidecar. */
  private async sideloadSidecars(): Promise<void> {
    const pending = (this.recordings() as any[]).filter((rec) => {
      if (!rec?.native || !rec?.filePath) return false;
      if (rec.id === undefined || rec.id === null) return false;
      if (this.sidecarProcessed.has(rec.id)) return false;
      this.sidecarProcessed.add(rec.id);
      return true;
    });
    if (!pending.length) return;
    // ONE read for the whole load. A sidecar is a small JSON file per capture,
    // and asking one IPC at a time made the sidecars the page's entry fee: a
    // 200-capture library spent 200 round trips before a single kind, genre or
    // rating could be drawn. The answer is positional, so the rows keep their
    // own sidecar without re-matching paths; a shell that predates the batch
    // command answers null and the per-row read below still fills the load in.
    const batch = typeof this.nativeMedia.recordingSdMetaLoadMany === 'function'
      ? await this.nativeMedia.recordingSdMetaLoadMany(pending.map((rec) => rec.filePath)).catch(() => null)
      : null;
    if (Array.isArray(batch)) {
      pending.forEach((rec, i) => this.applySidecar(rec, batch[i]));
      return;
    }
    await this.pool(pending, RecordingsListComponent.SIDECAR_CONCURRENCY, async (rec) => {
      this.applySidecar(rec, await this.nativeMedia.recordingSdMetaLoad(rec.filePath).catch(() => null));
    });
  }

  /**
   * Seed the enrichment maps from ONE row's sidecar payload.
   *
   * Extracted from the read loop so the batched path and the per-row fallback
   * apply a payload identically — two copies of this is how a row would end up
   * with its neighbour's episode metadata.
   */
  private applySidecar(rec: any, meta: any): void {
    {
      if (!meta || typeof meta !== 'object') return;
      const programId = typeof meta.programId === 'string' && meta.programId ? meta.programId : null;
      if (programId) {
        const key = this.titleKey(rec.showTitle);
        if (key && !this.titleMatches()[key] && !this.titleMisses.has(key)) {
          this.titleMatches.update((m) => ({ ...m, [key]: programId }));
          this.persistTitleLookup();
        }
        const detail = this.detailFromSidecar(meta);
        if (detail) {
          this.sidecarSeededIds.add(programId);
          if (this.programDetails()[programId] === undefined) {
            this.programDetails.update((m) => ({ ...m, [programId]: detail }));
          }
        }
      }
      const sidecarAiring = {
        episodeTitle: typeof meta.episodeTitle === 'string' ? meta.episodeTitle : '',
        description: typeof meta.episodeDescription === 'string' ? meta.episodeDescription : null,
        seasonNumber: this.positiveEpisodeNumber(meta.seasonNumber),
        episodeNumber: this.positiveEpisodeNumber(meta.episodeNumber),
      };
      if (meta.seasonEpisodeLookupAttempted === true) {
        this.airingLookupAttempted.add(String(rec.id));
      }
      if (sidecarAiring.episodeTitle || sidecarAiring.seasonNumber || sidecarAiring.episodeNumber) {
        // Sidecar episode metadata also enriches DVR rows after restart.
        this.airingsByRow.update((m) => ({ ...m, [rec.id]: sidecarAiring }));
      }
      this.sidecarVersions.set(String(rec.id), Number(meta.v) || 0);
      if (!Number.isFinite(Number(meta.v)) || Number(meta.v) < 2) {
        this.needsSidecarWrite.add(rec.id);
      } else if (!sidecarAiring.episodeTitle && !sidecarAiring.seasonNumber && !sidecarAiring.episodeNumber) {
        // A v2 sidecar with no episode metadata is a sticky miss.
        this.airingsByRow.update((m) => ({ ...m, [rec.id]: null }));
      }
      this.sidecarLoadedRows.add(rec.id);
    }
  }

  /** Rebuild a RecordingDetail from a sidecar payload. An art-less sidecar is
   *  still worth seeding: it holds what the guide said about the programme —
   *  its genres, its kind and the content rating — which is exactly what the
   *  library's filters read after the capture window has rolled past the
   *  airing. The live paths overwrite the seed whenever the capture can still
   *  answer, so a fresher answer always wins. */
  private detailFromSidecar(meta: any): RecordingDetail | null {
    const images = Array.isArray(meta.images)
      ? meta.images.filter((u: unknown) => typeof u === 'string' && !!u)
      : [];
    const cast = Array.isArray(meta.cast)
      ? meta.cast
          .map((m: any) => ({
            name: String(m?.name ?? ''),
            role: typeof m?.role === 'string' ? m.role : null,
            headshot: typeof m?.headshot === 'string' ? m.headshot : null,
          }))
          .filter((m: any) => m.name)
      : [];
    return {
      images,
      cast,
      genres: Array.isArray(meta.genres) ? meta.genres.map(String) : [],
      description: typeof meta.description === 'string' ? meta.description : null,
      entityType: typeof meta.entityType === 'string' && meta.entityType ? meta.entityType : null,
      rating: typeof meta.rating === 'string' && meta.rating ? meta.rating : null,
    };
  }

  /** A sidecar written before the kind/rating fields is upgraded once the live
   *  detail can fill them, so a rating learned today outlives the guide row it
   *  came from instead of vanishing with the capture window. */
  private sidecarNeedsPrice(rowId: string, rec: any): boolean {
    if ((this.sidecarVersions.get(rowId) ?? 0) >= 3) return false;
    const detail = this.detailFor(rec);
    return !!(detail?.rating || detail?.entityType);
  }

  /** Compose the sidecar payload from a row's current enrichment. */
  private sidecarPayload(rec: any): unknown {
    const detail = this.detailFor(rec);
    const airing = this.airingFor(rec);
    return {
      v: 3,
      programId: this.programIdFor(rec),
      title: rec.showTitle ?? null,
      images: detail?.images.slice(0, 4) ?? [],
      cast: detail?.cast.slice(0, 8) ?? [],
      genres: detail?.genres ?? [],
      description: detail?.description ?? null,
      entityType: detail?.entityType ?? null,
      rating: detail?.rating ?? null,
      episodeTitle: airing?.episodeTitle ?? rec.episodeTitle ?? null,
      episodeDescription: airing?.description ?? null,
      seasonNumber: airing?.seasonNumber ?? null,
      episodeNumber: airing?.episodeNumber ?? null,
      seasonEpisodeLookupAttempted: this.airingLookupAttempted.has(String(rec.id)),
    };
  }

  /** Write missing or upgradable sidecars: native rows with a resolved
   *  series id but no sidecar yet + older sidecars that lacked episode
   *  metadata (upgraded when pass-3 filled it). One write per row. */
  private async saveSidecars(): Promise<void> {
    const writes = (this.recordings() as any[]).filter((rec) => {
      const rowId = rec?.id;
      if (!rec?.native || !rec?.filePath || rowId === undefined || rowId === null) return false;
      if (!this.programIdFor(rec)) return false;
      const alreadyOnDisk = this.sidecarLoadedRows.has(rowId);
      if (alreadyOnDisk && !this.needsSidecarWrite.has(rowId)
        && !this.sidecarNeedsPrice(String(rowId), rec)) return false;
      return true;
    });
    await this.pool(writes, RecordingsListComponent.DETAIL_CONCURRENCY, async (rec) => {
      const rowId = rec.id;
      const saved = await this.nativeMedia.recordingSdMetaSave(rec.filePath, this.sidecarPayload(rec));
      if (saved) {
        this.sidecarLoadedRows.add(rowId);
        this.needsSidecarWrite.delete(rowId);
      }
    });
  }

  /** Per-episode metadata keyed by recording row id. A null value marks
   *  a searched-and-missed row (recording time outside the capture's
   *  ~7-day window) so refreshes don't re-pay it. */
  private airingsByRow = signal<Record<string, {
    episodeTitle: string;
    description: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
  } | null | undefined>>({});
  private airingLookupAttempted = new Set<string>();

  /** A recording row's airing metadata once resolved (undefined = not
   *  queried yet, null = queried and outside the capture window). */
  airingFor(rec: any): {
    episodeTitle: string;
    description: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
  } | null | undefined {
    return this.airingsByRow()[rec?.id];
  }

  episodeLabelFor(rec: any): string | null {
    const airing = this.airingFor(rec);
    const season = airing?.seasonNumber;
    const episode = airing?.episodeNumber;
    const ordinal = season && episode
      ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
      : season
        ? `Season ${season}`
        : episode
          ? `Episode ${episode}`
          : '';
    const sourceTitle = airing?.episodeTitle || rec?.episodeTitle || '';
    const ordinalPrefix = /^\s*(?:s(?:eason)?\s*\d+\s*[-.: ]*\s*e(?:p(?:isode)?)?\s*\d+|\d+\s*x\s*\d+)\b\s*(?:[-:|]\s*)?/i;
    const title = ordinal ? sourceTitle.replace(ordinalPrefix, '').trim() : sourceTitle;
    const label = [ordinal, title].filter(Boolean).join(' · ');
    return label || null;
  }

  private positiveEpisodeNumber(value: unknown): number | null {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isInteger(number) && number > 0 ? number : null;
  }

  /** Pass 3: episode metadata for rows WITH a series id but no complete
   *  season/episode ordinal. The SD capture's schedules rasterizer matches
   *  by start epoch — ~2 ms per row. */
  private async loadAiringMeta(): Promise<void> {
    const wanted = new Map<string, any>();
    for (const rec of this.recordings()) {
      if (!this.programIdFor(rec)) continue;
      const ts = this.recordingTimeMs(rec);
      if (!ts || rec?.id === undefined || rec?.id === null) continue;
      const rowId = String(rec.id);
      const known = this.airingsByRow()[rowId];
      if (this.airingLookupAttempted.has(rowId) || known === null
        || (known?.seasonNumber && known?.episodeNumber)) continue;
      wanted.set(rec.id, rec);
    }
    const batch = [...wanted.entries()].slice(0, RecordingsListComponent.AIRING_LOOKUP_PER_LOAD);
    await this.pool(batch, RecordingsListComponent.DETAIL_CONCURRENCY, async ([rowId, rec]) => {
      const key = String(rowId);
      this.airingLookupAttempted.add(key);
      const airing = await this.nativeMedia
        .sdEpgProgramAiring(this.programIdFor(rec)!, this.recordingTimeMs(rec))
        .catch(() => null);
      const previous = this.airingsByRow()[key];
      this.airingsByRow.update((m) => ({
        ...m,
        [key]: airing || previous
          ? {
              episodeTitle: airing?.episodeTitle || previous?.episodeTitle || rec.episodeTitle || '',
              description: airing?.description ?? previous?.description ?? null,
              seasonNumber: airing?.seasonNumber ?? previous?.seasonNumber ?? null,
              episodeNumber: airing?.episodeNumber ?? previous?.episodeNumber ?? null,
            }
          : null,
      }));
      // Sided rows that just gained episode meta rewrite their sidecar.
      this.needsSidecarWrite.add(rowId);
    });
  }

  private async loadDetailFor(id: string): Promise<void> {
    this.detailFetched.add(id); // attempted counts; failures lean on sidecars
    const d = await this.nativeMedia.sdEpgProgramDetail(id).catch(() => null);
    if (!d) return;
    const detail: RecordingDetail = {
      images: d.artwork.map((a) => imageDataUrl(a.mime, a.dataBase64)).filter(Boolean),
      cast: d.cast.map((m) => ({
        name: m.name,
        role: m.role,
        headshot: imageDataUrl('image/jpeg', m.imageBase64) || null,
      })),
      genres: d.genres,
      description: d.description ?? null,
      entityType: (d as { entityType?: string | null }).entityType ?? null,
      rating: (d as { rating?: string | null }).rating ?? null,
    };
    this.programDetails.update((cur) => ({ ...cur, [id]: detail }));
  }

  /** EPG metadata captured when the recording was scheduled. */
  private scheduleMeta(fileName: string): any {
    const sched = this.scheduler.schedules().find((s) => s.fileName === fileName);
    if (!sched) return {};
    const meta = loadRecordingMeta(sched.id);
    return {
      description: sched.description,
      episodeTitle: sched.episodeTitle,
      sdProgramId: meta?.sdProgramId ?? null,
      cast: meta?.cast ?? [],
      iconUrl: meta?.iconUrl ?? null,
    };
  }


  constructor(
    private localRecordings: LocalIptvRecordingsService,
    private scheduler: IptvRecordingSchedulerService,
  ) {}

  ngOnInit() {
    void this.viewing.load(this.viewing.profile());
    if (typeof window !== 'undefined') {
      window.addEventListener('voice-play-media-show', this.voicePlayShowHandler as EventListener);
    }
    // A request that already exists when this page is created (the shell sets
    // it and navigates in the same breath) plays as soon as the rows land.
    const asked = this.nativeMedia.playOnScreenRequest?.();
    if (asked && asked.token !== this.playedRequestToken) {
      this.playedRequestToken = asked.token;
      this.pendingPlay = asked.filePath;
    }

    // Local mode: completed recordings live in this browser's OPFS
    // (iptv-recordings/).
    this.refreshLocal();
    void this.listenFailureDiagnoses();
    void this.listenRecordingAi();
    // What the app thinks the user would record, from the library's own taste
    // (off until they ask for it, so this is one cheap read).
    void this.loadAutoRecord();
    void this.listenAutoRecord();
    // What the host's deploys did to recordings: the bell's notice about a cut
    // is dismissible, the shell's own record is not.
    void this.loadDeployCuts();
    // A link from the bell arrives with `?show=<title>` and rows may already be
    // in memory (a revisit), so this is tried here as well as after a load.
    this.applyShowLink();
    // `?resumed=1` narrows the library before the rows arrive: the choice is
    // the URL's, and the grid re-derives when the captures land. Read here so a
    // reload, a bookmark and a link pasted to somebody else all open the same
    // view — the chip only writes what this reads.
    if ((this.route?.snapshot.queryParamMap.get('resumed') ?? '') === '1') {
      this.onlyResumed.set(true);
    }
    // ...and `?view=captures` opens the flat list instead of the show grid,
    // which is what a link to one particular file wants. The show grid is the
    // default: a library is a set of shows, not a folder of files.
    if ((this.route?.snapshot.queryParamMap.get('view') ?? '') === 'captures') {
      this.viewMode.set('captures');
    }
  }

  /**
   * `?show=<title>` opens that show's episodes.
   *
   * The bell's deploy notice links here with the show it interrupted: the app
   * resumed that airing at startup, so there IS a row to look at — but it is one
   * of two hundred tiles, and landing on the grid leaves the user to find it.
   * A title that matches no group is ignored rather than announced: the show may
   * have been pruned, and the grid is still the honest answer.
   */
  /** How far a capture's start may sit from a deploy's stamp and still be it. */
  static readonly RESUMED_MATCH_MS = 20 * 60_000;

  private applyShowLink(): void {
    if (this.selectedShow()) { return; }
    const asked = (this.route?.snapshot.queryParamMap.get('show') ?? '').trim();
    if (!asked) { return; }
    const wanted = this.normalizeVoiceTitle(asked);
    const groups = this.groupedRecordings();
    const group = groups.find((g: any) => g.title === asked)
      ?? groups.find((g: any) => this.normalizeVoiceTitle(String(g.title ?? '')) === wanted);
    if (!group) { return; }
    this.selectedShow.set(group.title);
    // The marker's own link narrows the show to the interrupted episodes; the
    // bell's plain `?show=` deliberately does not, because a notice from a
    // deploy that cut four shows is not this show's filter.
    const at = Number(this.route?.snapshot.queryParamMap.get('at') ?? 0) || 0;
    if (at > 0) { this.playResumedCapture(group, at); }
  }

  /**
   * The capture a deploy cut is the one that BEGAN at the cut: the app resumes
   * the interrupted airing at startup, so that row's start sits within minutes
   * of the deploy's own stamp. Opening the show and leaving eight episodes lined
   * up is "here is roughly it"; this plays the one the notice is about, and
   * falls back to the list when nothing starts close enough (an old deploy, a
   * pruned capture) rather than guessing at an episode.
   */
  private playResumedCapture(group: any, atMs: number): void {
    const rows: any[] = group?.recordings ?? [];
    // A capture whose own window COVERS the stamp IS that airing, whatever its
    // start says — a joined recording begins at its first part and can run for
    // hours, so start-to-start distance is the wrong test for the long ones.
    // This is what lets the library open a capture that began well before the
    // airing an attention row names, instead of giving up and showing the grid.
    const exact = rows.find(rec => this.recordingTimeMs(rec) === atMs);
    if (exact) { void this.startPlayback(exact); return; }
    const covering = rows.find((rec) => {
      const from = this.recordingTimeMs(rec);
      if (!Number.isFinite(from) || from <= 0 || from > atMs) { return false; }
      const seconds = Number(rec?.durationSeconds ?? 0);
      return seconds > 0
        ? atMs <= from + seconds * 1000
        : atMs - from <= RecordingsListComponent.RESUMED_MATCH_MS;
    });
    if (covering) {
      void this.startPlayback(covering);
      return;
    }
    const nearest = rows
      .map((rec: any) => ({ rec, delta: Math.abs(this.recordingTimeMs(rec) - atMs) }))
      .filter((hit: { delta: number }) => Number.isFinite(hit.delta)
        && hit.delta <= RecordingsListComponent.RESUMED_MATCH_MS)
      .sort((a: { delta: number }, b: { delta: number }) => a.delta - b.delta)[0];
    if (nearest) { void this.startPlayback(nearest.rec); }
  }

  /**
   * Rows that ARE the capture an update interrupted, by row key.
   *
   * Two sources, and the second outlives the first: the bell's notice (what
   * announced the cut) and the host's own deploy record (`deploy-cuts.json`),
   * which no dismissal touches. Each source names ONE row per capture — the
   * episode that began at the cut, nearest-first, inside the show it names —
   * because a cut resumed one airing. Marking every row that merely started
   * nearby turned a marathon of one show into nine "resumed" tiles (bench
   * 2026-11-05).
   */
  /**
   * The deploy that cut a capture, from the capture's OWN sidecar
   * (`<stem>.deploy.json`).
   *
   * The bell's notice is a moment — read, then dismissed — and the host's
   * `deploy-cuts.json` keeps twenty entries, so both eventually forget. The
   * shell writes the same fact beside the media when it resumes an interrupted
   * airing, which is why this is the only source that lasts as long as the
   * recording does.
   */
  private readonly deployCutMarks = signal<Record<string, { version: string; parts: number }>>({});
  private readonly deployCutChecked = new Set<string>();

  readonly resumedMarks = computed(() => {
    const picked = new Map<string, { version: string; delta: number; at: number }>();
    const groups = this.groupedRecordings();
    const mark = (show: string | undefined, atMs: number | undefined, version?: string) => {
      const title = this.normalizeVoiceTitle(String(show ?? ''));
      const at = Number(atMs ?? 0);
      if (!title || at <= 0) { return; }
      const group: any = groups.find(
        (g: any) => this.normalizeVoiceTitle(String(g.title ?? '')) === title,
      );
      const nearest = ((group?.recordings ?? []) as any[])
        .map((rec) => ({ rec, delta: Math.abs(this.recordingTimeMs(rec) - at) }))
        .filter((hit) => hit.delta <= RecordingsListComponent.RESUMED_MATCH_MS)
        .sort((a, b) => a.delta - b.delta)[0];
      if (!nearest) { return; }
      const key = this.rowKey(nearest.rec);
      if (!key) { return; }
      const named = String(version ?? '').trim();
      // One capture can be cut MORE THAN ONCE (each deploy resumes it), and the
      // row it became begins at the FIRST of those cuts, so the deploy whose
      // stamp sits nearest the row's start is the one that cut it. Comparing
      // deltas ACROSS sources is what stops the oldest deploy from naming a row
      // simply because it was read last — bench: 0.2.438's cut rendered as
      // 0.2.437, whose stamp sat 21 minutes earlier. A tie within a minute goes
      // to the later deploy, and a named version beats a blank.
      const previous = picked.get(key);
      const closer = !previous || nearest.delta < previous.delta - 60_000;
      const tie = !!previous && Math.abs(nearest.delta - previous.delta) <= 60_000;
      if (closer || (tie && (at > previous!.at
        || (at === previous!.at && !!named && !previous!.version)))) {
        picked.set(key, { version: named, delta: nearest.delta, at });
      }
    };
    for (const n of this.scheduler.notifications()) {
      if (n.status !== 'system' || n.target !== 'library') { continue; }
      // `Update 0.2.437 cut 2 recordings` — the notice's own wording names it.
      mark(n.show, n.atMs, /\d+\.\d+\.\d+/.exec(String(n.showTitle ?? ''))?.[0]);
    }
    for (const cut of this.deployCuts()) {
      // Only a deploy that CUT something: `waited` interrupted nothing, and
      // `none`/`unknown` are facts about the deploy, not about a capture.
      if (cut.outcome !== 'cut') { continue; }
      for (const row of cut.recordings ?? []) {
        const show = String(row ?? '').split(' — ')[0].split(' (')[0].trim();
        mark(show, cut.atMs, cut.version);
      }
    }
    for (const [key, mark] of Object.entries(this.deployCutMarks())) {
      // The capture's own sidecar is a statement ABOUT this row rather than a
      // guess from a stamp, so it wins over either feed (a delta nothing beats).
      picked.set(key, { version: mark.version, delta: -1, at: Number.MAX_SAFE_INTEGER });
    }
    return new Map([...picked].map(([key, hit]) => [key, hit.version]));
  });

  /**
   * How many library rows an update interrupted — counted as ROWS, because
   * that is what the ✂ press shows.
   *
   * The marks are keyed by capture (`id`/file name), which two rows of one
   * library can share; sizing this off the Map made the chip say 14 over a
   * narrowed view listing 17 (bench 2026-11-10, media-box, 196 rows against 20
   * deploy records). A count that disagrees with its own filter reads as a
   * bug in the filter, so both now count the same rows.
   */
  readonly resumedCount = computed(() => {
    const marks = this.resumedMarks();
    return (this.groupedRecordings() as any[]).reduce(
      (sum: number, group: any) =>
        sum +
        (((group.recordings ?? []) as any[]).filter((rec) => marks.has(this.rowKey(rec)))
          .length),
      0,
    );
  });

  /** The library can be narrowed to the captures an update interrupted. */
  readonly onlyResumed = signal(false);

  toggleResumedFilter(): void {
    const on = !this.onlyResumed();
    this.onlyResumed.set(on);
    // The URL is the record of the choice, so a reload, a bookmark and a link
    // pasted to somebody else all open the same narrowed library. Merged
    // because a bell link's own `?show=` is how a notice lands here.
    void this.router?.navigate([], {
      relativeTo: this.route ?? undefined,
      queryParams: { resumed: on ? '1' : null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** The groups the page draws — all of them, or only the resumed captures. */
  readonly visibleGroups = computed(() => {
    const marks = this.resumedMarks();
    // Filters apply to CAPTURES, then the shows are regrouped: a show whose only
    // matching episode is one film must not draw a tile claiming the rest.
    const rows = this.onlyResumed()
      ? (this.filteredRecordings() as any[]).filter((rec) => marks.has(this.rowKey(rec)))
      : this.filteredRecordings();
    return this.groupByShowTitle(rows as any[]);
  });

  /**
   * When each deploy that cut something ran, by version.
   *
   * The marks carry the version, not the deploy's stamp, and a rejoined capture
   * begins long before the deploy that finished it — so a section's own rows
   * cannot date it. This is what orders the narrowed view newest-first.
   */
  private readonly deployStamps = computed(() => {
    const stamps = new Map<string, number>();
    const note = (version: string | undefined, atMs: number | undefined) => {
      const named = String(version ?? '').trim();
      const at = Number(atMs ?? 0);
      if (!named || !(at > 0)) { return; }
      stamps.set(named, Math.max(stamps.get(named) ?? 0, at));
    };
    for (const n of this.scheduler.notifications()) {
      if (n.status !== 'system' || n.target !== 'library') { continue; }
      note(/\d+\.\d+\.\d+/.exec(String(n.showTitle ?? ''))?.[0], n.atMs);
    }
    for (const cut of this.deployCuts()) {
      if (cut.outcome !== 'cut') { continue; }
      note(cut.version ?? '', cut.atMs);
    }
    return stamps;
  });

  /**
   * The narrowed view's shape: one section per deploy that cut something.
   *
   * A week of deploys leaves twenty marked rows across a handful of shows, and
   * a flat grid of tiles answers "which of these did last night's update take?"
   * by making the reader open each one. Grouping by the version that cut them
   * answers it on the page: newest deploy first, and the rows inside each
   * section are the same show groups the grid always draws.
   */
  readonly resumedDeployGroups = computed(() => {
    const marks = this.resumedMarks();
    const rowsByVersion = new Map<string, any[]>();
    // visibleGroups(), not the whole library: a filter that excluded a capture
    // must exclude it from the section this function groups by deploy too.
    for (const group of this.visibleGroups() as any[]) {
      for (const rec of (group.recordings ?? []) as any[]) {
        const version = marks.get(this.rowKey(rec));
        if (version === undefined) { continue; }
        const rows = rowsByVersion.get(version) ?? [];
        rows.push(rec);
        rowsByVersion.set(version, rows);
      }
    }
    // A capture begins at the cut, so the newest row in a section is what dates
    // that deploy — the marks carry the version, not the deploy's own stamp.
    return [...rowsByVersion.entries()]
      .map(([version, rows]) => ({
        version,
        // When that deploy actually ran, from the sources that know it; the
        // newest marked row is only a proxy, because a rejoined capture starts
        // at its first part.
        atMs: this.deployStamps().get(version) ?? Math.max(0, ...rows.map((rec) => {
          const started = this.recordingTimeMs(rec);
          return Number.isFinite(started) ? started : 0;
        })),
        label: `${version ? `${version} cut` : 'an update with no version recorded cut'}`
          + ` ${rows.length} capture${rows.length === 1 ? '' : 's'}`,
        groups: this.groupByShowTitle(rows),
      }))
      .sort((a, b) => b.atMs - a.atMs);
  });

  /**
   * Open About's deploy record — the shell's own account of what an update cut.
   *
   * The marker says one capture was resumed; the record says what that deploy did
   * to the whole box, and it is the only surviving account of it. Read-only and
   * reachable over the LAN, so this press works wherever the library does.
   */
  openDeployRecord(): void {
    // `tab=tuners`: About draws the media-health drawer on the tuner admin tab,
    // and a link that sets the drawer but lands on another tab shows an empty
    // page (bench: the marker opened Connection & Storage and nothing else).
    void this.router?.navigate(['/about'], {
      queryParams: { tab: 'tuners', drawer: 'media-health', focus: 'deploy-cuts' },
    });
  }

  rowKey(rec: any): string {
    return String(rec?.id ?? rec?.fileName ?? rec?.filePath ?? '');
  }

  /**
   * Why this row is a capture an update interrupted, or null.
   *
   * The sentence is the marker's tooltip, and it names the deploy when either
   * source knows which one: the interruption is a fact about that build, and
   * "an update" alone leaves the reader to go looking.
   */
  resumedNote(rec: any): string | null {
    const key = this.rowKey(rec);
    const version = this.resumedMarks().get(key);
    if (version === undefined) { return null; }
    const note = version
      ? `Resumed after an update — ${version} cut this airing and the app continued it from here.`
      : 'Resumed after an update — this capture began when an update cut its airing.';
    // A row that is ONE file but several parts says so: it covers more of the
    // programme than its start suggests, and nothing else on the row explains
    // why (the parts were joined after the deploy that cut it).
    const parts = this.deployCutMarks()[key]?.parts ?? 0;
    return parts > 1
      ? `${note} ${parts} parts were rejoined into this one recording.`
      : note;
  }

  /**
   * How many of a show's episodes began when an update cut their airing.
   *
   * The per-episode marker only exists once the show is opened, and "which of my
   * shows did that update damage?" is asked from the grid: a tile that covers a
   * week of deploys needs to say so without a click on every show.
   */
  showResumedCount(group: any): number {
    const marks = this.resumedMarks();
    return ((group?.recordings ?? []) as any[]).filter((rec) => marks.has(this.rowKey(rec))).length;
  }

  /**
   * Open a show already narrowed to the episodes an update resumed.
   *
   * The tile opens eight episodes and the interrupted one is somewhere among
   * them, so the marker is the way INTO the narrowed view rather than a label.
   * The URL carries both halves (`?show=` and `?resumed=1`) so a reload lands
   * on the same one-episode view.
   */
  openShowResumed(group: any, event?: Event): void {
    // The tile's own click opens the whole show; this press means the marker.
    event?.stopPropagation();
    event?.preventDefault();
    const title = group?.title ?? null;
    this.onlyResumed.set(true);
    if (title) { this.selectedShow.set(title); }
    void this.router?.navigate([], {
      relativeTo: this.route ?? undefined,
      queryParams: { show: title, resumed: '1' },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** The tile marker's tooltip: how many episodes, and which deploys cut them. */
  showResumedNote(group: any): string | null {
    const count = this.showResumedCount(group);
    if (count === 0) { return null; }
    const marks = this.resumedMarks();
    const versions = [...new Set(((group?.recordings ?? []) as any[])
      .map((rec) => marks.get(this.rowKey(rec)))
      .filter((version): version is string => !!version))];
    const named = versions.length ? ` (${versions.join(', ')})` : '';
    return `${count} episode${count === 1 ? '' : 's'} of this show began mid-programme because an update cut the airing${named}.`;
  }

  /**
   * What the host's deploys did to recordings — `<app-data>/deploy-cuts.json`.
   *
   * Read for the same reason About's Deploy record is: it is the shell's account
   * of an interruption the app then papered over by resuming the airing, which
   * leaves the library the only place the two halves meet. One read on open, and
   * never a poll.
   */
  readonly deployCuts = signal<DeployCut[]>([]);

  private loadDeployCuts(): Promise<void> {
    if (!this.bridge.isNative) { return Promise.resolve(); }
    // Through resolve().then(): a bridge that is native but predates the command
    // has no such method at all, and that is a synchronized throw, not a
    // rejection — a marker must never be why the library fails to open.
    return Promise.resolve()
      .then(() => this.bridge.deployCuts())
      .then((cuts) => this.deployCuts.set(cuts ?? []))
      .catch(() => this.deployCuts.set([]));
  }


  private refreshLocal(): void {
    this.loading.set(true);
    void Promise.all([
      this.localRecordings.refresh(),
      this.refreshNative(),
    ])
      .then(() => { this.error.set(null); })
      .catch(() => { this.error.set('Failed to load local recordings'); })
      .finally(() => {
        this.loading.set(false);
        // A request that arrived before the rows existed (the usual case: the
        // shell navigates here and asks in the same breath) plays now.
        this.playPendingCapture();
        this.applyShowLink();
        // Sequential by design: each pass needs the previous answer to know
        // whether the next source is worth asking (SD art → guide art → a
        // frame from the capture), so a row never pays for work it bypasses.
        void this.loadProgramDetails()
          // AI sidecars are file reads, not model runs: cheap to re-scan on
          // every refresh (the guard skips keys already in memory).
          .then(() => this.loadPersistedAi())
          .then(() => this.loadTranscriptIndex(this.nativeRecordings()))
          .then(() => this.loadDeployCutMarks(this.nativeRecordings()))
          .then(() => this.loadShowArt())
          .then(() => this.loadPosterFrames());
      });
  }

  /**
   * Native recordings (desktop shell / LAN host): the SQLite index over the
   * recordings directory. Empty in plain browsers — the OPFS list is the
   * only source there. Rows keep the index shape (absolute filePath);
   * playback/download/delete dispatch on the `native` flag instead of
   * guessing from the name.
   */
  private async refreshNative(): Promise<void> {
    try {
      if (!this.bridge.isNative) {
        this.nativeRecordings.set([]);
        return;
      }
      // Heal the index first: files whose capture session ended ungracefully
      // (process killed, crash) exist on disk but were never indexed. The
      // desktop-recordings list COMPONENT used to do this on mount; since the
      // full Recordings page no longer mounts that list (the tile grid covers
      // the same library), the loader owns the reconcile now.
      const added = await this.nativeMedia.recordingsReconcile();
      if (added && added > 0) {
        console.info(`[recordings-list] reconciled ${added} unindexed recording(s) from disk`);
      }
      // Home searches the full dashboard index. Keep the usual grid small,
      // but allow its show links to open older recordings too.
      const linked = this.route?.snapshot.queryParamMap.get('show');
      const entries = await this.index.listRecent(linked ? 2000 : 200);
      const rows = entries.map((e) => this.toNativeRow(e));
      this.nativeRecordings.set(rows);
      // Sidecar reads only (no model calls): failed rows explain themselves.
      void this.loadAutoDiagnoses(rows);
      // Transcript provenance for the rows that have one (two file reads per
      // row): the panel shows what exists without loading any text.
      void this.loadTranscriptIndex(rows);
      // The deploy that cut a row is written beside the media, so it is read
      // with the rows (the record feed is the fallback, not the source).
      void this.loadDeployCutMarks(rows);
    } catch {
      this.nativeRecordings.set([]);
    }
  }

  /** Map a SQLite index entry to the row shape the list UI expects. */
  private toNativeRow(e: RecordingIndexEntry): any {
    const started = new Date(e.startedAt);
    const start = Number.isNaN(started.getTime()) ? new Date() : started;
    return {
      id: e.filePath,
      kind: e.kind,
      container: e.container,
      fileName: e.filePath.split(/[\\/]/).pop() ?? e.filePath,
      filePath: e.filePath,
      showTitle: captureTitle(e.title ?? '', e.channel) || undefined,
      channelName: e.channel?.replace(/_/g, ' ') || undefined,
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + (e.durationSeconds ?? 0) * 1000).toISOString(),
      lastModified: start.toISOString(),
      size: e.sizeBytes,
      durationSeconds: e.durationSeconds ?? 0,
      // The shell records the capture's real verdict; 'completed' is only the
      // fallback for rows written before it did.
      status: e.status || 'completed',
      captureError: e.error || undefined,
      native: true,
      ...this.scheduleMeta(e.filePath.split(/[\\/]/).pop() ?? e.filePath),
    };
  }

  /** Map an OPFS recording to the row shape the list UI expects. */
  private toRecordingRow(r: LocalIptvRecording): any {
    // EPG-scheduled recordings get their real show title / channel / window
    // from the scheduler row that produced them; manual recordings fall back
    // to the file name.
    const meta = this.scheduler.schedules().find((s) => s.fileName === r.name);
    // Descriptive file names carry show/channel for manual recordings too:
    // `Show_Channel_YYYYMMDD_HHMM.mp4` (legacy: `iptv-<ts>.mp4` → file name).
    const parsed = parseRecordingFileName(r.name, r.createdAt);
    const start = meta ? new Date(meta.startTimeMs) : parsed.date;
    const end = meta
      ? new Date(meta.endTimeMs)
      : new Date(start.getTime() + (r.durationSeconds ?? 0) * 1000);
    return {
      id: r.name,
      fileName: r.name,
      filePath: r.name,
      showTitle: meta?.showTitle || parsed.show?.replace(/_/g, ' ') || r.name,
      channelName: meta?.channelName || parsed.channel || '',
      startTime: start.toISOString(),
      endTime: end.toISOString(),
      lastModified: r.createdAt.toISOString(),
      size: r.sizeBytes,
      durationSeconds: r.durationSeconds ?? 0,
      status: 'completed',
      ...this.scheduleMeta(r.name),
    };
  }

  readonly dock = inject(MediaDockService);

  minimize(): void {
    if (this.handoff(true)) this.stopPlayback();
  }

  private handoff(allowPaused = false): boolean {
    const rec = this.currentRecording();
    return !!rec && this.dock.carry(this.videoPlayer?.nativeElement ?? null, 'Recording',
      rec.showTitle || this.selectedShow() || rec.title || rec.fileName || 'Recording',
      {id: this.recordingId(rec), profile: this.playbackProfile ?? this.viewing.profile()}, allowPaused);
  }

  ngOnDestroy(): void {
    this.flushPlayback();
    this.handoff();
    if (typeof window !== 'undefined') {
      window.removeEventListener('voice-play-media-show', this.voicePlayShowHandler as EventListener);
    }
    document.removeEventListener('keydown', this.globalPlaybackKeydownHandler);
    if (this.seekTimelineTimer) {
      clearTimeout(this.seekTimelineTimer);
      this.seekTimelineTimer = null;
    }
    if (this.semanticTimer) {
      clearTimeout(this.semanticTimer);
      this.semanticTimer = null;
    }
    this.failureUnlisten?.();
    this.failureUnlisten = null;
    this.autoRecordUnlisten?.();
    this.autoRecordUnlisten = null;
    this.aiUnlisten?.();
    this.aiUnlisten = null;
  }

  private normalizeVoiceTitle(value: string): string {
    return value
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private recordingTimeMs(rec: any): number {
    const ts = new Date(rec?.startTime ?? rec?.lastModified ?? 0).getTime();
    return Number.isFinite(ts) ? ts : 0;
  }

  private getShowMatchScore(normalizedGroupTitle: string, normalizedRequested: string): number {
    if (!normalizedGroupTitle || !normalizedRequested) {
      return 0;
    }
    if (normalizedGroupTitle === normalizedRequested) {
      return 100;
    }
    if (normalizedGroupTitle.startsWith(normalizedRequested) || normalizedRequested.startsWith(normalizedGroupTitle)) {
      return 90;
    }
    if (normalizedGroupTitle.includes(normalizedRequested) || normalizedRequested.includes(normalizedGroupTitle)) {
      return 80;
    }

    const requestedTokens = normalizedRequested.split(' ').filter(Boolean);
    const groupTokens = new Set(normalizedGroupTitle.split(' ').filter(Boolean));
    if (requestedTokens.length === 0 || groupTokens.size === 0) {
      return 0;
    }

    let overlap = 0;
    for (const token of requestedTokens) {
      if (groupTokens.has(token)) {
        overlap++;
      }
    }

    if (overlap === 0) {
      return 0;
    }

    return Math.round((overlap / requestedTokens.length) * 70);
  }

  private getTopShowSuggestions(groups: any[], normalizedRequested: string): string[] {
    return groups
      .map((group: any) => {
        const score = this.getShowMatchScore(this.normalizeVoiceTitle(group.title || ''), normalizedRequested);
        return { title: String(group.title || ''), score };
      })
      .filter((item) => item.title)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((item) => item.title);
  }

  private playShowByVoiceTitle(voiceTitle: string, episodeNumber: number | null = null): void {
    const normalizedRequested = this.normalizeVoiceTitle(voiceTitle);
    if (!normalizedRequested) {
      return;
    }

    const groups = this.groupedRecordings();
    const scoredGroups = groups
      .map((group: any) => {
        const normalizedGroup = this.normalizeVoiceTitle(group.title || '');
        return {
          group,
          score: this.getShowMatchScore(normalizedGroup, normalizedRequested)
        };
      })
      .sort((a, b) => b.score - a.score);

    const best = scoredGroups[0];
    const matchedGroup = best && best.score >= 60 ? best.group : null;

    if (!matchedGroup || !Array.isArray(matchedGroup.recordings) || matchedGroup.recordings.length === 0) {
      const suggestions = this.getTopShowSuggestions(groups, normalizedRequested);
      const suggestionText = suggestions.length > 0
        ? ` Try: ${suggestions.join(', ')}`
        : '';
      this.error.set(`No recording show found for "${voiceTitle}".${suggestionText}`);
      return;
    }

    this.error.set(null);
    this.selectedShow.set(matchedGroup.title);

    const sortedNewestFirst = [...matchedGroup.recordings].sort((a: any, b: any) => this.recordingTimeMs(b) - this.recordingTimeMs(a));
    const sortedOldestFirst = [...matchedGroup.recordings].sort((a: any, b: any) => this.recordingTimeMs(a) - this.recordingTimeMs(b));

    if (episodeNumber != null) {
      const episodeIndex = episodeNumber - 1;
      const episode = sortedOldestFirst[episodeIndex];
      if (!episode) {
        this.error.set(`Episode ${episodeNumber} is not available for "${matchedGroup.title}". Found ${sortedOldestFirst.length} episode(s).`);
        return;
      }
      this.startPlayback(episode);
      return;
    }

    const toPlay = sortedNewestFirst[0] ?? matchedGroup.recordings[0];
    if (toPlay) {
      this.startPlayback(toPlay);
    }
  }

  private showSeekTimelineBriefly(): void {
    this.seekTimelineVisible.set(true);
    if (this.seekTimelineTimer) {
      clearTimeout(this.seekTimelineTimer);
    }
    this.seekTimelineTimer = setTimeout(() => {
      this.seekTimelineVisible.set(false);
      this.seekTimelineTimer = null;
    }, RecordingsListComponent.SEEK_TIMELINE_TIMEOUT_MS);
  }



  /**
   * Group recordings by show title (parsed from backend metadata or filesystem naming)
   * Example: "GREAT_Walker, Texas Ranger_Hall of Fame" → "Walker, Texas Ranger"
   */
  private extractRecordingTitle(rec: any): string {
    const candidates = [
      rec?.showTitle,
      rec?.title,
      rec?.show_name,
      rec?.showName,
      rec?.programTitle,
      rec?.program_title,
      rec?.name,
      rec?.episodeTitle,
      rec?.episode_title,
    ];

    for (const value of candidates) {
      const trimmed = String(value ?? '').trim();
      if (trimmed) {
        return trimmed;
      }
    }

    const filePath = String(rec?.filePath ?? '').trim();
    if (filePath) {
      const pathParts = filePath.split(/[\\/]/).filter(Boolean);
      const directParent = pathParts.length > 1 ? pathParts[pathParts.length - 2] : '';
      if (directParent && !/^\d{8}T\d{6}Z$/.test(directParent)) {
        return directParent;
      }
    }

    const fileName = String(rec?.fileName ?? '').trim();
    if (fileName) {
      const match = fileName.match(/^[A-Z]+_([^_]+(?:, [^_]+)*)(?:_.*)?$/);
      if (match) {
        return match[1].trim();
      }

      const parts = fileName.split('_');
      if (parts.length > 2) {
        return parts.slice(1, -1).join('_').trim();
      }

      return fileName;
    }

    return 'Unknown';
  }

  /**
   * One show is ONE tile, however its files were named.
   *
   * A capture is named `<Show>__<Show>` (the pipelines write the show and the
   * channel into the file name), and the underscores become spaces, so the
   * index carries `Duck Dynasty  Duck Dynasty` beside `Duck Dynasty` and the
   * library drew the same show twice — `8 episodes` in one tile, `45` in the
   * other (bench 2026-11-10). Inner runs of whitespace are collapsed and an
   * exact repeat of the same title is dropped; anything else is left alone,
   * because a title that merely STARTS the same way is a different show
   * (`The Walking Dead` vs `The Walking Dead  The Walking Dead Universe`).
   */
  normalizeShowTitle(raw: string): string {
    return normalizeShowTitle(raw);
  }

  groupByShowTitle(recs: any[]): any[] {
    const groups: Record<string, any> = {};
    for (const rec of recs) {
      let showTitle = this.normalizeShowTitle(this.extractRecordingTitle(rec));
      showTitle = showTitle.trim();
      if (!showTitle) showTitle = 'Unknown';
      if (!groups[showTitle]) groups[showTitle] = { title: showTitle, recordings: [] };
      groups[showTitle].recordings.push(rec);
    }
    return Object.values(groups);
  }

  selectShow(title: string) {
    this.selectedShow.set(title);
  }

  clearSelectedShow() {
    this.selectedShow.set(null);
  }

  toggleRecordingGroup(title: string) {
    this.expandedGroups.update((exp) => ({ ...exp, [title]: !exp[title] }));
  }

  // Standalone versions of formatting helpers
  formatDate(date: string): string {
    if (!date) return '';
    const d = new Date(date);
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
  formatFileSize(size: number): string {
    if (!size) return '';
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
    return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  getRecordingTimestamp(rec: any): string {
    const parsed = rec.fileName ? parseLegacyRecordingFilename(rec.fileName) : null;
    return parsed ? recordingTimestampLabel(parsed.timestamp) : '';
  }
  getRecordingChannelName(rec: any): string {
    if (rec.channelName) return rec.channelName;
    const parsed = rec.fileName ? parseLegacyRecordingFilename(rec.fileName) : null;
    return parsed?.channel ?? '';
  }

  private readonly viewing = inject(ViewingService);
  private playbackProfile?: number;

  private recordingId(rec: any): string {
    return rec ? String(rec.id ?? rec.filePath ?? `${rec.stationId}|${rec.programId}|${rec.startTime}`).trim() : '';
  }

  private getSavedPlaybackPosition(rec: any): number | null {
    const point = this.viewing.get(this.recordingId(rec), this.playbackProfile);
    return point && !point.finished ? point.seconds : null;
  }

  private checkpoint(rec: any, seconds: number, finished = false, flush = false): void {
    if (!rec || !this.viewing) return;
    this.viewing.remember(this.recordingId(rec), seconds, this.playbackDuration() || rec.durationSeconds || 0,
      finished, this.playbackProfile ?? this.viewing.profile(), flush);
  }

  // Destroying an already paused player must not republish its old position
  // after another device has taken over playback.
  private lastFlushedTime: number | null = null;

  private flushPlayback(): void {
    const video = this.videoPlayer?.nativeElement;
    if (video && this.currentRecording() && !video.ended && video.duration - video.currentTime > 5
      && this.lastFlushedTime !== video.currentTime) {
      this.lastFlushedTime = video.currentTime;
      this.checkpoint(this.currentRecording(), video.currentTime, false, true);
    }
  }

  restorePlaybackPosition(): void {
    const video = this.videoPlayer?.nativeElement;
    const rec = this.currentRecording();
    if (!video || !rec) {
      return;
    }

    if (Number.isFinite(video.duration) && video.duration > 0) {
      this.playbackDuration.set(video.duration);
    }

    const saved = this.getSavedPlaybackPosition(rec);
    if (saved == null || !Number.isFinite(video.duration) || saved >= video.duration) {
      return;
    }

    video.currentTime = saved;
    this.playbackCurrentTime.set(saved);
  }

  rememberPlaybackPosition(): void {
    const video = this.videoPlayer?.nativeElement;
    const rec = this.currentRecording();
    if (!video || !rec) {
      return;
    }

    this.playbackCurrentTime.set(video.currentTime || 0);
    if (Number.isFinite(video.duration) && video.duration > 0) {
      this.playbackDuration.set(video.duration);
    }

    if (Number.isFinite(video.duration) && video.duration > 0) {
      const remaining = video.duration - video.currentTime;
      if (remaining <= RecordingsListComponent.RESUME_EPSILON_SECONDS) {
        markWatched(String(rec.id ?? rec.filePath));
        this.checkpoint(rec, 0, true);
        return;
      }
    }

    if (this.lastFlushedTime !== video.currentTime) this.checkpoint(rec, video.currentTime);
  }

  clearPlaybackPosition(): void {
    const rec = this.currentRecording();
    if (rec) markWatched(String(rec.id ?? rec.filePath));
    this.checkpoint(rec, 0, true);
    this.playbackCurrentTime.set(0);
    this.playbackDuration.set(0);
  }

  onVideoPause(): void {
    this.flushPlayback();
    this.playbackPaused.set(true);
  }

  onVideoPlay(): void {
    this.lastFlushedTime = null;
    this.playbackPaused.set(false);
  }

  formatPlaybackClock(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return '00:00';
    }
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hrs > 0) {
      return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  private requestPlaybackFullscreen(): void {
    // Fullscreen the stage so the custom transport and mini-player button remain usable.
    const video = this.videoPlayer?.nativeElement?.parentElement as (HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    }) | undefined;

    try {
      if (document.fullscreenElement) {
        return;
      }

      if (video?.requestFullscreen) {
        void video.requestFullscreen().catch(() => undefined);
        return;
      }

      if (video?.webkitRequestFullscreen) {
        video.webkitRequestFullscreen();
        return;
      }

      const root = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void> | void;
      };

      if (root.requestFullscreen) {
        void root.requestFullscreen().catch(() => undefined);
      } else if (root.webkitRequestFullscreen) {
        root.webkitRequestFullscreen();
      }
    } catch {
      // Ignore fullscreen failures; playback should still continue.
    }
  }

  private exitPlaybackFullscreen(): void {
    const doc = document as Document & {
      webkitExitFullscreen?: () => Promise<void> | void;
    };

    try {
      if (doc.fullscreenElement && doc.exitFullscreen) {
        void doc.exitFullscreen().catch(() => undefined);
        return;
      }

      if (doc.webkitExitFullscreen) {
        doc.webkitExitFullscreen();
      }
    } catch {
      // Ignore exit failures; player state is still cleared.
    }
  }

  seekBy(seconds: number): void {
    const video = this.videoPlayer?.nativeElement;
    if (!video) {
      return;
    }

    let nextTime = video.currentTime + seconds;
    if (nextTime < 0) {
      nextTime = 0;
    }
    if (Number.isFinite(video.duration) && nextTime > video.duration) {
      nextTime = video.duration;
    }

    video.currentTime = nextTime;
    this.playbackCurrentTime.set(nextTime);
    if (Number.isFinite(video.duration) && video.duration > 0) {
      this.playbackDuration.set(video.duration);
    }
    this.showSeekTimelineBriefly();
  }

  togglePlayPause(): void {
    const video = this.videoPlayer?.nativeElement;
    if (!video) {
      return;
    }

    if (video.paused) {
      void video.play().catch(() => undefined);
      this.isPlaying.set(true);
      return;
    }

    video.pause();
    this.isPlaying.set(false);
  }

  /**
   * Player keys this component still owns: leaving the player. Transport is
   * the shared `app-video-controls` overlay's job (click = pause/play, tap
   * Left/Right = 30 s, hold = shuttle), for live TV and recordings alike —
   * responding here too would double every action.
   */
  onVideoKeydown(event: KeyboardEvent): void {
    switch (event.key) {
      case 'MediaStop':
      case 'Stop':
      case 'Escape':
      case 'Backspace':
        this.stopPlayback();
        event.preventDefault();
        break;
    }
  }

  // Actions (stubbed for now)
  /**
 * Start playback of a given video URL (used for recordings)
 */
  /**
   * Play the capture a shell request named, matched against the library the
   * page already indexed — by absolute path, or by the file name with the path
   * in front of it (a caller may hold either).
   */
  private playPendingCapture(): void {
    const wanted = this.pendingPlay;
    if (!wanted || this.loading()) {
      return;
    }
    this.pendingPlay = null;
    const needle = wanted.toLowerCase();
    const row = this.nativeRecordings().find((rec) => {
      const path = String(rec?.filePath ?? '').toLowerCase();
      const name = String(rec?.fileName ?? '').toLowerCase();
      return path === needle || (!!name && (name === needle || needle.endsWith('/' + name)));
    });
    if (!row) {
      // An honest answer beats a silent no-op: a request naming a file this
      // library does not hold must not look like it played.
      this.error.set(`No capture named “${wanted.split('/').pop()}” in the library.`);
      return;
    }
    void this.startPlayback(row);
  }

  /**
   * Start playback of a given video URL or recording object (used for recordings)
   * Accepts either a string (URL) or a recording object from the server.
   */
  async startPlayback(recOrUrl: any): Promise<void> {
    console.log('[IPTV] startPlayback called with:', recOrUrl);
    // Native row: absolute path — playback rides the asset protocol (or the
    // LAN gateway's /__lan/asset), never the OPFS lookup below.
    if (typeof recOrUrl === 'object' && recOrUrl?.native) {
      await this.startNativePlayback(recOrUrl);
      return;
    }
    const name = typeof recOrUrl === 'string'
      ? recOrUrl
      : String(recOrUrl?.fileName ?? recOrUrl?.filePath ?? recOrUrl?.id ?? '');
    if (!name || !name.endsWith('.mp4')) {
      this.error.set('Cannot play: unknown recording.');
      return;
    }
    const url = await this.localRecordings.getPlaybackUrl(name);
    if (!url) {
      this.error.set('Recording "' + name + '" not found in this browser\'s storage.');
      return;
    }
    this.blobUrls.add(url);
    this.startPlaybackUrl(url, typeof recOrUrl === 'object' ? recOrUrl : { fileName: name });
  }

  /**
   * Resolve a native recording through the asset protocol and play it.
   *
   * The row's own absolute path is what the file really is — the organizer
   * files captures under `<recordings>/<Show>/`, and rebuilding the URL from
   * the recordings folder plus the bare file name 404'd every organized show.
   */
  private async startNativePlayback(rec: any): Promise<void> {
    const url = await this.bridge.recordingRowUrl(rec);
    if (!url) {
      this.error.set('Could not open "' + rec.fileName + '" from the recordings folder.');
      return;
    }
    this.startPlaybackUrl(url, rec);
    void this.loadPlaybackCues(rec);
  }

  /** Read the capture's timed `.vtt` cues for playback captions (empty = none). */
  private async loadPlaybackCues(rec: any): Promise<void> {
    this.playbackCues.set([]);
    const filePath = String(rec?.filePath ?? '');
    if (!this.bridge.isDesktop || !filePath) {
      return;
    }
    const cues = await this.bridge
      .recordingTranscriptCues(filePath)
      .catch(() => []);
    // The player may have moved on to another capture while the read ran.
    if (this.currentRecording() !== rec) {
      return;
    }
    this.playbackCues.set(cues);
  }

  private startPlaybackUrl(url: string, rec: any): void {
    document.addEventListener('keydown', this.globalPlaybackKeydownHandler);
    this.playbackUrl.set(url);
    this.isPlaying.set(true);
    this.playbackPaused.set(false);
    this.playbackCurrentTime.set(0);
    this.playbackDuration.set(0);
    this.seekTimelineVisible.set(false);
    this.lastFlushedTime = null;
    this.playbackProfile = this.viewing.profile();
    this.currentRecording.set(rec ?? null);
    setTimeout(() => {
      const video = this.videoPlayer?.nativeElement;
      if (video) {
        video.focus();
        this.requestPlaybackFullscreen();
      }
    }, 0);
  }

  stopPlayback() {
    const video = this.videoPlayer?.nativeElement;
    if (video) {
      this.rememberPlaybackPosition();
      this.flushPlayback();
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    this.playbackUrl.set(null);
    this.isPlaying.set(false);
    this.playbackPaused.set(false);
    this.playbackCurrentTime.set(0);
    this.playbackDuration.set(0);
    this.playbackCues.set([]);
    this.seekTimelineVisible.set(false);
    if (this.seekTimelineTimer) {
      clearTimeout(this.seekTimelineTimer);
      this.seekTimelineTimer = null;
    }
    for (const url of this.blobUrls) { URL.revokeObjectURL(url); }
    this.blobUrls.clear();
    this.currentRecording.set(null);
    document.removeEventListener('keydown', this.globalPlaybackKeydownHandler);
    this.exitPlaybackFullscreen();
  }
  /**
  * Download a recording for offline viewing
  */
  async downloadRecording(rec: any): Promise<void> {
    if (!rec || !rec.fileName) {
      console.error('[IPTV] Cannot download: no fileName provided');
      this.error.set('Error: No file name provided');
      return;
    }

    // Native file: download through the asset-protocol URL (the OPFS File
    // object below does not exist for host filesystem recordings).
    if (rec.native) {
      const url = await this.bridge.recordingRowUrl(rec);
      if (!url) {
        this.error.set('Could not open "' + rec.fileName + '" for download.');
        return;
      }
      const link = document.createElement('a');
      link.href = url;
      link.download = rec.fileName;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      setTimeout(() => document.body.removeChild(link), 100);
      return;
    }

    // Local file: hand the OPFS File object to the browser as a download.
    try {
      const file: File = await this.localRecordings.getFile(rec.fileName);
      downloadBlob(file, rec.fileName);
      console.log('[IPTV] Download completed for:', rec.fileName);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('[IPTV] Download error:', errorMsg);
      this.error.set('Download error: ' + errorMsg);
    }
  }
  // Suggested recordings (the DVR's read of what this library watches)
  // ------------------------------------------------------------------
  //
  // The shell owns this: it reads the stored guide, ranks airings against the
  // user's own recordings and (in `auto` mode) books the strongest few. The
  // page only displays the queue and presses a button, because a browser tab
  // cannot see the guide, the library index or the tuners.

  /** The shell's stored suggestion queue; null until the page asks. */
  readonly autoRecord = signal<AutoRecordStatus | null>(null);
  readonly autoRecordBusy = signal(false);
  readonly autoRecordNotice = signal<string | null>(null);
  /** Listener for `auto-record://suggestions` (the worker's own passes). */
  private autoRecordUnlisten: (() => void) | null = null;

  /** Suggestions still worth a press (an accepted one is already booked). */
  readonly autoRecordSuggestions = computed(() =>
    (this.autoRecord()?.candidates ?? []).filter((s) => !s.booked),
  );

  async loadAutoRecord(): Promise<void> {
    if (!this.nativeMedia.available) {
      return;
    }
    try {
      this.autoRecord.set(await this.nativeMedia.autoRecordStatus());
    } catch {
      /* an older shell has no suggestion queue; the panel stays hidden */
    }
  }

  /** The worker writes a queue every few hours; an open panel re-reads it. */
  private async listenAutoRecord(): Promise<void> {
    if (!this.bridge.isNative) {
      return;
    }
    try {
      const { listen } = await import('@tauri-apps/api/event');
      this.autoRecordUnlisten = await listen<AutoRecordStatus>(
        'auto-record://suggestions',
        (event) => {
          if (event.payload) {
            this.autoRecord.set(event.payload);
          }
        },
      );
    } catch {
      /* plain browser: no shell events */
    }
  }

  /** `off` | `suggest` | `auto` — the one switch that decides who records. */
  async setAutoRecordMode(mode: 'off' | 'suggest' | 'auto'): Promise<void> {
    if (this.autoRecordBusy()) {
      return;
    }
    this.autoRecordBusy.set(true);
    this.autoRecordNotice.set(null);
    try {
      const stored = (await this.nativeMedia.autoRecordModeSet(mode)) ?? mode;
      this.autoRecordNotice.set(this.autoRecordModeNote(stored));
      // Re-read rather than patch: the shell's answer is the state of record.
      await this.loadAutoRecord();
    } catch {
      this.autoRecordNotice.set('Could not change the suggestion setting.');
    } finally {
      this.autoRecordBusy.set(false);
    }
  }

  /** One more pass now — the worker's cadence is hours, not minutes. */
  async runAutoRecord(): Promise<void> {
    if (this.autoRecordBusy()) {
      return;
    }
    this.autoRecordBusy.set(true);
    this.autoRecordNotice.set(null);
    try {
      const status = await this.nativeMedia.autoRecordRun();
      if (status) {
        this.autoRecord.set(status);
        this.autoRecordNotice.set(status.note);
      } else {
        this.autoRecordNotice.set('Suggestions need the desktop app.');
      }
      if (status?.booked?.length) {
        await this.refreshNative();
      }
    } catch {
      this.autoRecordNotice.set('The suggestion pass could not run.');
    } finally {
      this.autoRecordBusy.set(false);
    }
  }

  /** Book one suggested airing (the shell re-checks the guide first). */
  async acceptSuggestion(suggestion: AutoRecordSuggestion): Promise<void> {
    if (this.autoRecordBusy()) {
      return;
    }
    this.autoRecordBusy.set(true);
    try {
      const answer = await this.nativeMedia.autoRecordAccept(suggestion.key);
      if (answer?.booked) {
        this.autoRecordNotice.set(
          `Queued “${answer.title ?? suggestion.title}” on ${answer.channel ?? suggestion.channel}.`,
        );
      } else {
        this.autoRecordNotice.set(answer?.reason ?? 'That airing could not be booked.');
      }
      await this.loadAutoRecord();
    } catch {
      this.autoRecordNotice.set('That airing could not be booked.');
    } finally {
      this.autoRecordBusy.set(false);
    }
  }

  /** Stop offering one suggestion until its airing has passed. */
  async dismissSuggestion(suggestion: AutoRecordSuggestion): Promise<void> {
    if (this.autoRecordBusy()) {
      return;
    }
    this.autoRecordBusy.set(true);
    const before = this.autoRecord();
    try {
      const dismissed = await this.nativeMedia.autoRecordDismiss(suggestion.key);
      if (dismissed && before) {
        this.autoRecord.set({
          ...before,
          candidates: before.candidates.filter((s) => s.key !== suggestion.key),
        });
      }
    } finally {
      this.autoRecordBusy.set(false);
    }
  }

  /**
   * Why this airing is on the list, in the panel's own words. Shared with the
   * home page's card (`suggestion-basis.util`), so one suggestion cannot be
   * described two ways depending on where it is read.
   */
  suggestionBasisLabel(basis: string): string {
    return basisLabel(basis);
  }

  autoRecordModeNote(mode: string): string {
    switch (mode) {
      case 'auto':
        return 'The app records the strongest airings it finds on its own.';
      case 'suggest':
        return 'Suggestions wait for you to press Record.';
      default:
        return 'Suggestions are off; the app will not read your library for them.';
    }
  }

  /**
   * Delete a recording (removes file from filesystem by fileName)
   * Only available for authenticated users with WRITE or ADMIN role
   */
  async deleteRecording(rec: any): Promise<void> {
    // Native recording: delete file + index row, then re-list both sources.
    if (rec?.native) {
      if (!confirm('Delete "' + (rec.showTitle || rec.fileName) + '" from this computer?')) {
        return;
      }
      try {
        const fsMod = await import('@tauri-apps/plugin-fs');
        await fsMod.remove(rec.filePath).catch(() => undefined);
        await this.index.forget(rec.filePath);
      } catch (err) {
        console.warn('[IPTV] native delete failed:', err);
      }
      await this.refreshNative();
      return;
    }
    const name = String(rec?.fileName ?? rec?.filePath ?? rec?.id ?? '');
    if (!name || !name.endsWith('.mp4')) {
      this.error.set('Cannot delete: unknown recording.');
      return;
    }
    if (!confirm('Delete "' + name + '" from this browser\'s storage?')) {
      return;
    }
    await this.localRecordings.delete(name);
    this.refreshLocal();
  }

  close() { /* For modal, not needed in route */ }
}

