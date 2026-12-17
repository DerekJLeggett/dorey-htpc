import { describe, expect, it } from 'vitest';

import type { DvrSeriesSweepState } from './native-media.service';
import { checkedLabel, ruleSweepLine, ruleSweepStat, seriesSweepLine } from './series-sweep.util';

function state(over: Partial<DvrSeriesSweepState['report']> = {}): DvrSeriesSweepState {
  return {
    atMs: 1_000_000,
    report: {
      rules: 4,
      wanted: 12,
      booked: 3,
      already: 2,
      unresolved: 1,
      clashes: 1,
      capped: 0,
      deferred: 0,
      ...over,
    },
  };
}

describe('what the series sweep did', () => {
  it('says nothing when no sweep has run here', () => {
    // No record is not "nothing happened": it is "nothing has looked".
    expect(seriesSweepLine(null, 1_000_000)).toBe('');
  });

  it('prices a pass that booked airings', () => {
    const line = seriesSweepLine(state(), 1_000_000 + 12 * 60_000);
    expect(line).toContain('4 series rules');
    expect(line).toContain('3 airings booked');
    expect(line).toContain('1 on a channel it cannot record');
    expect(line).toContain('checked 12 min ago');
    // `already` is the queue's business: the library already lists those rows,
    // so the line must not restate that count.
    expect(line).not.toContain('2 already');
    expect(line).not.toContain('already queued');
  });

  it('says an airing that lost its slot is waiting, not lost', () => {
    const line = seriesSweepLine(state({ deferred: 2 }), 1_000_000);
    expect(line).toContain('2 waiting for a free tuner');
    expect(line).toContain('booked automatically when one frees');
    // A deferred airing is not a failure: it must not be worded as one.
    expect(line).not.toContain('skipped');
  });

  it('says a quiet pass was quiet, and why a pass with no rules ran at all', () => {
    expect(seriesSweepLine(state({ booked: 0, clashes: 0, unresolved: 0 }), 1_000_000))
      .toContain('nothing new to book');
    expect(seriesSweepLine(state({ rules: 0 }), 1_000_000)).toContain(
      'No series rule is on',
    );
  });

  it('names a cap, and dates a report in the unit that reads', () => {
    expect(seriesSweepLine(state({ capped: 3 }), 1_000_000)).toContain(
      "3 past the pass's own cap",
    );
    expect(checkedLabel(0, 20_000)).toBe('just now');
    expect(checkedLabel(0, 45 * 60_000)).toBe('45 min ago');
    expect(checkedLabel(0, 3 * 3_600_000)).toBe('3 h ago');
    expect(checkedLabel(0, 2 * 86_400_000)).toBe('2 d ago');
  });
});

describe('one rule of the last sweep', () => {
  const withRules = (): DvrSeriesSweepState => ({
    atMs: 1_000_000,
    report: state().report,
    rules: [
      {
        key: 'IONPlus.us::Magnum',
        stationId: 'IONPlus.us',
        showTitle: 'Magnum',
        wanted: 5,
        booked: 3,
        already: 2,
        unresolved: 0,
        clashes: 0,
        capped: 0,
        deferred: 1,
      },
    ],
  });

  it('matches the station the way the sweep does, and says nothing for a stranger', () => {
    const state = withRules();
    // The page writes the guide's `@SD` mint; the rule was made on the catalog id.
    expect(ruleSweepStat(state, 'IONPLUS.us@SD', 'magnum')?.booked).toBe(3);
    expect(ruleSweepStat(state, 'IONTV.us@SD', 'Magnum')).toBeNull();
    expect(ruleSweepStat(state, 'IONPlus.us', 'Magnum P.I.')).toBeNull();
    // A shell that predates per-rule stats has no list at all.
    expect(
      ruleSweepStat({ ...withRules(), rules: undefined }, 'IONPlus.us', 'Magnum'),
    ).toBeNull();
  });

  it('prices the rule own numbers, and stays silent without any', () => {
    const stat = ruleSweepStat(withRules(), 'IONPlus.us', 'Magnum');
    const line = ruleSweepLine(stat, 1_000_000, 1_000_000 + 5 * 60_000);
    expect(line).toContain('Last sweep: 3 booked');
    expect(line).toContain('1 waiting for a slot');
    expect(line).toContain('5 min ago');
    // No stat (nothing ran, or this build cannot say) is an empty string: the
    // tile says nothing rather than an invented zero.
    expect(ruleSweepLine(null, 0, 0)).toBe('');
    expect(
      ruleSweepLine(
        { ...stat!, booked: 0, deferred: 0, unresolved: 0, wanted: 0 },
        1_000_000,
        1_000_000,
      ),
    ).toBe('');
  });
});
