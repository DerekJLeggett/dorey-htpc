/**
 * When a guide left on screen has to be re-read.
 *
 * The slot row rolls forward on its own — the viewer's `epgHalfHours` reads its
 * wall-clock signal — but the ROWS behind it were fetched once and cover
 * `[loadedAt, loadedAt + loadedHours]`. Once the visible window would run past
 * that end the grid's right edge goes blank (and, hours later, the whole grid
 * is looking at a period the read never covered), so the read is repeated.
 *
 * Two bounds keep that from becoming a poll: nothing happens while the loaded
 * guide still covers the whole visible window, and two refreshes are never
 * closer together than `GUIDE_REFRESH_MIN_INTERVAL_MS` — so a read that keeps
 * failing (no shell, dead guide source) retries on that floor instead of on
 * every tick.
 */
export interface GuideCoverage {
  /** When the guide currently on screen was read (ms epoch, 0 = none yet). */
  loadedAt: number;
  /** Hours that read covered, starting at `loadedAt`. */
  loadedHours: number;
  /** Half-hours the grid renders at once. */
  windowHalfHours: number;
  /** Wall clock now (the viewer's tick). */
  now: number;
  /** When the last refresh attempt started (0 = never). */
  lastRefreshAt: number;
}

/** How close to the end of the loaded guide we may get before re-reading. */
export const GUIDE_REFRESH_MARGIN_MS = 15 * 60 * 1000;

/** Floor between two refreshes of the same guide. */
export const GUIDE_REFRESH_MIN_INTERVAL_MS = 10 * 60 * 1000;

/** True when the visible window no longer fits inside the loaded guide. */
export function guideNeedsRefresh(coverage: GuideCoverage): boolean {
  if (!coverage.loadedAt || !coverage.now) {
    return false;
  }
  const coverageEnd = coverage.loadedAt + coverage.loadedHours * 60 * 60 * 1000;
  const windowEnd = coverage.now + (coverage.windowHalfHours / 2) * 60 * 60 * 1000;
  if (windowEnd <= coverageEnd - GUIDE_REFRESH_MARGIN_MS) {
    return false; // the loaded guide still covers everything on screen
  }
  return coverage.now - coverage.lastRefreshAt >= GUIDE_REFRESH_MIN_INTERVAL_MS;
}

/**
 * Hours to ask for when re-reading: the widened window plus a margin, never
 * less than the 12 h the initial read uses — so the re-read covers the window
 * it is being taken for and does not immediately qualify for another one.
 */
export function guideRefreshHours(windowHalfHours: number): number {
  return Math.max(12, Math.ceil(windowHalfHours / 2) + 2);
}
