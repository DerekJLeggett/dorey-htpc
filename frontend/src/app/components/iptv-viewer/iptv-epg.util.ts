/**
 * Pure guide helpers for the IPTV viewer's EPG grid and playback links.
 * Kept free of Angular so the date and merge rules can be tested alone.
 */
import type { EpgEntry } from '../../models/epg-entry.model';

export interface EpgSlot {
  utc: Date;
  label: string;
}

export interface MergedShowSlot {
  show: EpgEntry | null;
  startSlot: string;
  colspan: number;
}

/** Parse a guide timestamp as UTC; invalid or empty input becomes the epoch. */
export function parseGuideUtc(dateStr: unknown): Date {
  if (typeof dateStr !== 'string' || !dateStr.trim()) {
    return new Date(0);
  }
  return new Date(dateStr.trim());
}

/** Server time (UTC array or string) as a Date for local rendering. */
export function parseGuideDate(val: unknown): Date {
  if (Array.isArray(val) && val.length >= 5) {
    return new Date(Date.UTC(val[0], val[1] - 1, val[2], val[3], val[4]));
  }
  if (typeof val === 'string') {
    const isoMatch = val.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/);
    if (isoMatch) {
      const parts = val.split(/[-T:]/).map(Number);
      const [year, month, day, hour, minute] = parts;
      const second = parts.length > 5 ? parts[5] : 0;
      return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    }
    const date = new Date(val);
    if (!isNaN(date.getTime())) {
      return date;
    }
  }
  return new Date(val as string);
}

function toIsoString(val: unknown): unknown {
  if (Array.isArray(val) && val.length >= 5) {
    const [year, month, day, hour, minute] = val;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;
  }
  return val;
}

/** Normalize UTC-array times to ISO strings, then drop duplicate airings. */
export function normalizeEpgTimeline(entries: readonly EpgEntry[]): EpgEntry[] {
  const seen = new Set<string>();
  const out: EpgEntry[] = [];
  for (const raw of entries as any[]) {
    const entry = {
      ...raw,
      start_time: toIsoString(raw.start_time ?? raw.startTime),
      end_time: toIsoString(raw.end_time ?? raw.endTime),
      startTime: toIsoString(raw.startTime ?? raw.start_time),
      endTime: toIsoString(raw.endTime ?? raw.end_time),
    };
    const start = entry.start_time ?? entry.startTime ?? '';
    const end = entry.end_time ?? entry.endTime ?? '';
    const title = entry.title ?? '';
    const key = `${start}|${end}|${title}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** Merge a station's airings into half-hour grid cells with colspan. */
export function mergeShowSlots(
  slots: readonly EpgSlot[],
  timeline: readonly EpgEntry[],
): MergedShowSlot[] {
  const merged: MergedShowSlot[] = [];
  let i = 0;
  while (i < slots.length) {
    const slot = slots[i];
    const slotStart = slot.utc;
    const slotEnd = new Date(slotStart.getTime() + 30 * 60 * 1000);
    const show = timeline.find((entry: any) => {
      const showStart = parseGuideUtc(entry.start_time ?? entry.startTime ?? '');
      const showEnd = parseGuideUtc(entry.end_time ?? entry.endTime ?? '');
      return showStart < slotEnd && showEnd > slotStart;
    });
    if (show) {
      const showStart = parseGuideUtc((show as any).start_time ?? (show as any).startTime ?? '');
      const showEnd = parseGuideUtc((show as any).end_time ?? (show as any).endTime ?? '');
      let colspan = 0;
      let j = i;
      while (j < slots.length) {
        const segStart = slots[j].utc;
        const segEnd = new Date(segStart.getTime() + 30 * 60 * 1000);
        if (showStart < segEnd && showEnd > segStart) {
          colspan++;
          j++;
        } else {
          break;
        }
      }
      merged.push({ show, startSlot: slot.label, colspan });
      i += colspan;
    } else {
      merged.push({ show: null, startSlot: slot.label, colspan: 1 });
      i++;
    }
  }
  return merged;
}

/** Build an embedded YouTube URL, or null when the URL is not a video link. */
export function buildGuideYouTubeEmbed(
  url: string,
  privacy: boolean,
  origin: string,
): string | null {
  const params = new URLSearchParams({
    autoplay: '1',
    modestbranding: '1',
    rel: '0',
    iv_load_policy: '3',
    disablekb: '1',
    playsinline: '1',
    enablejsapi: '1',
    origin,
  });
  const domain = privacy ? 'https://www.youtube-nocookie.com' : 'https://www.youtube.com';

  const watchMatch = url.match(/[?&]v=([^&]+)/);
  if (watchMatch && watchMatch[1]) {
    return `${domain}/embed/${watchMatch[1]}?${params.toString()}`;
  }

  const shortMatch = url.match(/youtu\.be\/([^?&]+)/);
  if (shortMatch && shortMatch[1]) {
    return `${domain}/embed/${shortMatch[1]}?${params.toString()}`;
  }

  const embedMatch = url.match(/\/embed\/([^?&]+)/);
  if (embedMatch && embedMatch[1]) {
    return `${domain}/embed/${embedMatch[1]}?${params.toString()}`;
  }

  const livePath = url.match(/\/live\/([^?&]+)/);
  if (livePath && livePath[1]) {
    return `${domain}/embed/${livePath[1]}?${params.toString()}`;
  }

  const listMatch = url.match(/[?&]list=([^&]+)/);
  if (listMatch && listMatch[1]) {
    const qs = new URLSearchParams(params);
    qs.set('list', listMatch[1]);
    return `${domain}/embed/videoseries?${qs.toString()}`;
  }

  const channelMatch = url.match(/[?&]channel=([^&]+)/);
  if (channelMatch && channelMatch[1]) {
    return `${domain}/embed/live_stream?channel=${channelMatch[1]}&${params.toString()}`;
  }

  return null;
}
