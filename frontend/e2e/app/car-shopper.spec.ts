import { test, expect, type APIRequestContext, type APIResponse } from '@playwright/test';
import type { CarWatch } from '../../src/app/models/car-shopper.model';
import { boxDbUri } from './box-paths';
import { marketplaceQueryFor } from '../../src/app/services/marketplace-query.util';

/**
 * The car shopper against the LIVE app.
 *
 * Two things are only observable on a running box. The KEY is a machine
 * setting the shell owns — `car_key_get` answers "configured" and never the
 * key — so the page must agree with the shell without ever displaying one. And
 * a search is ONE paid API call against a monthly allowance, so this spec
 * never presses Search on a host that holds a key: it reads the shell's own
 * refusal on a host that does not, which is the sentence a person meets first.
 *
 * Nothing here writes: no key is saved and no lookup is spent.
 */

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

/**
 * The box's own store, through the SHELL's SQL plugin.
 *
 * The marker this spec writes is one the RUNNING app has to see, so it can be
 * neither a copy of the database nor the `sqlite3` CLI (which is not installed
 * on the gate box — bench 2026-12-02). `/load` opens the app's own file and
 * `/execute` answers `[rowsAffected, lastInsertId]` over the LAN bridge, which
 * is the count these assertions need. The database must be named by its
 * ABSOLUTE path: a relative `sqlite:thedorey.db` opens a different, empty one.
 */
function dbUri(): string {
  return boxDbUri();
}

function loadDb(request: APIRequestContext): Promise<APIResponse> {
  return request.post('/__lan/ipc/plugin:sql|load', { data: { db: dbUri() } });
}

async function sqlRun(
  request: APIRequestContext,
  query: string,
  values: unknown[] = [],
): Promise<number> {
  const res = await request.post('/__lan/ipc/plugin:sql|execute', {
    data: { db: dbUri(), query, values },
  });
  expect(res.ok(), `plugin:sql|execute answered ${res.status()}`).toBe(true);
  const answer = (await res.json()) as unknown;
  const affected = Array.isArray(answer)
    ? Number(answer[0])
    : Number((answer as { rowsAffected?: number } | null)?.rowsAffected);
  return Number.isFinite(affected) ? affected : 0;
}

/** One INSERT, answering the row id the plugin reports beside the count. */
async function sqlInsert(
  request: APIRequestContext,
  query: string,
  values: unknown[] = [],
): Promise<number> {
  const res = await request.post('/__lan/ipc/plugin:sql|execute', {
    data: { db: dbUri(), query, values },
  });
  expect(res.ok(), `plugin:sql|execute answered ${res.status()}`).toBe(true);
  const answer = (await res.json()) as unknown;
  const id = Array.isArray(answer)
    ? Number(answer[1])
    : Number((answer as { lastInsertId?: number } | null)?.lastInsertId);
  return Number.isFinite(id) ? id : 0;
}

test.describe('Car shopper', () => {
  test('the page agrees with the shell about the key, and spends no lookup', async ({
    page,
    request,
  }) => {
    const configured = await ipc<boolean>(request, 'car_key_get');

    await page.goto('/cars');
    await expect(page.getByRole('heading', { name: 'Car shopper' })).toBeVisible();
    // EXACT: "Watch this search" also contains the word, and a substring match
    // made this locator ambiguous the moment the watch button landed.
    const search = page.getByRole('button', { name: 'Search', exact: true });

    if (configured) {
      // TWO key cards share `.car-key` (Auto.dev's and the paid VinAudit one),
      // so the bare class is ambiguous; "Key configured" is the search card's
      // own branch and the history card says "Vehicle history key".
      await expect(page.locator('.car-key', { hasText: 'Key configured' })).toBeVisible();
      await expect(search).toBeEnabled();
      // A key is worth money: no search is pressed here, so the spec costs the
      // host nothing beyond reading its own state.
    } else {
      await expect(page.getByLabel('Auto.dev API key')).toBeVisible();
      await expect(search).toBeDisabled();

      // The reason is the shell's sentence, not a page-local guess.
      const refused = await request.post('/__lan/ipc/car_search', {
        data: { query: { make: 'Toyota' } },
      });
      expect(refused.ok(), 'a search without a key must not answer 200').toBe(false);
      expect(await refused.text()).toContain('No Auto.dev API key');
    }
  });

  /** Facebook is a SIGN-IN and a hand-off, never an importer: no app may read
   *  Marketplace (the Partner APIs only push a partner's own inventory, and the
   *  search endpoint lives in the research-only Content Library). So the panel
   *  must agree with the shell about which state it is in, and it must repeat the
   *  shell's own sentence rather than its own version of that fact. It never
   *  presses Sign in — that opens a browser and waits for a human. */
  test('offers the Facebook sign-in the shell is actually in', async ({ page, request }) => {
    const status = await ipc<{
      configured: boolean;
      signedIn: boolean;
      redirectUri: string;
      marketplaceNote: string;
    }>(request, 'facebook_status');

    await page.goto('/cars');
    const panel = page.locator('#car-facebook');
    await expect(panel).toBeVisible();

    // The Marketplace sentence is the SHELL's: one copy, so the page cannot
    // drift into implying an import that will never arrive.
    await expect(panel).toContainText('Partner APIs');

    if (!status.configured) {
      await expect(panel).toContainText('add the app');
    } else if (status.signedIn) {
      await expect(panel.getByRole('button', { name: 'Search Marketplace' })).toBeVisible();
      // The check is the stored token's ONLY reader, and the panel says so: a
      // credential kept for no reason is the thing this press answers.
      await expect(panel.getByRole('button', { name: 'Check now' })).toBeVisible();
      await expect(panel).toContainText('proving the session still works');
    } else {
      await expect(panel.getByRole('button', { name: 'Sign in with Facebook' })).toBeVisible();
      // The exact redirect the Meta dashboard has to list.
      await expect(panel).toContainText(status.redirectUri);
    }
  });

  /** The hand-off is per WATCH, not per page: the words a Marketplace search
   *  wants are that watch's own filters (a price and a radius are not words a
   *  seller typed). A press spends no Auto.dev lookup and no model turn. */
  test('hands one watch to Marketplace without spending a lookup', async ({ page, request }) => {
    const watches = await ipc<CarWatch[]>(request, 'car_watch_list');
    // A skip NAMES what it measured: "watches nothing" alone is a sentence a
    // reader has to trust, and a run of skips then reads like a green suite.
    test.skip(
      watches.length === 0,
      `car_watch_list answered ${watches.length} watch(es), so there is no row to hand over`,
    );

    await page.goto('/cars');
    const row = page.locator('li.car-watch', { hasText: watches[0].label }).first();
    const marketplace = row.getByRole('button', { name: 'Marketplace' });
    await expect(marketplace).toBeVisible();
    // The tooltip says WHO opens it, because the answer is not this app.
    await expect(marketplace).toHaveAttribute('title', /Marketplace/);

    // The words the page must carry, from the page's OWN rule (a spec that
    // recomputed them could pass on a wrong URL).
    const words = marketplaceQueryFor(watches[0]);

    // The address goes to a browser that can read Marketplace, never into the
    // app's own view. Which SHAPE that takes is the client's.
    //
    // On the box's own screen (`localhost:8780`, which IS that screen) the site
    // takes the WHOLE tab: `cage` paints one window and cannot cycle them, and
    // the launcher makes this app the browser's home page. So this is a real
    // navigation to facebook.com with the app gone from the page — not the
    // `/external` viewer it used to open. Facebook is STUBBED because the
    // hand-off is what is measured, and a bench box must not need a third
    // party to answer before this can go green.
    await page.route('https://www.facebook.com/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<h1>Marketplace</h1>' }),
    );
    const boxScreen = ['localhost', '127.0.0.1', '::1'].includes(
      new URL(page.url()).hostname,
    );
    if (boxScreen) {
      await marketplace.click();
      await page.waitForURL(/facebook\.com/, { timeout: 20_000 });
      const reached = new URL(page.url());
      // Facebook may redirect to a location path (`/marketplace/<city>/search/`),
      // so the claim is the site and the search, not one exact path.
      expect(reached.pathname).toContain('/marketplace');
      if (words) expect(reached.searchParams.get('query')).toBe(words);
      // A FULL load: no app chrome, no route of ours — the previous contract's
      // `/external` frame would still have been this app.
      await expect(page.getByRole('heading', { name: 'Car shopper' })).toHaveCount(0);
      // Back is the browser's and the app is its home page, so returning is a
      // load of the gateway.
      await page.goto('/cars');
    } else {
      // A LAN tab has its own browser and its own tabs, so the hand-off is a
      // new window and the tab stays where it was.
      const popup = page.waitForEvent('popup');
      await marketplace.click();
      await (await popup).close();
    }
    expect(new URL(page.url()).pathname).toBe('/cars');
    await expect(page.getByRole('heading', { name: 'Car shopper' })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Marketplace' })).toBeVisible();
  });

  /** About carries the same state, because that is where the redirect a person
   *  has to register lives — and it is READ-ONLY: `/cars` owns the credentials,
   *  so a settings row can never put an app secret in a text field. */
  test('About states the Facebook account without asking for the secret', async ({
    page,
    request,
  }) => {
    const status = await ipc<{
      configured: boolean;
      signedIn: boolean;
      expired: boolean;
      redirectUri: string;
      account: { name: string; pictureUrl: string | null } | null;
    }>(request, 'facebook_status');

    await page.goto('/about?tab=connection');
    const row = page.locator('#facebook-sign-in');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Facebook');
    // A row that names a person shows which one, with the same picture the
    // dashboard and /cars wear. No picture on the account, no image — an empty
    // <img> is a broken icon on a settings page.
    await expect(row.locator('img.about-facebook-avatar')).toHaveCount(
      status.account?.pictureUrl ? 1 : 0,
    );

    if (!status.configured) {
      await expect(row).toContainText('No Facebook app yet');
    } else if (status.signedIn) {
      await expect(row).toContainText('Signed in as');
      await expect(row).toContainText('never shown again');
    } else if (status.expired) {
      await expect(row).toContainText('token has expired');
    } else {
      await expect(row).toContainText('nobody is signed in yet');
    }

    // Check now exists exactly when there is a session to check, and it is the
    // token's ONLY job made pressable where the sign-in is reported (otherwise
    // a lapsed session is first noticed by a Marketplace hand-off opening a
    // login wall). Not pressed here: that spends a real Meta call, and /cars
    // presses it once per run.
    await expect(row.getByRole('button', { name: 'Check now' })).toHaveCount(
      status.configured && status.signedIn && !status.expired ? 1 : 0,
    );

    if (status.configured) {
      // Character for character: this is the entry the Meta dashboard needs.
      await expect(row).toContainText(status.redirectUri);
    }
    await expect(row.locator('input')).toHaveCount(0);
  });

  test('draws the watches the shell holds, and never drafts one itself', async ({
    page,
    request,
  }) => {
    // A watch lives in the shell's database and spends its lookups there, so the
    // page must draw what the shell answers. Nothing here creates one: a press
    // is free but the first pass is a paid Auto.dev call.
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list');

    await page.goto('/cars');
    const panel = page.locator('.car-watches');
    await expect(panel).toBeVisible();
    await expect(panel.locator('h3')).toHaveText('Watching');
    if (watches.length === 0) {
      await expect(panel).toContainText('Nothing watched yet');
    } else {
      await expect(panel.locator('.car-watch')).toHaveCount(watches.length);
      await expect(panel).toContainText(watches[0].label);
    }
  });

  test('asks for equipment as a trim, and for a history with no accidents', async ({ page }) => {
    await page.goto('/cars');
    // Equipment rides the TRIM: the listings API carries no equipment list, so
    // a trim field with suggestions is the honest control — and "No accidents
    // reported" is a filter on each listing's own history, not a promise the
    // API can make.
    const trim = page.locator('input[name="trim"]');
    await expect(trim).toBeVisible();
    await expect(trim).toHaveAttribute('list', 'car-trims');
    await expect(page.locator('#car-trims option').first()).toBeAttached();
    const accidents = page.locator('input[name="noAccidents"]');
    await expect(accidents).toBeVisible();
    await expect(accidents).not.toBeChecked();
    await expect(page.locator('label.car-check')).toContainText('No accidents reported');
  });

  test('says what a search costs before it is pressed', async ({ page }) => {
    await page.goto('/cars');
    const subtitle = page.locator('.car-sub');
    // The allowance is the whole reason the page has a budget sentence: the
    // free plan stops at its limit, so an unexplained button is a trap.
    await expect(subtitle).toContainText('1,000 a month');
    await expect(subtitle).toContainText('one');
  });

  test('offers the makes and models vPIC knows as dropdowns', async ({ page, request }) => {
    // The shell's own list, so the page is compared with what vPIC answered
    // rather than with a number this spec invented. vPIC needs no key and this
    // spends no Auto.dev lookup: the allowance is untouched either way.
    const makes = await ipc<{ names: string[] }>(request, 'car_vpic_makes');

    await page.goto('/cars');
    await expect(page.getByRole('heading', { name: 'Car shopper' })).toBeVisible();

    if (makes.names.length === 0) {
      // A host whose vPIC list is empty still has a usable form: typed fields
      // and the shell's own sentence above them, never a select with one option.
      await expect(page.locator('input[name="make"]')).toBeVisible();
      await expect(page.locator('select[name="make"]')).toHaveCount(0);
      return;
    }

    const makeSelect = page.locator('select[name="make"]');
    await expect(makeSelect).toBeVisible();
    await expect(makeSelect.locator('option')).toHaveCount(makes.names.length + 1);

    // Every criterion with a closed list is one: 50 states + DC, and the years.
    await expect(page.locator('select[name="state"] option')).toHaveCount(52);
    await expect(page.locator('select[name="yearMin"] option').first()).toHaveText('Any');

    // Picking a make fills the Model dropdown from the same catalogue.
    const first = makes.names[0];
    const models = await ipc<{ names: string[] }>(request, 'car_vpic_models', {
      make: first,
      year: null,
    });
    await makeSelect.selectOption(first);
    if (models.names.length > 0) {
      await expect(page.locator('select[name="model"] option')).toHaveCount(
        models.names.length + 1,
        { timeout: 30_000 },
      );
    } else {
      // vPIC answered a make with no models (it does for a few makes, and for
      // every make when its service is down). The old bare `if` asserted
      // NOTHING in that case and still went green — the form's fallback is the
      // fact worth pinning: a typed field, never an empty select.
      await expect(page.locator('input[name="model"]')).toBeVisible();
      await expect(page.locator('select[name="model"]')).toHaveCount(0);
    }
    // Nothing is pressed here: a search costs a paid lookup, and a run of this
    // suite must never spend the box's allowance.
  });

  test('About carries the same key row, and agrees with the page', async ({ page, request }) => {
    const configured = await ipc<boolean>(request, 'car_key_get');
    await page.goto('/about?tab=connection');
    // The input's id exists only while NOTHING is configured, so the row is
    // found by its label: `#car-key` is exactly what a configured box stops
    // rendering (media-box 2026-11-12 — a key was set and the locator found
    // nothing, which read as a page that never loaded).
    const row = page
      .locator('div.url-editor-row')
      .filter({ has: page.getByText('Car shopper key', { exact: true }) });
    if (configured) {
      await expect(row).toContainText('Auto.dev key configured');
    } else {
      await expect(page.locator('#car-key')).toBeVisible();
    }
    // Whichever half renders, the allowance is stated where the key is set:
    // "Add a key" with no mention of the budget is how a free plan surprises
    // somebody.
    await expect(row).toContainText('1,000 listing calls a month');
  });

  test('lists the searches a person kept, and keeps none itself', async ({ page, request }) => {
    // Read the shell's own list first, so the page is compared with it rather
    // than with a number this spec invented. A build without the command is a
    // 500, which is why this is a raw request and not the helper above.
    const res = await request.post('/__lan/ipc/car_saved_list', { data: { profileId: null } });
    const kept = res.ok()
      ? ((await res.json()) as Array<{ id: number; label: string; listings: unknown[] }>)
      : null;

    await page.goto('/cars');
    const section = page.locator('.car-saved');
    await expect(section).toContainText('Kept searches');

    if (kept === null) {
      // "Nothing kept" would be a claim about a list nobody could read.
      await expect(section).toContainText('cannot list kept searches');
      return;
    }
    await expect(section.locator('.car-saved__row')).toHaveCount(kept.length);
    if (kept.length === 0) {
      await expect(section).toContainText('Nothing kept yet');
    } else {
      await expect(section).toContainText(kept[0].label);
    }
    // Nothing here presses "Keep this search" or Remove: a live run must not
    // write to the box's own shortlist.
  });

  test('sorts the watch table by a fact a document established, and remembers it', async ({
    page,
    request,
  }) => {
    // The facts come from `car_enrich_run`, one model turn per car, so a box may
    // legitimately have none. The SHELL is asked first, and the skip names what
    // writes them rather than failing a page that is telling the truth.
    // Which watch holds the fact MATTERS, and so does the order the page draws
    // them in: asking about `watches[0]` and pressing the first tile is two
    // assumptions that can disagree (the box's first tile was a watch with no
    // enriched car, so the table correctly drew no fact control at all). Every
    // watch is priced, and the tile pressed is the one that answered.
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list');
    if (watches.length === 0) {
      test.skip(
        true,
        `car_watch_list answered ${watches.length} watch(es), so there is no table to sort`,
      );
    }
    let pickedWatch: { label: string } | undefined;
    let facts: string[] = [];
    for (const watch of watches) {
      const rows = await ipc<Array<{ listing: { vin: string }; goneMs: number | null }>>(
        request,
        'car_watch_listings',
        { id: watch.id },
      );
      // The page DRAWS only the cars a pass still finds — `watchListings =
      // rows.filter((item) => !item.goneMs)` — so a fact carried only by a car
      // the last pass lost is not a choice the dropdown may offer. Pricing every
      // STORED row asked the page for an option it is right not to have, which is
      // how this spec failed on a box whose enriched car had since disappeared
      // (media-box 2026-11-15: `Pickup; Full-size` came back from
      // `car_enrich_get_many` for a gone row and was missing from the select).
      const live = rows.filter((row) => !row.goneMs);
      const derived = await ipc<Array<{ attributes?: Array<{ value: string }> } | null>>(
        request,
        'car_enrich_get_many',
        { vins: live.map((row) => row.listing.vin) },
      );
      // The page's own rules, line for line: a value it cannot read in a
      // dropdown is not a choice, and the dedupe is CASE-INSENSITIVE keeping the
      // first spelling (`factChoices`). A case-sensitive Set is a second opinion
      // — it asked for `Pickup; Full-size` while the option the page kept was the
      // lowercase twin of the same fact.
      const seen = new Map<string, string>();
      for (const car of derived) {
        for (const fact of car?.attributes ?? []) {
          const value = fact.value.trim();
          if (!value || value.length > 42) continue;
          const key = value.toLowerCase();
          if (!seen.has(key)) seen.set(key, value);
        }
      }
      facts = [...seen.values()];
      if (facts.length) {
        pickedWatch = watch;
        break;
      }
    }
    if (!pickedWatch) {
      test.skip(
        true,
        `no car here has derived facts yet — car_enrich_run writes them (priced ${watches.length} watch(es))`,
      );
      return;
    }

    await page.goto('/cars');
    await page
      .locator('li.car-watch', { hasText: pickedWatch.label })
      .first()
      .locator('.car-watch__open')
      .click();
    const select = page.locator('.watch-facts select');
    await expect(select).toBeVisible();
    // The list is the facts the cars actually carry, so it cannot offer a sort
    // the table has nothing to sort by.
    // EXACT text, not "contains": one derived fact can be a prefix of another
    // (`Pickup; Full-size` beside `Pickup; Full-size SUV`), and a substring
    // match then asserts there is ONE option while the box legitimately offers
    // two different facts.
    for (const fact of facts.slice(0, 4)) {
      await expect(select.locator('option', { hasText: new RegExp(`^${escapeRegExp(fact)}$`) })).toHaveCount(1);
    }

    const picked = facts[0];
    await select.selectOption({ label: picked });
    await expect(page.locator('.watch-facts__count')).toContainText('say so');
    // The rows carrying it lead, and nothing is hidden: the comparison against
    // the others is why the table exists.
    const flags = await page
      .locator('.watch-table tbody tr')
      .evaluateAll((els) => els.map((el) => el.classList.contains('watch-table__row--fact')));
    expect(flags.filter(Boolean).length, 'no row carries a fact the box offered').toBeGreaterThan(0);
    const firstOther = flags.indexOf(false);
    if (firstOther >= 0) expect(flags.slice(firstOther).some(Boolean)).toBe(false);

    // A reload is the other half, and it is where `[value]` on the select used
    // to lose the choice: the options are built after the value lands.
    await page.reload();
    await page.locator('li.car-watch .car-watch__open').first().click();
    await expect(page.locator('.watch-facts select')).toHaveValue(picked);
    await expect(page.locator('.watch-facts__count')).toContainText('say so');

    // And clearing it is remembered just as well.
    await page.locator('.watch-facts select').selectOption('');
    await page.reload();
    await page.locator('li.car-watch .car-watch__open').first().click();
    await expect(page.locator('.watch-facts select')).toHaveValue('');
  });

  /** A header is a press. With a hundred cars kept, "which of these is
   *  cheapest" has to be one click on the column, not a scroll through it. */
  test('sorts the watch table from a column header, both ways', async ({ page, request }) => {
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list');
    if (watches.length === 0) {
      test.skip(
        true,
        `car_watch_list answered ${watches.length} watch(es), so there is no table to sort`,
      );
    }
    let picked: { label: string } | undefined;
    for (const watch of watches) {
      const rows = await ipc<Array<{ listing: { price: number | null } }>>(
        request,
        'car_watch_listings',
        { id: watch.id },
      );
      // Two REAL prices are what a sort can prove. A $399 lease payment is a
      // price the page itself refuses to order (it sorts with the cars that
      // carry none), so it cannot count as one of them.
      const real = rows.filter(
        (row) => typeof row.listing.price === 'number' && row.listing.price >= 1000,
      );
      if (real.length >= 2) {
        picked = watch;
        break;
      }
    }
    if (!picked) {
      test.skip(
        true,
        `${watches.length} watch(es) checked, none holds two cars with a purchase price`,
      );
      return;
    }

    await page.goto('/cars');
    await page
      .locator('li.car-watch', { hasText: picked.label })
      .first()
      .locator('.car-watch__open')
      .click();

    const priceHeader = page.locator('.watch-table thead th', { hasText: 'Price' }).first();
    await expect(priceHeader, 'a column nobody pressed says so').toHaveAttribute(
      'aria-sort',
      'none',
    );
    const press = priceHeader.getByRole('button');
    await expect(press).toBeVisible();

    // Which CELL the price is, from the header's own position: the star column
    // was added in front of the car, so a hardcoded td index would read a title.
    const priceIndex = await page
      .locator('.watch-table thead th')
      .evaluateAll((ths) => ths.findIndex((th) => (th.textContent ?? '').includes('Price')));
    expect(priceIndex, 'no Price column').toBeGreaterThan(0);
    // The currency text in the column, in the order the table draws it. A cell
    // flagged as a payment-suspect is UNKNOWN to this sort, exactly as the
    // page's own comparator treats it.
    const column = () =>
      page.locator('.watch-table tbody tr').evaluateAll((rows, at) =>
        rows.map((row) => {
          const cell = row.querySelectorAll('td')[at];
          if (!cell) return null;
          const match = /^\$([\d,]+)/.exec((cell.textContent ?? '').trim());
          if (!match || cell.classList.contains('watch-table__warn')) return null;
          return Number(match[1].replace(/,/g, ''));
        }),
        priceIndex,
      );

    await press.click();
    await expect(priceHeader).toHaveAttribute('aria-sort', 'ascending');
    await expect(priceHeader).toContainText('▲');
    const drawn = await column();
    const ascending = drawn.filter((value): value is number => value !== null);
    expect(ascending.length, 'the price column drew no purchase price').toBeGreaterThan(1);
    expect(ascending, 'the pressed column is not in price order').toEqual(
      [...ascending].sort((a, b) => a - b),
    );
    // A car whose price the listing never gave is not the cheapest car: it sits
    // under every priced one, which is the page's rule and not an accident.
    const firstUnknown = drawn.indexOf(null);
    if (firstUnknown >= 0) {
      const lastPriced = drawn.reduce((at, value, index) => (value !== null ? index : at), -1);
      expect(firstUnknown, 'an unknown price was drawn above a priced car').toBeGreaterThan(
        lastPriced,
      );
    }

    await press.click();
    await expect(priceHeader).toHaveAttribute('aria-sort', 'descending');
    await expect(priceHeader).toContainText('▼');
    const reversed = (await column()).filter((value): value is number => value !== null);
    expect(reversed, 'the second press did not reverse the column').toEqual(
      [...reversed].sort((a, b) => b - a),
    );
  });

  /** The row says whether the car's report is on this machine, so nobody opens
   *  ninety-eight panels to find the three cars that have one. */
  test('names the report each car holds, and agrees with the shell', async ({ page, request }) => {
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list');
    if (watches.length === 0) {
      test.skip(
        true,
        `car_watch_list answered ${watches.length} watch(es), so there is no table to read`,
      );
    }
    const watch = watches[0];
    const rows = await ipc<
      Array<{ listing: { vin: string }; heldDocs?: { docs: number; reports: number } }>
    >(request, 'car_watch_listings', { id: watch.id, includeGone: false });

    await page.goto('/cars');
    await page
      .locator('li.car-watch', { hasText: watch.label })
      .first()
      .locator('.car-watch__open')
      .click();
    const chips = page.locator('.watch-table__report');
    await page.locator('.watch-table').first().waitFor({ timeout: 60_000 });
    // A watch pass can store a car between the shell read above and this page's
    // OWN read of the same table, so a chip count is a snapshot no earlier read
    // can price: bench 2026-12-13 drew 2 chips against the 1 row read before
    // the load, while `car_watch_listings` answered 2 after it. Wait for the
    // table to fill, then read the shell AGAIN and accept either snapshot —
    // what is asserted is that the chips repeat a read of this table, not that
    // two instants agree.
    if (rows.length > 0) {
      await expect.poll(async () => chips.count(), { timeout: 30_000 }).toBeGreaterThan(0);
    }
    const rendered = await chips.count();
    type HeldRow = { listing: { vin: string }; heldDocs?: { docs: number; reports: number } };
    const rowsNow: HeldRow[] =
      rendered === rows.length
        ? rows
        : await ipc<HeldRow[]>(request, 'car_watch_listings', {
            id: watch.id,
            includeGone: false,
          });
    const shown = rendered === rows.length ? rows : rendered === rowsNow.length ? rowsNow : null;
    expect(
      shown,
      `the table drew ${rendered} row(s) against ${rows.length} read before the load and ${rowsNow.length} after it`,
    ).not.toBeNull();

    // The shell's own count is the claim; the chips have to repeat it.
    const withReport = (shown ?? []).filter((row) => (row.heldDocs?.reports ?? 0) > 0).length;
    const texts = await chips.allInnerTexts();
    expect(texts.filter((text) => /report(s)? kept/.test(text)).length).toBe(withReport);
    expect(texts.filter((text) => text.includes('no report')).length).toBe(rendered - withReport);

    // Keeping the pictures is a press, not something this spec spends: a run
    // that presses it fetches from a dealer's CDN. The control names its own
    // state — the idle label, or "Keeping pictures…" while a sweep runs — and a
    // watch pass that started one between the shell read and this load is the
    // same button rather than a missing control (bench 2026-11-19).
    await expect(
      page.getByRole('button', {
        name: /^(Keep every picture \(free\)|Keeping pictures…)$/,
      }),
    ).toBeVisible();
  });

  /** The two controls that make the table a shopping list: a filter that shows
   *  only the cars carrying the options chosen, and a star the SHELL keeps — so
   *  a reload has to bring it back. The star is put back in `finally`; it is the
   *  user's, and a bench run must not leave a car starred because a spec looked
   *  at it. */
  test('finds a car by an attribute the watch was never set up for', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    // Every assertion below is about the cars a WATCH holds, so a box holding no
    // watch has nothing to measure — and clicking a row that does not exist spent
    // the whole test timeout reading as a regression (bench 2026-11-17, where
    // `car_watch_list` answered `[]`).
    //
    // The vocabulary the datalist offers comes from the cars' OWN records — the
    // free NHTSA sheet, the vision read and the evidence pass — so a watch whose
    // cars carry none of it legitimately draws an empty list. `.first()` used to
    // be taken on faith, which on a bench is whatever watch a sibling spec left
    // behind: bench 2026-12-13 opened a fact-free seeded watch, drew 0 options and
    // read it as a page regression while the page was right. So the watch is
    // picked from the shell's own read, and this skips only when NO watch on the
    // box holds a car with an attributed fact — never when one does.
    const held = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list', {});
    test.skip(held.length === 0, 'this box holds no car watch, so there is no table to read');

    type WordFacts = {
      attributes?: Array<{ value: string }>;
      checks?: Array<{ feature: string }>;
    };
    type WatchRow = {
      listing: { vin: string };
      specs?: { facts?: string[] } | null;
      vision?: { equipmentSeen?: string[] } | null;
      enrich?: WordFacts | null;
    };
    // The page's own filter, so a word counted here is a word the datalist would
    // really offer: blank, over 42 characters, a bare year and a bare number are
    // never suggestions.
    const offerable = (value: string | null | undefined): boolean => {
      const text = (value ?? '').replace(/\s+/g, ' ').trim();
      return text.length > 0 && text.length <= 42 && !/^\d{4}$/.test(text) && !/^[\d.,]+$/.test(text);
    };
    let picked: { id: number; label: string } | null = null;
    let carsRead = 0;
    for (const watch of held) {
      const rows = await ipc<WatchRow[]>(request, 'car_watch_listings', {
        id: watch.id,
        includeGone: false,
      });
      carsRead += rows.length;
      const vins = rows.map((row) => row.listing.vin).filter((vin) => !!vin);
      // The SAME batch read the page makes, so the facts counted here are the
      // ones it draws; a shell that cannot answer leaves the row's own record.
      const batch =
        vins.length > 0
          ? await ipc<Array<WordFacts | null>>(request, 'car_enrich_get_many', { vins })
          : [];
      const carries = rows.some((row, index) => {
        const facts = batch[index] ?? row.enrich ?? null;
        return (
          (facts?.attributes ?? []).some((item) => offerable(item.value)) ||
          (facts?.checks ?? []).some((item) => offerable(item.feature)) ||
          (row.vision?.equipmentSeen ?? []).some((line) => offerable(line)) ||
          (row.specs?.facts ?? []).some((fact) => {
            const split = fact.indexOf(':');
            return split > 0 && offerable(fact.slice(split + 1));
          })
        );
      });
      if (carries) {
        picked = watch;
        break;
      }
    }
    test.skip(
      picked === null,
      `none of this box's ${held.length} watch(es) holds a car with an attributed fact ` +
        `(${carsRead} car(s) read), so there is no vocabulary for this table to offer`,
    );
    await page.goto('/cars', { waitUntil: 'domcontentloaded' });
    await page
      .locator('li.car-watch', { hasText: picked!.label })
      .first()
      .locator('.car-watch__open')
      .click();
    await page.locator('.watch-table tbody tr').first().waitFor({ timeout: 60_000 });
    const table = page.locator('.watch-table tbody tr');
    const all = await table.count();

    // The box OFFERS the vocabulary the loaded cars carry, because nobody can
    // guess that the evidence pass wrote “Tow package” rather than “trailer
    // hitch”. A word from that list is a real answer this list can give.
    const words = await page
      .locator('#car-attribute-words option')
      .evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value));
    expect(
      words.length,
      `the watch “${picked!.label}” offers no word though the shell says its cars carry facts`,
    ).toBeGreaterThan(0);

    await page.locator('.watch-search input').fill(words[0]);
    await expect(page.locator('.watch-facts__count')).toContainText('match');
    const sentence = await page.locator('.watch-facts__count').innerText();
    const said = Number(/(\d+) of (\d+)/.exec(sentence)?.[1] ?? '-1');
    const total = Number(/(\d+) of (\d+)/.exec(sentence)?.[2] ?? '-1');
    // The sentence and the table are the same claim, and it still counts every
    // car it could not hide in the denominator.
    expect(total).toBe(all);
    expect(await table.count()).toBe(said);

    // The row EXPLAINS itself: one press opens the record lines that answered
    // the question, word by word. An AND search with no answer on screen is a
    // table that keeps a car for a reason nobody can see.
    await page.locator('.watch-search input').fill(words[0]);
    await page.locator('.watch-table tbody tr').first()
      .getByRole('button', { name: 'Specs & notes' }).click();
    const why = page.locator('.watch-why');
    await expect(why).toBeVisible();
    const firstWord = words[0].split(/\s+/)[0];
    await expect(why).toContainText(firstWord);
    // Every word of the question is named, and each names where it came from.
    await expect(why.locator('.watch-why__words li').first()).toContainText(':');

    // Clearing shows the whole list again.
    await page.locator('.watch-search input').fill('');
    // The detail row of an opened panel is a `tr` too, so the count that has to
    // match the shell list is the CARS in the table.
    await expect(page.locator(".watch-table tbody tr:not(.watch-table__detail)")).toHaveCount(all);
  });

  /** A kiosk has no keyboard, so a question asked out loud arrives as a link:
   *  the page opens ON a watch table, narrowed to the words. Every word is
   *  matched against records already on this machine, so this spends no lookup
   *  and no model turn — and a car's own VIN is the one word every row is
   *  guaranteed to carry, which makes it the exact answer to a known question. */
  test('opens the watch table on the words a link or a remote asked for', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list', {});
    test.skip(watches.length === 0, 'this box holds no car watch, so there is no table to open');
    let target: { id: number; vin: string } | null = null;
    for (const watch of watches.slice(0, 4)) {
      const rows = await ipc<Row[]>(request, 'car_watch_listings', {
        id: watch.id,
        includeGone: false,
      });
      if (rows.length) {
        target = { id: watch.id, vin: rows[0].listing.vin };
        break;
      }
    }
    // A watch whose cars have all left the market has nothing to narrow to.
    test.skip(target === null, 'no watch on this box holds a car that is still on the market');

    await page.goto(`/cars?q=${encodeURIComponent(target!.vin)}`, {
      waitUntil: 'domcontentloaded',
    });
    // The box holds the words, the TABLE opened by itself, and the VIN narrows
    // it to the one car that carries it.
    await expect(page.locator('.watch-search input')).toHaveValue(target!.vin, {
      timeout: 60_000,
    });
    await expect(
      page.locator('.watch-table tbody tr:not(.watch-table__detail)'),
    ).toHaveCount(1, { timeout: 60_000 });
    await expect(page.locator('.watch-facts__count')).toContainText('1 of');
  });

  test('filters by the options a car carries, and keeps a star across a reload', async ({
    page,
    request,
  }) => {
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list');
    if (watches.length === 0) {
      test.skip(
        true,
        `car_watch_list answered ${watches.length} watch(es), so there is no table to filter`,
      );
    }
    const watch = watches[0];
    type Row = { listing: { vin: string }; favorite?: boolean };
    const rows = await ipc<Row[]>(request, 'car_watch_listings', { id: watch.id, includeGone: false });
    const starredBefore = rows.filter((row) => row.favorite).map((row) => row.listing.vin);

    await page.goto('/cars');
    await page
      .locator('li.car-watch', { hasText: watch.label })
      .first()
      .locator('.car-watch__open')
      .click();
    const table = page.locator('.watch-table tbody tr');
    // Bracket the shell read: it happened BEFORE the page loaded, and a watch
    // pass that marked a car gone in between legitimately draws one row fewer
    // (bench 2026-11-19: the shell answered 5, the table drew 4, and the shell
    // answered 5 again afterwards — the pass had relisted the car). The page is
    // compared with a read taken AFTER it settled, and `drawn` is what the rest
    // of this test measures against.
    const liveCount = async () =>
      (
        await ipc<Row[]>(request, 'car_watch_listings', {
          id: watch.id,
          includeGone: false,
        })
      ).length;
    await expect
      .poll(
        async () => {
          const shown = await table.count();
          return shown === rows.length || shown === (await liveCount());
        },
        { message: 'the table draws the cars the shell lists' },
      )
      .toBe(true);
    const drawn = await table.count();

    // The panel's own count is the claim the filter has to honour: one option
    // checked leaves exactly the cars that carry it.
    await page.locator('.watch-options > summary').click();
    const options = page.locator('.watch-options__row');
    if ((await options.count()) === 0) {
      test.skip(
        true,
        `“${watch.label}” (${rows.length} car(s)) carries no option anything can be filtered by`,
      );
    }
    // The busiest option that does NOT cover the whole list: one every car
    // carries would "filter" to the same rows and prove nothing. On a watch
    // where every option is universal the spec says so instead of passing on a
    // no-op.
    const counts = await options.evaluateAll((els) =>
      els.map((el) => Number(el.querySelector('.watch-options__count')?.textContent?.trim())),
    );
    const pick = counts.findIndex((count) => count > 0 && count < drawn);
    if (pick < 0) {
      test.skip(
        true,
        `${counts.length} option(s) here, every one carried by all ${rows.length} car(s), so nothing can be narrowed`,
      );
    }
    const claimed = counts[pick];
    // What the panel prices for the chosen option ON THIS LOAD. `claimed` is a
    // snapshot from before the press, and a watch pass can store a car while
    // the test runs, so comparing a later table against it failed on real
    // drift (bench 2026-11-26: the panel priced 130 when the list held 130, and
    // the table drew 131 after a car arrived). The panel and the table draw the
    // SAME loaded rows, so they can never disagree — that is the claim.
    const pricedRows = async (): Promise<number> =>
      page.locator('.watch-options__row').evaluateAll((els) => {
        const checked = els.find(
          (el) => (el.querySelector('input') as HTMLInputElement | null)?.checked,
        );
        return Number(checked?.querySelector('.watch-options__count')?.textContent?.trim());
      });
    const drawsItsPrice = async (message: string): Promise<void> => {
      await expect
        .poll(
          async () => (await table.count()) === (await pricedRows()),
          { timeout: 10_000, message },
        )
        .toBe(true);
    };
    await options.nth(pick).locator('input').check();
    await expect(page.locator('.watch-options__chosen')).toContainText('1 chosen');
    // The panel priced the option when it LOADED. A car that left the market
    // between that read and this press is legitimately gone from the table (a
    // gone car is removed, not drawn), so the difference has to be exactly the
    // cars the shell no longer holds — never a filter keeping something it
    // priced. One run in three drifted by a single row this way (2026-11-15: the
    // panel said 93, the table drew 92, and a watch pass had marked a car gone
    // inside the test).
    await expect
      .poll(
        async () => {
          const drawn = await table.count();
          const live = await ipc<Row[]>(request, 'car_watch_listings', {
            id: watch.id,
            includeGone: false,
          });
          return claimed - drawn === rows.length - live.length;
        },
        { timeout: 10_000, message: 'the filter drew the cars the panel priced' },
      )
      .toBe(true);

    // One press back to the whole list, which is what the empty sentence offers
    // too — the filter never becomes a state with no exit.
    await page.getByRole('button', { name: 'Clear the options' }).click();
    // Clearing is proved by the CONTROL and by nothing disappearing, never by a
    // count: a fresh shell read is another instant, and this page keeps the cars
    // its own load found (bench 2026-11-19: the table held 4 while the shell
    // answered 5, one car having relisted after the load). Clear can only ADD
    // rows, so a table narrower than the option's own price is the failure.
    // No option chosen draws the HINT in its place, so the chosen chip is GONE
    // rather than empty — `not.toContainText` waits for an element the clear
    // deliberately removed.
    await expect(page.locator('.watch-options__chosen')).toHaveCount(0);
    await expect.poll(async () => (await table.count()) >= claimed).toBe(true);

    // The TABLE's stars, not the shortlist's: both draw a star button, and a
    // page-wide count would answer with the panel's rows as well.
    const tableStars = page.locator('.watch-table tbody .watch-table__star--on');
    const before = await tableStars.count();
    try {
      // A car that is NOT already starred: a leftover star on the first row
      // would make the press an un-star and the count go the wrong way.
      await page
        .locator('.watch-table tbody .watch-table__star:not(.watch-table__star--on)')
        .first()
        .click();
      await expect(tableStars).toHaveCount(before + 1);
      // The star is the CAR's, so the shortlist above the watches names it and
      // the watch that found it — not just the row inside that watch.
      const shortlist = page.locator('.car-starred__row');
      await expect(shortlist).toHaveCount(before + 1);
      await expect(shortlist.first()).toContainText(watch.label);

      // A star is a COLUMN, so one press puts the shortlist at the top of the
      // table — the question a header press asks.
      await page.locator('.watch-table__sort--star').click();
      await expect(
        page.locator('.watch-table tbody tr').first().locator('.watch-table__star--on'),
      ).toHaveCount(1);

      // The FILTER outlives a reload too: it is stored per profile beside the
      // fact sort, and a table that comes back narrowed has to say why.
      await options.nth(pick).locator('input').check();
      await drawsItsPrice('the table drew the rows the panel priced');
      await page.reload();
      await page
        .locator('li.car-watch', { hasText: watch.label })
        .first()
        .locator('.car-watch__open')
        .click();
      await expect(page.locator('.watch-options__chosen')).toContainText('1 chosen');
      await drawsItsPrice('the filter survived a reload at the price the panel quotes');
      await expect(page.locator('.car-starred__row')).toHaveCount(before + 1);

      // Clearing the options puts the whole list back, star and all. The panel
      // is a <details>, so its Clear button has to be OPENED before it can be
      // pressed: a collapsed one is invisible and the press would wait forever.
      await page.locator('.watch-options > summary').click();
      await page.getByRole('button', { name: 'Clear the options' }).click();
      // The CONTROL is the proof, for the reason the first Clear's comment
      // gives: the page's rows are its own load's, and the shell has moved on.
      await expect(page.locator('.watch-options__chosen')).toHaveCount(0);
      await expect.poll(async () => (await table.count()) >= claimed).toBe(true);
      await expect(tableStars).toHaveCount(before + 1);
    } finally {
      const after = await ipc<Row[]>(request, 'car_watch_listings', { id: watch.id, includeGone: false });
      for (const row of after) {
        const had = starredBefore.includes(row.listing.vin);
        if (!!row.favorite === had) continue;
        const res = await request.post('/__lan/ipc/car_favorite_set', {
          data: { vin: row.listing.vin, on: had },
        });
        expect(res.ok(), 'the star this spec pressed could not be put back').toBe(true);
      }
    }
  });

  /** A listing the market no longer has must LEAVE the table, and one that comes
   *  back must return.
   *
   *  A gone car has to come from somewhere, and a real watch pass would spend
   *  Auto.dev lookups this suite must never touch, so this drives the box's own
   *  store (the same rows a pass would mark) and then reads the PAGE: what has to
   *  agree is the shell’s live read and the table, both ways round. The mark is
   *  cleared in `finally`, so the box ends as it started.
   */
  test('drops a listing the market no longer has, and takes it back when it relists', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const opened = await loadDb(request).catch(() => null);
    test.skip(
      !opened?.ok(),
      'this shell cannot open its own database over the IPC bridge, so the row cannot be marked',
    );

    type Row = { listing: { vin: string; title: string }; goneMs?: number | null };
    const watches = await ipc<Array<{ id: number; label: string }>>(request, 'car_watch_list');
    // The watch with the most LIVE cars: the table has to be able to lose one and
    // still be a table.
    let picked: { id: number; label: string } | undefined;
    let live: Row[] = [];
    for (const watch of watches) {
      const rows = await ipc<Row[]>(request, 'car_watch_listings', { id: watch.id, includeGone: false });
      if (rows.length > live.length) {
        picked = watch;
        live = rows;
      }
    }
    // A box that has never run a watch has no cars to lose, and a real pass
    // would spend Auto.dev lookups this suite must never touch — so this SEEDS
    // the two rows it needs (a PAUSED watch and its cars) through the shell's
    // own store and deletes them in `finally`. Nothing asserted changes: the
    // rows are the ones a pass writes, so the live read and the page are still
    // what is measured.
    let seededWatchId = 0;
    if (!picked || live.length < 2) {
      const at = Date.now();
      const label = `Bench watch ${at}`;
      seededWatchId = await sqlInsert(
        request,
        'INSERT INTO car_watches (profile_id, label, query, enabled, last_run_ms, created_ms) VALUES (1, ?, ?, 0, 0, ?)',
        [label, '{}', at],
      );
      test.skip(seededWatchId <= 0, 'the shell could not seed a watch row for this test');
      const cars = [
        { vin: '1BENCHVIN00000001', title: '2020 Bench One', price: 19_500 },
        { vin: '1BENCHVIN00000002', title: '2020 Bench Two', price: 21_000 },
      ];
      for (const car of cars) {
        const payload = JSON.stringify({ ...car, miles: 40_000, year: 2020 });
        expect(
          await sqlRun(
            request,
            'INSERT INTO car_watch_listings (watch_id, vin, title, price, miles, year, payload, first_seen_ms, last_seen_ms, found_page) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
            [seededWatchId, car.vin, car.title, car.price, 40_000, 2020, payload, at, at],
          ),
          'the seeded listing row was not written',
        ).toBe(1);
      }
      picked = { id: seededWatchId, label };
      live = await ipc<Row[]>(request, 'car_watch_listings', { id: seededWatchId, includeGone: false });
      expect(live.length, 'the seeded watch did not answer with its two cars').toBe(2);
    }
    const watch = picked;
    const gone = live[live.length - 1];
    const vin = gone.listing.vin;
    const mark = (value: number | null): Promise<number> =>
      sqlRun(
        request,
        'UPDATE car_watch_listings SET gone_ms = ? WHERE watch_id = ? AND vin = ?',
        [value, watch.id, vin],
      );
    const liveNow = (): Promise<Row[]> =>
      ipc<Row[]>(request, 'car_watch_listings', { id: watch.id, includeGone: false });
    const openTable = async (): Promise<void> => {
      await page.goto('/cars', { waitUntil: 'domcontentloaded' });
      await page.locator('li.car-watch', { hasText: watch.label }).first()
        .locator('.car-watch__open').click();
      await page.locator('.watch-table tbody tr').first().waitFor({ timeout: 60_000 });
    };

    try {
      // The mark a pass makes when the car is no longer in the price-sorted
      // pages it read. One row, not the whole watch.
      expect(await mark(1794999999999)).toBe(1);

      // The SHELL: a gone car is not in the live read...
      const after = await liveNow();
      expect(after.map((row) => row.listing.vin)).not.toContain(gone.listing.vin);
      expect(after.length).toBe(live.length - 1);
      // ...and it is still RECORDED, which is how a relist is recognised as the
      // same car rather than a new one.
      const all = await ipc<Row[]>(request, 'car_watch_listings', { id: watch.id, includeGone: true });
      expect(all.find((row) => row.listing.vin === gone.listing.vin)?.goneMs).toBeTruthy();

      // The PAGE: the row is REMOVED, not drawn greyed out.
      await openTable();
      const table = page.locator('.watch-table tbody tr');
      await expect(table).toHaveCount(live.length - 1);
      // Nothing anywhere in the table says a car is gone, because nothing gone
      // is drawn at all.
      await expect(page.locator('.watch-table')).not.toContainText('no longer on the market');

      // Back on the market: the row returns, with its own place in the list.
      expect(await mark(null)).toBe(1);
      await openTable();
      await expect(table).toHaveCount(live.length);
      await expect(page.locator('.watch-table')).not.toContainText('no longer on the market');
      const back = await liveNow();
      expect(back.map((row) => row.listing.vin)).toContain(gone.listing.vin);
    } finally {
      // The mark is this spec’s, not the box’s: a car left hidden would be a
      // watch quietly missing one of its own listings.
      await mark(null);
      if (seededWatchId > 0) {
        await sqlRun(request, 'DELETE FROM car_watch_listings WHERE watch_id = ?', [seededWatchId]);
        await sqlRun(request, 'DELETE FROM car_watches WHERE id = ?', [seededWatchId]);
      }
    }
  });
  test('the More menu opens it, because the bar keeps its eight tabs', async ({ page }) => {
    await page.goto('/');
    // Let the page SETTLE before pressing: the app restores a kiosk's last
    // route a frame after load and every NavigationEnd closes this menu, so the
    // panel kept vanishing between "visible" and "clicked" (bench 2026-11-15,
    // three runs). Home's own h1 is the settle signal the dashboard specs use.
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
    const more = page.getByRole('button', { name: 'More', exact: true });
    const item = page.getByRole('menuitem', { name: /Car shopper/ });
    // Press, then WAIT — never probe: `click()` returns before Angular has
    // rendered the panel, so an immediate `isVisible()` reads "absent" while the
    // menu is one frame away, and the re-open it triggers is then blocked by the
    // backdrop of the menu it just opened (bench 2026-11-15: the press sat on
    // that backdrop for the whole test timeout, twice, on a loaded box). The
    // retry is `toPass`, and its re-open is FORCED so a lingering backdrop can
    // never intercept it — a real kiosk presses this with a remote, where
    // nothing is focused-but-blocked.
    await expect(async () => {
      if (!(await item.isVisible())) {
        await more.click({ force: true });
      }
      await expect(item).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });

    await item.click();
    await expect(page).toHaveURL(/\/cars$/);
    await expect(page.getByRole('heading', { name: 'Car shopper' })).toBeVisible();
  });
});
