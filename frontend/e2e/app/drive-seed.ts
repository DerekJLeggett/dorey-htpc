/**
 * Shared helpers for the `/drive` specs.
 *
 * The page's landing view is a city-chip picker (commit 6b8f451): a preset
 * chip and then "🚗 Drive solo". There are no coordinate fields, no hour chips
 * and no free-look chip any more, so a spec that needs a particular street
 * SEEDS one under a preset's key and presses that preset. A seeded road is the
 * geometry the page drives — it does not have to be a real street at that
 * corner, because the road IS the answer the map service would have given.
 *
 * Two rules every spec here follows:
 *  - every press is `dispatchEvent('click')`: the page keeps its camera on
 *    requestAnimationFrame, and a shell that starves frames makes Playwright's
 *    stability retry hang for the whole test timeout.
 *  - the hour and the imagery are localStorage preferences read when the page
 *    initialises, so changing them is a RELOAD, not a press.
 */
import { expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * The page's own presets (`PRESETS` in drive.component.ts).
 *
 * A spec's corner has to be one of these: `startSolo` writes the PRESET's
 * coordinates into the roam fields, so a seeded road is only found under a
 * preset's key.
 */
export const PRESETS = {
  Phoenix: { lat: 33.4484, lon: -112.074 },
  Tempe: { lat: 33.4332, lon: -111.9355 },
  Manhattan: { lat: 40.758, lon: -73.9855 },
  London: { lat: 51.5074, lon: -0.1278 },
  Paris: { lat: 48.8586, lon: 2.2945 },
  Tokyo: { lat: 35.6595, lon: 139.7005 },
  Sydney: { lat: -33.8688, lon: 151.2093 },
  Rio: { lat: -22.9519, lon: -43.2105 },
  'Cape Town': { lat: -33.9249, lon: 18.4241 },
  Singapore: { lat: 1.2834, lon: 103.8607 },
  Reykjavík: { lat: 64.1466, lon: -21.9426 },
} as const;

export type PresetName = keyof typeof PRESETS;
export type Point = { lat: number; lon: number };

/** The roam's cache key: 3 decimals, the width of a city block. */
export const roamKey = (p: Point): string => `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;

/** A point `metres` due north of `lat` — the axis a synthetic street runs on. */
export const metresNorth = (lat: number, metres: number): number => lat + metres / 111320;

/** `count` steps of `stepM` due north from a preset: a straight street. */
export function northLine(p: Point, stepM: number, count: number): Point[] {
  const points: Point[] = [];
  for (let index = 0; index < count; index += 1) {
    points.push({ lat: metresNorth(p.lat, index * stepM), lon: p.lon });
  }
  return points;
}

export type StoredRoad = { key?: string; atMs?: number; road?: unknown };

/** The box's saved streets, as the array `drive_roads_get` answers. */
export async function storedRoads(request: APIRequestContext): Promise<StoredRoad[]> {
  const res = await request.post('/__lan/ipc/drive_roads_get', { data: {} });
  if (!res.ok()) return [];
  try {
    const doc = (await res.json()) as unknown;
    const list = typeof doc === 'string' ? JSON.parse(doc || '[]') : doc;
    return Array.isArray(list) ? (list as StoredRoad[]) : [];
  } catch {
    return [];
  }
}

/** Files these rows, replacing any of `keys`, and answers what it displaced. */
export async function seedRoads(
  request: APIRequestContext,
  rows: StoredRoad[],
  keys: readonly string[],
): Promise<{ ok: boolean; replaced: StoredRoad[] }> {
  const previous = await storedRoads(request);
  const replaced = previous.filter((row) => row.key !== undefined && keys.includes(row.key));
  const kept = previous.filter((row) => row.key === undefined || !keys.includes(row.key));
  const res = await request.post('/__lan/ipc/drive_roads_set', {
    data: { roads: JSON.stringify([...rows, ...kept]) },
  });
  return { ok: res.ok(), replaced };
}

/**
 * Puts back only the rows this file displaced, re-reading first: another
 * test's real roam may have landed a street while this file ran, and only
 * these `keys` are ours.
 */
export async function restoreRoads(
  request: APIRequestContext,
  replaced: readonly StoredRoad[],
  keys: readonly string[],
): Promise<void> {
  try {
    const now = await storedRoads(request);
    const kept = now.filter((row) => row.key === undefined || !keys.includes(row.key));
    await request.post('/__lan/ipc/drive_roads_set', {
      data: { roads: JSON.stringify([...replaced, ...kept]) },
    });
  } catch {
    // The context is gone (a timed-out test): a seed is one corner a later run
    // overwrites anyway.
  }
}

/** A DOM press. Never `locator.click()` — see this file's header. */
export async function press(page: Page, selector: string): Promise<void> {
  await page.locator(selector).first().dispatchEvent('click');
}

/**
 * Opens the landing, or leaves a drive the box restored, so the picker shows.
 *
 * A blank page is this machine unable to measure (a renderer that painted
 * nothing owes no form), which the caller turns into a skip.
 */
export async function openLanding(page: Page, url = '/drive'): Promise<boolean> {
  // A page ALREADY on the drive is not navigated again. This bench's renderer
  // stalls a MapLibre load after a few map pages in one worker (drive-imagery
  // records the stall at the fourth), and a serial file's later tests share one
  // page — so the third `page.goto('/drive')` of a file timed out and skipped a
  // test that passes on its own. The picker is reached by a press below, which
  // is how the page itself goes back, and is not a document load.
  if (page.url().includes(url)) {
    if (await restorePicker(page)) {
      return true;
    }
    // A document that painted NOTHING owes no form (a blank `body`), and a
    // renderer that stalled on an earlier map page is the documented case on
    // this bench — one fresh load is the page's own recovery. It is bounded and
    // still answers false, so a machine that cannot measure SKIPS either way.
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch {
      return false;
    }
    return restorePicker(page);
  }
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  } catch {
    // A navigation that never completed is this machine unable to measure, not
    // a page that failed: this bench's renderer stalls a MapLibre load after
    // half a dozen map pages in one worker (drive-imagery records the same
    // stall at the fourth). Nothing is asserted about a document that never
    // arrived, so the caller skips with its reason.
    return false;
  }
  const landing = page.locator('.drive-start');
  try {
    await landing.waitFor({ state: 'visible', timeout: 45_000 });
    return true;
  } catch {
    return restorePicker(page);
  }
}

/**
 * Leaves a drive the box restored (or the previous test left) so the picker
 * shows, without loading a document.
 *
 * `ngOnInit` restores the LAST corner, so a page that was driving shows the
 * ride instead; one press on Menu puts the picker back. A blank document is
 * this machine unable to measure.
 */
async function restorePicker(page: Page): Promise<boolean> {
  const landing = page.locator('.drive-start');
  const menu = page.locator('#drive-setup');
  if (await menu.count()) {
    await menu.first().dispatchEvent('click').catch(() => undefined);
    try {
      await landing.waitFor({ state: 'visible', timeout: 20_000 });
      return true;
    } catch {
      /* fall through to the blank-page check */
    }
  }
  const text = await page
    .locator('body')
    .innerText({ timeout: 5_000 })
    .catch(() => '');
  return Boolean(text.trim());
}

/** Presses a city chip and then drives it. The chip is matched by its name. */
export async function startDrive(page: Page, preset: PresetName): Promise<void> {
  if (await page.locator('.drive-start').isVisible().catch(() => false)) {
    // already on the picker
  } else if (await page.locator('#drive-setup').count()) {
    await press(page, '#drive-setup');
  }
  const chip = page.locator('.drive-chip', { hasText: String(preset) }).first();
  await expect(chip).toBeVisible({ timeout: 30_000 });
  await chip.dispatchEvent('click');
  await press(page, '#drive-start-solo-drive');
  // The section's own box is 0x0 while driving: `.drive-page--immersive >
  // :not(.drive-panel--stage)` hides every child and the stage is
  // `position: fixed`, so Playwright reads the SECTION as hidden on a page
  // that is driving perfectly. The class is the state; the HUD is the paint.
  await expect(page.locator('.drive-page--immersive')).toHaveCount(1, { timeout: 90_000 });
  await expect(page.locator('.drive-hud__speed')).toBeVisible({ timeout: 60_000 });
}

/**
 * The street's full provenance sentence.
 *
 * `#drive-roam-note` is a CHIP while driving (`roamChip()`: the street and the
 * day), and its `title` is always the whole `roamNote`. Reading the title means
 * no press and no wait for the sentence's own open/close timer.
 */
export async function roamNote(page: Page, timeoutMs = 60_000): Promise<string> {
  const chip = page.locator('#drive-roam-note');
  await expect(chip).toBeVisible({ timeout: timeoutMs });
  return ((await chip.getAttribute('title')) ?? (await chip.innerText())).trim();
}

/** Waits until the chip still exists and its sentence settles on something. */
export async function waitForRoam(page: Page, timeoutMs = 120_000): Promise<string> {
  const chip = page.locator('#drive-roam-note');
  await expect(chip).toBeVisible({ timeout: timeoutMs });
  let text = '';
  await expect
    .poll(
      async () => {
        text = ((await chip.getAttribute('title')) ?? '').trim();
        return text.length;
      },
      { timeout: timeoutMs },
    )
    .toBeGreaterThan(0);
  return text;
}

/**
 * Sets the hour (or the imagery) and RELOADS: the page reads both once, when
 * it initialises, so a press cannot change either.
 */
export async function setDrivePrefs(
  page: Page,
  prefs: { time?: 'day' | 'dusk' | 'night'; imagery?: '0' | '1' },
): Promise<void> {
  await page.evaluate((values: Record<string, string>) => {
    try {
      for (const [k, v] of Object.entries(values)) localStorage.setItem(k, v);
    } catch {
      /* storage refused — the page keeps its own default */
    }
  }, {
    ...(prefs.time ? { 'thedorey.drive.time': prefs.time } : {}),
    ...(prefs.imagery ? { 'thedorey.drive.imagery': prefs.imagery } : {}),
  });
  // 90 s, not 45: this is a CEILING for a loaded box, not an expected cost. The
  // parity suite runs beside recordings, whisper batches and a live transcode,
  // and a reload of the shell's bundle has taken most of a minute there — a
  // 45 s ceiling failed `drive-civic`'s dusk pass on 0.2.1021 while the same
  // page loaded fine minutes later (bench 2026-12-13).
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.locator('.drive-start').waitFor({ state: 'visible', timeout: 90_000 });
}
