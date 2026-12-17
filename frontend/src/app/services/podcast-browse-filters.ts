import { Podcast } from '../models/podcast.model';

/** Media type filter values. '' = no filter. */
export type PodcastMedium = '' | 'audio' | 'video' | 'music';

/** Content-rating filter values. '' = no filter. */
export type PodcastExplicitFilter = '' | 'clean' | 'explicit';

/**
 * Dataset-level filters for the podcast browser. Applied before pagination
 * (the bundled catalog is filtered in `PodcastService.browse`), so a filter
 * matches shows beyond the current page.
 */
export interface PodcastBrowseFilters {
  query?: string;
  category?: string;
  language?: string;
  medium?: string;
  explicit?: string;
  /** Minimum Podcast Index recommendation count (0 = any). */
  minPopularity?: number;
}

/** All categories a podcast carries, trimmed and empty-free. */
export function podcastCategories(podcast: Podcast): string[] {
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
  ].filter((name): name is string => typeof name === 'string' && name.trim() !== '');
}

/** True when a podcast satisfies every active browse filter. */
export function podcastMatchesBrowseFilters(
  podcast: Podcast,
  filters: PodcastBrowseFilters,
): boolean {
  const categories = podcastCategories(podcast).map((name) => name.trim().toLowerCase());

  const category = (filters.category ?? '').trim().toLowerCase();
  if (category && !categories.includes(category)) {
    return false;
  }

  const language = (filters.language ?? '').trim().toLowerCase();
  if (language && (podcast.language ?? '').trim().toLowerCase() !== language) {
    return false;
  }

  const query = (filters.query ?? '').trim().toLowerCase();
  if (query) {
    const haystack = [
      podcast.title ?? '',
      podcast.description ?? '',
      podcast.itunesAuthor ?? '',
      podcast.language ?? '',
      ...podcastCategories(podcast),
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(query)) {
      return false;
    }
  }

  const medium = (filters.medium ?? '').trim().toLowerCase();
  if (medium) {
    // API rows carry no medium; the Podcast Index snapshot does.
    const value = (podcast.medium ?? 'audio').trim().toLowerCase();
    if (medium === 'music') {
      // Music is a category as well as a medium — accept either so a music
      // show whose newest enclosure is video still appears under Music.
      if (value !== 'music' && !categories.includes('music')) {
        return false;
      }
    } else if (value !== medium) {
      return false;
    }
  }

  const explicit = (filters.explicit ?? '').trim().toLowerCase();
  if (explicit === 'explicit' && !podcast.explicit) {
    return false;
  }
  if (explicit === 'clean' && podcast.explicit) {
    return false;
  }

  const minPopularity = Number(filters.minPopularity ?? 0);
  if (Number.isFinite(minPopularity) && minPopularity > 0
    && Number(podcast.popularityScore ?? 0) < minPopularity) {
    return false;
  }

  return true;
}

/** Filter a whole podcast list (pre-pagination). */
export function filterPodcastsForBrowse(
  podcasts: readonly Podcast[],
  filters: PodcastBrowseFilters,
): Podcast[] {
  return podcasts.filter((podcast) => podcastMatchesBrowseFilters(podcast, filters));
}
