/**
 * Podcast model from Podcast Index database
 */
export interface Podcast {
  id: number;
  url: string;              // RSS feed URL
  link: string;             // Website URL
  title: string;
  description?: string;
  imageUrl?: string;
  logoUrl?: string;
  language?: string;
  /** Media type of the show: audio, video or music. Missing = audio. */
  medium?: 'audio' | 'video' | 'music' | string;
  episodeCount: number;
  popularityScore: number;
  itunesAuthor?: string;
  itunesOwnerName?: string; // iTunes owner name
  itunesId?: number;
  category1?: string;
  category2?: string;
  category3?: string;
  category4?: string;
  category5?: string;
  category6?: string;
  category7?: string;
  category8?: string;
  category9?: string;
  category10?: string;
  explicit?: number;
  dead?: number;
  newestItemPubdate?: number;
  /** Feed-level metadata parsed from the feed XML. generator = publishing
   *  software; feedItemCount is a floor (64KB slice), not exact. */
  feedGenerator?: string | null;
  feedItemCount?: number | null;
}

export interface PodcastCategory {
  id: number;
  name: string;
  parentCategory?: string;
}

export interface PaginatedResponse<T> {
  content: T[];
  currentPage: number;
  totalItems: number;
  totalPages: number;
  size: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

export interface PodcastResponse extends PaginatedResponse<Podcast> {
  query?: string;
  category?: string;
  language?: string;
}

export interface CategoriesResponse {
  count: number;
  categories: PodcastCategory[];
}

export interface CategoryStatsResponse {
  count: number;
  stats: Array<[number, string, number]>; // [id, name, podcast_count]
}

export interface LanguageStatsResponse {
  count: number;
  languages: Array<[string, number]>; // [language, count]
}
