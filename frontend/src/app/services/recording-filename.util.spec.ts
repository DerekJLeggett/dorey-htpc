import { describe, expect, it } from 'vitest';
import {
  buildRecordingFileName,
  parseLegacyRecordingFilename,
  parseRecordingFileName,
  recordingStampDate,
  recordingTimestampLabel,
  sanitizeFileNamePart,
} from './recording-filename.util';

describe('recording-filename.util', () => {
  it('builds Show__Channel_date names and parses them back', () => {
    const d = new Date(2026, 8, 13, 14, 30); // Sep 13 2026, 14:30 local
    const name = buildRecordingFileName({ show: 'Good Morning America', channel: 'KABC-DT', date: d }, 'mp4');
    expect(name).toBe('Good_Morning_America__KABC-DT_20260913_1430.mp4');

    const parsed = parseRecordingFileName(name);
    expect(parsed.show).toBe('Good_Morning_America');
    expect(parsed.channel).toBe('KABC-DT');
    expect(parsed.descriptive).toBe(true);
    expect(parsed.date.getFullYear()).toBe(2026);
    expect(parsed.date.getHours()).toBe(14);
    expect(parsed.date.getMinutes()).toBe(30);
  });

  it('omits the channel when absent (radio style)', () => {
    const name = buildRecordingFileName({ show: 'WBEZ 91.5' }, 'webm');
    expect(name).toMatch(/^WBEZ_91\.5_\d{8}_\d{4}\.webm$/);
    const parsed = parseRecordingFileName(name);
    expect(parsed.show).toBe('WBEZ_91.5');
    expect(parsed.channel).toBe('');
    expect(parsed.descriptive).toBe(true);
  });

  it('sanitizes illegal characters and trims length', () => {
    expect(sanitizeFileNamePart('A/B\\C:D*E?F"G<H>I|J')).toBe('A_B_C_D_E_F_G_H_I_J');
    expect(sanitizeFileNamePart('x'.repeat(100)).length).toBe(60);
    // `__` inside a part is collapsed to `_` so the separator stays unambiguous
    const name = buildRecordingFileName({ show: 'We__are', channel: 'TV' }, 'mp4');
    expect(name).toContain('We_are__TV_');
  });

  it('parses legacy iptv-<epochMs>.mp4 names', () => {
    const ts = Date.now();
    const parsed = parseRecordingFileName(`iptv-${ts}.mp4`);
    expect(parsed.descriptive).toBe(false);
    expect(parsed.date.getTime()).toBe(ts);
  });

  it('falls back to file date for unrecognized names', () => {
    const fb = new Date(2026, 0, 2, 3, 4);
    const parsed = parseRecordingFileName('some-other-file.mp4', fb);
    expect(parsed.descriptive).toBe(false);
    expect(parsed.date).toBe(fb);
  });

  it('parses legacy channel_show_timestamp names and channel_timestamp names', () => {
    expect(parseLegacyRecordingFilename('CNN_Show_Title_20260205T020000Z.mp4')).toEqual({
      channel: 'CNN',
      show: 'Show Title',
      timestamp: '20260205T020000Z',
    });
    expect(parseLegacyRecordingFilename('CNN_20260205T020000Z.webm')).toEqual({
      channel: 'CNN',
      show: '',
      timestamp: '20260205T020000Z',
    });
    expect(parseLegacyRecordingFilename('CNN_20260205T020000Z.TS')).not.toBeNull();
  });

  it('rejects legacy names without a timestamp', () => {
    expect(parseLegacyRecordingFilename('')).toBeNull();
    expect(parseLegacyRecordingFilename(null)).toBeNull();
    expect(parseLegacyRecordingFilename('CNN_Show.mp4')).toBeNull();
    expect(parseLegacyRecordingFilename('CNN_20260205T020000Z.mkv')).toBeNull();
    expect(parseLegacyRecordingFilename('CNN_20260205T020000Z_bad.mp4')).toBeNull();
  });

  it('converts a compact UTC stamp to a date and label', () => {
    const date = recordingStampDate('20260205T020000Z');
    expect(date?.toISOString()).toBe('2026-02-05T02:00:00.000Z');
    expect(recordingStampDate('not-a-stamp')).toBeNull();
    expect(recordingStampDate('20269999T999999Z')).toBeNull();
    expect(recordingTimestampLabel('20260205T020000Z')).toBe(
      new Date('2026-02-05T02:00:00Z').toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    );
    expect(recordingTimestampLabel('bad')).toBe('');
  });
});
