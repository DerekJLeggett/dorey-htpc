import type { EntityQuoteProgress } from './native-media.service';

/**
 * How long a quote backfill can go without asking anything before it looks
 * stuck rather than busy.
 *
 * A turn is one SOURCE and takes seconds on a GPU box to a couple of minutes on
 * a CPU-only one (bench 2026-11-03: ~2 minutes a source once the prompt stopped
 * sending whole articles), so an hour of silence is not a slow queue — it is a
 * model that is down, a worker thread that died, or every source stamped. The
 * page says so, because "N mentions still need a quote" cannot tell those apart
 * from an index that is quietly working through them.
 */
export const QUOTE_STALL_MS = 60 * 60 * 1000;

/** Has the backfill gone quiet with work still queued? */
export function quoteBackfillStalled(progress: EntityQuoteProgress | null, now: number): boolean {
  if (!progress || progress.missing <= 0) {
    return false;
  }
  // Never asked at all is a different sentence (a fresh install), not a stall.
  return progress.asked > 0 && progress.lastMs > 0 && now - progress.lastMs > QUOTE_STALL_MS;
}

/** "just now" / "6 min ago" / "3 h ago" — one phrasing for every surface. */
export function timeAgo(ms: number, now: number): string {
  if (!ms) {
    return '';
  }
  const secs = Math.max(0, Math.round((now - ms) / 1000));
  if (secs < 90) {
    return 'just now';
  }
  const mins = Math.round(secs / 60);
  if (mins < 90) {
    return `${mins} min ago`;
  }
  return `${Math.round(mins / 60)} h ago`;
}
