import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroceryComponent } from './grocery.component';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import type {
  GroceryDealItem,
  GroceryDealStatus,
  GroceryDealWatch,
  GroceryProductDetail,
  GroceryPurchaseList,
  KrogerCartStatus,
  KrogerProductSearch,
  KrogerStatus,
  KrogerStore,
  KrogerStores,
} from '../../models/kroger.model';

const NOT_CONFIGURED: KrogerStatus = {
  configured: false,
  hasId: false,
  hasSecret: false,
  fromEnv: false,
  note: 'Kroger needs a client id and secret from an app on developer.kroger.com.',
};

const CONFIGURED: KrogerStatus = {
  configured: true,
  hasId: true,
  hasSecret: true,
  fromEnv: false,
  note: null,
};

const STORES: KrogerStores = {
  stores: [
    {
      locationId: '01400943',
      name: "Fry's Food Stores",
      chain: 'FRYS',
      address: '1200 W Main St',
      city: 'Phoenix',
      state: 'AZ',
      zip: '85012',
      phone: null,
      latitude: 33.494,
      longitude: -112.071,
    },
    {
      locationId: '01400944',
      name: 'Fry’s Marketplace',
      chain: 'FRYS',
      address: '900 E Bell Rd',
      city: 'Phoenix',
      state: 'AZ',
      zip: '85022',
      phone: null,
      latitude: null,
      longitude: null,
    },
  ],
  query: 'ZIP 85345',
  note: null,
};

const SHELF: KrogerProductSearch = {
  products: [
    {
      upc: '0001111041700',
      description: 'Fat Free Milk',
      brand: 'Kroger',
      size: '1 gal',
      categories: ['Dairy'],
      regular: 4.29,
      promo: 3.49,
      stockLevel: 'HIGH',
      aisle: 'Aisle 12 · Bay 3',
      image: 'https://www.kroger.com/product/images/medium/front/0001111041700',
    },
    {
      upc: '0001111041701',
      description: 'Whole Milk',
      brand: 'Simple Truth',
      size: '1/2 gal',
      categories: ['Dairy'],
      regular: 2.59,
      promo: null,
      stockLevel: null,
      aisle: null,
      image: null,
    },
  ],
  term: 'milk',
  store: '01400943',
  dealsOnly: false,
  total: 37,
  note: null,
};

const DEALS_EMPTY: KrogerProductSearch = {
  products: [],
  term: 'milk',
  store: '01400943',
  dealsOnly: true,
  total: 0,
  // The shell's own sentence, verbatim in shape: the filter is local and the
  // page must not paraphrase it into "this store has no offers".
  note: "Nothing on offer for that term at this store. The promotion filter is LOCAL: Kroger's product endpoint has no promotion parameter, so a deal here is the promo price an item itself carries.",
};

const SIGNED_OUT: KrogerCartStatus = {
  configured: true,
  signedIn: false,
  expired: false,
  scopes: ['cart.basic:write'],
  redirectUri: 'http://localhost:8783/kroger/callback',
  signedInMs: null,
  note: null,
};

const SIGNED_IN: KrogerCartStatus = {
  ...SIGNED_OUT,
  signedIn: true,
  signedInMs: 1_760_000_000_000,
};

const HISTORY: GroceryPurchaseList = {
  rows: [],
  // Newest first, the order the shell answers in: the milk was bought three
  // times, the half-gallon twice and once with no price on the row.
  frequent: [
    {
      upc: '0001111041700',
      description: 'Fat Free Milk',
      brand: 'Kroger',
      size: '1 gal',
      times: 3,
      quantity: 4,
      lastPaid: 3.49,
      lastMs: 1_760_000_000_000,
      store: '01400943',
      storeName: "Fry's Food Stores",
      // Oldest first, as the shell answers: it has been dearer before.
      points: [
        { atMs: 1_758_000_000_000, price: 4.29 },
        { atMs: 1_759_000_000_000, price: 3.99 },
        { atMs: 1_760_000_000_000, price: 3.49 },
      ],
      lowest: 3.49,
      highest: 4.29,
    },
    {
      upc: '0001111041701',
      description: 'Whole Milk',
      brand: 'Simple Truth',
      size: '1/2 gal',
      times: 2,
      quantity: 2,
      lastPaid: null,
      lastMs: 1_759_000_000_000,
      store: '01400943',
      storeName: null,
      // No row carried a price, so there is no trend — not a flat line at zero.
      points: [],
      lowest: null,
      highest: null,
    },
  ],
  total: 5,
  // Nothing here is filed under a code: the parser knew what a receipt prints
  // when these rows were imported.
  unnamed: 0,
  // Every row names the store it was bought at, so a shelf check can price it.
  unassigned: 0,
};

const WATCH: GroceryDealWatch = {
  items: [
    {
      upc: '0001111041700',
      description: 'Fat Free Milk',
      brand: 'Kroger',
      size: '1 gal',
      timesBought: 3,
      lastPaid: 3.49,
      lastMs: 1_760_000_000_000,
      store: '01400943',
      storeName: "Fry's Food Stores",
      image: 'https://www.kroger.com/product/images/medium/front/0001111041700',
      current: 2.99,
      regular: 4.29,
      promo: 2.99,
      onDeal: true,
      saved: 0.5,
      note: null,
    },
    {
      upc: '0001111041701',
      description: 'Whole Milk',
      brand: 'Simple Truth',
      size: '1/2 gal',
      timesBought: 2,
      lastPaid: null,
      lastMs: 1_759_000_000_000,
      store: '01400943',
      storeName: "Fry's Food Stores",
      image: null,
      current: 2.59,
      regular: 2.59,
      promo: null,
      onDeal: false,
      saved: null,
      note: null,
    },
  ],
  checked: 2,
  onDeal: 1,
  store: '01400943',
  note: null,
  atMs: 1_760_000_100_000,
};

/** The background pass: on, last run three hours ago, two products watched. */
/** One product's OWN page, as the detail endpoint answers it. */
const DETAIL: GroceryProductDetail = {
  upc: '0001111041700',
  description: 'Kroger 2% Reduced Fat Milk',
  brand: 'Kroger',
  size: '1 gal',
  categories: ['Dairy'],
  image: 'https://www.kroger.com/product/images/large/front/0001111041700',
  images: ['https://www.kroger.com/product/images/large/front/0001111041700'],
  regular: 1.99,
  promo: 1.59,
  regularPerUnit: 1.99,
  promoPerUnit: 1.59,
  aisle: 'Aisle 35 · Bay 13',
  stockLevel: 'HIGH',
  soldBy: 'unit',
  temperature: 'Refrigerated',
  countryOrigin: 'United States',
  snapEligible: true,
  rating: 4.5,
  reviewCount: 12,
  declarations: ['Live Naturally', 'Kosher'],
  allergens: ['Free from Tree Nuts and Their Derivatives'],
  allergensDescription: null,
  warnings: 'KEEP REFRIGERATED',
  ingredients: 'Milk, skim milk, vitamin A palmitate, and vitamin D3.',
  servingSize: '8 fl oz (240mL)',
  servingsPerPackage: '8.0 Exact',
  nutrients: [
    { name: 'Calcium', amount: '290 mg', dailyPercent: 25 },
    { name: 'Protein', amount: '8 g', dailyPercent: null },
  ],
  pageUrl: 'https://www.kroger.com/p/kroger-2-reduced-fat-milk/0001111041700',
};

const WATCH_STATUS: GroceryDealStatus = {
  enabled: true,
  chosen: null,
  envOff: false,
  hours: 6,
  lastPassMs: Date.now() - 3 * 3_600_000,
  nextDueMs: Date.now() + 3 * 3_600_000,
  watched: 2,
  announced: 1,
};

function bridgeStub(overrides: Record<string, unknown> = {}) {
  return {
    krogerStatus: vi.fn(async () => NOT_CONFIGURED),
    onKioskScreen: vi.fn(() => false),
    krogerCredentialsSet: vi.fn(async () => CONFIGURED),
    krogerLocations: vi.fn(async () => STORES),
    krogerProducts: vi.fn(async () => SHELF),
    krogerCartStatus: vi.fn(async () => SIGNED_OUT),
    krogerCartBegin: vi.fn(async () => ({
      authorizeUrl: 'https://api.kroger.com/v1/connect/oauth2/authorize?response_type=code',
      redirectUri: SIGNED_OUT.redirectUri,
    })),
    krogerCartAdd: vi.fn(async () => ({
      count: 2,
      store: '01400943',
      sentence: 'Added 1 item to the cart.',
    })),
    krogerCartSignOut: vi.fn(async () => true),
    groceryPurchases: vi.fn(async () => HISTORY),
    groceryPurchaseImport: vi.fn(async () => ({ imported: 0, skipped: [] as string[] })),
    groceryDealWatch: vi.fn(async () => WATCH),
    groceryStoreAdopt: vi.fn(async () => ({
      stamped: 0,
      total: 0,
      locationId: '',
      storeName: null as string | null,
    })),
    krogerProductDetail: vi.fn(async () => DETAIL),
    groceryDealStatus: vi.fn(async () => WATCH_STATUS),
    groceryReceiptImport: vi.fn(async () => ({
      imported: 3,
      skipped: ['line 9: 0001111049 is a code with no product name beside it'],
      storeName: "Fry's Food Stores",
      atMs: 1_760_000_000_000,
      total: 10.78,
      readBy: 'pdf',
      note: null as string | null,
    })),
    groceryDealsSet: vi.fn(async () => ({ ...WATCH_STATUS, enabled: false, chosen: false })),
    groceryRepairNames: vi.fn(async () => ({ checked: 0, renamed: 0, note: null as string | null })),
    groceryPurchaseExport: vi.fn(async () => ({
      path: '/home/user/.local/share/com.leggett.thedorey/grocery-history-2026-11-16.json',
      rows: 12,
      bytes: 4321,
    })),
    openExternal: vi.fn(async () => true),
    lastKrogerError: null as string | null,
    ...overrides,
  };
}

type Stub = ReturnType<typeof bridgeStub>;

async function mounted(bridge: Stub, available = true) {
  TestBed.configureTestingModule({
    imports: [GroceryComponent],
    providers: [
      { provide: NativeBridgeService, useValue: bridge },
      { provide: NativeMediaService, useValue: { available } },
    ],
  });
  const fixture = TestBed.createComponent(GroceryComponent);
  fixture.detectChanges();
  // The boot is TWO awaited shell reads (the client pair and the account), and
  // a single `whenStable` can resolve between them — so flush until the page
  // has stopped changing rather than assuming one tick is enough.
  for (let pass = 0; pass < 4; pass += 1) {
    await fixture.whenStable();
    fixture.detectChanges();
  }
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

function type(el: HTMLElement, selector: string, value: string): void {
  const input = el.querySelector(selector) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

function press(el: HTMLElement, selector: string): void {
  (el.querySelector(selector) as HTMLButtonElement).click();
}

describe('GroceryComponent', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  /**
   * A deal row is a PRICE; the product's own page is what the thing IS. One
   * press spends one request for one product, and the panel draws the picture,
   * the aisle, the store's own rating and the nutrition panel it answered with
   * — none of which the deal list carries.
   */
  it('reads one product page for a deal row, and closes it on a second press', async () => {
    const bridge = bridgeStub();
    const { fixture } = await mounted(bridge);
    const component = fixture.componentInstance;
    const item: GroceryDealItem = WATCH.items[0];

    await component.showDetail(item);
    fixture.detectChanges();

    expect(bridge.krogerProductDetail).toHaveBeenCalledWith(item.upc, item.store);
    expect(component.productDetail()?.description).toBe('Kroger 2% Reduced Fat Milk');
    expect(component.ratingLine(DETAIL)).toBe('4.5 · 12 reviews');
    const line = component.detailLine(DETAIL);
    expect(line).toContain('Aisle 35 · Bay 13');
    expect(line).toContain('SNAP');
    expect(component.productDetail()?.nutrients[0].name).toBe('Calcium');

    // The same row again is a CLOSE, not a second request.
    await component.showDetail(item);
    expect(component.productDetail()).toBeNull();
    expect(component.detailUpc()).toBeNull();
    expect(bridge.krogerProductDetail).toHaveBeenCalledTimes(1);
  });

  /**
   * The gallery is several ANGLES of one product, so a press swaps the picture
   * and the facts beside it stay. A different row starts on ITS front shot,
   * because the angle last looked at is a picture of something else.
   */
  it('shows every picture the store kept, and starts a new product on its front one', async () => {
    const back = 'https://www.kroger.com/product/images/large/back/0001111041700';
    const detail: GroceryProductDetail = { ...DETAIL, images: [DETAIL.image!, back] };
    const bridge = bridgeStub({ krogerProductDetail: vi.fn(async () => detail) });
    const { fixture } = await mounted(bridge);
    const component = fixture.componentInstance;

    await component.showDetail(WATCH.items[0]);
    expect(component.mainShot(detail)).toBe(DETAIL.image);

    component.pickShot(back);
    expect(component.mainShot(detail)).toBe(back);

    await component.showDetail(WATCH.items[1]);
    expect(component.detailShot()).toBeNull();
  });

  /**
   * A check is a SNAPSHOT of the shelf and a promotional price expires, so one
   * row can be asked again — and the row is PATCHED, because what it is (how
   * often it was bought, what was paid, which store sold it) did not change.
   */
  it('re-prices one deal row from its product page, and says what moved', async () => {
    const cheaper: GroceryProductDetail = { ...DETAIL, regular: 1.99, promo: 1.19 };
    const bridge = bridgeStub({ krogerProductDetail: vi.fn(async () => cheaper) });
    const { fixture } = await mounted(bridge);
    const component = fixture.componentInstance;
    await component.checkDeals();
    const item = WATCH.items[0];

    await component.recheckPrice(item);

    expect(bridge.krogerProductDetail).toHaveBeenCalledWith(item.upc, item.store);
    const row = component.deals()?.items[0];
    // The PROMO is what the shelf charges, not the regular beside it.
    expect(row?.current).toBe(1.19);
    expect(row?.onDeal).toBe(true);
    expect(row?.saved).toBeCloseTo(2.3, 2);
    expect(component.deals()?.onDeal).toBe(1);
    expect(component.priceNote()).toContain('now $1.19');
    expect(component.priceNote()).toContain('the check said $2.99');
  });

  it('keeps the number the check found when the shelf answers without a price', async () => {
    const priceless: GroceryProductDetail = { ...DETAIL, regular: null, promo: null };
    const bridge = bridgeStub({ krogerProductDetail: vi.fn(async () => priceless) });
    const { fixture } = await mounted(bridge);
    const component = fixture.componentInstance;
    await component.checkDeals();

    await component.recheckPrice(WATCH.items[0]);

    expect(component.deals()?.items[0].current).toBe(2.99);
    expect(component.priceNote()).toContain('without a price');
  });

  /**
   * The repair note counts ONE press (twenty codes). Without a standing number a
   * library the parser once mis-filed looks finished the moment that note is
   * gone — and a deal check can never price a row filed under a code.
   */
  it('says how much of the history still reads as a code, not a product', async () => {
    const list: GroceryPurchaseList = { ...HISTORY, unnamed: 24, total: 200 };
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      groceryPurchases: vi.fn(async () => list),
    });
    const { el } = await mounted(bridge);

    const note = el.querySelector('#grocery-unnamed');
    expect(note?.textContent).toContain('24 of 200 purchase(s)');
    expect(note?.textContent).toContain('cannot price one');
  });

  it('draws no code note when every row names its product', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { el } = await mounted(bridge);
    expect(el.querySelector('#grocery-unnamed')).toBeNull();
  });

  it('asks for the app credentials before it offers a shelf', async () => {
    const { el } = await mounted(bridgeStub());
    expect(el.querySelector('#grocery-setup')).not.toBeNull();
    expect(el.querySelector('#grocery-term')).toBeNull();
    // The shell's own reason is on screen, not a generic "sign in".
    expect(el.querySelector('#grocery-setup')?.textContent).toContain('developer.kroger.com');
  });

  it('stores the pair and opens the shelf', async () => {
    const bridge = bridgeStub();
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-client-id', 'kroger-app-1');
    type(el, '#grocery-secret', 'shhh-secret');
    press(el, '#grocery-save');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(bridge.krogerCredentialsSet).toHaveBeenCalledWith('kroger-app-1', 'shhh-secret');
    expect(el.querySelector('#grocery-setup')).toBeNull();
    expect(el.querySelector('#grocery-term')).not.toBeNull();
  });

  it('finds the stores a ZIP names and searches the one chosen', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-zip', '85345');
    press(el, '#grocery-find');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(bridge.krogerLocations).toHaveBeenCalledWith('85345');
    const storeButtons = el.querySelectorAll('.grocery__store');
    expect(storeButtons.length).toBe(2);

    (storeButtons[0] as HTMLButtonElement).click();
    await fixture.whenStable();

    type(el, '#grocery-term', 'milk');
    press(el, '#grocery-search');
    await fixture.whenStable();
    fixture.detectChanges();

    // The store is what makes a price possible, so it is always sent.
    expect(bridge.krogerProducts).toHaveBeenCalledWith('milk', '01400943', false);
    const rows = el.querySelectorAll('.grocery__item');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('$3.49');
    expect(rows[0].textContent).toContain('Aisle 12');
  });

  /**
   * A grocery row is a product before it is a name: the store sends the picture
   * with the price, so the shelf draws it. A row the shell sent without one
   * draws no `<img>` at all rather than borrowing its neighbour's face.
   */
  it("draws each product's own picture on the shelf, and none where it has none", async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-zip', '85345');
    press(el, '#grocery-find');
    await fixture.whenStable();
    (el.querySelectorAll('.grocery__store')[0] as HTMLButtonElement).click();
    await fixture.whenStable();
    type(el, '#grocery-term', 'milk');
    press(el, '#grocery-search');
    await fixture.whenStable();
    fixture.detectChanges();

    const rows = el.querySelectorAll('.grocery__item');
    expect(rows.length).toBe(2);
    const thumb = rows[0].querySelector('.grocery__thumb');
    expect(thumb).not.toBeNull();
    expect(thumb?.getAttribute('alt')).toBe('Fat Free Milk');
    expect(rows[1].querySelector('.grocery__thumb')).toBeNull();
  });

  it('puts the shelf search where a person looks, above the cart and the history', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { el } = await mounted(bridge);

    const term = el.querySelector('#grocery-term');
    expect(term).not.toBeNull();
    // "Grocery items do not appear" was a page that put the shelf's own search
    // BELOW the cart card, the purchase history and the receipt importer — the
    // primary action of the page was its last one.
    const follows = (later: Element | null) =>
      term!.compareDocumentPosition(later!) & Node.DOCUMENT_POSITION_FOLLOWING;
    expect(follows(el.querySelector('#grocery-cart'))).toBeTruthy();
    expect(follows(el.querySelector('#grocery-history'))).toBeTruthy();
    expect(follows(el.querySelector('#grocery-import'))).toBeTruthy();
  });

  it('sends the deals toggle, and says the filter is local when the shelf empties', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      krogerProducts: vi.fn(async () => DEALS_EMPTY),
    });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-zip', '85345');
    press(el, '#grocery-find');
    await fixture.whenStable();
    (el.querySelectorAll('.grocery__store')[0] as HTMLButtonElement).click();
    await fixture.whenStable();

    type(el, '#grocery-term', 'milk');
    press(el, '#grocery-deals');
    press(el, '#grocery-search');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(bridge.krogerProducts).toHaveBeenCalledWith('milk', '01400943', true);
    // The SHELF's sentence, by id: the cart card carries its own `.grocery__note`,
    // and "the first note on the page" stopped being the shelf's the moment the
    // account card landed.
    expect(el.querySelector('#grocery-shelf-note')?.textContent).toContain('LOCAL');
  });

  it('says the shell\u2019s own sentence when a search is refused', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      krogerProducts: vi.fn(async function (this: Stub) {
        this.lastKrogerError =
          'Kroger refused the access token (401) — check the client id and secret on the Grocery page.';
        return null;
      }),
    });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-zip', '85345');
    press(el, '#grocery-find');
    await fixture.whenStable();
    (el.querySelectorAll('.grocery__store')[0] as HTMLButtonElement).click();
    type(el, '#grocery-term', 'milk');
    press(el, '#grocery-search');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('.grocery__error')?.textContent).toContain('refused the access token');
  });

  it('refuses a search with no store instead of drawing priceless rows', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-term', 'milk');
    press(el, '#grocery-search');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(bridge.krogerProducts).not.toHaveBeenCalled();
    expect(el.querySelector('.grocery__error')?.textContent).toContain('Pick a store');
  });

  it('takes the whole window for a sign-in on the box’s own screen, because Kroger refuses an iframe', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      onKioskScreen: vi.fn(() => true),
    });
    const { fixture, el } = await mounted(bridge);
    const leave = vi
      .spyOn(fixture.componentInstance, 'leaveForConsent')
      .mockImplementation(() => undefined);
    press(el, '#grocery-sign-in');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    // The app's own viewer IS an iframe, and Kroger's sign-in is an MSAL
    // redirect flow that aborts in one (`redirect_in_iframe`): the press drew
    // a viewer frame that loaded Kroger's page and then spun there for ever.
    // A kiosk has one window and no chrome, so the consent page owns it.
    expect(leave).toHaveBeenCalledWith(
      'https://api.kroger.com/v1/connect/oauth2/authorize?response_type=code',
    );
    expect(bridge.openExternal).not.toHaveBeenCalled();
  });

  it('starts a customer sign-in from this page, back to this page', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);
    expect(el.querySelector('#grocery-cart')).not.toBeNull();
    press(el, '#grocery-sign-in');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    // The redirect lands on this box, so the return URL handed back is the
    // page itself — never an address the shell would have to trust.
    const [back] = bridge.krogerCartBegin.mock.calls[0] as unknown as [string];
    expect(back).toContain('/grocery');
    expect(bridge.openExternal).toHaveBeenCalled();
    // And the exact URI the Kroger app's settings must list is on screen.
    expect(el.textContent).toContain('http://localhost:8783/kroger/callback');
  });

  it('adds a shelf row to the cart at the store it was priced at', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      krogerCartStatus: vi.fn(async () => SIGNED_IN),
    });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-zip', '85345');
    press(el, '#grocery-find');
    await fixture.whenStable();
    (el.querySelectorAll('.grocery__store')[0] as HTMLButtonElement).click();
    type(el, '#grocery-term', 'milk');
    press(el, '#grocery-search');
    await fixture.whenStable();
    fixture.detectChanges();

    (el.querySelectorAll('.grocery__add')[0] as HTMLButtonElement).click();
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    // The STORE is part of the write: a cart is filled at one shop. The row's
    // own price rides along, because the add is the only moment it is known —
    // and that row is what a deal watch later compares against.
    expect(bridge.krogerCartAdd).toHaveBeenCalledWith(
      '01400943',
      '0001111041700',
      1,
      'PICKUP',
      'Fat Free Milk',
      null,
      expect.objectContaining({
        description: 'Fat Free Milk',
        price: 3.49,
        regular: 4.29,
        promo: 3.49,
        storeName: "Fry's Food Stores",
      }),
    );
    // The SHELL's sentence about what was added — not a basket total, which no
    // Kroger endpoint can answer.
    expect(el.querySelector('#grocery-cart-note')?.textContent).toContain(
      'Added 1 item to the cart.',
    );
  });

  it('shows what is bought often, and prices it against the shelf', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);

    const rows = el.querySelectorAll('.grocery__frequent-row');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('3×');
    expect(rows[0].textContent).toContain('$3.49');
    // A row with no recorded price says so instead of printing "last ".
    expect(rows[1].textContent).toContain('no price recorded');

    press(el, '#grocery-check-deals');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    // No store chosen on this visit: the SHELL prices at the store its own
    // history names, never a store the page invented.
    expect(bridge.groceryDealWatch).toHaveBeenCalledWith(null);
    expect(el.querySelector('#grocery-deals-note')?.textContent).toContain('1 of 2');
    const deals = el.querySelectorAll('#grocery-deals-list .grocery__item');
    expect(deals.length).toBe(2);
    expect(deals[0].textContent).toContain('$0.50 under what you paid');
    // The picture rides the row it was matched to, and a row the check could
    // not price keeps nothing — a substitute's face beside this name is a
    // different product.
    expect(deals[0].querySelector('.grocery__thumb')).not.toBeNull();
    expect(deals[1].querySelector('.grocery__thumb')).toBeNull();
  });

  it('draws a price trend where two purchases were priced, and none where they were not', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { el } = await mounted(bridge);

    const rows = el.querySelectorAll('.grocery__frequent-row');
    // Three priced purchases, oldest first: three bars and the range.
    expect(rows[0].querySelectorAll('.grocery__spark i').length).toBe(3);
    expect(rows[0].querySelector('.grocery__trend')?.textContent).toContain(
      'paid $3.49–$4.29 over 3 purchases',
    );
    // One purchase carried no price, so there is no shape to draw and no
    // sentence claiming one.
    expect(rows[1].querySelector('.grocery__spark')).toBeNull();
    expect(rows[1].querySelector('.grocery__trend')).toBeNull();
  });

  it('offers to stamp the rows that name no store, and says what the press did', async () => {
    const rows = [
      {
        id: 7,
        upc: '0001111041700',
        description: 'Fat Free Milk',
        brand: 'Kroger',
        size: '1 gal',
        price: 3.49,
        regular: 4.29,
        promo: null,
        // A receipt prints the shop's NAME, so an import files no locationId —
        // and no shelf can price a row like this one.
        locationId: '',
        storeName: null,
        quantity: 1,
        source: 'import',
        atMs: 1_760_000_000_000,
      },
    ];
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      groceryPurchases: vi.fn(async () => ({ ...HISTORY, rows, unassigned: 1 })),
      groceryStoreAdopt: vi.fn(async () => ({
        stamped: 1,
        total: 5,
        locationId: '01400943',
        storeName: "Fry's Food Stores",
      })),
    });
    const { fixture, el } = await mounted(bridge);

    expect(el.querySelector('#grocery-storeless')?.textContent).toContain('1 of 5');
    // The press exists only once a store is named: there is nothing to stamp
    // rows WITH before that.
    expect(el.querySelector('#grocery-adopt-store')).toBeNull();

    type(el, '#grocery-zip', '85345');
    press(el, '#grocery-find');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
    (el.querySelectorAll('.grocery__store')[0] as HTMLButtonElement).click();
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
    press(el, '#grocery-adopt-store');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    expect(bridge.groceryStoreAdopt).toHaveBeenCalledWith('01400943', "Fry's Food Stores");
    expect(el.querySelector('#grocery-store-note')?.textContent).toContain('Stamped 1 of 5');
  });

  it('draws what this box has paid for the product whose page is open', async () => {
    const rows = [
      {
        id: 9,
        upc: '0001111041700',
        description: 'Fat Free Milk',
        brand: 'Kroger',
        size: '1 gal',
        price: 2.99,
        regular: 4.29,
        promo: 2.99,
        locationId: '01400943',
        storeName: "Fry's Food Stores",
        quantity: 1,
        source: 'app',
        atMs: 1_760_000_000_000,
      },
      {
        id: 8,
        upc: '0001111041700',
        description: 'Fat Free Milk',
        brand: 'Kroger',
        size: '1 gal',
        price: 3.99,
        regular: 4.29,
        promo: null,
        locationId: '01400943',
        storeName: null,
        quantity: 1,
        source: 'import',
        atMs: 1_755_000_000_000,
      },
    ];
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      groceryPurchases: vi.fn(async () => ({ ...HISTORY, rows, unassigned: 0 })),
    });
    const { fixture, el } = await mounted(bridge);

    // Nothing open, so nothing to draw: the panel is the product's, not a log.
    expect(el.querySelector('#grocery-price-history')).toBeNull();

    press(el, '#grocery-check-deals');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
    const pressed = el.querySelectorAll('.grocery__detail-open')[0] as HTMLButtonElement;
    pressed.click();
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    // The product page is the ROW's: it opens under the row that asked for it,
    // not after the whole list (a watcher a dozen rows long had to scroll to the
    // foot of the page to see the picture it had just pressed).
    const panel = el.querySelector('#grocery-product-detail');
    expect(panel).not.toBeNull();
    expect(pressed.closest('.grocery__item')?.contains(panel)).toBe(true);

    const lines = el.querySelectorAll('#grocery-price-history li');
    expect(lines.length).toBe(2);
    // Newest first, at the price THAT row carried — not the check's answer.
    expect(lines[0].textContent).toContain('$2.99');
    expect(lines[1].textContent).toContain('$3.99');
  });

  it('adds a deal at the store that sold it, and records the price paid today', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      krogerCartStatus: vi.fn(async () => SIGNED_IN),
    });
    const { fixture, el } = await mounted(bridge);

    press(el, '#grocery-check-deals');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
    const add = el.querySelectorAll('.grocery__deal-add');
    expect(add.length).toBe(2);
    (add[0] as HTMLButtonElement).click();
    const reads = bridge.groceryPurchases.mock.calls.length;
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    // The STORE comes from the row, not from a picker this page did not use:
    // the price being beaten was another shelf's.
    expect(bridge.krogerCartAdd).toHaveBeenCalledWith(
      '01400943',
      '0001111041700',
      1,
      'PICKUP',
      'Fat Free Milk',
      null,
      expect.objectContaining({
        description: 'Fat Free Milk',
        // The deal price, not the last paid one — a history row must say what
        // this add actually cost.
        price: 2.99,
        storeName: "Fry's Food Stores",
      }),
    );
    expect(el.querySelector('#grocery-cart-note')?.textContent).toContain(
      'Added 1 item to the cart.',
    );
    // And the history is re-read, so the times-bought count moves.
    expect(bridge.groceryPurchases.mock.calls.length).toBeGreaterThan(reads);
  });

  it('imports a pasted history and names the first line it could not read', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      groceryPurchaseImport: vi.fn(async () => ({
        imported: 2,
        skipped: ['line 3: no UPC on this line'],
      })),
    });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-import-text', '2026-11-02, 0001111041700, Fat Free Milk, 2, 3.49');
    press(el, '#grocery-import-run');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    expect(bridge.groceryPurchaseImport).toHaveBeenCalledWith(
      '2026-11-02, 0001111041700, Fat Free Milk, 2, 3.49',
    );
    expect(el.querySelector('#grocery-import-note')?.textContent).toContain('Imported 2 row(s)');
    // The rollup comes from a RE-READ, never from what the paste claimed.
    expect(bridge.groceryPurchases.mock.calls.length).toBeGreaterThan(1);
  });

  it('says a paste held nothing it could read, without a failure banner', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      groceryPurchaseImport: vi.fn(async () => ({
        imported: 0,
        skipped: ['line 1: no UPC on this line'],
      })),
    });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-import-text', 'not a purchase at all');
    press(el, '#grocery-import-run');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    expect(el.querySelector('#grocery-import-note')?.textContent).toContain('no UPC on this line');
    expect(el.querySelector('.grocery__error')).toBeNull();
  });

  it('offers no add button until an account is signed in', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);
    type(el, '#grocery-zip', '85345');
    press(el, '#grocery-find');
    await fixture.whenStable();
    (el.querySelectorAll('.grocery__store')[0] as HTMLButtonElement).click();
    type(el, '#grocery-term', 'milk');
    press(el, '#grocery-search');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelectorAll('.grocery__item').length).toBe(2);
    expect(el.querySelectorAll('.grocery__add').length).toBe(0);
    expect(el.querySelector('#grocery-sign-in')).not.toBeNull();
  });

  it('says a plain browser has nothing behind it', async () => {
    const { el } = await mounted(bridgeStub(), false);
    expect(el.querySelector('.shellless-note')).not.toBeNull();
    expect(el.querySelector('#grocery-setup')).toBeNull();
  });

  it('says when the background watch last ran, and turns it off from the page', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);

    const line = el.querySelector('#grocery-deal-watch-line')?.textContent ?? '';
    expect(line).toContain('Last checked 3 h ago');
    expect(line).toContain('every 6 h');
    expect(line).toContain('2 product(s) bought twice or more');
    const toggle = el.querySelector('#grocery-deal-switch') as HTMLButtonElement;
    expect(toggle.textContent).toContain('Stop watching');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    toggle.click();
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    expect(bridge.groceryDealsSet).toHaveBeenCalledWith(false);
    // The SHELL's answer is what the page draws, not the press itself.
    expect(el.querySelector('#grocery-deal-watch-line')?.textContent).toContain(
      'The background deal watch is off',
    );
    expect(
      (el.querySelector('#grocery-deal-switch') as HTMLButtonElement).getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('says a deployment switched the pass off, and offers no dead switch', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      groceryDealStatus: vi.fn(async () => ({ ...WATCH_STATUS, enabled: false, envOff: true })),
    });
    const { el } = await mounted(bridge);

    // A switch that cannot lift the veto must not look pressable.
    expect(el.querySelector('#grocery-deal-watch-line')?.textContent).toContain(
      'THEDOREY_GROCERY_DEALS=0',
    );
    expect((el.querySelector('#grocery-deal-switch') as HTMLButtonElement).disabled).toBe(true);
  });

  it('reads a receipt FILE: a PDF through the shell, an export through the paste path', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);
    const component = fixture.componentInstance;

    // `%PDF` is the whole test of the routing: the shell is handed base64 bytes,
    // because the file is the PAGE's to read (a LAN tab has no dialog).
    await component.importUploaded('receipt.pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
    expect(bridge.groceryReceiptImport).toHaveBeenCalledWith('receipt.pdf', 'JVBERg==');
    const note = el.querySelector('#grocery-import-note')?.textContent ?? '';
    expect(note).toContain('Read 3 item(s) from the PDF');
    expect(note).toContain("Fry's Food Stores");
    expect(note).toContain('10.78 in total');

    // An export file is the SAME paste the box already reads, so it is not sent
    // through the receipt parser at all.
    await component.importUploaded(
      'grocery-history.json',
      new TextEncoder().encode('{"purchases":[]}'),
    );
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
    expect(bridge.groceryPurchaseImport).toHaveBeenCalledWith('{"purchases":[]}');

    // A file that is neither says so, and writes nothing.
    await component.importUploaded('notes.md', new TextEncoder().encode('# hello'));
    fixture.detectChanges();
    expect(el.querySelector('#grocery-import-note')?.textContent).toContain(
      'is not something this page can read',
    );
  });

  it('names the products a receipt left unnamed, without deleting a purchase', async () => {
    const bridge = bridgeStub({
      krogerStatus: vi.fn(async () => CONFIGURED),
      groceryRepairNames: vi.fn(async () => ({ checked: 2, renamed: 2, note: null })),
    });
    const { fixture, el } = await mounted(bridge);
    await fixture.componentInstance.repairNames();
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
    expect(bridge.groceryRepairNames).toHaveBeenCalled();
    // The purchase stays; only the name changes — and the sentence says how
    // many codes were asked about, so a zero cannot read as a refusal.
    expect(el.querySelector('#grocery-repair-note')?.textContent).toContain(
      'Asked the shelf about 2 code(s) and named 2',
    );
  });

  it('writes the history to a file and names where it went', async () => {
    const bridge = bridgeStub({ krogerStatus: vi.fn(async () => CONFIGURED) });
    const { fixture, el } = await mounted(bridge);

    press(el, '#grocery-export');
    for (let pass = 0; pass < 3; pass += 1) {
      await fixture.whenStable();
      fixture.detectChanges();
    }

    expect(bridge.groceryPurchaseExport).toHaveBeenCalled();
    const note = el.querySelector('#grocery-export-note')?.textContent ?? '';
    expect(note).toContain('Exported 12 row(s)');
    // The path is the point: a file a person can find again after a reinstall.
    expect(note).toContain('grocery-history-2026-11-16.json');
  });
});
