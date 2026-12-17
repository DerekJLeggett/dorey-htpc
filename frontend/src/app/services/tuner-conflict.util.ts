import { isAtscChannelUrl, otaStreamUnits } from './playback-url.util';

/**
 * One scheduled airing as the capacity check sees it. The window and the
 * stream URL decide which bound applies: an `atsc://` URL needs a physical
 * tuner (and a whole encode chain), an http(s) CDN stream needs neither but
 * does hold one of the recorder's stream slots.
 */
export interface TunerCandidate {
  id: string;
  showTitle: string;
  channelName?: string | null;
  streamUrl: string;
  startMs: number;
  endMs: number;
}

/**
 * What bounds concurrent recordings: the dongle count, the machine's ENCODE
 * capacity, or the stream slots a network capture needs. An OTA capture rides a
 * live transcode, so a box can have two tuners and still only carry one capture
 * at a time (a Pi 4B: one session is 13-15% of the box, two is 88% — see
 * media::dvr_ota_capacity); an IPTV capture is a copy-and-remux that is cheap
 * but not free, and a dozen at once is how an OTA capture gets starved (see
 * media::network_capture_capacity).
 */
export type TunerConflictLimit = 'tuners' | 'encoder' | 'streams';

/**
 * The host's ENCODE budget, when the shell reports one (`media_health.
 * otaUnits` / `otaUnitsUsed` / `otaHdUnits` / `otaProgramUnits`).
 *
 * A slot count alone is too coarse to be honest: an SD subchannel costs a third
 * of an HD main, so two 480i captures are NOT a conflict on a box that carries
 * one HD channel — while two HD ones still are. `units` is what the host can
 * spend at once, `hdUnits` the price of an unmeasured capture.
 */
export interface OtaBudget {
  units: number;
  hdUnits: number;
  /** Price of each MEASURED programme (`rf=N;program=M` → units). */
  programUnits?: Record<string, number>;
}

/**
 * A stretch of time where more recordings are due than the host can run. Every
 * recording in the group is a candidate to cancel: the app cannot know which
 * one the user would rather lose.
 */
export interface TunerConflictGroup {
  startMs: number;
  endMs: number;
  /** Physical tuners the host reported when the check ran. */
  tuners: number;
  /** Recordings the host can run at once — OTA slots, or stream slots. */
  capacity: number;
  /** Which of the bounds set that limit. */
  limitedBy: TunerConflictLimit;
  recordings: TunerCandidate[];
}

export interface TunerConflictReport {
  tuners: number;
  /** The number the OTA groups below were measured against (0 = unknown). */
  capacity: number;
  /** The OTA limit at report level; each group carries its own. */
  limitedBy: TunerConflictLimit;
  /** Schedule id → the conflict message for that row. */
  byId: Map<string, string>;
  groups: TunerConflictGroup[];
}

/** `8:00 PM–9:30 PM` — the window a conflict group covers. */
function formatWindow(startMs: number, endMs: number): string {
  const time = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${time(startMs)}–${time(endMs)}`;
}

/** The sentence shown on every row of a conflict group. */
export function describeTunerConflict(group: TunerConflictGroup): string {
  const count = group.recordings.length;
  const tuners = group.tuners;
  const window = formatWindow(group.startMs, group.endMs);
  // Name the real bottleneck, never the dongles by default: an IPTV group is
  // bounded by the stream slots, and a box whose ENCODER is the ceiling must
  // not be told "only 2 tuners are available".
  if (group.limitedBy === 'streams') {
    const streams = group.capacity;
    return (
      `${count} IPTV recordings overlap ${window}, but this machine records at most ` +
      `${streams} ${streams === 1 ? 'stream' : 'streams'} at a time.`
    );
  }
  if (group.limitedBy === 'encoder' && group.capacity < tuners) {
    return (
      `${count} OTA recordings overlap ${window}, but this machine can record ` +
      `only ${group.capacity} at a time (${tuners} tuners).`
    );
  }
  return (
    `${count} OTA recordings overlap ${window}, ` +
    `but only ${tuners} ${tuners === 1 ? 'tuner is' : 'tuners are'} available.`
  );
}

/**
 * The panel headline for one group: the bound that made it a conflict.
 *
 * Shared with the viewer's Scheduled Recordings modal, which used to re-word
 * this itself — one sentence per bound, in one place, so a stream group can
 * never be announced as a tuner shortage.
 */
export function describeConflictHeadline(group: TunerConflictGroup): string {
  if (group.limitedBy === 'streams') {
    const streams = group.capacity;
    return `This machine records ${streams} ${streams === 1 ? 'stream' : 'streams'} at a time.`;
  }
  if (group.limitedBy === 'encoder' && group.capacity < group.tuners) {
    const capacity = group.capacity;
    return `This machine can record ${capacity} OTA ${capacity === 1 ? 'show' : 'shows'} at a time.`;
  }
  return `Not enough tuners: ${group.tuners} available.`;
}

interface Span {
  startMs: number;
  endMs: number;
  ids: string[];
}

/**
 * The stretches of time where the rows on air at once do not fit.
 *
 * A sweep over the window boundaries gives the elementary intervals; every
 * interval the host cannot run is over-subscribed, and touching
 * over-subscribed intervals that share a recording merge into one group.
 */
function oversubscribedSpans(
  rows: ReadonlyArray<TunerCandidate>,
  fits: (active: ReadonlyArray<TunerCandidate>) => boolean,
): Span[] {
  const boundaries = [...new Set(rows.flatMap((c) => [c.startMs, c.endMs]))].sort((a, b) => a - b);
  const spans: Span[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    const active = rows
      .filter((c) => c.startMs < end && c.endMs > start)
      .sort((a, b) => a.startMs - b.startMs);
    if (fits(active)) {
      continue;
    }
    const ids = active.map((c) => c.id);
    const last = spans[spans.length - 1];
    if (last && last.endMs === start && last.ids.some((id) => ids.includes(id))) {
      // Same oversubscribed stretch, possibly with a show joining or leaving.
      last.endMs = end;
      last.ids = [...new Set([...last.ids, ...ids])].sort();
      continue;
    }
    spans.push({ startMs: start, endMs: end, ids: [...ids].sort() });
  }
  return spans;
}

function pushConflict(
  report: TunerConflictReport,
  span: Span,
  pool: ReadonlyArray<TunerCandidate>,
  tuners: number,
  capacity: number,
  limitedBy: TunerConflictLimit,
): void {
  const recordings = span.ids
    .map((id) => pool.find((c) => c.id === id))
    .filter((c): c is TunerCandidate => !!c)
    .sort((a, b) => a.startMs - b.startMs);
  const group: TunerConflictGroup = {
    startMs: span.startMs,
    endMs: span.endMs,
    tuners,
    capacity,
    limitedBy,
    recordings,
  };
  const message = describeTunerConflict(group);
  report.groups.push(group);
  for (const rec of recordings) {
    report.byId.set(rec.id, message);
  }
}

/**
 * Find the airings that cannot all be recorded, because more of them are on
 * air at once than the host can run.
 *
 * TWO bounds, told apart by the stream URL. `atsc://` airings need a physical
 * tuner, and they are priced against the encode path (`capacity`, and the
 * `budget` when the shell reports one): an unmeasured airing is HD-priced, a
 * measured 480i subchannel costs a third, exactly like the engine's own gate.
 * Everything else streams over the network, claims no tuner, and is counted
 * against `streamCapacity` — the recorder's own slot bound
 * (`media_health.iptvCapacity`), which is what a schedule of a dozen IPTV
 * shows over-subscribes.
 *
 * Either capacity of 0 means "unknown" (plain browser, no shell, older shell):
 * nothing is ever claimed there, so a missing count cannot invent a warning.
 * Groups from both bounds land in ONE list, sorted by time, so the library and
 * the Scheduled Recordings modal keep a single warning surface with one cancel
 * button per airing.
 */
export function findTunerConflicts(
  candidates: ReadonlyArray<TunerCandidate>,
  capacity: number,
  tuners: number = capacity,
  budget?: OtaBudget,
  streamCapacity = 0,
): TunerConflictReport {
  const budgetUnits =
    budget && budget.units > 0 && budget.hdUnits > 0 ? Math.floor(budget.units) : 0;
  const hdUnits = budgetUnits > 0 && budget ? Math.floor(budget.hdUnits) : 0;
  const slots =
    budgetUnits > 0
      ? Math.max(1, Math.floor(budgetUnits / hdUnits))
      : Math.floor(Number(capacity) || 0);
  const dongles = Math.max(slots, Math.floor(Number(tuners) || 0));
  const limitedBy: TunerConflictLimit = dongles > slots ? 'encoder' : 'tuners';
  const streamSlots = Math.max(0, Math.floor(Number(streamCapacity) || 0));
  const report: TunerConflictReport = {
    tuners: dongles,
    capacity: slots,
    limitedBy,
    byId: new Map(),
    groups: [],
  };
  const usable = candidates.filter(
    (c) => !!c && Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.endMs > c.startMs,
  );

  // --- OTA airings: one dongle each, and the encode budget ---
  const ota = usable.filter((c) => isAtscChannelUrl(c.streamUrl));
  /** Units one airing spends, and 1 when the host has no budget to spend. */
  const priceOf = (c: TunerCandidate): number =>
    budgetUnits > 0 ? otaStreamUnits(c.streamUrl, hdUnits, budget?.programUnits) : 1;
  /**
   * Airings that can share the host: one dongle each, and the encoder budget.
   *
   * With units known the count limit is the PHYSICAL dongle count, not the
   * HD-slot count — three 480i subchannels on three dongles fit a one-HD-slot
   * box, and only the unit sum can tell. Without units the old rule stands:
   * `capacity` already is tuners capped by the encode path.
   */
  const dongleCount = Math.floor(Number(tuners) || 0);
  const countCap = budgetUnits > 0 ? Math.max(1, dongleCount || slots) : slots;
  const otaFits = (active: ReadonlyArray<TunerCandidate>): boolean =>
    active.length <= countCap &&
    (budgetUnits === 0 || active.reduce((sum, c) => sum + priceOf(c), 0) <= budgetUnits);
  // Fewer airings than slots can still be over budget when each is HD-priced,
  // so the count shortcut only applies to the unknown case.
  if (slots > 0 && (ota.length > slots || budgetUnits > 0) && !otaFits(ota)) {
    for (const span of oversubscribedSpans(ota, otaFits)) {
      pushConflict(report, span, ota, dongles, slots, limitedBy);
    }
  }

  // --- IPTV/stream airings: the recorder's own stream slots ---
  const streams = usable.filter((c) => !!c.streamUrl && !isAtscChannelUrl(c.streamUrl));
  const streamFits = (active: ReadonlyArray<TunerCandidate>): boolean =>
    active.length <= streamSlots;
  if (streamSlots > 0 && !streamFits(streams)) {
    for (const span of oversubscribedSpans(streams, streamFits)) {
      pushConflict(report, span, streams, dongles, streamSlots, 'streams');
    }
  }

  report.groups.sort((a, b) => a.startMs - b.startMs);
  return report;
}
