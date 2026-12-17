import { describe, expect, it } from 'vitest';

import { parseRate, rateChoice, rateHint, rateOptions } from './tts-rate.util';

describe('the spoken-word rate picker', () => {
  it('offers the presets, and keeps a stored rate that is not one of them', () => {
    expect(rateOptions(null).map((option) => option.value)).toEqual(['130', '160', '190', '220']);
    const odd = rateOptions(175);
    expect(odd.map((option) => option.value)).toContain('175');
    // The odd value reads as its own pace, not as a blank row.
    expect(odd[odd.length - 1].label).toBe('175 words a minute');
    // A preset is never listed twice by its own stored value.
    expect(rateOptions(160)).toHaveLength(4);
  });

  it('marks the stored rate, and blank for this machine’s own', () => {
    expect(rateChoice(null)).toBe('');
    expect(rateChoice(130)).toBe('130');
  });

  it('says which pace is in force, and whose it is', () => {
    expect(rateHint(null, null)).toContain('How fast');
    expect(rateHint(null, 160)).toContain("this machine's own pace");
    expect(rateHint(130, 130)).toBe('Reading aloud at about 130 words a minute.');
    // A stored choice the shell overrode still reports the pace really used.
    expect(rateHint(130, 160)).toContain('160');
  });

  it('reads a select value as a rate, and blank as the machine default', () => {
    expect(parseRate('')).toBeNull();
    expect(parseRate('   ')).toBeNull();
    expect(parseRate('190')).toBe(190);
    expect(parseRate('abc')).toBeNull();
    expect(parseRate('0')).toBeNull();
    expect(parseRate('188.6')).toBe(189);
  });
});
