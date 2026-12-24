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
