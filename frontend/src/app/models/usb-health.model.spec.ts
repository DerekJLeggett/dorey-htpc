import { describe, expect, it } from 'vitest';

import {
  USB_SEEN_KEY,
  presentDevices,
  rememberDevices,
  usbChip,
  usbWarning,
  type UsbHealth,
} from './usb-health.model';

/** A Storage-shaped stand-in, because a spec must not depend on a real one. */
function store(initial: Record<string, string> = {}): {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  written: Record<string, string>;
} {
  const written: Record<string, string> = { ...initial };
  return {
    getItem: (key) => (key in written ? written[key] : null),
    setItem: (key, value) => { written[key] = value; },
    written,
  };
}

function health(overrides: Partial<UsbHealth> = {}): UsbHealth {
  return {
    probed: true,
    sdr: { present: true, port: '1-8', product: 'RTL2838 DVB-T' },
    tuner: { present: true, port: '1-5', product: '955D' },
    missing: [],
    note: '',
    ...overrides,
  };
}

describe('usb health', () => {
  it('says nothing when both devices are on the bus', () => {
    expect(usbWarning(health(), ['sdr', 'tuner'])).toBe('');
  });

  it('warns only about a device this machine has actually had', () => {
    const sdrGone = health({
      sdr: { present: false, port: null, product: null },
      missing: ['sdr'],
      note: 'The SDR is not on the USB bus, so radio cannot work.',
    });
    expect(usbWarning(sdrGone, ['tuner'])).toBe('');
    expect(usbWarning(sdrGone, ['sdr', 'tuner'])).toContain('The SDR is not on the USB bus');
  });

  it('never claims a device is missing on a platform it cannot ask', () => {
    const unread = health({
      probed: false,
      sdr: { present: false, port: null, product: null },
      tuner: { present: false, port: null, product: null },
      missing: [],
      note: 'This platform’s USB bus is not read here.',
    });
    expect(usbWarning(unread, ['sdr', 'tuner'])).toBe('');
    expect(usbWarning(null, ['sdr', 'tuner'])).toBe('');
  });

  it('records what is present, so the next load knows what used to be here', () => {
    expect(presentDevices(health())).toEqual(['sdr', 'tuner']);
    expect(presentDevices(health({ tuner: { present: false, port: null, product: null } }))).toEqual(['sdr']);
    expect(presentDevices(null)).toEqual([]);
  });

  it('merges what is on the bus now into what this machine has had, and never forgets one', () => {
    const storage = store({ [USB_SEEN_KEY]: JSON.stringify(['tuner']) });
    // The SDR arrives for the first time: both are remembered, the tuner kept.
    expect(rememberDevices(storage, health())).toEqual(['tuner', 'sdr']);
    expect(JSON.parse(storage.written[USB_SEEN_KEY] ?? '[]')).toEqual(['tuner', 'sdr']);

    // A load where nothing is present writes nothing and keeps the record, so
    // the cable's return is not the only reason the next drop is noticed.
    const missing = health({
      sdr: { present: false, port: null, product: null },
      tuner: { present: false, port: null, product: null },
      missing: ['sdr', 'tuner'],
    });
    expect(rememberDevices(storage, missing)).toEqual(['tuner', 'sdr']);

    // No shell answer, no storage, junk in storage: all just the stored record.
    expect(rememberDevices(storage, null)).toEqual(['tuner', 'sdr']);
    expect(rememberDevices(null, health())).toEqual([]);
    expect(rememberDevices(store({ [USB_SEEN_KEY]: 'not json' }), health())).toEqual(['sdr', 'tuner']);
  });

  it('names what the bus holds, with the port to re-seat, and never a fault it cannot see', () => {
    const both = usbChip(health(), []);
    expect(both?.text).toBe('tuner + SDR');
    expect(both?.warn).toBe(false);
    expect(both?.hint).toContain('tuner on 1-5');
    expect(both?.hint).toContain('SDR on 1-8');
    // The hint says what this is not: a tune.
    expect(both?.hint).toContain('Media health');

    // One device gone that this box has HAD: a warning, in the shell's words.
    const gone = health({
      sdr: { present: false, port: null, product: null },
      missing: ['sdr'],
      note: 'The SDR is not on the USB bus, so radio cannot work.',
    });
    expect(usbChip(gone, ['sdr', 'tuner'])).toEqual({
      text: 'SDR missing',
      hint: 'The SDR is not on the USB bus, so radio cannot work.',
      warn: true,
    });
    // …and the same absence on a box that never had an SDR is just the tuner.
    expect(usbChip(gone, ['tuner'])).toMatchObject({ text: 'tuner', warn: false });

    // Both gone: the pair is named once, not twice.
    const neither = health({
      sdr: { present: false, port: null, product: null },
      tuner: { present: false, port: null, product: null },
      missing: ['sdr', 'tuner'],
      note: 'Neither is on the bus.',
    });
    expect(usbChip(neither, ['sdr', 'tuner'])).toMatchObject({
      text: 'tuner and SDR missing',
      warn: true,
    });
  });

  it('says nothing when it cannot ask, or when a box has neither device to report', () => {
    expect(usbChip(null, ['sdr', 'tuner'])).toBeNull();
    expect(usbChip(health({ probed: false }), ['sdr', 'tuner'])).toBeNull();
    const empty = health({
      sdr: { present: false, port: null, product: null },
      tuner: { present: false, port: null, product: null },
      missing: ['sdr', 'tuner'],
    });
    expect(usbChip(empty, [])).toBeNull();
  });
});
