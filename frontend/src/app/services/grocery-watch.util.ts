import type { GroceryDealStatus } from '../models/kroger.model';

/**
 * "3 h ago", or "in 2 h" for a stamp that has not arrived.
 *
 * `now` is a parameter so the sentence is testable without a fake clock, and
 * because the two surfaces that draw it (the grocery page and About) must agree
 * about what the same stamp means.
 */
export function whenSentence(
  atMs: number,
  kind: 'ago' | 'due' = 'ago',
  now = Date.now(),
): string {
  const delta = kind === 'due' ? atMs - now : now - atMs;
  const size = Math.abs(delta);
  if (size < 60_000) return kind === 'due' ? 'any moment' : 'just now';
  const text =
    size < 3_600_000
      ? `${Math.round(size / 60_000)} min`
      : size < 86_400_000
        ? `${Math.round(size / 3_600_000)} h`
        : `${Math.round(size / 86_400_000)} day(s)`;
  if (kind === 'due') return delta <= 0 ? `due now (${text})` : `in ${text}`;
  return `${text} ago`;
}

/** How much there is to watch — the sentence that says a pass would find nothing. */
export function watchedLabel(watched: number): string {
  return watched ? `${watched} product(s) bought twice or more` : 'nothing bought twice yet';
}

/**
 * What the pass has done, in one sentence. "Off", "nothing has looked yet" and
 * "nothing is on offer" are three different answers, and a box that never ran a
 * pass is indistinguishable from one whose pass found no deals without stating
 * which it is.
 */
export function dealWatchLine(status: GroceryDealStatus | null, now = Date.now()): string {
  if (!status) return 'This build cannot say whether the box watches for deals.';
  if (status.envOff) {
    return 'This deployment runs with the background deal watch switched off (THEDOREY_GROCERY_DEALS=0), so a pass cannot run here.';
  }
  const watched = watchedLabel(status.watched);
  if (!status.enabled) {
    const last =
      status.lastPassMs === null
        ? 'it has not run on this box'
        : `the last pass was ${whenSentence(status.lastPassMs, 'ago', now)}`;
    return `The background deal watch is off — ${last}. ${watched}.`;
  }
  if (status.lastPassMs === null) {
    return `The deal watch runs every ${status.hours} h in the background and has not checked yet on this install. ${watched}.`;
  }
  const next =
    status.nextDueMs === null ? '' : `, next ${whenSentence(status.nextDueMs, 'due', now)}`;
  return `Last checked ${whenSentence(status.lastPassMs, 'ago', now)}, every ${status.hours} h${next}. ${watched}.`;
}

/** The pill beside the row: a deployment veto is not the same state as off. */
export function dealWatchPill(status: GroceryDealStatus): string {
  if (status.envOff) return 'off by deployment';
  return status.enabled ? `on · every ${status.hours} h` : 'off';
}
