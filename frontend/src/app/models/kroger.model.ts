/**
 * Kroger's grocery catalogue, as the shell answers it.
 *
 * Two things the shapes say out loud: a `regular`/`promo` of `null` is "Kroger
 * answered without a price" (which happens when a search is asked without a
 * store), never $0.00 — and `aisle`/`stockLevel` are only ever present on a
 * search that named a `locationId`.
 */

/**
 * What one imported receipt FILE said. `imported` is what was written, so a
 * zero is a real answer and `note` explains it.
 */
export interface GroceryReceiptReport {
  imported: number;
  skipped: string[];
  storeName: string | null;
  atMs: number;
  total: number | null;
  /** `pdf` (the receipt's own text layer) or `vision` (a model read a photo). */
  readBy: string;
  note: string | null;
}

/**
 * What the background deal watch has done, and the switch the page owns.
 *
 * `chosen` is null when nobody ever pressed the switch — that is not the same
 * as off, because the pass is on by default on a box that never touched it.
 */
export interface GroceryDealStatus {
  /** A pass would run now: the switch is on and no deployment said no. */
  enabled: boolean;
  chosen: boolean | null;
  /** `THEDOREY_GROCERY_DEALS=0`: the deployment's own veto, which a press cannot lift. */
  envOff: boolean;
  hours: number;
  lastPassMs: number | null;
  nextDueMs: number | null;
  /** Products bought twice or more — what a pass would price. */
  watched: number;
  /** Offers still remembered, so a repeat does not ring twice. */
  announced: number;
}

/**
 * What naming the products a receipt left unnamed did. `checked` is how many
 * codes the shelf was asked about, so `checked: 0` is "nothing was filed
 * wrongly" rather than "the shelf refused everything".
 */
export interface GroceryRepairReport {
  checked: number;
  renamed: number;
  /** Rows removed because the line was never a purchase (the store's phone number). */
  dropped: number;
  /** Codes past this pass's limit — press again to name the rest. */
  pending: number;
  note: string | null;
}

/** Where an export landed, so the page can name the file. */
export interface GroceryExportReport {
  path: string;
  rows: number;
  bytes: number;
}

export interface KrogerStatus {
  configured: boolean;
  hasId: boolean;
  hasSecret: boolean;
  /** The deployment's environment supplied the pair, so page fields do nothing. */
  fromEnv: boolean;
  /** What to do next, as one sentence; null once configured. */
  note: string | null;
}

export interface KrogerStore {
  locationId: string;
  name: string;
  chain: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  phone: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface KrogerStores {
  stores: KrogerStore[];
  /** The search as it was asked: "ZIP 85345". */
  query: string;
  note: string | null;
}

/** One shelf row is a product AT A SIZE — each size carries its own price. */
export interface KrogerProduct {
  upc: string;
  description: string;
  brand: string | null;
  size: string | null;
  categories: string[];
  regular: number | null;
  promo: number | null;
  stockLevel: string | null;
  aisle: string | null;
  image: string | null;
}

export interface KrogerProductSearch {
  products: KrogerProduct[];
  term: string;
  store: string | null;
  dealsOnly: boolean;
  total: number | null;
  note: string | null;
}

/** "Aisle 12 · Bay 3" for a row, or null when the store does not say. */
export function shelfLine(row: KrogerProduct): string | null {
  const parts = [row.size, row.aisle].filter(
    (part): part is string => !!part && part.trim().length > 0,
  );
  return parts.length ? parts.join(' · ') : null;
}

/** True when the item is on offer — the same rule the shell filters with. */
export function onOffer(row: KrogerProduct): boolean {
  return row.promo !== null && row.promo > 0 && (row.regular === null || row.promo < row.regular);
}

export function money(value: number | null): string {
  return value === null ? '' : `$${value.toFixed(2)}`;
}

/**
 * The cart's half of the catalogue: a basket belongs to a PERSON's Kroger
 * account, so it needs an authorization-code sign-in — the shell keeps the
 * token and the page only ever learns whether one is in force.
 */
export interface KrogerCartStatus {
  /** The app's own client pair is set, so a sign-in can start. */
  configured: boolean;
  signedIn: boolean;
  /** Signed in, but the access token ran out — a rename happens on the next write. */
  expired: boolean;
  scopes: string[];
  /** The exact URI the Kroger app's settings must list. */
  redirectUri: string;
  signedInMs: number | null;
  note: string | null;
}

export interface KrogerBegin {
  authorizeUrl: string;
  redirectUri: string;
}

export interface KrogerCartAdd {
  /** How many units THIS call added — the public cart cannot be read back. */
  count: number;
  store: string;
  sentence: string;
}

/**
 * The shelf row as it was when a cart add happened — the only moment its price
 * is known, and what the history and the deal watch are written from.
 */
export interface PurchaseInput {
  description: string;
  brand: string | null;
  size: string | null;
  /** The shelf price at that moment (the promo when there was one). */
  price: number | null;
  regular: number | null;
  promo: number | null;
  storeName: string | null;
}

/**
 * The grocery history this box keeps itself.
 *
 * Kroger's public API exposes no order history and its cart is write-only, so
 * these rows are what this app added plus whatever a person pasted from an
 * export. `price` is the SHELF price at the time of the add — a loyalty price
 * or a clipped coupon resolves at checkout, which this app never sees.
 */
export interface GroceryPurchase {
  id: number;
  upc: string;
  description: string;
  brand: string | null;
  size: string | null;
  price: number | null;
  regular: number | null;
  promo: number | null;
  locationId: string;
  storeName: string | null;
  quantity: number;
  /** `app` for what this app added, `import` for a pasted receipt line. */
  source: string;
  atMs: number;
}

/** One priced purchase, for the trend its card draws. */
export interface PricePoint {
  atMs: number;
  price: number;
}

/** A product the history says is bought more than once. */
export interface FrequentItem {
  upc: string;
  description: string;
  brand: string | null;
  size: string | null;
  times: number;
  quantity: number;
  /** What was paid the last time; null when that row carried no price. */
  lastPaid: number | null;
  lastMs: number;
  store: string;
  storeName: string | null;
  /** Every priced purchase, OLDEST first. */
  points: PricePoint[];
  /** The cheapest and dearest paid — null when no row carried a price. */
  lowest: number | null;
  highest: number | null;
}

export interface GroceryPurchaseList {
  rows: GroceryPurchase[];
  frequent: FrequentItem[];
  total: number;
  /**
   * Rows that still read as a code or a column label rather than a product — the
   * STANDING size of the repair queue. A repair report only counts the codes one
   * press was allowed to ask about, so without this a library the parser once
   * mis-filed looks finished the moment that note is gone.
   */
  unnamed: number;
  /**
   * Rows that name no STORE, so a shelf check can never price them: a receipt
   * prints the shop's name, not Kroger's `locationId`. Stamping them is one
   * press, and it is the person's to make — which shop these came from is not
   * something this app can read.
   */
  unassigned: number;
}

/**
 * What stamping the storeless rows did. `stamped: 0` is "every row already
 * named a store" — a different answer from a refusal, and worth saying.
 */
export interface GroceryStoreAdopt {
  stamped: number;
  total: number;
  locationId: string;
  storeName: string | null;
}

export interface GroceryImportReport {
  imported: number;
  /** One sentence per line that could not be read — never a silent drop. */
  skipped: string[];
}

/** One watched product as the shelf answers it today. */
export interface GroceryDealItem {
  upc: string;
  description: string;
  brand: string | null;
  size: string | null;
  timesBought: number;
  lastPaid: number | null;
  lastMs: number;
  store: string;
  /** The store that sold it, named — an add from this row records it. */
  storeName: string | null;
  /**
   * The shelf's own picture of the product, when the priced row was matched to
   * one — null on a row that could not be priced, because a substitute's
   * picture beside this name is a different product's face.
   */
  image: string | null;
  current: number | null;
  regular: number | null;
  promo: number | null;
  onDeal: boolean;
  saved: number | null;
  /** Why it could not be priced — never a substitute product. */
  note: string | null;
}

/** One line of a product's nutrition panel. */
export interface GroceryNutrient {
  name: string;
  /** The number with its unit, as the panel prints it (`290 mg`). */
  amount: string;
  dailyPercent: number | null;
}

/**
 * One product's OWN page, read on a press: the picture, the nutrition panel, the
 * ingredients, the allergens, the aisle and the store's rating. The deal list
 * carries none of this — a check prices up to a hundred products at once.
 */
export interface GroceryProductDetail {
  upc: string;
  description: string;
  brand: string | null;
  size: string | null;
  categories: string[];
  image: string | null;
  images: string[];
  regular: number | null;
  promo: number | null;
  regularPerUnit: number | null;
  promoPerUnit: number | null;
  aisle: string | null;
  stockLevel: string | null;
  soldBy: string | null;
  temperature: string | null;
  countryOrigin: string | null;
  snapEligible: boolean;
  rating: number | null;
  reviewCount: number | null;
  declarations: string[];
  allergens: string[];
  allergensDescription: string | null;
  warnings: string | null;
  ingredients: string | null;
  servingSize: string | null;
  servingsPerPackage: string | null;
  nutrients: GroceryNutrient[];
  pageUrl: string | null;
}

export interface GroceryDealWatch {
  items: GroceryDealItem[];
  checked: number;
  onDeal: number;
  store: string | null;
  note: string | null;
  atMs: number;
}

/** One offer the shell's background pass found and has not announced before. */
export interface GroceryDealNoticeItem {
  upc: string;
  description: string;
  current: number | null;
  lastPaid: number | null;
  saved: number | null;
  store: string;
  storeName: string | null;
}

/**
 * What `grocery://deals` carries. The shell only announces an offer it has not
 * announced in the last month, so receiving this event IS the news.
 */
export interface GroceryDealNotice {
  total: number;
  items: GroceryDealNoticeItem[];
}
