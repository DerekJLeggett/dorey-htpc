import { describe, expect, it } from 'vitest';

import { guideAiringAt, normalizeAiringTitle, psipAgreesWithGuide } from './psip-guide.util';

/**
 * The guide row that made this exist: MovieSphere Gold's guide said Hacksaw
 * Ridge was on at 10:45 while the station was already sending The Road. PSIP
 * is what the mux actually broadcasts, so a disagreement must be visible.
 */
const MOVIESPHERE_GOLD = [
  {
    startTime: '2026-10-24T14:17:00Z',
    endTime: '2026-10-24T17:01:00Z',
    title: 'Hacksaw Ridge',
  },
  {
    startTime: '2026-10-24T17:01:00Z',
    endTime: '2026-10-24T19:12:00Z',
    title: 'The Road',
  },
];

/** 10:45 local (UTC-7) = 17:45Z. */
const AT = Date.parse('2026-10-24T17:45:00Z');

describe('guideAiringAt', () => {
  it('returns the row covering the instant, end-exclusively', () => {
    expect(guideAiringAt(MOVIESPHERE_GOLD, AT)?.title).toBe('The Road');
    // 10:01 local is The Road's first minute, 10:00 the last of Hacksaw.
    expect(guideAiringAt(MOVIESPHERE_GOLD, Date.parse('2026-10-24T17:01:00Z'))?.title).toBe(
      'The Road',
    );
    expect(
      guideAiringAt(MOVIESPHERE_GOLD, Date.parse('2026-10-24T17:00:59Z'))?.title,
    ).toBe('Hacksaw Ridge');
  });

  it('is null in a guide gap and for unparseable rows', () => {
    expect(guideAiringAt(MOVIESPHERE_GOLD, Date.parse('2026-10-24T19:30:00Z'))).toBeNull();
    expect(guideAiringAt([{ title: 'No times' }], AT)).toBeNull();
    expect(guideAiringAt(null, AT)).toBeNull();
  });

  it('reads the snake_case and array shapes the shell has sent', () => {
    const rows = [
      {
        start_time: '2026-10-24T17:01:00Z',
        end_time: '2026-10-24T19:12:00Z',
        title: 'The Road',
      },
      { startTime: [2026, 10, 24, 19, 12] as unknown as string, endTime: [2026, 10, 24, 21, 34] as unknown as string, title: 'Criminal' },
    ];
    expect(guideAiringAt(rows, AT)?.title).toBe('The Road');
    expect(
      guideAiringAt(rows, Date.parse('2026-10-24T20:00:00Z'))?.title,
    ).toBe('Criminal');
  });
});

describe('psipAgreesWithGuide', () => {
  it('agrees when PSIP and the covering guide row name the same programme', () => {
    expect(psipAgreesWithGuide({ title: 'The Road' }, MOVIESPHERE_GOLD, AT)).toBe('agree');
  });

  it('disagrees when the guide is still showing the previous programme', () => {
    // The live complaint: the guide has not rolled over, PSIP has.
    const stale = [
      { startTime: '2026-10-24T16:17:00Z', endTime: '2026-10-24T18:30:00Z', title: 'Hacksaw Ridge' },
    ];
    expect(psipAgreesWithGuide({ title: 'The Road' }, stale, AT)).toBe('disagree');
  });

  it('tolerates shortened and decorated titles', () => {
    expect(
      psipAgreesWithGuide({ title: 'The Road' }, [{ startTime: '2026-10-24T17:01:00Z', endTime: '2026-10-24T19:12:00Z', title: 'The Road (2009)' }], AT),
    ).toBe('agree');
    expect(
      psipAgreesWithGuide(
        { title: 'Hacksaw Ridge' },
        [{ startTime: '2026-10-24T14:17:00Z', endTime: '2026-10-24T17:01:00Z', title: 'MOVIE: Hacksaw Ridge' }],
        Date.parse('2026-10-24T15:00:00Z'),
      ),
    ).toBe('agree');
  });

  it('does not call a one-word overlap agreement', () => {
    expect(
      psipAgreesWithGuide({ title: 'Night' }, [{ startTime: '2026-10-24T17:01:00Z', endTime: '2026-10-24T19:12:00Z', title: 'Night Shift' }], AT),
    ).toBe('disagree');
  });

  it('is unknown without PSIP, a guide row, or titles', () => {
    expect(psipAgreesWithGuide(null, MOVIESPHERE_GOLD, AT)).toBe('unknown');
    expect(psipAgreesWithGuide({ title: 'The Road' }, [], AT)).toBe('unknown');
    expect(psipAgreesWithGuide({ title: 'The Road' }, null, AT)).toBe('unknown');
    expect(psipAgreesWithGuide({ title: '' }, MOVIESPHERE_GOLD, AT)).toBe('unknown');
    expect(
      psipAgreesWithGuide({ title: 'The Road' }, [{ startTime: '2026-10-24T17:01:00Z', endTime: '2026-10-24T19:12:00Z' }], AT),
    ).toBe('unknown');
  });
});

describe('normalizeAiringTitle', () => {
  it('folds case, punctuation, years and syndicator prefixes', () => {
    expect(normalizeAiringTitle('  The Road (2009) ')).toBe('the road');
    expect(normalizeAiringTitle('MOVIE: Hacksaw Ridge')).toBe('hacksaw ridge');
    expect(normalizeAiringTitle(null)).toBe('');
    expect(normalizeAiringTitle('Law & Order: SVU')).toBe('law order svu');
  });
});
