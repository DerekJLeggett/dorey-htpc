/**
 * Remembered audio-rendition choice, per channel.
 *
 * A channel that broadcasts several `EXT-X-MEDIA` audio tracks (two languages,
 * a commentary feed) should come back to the one the viewer picked last time —
 * re-picking it on every tune is the sort of thing that makes a player feel
 * like it forgot. The choice is stored in localStorage, keyed by station id,
 * because it belongs to the VIEWER's tab and not to the app's profile store
 * (a LAN tab and the TV may legitimately want different languages).
 *
 * Indexes are hls.js's own rendition indexes. A channel whose manifest changed
 * since (one track removed) can hand back an index that no longer exists, so
 * the caller must clamp against the live `audioTracks` length rather than
 * trusting the number.
 */

export const AUDIO_RENDITION_STORE_KEY = 'iptv_audio_rendition';

/** Entries kept before the oldest are dropped — the catalog has ~30k stations. */
const MAX_ENTRIES = 300;

/** The slice of `Storage` this needs (a Map-backed fake in tests). */
export interface RenditionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Identity used as the map key: the catalog station id, else its name. */
export function channelRenditionKey(channel: {
  stationId?: string | null;
  channelName?: string | null;
}): string {
  const id = String(channel.stationId ?? '').trim();
  if (id) { return id; }
  return String(channel.channelName ?? '').trim();
}

function readMap(storage: RenditionStorage | null | undefined): Record<string, number> {
  if (!storage) { return {}; }
  let raw: string | null = null;
  try { raw = storage.getItem(AUDIO_RENDITION_STORE_KEY); } catch { return {}; }
  if (!raw) { return {}; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return {}; }
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const index = Number(value);
      if (Number.isInteger(index) && index >= 0) { out[key] = index; }
    }
    return out;
  } catch {
    return {};
  }
}

/** The stored rendition index for a channel, or null when it has none. */
export function readAudioRendition(
  storage: RenditionStorage | null | undefined,
  channel: { stationId?: string | null; channelName?: string | null },
  trackCount: number,
): number | null {
  const key = channelRenditionKey(channel);
  if (!key) { return null; }
  const stored = readMap(storage)[key];
  if (stored === undefined) { return null; }
  // A rendition that is gone (the head-end dropped a language) must not select
  // a track that does not exist.
  if (trackCount > 0 && stored >= trackCount) { return null; }
  return stored;
}

/** Store the viewer's choice for this channel. */
export function saveAudioRendition(
  storage: RenditionStorage | null | undefined,
  channel: { stationId?: string | null; channelName?: string | null },
  index: number,
): void {
  if (!storage || !Number.isInteger(index) || index < 0) { return; }
  const key = channelRenditionKey(channel);
  if (!key) { return; }
  const map = readMap(storage);
  // Re-insert so a re-picked channel is the most recent entry (JS keeps string
  // key insertion order), then trim the oldest past the bound.
  delete map[key];
  map[key] = index;
  const keys = Object.keys(map);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) {
    delete map[stale];
  }
  try { storage.setItem(AUDIO_RENDITION_STORE_KEY, JSON.stringify(map)); } catch { /* private mode */ }
}

/** localStorage in a real browser, null where it is unavailable (private mode). */
export function defaultRenditionStorage(): RenditionStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
