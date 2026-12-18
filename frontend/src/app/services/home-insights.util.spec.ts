import { describe, expect, it } from 'vitest';

import {
  activityWindowDays,
  categoryBuckets,
  causeBuckets,
  dailyActivity,
  dvrSlices,
  failureActivity,
  formatBytes,
  formatHours,
  indexTrend,
  libraryTotals,
  maxCount,
  podcastSlices,
  relativeAge,
  sharePercent,
  shortLabel,
  startOfDay,
  sumCount,
  topArtists,
  topBy,
} from './home-insights.util';
import type { CaptureRow } from './home-insights.util';

const NOW = new Date(2026, 11, 18, 12, 0, 0, 123).getTime();
const DAY = 86_400_000;

function at(daysAgo: number, hour = 9): string {
  return new Date(2026, 11, 18 - daysAgo, hour, 0, 0).toISOString();
}

function capture(overrides: Partial<CaptureRow> = {}): CaptureRow {
  return {
    file_path: '/recordings/a.ts',
    kind: 'iptv',
    title: 'Show',
    channel: 'Channel',
    genre: 'Drama',
    started_at: at(0),
    duration_seconds: 3600,
    size_bytes: 1024,
    container: 'mkv',
    status: 'completed',
    error: null,
    ...overrides,
  };
}

describe('home-insights util edge cases', () => {
  it('starts a day at local midnight and keeps the month label shape', () => {
    expect(startOfDay(NOW)).toBe(new Date(2026, 11, 18).getTime());
    const points = dailyActivity([capture()], 2, NOW);
    expect(points[1].dayStartMs).toBe(startOfDay(NOW));
    expect(points[1].key).toMatch(/^\d{4}-\d{1,2}-\d{1,2}$/);
    expect(points[1].label.length).toBeGreaterThan(0);
  });

  it('counts captures into calendar days, drops outside rows and clamps negatives', () => {
    const rows = [
      capture({ started_at: new Date(2026, 11, 18, 9).toISOString(), duration_seconds: 1800 }),
      capture({ started_at: new Date(2026, 11, 17, 23, 59).toISOString(), duration_seconds: 3600 }),
      capture({ started_at: 'not-a-date' }),
      capture({ started_at: '' }),
      capture({ started_at: new Date(2026, 11, 19, 1).toISOString() }),
      capture({ started_at: new Date(2026, 11, 18, 10).toISOString(), duration_seconds: -60 }),
    ];
    const points = dailyActivity(rows, 2, NOW);
    expect(points).toHaveLength(2);
    expect(points[0].count).toBe(1);
    expect(points[0].hours).toBeCloseTo(1, 5);
    expect(points[1].count).toBe(2);
    expect(points[1].hours).toBeCloseTo(0.5, 5);
    // days < 1 is floored to one column, never an empty chart.
    expect(dailyActivity([], 0, NOW)).toHaveLength(1);
    expect(dailyActivity([capture({ duration_seconds: null })], 1, NOW)[0].hours).toBe(0);
  });

  it('grows the activity window and respects base and cap knobs', () => {
    expect(activityWindowDays([], NOW)).toBe(14);
    expect(activityWindowDays([capture({ started_at: 'nonsense' })], NOW)).toBe(14);
    // Future captures do not stretch the chart past today.
    expect(activityWindowDays([capture({ started_at: at(-1) })], NOW)).toBe(14);
    expect(activityWindowDays([capture({ started_at: at(5) })], NOW)).toBe(14);
    expect(activityWindowDays([capture({ started_at: at(20) })], NOW)).toBe(21);
    expect(activityWindowDays([capture({ started_at: at(20) })], NOW, 5, 30)).toBe(21);
    expect(activityWindowDays([capture({ started_at: at(100) })], NOW, 5, 30)).toBe(30);
    expect(activityWindowDays([capture({ started_at: at(40) })], NOW, 7, 30)).toBe(30);
  });

  it('totals interrupted rows as failures, clamps sizes and folds channel case', () => {
    const totals = libraryTotals([
      capture({ status: 'completed', duration_seconds: 3600, size_bytes: 2048, channel: ' ION Plus ' }),
      capture({ status: 'interrupted', duration_seconds: -10, size_bytes: -5, channel: 'ion plus' }),
      capture({ status: 'failed', duration_seconds: null, size_bytes: null, channel: '   ' }),
      capture({ status: 'completed', duration_seconds: null, size_bytes: null, channel: null }),
    ]);
    expect(totals).toEqual({ captures: 4, hours: 1, bytes: 2048, failed: 2, channels: 1 });
  });

  it('breaks ranking ties by screen time, then name, and floors limit to one', () => {
    const rows = [
      capture({ title: 'Beta', duration_seconds: 3600 }),
      capture({ title: 'Alpha', duration_seconds: 3600 }),
      capture({ title: 'alpha', duration_seconds: 3600 }),
      capture({ title: 'Gamma', duration_seconds: 7200 }),
      capture({ title: '   ' }),
      capture({ title: null }),
    ];
    const top = topBy(rows, 'title');
    expect(top.map((row) => [row.name, row.count, row.hours])).toEqual([
      ['Alpha', 2, 2],
      ['Gamma', 1, 2],
      ['Beta', 1, 1],
    ]);
    expect(topBy(rows, 'title', 0)).toHaveLength(1);
    expect(topBy(rows, 'genre').map((row) => row.name)).toEqual(['Drama']);

    const artists = topArtists([
      { artist: 'Beta', title: '1', durationSeconds: 3600 },
      { artist: 'alpha', title: '2', durationSeconds: 3600 },
      { artist: 'Alpha', title: '3', durationSeconds: 1800 },
      { artist: '', title: '4', durationSeconds: 0 },
    ]);
    expect(artists.map((row) => [row.name, row.count])).toEqual([
      ['alpha', 2],
      ['Beta', 1],
      ['Unknown artist', 1],
    ]);
    expect(topArtists([], 0)).toEqual([]);
  });

  it('builds pipeline slices for empty, unknown and all DVR states', () => {
    expect(podcastSlices([])).toEqual([]);
    expect(
      podcastSlices([
        { transcriptState: 'done' },
        { transcriptState: ' DONE ' },
        { transcriptState: 'running' },
        { transcriptState: 'failed' },
        { transcriptState: 'pending' },
        { transcriptState: '' },
        { transcriptState: 'weird' },
      ]),
    ).toEqual([
      { label: 'Transcribed', tone: 'ok', count: 2 },
      { label: 'Transcribing', tone: 'busy', count: 1 },
      { label: 'Waiting', tone: 'idle', count: 3 },
      { label: 'Failed', tone: 'bad', count: 1 },
    ]);

    const statuses = [
      'scheduled',
      'recording',
      'completed',
      'failed',
      'interrupted',
      'missed',
      'cancelled',
      'unknown',
    ];
    expect(dvrSlices(statuses.map((status) => ({ status })))).toEqual([
      { label: 'Scheduled', tone: 'idle', count: 1 },
      { label: 'Recording', tone: 'busy', count: 1 },
      { label: 'Recorded', tone: 'ok', count: 1 },
      { label: 'Failed', tone: 'bad', count: 1 },
      { label: 'Interrupted', tone: 'bad', count: 1 },
      { label: 'Missed', tone: 'bad', count: 1 },
      { label: 'Cancelled', tone: 'idle', count: 1 },
    ]);
    expect(dvrSlices([])).toEqual([]);
  });

  it('sorts the index trend by day and drops non-finite rows', () => {
    const trend = indexTrend([
      { dayStartMs: new Date(2026, 11, 17, 5).getTime(), analysed: 3 },
      { dayStartMs: Number.NaN, analysed: 9 },
      { dayStartMs: new Date(2026, 11, 16, 23).getTime(), analysed: -2 },
    ]);
    expect(trend).toHaveLength(2);
    expect(trend[0].dayStartMs).toBe(new Date(2026, 11, 16).getTime());
    expect(trend[0].count).toBe(0);
    expect(trend[0].hours).toBe(0);
    expect(trend[1].dayStartMs).toBe(new Date(2026, 11, 17).getTime());
    expect(trend[1].count).toBe(3);
    expect(indexTrend([])).toEqual([]);
  });

  it('computes totals, chart maxima and bounded shares', () => {
    expect(maxCount([])).toBe(1);
    expect(maxCount([{ count: 0 }, { count: -5 }])).toBe(1);
    expect(maxCount([{ count: 3 }, { count: 7 }])).toBe(7);
    expect(sumCount([])).toBe(0);
    expect(sumCount([{ count: 2 }, { count: 5 }])).toBe(7);

    expect(sharePercent(Number.NaN, 10)).toBe(0);
    expect(sharePercent(-1, 10)).toBe(0);
    expect(sharePercent(0.1, 100)).toBe(2);
    expect(sharePercent(0.5, 100)).toBe(2);
    expect(sharePercent(200, 100)).toBe(100);
    expect(sharePercent(5, -1)).toBe(100);
  });

  it('formats hours and bytes across unit boundaries and bad inputs', () => {
    expect(formatHours(-1)).toBe('0 h');
    expect(formatHours(Number.NaN)).toBe('0 h');
    expect(formatHours(0.25)).toBe('15 min');
    expect(formatHours(1)).toBe('1.0 h');
    expect(formatHours(100)).toBe('100 h');

    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(10 * 1024)).toBe('10 KB');
    expect(formatBytes(1024 ** 2)).toBe('1.0 MB');
    expect(formatBytes(1024 ** 4)).toBe('1.0 TB');
    expect(formatBytes(2048 * 1024 ** 4)).toBe('2048 TB');
  });

  it('buckets failures per day and by cause', () => {
    const days = failureActivity(
      [
        capture({ status: 'failed', started_at: at(0, 9) }),
        capture({ status: ' INTERRUPTED ', started_at: at(0, 10) }),
        capture({ status: 'completed', started_at: at(0, 11) }),
        capture({ status: 'failed', started_at: at(1, 9) }),
      ],
      2,
      NOW,
    );
    expect(days[0].count).toBe(1);
    expect(days[1].count).toBe(2);
    expect(failureActivity([], 2, NOW).every((day) => day.count === 0)).toBe(true);

    expect(
      causeBuckets([
        { cause: '  AC-3 refusal ', stoppedOutside: false },
        { cause: '', stoppedOutside: true },
        { cause: '   ', stoppedOutside: false },
        { cause: 'AC-3 refusal', stoppedOutside: false },
      ]),
    ).toEqual([
      { name: 'AC-3 refusal', count: 2, hours: 0 },
      { name: 'No known cause yet', count: 1, hours: 0 },
      { name: 'Stopped from outside the app', count: 1, hours: 0 },
    ]);
  });

  it('shortens labels on word boundaries without dropping punctuation rules', () => {
    expect(shortLabel('  hello   world  ')).toBe('hello world');
    expect(shortLabel('short', 48)).toBe('short');
    expect(shortLabel('abcdefghijklmnopqrstuvwxyz', 10)).toBe('abcdefghij…');
    expect(shortLabel('one two three. four five six', 15)).toBe('one two three…');
    expect(shortLabel('alpha beta gamma delta epsilon', 20)).toBe('alpha beta gamma…');
  });

  it('files entities under category, falling back to kind or uncategorised', () => {
    const rows = [
      { kind: 'automobile', category: ' Automobile ', mentions: 1, sources: 1 },
      { kind: 'automobile', category: 'automobile', mentions: 1, sources: 1 },
      { kind: 'organisation', category: '', mentions: 1, sources: 1 },
      { kind: 'person', category: null, mentions: 1, sources: 1 },
      { kind: '', category: '', mentions: 1, sources: 1 },
    ];
    const buckets = categoryBuckets(rows);
    expect(buckets.map((row) => [row.name, row.count])).toEqual([
      ['Automobile', 2],
      ['Organisation', 1],
      ['Person', 1],
      ['Uncategorised', 1],
    ]);
    expect(categoryBuckets(rows, 2)).toHaveLength(2);
    expect(categoryBuckets(rows, 0)).toHaveLength(1);
  });

  it('describes ages across minute, hour and day boundaries', () => {
    const now = new Date(2026, 11, 18, 12, 0, 0).getTime();
    expect(relativeAge(0, now)).toBe('');
    expect(relativeAge(-5, now)).toBe('');
    expect(relativeAge(Number.NaN, now)).toBe('');
    expect(relativeAge(now + 60_000, now)).toBe('just now');
    expect(relativeAge(now - 29_000, now)).toBe('just now');
    expect(relativeAge(now - 30_000, now)).toBe('1 min ago');
    expect(relativeAge(now - 59 * 60_000, now)).toBe('59 min ago');
    expect(relativeAge(now - 60 * 60_000, now)).toBe('1 h ago');
    expect(relativeAge(now - 90 * 60_000, now)).toBe('2 h ago');
    expect(relativeAge(now - 23 * 60 * 60_000, now)).toBe('23 h ago');
    expect(relativeAge(now - 24 * 60 * 60_000, now)).toBe('1 d ago');
  });
});
