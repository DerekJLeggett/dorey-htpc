/** Catalog provenance: curated RSS feed vs a Podcast Index show. */
export type FeedKind = 'feed' | 'podcast';

/**
 * Feed metadata model representing RSS feed information
 */
export interface FeedMetadata {
  id: number;
  feedUrl: string;
  /** Show/website URL (the podcast snapshot's `link`); cards open this. */
  siteUrl?: string;
  /** "feed" (curated RSS catalog) or "podcast" (Podcast Index snapshot).
   *  Missing on remote API rows — treat as "feed". */
  kind?: FeedKind;
  /** Podcast Index recommendation count; higher = recommended more often. */
  popularity?: number;
  feedTitle?: string;
  feedDescription?: string;
  logoUrl?: string;
  categoryId?: number;
  fetchStatus: string;
  /** Channel-level metadata parsed from the feed XML: declared language,
   *  generator, and item count floor from a 64KB slice. */
  feedLanguage?: string | null;
  /** Podcast author (podcast snapshots only). */
  itunesAuthor?: string | null;
  /** 1 when the show is marked explicit (podcast snapshots only). */
  explicit?: number | null;
  /** "audio" | "video" | "music" — podcast snapshots only. */
  medium?: string | null;
  feedGenerator?: string | null;
  feedItemCount?: number | null;
  lastFetched?: string;
  lastError?: string;
}

/**
 * Paginated response for feed metadata
 */
export interface FeedMetadataResponse {
  feeds: FeedMetadata[];
  currentPage: number;
  totalItems: number;
  totalPages: number;
}

/**
 * Statistics about feed metadata
 */
export interface FeedStats {
  totalFeeds: number;
  feedsWithLogos: number;
  byStatus: { [key: string]: number };
  totalCategories: number;
}
