/**
 * The /upcoming page's wire contract (mirrors Rust `upcoming_guide.rs`).
 *
 * A TITLE is one tile; its AIRINGS are the future showings the guide knows,
 * soonest first. `recordable` is the shell's own answer — a saved OTA mapping
 * or a catalog stream resolves the station — so the page never shows a record
 * button for a channel it cannot start.
 *
 * The window is filtered and paged in the shell: `titles` is one page,
 * `totalTitles` is everything matching, and the facets count the WHOLE window
 * so a chip can reach a title that is not on the first page.
 */
/**
 * One future showing. The shell keeps a station's callsign, virtual channel and
 * lineup id to BUILD the window, but they are not on the wire: a page is 300
 * tiles of airings, and repeating three fields nothing reads cost ~57 KB of a
 * 587 KB response (measured on the bench box, 1,782 airings).
 */
export interface UpcomingAiring {
  stationId: string;
  channelName: string;
  startMs: number;
  endMs: number;
  /** A saved OTA mapping or a catalog stream resolves this airing. */
  recordable: boolean;
  /** The URL the shell would record from; null for a channel nothing knows. */
  streamUrl: string | null;
}

export interface UpcomingTitle {
  /** Normalized identity, stable across a filter change. */
  key: string;
  title: string;
  kind: 'movie' | 'series';
  genres: string[];
  /** Schedules Direct content rating (US code: TV-14, PG-13…), when it has one. */
  rating: string | null;
  description: string | null;
  /** SD program id — the artwork sidecar lookup key. */
  programId: string | null;
  airings: UpcomingAiring[];
}

export interface UpcomingFacet {
  label: string;
  count: number;
}

export interface UpcomingGuide {
  nowMs: number;
  days: number;
  lineups: string[];
  /** Newest airing the capture holds; a shorter page is a SHORT CAPTURE. */
  captureEndMs: number | null;
  titles: UpcomingTitle[];
  /**
   * Genres the SELECTED KIND carries, counted over the whole window: choosing
   * Movies never offers a genre only series carry.
   */
  genres: UpcomingFacet[];
  /** The same rule for content ratings. */
  ratings: UpcomingFacet[];
  /** How many titles match the filters across the whole window. */
  totalTitles: number;
  offset: number;
  /** More matching titles exist past this page. */
  truncated: boolean;
}

/**
 * A station a page's airings sit on, sent ONCE per response, as
 * `[id, channelName, streamUrl]`.
 *
 * `channelName`, `recordable` and `streamUrl` used to ride every airing — three
 * facts about the station, repeated thousands of times (measured on the bench
 * page: 138 KB of names, 132 KB of URLs over 7 717 airings). `recordable` is
 * not in the tuple either: the shell sets it to `streamUrl.is_some()`, so it is
 * read back from the URL.
 */
export type UpcomingStation = [string, string, string | null];

/**
 * A tile as the shell puts it on the wire: airings are
 * `[station index, start delta seconds, duration seconds]`, the delta measured
 * from the response's `timeBaseSec`.
 */
export interface UpcomingTitleWire {
  key: string;
  title: string;
  kind: 'movie' | 'series';
  genres: string[];
  rating: string | null;
  description: string | null;
  programId: string | null;
  airings: Array<[number, number, number]>;
}

export interface UpcomingGuideWire {
  nowMs: number;
  days: number;
  /** Whole epoch seconds the airings' start deltas are measured from. */
  timeBaseSec: number;
  lineups: string[];
  captureEndMs: number | null;
  titles: UpcomingTitleWire[];
  stations: UpcomingStation[];
  genres: UpcomingFacet[];
  ratings: UpcomingFacet[];
  totalTitles: number;
  offset: number;
  truncated: boolean;
}

/**
 * Expand the wire page back into the airing objects every surface renders.
 *
 * The compression is a wire detail: a keyed airing object cost ~160 bytes where
 * the tuple is ~18, and the page is thousands of them — two whole epoch stamps
 * were still 22 bytes each, so the wire sends seconds from the page's own base
 * instead. Doing the join here means the tile, the planner and the poster
 * loader never knew.
 */
export function parseUpcomingGuide(wire: UpcomingGuideWire): UpcomingGuide {
  const stations = wire.stations ?? [];
  const baseMs = (wire.timeBaseSec ?? 0) * 1000;
  const titles: UpcomingTitle[] = (wire.titles ?? []).map((title) => ({
    key: title.key,
    title: title.title,
    kind: title.kind,
    genres: title.genres,
    rating: title.rating,
    description: title.description,
    programId: title.programId,
    airings: (title.airings ?? []).map(([index, startDeltaSec, durationSec]) => {
      const station = stations[index];
      const startMs = baseMs + startDeltaSec * 1000;
      return {
        stationId: station?.[0] ?? '',
        channelName: station?.[1] ?? '',
        startMs,
        endMs: startMs + durationSec * 1000,
        recordable: !!station?.[2],
        streamUrl: station?.[2] ?? null,
      };
    }),
  }));
  return {
    nowMs: wire.nowMs,
    days: wire.days,
    lineups: wire.lineups,
    captureEndMs: wire.captureEndMs,
    titles,
    genres: wire.genres,
    ratings: wire.ratings,
    totalTitles: wire.totalTitles,
    offset: wire.offset,
    truncated: wire.truncated,
  };
}

/** What the page sends: the window, the filters, and the page it needs. */
export interface UpcomingQuery {
  days: number;
  kind?: 'all' | 'movie' | 'series';
  genre?: string | null;
  rating?: string | null;
  query?: string | null;
  offset?: number;
  limit?: number;
}
