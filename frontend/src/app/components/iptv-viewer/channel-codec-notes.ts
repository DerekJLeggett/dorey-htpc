/**
 * What the player learned about a channel's codecs, remembered for the grid.
 *
 * There is no codec probe any more (the monthly one lived in the retired
 * central API), so the only source of truth is what happened the last time the
 * channel was PLAYED: hls.js either took the stream as it is, or the engine
 * dropped an AC-3/E-AC-3 audio PID or an MPEG-2 video PID and the channel had
 * to be converted. A grid that knows that can say so BEFORE the viewer waits
 * through a conversion — "MPEG-2 → H.264" on the row — which is the difference
 * between "this channel is broken" and "this channel is being re-encoded".
 *
 * The note is CLEARED the next time the channel plays directly, so a head-end
 * that switches to H.264 fixes its own badge; and it expires, because a channel
 * that has not been played in months should not wear last quarter's label.
 */

export const CHANNEL_CODEC_STORE_KEY = 'iptv_channel_codecs';

/** Channels that most recently played AS-IS, beating a stale probe note. */
export const CHANNEL_CODEC_DIRECT_KEY = 'iptv_channel_codec_direct';

/** A note older than this is dropped rather than shown as current. */
export const CHANNEL_CODEC_NOTE_TTL_MS = 90 * 24 * 3600 * 1000;
const MAX_ENTRIES = 300;

/** `audio` = the sound had to be re-encoded; `video` = the picture did. */
export type ConversionKind = 'audio' | 'video';

export interface ChannelCodecNote {
  kind: ConversionKind;
  /** The source codec as the player saw it ("ac-3", "mpeg2video"), if known. */
  codec: string | null;
  /** When the conversion last happened. */
  atMs: number;
}

export interface CodecNoteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** localStorage in a real browser, null where it is unavailable (private mode). */
export function defaultCodecNoteStorage(): CodecNoteStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function codecNoteKey(channel: {
  stationId?: string | null;
  channelName?: string | null;
}): string {
  const id = String(channel.stationId ?? '').trim();
  if (id) { return id; }
  return String(channel.channelName ?? '').trim();
}

function readAll(storage: CodecNoteStorage | null | undefined): Record<string, ChannelCodecNote> {
  if (!storage) { return {}; }
  let raw: string | null = null;
  try { raw = storage.getItem(CHANNEL_CODEC_STORE_KEY); } catch { return {}; }
  if (!raw) { return {}; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return {}; }
    const out: Record<string, ChannelCodecNote> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const note = value as Partial<ChannelCodecNote> | null;
      if (!note || (note.kind !== 'audio' && note.kind !== 'video')) { continue; }
      const atMs = Number(note.atMs);
      if (!Number.isFinite(atMs)) { continue; }
      out[key] = {
        kind: note.kind,
        codec: typeof note.codec === 'string' && note.codec ? note.codec : null,
        atMs,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(
  storage: CodecNoteStorage | null | undefined,
  notes: Record<string, ChannelCodecNote>,
): void {
  if (!storage) { return; }
  try { storage.setItem(CHANNEL_CODEC_STORE_KEY, JSON.stringify(notes)); } catch { /* private mode */ }
}

/** Every live note, keyed by channel. Expired entries are dropped on read. */
export function readChannelCodecNotes(
  storage: CodecNoteStorage | null | undefined,
  nowMs: number = Date.now(),
): Record<string, ChannelCodecNote> {
  const all = readAll(storage);
  const live: Record<string, ChannelCodecNote> = {};
  for (const [key, note] of Object.entries(all)) {
    if (nowMs - note.atMs <= CHANNEL_CODEC_NOTE_TTL_MS) { live[key] = note; }
  }
  return live;
}

export function readChannelCodecNote(
  storage: CodecNoteStorage | null | undefined,
  channel: { stationId?: string | null; channelName?: string | null },
  nowMs: number = Date.now(),
): ChannelCodecNote | null {
  const key = codecNoteKey(channel);
  if (!key) { return null; }
  return readChannelCodecNotes(storage, nowMs)[key] ?? null;
}

/** Record that this channel had to be converted (keeps the newest entry set bounded). */
export function saveChannelCodecNote(
  storage: CodecNoteStorage | null | undefined,
  channel: { stationId?: string | null; channelName?: string | null },
  kind: ConversionKind,
  codec: string | null,
  nowMs: number = Date.now(),
): void {
  const key = codecNoteKey(channel);
  if (!storage || !key) { return; }
  const notes = readChannelCodecNotes(storage, nowMs);
  delete notes[key];
  notes[key] = { kind, codec: codec ? codec.trim().toLowerCase() : null, atMs: nowMs };
  const keys = Object.keys(notes);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) {
    delete notes[stale];
  }
  writeAll(storage, notes);
}

/**
 * Drop the note for a channel — it just played directly, so whatever the badge
 * said is no longer true.
 */
export function clearChannelCodecNote(
  storage: CodecNoteStorage | null | undefined,
  channel: { stationId?: string | null; channelName?: string | null },
  nowMs: number = Date.now(),
): void {
  const key = codecNoteKey(channel);
  if (!storage || !key) { return; }
  const notes = readChannelCodecNotes(storage, nowMs);
  if (!(key in notes)) { return; }
  delete notes[key];
  writeAll(storage, notes);
}

/** Human name for a codec id as the player reports it. */
export function codecDisplayName(codec: string | null | undefined): string {
  const c = String(codec ?? '').trim().toLowerCase();
  if (!c) { return ''; }
  if (/^(ac-3|ac3)/.test(c)) { return 'AC-3'; }
  if (/^(ec-3|eac3)/.test(c)) { return 'E-AC-3'; }
  if (/^(mp2v|mpeg2video)/.test(c)) { return 'MPEG-2'; }
  if (/^(mp4v|mpeg4)/.test(c)) { return 'MPEG-4'; }
  return c.toUpperCase();
}

/**
 * Remember that this channel played directly, so a PROBED note (the shell's
 * ahead-of-time probe, which is a fact about the stream rather than about this
 * engine) stops being shown until the probe refreshes it.
 */
export function markChannelDirect(
  storage: CodecNoteStorage | null | undefined,
  channel: { stationId?: string | null; channelName?: string | null },
  nowMs: number = Date.now(),
): void {
  const key = codecNoteKey(channel);
  if (!storage || !key) { return; }
  const marks = readDirectMarks(storage, nowMs);
  marks[key] = nowMs;
  const keys = Object.keys(marks);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) {
    delete marks[stale];
  }
  try { storage.setItem(CHANNEL_CODEC_DIRECT_KEY, JSON.stringify(marks)); } catch { /* private mode */ }
}

/** The channel is being converted again: its direct-play mark is stale. */
export function clearChannelDirect(
  storage: CodecNoteStorage | null | undefined,
  channel: { stationId?: string | null; channelName?: string | null },
  nowMs: number = Date.now(),
): void {
  const key = codecNoteKey(channel);
  if (!storage || !key) { return; }
  const marks = readDirectMarks(storage, nowMs);
  if (!(key in marks)) { return; }
  delete marks[key];
  try { storage.setItem(CHANNEL_CODEC_DIRECT_KEY, JSON.stringify(marks)); } catch { /* private mode */ }
}

/** When each channel last played directly (ms), keyed like the notes. */
export function readDirectMarks(
  storage: CodecNoteStorage | null | undefined,
  nowMs: number = Date.now(),
): Record<string, number> {
  if (!storage) { return {}; }
  let raw: string | null = null;
  try { raw = storage.getItem(CHANNEL_CODEC_DIRECT_KEY); } catch { return {}; }
  if (!raw) { return {}; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return {}; }
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const atMs = Number(value);
      if (Number.isFinite(atMs) && atMs > 0 && nowMs - atMs <= CHANNEL_CODEC_NOTE_TTL_MS) {
        out[key] = atMs;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * The shell's ahead-of-time probe, as the `iptv_stream_codecs` document.
 *
 * Unanswered probes never reach here, and the shell also records a `direct`
 * marker for a stream it found playable — that is its own bookkeeping (it
 * stops the next probe pass re-reading the same feed), not a badge, so it is
 * dropped. Everything is shape-checked: a corrupt document must leave the grid
 * exactly as it was.
 */
export function readProbedCodecNotes(
  raw: unknown,
  nowMs: number = Date.now(),
): Record<string, ChannelCodecNote> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return {}; }
  const out: Record<string, ChannelCodecNote> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const note = value as Partial<ChannelCodecNote> | null;
    if (!note || (note.kind !== 'audio' && note.kind !== 'video')) { continue; }
    const atMs = Number(note.atMs);
    if (!Number.isFinite(atMs) || nowMs - atMs > CHANNEL_CODEC_NOTE_TTL_MS) { continue; }
    out[key] = {
      kind: note.kind,
      codec: typeof note.codec === 'string' && note.codec ? note.codec.trim().toLowerCase() : null,
      atMs,
    };
  }
  return out;
}

/**
 * The shell's PROBED video codec for a channel, when it is one this engine
 * cannot demux (`mpeg2video`, said by the probe that read the stream itself).
 *
 * The player uses this to skip the direct attempt entirely: hls.js drops an
 * MPEG-2 PID silently, so the only signal is a fragment that parsed to an
 * audio-only init segment — which costs a black screen and, on a slow
 * transport (a LAN tab reads media through the shell's IPC bridge), can take
 * longer than the stall watchdog's patience. A fresh probe is a fact about the
 * STREAM rather than about this engine, so it answers before the first
 * fragment has arrived.
 *
 * Only PROBED notes count here: an observed note is this engine's own history
 * with the channel, which the init-segment path already handles reactively.
 * Returns null when the probe says nothing, or when it names no codec (a note
 * without a codec still means "video has to be converted", so the caller gets
 * an empty string rather than null — see the return contract below).
 */
export function probedVideoConversion(
  probed: Record<string, ChannelCodecNote>,
  channel: { stationId?: string | null; channelName?: string | null },
): { needsConversion: boolean; codec: string | null } {
  const note = probed[codecNoteKey(channel)];
  if (!note || note.kind !== 'video') { return { needsConversion: false, codec: null }; }
  return { needsConversion: true, codec: note.codec };
}

/**
 * The map the grid renders: what the player OBSERVED beats a probe, a direct
 * play beats a probe that has not been refreshed since, and otherwise the
 * probe answers before the channel is ever opened.
 */
export function mergeCodecNotes(
  observed: Record<string, ChannelCodecNote>,
  probed: Record<string, ChannelCodecNote>,
  direct: Record<string, number>,
): Record<string, ChannelCodecNote> {
  const out: Record<string, ChannelCodecNote> = {};
  const keys = new Set([
    ...Object.keys(observed), ...Object.keys(probed), ...Object.keys(direct),
  ]);
  for (const key of keys) {
    const seen = observed[key];
    const played = direct[key] ?? 0;
    const probe = probed[key];
    if (seen && seen.atMs >= played) {
      out[key] = seen;
      continue;
    }
    if (played > 0 && (!probe || played > probe.atMs)) { continue; }
    if (probe) { out[key] = probe; }
  }
  return out;
}

/**
 * The grid chip for a note: `"AC-3 → AAC"` / `"MPEG-2 → H.264"`, and
 * `"Audio → AAC"` when the dropped PID never named its codec (a free feed's
 * master playlist often declares no `CODECS` at all, so there is nothing to
 * name). Empty when there is nothing to say.
 */
export function conversionBadgeLabel(note: ChannelCodecNote | null | undefined): string {
  // A `direct` marker is not a note a caller should hold; be safe anyway.
  if (!note || (note.kind as string) === 'direct') { return ''; }
  const target = note.kind === 'video' ? 'H.264' : 'AAC';
  const source = codecDisplayName(note.codec) || (note.kind === 'video' ? 'Video' : 'Audio');
  return `${source} → ${target}`;
}
