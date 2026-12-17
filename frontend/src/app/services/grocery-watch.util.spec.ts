import { describe, expect, it } from 'vitest';
import type { GroceryDealStatus } from '../models/kroger.model';
import { dealWatchLine, dealWatchPill, watchedLabel, whenSentence } from './grocery-watch.util';

const NOW = 1_800_000_000_000;

function status(overrides: Partial<GroceryDealStatus> = {}): GroceryDealStatus {
  return {
    enabled: true,
    chosen: null,
    envOff: false,
    hours: 6,
    lastPassMs: NOW - 3 * 3_600_000,
    nextDueMs: NOW + 3 * 3_600_000,
    watched: 2,
    announced: 1,
    ...overrides,
  };
}

describe('grocery watch sentences', () => {
  it('says when the pass ran, its pace, and how much there is to watch', () => {
    const line = dealWatchLine(status(), NOW);
    expect(line).toContain('Last checked 3 h ago');
    expect(line).toContain('every 6 h');
    expect(line).toContain('next in 3 h');
    expect(line).toContain('2 product(s) bought twice or more');
  });

  it('separates off from never-run, and neither from no-deals', () => {
    expect(dealWatchLine(status({ enabled: false, chosen: false }), NOW)).toContain(
      'The background deal watch is off — the last pass was 3 h ago',
    );
    expect(dealWatchLine(status({ enabled: false, lastPassMs: null, nextDueMs: null }), NOW)).toContain(
      'it has not run on this box',
    );
    // On, with no stamp: the pass has a schedule but has not looked yet.
    const fresh = dealWatchLine(status({ lastPassMs: null, nextDueMs: null }), NOW);
    expect(fresh).toContain('has not checked yet');
    expect(fresh).toContain('2 product(s) bought twice or more');
    // And a history with nothing repeatable says THAT, so a pass that will find
    // nothing is not a pass that has failed.
    expect(
      dealWatchLine(status({ lastPassMs: null, nextDueMs: null, watched: 0 }), NOW),
    ).toContain('nothing bought twice yet');
  });

  it('names a deployment veto, which is not a switch nobody pressed', () => {
    const vetoed = status({ enabled: false, envOff: true });
    expect(dealWatchLine(vetoed, NOW)).toContain('THEDOREY_GROCERY_DEALS=0');
    expect(dealWatchPill(vetoed)).toBe('off by deployment');
    expect(dealWatchPill(status())).toBe('on · every 6 h');
    expect(dealWatchPill(status({ enabled: false, chosen: false }))).toBe('off');
    // A shell that cannot answer is not a box with the watch off.
    expect(dealWatchLine(null, NOW)).toContain('cannot say');
  });

  it('counts a time that has not arrived as due, not as ago', () => {
    expect(whenSentence(NOW + 120_000, 'due', NOW)).toBe('in 2 min');
    expect(whenSentence(NOW - 120_000, 'due', NOW)).toBe('due now (2 min)');
    expect(whenSentence(NOW - 500, 'ago', NOW)).toBe('just now');
    expect(watchedLabel(0)).toBe('nothing bought twice yet');
  });
});
