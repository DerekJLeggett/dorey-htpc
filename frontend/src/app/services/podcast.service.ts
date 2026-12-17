import { Episode } from '../components/podcast-subscribed-list/podcast-subscribed-list.component';
import { Injectable, inject } from '@angular/core';
import { Observable, from, map, of, shareReplay, switchMap, throwError } from 'rxjs';
import {
  Podcast,
  PodcastCategory,
  PodcastResponse,
  CategoriesResponse,
  CategoryStatsResponse,
  LanguageStatsResponse,
} from '../models/podcast.model';
import { FeedMetadata } from '../models/feed-metadata.model';
import { LocalPodcastSubscriptionService } from './local-podcast-subscription.service';
import { NativeBridgeService } from './native-bridge.service';
import { NativeMediaService } from './native-media.service';
import {
  PodcastBrowseFilters,
  filterPodcastsForBrowse,
} from './podcast-browse-filters';

/** Page + filters for the browse grid. Filters apply before pagination. */
export interface PodcastBrowseOptions extends PodcastBrowseFilters {
  page?: number;
  size?: number;
  sortBy?: string;
  sortDir?: string;
}

/** The shell's bundled Podcast Index snapshot, adapted to the page's shapes. */
interface LocalPodcastCatalog {
  podcasts: Podcast[];
  categories: PodcastCategory[];
}

@Injectable({
  providedIn: 'root',
})
export class PodcastService {
  private localSubs = inject(LocalPodcastSubscriptionService);
  private bridge = inject(NativeBridgeService);
  private nativeMedia = inject(NativeMediaService);

  /**
   * Discovery catalog. The desktop shell ships Podcast Index's recommended
   * shows (`rss_catalog_feeds`, ~6.8k rows); browsing, search, categories,
   * languages and paging then run locally with no network. A plain browser
   * falls back to the public API, which serves the full 4.7M-row index.
   */
  private catalog$: Observable<LocalPodcastCatalog | null> | null = null;

  private catalog(): Observable<LocalPodcastCatalog | null> {
    this.catalog$ ??= from(
      Promise.all([
        this.nativeMedia.rssCatalogFeeds('podcast'),
        this.nativeMedia.rssCatalogCategories('podcast'),
      ]),
    ).pipe(
      map(([rows, categories]) => {
        if (!rows) return null;
        const names = new Map((categories ?? []).map((c) => [c.id, c.name]));
        const podcasts = rows
          .filter((row) => row.kind === 'podcast')
          .map((row) => toPodcast(row, names));
        // A shell built before the podcast snapshot (or one whose override is
        // broken) reports the curated feeds but no shows — page the API then
        // instead of rendering an empty catalog.
        if (podcasts.length === 0) return null;
        const used = new Set(
          rows
            .filter((row) => row.kind === 'podcast')
            .map((row) => row.categoryId)
            .filter((id): id is number => id != null),
        );
        const localCategories = (categories ?? [])
          .filter((c) => used.has(c.id))
          .map((c) => ({ id: c.id, name: c.name }));
        return { podcasts, categories: localCategories };
      }),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    return this.catalog$;
  }

  /**
   * Resolve from the bundled snapshot. `empty` stands in when the shell has no
   * catalog (a plain browser tab) — there is no central API to fall back to.
   */
  private withCatalog<T>(
    pick: (catalog: LocalPodcastCatalog) => T,
    empty: T,
  ): Observable<T> {
    return this.catalog().pipe(
      switchMap((catalog) => of(catalog ? pick(catalog) : empty)),
    );
  }

  /**
   * Get all podcasts with pagination and sorting
   */
  getAllPodcasts(
    page: number = 0,
    size: number = 50,
    sortBy: string = 'popularityScore',
    sortDir: string = 'desc'
  ): Observable<PodcastResponse> {
    return this.withCatalog(
      (catalog) => pageOf(sortPodcasts(catalog.podcasts, sortBy, sortDir), page, size),
      emptyPodcastPage(size),
    );
  }

  /**
   * One browse-grid page with every filter applied before pagination.
   *
   * The bundled catalog filters locally, so Type / rating / popularity
   * match shows on later pages too. Without the shell (a plain browser tab)
   * the grid is empty — the central API is retired.
   */
  browse(options: PodcastBrowseOptions = {}): Observable<PodcastResponse> {
    const page = Math.max(0, Math.floor(options.page ?? 0));
    const size = Math.max(1, Math.floor(options.size ?? 50));
    const sortBy = options.sortBy ?? 'popularityScore';
    const sortDir = options.sortDir ?? 'desc';
    return this.withCatalog(
      (catalog) => pageOf(
        sortPodcasts(filterPodcastsForBrowse(catalog.podcasts, options), sortBy, sortDir),
        page,
        size,
      ),
      emptyPodcastPage(size),
    );
  }

    /**
     * Episodes for a podcast, parsed client-side from the feed XML
     * (DOMParser; no server proxy). In the desktop shell the fetch goes
     * through the Rust http plugin so podcast hosts that skip CORS headers
     * still resolve.
     */
    getPodcastEpisodes(feedUrl: string): Observable<Episode[]> {
      return new Observable<Episode[]>((observer) => {
        void (async () => {
          try {
            const xmlText = await this.fetchFeedXml(feedUrl);
            observer.next(parsePodcastEpisodes(xmlText));
            observer.complete();
          } catch (err) {
            observer.error(err);
          }
        })();
      });
    }

    /**
     * Subscribe locally (IndexedDB). Kept async-promise-shaped for callers;
     * wraps in an Observable to preserve the old call signature.
     */
    subscribeToPodcast(subscription: {
      id: number; feedUrl: string; title: string; author?: string; image?: string; description?: string;
    }): Observable<any> {
      return new Observable<any>((observer) => {
        this.localSubs.subscribe(subscription).then(
          () => { observer.next({ ok: true }); observer.complete(); },
          (err) => observer.error(err),
        );
      });
    }

    /**
     * Unsubscribe locally (IndexedDB).
     */
    unsubscribeFromPodcast(subscription: { feedUrl: string }): Observable<any> {
      return new Observable<any>((observer) => {
        this.localSubs.unsubscribe(subscription.feedUrl).then(
          () => { observer.next({ ok: true }); observer.complete(); },
          (err) => observer.error(err),
        );
      });
    }

    /**
     * Local subscriptions mapped into the Podcast shape the UI consumes.
     */
    getMyPodcastSubscriptions(): Observable<Podcast[]> {
      return new Observable<Podcast[]>((observer) => {
        const emit = () => {
          observer.next(this.localSubs.subscriptions().map((s) => ({
            id: s.id,
            url: s.feedUrl,
            link: '',
            title: s.title,
            description: s.description,
            imageUrl: s.image,
            logoUrl: s.image,
            itunesAuthor: s.author,
            episodeCount: 0,
            popularityScore: 0,
          } as unknown as Podcast)));
        };
        if (this.localSubs.loaded()) { emit(); observer.complete(); return; }
        // Wait for the initial load, then emit once.
        const t = setInterval(() => {
          if (this.localSubs.loaded()) {
            clearInterval(t);
            emit();
            observer.complete();
          }
        }, 100);
        setTimeout(() => { clearInterval(t); if (!observer.closed) { emit(); observer.complete(); } }, 5000);
      });
    }
  /**
   * Get top podcasts by popularity
   */
  getTopPodcasts(limit: number = 100, page: number = 0): Observable<PodcastResponse> {
    return this.withCatalog(
      (catalog) => pageOf(
        sortPodcasts(catalog.podcasts, 'popularityScore', 'desc'),
        page,
        limit,
      ),
      emptyPodcastPage(limit),
    );
  }

  /**
   * Get recently updated podcasts
   */
  getRecentPodcasts(page: number = 0, size: number = 50): Observable<PodcastResponse> {
    return this.withCatalog(
      (catalog) => pageOf(
        sortPodcasts(catalog.podcasts, 'newestItemPubdate', 'desc'),
        page,
        size,
      ),
      emptyPodcastPage(size),
    );
  }

  /**
   * Search podcasts by title or description
   */
  searchPodcasts(query: string, page: number = 0, size: number = 50): Observable<PodcastResponse> {
    const needle = (query ?? '').trim().toLowerCase();
    return this.withCatalog(
      (catalog) => pageOf(
        sortPodcasts(
          catalog.podcasts.filter((p) => podcastHaystack(p).includes(needle)),
          'popularityScore',
          'desc',
        ),
        page,
        size,
      ),
      emptyPodcastPage(size),
    );
  }

  /**
   * Get podcasts by category
   */
  getPodcastsByCategory(category: string, page: number = 0, size: number = 50): Observable<PodcastResponse> {
    const needle = (category ?? '').trim().toLowerCase();
    return this.withCatalog(
      (catalog) => pageOf(
        catalog.podcasts.filter((p) =>
          podcastCategories(p).some((name) => name.toLowerCase() === needle),
        ),
        page,
        size,
      ),
      emptyPodcastPage(size),
    );
  }

  /**
   * Get podcasts by language
   */
  getPodcastsByLanguage(language: string, page: number = 0, size: number = 50): Observable<PodcastResponse> {
    const needle = (language ?? '').trim().toLowerCase();
    return this.withCatalog(
      (catalog) => pageOf(
        catalog.podcasts.filter(
          (p) => (p.language ?? '').trim().toLowerCase() === needle,
        ),
        page,
        size,
      ),
      emptyPodcastPage(size),
    );
  }

  /**
   * Get popular podcasts with minimum score
   */
  getPopularPodcasts(minScore: number = 50, page: number = 0, size: number = 50): Observable<PodcastResponse> {
    return this.withCatalog(
      (catalog) => pageOf(
        sortPodcasts(
          catalog.podcasts.filter((p) => p.popularityScore >= minScore),
          'popularityScore',
          'desc',
        ),
        page,
        size,
      ),
      emptyPodcastPage(size),
    );
  }

  /**
   * Get single podcast by ID
   */
  getPodcastById(id: number): Observable<Podcast> {
    // The bundled snapshot is the only source now: an id it does not carry
    // (e.g. a subscription made against the retired API) cannot be resolved.
    return this.catalog().pipe(
      switchMap((catalog) => {
        const found = catalog?.podcasts.find((p) => p.id === id);
        return found
          ? of(found)
          : throwError(() => new Error(`Podcast ${id} is not in the catalog`));
      }),
    );
  }

  /**
   * Get all categories
   */
  getCategories(): Observable<CategoriesResponse> {
    return this.withCatalog(
      (catalog) => ({ count: catalog.categories.length, categories: catalog.categories }),
      { count: 0, categories: [] },
    );
  }

  /**
   * Get category statistics with podcast counts
   */
  getCategoryStats(): Observable<CategoryStatsResponse> {
    return this.withCatalog(
      (catalog) => {
        const counts = new Map<string, number>();
        for (const podcast of catalog.podcasts) {
          for (const name of podcastCategories(podcast)) {
            counts.set(name, (counts.get(name) ?? 0) + 1);
          }
        }
        const stats = catalog.categories.map(
          (c) => [c.id, c.name, counts.get(c.name) ?? 0] as [number, string, number],
        );
        stats.sort((a, b) => b[2] - a[2]);
        return { count: stats.length, stats };
      },
      { count: 0, stats: [] },
    );
  }

  /**
   * Get language statistics
   */
  getLanguageStats(): Observable<LanguageStatsResponse> {
    return this.withCatalog(
      (catalog) => {
        const counts = new Map<string, number>();
        for (const podcast of catalog.podcasts) {
          const language = (podcast.language ?? '').trim();
          if (!language) continue;
          counts.set(language, (counts.get(language) ?? 0) + 1);
        }
        const languages = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
        return { count: languages.length, languages };
      },
      { count: 0, languages: [] },
    );
  }

  /** Fetch the raw feed XML directly from the podcast host. */
  private async fetchFeedXml(feedUrl: string): Promise<string> {
    const resp = await this.bridge.fetch(feedUrl, {
      headers: { Accept: 'application/rss+xml, application/xml, text/xml, */*' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      throw new Error(`Feed fetch failed (HTTP ${resp.status})`);
    }
    return resp.text();
  }
}

/** Adapt one bundled catalog row to the Podcast shape the page consumes. */
function toPodcast(row: FeedMetadata, categoryNames: Map<number, string>): Podcast {
  const category = row.categoryId == null ? undefined : categoryNames.get(row.categoryId);
  const newest = row.lastFetched ? Date.parse(row.lastFetched) : NaN;
  return {
    id: row.id,
    url: row.feedUrl,
    link: row.siteUrl ?? '',
    title: row.feedTitle || row.feedUrl,
    description: row.feedDescription ?? undefined,
    imageUrl: row.logoUrl ?? undefined,
    logoUrl: row.logoUrl ?? undefined,
    language: row.feedLanguage ?? undefined,
    itunesAuthor: row.itunesAuthor ?? undefined,
    explicit: row.explicit ?? 0,
    medium: row.medium ?? 'audio',
    episodeCount: row.feedItemCount ?? 0,
    popularityScore: row.popularity ?? 0,
    category1: category,
    newestItemPubdate: Number.isFinite(newest) ? Math.floor(newest / 1000) : undefined,
  };
}

function podcastCategories(podcast: Podcast): string[] {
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
  ].filter((name): name is string => !!name?.trim());
}

function podcastHaystack(podcast: Podcast): string {
  return [
    podcast.title,
    podcast.description ?? '',
    podcast.itunesAuthor ?? '',
    podcast.language ?? '',
    ...podcastCategories(podcast),
  ]
    .join(' ')
    .toLowerCase();
}

function sortPodcasts(list: Podcast[], sortBy: string, sortDir: string): Podcast[] {
  const sorted = [...list];
  switch (sortBy) {
    case 'title':
      sorted.sort((a, b) => a.title.localeCompare(b.title));
      break;
    case 'episodeCount':
      sorted.sort((a, b) => a.episodeCount - b.episodeCount);
      break;
    case 'newestItemPubdate':
      sorted.sort((a, b) => (a.newestItemPubdate ?? 0) - (b.newestItemPubdate ?? 0));
      break;
    default:
      sorted.sort((a, b) => a.popularityScore - b.popularityScore);
  }
  return sortDir === 'asc' ? sorted : sorted.reverse();
}

/** An empty page in the shape callers expect, for a shell without a catalog. */
function emptyPodcastPage(size: number): PodcastResponse {
  return {
    content: [],
    currentPage: 0,
    totalItems: 0,
    totalPages: 0,
    size: Math.max(1, Math.floor(size) || 1),
    hasNext: false,
    hasPrevious: false,
  };
}

/** Same paginated envelope the retired public API returned, built from local rows. */
function pageOf(podcasts: Podcast[], page: number, size: number): PodcastResponse {
  const safeSize = Math.max(1, Math.floor(size) || 1);
  const safePage = Math.max(0, Math.floor(page) || 0);
  const totalItems = podcasts.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safeSize));
  const start = safePage * safeSize;
  return {
    content: podcasts.slice(start, start + safeSize),
    currentPage: safePage,
    totalItems,
    totalPages,
    size: safeSize,
    hasNext: safePage + 1 < totalPages,
    hasPrevious: safePage > 0,
  };
}

/**
 * Parse a podcast RSS feed into episodes using DOMParser — the client-side
 * replacement for the retired /api/podcast-rss-proxy/episodes endpoint.
 */
const VIDEO_MEDIA_EXTENSIONS = /\.(mp4|m4v|mov|webm)(?:$|[?#])/i;

function looksLikeVideo(url: string | undefined, mime: string | undefined): boolean {
  if ((mime ?? '').trim().toLowerCase().startsWith('video/')) { return true; }
  return !!url && VIDEO_MEDIA_EXTENSIONS.test(url.trim());
}

/** The URL to hand to the player: video when the episode has one. */
export function episodeMediaUrl(
  episode: Pick<Episode, 'audioUrl' | 'videoUrl' | 'link'>,
): string {
  return (episode.videoUrl || episode.audioUrl || episode.link || '').trim();
}

/** True when an episode should render its video picture. */
export function episodeIsVideo(
  episode: Pick<Episode, 'mediaType' | 'videoUrl'>,
): boolean {
  return episode.mediaType === 'video' || !!episode.videoUrl;
}

export function parsePodcastEpisodes(xmlText: string): Episode[] {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('Podcast feed XML could not be parsed.');
  }
  const episodes: Episode[] = [];
  for (const item of Array.from(doc.getElementsByTagName('item'))) {
    const title = item.querySelector('title')?.textContent?.trim() || '';
    const link = item.querySelector('link')?.textContent?.trim() || '';
    const pubDate = item.querySelector('pubDate')?.textContent?.trim() || undefined;

    // Feeds can carry both an audio enclosure and video media:content (or
    // the reverse). Prefer a video candidate so video episodes show their
    // picture; otherwise take the first audio enclosure.
    const candidates: Array<{ url: string; mime: string }> = [];
    const enclosureEl = item.querySelector('enclosure');
    if (enclosureEl) {
      const url = enclosureEl.getAttribute('url')?.trim() || '';
      if (url) {
        candidates.push({ url, mime: enclosureEl.getAttribute('type') ?? '' });
      }
    }
    for (const mediaEl of Array.from(
      item.querySelectorAll('media\\:content, media\\:group media\\:content, content'),
    )) {
      const url = mediaEl.getAttribute('url')?.trim() || '';
      if (url) {
        candidates.push({ url, mime: mediaEl.getAttribute('type') ?? '' });
      }
    }
    const video = candidates.find((candidate) => looksLikeVideo(candidate.url, candidate.mime));
    const chosen = video ?? candidates[0];
    const mediaUrl = chosen?.url;
    if (!title && !mediaUrl) { continue; }
    const mediaType: 'audio' | 'video' = video ? 'video' : 'audio';
    episodes.push({
      title,
      link,
      pubDate,
      audioUrl: mediaType === 'audio' ? mediaUrl : undefined,
      videoUrl: mediaType === 'video' ? mediaUrl : undefined,
      mediaType,
    });
  }
  return episodes;
}
