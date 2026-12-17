/**
 * Shared naming for locally recorded media files (IPTV + radio).
 *
 * New format:  `<Show>__<Channel>_YYYYMMDD_HHMM.mp4|webm`
 *   - show and channel are joined by `__` (parts never contain `__`, so the
 *     boundary is unambiguous even when titles contain spaces/underscores);
 *     radio omits the channel: `<Station>_YYYYMMDD_HHMM.webm`
 *   - names are OPFS-safe: `/ \ : * ? " < > |` and control chars removed,
 *     whitespace collapsed to `_`, each part capped at 60 chars
 *
 * Legacy format still parsed for backward compatibility: `iptv-<epochMs>.mp4`.
 */

const ILLEGAL = /[/\\:*?"<>|\u0000-\u001f]/g;
const NEW_NAME = /^(.+?)_(\d{8})_(\d{4})\.(mp4|webm)$/;
const LEGACY_IPTV = /^iptv-(\d+)\.mp4$/;

/** Make one filename component OPFS-safe. Empty/blank → ''. */
export function sanitizeFileNamePart(input: string, maxLen = 60): string {
  const cleaned = String(input ?? '')
    .replace(ILLEGAL, ' ')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.\-]+|[_.\-]+$/g, '');
  return cleaned.slice(0, maxLen);
}

export interface RecordingNameParts {
  /** Show / program title (for radio: the station name). */
  show?: string;
  /** Channel or station name. */
  channel?: string;
  /** Recording start time — defaults to now. */
  date?: Date;
}

/**
 * Build a descriptive recording file name.
 * Example: `Good Morning America__KABC-DT_20260913_1430.mp4`
 */
export function buildRecordingFileName(parts: RecordingNameParts, ext: string): string {
  const d = parts.date ?? new Date();
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const stamp = `${y}${mo}${day}_${hh}${mi}`;
  const segments = [
    sanitizeFileNamePart(parts.show ?? ''),
    sanitizeFileNamePart(parts.channel ?? ''),
  ].filter(Boolean);
  const base = segments.length > 0 ? `${segments.join('__')}_${stamp}` : stamp;
  return `${base}.${ext}`;
}

export interface ParsedRecordingName {
  show: string;
  channel: string;
  /** Parsed start time (local). Epoch fallback for legacy names. */
  date: Date;
  /** True when the name carried show/channel metadata. */
  descriptive: boolean;
}

/**
 * Parse a recording file name back into its metadata. Handles the new
 * descriptive format, legacy `iptv-<epochMs>.mp4`, and anything else
 * (returns the raw stem as the show title with the file's own dates).
 */
export function parseRecordingFileName(
  name: string,
  fallbackDate: Date = new Date(0),
): ParsedRecordingName {
  const legacy = LEGACY_IPTV.exec(name);
  if (legacy) {
    const ts = Number(legacy[1]);
    return { show: '', channel: '', date: new Date(ts || fallbackDate.getTime()), descriptive: false };
  }
  const m = NEW_NAME.exec(name);
  if (m) {
    const [y, mo, day] = [m[2].slice(0, 4), m[2].slice(4, 6), m[2].slice(6, 8)];
    const [hh, mi] = [m[3].slice(0, 2), m[3].slice(2, 4)];
    const date = new Date(Number(y), Number(mo) - 1, Number(day), Number(hh), Number(mi));
    // head is `Show__Channel` or just `Show` (radio / no channel).
    const sep = m[1].indexOf('__');
    const show = sep < 0 ? m[1] : m[1].slice(0, sep);
    const channel = sep < 0 ? '' : m[1].slice(sep + 2);
    return { show, channel, date: isNaN(date.getTime()) ? fallbackDate : date, descriptive: true };
  }
  // Unrecognized: use the file's own timestamps.
  return { show: '', channel: '', date: fallbackDate, descriptive: false };
}
