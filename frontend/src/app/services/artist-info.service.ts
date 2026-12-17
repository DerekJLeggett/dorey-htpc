import { Injectable, inject } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';
import { WikimediaService } from './wikimedia.service';

/**
 * In-app metadata enrichment for the now-playing bar: album/track artwork
 * and artist/band photo + bio, keyed off the song/artist metadata the
 * stream (ICY titles) or the OTA tuner (HD PSD) already reports.
 *
 * Sources (both keyless, both fetched through the cookie-free funnel —
 * NativeBridgeService rides plugin-http on the desktop shell, never the
 * webview cookie jar, and the LAN shim proxies cross-origin fetches
 * through /__lan/proxy with the gateway's static identity):
 *
 *  - iTunes Search API  → track/album artwork (600px).
 *  - WikimediaService   → artist lead photo, one-paragraph bio, article
 *                         URL, and the MusicBrainz artist link.
 *
 * The Wikipedia half used to be a bare REST summary call on the typed
 * artist name, which silently produced nothing for every name that is a
 * disambiguation page or whose article title differs from the tag ("The
 * Band" → album). It now goes through the scoped search in
 * WikimediaService, so a tag resolves to the actual act.
 *
 * The old "link-out only" policy (song-links.util) stays for the deep
 * links; this adds the always-visible imagery the bar shows inline.
 * Everything is best-effort: any lookup failure resolves to missing
 * fields and the bar keeps its station-art fallback.
 */

/** What one song/artist lookup produced (all fields optional). */
export interface ArtistInfo {
  /** Album/track artwork from the iTunes catalog (≥300px source URL). */
  songArtwork?: string;
  /** Album the iTunes catalog files the song under. */
  album?: string;
  /** Artist/band lead picture (Wikipedia thumbnail). */
  artistImage?: string;
  /** Short biography extract (Wikipedia lead paragraph, truncated). */
  bio?: string;
  /** Full Wikipedia article URL ("read more" link-out). */
  wikiUrl?: string;
  /** MusicBrainz artist page (Wikidata P434), when the act is catalogued. */
  musicbrainzUrl?: string;
}

const BIO_MAX_CHARS = 320;

/** iTunes artworkUrl100 → a bigger rendition; unchanged when no suffix. */
function upscaleIosArtwork(url: string): string {
  return url.replace(/\/\d+x\d+bb(\.\w+(?:-\d+)?)?$/, '/600x600bb$1');
}

/** Trim an extract to the bar's bio budget, marking the elision. */
function truncateBio(extract: string | undefined): string | undefined {
  const text = (extract ?? '').trim();
  if (!text) {
    return undefined;
  }
  return text.length > BIO_MAX_CHARS
    ? text.slice(0, BIO_MAX_CHARS - 1).trimEnd() + '…'
    : text;
}

@Injectable({ providedIn: 'root' })
export class ArtistInfoService {
  private bridge = inject(NativeBridgeService);
  private wikimedia = inject(WikimediaService);

  /** song+artist → lookup promise. Same key never refetched (the bar
   *  polls metadata every 15 s; re-fetching artwork each tick would
   *  flicker and wax the catalog endpoints over a listening session). */
  private readonly cache = new Map<string, Promise<ArtistInfo>>();

  /**
   * Resolve the enrichment for this song/artist pair. Never rejects —
   * a failed or incomplete lookup resolves to {} (the bar renders without
   * the extras).
   */
  lookup(song: string | undefined, artist: string | undefined): Promise<ArtistInfo> {
    const key = `${(artist ?? '').trim().toLowerCase()}::${(song ?? '').trim().toLowerCase()}`;
    if (!artist && !song) {
      return Promise.resolve({});
    }
    let entry = this.cache.get(key);
    if (!entry) {
      entry = this.fetchBoth(song?.trim() || '', artist?.trim() || '').catch(() => ({}));
      this.cache.set(key, entry);
    }
    return entry;
  }

  /** Evict one pair (used when a lookup 404'd into an empty result: a
   *  later song change to the same pair can retry). */
  forget(song: string | undefined, artist: string | undefined): void {
    const key = `${(artist ?? '').trim().toLowerCase()}::${(song ?? '').trim().toLowerCase()}`;
    this.cache.delete(key);
  }

  private async fetchBoth(song: string, artist: string): Promise<ArtistInfo> {
    const [itunes, wiki] = await Promise.allSettled([
      song || artist ? this.lookupItunes(song, artist) : Promise.resolve({} as ArtistInfo),
      artist ? this.lookupWikipedia(artist) : Promise.resolve({} as ArtistInfo),
    ]);
    const info: ArtistInfo = {};
    if (itunes.status === 'fulfilled') Object.assign(info, itunes.value);
    if (wiki.status === 'fulfilled') {
      info.artistImage = wiki.value.artistImage;
      info.bio = wiki.value.bio;
      info.wikiUrl = wiki.value.wikiUrl;
      info.musicbrainzUrl = wiki.value.musicbrainzUrl;
    }
    return info;
  }

  /** iTunes Search API: first song hit's artwork (artist narrows the hit). */
  private async lookupItunes(song: string, artist: string): Promise<ArtistInfo> {
    const term = `${artist} ${song}`.trim();
    if (!term) return {};
    const url =
      'https://itunes.apple.com/search?limit=1&entity=song&term=' +
      encodeURIComponent(term);
    const json = await this.bridge.getJson<{
      results?: Array<{ artworkUrl100?: string; collectionName?: string }>;
    }>(url);
    const hit = json?.results?.[0];
    const info: ArtistInfo = {};
    if (hit?.artworkUrl100) info.songArtwork = upscaleIosArtwork(hit.artworkUrl100);
    if (hit?.collectionName) info.album = hit.collectionName;
    return info;
  }

  /**
   * Wikipedia: lead photo + extract for the artist page, resolved through
   * the scoped search (disambiguation pages and same-named albums are
   * filtered out there), plus the MusicBrainz artist link.
   */
  private async lookupWikipedia(artist: string): Promise<ArtistInfo> {
    const page = await this.wikimedia.lookupArtist(artist);
    if (!page) {
      return {};
    }
    return {
      artistImage: page.image,
      bio: truncateBio(page.extract),
      wikiUrl: page.url,
      musicbrainzUrl: page.musicbrainzUrl,
    };
  }
}
