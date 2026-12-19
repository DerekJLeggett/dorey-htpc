import { Injectable, inject, signal } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';
import { RadioStation } from '../models/radio-station.model';
import { FeedMetadata } from '../models/feed-metadata.model';
import type { BriefingNarration, FeedBriefingStatus } from '../models/feed-briefing.model';
import type { PodcastAiEpisode, PodcastCaptureProgress } from '../models/podcast-ai.model';
import type { CaptureRow } from './home-insights.util';
import { parseUpcomingGuide } from '../models/upcoming-guide.model';
import type {
  UpcomingGuide,
  UpcomingGuideWire,
  UpcomingQuery,
} from '../models/upcoming-guide.model';

/** Start acknowledgement for {@link NativeMediaService.runTunerScan}. */
export type TunerScanStart =
  | { started: true; native: true }
  | { started: false; native: true; busy: true }
  | {
      started: false;
      native: false;
      success: boolean;
      error: string | null;
      imported: number;
      outputFile: string | null;
    };

/** One alert near the visitor (mirrors Rust `vicinity_alerts::VicinityAlert`). */
/** Per-provider capture bound (mirrors Rust `IptvHostCap`). */
export interface IptvHostCap {
  effective: number;
  chosen: number | null;
  default: number;
  envSet: boolean;
}

/** The internet-radio pause/rewind window (mirrors Rust `RadioBuffer`). */
/** One disk cache's two bounds, from `artwork_cache_limits` /
 *  `podcast_audio_limits`. */
export interface CacheLimits {
  maxMb: number;
  ttlDays: number;
  chosenMaxMb: number | null;
  chosenTtlDays: number | null;
  defaultMaxMb: number;
  defaultTtlDays: number;
  envSet: boolean;
}

/** How long a live view nobody is watching keeps its tuner. */
export interface LiveLease {
  effective: number;
  chosen: number | null;
  default: number;
  envSet: boolean;
  disabled: boolean;
}

/** The live-OTA switches (`ota_options`). */
export interface OtaOptions {
  transcode: boolean;
  captions: boolean;
  chosenTranscode: boolean | null;
  chosenCaptions: boolean | null;
  envSet: boolean;
}

/** One background worker and whether it is on (`workers`). */
export interface WorkerSwitch {
  id: string;
  label: string;
  env: string;
  note: string;
  on: boolean;
  envOff: boolean;
  chosenOff: boolean;
}

/** Which whisper runs, where, and how many threads it may take. */
export interface SttSettings {
  device: string;
  threads: number;
  chosenDevice: string | null;
  chosenThreads: number | null;
  defaultThreads: number;
  envSet: boolean;
  remoteOk: boolean;
}

export interface RadioBuffer {
  effective: number;
  chosen: number | null;
  default: number;
  envSet: boolean;
}

export interface IptvCaptureCap {
  effective: number;
  chosen: number | null;
  recommended: number;
  default: number;
  threads: number;
  envSet: boolean;
}

export interface VicinityAlert {
  kind: 'weather' | 'missing-kid';
  title: string;
  detail: string;
  /** NWS severity (`Extreme` / `Severe`); null for a poster, and absent from a
   *  shell that predates the field — which tones nothing rather than guessing. */
  severity?: string | null;
  distanceKm: number;
  link: string | null;
  imageUrl: string | null;
}

/** What the area's weather is doing now (mirrors Rust `WeatherNow`). */
export interface WeatherNow {
  temperature: number | null;
  unit: string;
  summary: string;
  wind: string | null;
  precip: number | null;
}

/** One day of the everyday forecast (mirrors Rust `WeatherDay`): a NWS day
 *  period with the night that follows it, so a person reads a day and not a
 *  half of one. */
export interface WeatherDay {
  name: string;
  high: number | null;
  low: number | null;
  unit: string;
  summary: string;
  wind: string | null;
  precip: number | null;
  today: boolean;
}

/** One hour of the strip under the day rows (mirrors Rust `WeatherHour`). */
export interface WeatherHour {
  time: string;
  temperature: number | null;
  unit: string;
  summary: string;
  precip: number | null;
  now: boolean;
}

/** The area's everyday forecast (mirrors Rust `weather_forecast::WeatherForecast`). */
export interface WeatherForecast {
  place: string;
  now: WeatherNow | null;
  days: WeatherDay[];
  /** The hours left of today, when the hourly wire answered (older shells send none). */
  hours?: WeatherHour[];
  source: string;
  /** Minutes old when this is the last stored read replayed after a refusal. */
  ageMinutes?: number | null;
}

/** One on-air EPG event (mirrors Rust psip::PsipEventRow). */
export interface PsipEventRow {
  eventId: number;
  /** Seconds relative to the station's STT clock; negative = on air. */
  startOffsetSeconds: number;
  durationSeconds: number;
  title: string;
  description: string | null;
  rating: string | null;
}

/** One virtual channel's guide rows (mirrors Rust psip::PsipChannelGuide). */
export interface PsipChannelGuide {
  vchannel: string;
  shortName: string;
  sourceId: number;
  programNumber: number;
  events: PsipEventRow[];
}

/** One country in the self-contained IPTV catalog. */
export interface IptvCountry {
  code: string;
  name: string;
  flag: string | null;
  stations: number;
}

/** A catalog station: identity + streams only — never EPG. */
export interface IptvStation {
  id: string;
  name: string;
  country: string;
  categories: string[];
  languages: string[];
  logo: string | null;
  logoCandidates?: string[];
  streamUrl: string | null;
  streams: string[];
}

/**
 * Outcome of one IPTV guide collection. The guide comes from the local
 * Schedules Direct capture's streaming lineups (`lineups`, preference order),
 * so `missing` counts favorites none of them has a station for — those show a
 * guide gap, not an error.
 */
export interface IptvEpgRefreshResult {
  stations: number;
  programs: number;
  lineups: string[];
  missing: number;
  errors: string[];
}

/** Locally collected guide airing for a favorited IPTV channel. */
export interface IptvEpgEntry {
  programId: string;
  startTime: string;
  endTime: string;
  isLive: boolean;
  title: string;
  category: string;
  /** Drawer-only fields: sent when the timeline is asked for with `details`. */
  airingId?: number;
  stationId?: string;
  durationMinutes?: number;
  description?: string;
  episodeTitle?: string | null;
  iconUrl?: string | null;
}

export interface IptvTimelineChannel {
  stationId: string;
  channelName: string;
  logoUrl: string | null;
  logoCandidates?: string[];
  streamUrl: string | null;
  isWorking: boolean;
  epg: IptvEpgEntry[];
  /** Where this channel's stored guide came from, e.g.
   *  "Schedules Direct · USA-AMZPV-X". */
  guideSource?: string | null;
  /** Why the channel has no guide rows (null when it has them). */
  guideGap?: string | null;
}

/**
 * How much of the starred IPTV lineup Schedules Direct covers, and which
 * favorites are gaps. `catalogStations` counts the ones a guide CAN attach
 * to (a broadcast/provider id is not a matching failure).
 */
export interface EpgCoverage {
  stations: number;
  catalogStations: number;
  covered: number;
  /** Favorites pointed at a guide channel by hand. */
  mapped: number;
  lineups: string[];
  gaps: EpgGap[];
  /**
   * Starred ids the bundled catalog does not know at all (a retired directory
   * uuid, an id iptv-org renamed, an `@SD` broadcast mint from before those
   * got their own kind). No guide can attach to one, and it is NOT a matching
   * failure — the fix is to re-star the station, which is why the panel names
   * the count instead of hiding them among the catalog stations.
   */
  unknown: number;
  /**
   * The ids behind `unknown`, each with what its shape says it is (a retired
   * directory uuid, a numeric legacy id, an `@SD` broadcast mint, a regional
   * copy of a brand the catalog dropped). A count alone is not actionable.
   */
  unknowns: EpgUnknown[];
}

/** Catalog stations with guide schedules in the local Schedules Direct capture. */
export interface IptvEpgAvailability {
  coveredStationIds: string[];
  lineups: string[];
}

/** One starred id the catalog cannot resolve, and what it looks like. */
export interface EpgUnknown {
  stationId: string;
  reason: string;
}

export interface EpgGap {
  stationId: string;
  name: string;
  mapped: boolean;
  reason: string;
}

/** A guide channel the user assigned to a favorite by hand. */
export interface EpgStationMap {
  stationId: string;
  sdStation: string;
  lineup: string;
  label: string | null;
}

/** One guide channel offered for a favorite the bridge cannot place. */
export interface EpgCandidate {
  lineup: string;
  sdStation: string;
  callsign: string;
  name: string | null;
  vchannel: string;
  /** 0-3 exact tiers, 4 same words, 9 shares a word (needs a human). */
  score: number;
  reason: string;
  /** The channel this station is mapped to right now. */
  current: boolean;
}

export interface EpgCandidates {
  stationId: string;
  stationName: string;
  country: string;
  mapped: EpgStationMap | null;
  lineups: string[];
  candidates: EpgCandidate[];
}

/** One on-air PSIP event (now/next) for a live OTA TV session. */
export interface LivePsipProgram {
  title: string;
  description: string | null;
  rating: string | null;
  /** Seconds relative to now: <= 0 already started. */
  startsInSeconds: number;
  durationSeconds: number;
}

/** One virtual channel's now/next, decoded from the live mux capture. */
export interface LivePsipChannel {
  vchannel: string | null;
  shortName: string | null;
  programNumber: number | null;
  now: LivePsipProgram | null;
  next: LivePsipProgram | null;
}

export interface LivePsipSnapshot {
  channels: LivePsipChannel[];
  captureAgeSeconds: number;
}

/** Stage of a running EPG fetch (mirrors Rust psip::EpgProgress). */
export interface EpgProgress {
  stage: 'tuning' | 'tables' | 'eit' | 'ett' | 'done' | string;
  done: number;
  total: number;
}

/** The whole mux's guide (mirrors Rust psip::PsipGuide). */
export interface PsipGuide {
  rf: number;
  /** Station GPS seconds at the STT read — the "now" offsets hang from. */
  stationGpsSeconds: number;
  /** Station clock minus real clock, in days (dead encoder clocks exist). */
  stationClockAgeDays: number;
  channels: PsipChannelGuide[];
}

// ----------------------------------------------------------------------------
// Schedules Direct local-DB EPG (mirrors Rust sd_epg.rs) — the user's own
// ~/.xmltv/SchedulesDirect.DB capture, read-only. Present on every platform.
// ----------------------------------------------------------------------------

/** One lineup found in the local Schedules Direct capture. */
export interface SdLineupInfo {
  lineup: string;
  name: string | null;
  location: string | null;
  transport: string | null;
  channels: number;
}

/**
 * The Schedules Direct OTA lineup the tuner admin and broadcast guide read
 * (Phoenix metro). The capture may carry satellite lineups too — scoping to
 * this one keeps thousands of irrelevant channels out of the station picker
 * and the guide.
 */
export const SD_OTA_LINEUP = 'USA-OTA-85345';

/** Readiness of the local Schedules Direct capture (sd_epg_status). */
/** Native SD capture client state (sd_grab_status / `sd://grab` events). */
export interface SdGrabStatus {
  /** The capture records SD credentials (link done). */
  linked: boolean;
  running: boolean;
  /** Phase label while running ("login", "lineups", …). */
  phase: string | null;
  /** UTC stamp of the last successful grab. */
  ok: string | null;
  /** Last grab error, else null. */
  error: string | null;
  /** Unix seconds before which the automatic scheduler will not retry
   *  (null = no wait). A refused account stands down for a day. */
  retryAt?: number | null;
  /** Unix seconds of the last FAILED attempt (null = the last one worked).
   *  Persisted by the shell, so About can date a failure that happened
   *  before the app restarted. */
  failedAt?: number | null;
}

export interface SdEpgStatus {
  available: boolean;
  dbPath: string;
  lineups: SdLineupInfo[];
  stations: number;
  lastDay: string | null;
  /** Latest lineup download stamp (UTC) — when the grab last refreshed. */
  lastDownloaded: string | null;
  /** How old {@link lastDownloaded} is, in whole days. */
  ageDays: number | null;
  error: string | null;
}

/** One SD guide event; offsets are seconds relative to the fetch moment. */
export interface SdEpgEventRow {
  title: string;
  description: string | null;
  rating: string | null;
  startOffsetSeconds: number;
  endOffsetSeconds: number;
  /**
   * SD programID ("EP…"/"SH…"/"MV…") — the join key for the artwork
   * sidecar (sd_epg_program_detail). Null for synthetic "Program <n>" rows.
   */
  programId: string | null;
  /** SD genres joined ("Drama, Mystery"), with "Movie" appended when the
   *  airing is a film — the one genre field the movie browser reads. */
  category?: string | null;
}

/** One channel's SD guide rows (mirrors Rust sd_epg::EpgChannelGuide). */
export interface SdEpgChannelGuide {
  vchannel: string;
  shortName: string;
  stationId: string;
  displayName: string;
  events: SdEpgEventRow[];
}

/** The whole lineup's guide (mirrors Rust sd_epg::SdGuide). */
export interface SdGuide {
  lineup: string;
  /** UTC epoch seconds at fetch time — the anchor for the offsets. */
  nowUtcSeconds: number;
  channels: SdEpgChannelGuide[];
}

/** One artwork image of an SD program (mirrors Rust sd_epg::SdArtworkImage). */
export interface SdArtworkImage {
  /** base64 of the image bytes — the webview builds a data: URL. */
  dataBase64: string;
  /** mime for the data: URL (SD images are jpeg; png/webp allowed). */
  mime: string;
  aspect: string | null;
  width: number | null;
  height: number | null;
  category: string | null;
  tier: string | null;
}

/** One SD cast member, with a headshot when the sidecar has one (base64). */
export interface SdCastMember {
  name: string;
  personId: string | null;
  role: string | null;
  /** base64 headshot bytes (jpeg) when the sidecar has one, else null. */
  imageBase64: string | null;
}

/** A cast member's full celebrity record (Phase-3 sidecar; mirrors Rust). */
export interface SdCelebrity {
  personId: string;
  name: string;
  characters: string[];
  birthplace: string | null;
  birthday: string | null;
  bio: string | null;
  images: SdArtworkImage[];
}

/** The artwork fetcher's own record of its last run (`.status.json`). */
export interface SdArtworkRun {
  atMs: number;
  /** `running` | `done` | `aborted`. */
  state: string;
  images?: number | null;
  programs?: number | null;
  /** SD's own words when it stopped the run (the daily image counter). */
  reason?: string | null;
}

/**
 * Freshness of the SD artwork sidecar (mirrors Rust sd_epg::SdArtworkStatus).
 *
 * The fetching is a cron job on the HOST, so this is the only way a page can
 * tell a show that carries no artwork from a downloader that stopped.
 */
export interface SdArtworkStatus {
  root: string;
  exists: boolean;
  programs: number;
  newestMs: number | null;
  ageHours: number | null;
  lastRun: SdArtworkRun | null;
}

/** Artwork + cast + program-facts enrichment (sd_epg_program_detail). */
export interface SdProgramDetail {
  programId: string;
  /** Series-level id (EP → SH root); cast headshots resolve under it. */
  seriesId: string | null;
  artwork: SdArtworkImage[];
  cast: SdCastMember[];
  /** SD program facts (the modal's info beyond title/description). */
  genres: string[];
  originalAirDate: string | null;
  isNew: boolean | null;
  isRepeat: boolean | null;
  movieYear: number | null;
  movieQuality: string | null;    /** episode | series | movie | sports (null when SD carries none). */
    entityType: string | null;
    /** Series/program description (descriptions tier fallback). */
    description: string | null;
    /** Full celebrity records where the sidecar has one. */
    celebrities: SdCelebrity[];
}

/** One resolved airing (mirrors Rust sd_epg::SdProgramAiring). */
export interface SdProgramAiring {
  programId: string;
  /** Per-episode title (episodeTitle150) — '' when SD carries none. */
  episodeTitle: string;
  description: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
}

/** One title-search hit (mirrors Rust sd_epg::SdProgramMatch). */
export interface SdProgramMatch {
  programId: string;
  title: string;
}

/** One capture station for the mapping picker (mirrors Rust sd_epg::SdStationInfo). */
export interface SdStationInfo {
  /** `<CALLSIGN>.us@SD` — store this in a station mapping. */
  stationId: string;
  callsign: string;
  displayName: string | null;
  /** Network/subchannel brand ("ION Mystery HD") — the recognizable name. */
  affiliate: string | null;
  /** Station logo URL (SD's public S3 bucket). */
  logoUrl: string | null;
  /** Virtual channel in the lineup ("8.1"). */
  channum: string | null;
  /** Broadcast facts from the lineup channel entry (details JSON). */
  atscMajor: number | null;
  atscMinor: number | null;
  /** Physical RF the station broadcasts on (UHF/VHF channel number). */
  uhfVhf: number | null;
  ota: boolean;
  /** Schedule rows present (0 = an empty guide). */
  scheduleRows: number;
}

/** Progress of the Rust-side native scan job (tuner_scan_status). */
export interface TunerScanStatus {
  phase: 'scanning' | 'done' | 'error';
  currentRf: number;
  total: number;
  done: number;
  found: number;
  imported: number;
  /**
   * Channels whose tuner reported lock. Windows band scans report this
   * instead of `found` while sweeping (a locked mux is the on-air unit
   * there, and services only appear once the tables are read).
   */
  locked?: number;
  /** Stray scan processes killed before the sweep (they held the tuner). */
  reaped?: number;
  /** The channels XML the Windows scan wrote (kept for inspection). */
  outputFile?: string | null;
  error: string | null;
}

/** One song in the music library (mirrors Rust store::MusicTrack). */
export interface MusicPlaylist {
  id: string;
  name: string;
  trackIds: string[];
}

/**
 * One source an outlet contributed to the index (mirrors Rust
 * `store::OutletSource`): what it was, when it ran, and how many distinct
 * entities that ONE piece added.
 */
export interface PodcastKeep {
  /** What the pipeline enforces right now. */
  effective: number;
  /** About's saved choice, if any. */
  chosen: number | null;
  /** The deployment env var / built-in default. */
  default: number;
  envSet: boolean;
  /** Shows with their own window, keyed by feed URL. */
  overrides: Record<string, number>;
}

export interface OutletSource {
  /** `article` (a subscribed RSS story) or `episode` (a transcribed podcast). */
  sourceKind: string;
  sourceId: string;
  title: string;
  publishedMs: number;
  analysedMs: number;
  entities: number;
}

export interface OutletProfile {
  outlet: string;
  lean: string;
  sensationalism: string;
  sourcing: string;
  confidence: string;
  rationale: string;
  evidence: string[];
  sampleSize: number;
  model: string | null;
  generatedMs: number;
}

export interface EntitySummary {
  key: string;
  name: string;
  kind: string;
  /**
   * The child category the model filed it under — `Automobile` for a Honda
   * Passport, inside kind `thing` — folded onto the shell's own list.
   *
   * Three states, and the page needs all of them to show the truth: a label;
   * `''` = asked and no label fitted (it groups under its KIND); `null` = never
   * asked, so the background pass still will. A person's own answer through
   * the dossier's picker is stored the same way, which is why "no category"
   * and "let the model decide" are different choices.
   */
  category: string | null;
  mentions: number;
  sources: number;
  lastMs: number;
  /**
   * Mentions with no quote yet. Zero for everything analysed since the prompt
   * started asking one for a `mentioned` entity, non-zero for the library that
   * predates it — the shell fills those in a source at a time, so the page
   * shows the count rather than leaving an empty dossier unexplained.
   */
  unquoted?: number;
}

/**
 * How much of the entity quote backfill is left (mirrors Rust
 * `store::EntityQuoteProgress`). `missing` mentions sit in `sources` sources
 * inside the index's window; `asked` of those have already had their model
 * turn, and `lastMs` dates the newest one — a queue that is draining shows
 * `asked` climbing while `missing` falls.
 */
export interface EntityQuoteProgress {
  missing: number;
  sources: number;
  asked: number;
  lastMs: number;
}

/**
 * Analyses the entity index could not finish (mirrors Rust
 * `store::EntityAnalysisHealth`). A failed source is parked for `retryMs` and
 * contributes nothing to the index in the meantime, so a stalled analyser and
 * a library with nothing new look identical without this.
 */
export interface EntityAnalysisHealth {
  failed: number;
  lastMs: number;
  lastError: string;
  model: string;
  /** Sources the analyser finished inside the parked window. */
  analysed: number;
  /** The newest finished analysis EVER: 0 when none has landed here. */
  lastDoneMs: number;
}

/** Finished analyses per hour: a rate, so a starved worker is visible. */
export interface EntityAnalysisThroughput {
  analysed: number;
  hours: number;
  perHour: number;
}

/** One UTC day of finished analyses, for the index-growth trend. */
export interface EntityAnalysisDay {
  dayStartMs: number;
  analysed: number;
}

export interface EntityMention {
  entityKey: string;
  name: string;
  kind: string;
  /** `Automobile`; empty when the model named none. */
  category: string;
  relation: 'said' | 'about' | 'mentioned' | string;
  byWhom: string;
  quote: string;
  stance: string;
  sourceKind: string;
  sourceId: string;
  sourceTitle: string;
  outlet: string;
  publishedMs: number;
}

/** One thing said about (or by) an entity, from one source. */
export interface BriefingPoint {
  /** `said` (it spoke), `about` (by somebody) or `mentioned`. */
  relation: string;
  byWhom: string;
  /** Verbatim, or empty when the source carried no quotable sentence. */
  quote: string;
  stance: string;
  sourceKind: string;
  sourceId: string;
  sourceTitle: string;
  outlet: string;
  publishedMs: number;
  /** What the source itself is about — the stand-in for a missing quote. */
  synopsis: string;
}

/** One entity on the home page's briefing, counted inside its window. */
export interface BriefingEntity {
  key: string;
  name: string;
  kind: string;
  /** Same three states as `EntitySummary.category`. */
  category: string | null;
  mentions: number;
  sources: number;
  lastMs: number;
  /** The newest mention per source, newest first. */
  points: BriefingPoint[];
}

/** The home page's entity briefing: what the library is talking about now. */
export interface EntityBriefing {
  windowDays: number;
  generatedMs: number;
  entities: BriefingEntity[];
}

/**
 * An entity gaining attention: distinct sources naming it in the recent
 * window, against the same-length window before it (mirrors Rust
 * `store::EntityMover`). Counted in SOURCES, not mentions — one outlet
 * repeating a name ten times is one voice.
 */
export interface EntityMover {
  key: string;
  name: string;
  kind: string;
  /** Same three states as `EntitySummary.category`. */
  category: string | null;
  recent: number;
  previous: number;
  /**
   * Distinct sources naming it with each stance in the recent window. A
   * source that carried no stance is in none of them, so these do not have
   * to sum to `recent`.
   */
  positive: number;
  negative: number;
  neutral: number;
  disputed: number;
  lastMs: number;
}

/** One subscribed feed's AI summary: what that publication is reporting now. */
export interface FeedSummary {
  feedUrl: string;
  /** The subscription's current title. */
  provider: string;
  summary: string;
  /** Stored stories the prompt read. */
  articleCount: number;
  model: string | null;
  generatedMs: number;
  /** Newest story the summary covers (its staleness stamp). */
  newestMs: number;
}

/** One stored RSS article row (mirrors Rust `store::FeedArticle`). */
export interface StoredFeedArticle {
  articleId: string;
  feedUrl: string;
  provider: string;
  category: string;
  title: string;
  topic: string;
  titleLocal: string | null;
  link: string | null;
  published: string | null;
  publishedMs: number;
  excerpt: string | null;
  contentHtml?: string | null;
  fetchedMs: number;
  imageUrl: string | null;
  author: string | null;
  tags: string;
}

/** How long stored RSS articles are kept (the shell's own answer). */
export interface FeedRetention {
  effectiveDays: number;
  chosenDays: number | null;
  defaultDays: number;
  envSet: boolean;
}

/**
 * The library's claim checks in one read (mirrors Rust
 * `store::ClaimCheckSummary`). `unverified` is an answer — nothing in this
 * library addresses the claim — not a failure.
 */
export interface ClaimCheckSummary {
  corroborated: number;
  contradicted: number;
  unverified: number;
  checkedSources: number;
  pendingSources: number;
  /** Verdicts per day for the last seven days, oldest first. */
  trend: ClaimDay[];
  /** How each outlet's own checks held up, busiest first. */
  outlets: ClaimOutlet[];
}

/** One outlet's checks (mirrors Rust `store::ClaimOutletRow`). */
export interface ClaimOutlet {
  outlet: string;
  corroborated: number;
  contradicted: number;
  unverified: number;
}

/** One day of the claims trend (mirrors Rust `store::ClaimDay`). */
export interface ClaimDay {
  dayMs: number;
  corroborated: number;
  contradicted: number;
  unverified: number;
}

export interface ClaimCitation {
  sourceKind: string;
  sourceId: string;
  title: string;
  outlet: string;
  snippet: string;
  /** The article's own URL or the episode's page (null when none is known). */
  url?: string | null;
}

export interface ClaimCheck {
  claim: string;
  verdict: 'corroborated' | 'contradicted' | 'unverified' | string;
  rationale: string;
  citations: ClaimCitation[];
  model: string | null;
  generatedMs: number;
}

/**
 * One stored check with the source it came from — what a verdict pill opens
 * (mirrors Rust `store::ClaimVerdictRow`).
 */
export interface ClaimVerdictRow {
  claim: string;
  verdict: string;
  rationale: string;
  citations: ClaimCitation[];
  sourceKind: string;
  sourceId: string;
  sourceTitle: string;
  outlet: string;
  /** Where the checked story can be opened (null when none is known). */
  sourceUrl?: string | null;
  generatedMs: number;
}

export interface SourceAnalysis {
  sourceKind: string;
  sourceId: string;
  state: string;
  title: string;
  outlet: string;
  publishedMs: number;
  synopsis: string;
  conclusions: string[];
  intent: string;
  tone: string;
  claims: string[];
  model?: string | null;
  error?: string | null;
  updatedMs: number;
}

export interface MusicLyrics {
  trackId: string;
  state: 'done' | 'none' | 'failed';
  lyrics: string;
  summary: string;
  model?: string | null;
  error?: string | null;
  updatedMs: number;
}

/**
 * One row of the shell's recording index (`recordings_list`), which is the
 * SAME table the organizer, the retention sweep and the recovery pass work on.
 * Snake_case because the Rust store serializes it as-is.
 */
export type LibraryRecordingRow = CaptureRow;

export interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  /** Persisted catalog cover used by the artist/album browser. */
  artworkUrl: string | null;
  /** Station the song was heard on. */
  station: string | null;
  /** Absolute path of the tagged per-song file. */
  filePath: string;
  durationSeconds: number;
  /** The radio capture this song was cut from. */
  sourceCapture: string | null;
  firstHeardMs: number;
  lastHeardMs: number;
  /** How many airings of this song the library has recorded. */
  heardCount: number;
  /** The shell says this row is a broadcast ad tag, not a song (see the badge). */
  adTag?: boolean;
}

export interface MusicAdsStatus {
  enabled: boolean;
  /** The deployment turned the sweep off; a page cannot lift that. */
  deploymentOff: boolean;
  /** Rows the library still holds that the next pass will drop. */
  tagged: number;
}

export interface MusicOrganizeItem {
  id: string;
  artist: string;
  title: string;
  reason: string;
}

/** Result of a music-library organize pass (mirrors Rust OrganizeReport). */
export interface MusicOrganizeReport {
  dryRun: boolean;
  scanned: number;
  commercials: MusicOrganizeItem[];
  duplicates: MusicOrganizeItem[];
  missing: MusicOrganizeItem[];
  bytesFreed: number;
  removed: number;
}

/** Result of one music-library sweep (mirrors Rust SweepReport). */
export interface MusicScanReport {
  captures: number;
  processed: number;
  tracks: number;
  duplicates: number;
  skipped: number;
  failed: number;
  pending: number;
  error: string | null;
}

/** One scheduled DVR recording (mirrors Rust store::DvrSchedule). */
export interface DvrScheduleRow {
  id: string;
  station_id: string;
  program_id: number;
  show_title: string;
  episode_title: string | null;
  description: string | null;
  channel_name: string;
  stream_url: string;
  /** EPG window, epoch ms (UTC). */
  start_time_ms: number;
  end_time_ms: number;
  created_at_ms: number;
  /** scheduled | recording | completed | failed | missed | cancelled */
  status: string;
  series_key: string | null;
  file_path: string | null;
  size_bytes: number | null;
  error: string | null;
  /**
   * The recorder was ended from OUTSIDE (a deploy, the stall reaper, the OOM
   * killer) rather than failing on the stream. Decided by the shell's signature
   * table (`failure_analysis::stopped_from_outside`) and absent/false
   * otherwise — `error` cannot say it, because a signal death and an AC-3
   * refusal both end in a kill note.
   */
  stoppedOutside?: boolean;
  /**
   * The signature table's own sentence for this row's error, when it has one
   * ("the app exited while this capture was running", "the recordings drive
   * filled up"). Absent when no known signature matches, in which case
   * `error` is the only answer there is.
   */
  cause?: string | null;
}

/**
 * One organizer run (mirrors library_organize::run). Lists are arrays until
 * they outgrow the result budget, then `{ items, shown, total }` — the page
 * only ever shows counts and the note.
 */
export interface LibraryOrganizeResult {
  action: string;
  dryRun: boolean;
  groupBy?: string;
  count: number;
  retitledCount?: number;
  genreCount?: number;
  moved?: unknown;
  retitled?: unknown;
  skipped?: unknown;
  errors?: unknown;
  note: string;
  // report: the failures the survey identified, priced and explained.
  failed?: number;
  /** Failed captures that never wrote media — what `delete_failed` removes. */
  failedWorthless?: number;
  /** Failed captures that still hold a playable partial — kept. */
  failedPlayable?: number;
  diagnosed?: number;
  undiagnosed?: number;
  failedCaptures?: OrganizeFailedCapture[] | { items: OrganizeFailedCapture[]; shown?: number; total?: number };
  /** Captures that hold less than 80% of the airing they were booked for. */
  partials?: number;
  /** Library rows whose capture is no longer on disk (what `prune_stale` clears). */
  stale?: number;
  staleCaptures?: OrganizeStaleCapture[] | { items: OrganizeStaleCapture[]; shown?: number; total?: number };
  /** `prune_stale` refused, e.g. the recordings folder is not mounted. */
  refused?: string;
  partialCaptures?: OrganizePartialCapture[] | { items: OrganizePartialCapture[]; shown?: number; total?: number };
  // delete_failed
  keptPlayable?: number;
  // recover: a partial capture that says it completed.
  found?: number;
  markedFailed?: number;
  deleted?: number;
  rescheduled?: number;
  freedMib?: number;
}

/**
 * A library row whose capture is gone from disk. A join merges an airing's
 * parts into the first file and deletes the rest, so the segments' rows
 * outlive their media: tiles that cannot play, which `prune_stale` clears.
 * `deploy` names the build that cut the airing when the capture carried its
 * own mark.
 */
export interface OrganizeStaleCapture {
  file: string;
  title: string | null;
  channel: string | null;
  startedAt: string;
  status?: string | null;
  deploy?: { version: string; atMs: number; parts: number } | null;
  note: string;
}

/**
 * A capture whose scheduled airing was not filled, but whose row still says
 * it completed (ffmpeg exits 0 when a feed simply ends, so nothing looks like
 * an error). `recover` is what fixes them.
 */
export interface OrganizePartialCapture {
  file: string;
  title: string | null;
  channel: string | null;
  startedAt: string;
  mib: number;
  /** "capture ended early — 10 min of video for a 60 min window …" */
  note: string;
  diagnosisKind?: string | null;
  likelyCause?: string | null;
  diagnosisError?: string | null;
  capture?: { deleted?: boolean; kept?: boolean; wouldDelete?: boolean; bytes?: number; mib?: number; reason?: string; error?: string };
  rescheduled?: { scheduled: boolean; title?: string; channel?: string; startMs?: number; alreadyScheduled?: boolean; reason?: string };
}

/**
 * One failed capture in a survey (mirrors library_organize::report).
 * `likelyCause` is the first line of the stored post-mortem, when one exists;
 * the full text lives in `<capture>.diagnosis.json` and on the library row.
 */
export interface OrganizeFailedCapture {
  file: string;
  title: string | null;
  channel: string | null;
  startedAt: string;
  error: string | null;
  mib: number;
  playable: boolean;
  diagnosisKind: string | null;
  likelyCause: string | null;
  diagnosisError: string | null;
}

/**
 * The organizer's last background pass (mirrors library_organize::auto_pass).
 * `report` is read-only evidence; `applied` is present only when the pref
 * lets the pass move files, and only the second one ever changed the disk.
 */
export interface LibraryOrganizeAutoStatus {
  generatedMs: number | null;
  enabled: boolean;
  report: LibrarySurvey | null;
  /** The rows the same pass cleared because their capture is gone. */
  pruned?: OrganizerPrune | null;
  applied: LibraryOrganizeResult | null;
  note?: string;
}

/**
 * What a background pass cleared whose capture is gone from disk
 * (mirrors `library_organize::prune_stale`). `refused` means it could not
 * judge the library at all — an unmounted recordings folder, not an empty one.
 */
export interface OrganizerPrune {
  action: string;
  dryRun?: boolean;
  count: number;
  found?: number;
  freedMib?: number;
  removed?:
    | {
        file: string;
        title?: string | null;
        deploy?: OrganizeResumedCapture['deploy'] | null;
        note?: string;
      }[]
    | { items: unknown[]; shown?: number; total?: number };
  skipped?: unknown;
  refused?: string;
  note?: string;
}

/**
 * One capture whose airing an update cut, from the capture's own
 * `<stem>.deploy.json` (the shell writes it when it resumes the airing).
 */
export interface OrganizeResumedCapture {
  file: string;
  title: string | null;
  channel: string | null;
  startedAt: string;
  deploy: { version: string; atMs: number; parts: number };
}

/** The `report` action's answer (no `count`: nothing was changed). */
export interface LibrarySurvey {
  action: string;
  captures: number;
  shows: number;
  failed: number;
  organized: number;
  missingFiles?: number;
  /** Failed captures that never wrote media — what `delete_failed` removes. */
  failedWorthless?: number;
  /** Failed captures that still hold a playable partial — kept. */
  failedPlayable?: number;
  diagnosed?: number;
  undiagnosed?: number;
  failedCaptures?:
    | OrganizeFailedCapture[]
    | { items: OrganizeFailedCapture[]; shown?: number; total?: number };
  /** Captures whose own sidecar says an update cut their airing. */
  resumedAfterUpdate?: number;
  resumedCaptures?:
    | OrganizeResumedCapture[]
    | { items: OrganizeResumedCapture[]; shown?: number; total?: number };
  /** How many parts were rejoined into one file, across those captures. */
  rejoinedParts?: number;
  /** Captures that hold less than 80% of the airing they were booked for. */
  partials?: number;
  partialCaptures?:
    | OrganizePartialCapture[]
    | { items: OrganizePartialCapture[]; shown?: number; total?: number };
  note: string;
}

/** One airing the app thinks the user would want recorded. */
export interface AutoRecordSuggestion {
  key: string;
  stationId: string;
  channel: string;
  title: string;
  episodeTitle: string | null;
  start: string;
  end: string;
  at: number;
  category: string | null;
  score: number;
  reason: string;
  /** What put it on the list: a series rule, a show in the library, a genre. */
  basis: 'series' | 'show' | 'genre' | string;
  booked?: boolean;
}

/** What one accepted suggestion did. */
export interface AutoRecordBookResult {
  key?: string;
  booked: boolean;
  alreadyScheduled?: boolean;
  reason?: string;
  title?: string;
  channel?: string;
  start?: string;
}

/** The stored suggestion queue (mirrors auto_record::run_pass). */
export interface AutoRecordStatus {
  generatedMs: number | null;
  mode: 'off' | 'suggest' | 'auto' | string;
  model: string | null;
  windowEndMs?: number;
  tasteShows: { title: string; count: number }[];
  genres: { genre: string; count: number }[];
  candidates: AutoRecordSuggestion[];
  booked: AutoRecordBookResult[];
  note: string;
}

/** What one series sweep booked (mirrors Rust `series_sweep::SweepReport`). */
export interface DvrSeriesSweepReport {
  rules: number;
  wanted: number;
  booked: number;
  already: number;
  unresolved: number;
  /** Airings left alone because their slot was already taken. */
  clashes: number;
  /** Airings past the pass's per-rule / per-pass caps. */
  capped: number;
  /** Airings still waiting for a free tuner/stream slot, booked when one frees. */
  deferred: number;
}

/** One rule's share of the last sweep (mirrors Rust `series_sweep::RuleStat`). */
export interface DvrSeriesRuleStat {
  key: string;
  stationId: string;
  showTitle: string;
  /** Airings the stored guide holds for this rule. */
  wanted: number;
  booked: number;
  already: number;
  unresolved: number;
  clashes: number;
  capped: number;
  /** Airings of this rule still waiting for a slot. */
  deferred: number;
}

/** The last sweep, dated (mirrors Rust `series_sweep::SweepState`). */
export interface DvrSeriesSweepState {
  atMs: number;
  report: DvrSeriesSweepReport;
  /** One row per enabled rule; absent on a shell that predates them. */
  rules?: DvrSeriesRuleStat[];
  /**
   * Airings the sweep is HOLDING for a free slot (its own 90 s retry queue).
   *
   * Absent on a shell that predates the field, which is why the page reads it
   * as `[]` rather than as "nothing is waiting" — the two are the same answer
   * here, and an older shell cannot be asked.
   */
  deferredAirings?: DvrSeriesDeferredAiring[];
}

/** One airing a series sweep deferred because its slot was taken. */
export interface DvrSeriesDeferredAiring {
  ruleKey: string;
  showTitle: string;
  stationId: string;
  channelName: string;
  streamUrl: string;
  startMs: number;
  endMs: number;
}

/** One "record every episode" rule (mirrors Rust store::SeriesRule). */
export interface DvrSeriesRuleRow {
  key: string;
  station_id: string;
  show_title: string;
  enabled: boolean;
  created_at_ms: number;
}

/** One saved OTA radio station (mirrors Rust store::OtaRadioStation). */
export interface OtaRadioStation {
  /** Channel frequency in kHz (101100 = 101.1 MHz). */
  frequencyKhz: number;
  /** Display name: manual rename, else first RDS PS, else null. */
  name: string | null;
  /** Last RDS Program Service string read from the broadcast. */
  rdsPs: string | null;
  /** 0–100 quality score from the scan. */
  signalScore: number;
  /** Station broadcasts an HD Radio (IBOC) digital signal (nrsc5 probed). */
  hd: boolean;
  /** Caption language for this station's speech-to-text (null = the
   *  deployment default): 'translate' (auto-detect → English captions),
   *  'auto' (verbatim in the spoken language) or a pinned ISO-639 code. */
  lang?: string | null;
  band: 'fm' | string;
  createdAtMs: number;
  lastSeenAtMs: number;
}

/**
 * One HD Radio subchannel of a scanned carrier (mirrors Rust
 * store::HdSubchannel). HD2+ only — the station row itself is HD1 — and
 * `format` is the SIS program type the scan's single nrsc5 probe reported
 * ("Rock", "Foreign Language"), the only per-subchannel identity the mux
 * carries.
 */
export interface HdSubchannel {
  /** Carrier frequency in kHz — joins the parent OtaRadioStation. */
  frequencyKhz: number;
  /** nrsc5 program number: 1 = HD2, 2 = HD3, 3 = HD4. */
  program: number;
  format: string | null;
}

/** Payload of `radio://meta` — HD Radio SIS/PSD fields from nrsc5. */
export interface RadioMetaEvent {
  sessionId: string;
  field: 'name' | 'song' | 'artist';
  value: string;
}

/** Progress of the Rust-side OTA radio scan job (radio_ota_scan_status). */
export interface OtaRadioScanStatus {
  phase: 'sweeping' | 'naming' | 'done' | 'error';
  /** Scan position in kHz while sweeping/probing, else 0. */
  currentKhz: number;
  total: number;
  done: number;
  found: number;
  /** Stray rtl scanner processes killed at scan start (0 when none). */
  reaped?: number;
  /** Why an outcome needs explaining — a sweep that found no carrier (with
   *  the best signal it saw) or a cancel; null when the scan spoke for itself. */
  notice?: string | null;
  error: string | null;
}

/** Finished native capture (mirrors Rust SessionFinishedEvent). */
export interface NativeSessionFinished {
  sessionId: string;
  /** 'radio' | 'iptv' — the capture kind. */
  kind: string;
  title: string;
  channel: string;
  filePath: string;
  fileName: string | null;
  sizeBytes: number;
  durationSeconds: number;
  success: boolean;
  error: string | null;
}

/**
 * Angular client for the shell's native media sessions (Rust; see
 * src-tauri/src/media.rs) — the two-mode replacement for thedoreyclient's
 * media endpoints:
 *
 *  - radio_record_start  — ffmpeg captures a radio station stream into the
 *    recordings folder; indexed as kind 'radio' when it ends.
 *  - iptv_timeshift_start — rolling capture of a live IPTV stream; the
 *    webview plays the growing file through the asset protocol.
 *  - tuner_live_start    — OTA: dvbv5-zap tunes the channel, ffmpeg remuxes
 *    to a live HLS playlist served through the asset protocol.
 *  - media_stop          — finalize a session by id (clean ffmpeg trailer).
 *  - station_mappings_*  — local SQLite CRUD for broadcast channel → station
 *    mappings (formerly thedoreyclient's tuner database).
 *  - tuner_list / tuner_channels_list / tuner_scan_run — the jar's tuner
 *    scanning workflow: enumerate tuners, sweep ATSC frequencies with
 *    dvbv5-scan, and store the found services for station mapping.
 *
 * Every call is a safe no-op returning null/false in a plain browser —
 * callers gate on `available`.
 */
@Injectable({ providedIn: 'root' })
export class NativeMediaService {
  private bridge = inject(NativeBridgeService);

  /** Most recent finished capture session (media://finished from Rust). */
  readonly lastSessionFinished = signal<NativeSessionFinished | null>(null);

  /** Most recent started capture session (media://started from Rust). */
  readonly lastSessionStarted = signal<{
    sessionId: string;
    kind: string;
    title: string;
    channel: string;
  } | null>(null);

  private sessionsListening = false;

  /**
   * A request to put ONE capture on this screen, from the shell
   * (`commands::play_recording_on_screen`) — the kiosk has no pointer, so this
   * is the only way to ask it to play a specific file. The token makes a
   * repeat request for the SAME file play again instead of looking like the
   * answer the page already acted on.
   */
  readonly playOnScreenRequest = signal<{ filePath: string; token: number } | null>(null);
  requestPlayOnScreen(filePath: string): void {
    const path = String(filePath ?? '').trim();
    if (!path) {
      return;
    }
    this.playOnScreenRequest.set({ filePath: path, token: Date.now() });
  }

  /** Message from the most recent failed invoke (null when none failed). */
  readonly lastInvokeError = signal<string | null>(null);

  /**
   * True when a shell answers this page's commands.
   *
   * This used to be `bridge.isDesktop`, which conflates two facts: "the Rust
   * commands exist" and "this is a desktop OS". Every page's load begins with
   * `if (!available) return;`, so a page that reported a MOBILE platform did no
   * work at all — the boot simply stopped after the retention pass, with no
   * error, no failed request and nothing pending, which read like a hang for an
   * afternoon (bench 2026-11-13: an Android UA on the LAN gateway drew 0
   * channels and 3 IPC calls). The LAN half of that is fixed in platform-info
   * (a gateway page is served by the host's desktop shell); this is the other
   * half, so the app's OWN mobile shell is not a blank app. Desktop-ONLY
   * features — ffmpeg, autostart, the updater, host dialogs — stay gated on
   * `bridge.isDesktop` at each call site, where they belong.
   */
  get available(): boolean {
    return this.bridge.isNative;
  }

  /**
   * OTA tuner hardware probe (cached): does this machine have the rtl-sdr
   * tools the tuner paths need? False outside the desktop shell by
   * definition; a missing/failed command counts as false. The UI asks this
   * up front — "tuner hardware unavailable in this build" — instead of
   * surfacing cryptic spawn failures (Windows ships no rtl-sdr binaries).
   */
  private tunerHardwareProbe?: Promise<boolean>;
  async tunerHardware(): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    this.tunerHardwareProbe ??= this.invoke<boolean>('tuner_available').then(
      (v) => v === true,
    );
    return this.tunerHardwareProbe;
  }

  /** Listen for media://finished events; safe to call repeatedly. */
  ensureSessionEvents(): void {
    if (this.sessionsListening || !this.available) {
      return;
    }
    this.sessionsListening = true;
    void (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        await listen<{
          session_id: string;
          kind: string;
          title: string;
          channel: string;
        }>('media://started', (event) => {
          const p = event.payload;
          this.lastSessionStarted.set({
            sessionId: p.session_id,
            kind: p.kind,
            title: p.title,
            channel: p.channel,
          });
        });
        await listen<{
          session_id: string;
          kind: string;
          title: string;
          channel: string;
          file_path: string;
          file_name: string | null;
          size_bytes: number;
          duration_seconds: number;
          success: boolean;
          error: string | null;
        }>('media://finished', (event) => {
          const p = event.payload;
          this.lastSessionFinished.set({
            sessionId: p.session_id,
            kind: p.kind,
            title: p.title,
            channel: p.channel,
            filePath: p.file_path,
            fileName: p.file_name,
            sizeBytes: p.size_bytes,
            durationSeconds: p.duration_seconds,
            success: p.success,
            error: p.error,
          });
        });
      } catch {
        this.sessionsListening = false;
      }
    })();
  }

  /**
   * Invoke a command whose success value carries no information (Rust
   * `Result<(), String>` serializes to null) and treat resolution itself as
   * success. The generic invoke() collapses errors into null, so a
   * `!== null` check on those commands misreads every success as failure.
   */
  private async invokeUnit(cmd: string, args?: Record<string, unknown>): Promise<void> {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke(cmd, args);
      this.lastInvokeError.set(null);
    } catch (err) {
      const message =
        typeof err === 'string'
          ? err
          : err instanceof Error
            ? err.message
            : JSON.stringify(err);
      console.warn(`[native-media] ${cmd} failed:`, message);
      this.lastInvokeError.set(message);
      throw new Error(message);
    }
  }

  private async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<T>(cmd, args);
      this.lastInvokeError.set(null);
      return result;
    } catch (err) {
      // Keep the real reason visible: a swallowed error used to surface
      // in the UI as the misleading "unavailable in this shell".
      const message = typeof err === 'string' ? err : err instanceof Error ? err.message : JSON.stringify(err);
      console.warn(`[native-media] ${cmd} failed:`, message);
      this.lastInvokeError.set(message);
      return null;
    }
  }

  /** Start recording a radio station natively; returns the session id. */
  async startRadioRecording(input: {
    streamUrl: string;
    stationName: string;
    stationUuid: string;
  }): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string>('radio_record_start', {
      streamUrl: input.streamUrl,
      stationName: input.stationName,
      stationUuid: input.stationUuid,
    });
  }

  /**
   * Start a native IPTV capture ("Record" button in the desktop shell): a
   * rolling ffmpeg copy of the live stream into the recordings folder, named
   * like EPG-scheduled files when a title hint is given ("Show__Channel").
   * Returns the session id — keep it and pass it to `stop()` to finalize.
   */
  async startTimeshift(input: {
    streamUrl: string;
    channelName: string;
    /** Optional "Show__Channel" hint so manual files read like EPG ones. */
    title?: string;
  }): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string>('iptv_timeshift_start', {
      streamUrl: input.streamUrl,
      channelName: input.channelName,
      title: input.title ?? null,
    });
  }

  /**
   * Start a native OTA/broadcast live session: the shell tunes the channel
   * (dvbv5-zap) and remuxes to a live HLS playlist via ffmpeg. Returns the
   * session id; fetch the playable playlist with `tunerPlaylistUrl`.
   */
  async startTunerLive(input: {
    atscUrl: string;
    channelName: string;
  }): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string>('tuner_live_start', {
      atscUrl: input.atscUrl,
      channelName: input.channelName,
    });
  }

  /**
   * Asset-protocol URL of a live tuner session's HLS playlist (null while
   * the session is unknown/teardown). The playlist is only returned once the
   * tuner has produced its first segment, so it is immediately playable.
   */
  async tunerPlaylistUrl(id: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string | null>('tuner_playlist_url', { id });
  }

  /**
   * Asset-protocol URL of a live OTA TV session's caption WebVTT (null until
   * the shell's caption recorder has produced a track — ccextractor missing
   * or a station with no captions means null forever). The WebVTT is
   * REWRITTEN by the recorder as the broadcast grows, and WebKitGTK caches
   * asset:// responses aggressively, so each <track> fetch must cache-bust
   * (bustPlaylistCache) — pass the bustQuery through.
   */
  async tunerCaptionUrl(id: string, bustQuery: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    const url = await this.invoke<string | null>('tuner_caption_url', { id });
    if (!url) {
      return null;
    }
    return bustQuery ? `${url}${url.includes('?') ? '&' : '?'}${bustQuery}` : url;
  }

  /**
   * Asset-protocol URL of a live OTA TV session's TRANSLATED caption track.
   *
   * The shell translates the station's own CEA-608 lines with the local model
   * (`live_translate.rs`): only lines it has not seen before cost a model
   * turn, and the output keeps the broadcast's cue times, so the track stays
   * aligned with the programme. Polled like `tunerCaptionUrl` — the same
   * cache buster applies, because the shell rewrites the translated WebVTT in
   * place as the broadcast grows. Null until there is a track to translate,
   * and null again when the translator failed — `lastInvokeError()` then holds
   * the reason (missing or unreachable model), the same contract every other
   * call in this service uses.
   */
  async tunerCaptionTranslate(id: string, lang: string, bustQuery: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    const url = await this.invoke<string | null>('tuner_caption_translate', { id, lang });
    if (!url) {
      return null;
    }
    return bustQuery ? `${url}${url.includes('?') ? '&' : '?'}${bustQuery}` : url;
  }

  /**
   * On-air PSIP now/next for a live OTA TV session (desktop only). Decoded
   * from the session's own mux capture — the tuner is never re-tuned. Null
   * until the capture carries PSIP (or when the copy is disabled).
   */
  async tunerLivePsip(id: string): Promise<LivePsipSnapshot | null> {
    if (!this.available) {
      return null;
    }
    try {
      return await this.invoke<LivePsipSnapshot | null>('tuner_live_psip', { id });
    } catch {
      return null;
    }
  }

  /**
   * Asset-protocol URL of a live OTA radio session's whisper ST WebVTT
   * (null until the embedded stt daemon has produced its first track —
   * whisper missing or silence on air). The WebVTT is REWRITTEN by the
   * recorder as the broadcast grows, and WebKitGTK caches asset://
   * responses aggressively, so each poll carries a fresh cache buster —
   * same contract as tunerCaptionUrl above.
   */
  async radioCaptionUrl(id: string, bustQuery: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    const url = await this.invoke<string | null>('radio_caption_url', { id });
    if (!url) {
      return null;
    }
    return bustQuery ? `${url}${url.includes('?') ? '&' : '?'}${bustQuery}` : url;
  }

  /**
   * Transcript WebVTT text of a native radio recording (the batch whisper
   * job's <stem>.vtt beside the capture). Null until that batch has landed
   * a file — treat as "no transcript yet" rather than an error.
   */
  async radioRecordingTranscript(filePath: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string | null>('radio_recording_transcript', { filePath });
  }

  /**
   * Start a batch whisper transcription of a finished capture — radio AND
   * TV/IPTV video (whisper reads the mp4's audio track). Resolves false when
   * a transcript already exists; rejects with an actionable message when
   * whisper isn't installed or the file is gone.
   */
  async recordingTranscribe(filePath: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    return (await this.invoke<boolean>('recording_transcribe', { filePath })) === true;
  }

  /**
   * Provenance of a capture's transcript: 'captions' when the transcript is
   * the programme's own broadcast closed captions, 'whisper' when speech-to-
   * text produced it, null when there is no transcript yet.
   */
  /**
   * The deploy that cut this capture, from the capture's OWN sidecar.
   *
   * `deploy-cuts.json` keeps twenty entries and rolls over; the shell writes the
   * same fact beside the media when it resumes an interrupted airing, so a row
   * from last month still says which build interrupted it — and `parts > 1`
   * means the file is one recording rejoined from several segments.
   */
  async recordingDeployCut(
    filePath: string,
  ): Promise<{ version: string; atMs: number; parts: number } | null> {
    if (!this.available) {
      return null;
    }
    const mark = await this.invoke<
      { version?: string | null; atMs?: number | null; parts?: number | null } | null
    >('recording_deploy_cut', { filePath });
    if (!mark) {
      return null;
    }
    return {
      version: String(mark.version ?? '').trim(),
      atMs: Number(mark.atMs ?? 0) || 0,
      parts: Number(mark.parts ?? 0) || 0,
    };
  }

  async recordingTranscriptSource(
    filePath: string,
  ): Promise<'captions' | 'whisper' | null> {
    if (!this.available) {
      return null;
    }
    const source = await this.invoke<string | null>('recording_transcript_source', { filePath });
    return source === 'captions' || source === 'whisper' ? source : null;
  }

  /**
   * Language of a caption transcript (`en`, `es`, …); null for a whisper
   * transcript. A channel can broadcast Spanish captions on an English feed,
   * so the library says which language it is showing.
   */
  async recordingTranscriptLanguage(filePath: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string | null>('recording_transcript_language', { filePath });
  }

  /**
   * Rebuild a capture's transcript from scratch — its own captions first (in
   * the preferred language), whisper only when they are missing or in another
   * language. Resolves true when a whisper batch was queued.
   */
  async recordingTranscriptRetry(filePath: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    return (await this.invoke<boolean>('recording_transcript_retry', { filePath })) === true;
  }

  /** The language caption transcripts should be in (`en` by default). */
  async captionLanguage(): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string>('caption_language');
  }

  /** Concurrent stream-capture bound: what is enforced, chosen, recommended. */
  async iptvCaptureCap(): Promise<IptvCaptureCap | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<IptvCaptureCap>('iptv_capture_cap');
  }

  /** `null` clears the choice (env var / default apply again). */
  async iptvCaptureCapSet(cap: number | null): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('iptv_capture_cap_set', { cap });
  }

  /** Per-PROVIDER concurrent capture bound: enforced, chosen, default. */
  async iptvHostCap(): Promise<IptvHostCap | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<IptvHostCap>('iptv_host_cap');
  }

  /** `null` clears the choice (env var / default apply again). */
  async iptvHostCapSet(cap: number | null): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('iptv_host_cap_set', { cap });
  }

  /** Internet-radio pause/rewind window in minutes: enforced, chosen, default. */
  async artworkCacheLimits(): Promise<CacheLimits | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<CacheLimits>('artwork_cache_limits');
  }

  /** `null`s clear both bounds; out-of-range values are refused shell-side. */
  async artworkCacheLimitsSet(maxMb: number | null, ttlDays: number | null): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('artwork_cache_limits_set', { maxMb, ttlDays });
  }

  async podcastAudioLimits(): Promise<CacheLimits | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<CacheLimits>('podcast_audio_limits');
  }

  async podcastAudioLimitsSet(maxMb: number | null, ttlDays: number | null): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('podcast_audio_limits_set', { maxMb, ttlDays });
  }

  async liveLease(): Promise<LiveLease | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<LiveLease>('live_lease');
  }

  /** Seconds an abandoned view keeps its tuner; 0 = never, `null` = automatic. */
  async liveLeaseSet(secs: number | null): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('live_lease_set', { secs });
  }

  async sttSettings(): Promise<SttSettings | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<SttSettings>('stt_settings');
  }

  async sttSettingsSet(device: string | null, threads: number | null): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('stt_settings_set', { device, threads });
  }

  async otaOptions(): Promise<OtaOptions | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<OtaOptions>('ota_options');
  }

  /** `null` clears a switch; a live session keeps the flags it started with. */
  async otaOptionsSet(
    transcode: boolean | null,
    captions: boolean | null,
  ): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('ota_options_set', { transcode, captions });
  }

  async workers(): Promise<{ workers: WorkerSwitch[]; chosenOff: string[] } | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<{ workers: WorkerSwitch[]; chosenOff: string[] }>('workers');
  }

  /** Ids of the workers that should be OFF; an unknown id is refused shell-side. */
  async workersSet(off: string[]): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('workers_set', { off });
  }

  async radioBuffer(): Promise<RadioBuffer | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<RadioBuffer>('radio_buffer');
  }

  /** `null` clears the choice; out-of-range minutes are refused shell-side. */
  async radioBufferSet(minutes: number | null): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('radio_buffer_set', { minutes });
  }


  async captionLanguageSet(language: string): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('caption_language_set', { language });
  }

  /**
   * A representative frame from a native VIDEO capture, cached beside it as
   * `<stem>.poster.jpg` (the shell extracts it once, no model involved).
   * Null for audio-only captures or an undecodable frame.
   */
  async recordingPosterFrame(filePath: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string | null>('recording_poster_frame', { filePath });
  }

  /** One transcript-search hit (Rust-side RadioTranscriptHit shape). */
  async radioTranscriptSearch(
    query: string,
  ): Promise<Array<{ filePath: string; fileName: string; ts: string; text: string }> | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_transcript_search', { query });
  }

  /**
   * One-shot health snapshot of the media subsystem: tracked sessions
   * (with producing state), dongle state, store reachability. The single
   * diagnostic surface for external-media playback issues.
   */
  async mediaHealth(): Promise<{
    sessions: Array<{ id: string; kind: string; title: string; channel: string; producing: boolean }>;
    dongle: 'present' | 'busy' | 'absent' | 'unknown';
    storeOk: boolean;
    gpu?: string;
    /** Physical OTA tuners on the host — the DVR's concurrency limit. */
    tuners?: number;
    /**
     * OTA captures the host can carry at once: `tuners` capped by what the
     * encode path can carry (a Pi 4B enumerates two tuners but one safe
     * concurrent OTA capture). 0/absent = unknown — fall back to `tuners`.
     */
    otaCapacity?: number;
    /**
     * The same budget in ENCODE UNITS (0/absent = name table unknown): an SD
     * subchannel costs a third of an HD main, so pricing an airing needs the
     * units, not the slots. `otaUnitsUsed` is what the running sessions spend,
     * `otaHdUnits` the price of an unmeasured capture, and `otaProgramUnits`
     * the price of every programme the host has measured (`rf=N;program=M`).
     */
    otaUnits?: number;
    otaUnitsUsed?: number;
    otaHdUnits?: number;
    otaProgramUnits?: Record<string, number>;
    /**
     * Network captures the host runs at once (`media::network_capture_capacity`),
     * and how many are running now. An IPTV airing claims no tuner and no encode
     * units, so this slot count is the bound a schedule of streaming channels
     * over-subscribes. 0/absent = unknown — no warning is invented.
     */
    iptvCapacity?: number;
    iptvRunning?: number;
    /**
     * Live views the shell stopped because their client stopped checking in (a
     * closed tab, a kiosk reload), newest first — `media::sweep_idle_views`,
     * and it survives a restart. Absent on a shell that predates the sweep.
     */
    idleViewsFreed?: Array<{ atMs: number; kind: string; title: string; channel: string }>;
  } | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('media_health');
  }

  /** Alias for mediaHealth used by the DVR engine's tuner-cap check. */
  async healthSnapshot(): Promise<{
    sessions: Array<{ id: string; kind: string; title: string; channel: string; producing: boolean }>;
    dongle: 'present' | 'busy' | 'absent' | 'unknown';
    storeOk: boolean;
    gpu?: string;
    tuners?: number;
    /** See `mediaHealth`: the engine's real OTA ceiling (0 = unknown). */
    otaCapacity?: number;
    /** See `mediaHealth`: the budget in encode units, and each programme's price. */
    otaUnits?: number;
    otaUnitsUsed?: number;
    otaHdUnits?: number;
    otaProgramUnits?: Record<string, number>;
    /** See `mediaHealth`: the recorder's own bound on network captures. */
    iptvCapacity?: number;
    iptvRunning?: number;
    /** See `mediaHealth`: live views the shell stopped after their client vanished. */
    idleViewsFreed?: Array<{ atMs: number; kind: string; title: string; channel: string }>;
  } | null> {
    return this.mediaHealth();
  }

  /**
   * False once the session's native child exited (self-cleaned): its
   * playlist is frozen. The radio player's watchdog polls this so a dead
   * tuner surfaces as "retune" instead of looping stale audio.
   */
  async sessionAlive(id: string): Promise<boolean | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<boolean>('media_session_alive', { id });
  }

  /** Stop any media session by id (radio/timeshift/live). */
  async stop(id: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    return (await this.invoke<boolean>('media_stop', { id })) === true;
  }

  /**
   * "This live view is still on a screen." The shell stops a session nobody
   * has beated for a few minutes, so a closed tab cannot keep a transcode (or
   * a tuner) busy. False = the session is already gone.
   */
  async keepAlive(id: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      return (await this.invoke<boolean>('media_keepalive', { id })) === true;
    } catch {
      return false;
    }
  }

  /** Station mappings stored in the shell's SQLite database. */
  async listStationMappings(): Promise<
    Array<{
      scanned_channel_id: string;
      station_id: string;
      channel_url: string;
      channel_name: string | null;
      confidence: string;
      created_at_ms: number;
    }>
  > {
    if (!this.available) {
      return [];
    }
    return (await this.invoke('station_mappings_list')) ?? [];
  }

  /**
   * Tuners the host can be scanned with + the frequency lists available.
   * Linux: /dev/dvb adapters and dvb-apps scan files. Windows: the BDA
   * tuners TSDuck sees and one synthetic list the scan ignores (it rides
   * TSDuck's own region layout). `hint` explains an empty list.
   */
  async listTuners(): Promise<{
    tuners: string[];
    scanFiles: string[];
    defaultScanFile: string;
    hint?: string;
  } | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('tuner_list');
  }

  /** Previously scanned channels (the rows the mapping workflow edits). */
  async listScannedChannels(): Promise<
    Array<{
      id: string;
      rf_channel: number;
      frequency_hz: number;
      service_id: number;
      vchannel: string | null;
      service_name: string | null;
      adapter: string;
      scanned_at_ms: number;
    }>
  > {
    if (!this.available) {
      return [];
    }
    return (await this.invoke('tuner_channels_list')) ?? [];
  }

  /**
   * Start a tuner sweep and import the found services. Native path returns
   * immediately once the background job is running — poll
   * {@link tunerScanStatus} for progress; the legacy dvbv5-scan fallback
   * resolves only when the whole sweep finishes.
   */
  async runTunerScan(input?: {
    scanFile?: string;
    adapter?: number;
    replaceExisting?: boolean;
  }): Promise<TunerScanStart | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('tuner_scan_run', {
      scanFile: input?.scanFile ?? null,
      adapter: input?.adapter ?? null,
      replaceExisting: input?.replaceExisting ?? null,
    });
  }

  /** Progress of the native scan job (null before the first scan). */
  async tunerScanStatus(): Promise<TunerScanStatus | null> {
    return this.invoke('tuner_scan_status');
  }

  /**
   * Stop a running band scan. Windows only (TSDuck's tsscan sweeps for
   * minutes); false when there is nothing to cancel.
   */
  async cancelTunerScan(): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      return (await this.invoke<boolean>('tuner_scan_cancel')) === true;
    } catch {
      return false;
    }
  }

  /**
   * Fetch one mux's on-air EPG (PSIP): now/next + 12 h of events per
   * virtual channel, with titles, descriptions and ratings. Holds the DVB
   * adapter for ~10–25 s — the shell errors out (busy) if a scan or live
   * tune holds the frontend, and vice versa. Null on failure; the reason
   * lands in {@link lastInvokeError}.
   */
  async fetchTunerEpg(rf: number): Promise<PsipGuide | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('tuner_epg_fetch', { rf });
  }

  /** Stage of the running/most-recent EPG fetch (null before the first). */
  async tunerEpgStatus(): Promise<EpgProgress | null> {
    return this.invoke('tuner_epg_status');
  }

  // ------------------------------------------------------------------
  // Schedules Direct local-DB EPG: read-only access to the user's own
  // ~/.xmltv/SchedulesDirect.DB capture (tv_grab_zz_sdjson_sqlite).
  // No tuner time is consumed and every platform gets it.
  // ------------------------------------------------------------------

  // --- native Schedules Direct capture client ---------------------------
  // The app itself refreshes the capture (no Perl/Strawberry needed): link
  // credentials once, then catch-up grabs run in-process. The UI binds
  // these; the shell emits `sd://grab` phase events while a grab runs.

  /** Credentials + grab state of the native SD client (About page). */
  async sdGrabStatus(): Promise<SdGrabStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('sd_grab_status', {});
  }

  /**
   * Validate + save SD credentials (a REAL login round-trip; the API's
   * rejection text is surfaced through lastInvokeError) and start the
   * first grab. No raw password is stored — the capture keeps the same
   * username + sha1 hash shape tv_grab_zz_sdjson_sqlite writes.
   */
  async sdLinkAccount(username: string, password: string): Promise<boolean | null> {
    if (!this.available) {
      return null;
    }
    // The command returns unit (null over IPC), so success is the absence
    // of an invoke error rather than a non-null result.
    await this.invoke<unknown>('sd_link_account', { username, password });
    return this.lastInvokeError() ? null : true;
  }

  /** Manual grab-now; false = one is already running. */
  async sdGrabNow(): Promise<boolean | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('sd_grab_now', {});
  }

  /**
   * Subscribe to `sd://grab` events (phase labels, success/error stamps).
   * Null outside the shell; the caller owns the unlisten handle.
   */
  async onSdGrabEvent(
    handler: (status: SdGrabStatus) => void,
  ): Promise<(() => void) | null> {
    if (!this.available) {
      return null;
    }
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<SdGrabStatus>('sd://grab', (ev) => handler(ev.payload));
    return unlisten;
  }

  /**
   * Probe the local SD capture: DB present, which lineups, how much
   * guide data. Never throws — a missing/broken DB comes back as an
   * available=false status with the reason in `error`.
   */
  async sdEpgStatus(dbPath?: string | null): Promise<SdEpgStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('sd_epg_status', { dbPath: dbPath ?? null });
  }

  /**
   * Fetch the full guide for one lineup from the local SD capture. ASYNC
   * on the Rust side (large captures take seconds) — no progress poll
   * needed, the invoke just resolves when the read finishes.
   */
  async fetchSdEpg(
    lineup: string,
    dbPath?: string | null,
    /** Optional `<CALLSIGN>.us@SD` ids — the viewer only joins mapped
     *  stations' rows; unfiltered reads ship a full OTA lineup (16+ MB,
     *  10+ s) to the LAN client (2026-10-13 /iptv perf probe). */
    stationIds?: string[] | null,
  ): Promise<SdGuide | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('sd_epg_fetch', {
      lineup,
      dbPath: dbPath ?? null,
      stationIds: stationIds ?? null,
    });
  }

  /**
   * Artwork + cast enrichment for one SD program id. Reads the artwork
   * sidecar the maintenance script writes (~/.xmltv/SD-artwork/) plus the
   * capture's cast list — no network, so it mirrors whatever was fetched
   * server-side. Null outside the shell or on a missing id.
   */
  /**
   * One page of the next `days` of EVERY lineup the guide capture holds,
   * grouped by title (`/upcoming`). Filtering and paging live in the shell so
   * the 30-day window is reachable without shipping thousands of tiles at
   * once; the facets still describe the whole window. Read-only: no model, no
   * network, and a channel nothing can record comes back `recordable: false`.
   * Null outside the shell.
   */
  async upcomingGuide(input: UpcomingQuery): Promise<UpcomingGuide | null> {
    if (!this.available) {
      return null;
    }
    // The shell sends each station once and its airings as `[station, start,
    // end]`; this is the only place that shape is expanded, so the rest of the
    // app keeps the airing objects it has always read.
    const wire = await this.invoke<UpcomingGuideWire>('upcoming_guide', {
      days: input.days,
      kind: input.kind ?? 'all',
      genre: input.genre ?? '',
      rating: input.rating ?? '',
      query: input.query ?? '',
      offset: input.offset ?? 0,
      limit: input.limit ?? 300,
    });
    return wire ? parseUpcomingGuide(wire) : null;
  }

  async sdEpgProgramDetail(
    programId: string,
  ): Promise<SdProgramDetail | null> {
    if (!this.available || !programId) {
      return null;
    }
    return this.invoke('sd_epg_program_detail', {
      programId,
      dbPath: null,
      artworkDir: null,
    });
  }

  /**
   * Whether posters are ARRIVING, not just whether one show has one.
   *
   * `sd-fetch-artwork.py` runs on the host and Schedules Direct caps image
   * requests per day, so the page asks the sidecar how fresh it is instead of
   * assuming a bare tile means the guide has no art for that show.
   */
  async sdArtworkStatus(): Promise<SdArtworkStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('sd_artwork_status', { artworkDir: null });
  }

  /**
   * Title search over the local SD capture's series programs — the
   * recordings library's resolver for rows that carry no scheduled
   * sdProgramId. Returns `programId`s the detail lookup can consume
   * directly.
   */
  async sdEpgProgramSearch(
    title: string,
    limit?: number,
  ): Promise<SdProgramMatch[] | null> {
    if (!this.available || !title.trim()) {
      return null;
    }
    return this.invoke('sd_epg_program_search', {
      title,
      dbPath: null,
      limit: limit ?? null,
    });
  }

  /**
   * The recording's own SD metadata sidecar (`<file>.sd.json` next to the
   * media): the recordings page persists its enrichment there so restarts
   * and stale capture windows don't drop the metadata.
   */
  async recordingSdMetaLoad(filePath: string): Promise<any | null> {
    if (!this.available || !filePath) {
      return null;
    }
    return this.invoke('recording_sd_meta_load', { filePath });
  }

  /**
   * Read MANY sidecars in one call, positional with the paths asked for.
   *
   * The library draws every capture it holds, and a per-row read made the
   * sidecars its entry fee: 200 rows meant 200 round trips before a kind,
   * genre or rating could be drawn. `null` means this shell has no batch read
   * (an older build), so the caller can fall back to one read per row.
   */
  async recordingSdMetaLoadMany(filePaths: string[]): Promise<Array<any | null> | null> {
    if (!this.available || !filePaths.length) {
      return null;
    }
    return this.invoke('recording_sd_meta_load_many', { filePaths });
  }

  async recordingSdMetaSave(filePath: string, payload: unknown): Promise<boolean> {
    if (!this.available || !filePath) {
      return false;
    }
    try {
      await this.invoke('recording_sd_meta_save', {
        filePath,
        payload: JSON.stringify(payload),
      });
      return true;
    } catch {
      console.warn('[native-media] sidecar save failed for', filePath);
      return false;
    }
  }

  /**
   * The airing of one series active at `startEpochMs` — the recordings
   * library's per-episode title/description source for rows that carry
   * no scheduled metadata.
   */
  async sdEpgProgramAiring(
    programId: string,
    startEpochMs: number,
  ): Promise<SdProgramAiring | null> {
    if (!this.available || !programId.trim()) {
      return null;
    }
    return this.invoke('sd_epg_program_airing', {
      programId,
      startEpoch: Math.round(startEpochMs / 1000),
      dbPath: null,
    });
  }

  /**
   * Stations in the local SD capture for the station-mapping picker:
   * `<CALLSIGN>.us@SD` ids with channum, name and schedule coverage.
   * OTA lineups only unless a lineup is passed. Null outside the shell
   * or on error (the reason lands in {@link lastInvokeError}).
   */
  async sdEpgStations(
    lineup?: string | null,
    dbPath?: string | null,
  ): Promise<SdStationInfo[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('sd_epg_stations', {
      lineup: lineup ?? null,
      dbPath: dbPath ?? null,
    });
  }

  /**
   * Run a fetch with progress: races the fetch against a status poll loop
   * every 300 ms. The fetch resolves only when the whole mux read
   * finishes, so without the poll the UI would show a featureless spinner
   * for ~10–25 s.
   *
   * The poll loop exits once the fetch settles (a flag — racing or
   * cancelling would both complicate a fire-and-forget watcher).
   *
   * @param onProgress receives the latest known stage; null when the
   *   shell hasn't reported one yet (the first poll can precede it).
   */
  async fetchTunerEpgWithProgress(
    rf: number,
    onProgress?: (progress: EpgProgress | null) => void,
  ): Promise<PsipGuide | null> {
    const fetchPromise = this.fetchTunerEpg(rf);
    let fetchSettled = false;
    // Fire-and-forget status poll (same convention as the scan-status
    // watchers): streams the shell's stage updates while the fetch promise
    // is in flight and exits once it settles. The invoke collapses errors
    // to null, so a failed poll reports null without ending the loop.
    void (async () => {
      while (!fetchSettled) {
        onProgress?.(await this.tunerEpgStatus());
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    })();
    try {
      return await fetchPromise;
    } finally {
      fetchSettled = true;
    }
  }

  async putStationMapping(input: {
    scannedChannelId: string;
    stationId: string;
    channelUrl: string;
    channelName?: string | null;
    confidence?: string;
  }): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('station_mapping_put', {
        scannedChannelId: input.scannedChannelId,
        stationId: input.stationId,
        channelUrl: input.channelUrl,
        channelName: input.channelName ?? null,
        confidence: input.confidence ?? 'manual',
      });
      return true;
    } catch {
      return false;
    }
  }

  async deleteStationMapping(stationId: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('station_mapping_delete', { stationId });
      return true;
    } catch {
      return false;
    }
  }

  // --------------------------------------------------------------
  // OTA radio (RTL-SDR): radio twin of the tuner-scan / tuner-live
  // workflow above. Live + recording reuse the media session
  // machinery; scans poll like the ATSC sweep does.
  // --------------------------------------------------------------

  /** Start an FM band scan (rtl_power sweep + RDS probes). */
  async runRadioOtaScan(): Promise<{ started: boolean; busy?: boolean } | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_scan_run', {});
  }

  /**
   * Quick dongle state probe before a scan: "present" | "busy" |
   * "absent" | "unknown" (rtl_test missing/inconclusive — the scan may
   * still work, so callers must not block on this value).
   */
  async radioOtaDongleState(): Promise<'present' | 'busy' | 'absent' | 'unknown' | null> {
    if (!this.available) {
      return null;
    }
    const state = await this.invoke<string>('radio_ota_dongle_state');
    if (state === 'present' || state === 'busy' || state === 'absent' || state === 'unknown') {
      return state;
    }
    return null;
  }

  /** Progress of the OTA radio scan job (null before the first scan). */
  async radioOtaScanStatus(): Promise<OtaRadioScanStatus | null> {
    return this.invoke('radio_ota_scan_status');
  }

  /** Ask the running scan to stop (takes effect between steps). */
  async cancelRadioOtaScan(): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('radio_ota_scan_cancel');
      return true;
    } catch {
      return false;
    }
  }

  /** Saved OTA radio stations (strongest first). */
  async listRadioOtaStations(): Promise<OtaRadioStation[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_stations_list');
  }

  /**
   * HD subchannels (HD2+) of the saved stations, as discovered by the scan's
   * single nrsc5 probe. The Radio page joins them onto their parent row by
   * frequency; tune one with `startRadioOtaHdLive({ program })`.
   */
  async radioOtaHdSubchannels(): Promise<HdSubchannel[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_hd_subchannels');
  }

  /** Every manual station logo, as [frequencyKhz, absoluteImagePath] pairs. */
  async radioOtaLogosAll(): Promise<Array<[number, string]> | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_logos_all');
  }

  /**
   * Record-while-listening: capture the CURRENT radio live session's on-disk
   * HLS with -c copy (no dongle, zero extra CPU) while playback continues —
   * the shell names the file/library row for `name` (the current song).
   * Returns the capture session id (stop it with stop()).
   */
  async radioOtaLiveRecordStart(liveSessionId: string, name: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_live_record_start', { liveSessionId, name });
  }

  /**
   * Timeshift buffer for a streaming radio station while the webview
   * listens: a headless ffmpeg HLS capture (rolling window — default
   * 30 min) that the player's element re-routes onto via hls.js so pause
   * keeps the buffer rolling and ±10 s skips can reach back. One session
   * at a time; each start retargets. Returns the session id (needs the
   * desktop shell; plain browsers keep direct streaming).
   */
  async radioInternetTsStart(streamUrl: string, stationName: string): Promise<string | null> {
    if (!this.available || !this.bridge.isDesktop) {
      return null;
    }
    try {
      return await this.invoke('radio_internet_ts_start', { streamUrl, stationName });
    } catch {
      return null;
    }
  }

  /**
   * Live IPTV channel via the shell's ffmpeg: video copied, audio re-encoded
   * to stereo AAC (browsers cannot decode AC-3 through MSE — Cinemax played
   * silent). Returns the session id, or null without the shell / on failure.
   */
  async iptvTsStart(
    streamUrl: string,
    channelName: string,
    /** Re-encode the video too: the browser engine dropped the source's video
     *  codec (MPEG-2 IPTV feeds), so a copied stream would stay black. */
    transcodeVideo = false,
  ): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    try {
      return await this.invoke('iptv_ts_start', { streamUrl, channelName, transcodeVideo });
    } catch {
      return null;
    }
  }

  /**
   * Streams in the lineup whose codecs this engine cannot decode, keyed by
   * station id, as the shell's background prober recorded them: the IPTV grid
   * badges them BEFORE the channel is ever opened. Null without the shell (a
   * plain browser has no ffprobe and no prober).
   */
  async streamCodecs(): Promise<Record<string, unknown> | null> {
    if (!this.available) {
      return null;
    }
    try {
      const doc = await this.invoke<Record<string, unknown>>('iptv_stream_codecs', {});
      return doc && typeof doc === 'object' ? doc : null;
    } catch {
      return null;
    }
  }

  /**
   * Speech-to-text for a streaming radio station while the webview plays
   * it: a headless ffmpeg HLS capture of `streamUrl` feeds the embedded
   * whisper daemon (same machinery as the OTA radio ST strip). One capture
   * at a time; each start retargets it. Errors land in lastInvokeError and
   * this returns null.
   */
  async radioInternetStStart(
    streamUrl: string,
    stationName: string,
    lang?: string | null,
  ): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_internet_st_start', {
      streamUrl,
      stationName,
      lang: lang ?? null,
    });
  }

  /**
   * Persist a right-clicked now-playing artwork as a station's manual logo.
   * The shell copies (local HD art file) or downloads (remote favicon URL)
   * it into app-data/station-logos/ so it survives session teardown, and
   * pins it in the store. Returns the stored path (render via convertFileSrc).
   */
  async radioOtaStationLogoSet(
    frequencyKhz: number,
    source: { artPath?: string; artUrl?: string },
  ): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    try {
      return await this.invoke('radio_ota_station_logo_set', {
        frequencyKhz,
        artworkPath: source.artPath ?? null,
        artworkUrl: source.artUrl ?? null,
      });
    } catch {
      return null;
    }
  }

  /**
   * Native favorites by kind ("iptv" | "radio" | "radio_ota"), in add order.
   * Scoped to a profile — omit profileId for the Default profile.
   */
  /**
   * One cached Wikimedia payload (JSON) for this profile, or null when it is
   * missing, expired, or this shell has no store. The TTL is applied by the
   * shell, so callers cannot serve a stale article by accident.
   */
  async wikiCacheGet(key: string, maxAgeMs: number, profileId?: number): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('wiki_cache_get', { key, maxAgeMs, profileId });
  }

  /** Persist one Wikimedia payload for this profile (best-effort). */
  async wikiCachePut(key: string, payload: string, profileId?: number): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invokeUnit('wiki_cache_put', { key, payload, profileId });
  }

  async favoritesList(kind: string, profileId?: number): Promise<Array<{ kind: string; station_id: string; name: string | null; added_at_ms: number }> | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('favorites_list', { kind, profileId });
  }

  /** Set or clear one native favorite (shell + LAN via the shim). */
  async favoriteSet(kind: string, stationId: string, name: string | null, on: boolean, profileId?: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invoke('favorite_set', { kind, stationId, name, on, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /** Atomically set or clear multiple IPTV favorites without replacing other ids. */
  async iptvFavoritesSetMany(stationIds: string[], on: boolean, profileId?: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('iptv_favorites_set_many', { stationIds, on, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Replace a profile+kind's whole favorite set (full-set push). Returns
   * false when the store is unavailable — callers keep their local copy.
   */
  async favoritesReplace(kind: string, favorites: Array<{ station_id: string; name: string | null }>, profileId?: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('favorites_replace', {
        kind,
        favorites: favorites.map((f) => ({ kind, station_id: f.station_id, name: f.name, added_at_ms: 0 })),
        profileId,
      });
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // Bundled RSS feed catalog (no central API)
  // ------------------------------------------------------------------

  /**
   * Feeds in the shell's bundled/refreshed catalogs (null = browser build).
   * `kind` picks the curated RSS list or the Podcast Index snapshot; omitting
   * it returns both.
   */
  async rssCatalogFeeds(kind?: 'feed' | 'podcast'): Promise<FeedMetadata[] | null> {
    if (!this.available) return null;
    return this.invoke<FeedMetadata[]>('rss_catalog_feeds', { kind: kind ?? null });
  }

  /**
   * Severe weather (NWS) + missing-child (NCMEC) alerts within the vicinity
   * radius of a position. The shell queries both feeds directly for the
   * visitor's own state — there is no central API (null = browser build).
   */
  async vicinityAlerts(lat: number, lon: number): Promise<VicinityAlert[] | null> {
    if (!this.available) return null;
    return this.invoke<VicinityAlert[]>('vicinity_alerts', { lat, lon });
  }

  /**
   * The area's everyday forecast (NWS): what it is doing now and the next few
   * days. The position is OPTIONAL — with none the shell places the box's own
   * postal code, the answer the guide lineup already carries, so a kiosk that
   * refused the location prompt and a headless box both still get a forecast
   * (null = browser build, where there is no shell to ask).
   */
  async weatherForecast(
    lat: number | null = null,
    lon: number | null = null,
  ): Promise<WeatherForecast | null> {
    if (!this.available) return null;
    return this.invoke<WeatherForecast>('weather_forecast', { lat, lon });
  }

  /** Discovery categories used by one catalog kind (null = browser build). */
  async rssCatalogCategories(kind?: 'feed' | 'podcast'): Promise<Array<{ id: number; name: string }> | null> {
    if (!this.available) return null;
    return this.invoke<Array<{ id: number; name: string }>>(
      'rss_catalog_categories',
      { kind: kind ?? null },
    );
  }

  // ------------------------------------------------------------------
  // Local internet-radio subscriptions
  // ------------------------------------------------------------------

  /** Subscribed internet-radio stations (full directory records, per profile). */
  async radioSubscriptionsList(profileId?: number): Promise<RadioStation[] | null> {
    if (!this.available) return null;
    return this.invoke<RadioStation[]>('radio_subscriptions_list', { profileId });
  }

  /** Subscribe (or refresh) a station locally so My Lineup works offline. */
  async radioSubscriptionSave(station: RadioStation, profileId?: number): Promise<boolean> {
    if (!this.available) return false;
    try {
      await this.invokeUnit('radio_subscription_save', { station, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /** Remove one local subscription. */
  async radioSubscriptionRemove(stationUuid: string, profileId?: number): Promise<boolean> {
    if (!this.available) return false;
    try {
      await this.invokeUnit('radio_subscription_remove', { stationUuid, profileId });
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // Self-contained IPTV catalog + favorite-only EPG
  // ------------------------------------------------------------------

  /** Countries with stations in the bundled/refreshed catalog. */
  async iptvCatalogCountries(): Promise<IptvCountry[] | null> {
    if (!this.available) return null;
    return this.invoke<IptvCountry[]>('iptv_catalog_countries');
  }

  /** Stations for one country — no guide data by design. */
  async iptvCatalogStations(country: string): Promise<IptvStation[] | null> {
    if (!this.available) return null;
    return this.invoke<IptvStation[]>('iptv_catalog_stations', { country });
  }

  /** Resolve stars across all countries (My Lineup, not just the browsed one). */
  async iptvCatalogStationsByIds(stationIds: string[]): Promise<IptvStation[] | null> {
    if (!this.available) return null;
    return this.invoke<IptvStation[]>('iptv_catalog_stations_by_ids', { stationIds });
  }

  /** Optional catalog update from iptv-org's public static data. */
  async iptvCatalogRefresh(): Promise<{ stations: number; countries: number; generated: string } | null> {
    if (!this.available) return null;
    return this.invoke<{ stations: number; countries: number; generated: string }>(
      'iptv_catalog_refresh',
    );
  }

  /** Collect guides for the requested (favorited) stations only. */
  async iptvEpgRefresh(stationIds: string[]): Promise<IptvEpgRefreshResult | null> {
    if (!this.available) return null;
    return this.invoke<IptvEpgRefreshResult>('iptv_epg_refresh', { stationIds });
  }

  /** Locally stored guide rows for the requested stations.
   *
   *  `details` adds the fields only the details drawer and the show search
   *  read (plot summary, episode title, station id) — the grid's cells carry
   *  a title, a time and a category, which is what a page open should pay
   *  for across hundreds of stations. Ask for one station with `details`
   *  when somebody opens a cell. */
  async iptvEpgTimeline(
    stationIds: string[],
    hours = 12,
    details = false,
  ): Promise<IptvTimelineChannel[] | null> {
    if (!this.available) return null;
    return this.invoke<IptvTimelineChannel[]>('iptv_epg_timeline', { stationIds, hours, details });
  }

  /** Drop stored guide rows for channels no longer in the lineup. */
  async iptvEpgForget(stationIds: string[]): Promise<boolean> {
    if (!this.available) return false;
    try {
      await this.invokeUnit('iptv_epg_forget', { stationIds });
      return true;
    } catch {
      return false;
    }
  }

  /** Oldest guide refresh stamp across the stations (null = never collected). */
  async iptvEpgLastRefresh(stationIds: string[]): Promise<number | null> {
    if (!this.available) return null;
    return this.invoke<number | null>('iptv_epg_last_refresh', { stationIds });
  }

  /** How much of the starred lineup has a guide, and which stations are gaps. */
  async iptvEpgCoverage(stationIds: string[]): Promise<EpgCoverage | null> {
    if (!this.available) return null;
    return this.invoke<EpgCoverage>('iptv_epg_coverage', { stationIds });
  }

  /** Read-only guide availability for catalog stations, including non-favorites. */
  async iptvEpgAvailability(stationIds: string[]): Promise<IptvEpgAvailability | null> {
    if (!this.available) return null;
    return this.invoke<IptvEpgAvailability>('iptv_epg_availability', { stationIds });
  }

  /** Guide channels a favorite could be pointed at (the picker's list). */
  async iptvEpgCandidates(stationId: string): Promise<EpgCandidates | null> {
    if (!this.available) return null;
    return this.invoke<EpgCandidates>('iptv_epg_candidates', { stationId });
  }

  /**
   * Point a favorite at a hand-picked guide channel (null clears it and
   * returns the station to the automatic bridge). The caller refreshes that
   * station afterwards so its rows land immediately.
   */
  async iptvEpgMapSet(
    stationId: string,
    sdStation: string | null,
    lineup: string | null = null,
    label: string | null = null,
  ): Promise<boolean> {
    if (!this.available) return false;
    try {
      await this.invokeUnit('iptv_epg_map_set', { stationId, sdStation, lineup, label });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Show artwork (`<programme><icon>`) for recording-library rows, in request
   * order. A null entry means the stored guide cannot answer — the library
   * falls back to a frame from the capture, never to a guessed logo.
   */
  async iptvShowArt(
    queries: Array<{ title?: string | null; channel?: string | null; atMs?: number | null }>,
  ): Promise<Array<string | null> | null> {
    if (!this.available || !queries.length) return null;
    return this.invoke<Array<string | null>>('iptv_epg_show_art', { queries });
  }

  // ------------------------------------------------------------------
  // Profiles + per-profile podcast/RSS subscriptions (Rust store)
  // ------------------------------------------------------------------

  /** List user profiles (null when the store is unavailable). */
  async profilesList(): Promise<Array<{ id: number; name: string; icon: string; created_at_ms: number }> | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('profiles_list');
  }

  /** Create a profile (name + icon key from the frontend avatar set). */
  async profileCreate(name: string, icon: string): Promise<{ id: number; name: string; icon: string; created_at_ms: number } | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('profile_create', { name, icon });
  }

  /** Rename and/or re-icon a profile. */
  async profileUpdate(id: number, name: string, icon: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('profile_update', { id, name, icon });
      return true;
    } catch {
      return false;
    }
  }

  /** Delete a profile and everything scoped to it (Default is protected). */
  async profileDelete(id: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('profile_delete', { id });
      return true;
    } catch {
      return false;
    }
  }

  /** A profile's podcast subscriptions (store's snake_case shape). */
  async podcastsList(profileId?: number): Promise<Array<{
    profile_id?: number; feed_url: string; podcast_id: number; title: string;
    author: string | null; image: string | null; description: string | null; subscribed_at: string;
  }> | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('podcasts_list', { profileId });
  }

  /** Subscribe a profile to a podcast (store's snake_case PodcastSubscription). */
  async podcastSub(
    subscription: { feed_url: string; podcast_id: number; title: string; author?: string | null; image?: string | null; description?: string | null; subscribed_at: string },
    profileId?: number,
  ): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invoke('podcast_sub', { profileId, subscription });
      return true;
    } catch {
      return false;
    }
  }

  /** Remove one podcast from a profile's subscriptions. */
  async podcastUnsub(feedUrl: string, profileId?: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('podcast_unsub', { feedUrl, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /** A profile's RSS feed subscriptions (store's snake_case shape). */
  async feedsList(profileId?: number): Promise<Array<{
    profile_id?: number; feed_url: string; title: string; site_url: string | null; logo_url: string | null;
    description: string | null; subscribed_at: string; last_fetched_at: string | null;
    latest_item_date: string | null; last_read_at: string | null;
  }> | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('feeds_list', { profileId });
  }

  /** Subscribe a profile to an RSS feed (store's snake_case FeedSubscription). */
  async feedSub(
    subscription: {
      feed_url: string; title: string; site_url?: string | null; logo_url?: string | null;
      description?: string | null; subscribed_at: string;
    },
    profileId?: number,
  ): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invoke('feed_sub', { profileId, subscription });
      return true;
    } catch {
      return false;
    }
  }

  /** Remove one RSS feed from a profile's subscriptions. */
  async feedUnsub(feedUrl: string, profileId?: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('feed_unsub', { feedUrl, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /** Mark one of a profile's RSS feeds as read (drives unread dots). */
  async feedMarkRead(feedUrl: string, readAt: string, profileId?: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('feed_mark_read', { feedUrl, readAt, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * How many of each show's newest episodes the shell downloads and keeps
   * (About's setting; the env var and a built-in default answer the rest).
   */
  async podcastKeepEpisodes(): Promise<PodcastKeep | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<PodcastKeep>('podcast_keep_episodes');
  }

  /**
   * Save the setting (`null` clears it). The shell sweeps the captures that
   * now fall outside the window before answering, so the count returned is
   * what the pipeline is really enforcing.
   */
  async podcastKeepEpisodesSet(count: number | null): Promise<PodcastKeep | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<PodcastKeep>('podcast_keep_episodes_set', { count });
  }

  /**
   * Give ONE show its own window (`null` clears it, so the global count applies
   * again). The shell sweeps that show's captures before answering, so the
   * returned map is what is really on disk.
   */
  async podcastKeepOverrideSet(
    feedUrl: string,
    count: number | null,
  ): Promise<PodcastKeep | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<PodcastKeep>('podcast_keep_override_set', { feedUrl, count });
  }

  /**
   * Subscribed podcast episodes captured locally: download state, whisper
   * transcript state and the Ollama summary shown under each episode.
   */
  async podcastAiEpisodes(profileId?: number): Promise<PodcastAiEpisode[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<PodcastAiEpisode[]>('podcast_ai_episodes', { profileId });
  }

  /**
   * Apply the retained window to ONE show now (its card's own button).
   * Answers how many captures went; 0 means it was already inside the window.
   */
  async podcastAiTrimFeed(feedUrl: string, profileId?: number): Promise<number | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<number>('podcast_ai_trim_feed', { profileId, feedUrl });
  }

  /** Re-read subscribed shows' feeds and start the capture pipeline. */
  async podcastAiRefresh(profileId?: number): Promise<PodcastAiEpisode[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<PodcastAiEpisode[]>('podcast_ai_refresh', { profileId });
  }

  /**
   * Captures running right now (how far a download or a video's audio
   * extraction has got). In-memory in the shell, so polling is cheap.
   */
  async podcastAiProgress(): Promise<PodcastCaptureProgress[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<PodcastCaptureProgress[]>('podcast_ai_progress');
  }

  /**
   * Which of these episode URLs already have audio on disk (aligned, index-only
   * — never downloads). This is what makes re-listening work offline.
   */
  async podcastAudioCached(urls: string[]): Promise<Array<string | null> | null> {
    if (!this.available || urls.length === 0) {
      return null;
    }
    return this.invoke<Array<string | null>>('podcast_audio_cached', { urls });
  }

  /** Keep one episode's audio for offline playback (downloads in the shell). */
  async podcastAudioCache(url: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string | null>('podcast_audio_cache', { url });
  }

  /**
   * Ask for one episode's download/transcript/summary even when it is older
   * than the newest-N window. The shell validates the audio URL against the
   * show's own feed.
   */
  async podcastAiRequest(
    feedUrl: string,
    audioUrl: string,
    profileId?: number,
  ): Promise<PodcastAiEpisode[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<PodcastAiEpisode[]>('podcast_ai_request', {
      profileId,
      feedUrl,
      audioUrl,
    });
  }

  /**
   * What each subscribed publication is reporting right now, one row per feed
   * (the shell writes them on its own schedule). A read — never a model run.
   */
  async feedSummaries(profileId?: number): Promise<FeedSummary[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (await this.invoke<FeedSummary[]>('feed_summaries', { profileId })) ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Summarize ONE feed now and return the fresh row (the reader's button).
   * Blocking in the shell (a model run), so the page shows it as busy.
   */
  async feedSummaryRefresh(feedUrl: string, profileId?: number): Promise<FeedSummary | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (
        (await this.invoke<FeedSummary>('feed_summary_refresh', { feedUrl, profileId })) ?? null
      );
    } catch (err) {
      this.lastInvokeError.set(String(err ?? 'the summary could not be written'));
      return null;
    }
  }

  /**
   * Stored articles of one feed, newest first (the reader's local copy).
   */
  async feedArticles(feedUrl: string, profileId?: number): Promise<StoredFeedArticle[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (
        (await this.invoke<StoredFeedArticle[]>('feed_articles_list', { feedUrl, profileId })) ?? []
      );
    } catch {
      return [];
    }
  }

  /** Fetch one subscribed feed into the local store now (no model run). */
  async feedArticlesRefresh(feedUrl: string, profileId?: number): Promise<number | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (
        (await this.invoke<number>('feed_articles_refresh', { feedUrl, profileId })) ?? null
      );
    } catch (err) {
      this.lastInvokeError.set(String(err ?? 'the feed could not be refreshed'));
      return null;
    }
  }

  async feedRetentionGet(): Promise<FeedRetention | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (await this.invoke<FeedRetention>('feed_retention_get')) ?? null;
    } catch {
      return null;
    }
  }

  async feedRetentionSet(days: number | null): Promise<FeedRetention | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<FeedRetention>('feed_retention_set', { days });
  }

  async feedBriefingStatus(profileId?: number): Promise<FeedBriefingStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<FeedBriefingStatus>('feed_briefing_status', { profileId });
  }

  /**
   * Fetch every subscribed feed into the local store and regenerate the
   * category briefings that have new material. Long-running (network + the
   * local model); resolves with the refreshed status.
   */
  /**
   * Tell the shell which language the UI is in and which country the user
   * lives in. Briefings are written by the shell (including on its own
   * schedule), so it needs this to write in the right language and to tell
   * International from National from Local. Idempotent; called on every load.
   */
  async feedBriefingLocaleSet(
    language: string,
    languageLabel: string,
    country: string,
    profileId?: number,
  ): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    return (
      (await this.invoke<boolean>('feed_briefing_locale_set', {
        language,
        languageLabel,
        country,
        profileId,
      })) === true
    );
  }

  async feedBriefingRefresh(profileId?: number): Promise<FeedBriefingStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<FeedBriefingStatus>('feed_briefing_refresh', { profileId });
  }

  /**
   * Read one stored briefing aloud (newscaster-style). The shell synthesizes a
   * WAV on first use and reuses it while the summary and voice are unchanged;
   * `path` is rendered with the asset protocol, like any native media file.
   */
  async feedBriefingNarrate(
    category: string,
    voice?: string | null,
    profileId?: number,
  ): Promise<BriefingNarration | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<BriefingNarration>('feed_briefing_narrate', {
      profileId,
      category,
      voice: voice ?? null,
    });
  }

  /** Record a feed's newest item date per profile (unread-dot bookkeeping). */
  async feedRecordLatest(feedUrl: string, latestItemDate: string | null, fetchedAt: string, profileId?: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('feed_record_latest', { feedUrl, latestItemDate, fetchedAt, profileId });
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // Recording library (Rust store; shared via /__lan/ipc on LAN)
  // ------------------------------------------------------------------

  /**
   * Re-index capture files that exist in the recordings directory but are
   * missing from the library (ungraceful session ends were never indexed).
   * Returns the number of rows added, or null when the bridge is unavailable.
   */
  /**
   * The whole recording library as the shell indexed it, newest first.
   *
   * This is the index the pipeline itself writes (title, channel, genre,
   * duration, bytes, status), so the home dashboard's charts describe what the
   * app actually captured rather than what happens to sit in a folder.
   */
  async recordingsLibrary(limit = 2000): Promise<LibraryRecordingRow[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (await this.invoke<LibraryRecordingRow[]>('recordings_list', { limit })) ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Why a capture stopped, as the shell's own rules answer it (and, when a
   * post-mortem was written, that record's cause). Model-free and cheap; the
   * classifier lives in `failure_analysis` on the Rust side so this page can
   * never disagree with the library row about one failure.
   */
  async recordingFailureCause(
    filePath: string,
    error?: string | null,
  ): Promise<{ cause: string | null; stoppedOutside: boolean }> {
    if (!this.available) {
      return { cause: null, stoppedOutside: false };
    }
    try {
      const answer = await this.invoke<{
        diagnosis?: { likelyCause?: string | null; likely_cause?: string | null } | null;
        cause?: string | null;
        stoppedOutside?: boolean;
      } | null>('recording_failure_diagnosis', { filePath, error: error ?? null });
      const cause = (
        answer?.cause ??
        answer?.diagnosis?.likelyCause ??
        answer?.diagnosis?.likely_cause ??
        ''
      ).trim();
      return { cause: cause || null, stoppedOutside: answer?.stoppedOutside === true };
    } catch {
      return { cause: null, stoppedOutside: false };
    }
  }

  async recordingsReconcile(): Promise<number | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (await this.invoke<number>('recordings_reconcile')) ?? null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------
  // DVR schedules + series rules (Rust store; shared via /__lan/ipc on LAN)
  // ------------------------------------------------------------------

  /** All DVR schedules (null when the store is unavailable). */
  async dvrSchedulesList(): Promise<DvrScheduleRow[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('dvr_schedules_list');
  }

  /**
   * Create a DVR schedule. Returns true when created, false when an
   * equivalent row already exists or the store rejected the write (callers
   * fall back to their local store on false), null when unavailable.
   */
  async dvrScheduleCreate(schedule: DvrScheduleRow): Promise<boolean | null> {
    if (!this.available) {
      return null;
    }
    // invoke() collapses IPC errors into null — a failed write must read as
    // false so callers keep their local fallback copy instead of dropping
    // the row on the floor.
    return (await this.invoke<boolean>('dvr_schedule_create', { schedule })) ?? false;
  }

  /** Set a DVR schedule's status (+ optional error note). */
  async dvrScheduleSetStatus(id: string, status: string, error?: string | null): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('dvr_schedule_set_status', { id, status, error: error ?? null });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Stop the native capture executing a DVR schedule (user cancel of an
   * engine-owned recording). Keeps the partial file; the shell's capture
   * watcher finalizes the row. Returns null when the shell is unavailable,
   * false when the engine has no capture for this row, true when stopped.
   */
  async dvrScheduleStopCapture(id: string): Promise<boolean | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (await this.invoke<boolean>('dvr_schedule_stop_capture', { id })) ?? false;
    } catch {
      return false;
    }
  }

  /** Remove a DVR schedule row entirely. */
  async dvrScheduleDelete(id: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('dvr_schedule_delete', { id });
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // Library organizing (shell-owned: it moves files and rewrites rows)
  // ------------------------------------------------------------------

  /**
   * Organize the recordings library: one folder per show (or per guide genre),
   * channel-suffixed titles merged into one show, or the removal of captures
   * the watcher marked failed. `dryRun` defaults to TRUE, so the page always
   * previews before anything moves.
   */
  async libraryOrganize(request: {
    action: 'report' | 'consolidate' | 'delete_failed' | 'recover' | 'prune_stale';
    dryRun?: boolean;
    groupBy?: 'show' | 'genre';
    limit?: number;
    /** `report` may write the post-mortem of a failure that has none. */
    diagnose?: boolean;
    /**
     * `delete_failed` may remove only captures that never wrote media;
     * `recover` keeps a partial's media while still correcting and rebooking.
     */
    worthlessOnly?: boolean;
  }): Promise<LibraryOrganizeResult | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<LibraryOrganizeResult>('library_organize', {
      action: request.action,
      dryRun: request.dryRun ?? true,
      groupBy: request.groupBy ?? 'show',
      limit: request.limit,
      diagnose: request.diagnose ?? false,
      worthlessOnly: request.worthlessOnly ?? false,
    });
  }

  /**
   * The library organizer's own background pass: what its last survey found,
   * and whether this install lets it move anything (`enabled`).
   */
  async libraryOrganizeAuto(): Promise<LibraryOrganizeAutoStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<LibraryOrganizeAutoStatus>('library_organize_auto');
  }

  /** Let the periodic pass consolidate the library, or keep it read-only. */
  async libraryOrganizeAutoSet(on: boolean): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invoke('library_organize_auto_set', { on });
  }

  /** Run the organizer's background pass now (survey always, apply if allowed). */
  async libraryOrganizeAutoRun(): Promise<LibraryOrganizeAutoStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<LibraryOrganizeAutoStatus>('library_organize_auto_run');
  }

  // ------------------------------------------------------------------
  // Auto-record suggestions (what the library says you watch)
  // ------------------------------------------------------------------

  /** The stored suggestions and the mode the user chose. Never runs a pass. */
  async autoRecordStatus(): Promise<AutoRecordStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<AutoRecordStatus>('auto_record_status');
  }

  /** `off` | `suggest` | `auto`; returns the mode the shell actually stored. */
  async autoRecordModeSet(mode: 'off' | 'suggest' | 'auto'): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string>('auto_record_mode_set', { mode });
  }

  /** Run a suggestion pass now (reads the guide, ranks against the library). */
  async autoRecordRun(): Promise<AutoRecordStatus | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<AutoRecordStatus>('auto_record_run');
  }

  /** Record one suggested airing (`key` = `stationId@startMs`). */
  async autoRecordAccept(key: string): Promise<AutoRecordBookResult | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<AutoRecordBookResult>('auto_record_accept', { key });
  }

  /** Stop offering one suggestion until its airing has passed. */
  async autoRecordDismiss(key: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      const answer = await this.invoke<{ dismissed: boolean }>('auto_record_dismiss', { key });
      return answer?.dismissed === true;
    } catch {
      return false;
    }
  }

  /** All series rules (null when the store is unavailable). */
  async dvrSeriesList(): Promise<DvrSeriesRuleRow[] | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('dvr_series_list');
  }

  /** Enable (or re-enable) a series rule. */
  async dvrSeriesEnable(key: string, stationId: string, showTitle: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('dvr_series_enable', { key, stationId, showTitle });
      return true;
    } catch {
      return false;
    }
  }

  /** Enable/disable a series rule without recreating it. */
  async dvrSeriesSetEnabled(key: string, enabled: boolean): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('dvr_series_set_enabled', { key, enabled });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Book the future airings of every enabled rule now. Null when the shell
   * cannot answer (a plain browser has no guide to sweep).
   */
  async dvrSeriesSweep(): Promise<DvrSeriesSweepReport | null> {
    if (!this.available) {
      return null;
    }
    try {
      return await this.invoke<DvrSeriesSweepReport>('dvr_series_sweep', {});
    } catch {
      // A rule that was just saved is still worth creating without a sweep: the
      // background pass books it. Never fail the press over this half.
      return null;
    }
  }

  /**
   * What the last sweep did. Null means NO sweep has run here since the record
   * existed — a quiet pass writes a report of its own, so `null` is not "nothing
   * happened" but "nothing has looked".
   */
  async dvrSeriesSweepState(): Promise<DvrSeriesSweepState | null> {
    if (!this.available) {
      return null;
    }
    try {
      return await this.invoke<DvrSeriesSweepState | null>('dvr_series_sweep_state');
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------
  // Music library (songs cut out of radio captures)
  // ------------------------------------------------------------------

  /**
   * Songs in the music library, artist-then-title. A SEPARATE library from
   * the recordings index: a song is a tagged file cut out of a radio capture
   * at a broadcast metadata change (HD Radio PSD, ICY StreamTitle).
   */
  /**
   * What this song is about, asked NOW.
   *
   * The background worker reads one track per five-minute pass, so a song just
   * opened can wait behind a backlog (and a failed attempt is not retried for
   * six hours). This pays for that one song: whisper lyrics, then the model's
   * description. Answers the stored row, so "no lyrics" and a failure both
   * come back as their own sentence rather than as null.
   */
  async musicLyricsRun(trackId: string): Promise<MusicLyrics | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (
        (await this.invoke<MusicLyrics | null>('music_lyrics_run', { trackId })) ?? null
      );
    } catch {
      return null;
    }
  }

  /** Machine-transcribed lyrics + AI summary for a song; null until processed. */
  async musicLyrics(trackId: string): Promise<MusicLyrics | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (await this.invoke<MusicLyrics | null>('music_lyrics_get', { trackId })) ?? null;
    } catch {
      return null;
    }
  }

  async entitiesList(query = '', limit = 150, profileId?: number): Promise<EntitySummary[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (
        (await this.invoke<EntitySummary[]>('entities_list', { query, limit, profileId })) ?? []
      );
    } catch {
      return [];
    }
  }

  /**
   * Today's entities: the names most mentioned inside `windowDays`, each with
   * its newest mention per source. A read of what the shell already indexed —
   * it never runs the analysis itself.
   */
  async entityBriefing(
    windowDays = 7,
    limit = 12,
    points = 3,
    profileId?: number,
  ): Promise<EntityBriefing | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (
        (await this.invoke<EntityBriefing>('entity_briefing', {
          windowDays,
          limit,
          points,
          profileId,
        })) ?? null
      );
    } catch {
      return null;
    }
  }

  /**
   * Entities gaining attention: distinct sources naming each in the last
   * `windowDays`, against the same-length window before it. A single-window
   * ranking cannot tell a name that just started appearing from one that has
   * dominated for a month; this is the read that answers "what changed".
   */
  async entityMovers(
    windowDays = 7,
    limit = 6,
    profileId?: number,
  ): Promise<EntityMover[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (
        (await this.invoke<EntityMover[]>('entity_movers', { windowDays, limit, profileId })) ?? []
      );
    } catch {
      return [];
    }
  }

  async entityDossier(key: string, profileId?: number): Promise<EntityMention[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (await this.invoke<EntityMention[]>('entity_dossier', { key, profileId })) ?? [];
    } catch {
      return [];
    }
  }

  /** Confirmed merges as [aliasKey, canonicalKey] pairs. */
  async entityAliasesList(profileId?: number): Promise<[string, string][]> {
    if (!this.available) {
      return [];
    }
    try {
      return (
        (await this.invoke<[string, string][]>('entity_aliases_list', { profileId })) ?? []
      );
    } catch {
      return [];
    }
  }

  /** Merge `alias` into `canonical`; a null canonical removes the merge. */
  async entityAliasSet(
    alias: string,
    canonical: string | null,
    profileId?: number,
  ): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invoke<void>('entity_alias_set', { alias, canonical, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /** The category labels the shell can file an entity under, with their kind. */
  async entityCategories(): Promise<{ label: string; kind: string }[]> {
    if (!this.available) {
      return [];
    }
    try {
      const rows = await this.invoke<[string, string][]>('entity_categories', {});
      return (rows ?? []).map(([label, kind]) => ({ label, kind }));
    } catch {
      return [];
    }
  }

  /**
   * File an entity under a category by hand: a label, `''` for "none of
   * them", or null to hand it back to the model. The shell folds the label
   * onto its own list, so a wrong one is refused rather than stored.
   */
  async entityCategorySet(
    key: string,
    category: string | null,
    profileId?: number,
  ): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invoke<number>('entity_category_set', { key, category, profileId });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Clear the once-a-day stall notice stamp, so the starved notice can be seen
   * again without a restart or waiting for midnight.
   *
   * Answers with the queue the next idle pass would announce: "nothing rang"
   * has three causes (no work, work that is moving, a notice already sent) and
   * only the shell can tell them apart. Null when the build predates it.
   */
  async entityStallReset(): Promise<{
    backlog: number;
    lastDoneMs: number;
    starved: boolean;
    noticeSentToday: boolean;
    holders: string[];
  } | null> {
    if (!this.available) {
      return null;
    }
    try {
      const res = await this.invoke<{
        backlog?: number;
        lastDoneMs?: number;
        starved?: boolean;
        noticeSentToday?: boolean;
        holders?: string[];
      }>('entities_stall_reset', {});
      if (!res) {
        return null;
      }
      return {
        backlog: res.backlog ?? 0,
        lastDoneMs: res.lastDoneMs ?? 0,
        starved: res.starved === true,
        noticeSentToday: res.noticeSentToday === true,
        holders: res.holders ?? [],
      };
    } catch {
      return null;
    }
  }

  /**
   * The same report `entityStallReset` answers, WITHOUT clearing the stamp: the
   * queue's size, whether it is starved, and who else is holding this machine's
   * Ollama. Read-only on purpose — Media health shows the state, and the bell's
   * once-a-day notice must not be spent by somebody opening a drawer.
   */
  async entityStallReport(): Promise<{
    backlog: number;
    lastDoneMs: number;
    hoursSince: number | null;
    starved: boolean;
    noticeSentToday: boolean;
    holders: string[];
  } | null> {
    if (!this.available) {
      return null;
    }
    try {
      const res = await this.invoke<{
        backlog?: number;
        lastDoneMs?: number;
        hoursSince?: number | null;
        starved?: boolean;
        noticeSentToday?: boolean;
        holders?: string[];
      }>('entities_stall_report', {});
      if (!res) {
        return null;
      }
      return {
        backlog: res.backlog ?? 0,
        lastDoneMs: res.lastDoneMs ?? 0,
        hoursSince: res.hoursSince ?? null,
        starved: res.starved === true,
        noticeSentToday: res.noticeSentToday === true,
        holders: res.holders ?? [],
      };
    } catch {
      return null;
    }
  }

  /**
   * Which media types the entity worker may read: `article` (subscribed RSS
   * feeds) and `episode` (transcribed podcast episodes).
   *
   * Absent/unreadable answers mean ON — extraction is the default, and a page
   * that cannot ask must not render a switch that stops it by accident.
   */
  async entityExtraction(profileId?: number): Promise<{
    kinds: Record<string, boolean>;
    disabledByEnv: boolean;
    /** How much quote backfill is left (null on a shell that predates it). */
    quotes: EntityQuoteProgress | null;
    /** Analyses the index could not finish (null on a shell that predates it). */
    analysis: EntityAnalysisHealth | null;
    /** How long a failed analysis is parked before it is retried. */
    retryMs: number;
    /** How fast the index is growing (null on an older shell). */
    throughput: EntityAnalysisThroughput | null;
    /** The last week, one bucket a day (empty on an older shell). */
    history: EntityAnalysisDay[];
    /** Sources with no analysis yet — what the rate has to drain. */
    backlog: number;
    /**
     * Every outlet with analysed pieces, and whether it is profiled. The page
     * names the ones below the threshold too, so a handful of profiles cannot
     * read as the whole job.
     */
    outlets: { outlet: string; analysed: number; profiled: boolean }[];
    /** Who else is using this machine's Ollama — a starved queue's reason. */
    lan: {
      url: string;
      local: boolean;
      port: number;
      listeningOnAll: boolean;
      peers: { addr: string; count: number }[];
      shared: boolean;
    } | null;
  }> {
    const fallback = {
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: null as EntityQuoteProgress | null,
      analysis: null as EntityAnalysisHealth | null,
      retryMs: 6 * 3_600_000,
      throughput: null as EntityAnalysisThroughput | null,
      history: [] as EntityAnalysisDay[],
      backlog: 0,
      outlets: [] as { outlet: string; analysed: number; profiled: boolean }[],
      lan: null,
    };
    if (!this.available) {
      return fallback;
    }
    try {
      const res = await this.invoke<{
        kinds?: Record<string, boolean>;
        disabledByEnv?: boolean;
        quotes?: EntityQuoteProgress;
        analysis?: EntityAnalysisHealth;
        retryMs?: number;
        throughput?: EntityAnalysisThroughput;
        history?: EntityAnalysisDay[];
        backlog?: number;
        outlets?: { outlet: string; analysed: number; profiled: boolean }[];
        lan?: {
          url: string;
          local: boolean;
          port: number;
          listeningOnAll: boolean;
          peers: { addr: string; count: number }[];
          shared: boolean;
        };
      }>('entity_extraction_get', { profileId });
      return {
        kinds: { ...fallback.kinds, ...(res?.kinds ?? {}) },
        disabledByEnv: res?.disabledByEnv === true,
        quotes: res?.quotes ?? null,
        analysis: res?.analysis ?? null,
        retryMs: res?.retryMs && res.retryMs > 0 ? res.retryMs : fallback.retryMs,
        throughput: res?.throughput ?? null,
        history: res?.history ?? [],
        backlog: res?.backlog ?? 0,
        outlets: res?.outlets ?? [],
        lan: res?.lan ?? null,
      };
    } catch {
      return fallback;
    }
  }

  /** Switch one media type's entity extraction on or off. */
  async setEntityExtraction(kind: string, on: boolean): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invoke<void>('entity_extraction_set', { kind, on });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The pieces one outlet contributed to the index — what a bar of the outlet
   * chart is made of, newest first. Empty on a shell that predates the command.
   */
  async outletSources(outlet: string, profileId?: number): Promise<OutletSource[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (
        (await this.invoke<OutletSource[]>('outlet_sources', { outlet, profileId })) ?? []
      );
    } catch {
      return [];
    }
  }

  /** Per-outlet lean / sensationalism / sourcing ratings (model inference). */
  async outletProfiles(profileId?: number): Promise<OutletProfile[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (
        (await this.invoke<OutletProfile[]>('outlet_profiles_list', { profileId })) ?? []
      );
    } catch {
      return [];
    }
  }

  async rateOutlet(outlet: string, profileId?: number): Promise<OutletProfile | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (await this.invoke<OutletProfile>('outlet_rate', { outlet, profileId })) ?? null;
    } catch {
      return null;
    }
  }

  async sourceAnalysis(kind: string, id: string): Promise<SourceAnalysis | null> {
    if (!this.available) {
      return null;
    }
    try {
      if (kind === 'link') {
        return (await this.invoke<SourceAnalysis | null>('source_analysis_by_link', { link: id })) ?? null;
      }
      return (await this.invoke<SourceAnalysis | null>('source_analysis_get', { kind, id })) ?? null;
    } catch {
      return null;
    }
  }

  async claimChecksGet(kind: string, id: string): Promise<ClaimCheck[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (await this.invoke<ClaimCheck[]>('claim_checks_get', { kind, id })) ?? [];
    } catch {
      return [];
    }
  }

  /** Claim verdict counts, plus the sources holding claims nothing checked. */
  async claimCheckSummary(profileId?: number): Promise<ClaimCheckSummary | null> {
    if (!this.available) {
      return null;
    }
    try {
      const res = await this.invoke<ClaimCheckSummary>('claim_check_summary', { profileId });
      // A shell that predates the trend answers without it; draw nothing
      // rather than letting a missing array break the card.
      return res ? { ...res, trend: res.trend ?? [], outlets: res.outlets ?? [] } : null;
    } catch {
      return null;
    }
  }

  /** The claims behind one verdict, newest first — a pill's drill-down. */
  async claimChecksList(
    verdict: 'corroborated' | 'contradicted' | 'unverified',
    limit = 12,
    profileId?: number,
  ): Promise<ClaimVerdictRow[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (
        (await this.invoke<ClaimVerdictRow[]>('claim_checks_list', {
          verdict,
          limit,
          profileId,
        })) ?? []
      );
    } catch {
      return [];
    }
  }

  async claimCheckRun(kind: string, id: string): Promise<ClaimCheck[]> {
    if (!this.available) {
      return [];
    }
    try {
      return (await this.invoke<ClaimCheck[]>('claim_check_run', { kind, id })) ?? [];
    } catch {
      return [];
    }
  }

  /** Whether the music worker drops broadcast ad tags, and how many are left. */
  async musicAdsGet(): Promise<MusicAdsStatus | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (await this.invoke<MusicAdsStatus>('music_ads_get')) ?? null;
    } catch {
      return null;
    }
  }

  async musicAdsSet(on: boolean): Promise<MusicAdsStatus | null> {
    if (!this.available) {
      return null;
    }
    try {
      return (await this.invoke<MusicAdsStatus>('music_ads_set', { on })) ?? null;
    } catch {
      return null;
    }
  }

  async musicTracks(): Promise<MusicTrack[]> {
    if (!this.available) {
      return [];
    }
    return (await this.invoke<MusicTrack[]>('music_tracks_list')) ?? [];
  }

  /** Persist catalog album metadata and cover URL for later offline browsing. */
  async musicTrackMetadataSet(
    id: string,
    album: string | null,
    artworkUrl: string | null,
  ): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invokeUnit('music_track_metadata_set', { id, album, artworkUrl });
  }

  /** Favorites (always first) plus the user's playlists, with ordered track ids. */
  async musicPlaylists(): Promise<MusicPlaylist[]> {
    if (!this.available) {
      return [];
    }
    return (await this.invoke<MusicPlaylist[]>('music_playlists_list')) ?? [];
  }

  /** Create a playlist; resolves to its id, or null when it could not be made. */
  async musicPlaylistCreate(name: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<string>('music_playlist_create', { name });
  }

  async musicPlaylistDelete(id: string): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invokeUnit('music_playlist_delete', { id });
  }

  /** Add or remove ONE song; never replaces the whole set. */
  async musicPlaylistTrackSet(playlistId: string, trackId: string, on: boolean): Promise<void> {
    if (!this.available) {
      return;
    }
    await this.invokeUnit('music_playlist_track_set', { playlistId, trackId, on });
  }

  /** Cut every finished radio capture that has songs waiting (idempotent). */
  async musicScan(): Promise<MusicScanReport | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<MusicScanReport>('music_library_scan');
  }

  /** Preview (default) or apply the music cleanup: commercials, duplicates, missing files. */
  async musicOrganize(dryRun = true): Promise<MusicOrganizeReport | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke<MusicOrganizeReport>('music_library_organize', { dryRun });
  }

  /** Free/total bytes of the recordings volume (null when unknown). */
  async recordingsDiskSpace(): Promise<{ free_bytes: number; total_bytes: number } | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('recordings_disk_space');
  }

  /** Delete a series rule. */
  async dvrSeriesDelete(key: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('dvr_series_delete', { key });
      return true;
    } catch {
      return false;
    }
  }

  /** Rename a saved station (manual label beats future RDS reads). */
  async renameRadioOtaStation(frequencyKhz: number, name: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('radio_ota_station_rename', { frequencyKhz, name });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Set (or clear — null resets) a station's caption language for its
   * speech-to-text sessions. Semantics live in radio_stt.py: 'translate',
   * 'auto', or a pinned ISO-639 code; null = deployment default.
   */
  async radioOtaStationLangSet(frequencyKhz: number, lang: string | null): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('radio_ota_station_lang_set', { frequencyKhz, lang });
      return true;
    } catch {
      return false;
    }
  }

  /** Remove a station from the saved list. */
  async deleteRadioOtaStation(frequencyKhz: number): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    try {
      await this.invokeUnit('radio_ota_station_delete', { frequencyKhz });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Start live listening on an FM frequency: rtl_fm demodulates, ffmpeg
   * remuxes to a live HLS playlist served through the asset protocol —
   * the same session shape broadcast TV uses. Returns the session id;
   * fetch the playable playlist with `radioOtaLivePlaylistUrl`.
   */
  async startRadioOtaLive(input: {
    frequencyKhz: number;
    name: string;
    /** Caption language for the session's whisper daemon (optional). */
    lang?: string | null;
  }): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_live_start', {
      frequencyKhz: input.frequencyKhz,
      name: input.name,
      lang: input.lang ?? null,
    });
  }

  /**
   * HD Radio (IBOC) live session via nrsc5: 44.1 kHz stereo digital audio
   * with SIS/PSD metadata arriving as `radio://meta` events (listen via
   * `onRadioMeta`). program: 0 = HD1 … 3 = HD4 on the tuned frequency.
   */
  async startRadioOtaHdLive(input: {
    frequencyKhz: number;
    program: number;
    name: string;
    /** Caption language for the session's whisper daemon (optional). */
    lang?: string | null;
  }): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_hd_live_start', {
      frequencyKhz: input.frequencyKhz,
      program: input.program,
      name: input.name,
      lang: input.lang ?? null,
    });
  }

  /** Listen for HD Radio metadata events (SIS name, PSD title/artist). */
  async onRadioMeta(
    handler: (meta: RadioMetaEvent) => void,
  ): Promise<() => void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen<{
        session_id: string;
        field: 'name' | 'song' | 'artist';
        value: string;
      }>('radio://meta', (event) => {
        const p = event.payload;
        handler({ sessionId: p.session_id, field: p.field, value: p.value });
      });
      return unlisten;
    } catch {
      return () => {};
    }
  }

  /**
   * Listen for the entity index's own stall notice — the shell emits it at most
   * once a day, and says WHICH silence it is: `failed` means analyses were
   * attempted and parked six hours each (nothing is being retried), `starved`
   * means nothing is failing because no turn is ever taken while sources wait.
   * Both look like "a library with no new stories", which is why neither raises
   * an error on its own.
   */
  async onEntitiesStalled(
    handler: (stall: {
      reason?: 'failed' | 'starved';
      failed?: number;
      lastMs?: number;
      lastError?: string;
      model?: string;
      /** Sources with no analysis yet (the `starved` half). */
      backlog?: number;
      /** Newest finished analysis, 0 when none landed (the `starved` half). */
      lastDoneMs?: number;
      /** Other devices attached to this machine's Ollama (`starved` only). */
      holders?: string[];
    }) => void,
  ): Promise<() => void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen<{
        reason?: 'failed' | 'starved';
        failed?: number;
        lastMs?: number;
        lastError?: string;
        model?: string;
        backlog?: number;
        lastDoneMs?: number;
        holders?: string[];
      }>('entities://stalled', (event) => handler(event.payload));
      return unlisten;
    } catch {
      return () => {};
    }
  }

  /**
   * Listen for a scheduled airing the PROVIDER keeps freezing. The shell has
   * already restarted it (up to twice) and written why onto the schedule row;
   * this is the version that arrives without anybody opening the library,
   * because the loss is happening while the programme is still on air.
   */
  /**
   * `schedule://starved` — a nightly job has waited a whole day for a quiet
   * box. At most once a day, from the shell's watchdog; the payload names each
   * job and when its wait began.
   */
  async onScheduleStarved(
    handler: (starved: {
      afterHours?: number;
      jobs?: Array<{ key: string; label: string; waitingSinceMs: number }>;
    }) => void,
  ): Promise<() => void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen<{
        afterHours?: number;
        jobs?: Array<{ key: string; label: string; waitingSinceMs: number }>;
      }>('schedule://starved', (event) => handler(event.payload));
      return unlisten;
    } catch {
      return () => {};
    }
  }

  async onDvrStarved(
    handler: (starved: {
      scheduleId?: string;
      title?: string;
      kills?: number;
      minutesPerRestart?: number;
      filePath?: string;
    }) => void,
  ): Promise<() => void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen<{
        scheduleId?: string;
        title?: string;
        kills?: number;
        minutesPerRestart?: number;
        filePath?: string;
      }>('dvr://starved', (event) => handler(event.payload));
      return unlisten;
    } catch {
      return () => {};
    }
  }

  /**
   * Asset-protocol URL of a live OTA radio session's playlist (null while
   * the session is unknown/teardown). Immediately playable when non-null.
   */
  async radioOtaLivePlaylistUrl(id: string): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_live_playlist_url', { id });
  }

  /** Record an FM frequency natively into the recordings library. */
  async startRadioOtaRecording(input: {
    frequencyKhz: number;
    name: string;
  }): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_record_start', {
      frequencyKhz: input.frequencyKhz,
      name: input.name,
    });
  }

  /** HD Radio (IBOC) capture via nrsc5 — indexes like the analog capture. */
  async startRadioOtaHdRecording(input: {
    frequencyKhz: number;
    program: number;
    name: string;
  }): Promise<string | null> {
    if (!this.available) {
      return null;
    }
    return this.invoke('radio_ota_hd_record_start', {
      frequencyKhz: input.frequencyKhz,
      program: input.program,
      name: input.name,
    });
  }
}
