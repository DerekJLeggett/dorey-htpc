/**
 * Is the hardware on the USB bus?
 *
 * The shell answers this from sysfs (`usb_health`) — a directory read, never an
 * `rtl_test`, so a kiosk can ask on every load. What the page owns is the
 * DECISION: a box that has never had an SDR is not missing one, so a warning
 * only fires for a device this machine has actually enumerated before
 * (`localStorage`, keyed by device name).
 */
export interface UsbDeviceInfo {
  present: boolean;
  port: string | null;
  product: string | null;
}

export interface UsbHealth {
  /** Whether this platform's USB bus is read at all (Windows has no /sys). */
  probed: boolean;
  sdr: UsbDeviceInfo;
  tuner: UsbDeviceInfo;
  /** `sdr`, `tuner` — what is missing. Empty when both enumerate. */
  missing: string[];
  /** The shell's own sentence for the banner. */
  note: string;
}

/** localStorage key holding the devices this machine has enumerated before. */
export const USB_SEEN_KEY = 'thedorey.usbSeen';

/** The devices present NOW, for recording what this box has seen. */
export function presentDevices(health: UsbHealth | null): string[] {
  if (!health || !health.probed) { return []; }
  const seen: string[] = [];
  if (health.sdr.present) { seen.push('sdr'); }
  if (health.tuner.present) { seen.push('tuner'); }
  return seen;
}

/**
 * The banner's sentence, or `''` for silence.
 *
 * Silence is the answer for three different reasons and none of them is a
 * bug: no shell answered, this platform cannot read a bus, or the missing
 * device has never been on this machine (a desktop with a tuner and no SDR is
 * not a fault). A device that WAS here and is now gone is the one case worth
 * interrupting a person for — that is a cable, and nothing else on the page can
 * say so.
 */
export function usbWarning(health: UsbHealth | null, seen: string[]): string {
  if (!health || !health.probed || !health.note.trim()) { return ''; }
  const gone = health.missing.filter((device) => seen.includes(device));
  return gone.length ? health.note : '';
}

/** What this machine has enumerated before, from a Storage-like object. */
function readSeen(storage: Pick<Storage, 'getItem'> | null): string[] {
  if (!storage) { return []; }
  try {
    const parsed = JSON.parse(storage.getItem(USB_SEEN_KEY) || '[]') as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((row): row is string => typeof row === 'string')
      : [];
  } catch {
    return [];
  }
}

/**
 * Merge what is on the bus NOW into the set this machine has enumerated, and
 * answer the merged set.
 *
 * The merge is what makes a later absence news, and it never shrinks the set
 * (a device that is missing this load may come back; forgetting it would make
 * the NEXT drop silent). A write that fails — a full quota, a refused store —
 * still answers the merged list, because this load's decision is what the
 * caller needs and remembering it for the next one is a bonus.
 */
export function rememberDevices(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  health: UsbHealth | null,
): string[] {
  const seen = readSeen(storage);
  const present = presentDevices(health);
  if (!present.length || !storage) { return seen; }
  const merged = Array.from(new Set([...seen, ...present]));
  try { storage.setItem(USB_SEEN_KEY, JSON.stringify(merged)); } catch { /* a full quota is not fatal */ }
  return merged;
}

/** A compact statement of the USB link, for a header chip. */
export interface UsbChip {
  /** `tuner + SDR`, `SDR missing`, … — the chip's own words. */
  text: string;
  hint: string;
  /** True only for a device this machine has had and no longer sees. */
  warn: boolean;
}

const DEVICE_LABEL: Record<string, string> = { sdr: 'SDR', tuner: 'tuner' };

function label(device: string): string {
  return DEVICE_LABEL[device] ?? device;
}

function listSentence(devices: string[], join: string): string {
  if (devices.length <= 1) { return devices[0] ? label(devices[0]) : ''; }
  return `${devices.slice(0, -1).map(label).join(', ')} ${join} ${label(devices[devices.length - 1])}`;
}

/**
 * The dashboard's USB chip, or `null` for silence.
 *
 * It names what the kernel's USB bus HOLDS ("tuner + SDR"), and turns red only
 * for a device this machine has enumerated before — the same rule the app-wide
 * banner follows, so a desktop with a tuner and no SDR never wears a warning
 * for hardware it never owned. A box with neither device and nothing
 * remembered draws no chip at all: a laptop has no fault to report.
 *
 * The ports come from sysfs, so the hint names the socket to re-seat and says
 * what this is NOT: `media_health` is the probe that says whether a device
 * works.
 */
export function usbChip(health: UsbHealth | null, seen: string[]): UsbChip | null {
  if (!health || !health.probed) { return null; }
  // A canonical order (tuner first), not the shell's `missing` order: the chip
  // and the tooltip must read the same however the two were pushed.
  const gone = ['tuner', 'sdr'].filter(
    (device) => health.missing.includes(device) && seen.includes(device),
  );
  if (gone.length) {
    return {
      text: `${listSentence(gone, 'and')} missing`,
      hint:
        health.note.trim() ||
        'A device this machine has used before is not on the USB bus — re-seat its cable, then reload.',
      warn: true,
    };
  }
  const present: string[] = [];
  if (health.tuner.present) { present.push('tuner'); }
  if (health.sdr.present) { present.push('sdr'); }
  if (!present.length) { return null; }
  const ports = present
    .map((device) => {
      const row = device === 'sdr' ? health.sdr : health.tuner;
      return row.port ? `${label(device)} on ${row.port}` : null;
    })
    .filter((line): line is string => line !== null);
  return {
    text: present.map(label).join(' + '),
    hint: ports.length
      ? `On the USB bus: ${ports.join(' and ')}. Read from the kernel's USB bus, not a tune — About's Media health says whether it works.`
      : `On the USB bus. Read from the kernel, not a tune — About's Media health says whether it works.`,
    warn: false,
  };
}
