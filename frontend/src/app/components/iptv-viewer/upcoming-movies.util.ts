/**
 * Upcoming movies by genre, read out of the guide rows a screen already has.
 *
 * An airing's genres live in ONE field: the guide row's `category`, which the
 * shell fills from Schedules Direct's `genres` joined readably ("Crime drama,
 * Mystery"), with "Movie" appended when the airing is a film
 * (`sd_epg::guide_category`). The retired central API used to serve categories
 * per program; nothing does now, so the browser reads that field instead of
 * asking the shell once per airing.
 *
 * Pure on purpose: the component owns the signals, this owns the rules, so a
 * movie's genre list and the bucket counts can be pinned without a page.
 */

/** Format words that describe the MEDIUM, not a genre. */
const FORMAT_WORDS = new Set([
  'movie',
  'movies',
  'film',
  'films',
  'cinema',
  'feature',
  'features',
  'series',
  'special',
]);

const MOVIE_TYPES = new Set(['movie', 'movies', 'film', 'films', 'feature film']);

/** Guide row shape, loose: SD capture rows and IPTV timeline rows differ. */
export interface MovieGuideEntry {
  title?: unknown;
  category?: unknown;
  categories?: unknown;
  genres?: unknown;
  genre?: unknown;
  entityType?: unknown;
  entity_type?: unknown;
  showType?: unknown;
  show_type?: unknown;
  programId?: unknown;
  program_id?: unknown;
  sdProgramId?: unknown;
  startTime?: unknown;
  start_time?: unknown;
  endTime?: unknown;
  end_time?: unknown;
  [key: string]: unknown;
}

/** One channel row the guide can render (`ChannelEpgTimelineDto`-shaped). */
export interface MovieChannelRow {
  stationId?: unknown;
  channelName?: unknown;
  epg?: unknown;
  [key: string]: unknown;
}

export interface UpcomingMovie {
  /** Stable list key: station + start + title (a guide can repeat a title). */
  key: string;
  title: string;
  channel: string;
  stationId: string;
  startMs: number;
  endMs: number;
  genres: string[];
  entry: MovieGuideEntry;
  channelRow: MovieChannelRow;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const found = text(value);
    if (found) return found;
  }
  return '';
}

/** Every raw category/genre component an airing carries, spelling intact. */
function rawGenreParts(entry: MovieGuideEntry | null | undefined): string[] {
  if (!entry) return [];
  const raw = [entry.category, entry.categories, entry.genre, entry.genres];
  const parts: string[] = [];
  for (const value of raw) {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (typeof item !== 'string') continue;
      for (const part of item.split(/[,&/]/)) {
        const trimmed = part.trim();
        if (trimmed) parts.push(trimmed);
      }
    }
  }
  return parts;
}

/**
 * The genres of an airing, in the guide's own spelling: format words dropped
 * ("Movie", "Series") and repeats collapsed case-insensitively, so "Drama"
 * and "drama" are one genre under the first spelling seen.
 */
export function movieGenres(entry: MovieGuideEntry | null | undefined): string[] {
  const seen = new Set<string>();
  const genres: string[] = [];
  for (const part of rawGenreParts(entry)) {
    const key = part.toLowerCase();
    if (FORMAT_WORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    genres.push(part);
  }
  return genres;
}

/**
 * True when the guide says this airing is a film: an explicit SD entity type,
 * an `MV…` Schedules Direct program id, or a "Movie"/"Film"/"Cinema" genre.
 */
export function isMovieAiring(entry: MovieGuideEntry | null | undefined): boolean {
  if (!entry) return false;
  const type = firstText(entry.entityType, entry.entity_type, entry.showType, entry.show_type).toLowerCase();
  if (MOVIE_TYPES.has(type)) return true;
  const ids = [entry.sdProgramId, entry.programId, entry.program_id]
    .map(text)
    .filter(Boolean);
  if (ids.some((id) => /^MV/i.test(id))) return true;
  return rawGenreParts(entry).some((part) => {
    const key = part.toLowerCase();
    return key === 'movie' || key === 'movies' || key === 'film' || key === 'films' || key === 'cinema';
  });
}

function timeMs(...values: unknown[]): number {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const raw = text(value);
    if (!raw) continue;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

export interface UpcomingMovieOptions {
  /** How far ahead to look. Default 7 days, the depth the widened guide holds. */
  windowMs?: number;
  /** Hard cap on the list. Default 250 rows. */
  limit?: number;
}

/**
 * Every movie airing that has not ended yet, inside the window, newest
 * channel+start+title collision dropped and sorted by start time.
 */
export function collectUpcomingMovies(
  channels: readonly MovieChannelRow[],
  nowMs: number,
  options: UpcomingMovieOptions = {},
): UpcomingMovie[] {
  const windowMs = options.windowMs ?? 7 * 24 * 3600 * 1000;
  const limit = options.limit ?? 250;
  const seen = new Set<string>();
  const movies: UpcomingMovie[] = [];

  for (const channel of channels ?? []) {
    const epg = channel?.epg;
    if (!Array.isArray(epg)) continue;
    const stationId = firstText(channel.stationId, channel['channel_id']);
    for (const raw of epg) {
      const entry = raw as MovieGuideEntry | null | undefined;
      if (!entry || !isMovieAiring(entry)) continue;
      const title = firstText(entry.title);
      if (!title) continue;
      const startMs = timeMs(entry.startTime, entry.start_time);
      const endMs = timeMs(entry.endTime, entry.end_time);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
      if (endMs <= nowMs || startMs > nowMs + windowMs) continue;
      const key = `${stationId}|${startMs}|${title.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      movies.push({
        key,
        title,
        channel: firstText(channel.channelName, entry['channelName'], stationId),
        stationId,
        startMs,
        endMs,
        genres: movieGenres(entry),
        entry,
        channelRow: channel,
      });
    }
  }

  movies.sort((a, b) => a.startMs - b.startMs || a.title.localeCompare(b.title));
  return bold(limit, movies);
}

function bold(limit: number, movies: UpcomingMovie[]): UpcomingMovie[] {
  return movies.length > limit ? movies.slice(0, limit) : movies;
}

/** Genre chips, strongest first; an airing counts once per genre it names. */
export function movieGenreBuckets(movies: readonly UpcomingMovie[]): Array<{ name: string; count: number }> {
  const counts = new Map<string, { name: string; count: number }>();
  for (const movie of movies ?? []) {
    for (const genre of movieGenres(movie.entry)) {
      const key = genre.toLowerCase();
      const bucket = counts.get(key);
      if (bucket) {
        bucket.count += 1;
      } else {
        counts.set(key, { name: genre, count: 1 });
      }
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** True while the movie is on air (including a few minutes past its end). */
export function isMovieOnNow(movie: UpcomingMovie, nowMs: number): boolean {
  return movie.startMs <= nowMs && nowMs < movie.endMs;
}
