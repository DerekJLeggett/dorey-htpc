import { Injectable, inject } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';
import { parseLyrics, type LyricLine } from './music-groups.util';

interface LrclibTrack {
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

/**
 * Lyrics for a KNOWN song (artist + title), from LRCLIB's exact-match lookup.
 * Song identification (song-identify.service) goes the other way — lyrics to
 * song. Best-effort: no match resolves to an empty list, never rejects.
 */
@Injectable({ providedIn: 'root' })
export class TrackLyricsService {
  private readonly bridge = inject(NativeBridgeService);
  private readonly cache = new Map<string, Promise<LyricLine[]>>();

  lookup(artist: string, title: string, durationSeconds: number): Promise<LyricLine[]> {
    const key = `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`;
    let entry = this.cache.get(key);
    if (!entry) {
      entry = this.fetch(artist.trim(), title.trim(), durationSeconds).catch(() => []);
      this.cache.set(key, entry);
    }
    return entry;
  }

  private async fetch(artist: string, title: string, durationSeconds: number): Promise<LyricLine[]> {
    if (!artist || !title) {
      return [];
    }
    const params = new URLSearchParams({ artist_name: artist, track_name: title });
    if (durationSeconds > 0) {
      params.set('duration', String(Math.round(durationSeconds)));
    }
    const hit = await this.bridge.getJson<LrclibTrack>(`https://lrclib.net/api/get?${params}`);
    return parseLyrics(hit?.syncedLyrics, hit?.plainLyrics);
  }
}
