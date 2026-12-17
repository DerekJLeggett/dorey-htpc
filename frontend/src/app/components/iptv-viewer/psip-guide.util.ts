import { LivePsipProgram } from '../../services/native-media.service';

/**
 * A guide row as the viewer draws it: the shell sends ISO strings, older
 * payloads sent `start_time`/`end_time`, and some sources send
 * `[year, month, day, hour, minute]` arrays.
 */
export interface GuideAiringLike {
  startTime?: string | null;
  endTime?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  title?: string | null;
}

function toMs(value: unknown): number | null {
  if (Array.isArray(value) && value.length >= 5) {
    const [year, month, day, hour, minute] = value as number[];
    const ms = Date.UTC(year, month - 1, day, hour, minute);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Start/end of one guide row in epoch ms, or null when either is unusable. */
export function airingBounds(row: GuideAiringLike): [number, number] | null {
  const start = toMs(row.startTime ?? row.start_time);
  const end = toMs(row.endTime ?? row.end_time);
  return start === null || end === null || end <= start ? null : [start, end];
}

/** The guide row covering `atMs`, or null when the guide has a gap there. */
export function guideAiringAt<T extends GuideAiringLike>(
  rows: readonly T[] | null | undefined,
  atMs: number,
): T | null {
  for (const row of rows ?? []) {
    const bounds = airingBounds(row);
    if (bounds && bounds[0] <= atMs && atMs < bounds[1]) {
      return row;
    }
  }
  return null;
}

/**
 * Words only, lower-cased. PSIP titles are often shortened ("Hacksaw Ridge"
 * against "Hacksaw Ridge (2016)") and sometimes prefixed with the syndicator
 * ("MOVIE: …"), so the comparison must survive cosmetic differences without
 * matching unrelated shows.
 */
export function normalizeAiringTitle(title: string | null | undefined): string {
  return (title ?? '')
    .toLowerCase()
    .replace(/\((?:19|20)\d{2}\)/g, ' ')
    .replace(/\b(?:movie|film|series|presents|special|the movie)\b:/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Does the station's PSIP "now" match the guide row covering the same moment?
 *
 * `agree`    — same programme (the guide's schedule and the mux concur).
 * `disagree` — the guide names a different programme; PSIP is authoritative
 *              for what the station is actually sending.
 * `unknown`  — nothing to compare (no PSIP yet, no guide row, no titles).
 */
export function psipAgreesWithGuide(
  psipNow: Pick<LivePsipProgram, 'title'> | null | undefined,
  rows: readonly GuideAiringLike[] | null | undefined,
  atMs: number,
): 'agree' | 'disagree' | 'unknown' {
  const psip = normalizeAiringTitle(psipNow?.title);
  if (!psip) {
    return 'unknown';
  }
  const airing = guideAiringAt(rows, atMs);
  const guide = normalizeAiringTitle(airing?.title);
  if (!guide) {
    return 'unknown';
  }
  if (psip === guide) {
    return 'agree';
  }
  // A shortened PSIP title is still the same programme; one shared word
  // ("the", "night") is not.
  const words = Math.min(psip.split(' ').length, guide.split(' ').length);
  if (words >= 2 && (psip.includes(guide) || guide.includes(psip))) {
    return 'agree';
  }
  return 'disagree';
}
