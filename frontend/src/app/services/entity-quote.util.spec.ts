import { describe, expect, it } from 'vitest';

import { QUOTE_STALL_MS, quoteBackfillStalled, timeAgo } from './entity-quote.util';

describe('entity quote backfill helpers', () => {
  const now = 1_800_000_000_000;

  it('calls the queue stalled only when work is waiting and nothing has been asked', () => {
    // Normal: asked a minute ago, plenty left.
    expect(quoteBackfillStalled({ missing: 1200, sources: 220, asked: 20, lastMs: now - 60_000 }, now)).toBe(
      false,
    );
    // An hour of silence with work queued is the model, not the queue.
    expect(
      quoteBackfillStalled({ missing: 1200, sources: 220, asked: 20, lastMs: now - QUOTE_STALL_MS - 1 }, now),
    ).toBe(true);
    // Nothing waiting: quiet is correct.
    expect(quoteBackfillStalled({ missing: 0, sources: 0, asked: 220, lastMs: now - 9e6 }, now)).toBe(false);
    // Never asked at all is a fresh install, not a stall.
    expect(quoteBackfillStalled({ missing: 12, sources: 3, asked: 0, lastMs: 0 }, now)).toBe(false);
    // A shell that cannot answer says nothing rather than inventing a state.
    expect(quoteBackfillStalled(null, now)).toBe(false);
  });

  it('reads a stamp as one of three plain phrases', () => {
    expect(timeAgo(0, now)).toBe('');
    expect(timeAgo(now - 20_000, now)).toBe('just now');
    expect(timeAgo(now - 6 * 60_000, now)).toBe('6 min ago');
    expect(timeAgo(now - 3 * 3_600_000, now)).toBe('3 h ago');
    // A stamp in the future (a clock that moved) reads as "just now", never
    // as a negative age.
    expect(timeAgo(now + 60_000, now)).toBe('just now');
  });
});
