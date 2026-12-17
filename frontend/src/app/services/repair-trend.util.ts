/**
 * The recovery pass's repair log, as a SHAPE rather than a list.
 *
 * A series whose feed is cut every night fills `repairs.json` with the same show
 * over and over, and a hundred rows say "a lot" without saying "every night for
 * a week". Bucketing the same entries per local day answers that in one line —
 * and a run of consecutive days is the only form in which "this keeps happening"
 * is visible at all, because the rows themselves are newest-first and capped.
 */

export interface RepairTrendDay {
  /** Local midnight of the day this bar stands for. */
  atMs: number;
  /** "16 Nov" — what the bar's tooltip and the sentence call it. */
  label: string;
  count: number;
}

export interface RepairTrend {
  /** Oldest first, exactly `days` entries: a day with nothing is a zero bar. */
  days: RepairTrendDay[];
  total: number;
  /** The day with the most repairs (the earliest on a tie), or null. */
  busiest: RepairTrendDay | null;
  /** Longest run of CONSECUTIVE days that each hold a repair. */
  runLength: number;
  /** The first and last label of that run, null when nothing ran. */
  runFrom: string | null;
  runTo: string | null;
}

export const REPAIR_TREND_DAYS = 14;

/** Local midnight of `atMs` — the day a repair is filed under. */
function startOfDay(atMs: number): number {
  const date = new Date(atMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Local midnight `offset` days from `base`, done through the calendar so a DST change cannot slide it. */
function dayAt(base: number, offset: number): number {
  const date = new Date(base);
  date.setDate(date.getDate() + offset);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function dayLabel(atMs: number): string {
  return new Date(atMs).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export function repairTrend(
  entries: readonly { atMs: number }[],
  now: number = Date.now(),
  days: number = REPAIR_TREND_DAYS,
): RepairTrend {
  const today = startOfDay(now);
  const counts = new Map<number, number>();
  for (let i = days - 1; i >= 0; i--) {
    counts.set(dayAt(today, -i), 0);
  }
  for (const entry of entries) {
    // An entry with no stamp (written before the field existed) belongs to no
    // day; a guess would invent a bar.
    if (!entry || !(entry.atMs > 0)) continue;
    const key = startOfDay(entry.atMs);
    const seen = counts.get(key);
    if (seen === undefined) continue; // older than the window
    counts.set(key, seen + 1);
  }

  const buckets: RepairTrendDay[] = [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([atMs, count]) => ({ atMs, label: dayLabel(atMs), count }));

  let total = 0;
  let busiest: RepairTrendDay | null = null;
  for (const day of buckets) {
    total += day.count;
    if (day.count > 0 && (!busiest || day.count > busiest.count)) {
      busiest = day;
    }
  }

  let runLength = 0;
  let runFrom: string | null = null;
  let runTo: string | null = null;
  let streak = 0;
  for (const day of buckets) {
    if (day.count > 0) {
      streak += 1;
      if (streak > runLength) {
        runLength = streak;
        runTo = day.label;
        runFrom = buckets[buckets.indexOf(day) - (streak - 1)].label;
      }
    } else {
      streak = 0;
    }
  }

  return { days: buckets, total, busiest, runLength, runFrom, runTo };
}

/**
 * The bar's height, as a percentage of the tallest day.
 *
 * A day with nothing keeps a flat baseline instead of vanishing: a gap in a
 * record is the interesting shape, and a row of bars with holes in it cannot be
 * read as "fourteen days, three of them bad".
 */
export function repairBarPercent(count: number, max: number): number {
  if (!count || count <= 0) return 6;
  const peak = Math.max(1, max);
  return Math.round(20 + (80 * count) / peak);
}

/**
 * One sentence under the bars, or null when there is nothing to say.
 *
 * It is deliberately about DAYS rather than about the list: the rows below
 * already say which captures, and what a list of rows cannot say is "three
 * nights running".
 */
export function repairTrendLine(
  trend: RepairTrend,
  days: number = REPAIR_TREND_DAYS,
): string | null {
  if (trend.total === 0) return `no repair in the last ${days} days`;
  const noun = trend.total === 1 ? 'repair' : 'repairs';
  const base = `${trend.total} ${noun} in the last ${days} days`;
  if (trend.runLength >= 2 && trend.runFrom && trend.runTo) {
    return `${base} — ${trend.runLength} days in a row, ${trend.runFrom} to ${trend.runTo}`;
  }
  if (trend.busiest && trend.busiest.count >= 2) {
    return `${base} — ${trend.busiest.count} of them on ${trend.busiest.label}`;
  }
  if (trend.total > 1) {
    return `${base}, each on its own day`;
  }
  return base;
}

export interface RepairComparison {
  /** Repairs in the last seven days, today included. */
  thisWeek: number;
  /** Repairs in the seven days before those. */
  lastWeek: number;
  /** `thisWeek - lastWeek`; positive means it got worse. */
  delta: number;
}

/**
 * This week against the one before it, from the SAME entries the bars read.
 *
 * `repairTrend` only sees its own window, so the week before it was never
 * counted anywhere — and "3 this week" says nothing about whether a feed has
 * STARTED failing or has stopped. Days are local, like the bars, because a
 * repair at 23:30 belongs to the evening it happened in.
 */
export function repairWeekCompare(
  entries: readonly { atMs: number }[],
  now: number = Date.now(),
): RepairComparison {
  const today = startOfDay(now);
  const thisStart = dayAt(today, -6);
  const lastStart = dayAt(today, -13);
  let thisWeek = 0;
  let lastWeek = 0;
  for (const entry of entries) {
    if (!entry || !(entry.atMs > 0)) continue;
    const day = startOfDay(entry.atMs);
    if (day >= thisStart && day <= today) thisWeek += 1;
    else if (day >= lastStart && day < thisStart) lastWeek += 1;
  }
  return { thisWeek, lastWeek, delta: thisWeek - lastWeek };
}

/**
 * The comparison in words, or null when there is nothing to compare to.
 *
 * A first week of repairs is not a trend: "up from nothing" reads as an alarm
 * about a record that has only just started, and the plain week sentence
 * already says what happened. Nothing to say is SILENCE, not "no change".
 */
export function repairCompareLine(compare: RepairComparison): string | null {
  if (compare.thisWeek === 0 && compare.lastWeek === 0) return null;
  if (compare.lastWeek === 0) return null;
  if (compare.delta === 0) return `the week before had the same (${compare.lastWeek})`;
  if (compare.delta > 0) {
    return `up ${compare.delta} on the week before (${compare.lastWeek})`;
  }
  return `down ${-compare.delta} on the week before (${compare.lastWeek})`;
}
