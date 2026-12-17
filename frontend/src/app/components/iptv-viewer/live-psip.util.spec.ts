import { describe, expect, it } from 'vitest';

import { LivePsipChannel, LivePsipSnapshot } from '../../services/native-media.service';
import { formatPsipStarts, pickPsipChannel } from './live-psip.util';

function channel(overrides: Partial<LivePsipChannel>): LivePsipChannel {
  return {
    vchannel: null,
    shortName: null,
    programNumber: null,
    now: null,
    next: null,
    ...overrides,
  };
}

describe('pickPsipChannel', () => {
  const snapshot: LivePsipSnapshot = {
    captureAgeSeconds: 1,
    channels: [
      channel({ vchannel: '33.1', shortName: 'KTVW-DT' }),
      channel({ vchannel: '33.2', shortName: 'KTVW-SD' }),
      channel({ vchannel: '15.3', shortName: 'KTVK-HD' }),
    ],
  };

  it('matches the broadcast callsign before sibling channels', () => {
    expect(pickPsipChannel(snapshot, 'KTVW 33.1', null)?.shortName).toBe('KTVW-DT');
    expect(pickPsipChannel(snapshot, 'KTVK 15.3', 'KTVK-HD')?.vchannel).toBe('15.3');
  });

  it('matches on the virtual channel number', () => {
    expect(pickPsipChannel(snapshot, 'Channel 15.3')?.shortName).toBe('KTVK-HD');
  });

  it('matches a callsign through the station-id spelling (KFPH-CD vs KFPHCD.us@SD)', () => {
    const mux: LivePsipSnapshot = {
      captureAgeSeconds: 1,
      channels: [
        channel({ vchannel: '33.1', shortName: 'KTVW-DT' }),
        channel({ vchannel: '33.2', shortName: 'KFPH-HD' }),
        channel({ vchannel: '35.1', shortName: 'KFPH-CD' }),
      ],
    };
    expect(pickPsipChannel(mux, 'KFPHCD.us@SD')?.vchannel).toBe('35.1');
    expect(pickPsipChannel(mux, 'UniMás 35.1')?.vchannel).toBe('35.1');
  });

  it('does not let "13.1" substring-match a 3.1 sibling', () => {
    const lowBand: LivePsipSnapshot = {
      captureAgeSeconds: 0,
      channels: [
        channel({ vchannel: '3.1', shortName: 'KTVK-LD' }),
        channel({ vchannel: '13.1', shortName: 'KTVK-13' }),
      ],
    };
    expect(pickPsipChannel(lowBand, 'KTVK 13.1')?.vchannel).toBe('13.1');
  });

  it('falls back to the first row for a renamed station', () => {
    expect(pickPsipChannel(snapshot, 'My Local Station')?.vchannel).toBe('33.1');
  });

  it('is null-safe with no data', () => {
    expect(pickPsipChannel(null, 'KTVW')).toBeNull();
    expect(pickPsipChannel({ channels: [], captureAgeSeconds: 0 }, 'KTVW')).toBeNull();
  });
});

describe('formatPsipStarts', () => {
  it('speaks in relative terms', () => {
    expect(formatPsipStarts(-30)).toBe('now');
    expect(formatPsipStarts(0)).toBe('now');
    expect(formatPsipStarts(45)).toBe('in <1 min');
    expect(formatPsipStarts(60)).toBe('in 1 min');
    expect(formatPsipStarts(12 * 60)).toBe('in 12 min');
    expect(formatPsipStarts(2 * 3600)).toBe('in 2 h');
  });

  it('ignores junk', () => {
    expect(formatPsipStarts(Number.NaN)).toBe('');
  });
});
