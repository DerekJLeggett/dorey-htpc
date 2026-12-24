import { ChangeDetectorRef, Component, NgZone, OnDestroy, OnInit, inject, ChangeDetectionStrategy } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { ProfileService } from '../../services/profile.service';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { marketplaceQueryFor, marketplaceUrlFor } from '../../services/marketplace-query.util';
import { isLanClient } from '../../services/platform-info';
import { facebookVerifySentence } from '../../services/facebook-status.util';
import {
  CarComparison,
  CarListing,
  CarQuery,
  CarSearch,
  CarSpecs,
  CarVisionProgress,
  CarWatch,
  FacebookStatus,
  SavedCarSearch,
  WatchedCarListing,
} from '../../models/car-shopper.model';

/** The state codes a listing can be in: a closed list, so a dropdown. */
const US_STATES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL',
  'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE',
  'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD',
  'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
];

/** The years a search offers, newest first: one model year ahead is the newest
 *  a dealer can list, and nothing this app can record predates 1990. */
function buildYears(): number[] {
  const newest = new Date().getFullYear() + 1;
  const out: number[] = [];
  for (let year = newest; year >= 1990; year--) out.push(year);
  return out;
}

/**
 * The vehicle features a watch can ask for, in Auto.dev's own vocabulary
 * (`vehicle.bodyStyle`, `vehicle.drivetrain`, `vehicle.fuel`,
 * `vehicle.transmission`). Closed lists, so they are dropdowns: a typo in a
 * filter spends one of the free plan's lookups on nothing.
 */
const BODY_STYLES = [
  'Sedan', 'SUV', 'Truck', 'Coupe', 'Hatchback', 'Minivan', 'Wagon', 'Convertible',
];
const DRIVETRAINS = ['FWD', 'RWD', 'AWD', '4WD'];
const FUELS = ['Gasoline', 'Hybrid', 'Electric', 'Plug-In Hybrid', 'Diesel'];
const TRANSMISSIONS = ['Automatic', 'Manual'];
/** Trim names worth suggesting: equipment rides the trim, and these are the
 *  packages people mean by "adaptive cruise, CarPlay, premium seats". */
const TRIM_GUESSES = [
  'Lariat', 'Limited', 'Platinum', 'Titanium', 'Denali', 'Reserve',
  'High Country', 'Longhorn', 'King Ranch', 'Z71', 'RST', 'Sport',
];
/** Radius options in miles around the ZIP, which is how the API takes one. */
const RADII = [10, 25, 50, 75, 100, 200, 500];

/** Where the chosen fact sort lives, per profile. */
const FACT_SORT_KEY = 'thedorey.car.factSort';

/** How many watches are priced when a question arrives from OUTSIDE the page (a
 *  link, or the remote's dictation): the table opens on the one that answers
 *  it, and four stored lists are enough to find a car without reading every
 *  watch a person keeps. */
const ATTRIBUTE_WATCH_SCAN = 4;

/** Where the table's FILTER lives, per profile: the options chosen and whether
 *  the table is narrowed to the stars. Stored like the fact sort, because both
 *  are questions this reader asks about every watch. */
const WATCH_FILTER_KEY = 'thedorey.car.watchFilters';

/** A column a header press can sort the watch table by.
 *
 *  `Car` and `Links` are not one: the car is the row's identity, and a link is
 *  not a value to order. Everything else compares something a person actually
 *  asks about ("which of these is cheapest", "which is a crew cab"). */
/** One searchable line of a car’s own record, labelled with what said it.
 *  A press explains its match from these, so the label is load-bearing: an
 *  inferred fact must never read like a report’s statement. */
export interface CarAttributeLine {
  label: string;
  text: string;
  lower: string;
}

export type CarSortColumn =
  | 'favorite'
  | 'price'
  | 'miles'
  | 'shape'
  | 'cab'
  | 'drive'
  | 'equipment'
  | 'history'
  | 'seller';

/** The one column that leads with the LARGEST value on the first press, because
 *  its cell is a LIST rather than a name: "best equipped first" is the
 *  question that header raises. Every other column starts at its lowest / A–Z. */
const SORT_DESC_FIRST: ReadonlySet<CarSortColumn> = new Set<CarSortColumn>([
  'favorite',
  'equipment',
]);

/**
 * The car shopper: Auto.dev listings from the app the person is already in.
 *
 * One search is ONE API call, and the free plan is 1,000 calls a month, so the
 * page says what a search costs (the shell counts the day) rather than letting
 * a reload quietly spend the allowance. The key never reaches this page: the
 * field sends it to the shell once and only "configured" comes back.
 *
 * Deliberately a page and not a ninth header tab — the bar is measured at
 * eight (`e2e/app/*-navigation` asserts the labels) — so it lives in ⋯ More.
 */
@Component({
  selector: 'app-car-shopper',
  standalone: true,
  imports: [FormsModule, ProxiedArtworkDirective],
  templateUrl: './car-shopper.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./car-shopper.component.css'],
})
export class CarShopperComponent implements OnInit, OnDestroy {
  /**
   * The shell. Reading it is the page's only source of state, and these
   * promises resume OUTSIDE change detection (this app runs zoneless — there is
   * no zone.js polyfill), so every method that sets state from a read ends in
   * `repaint()`. MEASURED on the deployed build (2026-11-15): the answers were
   * right while the page drew its initial values until somebody clicked.
   */
  private bridge = inject(NativeBridgeService);
  private profiles = inject(ProfileService);

  make = '';
  model = '';
  priceMax: number | null = null;
  milesMax: number | null = null;
  state = '';
  yearMin: number | null = null;
  yearMax: number | null = null;
  used: boolean | null = true;
  /** Where the search is centred, and how far out: the radius a watch needs. */
  zip = '';
  distance: number | null = null;
  /** Features, all closed lists (see BODY_STYLES). */
  bodyStyle = '';
  drivetrain = '';
  fuel = '';
  transmission = '';
  /** Trim / package, comma-separated (the API ORs them). */
  trim = '';
  /** Only cars whose own history reports no accidents. */
  noAccidents = false;

  /** vPIC's names, offered as suggestions so a typo does not spend a lookup.
   *  They come from the shell's cached copy, so the form works offline. */
  makes: string[] = [];
  models: string[] = [];
  /** The State field's closed list, and the two Year fields' years. A car
   *  search's other criteria are ceilings, which have no list to pick from. */
  readonly states = US_STATES;
  readonly years = buildYears();
  readonly bodyStyles = BODY_STYLES;
  readonly drivetrains = DRIVETRAINS;
  readonly fuels = FUELS;
  readonly transmissions = TRANSMISSIONS;
  readonly radii = RADII;
  readonly trimGuesses = TRIM_GUESSES;
  /** One sentence when vPIC's list is old or missing (never an error: a form
   *  with no suggestions is still a form). */
  vpicNote: string | null = null;
  /** Held in memory only: typed, POSTed to the shell, then cleared. */
  keyDraft = '';

  keySet = false;
  /** The PAID vehicle-history key. Its own state because it buys a different
   *  thing (an NMVTIS report, about a dollar a car) and is off until somebody
   *  opts in — About carries the same row, since a person looking for cars is
   *  already on this page. */
  historyKeySet = false;
  historyDraft = '';
  historyNote: string | null = null;
  /** Facebook: the app's own id/secret, then the person's sign-in. The status is
   *  the SHELL's answer and never carries the token; `facebookKnown` keeps "this
   *  build has no such command" apart from "no app is configured yet". */
  facebookDraftId = '';
  facebookDraftSecret = '';
  facebook: FacebookStatus | null = null;
  facebookKnown = true;
  facebookBusy = false;
  /** A check is in flight: two Graph calls, so the press has a state. */
  facebookVerifying = false;
  facebookNote: string | null = null;
  loading = false;
  error: string | null = null;
  result: CarSearch | null = null;

  /** The searches this profile kept, newest first. */
  saved: SavedCarSearch[] = [];
  /** False when the shell cannot say. An older build has no such command, and
   *  "nothing saved" would be a claim about a list nobody read. */
  savedKnown = true;
  savedNotice: string | null = null;
  /** The query behind the grid, so Keep stores the search that produced it. */
  private lastQuery: CarQuery | null = null;
  /** The kept search on screen, so Keep cannot store it a second time. */
  openedFromSaved: number | null = null;

  /** The searches that KEEP LOOKING, and what the open one has stored. */
  watches: CarWatch[] = [];
  /** False when the shell cannot answer: an older build has no watch command,
   *  and "nothing watched" would be a claim about a list nobody read. */
  watchesKnown = true;
  watchNotice: string | null = null;
  watchBusy = false;
  openWatchId: number | null = null;
  watchListings: WatchedCarListing[] = [];
  /** Factory sheets, per VIN. A paid endpoint, cached on disk shell-side: this
   *  map only saves a second IPC. */
  specs: Record<string, CarSpecs> = {};
  /** Why a car has no sheet (the plan does not include the endpoint, say). */
  specsError: Record<string, string> = {};
  specsBusy: string | null = null;
  /** The VIN whose Carfax report is being fetched right now. */
  carfaxBusy: string | null = null;
  /** The car whose whole profile is open under its row (the build sheet the
   *  decode gave, and the local model's read of it). One at a time: the table
   *  is meant to compare. */
  openDetailVin: string | null = null;
  /** The VIN the local model is being asked about right now. */
  analysisBusy: string | null = null;
  /** Why a car has no read (no model, a turn that timed out). */
  analysisError: Record<string, string> = {};
  /** The VIN whose factory window sticker is being fetched right now. */
  stickerBusy: string | null = null;
  /** The VIN whose PAID history record is being bought right now. */
  historyBusy: string | null = null;
  /** Why a car has no history record (no key, no credit, a provider that
   *  refused). The shell's own sentence, not a generic failure. */
  historyError: Record<string, string> = {};

  /** The seller's picture: the VIN being fetched, why one failed, and the
   *  local URLs the <img> tags read (resolved once per photo). */
  photoBusy: string | null = null;
  photoError: Record<string, string> = {};
  photoUrls: Record<string, string> = {};
  /** The VIN whose picture the vision model is reading right now. */
  visionBusy: string | null = null;
  visionError: Record<string, string> = {};
  /** The whole-list read: one press, a drain in the shell, and this page's own
   *  account of how far it has got. */
  visionDrain: CarVisionProgress | null = null;
  private visionPoll: number | null = null;
  /** The picture-ONLY sweep: one press keeps every stored car's seller photo
   *  with no model turn, and the page polls the count while it runs. */
  photosDrain: {
    running: boolean;
    done: number;
    total: number;
    kept: number;
    atMs: number;
    title: string | null;
  } | null = null;
  private photosPoll: number | null = null;

  /** Documents filed against each car (the CARFAX report, the window sticker, a
   *  brochure), loaded when a car's panel is opened. The TEXT is what matters:
   *  a listing never says the body style, the real owner count or the options. */
  docsByVin: Record<string, import('../../models/car-shopper.model').CarDocs> = {};
  /** The VIN whose files are being filed right now. */
  docsBusy: string | null = null;
  docsError: Record<string, string> = {};
  /** A folder a person typed, and the files a scan could not place. */
  importDir = '';
  importBusy = false;
  importSkipped: Array<{ name: string; reason: string }> = [];
  /** A folder being dropped on a car: which row is the target, which is being
   *  filed, and what the shell made of each file. */
  dropOver: string | null = null;
  dropBusy: string | null = null;
  dropResults: Record<string, import('../../models/car-shopper.model').CarImport> = {};
  /** What the documents and pictures established, per VIN. */
  derived: Record<string, import('../../models/car-shopper.model').CarDerived> = {};
  /** The word(s) asked of EVERY attribute this machine knows about a car: the
   *  listing's own fields, the free VIN decode, and what the documents, the
   *  vision model and the evidence pass established. A watch's criteria are
   *  fixed when it is created, so this is how a car is found by something the
   *  form was never set up for. */
  attributeQuery = '';
  /** The words a link or a remote asked for before the table existed. */
  private attributeOnLoad = '';
  /** The searchable RECORD per VIN, built once per load: change detection
   *  re-reads the table several times a frame and a hundred cars must not be
   *  re-joined. Kept as labelled LINES rather than one string so a press can
   *  answer which part of the car’s record said it. */
  private attributeRecords = new Map<string, CarAttributeLine[]>();
  /** The VIN whose evidence a model is reading right now. */
  evidenceBusy: string | null = null;
  evidenceError: Record<string, string> = {};
  /** How many pictures this machine holds per VIN (the primary one is not the
   *  whole gallery). */
  photoCount: Record<string, number> = {};

  /** The shortlist the person picked, and what the model said about it. A
   *  comparison is held in memory only: it is about a moment. */
  compareVins: string[] = [];
  compareBusy = false;
  compareError: string | null = null;
  comparison: CarComparison | null = null;

  ngOnInit(): void {
    this.restoreFactSort();
    // A question can arrive before this page paints: the TV has no keyboard, so
    // the dictation box (or a link) hands the words over as an event / `?q=`.
    if (typeof window !== 'undefined') {
      window.addEventListener('voice-car-attribute', this.onVoiceCarAttribute as EventListener);
    }
    void this.openPage();
  }

  /** The page's opening reads, and then ONE repaint.
   *
   * MEASURED on a LAN tab against the deployed build (2026-11-15): every read
   * landed with the right answer — `car_key_get: true`, the watch row, the vPIC
   * makes — and the page still drew its initial values ("Add your Auto.dev API
   * key", no watches) until somebody clicked on it, because these continuations
   * run outside the zone the component was created in. A page that only tells
   * the truth after a click is a page that is wrong when it is read, so it asks
   * for the check itself. */
  private async openPage(): Promise<void> {
    const asked = (this.route?.snapshot.queryParamMap.get('q') ?? '').trim();
    if (asked) this.attributeOnLoad = asked;
    await Promise.all([
      this.readKey(),
      this.readHistoryKey(),
      this.refreshFacebook(),
      this.loadSaved(),
      this.loadStarred(),
      this.loadMakes(),
    ]);
    await this.loadWatches();
    if (this.attributeOnLoad) await this.openAttributeQuery(this.attributeOnLoad);
    this.repaint();
  }

  /** Draw what the reads landed.
   *
   *  These continuations run OUTSIDE the Angular zone this component was
   *  created in, so Angular never learns the fields changed; a zone run is what
   *  tells it, and it is also the one form that cannot fight a check already in
   *  flight (a direct `detectChanges()` here threw NG0100 in the unit suite).
   *  Never the reason a page fails: a view that is gone is simply left alone. */
  private repaint(): void {
    try {
      this.zone.run(() => this.cdr.markForCheck());
    } catch {
      /* destroyed */
    }
  }

  /** The query string this page was opened with, when the shell can answer it. */
  private readonly route = inject(ActivatedRoute, { optional: true });

  /** Used by `repaint`: this page's opening reads resolve outside the zone. */
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly zone = inject(NgZone);

  /** A spoken question, from the TV's dictation box: `voice-control.service`
   *  sends the words here instead of looking for a command keyword, because a
   *  kiosk has no keyboard to type them into. */
  private readonly onVoiceCarAttribute = (event: Event): void => {
    const text = ((event as CustomEvent<{ text?: string }>).detail?.text ?? '').trim();
    if (!text) return;
    void this.openAttributeQuery(text);
  };

  /**
   * Narrow a watch table to the words asked — by a link (`/cars?q=crew cab`) or
   * by the remote's dictation (the event above). No lookup and no model turn:
   * every word comes from a record already on this machine.
   *
   * The table it opens is the watch that ANSWERS the words (a bounded scan of
   * the stored lists, which are local), because landing on a list holding none
   * of them reads as a broken search — and somebody on the sofa cannot go
   * looking through three other tables for the car they just described.
   */
  async openAttributeQuery(text: string): Promise<void> {
    const words = text.replace(/\s+/g, ' ').trim();
    if (!words) return;
    let chosen = this.watches[0]?.id ?? null;
    let best = -1;
    for (const row of this.watches.slice(0, ATTRIBUTE_WATCH_SCAN)) {
      const rows = (await this.bridge.carWatchListings(row.id, false)) ?? [];
      const hits = rows.filter(
        (item) => !!item && !item.goneMs && this.matchesAttributeFor(item, words),
      ).length;
      if (hits > best) {
        best = hits;
        chosen = row.id;
      }
    }
    // An ASKED question outranks a remembered filter: the words came with the
    // request, so restoring yesterday's would answer a different one.
    this.filtersRestored = true;
    this.attributeQuery = words;
    if (chosen === null) {
      this.watchNotice = 'No watch has stored a car yet — search, then watch the search.';
      return;
    }
    if (this.openWatchId !== chosen) {
      this.openWatchId = chosen;
      await this.loadWatchListings(chosen);
    }
    // Set again AFTER the load: the first `loadWatchListings` restores the saved
    // filter, which would otherwise overwrite the words just asked for.
    this.attributeQuery = words;
    this.persistFilters();
    this.repaint();
  }

  /** Whether this car answers the question in the box. Every word has to be in
   *  the car's own record, so "crew tow" is an AND rather than either one. */
  matchesAttribute(item: WatchedCarListing): boolean {
    return this.matchesAttributeFor(item, this.attributeQuery);
  }

  /** The same rule for words that are not in the box yet — a question arriving
   *  from a link or the remote, before the table it narrows is open. */
  private matchesAttributeFor(item: WatchedCarListing, query: string): boolean {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const text = this.attributeText(item);
    return words.every((word) => text.includes(word));
  }

  get isNative(): boolean {
    return this.bridge.isNative;
  }

  async readKey(): Promise<void> {
    this.keySet = (await this.bridge.carKeyGet()) ?? false;
    this.repaint();
  }

  /** What the shell knows about the Facebook account. A shell that cannot answer
   *  is reported as such: "nobody is signed in" would be a claim about a
   *  question nobody asked. */
  async refreshFacebook(): Promise<void> {
    const status = await (this.bridge.facebookStatus?.() ?? Promise.resolve(null));
    this.facebookKnown = status !== null && status !== undefined;
    this.facebook = status ?? null;
    this.repaint();
  }

  /** The app's OWN Meta credentials. Both are needed: an app id with no secret
   *  cannot exchange a code, so a half-stored pair would be a button that only
   *  fails — which is why an empty answer clears both. */
  async saveFacebookApp(): Promise<void> {
    const appId = this.facebookDraftId.trim();
    const secret = this.facebookDraftSecret.trim();
    if (!appId || !secret) {
      this.facebookNote = 'Both the Facebook app ID and the app secret are needed.';
      return;
    }
    const saved = await (this.bridge.facebookAppSet?.(appId, secret) ?? Promise.resolve(null));
    this.facebookNote =
      saved === null
        ? (this.bridge.lastFacebookError ?? 'This build cannot store a Facebook app.')
        : saved
          ? 'Facebook app saved — the sign-in button is ready.'
          : 'Those credentials were not stored.';
    if (saved === true) {
      this.facebookDraftId = '';
      this.facebookDraftSecret = '';
    }
    await this.refreshFacebook();
  }

  async clearFacebookApp(): Promise<void> {
    const cleared = await (this.bridge.facebookAppSet?.(null, null) ?? Promise.resolve(null));
    this.facebookNote =
      cleared === null ? 'This build cannot clear the Facebook app.' : 'Facebook app removed.';
    await this.refreshFacebook();
  }

  /** One press. On a page that IS the screen — a browser kiosk, whose Chromium
   *  paints the box's own `http://127.0.0.1:8780` — the shell has no desktop
   *  browser to launch (it runs with no DISPLAY and cage shows one window), so
   *  this window shows the consent page itself and the callback page brings it
   *  back to `/cars`. Elsewhere the shell opens the OS browser and this waits
   *  for it, which is why the two halves answer differently. */
  async signInFacebook(): Promise<void> {
    this.facebookBusy = true;
    try {
      if (isLanClient()) {
        const began = await (this.bridge.facebookBegin?.(`${location.origin}/cars`) ??
          Promise.resolve(null));
        if (!began) {
          this.facebookNote =
            this.bridge.lastFacebookError ?? 'This build cannot start a Facebook sign-in.';
          return;
        }
        this.facebookNote =
          'Facebook’s page replaces this one until you approve it, then it brings you back here.';
        this.goToConsent(began.authorizeUrl);
        return;
      }
      this.facebookNote = 'Finish the sign-in in the browser that just opened.';
      const status = await (this.bridge.facebookSignIn?.() ?? Promise.resolve(null));
      if (!status) {
        this.facebookNote =
          this.bridge.lastFacebookError ?? 'This build cannot sign in to Facebook.';
        return;
      }
      this.facebookKnown = true;
      this.facebook = status;
      this.facebookNote = status.signedIn
        ? `Signed in as ${status.account?.name || 'your Facebook account'}.`
        : (status.note ?? 'Facebook did not finish the sign-in, and nothing was stored.');
    } finally {
      this.facebookBusy = false;
    }
  }

  /** Leaving the page is the POINT of the kiosk press, so the navigation is its
   *  own method: a unit test stubs it and keeps the harness on the page. */
  goToConsent(url: string): void {
    try {
      location.assign(url);
    } catch {
      /* a harness without navigation */
    }
  }

  /** Ask Meta whether the stored session still works.
   *
   *  This is the token's whole job. It also refreshes the name, the picture and
   *  the expiry from Meta's own answer, so a look-aside avatar URL that has been
   *  re-signed replaces the stale one and the About page's renewal line stops
   *  quoting a month-old stamp. A refusal PRUNES the token shell-side, so the
   *  page repaints into "was signed in, token expired" rather than claiming a
   *  session that no longer works. */
  async verifyFacebook(): Promise<void> {
    this.facebookVerifying = true;
    try {
      const status = await (this.bridge.facebookVerify?.() ?? Promise.resolve(null));
      if (!status) {
        this.facebookNote =
          this.bridge.lastFacebookError ?? 'This build cannot check the Facebook session.';
        await this.refreshFacebook();
        return;
      }
      this.facebookKnown = true;
      this.facebook = status;
      // ONE sentence for the press, shared with About's row: two pages that
      // describe the same check differently is how a person stops believing
      // either of them.
      this.facebookNote = facebookVerifySentence(status);
    } finally {
      this.facebookVerifying = false;
    }
  }

  async signOutFacebook(): Promise<void> {
    const cleared = await (this.bridge.facebookSignOut?.() ?? Promise.resolve(null));
    this.facebookNote =
      cleared === null ? 'This build cannot sign out of Facebook.' : 'Signed out of Facebook.';
    await this.refreshFacebook();
  }

  /** Marketplace is a HAND-OFF, not an import: no app may read its listings, so
   *  the words go to the browser the person just signed in with. */
  openMarketplace(): void {
    const asked = this.attributeQuery.trim();
    const words =
      asked ||
      [this.lastQuery?.make, this.lastQuery?.model]
        .filter((part) => !!part && !!part.trim())
        .join(' ');
    void this.bridge.openExternal(marketplaceUrlFor(words));
  }

  /** One watch's cars, handed to the browser that CAN read Marketplace. The
   *  words are its own filters (make/model/trim/drive/fuel), never the shell's
   *  sentence: a price and a radius are not words a seller typed. */
  openWatchMarketplace(row: CarWatch, event?: Event): void {
    event?.stopPropagation();
    void this.bridge.openExternal(marketplaceUrlFor(marketplaceQueryFor(row)));
  }

  /** The makes behind the Make field. NHTSA vPIC: no key, no Auto.dev call. */
  async loadMakes(): Promise<void> {
    const list = await this.bridge.carVpicMakes();
    this.makes = list?.names ?? [];
    this.vpicNote = list?.note ?? null;
  }

  /** Models follow the make (and the newest year, when one is set), because
   *  a 1998 Civic and a 2024 Civic are not the same list. A model picked for
   *  the previous make is dropped: it is not in the new list, and a select
   *  holding a value it no longer offers looks empty while still filtering. */
  async onMakeChange(): Promise<void> {
    this.models = [];
    this.model = '';
    const make = this.make.trim();
    if (!make) return;
    const list = await this.bridge.carVpicModels(make, this.yearMax ?? this.yearMin ?? null);
    this.models = list?.names ?? [];
    this.vpicNote = list?.note ?? this.vpicNote;
    this.repaint();
  }

  /** The field's value goes straight to the shell; the page keeps nothing. */
  async saveKey(): Promise<void> {
    const draft = this.keyDraft.trim();
    if (!draft) {
      this.error = 'Paste the Auto.dev key first — it is under your account’s API keys.';
      return;
    }
    const configured = await this.bridge.carKeySet(draft);
    if (configured === null) {
      this.error = 'This build cannot store the key — the shell has no car-shopper command.';
      return;
    }
    this.keySet = configured;
    this.keyDraft = '';
    this.error = null;
  }

  async clearKey(): Promise<void> {
    await this.bridge.carKeySet(null);
    await this.readKey();
  }

  /** Whether the paid history key is set — the shell answers the state, never
   *  the key. Null means this build has no such command, which is worded as
   *  "cannot say" rather than as "no key". */
  async readHistoryKey(): Promise<void> {
    const status = await this.bridge.carHistoryKeyGet();
    this.historyKeySet = status?.configured === true;
    if (status === null) {
      this.historyNote = 'This build cannot say whether a history key is stored.';
    }
  }

  /** Save the VinAudit key. It buys ONE report per car, so the card says what it
   *  costs and nothing is bought until a key is here. */
  async saveHistoryKey(): Promise<void> {
    const draft = this.historyDraft.trim();
    if (!draft) {
      this.historyNote = 'Paste the VinAudit key first — About → Vehicle history key is where one is bought.';
      return;
    }
    const configured = await this.bridge.carHistoryKeySet(draft);
    if (configured === null) {
      this.historyNote = 'This build cannot store the key — the shell has no vehicle-history command.';
      return;
    }
    this.historyKeySet = configured;
    this.historyDraft = '';
    this.historyNote = configured
      ? 'Saved. A watch buys one report per car it keeps — “Paid history” on a car buys it now.'
      : null;
  }

  async clearHistoryKey(): Promise<void> {
    await this.bridge.carHistoryKeySet(null);
    this.historyNote = null;
    await this.readHistoryKey();
  }

  async search(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.error = null;
    const query = this.buildQuery();
    const result = await this.bridge.carSearch(query);
    this.loading = false;
    if (!result) {
      this.error =
        this.bridge.lastCarError ?? 'This build cannot run a car search — the shell has no such command.';
      return;
    }
    this.result = result;
    this.lastQuery = query;
    this.openedFromSaved = null;
    this.savedNotice = null;
  }

  /** The kept searches this profile holds. */
  async loadSaved(): Promise<void> {
    const rows = await this.bridge.carSavedList();
    if (rows === null) {
      this.savedKnown = false;
      this.repaint();
      return;
    }
    this.saved = rows;
    this.repaint();
  }

  /** Keep the search on screen, with the cars it returned. No API call. */
  async saveThisSearch(): Promise<void> {
    if (!this.result || !this.lastQuery || this.openedFromSaved !== null) return;
    const kept = await this.bridge.carSavedSave(this.lastQuery, this.result);
    if (!kept) {
      this.savedNotice =
        this.bridge.lastCarSaveError ??
        'This build cannot keep a search — the shell has no such command.';
      return;
    }
    this.openedFromSaved = kept.id;
    this.savedNotice = `Kept “${kept.label}”`;
    this.saved = [kept, ...this.saved.filter((row) => row.id !== kept.id)];
  }

  /** Open a kept search: the snapshot, not a new query — so no lookup. */
  openSaved(row: SavedCarSearch): void {
    this.error = null;
    this.lastQuery = row.query;
    this.openedFromSaved = row.id;
    this.savedNotice = null;
    this.result = {
      listings: row.listings,
      total: null,
      query: row.queryText,
      callsToday: 0,
      dailyCap: 0,
      note: `kept ${this.when(row.savedMs)} — opening it spends no Auto.dev lookup`,
    };
  }

  async removeSaved(row: SavedCarSearch, event?: Event): Promise<void> {
    event?.stopPropagation();
    const removed = await this.bridge.carSavedDelete(row.id);
    if (removed === null) {
      this.savedNotice = 'This build cannot remove a kept search.';
      return;
    }
    this.saved = this.saved.filter((entry) => entry.id !== row.id);
    this.savedNotice = removed ? 'Removed' : 'That search was already gone';
    if (this.openedFromSaved === row.id) this.openedFromSaved = null;
  }

  /** The form, as the shell reads it. One place, so a search and a watch can
   *  never disagree about what was asked for. */
  private buildQuery(): CarQuery {
    const trimmed = (value: string) => (value.trim() ? value.trim() : null);
    return {
      make: trimmed(this.make),
      model: trimmed(this.model),
      yearMin: this.yearMin || null,
      yearMax: this.yearMax || null,
      priceMax: this.priceMax || null,
      milesMax: this.milesMax || null,
      state: trimmed(this.state),
      used: this.used,
      zip: trimmed(this.zip),
      distance: this.distance || null,
      bodyStyle: trimmed(this.bodyStyle),
      drivetrain: trimmed(this.drivetrain),
      fuel: trimmed(this.fuel),
      transmission: trimmed(this.transmission),
      trim: trimmed(this.trim),
      noAccidents: this.noAccidents || null,
      limit: 24,
    };
  }

  /** What the listing's own history says. A missing report is NOT a clean car
   *  — the API carries no title status either, which is what the link is for. */
  history(row: CarListing): string {
    const owners = row.ownerCount
      ? ` · ${row.ownerCount} owner${row.ownerCount === 1 ? '' : 's'}`
      : row.oneOwner
        ? ' · one owner'
        : '';
    if (row.accidents === true) {
      const count = row.accidentCount ?? 0;
      return `${count > 0 ? `${count} accident${count === 1 ? '' : 's'}` : 'accidents'} reported${owners}`;
    }
    if (row.accidents === false) {
      return `no accidents reported${owners}`;
    }
    return 'history not reported — check the report';
  }

  /** What the car IS, in one line, from the decode the watch already fetched:
   *  engine, power, drive and body — the columns a person compares between two
   *  trucks. Empty when the decode has nothing worth saying. */
  specLine(item: WatchedCarListing): string {
    const facts = item.specs?.facts ?? [];
    const pick = (prefix: string): string | null => {
      const line = facts.find((entry) => entry.startsWith(prefix));
      const value = line ? line.slice(prefix.length).trim() : '';
      return value ? value : null;
    };
    const bits: string[] = [];
    const litres = pick('engine litres: ');
    const cylinders = pick('cylinders: ');
    if (litres) bits.push(`${litres}L${cylinders ? ` ${cylinders}-cyl` : ''}`);
    const power = pick('horsepower: ');
    if (power) bits.push(`${power} hp`);
    const drive = pick('drive: ');
    if (drive) bits.push(this.shortDrive(drive));
    const body = pick('body: ');
    if (body) bits.push(body.split('/')[0].trim());
    return bits.join(' · ');
  }

  /** The drive as three letters people use, or the manufacturer's words when
   *  they do not fit one of them. */
  private shortDrive(drive: string): string {
    const lower = drive.toLowerCase();
    if (lower.includes('all-wheel') || lower.includes('awd')) return 'AWD';
    if (lower.includes('4wd') || lower.includes('4-wheel')) return '4WD';
    if (lower.includes('front-wheel') || lower.includes('fwd')) return 'FWD';
    if (lower.includes('rear-wheel') || lower.includes('rwd')) return 'RWD';
    return drive;
  }

  /** Ask carfax.com once for this car's report. The shell stores the answer
   *  either way — a saved page, or the refusal and what to do instead — because
   *  the report itself needs JavaScript and will not download to a program. */
  async fetchCarfax(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    const url = item.listing.carfaxUrl;
    if (!url || this.carfaxBusy) return;
    this.carfaxBusy = item.listing.vin;
    const report = await this.bridge.carCarfaxFetch(item.listing.vin, url);
    this.carfaxBusy = null;
    if (!report) {
      this.watchNotice =
        this.bridge.lastCarfaxError ?? 'This build cannot fetch a Carfax report.';
      return;
    }
    item.carfax = report;
    this.watchNotice = report.ok
      ? `Carfax report saved for ${item.listing.title} (${Math.max(1, Math.round(report.bytes / 1024))} KB)`
      : report.note ?? 'Carfax did not send a report page.';
  }

  /** Ask for this car's ORIGINAL window sticker — the label it was sold with,
   *  which is where a listing's options actually come from. windowsticker.org is
   *  free and the shell keeps the PDF, so this spends no Auto.dev lookup. */
  async fetchSticker(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.stickerBusy) return;
    this.stickerBusy = item.listing.vin;
    const sticker = await this.bridge.carStickerFetch(item.listing.vin);
    this.stickerBusy = null;
    if (!sticker) {
      this.watchNotice =
        this.bridge.lastCarStickerError ?? 'This build cannot fetch a window sticker.';
      return;
    }
    item.sticker = sticker;
    this.watchNotice = sticker.saved
      ? `Window sticker saved for ${item.listing.title} (${Math.max(1, Math.round(sticker.bytes / 1024))} KB)`
      : sticker.note ?? 'No factory label for this VIN.';
  }

  /** A listing's price is not always a price.
   *
   * Auto.dev's price field sometimes carries the monthly payment instead: the
   * bench found a 2024 car listed at `399` with 17,622 miles. Under a thousand
   * dollars nothing this page can say about value is true, so the row flags it
   * and the shell refuses to rate it (`car_analysis` forces `unknown`). */
  priceSuspect(row: { price: number | null }): boolean {
    const price = row.price;
    return price !== null && price > 0 && price < 1000;
  }

  /** The sentence behind the flag, or null when the price is a price. */
  priceNote(row: { price: number | null }): string | null {
    if (!this.priceSuspect(row)) return null;
    return (
      `the listing says ${this.money(row.price ?? null)} — that cannot be a purchase price, so it ` +
      'is most likely a monthly payment; this car’s value cannot be judged from it'
    );
  }

  /** Buy one PAID vehicle-history record (NMVTIS) for this car.
   *
   * The only press on this page that costs money outside Auto.dev's listing
   * budget, so it is a press and never automatic — unless a key is set, in
   * which case a watch buys one per pass in the background. The shell stores
   * the record OR the refusal, so pressing again on the same car is free. */
  async fetchHistory(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.historyBusy) return;
    this.historyBusy = item.listing.vin;
    const record = await this.bridge.carHistoryFetch(item.listing.vin);
    this.historyBusy = null;
    if (!record) {
      this.historyError[item.listing.vin] =
        this.bridge.lastCarHistoryError ?? 'This build cannot buy a history record.';
      return;
    }
    item.history = record;
    delete this.historyError[item.listing.vin];
    this.watchNotice = record.ok
      ? `${record.providerLabel}: ${record.summary.join(' · ')}`
      : (record.note ?? `${record.providerLabel} did not send a record.`);
  }

  /** Open the factory label ITSELF, from the copy on this machine.
   *
   * A saved sticker is read over the shell's own loopback gateway (in the app's
   * browser window) or in the tab's own browser on a LAN client, so the label
   * opens even when windowsticker.org is unreachable — which is the point of
   * having kept it. The remote URL is only the fallback for a car whose copy
   * never landed. */
  async openSticker(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    const sticker = item.sticker;
    const local = sticker?.file ? await this.bridge.mediaFileUrl(sticker.file) : null;
    const target = local ?? sticker?.url ?? null;
    if (!target) {
      this.watchNotice = 'There is no label to open — no saved copy and no link for this car.';
      return;
    }
    if (await this.bridge.openInAppBrowser(target)) return;
    if (!(await this.bridge.openExternal(target))) {
      this.watchNotice = 'This build could not open the label.';
    }
  }

  /** Keep the seller's picture of this car. FREE — the URL came back with the
   *  search that stored the car, and the shell keeps only a body that really is
   *  an image, so a dealer's HTML error page cannot become the car's photo. */
  async fetchPhoto(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    const vin = item.listing.vin;
    const url = item.listing.photoUrl;
    if (!url) {
      this.photoError[vin] = 'this listing carries no picture';
      return;
    }
    if (this.photoBusy) return;
    this.photoBusy = vin;
    const photo = await this.bridge.carPhotoFetch(vin, url);
    this.photoBusy = null;
    if (!photo) {
      this.photoError[vin] =
        this.bridge.lastCarPhotoError ?? 'This build cannot keep a listing picture.';
      return;
    }
    item.photo = photo;
    delete this.photoError[vin];
    if (photo.file) void this.resolvePhoto(vin, photo.file);
    this.watchNotice = photo.note ?? 'The picture could not be kept.';
  }

  /** Ask the VISION model what the picture shows: condition and visible damage
   *  from one photograph, never a price and never reliability. One model turn. */
  async readPhoto(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    const vin = item.listing.vin;
    if (this.visionBusy) return;
    this.visionBusy = vin;
    const read = await this.bridge.carVisionRun(vin);
    this.visionBusy = null;
    if (!read) {
      this.visionError[vin] =
        this.bridge.lastCarVisionError ?? 'This build cannot read a picture.';
      return;
    }
    item.vision = read;
    delete this.visionError[vin];
    this.watchNotice = `${item.listing.title}: ${this.conditionWord(read.condition.rating)} · ${this.damageWord(read.damage.rating)}`;
  }

  /** Load what is filed under a car: its documents and their text, plus
   *  whatever the evidence already established. Both are reads — no model turn
   *  is spent by opening a panel. */
  async loadDocs(item: WatchedCarListing): Promise<void> {
    const vin = item.listing.vin;
    const docs = await this.bridge.carDocsGet(vin);
    if (!docs) {
      this.docsError[vin] = 'This build cannot file documents for a car.';
      return;
    }
    this.docsByVin = { ...this.docsByVin, [vin]: docs };
    item.docs = docs;
    delete this.docsError[vin];
    const derived = await this.bridge.carEnrichGet(vin);
    if (derived) {
      this.derived = { ...this.derived, [vin]: derived };
      this.attributeRecords.clear();
      item.enrich = derived;
    }
  }

  /** A documents panel was opened: read it once. `(toggle)` fires on the
   *  `<details>` itself, and a closing toggle must not re-read anything. */
  onDocsToggle(item: WatchedCarListing, event: Event): void {
    const panel = event.target as HTMLDetailsElement;
    if (!panel.open || this.docsByVin[item.listing.vin]) return;
    void this.loadDocs(item);
  }

  /** File the files a person picked. The PAGE reads them (the File API works in
   *  a LAN tab and in the shell alike) and sends the bytes, so one code path
   *  serves both shapes of the app — a shell-side dialog would exist on one. */
  async onDocsPicked(item: WatchedCarListing, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    const vin = item.listing.vin;
    if (!files.length) return;
    this.docsBusy = vin;
    const filed: string[] = [];
    const failed: string[] = [];
    for (const file of files) {
      const data = await this.readBase64(file);
      const doc = data ? await this.bridge.carDocsAttach(vin, file.name, data) : null;
      if (doc) filed.push(doc.name);
      else failed.push(`${file.name}: ${this.bridge.lastCarDocsError ?? 'not filed'}`);
    }
    this.docsBusy = null;
    input.value = '';
    if (filed.length) {
      this.watchNotice = `Filed ${filed.length} document(s) for ${item.listing.title}`;
      delete this.docsError[vin];
    } else {
      this.docsError[vin] = failed[0] ?? 'nothing was filed';
    }
    await this.loadDocs(item);
  }

  /** A file was dragged over a car's documents panel: say so, or a drop misses
   *  silently and files nothing. */
  onDocsDragOver(item: WatchedCarListing, event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.dropOver = item.listing.vin;
  }

  onDocsDragLeave(item: WatchedCarListing, event: DragEvent): void {
    event.preventDefault();
    if (this.dropOver === item.listing.vin) this.dropOver = null;
  }

  /** A folder (or a pile of files) was dropped on a car.
   *
   * Every file is filed by the VIN its OWN text or name carries — a Downloads
   * folder holds reports for fifteen cars — and this row's VIN is only the
   * fallback for a file that names none (a photo off a phone). The answer is
   * per file, so what could not be placed is named instead of vanishing, and a
   * document that landed on another car re-reads THAT car's row.
   */
  async onDocsDropped(item: WatchedCarListing, event: DragEvent): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    this.dropOver = null;
    const vin = item.listing.vin;
    const files = await this.collectDroppedFiles(event.dataTransfer?.items ?? null);
    if (!files.length) {
      this.docsError[vin] = 'nothing readable was dropped — PDFs and pictures only';
      return;
    }
    if (this.dropBusy) return;
    this.dropBusy = vin;
    const payload: Array<{ name: string; data: string }> = [];
    for (const file of files) {
      const data = await this.readBase64(file);
      if (data) payload.push({ name: file.name, data });
    }
    const report = payload.length ? await this.bridge.carDocsAttachMany(vin, payload) : null;
    this.dropBusy = null;
    if (!report) {
      this.docsError[vin] =
        this.bridge.lastCarDocsError ?? 'This build cannot file a dropped folder.';
      return;
    }
    this.dropResults = { ...this.dropResults, [vin]: report };
    delete this.docsError[vin];
    this.watchNotice = report.note ?? `Filed ${report.imported.length} file(s)`;
    const touched = new Set(report.imported.map((doc) => doc.vin).filter((value) => !!value));
    // The panel the files were dropped on re-reads whatever happened to them (a
    // failed filing still changes nothing, but a file that named THIS car did),
    // and so does every other row a file landed on.
    void this.loadDocs(item);
    for (const row of this.watchListings) {
      if (row !== item && touched.has(row.listing.vin)) void this.loadDocs(row);
    }
    if (touched.size) void this.loadFacts().then(() => this.repaint());
  }

  /** The files inside a drop, walking a dropped FOLDER.
   *
   * `dataTransfer.files` is empty for a folder in every browser, so the entries
   * are walked instead (depth-limited: a Downloads folder is not the whole
   * disk) and only PDFs and pictures are taken — the same filter the shell's
   * own folder import applies, so a stray `.ini` is never a "skip".
   */
  private async collectDroppedFiles(items: DataTransferItemList | null): Promise<File[]> {
    const usable = (name: string): boolean => /\.(pdf|jpe?g|png|webp)$/i.test(name);
    const out: File[] = [];
    const readBatch = (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> =>
      new Promise((resolve) => {
        reader.readEntries(
          (entries) => resolve(Array.from(entries)),
          () => resolve([]),
        );
      });
    const walk = async (entry: FileSystemEntry, depth: number): Promise<void> => {
      if (depth > 3 || out.length >= 60) return;
      if (entry.isFile) {
        const file = await new Promise<File | null>((resolve) => {
          (entry as FileSystemFileEntry).file(
            (value) => resolve(value),
            () => resolve(null),
          );
        });
        if (file && usable(file.name)) out.push(file);
        return;
      }
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      let batch = await readBatch(reader);
      while (batch.length) {
        for (const child of batch) await walk(child, depth + 1);
        batch = await readBatch(reader);
      }
    };
    const list: DataTransferItem[] = [];
    if (items) {
      for (let index = 0; index < items.length; index += 1) list.push(items[index]);
    }
    for (const item of list) {
      const entry = item.webkitGetAsEntry?.() ?? null;
      if (entry) {
        await walk(entry, 0);
        continue;
      }
      const file = item.getAsFile?.() ?? null;
      if (file && usable(file.name)) out.push(file);
    }
    return out;
  }

  /** Read the derived facts for the WHOLE watch table in one call, so the
   *  columns exist before anybody opens a panel. A shell that predates the
   *  batch read answers null and the panel's own read still fills a row in. */
  async loadFacts(): Promise<void> {
    const vins = this.watchListings.map((row) => row.listing.vin).filter((vin) => !!vin);
    if (!vins.length) return;
    const rows = await this.bridge.carEnrichGetMany(vins);
    if (!rows) return;
    const next = { ...this.derived };
    this.attributeRecords.clear();
    rows.forEach((row, index) => {
      if (row) next[vins[index]] = row;
    });
    this.derived = next;
  }

  /** The derived facts for a row, whether its panel was ever opened or not. */
  factsOf(item: WatchedCarListing): import('../../models/car-shopper.model').CarDerived | null {
    return this.derived[item.listing.vin] ?? item.enrich ?? null;
  }

  private valueOf(item: WatchedCarListing, name: string): string {
    const facts = this.factsOf(item);
    if (!facts) return '';
    return facts.attributes
      .filter((row) => row.name === name)
      .map((row) => row.value)
      .join(', ');
  }

  /** What the car IS, for the table: the body style when a document states it,
   *  else the size class. Empty until something has read it — a blank cell is
   *  the honest answer, never a guess from the model's trim. */
  shapeOf(item: WatchedCarListing): string {
    return this.valueOf(item, 'body_style') || this.valueOf(item, 'size_class');
  }

  cabOf(item: WatchedCarListing): string {
    return this.valueOf(item, 'cab');
  }

  driveOf(item: WatchedCarListing): string {
    return this.valueOf(item, 'drivetrain');
  }

  /** The equipment the evidence names, in one cell: three then "+N". */
  featuresOf(item: WatchedCarListing): string {
    const facts = this.factsOf(item);
    if (!facts) return '';
    const values = facts.attributes
      .filter((row) => row.name === 'feature')
      .map((row) => row.value);
    if (!values.length) return '';
    const head = values.slice(0, 3).join(', ');
    return values.length > 3 ? `${head} +${values.length - 3}` : head;
  }

  /** What the PHOTOGRAPHS settled, contradicted, or could not decide. */
  checksOf(item: WatchedCarListing): { confirmed: number; contradicted: number; unclear: number } {
    const counts = { confirmed: 0, contradicted: 0, unclear: 0 };
    for (const row of this.factsOf(item)?.checks ?? []) {
      if (row.verdict === 'confirmed') counts.confirmed += 1;
      else if (row.verdict === 'contradicted') counts.contradicted += 1;
      else counts.unclear += 1;
    }
    return counts;
  }

  /** The header the table is ordered by, and which way. In memory only: a
   *  reload comes back to the watch's own order, which is the order the walk
   *  found the cars in — the same reason the fact sort is the only choice that
   *  is remembered, and it says so on its own label. */
  sortColumn: CarSortColumn | null = null;
  sortDesc = false;

  /** A derived fact the table is SORTED by — "which of these is a crew cab" is
   *  the question a column raises, and with a dozen cars the answer has to be
   *  readable as a list. Matching cars go first; nothing is hidden, because the
   *  comparison against the others is why the table exists. */
  factSort = '';

  /** The options the table is NARROWED by, which is a different question from
   *  the one the fact sorter answers: a car survives only when it carries
   *  EVERY option chosen. In memory on purpose — a reload is a fresh look at
   *  the market, and a filter nobody remembers setting is a table that looks
   *  empty for no visible reason. */
  selectedOptions: string[] = [];

  /** Only the cars starred on this machine. */
  favoritesOnly = false;

  /** The VIN whose star is being written, so a slow shell cannot double-press. */
  favoriteBusy = '';

  /** The cars this profile starred, across EVERY watch: a star belongs to the
   *  car, so the shortlist is not kept inside whichever watch found it. */
  starredCars: import('../../models/car-shopper.model').StarredCar[] = [];

  /** Whether the shell could answer the favourites list at all — a build
   *  without the command says nothing rather than "nothing is starred". */
  starredKnown = false;

  /** The saved filter is applied into a table ONCE per page load: re-applying
   *  it after every re-read would resurrect a choice the person had cleared. */
  private filtersRestored = false;

  /** Labels of a VIN decode that read as an OPTION rather than as a fact about
   *  where the car was built ("drive: All-Wheel Drive" is one; "plant: TOLUCA"
   *  is not), so the panel is a shortlist of equipment rather than a dump of
   *  the whole decode. */
  private readonly optionLabels = new Set([
    'drive',
    'drivetrain',
    'engine',
    'fuel',
    'body',
    'body class',
    'cab',
    'series',
    'trim',
    'transmission',
    'seats',
  ]);

  /** Choose the fact the table is sorted by, and keep it for this profile.
   *  The question "which of these is a crew cab" outlives a reload, and two
   *  drivers on one box ask different questions — so the answer is stored per
   *  profile rather than as one setting for the machine. */
  pickFactSort(fact: string): void {
    this.factSort = fact;
    try {
      const raw = localStorage.getItem(FACT_SORT_KEY);
      const saved = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      const profile = this.profiles.activeProfileId();
      if (fact.trim()) saved[profile] = fact;
      else delete saved[profile];
      localStorage.setItem(FACT_SORT_KEY, JSON.stringify(saved));
    } catch {
      // Storage disabled or full: the choice still holds for this view.
    }
  }

  /** Bring back the fact this profile was last sorting by.
   *
   *  It is restored WITHOUT checking the loaded cars: the watch list may still
   *  be arriving, and a fact no car carries is a real answer ("0 of 12 say
   *  so") rather than a reason to forget what was asked. */
  private restoreFactSort(): void {
    // A choice already standing (set before the first render, or by a caller)
    // wins: init only brings back what a reload lost.
    if (this.factSort.trim()) return;
    try {
      const raw = localStorage.getItem(FACT_SORT_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<string, string>;
      this.factSort = saved[this.profiles.activeProfileId()] ?? '';
    } catch {
      this.factSort = '';
    }
  }

  /** Every fact the loaded cars carry, as sort options.
   *
   *  The values come from the SAME derived records the columns read, so a car
   *  can never be sorted by a fact the table does not show. Deduped
   *  case-insensitively (the model writes "Leather seats" and "leather seats"),
   *  short enough to read in a dropdown, and sorted so the list is stable
   *  between loads. */
  factChoices(): string[] {
    const seen = new Map<string, string>();
    for (const item of this.watchListings) {
      for (const row of this.factsOf(item)?.attributes ?? []) {
        const value = row.value.trim();
        if (!value || value.length > 42) continue;
        const key = value.toLowerCase();
        if (!seen.has(key)) seen.set(key, value);
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }

  /** Whether THIS car says the chosen fact (case and spacing ignored). */
  hasFact(item: WatchedCarListing): boolean {
    const wanted = this.factSort.trim().toLowerCase();
    if (!wanted) return false;
    return (this.factsOf(item)?.attributes ?? []).some(
      (row) => row.value.trim().toLowerCase() === wanted,
    );
  }

  /** Every option THIS car carries, from what the row already knows: the facts
   *  a document or the model established, the trim the listing spells, and the
   *  free VIN decode's own build lines. No request and no model turn, so a box
   *  whose documents have not been read yet still has a list to choose from. */
  optionsOf(item: WatchedCarListing): string[] {
    const seen = new Map<string, string>();
    const add = (value: string | null | undefined): void => {
      const text = (value ?? '').replace(/\s+/g, ' ').trim();
      // A value nobody can read in a dropdown, a bare model year, and a
      // sentence out of a report are not options.
      if (!text || text.length > 42 || /^\d{4}$/.test(text)) return;
      const key = text.toLowerCase();
      if (!seen.has(key)) seen.set(key, text);
    };
    for (const row of this.factsOf(item)?.attributes ?? []) add(row.value);
    add(item.listing.trim);
    for (const fact of item.specs?.facts ?? []) {
      const split = fact.indexOf(':');
      if (split < 1) continue;
      if (!this.optionLabels.has(fact.slice(0, split).trim().toLowerCase())) continue;
      add(fact.slice(split + 1));
    }
    return [...seen.values()];
  }

  /** The options the LOADED cars actually carry, each with how many of them do.
   *
   *  Counted from the rows themselves, so the control can never offer a choice
   *  that empties the table, and the count is the answer to "is this worth
   *  pressing". Commonest first, then alphabetically, so the list is stable
   *  between loads. */
  optionChoices(): Array<{ value: string; count: number }> {
    const counts = new Map<string, { value: string; count: number }>();
    for (const item of this.watchListings) {
      for (const option of this.optionsOf(item)) {
        const key = option.toLowerCase();
        const row = counts.get(key);
        if (row) row.count += 1;
        else counts.set(key, { value: option, count: 1 });
      }
    }
    return [...counts.values()].sort(
      (a, b) => b.count - a.count || a.value.localeCompare(b.value),
    );
  }

  isOptionChosen(value: string): boolean {
    const key = value.toLowerCase();
    return this.selectedOptions.some((row) => row.toLowerCase() === key);
  }

  /** A car survives the filter only when it carries EVERY option chosen: "a
   *  crew cab with a tow package" is a question one option cannot answer. */
  hasSelectedOptions(item: WatchedCarListing): boolean {
    if (!this.selectedOptions.length) return true;
    const carried = new Set(this.optionsOf(item).map((value) => value.toLowerCase()));
    return this.selectedOptions.every((value) => carried.has(value.toLowerCase()));
  }

  toggleOption(value: string): void {
    this.selectedOptions = this.isOptionChosen(value)
      ? this.selectedOptions.filter((row) => row.toLowerCase() !== value.toLowerCase())
      : [...this.selectedOptions, value];
    this.persistFilters();
  }

  clearOptions(): void {
    this.selectedOptions = [];
    this.persistFilters();
  }

  /** Both filters off, for the sentence that says the table is empty. */
  clearFilters(): void {
    this.selectedOptions = [];
    this.favoritesOnly = false;
    this.attributeQuery = '';
    this.persistFilters();
  }

  /** "MPG and Tow package" — the options in the sentence that says what hid
   *  the other cars. */
  optionWords(): string {
    const rows = this.selectedOptions;
    if (rows.length <= 1) return rows[0] ?? '';
    return `${rows.slice(0, -1).join(', ')} and ${rows[rows.length - 1]}`;
  }

  /** How many cars in the loaded table this profile has starred. */
  favoriteCount(): number {
    return this.watchListings.filter((item) => item.favorite).length;
  }

  toggleFavoritesOnly(): void {
    this.favoritesOnly = !this.favoritesOnly;
    this.persistFilters();
  }

  /** Everything this machine can say about a car, as one searchable string.
   *
   *  The listing's own fields, every line of the free VIN decode, and the facts
   *  the evidence pass wrote down (with the source that said them) — including
   *  ones it called INFERRED, because hiding those from a search hides the only
   *  answer a listing without documents has. Nothing here is a request: the
   *  whole string is records already on this machine. */
  private attributeRecord(item: WatchedCarListing): CarAttributeLine[] {
    const cached = this.attributeRecords.get(item.listing.vin);
    if (cached) return cached;
    const lines: CarAttributeLine[] = [];
    const add = (label: string, text: string | null | undefined): void => {
      const words = (text ?? '').replace(/\s+/g, ' ').trim();
      if (!words) return;
      lines.push({ label, text: words, lower: words.toLowerCase() });
    };
    // The listing’s OWN words first, so a match the seller wrote is explained
    // by the seller rather than by a model’s read of the car.
    add('the listing', item.listing.title);
    add('the listing', item.listing.trim);
    add('the seller', item.listing.dealer);
    add('the seller', [item.listing.city, item.listing.state].filter(Boolean).join(', '));
    add('the VIN', item.listing.vin);
    for (const fact of item.specs?.facts ?? []) add('the free VIN decode', fact);
    const facts = this.factsOf(item);
    for (const row of facts?.attributes ?? []) {
      // The SOURCE is in the label AND in the line, so a word answered by
      // “Tow package” says which document said it — and an inferred fact says so.
      add(`the evidence (${row.source || 'a document'})`, `${row.name} ${row.value} ${row.source}`);
    }
    for (const row of facts?.checks ?? []) {
      add('a photo check', `${row.feature} ${row.verdict} ${row.note}`);
    }
    for (const line of item.vision?.equipmentSeen ?? []) add('a picture of the car', line);
    for (const line of item.vision?.observations ?? []) add('a picture of the car', line);
    for (const line of item.history?.summary ?? []) add('the history report', line);
    this.attributeRecords.set(item.listing.vin, lines);
    return lines;
  }

  /** Everything this machine can say about a car, as one searchable string. */
  attributeText(item: WatchedCarListing): string {
    return this.attributeRecord(item)
      .map((line) => line.lower)
      .join(' ');
  }

  /** WHICH part of the car’s own record answered each word in the box.
   *
   *  The search is an AND, so a surviving row has to be explainable word by
   *  word: without this a person asks for “crew tow”, one row stays, and nothing
   *  on screen says the tow package was INFERRED from a sticker rather than
   *  stated in a report. Each word names up to three lines that carry it, in
   *  the order `attributeRecord` built them. No request, no model turn. */
  attributeHits(item: WatchedCarListing): Array<{ word: string; lines: CarAttributeLine[] }> {
    const words = [...new Set(this.attributeQuery.toLowerCase().split(/\s+/).filter(Boolean))];
    if (!words.length) return [];
    const record = this.attributeRecord(item);
    return words.map((word) => ({
      word,
      lines: record.filter((line) => line.lower.includes(word)).slice(0, 3),
    }));
  }

  /** How many of the loaded cars answer it — the sentence beside the box. */
  attributeMatchCount(): number {
    if (!this.attributeQuery.trim()) return this.watchListings.length;
    return this.watchListings.filter((item) => this.matchesAttribute(item)).length;
  }

  onAttributeQuery(value: string): void {
    this.attributeQuery = value;
    this.persistFilters();
  }

  /** The vocabulary these cars actually carry, as suggestions: a person cannot
   *  guess that the evidence pass wrote "Tow package" rather than "trailer
   *  hitch", and a search that has to guess its own words is not usable. */
  attributeSuggestions(): string[] {
    const seen = new Map<string, string>();
    const add = (value: string | null | undefined): void => {
      const text = (value ?? '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 42 || /^\d{4}$/.test(text) || /^[\d.,]+$/.test(text)) return;
      const key = text.toLowerCase();
      if (!seen.has(key)) seen.set(key, text);
    };
    for (const item of this.watchListings) {
      const facts = this.factsOf(item);
      for (const row of facts?.attributes ?? []) add(row.value);
      for (const row of facts?.checks ?? []) add(row.feature);
      for (const line of item.vision?.equipmentSeen ?? []) add(line);
      for (const fact of item.specs?.facts ?? []) {
        const split = fact.indexOf(':');
        if (split > 0) add(fact.slice(split + 1));
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b)).slice(0, 240);
  }

  /** The filter this profile left behind, restored into the table it narrows.
   *
   *  A choice this watch cannot HONOUR is dropped rather than kept: the option
   *  was about cars another watch holds, and keeping it here would empty a
   *  table for a reason no checkbox on screen explains. The same goes for the
   *  stars chip when this list holds no starred car. */
  applySavedFilters(): void {
    try {
      const raw = localStorage.getItem(WATCH_FILTER_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<
        string,
        { options?: string[]; favoritesOnly?: boolean; text?: string }
      >;
      const entry = saved[this.profiles.activeProfileId()];
      if (!entry) return;
      const offered = new Map(
        this.optionChoices().map((row) => [row.value.toLowerCase(), row.value] as const),
      );
      const kept: string[] = [];
      for (const value of entry.options ?? []) {
        const real = offered.get(String(value).toLowerCase());
        if (real && !kept.some((row) => row.toLowerCase() === real.toLowerCase())) kept.push(real);
      }
      this.selectedOptions = kept;
      this.favoritesOnly = !!entry.favoritesOnly && this.favoriteCount() > 0;
      // A QUESTION is always restored: it cannot empty a table a person did not
      // narrow, and the sentence beside the box says when nothing matches.
      this.attributeQuery = (entry.text ?? '').trim();
    } catch {
      // Unreadable storage is NO filter — never a table narrowed for a reason
      // nothing on screen can show.
    }
  }

  /** Keep the filter beside the fact sort, per profile: a reader shopping for
   *  one equipment list should not choose it again on every page load. */
  persistFilters(): void {
    try {
      const raw = localStorage.getItem(WATCH_FILTER_KEY);
      const saved = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      saved[this.profiles.activeProfileId()] = {
        options: this.selectedOptions,
        favoritesOnly: this.favoritesOnly,
        text: this.attributeQuery,
      };
      localStorage.setItem(WATCH_FILTER_KEY, JSON.stringify(saved));
    } catch {
      // Storage disabled or full: the choice still holds for this view.
    }
  }

  /** The cars starred on this machine, across every watch. */
  async loadStarred(): Promise<void> {
    const rows = await this.bridge.carFavoritesList(this.profiles.activeProfileId());
    if (rows === null) {
      this.starredKnown = false;
      this.repaint();
      return;
    }
    this.starredKnown = true;
    // A car a pass no longer finds is REMOVED, not drawn greyed out: a shortlist
    // is a list of cars to look at.
    this.starredCars = rows.filter((row) => !row.car.goneMs);
    this.repaint();
  }

  /** Open the watch a starred car came from, so the row lands where it can be
   *  compared with the rest of that list. */
  async openStarred(row: import('../../models/car-shopper.model').StarredCar): Promise<void> {
    if (this.openWatchId === row.watchId) return;
    const watch = this.watches.find((entry) => entry.id === row.watchId);
    if (watch) await this.openWatched(watch);
  }

  /** Un-star a car from the shortlist. The star is the same one the table's own
   *  button writes, so the row leaves the shortlist and the open table follows
   *  the press rather than going stale beside it. */
  async unstarStarred(
    row: import('../../models/car-shopper.model').StarredCar,
    event?: Event,
  ): Promise<void> {
    event?.stopPropagation();
    await this.toggleFavorite(row.car, event);
    const local = this.watchListings.find((item) => item.listing.vin === row.car.listing.vin);
    if (local) local.favorite = row.car.favorite;
  }

  /** Star or un-star one car. The star answers the press at once and is put
   *  back if the shell cannot keep it, because a favourite that silently did
   *  not save is worse than one that visibly failed. */
  async toggleFavorite(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    const vin = item.listing.vin;
    if (!vin || this.favoriteBusy === vin) return;
    const next = !item.favorite;
    this.favoriteBusy = vin;
    item.favorite = next;
    const stored = await this.bridge.carFavoriteSet(
      this.profiles.activeProfileId(),
      vin,
      next,
    );
    this.favoriteBusy = '';
    if (stored === null) {
      item.favorite = !next;
      this.watchNotice = this.bridge.lastCarWatchError ?? 'This build cannot keep a favourite.';
      return;
    }
    item.favorite = stored;
    // Un-starring the last car while the filter is on would leave a table with
    // no way back to the rest of the list.
    if (!this.favoriteCount()) this.favoritesOnly = false;
    this.persistFilters();
    // The shortlist above the watches is the same fact, read across every
    // watch, so a press here has to reach it. One local query, no lookup.
    await this.loadStarred();
  }

  /** The table's rows: the header the reader pressed orders them, and the cars
   *  that have the chosen fact still lead (a stable sort, so each half is in
   *  the column's order and nothing shuffles on an unrelated read).
   *
   *  Both at once is deliberate and the fact control says so on its own label
   *  ("Cars that have … · first in the table"): the dropdown narrows the
   *  QUESTION, and the header answers it in order. */
  watchRows(): WatchedCarListing[] {
    // The FILTER first: the options chosen and the favourites chip decide which
    // cars are in the table at all, and only then does a column decide how they
    // read. A sort cannot hide a car, and a filter is not an order.
    let narrowed = this.watchListings;
    // A listing the market no longer has is REMOVED rather than drawn dimmed,
    // whatever shell answered: the table is cars to look at.
    narrowed = narrowed.filter((item) => !item.goneMs);
    if (this.favoritesOnly) narrowed = narrowed.filter((item) => item.favorite);
    if (this.attributeQuery.trim()) {
      narrowed = narrowed.filter((item) => this.matchesAttribute(item));
    }
    if (this.selectedOptions.length) {
      narrowed = narrowed.filter((item) => this.hasSelectedOptions(item));
    }
    const rows = [...narrowed];
    const column = this.sortColumn;
    if (column) rows.sort((a, b) => this.compareRows(a, b, column));
    if (this.factSort.trim()) {
      rows.sort((a, b) => Number(this.hasFact(b)) - Number(this.hasFact(a)));
    }
    return rows;
  }

  /** Sort the table by a header. The first press takes the column's natural
   *  order, the second flips it, and a third flips it back — no hidden
   *  "unsorted" state, which nobody can see and everybody has to discover. */
  toggleSort(column: CarSortColumn): void {
    if (this.sortColumn === column) {
      this.sortDesc = !this.sortDesc;
      return;
    }
    this.sortColumn = column;
    this.sortDesc = SORT_DESC_FIRST.has(column);
  }

  /** What the header tells a screen reader: `aria-sort` takes these three
   *  words and nothing else. */
  sortState(column: CarSortColumn): 'ascending' | 'descending' | 'none' {
    if (this.sortColumn !== column) return 'none';
    return this.sortDesc ? 'descending' : 'ascending';
  }

  /** The header's arrow: empty until this column is the one sorting. */
  sortMark(column: CarSortColumn): string {
    if (this.sortColumn !== column) return '';
    return this.sortDesc ? '▼' : '▲';
  }

  /** What the header reads as to a screen reader and in its tooltip, so the
   *  arrow is not the only thing saying which way the column points. */
  sortTitle(column: CarSortColumn): string {
    const label = this.sortLabel(column);
    return this.sortColumn === column
      ? `Sorted by ${label.toLowerCase()} — press to reverse`
      : `Sort the table by ${label.toLowerCase()}`;
  }

  private sortLabel(column: CarSortColumn): string {
    switch (column) {
      case 'favorite':
        return 'Starred';
      case 'price':
        return 'Price';
      case 'miles':
        return 'Miles';
      case 'shape':
        return 'Shape';
      case 'cab':
        return 'Cab';
      case 'drive':
        return 'Drive';
      case 'equipment':
        return 'Equipment';
      case 'history':
        return 'History';
      case 'seller':
        return 'Seller';
    }
  }

  /** What a column is ORDERED by: the cell's MEANING, not its text.
   *
   *  Price and mileage are numbers, and a price the listing gives as a monthly
   *  payment (`priceSuspect`) is not a purchase price at all — it sorts with
   *  the cars that carry none, because ordering $399 as the cheapest car puts
   *  a lease payment at the top of the table. History is a RANK (clean, not
   *  reported, accidents reported): the cell's sentence is not alphabetical in
   *  any useful way, and "which of these has a history?" is the question.
   *  Equipment is how much the evidence named, since the cell is a list.
   *  Shape, cab, drive and seller are their own words. */
  private sortValue(item: WatchedCarListing, column: CarSortColumn): string | number | null {
    switch (column) {
      case 'favorite':
        // A star is a yes/no, and the first press asks for the yeses: the
        // shortlist is the reason to sort by it at all.
        return item.favorite ? 1 : 0;
      case 'price': {
        const price = item.listing.price;
        if (price === null || price === undefined) return null;
        return this.priceSuspect(item.listing) ? null : price;
      }
      case 'miles':
        return item.listing.miles ?? null;
      case 'shape':
        return this.shapeOf(item) || null;
      case 'cab':
        return this.cabOf(item) || null;
      case 'drive':
        return this.driveOf(item) || null;
      case 'equipment': {
        const named = (this.factsOf(item)?.attributes ?? []).filter(
          (row) => row.name === 'feature' && row.value.trim(),
        ).length;
        return named || null;
      }
      case 'history':
        return item.listing.accidents === false ? 0 : item.listing.accidents === true ? 2 : 1;
      case 'seller':
        return item.listing.dealer?.trim() || null;
    }
  }

  /** Compare two rows by one column. An empty cell stays LAST whichever way the
   *  header points: a car the evidence has not reached yet is not the cheapest,
   *  the smallest or the alphabetically first — it has said nothing. */
  private compareRows(a: WatchedCarListing, b: WatchedCarListing, column: CarSortColumn): number {
    const left = this.sortValue(a, column);
    const right = this.sortValue(b, column);
    if (left === null && right === null) return 0;
    if (left === null) return 1;
    if (right === null) return -1;
    const order =
      typeof left === 'number' && typeof right === 'number'
        ? left - right
        : String(left).localeCompare(String(right), 'en', { sensitivity: 'base', numeric: true });
    return this.sortDesc ? -order : order;
  }

  /** How many cars the chosen fact actually separates — "3 of 12 say so" is a
   *  reading of the evidence, not a claim about the other nine. */
  factMatches(): number {
    return this.watchListings.filter((item) => this.hasFact(item)).length;
  }

  /** A check's verdict in words — "not settled" is an answer, not a blank. */
  verdictWord(verdict: string): string {
    if (verdict === 'confirmed') return 'confirmed';
    if (verdict === 'contradicted') return 'contradicted';
    return 'not settled';
  }

  /** The chip's tone for a PHOTO check. Separate from `verdictTone`, which
   *  tones the two closed ratings the analysis model writes — a check is a fact
   *  about a picture, not a judgement about the car. */
  checkTone(verdict: string): string {
    if (verdict === 'confirmed') return 'car-verdict--good';
    if (verdict === 'contradicted') return 'car-verdict--bad';
    return '';
  }

  private readBase64(file: File): Promise<string | null> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
  }

  /** Read a FOLDER of documents and file each under the VIN its own text (or
   *  its name) names. This is how a Downloads folder of fifteen CARFAX reports
   *  gets in without fifteen uploads; a file that names no VIN is skipped WITH
   *  its reason rather than dropped onto a guessed car. */
  async importDocs(dir = this.importDir): Promise<void> {
    const folder = (dir ?? '').trim();
    if (!folder || this.importBusy) return;
    this.importDir = folder;
    this.importBusy = true;
    const report = await this.bridge.carDocsImport(folder);
    this.importBusy = false;
    if (!report) {
      this.watchNotice = this.bridge.lastCarDocsError ?? 'This build cannot read a folder.';
      return;
    }
    this.importSkipped = report.skipped;
    const skipped = report.skipped.length
      ? ` · ${report.skipped.length} skipped (${report.skipped
          .slice(0, 3)
          .map((row) => row.name)
          .join(', ')}${report.skipped.length > 3 ? '…' : ''})`
      : '';
    this.watchNotice = `${report.note ?? 'Folder read.'}${skipped}`;
    for (const row of this.watchListings) void this.loadDocs(row);
  }

  /** Forget one attached document (the factory label is the shell's own copy). */
  async deleteDoc(
    item: WatchedCarListing,
    doc: import('../../models/car-shopper.model').CarDoc,
    event?: Event,
  ): Promise<void> {
    event?.stopPropagation();
    await this.bridge.carDocsDelete(item.listing.vin, doc.id);
    await this.loadDocs(item);
  }

  /** A label for an attribute name, so a facts list reads as sentences rather
   *  than as a model's snake_case keys. */
  attributeLabel(name: string): string {
    switch (name) {
      case 'body_style':
        return 'Body';
      case 'size_class':
        return 'Size class';
      case 'cab':
        return 'Cab';
      case 'bed':
        return 'Bed';
      case 'drivetrain':
        return 'Drivetrain';
      case 'engine':
        return 'Engine';
      case 'transmission':
        return 'Transmission';
      case 'fuel':
        return 'Fuel';
      case 'feature':
        return 'Feature';
      case 'history':
        return 'History';
      default:
        return 'Also';
    }
  }

  /** Read EVERYTHING this machine holds about one car — every document's text,
   *  the window sticker's text and up to four kept pictures — into the facts a
   *  listing does not carry: body style, size class, cab, engine and the
   *  equipment (adaptive cruise, leather, CarPlay…), each with its source. */
  async readEvidence(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    const vin = item.listing.vin;
    if (this.evidenceBusy) return;
    this.evidenceBusy = vin;
    const derived = await this.bridge.carEnrichRun(vin);
    this.evidenceBusy = null;
    if (!derived) {
      this.evidenceError[vin] =
        this.bridge.lastCarDocsError ?? 'This build cannot read documents.';
      return;
    }
    this.derived = { ...this.derived, [vin]: derived };
    item.enrich = derived;
    delete this.evidenceError[vin];
    this.watchNotice = `${item.listing.title}: ${derived.attributes.length} fact(s) from ${derived.docs} document(s) and ${derived.photos} picture(s)`;
  }

  /** How many pictures the listing names, for the keep-all control. */
  galleryCount(item: WatchedCarListing): number {
    const images = item.listing.images?.length ?? 0;
    return images || (item.listing.photoUrl ? 1 : 0);
  }

  /** Keep EVERY picture the listing carries — the other side, the interior and
   *  the dash — because a vision turn can only judge what it is given. */
  async keepAllPhotos(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    const vin = item.listing.vin;
    const urls = item.listing.images?.length
      ? item.listing.images
      : item.listing.photoUrl
        ? [item.listing.photoUrl]
        : [];
    if (!urls.length) {
      this.photoError[vin] = 'this listing carries no pictures';
      return;
    }
    if (this.photoBusy) return;
    this.photoBusy = vin;
    const kept = await this.bridge.carPhotoFetchAll(vin, urls);
    this.photoBusy = null;
    if (!kept || !kept.length) {
      this.photoError[vin] =
        this.bridge.lastCarPhotoError ?? 'This build cannot keep the pictures.';
      return;
    }
    delete this.photoError[vin];
    this.photoCount = { ...this.photoCount, [vin]: kept.length };
    const first = kept[0];
    if (first?.file) void this.resolvePhoto(vin, first.file);
    this.watchNotice =
      kept.length === 1 ? 'Kept one picture' : `Kept ${kept.length} pictures of ${item.listing.title}`;
  }

  /** Keep and read EVERY stored car's picture.
   *
   * The shell counts what is left and answers at once, then works through it on
   * its own thread — one vision turn per car, minutes on a CPU box. So the page
   * states the size of the job immediately and polls while it runs, rather than
   * sitting on a press that looks dead.
   */
  async readEveryPhoto(): Promise<void> {
    if (this.visionDrain?.running) return;
    const started = await this.bridge.carVisionBackfill();
    if (!started) {
      this.watchNotice =
        this.bridge.lastCarVisionError ?? 'This build cannot read the whole list.';
      return;
    }
    this.visionDrain = started;
    if (started.running) this.scheduleVisionPoll();
  }

  /** The drain is the shell's; this only asks how far it has got. A finish
   *  reloads the rows, which is where every new read and thumbnail comes from. */
  private scheduleVisionPoll(): void {
    this.stopVisionPoll();
    this.visionPoll = window.setTimeout(() => void this.pollVisionDrain(), 4000);
  }

  async pollVisionDrain(): Promise<void> {
    const now = await this.bridge.carVisionProgress();
    if (!now) return;
    this.visionDrain = now;
    if (now.running) {
      this.scheduleVisionPoll();
      return;
    }
    if (this.openWatchId !== null) await this.loadWatchListings(this.openWatchId);
  }

  private stopVisionPoll(): void {
    if (this.visionPoll !== null) {
      window.clearTimeout(this.visionPoll);
      this.visionPoll = null;
    }
  }

  /** Keep EVERY stored car's picture, with no model turn.
   *
   * The other press keeps AND reads each picture, which is a vision turn per car
   * and minutes of work on a CPU box. A person asking why the column is empty
   * needs the pictures, not the reading: a picture is free bandwidth (the URL
   * came back with the search that stored the car), so the whole column fills in
   * one sweep and the page polls how far it has got.
   */
  async keepEveryPicture(): Promise<void> {
    if (this.photosDrain?.running) return;
    const started = await this.bridge.carPhotosBackfill();
    if (!started) {
      this.watchNotice =
        this.bridge.lastCarPhotoError ?? 'This build cannot keep the whole column.';
      return;
    }
    this.photosDrain = started;
    if (started.running) {
      this.schedulePhotosPoll();
      return;
    }
    // Nothing to keep is an ANSWER, not a failure — the same shape the vision
    // drain uses. A watch whose pictures are all here says so and stops.
    this.watchNotice = this.photosDrainWords(started);
  }

  /** What the picture sweep is doing, in one sentence. */
  photosDrainWords(progress: {
    running: boolean;
    done: number;
    total: number;
    kept: number;
    title: string | null;
  }): string {
    if (progress.running) {
      const at = progress.title ? ` — ${progress.title}` : '';
      return `keeping picture ${progress.done + 1} of ${progress.total}${at}…`;
    }
    if (progress.total === 0) {
      return 'nothing to keep — every stored car’s picture is already here, or the listing names none';
    }
    return `kept ${progress.kept} of ${progress.total} pictures`;
  }

  /** The sweep is the shell's; this only asks how far it has got. A finish
   *  reloads the rows, which is where every new thumbnail comes from. */
  private schedulePhotosPoll(): void {
    this.stopPhotosPoll();
    this.photosPoll = window.setTimeout(() => void this.pollPhotosDrain(), 2000);
  }

  async pollPhotosDrain(): Promise<void> {
    const now = await this.bridge.carPhotosProgress();
    if (!now) return;
    this.photosDrain = now;
    if (now.running) {
      this.schedulePhotosPoll();
      return;
    }
    this.watchNotice = this.photosDrainWords(now);
    if (this.openWatchId !== null) await this.loadWatchListings(this.openWatchId);
  }

  private stopPhotosPoll(): void {
    if (this.photosPoll !== null) {
      window.clearTimeout(this.photosPoll);
      this.photosPoll = null;
    }
  }

  /** What the car's own documents say it holds, in the row's words.
   *
   * A report is the CARFAX/AutoCheck download — the file that says the body
   * style, the owners and the title brand — and the shell counts it from the
   * car's own index, so this reads the count rather than matching a file name
   * here. "No report" is the state worth noticing, so it is said plainly
   * instead of being left as a blank chip. */
  reportLine(item: {
    heldDocs?: { docs: number; reports: number; readable?: number } | null;
    carfax?: { ok: boolean } | null;
  }): string {
    const reports = item.heldDocs?.reports ?? 0;
    if (reports === 1) return '1 report kept';
    if (reports > 1) return `${reports} reports kept`;
    if (item.carfax && item.carfax.ok === false) return 'no report — carfax link only';
    const docs = item.heldDocs?.docs ?? 0;
    if (docs > 0) return `${docs} file(s), no report`;
    return 'no report filed';
  }

  /** Why the chip says that, and what would change it. */
  reportTitle(item: {
    heldDocs?: { docs: number; reports: number; readable?: number } | null;
    carfax?: { ok: boolean } | null;
  }): string {
    const reports = item.heldDocs?.reports ?? 0;
    if (reports > 0) {
      return `${reports} vehicle-history report(s) filed against this car — the model reads its text`;
    }
    if (item.carfax && item.carfax.ok === false) {
      return 'carfax.com refuses a program (403 and a JavaScript challenge), so no copy could be downloaded — open the link in a browser and upload the PDF';
    }
    return 'no CARFAX or AutoCheck report filed — drop the PDF on the car, or import a folder of them';
  }

  ngOnDestroy(): void {
    this.stopVisionPoll();
    this.stopPhotosPoll();
    if (typeof window !== 'undefined') {
      window.removeEventListener('voice-car-attribute', this.onVoiceCarAttribute as EventListener);
    }
  }

  /** What the whole-list read is doing, in one sentence. "Nothing left" is an
   *  answer, not a failure: every picture is read, or none of these listings
   *  carries one. */
  visionDrainWords(progress: CarVisionProgress): string {
    if (progress.running) {
      const at = progress.title ? ` — ${progress.title}` : '';
      return `reading picture ${progress.done + 1} of ${progress.total}${at}…`;
    }
    if (progress.total === 0) {
      return 'nothing left to read — every stored car’s picture already has a read, or the listing carries none';
    }
    return `read ${progress.done} of ${progress.total} pictures`;
  }

  /** The <img> src for a kept photo.
   *
   * The URL first, because the gateway now serves the photo directory itself
   * (`served_roots` in `lan_server`): one request streams the whole image, and
   * 23 of them draw a column at once. The BYTES were the workaround for the
   * 403 era and are kept as the fallback — they cost ~270 KB of chunked IPC
   * invokes per car, which is how a 23-car watch ended up drawing 9 thumbnails
   * while the rest were still arriving (benched 2026-11-13 on media-box). A shell
   * whose gateway is off answers `asset://` (which draws a local file on
   * Windows/macOS) or nothing, and then the bytes answer instead. */
  private async resolvePhoto(vin: string, file: string): Promise<void> {
    const url = (await this.bridge.mediaFileUrl(file)) ?? (await this.bridge.carPhotoData(vin));
    if (url) this.photoUrls = { ...this.photoUrls, [vin]: url };
  }

  /** Pick or unpick one car for the comparison. Three is the ceiling: past
   *  that a comparison is a table again, and the model answers about a list. */
  toggleCompare(vin: string, event?: Event): void {
    event?.stopPropagation();
    if (this.compareVins.includes(vin)) {
      this.compareVins = this.compareVins.filter((kept) => kept !== vin);
      if (this.comparison && !this.comparison.vins.every((kept) => this.compareVins.includes(kept))) {
        this.comparison = null;
      }
      return;
    }
    if (this.compareVins.length >= 3) {
      this.watchNotice = 'Three cars is the most one comparison holds — clear one first.';
      return;
    }
    this.compareVins = [...this.compareVins, vin];
  }

  isCompared(vin: string): boolean {
    return this.compareVins.includes(vin);
  }

  clearCompare(): void {
    this.compareVins = [];
    this.comparison = null;
    this.compareError = null;
  }

  /** Compare exactly the cars picked. The shell drops a pick outside the set,
   *  so a recommendation is always one of the cars on screen. */
  async runCompare(): Promise<void> {
    if (this.compareBusy || this.compareVins.length < 2) return;
    this.compareBusy = true;
    this.compareError = null;
    const verdict = await this.bridge.carCompare([...this.compareVins]);
    this.compareBusy = false;
    if (!verdict) {
      this.compareError =
        this.bridge.lastCarCompareError ?? 'This build cannot compare cars.';
      return;
    }
    this.comparison = verdict;
  }

  /** The car the model picked, by title — or the honest "no clear pick". */
  comparedTitle(comparison: CarComparison): string {
    const pick = comparison.pick;
    return comparison.cars.find((car) => car.vin === pick)?.title ?? 'no clear pick';
  }

  /** The photo's condition scale, in words. */
  conditionWord(rating: string): string {
    switch (rating) {
      case 'great':
        return 'looks well kept';
      case 'fair':
        return 'fairly used';
      case 'rough':
        return 'looks rough';
      default:
        return 'condition unclear';
    }
  }

  /** The photo's damage scale, in words. */
  damageWord(rating: string): string {
    switch (rating) {
      case 'none':
        return 'no visible damage';
      case 'minor':
        return 'minor wear visible';
      case 'visible':
        return 'visible damage';
      default:
        return 'damage unclear';
    }
  }

  /** The photo's two scales share the profile's three tones. */
  visionTone(rating: string): string {
    if (rating === 'great' || rating === 'none') return 'good';
    if (rating === 'rough' || rating === 'visible') return 'bad';
    if (rating === 'fair' || rating === 'minor') return 'warn';
    return '';
  }

  /** Open (or close) one car's profile: every fact the free decode gave, and
   *  the model's read of the whole car. The sheet is already on the row, so
   *  opening it costs no request at all. */
  toggleDetail(item: WatchedCarListing, event?: Event): void {
    event?.stopPropagation();
    this.openDetailVin = this.openDetailVin === item.listing.vin ? null : item.listing.vin;
  }

  /** Ask the local model about this car.
   *
   * The shell builds the profile from facts it ALREADY holds — the decode, the
   * listing's own history line, the Carfax record — so a press spends no
   * Auto.dev lookup. It does spend a model turn, which on a CPU box is minutes:
   * the shell also has a worker that reads one car every few minutes, so this
   * button is the impatient path, not the only one. */
  async analyse(item: WatchedCarListing, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.analysisBusy) return;
    this.analysisBusy = item.listing.vin;
    const read = await this.bridge.carAnalysisRun(item.listing.vin);
    this.analysisBusy = null;
    if (!read) {
      this.analysisError[item.listing.vin] =
        this.bridge.lastCarAnalysisError ?? 'This build cannot read a car’s profile.';
      return;
    }
    item.analysis = read;
    delete this.analysisError[item.listing.vin];
    this.watchNotice = `Read ${item.listing.title}: ${this.valueWord(read.value.rating)} · ${this.reliabilityWord(read.reliability.rating)}`;
  }

  /** The shell stores a CLOSED scale and the page words it, so a chip never
   *  depends on how the model phrased its answer. */
  valueWord(rating: string): string {
    switch (rating) {
      case 'great':
        return 'priced below the market';
      case 'fair':
        return 'fairly priced';
      case 'high':
        return 'priced high';
      default:
        return 'price unclear';
    }
  }

  reliabilityWord(rating: string): string {
    switch (rating) {
      case 'above':
        return 'likely above average';
      case 'average':
        return 'about average';
      case 'below':
        return 'likely below average';
      default:
        return 'reliability unknown';
    }
  }

  /** The chip's tone, from the same sealed scale. */
  verdictTone(rating: string): string {
    if (rating === 'great' || rating === 'above') return 'good';
    if (rating === 'high' || rating === 'below') return 'bad';
    if (rating === 'fair' || rating === 'average') return 'warn';
    return '';
  }

  /** The searches that keep looking. */
  async loadWatches(): Promise<void> {
    const rows = await this.bridge.carWatchList();
    if (rows === null) {
      this.watchesKnown = false;
      this.repaint();
      return;
    }
    this.watchesKnown = true;
    this.watches = rows;
    this.repaint();
  }

  /** Watch the form as it stands. Spends NO lookup: the shell's own clock
   *  spends one every few hours, out of the same daily budget this page uses. */
  async watchThisSearch(): Promise<void> {
    if (this.watchBusy) return;
    this.watchBusy = true;
    this.watchNotice = null;
    const saved = await this.bridge.carWatchSave(this.buildQuery(), null);
    this.watchBusy = false;
    if (!saved) {
      this.watchNotice =
        this.bridge.lastCarWatchError ??
        'This build cannot watch a search — the shell has no such command.';
      return;
    }
    this.watches = [saved, ...this.watches.filter((row) => row.id !== saved.id)];
    this.watchNotice = `Watching “${saved.label}” — the shell checks every few hours and keeps every car it finds.`;
  }

  /** Check one now: the shell walks the price-sorted list up to the watch's own
   *  ceiling, one lookup per page, so there is no depth for the page to choose.
   *  It used to carry a second "Check deeper" button asking for three pages —
   *  a press that re-bought what an ordinary pass should reach anyway. */
  async runWatch(row: CarWatch, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.watchBusy) return;
    this.watchBusy = true;
    this.watchNotice = null;
    // No page count: the shell stops the walk at the ceiling, the day's 25
    // lookups or `THEDOREY_CAR_WATCH_PAGES`, and a page cannot price that
    // better than the module that spends the calls.
    const runs = await this.bridge.carWatchRun(row.id);
    this.watchBusy = false;
    if (!runs) {
      this.watchNotice = this.bridge.lastCarWatchError ?? 'This build cannot check a watch.';
      return;
    }
    const run = runs.find((entry) => entry.watchId === row.id);
    const pages = run?.pages ?? 1;
    this.watchNotice = run
      ? `looked at ${run.seen} car(s)${pages > 1 ? ` across ${pages} pages` : ''} · ${
          run.newListings.length
        } new${run.gone ? ` · ${run.gone} gone` : ''}${
          run.specs ? ` · ${run.specs} spec sheet(s) stored` : ''
        }${run.carfax ? ` · ${run.carfax} Carfax report(s) recorded` : ''}${
          run.stickers ? ` · ${run.stickers} window sticker(s) checked` : ''
        }${run.history ? ` · ${run.history} history record(s) bought` : ''}${
          run.note ? ` — ${run.note}` : ''
        }`
      : 'That watch did not run — today’s lookups may be used up, or it is paused.';
    await this.loadWatches();
    if (this.openWatchId === row.id) {
      await this.loadWatchListings(row.id);
    }
  }

  /** One car's specs. NHTSA's decode is free, so the first press costs nothing;
   *  `paid` adds Auto.dev's factory-options sheet (adaptive cruise, CarPlay,
   *  seat material), which is the one call this spends — and the shell caches
   *  it, so the second press on the same car is free. */
  async checkSpecs(row: CarListing, paid = false, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.specsBusy) return;
    this.specsBusy = row.vin;
    // What to ask the sheet about comes from the criteria already on screen: the
    // trim words are what a person typed to mean "has the good seats".
    const wanted = this.trim
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const sheet = await this.bridge.carSpecs(row.vin, wanted, paid);
    this.specsBusy = null;
    if (!sheet) {
      this.specsError[row.vin] =
        this.bridge.lastCarSpecsError ?? 'This build cannot look up a spec sheet.';
      return;
    }
    this.specs[row.vin] = sheet;
    delete this.specsError[row.vin];
  }

  /** Judge the cars already stored against the criteria the watch holds NOW.
   *  No lookup: they are on this machine, and a criterion added after a pass has
   *  to apply to yesterday's cars too, or the list keeps cars the page would not
   *  accept today. */
  async reapplyWatch(row: CarWatch, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.watchBusy) return;
    this.watchBusy = true;
    const result = await this.bridge.carWatchReapply(row.id);
    this.watchBusy = false;
    if (!result) {
      this.watchNotice = 'This build cannot re-check stored cars — the shell has no such command.';
      return;
    }
    this.watchNotice =
      result.dropped === 0
        ? `all ${result.kept} kept car(s) still match`
        : `${result.dropped} kept car(s) dropped — they no longer match; ${result.kept} left`;
    await this.loadWatches();
    if (this.openWatchId === row.id) {
      await this.loadWatchListings(row.id);
    }
  }

  async openWatched(row: CarWatch, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.openWatchId === row.id) {
      this.openWatchId = null;
      this.watchListings = [];
      return;
    }
    this.openWatchId = row.id;
    await this.loadWatchListings(row.id);
  }

  private async loadWatchListings(id: number): Promise<void> {
    // Only the cars a pass still finds: one that has left the market is removed
    // from the table rather than drawn greyed out.
    const rows = await this.bridge.carWatchListings(id, false);
    if (rows === null) {
      this.watchNotice = 'This build cannot list what a watch has stored.';
      return;
    }
    this.watchListings = rows.filter((item) => !item.goneMs);
    this.attributeRecords.clear();
    if (!this.filtersRestored) {
      this.filtersRestored = true;
      this.applySavedFilters();
    }
    // The derived-fact columns come from ONE read for the whole table, so they
    // are there before anybody opens a panel (and a shell without the batch
    // command answers null, leaving the per-car read to fill a row in).
    void this.loadFacts().then(() => this.repaint());
    // A kept picture is drawn from the local gateway, and the URL is resolved
    // once per photo rather than on every change detection.
    for (const item of rows) {
      const file = item.photo?.file;
      if (file && !this.photoUrls[item.listing.vin]) {
        void this.resolvePhoto(item.listing.vin, file);
      }
    }
    this.repaint();
  }

  /** Say the new cars have been seen, so the bell can stop naming them. */
  async markWatchSeen(row: CarWatch, event?: Event): Promise<void> {
    event?.stopPropagation();
    const left = await this.bridge.carWatchAck(row.id);
    if (left === null) {
      this.watchNotice = 'This build cannot clear a watch notice.';
      return;
    }
    this.watchNotice =
      left === 0 ? `“${row.label}” has nothing unannounced` : `${left} car(s) still unannounced`;
    await this.loadWatches();
  }

  async removeWatch(row: CarWatch, event?: Event): Promise<void> {
    event?.stopPropagation();
    const removed = await this.bridge.carWatchDelete(row.id);
    if (removed === null) {
      this.watchNotice = 'This build cannot remove a watch.';
      return;
    }
    this.watches = this.watches.filter((entry) => entry.id !== row.id);
    if (this.openWatchId === row.id) {
      this.openWatchId = null;
      this.watchListings = [];
    }
    this.watchNotice = removed ? 'Removed' : 'That watch was already gone';
  }

  /** "3 h ago" / "19 Oct": when a watch last looked, or a car was first seen. */
  seen(ms: number): string {
    if (!ms) return 'never';
    const minutes = Math.round((Date.now() - ms) / 60_000);
    if (minutes < 60) return `${Math.max(1, minutes)} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    return this.when(ms);
  }

  when(ms: number): string {
    const date = new Date(ms);
    return Number.isNaN(date.getTime())
      ? 'a kept search'
      : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  /** A label's size in whole KB, which is all a row needs to say. A template
   *  cannot reach `Math`, so the arithmetic lives here. */
  kb(bytes: number): number {
    return Math.max(1, Math.round(bytes / 1024));
  }

  /** A payload from an OLDER shell may not carry the field at all, so an
   *  absent price reads as "n/a" instead of failing the whole row. */
  money(value: number | null | undefined): string {
    return value === null || value === undefined
      ? 'price n/a'
      : `$${value.toLocaleString('en-US')}`;
  }

  miles(value: number | null | undefined): string {
    return value === null || value === undefined
      ? 'mileage n/a'
      : `${value.toLocaleString('en-US')} mi`;
  }

  where(row: { city: string | null; state: string | null }): string {
    return [row.city, row.state].filter(Boolean).join(', ');
  }
}
