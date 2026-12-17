import { CarWatchHealth } from '../models/car-shopper.model';

/**
 * ONE sentence for About's car-watch row.
 *
 * A watch spends the SAME daily allowance a search does, and a pass that
 * stopped is invisible: `/cars` shows the last run beside each watch, which is
 * a page away from the settings a key lives on. So About states when the last
 * pass ran, what every watch holds, and what today has cost — the three facts
 * that separate "it is working" from "it has not looked since Tuesday".
 *
 * Pure, and `now` is a parameter, so the wording is pinned without a clock.
 */
export function watchHealthSentence(
  health: CarWatchHealth | null,
  now: number = Date.now(),
): string {
  if (!health) return '';
  if (!health.watches.length) {
    return 'No watch yet — a search on the Car shopper page can be watched, and the shell checks it every few hours.';
  }
  const parts: string[] = [];
  parts.push(health.lastRunMs ? `Last pass ${ago(health.lastRunMs, now)}` : 'No pass has run yet');
  parts.push(
    `${health.enabled} of ${health.watches.length} watch${health.watches.length === 1 ? '' : 'es'} on`,
  );
  parts.push(
    `${health.listings} car${health.listings === 1 ? '' : 's'} kept${
      health.gone ? ` (${health.gone} no longer listed)` : ''
    }`,
  );
  if (health.newCount) parts.push(`${health.newCount} not seen yet`);
  parts.push(
    health.dailyCap
      ? `${health.callsToday} of today's ${health.dailyCap} lookups spent`
      : `${health.callsToday} lookup${health.callsToday === 1 ? '' : 's'} spent today`,
  );
  return `${parts.join(' · ')}.`;
}

/** "12 min ago" / "3 h ago" / "2 days ago" — the shape the rest of About uses. */
function ago(ms: number, now: number): string {
  const minutes = Math.round((now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
