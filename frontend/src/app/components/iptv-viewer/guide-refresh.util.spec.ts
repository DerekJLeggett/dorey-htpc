import { describe, expect, it } from 'vitest';

import {
  GUIDE_REFRESH_MIN_INTERVAL_MS,
  guideNeedsRefresh,
  guideRefreshHours,
} from './guide-refresh.util';

/** A guide read an hour ago that covered 12 h, on the default 4 h window. */
function coverage(overrides: Partial<Parameters<typeof guideNeedsRefresh>[0]> = {}) {
  return {
    loadedAt: 1_000_000,
    loadedHours: 12,
    windowHalfHours: 8, // 4 h, the default grid
    now: 1_000_000 + 60 * 60 * 1000,
    lastRefreshAt: 0,
    ...overrides,
  };
}

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

describe('guideNeedsRefresh', () => {
  it('leaves a freshly read guide alone', () => {
    expect(guideNeedsRefresh(coverage())).toBe(false);
  });

  it('re-reads once the visible window reaches the end of what was loaded', () => {
    // 12 h coverage, 4 h window: the window starts running past the end at
    // 7 h 45 m (the 15-minute margin), so an hour before that it is still fine
    // and an hour after it is not.
    expect(guideNeedsRefresh(coverage({ now: 1_000_000 + 7 * HOUR }))).toBe(false);
    expect(guideNeedsRefresh(coverage({ now: 1_000_000 + 8 * HOUR }))).toBe(true);
  });

  it('never fires twice inside the floor, even while overdue', () => {
    const overdue = { now: 1_000_000 + 9 * HOUR, lastRefreshAt: 1_000_000 + 9 * HOUR - MINUTE };
    expect(guideNeedsRefresh(coverage(overdue))).toBe(false);
    const after = { now: 1_000_000 + 9 * HOUR, lastRefreshAt: 1_000_000 + 9 * HOUR - 11 * MINUTE };
    expect(guideNeedsRefresh(coverage(after))).toBe(true);
  });

  it('re-reads sooner when the grid renders a narrower window', () => {
    // A 1 h window sits inside the coverage for ~10.75 h.
    expect(guideNeedsRefresh(coverage({ windowHalfHours: 2, now: 1_000_000 + 10 * HOUR }))).toBe(false);
    expect(guideNeedsRefresh(coverage({ windowHalfHours: 2, now: 1_000_000 + 11 * HOUR }))).toBe(true);
  });

  it('does nothing before a guide has been read', () => {
    expect(guideNeedsRefresh(coverage({ loadedAt: 0 }))).toBe(false);
    expect(guideNeedsRefresh(coverage({ now: 0 }))).toBe(false);
  });
});

describe('guideRefreshHours', () => {
  it('keeps the initial read depth for the default window', () => {
    expect(guideRefreshHours(8)).toBe(12);
  });

  it('covers a widened window, so the re-read is not immediately overdue', () => {
    const hours = guideRefreshHours(48); // a 24 h window
    expect(hours).toBe(26);
    // The freshly read guide (26 h) must not ask for another refresh at once.
    expect(
      guideNeedsRefresh({
        loadedAt: 1_000_000,
        loadedHours: hours,
        windowHalfHours: 48,
        now: 1_000_000 + 60 * 1000,
        lastRefreshAt: 0,
      }),
    ).toBe(false);
  });
});
