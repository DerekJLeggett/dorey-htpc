import { describe, expect, it } from 'vitest';

import type { SigintReport } from '../models/sigint.model';
import {
  ageLabel,
  bandOf,
  barsFor,
  changedGroups,
  changedSentence,
  chartSummary,
  formatHz,
  kindTone,
  signalRows,
  surveyHeadline,
  surveyMeta,
  ticksFor,
} from './sigint.util';

function report(overrides: Partial<SigintReport> = {}): SigintReport {
  return {
    directory: '/data/sigint/surveys',
    snapshot: '20261123T180058Z',
    previous: '20261123T173936Z',
    atMs: 1_795_456_858_381,
    sensor: 'rtl_power',
    info: { lo_hz: 88_000_000, hi_hz: 108_000_000, floor_db: -36.94 },
    count: 2,
    emissions: [
      { freq_hz: 93_312_432, bandwidth_hz: 39_062, kind: 'broadcast_fm', service: 'FM broadcast', snr_db: 16.91 },
      { freq_hz: 103_507_614, bandwidth_hz: 195_310, kind: 'broadcast_fm', service: 'FM broadcast', snr_db: 28.4 },
    ],
    changed: { appeared: [], vanished: [], changed: [] },
    note: null,
    ...overrides,
  };
}

describe('sigint plot', () => {
  it('formats a frequency in the unit a person reads it in', () => {
    expect(formatHz(103_507_614)).toBe('103.508 MHz');
    expect(formatHz(1_090_000_000)).toBe('1.0900 GHz');
    expect(formatHz(162_475)).toBe('162.5 kHz');
    expect(formatHz(0)).toBe('—');
    expect(formatHz(Number.NaN)).toBe('—');
  });

  it('draws the sensor window when it has one, and pads the rows when it does not', () => {
    const withInfo = bandOf(report());
    expect(withInfo).toEqual({ loHz: 88_000_000, hiHz: 108_000_000, fromInfo: true });

    const derived = bandOf(
      report({ info: null, count: 1, emissions: [report().emissions[1]] }),
    );
    expect(derived?.fromInfo).toBe(false);
    expect(derived!.loHz).toBeLessThan(103_507_614);
    expect(derived!.hiHz).toBeGreaterThan(103_507_614);
    expect(bandOf(null)).toBeNull();
  });

  it('places one bar per emission inside the window, sized by signal', () => {
    const bars = barsFor(report());
    expect(bars.length).toBe(2);
    const [quiet, loud] = bars;
    expect(quiet.left).toBeGreaterThanOrEqual(0);
    expect(loud.left + loud.width).toBeLessThanOrEqual(100.001);
    // The louder station is the taller bar; neither is zero height.
    expect(loud.height).toBeGreaterThan(quiet.height);
    expect(quiet.height).toBeGreaterThan(0);
    expect(quiet.title).toContain('93.312 MHz');
    expect(quiet.title).toContain('16.9 dB SNR');
    expect(barsFor(null)).toEqual([]);
  });

  it('scales a tuned frontend by dBm, because a sweep and a tuner differ', () => {
    const dvb = report({
      sensor: 'dvb',
      info: null,
      emissions: [
        { freq_hz: 497_000_000, kind: 'atsc_tv', signal_dbm: -49, snr_db: null },
        { freq_hz: 587_000_000, kind: 'atsc_tv', signal_dbm: -54, snr_db: null },
      ],
    });
    const bars = barsFor(dvb);
    expect(bars.length).toBe(2);
    // Bars come back in frequency order, so the LOWER frequency is the louder
    // one here (-49 dBm against -54) — the height must follow the level, not
    // the position.
    expect(bars[0].height).toBeGreaterThan(bars[1].height);
    expect(bars[0].title).toContain('-49.0 dBm');
  });

  it('names the strongest signal in the headline, not the first one', () => {
    const headline = surveyHeadline(report());
    expect(headline).toContain('2 signals');
    expect(headline).toContain('88.000 MHz–108.000 MHz');
    expect(headline).toContain('strongest 103.508 MHz');
    expect(surveyHeadline(report({ count: 0 }))).toContain('found nothing');
  });

  it('says when the survey was taken, and never invents a time', () => {
    const now = 1_795_456_858_381 + 4 * 60_000;
    expect(ageLabel(1_795_456_858_381, now)).toBe('4 min ago');
    expect(ageLabel(Date.now() - 5_000, Date.now())).toBe('just now');
    expect(ageLabel(null)).toBe('time not recorded');
    expect(surveyMeta(report(), now)).toContain('rtl_power');
    expect(surveyMeta(report(), now)).toContain('floor -36.9 dB');
    expect(surveyMeta(report(), now)).toContain('4 min ago');
  });

  it('lists every emission with its service, bandwidth and level', () => {
    const rows = signalRows(report());
    expect(rows.map((row) => row.frequency)).toEqual(['93.312 MHz', '103.508 MHz']);
    expect(rows[1].bandwidth).toBe('195.3 kHz');
    expect(rows[1].level).toBe('28.4 dB SNR');
    expect(rows[0].service).toBe('FM broadcast');
  });

  it('words the change since the previous snapshot, including none', () => {
    expect(changedSentence(report())).toContain('Nothing changed');
    expect(
      changedSentence(
        report({
          changed: {
            appeared: [{ frequency: '92.297 MHz', kind: 'broadcast_fm' }],
            vanished: [{ frequency: '104.719 MHz', kind: 'broadcast_fm' }],
            changed: [{ frequency: '101.506 MHz', kind: 'broadcast_fm', deltaDb: 3.2 }],
          },
        }),
      ),
    ).toBe('1 appeared · 1 vanished · 1 changed level since the previous survey.');
    expect(changedSentence(report({ changed: null }))).toContain('nothing to compare');
    // A first survey cannot have a previous one, so it says so on its own.
    expect(changedSentence(report({ changed: null, previous: null }))).toContain(
      'First survey',
    );

    const groups = changedGroups(
      report({
        changed: {
          appeared: [{ frequency: '92.297 MHz', kind: 'broadcast_fm' }],
          vanished: [],
          changed: [{ frequency: '101.506 MHz', deltaDb: -2.4 }],
        },
      }),
    );
    expect(groups.map((group) => group.key)).toEqual(['appeared', 'changed']);
    expect(groups[0].rows[0]).toBe('+ 92.297 MHz · broadcast_fm');
    expect(groups[1].rows[0]).toBe('101.506 MHz -2.4 dB');
    expect(changedGroups(report())).toEqual([]);
  });

  it('draws three axis ticks and keeps an unknown kind away from the stylesheet', () => {
    const ticks = ticksFor(report());
    expect(ticks.map((tick) => tick.at)).toEqual([0, 50, 100]);
    expect(ticks[0].label).toBe('88.000 MHz');
    expect(kindTone('broadcast_fm')).toBe('broadcast_fm');
    expect(kindTone('a-kind-from-a-newer-band-plan')).toBe('unknown');
    expect(kindTone(undefined)).toBe('unknown');
  });

  it('has a chart description a screen reader can use instead of the drawing', () => {
    const label = chartSummary(report());
    expect(label).toContain('2 signal(s)');
    expect(label).toContain('88.000 MHz to 108.000 MHz');
    expect(chartSummary(report({ count: 0, emissions: [] }))).toContain('empty');
    expect(chartSummary(null)).toBe('No survey to plot.');
  });
});
