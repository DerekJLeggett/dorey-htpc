import { test, expect, type Page } from '@playwright/test';

/**
 * A paused live station stays paused.
 *
 * The report was "pause a streaming tv station and it only stays paused for a
 * few seconds then continues playing", and it had two causes, both timers in
 * the viewer: the stall watch was armed on MANIFEST_PARSED and never disarmed
 * (a paused element stops emitting timeupdate, so the frozen-frame test passed
 * and it re-attached onto the live edge ~12 s in), and `attemptAutoplay`'s
 * retry re-played any element still paused two seconds later. The rule that
 * holds is documented in AGENTS.md ("A paused live stream must stay paused"):
 * a paused element with `currentTime > 0` has produced something, so it is a
 * stop and not a slow start.
 *
 * This spec is the live half, and it lives in the LINEUP run
 * (`playwright.lineup.config.ts`, `npm run e2e:lineup`) on purpose: it opens a
 * real channel, which spends a stream slot (and a tuner for an OTA star), so it
 * must never run inside the parity suite.
 *
 * What it measures, not infers:
 * - `HTMLMediaElement.prototype.play` is instrumented BEFORE any app code runs,
 *   so the failure names what resumed the element — a `play()` call with its
 *   stack — instead of only the symptom.
 * - `paused` and `currentTime` are sampled across the hold. A resumed stream is
 *   `paused: false` with time moving; a stream that merely stalled is still
 *   paused, so the two are never confused.
 *
 * Knobs:
 *   LINEUP_PAUSE_HOLD_SECS=14     how long the press is held (default 14)
 *   LINEUP_PAUSE_STATION=cnn      only stations whose name contains this
 *   LINEUP_INCLUDE_BROADCAST=1    allow OTA stars (tunes the dongle)
 *   LINEUP_REPORT=/tmp/x.json     where the JSON report goes
 */

const HOLD_SECS = Math.max(4, Number(process.env['LINEUP_PAUSE_HOLD_SECS'] ?? 14) || 14);
const ONLY = (process.env['LINEUP_PAUSE_STATION'] ?? '').trim().toLowerCase();
const INCLUDE_OTA = process.env['LINEUP_INCLUDE_BROADCAST'] === '1';
const MAX_TRIES = 14;

test.describe('a paused live station', () => {
  test('does not resume on its own', async ({ page }) => {
    test.setTimeout(240_000);
    const opened = await openStation(page);
    if (!opened) {
      test.skip(
        true,
        `no station in My Lineup played a picture in the sampling window — this run cannot measure the pause (nothing was paused)`,
      );
      return;
    }

    const video = page.locator('#iptvPlayerShell video').first();
    const before = await video.evaluate((v) => ({
      t: Math.round(v.currentTime * 10) / 10,
      paused: v.paused,
    }));

    // The press. Instrumentation is armed in the SAME evaluate, so a play()
    // that lands while the pause is being taken is not counted as a resumer.
    await page.evaluate(() => {
      const v = document.querySelector('#iptvPlayerShell video') as HTMLVideoElement | null;
      const probe = window as unknown as { __pauseProbe?: { plays: string[] } };
      probe.__pauseProbe = { plays: [] };
      (window as unknown as { __pauseWatching?: boolean }).__pauseWatching = true;
      v?.pause();
    });

    const started = Date.now();
    await page.waitForTimeout(HOLD_SECS * 1000);
    const held = Math.round((Date.now() - started) / 100) / 10;

    const after = await video.evaluate((v) => ({
      t: Math.round(v.currentTime * 10) / 10,
      paused: v.paused,
      ended: v.ended,
      error: v.error?.message ?? null,
    }));
    const plays = await page.evaluate(
      () => (window as unknown as { __pauseProbe?: { plays: string[] } }).__pauseProbe?.plays ?? [],
    );

    const report = { station: opened.name, before, after, heldSecs: held, resumer: plays };
    const path = process.env['LINEUP_REPORT'];
    if (path) {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      const { dirname } = await import('node:path');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(report, null, 2));
    }
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(report));

    expect(
      after.paused,
      plays.length
        ? `the station resumed itself after ${held}s — ${plays.join(' ; ')} (see attemptAutoplay / armLiveStallWatch in AGENTS.md)`
        : `the station was PLAYING ${held}s after the press (no play() call observed; a re-attach onto the live edge is the other cause — see armLiveStallWatch)`,
    ).toBe(true);
    expect(
      Math.abs(after.t - before.t),
      `a paused station's clock moved ${before.t} → ${after.t} over ${held}s`,
    ).toBeLessThan(0.75);
  });
});

/** Open the first station that actually plays, and leave the player on it. */
async function openStation(page: Page): Promise<{ name: string } | null> {
  // Instrument before the app loads, so a resume is attributed to a caller.
  await page.addInitScript(() => {
    const probe = window as unknown as { __pauseProbe?: { plays: string[] } };
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args: unknown[]) {
      if ((window as unknown as { __pauseWatching?: boolean }).__pauseWatching) {
        probe.__pauseProbe?.plays.push(
          String(new Error().stack ?? '')
            .split('\n')
            .slice(2, 4)
            .map((line) => line.trim())
            .join(' | '),
        );
      }
      return (original as (...a: unknown[]) => Promise<void>).apply(this, args);
    };
  });

  const rows = page.locator('tr.epg-channel-row');
  await page.goto('/iptv');
  await expect.poll(() => rows.count(), { timeout: 45_000 }).toBeGreaterThan(0);

  // The lineup's channel cell carries its delivery path ("OTA — …" / "IPTV — …"),
  // which no other tab renders: that is the mode test, so a build that opens on
  // My Lineup needs no click at all (the mode tabs live in the filters panel).
  const inLineup = async (): Promise<boolean> => {
    const icon = rows.first().locator('[role="img"]');
    if ((await icon.count()) === 0) return false;
    return /^(OTA|IPTV)\b/.test(((await icon.first().getAttribute('aria-label')) ?? '').trim());
  };
  if (!(await inLineup())) {
    await page.getByRole('button', { name: 'Show or hide filters' }).click({ timeout: 15_000 });
    await page.getByRole('button', { name: /My Lineup/ }).click({ timeout: 15_000 });
    await expect.poll(inLineup, { timeout: 30_000 }).toBe(true);
  }

  const total = await rows.count();
  for (let i = 0; i < Math.min(total, MAX_TRIES); i++) {
    const cell = rows.nth(i).locator('td.epg-sticky-channel').first();
    const source = (await cell.locator('[role="img"]').first().getAttribute('aria-label').catch(() => '')) ?? '';
    const ota = /^OTA\b/.test(source.trim());
    const name = ((await cell.getAttribute('aria-label')) ?? '').replace(/^Channel\s+/, '').trim();
    if (ota && !INCLUDE_OTA) continue;
    if (ONLY && !name.toLowerCase().includes(ONLY)) continue;

    // The cell's CENTRE is the ⓘ button ("About this channel" opens the
    // Wikipedia card), so a default click tunes nothing — and the card then
    // swallows the NEXT click, which is how this spec failed at 29.6 s in the
    // 2026-11-24 sweep. Press the badge end: it bubbles to the cell's own
    // `onChannelLogoClick`, the same press the playback sweep uses.
    await cell.click({ position: { x: 8, y: 8 } });
    const video = page.locator('#iptvPlayerShell video').first();
    const attached = await video
      .waitFor({ state: 'attached', timeout: 6_000 })
      .then(() => true)
      .catch(() => false);
    if (!attached) continue;
    const playing = await page
      .waitForFunction(
        () => {
          const v = document.querySelector('#iptvPlayerShell video') as HTMLVideoElement | null;
          return !!v && v.currentTime > 1 && !v.paused;
        },
        null,
        { timeout: 30_000 },
      )
      .then(() => true)
      .catch(() => false);
    if (playing) return { name };
    // Not this one: leave the player the way the back control does, and try the
    // next station. A dead feed is not a pause failure.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
  }
  return null;
}
