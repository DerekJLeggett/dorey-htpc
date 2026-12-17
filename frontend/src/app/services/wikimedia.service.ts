import { Injectable, inject } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';

/**
 * Wikipedia / Wikimedia / Wikidata read client.
 *
 * Three keyless endpoints, one funnel: every request goes through
 * NativeBridgeService (plugin-http on the desktop shell, the LAN shim's
 * /__lan/proxy elsewhere), so the webview cookie jar never sees Wikimedia
 * traffic and CORS never applies in the shell.
 *
 * The Action API (`w/api.php`) is the workhorse, not the old REST summary
 * endpoint: exact-title summaries return `type: "disambiguation"` for the
 * most common station queries ("KJZZ" is a disambiguation page; the station
 * is "KJZZ (FM)"), so every lookup is exact-title first, then a scored
 * search fallback. `pageprops.disambiguation` marks the trap without a
 * second request — and it is an EMPTY string, so presence is the signal.
 *
 *  - Wikipedia  → lead extract, lead image, article URL, Wikidata id
 *  - Commons    → licence metadata for the article's lead image file
 *  - Wikidata   → official website (P856), MusicBrainz artist id (P434)
 *
 * Station matching is MEDIUM-aware. A call sign may be both a radio and a
 * television station in different markets ("KJZZ" is KJZZ-TV in Salt Lake
 * City AND KJZZ-FM in Phoenix); a radio lookup must never render the TV
 * station's article, logo and website.
 *
 * Etiquette (mediawiki.org/wiki/API:Etiquette): identify the client with
 * Api-User-Agent, keep requests serial, cache aggressively. The CDN also
 * rate-limits per IP — observed live: HTTP 429 with `Retry-After: 22` after
 * a dozen quick requests from one host — so requests are spaced, and a 429
 * parks ALL traffic until the cool-off passes.
 */

const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';

/** Wikimedia's robot policy asks for a descriptive client UA (browser-safe). */
const API_USER_AGENT = 'thedorey/0.2 (https://thedorey.com; media client)';

/** Hard cap on retained lookups — station/artist churn must not leak. */
const CACHE_LIMIT = 300;

/** Minimum gap between Wikimedia requests (serial, not parallel). */
const REQUEST_GAP_MS = 300;
/** Cool-off when a 429 arrives without a usable Retry-After. */
const DEFAULT_BLOCK_MS = 30_000;
/** Never park longer than this, however large Retry-After claims. */
const MAX_BLOCK_MS = 5 * 60_000;

/**
 * How long a resolved article/logo stays usable. Lead sections and logos of
 * stations and bands change on the order of months; a month is long enough
 * to keep the app offline-friendly and short enough to notice a rebrand.
 */
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Which scoring table a search hit is judged by. */
export type LookupKind = 'station' | 'artist' | 'generic';

/** Broadcast medium — decides which namesake article is the right one. */
export type StationMedium = 'radio' | 'tv';

/** One ranked search hit (title plus the HTML-ified snippet). */
export interface WikimediaSearchHit {
  title: string;
  snippet?: string;
}

/** A resolved article: what the info cards render. */
export interface WikimediaPage {
  title: string;
  /** Plain-text lead extract (no wikitext, no HTML). */
  extract?: string;
  /** Wikidata short description ("Classic hits radio station in Phoenix"). */
  description?: string;
  /** Lead image URL (Wikimedia tracking params stripped), when there is one. */
  image?: string;
  /** Lead image file title (`File:…`) — the licence lives on the file page. */
  imageFile?: string;
  /** Canonical article URL. */
  url?: string;
  /** Wikidata entity id (Q…) when the page is linked. */
  wikidataId?: string;
}

/** Station article plus the structured facts Wikidata knows about it. */
export interface StationInfo extends WikimediaPage {
  /** Official website (Wikidata P856) — the station's own homepage. */
  officialSite?: string;
}

/** Artist article plus the MusicBrainz identity, when Wikidata links one. */
export interface ArtistPageInfo extends WikimediaPage {
  /** MusicBrainz artist URL (Wikidata P434). */
  musicbrainzUrl?: string;
}

/** A reusable image that passed the licence check. */
export interface FreeImage {
  /** Thumbnail URL (tracking params stripped). */
  url: string;
  /** Plain-text credit line for attribution-required files. */
  credit?: string;
  /** Human-readable licence name ("Public domain", "CC BY-SA 4.0"…). */
  license: string;
  /** The file description page (attribution target). */
  filePage?: string;
}

/** extmetadata is a map of field → { value }. */
type ExtMetadata = Record<string, { value?: string } | undefined>;

interface RawPage {
  title?: string;
  missing?: boolean;
  fullurl?: string;
  pageimage?: string;
  thumbnail?: { source?: string };
  extract?: string;
  pageprops?: Record<string, unknown>;
  imageinfo?: Array<{
    thumburl?: string;
    url?: string;
    descriptionurl?: string;
    extmetadata?: ExtMetadata;
  }>;
}

interface QueryResponse<T> {
  query?: T;
}

// ── Pure helpers (exported for tests) ───────────────────────────────────

/**
 * Wikimedia appends campaign params to CDN thumbnail URLs
 * (`…png?utm_source=en.wikipedia.org&utm_campaign=api`). They are noise in a
 * cached artwork URL and a cache-busting hazard; strip them, keep the rest.
 */
export function stripTrackingParams(url: string | null | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$)/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.search = parsed.searchParams.toString(); // '' drops the '?'
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Strip the HTML the API leaves in extmetadata values (Artist/Credit). */
export function plainText(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Milliseconds to park after a 429, from Retry-After (seconds or an HTTP
 * date). Bounded: one absurd header must not disable enrichment for hours.
 */
export function retryAfterMs(headers: Pick<Headers, 'get'> | null | undefined): number {
  const raw = headers?.get?.('retry-after') ?? '';
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_BLOCK_MS, Math.round(seconds * 1000));
  }
  const at = Date.parse(raw);
  if (Number.isFinite(at)) {
    return Math.min(MAX_BLOCK_MS, Math.max(0, at - Date.now()));
  }
  return DEFAULT_BLOCK_MS;
}

/**
 * Free-licence gate for a Wikimedia file.
 *
 * Wikipedia hosts non-free ("fair use") files locally next to free ones, and
 * only Commons files are free by construction — so an accepted image must
 * positively match a free licence AND carry no non-free marker. Everything
 * ambiguous is rejected: showing an unlicensed logo is the failure mode we
 * are avoiding, not a missing logo.
 */
export function licenseVerdict(
  extmetadata: ExtMetadata | null | undefined,
): { free: boolean; license: string; credit?: string } {
  if (!extmetadata) {
    return { free: false, license: '' };
  }
  const license = plainText(
    [extmetadata['LicenseShortName']?.value, extmetadata['UsageTerms']?.value]
      .filter(Boolean)
      .join(' / '),
  );
  const nonFreeMarker = (extmetadata['NonFree']?.value ?? '').toLowerCase() === 'true';
  const nonFreeText = /non-?free|fair use|all rights reserved|copyright(ed)?|©/i.test(license);
  if (nonFreeMarker || nonFreeText || !license) {
    return { free: false, license };
  }
  const free = /public domain|\bpd\b|pd-|cc0|creative commons|cc[- ]by|attribution|gfdl|free art/i.test(
    license,
  );
  if (!free) {
    return { free: false, license };
  }
  const credit = plainText(
    extmetadata['Artist']?.value ?? extmetadata['Credit']?.value ?? '',
  ).slice(0, 120);
  return { free: true, license, credit: credit || undefined };
}

/**
 * How these articles describe themselves in a search hit's own blurb — the
 * evidence that a hit is about a broadcast SERVICE rather than about the
 * ordinary word it shares a name with.
 *
 * Deliberately narrow. "television network" / "radio network" and the
 * "broadcast …" forms are what network and multicast-channel articles say
 * ("American digital multicast television network", "operates four broadcast
 * networks"); without them those articles scored 0 and lost to the
 * common-noun page — live: the guide row "TBN" rendered *TBN Ciskei* (a
 * bantustan-era station) while *Trinity Broadcasting Network* sat first in
 * the results, and "ION" rendered the physics article *Ion* over *Ion
 * Television*. A blanket "broadcast"/"broadcaster" match is the documented
 * opposite trap: it put the Australian Broadcasting Corporation above the
 * American ABC News on a tie, so neither word appears here.
 */
const RADIO_SIGNAL = /radio station|member station|public radio|\bfm radio\b|\bam radio\b|radio network/;
const TV_SIGNAL = /television station|\btv station\b|television network|\btv network\b|broadcast television|broadcast network/;

/**
 * Score one search hit. Search ranks by relevance to the raw text, which
 * puts a disambiguation page or the namesake TV station above the radio
 * station the listener actually tuned; these tables fix that.
 *
 * The medium signals read the hit's BLURB, not its title: a title's medium
 * word is the API's disambiguator (`Smile (TV network)`), and counting it as
 * evidence about the hit let every sibling "(TV network)" article score as a
 * station and outrank the network actually asked for.
 */
export function hitScore(
  hit: WikimediaSearchHit,
  kind: LookupKind,
  medium: StationMedium = 'radio',
): number {
  const title = (hit.title ?? '').toLowerCase();
  const snippet = plainText(hit.snippet).toLowerCase();
  const text = `${title} ${snippet}`;
  let score = 0;

  // Title shape: "KJZZ" vs "KJZZ (FM)". A dab page rarely says
  // "(disambiguation)" in its title — it says "…most commonly refers to:"
  // in its snippet (live: "ABC News" is a dab page whose snippet reads
  // "ABC News most commonly refers to:").
  if (
    /\(disambiguation\)/.test(title) ||
    /may refer to|most commonly refers to|commonly refers to|topics referred to the same term/.test(text)
  ) {
    score -= 20;
  }
  // Articles that are clearly the wrong medium.
  if (/\b(album|song|single|film|tv series|video game)\b/.test(title)) {
    score -= 6;
  }
  if (kind === 'station') {
    const radioSignal = RADIO_SIGNAL.test(snippet);
    const tvSignal = TV_SIGNAL.test(snippet);
    if (medium === 'tv') {
      // A TV lookup wants the television station; a call sign shared with a
      // radio station must not win on proximity.
      score += tvSignal ? 5 : 0;
      score -= radioSignal ? 5 : 0;
      if (/\(tv\)|\btv\b/.test(title)) score += 3;
      if (/\((fm|am)\)/.test(title)) score -= 3;
    } else {
      score += radioSignal ? 5 : 0;
      score -= tvSignal ? 5 : 0;
      if (/\((fm|am)\)/.test(title)) score += 3;
      if (/\(tv\)|\btv\b/.test(title)) score -= 3;
    }
    // No blanket "broadcast" bonus: it fired on any broadcaster's blurb and
    // outranked the exact-name article on a tie (live: the lineup's "ABC
    // News" resolved to "Australian Broadcasting Corporation" — "principal
    // public broadcaster" — over "ABC News (United States)"). Relevance
    // order decides when neither hit names the medium.
  } else if (kind === 'artist') {
    if (/\b(band|singer|musician|rapper|songwriter|composer|duo|producer)\b/.test(text)) score += 5;
    if (/\(band\)|\(singer\)|\(musician\)/.test(title)) score += 3;
    if (/\bborn\b/.test(snippet)) score += 1;
    if (/\b(album|song|film|series)\b/.test(title)) score -= 3;
  }
  return score;
}

/**
 * Best hit for a lookup kind. Ties keep the API's own relevance order
 * (Array.prototype.sort is stable); a hit that only scored negatively is
 * dropped rather than shown as a wrong article.
 *
 * `exclude` is the title already fetched and rejected (a disambiguation
 * page, or the namesake of the other medium). Search offers that same page
 * back under its bare title, and its snippet can score positive off words
 * like "broadcast" — re-picking it wasted the second fetch and resolved to
 * nothing (live: "ABC News" → the dab page, again).
 */
export function pickSearchHit(
  hits: WikimediaSearchHit[] | null | undefined,
  kind: LookupKind,
  medium: StationMedium = 'radio',
  exclude?: string | null,
): string | null {
  const skip = (exclude ?? '').trim().toLowerCase();
  const scored = (hits ?? [])
    .filter((h) => !!h?.title?.trim())
    .map((h, index) => ({ title: h.title.trim(), score: hitScore(h, kind, medium), index }))
    .filter((h) => !skip || h.title.toLowerCase() !== skip);
  if (scored.length === 0) {
    return null;
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const best = scored[0];
  if (/\(disambiguation\)$/i.test(best.title) || best.score < 0) {
    return null;
  }
  // A generic lookup has no signal to judge by — take the API's first hit
  // unless it is explicitly the wrong kind.
  return kind === 'generic' && best.score === 0 ? scored[0].title : best.title;
}

/**
 * Normalise a broadcast label into a searchable station name: OTA labels
 * arrive as "KJZZ HD2", "94.5 KOOL-FM", "KJZZ 91.5". The HD subchannel and
 * trailing frequency are not part of the article title.
 */
export function stationSearchQuery(label: string | null | undefined): string {
  return (label ?? '')
    .replace(/\bhd\s?[1-9]\b/gi, ' ')
    .replace(/\b\d{2,3}\.\d\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Append the CORS opt-in MediaWiki requires for cross-origin reads. */
export function withCorsOrigin(url: string): string {
  return /[?&]origin=/.test(url) ? url : `${url}${url.includes('?') ? '&' : '?'}origin=*`;
}

/** Canonical article URL for a title (the API's own fullurl wins when present). */
export function wikiUrl(title: string): string | undefined {
  const trimmed = (title ?? '').trim();
  if (!trimmed) {
    return undefined;
  }
  return `https://en.wikipedia.org/wiki/${encodeURIComponent(trimmed.replace(/\s+/g, '_'))}`;
}

/** True when the Action API marked this page as a disambiguation page. */
function isDisambiguation(page: RawPage): boolean {
  return !!page.pageprops && 'disambiguation' in page.pageprops;
}

/**
 * Does an exact-title hit describe the OTHER medium? "KJZZ" → KJZZ (FM) is a
 * radio article; a tuned radio call sign must not resolve to the namesake TV
 * station (live bug: "KJZZ HD2" rendered KJZZ-TV in Salt Lake City).
 */
function mediumMismatch(page: RawPage, medium: StationMedium): boolean {
  const props = page.pageprops ?? {};
  const shortDesc = typeof props['wikibase-shortdesc'] === 'string' ? props['wikibase-shortdesc'] : '';
  // Identity lives in the short description and the FIRST sentence. Later
  // sentences routinely name sister services ("…its radio division"), and
  // matching those rejected brand articles outright: a guide row named
  // "ABC News" resolved to nothing because its lead mentions ABC News Radio.
  const extract = page.extract ?? '';
  const firstSentence = extract.match(/^.*?[.!?](?:\s|$)/)?.[0] ?? extract.slice(0, 160);
  const text = `${shortDesc} ${firstSentence}`.toLowerCase();
  return medium === 'radio'
    ? /television station|\btv station\b/.test(text)
    : /radio station|\bmember station\b/.test(text);
}

function toPage(page: RawPage): WikimediaPage {
  const props = page.pageprops ?? {};
  const shortDesc = props['wikibase-shortdesc'];
  const wikidataId = props['wikibase_item'];
  return {
    title: (page.title ?? '').trim(),
    extract: (page.extract ?? '').trim() || undefined,
    description: typeof shortDesc === 'string' ? plainText(shortDesc) || undefined : undefined,
    image: stripTrackingParams(page.thumbnail?.source),
    imageFile: page.pageimage ? `File:${page.pageimage}` : undefined,
    url: page.fullurl || wikiUrl(page.title ?? ''),
    wikidataId: typeof wikidataId === 'string' ? wikidataId : undefined,
  };
}

// ── Service ─────────────────────────────────────────────────────────────

@Injectable({ providedIn: 'root' })
export class WikimediaService {
  private bridge = inject(NativeBridgeService);
  /** Per-profile SQLite cache (desktop shell; null in a plain browser). */
  private nativeMedia = inject(NativeMediaService);
  private profiles = inject(ProfileService);

  /** key → in-flight/settled lookup. Misses evict themselves (see memo). */
  private readonly cache = new Map<string, Promise<unknown>>();
  /** Earliest time the next Wikimedia request may start (serial spacing). */
  private nextRequestAt = 0;
  /** Set by a 429; every request short-circuits until it passes. */
  private blockedUntil = 0;

  /** Clear retained lookups (tests; a settings "refresh metadata" action). */
  clearCache(): void {
    this.cache.clear();
  }

  /** True while a rate-limit cool-off is running (no requests are sent). */
  get blocked(): boolean {
    return Date.now() < this.blockedUntil;
  }

  /**
   * Resolve a broadcast station (OTA call sign, radio-browser name, IPTV
   * channel) to its encyclopedia article + official site. Null when there
   * is no article — the caller renders without the card.
   */
  async lookupStation(name: string, medium: StationMedium = 'radio'): Promise<StationInfo | null> {
    const query = stationSearchQuery(name);
    if (!query) {
      return null;
    }
    return this.lookupCached(`station:${medium}:${query.toLowerCase()}`, async () => {
      const page = await this.lookupPage(query, 'station', medium);
      if (!page) {
        return null;
      }
      const officialSite = page.wikidataId
        ? await this.wikidataValue(page.wikidataId, 'P856')
        : null;
      return { ...page, officialSite: officialSite ?? undefined };
    });
  }

  /**
   * Resolve an artist/band name to its article plus the MusicBrainz artist
   * URL. Article lookups go through the scored search (so "The Band" does
   * not resolve to an album of the same name).
   */
  async lookupArtist(name: string): Promise<ArtistPageInfo | null> {
    const query = (name ?? '').trim();
    if (!query) {
      return null;
    }
    return this.lookupCached(`artist:${query.toLowerCase()}`, async () => {
      const page = await this.lookupPage(query, 'artist');
      if (!page) {
        return null;
      }
      const mbid = page.wikidataId
        ? await this.wikidataValue(page.wikidataId, 'P434')
        : null;
      return {
        ...page,
        musicbrainzUrl: mbid ? `https://musicbrainz.org/artist/${mbid}` : undefined,
      };
    });
  }

  /**
   * The station's own lead image, but only when its file licence is free.
   *
   * Deliberately NOT a free-text Commons search: "KJZZ logo" returns the
   * SALT LAKE CITY television station's mark for a Phoenix radio query
   * (verified live), so a name search would paste the wrong station's logo
   * onto the row. The article's lead image is the one image tied to the
   * article we resolved. Fair-use/non-free files return null — a missing
   * logo is the intended fallback, because the app re-serves these images
   * to LAN clients.
   */
  async resolveStationLogo(
    name: string,
    medium: StationMedium = 'radio',
  ): Promise<FreeImage | null> {
    const query = stationSearchQuery(name);
    if (!query) {
      return null;
    }
    return this.lookupCached(`logo:${medium}:${query.toLowerCase()}`, async () => {
      const page = await this.lookupPage(query, 'station', medium);
      if (!page?.imageFile) {
        return null;
      }
      const info = await this.fileInfo(page.imageFile);
      const verdict = licenseVerdict(info?.extmetadata);
      if (!verdict.free || !info?.thumburl) {
        return null;
      }
      return {
        url: stripTrackingParams(info.thumburl) ?? info.thumburl,
        credit: verdict.credit,
        license: verdict.license,
        filePage: info.descriptionurl,
      };
    });
  }

  /**
   * Exact-title page first (one request, redirects followed), then the
   * scored search. Disambiguation pages and namesake-of-the-other-medium
   * pages are treated as misses.
   */
  private async lookupPage(
    query: string,
    kind: LookupKind,
    medium: StationMedium = 'radio',
  ): Promise<WikimediaPage | null> {
    const exact = await this.fetchPages(query);
    const exactPage = exact.find((p) => !p.missing);
    let rejectedTitle: string | null = null;
    if (exactPage) {
      if (
        !isDisambiguation(exactPage) &&
        !(kind === 'station' && mediumMismatch(exactPage, medium))
      ) {
        return toPage(exactPage);
      }
      rejectedTitle = (exactPage.title ?? query).trim() || query;
    }
    const title = pickSearchHit(
      await this.search(query, kind),
      kind,
      medium,
      rejectedTitle,
    );
    if (!title) {
      return null;
    }
    const pages = await this.fetchPages(title);
    const page = pages.find(
      (p) =>
        !p.missing &&
        !isDisambiguation(p) &&
        !(kind === 'station' && mediumMismatch(p, medium)),
    );
    return page ? toPage(page) : null;
  }

  /** `list=search` over article namespace 0. */
  private async search(query: string, kind: LookupKind): Promise<WikimediaSearchHit[]> {
    const url =
      `${WIKIPEDIA_API}?action=query&format=json&formatversion=2` +
      `&list=search&srnamespace=0&srlimit=5` +
      `&srsearch=${encodeURIComponent(query)}`;
    const json = await this.request<QueryResponse<{ search?: Array<{ title?: string; snippet?: string }> }>>(url);
    return (json?.query?.search ?? [])
      .map((row) => ({ title: (row?.title ?? '').trim(), snippet: row?.snippet }))
      .filter((row) => row.title.length > 0);
  }

  /** Page extracts + lead image (thumbnail and file name) + Wikidata link. */
  private async fetchPages(title: string): Promise<RawPage[]> {
    if (!title?.trim()) {
      return [];
    }
    const url =
      `${WIKIPEDIA_API}?action=query&format=json&formatversion=2&redirects=1` +
      `&prop=extracts|pageimages|pageprops|info&inprop=url` +
      `&exintro=1&explaintext=1&exsentences=4` +
      `&piprop=thumbnail|name&pithumbsize=400` +
      `&titles=${encodeURIComponent(title)}`;
    const json = await this.request<QueryResponse<{ pages?: RawPage[] }>>(url);
    return json?.query?.pages ?? [];
  }

  /**
   * Thumbnail URL + licence metadata for one File: title. Asking Wikipedia
   * also resolves files hosted on Commons (verified live for KPNX's logo).
   */
  private async fileInfo(
    fileTitle: string,
  ): Promise<{ thumburl?: string; descriptionurl?: string; extmetadata?: ExtMetadata } | null> {
    const url =
      `${WIKIPEDIA_API}?action=query&format=json&formatversion=2` +
      `&prop=imageinfo&iiprop=${encodeURIComponent('url|extmetadata')}` +
      `&iiurlwidth=400&titles=${encodeURIComponent(fileTitle)}`;
    const json = await this.request<QueryResponse<{ pages?: RawPage[] }>>(url);
    const info = json?.query?.pages?.[0]?.imageinfo?.[0];
    if (!info) {
      return null;
    }
    return {
      thumburl: info.thumburl ?? info.url,
      descriptionurl: info.descriptionurl,
      extmetadata: info.extmetadata,
    };
  }

  /** First statement value for a Wikidata property (string/entity values). */
  private async wikidataValue(entityId: string, property: string): Promise<string | null> {
    if (!/^Q\d+$/.test(entityId)) {
      return null;
    }
    const url =
      `${WIKIDATA_API}?action=wbgetclaims&format=json` +
      `&entity=${encodeURIComponent(entityId)}&property=${encodeURIComponent(property)}`;
    const json = await this.request<{
      claims?: Record<string, Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>>;
    }>(url);
    const value = json?.claims?.[property]?.[0]?.mainsnak?.datavalue?.value;
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
    // Some properties (e.g. an entity-valued claim) arrive wrapped.
    if (value && typeof value === 'object' && 'id' in value) {
      const id = (value as { id?: unknown }).id;
      return typeof id === 'string' ? id : null;
    }
    return null;
  }

  /**
   * One request helper: identifies the client, serialises the traffic (the
   * bridge's raw fetch is used instead of getJson precisely so 429s and
   * Retry-After are visible), and never throws at call sites.
   */
  private async request<T>(url: string): Promise<T | null> {
    if (this.blocked) {
      return null;
    }
    await this.throttle();
    try {
      // `origin=*` is what makes MediaWiki emit CORS headers (verified live:
      // without it the response carries none, and a plain browser/LAN tab
      // cannot read it). It also allowlists the Api-User-Agent header. The
      // shell is CORS-free either way; this is for the browser paths.
      const res = await this.bridge.fetch(withCorsOrigin(url), {
        headers: { 'Api-User-Agent': API_USER_AGENT },
      });
      if (res.status === 429) {
        this.blockedUntil = Date.now() + retryAfterMs(res.headers);
        return null;
      }
      if (!res.ok) {
        return null;
      }
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  /** Space requests: one slot at a time, REQUEST_GAP_MS apart. */
  private async throttle(): Promise<void> {
    const now = Date.now();
    const wait = Math.max(0, this.nextRequestAt - now);
    this.nextRequestAt = Math.max(now, this.nextRequestAt) + REQUEST_GAP_MS;
    if (wait > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
    }
  }

  /**
   * Read-through lookup: in-memory → per-profile SQLite (the shell applies
   * the TTL) → network. This collapses the 15 s metadata poll, the
   * station-list refresh and the now-playing card onto one promise, and lets
   * a restarted app render the card before the network answers.
   *
   * Only positive answers are persisted: caching "no article" for a month
   * would outlive the article's creation, and a transient failure must be
   * retryable on the next tick.
   */
  private lookupCached<T>(key: string, load: () => Promise<T | null>): Promise<T | null> {
    const profileId = this.profiles.activeProfileId();
    // Profile-scoped memo key: switching profiles must not surface the other
    // profile's cached article (the SQLite rows are already per profile).
    const memoKey = `${profileId}:${key}`;
    const existing = this.cache.get(memoKey) as Promise<T | null> | undefined;
    if (existing) {
      return existing;
    }

    const pending = (async (): Promise<T | null> => {
      const stored = await this.readStored<T>(key, profileId);
      if (stored) {
        return stored;
      }
      const value = await load().catch(() => null);
      if (value != null) {
        await this.writeStored(key, value, profileId);
      }
      return value;
    })().then((value) => {
      if (value == null) {
        this.cache.delete(memoKey);
      }
      return value;
    });

    this.cache.set(memoKey, pending);
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.cache.delete(oldest);
    }
    return pending;
  }

  /** Cached payload for this profile, or null when absent/unparseable. */
  private async readStored<T>(key: string, profileId: number): Promise<T | null> {
    if (!this.nativeMedia.available) {
      return null; // plain browser: session memo only
    }
    try {
      const raw = await this.nativeMedia.wikiCacheGet(key, CACHE_TTL_MS, profileId);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  /** Persist a resolved lookup (best-effort: a cache miss is not an error). */
  private async writeStored(key: string, value: unknown, profileId: number): Promise<void> {
    if (!this.nativeMedia.available) {
      return;
    }
    try {
      await this.nativeMedia.wikiCachePut(key, JSON.stringify(value), profileId);
    } catch {
      // ignore — the next lookup simply refetches
    }
  }
}
