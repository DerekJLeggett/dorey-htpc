import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * A car's documents — the CARFAX report a person downloaded, the window
 * sticker, the pictures — against the LIVE app.
 *
 * Three things are only observable on a running box, and none of them costs
 * money: carfax.com cannot be fetched by a program (so the documents arrive by
 * attach or folder import), the text of a PDF has to come out of the SHELL
 * because no webview renders one, and the facts a model derives are stored per
 * VIN, so a page can read them back without spending an Auto.dev lookup or
 * another model turn.
 *
 * Nothing here writes: no document is attached, no folder is imported, no turn
 * is started, and the kept-search list is never touched.
 */

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/** A VIN this app's own probes use; a box that never filed a document answers
 *  `` not found `` here, which is the contract rather than a failure. */
const VIN = '1C6SRFFT3PN554625';

test.describe('Car documents', () => {
  test('answers for a car with its documents, their text and its facts', async ({ request }) => {
    const docs = await ipc<{
      vin: string;
      docs: Array<{ id: string; name: string; kind: string; text: string; vinInText: boolean }>;
      text: string;
      readable: number;
      note: string | null;
    }>(request, 'car_docs_get', { vin: VIN });

    expect(docs.vin).toBe(VIN);
    expect(Array.isArray(docs.docs)).toBe(true);
    // `readable` is what makes a model turn worth spending: a folder of scans
    // files fine and reads as nothing.
    expect(typeof docs.readable).toBe('number');
    expect(docs.readable).toBeLessThanOrEqual(docs.docs.length);
    // A car with nothing filed against it made the loop below assert NOTHING
    // while the test still went green. An empty folder is an answer, and the
    // shell words it — so pin that instead of the loop's silence.
    if (docs.docs.length === 0) {
      expect(docs.note, 'an empty document list explains itself').toBeTruthy();
      expect(docs.readable, 'nothing filed means nothing readable').toBe(0);
    }
    for (const doc of docs.docs) {
      expect(doc.id.length, 'every document has an id the page can act on').toBeGreaterThan(0);
      expect(doc.name.length).toBeGreaterThan(0);
      expect(['pdf', 'image', 'file']).toContain(doc.kind);
      // The text is the point: a PDF is a file no webview can show, so what the
      // page draws is this string.
      expect(typeof doc.text).toBe('string');
    }
    // A plain text join answers what a prompt would get, so a document that the
    // per-document record lost cannot hide here.
    expect(typeof docs.text).toBe('string');

    // The derived facts are a READ: no model turn, and null for a car nobody has
    // read (a shell too old to have the command answers the same way).
    const derived = await request.post('/__lan/ipc/car_enrich_get', { data: { vin: VIN } });
    expect(derived.ok(), 'car_enrich_get must answer').toBe(true);
    const body = (await derived.text()).trim();
    if (body) {
      const facts = JSON.parse(body) as {
        vin: string;
        attributes: Array<{ name: string; value: string; source: string; confidence: string }>;
        note: string | null;
      } | null;
      if (facts) {
        expect(facts.vin).toBe(VIN);
        // A read that produced NO facts is still a read, and the loop below
        // cannot say a word about an empty list — so the sentence that explains
        // it is what this spec asserts instead of passing on silence.
        if (facts.attributes.length === 0) {
          expect(facts.note, 'a read with no facts explains itself').toBeTruthy();
        }
        for (const row of facts.attributes) {
          expect(row.value.length).toBeGreaterThan(0);
          // A fact nobody can attribute is not a fact this app shows: the source
          // and the stated/inferred split are what keep a guess from looking
          // like a sticker.
          expect(row.source.length).toBeGreaterThan(0);
          expect(['stated', 'inferred']).toContain(row.confidence);
        }
      }
    }

    const running = await ipc<boolean>(request, 'car_enrich_running', { vin: VIN });
    expect(typeof running).toBe('boolean');

    // The watch table asks for the WHOLE table's facts in one call, and the
    // answer is positional: one entry per VIN asked, `null` for a car nothing
    // has read. A car that is not stored is not an error — the columns for it
    // are simply empty.
    const many = await ipc<Array<{ vin: string } | null>>(request, 'car_enrich_get_many', {
      vins: [VIN, '1C4PJMBX2LD643556'],
    });
    expect(Array.isArray(many)).toBe(true);
    // Positional: one answer per VIN asked, and `null` for a car nothing has
    // read — which is the contract, not a failure (this box may hold documents
    // for the car and no evidence read yet). A read that DID happen names the
    // car it was asked about, so a column can never show another car's facts.
    expect(many.length).toBe(2);
    for (const row of many) {
      if (row) expect([VIN, '1C4PJMBX2LD643556']).toContain(row.vin);
    }
  });

  test('draws the documents panel on a stored car, and asks before spending a turn', async ({
    page,
    request,
  }) => {
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list');
    // A host that has never watched a search has nothing to open, and inventing
    // a car here would be writing to the box.
    test.skip(!watches.length, 'this host holds no watched searches');
    const stored = await ipc<Array<{ listing: { vin: string; title: string } }>>(
      request,
      'car_watch_listings',
      { id: watches[0].id, includeGone: true },
    );
    test.skip(!stored.length, 'that search holds no stored cars');

    await page.goto('/cars');
    await expect(page.getByRole('heading', { name: 'Car shopper' })).toBeVisible();

    // The stored cars live inside a search, which opens on a press: the table is
    // only in the DOM for the watch that is open.
    await page.locator('.car-watch__open').first().click();
    const row = page.locator('.watch-table tbody tr').first();
    await expect(row).toBeVisible();
    // ...and a car's panel is behind "Specs & notes", not the row.
    await page.getByRole('button', { name: 'Specs & notes' }).first().click();

    // The panel is a read until a person asks for the model: its summary states
    // the count, and the EVIDENCE press is a separate control.
    const panel = page.locator('.watch-detail__docs').first();
    await expect(panel).toBeVisible();
    await expect(panel.locator('summary')).toContainText('Documents');
    await expect(page.locator('.car-docs__pick input[type=file]').first()).toHaveCount(1);
    // The derived facts are COLUMNS, because "which of these is a crew cab" is
    // a column question — the listing never answers it.
    for (const head of ['Shape', 'Cab', 'Drive', 'Equipment']) {
      await expect(page.locator('.watch-table thead th', { hasText: head }).first()).toHaveCount(1);
    }
    await expect(
      page.getByRole('button', { name: /Read documents & pictures|Read again/ }).first(),
    ).toBeVisible();

    // Opening it reads the shell, and the file being one no webview renders is
    // exactly why the count is stated rather than a preview drawn.
    await panel.locator('summary').click();
    await expect(page.locator('.car-docs__import input[type=text]').first()).toBeVisible();
    // A folder can be DROPPED, and the target is on screen rather than implied:
    // a drop that misses files nothing and says nothing. It sits inside the
    // panel, so it is only visible once the panel is open.
    await expect(page.locator('.car-drop').first()).toBeVisible();
  });
});
