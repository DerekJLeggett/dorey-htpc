import { describe, it, expect } from 'vitest';

import {
  idleBars,
  idleShareLine,
  jobLine,
  jobLines,
  scheduleBusyLine,
} from './schedule-status.util';
import type { NightlyJobStatus, ScheduleStatus } from '../models/system-status.model';

const NOW = Date.UTC(2026, 10, 19, 15, 0, 0);

function status(over: Partial<ScheduleStatus> = {}): ScheduleStatus {
  return {
    idleNow: true,
    busyReason: null,
    samples: [],
    idlePct: null,
    jobs: [],
    ...over,
  };
}

function job(over: Partial<NightlyJobStatus> = {}): NightlyJobStatus {
  return {
    key: 'feed_sync:2',
    label: 'RSS feed sync (profile 2)',
    due: true,
    waitingSinceMs: null,
    lastDay: null,
    ...over,
  };
}

describe('schedule-status helpers', () => {
  it('says whether the box is free now, and why not', () => {
    expect(scheduleBusyLine(null)).toBeNull();
    expect(scheduleBusyLine(status())).toBe('idle now');
    expect(
      scheduleBusyLine(status({ idleNow: false, busyReason: 'the box is loaded (10.58 on 6 cores)' })),
    ).toBe('busy now — the box is loaded (10.58 on 6 cores)');
    // A shell that says busy without a reason still says busy, rather than
    // leaving the drawer to imply the box is free.
    expect(scheduleBusyLine(status({ idleNow: false, busyReason: null }))).toBe('busy now — in use');
  });

  it('prices the sampled day, and says nothing when nothing was sampled', () => {
    expect(idleShareLine(null)).toBeNull();
    expect(idleShareLine(status())).toBeNull();

    const samples = Array.from({ length: 12 }, (_, i) => ({
      atMs: NOW - (11 - i) * 3_600_000,
      idle: i < 3,
    }));
    expect(idleShareLine(status({ samples, idlePct: 25 }))).toBe('idle 25% of the last 11 h');
  });

  it('draws one bar per hour, oldest first, and an unsampled hour is not a zero', () => {
    const bars = idleBars(
      status({
        samples: [
          { atMs: NOW - 90 * 60_000, idle: true },
          { atMs: NOW - 50 * 60_000, idle: true },
          { atMs: NOW - 30 * 60_000, idle: false },
          // Older than a day: outside the chart, not an extra bar.
          { atMs: NOW - 30 * 3_600_000, idle: true },
        ],
      }),
      NOW,
    );
    expect(bars).toHaveLength(24);
    // The last hour holds one free sample and one busy one; the hour before it
    // was free. A message on `toBe` is not a vitest argument, so the values
    // carry the claim.
    expect(bars[23].pct).toBe(50);
    expect(bars[22].pct).toBe(100);
    expect(bars[0].pct).toBeNull();
    expect(bars[0].label).toMatch(/^\d{2}:00$/);
    // Nothing sampled at all: 24 empty bars, never 24 zeros.
    expect(idleBars(null, NOW).every((bar) => bar.pct === null)).toBe(true);
  });

  it('says what each job is waiting for, and how long', () => {
    expect(jobLine(job({ waitingSinceMs: NOW - 26 * 3_600_000 }), NOW)).toBe(
      'RSS feed sync (profile 2) — waiting 26 h for a quiet box',
    );
    expect(jobLine(job({ waitingSinceMs: NOW - 45 * 60_000 }), NOW)).toBe(
      'RSS feed sync (profile 2) — waiting 45 min for a quiet box',
    );
    expect(jobLine(job(), NOW)).toBe(
      'RSS feed sync (profile 2) — due; it runs the next time the box is quiet',
    );
    const today = Math.floor(NOW / 86_400_000);
    expect(jobLine(job({ due: false, lastDay: today }), NOW)).toBe(
      'RSS feed sync (profile 2) — ran today',
    );
    expect(jobLine(job({ due: false, lastDay: today - 1 }), NOW)).toBe(
      'RSS feed sync (profile 2) — ran yesterday',
    );
    expect(jobLine(job({ due: false, lastDay: today - 5 }), NOW)).toBe(
      'RSS feed sync (profile 2) — ran 5 days ago',
    );
    expect(jobLine(job({ due: false, lastDay: null }), NOW)).toBe(
      'RSS feed sync (profile 2) — ran never',
    );
  });

  it('marks a wait only while the job is still due', () => {
    expect(jobLines(null)).toEqual([]);
    const lines = jobLines(
      status({
        jobs: [
          job({ waitingSinceMs: NOW - 3_600_000 }),
          // A stale wait on a job that already ran today is not a wait.
          job({ key: 'podcast_sync:1', label: 'Podcast discovery (profile 1)', due: false, waitingSinceMs: NOW - 3_600_000 }),
        ],
      }),
      NOW,
    );
    expect(lines.map((line) => line.waiting)).toEqual([true, false]);
    expect(lines[0].key).toBe('feed_sync:2');
  });
});
