import type { LibraryRecordingRow, MusicTrack } from './native-media.types';
import { captureTitle, showKey } from './recording-title.util';

export type Shelf = 'Movies' | 'TV shows' | 'Recordings' | 'Music' | 'Podcasts' | 'Games' | 'Live TV' | 'Radio' | 'YouTube' | 'Watchlist';
export interface Entry {
  id: string;
  shelf: Shelf;
  title: string;
  source: string;
  subtitle: string;
  route: string;
  params: Record<string, string | number>;
  art?: string | null;
  date?: number;
  seconds?: number;
  genres?: string[];
  description?: string;
  episode?: string;
  cast?: string[];
  rating?: string;
  recording?: boolean;
  saved?: boolean;
  progress?: number;
  finished?: boolean;
  identity?: string;
  episodic?: boolean;
}

export function playableRecording(row: LibraryRecordingRow): boolean {
  return !!row.file_path && !!row.title?.trim() && row.kind !== 'radio' &&
    (row.status === 'completed' || (!row.status && (row.duration_seconds ?? 0) > 0));
}

export function recordingEntry(row: LibraryRecordingRow, meta?: Record<string, unknown> | null): Entry {
  const title = captureTitle(row.title ?? '', row.channel);
  const date = Date.parse(row.started_at);
  const list = Array.isArray(meta?.['genres']) ? meta['genres'] : [];
  const genres = [...new Set([...list, ...(row.genre ?? '').split(/[,/&]/)].filter((g): g is string =>
    typeof g === 'string' && !!g.trim()).map(g => g.trim()))];
  const type = String(meta?.['entityType'] ?? '').toLowerCase();
  const image = Array.isArray(meta?.['images']) && meta['images'][0];
  const cast = Array.isArray(meta?.['cast']) ? meta['cast'].map(c => c?.name).filter(n => typeof n === 'string') : [];
  const tags = genres.map(g => g.toLowerCase());
  const movie = type ? type === 'movie' : tags.some(g => /^(movies?|films?)$/.test(g));
  const series = type ? ['episode','series'].includes(type) : tags.some(g => /^(series|episode)$/.test(g));
  const description = meta?.['episodeDescription'] || meta?.['description'];
  return {
    id: row.file_path, title, date, recording: true, source: 'DVR',
    shelf: movie ? 'Movies' : series ? 'TV shows' : 'Recordings',
    subtitle: row.channel?.replace(/_+/g, ' ') || 'DVR', seconds: row.duration_seconds ?? 0,
    route: '/iptv/recordings', params: Number.isFinite(date) ? {show: title, at: date} : {show: title},
    episodic: type === 'episode' || !!meta?.['episodeTitle'] || !!meta?.['episodeNumber'],
    episode: [meta?.['seasonNumber'] && meta?.['episodeNumber'] ? 'S'+meta['seasonNumber']+' E'+meta['episodeNumber'] : '',
      typeof meta?.['episodeTitle'] === 'string' ? meta['episodeTitle'] : ''].filter(Boolean).join(' · '),
    genres, cast, description: typeof description === 'string' ? description : '',
    rating: typeof meta?.['rating'] === 'string' ? meta['rating'] : '',
    art: typeof image === 'string' && image.startsWith('data:image/') ? image : null,
    identity: movie ? String(meta?.['programId'] || meta?.['releaseYear'] || '') : ''
  };
}

// Some generic SH listings are single broadcasts rather than episodes.
// Only promote a whole title when at least one airing has episode metadata.
export function classifyRecordings(entries: Entry[]): Entry[] {
  const series = new Set(entries.filter(t=>t.episodic).map(t=>showKey(t.title)));
  return entries.map(t=>t.shelf === 'TV shows' && !series.has(showKey(t.title))
    ? {...t,shelf:'Recordings'} : t);
}

export function songEntry(track: MusicTrack): Entry {
  return {
    id: track.id, title: track.title, source: 'Music library', shelf: 'Music',
    subtitle: [track.artist, track.album].filter(Boolean).join(' · '),
    identity: JSON.stringify([showKey(track.artist || ''), showKey(track.album || '')]),
    art: track.artworkUrl, date: track.lastHeardMs, seconds: track.durationSeconds,
    route: '/music', params: {play: track.id}
  };
}

export interface Collection {
  key: string;
  title: string;
  shelf: Shelf;
  items: Entry[];
  art?: string | null;
  genres: string[];
}

// Only coalesce recordings of a title or copies of the same artist/album track.
// Channel, subscription and game names are display labels, never unique IDs.
export function consolidate(entries: Entry[]): Collection[] {
  const groups = new Map<string, Collection>();
  for (const item of entries) {
    const key = JSON.stringify([item.shelf, showKey(item.title),
      item.recording || item.shelf === 'Music' ? item.identity : [item.source, item.id]]);
    let group = groups.get(key);
    if (!group) {
      group = {key, title:item.title, shelf:item.shelf, items:[], genres:[]};
      groups.set(key, group);
    }
    if (group.items.some(t => t.id === item.id)) continue;
    group.items.push(item);
    group.art ||= item.art;
    for (const genre of item.genres ?? []) if (!group.genres.includes(genre)) group.genres.push(genre);
  }
  for (const group of groups.values()) group.items.sort((a,b) => (b.date || 0) - (a.date || 0));
  return [...groups.values()];
}
