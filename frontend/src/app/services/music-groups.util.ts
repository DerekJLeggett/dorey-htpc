import type { MusicTrack } from './native-media.service';

export const SINGLES_ALBUM = 'Singles';

export interface AlbumGroup {
  name: string;
  tracks: MusicTrack[];
}

export interface ArtistGroup {
  name: string;
  key: string;
  albums: AlbumGroup[];
  trackCount: number;
}

export interface LyricLine {
  /** Seconds from the start of the song; null for unsynced lines. */
  at: number | null;
  text: string;
}

export function artistKey(name: string | null | undefined): string {
  return (name ?? '').trim().toLowerCase();
}

/**
 * Group a flat library into artist → album → tracks. `albumOf` supplies an
 * album the file's own tags lack (an iTunes lookup); no answer files the song
 * under "Singles" so it never invents an album.
 */
export function groupByArtist(
  tracks: readonly MusicTrack[],
  albumOf: (track: MusicTrack) => string | null | undefined = (t) => t.album,
): ArtistGroup[] {
  const artists = new Map<string, { name: string; albums: Map<string, AlbumGroup> }>();
  for (const track of tracks) {
    const key = artistKey(track.artist);
    let artist = artists.get(key);
    if (!artist) {
      artist = { name: track.artist?.trim() || 'Unknown artist', albums: new Map() };
      artists.set(key, artist);
    }
    const albumName = (albumOf(track) ?? '').trim() || SINGLES_ALBUM;
    const albumId = albumName.toLowerCase();
    let album = artist.albums.get(albumId);
    if (!album) {
      album = { name: albumName, tracks: [] };
      artist.albums.set(albumId, album);
    }
    album.tracks.push(track);
  }
  return [...artists.entries()]
    .map(([key, a]) => {
      const albums = [...a.albums.values()].sort((x, y) => {
        if (x.name === SINGLES_ALBUM) return 1;
        if (y.name === SINGLES_ALBUM) return -1;
        return x.name.localeCompare(y.name);
      });
      for (const album of albums) {
        album.tracks.sort((x, y) => x.title.localeCompare(y.title));
      }
      return {
        name: a.name,
        key,
        albums,
        trackCount: albums.reduce((n, al) => n + al.tracks.length, 0),
      };
    })
    .sort((x, y) => x.name.localeCompare(y.name));
}

/** Parse LRC text (`[mm:ss.xx] words`); unsynced text becomes untimed lines. */
export function parseLyrics(synced: string | null | undefined, plain: string | null | undefined): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const raw of (synced ?? '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) {
      continue;
    }
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const s of stamps) {
      lines.push({ at: Number(s[1]) * 60 + Number(s[2]), text });
    }
  }
  if (lines.length) {
    return lines.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  }
  return (plain ?? '')
    .split(/\r?\n/)
    .map((text) => ({ at: null, text: text.trim() }))
    .filter((l, i, all) => l.text || (i > 0 && all[i - 1].text));
}

/** Index of the line being sung at `seconds`, or -1 before the first line. */
export function activeLyricIndex(lines: readonly LyricLine[], seconds: number): number {
  let found = -1;
  for (let i = 0; i < lines.length; i++) {
    const at = lines[i].at;
    if (at === null) {
      return -1;
    }
    if (at <= seconds) {
      found = i;
    } else {
      break;
    }
  }
  return found;
}
