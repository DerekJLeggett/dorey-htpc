import type { DvrSeriesRuleStat, DvrSeriesSweepState } from './native-media.service';

/**
 * The series sweep's last pass, in the library's words.
 *
 * The sweep runs on its own schedule (4 min after launch, then every 2 h) and
 * writes a report of its own even when it books nothing, so the page can say
 * what happened without running one — running one books rows. `null` therefore
 * means NO sweep has looked since the record existed, which is a different
 * answer from a quiet pass and is said as such.
 */
export function seriesSweepLine(
  state: DvrSeriesSweepState | null,
  nowMs: number,
): string {
  if (!state) {
    return '';
  }
  const r = state.report;
  const when = `checked ${checkedLabel(state.atMs, nowMs)}`;
  if (r.rules === 0) {
    return `No series rule is on — nothing to sweep (${when}).`;
  }
  const parts = [
    `${r.rules} series rule${r.rules === 1 ? '' : 's'}`,
    r.booked > 0
      ? `${r.booked} airing${r.booked === 1 ? '' : 's'} booked`
      : 'nothing new to book',
  ];
  if (r.deferred > 0) {
    parts.push(
      `${r.deferred} waiting for a free tuner — booked automatically when one frees`,
    );
  }
  if (r.unresolved > 0) {
    parts.push(`${r.unresolved} on a channel it cannot record`);
  }
  if (r.capped > 0) {
    parts.push(`${r.capped} past the pass's own cap`);
  }
  return `${parts.join(' · ')} (${when}).`;
}

/**
 * The last sweep's numbers for ONE rule, matched the way the sweep matches a
 * station: ignoring the namespace marker, and case-insensitively by title.
 * `null` on a shell that predates per-rule stats, or for a rule the last pass
 * did not list — a tile then says nothing rather than inventing a count.
 */
export function ruleSweepStat(
  state: DvrSeriesSweepState | null,
  stationId: string,
  showTitle: string,
): DvrSeriesRuleStat | null {
  const rules = state?.rules;
  if (!rules?.length) {
    return null;
  }
  const station = stationBase(stationId);
  const title = showTitle.trim().toLowerCase();
  return (
    rules.find(
      (rule) =>
        stationBase(rule.stationId) === station &&
        rule.showTitle.trim().toLowerCase() === title,
    ) ?? null
  );
}

/** One rule's own line: what it booked, what it is waiting for, how fresh. */
export function ruleSweepLine(
  stat: DvrSeriesRuleStat | null,
  atMs: number,
  nowMs: number,
): string {
  if (!stat) {
    return '';
  }
  const parts: string[] = [];
  if (stat.booked > 0) {
    parts.push(`${stat.booked} booked`);
  } else if (stat.wanted > 0) {
    parts.push('nothing to book yet');
  }
  if (stat.deferred > 0) {
    parts.push(`${stat.deferred} waiting for a slot`);
  }
  if (stat.unresolved > 0) {
    parts.push(`${stat.unresolved} it cannot record`);
  }
  if (!parts.length) {
    return '';
  }
  return `Last sweep: ${parts.join(' · ')} (${checkedLabel(atMs, nowMs)})`;
}

/** `IONPlus.us` and `IONPLUS.us@SD` are one station (the sweep's own rule). */
export function stationBase(stationId: string): string {
  return stationId.trim().toLowerCase().replace(/@[a-z0-9]+$/, '');
}

/** `just now` / `12 min ago` / `3 h ago` / `2 d ago` — a report's own age. */
export function checkedLabel(atMs: number, nowMs: number): string {
  const mins = Math.max(0, Math.round((nowMs - atMs) / 60_000));
  if (mins < 1) {
    return 'just now';
  }
  if (mins < 60) {
    return `${mins} min ago`;
  }
  const hours = Math.round(mins / 60);
  if (hours < 48) {
    return `${hours} h ago`;
  }
  return `${Math.round(hours / 24)} d ago`;
}
