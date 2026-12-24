import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  OnInit,
  viewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { firstValueFrom } from 'rxjs';

import { RadioNowPlayingComponent } from '../radio-player/radio-now-playing.component';
import { RadioPlayerService } from '../../services/radio-player.service';
import { parseStreamTitle } from '../../services/song-links.util';
import { RadioStation } from '../../models/radio-station.model';
import { LocaleService } from '../../services/locale.service';
import { RadioService } from '../../services/radio.service';
import { UiStateService } from '../../services/ui-state.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { LiveSessionLeaseService } from '../../services/live-session-lease.service';
import { ProfileService } from '../../services/profile.service';
import { CaptureToastService } from '../../services/capture-toast.service';
import { LocalRadioRecordingService } from '../../services/local-radio-recording.service';
import { PlaybackResumeService, ResumableStation } from '../../services/playback-resume.service';
import Hls from 'hls.js';
import {
  type CaptionCue,
  parseVttCues,
} from '../../services/radio-captions.util';
import { bustPlaylistCache } from '../../services/hls-playlist-cache.util';
import { anchorHlsFragments } from '../../services/hls-fragment-anchor.util';
import { OtaRadioComponent } from './ota-radio.component';

@Component({
  selector: 'app-radio-browser',
  templateUrl: './radio-browser.component.html',
  styleUrls: ['./radio-browser.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: true,
  imports: [CommonModule, RouterLink, OtaRadioComponent, ProxiedArtworkDirective, RadioNowPlayingComponent],
})
export class RadioBrowserComponent implements OnInit, OnDestroy {
  /** Every visit opens My Lineup (the subscribed stations). Browsing the
   *  directory is a per-session choice — the last-used tab is deliberately
   *  NOT restored, so the page always lands on the user's own stations. */
  /** The internet playback <audio> element in this page's template. The node
   *  is replaced whenever playback moves onto a MediaSource (see
   *  swapAudioElement), so prefer {@link currentAudioEl} over this ref. */
  audioPlayerRef = viewChild<ElementRef<HTMLAudioElement>>('audioPlayer');

  /** The element actually carrying playback right now (post-swap). */
  private liveAudio: HTMLAudioElement | null = null;

  /** Bumped whenever the playback node is swapped, so effects that published
   *  the old node (the bar's equalizer) re-resolve. */
  private audioGeneration = signal(0);

  loading = signal(false);
  error = signal<string | null>(null);
  allStations = signal<RadioStation[]>([]);
  allTags = signal<string[]>([]);
  selectedTag = signal<string>('');
  searchQuery = signal<string>('');
  showFavoritesOnly = signal<boolean>(false);
  expandedGroups = signal<Record<string, boolean>>({
    Music: true,
    News: true,
    Talk: true,
    Sports: true,
    Jazz: true,
    Classical: true,
    Regional: true,
    Lifestyle: true,
    Other: false,
  });
  favorites = signal<Set<string>>(new Set());
  minBitrate = signal<number>(0);
  minVotes = signal<number>(0);
  selectedCodec = signal<string>('');
  viewMode = signal<'grid' | 'list'>('grid');
  toast = signal<string | null>(null);
  nowPlayingStation = signal<RadioStation | null>(null);
  nowPlayingSong = signal<string | null>(null);

  stationCount = computed(() => this.stations().length);
  favoriteCount = computed(() => this.favorites().size);
  /** Either source holding the shared player counts as "playing". */
  isPlaying = computed(
    () => !!this.nowPlayingStation() || this.player.nowPlaying()?.source === 'ota',
  );

  /** The single now-playing bar (both internet + OTA render through it). */
  readonly player = inject(RadioPlayerService);

  /**
   * The element the listener is (or is about to be) hearing — the template's
   * node until the first swap, the replacement after every MediaSource
   * attach. Reading the generation signal keeps callers (effects) reactive to
   * a swap.
   */
  private currentAudioEl(): HTMLAudioElement | null {
    this.audioGeneration();
    return this.liveAudio ?? this.audioPlayerRef()?.nativeElement ?? null;
  }

  /**
   * Replace the playback element with a pristine clone and return it. hls.js
   * binds one MediaSource per `attachMedia`, and re-attaching onto an element
   * that just carried the direct stream (or an older MediaSource) is the
   * reattach race that wedges WebKitGTK — the OTA tuner swaps the same way.
   * Only src state is meant to be fresh, so the clone gets the event wiring
   * back (a cloned node carries no listeners).
   */
  private swapAudioElement(): HTMLAudioElement | null {
    const old = this.liveAudio ?? this.audioPlayerRef()?.nativeElement ?? null;
    const parent = old?.parentElement;
    if (!old) {
      return null;
    }
    if (!parent) {
      return old; // not in the document (host torn down) — keep what we have
    }
    this.releaseElement(old);
    const fresh = old.cloneNode(false) as HTMLAudioElement;
    fresh.removeAttribute('src');
    this.wireAudioEvents(fresh);
    parent.replaceChild(fresh, old);
    this.liveAudio = fresh;
    this.audioGeneration.update((g) => g + 1);
    return fresh;
  }

  /**
   * Release an outgoing element's media pipeline BEFORE its replacement
   * enters the document.
   *
   * The direct → TS handover (playDirect → attachTs) used to replace the
   * node while it was still playing, then attach a MediaSource to the clone
   * in the same instant. Bench-verified on the Pi's own engine (WebKitGTK
   * 4.1, standalone page driving the same hls.js/playlist): that ordering
   * wedges MSE buffering — the first ~8 s of segments append, then appends
   * stall, the element starves at the end of that buffer (`bufferStalledError`,
   * a NON-fatal hls.js warn) and the station stays silent while the player and
   * the equalizer go on looking healthy. Stopping the outgoing stream first
   * (pause + drop the src + load(), the same teardown `stopAudio` uses) makes
   * the identical handover run cleanly for the whole session.
   */
  private releaseElement(el: HTMLAudioElement): void {
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch {
      // no media stack (unit tests) — nothing to release
    }
  }

  /**
   * The playback element's event wiring. Imperative rather than template
   * bindings because the node is swapped on every MediaSource attach: the
   * listeners must ride the CURRENT element, or the stall watchdog and the
   * error recovery go deaf (the watchdog would then "nudge" a healthy stream
   * and drop the buffer).
   */
  private wireAudioEvents(el: HTMLAudioElement): void {
    el.addEventListener('error', (e) => this.onAudioError(e));
    el.addEventListener('stalled', (e) => this.onAudioStalled(e));
    el.addEventListener('suspend', (e) => this.onAudioSuspend(e));
    el.addEventListener('timeupdate', (e) => this.onTimeUpdate(e));
    el.addEventListener('ended', (e) => this.onAudioEnded(e));
    el.addEventListener('loadedmetadata', (e) => this.onLoadedMetadata(e));
  }

  /**
   * Play the station's own stream URL directly on a FRESH element. Fresh
   * because the previous node may still hold a dead MediaSource blob URL
   * (falling back from a failed buffer must not inherit it).
   */
  private playDirect(): void {
    const src = this.nowPlayingUrl();
    if (!src) {
      return; // the buffer holds the playback — nothing to do
    }
    const el = this.swapAudioElement();
    if (!el) {
      return;
    }
    el.src = src;
    el.load();
    this.pulsePlayback(el);
  }

  /**
   * Fire-and-forget resume pulse. Both an element swap and a mid-session
   * handover leave the new element paused, and engines don't always honor
   * `autoplay` for an element created after the original user gesture — so
   * the pulse is explicit. Defensive by contract: a host without a media
   * stack (unit tests) reports play() as not implemented, and a refused
   * pulse must not break the caller (the watchdog retries).
   */
  private pulsePlayback(el: HTMLAudioElement | null | undefined): void {
    try {
      const started = el?.play() as Promise<void> | undefined;
      void started?.catch(() => undefined);
    } catch {
      // no media stack / gesture refused — the watchdog and the next attach retry
    }
  }

  /** Publish the projected internet <audio> element to the shared bar (its
   *  equalizer binds through the service). The reactive viewChild queries
   *  re-resolve whenever the template switches playback elements. */
  private readonly publishInternetElement = effect(() => {
    this.player.internetAudioElement.set(this.currentAudioEl());
  });

  /** Canonical volume/mute mirror for the projected element — one
   *  imperative path (like the OTA tuner's mirror), instead of the old
   *  [volume] template binding which rode on change detection and could
   *  miss handovers (direct ↔ MSE re-route leaves the element in place;
   *  the mirror re-applies on every resolution). Also re-applies muted. */
  private readonly publishInternetVolume = effect(() => {
    const el = this.currentAudioEl();
    if (!el) {
      return;
    }
    el.volume = this.player.volume();
    el.muted = this.player.muted();
  });

  // (song link-out shelf moved into the shared bar component)
  /** Internet metadata: ICY StreamTitle parses into artist + song for the
   *  shared bar's About-this-song shelf. */
  private readonly internetMeta = computed(() => parseStreamTitle(this.nowPlayingSong() ?? ''));
  /** Active song/artist for the shelf — from whichever source holds the bar. */
  private readonly shelfMeta = computed(() => {
    const np = this.player.nowPlaying();
    if (np?.source === 'ota') {
      return { song: np.song ?? '', artist: np.artist ?? null };
    }
    return this.internetMeta();
  });

  // ── My Lineup mode (TV-page parity) ────────────────────────────────────
  /** Channel view: internet stations, or the user's ★ lineup (OTA
   *  favorites via the embedded tuner card + internet favorites). */
  channelMode = signal<'stations' | 'lineup' | 'ota'>('lineup');
  /** Internet favorites materialized into stations for the lineup list. */
  internetFavorites = signal<RadioStation[]>([]);

  // ── Pagination ─────────────────────────────────────────────────────────
  /** Stations per display page (client-side paging over the filtered list). */
  readonly PAGE_SIZE = 50;
  /** Server-side chunk size for the default "top stations" browse. */
  private readonly SERVER_CHUNK = 300;
  /** Current display page (0-based). */
  page = signal(0);
  /** Depth loaded from the directory's top-stations browse so far. */
  private serverOffset = signal(0);
  /** True once a server chunk came back short — nothing deeper to load. */
  private serverExhausted = signal(false);
  /** True while a deeper server chunk is being fetched. */
  loadingMore = signal(false);

  /** Any filter change resets paging — the result set is about to change. */
  private readonly resetPageOnFilterChange = effect(() => {
    this.searchQuery();
    this.selectedTag();
    this.showFavoritesOnly();
    this.minBitrate();
    this.minVotes();
    this.selectedCodec();
    this.page.set(0);
  });

  selectedLanguage = '';
  skeletons = Array.from({ length: 12 }, (_, i) => i);

  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  /** Debounce for the directory search triggered by typed input. */
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sequence of the newest list request; stale responses are dropped. */
  private listRequest = 0;
  private nowPlayingSongInterval: ReturnType<typeof setInterval> | null = null;
  // Removed reconnect logic
  private userInitiatedStop = false;
  private readonly voiceCommandHandler = (event: Event) => {
    const detail = (event as CustomEvent<{
      action?: string;
      value?: string;
      station?: string;
      tag?: string;
      country?: string;
      language?: string;
    }>).detail;
    const action = String(detail?.action ?? '').trim();
    if (!action) {
      return;
    }
    // The local LLM plan speaks in station/genre/country/language fields,
    // not in the regex parser's single `value` — resolve and play here.
    if (action === 'play_query') {
      this.handleVoicePlayQuery(detail ?? {});
      return;
    }
    this.handleVoiceRadioCommand(action, String(detail?.value ?? '').trim());
  };

  nowPlayingUrl = computed(() => {
    // Timeshift mode: the element no longer reads the direct stream — it
    // rides the radio-ts capture's HLS through hls.js (MSE), so the [src]
    // binding must be vacated before the ATTACH (a src property alongside
    // the MSE blob is a playback fight).
    if (this.tsUrl() !== null) {
      return null;
    }
    const station = this.nowPlayingStation();
    if (!station?.url) {
      return null;
    }
    // Stream the station URL directly: <audio> playback is not CORS-gated, and
    // the browser-native path also keeps captureStream() untainted for local
    // recording. (The old thedoreyclient-era /radio/proxy-stream route does not
    // exist on the public API and 404'd, breaking all in-app playback.)
    return station.url;
  });

  constructor(
    private radioService: RadioService,
    public uiState: UiStateService,
    public locale: LocaleService,
    /** In-browser radio recording (MediaRecorder + OPFS; capability-gated). */
    public localRecording: LocalRadioRecordingService,
    /** The station a restart should pick back up. */
    private resume: PlaybackResumeService,
  ) {}

  ngOnInit(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('voice-radio-command', this.voiceCommandHandler as EventListener);
    }

    // Local subscription records first (sync), then the per-profile store and
    // favorites. The directory is needed only to fill records missing from
    // both stores (legacy stars).
    this.restoreLocalSubscriptions();
    void this.restoreFavorites().then(() => this.loadInternetFavorites());
    this.resumeLastListen();

    this.loadTopStations();
    this.radioService.getAllTags().subscribe({
      next: (response) => {
        this.allTags.set(response.tags.map(tag => tag.name).filter(Boolean).sort());
      },
      error: () => {
        this.error.set('Failed to load station genres');
      },
    });
  }

  ngOnDestroy(): void {
    this.userInitiatedStop = true;
    this.disarmWatchdog();
    // Leaving the page: the projected <audio> dies with the DOM, so the
    // shared bar must not show a dead internet session on the next route.
    if (this.nowPlayingStation()) {
      this.stopInternetSource();
    }
    this.player.internetAudioElement.set(null);
    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('voice-radio-command', this.voiceCommandHandler as EventListener);
    }
    this.clearSongPolling();
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }

  @HostListener('window:beforeunload')
  onBeforeUnload(): void {
    // No backend session to tear down — radio playback is browser-local.
  }

  clearSearch(): void {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.searchQuery.set('');
    // A directory search replaced the loaded page — restore the top list.
    this.loadTopStations();
  }

  /** Typed search: debounce, then query the directory (not just the page). */
  onSearchInput(event: Event): void {
    this.searchQuery.set((event.target as HTMLInputElement).value);
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
    }
    this.searchTimer = setTimeout(() => void this.runDirectorySearch(), 350);
  }

  private async runDirectorySearch(): Promise<void> {
    const query = this.searchQuery().trim();
    if (query.length < 2) {
      this.loadTopStations();
      return;
    }
    const seq = ++this.listRequest;
    this.loading.set(true);
    this.page.set(0);
    try {
      const response = await firstValueFrom(
        this.radioService.searchStations(query, this.SERVER_CHUNK),
      );
      if (seq !== this.listRequest) return;
      this.allStations.set(response.stations ?? []);
      // Search results are a single page; never ask for a deeper top chunk.
      this.serverExhausted.set(true);
    } catch {
      if (seq === this.listRequest) {
        this.error.set('Failed to search stations');
      }
    } finally {
      if (seq === this.listRequest) {
        this.loading.set(false);
      }
    }
  }

  hasActiveFilters(): boolean {
    return !!(
      this.searchQuery().trim()
      || this.selectedTag()
      || this.showFavoritesOnly()
      || this.selectedLanguage
      || this.selectedCodec()
      || this.minBitrate() > 0
      || this.minVotes() > 0
    );
  }

  showToast(msg: string, _type: 'success' | 'error' = 'success', duration = 3000): void {
    this.toast.set(msg);
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
    }
    this.toastTimer = setTimeout(() => this.toast.set(null), duration);
  }

  onTagFilterChange(tag: string): void {
    this.selectedTag.set(tag);
    if (!tag) {
      this.loadTopStations();
      return;
    }

    const seq = ++this.listRequest;
    this.loading.set(true);
    this.radioService.getStationsByTag(tag, 10000).subscribe({
      next: (response) => {
        if (seq !== this.listRequest) return;
        this.allStations.set(response.stations ?? []);
        this.loading.set(false);
      },
      error: () => {
        if (seq !== this.listRequest) return;
        this.error.set('Failed to load stations for this genre');
        this.loading.set(false);
      },
    });
  }

  onShowFavoritesOnlyChange(event: Event): void {
    this.showFavoritesOnly.set((event.target as HTMLInputElement).checked);
  }

  onLanguageChange(lang: string): void {
    this.selectedLanguage = lang;
    this.page.set(0);
  }

  onLanguageSelectChange(event: Event): void {
    this.onLanguageChange((event.target as HTMLSelectElement).value);
  }

  onCodecChange(event: Event): void {
    this.selectedCodec.set((event.target as HTMLSelectElement).value);
  }

  onMinBitrateChange(event: Event): void {
    const value = parseInt((event.target as HTMLInputElement).value, 10);
    this.minBitrate.set(Number.isNaN(value) ? 0 : value);
  }

  onMinVotesChange(event: Event): void {
    const value = parseInt((event.target as HTMLInputElement).value, 10);
    this.minVotes.set(Number.isNaN(value) ? 0 : value);
  }

  resetFilters(): void {
    this.minBitrate.set(0);
    this.minVotes.set(0);
    this.selectedCodec.set('');
    this.selectedLanguage = '';
    this.page.set(0);
    this.showFavoritesOnly.set(false);
    this.uiState.closeFiltersPanel();
  }

  applyLocaleDefaultLanguage(stations: RadioStation[]): void {
    if (this.selectedLanguage) {
      return;
    }
    const localeCode = this.locale.languageCode()?.toLowerCase();
    if (!localeCode) {
      return;
    }
    const found = stations.find((station) =>
      station.language?.trim().toLowerCase() === localeCode
    );
    if (found?.language) {
      this.selectedLanguage = found.language.trim();
    }
  }

  availableLanguages(): string[] {
    return Array.from(
      new Set(
        this.allStations()
          .map((station) => station.language?.trim())
          .filter((lang): lang is string => !!lang)
      )
    ).sort((a, b) => a.localeCompare(b));
  }

  availableCodecs(): string[] {
    return Array.from(
      new Set(
        this.allStations()
          .map((station) => station.codec?.trim())
          .filter((codec): codec is string => !!codec)
      )
    ).sort((a, b) => a.localeCompare(b));
  }

  availableTags(): string[] {
    return [...this.allTags()].sort((a, b) => {
      const groupDiff = this.tagGroup(a).localeCompare(this.tagGroup(b));
      if (groupDiff !== 0) {
        return groupDiff;
      }
      return this.displayTagName(a).localeCompare(this.displayTagName(b));
    });
  }

  tagGroups(): Array<{ name: string; tags: string[] }> {
    const order = ['Music', 'News', 'Talk', 'Sports', 'Jazz', 'Classical', 'Regional', 'Lifestyle', 'Other'];
    const tags = this.availableTags();

    return order
      .map((groupName) => ({
        name: groupName,
        tags: tags.filter((tag) => this.tagGroup(tag) === groupName),
      }))
      .filter((group) => group.tags.length > 0);
  }

  isGroupExpanded(groupName: string): boolean {
    return !!this.expandedGroups()[groupName];
  }

  toggleGroup(groupName: string): void {
    this.expandedGroups.update((current) => ({
      ...current,
      [groupName]: !current[groupName],
    }));
  }

  /** One display page of the filtered station list. */
  pagedStations(): RadioStation[] {
    const start = this.page() * this.PAGE_SIZE;
    return this.stations().slice(start, start + this.PAGE_SIZE);
  }

  /** Pages in the currently loaded (filtered) list. */
  pageCount(): number {
    return Math.max(1, Math.ceil(this.stations().length / this.PAGE_SIZE));
  }

  /** Deeper server pages exist only for the default top-stations browse;
   *  tag views already load the full tag catalog (limit 10000). */
  canLoadMoreServer(): boolean {
    return !this.selectedTag() && !this.searchQuery().trim() && !this.serverExhausted();
  }

  nextPage(): void {
    if (this.page() + 1 < this.pageCount()) {
      this.page.update(p => p + 1);
      return;
    }
    // At the end of loaded data: fetch the next server chunk and advance.
    if (!this.canLoadMoreServer() || this.loadingMore()) {
      return;
    }
    const offset = this.serverOffset() + this.SERVER_CHUNK;
    this.loadingMore.set(true);
    this.radioService.getTopStations(this.SERVER_CHUNK, offset).subscribe({
      next: (response) => {
        const chunk = response.stations ?? [];
        this.serverOffset.set(offset);
        if (chunk.length < this.SERVER_CHUNK) {
          this.serverExhausted.set(true);
        }
        if (chunk.length > 0) {
          this.allStations.update(prev => {
            const seen = new Set(prev.map(s => s.stationUuid));
            return [...prev, ...chunk.filter(s => !seen.has(s.stationUuid))];
          });
          this.page.update(p => p + 1);
        }
        this.loadingMore.set(false);
      },
      error: () => {
        this.serverExhausted.set(true); // stop hammering a failing endpoint
        this.loadingMore.set(false);
        this.showToast('Could not load more stations', 'error');
      },
    });
  }

  previousPage(): void {
    this.page.update(p => Math.max(0, p - 1));
  }

  private loadTopStations(): void {
    const seq = ++this.listRequest;
    this.loading.set(true);
    this.page.set(0);
    this.serverOffset.set(0);
    this.serverExhausted.set(false);
    this.radioService.getTopStations(this.SERVER_CHUNK, 0).subscribe({
      next: (response) => {
        if (seq !== this.listRequest) return;
        this.allStations.set(response.stations ?? []);
        this.applyLocaleDefaultLanguage(response.stations ?? []);
        this.loading.set(false);
      },
      error: () => {
        if (seq !== this.listRequest) return;
        this.error.set('Failed to load stations');
        this.loading.set(false);
      },
    });
  }

  stations(): RadioStation[] {
    const tag = this.selectedTag();
    const search = this.searchQuery().trim().toLowerCase();
    const favoritesOnly = this.showFavoritesOnly();
    const minBitrate = this.minBitrate();
    const minVotes = this.minVotes();
    const codec = this.selectedCodec();
    const language = this.selectedLanguage;

    return this.allStations().filter((station) => {
      if (
        tag &&
        !(station.tags ?? '')
          .split(',')
          .map((value) => value.trim())
          .includes(tag)
      ) {
        return false;
      }

      if (favoritesOnly && !this.isFavorited(station.stationUuid)) {
        return false;
      }

      if (minBitrate > 0 && (station.bitrate ?? 0) < minBitrate) {
        return false;
      }

      if (minVotes > 0 && (station.votes ?? 0) < minVotes) {
        return false;
      }

      if (codec && station.codec !== codec) {
        return false;
      }

      if (language && station.language !== language) {
        return false;
      }

      if (search) {
        const haystack = `${station.name ?? ''} ${station.tags ?? ''} ${station.country ?? ''}`.toLowerCase();
        if (!haystack.includes(search)) {
          return false;
        }
      }

      return true;
    });
  }

  playStation(station: RadioStation): void {
    const currentlyPlaying = this.nowPlayingStation();
    if (currentlyPlaying?.stationUuid === station.stationUuid) {
      this.userInitiatedStop = true;
      this.stopInternetSource();
      return;
    }

    // Play in-app unconditionally: the <audio> element streams the station URL
    // directly (no thedoreyclient needed — browser-only migration contract).
    // The old reachability gate opened a popup instead whenever the local
    // client was down, breaking the primary listening path.
    this.startLocalPlayback(station);
  }

  /**
   * Start/stop recording of the currently playing station. Desktop shell:
   * the capture runs natively (ffmpeg, keeps recording with the window
   * closed) and the file lands in the recordings library. Browser:
   * MediaRecorder captures the element into OPFS.
   */
  async toggleLocalRecording(): Promise<void> {
    const station = this.nowPlayingStation();
    const audioEl = this.currentAudioEl();
    if (!station || !audioEl) {
      return;
    }
    if (this.nativeMedia.available) {
      const running = this.nativeRecording();
      if (running) {
        await this.nativeMedia.stop(running);
        this.nativeRecording.set(null);
      } else {
        const sessionId = await this.nativeMedia.startRadioRecording({
          streamUrl: station.url,
          stationName: station.name,
          stationUuid: station.stationUuid,
        });
        this.nativeRecording.set(sessionId);
        if (sessionId) {
          this.captureToasts.push({
            tone: 'success',
            title: `Recording ${station.name}`,
            detail: 'Native capture started — it continues if the window closes',
          });
        } else {
          this.showToast('Could not start the native recording.', 'error');
        }
      }
      return;
    }
    if (this.localRecording.isRecording()) {
      await this.localRecording.stop();
      return;
    }
    try {
      await this.localRecording.start(audioEl, {
        uuid: station.stationUuid,
        name: station.name,
        url: station.url,
      });
    } catch {
      // lastError is already surfaced by the service
    }
  }

  /** Active native radio recording session (desktop shell and LAN client). */
  readonly nativeRecording = signal<string | null>(null);

  /**
   * Streaming-radio speech-to-text (desktop shell only): a headless ffmpeg
   * capture of the playing station URL feeds the same whisper daemon the OTA
   * radio sessions use — nothing touches the live <audio> element or the
   * stream the listener fetches. It starts WITH the listen (OTA parity: the
   * tuner's daemon starts with its session) and one capture exists at a
   * time; switching stations retargets it, and ST turns it off/on.
   */
  private sttSessionId: string | null = null;
  private sttPollTimer: ReturnType<typeof setInterval> | null = null;
  private sttPollToken = 0;
  private readonly sttCuesSignal = signal<CaptionCue[]>([]);
  /** ST capture running (⏺-style active state on the hero's ST button). */
  readonly sttRunning = computed(() => this.player.sttActive());

  /**
   * ST toggle (hero button + shared bar): stops a running capture, or starts
   * one for the station that is playing. The station's listen starts the
   * capture on its own (see `startStreamStt`), so this is normally the OFF
   * switch — and the way back on after turning captions off.
   */
  async toggleStreamStt(): Promise<void> {
    if (this.sttSessionId !== null) {
      await this.stopStreamStt();
      return;
    }
    const station = this.nowPlayingStation();
    if (!station) {
      return;
    }
    await this.startStreamStt(station, true);
  }

  /**
   * Start the headless whisper capture for `station`. Runs with the listen
   * itself (OTA parity: the tuner's session daemon starts with the session,
   * so captions are simply there) and from the ST toggle.
   *
   * `announce` distinguishes the two callers: a failed ST press must say why,
   * while an automatic start stays quiet — a whisper-less or STT-disabled
   * deployment just has no captions, exactly like the OTA strip's trade (and
   * a toast on every station change would be noise).
   */
  private async startStreamStt(station: RadioStation, announce: boolean): Promise<void> {
    if (!this.nativeMedia.available || !station.url) {
      return;
    }
    const id = await this.nativeMedia.radioInternetStStart(station.url, station.name);
    if (!id) {
      if (announce) {
        const detail = this.nativeMedia.lastInvokeError()?.trim();
        this.showToast(
          detail ? `Speech-to-text could not start: ${detail}` : 'Speech-to-text could not start.',
          'error',
        );
      }
      return;
    }
    // The listener moved to another station while the capture spun up: this
    // one fetches the abandoned station's stream, so drop it.
    if (this.nowPlayingStation() !== station) {
      void this.nativeMedia.stop(id);
      return;
    }
    this.sttSessionId = id;
    this.liveLease.hold(id);
    this.startSttPoll(id);
    // AFTER startSttPoll — its internal stopSttPoll() resets the ST seam
    // state, so the activation must be written last or the bar never shows
    // the transcript panel at all.
    this.player.sttActive.set(true);
  }

  private async stopStreamStt(): Promise<void> {
    const id = this.sttSessionId;
    this.liveLease.release(id);
    this.sttSessionId = null;
    this.stopSttPoll();
    if (id) {
      // Headless capture — DBus of media_stop: SIGINT finalize, daemon ends
      // when its session dir goes away. Never blocks the stop click.
      void this.nativeMedia.stop(id);
    }
  }

  /**
   * Poll the ST capture's whisper track (same contract as the OTA strip:
   * st.vtt rewritten every ~10–20 s, asset:// cache-busted every fetch —
   * WebKitGTK freezes in-place asset responses otherwise).
   */
  private startSttPoll(sessionId: string): void {
    this.stopSttPoll();
    this.sttPollToken++;
    const token = this.sttPollToken;
    this.sttPollTimer = setInterval(() => {
      if (token !== this.sttPollToken || this.sttSessionId !== sessionId) {
        this.stopSttPoll();
        return;
      }
      void (async () => {
        const url = await this.nativeMedia.radioCaptionUrl(sessionId, `cb=${Date.now()}`);
        if (!url) {
          return;
        }
        const res = await fetch(url);
        if (!res.ok) {
          return;
        }
        const cues = parseVttCues(await res.text());
        if (cues.length > 0) {
          this.sttCuesSignal.set(cues);
          // The shared now-playing bar renders this as the live
          // voice-to-text transcript (same feed the OTA tuner uses).
          this.player.sttCues.set(cues);
        }
      })().catch(() => undefined);
    }, 5_000);
  }

  private stopSttPoll(): void {
    this.sttPollToken++;
    if (this.sttPollTimer !== null) {
      clearInterval(this.sttPollTimer);
      this.sttPollTimer = null;
    }
    this.sttCuesSignal.set([]);
    // The bar's transcript follows the capture: no capture, no strip.
    this.player.sttCues.set([]);
    this.player.sttActive.set(false);
  }

  /**
   * A kiosk restart (a deploy, a reboot) used to come back to a silent radio
   * page: the station is remembered where playback starts and resumed here ONCE
   * per launch, on the desktop shell only — a plain browser cannot autoplay
   * without a gesture, and a LAN tab must not start the host's audio.
   */
  private resumeLastListen(): void {
    if (!this.nativeMedia.available) {
      return;
    }
    const station = this.resume.takeRadio();
    if (!station) {
      return;
    }
    // Let the page paint first: playback replaces the element the player bar
    // holds, and starting mid-render left an empty bar.
    setTimeout(() => {
      if (this.nowPlayingStation()) {
        return;
      }
      this.playStation(station as unknown as RadioStation);
      this.showToast(`Resumed ${station.name}`);
    }, 300);
  }

  private startLocalPlayback(station: RadioStation): void {
    this.userInitiatedStop = false;
    // What a restart should pick back up (cleared wherever listening stops).
    this.resume.noteRadio(station as unknown as ResumableStation);
    this.nowPlayingStation.set(station);
    this.error.set(null);
    // One player page-wide: claiming stops the OTA tuner if it holds the bar.
    this.player.claim({
      source: 'internet',
      name: station.name,
      subtitle: 'Listening live',
      artUrl: station.favicon ?? undefined,
      homepage: station.homepage ?? undefined,
      controls: {
        stop: () => this.stopInternetSource(),
        pause: () => this.currentAudioEl()?.pause(),
        play: () => this.pulsePlayback(this.currentAudioEl()),
        // ST start/stop from the shared bar (the hero button does the same).
        toggleStt: () => void this.toggleStreamStt(),
      },
    });

    // Fresh station: reset stream-resilience state and arm the stall
    // watchdog (bounded auto-resume if the pipeline wedges).
    this.resetResilienceState();
    this.armWatchdog();
    // The timeshift state belongs to the station that just ended: the new
    // listen starts on the direct stream (instant audio) and re-buffers
    // onto its own radio-ts capture below.
    this.destroyTs();
    this.player.tsActive.set(false);
    this.player.timeShifted.set(false);
    // A stream-caption capture of the PREVIOUS station must not outlive it
    // (it fetches that station's stream on its own). Re-enable by toggling
    // ST again for the new station.
    if (this.sttSessionId !== null) {
      void this.stopStreamStt();
    }

    this.clearSongPolling();
    this.startSongPolling(station.url);

    // Direct streaming first (instant audio): the element reads the station
    // URL itself. The buffer, when it joins below, replaces this element.
    this.playDirect();

    // Buffer the listen: a radio-ts capture (1:1 mirror streamed into a
    // rolling HLS window) lets pause/rewind live beside the playback like
    // live TV. Desktop shell only — plain browsers keep direct streaming
    // (pause there is an output stop, no maintained buffer).
    if (this.nativeMedia.available) {
      void this.startStationTs(station);
      // Whisper rides the listen, like the OTA tuner's session daemon: the
      // live transcript is there without pressing ST (the ST button is the
      // off switch). Its own stream fetch + resident model is the price of
      // caption parity — see startStreamStt.
      void this.startStreamStt(station, false);
    }
  }

  // ── Internet timeshift (radio-ts): pause + ±10 s ff/rew on a buffer ──
  /** The radio-ts capture session behind the current listen (null on
   *  plain browsers / while the capture is still warming up). */
  private tsSessionId: string | null = null;
  private tsPlaylistPoll: ReturnType<typeof setInterval> | null = null;
  /** The TS playlist URL once joined — flips the element to MSE. */
  private tsUrl = signal<string | null>(null);
  private tsHls: Hls | null = null;
  private tsRecoverAttempts = 0;
  /** True once the element rides the TS buffer (EQ + skip become real). */
  private tsAttached(): boolean {
    return this.tsUrl() !== null;
  }

  private async startStationTs(station: RadioStation): Promise<void> {
    const id = await this.nativeMedia.radioInternetTsStart(station.url, station.name);
    if (!id) {
      return; // no shell ffmpeg / capture refused → direct streaming stays
    }
    this.tsSessionId = id;
    // The buffer exists for the listener: beat for it, so a closed tab frees
    // the capture instead of leaving it fetching a station into a full disk.
    this.liveLease.hold(id);
    // The playlist exists only after the first audio segment; poll briefly
    // (same contract the OTA tuner's playlist wait uses).
    this.stopTsPlaylistPoll();
    let attempts = 0;
    this.tsPlaylistPoll = setInterval(() => {
      attempts++;
      void (async () => {
        const url = await this.nativeMedia.radioOtaLivePlaylistUrl(id);
        if (!url) {
          if (attempts > 40) {
            this.stopTsPlaylistPoll();
          }
          return;
        }
        this.stopTsPlaylistPoll();
        // Superseded (station switched while we polled) — the caller
        // already tore this session down; ignore the late playlist.
        if (this.tsSessionId !== id) {
          void this.nativeMedia.stop(id);
          return;
        }
        this.tsUrl.set(url);
        this.player.tsActive.set(true);
        this.attachTs();
      })().catch(() => undefined);
    }, 500);
  }

  private stopTsPlaylistPoll(): void {
    if (this.tsPlaylistPoll !== null) {
      clearInterval(this.tsPlaylistPoll);
      this.tsPlaylistPoll = null;
    }
  }

  /** Detach + drop the TS resources (session stop happens by the caller). */
  private destroyTs(): void {
    this.liveLease.release(this.tsSessionId);
    this.stopTsPlaylistPoll();
    this.tsGiveUp = null;
    this.tsStallRebuilds = 0;
    this.tsStalledTicks = 0;
    if (this.tsHls) {
      this.tsHls.destroy();
      this.tsHls = null;
    }
    this.tsUrl.set(null);
    this.tsSessionId = null;
    this.tsRecoverAttempts = 0;
  }

  /** Stop the TS session with the playback it buffered (Stop / claim loss). */
  private stopStationTs(): void {
    const id = this.tsSessionId;
    this.destroyTs();
    this.player.tsActive.set(false);
    this.player.timeShifted.set(false);
    if (id) {
      void this.nativeMedia.stop(id);
    }
  }

  /**
   * Hand the live element to hls.js over the TS capture's playlist. The
   * session's rolling window is the pause/rewind space (10 s skips, PAUSE
   * keeps the capture rolling on disk): hls.js loads/appends around the
   * CURRENT position (buffer goal ahead), so a paused element keeps a
   * healthy buffer and a seek-back re-fetches the window's segments.
   * Latency config is DURATION-based so a minutes-long pause or rewind
   * deep inside the window never auto-resyncs to live — the anti-drift
   * jump fires only past the whole buffer (count-based configs — the OTA
   * tuner's 4/12 — would snap to live after 24 s, shredding the feature).
   */
  /**
   * Hand the live element to hls.js over the TS capture's playlist. A FRESH
   * node per attach (see swapAudioElement) — and the OLD node is the one the
   * direct stream was playing, so removing it also silences that stream
   * instead of mixing the two.
   */
  private attachTs(reAnchor = false): void {
    const url = this.tsUrl();
    if (!url) {
      return;
    }
    if (this.tsHls) {
      this.tsHls.destroy();
      this.tsHls = null;
    }
    const el = this.swapAudioElement();
    if (!el) {
      return;
    }
    const hls = new Hls({
      liveSyncDuration: 8,
      liveMaxLatencyDuration: 1500,
    });
    anchorHlsFragments(hls, url);
    bustPlaylistCache(hls);
    this.wireTsRecovery(hls);
    hls.loadSource(url);
    hls.attachMedia(el);
    // A fresh element starts paused, so the pulse is unconditional: the MSE
    // path IS the playback now (the direct element is gone).
    if (reAnchor && this.player.timeShifted() && el.buffered.length > 0) {
      // THEY drove the wheel (paused or rewound): a fresh join resumes
      // THEIR position, not the live edge.
      el.currentTime = Math.max(0, el.buffered.start(0));
    }
    this.pulsePlayback(el);
  }

  /** Bounded self-healing for the TS reader (station rewrites URLs, stalls,
   *  webview buffer drains). Mirrors the OTA tuner's recovery: a fresh
   *  hls.js joins the CURRENT position when the listener is timeshifted
   *  (their pause/rewind must survive), otherwise at the live edge. Never
   *  rebuilds for a dead capture — the session-alive check ends it. */
  private wireTsRecovery(hls: Hls): void {
    const giveUp = () => {
      console.warn('[radio] TS buffer stalled — falling back to direct streaming');
      const id = this.tsSessionId;
      this.destroyTs();
      this.player.tsActive.set(false);
      this.player.timeShifted.set(false);
      if (id) {
        void this.nativeMedia.stop(id);
      }
      // Back to the station's own stream on a fresh element — a failed buffer
      // must not leave the listener with silence (the direct element was
      // replaced by the MSE one, so nothing else resumes the audio).
      this.playDirect();
    };
    this.tsHls = hls;
    this.tsGiveUp = giveUp;
    hls.on(Hls.Events.FRAG_BUFFERED, () => (this.tsRecoverAttempts = 0));
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal || this.tsHls !== hls) {
        return;
      }
      if (this.tsRecoverAttempts >= 5) {
        giveUp();
        return;
      }
      this.tsRecoverAttempts++;
      console.warn(`[radio] TS rebuild (${data.details})`);
      void this.nativeMedia.sessionAlive(this.tsSessionId ?? '').then((alive) => {
        if (this.tsHls !== hls) {
          return; // torn down while checking
        }
        if (alive !== true) {
          giveUp();
          return;
        }
        // Re-anchor the listener when THEY drove the wheel (paused or
        // rewound): the fresh join resumes THEIR position, not live (see
        // attachTsTo — the anchor has to run against the NEW element).
        this.attachTs(this.player.timeShifted());
      });
    });
  }

  private startSongPolling(streamUrl?: string): void {
    if (!streamUrl) {
      this.nowPlayingSong.set(null);
      return;
    }

    this.nowPlayingSongInterval = setInterval(() => {
      void this.fetchIcySongTitle(streamUrl).then((song) => {
        this.nowPlayingSong.set(song || null);
        // Feed the shared bar's link shelf: "Artist - Song" parses into
        // its halves (OTA metadata updates its own snapshot via events).
        const meta = parseStreamTitle(song ?? '');
        this.player.update('internet', {
          song: meta.song || undefined,
          artist: meta.artist ?? undefined,
        });
      });
    }, 15000);
  }

  /**
   * Read SHOUTcast/Icecast in-band metadata directly from the stream.
   * Replaces the retired /api/radio-stations/current-song server proxy:
   * request with Icy-MetaData: 1, read only the first metadata frame
   * (icy-metaint audio bytes + one frame), then abort — a few KB total.
   * The desktop shell's bridge.fetch adds Icy-MetaData + CORS freedom.
   */
  private async fetchIcySongTitle(streamUrl: string): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await this.bridge.fetch(streamUrl, {
        headers: { 'Icy-MetaData': '1' },
        signal: controller.signal,
      });
      if (!resp.ok || !resp.body) { return null; }
      const metaint = Number(resp.headers.get('icy-metaint') ?? 0);
      if (!Number.isFinite(metaint) || metaint <= 0 || metaint > 64 * 1024) {
        return null; // stream publishes no in-band metadata
      }
      const reader = resp.body.getReader();
      // Skip the first metaint audio bytes, then read the metadata frame.
      let skipped = 0;
      let metaText = '';
      outer: while (skipped < metaint + 16 * 4096) {
        const { done, value } = await reader.read();
        if (done) { break; }
        if (skipped < metaint) {
          const need = metaint - skipped;
          if (value.byteLength <= need) {
            skipped += value.byteLength;
            continue;
          }
          // Frame starts inside this chunk.
          const frameStart = need;
          const frameBytes = value.subarray(frameStart);
          metaText = new TextDecoder('iso-8859-1').decode(frameBytes);
          break outer;
        }
        metaText = new TextDecoder('iso-8859-1').decode(value);
        break outer;
      }
      controller.abort(); // stop the audio download — we only wanted metadata
      const m = /StreamTitle='([^']*)'/.exec(metaText);
      return m?.[1]?.trim() || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private clearSongPolling(): void {
    if (this.nowPlayingSongInterval) {
      clearInterval(this.nowPlayingSongInterval);
      this.nowPlayingSongInterval = null;
    }
    this.nowPlayingSong.set(null);
  }


  // Removed clearReconnectTimer


  // Removed attemptReconnect

  hideFavicon(event: Event): void {
    (event.target as HTMLImageElement).style.display = 'none';
  }

  toggleFavorite(station: RadioStation, event?: Event): void {
    event?.stopPropagation();
    if (!station.stationUuid) {
      return;
    }

    const next = new Set(this.favorites());
    if (next.has(station.stationUuid)) {
      next.delete(station.stationUuid);
      this.showToast(`Unsubscribed from ${station.name}`);
      void this.removeSubscription(station.stationUuid);
    } else {
      next.add(station.stationUuid);
      this.showToast(`Subscribed to ${station.name}`);
      // Keep the whole record locally: My Lineup then renders and plays with
      // no directory lookup at all.
      void this.saveSubscription(station);
    }
    this.favorites.set(next);
    this.persistFavorites(next);
    if (this.channelMode() === 'lineup') {
      // Subscribing/unsubscribing while looking at My Lineup must repaint it.
      void this.loadInternetFavorites();
    }
  }

  // ── Local subscriptions (full Radio-Browser records) ──────────────────

  /** Directory records persisted on subscribe, keyed by station uuid. */
  private subscriptionRecords = new Map<string, RadioStation>();
  private static readonly SUBSCRIPTIONS_KEY = 'radio_subscriptions';

  /** Plain-browser copy (jsdom tests included); the native store wins when
   *  reachable because it is shared with LAN clients. */
  private restoreLocalSubscriptions(): void {
    this.subscriptionRecords.clear();
    try {
      const raw = localStorage.getItem(RadioBrowserComponent.SUBSCRIPTIONS_KEY);
      const rows: unknown = raw ? JSON.parse(raw) : null;
      if (!Array.isArray(rows)) {
        return;
      }
      for (const row of rows) {
        const uuid = String((row as RadioStation)?.stationUuid ?? '').trim();
        if (uuid) {
          this.subscriptionRecords.set(uuid, row as RadioStation);
        }
      }
    } catch { /* corrupt or private-mode storage */ }
  }

  private persistLocalSubscriptions(): void {
    try {
      localStorage.setItem(
        RadioBrowserComponent.SUBSCRIPTIONS_KEY,
        JSON.stringify([...this.subscriptionRecords.values()]),
      );
    } catch { /* private mode */ }
  }

  /** Merge the per-profile SQLite records over the in-memory map. */
  private async loadNativeSubscriptions(): Promise<void> {
    const rows = await this.nativeMedia.radioSubscriptionsList(this.profile.activeProfileId());
    if (!rows) {
      return;
    }
    for (const station of rows) {
      const uuid = String(station?.stationUuid ?? '').trim();
      if (uuid) {
        this.subscriptionRecords.set(uuid, station);
      }
    }
    this.persistLocalSubscriptions();
  }

  private async saveSubscription(station: RadioStation): Promise<void> {
    if (!station?.stationUuid) {
      return;
    }
    this.subscriptionRecords.set(station.stationUuid, station);
    this.persistLocalSubscriptions();
    await this.nativeMedia.radioSubscriptionSave(
      station,
      this.profile.activeProfileId(),
    );
  }

  private async removeSubscription(stationUuid: string): Promise<void> {
    this.subscriptionRecords.delete(stationUuid);
    this.persistLocalSubscriptions();
    await this.nativeMedia.radioSubscriptionRemove(
      stationUuid,
      this.profile.activeProfileId(),
    );
  }

  /**
   * Persist favorites: the Tauri store when reachable (per active profile,
   * shared with every LAN client), localStorage always — the fallback store
   * for plain browsers.
   */
  private persistFavorites(ids: Set<string>): void {
    try {
      localStorage.setItem('radio_favorites', JSON.stringify([...ids]));
    } catch { /* private mode */ }
    void this.nativeMedia.favoritesReplace(
      'radio',
      [...ids].map((station_id) => ({ station_id, name: null })),
      this.profile.activeProfileId(),
    );
  }

  /**
   * Restore favorites from the Tauri store (per active profile) when it is
   * reachable; merge with the localStorage fallback copy so pre-store stars
   * survive, importing them into the store once when it starts empty.
   */
  private async restoreFavorites(): Promise<void> {
    const localFavs = new Set<string>();
    try {
      const stored = localStorage.getItem('radio_favorites');
      if (stored) {
        const arr: unknown = JSON.parse(stored);
        if (Array.isArray(arr)) {
          for (const id of arr) {
            if (typeof id === 'string' && id.length > 0) {
              localFavs.add(id);
            }
          }
        }
      }
    } catch { /* ignore corrupt storage */ }

    if (this.nativeMedia.available) {
      const stored = await this.nativeMedia.favoritesList('radio', this.profile.activeProfileId());
      if (stored) {
        const merged = new Set<string>(localFavs);
        for (const f of stored) {
          if (f.station_id) { merged.add(f.station_id); }
        }
        this.favorites.set(merged);
        if (stored.length === 0 && localFavs.size > 0) {
          await this.nativeMedia.favoritesReplace(
            'radio',
            [...localFavs].map((station_id) => ({ station_id, name: null })),
            this.profile.activeProfileId(),
          );
        }
        await this.loadNativeSubscriptions();
        this.adoptSubscriptionMembership();
        return;
      }
    }
    this.favorites.set(localFavs);
    this.adoptSubscriptionMembership();
  }

  /**
   * A locally stored subscription record IS a subscription, even if the
   * favorites index row was lost (older build, failed sync, manual DB edit).
   * Rebuild the membership set from the records so My Lineup keeps showing
   * it instead of silently dropping the station.
   */
  private adoptSubscriptionMembership(): void {
    if (this.subscriptionRecords.size === 0) {
      return;
    }
    const merged = new Set(this.favorites());
    let changed = false;
    for (const uuid of this.subscriptionRecords.keys()) {
      if (!merged.has(uuid)) {
        merged.add(uuid);
        changed = true;
      }
    }
    if (changed) {
      this.favorites.set(merged);
      this.persistFavorites(merged);
    }
  }

  // ── My Lineup (TV-page parity) ────────────────────────────────────────

  /** Subscriptions resolved into stations for the lineup. Local records (and
   *  the currently loaded page) cover the common case; a directory lookup is
   *  only a one-time migration for stars made before subscriptions stored
   *  their full record. */
  async loadInternetFavorites(): Promise<void> {
    const ids = [...this.favorites()];
    if (ids.length === 0) {
      this.internetFavorites.set([]);
      return;
    }
    const known = new Map(this.subscriptionRecords);
    for (const station of this.allStations()) {
      if (!known.has(station.stationUuid)) {
        known.set(station.stationUuid, station);
      }
    }
    const missing = ids.filter((id) => !known.has(id));
    if (missing.length > 0) {
      await Promise.all(
        missing.map(async (id) => {
          try {
            const resp = await firstValueFrom(this.radioService.searchStationsByUuid(id));
            for (const st of resp.stations ?? []) {
              known.set(st.stationUuid, st);
              await this.saveSubscription(st);
            }
          } catch { /* offline / gone station — skip */ }
        }),
      );
    }
    const resolved = ids
      .map((id) => known.get(id))
      .filter((s): s is RadioStation => !!s);
    this.internetFavorites.set(resolved);
    // Backfill records for subscriptions that only existed as ids (or that
    // were resolved from the page) so the lineup is offline-proof next time.
    for (const station of resolved) {
      if (!this.subscriptionRecords.has(station.stationUuid)) {
        void this.saveSubscription(station);
      }
    }
  }

  /** Switch channel view; entering lineup refreshes the favorite list. */
  async setChannelMode(mode: 'stations' | 'lineup' | 'ota'): Promise<void> {
    this.channelMode.set(mode);
    this.page.set(0);
    if (mode === 'lineup') {
      await this.loadInternetFavorites();
    }
  }

  isInternetFavorite(st: RadioStation): boolean {
    return this.favorites().has(st.stationUuid);
  }

  /** Native media sessions — desktop radio recording (ffmpeg). */
  readonly nativeMedia = inject(NativeMediaService);
  /** Heartbeat for the listen's buffer/caption sessions (a closed tab frees
   *  them; see live-session-lease.service.ts). */
  private liveLease = inject(LiveSessionLeaseService);
  /** Active profile — favorites are stored per profile in the Tauri store. */
  private profile = inject(ProfileService);
  /** CORS-free fetch in the desktop shell (icy metadata). */
  private bridge = inject(NativeBridgeService);
  private captureToasts = inject(CaptureToastService);

  openHomepage(homepage: string, event?: Event): void {
    event?.stopPropagation();
    if (homepage) {
      window.open(homepage, '_blank', 'noopener');
    }
  }

  isFavorited(stationUuid: string): boolean {
    return this.favorites().has(stationUuid);
  }

  stationTags(station: RadioStation): string[] {
    return (station.tags ?? '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean)
      .slice(0, 3);
  }

  tagGroup(tag: string): string {
    const normalized = (tag ?? '').trim().toLowerCase();
    if (!normalized) {
      return 'Other';
    }

    if (/^(news|current|local|weather|traffic|politics|public|broadcast)$/i.test(normalized)) {
      return 'News';
    }
    if (/^(talk|speech|conversation|interview|discussion|culture|political|religion|business)$/i.test(normalized)) {
      return 'Talk';
    }
    if (/^(sports|sport|football|soccer|baseball|basketball|hockey|mma)$/i.test(normalized)) {
      return 'Sports';
    }
    if (/^(jazz|blues|soul|funk|rhythm|rhythmandblues|rnb)$/i.test(normalized)) {
      return 'Jazz';
    }
    if (/^(classical|opera|orchestral|chamber)$/i.test(normalized)) {
      return 'Classical';
    }
    if (/^(world|regional|latin|latino|international|ethnic|global)$/i.test(normalized)) {
      return 'Regional';
    }
    if (/^(comedy|podcast|lifestyle|health|family|kids|community)$/i.test(normalized)) {
      return 'Lifestyle';
    }
    if (/^(rock|metal|punk|indie|pop|country|electronic|dance|house|techno|hiphop|hiphoprap|reggae|disco|folk|ambient|chillout|oldies|easy|lounge|top40|tops40)$/i.test(normalized)) {
      return 'Music';
    }

    return 'Other';
  }

  displayTagName(tag: string): string {
    const raw = tag?.trim();
    if (!raw) {
      return 'General';
    }

    const labelMap: Record<string, string> = {
      top40: 'Top 40',
      tops40: 'Top 40',
      news: 'News',
      sport: 'Sports',
      sports: 'Sports',
      talk: 'Talk',
      classicrock: 'Classic Rock',
      rock: 'Rock',
      country: 'Country',
      jazz: 'Jazz',
      blues: 'Blues',
      electronic: 'Electronic',
      dance: 'Dance',
      hiphop: 'Hip-Hop',
      hiphoprap: 'Hip-Hop',
      metal: 'Metal',
      indie: 'Indie',
      pop: 'Pop',
      rnb: 'R&B',
      soul: 'Soul',
      folk: 'Folk',
      ambient: 'Ambient',
      chillout: 'Chillout',
      classical: 'Classical',
      comedy: 'Comedy',
      podcast: 'Podcast',
      christian: 'Christian',
      latino: 'Latino',
      world: 'World',
      oldies: 'Oldies',
      easylistening: 'Easy Listening',
      easy: 'Easy Listening',
      lounge: 'Lounge',
      funk: 'Funk',
      reggae: 'Reggae',
      disco: 'Disco',
      house: 'House',
      techno: 'Techno',
    };

    const normalized = raw.toLowerCase();
    if (labelMap[normalized]) {
      return labelMap[normalized];
    }

    return raw
      .replace(/[_-]+/g, ' ')
      .replace(/([a-z])([0-9])/gi, '$1 $2')
      .replace(/([0-9])([a-z])/gi, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b\w/g, (char) => char.toUpperCase());
  }

  // ---- Live-stream resilience -------------------------------------------
  // Live radio can stall silently (CDN hiccups, WebKitGTK's GStreamer
  // pipeline suspending, power management). A dead stream must recover by
  // itself: bounded auto-resume with backoff, re-arm on every healthy
  // timeupdate. userInitiatedStop suppresses recovery while the user is
  // deliberately stopping or switching stations.
  private resumeAttempts = 0;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly MAX_RESUME_ATTEMPTS = 5;
  private lastPlaybackPosition = 0;
  private wallClockAtLastProgress = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  /** True when the stream advanced within the last 12s (live progress). */
  private recentlyProgressed(): boolean {
    return this.wallClockAtLastProgress > 0
      && Date.now() - this.wallClockAtLastProgress < 12_000;
  }

  private armWatchdog(): void {
    if (this.watchdogTimer === null) {
      this.watchdogTimer = setInterval(() => {
        const station = this.nowPlayingStation();
        if (!station || this.userInitiatedStop) { return; }
        const el = this.currentAudioEl();
        if (!el) { return; }
        // Timeshift mode: the direct-stream resume must not touch the MSE
        // element (el.load() discards the buffer). The TS buffer watches its
        // own CLOCK instead — a WebKitGTK MSE pipeline can starve silently
        // (hls.js reports a non-fatal `bufferStalledError` and nothing else),
        // and this path had no recovery at all: the station stayed silent
        // while the player and equalizer looked healthy.
        if (this.tsAttached()) {
          this.watchTsProgress(el);
          return;
        }
        if (el.paused) { return; }
        // Playing per the state flags but no decoded-media progress for 12s
        // → the pipeline is wedged; nudge it.
        if (!this.recentlyProgressed() && this.wallClockAtLastProgress > 0) {
          console.warn('[radio] no progress for 12s while playing — nudging the stream');
          void this.attemptResume();
        }
      }, 4000);
    }
  }

  private disarmWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /** Rebuilds started by the TS clock watchdog (reset only by real progress). */
  private tsStallRebuilds = 0;
  private tsLastPosition = 0;

  /**
   * The TS buffer's own liveness check: `currentTime` stopped moving while
   * the app still believes the station is playing. A listener's pause/rewind
   * (`timeShifted`) is not a stall and is left alone; anything else gets a
   * fresh reader joined at the live edge, and after a few failed rebuilds the
   * station's own stream takes over — silence is the one outcome a listener
   * must never end up with.
   */
  private watchTsProgress(el: HTMLAudioElement): void {
    if (this.player.timeShifted()) {
      this.tsLastPosition = el.currentTime;
      this.tsStalledTicks = 0;
      return;
    }
    if (Math.abs(el.currentTime - this.tsLastPosition) > 0.05) {
      this.tsLastPosition = el.currentTime;
      this.tsStalledTicks = 0;
      this.tsStallRebuilds = 0;
      return;
    }
    this.tsStalledTicks++;
    if (this.tsStalledTicks < 2) { return; } // ~8 s with the clock stopped
    this.tsStalledTicks = 0;
    if (this.tsStallRebuilds >= 3) {
      this.tsGiveUp?.();
      return;
    }
    this.tsStallRebuilds++;
    console.warn('[radio] TS buffer stopped advancing — joining the live edge again');
    this.attachTs(false);
  }

  private tsStalledTicks = 0;
  /** The current reader's give-up (falls back to direct streaming). */
  private tsGiveUp: (() => void) | null = null;

  private async attemptResume(): Promise<void> {
    if (this.resumeAttempts >= RadioBrowserComponent.MAX_RESUME_ATTEMPTS) {
      this.showToast('Stream keeps dropping — press Play to retry.', 'error');
      return;
    }
    // TS mode has its own recovery; el.load() there would drop the buffer.
    if (this.tsAttached()) { return; }
    this.resumeAttempts++;
    const el = this.currentAudioEl();
    if (!el) { return; }
    const backoffMs = Math.min(500 * this.resumeAttempts, 3000);
    await new Promise((r) => setTimeout(r, backoffMs));
    if (this.userInitiatedStop || !this.nowPlayingStation()) { return; }
    try {
      // Live streams cannot seek; reload re-opens the mount point.
      el.load();
      await el.play();
      this.resumeAttempts = 0;
    } catch {
      // stay wedged; the watchdog fires again (bounded by MAX_RESUME)
    }
  }

  private resetResilienceState(): void {
    this.resumeAttempts = 0;
    this.tsStallRebuilds = 0;
    this.tsStalledTicks = 0;
    this.tsLastPosition = 0;
    this.lastPlaybackPosition = 0;
    this.wallClockAtLastProgress = 0;
    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }

  onAudioError(event: Event): void {
    // TS mode: the element is MSE-backed; its fatal errors flow through
    // the hls.js recovery, not this path.
    if (this.tsAttached() || this.userInitiatedStop || !this.nowPlayingStation()) { return; }
    const el = event.target as HTMLAudioElement;
    console.warn('[radio] audio error:', el?.error?.code, el?.error?.message);
    if (!this.recentlyProgressed()) {
      void this.attemptResume();
    }
  }

  onAudioEnded(_event: Event): void {
    if (this.userInitiatedStop || !this.nowPlayingStation()) { return; }
    void this.attemptResume();
  }

  onAudioStalled(_event: Event): void {
    // stalled alone is routine on live streams; the watchdog decides whether
    // it is a real wedge (12s without progress) and resumes then.
  }

  onAudioSuspend(_event: Event): void {
    // suspend is normal flow control; the watchdog handles real stalls.
  }

  onTimeUpdate(event: Event): void {
    const el = event.target as HTMLAudioElement;
    // Progress = position actually advanced (live streams report a moving
    // position as decoded media advances).
    if (Math.abs(el.currentTime - this.lastPlaybackPosition) > 0.05) {
      this.lastPlaybackPosition = el.currentTime;
      this.wallClockAtLastProgress = Date.now();
      // Healthy progress re-arms the bounded resume budget.
      this.resumeAttempts = 0;
    }
  }

  onLoadedMetadata(_event: Event): void {
    // Reserved for future metadata UI.
  }

  stopAudio(): void {
    const el = this.currentAudioEl();
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    this.disarmWatchdog();
    this.resetResilienceState();
    this.clearSongPolling();
  }

  /** Claim stop-handle for the internet source: halt audio + drop the bar. */
  private stopInternetSource(): void {
    // The timeshift capture and the stream caption both ride their own
    // captures, not the audio element — each stops with the playback it
    // was started for.
    if (this.tsSessionId !== null) {
      this.stopStationTs();
    }
    if (this.sttSessionId !== null) {
      void this.stopStreamStt();
    }
    this.nowPlayingStation.set(null);
    // Listening ended here, so there is nothing for a restart to pick up.
    this.resume.clear();
    this.stopAudio();
    this.player.release('internet');
  }

  tagIcon(tag: string): string {
    switch (this.tagGroup(tag)) {
      case 'News':
        return '📰';
      case 'Talk':
        return '💬';
      case 'Sports':
        return '🏆';
      case 'Jazz':
        return '🎷';
      case 'Classical':
        return '🎻';
      case 'Regional':
        return '🌍';
      case 'Lifestyle':
        return '✨';
      case 'Music':
      default:
        return '🎵';
      case 'Other':
        return '🔊';
    }
  }

  tagColor(indexOrTag: string | number): string {
    if (typeof indexOrTag === 'string') {
      const group = this.tagGroup(indexOrTag);
      const groupPalette: Record<string, string> = {
        Music: '#a259ff',
        News: '#38bdf8',
        Talk: '#f59e0b',
        Sports: '#10b981',
        Jazz: '#f472b6',
        Classical: '#8b5cf6',
        Regional: '#34d399',
        Lifestyle: '#f97316',
        Other: '#94a3b8',
      };
      return groupPalette[group] || '#a259ff';
    }

    const palette = ['#a259ff', '#ff6f61', '#2ec4b6', '#ffbe76', '#3a86ff', '#ffb4a2', '#43aa8b', '#f9c74f'];
    let index = typeof indexOrTag === 'number' ? indexOrTag : 0;
    if (index < 0) {
      index = 0;
    }
    return palette[index % palette.length];
  }

  getContrastColor(bgColor: string): string {
    const hex = bgColor.replace('#', '');
    const r = parseInt(hex.substring(0, 2), 16);
    const g = parseInt(hex.substring(2, 4), 16);
    const b = parseInt(hex.substring(4, 6), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.6 ? '#222' : '#fff';
  }

  stationGradient(station: RadioStation): string {
    const gradients = [
      'linear-gradient(135deg,#667eea 0%,#764ba2 100%)',
      'linear-gradient(135deg,#f093fb 0%,#f5576c 100%)',
      'linear-gradient(135deg,#4facfe 0%,#00f2fe 100%)',
      'linear-gradient(135deg,#43e97b 0%,#38f9d7 100%)',
      'linear-gradient(135deg,#fa709a 0%,#fee140 100%)',
      'linear-gradient(135deg,#a18cd1 0%,#fbc2eb 100%)',
      'linear-gradient(135deg,#fd7043 0%,#ff8a65 100%)',
      'linear-gradient(135deg,#26c6da 0%,#00acc1 100%)',
    ];

    const key = station.stationUuid || station.name || '';
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
      hash = (hash * 31 + key.charCodeAt(i)) & 0x7fffffff;
    }
    return gradients[hash % gradients.length];
  }

  private normalizeVoiceText(value: string): string {
    return value
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private scoreVoiceMatch(candidate: string, query: string): number {
    if (!candidate || !query) {
      return 0;
    }
    if (candidate === query) {
      return 100;
    }
    if (candidate.startsWith(query) || query.startsWith(candidate)) {
      return 90;
    }
    if (candidate.includes(query) || query.includes(candidate)) {
      return 80;
    }

    const queryTokens = query.split(' ').filter(Boolean);
    const candidateTokens = new Set(candidate.split(' ').filter(Boolean));
    if (queryTokens.length === 0 || candidateTokens.size === 0) {
      return 0;
    }

    let overlap = 0;
    for (const token of queryTokens) {
      if (candidateTokens.has(token)) {
        overlap++;
      }
    }

    if (overlap === 0) {
      return 0;
    }

    return Math.round((overlap / queryTokens.length) * 70);
  }

  private findBestStationByVoiceName(rawName: string): RadioStation | null {
    const query = this.normalizeVoiceText(rawName);
    if (!query) {
      return null;
    }

    const candidates = this.stations().length > 0 ? this.stations() : this.allStations();
    const scored = candidates
      .map((station) => ({
        station,
        score: this.scoreVoiceMatch(this.normalizeVoiceText(station.name ?? ''), query),
      }))
      .sort((a, b) => b.score - a.score);

    const best = scored[0];
    return best && best.score >= 60 ? best.station : null;
  }

  private findBestTagByVoice(rawTag: string): string | null {
    const query = this.normalizeVoiceText(rawTag);
    if (!query) {
      return null;
    }

    const scored = this.availableTags()
      .map((tag) => ({
        tag,
        score: this.scoreVoiceMatch(this.normalizeVoiceText(tag), query),
      }))
      .sort((a, b) => b.score - a.score);

    const best = scored[0];
    return best && best.score >= 60 ? best.tag : null;
  }

  private findBestLanguageByVoice(rawLanguage: string): string | null {
    const query = this.normalizeVoiceText(rawLanguage);
    if (!query) {
      return null;
    }

    const scored = this.availableLanguages()
      .map((lang) => ({
        lang,
        score: this.scoreVoiceMatch(this.normalizeVoiceText(lang), query),
      }))
      .sort((a, b) => b.score - a.score);

    const best = scored[0];
    return best && best.score >= 60 ? best.lang : null;
  }

  /**
   * Play the best station for a spoken query (local-LLM `play_radio`).
   * Station names win; genre loads that tag's directory and plays its first
   * match; language/country narrow the already-loaded page.
   */
  private handleVoicePlayQuery(query: {
    station?: string;
    tag?: string;
    country?: string;
    language?: string;
  }): void {
    if (this.loading()) {
      this.showToast('Radio stations are still loading. Try again in a moment.');
      return;
    }
    const stationName = (query.station ?? '').trim();
    if (stationName) {
      const station = this.findBestStationByVoiceName(stationName);
      if (station) {
        this.playStation(station);
        this.showToast(`Playing ${station.name}`);
        return;
      }
    }

    const tag = (query.tag ?? '').trim();
    const language = (query.language ?? '').trim();
    const country = (query.country ?? '').trim();
    if (!tag && !language && !country) {
      this.showToast(`No station match for "${stationName || 'that request'}"`);
      return;
    }

    const playFirst = () => {
      let candidates = this.stations();
      if (language) {
        const bestLanguage = this.findBestLanguageByVoice(language);
        if (!bestLanguage) {
          this.showToast(`No language match for "${language}"`);
          return;
        }
        this.onLanguageChange(bestLanguage);
        candidates = this.stations();
      }
      if (country) {
        this.searchQuery.set(country);
        candidates = this.stations();
      }
      const first = candidates[0];
      if (!first) {
        this.showToast(`No stations match "${tag || language || country}"`);
        return;
      }
      this.playStation(first);
      this.showToast(`Playing ${first.name}`);
    };

    if (!tag) {
      playFirst();
      return;
    }
    const bestTag = this.findBestTagByVoice(tag);
    if (!bestTag) {
      this.showToast(`No genre/tag match for "${tag}"`);
      return;
    }
    this.selectedTag.set(bestTag);
    this.loading.set(true);
    this.radioService.getStationsByTag(bestTag, 200).subscribe({
      next: (response) => {
        this.allStations.set(response.stations ?? []);
        this.loading.set(false);
        playFirst();
      },
      error: () => {
        this.loading.set(false);
        this.showToast('Could not load stations for this genre', 'error');
      },
    });
  }

  private handleVoiceRadioCommand(action: string, value: string): void {
    if (this.loading()) {
      this.showToast('Radio stations are still loading. Try again in a moment.');
      return;
    }

    switch (action) {
      case 'play': {
        const station = this.findBestStationByVoiceName(value);
        if (!station) {
          this.showToast(`No station match for "${value}"`);
          return;
        }
        this.playStation(station);
        this.showToast(`Playing ${station.name}`);
        return;
      }
      case 'filter_tag': {
        const tag = this.findBestTagByVoice(value);
        if (!tag) {
          this.showToast(`No genre/tag match for "${value}"`);
          return;
        }
        this.onTagFilterChange(tag);
        this.showToast(`Filtered by tag: ${tag}`);
        return;
      }
      case 'filter_language': {
        const language = this.findBestLanguageByVoice(value);
        if (!language) {
          this.showToast(`No language match for "${value}"`);
          return;
        }
        this.onLanguageChange(language);
        this.showToast(`Filtered by language: ${language}`);
        return;
      }
      case 'filter_country': {
        this.searchQuery.set(value);
        this.showToast(`Filtered by country search: ${value}`);
        return;
      }
      case 'search': {
        this.searchQuery.set(value);
        this.showToast(`Searching radio: ${value}`);
        return;
      }
      case 'clear_filters': {
        this.clearSearch();
        this.onTagFilterChange('');
        this.resetFilters();
        this.showToast('Radio filters cleared');
        return;
      }
    }
  }
}
