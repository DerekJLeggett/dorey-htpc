import { describe, expect, it } from 'vitest';

import type { SystemStatus } from '../models/system-status.model';
import { bytesLabel, clockLabel, systemAriaLabel, systemLine, uptimeLabel } from './system-status.util';

function status(overrides: Partial<SystemStatus> = {}): SystemStatus {
  return {
    nowMs: 0,
    cores: 4,
    load1: null,
    load5: null,
    load15: null,
    cpuTempC: null,
    diskFreeBytes: null,
    diskTotalBytes: null,
    diskPath: null,
    uptimeSecs: null,
    ...overrides,
  };
}

describe('system status chip', () => {
  it('labels the clock with the weekday and a 24-hour time', () => {
    const date = new Date(2026, 10, 19, 21, 42, 5);
    expect(clockLabel(date)).toBe('Thu 21:42');
  });

  it('rounds bytes to something a person reads, and refuses a bad value', () => {
    expect(bytesLabel(46 * 1024 ** 3)).toBe('46 GB');
    expect(bytesLabel(1.2 * 1024 ** 4)).toBe('1.2 TB');
    expect(bytesLabel(9.42 * 1024 ** 3)).toBe('9.4 GB');
    expect(bytesLabel(null)).toBeNull();
    expect(bytesLabel(-1)).toBeNull();
    expect(bytesLabel(Number.NaN)).toBeNull();
  });

  it('words an uptime as a duration, not seconds', () => {
    expect(uptimeLabel(3 * 86_400 + 4 * 3_600)).toBe('3d 4h');
    expect(uptimeLabel(5 * 3_600 + 12 * 60)).toBe('5h 12m');
    expect(uptimeLabel(8 * 60)).toBe('8m');
    expect(uptimeLabel(null)).toBeNull();
  });

  it('draws only the facts the shell could read', () => {
    expect(systemLine(null)).toBe('');
    expect(systemLine(status())).toBe('');
    expect(
      systemLine(
        status({
          diskFreeBytes: 46 * 1024 ** 3,
          load1: 0.62,
          cpuTempC: 51.6,
        }),
      ),
    ).toBe('46 GB free · 0.62 · 52°C');
    // No thermal zone on this box: the temperature is absent, not 0°C.
    expect(systemLine(status({ diskFreeBytes: 46 * 1024 ** 3, load1: 1.2 }))).toBe(
      '46 GB free · 1.20',
    );
  });

  it('says the whole answer for a screen reader, clock first', () => {
    const date = new Date(2026, 10, 19, 21, 42, 0);
    // The date half is LOCALE-dependent (a box need not be en-US), so the
    // assertion is about the clock leading, not about a date format.
    expect(systemAriaLabel(null, date)).toContain('Thu 21:42');
    expect(systemAriaLabel(null, date)).toContain(String(date.getFullYear()));
    const label = systemAriaLabel(
      status({
        cores: 6,
        load1: 0.62,
        cpuTempC: 52.4,
        diskFreeBytes: 46 * 1024 ** 3,
        diskTotalBytes: 128 * 1024 ** 3,
        uptimeSecs: 3 * 86_400 + 4 * 3_600,
      }),
      date,
    );
    expect(label).toContain('46 GB free of 128 GB');
    expect(label).toContain('load 0.62 on 6 cores');
    expect(label).toContain('CPU 52 degrees Celsius');
    expect(label).toContain('up 3d 4h');
  });

  // The remote is the fifth fact the chip answers, in the SAME words About's
  // card uses: a box whose remote cannot drive the app says so from the bar,
  // and a box with no receiver says nothing rather than an empty clause.
  it('names the IR remote and its boot state, or nothing when there is none', () => {
    const date = new Date(2026, 10, 19, 21, 42, 0);
    const ir = {
      device: 'rc0',
      name: 'WinTV-dualHD',
      protocols: '[rc-5] nec rc-6',
      enabled: ['rc-5'],
      missing: [] as string[],
      keymapRead: true,
    };
    expect(systemAriaLabel(status({ ir, keymapBoot: true }), date)).toContain(
      'IR remote: rc-5 · keymap bound · remap at boot',
    );
    expect(systemAriaLabel(status({ ir, keymapBoot: false }), date)).toContain(
      'IR remote: rc-5 · keymap bound · remap this boot only',
    );
    expect(systemAriaLabel(status(), date)).not.toContain('IR remote');
  });
});
