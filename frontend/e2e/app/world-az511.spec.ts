import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * The AZ 511 layer on `/world`, against the LIVE app.
 *
 * Two lists answer the question a map cannot at a state-wide zoom — "what will
 * I pass?" — and both are computed from the shell's own camera payload, so the
 * page and the box cannot disagree about a distance. The camera feed is a
 * third-party service behind a key, so a box without one SKIPS (naming that)
 * instead of failing a deploy for a missing credential.
 *
 * Nothing here writes to the BOX: pressing Cameras reads (cached five minutes),
 * a near/route press is arithmetic over what is already loaded, and opening a
 * row only fetches that camera's picture through the shell's cache. The trip
 * test saves a trip in the test's OWN browser storage, which is gone with its
 * context.
 */

interface Az511Status {
  configured: boolean;
  source: string | null;
  note: string;
}

interface Az511Alert {
  id: number;
  message: string;
  regions: string[];
  start_ms: number | null;
  end_ms: number | null;
  high_importance: boolean;
}

interface Az511TrafficEvent {
  id: number;
  roadway: string;
  direction: string;
  description: string;
  lat: number;
  lon: number;
  closure: boolean;
}

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The map, the panel open, and the cameras drawn. */
async function openCameras(page: Page): Promise<void> {
  await page.goto('/world');
  await expect(page.locator('.maplibregl-canvas')).toBeVisible({ timeout: 60_000 });
  await page.locator('summary', { hasText: 'AZ 511 traffic' }).click();
  const cams = page.locator('.world-more button', { hasText: 'Cameras' }).first();
  await expect(cams).toBeEnabled({ timeout: 30_000 });
  await cams.click();
  // The count line is the shell's answer; before it there is nothing to list.
  await expect(
    page.locator('.world-more .world-note').filter({ hasText: /\d+ cameras? ·/ }),
  ).toBeVisible({ timeout: 60_000 });
}

/** Type a centre: this is also what sets `coords()`, the route list's start. */
async function centreOn(page: Page, lat: string, lon: string): Promise<void> {
  await page.getByLabel('Latitude', { exact: true }).fill(lat);
  await page.getByLabel('Longitude', { exact: true }).fill(lon);
  await page.locator('.world-btn--go').click();
}
// ONE worker for the whole file: these tests share ONE box document (`az511_trips`)
// and one map page, and both configs run `fullyParallel: true`, which spreads a
// FILE's tests across workers too. Measured 2026-11-24: the trip-edit test counted
// 11 stored trips where the dashboard chip test had left 12, because the chip test
// restored the document while the edit test was mid-run.
test.describe.configure({ mode: 'serial' });

test.describe('AZ 511 on the world map', () => {
  test('lists the nearest cameras around a typed centre, nearest first', async ({
    page,
    request,
  }) => {
    test.slow();
    const status = await ipc<Az511Status>(request, 'az511_status');
    test.skip(!status.configured, 'this box has no AZ 511 key');

    await openCameras(page);
    await centreOn(page, '33.4484', '-112.074');
    await page.locator('#az511-near-radius').selectOption('25');
    await page.locator('#az511-near-find').click();

    const note = page.locator('#az511-near-note');
    await expect(note).toBeVisible({ timeout: 30_000 });
    const sentence = normalise(await note.innerText());
    expect(sentence).toContain('within 25 mi of 33.4484° N, 112.0740° W');
    // A capped list says so: "the nearest 40 of 355" is honest, "40 cameras
    // within 25 mi" over a city that holds 355 is not.
    expect(sentence).toMatch(/(The nearest \d+ of )?\d+ cameras? within 25 mi/);

    const rows = page.locator('.world-near__btn');
    const count = await rows.count();
    expect(count, 'a city centre has cameras').toBeGreaterThan(0);
    expect(count, 'the list is bounded').toBeLessThanOrEqual(40);

    const miles = await rows.evaluateAll((elements) =>
      elements.map((element) => {
        const meta = element.querySelector('.world-near__meta')?.textContent ?? '';
        return Number(meta.split('·').pop()!.replace('mi', '').trim());
      }),
    );
    expect(miles.every((value) => Number.isFinite(value))).toBe(true);
    expect(
      miles.every((value, index) => index === 0 || miles[index - 1] <= value),
      `nearest first: ${miles.slice(0, 6).join(', ')}`,
    ).toBe(true);

    // A row is a press that takes the map there and opens the site's still.
    await rows.first().click();
    await expect(page.locator('.maplibregl-popup')).toBeVisible({ timeout: 30_000 });
  });

  test('lists the cameras along a route in the order they are passed', async ({
    page,
    request,
  }) => {
    test.slow();
    const status = await ipc<Az511Status>(request, 'az511_status');
    test.skip(!status.configured, 'this box has no AZ 511 key');

    await openCameras(page);
    await centreOn(page, '33.4484', '-112.074');
    await page.locator('#az511-route-lat').fill('32.2226');
    await page.locator('#az511-route-lon').fill('-110.9747');
    await page.locator('#az511-route-width').selectOption('10');
    await page.locator('#az511-route-find').click();

    const note = page.locator('#az511-route-note');
    await expect(note).toBeVisible({ timeout: 30_000 });
    const sentence = normalise(await note.innerText());
    expect(sentence).toContain('to 32.2226° N, 110.9747° W');
    // The note names the SHAPE it measured: a road route and a straight line
    // are different answers, and a fallback must never read as the route.
    expect(sentence).toMatch(/within 10 mi of the \d+ mi (straight line|road route)/);

    const rows = page.locator('#az511-route-list .world-near__btn');
    const drawn = await rows.count();
    expect(drawn, 'the Phoenix–Tucson corridor carries cameras').toBeGreaterThan(0);
    // The sentence and the list are the same claim. This corridor holds far more
    // than the 40 rows the panel draws, so a capped list must say how many it
    // left out instead of presenting forty as the total.
    const capped = /^The first (\d+) of (\d+) cameras/.exec(sentence);
    if (capped) {
      expect(Number(capped[1])).toBe(drawn);
      expect(Number(capped[2])).toBeGreaterThan(drawn);
    } else {
      expect(Number(/^(\d+) cameras?/.exec(sentence)?.[1])).toBe(drawn);
    }
    const along = await rows.evaluateAll((elements) =>
      elements.map((element) => Number(element.getAttribute('data-along'))),
    );
    expect(along.every((value) => Number.isFinite(value))).toBe(true);
    expect(
      along.every((value, index) => index === 0 || along[index - 1] <= value),
      `route order: ${along.slice(0, 8).join(', ')}`,
    ).toBe(true);
    // Nothing behind the start belongs to the trip.
    expect(Math.min(...along)).toBeGreaterThanOrEqual(0);
  });

  test('saves a named trip and checks it again in one press', async ({ page, request }) => {
    test.slow();
    const status = await ipc<Az511Status>(request, 'az511_status');
    test.skip(!status.configured, 'this box has no AZ 511 key');

    // The list lives on the BOX (so a phone and the kiosk share it), which means
    // this test writes something that outlives its browser context: the stored
    // document is put back exactly as it was found.
    const before = await ipc<string>(request, 'az511_trips_get');
    try {
      await openCameras(page);
      await centreOn(page, '33.4484', '-112.074');
      await page.locator('#az511-route-lat').fill('32.2226');
      await page.locator('#az511-route-lon').fill('-110.9747');
      await page.locator('#az511-route-width').selectOption('10');
      const name = `Phoenix to Tucson ${Date.now()}`;
      await page.locator('#az511-route-name').fill(name);
      await page.locator('#az511-route-save').click();

      const saved = page.locator('#az511-trip-list .world-trip__btn', { hasText: name });
      await expect(saved).toBeVisible();

      // A saved trip is a JOURNEY, so the press has to use the start it was
      // saved with: move the map to Flagstaff first, and a check from the map's
      // centre would answer a 208 mi corridor instead of Phoenix's 106.
      await centreOn(page, '35.1983', '-111.6513');
      await saved.click();

      const note = page.locator('#az511-route-note');
      await expect(note).toContainText('of the 106 mi straight line', { timeout: 30_000 });
      await expect(note).toContainText('32.2226° N, 110.9747° W');
      // The row says where the trip starts and what its last check found.
      const row = page.locator('#az511-trip-list .world-trip').filter({ hasText: name });
      await expect(row).toContainText('from 33.4484° N, 112.0740° W');
      await expect(row.locator('.world-trip__result')).toContainText('106 mi');
      await expect(row.locator('.world-trip__result')).toContainText('155 cameras');
      expect(
        await page.locator('#az511-route-list .world-near__btn').count(),
        'the saved trip is the route that was checked',
      ).toBeGreaterThan(0);
      // The trip's own corridor came back with it.
      await expect(page.locator('#az511-route-width')).toHaveValue('10');

      await row.locator('.world-trip__x').click();
      await expect(
        page.locator('#az511-trip-list .world-trip__btn', { hasText: name }),
      ).toHaveCount(0);
    } finally {
      await request.post('/__lan/ipc/az511_trips_set', { data: { trips: before } });
    }
  });

  test('follows the roads, which is what a trip actually drives', async ({ page, request }) => {
    test.slow();
    const status = await ipc<Az511Status>(request, 'az511_status');
    test.skip(!status.configured, 'this box has no AZ 511 key');
    // Routing is a second third-party call, and the page falls back to the straight
    // line by design when it cannot answer — so a box that cannot reach it has
    // nothing to assert here (the corridor still lists, which the test above
    // covers).
    const probe = await request.post('/__lan/ipc/az511_route', {
      data: { fromLat: 33.4484, fromLon: -112.074, toLat: 32.2226, toLon: -110.9747 },
    });
    const road = probe.ok()
      ? ((await probe.json()) as { points?: unknown[]; miles?: number })
      : null;
    test.skip(
      !road || !Array.isArray(road.points) || road.points.length < 2,
      'this box cannot reach the routing service',
    );

    await openCameras(page);
    await centreOn(page, '33.4484', '-112.074');
    await page.locator('#az511-route-lat').fill('32.2226');
    await page.locator('#az511-route-lon').fill('-110.9747');
    await page.locator('#az511-route-width').selectOption('10');
    const toggle = page.locator('#az511-route-roads');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.locator('#az511-route-find').click();

    const note = page.locator('#az511-route-note');
    await expect(note).toContainText('road route', { timeout: 90_000 });
    const sentence = normalise(await note.innerText());
    const miles = Number(/of the (\d+) mi road route/.exec(sentence)?.[1]);
    expect(Number.isFinite(miles), `a distance in the note: ${sentence}`).toBe(true);
    // Phoenix to Tucson down I-10 is a longer drive than the 106 mi chord.
    expect(miles).toBeGreaterThan(106);
    expect(
      await page.locator('#az511-route-list .world-near__btn').count(),
      'the driving corridor carries cameras',
    ).toBeGreaterThan(0);
  });


  test('renames a saved trip and re-points its end from the map', async ({ page, request }) => {
    test.slow();
    const status = await ipc<Az511Status>(request, 'az511_status');
    test.skip(!status.configured, 'this box has no AZ 511 key');

    // The trip list lives on the BOX, so this test writes a row that outlives
    // its browser context: the stored document goes back exactly as found.
    const before = await ipc<string>(request, 'az511_trips_get');
    const beforeCount = (JSON.parse(before || '[]') as unknown[]).length;
    const stamp = Date.now();
    const name = `Edit sweep ${stamp}`;
    // Not a prefix of the new name: the assertion "the old name is gone" has to
    // be able to tell the two rows apart.
    const renamed = `Renamed sweep ${stamp}`;
    const stored = async (): Promise<
      { name: string; toLat: number; toLon: number; lastMiles?: number; lastCameras?: number }[]
    // A box with no trips answers an EMPTY string, not '[]': parsing it raw
    // threw 'Unexpected end of JSON input' on the first run of this spec.
    > => JSON.parse((await ipc<string>(request, 'az511_trips_get')) || '[]');

    try {
      await openCameras(page);
      await centreOn(page, '33.4484', '-112.074');
      await page.locator('#az511-route-lat').fill('32.2226');
      await page.locator('#az511-route-lon').fill('-110.9747');
      await page.locator('#az511-route-width').selectOption('10');
      // The form saves only once the page has read the BOX's list — a save
      // replaces that document, so saving before the read would drop the trips
      // already on the box (which is what this spec caught on 0.2.826).
      await expect(page.locator('#az511-route-save')).toBeEnabled({ timeout: 30_000 });
      await expect(page.locator('#az511-trip-list .world-trip')).toHaveCount(beforeCount);
      await page.locator('#az511-route-name').fill(name);
      await page.locator('#az511-route-save').click();
      await expect(page.locator('#az511-trip-list .world-trip__btn', { hasText: name })).toBeVisible();
      // The row paints before the box holds the document (the write is an
      // IPC round trip), so the store is polled, never read once.
      await expect.poll(async () => (await stored()).length).toBe(beforeCount + 1);

      // Edit loads the SAVED row: a rename needs no retyped coordinates.
      const rowOf = (label: string) =>
        page.locator('#az511-trip-list .world-trip').filter({ hasText: label });
      await rowOf(name).locator('.world-trip__edit').click();
      await expect(page.locator('#az511-trip-edit-note')).toContainText('Editing');
      await expect(page.locator('#az511-route-save')).toHaveText('Update trip');
      await expect(page.locator('#az511-route-name')).toHaveValue(name);
      await expect(page.locator('#az511-route-lat')).toHaveValue('32.2226');

      // Renaming only: ONE row, under the new name, and the same destination.
      await page.locator('#az511-route-name').fill(renamed);
      await page.locator('#az511-route-save').click();
      await expect(page.locator('#az511-trip-edit-note')).toHaveCount(0);
      await expect(page.locator('#az511-trip-list .world-trip__btn', { hasText: name })).toHaveCount(0);
      await expect(rowOf(renamed)).toBeVisible();
      // The row is painted before the BOX holds the document (`writeTrips` is an
      // IPC round trip), so the store is polled rather than read once — a read
      // taken at paint time sees the previous document and looks like a rename
      // that never saved.
      await expect
        .poll(async () => (await stored()).some((row) => row.name === renamed))
        .toBe(true);
      const renamedRows = await stored();
      expect(renamedRows.filter((row) => row.name === name)).toHaveLength(0);
      expect(renamedRows.filter((row) => row.name === renamed)).toHaveLength(1);
      expect(renamedRows.length).toBe(beforeCount + 1);

      // A check gives the row numbers an edit has to be careful with.
      await rowOf(renamed).locator('.world-trip__btn').click();
      await expect(rowOf(renamed).locator('.world-trip__result')).toContainText('cameras', {
        timeout: 60_000,
      });
      await expect
        .poll(
          async () => (await stored()).find((row) => row.name === renamed)?.lastCameras ?? 0,
          { timeout: 30_000 },
        )
        .toBeGreaterThan(0);

      // Edit again, move the map and re-point the END from its centre — no
      // typed coordinates, which is what the ✎ mode exists for.
      await rowOf(renamed).locator('.world-trip__edit').click();
      await centreOn(page, '34.5', '-112.5');
      // Go flies for 1800 ms, and 📍 End at the map's centre reads where the
      // map is NOW: pressing mid-flight would store a point on the way.
      await page.waitForTimeout(2500);
      await page.locator('#az511-trip-map-end').click();
      await expect(page.locator('#az511-route-lat')).toHaveValue('34.5');
      await page.locator('#az511-route-save').click();

      await expect
        .poll(async () => (await stored()).find((row) => row.name === renamed)?.toLat ?? 0, {
          timeout: 30_000,
        })
        .toBeCloseTo(34.5, 3);
      const moved = (await stored()).find((row) => row.name === renamed);
      expect(moved?.toLon).toBeCloseTo(-112.5, 3);
      // The numbers were a fact about the drive to Tucson, and this is not that
      // drive any more: a re-pointed trip has not been checked at all.
      expect(moved?.lastCameras).toBeUndefined();
      expect(moved?.lastMiles).toBeUndefined();
      await expect(rowOf(renamed).locator('.world-trip__result')).toHaveCount(0);
    } finally {
      await request.post('/__lan/ipc/az511_trips_set', { data: { trips: before } });
    }
  });

  /** The trip chips are the dashboard's only header links into the map, and the
   *  cap is a claim about the LIST: a row of three that silently dropped the
   *  rest would read as "these are your trips". Five are planted through the
   *  shell and the stored document is put back in `finally`. */
  test('draws three trip chips and says how many the cap left behind', async ({ page, request }) => {
    const before = await ipc<string>(request, 'az511_trips_get');
    const stamp = Date.now();
    const trips = Array.from({ length: 5 }, (_, index) => ({
      name: `Chip sweep ${stamp} ${index + 1}`,
      toLat: 33 + index / 100,
      toLon: -112 + index / 100,
      miles: 2,
      fromLat: 33.4484,
      fromLon: -112.074,
    }));
    try {
      await request.post('/__lan/ipc/az511_trips_set', {
        data: { trips: JSON.stringify(trips) },
      });
      await page.goto('/');
      // The dashboard has painted once its age chip names a read.
      await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
      await expect(page.locator('.dash-age')).toContainText('Updated', { timeout: 60_000 });

      const chips = page.locator('.dash-route:not(.dash-route--more)');
      await expect(chips).toHaveCount(3);
      for (let index = 0; index < 3; index += 1) {
        const chip = chips.nth(index);
        await expect(chip).toContainText(`Chip sweep ${stamp} ${index + 1}`);
        // Each press names ITS OWN trip, so the map checks that drive rather
        // than whatever the map happened to be centred on.
        const href = (await chip.getAttribute('href')) ?? '';
        expect(decodeURIComponent(href)).toContain(`trip=Chip sweep ${stamp} ${index + 1}`);
        expect(decodeURIComponent(href)).toContain('az511=1');
      }
      const more = page.locator('.dash-route--more');
      await expect(more).toContainText('+2 more');
      await expect(more).toHaveAttribute('href', '/world?az511=1');
      await expect(more).toHaveAttribute('title', /2 more saved trip/);
    } finally {
      await request.post('/__lan/ipc/az511_trips_set', { data: { trips: before } });
    }
  });


  /**
   * The agency's own notices are a LIST, not marks on the road.
   *
   * An alert names counties and carries no coordinate, so there is nothing to
   * place and a distance would be invented. What the panel must show is
   * exactly the notices the shell says are in force — an empty panel when it
   * says none, never a row made up to fill it.
   */
  test('lists the notices the shell says are in force, and no others', async ({ page, request }) => {
    test.slow();
    const status = await ipc<Az511Status>(request, 'az511_status');
    test.skip(!status.configured, 'this box has no AZ 511 key');

    const now = Date.now();
    const alerts = await ipc<Az511Alert[]>(request, 'az511_alerts');
    const inForce = (alerts ?? []).filter(
      (alert) =>
        (alert.message ?? '').trim().length > 0 &&
        !(alert.start_ms && alert.start_ms > now) &&
        !(alert.end_ms && alert.end_ms <= now),
    );

    // The notices ride the same pass as the cameras, so this presses Cameras:
    // opening the panel alone reads nothing (the stills and the warnings are
    // one AZ 511 read, cached five minutes).
    await openCameras(page);

    const list = page.locator('#az511-alert-list .world-alert');
    if (!inForce.length) {
      // Nothing in force is an empty panel: a placeholder row would be an
      // alert this app made up.
      await expect(page.locator('#az511-alert-list')).toHaveCount(0);
      return;
    }
    await expect(list.first()).toBeVisible({ timeout: 30_000 });
    await expect(list).toHaveCount(inForce.length);
    await expect(page.locator('#az511-alert-list strong')).toContainText(String(inForce.length));

    // Every row is one of the shell's own notices, cut at a word — the row's
    // first text node is the headline, before the counties span.
    const wanted = inForce.map((alert) => normalise(alert.message));
    const count = await list.count();
    for (let index = 0; index < count; index += 1) {
      const shown = normalise(
        (await list.nth(index).evaluate((element) => element.firstChild?.textContent ?? '')) || '',
      );
      const head = shown.replace(/…$/, '');
      expect(
        wanted.some((text) => text.startsWith(head)),
        `“${shown}” is not one of the shell’s own notices`,
      ).toBe(true);
    }
  });

  test('pins live incidents on the map and opens one on a press', async ({ page, request }) => {
    test.slow();
    const status = await ipc<Az511Status>(request, 'az511_status');
    test.skip(!status.configured, 'this box has no AZ 511 key');
    const events = (await ipc<Az511TrafficEvent[]>(request, 'az511_events')) ?? [];
    const usable = events.filter(
      (event) => Number.isFinite(event.lat) && Number.isFinite(event.lon),
    );
    expect(usable.length, 'the feed has placed incidents to draw').toBeGreaterThan(0);

    await page.goto('/world');
    await expect(page.locator('.maplibregl-canvas')).toBeVisible({ timeout: 60_000 });
    await page.locator('summary', { hasText: 'AZ 511 traffic' }).click();
    const button = page.locator('.world-more button', { hasText: 'Incidents' }).first();
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await button.click();

    const note = page.locator('#az511-events-note');
    await expect(note).toBeVisible({ timeout: 60_000 });
    await expect(note).toContainText(`${usable.length} traffic incident`);
    await expect(
      page.locator('.world-more .world-note').filter({ hasText: /incidents? loaded from az511/ }),
    ).toContainText(`${usable.length} incident`);

    // Put one known incident at the map's centre, then press it: the dot is
    // there and its popup answers with the road and the reason.
    const target = usable.find((event) => event.closure) ?? usable[0];
    await centreOn(page, target.lat.toFixed(5), target.lon.toFixed(5));
    await page.waitForTimeout(2500);
    const canvas = page.locator('.maplibregl-canvas');
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await canvas.click({ position: { x: box!.width / 2, y: box!.height / 2 } });
    const popup = page.locator('.maplibregl-popup');
    await expect(popup).toBeVisible({ timeout: 10_000 });
    await expect(popup).toContainText('AZ 511 traffic event');
    await expect(popup).toContainText(/Road closed|Traffic incident/);
    expect(normalise(await popup.locator('strong').innerText()).length).toBeGreaterThan(0);

    // Press again turns the incident layer off.
    await button.click();
    await expect(note).toHaveCount(0);
  });

  test('?az511=1 opens the traffic panel on arrival', async ({ page }) => {
    await page.goto('/world?az511=1');
    await expect(page.locator('.maplibregl-canvas')).toBeVisible({ timeout: 60_000 });
    // The panel is a <details> that is closed by default, so the claim is that
    // its controls are reachable without pressing the summary — which is what
    // the link on /remote promises a phone.
    await expect(page.locator('#az511-near-find')).toBeVisible();
    await expect(page.locator('#az511-route-lat')).toBeVisible();
    await expect(page.locator('#az511-route-save')).toBeVisible();
  });
});
