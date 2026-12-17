import {
  collectUpcomingMovies,
  isMovieAiring,
  isMovieOnNow,
  movieGenreBuckets,
  movieGenres,
} from './upcoming-movies.util';

const NOW = Date.UTC(2026, 10, 6, 12, 0, 0);
const HOUR = 3600 * 1000;

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'A Film',
    category: 'Drama, Movie',
    startTime: new Date(NOW + HOUR).toISOString(),
    endTime: new Date(NOW + 3 * HOUR).toISOString(),
    ...overrides,
  };
}

describe('upcoming movies', () => {
  it('recognizes a film from its entity type, its SD id or its genre', () => {
    expect(isMovieAiring({ category: 'Drama', entityType: 'movie' })).toBe(true);
    expect(isMovieAiring({ category: 'Action', showType: 'film' })).toBe(true);
    expect(isMovieAiring({ category: 'Drama', sdProgramId: 'MV000123' })).toBe(true);
    expect(isMovieAiring({ category: 'Drama, Movie' })).toBe(true);
    // A series is not a film, however dramatic its genres.
    expect(isMovieAiring({ category: 'Crime drama, Mystery', entityType: 'series' })).toBe(false);
    // "Cinema" as a channel brand word would be a genre only when it stands alone.
    expect(isMovieAiring({ channelName: 'Cinemax', category: 'Action' })).toBe(false);
  });

  it('splits the guide category into genres and drops format words', () => {
    expect(movieGenres({ category: 'Crime drama, Mystery, Movie' })).toEqual(['Crime drama', 'Mystery']);
    expect(movieGenres({ genres: ['Comedy', 'comedy', 'Action', 'Series'] })).toEqual(['Comedy', 'Action']);
    expect(movieGenres({ category: '' })).toEqual([]);
  });

  it('collects only movies that have not ended, dropped duplicates, sorted', () => {
    const channels = [
      {
        stationId: 'Cinemax.us',
        channelName: 'Cinemax',
        epg: [
          entry({ title: 'Later Film', startTime: new Date(NOW + 5 * HOUR).toISOString(), endTime: new Date(NOW + 7 * HOUR).toISOString() }),
          entry({ title: 'Gone Film', category: 'Drama, Movie', startTime: new Date(NOW - 4 * HOUR).toISOString(), endTime: new Date(NOW - 2 * HOUR).toISOString() }),
          entry({ title: 'Not A Film', category: 'News' }),
        ],
      },
      {
        stationId: 'HBO.us',
        channelName: 'HBO',
        epg: [
          entry({ title: 'Now Film', startTime: new Date(NOW - HOUR).toISOString(), endTime: new Date(NOW + HOUR).toISOString() }),
          // The same airing appearing twice (two guide sources) is one row.
          entry({ title: 'Now Film', startTime: new Date(NOW - HOUR).toISOString(), endTime: new Date(NOW + HOUR).toISOString() }),
        ],
      },
    ];

    const movies = collectUpcomingMovies(channels, NOW);
    expect(movies.map((movie) => movie.title)).toEqual(['Now Film', 'Later Film']);
    expect(movies[0].channel).toBe('HBO');
    expect(movies[0].genres).toEqual(['Drama']);
    expect(isMovieOnNow(movies[0], NOW)).toBe(true);
    expect(isMovieOnNow(movies[1], NOW)).toBe(false);
  });

  it('counts each genre once per airing and ranks the busiest first', () => {
    const movies = collectUpcomingMovies([
      {
        stationId: 'a',
        channelName: 'A',
        epg: [
          entry({ title: 'One', category: 'Action, Thriller, Movie' }),
          entry({ title: 'Two', category: 'Action, Movie', startTime: new Date(NOW + 2 * HOUR).toISOString(), endTime: new Date(NOW + 4 * HOUR).toISOString() }),
        ],
      },
    ], NOW);
    expect(movieGenreBuckets(movies)).toEqual([
      { name: 'Action', count: 2 },
      { name: 'Thriller', count: 1 },
    ]);
  });

  it('respects the look-ahead window', () => {
    const movies = collectUpcomingMovies([
      {
        stationId: 'a',
        channelName: 'A',
        epg: [entry({
          title: 'Beyond',
          startTime: new Date(NOW + 9 * 24 * HOUR).toISOString(),
          endTime: new Date(NOW + 9 * 24 * HOUR + 2 * HOUR).toISOString(),
        })],
      },
    ], NOW);
    expect(movies).toEqual([]);
  });
});
