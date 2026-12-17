import { describe, expect, it } from 'vitest';

import { analysisBacklogSentence, analysisQueueLine } from './analysis-backlog.util';

/**
 * One number, one sentence: About, the entities page and the home briefing card
 * all price the same queue, so the wording lives in one place and this pins it.
 */
describe('analysisBacklogSentence', () => {
  it('prices the queue at the slower of the two rates, and says which', () => {
    // 4 waiting at 0.5/h is 8 h; this week sustained 0.14/h, i.e. 28 h. The
    // week's figure is the only evidence of what the box KEEPS UP, so it wins.
    const line = analysisBacklogSentence(4, 0.5, 24 / (7 * 24))!;
    expect(line).toContain('4 sources waiting');
    expect(line).toContain('about 28 h');
    expect(line).toContain("this week's pace of 0.1/h");
  });

  it('uses the day rate when the week has not been slower', () => {
    // 0.25/h today against 2/h across the week: the day is the slower one, so a
    // catch-up burst cannot inflate this week's ordinary pace.
    const line = analysisBacklogSentence(2, 0.25, 2)!;
    expect(line).toContain('about 8 h');
    expect(line).toContain('the current rate');
  });

  it('says nothing for a drained queue', () => {
    expect(analysisBacklogSentence(0, 1, 1)).toBeNull();
  });

  it('refuses to promise a duration with no rate behind it', () => {
    const line = analysisBacklogSentence(40, 0, 0)!;
    expect(line).toContain('no estimate until the model answers');
  });
});

describe('analysisQueueLine', () => {
  const now = 1_800_000_000_000;

  it('adds the silence to a starved index', () => {
    const line = analysisQueueLine(4, 0.5, 24 / (7 * 24), now - 9 * 3_600_000, now)!;
    expect(line).toContain('4 sources waiting');
    expect(line).toContain('about 28 h');
    expect(line).toContain('nothing analysed for 9 h');
  });

  it('stays quiet about the silence while the index is moving', () => {
    // Five hours is under `entities::STARVE_MS`, so the queue is priced and the
    // sentence ends there — this is the line a healthy box reads.
    const line = analysisQueueLine(4, 0.5, 0, now - 5 * 3_600_000, now)!;
    expect(line).toContain('4 sources waiting');
    expect(line).not.toContain('nothing analysed');
  });

  it('says nothing at all for an empty queue, however long the silence', () => {
    expect(analysisQueueLine(0, 0.5, 0, now - 9 * 3_600_000, now)).toBeNull();
  });
});
