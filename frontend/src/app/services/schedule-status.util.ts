/**
 * How About words the background gate's record.
 *
 * The nightly workers only run when the box is quiet, so a busy machine
 * silently defers all of it — and "the feed summaries have not moved since
 * Tuesday" then has no answer on any surface. These helpers turn
 * `schedule_status` into the three things a reader needs: whether the box is
 * free now (and why not), how much of the last day it was, and what each
 * once-a-day job is waiting for.
 *
 * Everything here is pure and takes `now`, so a test can fix the clock.
 */
import type { NightlyJobStatus, ScheduleStatus } from '../models/system-status.model';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** `idle now` / `busy now — a capture or a live view is running`. */
export function scheduleBusyLine(status: ScheduleStatus | null): string | null {
  if (!status) {
    return null;
  }
  return status.idleNow ? 'idle now' : `busy now — ${status.busyReason ?? 'in use'}`;
}

/** `idle 34% of the last 23 h`; null when the watchdog has taken no sample. */
export function idleShareLine(status: ScheduleStatus | null): string | null {
  if (!status || status.idlePct == null || !status.samples.length) {
    return null;
  }
  const first = status.samples[0].atMs;
  const last = status.samples[status.samples.length - 1].atMs;
  const span = Math.max(1, Math.round((last - first) / HOUR));
  return `idle ${Math.round(status.idlePct)}% of the last ${span} h`;
}

export interface IdleBar {
  atMs: number;
  /** Share of that hour the box was free; null when that hour was not sampled. */
  pct: number | null;
  /** `21:00`, for the bar's tooltip. */
  label: string;
}

/**
 * The last 24 hours as one bar per hour, oldest first. A bucket with no sample
 * is `null`, never 0 — an hour nobody measured is not an hour the box was
 * busy, and a zero-height bar would say it was.
 */
export function idleBars(status: ScheduleStatus | null, now: number = Date.now()): IdleBar[] {
  const buckets = Array.from({ length: 24 }, (_, i) => ({
    atMs: now - (23 - i) * HOUR,
    idle: 0,
    total: 0,
  }));
  for (const sample of status?.samples ?? []) {
    const age = now - sample.atMs;
    if (age < 0 || age >= DAY) {
      continue;
    }
    const index = 23 - Math.floor(age / HOUR);
    if (index < 0 || index >= buckets.length) {
      continue;
    }
    buckets[index].total += 1;
    if (sample.idle) {
      buckets[index].idle += 1;
    }
  }
  return buckets.map((bucket) => ({
    atMs: bucket.atMs,
    pct: bucket.total ? Math.round((bucket.idle * 100) / bucket.total) : null,
    label: `${String(new Date(bucket.atMs).getHours()).padStart(2, '0')}:00`,
  }));
}

export interface JobLine {
  key: string;
  text: string;
  /** Waiting for a window (the line a reader is looking for). */
  waiting: boolean;
}

export function jobLines(status: ScheduleStatus | null, now: number = Date.now()): JobLine[] {
  return (status?.jobs ?? []).map((job) => ({
    key: job.key,
    waiting: job.due && job.waitingSinceMs != null,
    text: jobLine(job, now),
  }));
}

/** `Podcast discovery — waiting 26 h for a quiet box`, or what it last did. */
export function jobLine(job: NightlyJobStatus, now: number = Date.now()): string {
  if (job.due && job.waitingSinceMs != null) {
    return `${job.label} — waiting ${duration(now - job.waitingSinceMs)} for a quiet box`;
  }
  if (job.due) {
    return `${job.label} — due; it runs the next time the box is quiet`;
  }
  return `${job.label} — ran ${when(job.lastDay, now)}`;
}

/** `45 min` / `3 h` / `2 d` — a duration a person reads, not milliseconds. */
function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) {
    return `${hours} h`;
  }
  return `${Math.round(hours / 24)} d`;
}

/** The run's own UTC day index, read against today's. */
function when(day: number | null, now: number): string {
  if (day == null) {
    return 'never';
  }
  const today = Math.floor(now / DAY);
  if (day >= today) {
    return 'today';
  }
  if (day === today - 1) {
    return 'yesterday';
  }
  return `${today - day} days ago`;
}
