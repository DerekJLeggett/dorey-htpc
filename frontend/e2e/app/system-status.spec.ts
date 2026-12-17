import { test, expect, type APIRequestContext } from '@playwright/test';

import { irPill } from '../../src/app/services/ir-summary.util';

/**
 * The header's status chip, against the LIVE app.
 *
 * It answers "is the box healthy?" without a shell on it, which is the question
 * a kiosk leaves behind — so the facts it draws must be the SHELL'S, not a
 * page-local guess. Two properties are load-bearing and both are asserted here
 * against `/__lan/ipc/system_status`:
 *
 *  - a fact the box cannot read is ABSENT, never a zero (a chip reading
 *    `0 GB free` over a healthy volume sends somebody to the wrong problem);
 *  - the compact line and the spoken sentence are one reading, so the tooltip
 *    cannot disagree with the words beside the clock.
 *
 * The command is a few sysfs/proc reads on purpose (`hardware_status` runs an
 * ffmpeg frame and must never be polled), which is why a 30 s timer may ask it.
 */

interface SystemStatus {
  nowMs: number;
  cores: number;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  cpuTempC: number | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  diskPath: string | null;
  uptimeSecs: number | null;
  ir?: {
    device: string;
    name?: string | null;
    protocols: string;
    enabled: string[];
    missing: string[];
    keymapRead: boolean;
  } | null;
  keymapBoot?: boolean | null;
}

async function ipc<T>(request: APIRequestContext, cmd: string): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data: {} });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/** `46 GB` / `1.2 TB` back to gigabytes; null when the label is not a size. */
function gigabytes(label: string): number | null {
  const match = /^([\d.]+)\s*(GB|TB)$/.exec(label.trim());
  if (!match) {
    return null;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    return null;
  }
  return match[2] === 'TB' ? value * 1024 : value;
}

test.describe('The header status chip', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('draws the clock and the box the shell reports, and nothing it cannot', async ({
    page,
    request,
  }) => {
    const status = await ipc<SystemStatus | null>(request, 'system_status');
    await page.goto('/');

    const chip = page.locator('.gh-sys');
    await expect(chip).toBeVisible();
    // Always known, even in a plain browser: the bar is narrow, so the date
    // lives in the tooltip and only the weekday and time are drawn.
    await expect(chip.locator('.gh-sys__clock')).toHaveText(
      /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{2}:\d{2}$/,
    );

    if (!status) {
      // A build that cannot answer draws the clock alone. Skipping would hide
      // that, so the absence is asserted: a half-filled line is the bug.
      await expect(chip.locator('.gh-sys__facts')).toHaveCount(0);
      return;
    }

    const facts = (await chip.locator('.gh-sys__facts').innerText())
      .split(' · ')
      .map((part) => part.trim())
      .filter(Boolean);
    const aria = (await chip.getAttribute('aria-label')) ?? '';

    // Disk: the volume the LIBRARY writes to, so a capture filling the box is
    // the number that matters. Compared with the shell's own reading, unit
    // included — a chip formatting GB as TB would still read plausibly.
    if (status.diskFreeBytes != null) {
      const free = facts.find((part) => part.endsWith(' free'));
      expect(free, `no free-space fact in ${JSON.stringify(facts)}`).toBeTruthy();
      const shown = gigabytes(free!.replace(/ free$/, ''));
      expect(shown, `${free} is not a size`).not.toBeNull();
      const shell = status.diskFreeBytes / 1024 ** 3;
      // Free space only falls (a capture) or rises (retention), slowly: a
      // tenth of the volume is drift, not a different number.
      expect(Math.abs(shown! - shell) / Math.max(shell, 1)).toBeLessThan(0.1);
      expect(aria).toContain('free');
    } else {
      expect(facts.some((part) => part.endsWith(' free'))).toBe(false);
      expect(aria).not.toContain('free');
    }

    // Load: two decimals, and the sentence names the core count it is load
    // AGAINST — "0.62" alone says nothing on a 6-thread box.
    const loads = facts.filter((part) => /^\d+\.\d{2}$/.test(part));
    if (status.load1 != null) {
      expect(loads).toHaveLength(1);
      expect(aria).toContain(`load ${loads[0]}`);
      expect(aria).toContain(
        status.cores === 1 ? '1 core' : `${status.cores} cores`,
      );
    } else {
      expect(loads).toHaveLength(0);
      expect(aria).not.toContain('load ');
    }

    // Temperature: rounded for the bar, and the SAME reading in the sentence
    // (both are built in one tick from one `/sys/class/thermal` read). The
    // shell's figure is a later sample, so it is a bound rather than equality.
    const temps = facts.filter((part) => /^\d+°C$/.test(part));
    if (status.cpuTempC != null) {
      expect(temps).toHaveLength(1);
      const shown = Number(temps[0].replace('°C', ''));
      // The page reads the sensor when it draws, and `status` was sampled BEFORE
      // the goto — a gate run then puts a dozen browsers on the box in between,
      // so the two samples can legitimately sit far apart (measured 2026-12-03:
      // 10 °C on a build that never touched this page, the chip's own figure
      // lying between them). The chip must therefore agree with the WINDOW the
      // shell answered in, not with one sample taken before the load began.
      const later = await ipc<SystemStatus | null>(request, 'system_status');
      const samples = [status.cpuTempC, later?.cpuTempC].filter((c): c is number => c != null);
      const named = samples.map((c) => `${c}°C`).join(' and ');
      expect(shown, `the chip drew ${shown}°C while the shell answered ${named}`)
        .toBeGreaterThanOrEqual(Math.min(...samples) - 3);
      expect(shown, `the chip drew ${shown}°C, above every sample the shell answered (${named})`)
        .toBeLessThanOrEqual(Math.max(...samples) + 3);
      expect(aria).toContain(`CPU ${shown} degrees Celsius`);
    } else {
      expect(temps).toHaveLength(0);
      expect(aria).not.toContain('degrees Celsius');
    }

    // Uptime is the tooltip's alone (the bar has no room): the row that makes
    // "it restarted at 3am" answerable without a shell.
    if (status.uptimeSecs != null) {
      expect(aria).toContain('up ');
    }

    // The remote rides the same tooltip, in the SAME words About's card draws
    // (`irPill`): one summary, two surfaces. A box with no receiver adds no
    // clause at all rather than an empty one.
    if (status.ir) {
      expect(aria).toContain(`IR remote: ${irPill(status.ir, status.keymapBoot)}`);
    } else {
      expect(aria).not.toContain('IR remote');
    }
  });

  test('opens About on a press, and stays out of a phone’s way', async ({ page }) => {
    await page.goto('/');
    const chip = page.locator('.gh-sys');
    await expect(chip).toBeVisible();

    // A press goes where the figures are explained, rather than leaving a chip
    // that states a temperature and cannot say what a normal one is.
    await chip.click();
    await expect(page).toHaveURL(/\/about/);

    // Below 900px the bar's width belongs to the tabs, and a phone already has
    // a clock in its status bar — the chip is hidden, not squeezed.
    await page.setViewportSize({ width: 412, height: 900 });
    await page.goto('/');
    await expect(page.locator('.gh-sys')).toBeHidden();
  });
});
