import { describe, expect, it } from 'vitest';

import {
  epgEventTime,
  epgProgressLabel,
  epgStartLabel,
  sdAccountRefusalHint,
  sdEventLabel,
  sdFailedAtNote,
  sdFreshnessLabel,
  sdRetryNote,
} from './about-guide.util';
import type { PsipEventRow, PsipGuide, SdEpgStatus, SdGrabStatus } from './native-media.service';

const row = (startOffsetSeconds: number, durationSeconds = 1800): PsipEventRow =>
  ({ startOffsetSeconds, durationSeconds }) as PsipEventRow;

const guide = (stationClockAgeDays: number): PsipGuide =>
  ({
    stationGpsSeconds: 315_964_800 + 1_700_000_000,
    stationClockAgeDays,
  }) as PsipGuide;

describe('about-guide.util', () => {
  it('words each on-air fetch stage', () => {
    expect(epgProgressLabel(null)).toBe('Starting…');
    expect(epgProgressLabel({ stage: 'tuning' } as never)).toBe('Tuning the mux…');
    expect(epgProgressLabel({ stage: 'tables' } as never)).toBe('Reading guide tables…');
    expect(epgProgressLabel({ stage: 'eit', done: 2, total: 5 } as never)).toBe(
      'Reading schedules (EIT 2/5)…',
    );
    expect(epgProgressLabel({ stage: 'eit', done: 0, total: 0 } as never)).toBe(
      'Reading schedules…',
    );
    expect(epgProgressLabel({ stage: 'ett', done: 1, total: 3 } as never)).toBe(
      'Reading descriptions (ETT 1/3)…',
    );
    expect(epgProgressLabel({ stage: 'done' } as never)).toBe('Almost done…');
    expect(epgProgressLabel({ stage: 'other' } as never)).toBe('Working…');
  });

  it('shows an anchored PSIP wall clock only when the station clock is good', () => {
    const good = guide(0);
    expect(epgEventTime(good, row(120))).toBe(
      new Date(1_700_000_120 * 1000).toLocaleString(),
    );
    expect(epgEventTime(guide(2), row(120))).toBeNull();
    expect(epgEventTime(null, row(120))).toBeNull();
    expect(epgStartLabel(good, row(120))).toBe(epgEventTime(good, row(120)));
  });

  it('uses relative PSIP starts when the station clock is off', () => {
    const dead = guide(-7314);
    expect(epgStartLabel(dead, row(-600))).toBe('10 min ago');
    expect(epgStartLabel(dead, row(30))).toBe('now');
    expect(epgStartLabel(dead, row(300))).toBe('in 5 min');
  });

  it('escalates the capture freshness wording with age', () => {
    const status = (ageDays: number | null, available = true) =>
      ({ available, ageDays }) as SdEpgStatus;
    expect(sdFreshnessLabel(null)).toBeNull();
    expect(sdFreshnessLabel(status(0, false))).toBeNull();
    expect(sdFreshnessLabel(status(null))).toBeNull();
    expect(sdFreshnessLabel(status(0))).toContain('today');
    expect(sdFreshnessLabel(status(3))).toBe('Capture downloaded 3 days ago.');
    expect(sdFreshnessLabel(status(30))).toContain('re-run');
  });

  it('renders Schedules Direct event starts in both directions', () => {
    expect(sdEventLabel({ startOffsetSeconds: -1500 })).toBe('25 min ago');
    expect(sdEventLabel({ startOffsetSeconds: -5400 })).toBe('1 h 30 min ago');
    expect(sdEventLabel({ startOffsetSeconds: 30 })).toBe('now');
    expect(sdEventLabel({ startOffsetSeconds: 300 })).toBe('in 5 min');
    expect(sdEventLabel({ startOffsetSeconds: 4500 })).toBe('in 1 h 15 min');
  });

  it('dates a refused grab and names the only way to clear it', () => {
    const nowSecs = 1_700_000_000;
    const grab = {
      linked: true,
      running: false,
      phase: null,
      ok: null,
      error: 'SD API error (HTTP 400): Access to account via JSON has been disabled.',
      retryAt: nowSecs + 86_400,
      failedAt: nowSecs - 3_600,
    } as SdGrabStatus;
    expect(sdFailedAtNote(grab)).toContain('last attempt');
    expect(sdRetryNote(grab, nowSecs * 1000)).toContain('automatic retry after');
    expect(sdRetryNote(grab, (nowSecs + 90_000) * 1000)).toBeNull();
    expect(sdAccountRefusalHint(grab)).toContain('service@schedulesdirect.org');

    const network = { ...grab, error: 'connection reset by peer', failedAt: null, retryAt: null };
    expect(sdFailedAtNote(network)).toBeNull();
    expect(sdRetryNote(network, nowSecs * 1000)).toBeNull();
    expect(sdAccountRefusalHint(network)).toBeNull();
    expect(sdAccountRefusalHint({ ...grab, error: null })).toBeNull();
  });
});
