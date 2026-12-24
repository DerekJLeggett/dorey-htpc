import { test, expect } from '@playwright/test';

import {
  PRESETS,
  northLine,
  openLanding,
  restoreRoads,
  roamKey,
  seedRoads,
  startDrive,
  type Point,
} from './drive-seed';

/**
 * The drive's debug sound log, against the LIVE app.
 *
 * A solo fire press has no room to spawn a paintball in, so its whole effect is
 * the trigger pop (`EngineSound.shot()`) and a short note. The pop reaches the
 * speakers, which no headless box can hear — what it CAN read is the page's own
 * `window.__driveSounds` log, where `shot()` records itself before any audio
 * node exists. That makes a missing entry a logic fault (the press never reached
 * the trigger, or the sound gate refused it) and not a muted speaker.
 *
 * The street is SEEDED for the reason the other drive specs give: a real roam
 * is a 60-140 s public query while what is under test is the press.
 */
test.describe.configure({ mode: 'serial' });

function straightRoad(name: string, points: Point[], distanceM: number) {
  return {
    name,
    highway: 'primary',
    points,
    distanceM,
    segments: [{ fromM: 0, name, highway: 'primary' }],
    startDistanceM: 0,
  };
}

test.describe('drive sounds', () => {
  test('a solo fire press logs a shot in the debug sound log', async ({ page, request }) => {
    test.setTimeout(180_000);
    // Rio is not used by the other drive specs, so a parallel file cannot seed
    // this key underneath this one.
    const key = roamKey(PRESETS.Rio);
    const { ok, replaced } = await seedRoads(
      request,
      [{ key, atMs: Date.now(), road: straightRoad('Sound Test Avenue', northLine(PRESETS.Rio, 300, 4), 900) }],
      [key],
    );
    test.skip(!ok, 'this shell has no drive_roads_set command — deploy a build that has it');
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String(error.message)));
    try {
      const opened = await openLanding(page);
      test.skip(!opened, 'the renderer painted no page — this machine cannot measure it');
      await startDrive(page, 'Rio');

      // A fresh context has no stored sound preference, and the page's default
      // is sound ON. Press the default fire key (Space) as a person would.
      await page.waitForTimeout(1_000);
      await page.keyboard.down('Space');
      await page.waitForTimeout(150);
      await page.keyboard.up('Space');

      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const log = (window as unknown as { __driveSounds?: Array<{ name: string }> }).__driveSounds;
              return Array.isArray(log) && log.some((entry) => entry.name === 'shot');
            }),
          { timeout: 20_000 },
        )
        .toBe(true);

      const events = await page.evaluate(
        () =>
          ((window as unknown as { __driveSounds?: Array<{ name: string; atMs: number }> }).__driveSounds ??
            []) as Array<{ name: string; atMs: number }>,
      );
      const shot = events.find((entry) => entry.name === 'shot');
      expect(shot, `no shot in ${JSON.stringify(events)}`).toBeDefined();
      expect(typeof shot!.atMs).toBe('number');
      expect(Math.abs(Date.now() - shot!.atMs)).toBeLessThan(60_000);
      expect(pageErrors).toEqual([]);
    } finally {
      await restoreRoads(request, replaced, [key]);
    }
  });
});
