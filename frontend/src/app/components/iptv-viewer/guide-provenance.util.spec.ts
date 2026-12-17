import { describe, expect, it } from 'vitest';

import {
  channelSourceTitle,
  guideGapReason,
  guideProvenanceLabel,
} from './guide-provenance.util';

describe('guideProvenanceLabel', () => {
  it('names the lineup a covered row came from', () => {
    expect(
      guideProvenanceLabel({ guideSource: 'Schedules Direct · USA-AMZPV-X', guideGap: null }),
    ).toBe('Schedules Direct · USA-AMZPV-X');
  });

  it('turns an empty row into the reason it is empty', () => {
    expect(
      guideProvenanceLabel({
        guideSource: null,
        guideGap: 'not in USA-AMZPV-X — the Schedules Direct streaming lineup does not carry this channel',
      }),
    ).toContain('not in USA-AMZPV-X');
  });

  it('says nothing for a row the shell did not annotate', () => {
    expect(guideProvenanceLabel(null)).toBeNull();
    expect(guideProvenanceLabel({})).toBeNull();
    expect(guideProvenanceLabel({ guideSource: '  ', guideGap: '' })).toBeNull();
  });
});

describe('channelSourceTitle', () => {
  it('keeps the delivery path and appends the guide provenance', () => {
    expect(channelSourceTitle(false, { guideSource: 'Schedules Direct · USA-AMZPV-X' })).toBe(
      'IPTV — internet-delivered channel · Guide: Schedules Direct · USA-AMZPV-X',
    );
    // The OTA path is the tuner one; an SD-mapped scan row reads it.
    expect(channelSourceTitle(true, null)).toBe(
      'OTA — over-the-air broadcast received via your tuner',
    );
  });

  it('carries the gap reason instead of a source', () => {
    const title = channelSourceTitle(false, { guideGap: 'guide not collected yet' });
    expect(title).toContain('No guide: guide not collected yet');
  });
});

describe('guideGapReason', () => {
  it('is the reason, and null when there is none', () => {
    expect(guideGapReason({ guideGap: ' not in USA-AMZPV-X ' })).toBe('not in USA-AMZPV-X');
    expect(guideGapReason({ guideSource: 'Schedules Direct · USA-AMZPV-X' })).toBeNull();
    expect(guideGapReason(undefined)).toBeNull();
  });
});
