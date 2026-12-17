import type { UpcomingAiring, UpcomingGuide, UpcomingTitle } from '../../models/upcoming-guide.model';
import type { SdArtworkImage, SdArtworkStatus } from '../../services/native-media.service';
import type {
  IptvScheduledRecording,
  IptvSeriesRule,
} from '../../services/iptv-recording-scheduler.service';
import { findTunerConflicts, TunerCandidate } from '../../services/tuner-conflict.util';

/**
 * The /upcoming page's pure logic.
 *
 * Filtering, facet counts and paging live in the shell (the 30-day window is
 * far larger than one page), so what remains here is the part that needs the
 * UI's own state: which airing to book, and how to word a tile. The conflict
 * math is the app's own `findTunerConflicts` — the same sweep the library
 * warning and the Scheduled Recordings modal use — so this page cannot promise
 * a slot the engine would defer.
 */

/** The host's capacity as the scheduler's signals report it. 0 = unknown. */
export interface UpcomingLimits {
  otaCapacity: number;
  tuners: number;
  units: number;
  hdUnits: number;
  programUnits: Record<string, number>;
  streamCapacity: number;
}

export interface UpcomingPick {
  /** The airing to record; null when nothing can be. */
  airing: UpcomingAiring | null;
  /** Why no airing was picked (or why the picked one is already booked). */
  reason: string;
  /** The airing is on the books already — say so instead of double-booking. */
  alreadyScheduled: boolean;
  /** Every airing examined and the clash that ruled it out, in order. */
  blocked: Array<{ airing: UpcomingAiring; reason: string }>;
}

/**
 * What a press on "record every airing" would do, priced ONCE.
 *
 * The airings are swept in order and each one booked is then priced against
 * the ones before it, so a title whose showings overlap each other (a station
 * repeating an episode inside its own slot) cannot spend the same slot twice.
 * One plan feeds the button label, the tile's note and the press itself, so the
 * count on screen is the count that gets booked.
 */
export interface UpcomingPlan {
  /** Airings a press could record at all (channels resolved, not yet started). */
  usable: UpcomingAiring[];
  /** Airings a press would book, soonest first. */
  bookable: UpcomingAiring[];
  /** Airings already on the books — counted, never booked again. */
  already: UpcomingAiring[];
  /** Airings a press would skip, with the clash that ruled each out. */
  blocked: Array<{ airing: UpcomingAiring; reason: string }>;
  /** Why nothing can be booked, when nothing can. */
  reason: string;
}

/** Airings worth pricing: a channel can start them, and they have not begun. */
function usableAirings(title: UpcomingTitle, nowMs: number): UpcomingAiring[] {
  return title.airings.filter(
    (airing) => airing.recordable && !!airing.streamUrl && airing.endMs > nowMs + 30_000,
  );
}

/**
 * The airing a tile's "Record current airing" press books.
 *
 * What is on now, else the next showing — the airing the tile's own "Next …"
 * line names, so a press records what the reader is looking at. `airings` is
 * sorted by start, so the first one that has not finished is the answer; a
 * title whose whole window has passed answers null rather than a past airing.
 */
export function currentAiring(title: UpcomingTitle, nowMs: number): UpcomingAiring | null {
  for (const airing of title.airings) {
    if (airing.endMs > nowMs + 30_000) {
      return airing;
    }
  }
  return null;
}

function unavailableReason(title: UpcomingTitle, nowMs: number): string {
  const future = title.airings.some((airing) => airing.endMs > nowMs + 30_000);
  return future
    ? 'none of its channels can be recorded — no tuner mapping or catalog stream'
    : 'no future airing is left';
}

function candidateId(airing: UpcomingAiring): string {
  return `upcoming:${airing.stationId}:${airing.startMs}`;
}

function existingCandidate(row: IptvScheduledRecording): TunerCandidate {
  return {
    id: row.id,
    showTitle: row.showTitle,
    channelName: row.channelName,
    streamUrl: row.streamUrl,
    startMs: row.startTimeMs,
    endMs: row.endTimeMs,
  };
}

/**
 * The EARLIEST airing that can be recorded without a scheduling conflict.
 *
 * Each candidate is priced against everything already booked using the app's
 * own capacity sweep. An airing whose window is already on the books is
 * reported as such rather than booked twice (the scheduler would refuse it, but
 * then the page would look like its button did nothing).
 *
 * A host that reports no capacity (0) never produces a conflict here — the
 * same rule the rest of the app follows, because inventing a limit for a shell
 * that claims none is how a page refuses a recording the engine would run.
 */
export function recordPlan(
  title: UpcomingTitle,
  existing: ReadonlyArray<IptvScheduledRecording>,
  limits: UpcomingLimits,
  nowMs: number,
): UpcomingPlan {
  const booked = existing.filter((row) => row.status !== 'cancelled');
  return planFor(title, booked.map(existingCandidate), heldKeys(booked), limits, nowMs);
}

/**
 * A page's worth of plans from ONE pass over the books.
 *
 * The grid prices every visible title, and the capacity sweep re-filters and
 * re-sorts its candidate list once per boundary segment — so handing it the
 * whole schedule for every airing of every tile made a kind press (300 tiles,
 * one sweep each) cost hundreds of millions of operations and a 9.7 s
 * main-thread task on the bench (2026-11-12). The cancelled rows and the
 * candidate mapping are the same for every title, so they are built once here;
 * `planFor` narrows the rest to the airing it is pricing.
 */
export function planAll(
  titles: ReadonlyArray<UpcomingTitle>,
  existing: ReadonlyArray<IptvScheduledRecording>,
  limits: UpcomingLimits,
  nowMs: number,
): Map<string, UpcomingPlan> {
  const booked = existing.filter((row) => row.status !== 'cancelled');
  const candidates = booked.map(existingCandidate);
  const held = heldKeys(booked);
  const plans = new Map<string, UpcomingPlan>();
  for (const title of titles) {
    plans.set(title.key, planFor(title, candidates, held, limits, nowMs));
  }
  return plans;
}

/**
 * Rows that can possibly clash with ONE window.
 *
 * A row that does not overlap the airing covers no point of it, so it cannot
 * change whether that airing is oversubscribed. Detecting that is an overlap
 * test on numbers; asking the sweep is a filter and a sort of the whole list
 * per boundary segment.
 */
function overlapping<T extends { startMs: number; endMs: number }>(
  rows: ReadonlyArray<T>,
  startMs: number,
  endMs: number,
): T[] {
  const out: T[] = [];
  for (const row of rows) {
    if (row.startMs < endMs && row.endMs > startMs) {
      out.push(row);
    }
  }
  return out;
}

function heldKey(stationId: string, startMs: number): string {
  return `${stationId}:${startMs}`;
}

/** The airings already on the books, as one membership test per airing. */
function heldKeys(booked: ReadonlyArray<IptvScheduledRecording>): Set<string> {
  const keys = new Set<string>();
  for (const row of booked) {
    keys.add(heldKey(row.stationId, row.startTimeMs));
  }
  return keys;
}

/** One title's plan, against candidates and bookings prepared above. */
function planFor(
  title: UpcomingTitle,
  candidates: ReadonlyArray<TunerCandidate>,
  held: ReadonlySet<string>,
  limits: UpcomingLimits,
  nowMs: number,
): UpcomingPlan {
  const usable = usableAirings(title, nowMs);
  if (usable.length === 0) {
    return {
      usable,
      bookable: [],
      already: [],
      blocked: [],
      reason: unavailableReason(title, nowMs),
    };
  }

  const capacity = limits.otaCapacity || limits.tuners;
  // Every airing this plan books as it goes — that is what stops two of a
  // title's own showings sharing a slot. The rows already on the books are
  // prepared once per page and narrowed per airing at the sweep below.
  const taken: TunerCandidate[] = [];
  const bookable: UpcomingAiring[] = [];
  const already: UpcomingAiring[] = [];
  const blocked: UpcomingPlan['blocked'] = [];
  for (const airing of usable) {
    if (held.has(heldKey(airing.stationId, airing.startMs))) {
      already.push(airing);
      continue;
    }
    const id = candidateId(airing);
    const candidate: TunerCandidate = {
      id,
      showTitle: title.title,
      channelName: airing.channelName,
      streamUrl: airing.streamUrl!,
      startMs: airing.startMs,
      endMs: airing.endMs,
    };
    const report = findTunerConflicts(
      [
        ...overlapping(candidates, airing.startMs, airing.endMs),
        ...overlapping(taken, airing.startMs, airing.endMs),
        candidate,
      ],
      capacity,
      limits.tuners,
      {
        units: limits.units,
        hdUnits: limits.hdUnits,
        programUnits: limits.programUnits,
      },
      limits.streamCapacity,
    );
    const message = report.byId.get(id);
    if (message) {
      blocked.push({ airing, reason: message });
      continue;
    }
    bookable.push(airing);
    taken.push(candidate);
  }

  const reason =
    bookable.length > 0
      ? ''
      : already.length === usable.length
        ? 'every airing of this title is already scheduled'
        : `every airing clashes with what is already booked (${blocked.length} checked)`;
  return { usable, bookable, already, blocked, reason };
}

/** The one airing a single press books, from a plan already priced. */
export function pickFromPlan(plan: UpcomingPlan): UpcomingPick {
  const blocked: UpcomingPick['blocked'] = [];
  for (const airing of plan.usable) {
    if (
      plan.already.some(
        (held) => held.stationId === airing.stationId && held.startMs === airing.startMs,
      )
    ) {
      return {
        airing,
        alreadyScheduled: true,
        blocked,
        reason: 'this airing is already scheduled',
      };
    }
    const clash = plan.blocked.find(
      (entry) =>
        entry.airing.stationId === airing.stationId && entry.airing.startMs === airing.startMs,
    );
    if (clash) {
      blocked.push(clash);
      continue;
    }
    return { airing, alreadyScheduled: false, blocked, reason: '' };
  }
  return { airing: null, alreadyScheduled: false, blocked: plan.blocked, reason: plan.reason };
}

/** The earliest airing a single press books, with everything it climbed past. */
export function recordPick(
  title: UpcomingTitle,
  existing: ReadonlyArray<IptvScheduledRecording>,
  limits: UpcomingLimits,
  nowMs: number,
): UpcomingPick {
  return pickFromPlan(recordPlan(title, existing, limits, nowMs));
}

/**
 * The artwork tile's image: a poster first, then a 2:3 image, then whatever the
 * sidecar has. The sidecar's own order is not a policy — it is a fetch order.
 */
export function pickPoster(artwork: ReadonlyArray<SdArtworkImage>): SdArtworkImage | null {
  if (artwork.length === 0) {
    return null;
  }
  const poster = artwork.find((image) => /poster/i.test(image.category ?? ''));
  if (poster) {
    return poster;
  }
  const portrait = artwork.find((image) => /2\s*x\s*3/.test(image.aspect ?? ''));
  return portrait ?? artwork[0] ?? null;
}

/** `5 h ago`, `2 days ago`: how long since the artwork tree last moved. */
function artworkAgeLabel(hours: number): string {
  if (hours < 1) {
    return 'just now';
  }
  if (hours < 48) {
    return `${Math.round(hours)} h ago`;
  }
  return `${Math.round(hours / 24)} days ago`;
}

/**
 * What the artwork sidecar's own record means for this grid, in one sentence.
 *
 * Posters are a cron job on the HOST and Schedules Direct caps image requests
 * per day, so a bare tile is ambiguous — the show may carry no artwork, or the
 * downloader may have been stopped by that cap. This says which, and only says
 * anything when the fetch is running, was refused, or has gone quiet: a
 * healthy fetch with fresh posters is not news.
 */
export function artworkStatusLine(
  status: SdArtworkStatus | null,
  nowMs: number,
): string | null {
  if (!status) {
    return null;
  }
  const run = status.lastRun ?? null;
  const age = status.newestMs == null
    ? null
    : Math.max(0, Math.round((nowMs - status.newestMs) / 3_600_000));
  if (run?.state === 'running') {
    const images = run.images ?? 0;
    return `Artwork download running now${images > 0 ? ` (${images} image${images === 1 ? '' : 's'} so far)` : ''} — posters appear as it goes.`;
  }
  if (run?.state === 'aborted') {
    const when = age == null ? 'on its last run' : artworkAgeLabel(age);
    return `Artwork download stopped at Schedules Direct's daily image limit ${when} — it resumes after 00:00 UTC, so some shows have no poster yet.`;
  }
  if (!status.exists || status.programs === 0) {
    return 'Show artwork has not been downloaded on this host yet — the poster fetch runs nightly.';
  }
  if (age != null && age >= 36) {
    return `Show artwork was last downloaded ${artworkAgeLabel(age)} — the nightly fetch has not run since.`;
  }
  return null;
}

/** `Tue 8:00 PM` — a tile's airing, short enough for a button. */
export function shortWhen(ms: number): string {
  return new Date(ms).toLocaleString([], {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** `Tue 11 Nov, 8:00 PM` — the airing list's line. */
export function airingWindowLabel(airing: UpcomingAiring): string {
  return new Date(airing.startMs).toLocaleString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * What a pick had to climb past, in one sentence.
 *
 * NOT what `/upcoming` shows any more: a tile there books the airing it names,
 * so nothing is climbed past and its note comes from the plan's own blocked
 * list instead. This stays as the worded answer for a plan's first FREE airing
 * (`recordPick`), which is still how a caller that must book something today
 * prices its options.
 */
export function pickNote(pick: UpcomingPick | undefined): string {
  if (!pick || pick.alreadyScheduled || !pick.airing) {
    return pick?.reason ?? '';
  }
  const first = pick.blocked[0];
  if (!first) {
    return '';
  }
  const more = pick.blocked.length > 1 ? ` (+${pick.blocked.length - 1} more skipped)` : '';
  return `Skipped ${shortWhen(first.airing.startMs)} on ${first.airing.channelName} — ${first.reason}${more}`;
}

/** An airing's identity in the schedule table: station plus start. */
export function airingKey(stationId: string, startMs: number): string {
  return `${stationId}:${startMs}`;
}

/**
 * The airings already on the books, as a set of `airingKey`s.
 *
 * A cancelled row is not a booking — the press that cancelled it meant it, and
 * a tile still wearing "scheduled" for it would be lying about the queue.
 */
export function scheduledAiringKeys(
  rows: ReadonlyArray<IptvScheduledRecording>,
): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.status === 'cancelled') {
      continue;
    }
    keys.add(airingKey(row.stationId, row.startTimeMs));
  }
  return keys;
}

/**
 * The same bookings, with the series rule that made each one (`null` = a hand).
 *
 * `scheduledAiringKeys` answers "is this airing taken"; this answers "by
 * WHOM". A series rule books its airings on its own, so a tile whose showing
 * it already took read "Already scheduled" beside its own "Record series"
 * button with nothing saying the two were one rule doing its job.
 */
export function scheduledAiringSeries(
  rows: ReadonlyArray<IptvScheduledRecording>,
): Map<string, string | null> {
  const booked = new Map<string, string | null>();
  for (const row of rows) {
    if (row.status === 'cancelled') {
      continue;
    }
    booked.set(airingKey(row.stationId, row.startTimeMs), row.seriesKey ?? null);
  }
  return booked;
}

/** Who booked one airing: a series rule, a person, or nobody yet. */
export function bookedBy(
  airing: UpcomingAiring,
  booked: ReadonlyMap<string, string | null>,
): 'series' | 'hand' | null {
  const key = airingKey(airing.stationId, airing.startMs);
  if (!booked.has(key)) {
    return null;
  }
  return (booked.get(key) ?? '') === '' ? 'hand' : 'series';
}

export type AiringState = 'scheduled' | 'recordable' | 'no stream';

/** What one airing row says about itself, before any press. */
export function airingState(
  airing: UpcomingAiring,
  scheduled: ReadonlySet<string>,
): AiringState {
  if (scheduled.has(airingKey(airing.stationId, airing.startMs))) {
    return 'scheduled';
  }
  return airing.recordable && airing.streamUrl ? 'recordable' : 'no stream';
}

/**
 * The exact question a page read answers: every filter plus the offset.
 *
 * A prefetched page is only usable for the question it was asked, so the key
 * carries every input — a page held across a filter change is a page for a
 * different list, and appending it would mix two guides on screen.
 */
export function pageSignature(
  days: number,
  kind: string,
  genre: string | null,
  rating: string | null,
  query: string,
  offset: number,
): string {
  return [days, kind, genre ?? '', rating ?? '', query.trim(), offset].join('|');
}

/**
 * A station id with its namespace marker off.
 *
 * The same station is written two ways: the guide mints `IONPLUS.us@SD` from a
 * callsign + region, while the bundled catalog lists `IONPlus.us`, and a series
 * rule may be keyed by either (the IPTV page writes catalog ids, this page the
 * guide's mint). Comparing the base is what lets a rule made on one surface be
 * seen — and switched off — on the other. It mirrors `upcoming_guide::station_base`.
 */
export function stationBase(stationId: string): string {
  return stationId.split('@')[0].trim().toLowerCase();
}

/** A show title as a rule key compares it (the shell's `normalize_name` shape). */
function showKey(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** `station::show`, with the station's namespace off. */
export function seriesRuleKey(stationId: string, showTitle: string): string {
  return `${stationBase(stationId)}::${showKey(showTitle)}`;
}

/** Every rule, keyed the way a tile asks: base station + normalized show. */
export function seriesRuleIndex(
  rules: ReadonlyArray<IptvSeriesRule>,
): Map<string, IptvSeriesRule> {
  const map = new Map<string, IptvSeriesRule>();
  for (const rule of rules) {
    map.set(seriesRuleKey(rule.stationId, rule.showTitle), rule);
  }
  return map;
}

/** The rules covering a TITLE, on any channel — enabled ones first. */
export function seriesRulesFor(
  index: Map<string, IptvSeriesRule>,
  title: string,
): IptvSeriesRule[] {
  const suffix = `::${showKey(title)}`;
  const found: IptvSeriesRule[] = [];
  for (const [key, rule] of index) {
    if (key.endsWith(suffix)) {
      found.push(rule);
    }
  }
  return found.sort((a, b) => Number(b.enabled) - Number(a.enabled));
}

/**
 * The same lookup, resolved ONCE for a page of titles.
 *
 * `seriesRulesFor` scans the whole rule index and sorts what it finds, and a
 * tile asks for its rules four or five times (the poster chip, its paused
 * state, the button label, the hint, the sweep line) — so a 300-tile grid
 * re-scanned every rule ~1,500 times per change-detection cycle. The index only
 * moves when the rules do, so it is walked once here, bucketed by show, and a
 * title is an O(1) read afterwards.
 */
export function seriesRulesByTitle(
  index: Map<string, IptvSeriesRule>,
  titles: ReadonlyArray<UpcomingTitle>,
): Map<string, IptvSeriesRule[]> {
  const byShow = new Map<string, IptvSeriesRule[]>();
  for (const [key, rule] of index) {
    const at = key.lastIndexOf('::');
    const show = at >= 0 ? key.slice(at + 2) : key;
    const found = byShow.get(show);
    if (found) {
      found.push(rule);
    } else {
      byShow.set(show, [rule]);
    }
  }
  const byTitle = new Map<string, IptvSeriesRule[]>();
  for (const title of titles) {
    const found = byShow.get(showKey(title.title));
    if (found) {
      byTitle.set(
        title.key,
        [...found].sort((a, b) => Number(b.enabled) - Number(a.enabled)),
      );
    }
  }
  return byTitle;
}

/** What a tile says about its rules: on, paused (all off), or none at all. */
export function seriesRuleState(
  rules: ReadonlyArray<IptvSeriesRule>,
): 'on' | 'paused' | 'off' {
  if (rules.some((rule) => rule.enabled)) {
    return 'on';
  }
  return rules.length > 0 ? 'paused' : 'off';
}

/**
 * How deep the capture really is, in the page's own words.
 *
 * A 30-day window over a capture that ends in four days is NOT a bug in the
 * page: the grab is stale (Schedules Direct refused the account, or nothing has
 * run yet), and saying so is the only way the short list makes sense.
 */
export function captureWindowNote(guide: UpcomingGuide, nowMs: number): string {
  if (!guide.captureEndMs) {
    return 'The capture carries no dated airings.';
  }
  const days = Math.max(0, Math.round((guide.captureEndMs - nowMs) / 86_400_000));
  if (days < guide.days) {
    return `The guide capture ends in ${days} day${days === 1 ? '' : 's'} — refresh it for the rest of the window.`;
  }
  return `The guide covers the whole ${guide.days}-day window.`;
}
