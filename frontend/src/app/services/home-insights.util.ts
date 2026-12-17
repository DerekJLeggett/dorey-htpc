/**
 * Pure aggregation for the home dashboard.
 *
 * The home page is charts over what the shell already indexed — the recording
 * library, the song library, the podcast pipeline, the DVR queue and the entity
 * index. None of that math belongs in a template, and none of it needs a
 * browser: every function here takes plain rows and answers plain numbers, so
 * the bars can be tested without a shell.
 */

/** One capture row, as `recordings_list` serializes it (snake_case). */
export interface CaptureRow {
  file_path: string;
  kind: string;
  title: string | null;
  channel: string | null;
  genre: string | null;
  started_at: string;
  duration_seconds: number | null;
  size_bytes: number | null;
  container: string | null;
  status: string | null;
  error: string | null;
}

/** One song, as `music_tracks_list` serializes it. */
export interface SongRow {
  artist: string;
  title: string;
  durationSeconds: number;
}

/** One subscribed episode's pipeline state (`transcriptState` is the one read). */
export interface EpisodeStateRow {
  transcriptState: string;
}

/** One DVR row's status. */
export interface DvrStateRow {
  status: string;
}

/** One day of the entity index's own history. */
export interface IndexDay {
  dayStartMs: number;
  analysed: number;
}

/** A column in a per-day chart. `hours` is 0 for counts-only series. */
export interface DailyPoint {
  key: string;
  /** Weekday (or date) for the axis, short enough to sit under a column. */
  label: string;
  dayStartMs: number;
  count: number;
  hours: number;
}

/** A ranked horizontal bar: one show, channel, genre or artist. */
export interface RankedBar {
  name: string;
  count: number;
  hours: number;
}

/** A slice of a stacked pipeline bar. */
export type SliceTone = 'ok' | 'busy' | 'idle' | 'bad';

export interface StateSlice {
  label: string;
  tone: SliceTone;
  count: number;
}

const DAY_MS = 86_400_000;

/** Local midnight, so "today" matches the clock in the column's label. */
export function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function dayKey(dayStartMs: number): string {
  const date = new Date(dayStartMs);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/**
 * Captures per local day for the last `days`, oldest first.
 *
 * A day with nothing on it is a ZERO column and not a missing one: a gap in a
 * library is the interesting shape, and dropping empty days would draw a
 * month of silence as a busy week.
 */
export function dailyActivity(
  rows: readonly CaptureRow[],
  days = 14,
  now = Date.now(),
): DailyPoint[] {
  const today = startOfDay(now);
  const byDay = new Map<number, DailyPoint>();
  const out: DailyPoint[] = [];
  for (let i = Math.max(1, days) - 1; i >= 0; i--) {
    const dayStartMs = today - i * DAY_MS;
    const point: DailyPoint = {
      key: dayKey(dayStartMs),
      label: new Date(dayStartMs).toLocaleDateString(undefined, { weekday: 'short' }),
      dayStartMs,
      count: 0,
      hours: 0,
    };
    out.push(point);
    byDay.set(dayStartMs, point);
  }
  for (const row of rows) {
    const started = Date.parse(row.started_at ?? '');
    if (!Number.isFinite(started)) {
      continue;
    }
    const point = byDay.get(startOfDay(started));
    if (!point) {
      continue;
    }
    point.count += 1;
    point.hours += Math.max(0, row.duration_seconds ?? 0) / 3600;
  }
  return out;
}

/**
 * How many days the activity charts must span to CONTAIN the library.
 *
 * A fixed 14 days drew an empty chart for a library whose only captures were a
 * fortnight old, while the tiles above it counted them — which reads as a
 * broken chart rather than a quiet fortnight. The window grows back to the
 * newest capture and is capped, so a dormant library still looks dormant.
 */
export function activityWindowDays(
  rows: readonly CaptureRow[],
  now = Date.now(),
  base = 14,
  cap = 90,
): number {
  const today = startOfDay(now);
  let newest = 0;
  for (const row of rows) {
    const started = Date.parse(row.started_at ?? '');
    if (!Number.isFinite(started)) {
      continue;
    }
    const day = startOfDay(started);
    if (day <= today && day > newest) {
      newest = day;
    }
  }
  if (!newest) {
    return base;
  }
  const days = Math.round((today - newest) / DAY_MS) + 1;
  return Math.min(cap, Math.max(base, days));
}

/** Count, screen time and bytes over the whole library. */
export function libraryTotals(rows: readonly CaptureRow[]): {
  captures: number;
  hours: number;
  bytes: number;
  failed: number;
  channels: number;
} {
  let hours = 0;
  let bytes = 0;
  let failed = 0;
  const channels = new Set<string>();
  for (const row of rows) {
    hours += Math.max(0, row.duration_seconds ?? 0) / 3600;
    bytes += Math.max(0, row.size_bytes ?? 0);
    if (row.status === 'failed' || row.status === 'interrupted') {
      failed += 1;
    }
    const channel = (row.channel ?? '').trim();
    if (channel) {
      channels.add(channel.toLowerCase());
    }
  }
  return { captures: rows.length, hours, bytes, failed, channels: channels.size };
}

/**
 * The top `limit` values of one field, by capture count (screen time breaks a
 * tie). Blank values are dropped instead of becoming an "unknown" bar: a show
 * with no title is not a thing the user can read anything from.
 */
export function topBy(
  rows: readonly CaptureRow[],
  field: 'title' | 'channel' | 'genre',
  limit = 6,
): RankedBar[] {
  const found = new Map<string, RankedBar>();
  for (const row of rows) {
    const raw = (field === 'title' ? row.title : field === 'channel' ? row.channel : row.genre) ?? '';
    const name = raw.trim();
    if (!name) {
      continue;
    }
    // Case-insensitive grouping with the first spelling kept, so one channel
    // does not split into "ION Plus" and "ion plus".
    const key = name.toLowerCase();
    const bar = found.get(key) ?? { name, count: 0, hours: 0 };
    bar.count += 1;
    bar.hours += Math.max(0, row.duration_seconds ?? 0) / 3600;
    found.set(key, bar);
  }
  return [...found.values()]
    .sort((a, b) => b.count - a.count || b.hours - a.hours || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, limit));
}

/** Artists by number of songs the library holds, then by airings heard. */
export function topArtists(
  tracks: readonly (SongRow & { heardCount?: number })[],
  limit = 6,
): RankedBar[] {
  const found = new Map<string, RankedBar>();
  for (const track of tracks) {
    const name = (track.artist ?? '').trim() || 'Unknown artist';
    const key = name.toLowerCase();
    const bar = found.get(key) ?? { name, count: 0, hours: 0 };
    bar.count += 1;
    bar.hours += Math.max(0, track.durationSeconds ?? 0) / 3600;
    found.set(key, bar);
  }
  return [...found.values()]
    .sort((a, b) => b.count - a.count || b.hours - a.hours || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, limit));
}

/**
 * The podcast pipeline, as one stacked bar: a downloaded episode moves
 * pending → running → done, and a failure is its own slice because a capture
 * that can never finish is what the page exists to show.
 */
export function podcastSlices(episodes: readonly EpisodeStateRow[]): StateSlice[] {
  const counts = { done: 0, running: 0, pending: 0, failed: 0 };
  for (const episode of episodes) {
    const state = (episode.transcriptState ?? '').trim().toLowerCase();
    if (state === 'done') {
      counts.done += 1;
    } else if (state === 'running') {
      counts.running += 1;
    } else if (state === 'failed') {
      counts.failed += 1;
    } else {
      counts.pending += 1;
    }
  }
  return [
    { label: 'Transcribed', tone: 'ok' as const, count: counts.done },
    { label: 'Transcribing', tone: 'busy' as const, count: counts.running },
    { label: 'Waiting', tone: 'idle' as const, count: counts.pending },
    { label: 'Failed', tone: 'bad' as const, count: counts.failed },
  ].filter((slice) => slice.count > 0);
}

/** The DVR queue, as one stacked bar. Unknown statuses are ignored. */
export function dvrSlices(rows: readonly DvrStateRow[]): StateSlice[] {
  const buckets: Record<string, StateSlice> = {
    scheduled: { label: 'Scheduled', tone: 'idle', count: 0 },
    recording: { label: 'Recording', tone: 'busy', count: 0 },
    completed: { label: 'Recorded', tone: 'ok', count: 0 },
    failed: { label: 'Failed', tone: 'bad', count: 0 },
    interrupted: { label: 'Interrupted', tone: 'bad', count: 0 },
    missed: { label: 'Missed', tone: 'bad', count: 0 },
    cancelled: { label: 'Cancelled', tone: 'idle', count: 0 },
  };
  for (const row of rows) {
    const bucket = buckets[(row.status ?? '').trim().toLowerCase()];
    if (bucket) {
      bucket.count += 1;
    }
  }
  return Object.values(buckets).filter((slice) => slice.count > 0);
}

/** The entity index's last days, oldest first, zero-filled like the capture chart. */
export function indexTrend(history: readonly IndexDay[]): DailyPoint[] {
  return [...history]
    .filter((day) => Number.isFinite(day.dayStartMs))
    .sort((a, b) => a.dayStartMs - b.dayStartMs)
    .map((day) => ({
      key: dayKey(startOfDay(day.dayStartMs)),
      label: new Date(day.dayStartMs).toLocaleDateString(undefined, { weekday: 'short' }),
      dayStartMs: startOfDay(day.dayStartMs),
      count: Math.max(0, day.analysed),
      hours: 0,
    }));
}

/** The largest count in a series, floored at 1 so a chart never divides by 0. */
export function maxCount(rows: readonly { count: number }[]): number {
  return Math.max(1, ...rows.map((row) => row.count));
}

/** Total count across a series. */
export function sumCount(rows: readonly { count: number }[]): number {
  return rows.reduce((total, row) => total + row.count, 0);
}

/**
 * `value` as a percentage of `max`, clamped and floored to 2 for a non-zero
 * value so one capture beside a busy week is still a visible mark.
 */
export function sharePercent(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const top = Number.isFinite(max) && max > 0 ? max : 1;
  return Math.min(100, Math.max(2, (value / top) * 100));
}

/** "0 h", "48 min", "1.5 h", "1,204 h". */
export function formatHours(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) {
    return '0 h';
  }
  if (hours < 1) {
    return `${Math.round(hours * 60)} min`;
  }
  if (hours < 100) {
    return `${hours.toFixed(1)} h`;
  }
  return `${Math.round(hours).toLocaleString()} h`;
}

/** "512 MB", "1.4 GB": binary units, one decimal below 10. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1);
  return `${rounded} ${units[unit]}`;
}

/** One failed capture's own cause, as the shell's signature table answered it. */
export interface FailureCauseRow {
  cause: string | null;
  stoppedOutside: boolean;
}

/** A row of the entity index, as `entities_list` serializes it. */
export interface EntitySummaryRow {
  kind: string;
  category: string | null;
  mentions: number;
  sources: number;
}

/**
 * Captures that did NOT finish, per day — the same buckets as the activity
 * chart, so the two columns line up under one axis.
 */
export function failureActivity(
  rows: readonly CaptureRow[],
  days = 14,
  now = Date.now(),
): DailyPoint[] {
  return dailyActivity(
    rows.filter((row) => {
      const status = (row.status ?? '').trim().toLowerCase();
      return status === 'failed' || status === 'interrupted';
    }),
    days,
    now,
  );
}

/**
 * Failures grouped by the shell's OWN sentence for them (`failure_analysis`:
 * the rules first, a stored post-mortem second). This only counts what it
 * answered — re-matching the error text here is exactly how the page and the
 * library row start disagreeing about one failure.
 */
export function causeBuckets(causes: readonly FailureCauseRow[]): RankedBar[] {
  const found = new Map<string, RankedBar>();
  for (const row of causes) {
    const label =
      (row.cause ?? '').trim() ||
      (row.stoppedOutside ? 'Stopped from outside the app' : 'No known cause yet');
    const bar = found.get(label) ?? { name: label, count: 0, hours: 0 };
    bar.count += 1;
    found.set(label, bar);
  }
  return [...found.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
}

/**
 * A cause sentence cut to what a bar can show. Presentation only: the full
 * sentence stays the bar's tooltip, so nothing is lost and no wording changes.
 */
export function shortLabel(text: string, max = 48): string {
  const clean = (text ?? '').trim().replace(/\s+/g, ' ');
  if (clean.length <= max) {
    return clean;
  }
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  const kept = (space > 12 ? cut.slice(0, space) : cut).replace(/[.,;:]$/, '');
  return `${kept}…`;
}

/**
 * The entity index by category — `Automobile`, `Person`, `Organisation` — with
 * an entity nothing has filed yet grouped under its KIND, which is the
 * entities page's own fallback rather than an invented category.
 */
export function categoryBuckets(
  rows: readonly EntitySummaryRow[],
  limit = 8,
): RankedBar[] {
  const found = new Map<string, RankedBar>();
  for (const row of rows) {
    const category = (row.category ?? '').trim();
    const kind = (row.kind ?? '').trim();
    const name =
      category || (kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Uncategorised');
    const key = name.toLowerCase();
    const bar = found.get(key) ?? { name, count: 0, hours: 0 };
    bar.count += 1;
    found.set(key, bar);
  }
  return [...found.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, limit));
}

/** "just now", "4 min ago", "3 h ago", "2 d ago". */
export function relativeAge(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '';
  }
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours} h ago`;
  }
  return `${Math.round(hours / 24)} d ago`;
}
