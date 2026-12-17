import { describe, expect, it } from 'vitest';

import { watchHealthSentence } from './car-watch-health.util';
import { CarWatchHealth } from '../models/car-shopper.model';

const NOW = 1_800_000_000_000;

function health(over: Partial<CarWatchHealth> = {}): CarWatchHealth {
  return {
    watches: [
      {
        id: 1,
        label: 'Trucks',
        enabled: true,
        lastRunMs: NOW - 12 * 60_000,
        lastError: null,
        listingCount: 40,
        goneCount: 2,
        newCount: 0,
      },
    ],
    lastRunMs: NOW - 12 * 60_000,
    lastError: null,
    listings: 40,
    gone: 2,
    newCount: 0,
    enabled: 1,
    callsToday: 5,
    dailyCap: 25,
    ...over,
  };
}

describe('watchHealthSentence', () => {
  it('says nothing at all about a build that cannot answer', () => {
    expect(watchHealthSentence(null, NOW)).toBe('');
  });

  it('says there is nothing to report yet instead of an empty pass', () => {
    const sentence = watchHealthSentence(health({ watches: [], lastRunMs: null }), NOW);
    expect(sentence).toContain('No watch yet');
  });

  it('names the last pass, what is kept and what today has cost', () => {
    expect(watchHealthSentence(health(), NOW)).toBe(
      'Last pass 12 min ago · 1 of 1 watch on · 40 cars kept (2 no longer listed) · 5 of today\'s 25 lookups spent.',
    );
  });

  // The shape that reads healthiest and is the real failure: cars on file, a
  // budget untouched, and a pass that has never happened.
  it('stops a starved watch from looking healthy', () => {
    const sentence = watchHealthSentence(
      health({ lastRunMs: null, callsToday: 0, newCount: 0 }),
      NOW,
    );
    expect(sentence).toContain('No pass has run yet');
    expect(sentence).toContain('0 of today\'s 25 lookups spent');
  });

  it('says what is unannounced and why, and counts days for an old pass', () => {
    const sentence = watchHealthSentence(
      health({ lastRunMs: NOW - 50 * 3_600_000, newCount: 3, gone: 0 }),
      NOW,
    );
    expect(sentence).toContain('Last pass 2 days ago');
    expect(sentence).toContain('3 not seen yet');
    expect(sentence).not.toContain('no longer listed');
  });

  it('never invents a limit for a host that claims none', () => {
    const sentence = watchHealthSentence(health({ dailyCap: 0, callsToday: 1 }), NOW);
    expect(sentence).toContain('1 lookup spent today');
    expect(sentence).not.toContain('of today');
  });
});
