import { describe, expect, it } from 'vitest';

import {
  buildGuideYouTubeEmbed,
  mergeShowSlots,
  normalizeEpgTimeline,
  parseGuideDate,
  parseGuideUtc,
} from './iptv-epg.util';
import type { EpgEntry } from '../../models/epg-entry.model';

const slot = (label: string, iso: string) => ({ label, utc: new Date(iso) });

describe('iptv-epg.util', () => {
  it('parses guide timestamps as UTC and invalid input as the epoch', () => {
    expect(parseGuideUtc('2026-12-24T08:00:00Z').toISOString()).toBe(
      '2026-12-24T08:00:00.000Z',
    );
    expect(parseGuideUtc('').getTime()).toBe(0);
    expect(parseGuideUtc(null).getTime()).toBe(0);
  });

  it('parses UTC arrays, bare ISO strings and ordinary dates', () => {
    expect(parseGuideDate([2026, 12, 24, 8, 30]).toISOString()).toBe(
      '2026-12-24T08:30:00.000Z',
    );
    expect(parseGuideDate('2026-12-24T08:30:15').toISOString()).toBe(
      '2026-12-24T08:30:15.000Z',
    );
    expect(parseGuideDate('2026-12-24').toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });

  it('normalizes array times to ISO strings and removes duplicate airings', () => {
    const entries = [
      { title: 'News', startTime: [2026, 12, 24, 8, 0], endTime: [2026, 12, 24, 8, 30] },
      { title: 'News', startTime: '2026-12-24T08:00:00Z', endTime: '2026-12-24T08:30:00Z' },
      { title: 'Weather', start_time: '2026-12-24T08:30:00Z', end_time: '2026-12-24T09:00:00Z' },
    ] as unknown as EpgEntry[];
    const out = normalizeEpgTimeline(entries);
    expect(out).toHaveLength(2);
    expect(out[0].startTime).toBe('2026-12-24T08:00:00Z');
    expect(out[1].title).toBe('Weather');
  });

  it('merges a two-slot show and leaves a gap as one empty cell', () => {
    const slots = [
      slot('08:00', '2026-12-24T08:00:00Z'),
      slot('08:30', '2026-12-24T08:30:00Z'),
      slot('09:00', '2026-12-24T09:00:00Z'),
    ];
    const timeline = [
      {
        title: 'Movie',
        start_time: '2026-12-24T08:00:00Z',
        end_time: '2026-12-24T09:00:00Z',
      },
    ] as unknown as EpgEntry[];
    const merged = mergeShowSlots(slots, timeline);
    expect(merged).toEqual([
      { show: timeline[0], startSlot: '08:00', colspan: 2 },
      { show: null, startSlot: '09:00', colspan: 1 },
    ]);
  });

  it('builds privacy and normal YouTube embed links', () => {
    const embed = buildGuideYouTubeEmbed('https://www.youtube.com/watch?v=abc123', false, 'http://box');
    expect(embed).toContain('https://www.youtube.com/embed/abc123?');
    expect(embed).toContain('origin=http%3A%2F%2Fbox');

    const list = buildGuideYouTubeEmbed('https://youtu.be/xyz?list=PL1', true, 'http://box');
    expect(list).toContain('https://www.youtube-nocookie.com/embed/xyz?');

    expect(buildGuideYouTubeEmbed('https://example.com/nope', false, 'http://box')).toBeNull();
  });
});
