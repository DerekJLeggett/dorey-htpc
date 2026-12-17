import {
  catalogCategoryFacets,
  catalogCategoryLabel,
  catalogLanguageFacets,
  filterCatalogStations,
  hasCatalogFilters,
} from './catalog-filters';
import { IptvStation } from '../../services/native-media.service';

function station(
  id: string,
  name: string,
  categories: string[],
  languages: string[],
): IptvStation {
  return {
    id,
    name,
    country: 'US',
    categories,
    languages,
    logo: null,
    streamUrl: `https://example.test/${id}.m3u8`,
    streams: [`https://example.test/${id}.m3u8`],
  };
}

const STATIONS: IptvStation[] = [
  station('news.us', 'City News 24', ['news', 'general'], ['eng']),
  station('deportes.us', 'Deportes TV', ['sports'], ['spa', 'eng']),
  station('cine.us', 'Cine Clásico', ['movies', 'classic'], ['spa']),
  station('music.us', 'Hits Radio TV', ['music'], ['eng']),
];
const BY_ID = new Map(STATIONS.map((s) => [s.id, s]));
const ROWS = STATIONS.map((s) => ({
  stationId: s.id,
  channelName: s.name,
  epg: [],
}));

describe('catalog-filters', () => {
  it('detects whether any filter is set', () => {
    expect(hasCatalogFilters({})).toBe(false);
    expect(hasCatalogFilters({ query: '  ', category: '', language: '' })).toBe(false);
    expect(hasCatalogFilters({ query: 'news' })).toBe(true);
    expect(hasCatalogFilters({ language: 'spa' })).toBe(true);
  });

  it('returns a copy of every row when no filter is set', () => {
    const filtered = filterCatalogStations(ROWS, BY_ID, {});
    expect(filtered.map((r) => r.stationId)).toEqual(STATIONS.map((s) => s.id));
    expect(filtered).not.toBe(ROWS);
  });

  it('matches station names and categories case-insensitively', () => {
    expect(
      filterCatalogStations(ROWS, BY_ID, { query: 'CITY' }).map((r) => r.stationId),
    ).toEqual(['news.us']);
    // Category search ("sports") hits only the sports station.
    expect(
      filterCatalogStations(ROWS, BY_ID, { query: 'sports' }).map((r) => r.stationId),
    ).toEqual(['deportes.us']);
    expect(filterCatalogStations(ROWS, BY_ID, { query: 'nothing' })).toEqual([]);
  });

  it('filters by exact category and by language', () => {
    expect(
      filterCatalogStations(ROWS, BY_ID, { category: 'classic' }).map((r) => r.stationId),
    ).toEqual(['cine.us']);
    expect(
      filterCatalogStations(ROWS, BY_ID, { language: 'spa' }).map((r) => r.stationId),
    ).toEqual(['deportes.us', 'cine.us']);
    expect(
      filterCatalogStations(ROWS, BY_ID, { category: 'movies', language: 'eng' }),
    ).toEqual([]);
  });

  it('combines search, category and language', () => {
    const filtered = filterCatalogStations(ROWS, BY_ID, {
      query: 'deportes',
      category: 'sports',
      language: 'eng',
    });
    expect(filtered.map((r) => r.stationId)).toEqual(['deportes.us']);
  });

  it('optionally keeps only stations with guide availability', () => {
    const epgStationIds = new Set(['news.us', 'music.us']);
    expect(hasCatalogFilters({ epgOnly: true })).toBe(true);
    expect(
      filterCatalogStations(ROWS, BY_ID, { epgOnly: true, epgStationIds })
        .map((row) => row.stationId),
    ).toEqual(['news.us', 'music.us']);
    expect(
      filterCatalogStations(ROWS, BY_ID, { query: 'hits', epgOnly: true, epgStationIds })
        .map((row) => row.stationId),
    ).toEqual(['music.us']);
    expect(
      filterCatalogStations(ROWS, BY_ID, { epgOnly: true })
        .map((row) => row.stationId),
    ).toEqual(STATIONS.map((s) => s.id));
  });

  it('drops rows whose station id is not in the loaded country', () => {
    const rows = [...ROWS, { stationId: 'gone.us', channelName: 'Gone', epg: [] }];
    expect(
      filterCatalogStations(rows, BY_ID, { query: 'gone' }),
    ).toEqual([]);
  });

  it('builds category facets with per-station counts, most common first', () => {
    // Equal counts sort by label.
    expect(catalogCategoryFacets(STATIONS)).toEqual([
      { value: 'classic', label: 'Classic', count: 1 },
      { value: 'general', label: 'General', count: 1 },
      { value: 'movies', label: 'Movies', count: 1 },
      { value: 'music', label: 'Music', count: 1 },
      { value: 'news', label: 'News', count: 1 },
      { value: 'sports', label: 'Sports', count: 1 },
    ]);
  });

  it('counts a station once per repeated category', () => {
    const dupes = [
      station('a.us', 'A', ['news', 'news'], ['eng']),
      station('b.us', 'B', ['news'], ['eng']),
    ];
    expect(catalogCategoryFacets(dupes)).toEqual([
      { value: 'news', label: 'News', count: 2 },
    ]);
    expect(catalogLanguageFacets(dupes)).toEqual([
      { value: 'eng', label: 'eng', count: 2 },
    ]);
  });

  it('labels language facets through the supplied labeler', () => {
    expect(
      catalogLanguageFacets(STATIONS, (code) => (code === 'spa' ? 'Spanish (spa)' : code)),
    ).toEqual([
      { value: 'eng', label: 'eng', count: 3 },
      { value: 'spa', label: 'Spanish (spa)', count: 2 },
    ]);
  });

  it('title-cases category labels', () => {
    expect(catalogCategoryLabel('movies')).toBe('Movies');
    expect(catalogCategoryLabel('public_access')).toBe('Public Access');
    expect(catalogCategoryLabel('  kids  ')).toBe('Kids');
  });
});
