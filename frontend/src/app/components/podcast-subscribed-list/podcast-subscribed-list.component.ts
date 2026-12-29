import { noteListen } from '../../services/recent-listens.util';
import { ActivatedRoute } from '@angular/router';
import { Component, ChangeDetectionStrategy, ElementRef, ViewChild, inject } from '@angular/core';
import { signal, computed } from '@angular/core';
import { finalize } from 'rxjs';
import { DatePipe, CommonModule } from '@angular/common';
import { PodcastService } from '../../services/podcast.service';
import { PodcastAiService } from '../../services/podcast-ai.service';
import { formatBytes } from '../../services/home-insights.util';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { isLanClient } from '../../services/platform-info';
import { Podcast } from '../../models/podcast.model';
import { EqualizerComponent } from '../equalizer/equalizer.component';
import { SectionHeroComponent } from '../section-hero/section-hero.component';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { PodcastChapterRailComponent } from '../podcast-chapter-rail/podcast-chapter-rail.component';
import type { PodcastAiChapter } from '../../models/podcast-ai.model';
import { SourceSynopsisComponent } from '../source-synopsis/source-synopsis.component';
import { VideoControlsComponent } from '../video-controls/video-controls.component';

export interface Episode {
  title: string;
  link: string;
  pubDate?: string;
  /** Audio enclosure URL (mutually exclusive with videoUrl). */
  audioUrl?: string;
  /** Video enclosure URL, when the feed publishes video episodes. */
  videoUrl?: string;
  /** Media type of the episode; absent = audio. */
  mediaType?: 'audio' | 'video';
}

@Component({
  selector: 'app-podcast-subscribed-list',
  standalone: true,
  imports: [CommonModule, SectionHeroComponent, DatePipe, EqualizerComponent, ProxiedArtworkDirective, PodcastChapterRailComponent, SourceSynopsisComponent, VideoControlsComponent],
  templateUrl: './podcast-subscribed-list.component.html',
  styleUrl: './podcast-subscribed-list.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PodcastSubscribedListComponent {
  @ViewChild('miniPlayerAudio')
  public miniPlayerAudioRef?: ElementRef<HTMLMediaElement>;

  /** Audio element for the equalizer; null while a video episode is selected. */
  get miniPlayerAudioElement(): HTMLAudioElement | null {
    const el = this.miniPlayerAudioRef?.nativeElement;
    return el instanceof HTMLAudioElement ? el : null;
  }

  /** The mini player's element, audio OR video, for the shared transport. */
  get miniPlayerMediaElement(): HTMLMediaElement | null {
    return this.miniPlayerAudioRef?.nativeElement ?? null;
  }

  /**
   * The kept audio file for the SELECTED episode (null = stream from the
   * feed). Snapshotted when the episode is selected, not recomputed from the
   * cache: a download finishing mid-playback must not swap the audio element
   * out from under the user.
   */
  private selectionLocalAudio = signal<string | null>(null);

  /** Playable URL for an episode: the kept file, then video, then audio/link. */
  getMediaUrl(episode: Episode): string {
    const kept = this.selectionLocalAudio();
    if (kept) return kept;
    return (episode.videoUrl || episode.audioUrl || episode.link || '').trim();
  }

  /** Render a <video> instead of the audio player for video episodes. */
  readonly selectedEpisodeIsVideo = computed(() => {
    const episode = this.currentEpisodeForSelection()?.episode;
    // A kept episode plays its cached audio file (video episodes too): the
    // element is an <audio>, so the timeline and topics still work.
    if (this.selectionLocalAudio()) return false;
    return episode?.mediaType === 'video' || !!episode?.videoUrl;
  });

  readonly podcasts = signal<Podcast[]>([]);
  /** Only the subscription list itself: shows render before any feed is read. */
  readonly loading = signal(true);
  // Keyed by String(podcast.id): runtime ids are UUID strings even though the
  // Podcast model types them as number.
  readonly recentEpisodesMap = signal<{ [id: string]: Episode[] }>({});
  /**
   * Shows whose episodes are still being fetched. Each card fills in on its own
   * as its feed arrives, so one slow host no longer holds up the whole page —
   * the old version waited for every feed before rendering anything.
   */
  readonly episodesLoading = signal<{ [id: string]: boolean }>({});
  readonly searchQuery = signal('');
  readonly expandedPodcasts = signal<{ [id: number]: boolean }>({});
  /** Shows whose OLDER episodes are on screen (the newest N are the default). */
  readonly showOlder = signal<{ [id: string]: boolean }>({});
  readonly selectedAudioPlaying = signal(false);
  readonly selectedVolume = signal(1);
  /** Mini-player timeline state (drives the chapter rail). */
  readonly miniCurrentTime = signal(0);
  readonly miniDuration = signal(0);
  /** A topic chip was clicked before the element had metadata to seek on. */
  private pendingSeekSeconds: number | null = null;
  private podcastService = inject(PodcastService);
  /** Shell-side capture state: downloaded, transcribed, summarized. */
  readonly podcastAi = inject(PodcastAiService);
  selectedEpisodeKey = signal<string | null>(null);
  readonly nowPlayingTitle = computed(() => {
    const current = this.currentEpisodeForSelection();
    if (!current) return null;

    return current.episode.title || this.podcasts().find((item) => item.id === current.podcastId)?.title || null;
  });

  /**
   * Stable identity for an episode. Some feeds (e.g. Art19) omit per-item
   * <link> entirely, so the key must not depend on link alone — otherwise
   * episodes from those feeds can never be selected or played.
   */
  episodeKey(episode: Episode): string {
    return (episode.link || episode.videoUrl || episode.audioUrl || episode.title || '').trim();
  }

  private findSelectedEpisode(): { episode: Episode; podcastId: number | string } | null {
    const selectedKey = this.selectedEpisodeKey();
    if (!selectedKey) return null;

    const separatorIndex = selectedKey.indexOf(':');
    if (separatorIndex === -1) return null;

    // Subscription ids are UUID strings at runtime (the Podcast model declares
    // number, but /my-subscriptions returns the entity id). Never coerce with
    // Number() — that turns every UUID into NaN and made the mini player
    // unrenderable for all real subscriptions.
    const podcastIdRaw = selectedKey.slice(0, separatorIndex);
    const episodeId = selectedKey.slice(separatorIndex + 1);

    const podcast = this.podcasts().find((item) => String(item.id) === podcastIdRaw);
    if (!podcast) return null;

    const episodes = (this.recentEpisodesMap() as { [id: string]: Episode[] })[String(podcast.id)] || [];
    const episode = episodes.find((item) => this.episodeKey(item) === episodeId);

    return episode ? { episode, podcastId: podcast.id } : null;
  }

  currentEpisodeForSelection(): { episode: Episode; podcastId: number | string } | null {
    return this.findSelectedEpisode();
  }

  /** AI topic markers for the episode in the mini player. */
  readonly selectedChapters = computed<PodcastAiChapter[]>(() => {
    const current = this.currentEpisodeForSelection();
    if (!current) {
      return [];
    }
    const podcast = this.podcasts().find((item) => String(item.id) === String(current.podcastId));
    return podcast ? this.podcastAi.chaptersFor(podcast.url, current.episode) : [];
  });

  /**
   * Remember the on-disk audio for the episode being selected, and ask the
   * shell to keep it if it is not there yet — the next play is offline.
   */
  private prepareSelectionAudio(episode: Episode): void {
    const enclosure = (episode.audioUrl || episode.videoUrl || '').trim();
    this.selectionLocalAudio.set(this.podcastAi.localAudioFor(enclosure));
    if (!this.selectionLocalAudio()) {
      void this.podcastAi.cacheAudio(enclosure);
    }
  }

  /** Jump the mini player to a topic (and start playing it). */
  seekMini(seconds: number, autoplay = false): void {
    const el = this.miniPlayerAudioRef?.nativeElement;
    if (!el) {
      return;
    }
    el.currentTime = Math.max(0, seconds);
    this.miniCurrentTime.set(el.currentTime);
    if (autoplay) {
      el.play()
        .then(() => this.selectedAudioPlaying.set(true))
        .catch(() => this.selectedAudioPlaying.set(false));
    }
  }

  /**
   * Play one episode from a topic chip: select it if needed, then seek once the
   * element has metadata (a new `src` + load() resets currentTime).
   */
  playAt(podcast: Podcast, episode: Episode, seconds: number): void {
    const key = `${podcast.id}:${this.episodeKey(episode)}`;
    this.expandedPodcasts.update((current) => ({ ...current, [podcast.id]: true }));
    if (this.selectedEpisodeKey() === key) {
      this.seekMini(seconds, true);
      return;
    }
    this.pendingSeekSeconds = Math.max(0, seconds);
    this.prepareSelectionAudio(episode);
    this.selectedEpisodeKey.set(key);
    setTimeout(() => this.activateSelectedAudio(), 0);
  }

  onMiniLoadedMetadata(event: Event): void {
    const el = event.target as HTMLMediaElement;
    this.miniDuration.set(Number.isFinite(el.duration) ? el.duration : 0);
    const pending = this.pendingSeekSeconds;
    if (pending !== null) {
      this.pendingSeekSeconds = null;
      const target = Number.isFinite(el.duration) ? Math.min(pending, el.duration) : pending;
      el.currentTime = target;
      this.miniCurrentTime.set(target);
    }
  }

  onMiniTimeUpdate(event: Event): void {
    const el = event.target as HTMLMediaElement;
    this.miniCurrentTime.set(el.currentTime || 0);
    if (!this.miniDuration() && Number.isFinite(el.duration)) {
      this.miniDuration.set(el.duration || 0);
    }
  }

  /** `12:34` / `1:02:03` for topic chips. */
  fmtTime(seconds: number | null | undefined): string {
    const total = Math.max(0, Math.floor(seconds ?? 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
    return h > 0 ? `${h}:${mm}:${String(sec).padStart(2, '0')}` : `${mm}:${String(sec).padStart(2, '0')}`;
  }

  previousEpisode(): void {
    const current = this.currentEpisodeForSelection();
    const podcastIds: (number | string)[] = this.podcasts().map((podcast) => podcast.id);

    if (!current) {
      const firstPodcastId = podcastIds[0];
      const firstEpisodes = firstPodcastId !== undefined ? this.recentEpisodesMap()[firstPodcastId] || [] : [];
      if (firstPodcastId !== undefined && firstEpisodes.length) {
        this.selectedEpisodeKey.set(`${firstPodcastId}:${firstEpisodes[0].link}`);
      }
      return;
    }

    const episodes = this.recentEpisodesMap()[current.podcastId] || [];
    const currentIndex = episodes.findIndex(
      (episode) => `${current.podcastId}:${this.episodeKey(episode)}` === this.selectedEpisodeKey()
    );

    if (currentIndex > 0) {
      const previousEpisode = episodes[currentIndex - 1];
      this.selectedEpisodeKey.set(`${current.podcastId}:${this.episodeKey(previousEpisode)}`);
      return;
    }

    const currentIndexInAll = podcastIds.indexOf(current.podcastId);
    for (let i = currentIndexInAll - 1; i >= 0; i--) {
      const previousPodcastId = podcastIds[i];
      const previousEpisodes = this.recentEpisodesMap()[previousPodcastId] || [];
      if (previousEpisodes.length) {
        const episode = previousEpisodes[previousEpisodes.length - 1];
        this.selectedEpisodeKey.set(`${previousPodcastId}:${episode.link}`);
        return;
      }
    }

    if (episodes.length) {
      this.selectedEpisodeKey.set(`${current.podcastId}:${this.episodeKey(episodes[0])}`);
    }
  }

  nextEpisode(): void {
    const current = this.currentEpisodeForSelection();
    const podcastIds: (number | string)[] = this.podcasts().map((podcast) => podcast.id);

    if (!current) {
      const firstPodcastId = podcastIds[0];
      const firstEpisodes = firstPodcastId !== undefined ? this.recentEpisodesMap()[firstPodcastId] || [] : [];
      if (firstPodcastId !== undefined && firstEpisodes.length) {
        this.selectedEpisodeKey.set(`${firstPodcastId}:${firstEpisodes[0].link}`);
      }
      return;
    }

    const episodes = this.recentEpisodesMap()[current.podcastId] || [];
    const currentIndex = episodes.findIndex(
      (episode) => `${current.podcastId}:${this.episodeKey(episode)}` === this.selectedEpisodeKey()
    );

    if (currentIndex >= 0 && currentIndex < episodes.length - 1) {
      const nextEpisode = episodes[currentIndex + 1];
      this.selectedEpisodeKey.set(`${current.podcastId}:${this.episodeKey(nextEpisode)}`);
      return;
    }

    const currentIndexInAll = podcastIds.indexOf(current.podcastId);
    for (let i = currentIndexInAll + 1; i < podcastIds.length; i++) {
      const nextPodcastId = podcastIds[i];
      const nextEpisodes = this.recentEpisodesMap()[nextPodcastId] || [];
      if (nextEpisodes.length) {
        const episode = nextEpisodes[0];
        this.selectedEpisodeKey.set(`${nextPodcastId}:${episode.link}`);
        return;
      }
    }

    if (episodes.length) {
      this.selectedEpisodeKey.set(`${current.podcastId}:${this.episodeKey(episodes[0])}`);
    }
  }

  readonly totalEpisodeCount = computed(() =>
    this.podcasts().reduce((sum, podcast) => sum + (Number(podcast.episodeCount ?? 0) || 0), 0)
  );

  /** Everything the shell has downloaded for this profile, in bytes. */
  readonly totalCacheBytes = computed(() =>
    this.podcastAi.episodes().reduce((sum, row) => sum + (Number(row.bytes ?? 0) || 0), 0)
  );

  /** The same total for the header, or null while nothing has been captured. */
  readonly totalCacheSize = computed(() => {
    const bytes = this.totalCacheBytes();
    return bytes > 0 ? formatBytes(bytes) : null;
  });

  /** Per-show result of the card's own "Trim now" press (keyed by show id). */
  readonly trimNotices = signal<Record<string, string>>({});

  /** Shows whose own retained window is being saved right now (keyed by feed URL). */
  readonly savingKeep = signal<Record<string, boolean>>({});

  /** The window THIS show is kept at: its own number, else About's. */
  keepFor(podcast: Podcast): number {
    return Math.max(1, this.podcastAi.keepFor(podcast.url));
  }

  /** The same answer for callers that only hold an id. */
  private keepForId(podcastId: number | string): number {
    const url = this.podcasts().find((p) => String(p.id) === String(podcastId))?.url;
    return Math.max(1, url ? this.podcastAi.keepFor(url) : this.podcastAi.keepCount());
  }

  savingKeepFor(feedUrl: string): boolean {
    return !!this.savingKeep()[feedUrl];
  }

  /**
   * Save this show's own window from the card's field. An empty or unusable
   * value CLEARS the override, so the global count applies again — falling back
   * is a deliberate choice here, never a number guessed at. The field is put
   * back to whatever the shell enforces, because a saved number that is not on
   * the card is a lie about disk.
   */
  async saveKeep(podcast: Podcast, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const raw = input.value.trim();
    const parsed = Number(raw);
    const count = raw && Number.isFinite(parsed) ? Math.floor(parsed) : null;
    this.savingKeep.update((current) => ({ ...current, [podcast.url]: true }));
    try {
      const applied = await this.podcastAi.setKeepOverride(podcast.url, count);
      input.value = String(applied ?? this.keepFor(podcast));
    } finally {
      this.savingKeep.update((current) => {
        const next = { ...current };
        delete next[podcast.url];
        return next;
      });
    }
  }

  trimming(feedUrl: string): boolean {
    return !!this.podcastAi.trimming()[feedUrl];
  }

  trimNotice(podcastId: number | string): string | null {
    return this.trimNotices()[String(podcastId)] ?? null;
  }

  /**
   * Apply the retained window to this show NOW. The pipeline does the same on
   * its next pass, so the answer is often "already keeping N" — said, not
   * hidden, because a press that reports nothing reads as a dead control.
   */
  async trimShow(podcast: Podcast): Promise<void> {
    const removed = await this.podcastAi.trimShow(podcast.url);
    if (removed === null) {
      return;
    }
    const notice = removed
      ? `removed ${removed} older ${removed === 1 ? 'episode' : 'episodes'}`
      : `already keeping ${this.podcastAi.keepCount()}`;
    this.trimNotices.update((current) => ({ ...current, [String(podcast.id)]: notice }));
  }

  readonly filteredPodcasts = computed(() => {
    const query = this.searchQuery().trim().toLowerCase();
    if (!query) {
      return this.podcasts();
    }

    const episodesMap = this.recentEpisodesMap();
    return this.podcasts().filter((podcast) => {
      const inPodcast = [
        podcast.title,
        podcast.itunesAuthor,
        podcast.itunesOwnerName,
        podcast.description,
        podcast.language,
        podcast.category1,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query));

      if (inPodcast) {
        return true;
      }

      const episodes = episodesMap[podcast.id] || [];
      return episodes.some((episode) => episode.title.toLowerCase().includes(query));
    });
  });

  constructor() {
    const q = inject(ActivatedRoute, { optional: true })?.snapshot.queryParamMap.get('q');
    if (q) this.searchQuery.set(q);
    this.loadSubscriptions();
    // Transcripts arrive minutes after a download; poll while the page is open
    // so summaries appear under their episodes without a reload.
    this.podcastAi.startPolling();
  }

  /** The stored AI row for an episode (null until the shell knows it). */
  aiFor(podcast: Podcast, episode: Episode): ReturnType<PodcastAiService['forEpisode']> {
    return this.podcastAi.forEpisode(podcast.url, episode);
  }

  /** Stable key for the per-row "queued" spinner. */
  private aiRequestKey(podcast: Podcast, episode: Episode): string {
    return `${podcast.url}|${(episode.audioUrl || episode.videoUrl || '').trim() || this.episodeKey(episode)}`;
  }

  /**
   * Ask the shell to capture + transcribe + summarize this episode now. A
   * video-only episode is sent by its video URL; the shell extracts the
   * soundtrack before transcribing.
   */
  requestSummary(podcast: Podcast, episode: Episode): void {
    const mediaUrl = (episode.audioUrl || episode.videoUrl || '').trim();
    void this.podcastAi.request(this.aiRequestKey(podcast, episode), podcast.url, mediaUrl);
  }

  private bridge = inject(NativeBridgeService);

  /** Spoken by the OS voice on the shell's own machine, so desktop only. */
  get canReadAloud(): boolean {
    return this.bridge.isDesktop && !isLanClient();
  }

  /** Read an episode's AI summary aloud in the voice chosen in About. */
  async readSummaryAloud(episode: Episode, summary: string): Promise<void> {
    let voice: string | undefined;
    try {
      voice = localStorage.getItem('thedorey.voice.voice')?.trim() || undefined;
    } catch {
      voice = undefined;
    }
    const title = (episode.title || '').trim();
    await this.bridge.speakText(title ? `Summary of ${title}. ${summary}` : summary, voice);
  }

  async stopReading(): Promise<void> {
    await this.bridge.stopSpeaking();
  }

  /** An episode the shell can capture (audio enclosure, or video to extract). */
  canSummarize(episode: Episode): boolean {
    return !!(episode.audioUrl || episode.videoUrl);
  }

  isAiRequested(podcast: Podcast, episode: Episode): boolean {
    return !!this.podcastAi.requesting()[this.aiRequestKey(podcast, episode)];
  }

  loadSubscriptions() {
    this.loading.set(true);
    this.podcastService.getMyPodcastSubscriptions().subscribe({
      next: (podcasts) => {
        this.podcasts.set(podcasts);
        this.expandedPodcasts.set(
          podcasts.reduce((acc, podcast, index) => {
            acc[podcast.id] = index === 0;
            return acc;
          }, {} as { [id: number]: boolean })
        );

        // The shows are on screen from here on; episodes stream into their
        // cards as each feed arrives (keys are String(podcast.id)).
        this.recentEpisodesMap.set({});
        this.episodesLoading.set(
          podcasts.reduce((acc, podcast) => {
            acc[String(podcast.id)] = true;
            return acc;
          }, {} as { [id: string]: boolean })
        );
        this.loading.set(false);

        if (podcasts.length === 0) {
          return;
        }
        podcasts.forEach(podcast => {
          const key = String(podcast.id);
          this.podcastService.getPodcastEpisodes(podcast.url)
            .pipe(finalize(() => {
              // RxJS fires error INSTEAD of complete, so counting only in
              // complete left the dashboard on "Loading subscriptions…"
              // forever whenever any subscribed feed failed (dead URL, CORS
              // block, timeout). finalize runs on both terminal events.
              this.episodesLoading.update((current) => {
                if (!current[key]) return current;
                const next = { ...current };
                delete next[key];
                return next;
              });
            }))
            .subscribe({
              next: (episodes) => {
                const list = Array.isArray(episodes) ? episodes : [];
                this.recentEpisodesMap.update((current) => ({ ...current, [key]: list }));
                // Which of this show's episodes play without the network?
                void this.podcastAi.hydrateAudio(
                  list.map((episode) => episode.audioUrl || episode.videoUrl || ''),
                );
              },
              error: (err) => {
                console.warn(`Failed to load episodes for "${podcast.title}":`, err);
                this.recentEpisodesMap.update((current) => ({ ...current, [key]: [] }));
              }
            });
        });
      },
      error: (err) => {
        console.error('Failed to load podcasts:', err);
        this.podcasts.set([]);
        this.loading.set(false);
      }
    });
  }

  playEpisode(episode: Episode, podcastId: number) {
    this.toggleEpisode(episode, podcastId);
  }

  private activateSelectedAudio(): void {
    const audio = this.miniPlayerAudioRef?.nativeElement;
    if (!audio) {
      return;
    }

    const current = this.currentEpisodeForSelection();
    if (!current) {
      audio.pause();
      audio.currentTime = 0;
      this.selectedAudioPlaying.set(false);
      return;
    }

    const src = this.getMediaUrl(current.episode);
    if (!src) {
      return;
    }

    if (audio.src !== src) {
      audio.src = src;
    }

    audio.volume = this.selectedVolume();
    audio.load();
    audio.play().then(() => {
      this.selectedAudioPlaying.set(true);
      const show = this.podcasts().find(p => p.id === current.podcastId);
      noteListen('podcast', this.episodeKey(current.episode), current.episode.title || '', show?.title || '');
    }).catch(() => this.selectedAudioPlaying.set(false));
  }

  toggleSelectedPlayback(): void {
    const audio = this.miniPlayerAudioRef?.nativeElement;
    if (!audio) {
      return;
    }

    if (audio.paused) {
      audio.play().then(() => this.selectedAudioPlaying.set(true)).catch(() => this.selectedAudioPlaying.set(false));
      return;
    }

    audio.pause();
    this.selectedAudioPlaying.set(false);
  }

  setSelectedVolume(value: string): void {
    const volume = Number(value);
    if (!Number.isFinite(volume)) {
      return;
    }

    const normalized = Math.min(1, Math.max(0, volume));
    this.selectedVolume.set(normalized);

    const audio = this.miniPlayerAudioRef?.nativeElement;
    if (audio) {
      audio.volume = normalized;
    }
  }

  playLatestEpisode(podcast: Podcast) {
    const episodes = this.recentEpisodesMap()[podcast.id] || [];
    if (!episodes.length) {
      return;
    }
    this.expandedPodcasts.update((current) => {
      const next = Object.fromEntries(Object.keys(current).map((id) => [Number(id), false]));
      next[podcast.id] = true;
      return next;
    });
    const key = `${podcast.id}:${this.episodeKey(episodes[0])}`;
    this.prepareSelectionAudio(episodes[0]);
    this.selectedEpisodeKey.set(key);
    setTimeout(() => this.activateSelectedAudio(), 0);
  }

  selectEpisode(episode: Episode, podcastId: number) {
    this.toggleEpisode(episode, podcastId);
  }

  toggleEpisode(episode: Episode, podcastId: number) {
    const key = `${podcastId}:${this.episodeKey(episode)}`;
    this.expandedPodcasts.update((current) => ({ ...current, [podcastId]: true }));
    const isAlreadySelected = this.selectedEpisodeKey() === key;
    this.pendingSeekSeconds = null;
    this.miniCurrentTime.set(0);
    this.miniDuration.set(0);
    this.selectedEpisodeKey.set(isAlreadySelected ? null : key);

    if (isAlreadySelected) {
      this.selectionLocalAudio.set(null);
      this.pauseSelectedAudio();
      return;
    }

    this.prepareSelectionAudio(episode);
    setTimeout(() => this.activateSelectedAudio(), 0);
  }

  private pauseSelectedAudio(): void {
    const audio = this.miniPlayerAudioRef?.nativeElement;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    this.selectedAudioPlaying.set(false);
    this.miniCurrentTime.set(0);
  }

  unsubscribePodcast(podcast: Podcast, event?: Event) {
    event?.stopPropagation();
    const payload = {
      feedUrl: podcast.url || podcast.logoUrl || '',
    };

    this.podcastService.unsubscribeFromPodcast(payload).subscribe({
      next: () => {
        this.podcasts.update((current) => current.filter((item) => item.id !== podcast.id));
        this.recentEpisodesMap.update((current) => {
          const next = { ...current };
          delete next[podcast.id];
          return next;
        });
        this.showOlder.update((current) => {
          const next = { ...current };
          delete next[String(podcast.id)];
          return next;
        });
        this.episodesLoading.update((current) => {
          const next = { ...current };
          delete next[String(podcast.id)];
          return next;
        });
      },
      error: (err) => {
        console.error('Failed to unsubscribe from podcast:', err);
      }
    });
  }

  setSearchQuery(value: string) {
    this.searchQuery.set(value);
  }

  clearSearch() {
    this.searchQuery.set('');
  }

  isExpanded(podcastId: number): boolean {
    return !!this.expandedPodcasts()[podcastId];
  }

  togglePodcast(podcastId: number) {
    this.expandedPodcasts.update((current) => {
      const currentlyExpanded = !!current[podcastId];
      if (currentlyExpanded) {
        return { ...current, [podcastId]: false };
      }

      const next: { [id: number]: boolean } = {};
      Object.keys(current).forEach((id) => {
        next[Number(id)] = false;
      });
      next[podcastId] = true;
      return next;
    });
  }

  /**
   * The episodes this card lists: the newest `keepCount` the shell retains,
   * because an older one is not downloaded and its audio is gone. Asking for
   * them (the button under the list) reveals the rest of the feed, which can
   * be played from the show or captured on request.
   */
  private listedEpisodes(podcastId: number | string): Episode[] {
    const all = this.recentEpisodesMap()[podcastId] || [];
    if (this.showOlder()[String(podcastId)]) {
      return all;
    }
    return all.slice(0, this.keepForId(podcastId));
  }

  /**
   * How many episodes this show's retained window holds — the shell's count,
   * never a cap at whatever the card's feed list happens to hold. Capping it
   * read "keep 3 / 1 kept" on a card whose list was short at that instant
   * (bench 2026-11-06): the window is the same number the field beside it
   * shows, and the feed's own size is the `episodes` badge next to it.
   */
  retainedCount(podcastId: number | string): number {
    return this.keepForId(podcastId);
  }

  /**
   * How far back the kept window reaches: the pubDate of its OLDEST episode.
   * Taken from the window rather than from what is listed, so revealing the
   * older feed does not relabel it — a feed without dates has no answer, and
   * the row simply omits the span.
   */
  retainedSince(podcastId: number | string): string | null {
    const all = this.recentEpisodesMap()[String(podcastId)] || [];
    const kept = all.slice(0, this.keepForId(podcastId));
    for (let i = kept.length - 1; i >= 0; i--) {
      const stamp = kept[i]?.pubDate;
      if (stamp) return stamp;
    }
    return null;
  }

  /**
   * How much disk the kept window occupies: the sum of the shell's own row
   * sizes for those episodes (bytes actually downloaded), so a card names what
   * the cache really holds rather than the feed's advertised sizes.
   */
  retainedBytes(podcast: Podcast): number {
    const all = this.recentEpisodesMap()[String(podcast.id)] || [];
    const kept = all.slice(0, this.keepFor(podcast));
    let bytes = 0;
    for (const episode of kept) {
      bytes += this.aiFor(podcast, episode)?.bytes ?? 0;
    }
    return bytes;
  }

  /** `12.4 MB` for the kept window, or null while nothing has landed yet. */
  retainedSize(podcast: Podcast): string | null {
    const bytes = this.retainedBytes(podcast);
    return bytes > 0 ? formatBytes(bytes) : null;
  }

  /** How many episodes of this show the retained window hides. */
  olderEpisodeCount(podcastId: number | string): number {
    const all = this.recentEpisodesMap()[podcastId] || [];
    return Math.max(0, all.length - this.keepForId(podcastId));
  }

  showsOlder(podcastId: number | string): boolean {
    return !!this.showOlder()[String(podcastId)];
  }

  toggleOlderEpisodes(podcastId: number | string): void {
    const key = String(podcastId);
    this.showOlder.update((current) => ({ ...current, [key]: !current[key] }));
  }

  episodesForPodcast(podcastId: number): Episode[] {
    if (!this.isExpanded(podcastId)) {
      return [];
    }
    return this.listedEpisodes(podcastId);
  }

  selectedForEpisode(episode: Episode, podcastId: number): boolean {
    return this.selectedEpisodeKey() === `${podcastId}:${this.episodeKey(episode)}`;
  }

  episodeTrackBy(episode: Episode): string {
    return this.episodeKey(episode);
  }

  latestEpisodeForPodcast(podcastId: number): Episode | null {
    const episodes = this.recentEpisodesMap()[podcastId] || [];
    return episodes.length ? episodes[0] : null;
  }

  podcastTagline(podcast: Podcast): string {
    return podcast.itunesAuthor || podcast.itunesOwnerName || podcast.language || 'Podcast';
  }

  podcastSummary(podcast: Podcast): string {
    if (!podcast.description) {
      return 'No description available.';
    }
    return podcast.description.length > 200
      ? `${podcast.description.slice(0, 200).trim()}...`
      : podcast.description;
  }

  categoryLabel(podcast: Podcast): string {
    return podcast.category1 || podcast.category2 || 'General';
  }


  downloadEpisode(episode: Episode) {
    const url = this.getMediaUrl(episode);
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => document.body.removeChild(a), 100);
  }
}

