import { Injectable, inject } from '@angular/core';
import { Observable, combineLatest, from, of, shareReplay, switchMap, throwError } from 'rxjs';
import { FeedMetadata, FeedMetadataResponse, FeedStats } from '../models/feed-metadata.model';
import { NativeMediaService } from './native-media.service';

export interface FeedCategoryOption {
  id: number;
  name: string;
}

/**
 * RSS discovery catalog.
 *
 * The desktop shell ships the whole catalog (`rss_catalog_feeds` /
 * `rss_catalog_categories`, ~418 rows compiled into the binary): browsing,
 * search, category filters and stats run locally with no network. There is no
 * central API fallback — outside the shell (a plain browser tab) the catalog
 * is simply empty.
 *
 * Subscriptions are unaffected — they live in the local store and the feed
 * bodies are fetched from their own origins when read.
 */
@Injectable({
  providedIn: 'root',
})
export class FeedMetadataService {
  private nativeMedia = inject(NativeMediaService);

  // One IPC round-trip per app session; `null` means "no shell catalog".
  private feedsCatalog$: Observable<FeedMetadata[] | null> | null = null;
  private categoriesCatalog$: Observable<FeedCategoryOption[] | null> | null = null;

  private catalogFeeds(): Observable<FeedMetadata[] | null> {
    this.feedsCatalog$ ??= from(this.nativeMedia.rssCatalogFeeds('feed')).pipe(
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    return this.feedsCatalog$;
  }

  private catalogCategories(): Observable<FeedCategoryOption[] | null> {
    this.categoriesCatalog$ ??= from(this.nativeMedia.rssCatalogCategories('feed')).pipe(
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    return this.categoriesCatalog$;
  }

  /** Resolve from the bundled catalog; `empty` stands in without a shell. */
  private withCatalog<T>(pick: (feeds: FeedMetadata[]) => T, empty: T): Observable<T> {
    return this.catalogFeeds().pipe(
      switchMap((feeds) => of(feeds ? pick(feeds) : empty)),
    );
  }

  /**
   * Get all feeds with pagination and sorting.
   */
  getAllFeeds(
    page: number = 0,
    size: number = 50,
    sortBy: string = 'feedTitle',
    sortDir: string = 'asc'
  ): Observable<FeedMetadataResponse> {
    const safePage = Math.max(page, 0);
    const safeSize = Math.max(size, 1);
    return this.withCatalog(
      (feeds) => {
        const direction = sortDir === 'desc' ? -1 : 1;
        const sorted = [...feeds].sort(
          (a, b) => direction * compareFeeds(a, b, sortBy),
        );
        const start = safePage * safeSize;
        return {
          feeds: sorted.slice(start, start + safeSize),
          currentPage: safePage,
          totalItems: sorted.length,
          totalPages: Math.ceil(sorted.length / safeSize),
        };
      },
      { feeds: [], currentPage: safePage, totalItems: 0, totalPages: 0 },
    );
  }

  /**
   * Get feed metadata by ID
   */
  getFeedById(id: number): Observable<FeedMetadata> {
    return this.catalogFeeds().pipe(
      switchMap((feeds) => {
        const feed = feeds?.find((f) => f.id === id);
        return feed
          ? of(feed)
          : throwError(() => new Error(`Feed ${id} is not in the catalog`));
      }),
    );
  }

  /**
   * Get feed metadata by URL
   */
  getFeedByUrl(url: string): Observable<FeedMetadata> {
    return this.catalogFeeds().pipe(
      switchMap((feeds) => {
        const feed = feeds?.find((f) => f.feedUrl === url);
        return feed
          ? of(feed)
          : throwError(() => new Error('Feed is not in the catalog'));
      }),
    );
  }

  /**
   * Search feeds by title
   */
  searchFeeds(title: string): Observable<FeedMetadata[]> {
    const needle = title.trim().toLowerCase();
    return this.withCatalog(
      (feeds) => feeds.filter((f) => (f.feedTitle ?? '').toLowerCase().includes(needle)),
      [],
    );
  }

  /**
   * Get feeds by category
   */
  getFeedsByCategory(categoryId: number | string): Observable<FeedMetadata[]> {
    const id = Number(categoryId);
    return this.withCatalog(
      (feeds) => feeds.filter((f) => Number(f.categoryId) === id),
      [],
    );
  }

  /**
   * Get all feeds with logos
   */
  getFeedsWithLogos(): Observable<FeedMetadata[]> {
    return this.withCatalog(
      (feeds) => feeds.filter((f) => !!f.logoUrl),
      [],
    );
  }

  /**
   * Get feeds by status
   */
  getFeedsByStatus(status: string): Observable<FeedMetadata[]> {
    return this.withCatalog(
      (feeds) => feeds.filter((f) => f.fetchStatus === status),
      [],
    );
  }

  /**
   * Get all feeds with errors
   */
  getFeedsWithErrors(): Observable<FeedMetadata[]> {
    return this.getFeedsByStatus('error');
  }

  /**
   * Get all unique categories
   */
  getAllCategories(): Observable<FeedCategoryOption[]> {
    return combineLatest([this.catalogCategories(), this.catalogFeeds()]).pipe(
      switchMap(([categories, feeds]) => of(feeds ? (categories ?? []) : [])),
    );
  }

  /**
   * Get feed statistics
   */
  getStats(): Observable<FeedStats> {
    return combineLatest([this.catalogFeeds(), this.catalogCategories()]).pipe(
      switchMap(([feeds, categories]) => {
        if (!feeds) {
          return of({
            totalFeeds: 0,
            feedsWithLogos: 0,
            byStatus: {} as { [key: string]: number },
            totalCategories: 0,
          });
        }
        const byStatus: { [key: string]: number } = {};
        for (const feed of feeds) {
          const status = feed.fetchStatus || 'unknown';
          byStatus[status] = (byStatus[status] ?? 0) + 1;
        }
        return of({
          totalFeeds: feeds.length,
          feedsWithLogos: feeds.filter((f) => !!f.logoUrl).length,
          byStatus,
          totalCategories: categories?.length ?? 0,
        });
      }),
    );
  }
}

function compareFeeds(a: FeedMetadata, b: FeedMetadata, sortBy: string): number {
  switch (sortBy) {
    case 'id':
      return a.id - b.id;
    case 'lastFetched':
      return (a.lastFetched ?? '').localeCompare(b.lastFetched ?? '');
    case 'feedUrl':
      return a.feedUrl.localeCompare(b.feedUrl);
    default:
      return (a.feedTitle ?? a.feedUrl).localeCompare(
        b.feedTitle ?? b.feedUrl,
        'en',
        { sensitivity: 'base' },
      );
  }
}
