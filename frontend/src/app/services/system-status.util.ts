/**
 * How the header's system chip words the box.
 *
 * Two jobs, both pure: a compact line for the bar (`46 GB free · 0.62 · 52°C`)
 * and the full sentence for its `aria-label`/tooltip. Anything the shell could
 * not read is DROPPED from both — a zero for an unreadable disk or an absent
 * thermal zone is a claim, and the chip's whole value is that it does not make
 * one. A browser tab has no status at all, and the clock alone is still right.
 */
import type { SystemStatus } from '../models/system-status.model';
import { irPill } from './ir-summary.util';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `Tue 21:42` — the bar is narrow, so the date lives in the tooltip. */
export function clockLabel(date: Date): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${WEEKDAYS[date.getDay()]} ${hours}:${minutes}`;
}

/** `46 GB` / `1.2 TB`; null for a value the shell could not read. */
export function bytesLabel(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  const gb = bytes / 1024 ** 3;
  if (gb >= 1024) {
    return `${(gb / 1024).toFixed(1)} TB`;
  }
  if (gb >= 100) {
    return `${Math.round(gb)} GB`;
  }
  return `${gb.toFixed(gb >= 10 ? 0 : 1)} GB`;
}

/** `3d 4h`, `5h 12m`, `8m` — a duration a person reads, not seconds. */
export function uptimeLabel(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

/** The bar's compact line. Empty when the shell answered nothing readable. */
export function systemLine(status: SystemStatus | null): string {
  if (!status) {
    return '';
  }
  const parts: string[] = [];
  const free = bytesLabel(status.diskFreeBytes);
  if (free) {
    parts.push(`${free} free`);
  }
  if (status.load1 != null && Number.isFinite(status.load1)) {
    parts.push(status.load1.toFixed(2));
  }
  if (status.cpuTempC != null && Number.isFinite(status.cpuTempC)) {
    parts.push(`${Math.round(status.cpuTempC)}°C`);
  }
  return parts.join(' · ');
}

/**
 * The whole answer, spoken by a screen reader and shown in the tooltip:
 * clock and date first (always known), then only what the shell read.
 */
export function systemAriaLabel(status: SystemStatus | null, date: Date): string {
  const clock = clockLabel(date);
  const dateText = date.toLocaleDateString();
  if (!status) {
    return `${clock}, ${dateText}`;
  }
  const bits: string[] = [`${clock} on ${dateText}`];
  const free = bytesLabel(status.diskFreeBytes);
  const total = bytesLabel(status.diskTotalBytes);
  if (free) {
    bits.push(total ? `${free} free of ${total}` : `${free} free`);
  }
  if (status.load1 != null && Number.isFinite(status.load1)) {
    const cores = status.cores > 0 ? ` on ${status.cores} core${status.cores === 1 ? '' : 's'}` : '';
    bits.push(`load ${status.load1.toFixed(2)}${cores}`);
  }
  if (status.cpuTempC != null && Number.isFinite(status.cpuTempC)) {
    bits.push(`CPU ${Math.round(status.cpuTempC)} degrees Celsius`);
  }
  const up = uptimeLabel(status.uptimeSecs);
  if (up) {
    bits.push(`up ${up}`);
  }
  // The remote is the fifth fact a box owner checks: the same pill About
  // draws, so "my remote does nothing" is answerable from the bar. A box with
  // no receiver adds nothing rather than an empty clause.
  if (status.ir) {
    bits.push(`IR remote: ${irPill(status.ir, status.keymapBoot)}`);
  }
  return bits.join(' · ');
}
