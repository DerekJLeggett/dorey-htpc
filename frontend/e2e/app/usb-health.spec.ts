import { test, expect, type APIRequestContext } from '@playwright/test';

import { USB_SEEN_KEY } from '../../src/app/models/usb-health.model';

/**
 * The USB banner, against the LIVE app.
 *
 * A kiosk whose tuner or SDR has come off the bus draws every list empty, and
 * nothing on the page says why — from the sofa that is indistinguishable from a
 * broken app. The banner is the answer, and it is deliberately narrow: it speaks
 * only for a device THIS machine has enumerated before, because a desktop with a
 * tuner and no SDR is not missing anything.
 *
 * Two properties are load-bearing, and both are asserted against the shell's own
 * `/__lan/ipc/usb_health` rather than a page-local guess:
 *
 *  - the banner's presence is the shell's verdict (a missing device this browser
 *    has seen), never a second opinion computed in the page;
 *  - a shell that cannot answer — an older build, a plain browser — leaves no
 *    banner at all, because "cannot ask" is not "the hardware is gone".
 *
 * Read-only: it asks the same command About does and presses nothing.
 */

interface UsbDeviceInfo {
  present: boolean;
  port: string | null;
  product: string | null;
}

interface UsbHealth {
  probed: boolean;
  sdr: UsbDeviceInfo;
  tuner: UsbDeviceInfo;
  missing: string[];
  note: string;
}

/**
 * The shell's answer, or null for a build that predates the command (this spec
 * must be a real gate on BOTH sides of the deploy that ships it).
 */
async function usbHealth(request: APIRequestContext): Promise<UsbHealth | null> {
  const res = await request.post('/__lan/ipc/usb_health', { data: {} });
  return res.ok() ? ((await res.json()) as UsbHealth) : null;
}

test.describe('The USB health banner', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('speaks only for a device this machine has had, and only when the shell says it is gone', async ({
    page,
    request,
  }) => {
    const health = await usbHealth(request);

    if (health) {
      expect(typeof health.probed).toBe('boolean');
      expect(Array.isArray(health.missing)).toBe(true);
      expect(typeof health.note).toBe('string');
      // The shell's two sentences are mutually exclusive, so a banner can never
      // be drawn over a healthy bus or over a platform it cannot read.
      if (!health.probed || health.missing.length === 0) {
        expect(health.note.trim()).toBe('');
      } else {
        expect(health.note.trim()).not.toBe('');
      }
    }

    // Seen both devices before: the state after a cable has been pulled, which
    // is the only state that warns.
    await page.addInitScript(
      ([key, value]) => window.localStorage.setItem(key, value),
      [USB_SEEN_KEY, JSON.stringify(['sdr', 'tuner'])] as const,
    );
    await page.goto('/');

    const banner = page.locator('.usb-health');
    const shouldWarn = !!health && health.probed && health.missing.length > 0;

    if (!shouldWarn) {
      // Includes the pre-command build: a shell that cannot answer says nothing.
      await expect(banner).toHaveCount(0);
      return;
    }

    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('role', 'status');
    // The SHELL's sentence, not a paragraph the page wrote.
    await expect(banner).toContainText(health!.note.trim());
    // Above the page it explains: the first thing inside the scroll area, so a
    // reader meets the reason before the empty lists.
    await expect(page.locator('main.app-content > .usb-health')).toHaveCount(1);
  });

  test('records what this box has, so the next load can warn about a cable', async ({ page, request }) => {
    const health = await usbHealth(request);
    test.skip(!health, 'this build predates the usb_health command');

    await page.goto('/');
    // One load is what it takes: the page merges what is present NOW into the
    // set it remembers, and that set is what makes a later absence news.
    await expect
      .poll(async () =>
        page.evaluate((key) => window.localStorage.getItem(key), USB_SEEN_KEY),
      )
      .not.toBeNull();

    const seen = (await page.evaluate(
      (key) => window.localStorage.getItem(key),
      USB_SEEN_KEY,
    )) as string;
    const remembered = JSON.parse(seen || '[]') as string[];
    expect(remembered).toEqual(
      expect.arrayContaining(
        [
          health!.sdr.present ? 'sdr' : null,
          health!.tuner.present ? 'tuner' : null,
        ].filter((device): device is string => device !== null),
      ),
    );
    // Nothing is remembered about a device this box has never had, which is what
    // keeps a desktop with no SDR quiet.
    expect(remembered).not.toContain('printer');
  });
});
