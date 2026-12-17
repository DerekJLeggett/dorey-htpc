/**
 * The world map's aircraft tracker (`/world` → Aircraft (ADS-B)).
 *
 * Nothing here asks an SDR to decode anything: this box has no dongle, and a
 * suite must not claim one. What is measured is the half that CAN be measured
 * everywhere — the shell's own status is what the panel draws, and a Start on a
 * machine with no decoder is refused in words rather than drawing an empty sky.
 *
 * The Start press is skipped when a decoder IS installed, because pressing it
 * there would claim the RTL-SDR for as long as the page lives (and a recording
 * or a live view may want it).
 */

import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';

interface AdsbStatus {
  running: boolean;
  decoder: string | null;
  installed: boolean;
  decoders?: { name: string; installed: boolean; path: string | null }[];
  updatedSecsAgo: number | null;
  logPath: string | null;
  installHint?: string;
  installNote?: string;
  note: string;
  usb?: {
    probed: boolean;
    enumerated: boolean;
    port: string | null;
    product: string | null;
    note: string;
  };
}

async function statusOf(request: APIRequestContext): Promise<AdsbStatus | null> {
  const answer = await request.post('/__lan/ipc/adsb_status', { data: {} });
  if (!answer.ok()) return null;
  return (await answer.json()) as AdsbStatus;
}

/** The first sentence of the shell's note: the part the panel must agree on. */
function firstSentence(note: string): string {
  const cut = note.split('. ')[0] ?? note;
  return cut.replace(/\.$/, '');
}

test.describe('aircraft tracker', () => {
  test('draws the shell’s own ADS-B status and never presses Start', async ({ page, request }) => {
    const status = await statusOf(request);
    test.skip(!status, 'this shell has no adsb_status command');

    await page.goto('/world');
    await page.getByText('Aircraft (ADS-B)').click();

    const note = page.locator('#adsb-note');
    await expect(note).toBeVisible();
    // The page renders the SHELL's sentence — it does not classify "no dongle"
    // itself, so the two cannot disagree about what this box can do.
    await expect(note).toContainText(firstSentence(status!.note));
    // Reading the panel must not have claimed the SDR.
    const after = await statusOf(request);
    expect(after?.running).toBe(status!.running);
  });

  test('refuses to start with no decoder, naming what is missing', async ({ page, request }) => {
    const status = await statusOf(request);
    test.skip(!status, 'this shell has no adsb_status command');
    test.skip(
      status!.installed,
      'a decoder is installed here, so Start would claim the SDR for the life of the page',
    );

    await page.goto('/world');
    await page.getByText('Aircraft (ADS-B)').click();
    await page.locator('#adsb-toggle').click();

    await expect(page.locator('#adsb-note')).toContainText('No ADS-B decoder is installed');
    // A refused start is not "on": leaving the button pressed would read as a
    // tracker that simply hears nothing.
    await expect(page.locator('#adsb-toggle')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#adsb-summary')).toHaveCount(0);
  });

  test('offers the filter and follow controls before the SDR is claimed', async ({ page, request }) => {
    const status = await statusOf(request);
    test.skip(!status, 'this shell has no adsb_status command');

    await page.goto('/world');
    await page.getByText('Aircraft (ADS-B)').click();

    const filter = page.locator('#adsb-filter');
    const altitude = page.locator('#adsb-altitude');
    const follow = page.locator('#adsb-follow');
    const unfollow = page.locator('#adsb-unfollow');
    await expect(filter).toBeVisible();
    // The one closed list on the panel: Any + flying only + three floors.
    await expect(altitude.locator('option')).toHaveCount(5);
    await expect(follow.locator('option')).toHaveCount(1);
    await expect(unfollow).toBeDisabled();

    // With the tracker OFF these are the promise of a filter, not a filter:
    // a control that looks usable must not imply a sky nothing is reading.
    if (!status!.running) {
      await expect(filter).toBeDisabled();
      await expect(altitude).toBeDisabled();
      await expect(follow).toBeDisabled();
    }
  });

  test('About names every decoder the shell resolved, and how to install one', async ({
    page,
    request,
  }) => {
    const status = await statusOf(request);
    test.skip(!status, 'this shell has no adsb_status command');
    test.skip(!status!.decoders?.length, 'this shell predates the decoder inventory');

    await page.goto('/about');
    const connection = page.getByRole('tab', { name: 'Connection & Storage' });
    await expect(connection).toBeVisible();
    await connection.click();

    // One row per decoder, and its pill is the SHELL's `installed` answer — the
    // page classifies nothing itself, so the two cannot disagree. The row is
    // anchored on its <code> text with an EXACT match: `dump1090` is a prefix
    // of `dump1090-fa`, and a substring anchor checks the wrong row.
    for (const decoder of status!.decoders ?? []) {
      const row = page.locator('.status-line').filter({
        has: page.locator('code').filter({ hasText: new RegExp(`^${decoder.name}$`) }),
      });
      await expect(row).toContainText(decoder.name);
      await expect(row).toContainText(decoder.installed ? 'Available' : 'Not found');
    }

    // A box with no decoder is the case this row exists for: it must carry the
    // pasteable command, not just the verdict.
    if (!status!.installed && status!.installHint) {
      await expect(
        page.locator('.tuner-cmd').filter({ hasText: status!.installHint }),
      ).toBeVisible();
    }
  });

  test('says the stick is off the bus, in the panel that draws the sky', async ({
    page,
    request,
  }) => {
    const status = await statusOf(request);
    test.skip(!status, 'this shell has no adsb_status command');
    // A shell from before the USB row answers without it, and the panel draws
    // nothing — which is the behaviour being checked, not an older build's
    // fault. Asserting the sentence on such a shell would be a spec bug.
    test.skip(!status!.usb, 'this shell predates the ADS-B USB row');

    await page.goto('/world');
    await page.getByText('Aircraft (ADS-B)').click();

    const usbNote = page.locator('#adsb-usb-note');
    const usb = status!.usb!;
    if (usb.probed && !usb.enumerated) {
      // The panel's job is to name the fault where a person asks "why is the
      // sky empty?", in the SHELL's words — the page classifies nothing.
      await expect(usbNote).toBeVisible();
      await expect(usbNote).toContainText(firstSentence(usb.note));
    } else {
      // Present, or a platform that does not read a USB bus: no sentence at
      // all, because a warning beside a working tracker is wallpaper.
      await expect(usbNote).toHaveCount(0);
    }
  });
});
