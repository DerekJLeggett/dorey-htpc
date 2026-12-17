// The car shopper's wire shapes — the same ones the shell's `car_shopper`
// module and `car_search` command answer with. Kept in one place because the
// page, the bridge and any future voice case must not each invent a field.

/** What the person is looking for. Every field optional: a spoken request
 *  ("anything under twenty grand near Phoenix") fills two of them. */
export interface CarQuery {
  make?: string | null;
  model?: string | null;
  yearMin?: number | null;
  yearMax?: number | null;
  /** Ceiling in whole dollars. */
  priceMax?: number | null;
  milesMax?: number | null;
  /** Two-letter US state the dealer is in. */
  state?: string | null;
  used?: boolean | null;
  limit?: number | null;
  /** ZIP the search is centred on. With `distance` this is a radius. */
  zip?: string | null;
  /** Radius in miles from `zip`. */
  distance?: number | null;
  /** Vehicle features, in the API's own vocabulary. */
  bodyStyle?: string | null;
  drivetrain?: string | null;
  fuel?: string | null;
  transmission?: string | null;
  /** Trim / package, comma-separated (the API's OR). Equipment such as
   *  adaptive cruise or CarPlay rides the trim: the listings data has no
   *  equipment list, so this is the filter that can actually answer it. */
  trim?: string | null;
  /** Only cars whose own history reports no accidents. Applied to the answer
   *  (the API cannot filter on it); a car whose history says nothing fails. */
  noAccidents?: boolean | null;
}

/** What NHTSA's vPIC knows a make or model is called: the dropdown list behind
 *  the search form. Free and keyless — it spends no Auto.dev lookup. */
export interface VpicList {
  /** "makes" or "models" — so a list can never be rendered as the wrong one. */
  kind: string;
  make: string | null;
  year: number | null;
  names: string[];
  /** Served from the copy on disk rather than read from vPIC just now. */
  cached: boolean;
  /** One sentence when the list is old or missing. */
  note: string | null;
}

export interface CarListing {
  vin: string;
  /** "2021 Toyota Camry SE" — already assembled shell-side. */
  title: string;
  year: number | null;
  price: number | null;
  miles: number | null;
  used: boolean | null;
  dealer: string | null;
  city: string | null;
  state: string | null;
  /** Trim/package as the listing spells it. */
  trim: string | null;
  /** The listing's own history report. `null` = not reported, which is not the
   *  same answer as "no accidents". */
  accidents: boolean | null;
  accidentCount: number | null;
  ownerCount: number | null;
  oneOwner: boolean | null;
  /** The Carfax report — the only place a title brand can be checked, because
   *  the listings API carries no title status. */
  carfaxUrl: string | null;
  photoUrl: string | null;
  /** EVERY picture the listing names, primary first. `photoUrl` is the one the
   *  grid chose; the gallery is where the other side, the interior and the dash
   *  are, and a vision turn can only judge what it is shown. */
  images?: string[];
  listingUrl: string | null;
}

/** One document filed against a car: the CARFAX report, the window sticker, a
 *  brochure, a walk-round photo.
 *
 * `text` is the point. A report says the body style, the engine and how many
 * owners the car really had; a Monroney says every factory option. Neither is in
 * a listing, and both are what the model reads. */
export interface CarDoc {
  /** The file name's slug: a second upload of one name replaces the first. */
  id: string;
  /** The name the person's file had. */
  name: string;
  /** `pdf` or `image` — what the bytes really are. */
  kind: string;
  bytes: number;
  /** The file on this machine, when the bytes were kept. */
  file: string | null;
  /** The car this document is filed against — a drop can carry files for
   *  several cars, and each one lands on the VIN it names. */
  vin: string;
  addedMs: number;
  /** `upload`, `folder`, or `sticker` (the factory label the shell fetched). */
  source: string;
  /** The text extracted from it — empty for an image, and for a scan. */
  text: string;
  /** The document's own text names the car it is filed under. */
  vinInText: boolean;
  note: string | null;
}

/** Everything filed under one car, plus the idle text a prompt gets. */
export interface CarDocs {
  vin: string;
  docs: CarDoc[];
  text: string;
  /** Documents that carry readable text — what makes a model turn worth it. */
  readable: number;
  note: string | null;
}

/** How many documents one car holds, and how many of them are a history
 *  report. It rides the watch LIST, because "have I got the CARFAX" is asked of
 *  the whole table rather than one car at a time. */
export interface CarDocsSummary {
  /** Files filed against this car (the factory label is not one). */
  docs: number;
  /** How many of them are a CARFAX or AutoCheck report. */
  reports: number;
  /** How many carry readable text, which is what a model turn needs. */
  readable: number;
}

/** What a folder scan did, so the one file it could not place is named. */
export interface CarImport {
  dir: string;
  scanned: number;
  imported: CarDoc[];
  skipped: Array<{ name: string; reason: string }>;
  note: string | null;
}

/** One thing the extra evidence says about a car, and where it says it.
 *
 * `confidence` is `stated` when the source says it outright and `inferred` when
 * the model worked it out (a brochure's equipment list applied to this trim) —
 * the two are drawn differently because only one is the car's own document. */
export interface CarAttribute {
  /** `body_style|size_class|cab|bed|drivetrain|engine|transmission|fuel|feature|history|other`. */
  name: string;
  value: string;
  /** Which source said it — "window sticker", "CARFAX report", "VIN decode"… */
  source: string;
  confidence: string;
  /** For an INFERRED fact: the one thing that would settle it (which document,
   *  or which photograph and which part of the car). Empty when stated. */
  confirm: string;
}

/** One claim checked against the seller's PICTURES.
 *
 * A document says what the car was ordered with; a photograph shows what is on
 * it now, and the two can disagree. `verdict` is always one of
 * `confirmed|contradicted|unclear` — a photograph that settles nothing says so
 * rather than being counted as a pass. */
export interface CarCheck {
  /** The feature or claim being checked ("adaptive cruise control"). */
  feature: string;
  verdict: string;
  /** Which photograph, and what in it settles the check. */
  evidence: string;
  /** One sentence saying what was seen. */
  note: string;
}

/** The facts the documents and pictures add that a listing does not carry. */
export interface CarDerived {
  vin: string;
  atMs: number;
  model: string | null;
  photos: number;
  docs: number;
  attributes: CarAttribute[];
  /** The claims the pictures settled, contradicted, or could not decide. */
  checks: CarCheck[];
  summary: string;
  caveat: string;
  /** What the turn was fed, so adding a document is a new question and nothing
   *  else is. */
  signature: string;
  note: string | null;
}

/** One search the person kept: the query, the words it was made with, and the
 *  cars it showed. Opening it spends no Auto.dev call — the listings are the
 *  snapshot that answered that afternoon. */
export interface SavedCarSearch {
  id: number;
  label: string;
  query: CarQuery;
  queryText: string;
  listings: CarListing[];
  savedMs: number;
}

/** What NHTSA's free VIN decode says a car IS (never its factory options). */
export interface DecodedVin {
  vin: string;
  /** "2019 Ford F-250 Lariat XLT" — the car in one line. */
  title: string | null;
  seats: number | null;
  /** Every fact vPIC answers, as "label: value" ("drive: 4WD/4-Wheel Drive/4x4"). */
  facts: string[];
  /** A partial decode, or why there is nothing at all. */
  note: string | null;
}

/** One attempt at a listing's Carfax report, stored beside the car.
 *
 * `ok: false` is the normal answer: carfax.com replies to a program with 403
 * and a JavaScript challenge, so what is kept is the ATTEMPT and the sentence
 * that explains it. The link itself is what a browser can render. */
export interface CarfaxReport {
  vin: string;
  url: string;
  fetchedMs: number;
  ok: boolean;
  status: number;
  bytes: number;
  /** The saved page, when one really came back. */
  file: string | null;
  note: string | null;
}

/** The original factory window sticker (the Monroney label) for a VIN.
 *
 * `saved` means a PDF copy is on this machine; `supported: false` means the
 * service does not carry this make at all (or it stopped publishing labels),
 * which is an answer and not a failure. */
export interface CarSticker {
  vin: string;
  fetchedMs: number;
  saved: boolean;
  supported: boolean;
  bytes: number;
  /** The saved PDF, when there is one. */
  file: string | null;
  /** The service's own PDF URL — a browser can open the same file. */
  url: string | null;
  /** The exterior colour exactly as the label prints it ("BLACK"). */
  paint: string | null;
  note: string | null;
}

/** One provider the shell can buy a vehicle history from: what it is called,
 *  where the key comes from, and what a lookup costs. A closed list — a
 *  provider is an endpoint shape, not a setting. */
export interface CarHistoryProvider {
  slug: string;
  label: string;
  keyUrl: string;
  price: string;
  records: string;
}

/** Whether a history key is set, and what it buys. Never the key itself. */
export interface CarHistoryKey {
  configured: boolean;
  provider: string;
  providers: CarHistoryProvider[];
}

/** One PAID vehicle-history record (NMVTIS), stored beside the car.
 *
 * `ok: false` is a stored refusal — a key the provider rejected, an account
 * with no credit, an answer with no records — so a row never re-buys the same
 * car every pass. `summary` is what the answer says in words ("2 title
 * records", "nothing recorded: no title brand record"). */
export interface CarHistory {
  vin: string;
  provider: string;
  providerLabel: string;
  fetchedMs: number;
  ok: boolean;
  status: number;
  bytes: number;
  /** The provider's own document, when one was kept. */
  file: string | null;
  summary: string[];
  note: string | null;
}

/** One of the model's two closed ratings, with its reason.
 *
 * The shell stores a SLUG (`great|fair|high|unknown` for value,
 * `above|average|below|unknown` for reliability) and the page words it, so a
 * chip never depends on how the model happened to phrase things. */
export interface CarVerdict {
  rating: string;
  note: string;
}

/** One car's profile as the local model read it: what it is, whether the asking
 *  price is fair, and how it is likely to hold up. Written from the facts this
 *  machine holds — the free VIN decode, the listing's own history and the
 *  Carfax record — never from a guess about the car. */
export interface CarAnalysis {
  vin: string;
  atMs: number;
  /** The model that wrote it. */
  model: string | null;
  /** The price and miles it was written from: a cheaper listing is a new
   *  question, and the shell asks again on its own. */
  price: number | null;
  miles: number | null;
  description: string;
  value: CarVerdict;
  reliability: CarVerdict;
  runningCosts: string;
  checkBeforeBuying: string[];
  questions: string[];
  /** The honest caveat — usually "too thin for a price judgement". */
  note: string | null;
}

/** One listing a watch has stored, and what the watch knows about it. */
/** The seller's own picture of one car, kept on this machine. */
export interface CarPhoto {
  vin: string;
  /** Where it came from — the listing's own URL, never an address we made up. */
  url: string;
  fetchedMs: number;
  bytes: number;
  mime: string;
  /** The file on disk (null when the body was not an image). */
  file: string | null;
  /** What happened, in the shell's words. */
  note: string | null;
}

/** One of the two closed photo scales, with the model's reason. */
export interface CarVisionVerdict {
  /** `great|fair|rough|unknown` (condition), `none|minor|visible|unknown` (damage). */
  rating: string;
  note: string;
}

/** What the vision model saw in the seller's photograph. */
export interface CarVision {
  vin: string;
  atMs: number;
  model: string | null;
  photo: string | null;
  bytes: number;
  condition: CarVisionVerdict;
  damage: CarVisionVerdict;
  observations: string[];
  /** Facts from the listing's own sheet that the picture supports. */
  equipmentSeen: string[];
  caveat: string;
  note: string | null;
}

/** How far a picture-only sweep has got: every stored car's picture kept, no
 *  model turn at all. `running: false` with `total: 0` is "nothing to keep". */
export interface CarPhotosProgress {
  running: boolean;
  done: number;
  total: number;
  /** How many of `done` were really kept (a dealer that refuses is skipped). */
  kept: number;
  atMs: number;
  /** The car being fetched right now, so a slow CDN still moves. */
  title: string | null;
}

/** How far a whole-list picture read has got — the answer a press starts and
 *  the page polls while the shell works through the cars.
 *
 * `running: false` with `total: 0` is the answer "nothing left": every stored
 * picture already has a read, or no listing in the watch carries one. */
export interface CarVisionProgress {
  running: boolean;
  done: number;
  total: number;
  atMs: number;
  /** The car being looked at right now, so a slow model still moves. */
  title: string | null;
}

/** One car's facts inside a comparison — the panel's own columns. */
export interface CarCompareCar {
  vin: string;
  title: string;
  price: number | null;
  miles: number | null;
  sheet: string | null;
  value: { rating: string; note: string } | null;
  reliability: { rating: string; note: string } | null;
  history: string | null;
  photo: string | null;
}

/** Two or three cars, compared by the local model. */
export interface CarComparison {
  atMs: number;
  model: string | null;
  vins: string[];
  /** Always one of `vins`, or null when the model named something else. */
  pick: string | null;
  why: string;
  tradeoffs: string[];
  note: string | null;
  cars: CarCompareCar[];
}

export interface WatchedCarListing {
  listing: CarListing;
  firstSeenMs: number;
  lastSeenMs: number;
  /** When the dealer changed the price (null = it never has). */
  priceChangedMs: number | null;
  /** Whether the bell has already named this car. */
  notified: boolean;
  /** When a pass stopped finding it — still recorded, no longer live. */
  goneMs: number | null;
  /** The free VIN decode the pass already fetched for this car. */
  specs?: DecodedVin | null;
  /** The Carfax report this machine has (saved or refused). */
  carfax?: CarfaxReport | null;
  /** The local model's read of the whole profile, when one has been written. */
  analysis?: CarAnalysis | null;
  /** The original factory window sticker, when one was published and kept. */
  sticker?: CarSticker | null;
  /** The paid vehicle-history record, when one has been bought. */
  history?: CarHistory | null;
  /** The seller's own picture, kept on this machine. */
  photo?: CarPhoto | null;
  /** What the vision model saw in that picture. */
  vision?: CarVision | null;
  /** The documents filed against this car, and their text. */
  docs?: CarDocs | null;
  /** How many documents it holds, counted by the shell for the row's chip. */
  heldDocs?: CarDocsSummary | null;
  /** Starred on this machine for this profile. The shell keeps it in its own
   *  table keyed by VIN, so the pass that rewrites the listing cannot lose it. */
  favorite?: boolean;
  /** What the documents and pictures established that a listing does not say. */
  enrich?: CarDerived | null;
}

/** A saved search that KEEPS LOOKING: the query, and what it has stored. */
/** One car this profile starred, with the watch that found it.
 *
 * A star belongs to the CAR, so the shortlist a person actually shops from
 * crosses every watch — the shell joins the favourites to the freshest listing
 * row that carries each VIN and names the watch beside it. */
export interface StarredCar {
  /** When the star was pressed, newest first. */
  savedMs: number;
  watchId: number;
  watchLabel: string;
  car: WatchedCarListing;
}

export interface CarWatch {
  id: number;
  label: string;
  query: CarQuery;
  /** The search in the shell's own words. */
  queryText: string;
  enabled: boolean;
  createdMs: number;
  lastRunMs: number;
  /** Why the last pass did not answer — a watch that stopped moving says so. */
  lastError: string | null;
  /** Cars this watch has never announced. */
  newCount: number;
  /** Everything it holds, gone included. */
  listingCount: number;
}

/** One watch's own record, for About's row. */
export interface CarWatchHealthEntry {
  id: number;
  label: string;
  enabled: boolean;
  /** 0 = this watch has never looked. */
  lastRunMs: number;
  lastError: string | null;
  /** Cars it still finds, and cars a pass no longer does. */
  listingCount: number;
  goneCount: number;
  newCount: number;
}

/** What every watch has done lately and what today has cost.
 *
 *  Machine-wide on purpose: the Auto.dev key is the machine's, so a
 *  profile-scoped answer would price a budget another profile spends. */
export interface CarWatchHealth {
  /** Newest pass first. */
  watches: CarWatchHealthEntry[];
  /** The newest pass across every watch. Null = none has ever looked. */
  lastRunMs: number | null;
  /** That pass's own reason, when it did not answer. */
  lastError: string | null;
  listings: number;
  /** Cars a pass no longer finds: recorded, not drawn. */
  gone: number;
  newCount: number;
  enabled: number;
  callsToday: number;
  /** The day's allowance; 0 = no bound claimed. */
  dailyCap: number;
}

/** What one pass of a watch did. */
export interface CarWatchRun {
  watchId: number;
  label: string;
  /** Cars the watch had never seen (or had seen and lost). */
  newListings: CarListing[];
  seen: number;
  gone: number;
  /** Pages this pass read — 1 unless somebody asked it to look deeper, and
   *  each one is a paid lookup. */
  pages?: number;
  /** VIN decodes the pass fetched and stored (free, from NHTSA). */
  specs?: number;
  /** Report pages it asked carfax.com about and recorded. */
  carfax?: number;
  /** VINs it asked windowsticker.org about, and recorded either way. */
  stickers?: number;
  /** Paid history records it bought (0 unless a key is set). */
  history?: number;
  /** Seller pictures it kept on this machine (free). */
  photos?: number;
  total: number | null;
  callsToday: number;
  dailyCap: number;
  note: string | null;
}

/** One car's factory spec sheet (Auto.dev's Specifications endpoint — the only
 *  place a car's equipment actually exists; a listing carries none). */
export interface CarSpecs {
  vin: string;
  style: string | null;
  baseMsrp: number | null;
  seating: number | null;
  /** Every flag the sheet lists, as "group: key value". */
  equipment: string[];
  /** The words that were asked about and that this sheet agrees with. */
  matched: string[];
  /** Where the facts came from — NHTSA's free decode, or that plus Auto.dev's
   *  factory-options sheet. */
  source: string | null;
  note: string | null;
}

/** What re-pricing a watch's STORED cars did. No API call is spent: the cars
 *  are on this machine, and a criterion added later must judge them too. */
export interface CarReapply {
  watchId: number;
  label: string;
  kept: number;
  dropped: number;
}

/** The `car://matches` event: what a pass found, for the bell. */
export interface CarMatchesNotice {
  total: number;
  watches: Array<{ id: number; label: string; count: number; titles: string[] }>;
}

/** The Facebook account the shell signed in as. The token is NOT here: it stays
 *  in the shell, so no page (and no LAN tab) can read it out of an answer. */
export interface FacebookAccount {
  id: string;
  name: string;
  email: string | null;
  pictureUrl: string | null;
}

/** What the shell knows about the Facebook sign-in. `configured` is about the
 *  APP's own id/secret; `signedIn` is about the person. They are different
 *  questions and the page asks both. */
export interface FacebookStatus {
  configured: boolean;
  signedIn: boolean;
  account: FacebookAccount | null;
  expiresAtMs: number | null;
  /** A stored token past its expiry: the account is still named. */
  expired: boolean;
  scopes: string[];
  /** The exact URI the Meta dashboard must list. */
  redirectUri: string;
  /** Meta's own answer about Marketplace, carried shell-side so the page keeps
   *  no second copy of a platform fact. */
  marketplaceNote: string;
  note: string | null;
}

/** A sign-in that has been STARTED: the consent URL, and the redirect that has
 *  to be registered in the Meta dashboard. `authorizeUrl` is what a page that IS
 *  the screen navigates itself to — a kiosk has no desktop browser for the
 *  shell to open, and the callback page brings the window back to `/cars`. */
export interface FacebookBegin {
  authorizeUrl: string;
  redirectUri: string;
}

export interface CarSearch {
  listings: CarListing[];
  total: number | null;
  /** The search in words ("Toyota Camry under $30,000"). */
  query: string;
  /** What this search cost, so the free plan's budget is visible. */
  callsToday: number;
  dailyCap: number;
  /** Why the list is empty, when it is not simply "nothing matched". */
  note: string | null;
}
