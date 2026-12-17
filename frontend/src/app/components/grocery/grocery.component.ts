import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
// The deal-watch sentence About draws too: one wording for one fact.
import {
  dealWatchLine as dealWatchSentence,
  whenSentence,
} from '../../services/grocery-watch.util';
import {
  FrequentItem,
  GroceryDealItem,
  GroceryDealStatus,
  GroceryDealWatch,
  GroceryExportReport,
  GroceryProductDetail,
  GroceryPurchaseList,
  GroceryReceiptReport,
  KrogerCartStatus,
  KrogerProduct,
  KrogerProductSearch,
  KrogerStatus,
  KrogerStore,
  money,
  onOffer,
  shelfLine,
} from '../../models/kroger.model';

/** Where the shopper left off. A kiosk reload must not lose the store. */
const SAVED = 'thedorey.grocery';

@Component({
  selector: 'app-grocery',
  standalone: true,
  imports: [CommonModule, FormsModule, ProxiedArtworkDirective],
  templateUrl: './grocery.component.html',
  styleUrls: ['./grocery.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GroceryComponent implements OnInit {
  private readonly bridge = inject(NativeBridgeService);
  private readonly nativeMedia = inject(NativeMediaService);

  readonly status = signal<KrogerStatus | null>(null);
  /** Whether a PERSON's Kroger account is signed in here, and the redirect the
   *  app's settings must carry. Null = this build cannot say either way. */
  readonly cart = signal<KrogerCartStatus | null>(null);
  readonly cartNote = signal<string | null>(null);
  readonly addingUpc = signal<string | null>(null);
  readonly addingDealUpc = signal<string | null>(null);
  /** What this box has bought, and the products it buys repeatedly. */
  readonly history = signal<GroceryPurchaseList | null>(null);
  /** The last deal check: the shelf against what was paid. */
  readonly deals = signal<GroceryDealWatch | null>(null);
  readonly importNote = signal<string | null>(null);
  readonly importing = signal(false);
  readonly checkingDeals = signal(false);
  /** ONE product's own page, opened from a deal row: the picture, the nutrition
   *  panel, the allergens and where it sits. `null` = nothing asked yet. */
  readonly productDetail = signal<GroceryProductDetail | null>(null);
  readonly detailUpc = signal<string | null>(null);
  readonly detailNote = signal<string | null>(null);
  /** Which shot of the gallery is showing; the store's front one until a press. */
  readonly detailShot = signal<string | null>(null);
  /** The one live re-price on the page, by UPC, and what it answered. */
  readonly rechecking = signal<string | null>(null);
  readonly priceNote = signal<string | null>(null);
  /** Stamping the rows that name no store: one press, and a sentence after it. */
  readonly adopting = signal(false);
  readonly storeNote = signal<string | null>(null);
  /** What the BACKGROUND pass has done — the page's own row over the watch. */
  readonly dealStatus = signal<GroceryDealStatus | null>(null);
  readonly togglingDeals = signal(false);
  readonly exportNote = signal<string | null>(null);
  readonly exporting = signal(false);
  importText = '';
  readonly stores = signal<KrogerStore[]>([]);
  readonly products = signal<KrogerProduct[]>([]);
  readonly selected = signal<KrogerStore | null>(null);
  /** The shell's own sentence about an empty shelf (never about a failure). */
  readonly note = signal<string | null>(null);
  readonly error = signal<string | null>(null);
  readonly busy = signal(false);
  readonly shellless = computed(() => !this.nativeMedia.available);
  readonly ready = computed(() => this.status()?.configured === true);
  readonly cartReady = computed(() => this.status()?.configured === true);
  /**
   * What this box has PAID for the product whose page is open, newest first.
   *
   * The history is already loaded, so this costs no call: a product page says
   * what the shelf wants today, and the row a person is deciding about is the
   * one they bought before.
   */
  readonly pricedHistory = computed(() => {
    const upc = this.detailUpc();
    const list = this.history();
    if (!upc || !list) return [];
    const wanted = this.upcKey(upc);
    return list.rows
      .filter((row) => row.price !== null && this.upcKey(row.upc) === wanted)
      .sort((a, b) => b.atMs - a.atMs)
      .slice(0, 6);
  });

  zip = '';
  term = '';
  dealsOnly = false;
  clientId = '';
  secret = '';
  savingCredentials = false;

  ngOnInit(): void {
    this.restore();
    void this.start();
  }

  private async start(): Promise<void> {
    // ONE await for both halves: the shelf and the account are two questions
    // about the same box, and a page that paints its setup card before it can
    // say whether an account is signed in flickers between two layouts.
    const [status, cart] = await Promise.all([
      this.bridge.krogerStatus(),
      this.bridge.krogerCartStatus(),
    ]);
    this.status.set(status);
    this.cart.set(cart);
    // The history is its own read, and the page is usable without it: a kiosk
    // must not wait on a table to draw its shelf.
    void this.loadHistory();
    // A shrunken view of a store already chosen is not a search the person
    // asked for in this session; it is the one they were in the middle of.
    if (status?.configured && this.selected() && this.term.trim().length >= 3) {
      await this.search();
    }
  }

  private restore(): void {
    try {
      const saved = JSON.parse(localStorage.getItem(SAVED) ?? 'null') as {
        zip?: string;
        term?: string;
        dealsOnly?: boolean;
        store?: KrogerStore | null;
      } | null;
      if (!saved) return;
      this.zip = saved.zip ?? '';
      this.term = saved.term ?? '';
      this.dealsOnly = saved.dealsOnly === true;
      if (saved.store && saved.store.locationId) {
        this.selected.set(saved.store);
      }
    } catch {
      // A corrupt record is no record — it must never stop the page opening.
    }
  }

  private remember(): void {
    try {
      localStorage.setItem(
        SAVED,
        JSON.stringify({
          zip: this.zip,
          term: this.term,
          dealsOnly: this.dealsOnly,
          store: this.selected(),
        }),
      );
    } catch {
      // Storage being full or blocked is not a search failure.
    }
  }

  async saveCredentials(): Promise<void> {
    this.error.set(null);
    if (!this.clientId.trim() || !this.secret.trim()) {
      this.error.set('Both the client id and the client secret are needed — Kroger mints them as a pair.');
      return;
    }
    this.savingCredentials = true;
    const next = await this.bridge.krogerCredentialsSet(this.clientId.trim(), this.secret.trim());
    this.savingCredentials = false;
    if (!next) {
      this.error.set('This build cannot store the credentials — the shell has no Kroger command.');
      return;
    }
    this.status.set(next);
    this.clientId = '';
    this.secret = '';
    if (!next.configured) {
      this.error.set('The pair was saved but the shell still reads it as unconfigured.');
    }
  }

  async findStores(): Promise<void> {
    this.error.set(null);
    this.note.set(null);
    const zip = this.zip.trim();
    if (!/^\d{5}$/.test(zip)) {
      this.error.set('A five-digit ZIP is what the store search takes.');
      return;
    }
    this.busy.set(true);
    const answer = await this.bridge.krogerLocations(zip);
    this.busy.set(false);
    if (!answer) {
      this.error.set(this.bridge.lastKrogerError ?? 'the store search did not answer');
      return;
    }
    this.stores.set(answer.stores);
    this.note.set(answer.note);
    if (answer.stores.length === 1) {
      await this.choose(answer.stores[0]);
    } else {
      this.remember();
    }
  }

  /** Choosing a store is the whole point: without one the shelf has no price. */
  async choose(store: KrogerStore): Promise<void> {
    this.selected.set(store);
    this.remember();
    if (this.term.trim().length >= 3) {
      await this.search();
    }
  }

  async search(): Promise<void> {
    this.error.set(null);
    this.note.set(null);
    const store = this.selected();
    if (!store) {
      this.error.set('Pick a store first — without one Kroger answers nationwide rows with no price, aisle or stock.');
      return;
    }
    const term = this.term.trim();
    if (term.length < 3) {
      this.error.set('A search term of at least three characters is what the product API takes.');
      return;
    }
    this.busy.set(true);
    const answer: KrogerProductSearch | null = await this.bridge.krogerProducts(
      term,
      store.locationId,
      this.dealsOnly,
    );
    this.busy.set(false);
    if (!answer) {
      this.error.set(this.bridge.lastKrogerError ?? 'the product search did not answer');
      return;
    }
    this.products.set(answer.products);
    this.note.set(answer.note);
    this.remember();
  }

  toggleDeals(): void {
    this.dealsOnly = !this.dealsOnly;
    this.remember();
  }

  /**
   * Whether the consent page has to take the WHOLE window.
   *
   * Kroger's sign-in is an MSAL redirect flow and REFUSES to run inside an
   * iframe (`BrowserAuthError: redirect_in_iframe`) — which is exactly what this
   * app's own `/external` viewer was, so on the box's own screen the press drew
   * a viewer whose frame loaded Kroger's page and then spun there for ever (bench
   * 2026-11-17, the report was "Sign in with Kroger displays in infinite
   * spinner"; the viewer is gone now, and a kiosk link takes the tab). A
   * browser kiosk has no second window and no browser chrome, so
   * there the consent page owns the window and the gateway's `/kroger/callback`
   * page returns the person to `back` once the exchange is done; everywhere else
   * it belongs in the person's own browser.
   */
  signInInThisWindow(): boolean {
    return this.bridge.onKioskScreen();
  }

  /** Send this whole window to the consent page. A method of its own so a spec
   *  can see the decision without jsdom performing a navigation. */
  leaveForConsent(url: string): void {
    window.location.assign(url);
  }

  /**
   * Start a customer sign-in. The shell answers the consent URL AT ONCE, so this
   * opens it in the OS browser where there is one and shows it in this window
   * otherwise (a kiosk has no browser to launch, and its consent page has to be
   * the screen a person is already looking at).
   */
  async beginCart(): Promise<void> {
    this.cartNote.set(null);
    // The redirect only lands on THIS box, so the URL handed back is loopback
    // or nothing — the shell refuses anything else rather than trusting a
    // caller's idea of where a sign-in should return to.
    const back = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(window.location.origin)
      ? `${window.location.origin}/grocery`
      : null;
    const begin = await this.bridge.krogerCartBegin(back);
    if (!begin) {
      this.cartNote.set(this.bridge.lastKrogerError ?? 'the sign-in did not start');
      return;
    }
    if (this.signInInThisWindow()) {
      this.leaveForConsent(begin.authorizeUrl);
      return;
    }
    const opened = await this.bridge.openExternal(begin.authorizeUrl);
    if (!opened) {
      this.leaveForConsent(begin.authorizeUrl);
    } else {
      this.cartNote.set(
        'Finish the sign-in in the browser that just opened, then come back here — the page re-reads the account on open.',
      );
    }
  }

  async signOutCart(): Promise<void> {
    this.cartNote.set(null);
    const done = await this.bridge.krogerCartSignOut();
    if (done === null) {
      this.cartNote.set('This build cannot sign the account out — it has no cart command.');
      return;
    }
    this.cart.set(await this.bridge.krogerCartStatus());
    this.cartNote.set('Signed out. Nothing in the cart was touched.');
  }

  /** The one WRITE here, and it needs the person's own sign-in. */
  async addToCart(row: KrogerProduct): Promise<void> {
    const store = this.selected();
    if (!store) {
      this.error.set('Pick a store first — a cart is filled at one store.');
      return;
    }
    this.cartNote.set(null);
    this.addingUpc.set(row.upc);
    const answer = await this.bridge.krogerCartAdd(
      store.locationId,
      row.upc,
      1,
      'PICKUP',
      row.description,
      // The history is the LIBRARY's convention — one per machine — so no
      // profile is sent and the shell's default profile owns the rows.
      null,
      {
        description: row.description,
        brand: row.brand,
        size: row.size,
        // The shelf price at the moment of the add: a loyalty price or a
        // clipped coupon resolves at checkout, which this app never sees.
        price: onOffer(row) ? row.promo : row.regular,
        regular: row.regular,
        promo: row.promo,
        storeName: store.name,
      },
    );
    this.addingUpc.set(null);
    if (!answer) {
      this.error.set(this.bridge.lastKrogerError ?? 'the cart did not answer');
      return;
    }
    void this.loadHistory();
    // Kroger's public cart is WRITE-ONLY: no endpoint reads the basket back, so
    // this reports what was ADDED. Claiming a basket total would be arithmetic
    // about a cart this app cannot see.
    this.cartNote.set(answer.sentence);
  }

  async loadHistory(): Promise<void> {
    // One read for each half, together: the rows and the pass that watches
    // them are two questions about the same box, and a row that says "last
    // checked 3 h ago" must not paint after the rows have.
    const [list, status] = await Promise.all([
      this.bridge.groceryPurchases(),
      this.bridge.groceryDealStatus(),
    ]);
    if (list) this.history.set(list);
    this.dealStatus.set(status);
  }

  /**
   * Turn the background pass on or off. The shell answers the status AFTER the
   * change, so the switch can never show a state the box did not accept.
   */
  async toggleDealWatch(): Promise<void> {
    const current = this.dealStatus();
    if (!current || current.envOff) return;
    this.togglingDeals.set(true);
    const next = await this.bridge.groceryDealsSet(!current.enabled);
    this.togglingDeals.set(false);
    if (!next) {
      this.error.set('This build cannot switch the deal watch — the shell has no such command.');
      return;
    }
    this.dealStatus.set(next);
  }

  /**
   * When the pass ran, when it runs again — and why it is not running. The
   * distinction that matters is "off" versus "nothing has looked yet": a box
   * that never ran a pass and one whose pass found no deals look identical
   * without it.
   */
  dealWatchLine(): string {
    // One sentence, shared with About — the same state worded two ways is how a
    // person stops believing either page.
    return dealWatchSentence(this.dealStatus());
  }

  /** "3 h ago", or "in 2 h" for a stamp that has not arrived. */
  whenLabel(atMs: number, kind: 'ago' | 'due' = 'ago'): string {
    return whenSentence(atMs, kind);
  }

  /** Write the history to a file on the box, in the shape the import reads. */
  async exportHistory(): Promise<void> {
    this.exportNote.set(null);
    this.exporting.set(true);
    const report: GroceryExportReport | null = await this.bridge.groceryPurchaseExport();
    this.exporting.set(false);
    if (!report) {
      this.exportNote.set(
        'Nothing was written — either this box has no grocery history command, or the history is empty.',
      );
      return;
    }
    this.exportNote.set(
      `Exported ${report.rows} row(s) to ${report.path}. Paste that file whole into the box that should have them.`,
    );
  }

  /** One paste, one report: what landed, and the first line that did not. */
  async importPurchases(): Promise<void> {
    this.importNote.set(null);
    const text = this.importText.trim();
    if (!text) {
      this.importNote.set('Paste a few lines first — one item per line, or a JSON array.');
      return;
    }
    this.importing.set(true);
    const report = await this.bridge.groceryPurchaseImport(text);
    this.importing.set(false);
    if (!report) {
      this.importNote.set(
        'This build cannot import a history — the shell has no grocery history command.',
      );
      return;
    }
    await this.loadHistory();
    const skipped = report.skipped.length;
    if (report.imported === 0) {
      this.importNote.set(
        `Nothing was imported. ${skipped ? report.skipped[0] : 'No line carried a UPC.'}`,
      );
      return;
    }
    this.importNote.set(
      `Imported ${report.imported} row(s)${
        skipped ? `, skipped ${skipped} — ${report.skipped[0]}` : ''
      }.`,
    );
    this.importText = '';
  }

  /**
   * A receipt FILE: the PDF Kroger's receipt page prints, or a photo of the
   * paper. Read HERE, because the file is the page's to read — the shell is
   * handed bytes, which is the only shape that works on every platform and
   * from a LAN tab, where no shell-side dialog exists.
   */
  async onImportFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    // Cleared so choosing the SAME file twice still fires a change.
    input.value = '';
    if (!file) return;
    await this.importUploaded(file.name, new Uint8Array(await file.arrayBuffer()));
  }

  /**
   * The routing without a DOM, so it can be tested: an export is the paste path
   * (the shell already reads JSON or delimited lines), and a receipt is bytes.
   */
  async importUploaded(name: string, bytes: Uint8Array): Promise<void> {
    this.importNote.set(null);
    const lower = name.toLowerCase();
    if (lower.endsWith('.json') || lower.endsWith('.txt') || lower.endsWith('.csv')) {
      this.importText = new TextDecoder().decode(bytes);
      await this.importPurchases();
      return;
    }
    if (!/\.(pdf|jpe?g|png|webp|gif)$/.test(lower)) {
      this.importNote.set(
        `${name} is not something this page can read — a receipt printed from Kroger's site is a PDF, a photo of the paper is an image, and an export is a .json file.`,
      );
      return;
    }
    this.importing.set(true);
    const report = await this.bridge.groceryReceiptImport(name, this.toBase64(bytes));
    this.importing.set(false);
    if (!report) {
      this.importNote.set(
        this.bridge.lastKrogerError ??
          'This build cannot read a receipt file — the shell has no such command.',
      );
      return;
    }
    if (report.imported > 0) await this.loadHistory();
    this.importNote.set(this.receiptNote(report));
  }

  /** What one receipt said, in one sentence — including why a zero is a zero. */
  receiptNote(report: GroceryReceiptReport): string {
    if (report.imported === 0) {
      return report.note ?? 'Nothing was read from that receipt, so nothing was written.';
    }
    const how = report.readBy === 'vision' ? 'the photo' : 'the PDF';
    const store = report.storeName ? ` at ${report.storeName}` : '';
    const total = report.total === null ? '' : `, ${money(report.total)} in total`;
    const skipped = report.skipped.length
      ? `, skipped ${report.skipped.length} — ${report.skipped[0]}`
      : '';
    return `Read ${report.imported} item(s) from ${how}${store}${total}${skipped}.`;
  }

  /** Base64 in chunks, so a two-megabyte receipt cannot blow the argument limit. */
  toBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
  }

  readonly repairing = signal(false);
  readonly repairNote = signal<string | null>(null);

  /**
   * Ask the shelf what the codes on an old receipt are. Kroger prints the item
   * and then its code on the next line, so a row filed before the parser knew
   * that is named `UPC` — a row no search can price, because a search for "UPC"
   * matches other products. The code IS printed and it is exact, so one lookup
   * renames every row carrying it and no purchase is deleted to fix a name.
   */
  async repairNames(): Promise<void> {
    this.repairNote.set(null);
    this.repairing.set(true);
    const report = await this.bridge.groceryRepairNames(this.selected()?.locationId ?? null);
    this.repairing.set(false);
    if (!report) {
      this.repairNote.set(
        this.bridge.lastKrogerError ??
          'This build cannot name those products — the shell has no such command.',
      );
      return;
    }
    if (report.renamed > 0) await this.loadHistory();
    if (report.checked === 0 && (report.dropped ?? 0) === 0) {
      this.repairNote.set(report.note ?? 'Every row in this history already names its product.');
      return;
    }
    const tail = report.note ? ` — ${report.note}` : '.';
    const lost =
      (report.dropped ?? 0) > 0
        ? `, and dropped ${report.dropped} line(s) that were never a purchase`
        : '';
    const left =
      (report.pending ?? 0) > 0
        ? ` — ${report.pending} code(s) still to name, press again`
        : '';
    this.repairNote.set(
      `Asked the shelf about ${report.checked} code(s) and named ${report.renamed}${lost}${left}${tail}`,
    );
  }

  /** Price the products bought repeatedly at the store on screen. */
  async checkDeals(): Promise<void> {
    this.deals.set(null);
    this.priceNote.set(null);
    this.closeDetail();
    this.checkingDeals.set(true);
    const watch = await this.bridge.groceryDealWatch(this.selected()?.locationId ?? null);
    this.checkingDeals.set(false);
    if (!watch) {
      this.error.set('This build cannot check deals — the shell has no grocery history command.');
      return;
    }
    this.deals.set(watch);
  }

  /**
   * A press reads the product's OWN page: one request for one product, because a
   * deal check prices a hundred products and carries none of this. Pressing the
   * same row again closes it.
   */
  async showDetail(item: GroceryDealItem): Promise<void> {
    if (this.detailUpc() === item.upc) {
      this.closeDetail();
      return;
    }
    this.detailUpc.set(item.upc);
    this.productDetail.set(null);
    this.detailNote.set(null);
    this.detailShot.set(null);
    const detail = await this.bridge.krogerProductDetail(
      item.upc,
      item.store || (this.selected()?.locationId ?? ''),
    );
    // A later press owns the panel now: a slow answer must not steal it back.
    if (this.detailUpc() !== item.upc) return;
    if (!detail) {
      this.detailNote.set(
        'This build cannot read a product page — the shell has no such command.',
      );
      return;
    }
    this.productDetail.set(detail);
  }

  closeDetail(): void {
    this.detailUpc.set(null);
    this.productDetail.set(null);
    this.detailNote.set(null);
    this.detailShot.set(null);
  }

  /** The picture on show: the shot picked from the gallery, else the front one. */
  mainShot(detail: GroceryProductDetail): string | null {
    return this.detailShot() ?? detail.image ?? detail.images[0] ?? null;
  }

  /** A gallery is several ANGLES of one product, so a press swaps the picture
   *  rather than opening anything — the facts beside it belong to all of them. */
  pickShot(url: string): void {
    this.detailShot.set(url);
  }

  /** Brand, size, aisle, stock, the price pair, SNAP and origin, in one line. */
  detailLine(detail: GroceryProductDetail): string {
    const parts: string[] = [];
    if (detail.brand) parts.push(detail.brand);
    if (detail.size) parts.push(detail.size);
    if (detail.aisle) parts.push(detail.aisle);
    if (detail.stockLevel) parts.push(`stock ${detail.stockLevel.toLowerCase()}`);
    if (detail.regular !== null) {
      parts.push(
        detail.promo !== null && detail.promo < detail.regular
          ? `${money(detail.regular)} → ${money(detail.promo)}`
          : money(detail.regular),
      );
    }
    const perUnit = detail.promoPerUnit ?? detail.regularPerUnit;
    if (perUnit !== null && detail.soldBy === 'weight') parts.push(`${money(perUnit)}/lb`);
    if (detail.snapEligible) parts.push('SNAP');
    if (detail.countryOrigin) parts.push(detail.countryOrigin);
    return parts.join(' · ');
  }

  /** The store's own numbers: `4.5 · 12 reviews` — never a rounded guess. */
  ratingLine(detail: GroceryProductDetail): string | null {
    if (detail.rating === null) return null;
    const reviews = detail.reviewCount ?? 0;
    return `${detail.rating.toFixed(1)} · ${reviews} review${reviews === 1 ? '' : 's'}`;
  }

  /**
   * Re-price ONE deal row from its own product page. A check is a snapshot of the
   * shelf at that moment and a promotional price expires, so the row can be
   * asked again — one request for one product, which is why this is a press and
   * not something the list does for every row. The row is PATCHED rather than
   * replaced: what it IS (how often it was bought, what was paid, which store
   * sold it) did not change, only the shelf did.
   */
  async recheckPrice(item: GroceryDealItem): Promise<void> {
    const store = item.store || (this.selected()?.locationId ?? '');
    if (!store) {
      this.priceNote.set('That row carries no store, and a price exists only at a locationId.');
      return;
    }
    this.priceNote.set(null);
    this.rechecking.set(item.upc);
    const detail = await this.bridge.krogerProductDetail(item.upc, store);
    this.rechecking.set(null);
    if (!detail) {
      this.priceNote.set(
        this.bridge.lastKrogerError ??
          'This build cannot read a product page — the shell has no such command.',
      );
      return;
    }
    const current = this.shelfPrice(detail);
    if (current === null) {
      this.priceNote.set(
        `Kroger answered ${item.description} without a price, so this row keeps the number the check found.`,
      );
      return;
    }
    const before = item.current;
    const watch = this.deals();
    if (watch) {
      const items = watch.items.map((row) => {
        if (row.upc !== item.upc) return row;
        const onDeal = row.lastPaid !== null && current < row.lastPaid - 0.005;
        return {
          ...row,
          current,
          regular: detail.regular,
          promo: detail.promo,
          onDeal,
          saved: onDeal && row.lastPaid !== null ? row.lastPaid - current : null,
          note: null,
        };
      });
      this.deals.set({ ...watch, items, onDeal: items.filter((row) => row.onDeal).length });
    }
    this.priceNote.set(
      before === null
        ? `${item.description} — the shelf now says ${money(current)}.`
        : Math.abs(before - current) < 0.005
          ? `${item.description} — the shelf still says ${money(current)}, the same as the check.`
          : `${item.description} — now ${money(current)}, where the check said ${money(before)}.`,
    );
  }

  /** What the shelf charges now: the promo when there is one, else the regular. */
  private shelfPrice(detail: GroceryProductDetail): number | null {
    const promo = detail.promo;
    if (promo !== null && promo > 0 && (detail.regular === null || promo < detail.regular)) {
      return promo;
    }
    return detail.regular;
  }

  /**
   * How much of this history still reads as a CODE rather than a product. The
   * repair note only counts the codes one press was allowed to ask about, so
   * without a standing number a library the parser once mis-filed looks finished
   * the moment that note is gone — and a deal check can never price one of them.
   */
  unnamedLine(list: GroceryPurchaseList): string | null {
    if (!list.unnamed) return null;
    const total = list.total || list.rows.length;
    return `${list.unnamed} of ${total} purchase(s) still read as a code or a column label, not a product — a deal check cannot price one. Name them below.`;
  }

  /** Padded and unpadded forms of one UPC are the same product. */
  private upcKey(raw: string): string {
    const digits = raw.replace(/\D/g, '');
    const trimmed = digits.replace(/^0+/, '');
    return trimmed || digits || raw.trim();
  }

  /**
   * How many rows a shelf check cannot price because they name no store.
   *
   * A receipt prints the shop's NAME, so an import files rows with no
   * `locationId` — and a price exists only at one. The press below is the fix,
   * and it is a press because which shop they came from is the person's to say.
   */
  storelessLine(list: GroceryPurchaseList): string | null {
    if (!list.unassigned) return null;
    const total = list.total || list.rows.length;
    return `${list.unassigned} of ${total} purchase(s) name no store, so no shelf can price them — stamp them with the store above and both this check and the background watch can.`;
  }

  /**
   * Stamp the storeless rows with the store on screen. Only rows that name none
   * are touched, so pressing twice changes nothing — and only a press does it:
   * a store is the person's answer, not something this app can infer from a
   * receipt that prints a name rather than an id.
   */
  async adoptStore(): Promise<void> {
    this.storeNote.set(null);
    const store = this.selected();
    if (!store) {
      this.storeNote.set(
        'Pick a store above first — a row is stamped with a locationId, and without one there is still no shelf to price it at.',
      );
      return;
    }
    this.adopting.set(true);
    const answer = await this.bridge.groceryStoreAdopt(store.locationId, store.name ?? null);
    this.adopting.set(false);
    if (!answer) {
      this.storeNote.set(
        'This build cannot stamp those rows — the shell has no such command.',
      );
      return;
    }
    await this.loadHistory();
    const named = answer.storeName ?? answer.locationId;
    this.storeNote.set(
      answer.stamped === 0
        ? `Every row already names a store, so nothing was changed at ${named}.`
        : `Stamped ${answer.stamped} of ${answer.total} purchase(s) with ${named} — a deal check can price them from here, in the page and in the background pass.`,
    );
  }

  /** "16 Nov 2026 · $3.49" for one priced purchase of the open product. */
  pricedLine(row: { atMs: number; price: number | null }): string {
    return `${new Date(row.atMs).toLocaleDateString('en-US', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    })} · ${money(row.price)}`;
  }

  async openProductPage(detail: GroceryProductDetail): Promise<void> {
    if (detail.pageUrl) await this.bridge.openExternal(detail.pageUrl);
  }

  /**
   * Add a watched product at the store that SOLD it, so the history records the
   * price that made this row worth drawing. The page's chosen store is not used
   * here on purpose: this row's price came from another shelf.
   */
  async addDealToCart(item: GroceryDealItem): Promise<void> {
    if (!item.store) {
      this.error.set('That product has no store recorded, so there is no shelf to add it at.');
      return;
    }
    this.cartNote.set(null);
    this.addingDealUpc.set(item.upc);
    const answer = await this.bridge.krogerCartAdd(
      item.store,
      item.upc,
      1,
      'PICKUP',
      item.description,
      null,
      {
        description: item.description,
        brand: item.brand,
        size: item.size,
        price: item.current,
        regular: item.regular,
        promo: item.promo,
        storeName: item.storeName,
      },
    );
    this.addingDealUpc.set(null);
    if (!answer) {
      this.error.set(this.bridge.lastKrogerError ?? 'the cart did not answer');
      return;
    }
    void this.loadHistory();
    this.cartNote.set(answer.sentence);
  }

  /** "paid $2.99–$4.29 over 4 purchases" — null until two were priced. */
  trendLine(item: FrequentItem): string | null {
    if (item.points.length < 2 || item.lowest === null || item.highest === null) {
      return null;
    }
    if (item.highest - item.lowest < 0.005) {
      return `paid ${money(item.lowest)} every time`;
    }
    return `paid ${money(item.lowest)}–${money(item.highest)} over ${item.points.length} purchases`;
  }

  /** Bars for that trend: dearest tall, cheapest short, so the shape reads. */
  sparkBars(item: FrequentItem): number[] {
    const low = item.lowest;
    const high = item.highest;
    if (low === null || high === null) return [];
    const span = high - low;
    return item.points.map((point) =>
      span < 0.005 ? 55 : Math.round(20 + ((point.price - low) / span) * 80),
    );
  }

  /** "last $3.49" or the reason there is no number. */
  lastPaidLabel(item: { lastPaid: number | null }): string {
    return item.lastPaid === null ? 'no price recorded' : `last ${money(item.lastPaid)}`;
  }

  historyCountLabel(): string {
    const list = this.history();
    if (!list) return '';
    if (!list.total) return 'no purchases recorded yet';
    return list.rows.length < list.total
      ? `${list.rows.length} of ${list.total} purchases`
      : `${list.total} purchases`;
  }

  /** One line per watched product: the shelf's price, or why it has none. */
  dealLine(item: GroceryDealItem): string {
    if (item.note) return item.note;
    if (item.current === null) return 'not priced at this store';
    if (item.onDeal && item.saved !== null) {
      return `now ${money(item.current)} — ${money(item.saved)} under what you paid`;
    }
    return `now ${money(item.current)} — no better than what you paid`;
  }

  /** The redirect Kroger compares character for character, as a short label. */
  redirectUri(): string {
    return this.cart()?.redirectUri ?? '';
  }

  money(value: number | null): string {
    return money(value);
  }

  onOffer(row: KrogerProduct): boolean {
    return onOffer(row);
  }

  shelfLine(row: KrogerProduct): string | null {
    return shelfLine(row);
  }

  /** "Aisle 12 · 1 gal" — or the honest reason a row has no location detail. */
  stockLabel(row: KrogerProduct): string | null {
    switch (row.stockLevel) {
      case 'HIGH':
        return 'in stock';
      case 'LOW':
        return 'low stock';
      case 'TEMPORARILY_OUT_OF_STOCK':
        return 'out of stock';
      default:
        return null;
    }
  }
}
