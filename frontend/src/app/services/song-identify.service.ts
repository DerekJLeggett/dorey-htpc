import { Injectable, inject } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';

/**
 * Song identification from whisper captions, for stations whose metadata
 * isn't telling us what's playing (many FM AM/HD/ICY feeds just don't
 * carry titles).
 *
 * Mechanics: the speech-to-text daemon transcribes *sung lyrics* the same
 * as any other speech. A distinctive lyric line is a strong key into a
 * lyrics catalog: LRCLIB (api.lrclib.net — free, keyless, public) does
 * fuzzy search-by-lyrics and answers with the track + artist. One HTTP
 * call per candidate, no CPU beyond what whisper already spends.
 *
 * Funnel discipline mirrors artist-info.service: NativeBridgeService
 * routes through plugin-http on the desktop shell (never the webview
 * cookie jar) and through /__lan/proxy on the LAN gateway — cross-origin
 * reads happen host-side with the gateway's static identity. Plain-web
 * browsers fall back to window.fetch; if LRCLIB's CORS doesn't allow
 * that, identification quietly does nothing there.
 *
 * Hygiene for live use (the caller feeds candidate lines repeatedly):
 *  - negative cache: a line that failed keeps failing silently, so DJ
 *    chatter never re-hits the catalog every poll,
 *  - network cooldown between misses so a junk transcript can't wax the
 *    public API,
 *  - only line-shape candidates are considered (long enough to be lyrics,
 *    not "hello" or station IDs).
 */

/** What one successful match produced (never the lyrics themselves!). */
export interface IdentifiedSong {
  title: string;
  artist: string;
  album?: string;
}

/** LRCLIB /api/search result shape (subset we read). */
interface LrclibHit {
  trackName?: string;
  artistName?: string;
  albumName?: string;
  instrumental?: boolean;
}

const MIN_LINE_CHARS = 22;
const MAX_CANDIDATES_PER_RUN = 3;
/** Cooldown between network misses (s), doubles after each miss. */
const BASE_COOLDOWN_MS = 40_000;
const MAX_COOLDOWN_MS = 180_000;

@Injectable({ providedIn: 'root' })
export class SongIdentifyService {
  private bridge = inject(NativeBridgeService);

  /** Normalized line → null once a candidate misses (negative cache). */
  private readonly misses = new Map<string, true>();
  /** Normalized line → its answer; the live poll re-reads this for free. */
  private readonly hits = new Map<string, IdentifiedSong>();
  private lastMissAt = 0;
  private missStreak = 0;

  /**
   * Try to identify a song from candidate transcript lines (already
   * ordered by distinctiveness). Returns the first line's match;
   * null when no line matches (or the caller is rate-limited). Never
   * rejects.
   */
  async identifyFromLines(lines: string[]): Promise<IdentifiedSong | null> {
    const candidates = lines
      .map((l) => this.normalize(l))
      .filter((l) => l.length >= MIN_LINE_CHARS)
      .slice(0, MAX_CANDIDATES_PER_RUN);
    if (candidates.length === 0) {
      return null;
    }
    for (const line of candidates) {
      const hit = this.hits.get(line);
      if (hit) {
        return hit;
      }
      if (this.misses.has(line)) {
        continue;
      }
      // One new network probe per call, honoring the miss cooldown — the
      // 5 s ST poll keeps calling; misses pace themselves rather than
      // pile up on the shared catalog backend.
      const sinceLastMiss = Date.now() - this.lastMissAt;
      const cooldown = Math.min(BASE_COOLDOWN_MS * (this.missStreak + 1), MAX_COOLDOWN_MS);
      if (this.lastMissAt !== 0 && sinceLastMiss < cooldown) {
        return null;
      }
      // Probe once; a funnel/transport failure reads as a miss (never a
      // rejection — the live poll feeds this on every cue update).
      let found: IdentifiedSong | null = null;
      try {
        found = await this.searchLrclib(line);
      } catch {
        found = null;
      }
      if (found) {
        this.hits.set(line, found);
        this.missStreak = 0;
        return found;
      }
      this.misses.set(line, true);
      this.lastMissAt = Date.now();
      this.missStreak++;
    }
    return null;
  }

  /** Forget one line's negative result (transcript fixes itself after a
   *  retry); rarely needed, exposed for the caller's sanity. */
  retryLine(line: string): void {
    this.misses.delete(this.normalize(line));
  }

  private normalize(line: string): string {
    // Case/punct-insensitive: whisper may caption the same phrase slightly
    // differently per window ("Don't" / "dont", trailing punctuation).
    return line.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  /** LRCLIB search (fuzzy lyric → track). Cookie-free via the bridge. */
  private async searchLrclib(line: string): Promise<IdentifiedSong | null> {
    const url =
      'https://api.lrclib.net/api/search?q=' + encodeURIComponent(line);
    const json = await this.bridge.getJson<LrclibHit[]>(url);
    const hits = Array.isArray(json) ? json : [];
    for (const hit of hits) {
      const track = hit.trackName?.trim();
      const artist = hit.artistName?.trim();
      if (track && artist) {
        return {
          title: track,
          artist,
          album: hit.albumName?.trim() || undefined,
        };
      }
    }
    return null;
  }
}
