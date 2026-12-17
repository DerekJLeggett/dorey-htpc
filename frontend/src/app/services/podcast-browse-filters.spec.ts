import {
  filterPodcastsForBrowse,
  podcastCategories,
  podcastMatchesBrowseFilters,
} from './podcast-browse-filters';
import { Podcast } from '../models/podcast.model';

function show(overrides: Partial<Podcast>): Podcast {
  return {
    id: 1,
    url: 'https://example.test/feed.xml',
    link: 'https://example.test',
    title: 'Show',
    episodeCount: 10,
    popularityScore: 0,
    ...overrides,
  };
}

const SHOWS: Podcast[] = [
  show({
    id: 1, title: 'Video Tech', medium: 'video', explicit: 1,
    popularityScore: 20, category1: 'Technology', language: 'English',
  }),
  show({
    id: 2, title: 'Music Hour', medium: 'music', explicit: 0,
    popularityScore: 5, category1: 'Music', language: 'English',
  }),
  show({
    id: 3, title: 'Daily News', medium: 'audio', explicit: 0,
    popularityScore: 50, category1: 'News', language: 'Spanish',
  }),
  show({
    id: 4, title: 'Late Night', medium: 'audio', explicit: 1,
    popularityScore: 2, category1: 'Comedy', language: 'English',
  }),
];

const ids = (filters: Parameters<typeof filterPodcastsForBrowse>[1]) =>
  filterPodcastsForBrowse(SHOWS, filters).map((p) => p.id);

describe('podcast-browse-filters', () => {
  it('collects all non-empty categories', () => {
    expect(podcastCategories(show({ category1: 'News', category2: 'Politics' })))
      .toEqual(['News', 'Politics']);
    expect(podcastCategories(show({ category1: '  ' }))).toEqual([]);
  });

  it('filters by media type', () => {
    expect(ids({ medium: 'video' })).toEqual([1]);
    expect(ids({ medium: 'music' })).toEqual([2]);
    expect(ids({ medium: 'audio' })).toEqual([3, 4]);
  });

  it('treats a missing medium as audio (public API rows)', () => {
    const apiRow = show({ id: 9, title: 'API show' });
    expect(podcastMatchesBrowseFilters(apiRow, { medium: 'audio' })).toBe(true);
    expect(podcastMatchesBrowseFilters(apiRow, { medium: 'video' })).toBe(false);
  });

  it('filters by content rating', () => {
    expect(ids({ explicit: 'explicit' })).toEqual([1, 4]);
    expect(ids({ explicit: 'clean' })).toEqual([2, 3]);
  });

  it('filters by minimum recommendation count', () => {
    expect(ids({ minPopularity: 10 })).toEqual([1, 3]);
    expect(ids({ minPopularity: 50 })).toEqual([3]);
    expect(ids({ minPopularity: 0 })).toEqual([1, 2, 3, 4]);
  });

  it('combines type, rating, popularity, category and language', () => {
    expect(ids({ medium: 'audio', explicit: 'clean', minPopularity: 10 })).toEqual([3]);
    expect(ids({ category: 'Music', language: 'english', explicit: 'clean' })).toEqual([2]);
    expect(ids({ category: 'Music', explicit: 'explicit' })).toEqual([]);
  });

  it('matches search text against title, author, description and categories', () => {
    expect(ids({ query: 'daily' })).toEqual([3]);
    expect(ids({ query: 'comedy' })).toEqual([4]);
    expect(
      ids({ query: 'someone', medium: 'video' }),
    ).toEqual([]);
    expect(
      filterPodcastsForBrowse(
        [show({ id: 7, title: 'Other', itunesAuthor: 'Someone Else' })],
        { query: 'someone' },
      ).map((p) => p.id),
    ).toEqual([7]);
  });
});
