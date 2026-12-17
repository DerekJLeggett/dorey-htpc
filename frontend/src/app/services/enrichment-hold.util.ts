/**
 * Enrichment-turbulence rules for the radio now-playing bar.
 *
 * Broadcast metadata switches MID-SONG all the time: the tuner's PSD feed
 * (or an ICY title) flips to an advertisement or a station promo, whose
 * pair usually catalogs to nothing (blank artist, or the station name
 * booked in the artist slot). The bar previously wiped the on-screen
 * enrichment on every song/artist change, so artist bio / photo / album
 * art vanished for the whole break. These rules decide when the bar must
 * HOLD the currently-displayed enrichment (transient metadata, nothing
 * honest to look up) and when it may blank and refetch.
 */

export interface EnrichmentHoldInput {
  /** Normalized new artist ('' = the metadata carries no artist). */
  artistKey: string;
  /** Normalized station name (null = unknown). */
  stationKey: string | null;
  /** Artist whose enrichment is currently on screen (null = none yet). */
  retainedKey: string | null;
  /** Artist of the last settled lookup (for the same-artist merge path). */
  lastArtistKey: string;
}

export interface EnrichmentHoldDecision {
  /** Keep the shown enrichment; fetch nothing until real metadata returns. */
  hold: boolean;
  /** Same artist as the last settled lookup: merge its artist fields. */
  sameArtist: boolean;
}

export function enrichmentHoldDecision(input: EnrichmentHoldInput): EnrichmentHoldDecision {
  // HOLD 1 — artist field vanished (classic ad copy: title only, artist
  // blank). Junk lookups catalog to nothing and blank the panel; hold.
  if (!input.artistKey && input.retainedKey) {
    return { hold: true, sameArtist: false };
  }
  // HOLD 2 — HD PSD promos stamp the STATION name into the artist field
  // (ads are booked under the station identity). The station's own
  // Wikipedia page is not what the listener was reading; hold.
  if (input.artistKey && input.retainedKey && input.artistKey === input.stationKey) {
    return { hold: true, sameArtist: false };
  }
  // Same artist, new track: bio/photo carry over to the next song (they
  // belong to the artist; only artwork is song-level) without a blank
  // flash while the per-pair lookup runs.
  return {
    hold: false,
    sameArtist: !!input.artistKey && input.artistKey === input.lastArtistKey,
  };
}

export interface EnrichmentSettleInput {
  /** False = the lookup resolved with nothing renderable (an unknown
   *  "artist" — real-name ads catalog to nothing). */
  hasField: boolean;
  /** Artist whose enrichment is currently on screen (null = none). */
  retainedKey: string | null;
}

export interface EnrichmentSettleDecision {
  /** Write the (possibly empty) result straight to the bar. */
  commitNow: boolean;
  /** Keep the retained enrichment and schedule a time-boxed blank.
   *  Ads named after a real artist pass holds 1/2, then catalog to
   *  nothing — the grace window keeps the panel meaningful through the
   *  break instead of blanking it instantly. */
  scheduleGrace: boolean;
}

/** Nothing is committed instantly when a retained panel would blank. */
export const ENRICHMENT_EMPTY_GRACE_MS = 90_000;

export function enrichmentSettleDecision(input: EnrichmentSettleInput): EnrichmentSettleDecision {
  if (!input.hasField && input.retainedKey) {
    return { commitNow: false, scheduleGrace: true };
  }
  return { commitNow: true, scheduleGrace: false };
}
