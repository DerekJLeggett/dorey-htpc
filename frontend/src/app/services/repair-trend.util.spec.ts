import { describe, expect, it } from 'vitest';
import {
  REPAIR_TREND_DAYS,
  repairBarPercent,
  repairCompareLine,
  repairTrend,
  repairTrendLine,
  repairWeekCompare,
} from './repair-trend.util';

// Local noon, so a test running near midnight cannot land two entries on
// different calendar days by accident.
const day = (offset: number) => new Date(2026, 10, 16, 12).getTime() + offset * 86_400_000;
const NOW = new Date(2026, 10, 16, 18).getTime();

describe('repairTrend', () => {
  it('buckets a show cut on three nights into a run of three', () => {
    const trend = repairTrend(
      [{ atMs: NOW - 3_600_000 }, { atMs: day(-1) }, { atMs: day(-2) }, { atMs: day(-9) }],
      NOW,
    );
    expect(trend.days).toHaveLength(REPAIR_TREND_DAYS);
    // Fourteen days ending today: 16 Nov, 15 Nov, 14 Nov, then 7 Nov.
    expect(trend.days.map((entry) => entry.count)).toEqual([
      0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1,
    ]);
    expect(trend.total).toBe(4);
    expect(trend.runLength).toBe(3);
    expect(repairTrendLine(trend), 'the run is the sentence').toContain('3 days in a row');
  });

  it('keeps a gap in the record and counts only the longest run', () => {
    const trend = repairTrend(
      [{ atMs: day(-1) }, { atMs: day(-2) }, { atMs: day(-5) }, { atMs: day(-6) }],
      NOW,
    );
    expect(trend.total).toBe(4);
    expect(trend.runLength, 'two nights, a gap, two nights').toBe(2);
    expect(trend.days.filter((entry) => entry.count > 0)).toHaveLength(4);
  });

  it('ignores an entry outside the window and one with no stamp', () => {
    const trend = repairTrend([{ atMs: day(-20) }, { atMs: 0 }], NOW);
    expect(trend.total).toBe(0);
    expect(trend.busiest).toBeNull();
    expect(trend.runLength).toBe(0);
    expect(repairTrendLine(trend)).toBe('no repair in the last 14 days');
  });

  it('says which day carried the most when nothing ran consecutively', () => {
    const trend = repairTrend(
      [{ atMs: NOW - 3_600_000 }, { atMs: NOW - 7_200_000 }, { atMs: day(-6) }],
      NOW,
    );
    expect(trend.runLength).toBe(1);
    const line = repairTrendLine(trend) ?? '';
    expect(line).toContain('3 repairs in the last 14 days');
    expect(line).toContain('2 of them on');
  });

  it('keeps a flat baseline for a day with nothing', () => {
    expect(repairBarPercent(0, 3)).toBe(6);
    expect(repairBarPercent(3, 3)).toBe(100);
    expect(repairBarPercent(1, 3)).toBeLessThan(repairBarPercent(2, 3));
    expect(repairBarPercent(1, 3)).toBeGreaterThanOrEqual(20);
  });
});

describe('repairWeekCompare', () => {
  it('counts this week against the seven days before it', () => {
    const compare = repairWeekCompare(
      [{ atMs: NOW - 3_600_000 }, { atMs: day(-1) }, { atMs: day(-8) }, { atMs: day(-20) }],
      NOW,
    );
    // 16 and 15 Nov are this week (seven days including today), 8 Nov is the
    // week before, and the twenty-day-old entry is neither.
    expect(compare.thisWeek).toBe(2);
    expect(compare.lastWeek).toBe(1);
    expect(compare.delta).toBe(1);
    expect(repairCompareLine(compare)).toBe('up 1 on the week before (1)');
  });

  it('says nothing when the week before had nothing to compare with', () => {
    // A first week of repairs is not a trend: "up 3 from nothing" reads as an
    // alarm about a record that only just started.
    expect(repairCompareLine(repairWeekCompare([{ atMs: day(-1) }], NOW))).toBeNull();
    expect(repairCompareLine(repairWeekCompare([], NOW))).toBeNull();
  });

  it('words a quieter week and a steady one', () => {
    expect(repairCompareLine({ thisWeek: 1, lastWeek: 3, delta: -2 })).toBe(
      'down 2 on the week before (3)',
    );
    expect(repairCompareLine({ thisWeek: 2, lastWeek: 2, delta: 0 })).toBe(
      'the week before had the same (2)',
    );
  });
});
