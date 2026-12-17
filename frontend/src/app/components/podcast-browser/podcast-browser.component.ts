import {
  Component,
  OnInit,
  ChangeDetectionStrategy,
  signal,
  computed,
  effect,
  inject,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { FormsModule } from '@angular/forms';
import { Podcast, PodcastCategory } from '../../models/podcast.model';
import { PodcastService, episodeIsVideo, episodeMediaUrl } from '../../services/podcast.service';
import { UiStateService } from '../../services/ui-state.service';
import { LocaleService } from '../../services/locale.service';
import { PodcastCacheService } from '../../services/podcast-cache.service';
import { filterPodcastsForBrowse } from '../../services/podcast-browse-filters';
import { PodcastPlayerService, NowPlayingEpisode } from '../../services/podcast-player.service';
import { PodcastNowPlayingComponent } from '../../services/podcast-now-playing.component';
import { NativeMediaService } from '../../services/native-media.service';
import {
  Episode,
  PodcastSubscribedListComponent,
} from '../podcast-subscribed-list/podcast-subscribed-list.component';

export type { Episode };
@Component({
  selector: 'app-podcast-browser',
  standalone: true,
  imports: [CommonModule, FormsModule, PodcastNowPlayingComponent, PodcastSubscribedListComponent, ProxiedArtworkDirective],
  templateUrl: './podcast-browser.component.html',
  styleUrls: ['./podcast-browser.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PodcastBrowserComponent implements OnInit {
  private podcastService = inject(PodcastService);
  uiState = inject(UiStateService);
  locale = inject(LocaleService);
  readonly podcastCache = inject(PodcastCacheService);
  readonly player = inject(PodcastPlayerService);
  /**
   * No shell behind this page: the catalogue is a Podcast Index snapshot that
   * SHIPS INSIDE the app, so a browser tab has none to browse. The shell-wide
   * banner says that once; the empty state says which source it is missing.
   */
  protected readonly shellless = !inject(NativeMediaService).available;
  playingPodcastId = signal<number | null>(null);
  private languagesRequested = false;
  private readonly loadLanguagesWhenFiltersOpen = effect(() => {
    if (this.uiState.showFiltersPanel() && !this.languagesRequested) {
      this.languagesRequested = true;
      this.loadLanguages();
    }
  });
  private readonly SUBSCRIPTIONS_KEY = 'podcast_subscriptions';
  // Track user podcast subscriptions (local only)
  userSubscriptions = signal<Set<number>>(new Set());

  // Toast notification
  toast = signal<{ message: string; type: 'success' | 'error' } | null>(null);

  // Skeleton placeholder count for loading state
  skeletons = Array.from({ length: 12 }, (_, i) => i);


  // Signals for state management
  podcasts = signal<Podcast[]>([]);
  loading = signal(false);
  error = signal<string | null>(null);
  categories = signal<PodcastCategory[]>([]);
  languages = signal<Array<[string, number]>>([]);
  selectedCategory = signal<string>('');
  selectedLanguage = signal<string>('');
  /** Media type filter: '' | audio | video | music. */
  selectedMedium = signal<'' | 'audio' | 'video' | 'music'>('');
  /** Content-rating filter: '' | clean | explicit. */
  selectedExplicit = signal<'' | 'clean' | 'explicit'>('');
  /** Minimum recommendation count (0 = any). */
  minPopularity = signal<number>(0);
  /** Page view: the user's subscriptions (where every visit starts) or the
   *  discovery catalog. Mirrors the radio page's ★ My Lineup / browse
   *  pattern; the browse choice is per-session, never restored. */
  pageView = signal<'mine' | 'browse'>('mine');
  searchQuery = signal<string>('');
  viewMode = signal<'top' | 'recent' | 'search' | 'category' | 'language'>('top');
  /**
   * Monotonic token for list loads. A slower earlier request (e.g. the initial
   * top-podcasts load) that resolves AFTER a newer one (e.g. a search) must
   * not overwrite the newer result — previously it could leave the page with
   * neither grid nor empty state.
   */
  private loadSeq = 0;
  currentPage = signal(0);
  totalPages = signal(0);
  pageSize = 12; // Keep the initial list lighter to avoid long cold loads on the public podcast backend


  availableTags = computed(() => {
    return this.categories()
      .map(category => category.name.trim())
      .filter(Boolean)
      .sort();
  });
  // Show Subscribed only filter
  showSubscribedOnly = signal<boolean>(false);
  /** True when a Type / rating / popularity filter is active. */
  readonly hasBrowseFilters = computed<boolean>(() =>
    this.selectedMedium() !== ''
    || this.selectedExplicit() !== ''
    || this.minPopularity() > 0,
  );

  // Filtered podcasts computed signal
  filteredPodcasts = computed(() => {
    let list = this.podcasts();

    const selectedCategory = this.selectedCategory()?.trim().toLowerCase() ?? '';
    const selectedLanguage = this.selectedLanguage()?.trim().toLowerCase() ?? '';
    const query = this.searchQuery().trim().toLowerCase();

    if (selectedCategory) {
      list = list.filter((podcast) => {
        const categories = this.getPodcastCategories(podcast).map((category) => category.trim().toLowerCase());
        return categories.includes(selectedCategory);
      });
    }

    if (selectedLanguage) {
      list = list.filter((podcast) => {
        const lang = (podcast.language ?? '').trim().toLowerCase();
        return lang === selectedLanguage;
      });
    }

    // In 'search' viewMode the server already filtered by this exact query;
    // re-applying it locally blanks the grid when a superseded generic load
    // resolves after the search response (podcasts() then holds the
    // un-searched list, none of which text-matches the query).
    if (query && this.viewMode() !== 'search') {
      list = list.filter((podcast) => {
        const haystack = [
          this.getPodcastTitle(podcast),
          podcast.description ?? '',
          podcast.itunesAuthor ?? '',
          podcast.language ?? '',
          ...this.getPodcastCategories(podcast),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(query);
      });
    }

    // Server/catalog-side filters already trimmed the page; re-applying them
    // keeps the grid honest when a superseded response lands or the public
    // API fallback returns a page the local filters would reject.
    list = filterPodcastsForBrowse(list, {
      medium: this.selectedMedium(),
      explicit: this.selectedExplicit(),
      minPopularity: this.minPopularity(),
    });

    if (this.showSubscribedOnly()) {
      const subs = this.userSubscriptions();
      list = list.filter((p) => subs.has(p.id));
    }

    return list;
  });

  onShowSubscribedOnlyChange(event: Event) {
    const target = event.target as HTMLInputElement;
    this.showSubscribedOnly.set(target.checked);
  }

  toggleSubscribedOnly() {
    this.showSubscribedOnly.update(v => !v);
  }

  /** Switch page view (subscriptions / browse). On first entry the
   *  discovery catalog loads lazily. */
  setPageView(view: 'mine' | 'browse'): void {
    this.pageView.set(view);
    if (view === 'browse') {
      this.loadCatalogIfBrowse();
    }
  }

  clearSearch() {
    this.searchQuery.set('');
    this.loadTopPodcasts();
  }

  onImgError(event: Event, podcast: Podcast) {
    const img = event.target as HTMLImageElement;
    if (img) img.style.display = 'none';
  }

  showToast(message: string, type: 'success' | 'error' = 'success') {
    this.toast.set({ message, type });
    setTimeout(() => this.toast.set(null), 3500);
  }

  podcastGradient(id: number): string {
    const gradients = [
      'linear-gradient(135deg,#6366f1,#8b5cf6)',
      'linear-gradient(135deg,#ec4899,#8b5cf6)',
      'linear-gradient(135deg,#14b8a6,#6366f1)',
      'linear-gradient(135deg,#f59e0b,#ef4444)',
      'linear-gradient(135deg,#10b981,#3b82f6)',
      'linear-gradient(135deg,#f97316,#ec4899)',
      'linear-gradient(135deg,#06b6d4,#6366f1)',
      'linear-gradient(135deg,#84cc16,#14b8a6)',
    ];
    return gradients[Math.abs(id) % gradients.length];
  }
  tagColor(idx: number): string {
    const palette = [
      '#007bff', '#28a745', '#ffc107', '#dc3545', '#17a2b8', '#6f42c1', '#fd7e14', '#20c997', '#e83e8c', '#343a40',
      '#6610f2', '#6c757d', '#ff5722', '#009688', '#795548', '#8bc34a', '#f44336', '#00bcd4', '#ff9800', '#9c27b0'
    ];
    return palette[idx % palette.length];
  }

  ngOnInit() {
    // Load user subscriptions first (drives the ✓ badges in the browse grid).
    // The discovery catalog loads lazily — the subscriptions-first default
    // view never requests it (mirrors the feed page's lazy catalog).
    this.podcastService.getMyPodcastSubscriptions().subscribe({
      next: (subs) => {
        const idSet = new Set<number>(subs.map(s => s.id));
        this.userSubscriptions.set(idSet);
        this.loadCatalogIfBrowse();
      },
      error: () => {
        this.userSubscriptions.set(new Set());
        this.loadCatalogIfBrowse();
      }
    });
  }

  /** Load the discovery catalog (categories + grid) only when the browse
   *  view is visible and nothing is already in flight. */
  private loadCatalogIfBrowse(): void {
    if (this.pageView() !== 'browse' || this.loading()) {
      return;
    }
    this.loadCategories();
    if (this.podcasts().length === 0) {
      this.loadTopPodcasts();
    }
  }


  // Add signals for selected podcast and episodes
  selectedPodcast = signal<Podcast | null>(null);
  selectedEpisodes = signal<Episode[]>([]);

  /**
   * Select a podcast and fetch its details/episodes
   */
  onSelectPodcast(podcast: Podcast) {
    this.loading.set(true);
    this.podcastService.getPodcastById(podcast.id).subscribe({
      next: (response: any) => {
        // Handle both Podcast object and { podcast, episodes }
        let details: Podcast;
        let episodes: Episode[] = [];
        if (response.podcast) {
          details = response.podcast;
          episodes = response.episodes || [];
        } else {
          details = response;
        }
        this.selectedPodcast.set(details);
        this.selectedEpisodes.set(episodes);
        this.loading.set(false);
        // The bundled catalog carries no episode rows, so fetch (and parse)
        // the feed once the panel opens. This is also what tells the player
        // whether an episode is audio or video.
        const feedUrl = (details?.url || '').trim();
        if (episodes.length === 0 && feedUrl) {
          const podcastId = details.id;
          this.podcastService.getPodcastEpisodes(feedUrl).subscribe({
            next: (feedEpisodes) => {
              if (this.selectedPodcast()?.id === podcastId) {
                this.selectedEpisodes.set(feedEpisodes);
              }
            },
            error: () => undefined,
          });
        }
      },
      error: () => {
        this.selectedPodcast.set(null);
        this.selectedEpisodes.set([]);
        this.loading.set(false);
        this.error.set('Failed to load podcast details');
      }
    });
  }

  /**
   * Play the latest episode of a podcast in-app (no new tab): episodes are
   * parsed client-side from the feed; audio plays cache-first through the
   * in-app player.
   */
  playLatestEpisode(podcast: Podcast, event: Event): void {
    event.stopPropagation();
    if (this.playingPodcastId() === podcast.id) {
      return;
    }
    const feedUrl = (podcast.url || '').trim();
    if (!feedUrl) {
      this.showToast('This podcast has no feed URL.', 'error');
      return;
    }
    this.playingPodcastId.set(podcast.id);
    this.podcastService.getPodcastEpisodes(feedUrl).subscribe({
      next: (episodes) => {
        const latest = episodes[0];
        const mediaUrl = latest ? episodeMediaUrl(latest) : '';
        this.playingPodcastId.set(null);
        if (!latest || !mediaUrl) {
          this.showToast('No playable episode found for this podcast.', 'error');
          return;
        }
        const np: NowPlayingEpisode = {
          id: this.episodeKey(podcast.id, latest),
          title: latest.title || 'Latest episode',
          podcastTitle: this.getPodcastTitle(podcast),
          networkUrl: mediaUrl,
          mediaType: episodeIsVideo(latest) ? 'video' : 'audio',
          posterUrl: podcast.logoUrl || podcast.imageUrl,
        };
        this.currentPlayingEpisodeId.set(np.id);
        void this.player.play(np);
      },
      error: () => {
        this.playingPodcastId.set(null);
        this.showToast('Failed to load the latest episode for this podcast.', 'error');
      }
    });
  }

  // ---- In-app episode playback + offline cache (platform capability) ----

  private episodeCaching = signal<Set<string>>(new Set());
  private episodeCachedMap = signal<Map<string, boolean>>(new Map());
  private currentPlayingEpisodeId = signal<string | null>(null);

  /** Stable per-episode cache key (podcast id + episode link). */
  private episodeKey(podcastId: number, ep: Episode): string {
    return `p${podcastId}:${ep.link || ep.videoUrl || ep.audioUrl || ep.title}`;
  }

  closeEpisodes() {
    this.selectedPodcast.set(null);
    this.selectedEpisodes.set([]);
  }

  isEpisodePlaying(podcastId: number, ep: Episode): boolean {
    return this.currentPlayingEpisodeId() === this.episodeKey(podcastId, ep);
  }

  isEpisodeCached(podcastId: number, ep: Episode): boolean {
    return this.episodeCachedMap().get(this.episodeKey(podcastId, ep)) === true;
  }

  isEpisodeCaching(podcastId: number, ep: Episode): boolean {
    return this.episodeCaching().has(this.episodeKey(podcastId, ep));
  }

  cacheProgressPercentFor(podcastId: number, ep: Episode): number | null {
    const prog = this.podcastCache.cacheProgress();
    if (!prog) { return null; }
    return prog.id === this.episodeKey(podcastId, ep) ? prog.percent : null;
  }

  async playEpisodeInApp(ep: Episode, event: Event): Promise<void> {
    event.stopPropagation();
    const sp = this.selectedPodcast();
    if (!sp) { return; }
    const key = this.episodeKey(sp.id, ep);
    const mediaUrl = episodeMediaUrl(ep);
    if (!mediaUrl) {
      this.showToast('Episode has no playable media.', 'error');
      return;
    }

    if (this.currentPlayingEpisodeId() === key) {
      this.player.toggle();
      return;
    }

    const np: NowPlayingEpisode = {
      id: key,
      title: ep.title || 'Episode',
      podcastTitle: this.getPodcastTitle(sp),
      networkUrl: mediaUrl,
      mediaType: episodeIsVideo(ep) ? 'video' : 'audio',
      posterUrl: sp.logoUrl || sp.imageUrl,
    };
    this.currentPlayingEpisodeId.set(key);
    await this.player.play(np);

    // Opportunistic cache lookup so the offline badge stays accurate
    this.podcastCache.isCached(key).then((c) => {
      const map = new Map(this.episodeCachedMap());
      map.set(key, c);
      this.episodeCachedMap.set(map);
    }).catch(() => undefined);
  }

  async cacheEpisodeForOffline(ep: Episode, event: Event): Promise<void> {
    event.stopPropagation();
    const sp = this.selectedPodcast();
    if (!sp) { return; }
    const key = this.episodeKey(sp.id, ep);
    const mediaUrl = episodeMediaUrl(ep);
    if (!mediaUrl) {
      this.showToast('Episode has no playable media.', 'error');
      return;
    }

    const set = new Set(this.episodeCaching());
    set.add(key);
    this.episodeCaching.set(set);

    try {
      await this.podcastCache.cacheEpisode({
        id: key,
        podcastTitle: this.getPodcastTitle(sp),
        episodeTitle: ep.title || 'Episode',
        enclosureUrl: mediaUrl,
      });
      const map = new Map(this.episodeCachedMap());
      map.set(key, true);
      this.episodeCachedMap.set(map);
      this.showToast('Saved for offline listening');
    } catch (err) {
      console.error('offline caching failed', err);
      this.showToast('Could not save episode offline.', 'error');
    } finally {
      const s2 = new Set(this.episodeCaching());
      s2.delete(key);
      this.episodeCaching.set(s2);
    }
  }

  formatPubDate(pubDate?: string): string {
    if (!pubDate) { return ''; }
    const d = new Date(pubDate);
    return isNaN(d.getTime()) ? pubDate : d.toLocaleDateString();
  }

  /**
   * Generate and download an M3U playlist for the selected podcast's episodes
   */
  downloadPlaylist(podcast: any) {
    if (!podcast) return;
    // If episodes are already present, download immediately
    if (podcast.episodes && podcast.episodes.length) {
      this._downloadM3U(podcast.title, podcast.episodes);
      return;
    }
    // Otherwise, fetch episodes for this podcast
    this.podcastService.getPodcastById(podcast.id).subscribe({
      next: (response: any) => {
        let episodes = [];
        if (response.episodes) {
          episodes = response.episodes;
        }
        if (episodes.length) {
          this._downloadM3U(podcast.title, episodes);
        } else {
          this.error.set('No episodes found for this podcast.');
        }
      },
      error: () => {
        this.error.set('Failed to fetch podcast episodes.');
      }
    });
  }

  private _downloadM3U(title: string, episodes: any[]) {
    let m3u = '#EXTM3U\n';
    for (const ep of episodes) {
      m3u += `#EXTINF:-1,${ep.title || ''}\n${ep.link}\n`;
    }
    const blob = new Blob([m3u], { type: 'audio/x-mpegurl' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title || 'podcast'}.m3u`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  }
  /**
   * Save podcast subscriptions to localStorage
   */
  saveSubscriptions() {
    // No-op: localStorage persistence removed for browser mode
  }

  /**
   * Subscribe to a podcast
   * - In Media Manager: stores in SQLite and downloads 5 recent episodes
   * - In browser: stores in localStorage only
   */
  subscribeToPodcast(podcast: Podcast, event: Event) {
    event.stopPropagation();
      const subscription = {
        id: podcast.id,
        feedUrl: podcast.url,
        title: podcast.title,
        author: podcast.itunesAuthor,
        image: podcast.imageUrl,
        description: podcast.description,
      };
      this.podcastService.subscribeToPodcast(subscription).subscribe({
        next: () => {
          const subs = new Set(this.userSubscriptions());
          subs.add(podcast.id);
          this.userSubscriptions.set(subs);
          this.showToast(`Subscribed to ${this.getPodcastTitle(podcast)}`);
        },
        error: (err) => {
          const isAlreadySubscribed = err?.status === 409
            || err?.error?.status === 'already_subscribed'
            || String(err?.error?.message || '').toLowerCase().includes('already subscribed');

          if (isAlreadySubscribed) {
            const subs = new Set(this.userSubscriptions());
            subs.add(podcast.id);
            this.userSubscriptions.set(subs);
            this.showToast('Already subscribed', 'success');
            return;
          }

          this.showToast('Failed to subscribe to podcast.', 'error');
          console.error(err);
        }
      });
  }

  /**
   * Unsubscribe from a podcast (local only)
   */
  unsubscribeFromPodcast(podcast: Podcast, event: Event) {
    event.stopPropagation();
      const subscription = {
        feedUrl: podcast.url,
      };
      this.podcastService.unsubscribeFromPodcast(subscription).subscribe({
        next: () => {
          const subs = new Set(this.userSubscriptions());
          subs.delete(podcast.id);
          this.userSubscriptions.set(subs);
          this.showToast(`Unsubscribed from ${podcast.title}`, 'error');
        },
        error: (err) => {
          this.showToast('Failed to unsubscribe from podcast.', 'error');
          console.error(err);
        }
      });
  }

  /**
   * Check if user is subscribed to a podcast
   */
  isSubscribed(podcastId: number): boolean {
    return this.userSubscriptions().has(podcastId);
  }

  /**
   * Load one browse page with every active filter applied before pagination.
   * The bundled catalog filters its full 6.8k rows, so Type/rating/popularity
   * match shows on later pages (the public-API fallback trims one page).
   */
  private loadBrowse(
    page: number,
    mode: 'top' | 'recent' | 'search' | 'category' | 'language',
  ): void {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.viewMode.set(mode);
    if (page === 0) {
      this.currentPage.set(0);
    }
    this.podcastService.browse({
      page,
      size: this.pageSize,
      sortBy: mode === 'recent' ? 'newestItemPubdate' : 'popularityScore',
      sortDir: 'desc',
      query: mode === 'search' ? this.searchQuery().trim() : '',
      category: this.selectedCategory(),
      language: this.selectedLanguage(),
      medium: this.selectedMedium(),
      explicit: this.selectedExplicit(),
      minPopularity: this.minPopularity(),
    }).subscribe({
      next: (response) => {
        if (seq !== this.loadSeq) return; // superseded by a newer load
        this.setPodcasts(response.content || []);
        this.totalPages.set(response.totalPages || 1);
        this.currentPage.set(response.currentPage ?? page);
        this.loading.set(false);
      },
      error: () => {
        if (seq !== this.loadSeq) return;
        this.error.set(
          mode === 'search' ? 'Search failed'
            : mode === 'category' ? 'Failed to load podcasts by category'
            : mode === 'language' ? 'Failed to load podcasts by language'
            : mode === 'recent' ? 'Failed to load recent podcasts'
            : 'Failed to load top podcasts',
        );
        this.loading.set(false);
      },
    });
  }

  onMediumChange(event: Event) {
    const value = (event.target as HTMLSelectElement).value;
    this.selectedMedium.set(
      value === 'audio' || value === 'video' || value === 'music' ? value : '',
    );
    this.loadBrowse(0, this.viewMode());
  }

  onExplicitChange(event: Event) {
    const value = (event.target as HTMLSelectElement).value;
    this.selectedExplicit.set(value === 'clean' || value === 'explicit' ? value : '');
    this.loadBrowse(0, this.viewMode());
  }

  onPopularityChange(event: Event) {
    const value = Number((event.target as HTMLSelectElement).value);
    this.minPopularity.set(Number.isFinite(value) && value > 0 ? value : 0);
    this.loadBrowse(0, this.viewMode());
  }

  clearBrowseFilters() {
    this.selectedMedium.set('');
    this.selectedExplicit.set('');
    this.minPopularity.set(0);
    this.loadBrowse(0, this.viewMode());
  }

  /**
   * Load top podcasts
   */
  loadTopPodcasts() {
    this.searchQuery.set('');
    this.loadBrowse(0, 'top');
  }

  /**
   * Load recently updated podcasts
   */
  loadRecentPodcasts() {
    this.searchQuery.set('');
    this.loadBrowse(0, 'recent');
  }

  /**
   * Search for podcasts
   */
  onSearch(query: string) {
    if (!query || query.trim().length === 0) {
      this.searchQuery.set('');
      this.loadBrowse(0, 'top');
      return;
    }

    this.searchQuery.set(query);
    this.loadBrowse(0, 'search');
  }

  applySearch() {
    this.onSearch(this.searchQuery());
    this.uiState.closeFiltersPanel();
  }

  /**
   * Load podcasts by category
   */
  onCategoryChange(category: string) {
    this.selectedCategory.set(category);
    this.loadBrowse(0, category ? 'category' : 'top');
  }

  /**
   * Load podcasts by language
   */
  onLanguageChange(language: string) {
    this.selectedLanguage.set(language);
    this.loadBrowse(0, language ? 'language' : 'top');
  }

  /**
   * Load all categories
   */
  loadCategories() {
    this.podcastService.getCategories().subscribe({
      next: (response) => {
        this.categories.set(response.categories || []);
      },
      error: (err) => {
        console.error('Failed to load categories:', err);
      },
    });
  }

  /**
   * Load language statistics
   */
  loadLanguages() {
    this.podcastService.getLanguageStats().subscribe({
      next: (response) => {
        // Sort by count descending
        const sorted = (response.languages || []).sort((a, b) => b[1] - a[1]);
        this.languages.set(sorted);
        this.applyLocaleDefaultLanguage(sorted);
      },
      error: (err) => {
        console.error('Failed to load languages:', err);
      },
    });
  }

  applyLocaleDefaultLanguage(languages: Array<[string, number]>) {
    if (this.selectedLanguage()) {
      return;
    }
    const localeCode = this.locale.languageCode();
    if (!localeCode) {
      return;
    }
    const match = languages.find(([lang]) => lang.toLowerCase() === localeCode.toLowerCase());
    if (!match) {
      return;
    }
    this.onLanguageChange(match[0]);
  }

  /**
   * Get categories for a specific podcast
   */
  getPodcastCategories(podcast: Podcast): string[] {
    return [
      podcast.category1,
      podcast.category2,
      podcast.category3,
      podcast.category4,
      podcast.category5,
      podcast.category6,
      podcast.category7,
      podcast.category8,
      podcast.category9,
      podcast.category10,
    ].filter((c): c is string => typeof c === 'string' && c.trim() !== '');
  }

  getPodcastTitle(podcast: Podcast | null | undefined): string {
    const title = typeof podcast?.title === 'string' ? podcast.title.trim() : '';
    if (title) return title;
    const feedTitle = typeof (podcast as any)?.feedTitle === 'string' ? (podcast as any).feedTitle.trim() : '';
    if (feedTitle) return feedTitle;
    return 'Podcast';
  }

  getPodcastInitial(podcast: Podcast | null | undefined): string {
    const title = this.getPodcastTitle(podcast);
    return title.charAt(0).toUpperCase();
  }

  /**
   * Format episode count for display
   */
  formatEpisodeCount(count?: number | null): string {
    const safeCount = Number(count ?? 0);
    if (!Number.isFinite(safeCount) || safeCount <= 0) {
      return '0';
    }
    if (safeCount >= 1000) {
      return (safeCount / 1000).toFixed(1) + 'k';
    }
    return safeCount.toString();
  }

  /**
   * Handle search input change event
   */
  onSearchInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    this.searchQuery.set(target.value);
  }

  /**
   * Handle language select change event
   */
  onLanguageSelectChange(event: Event): void {
    const target = event.target as HTMLSelectElement;
    this.onLanguageChange(target.value);
  }

  /**
   * Paginate to next page
   */
  nextPage() {
    const nextPageNum = this.currentPage() + 1;
    if (nextPageNum >= this.totalPages()) {
      return;
    }
    this.loadBrowse(nextPageNum, this.viewMode());
  }

  /**
   * Paginate to previous page
   */
  previousPage() {
    const prevPageNum = this.currentPage() - 1;
    if (prevPageNum < 0) {
      return;
    }
    this.loadBrowse(prevPageNum, this.viewMode());
  }

  private normalizePodcast(podcast: any): Podcast | null {
    if (!podcast) return null;

    if (Array.isArray(podcast)) {
      const [id, url, title, language, episodeCount, popularityScore, link, imageUrl, description] = podcast;
      return {
        id: Number(id ?? 0),
        url: typeof url === 'string' ? url : '',
        title: typeof title === 'string' && title.trim() ? title : 'Podcast',
        link: typeof link === 'string' ? link : '',
        imageUrl: typeof imageUrl === 'string' ? imageUrl : undefined,
        description: typeof description === 'string' ? description : undefined,
        language: typeof language === 'string' ? language : undefined,
        episodeCount: Number(episodeCount ?? 0),
        popularityScore: Number(popularityScore ?? 0),
      } as Podcast;
    }

    const title = typeof podcast.title === 'string' ? podcast.title.trim() : '';
    if (!title && typeof podcast.feedTitle === 'string') {
      podcast.title = podcast.feedTitle.trim();
    }
    if (!title && typeof podcast.name === 'string') {
      podcast.title = podcast.name.trim();
    }

    return {
      ...podcast,
      title: title || podcast.feedTitle || podcast.name || 'Podcast',
    } as Podcast;
  }

  setPodcasts(podcasts: Podcast[] | any[]) {
    const normalized = (podcasts || [])
      .map((podcast) => this.normalizePodcast(podcast))
      .filter((podcast): podcast is Podcast => !!podcast);
    this.podcasts.set(normalized);
  }
}
