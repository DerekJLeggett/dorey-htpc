/**
 * Formatting helpers for About's guide card (PSIP on-air guide and the local
 * Schedules Direct capture). Pure so the wording can be tested without the
 * shell or a tuner.
 */
import type {
  EpgProgress,
  PsipEventRow,
  PsipGuide,
  SdEpgStatus,
  SdGrabStatus,
} from './native-media.service';

/** Human line for the running on-air guide fetch's current stage. */
export function epgProgressLabel(progress: EpgProgress | null): string {
  if (!progress) {
    return 'Starting…';
  }
  switch (progress.stage) {
    case 'tuning': return 'Tuning the mux…';
    case 'tables': return 'Reading guide tables…';
    case 'eit':
      return progress.total > 0
        ? `Reading schedules (EIT ${progress.done}/${progress.total})…`
        : 'Reading schedules…';
    case 'ett':
      return progress.total > 0
        ? `Reading descriptions (ETT ${progress.done}/${progress.total})…`
        : 'Reading descriptions…';
    case 'done': return 'Almost done…';
    default: return 'Working…';
  }
}

/** The STT-anchored wall-clock time of one PSIP event row (start or end). */
export function epgEventTime(
  guide: PsipGuide | null,
  row: PsipEventRow,
  end = false,
): string | null {
  if (!guide) {
    return null;
  }
  // station_clock_age_days > 0 (the Phoenix case: −7314 d) means the
  // encoder clock is dead — offsets are the only honest display.
  if (guide.stationClockAgeDays !== 0) {
    return null;
  }
  const gps = guide.stationGpsSeconds + row.startOffsetSeconds + (end ? row.durationSeconds : 0);
  return new Date((gps - 315_964_800) * 1000).toLocaleString();
}

/** Human line for a PSIP event's start: wall clock when anchored, else relative. */
export function epgStartLabel(guide: PsipGuide | null, row: PsipEventRow): string {
  const when = epgEventTime(guide, row);
  if (when) {
    return when;
  }
  const off = row.startOffsetSeconds;
  if (off < -60) {
    return `${Math.round(-off / 60)} min ago`;
  }
  if (off < 60) {
    return 'now';
  }
  return `in ${Math.round(off / 60)} min`;
}

/** Freshness line for the local capture: a stale grab must be visible. */
export function sdFreshnessLabel(status: SdEpgStatus | null): string | null {
  if (!status?.available) {
    return null;
  }
  const age = status.ageDays;
  if (age == null) {
    return null;
  }
  if (age <= 0) {
    return 'Capture downloaded today — fresh.';
  }
  if (age <= 7) {
    return `Capture downloaded ${age} day${age === 1 ? '' : 's'} ago.`;
  }
  return `Capture downloaded ${age} days ago — re-run tv_grab_zz_sdjson_sqlite to refresh.`;
}

/** Wall-clock label for a Schedules Direct event boundary (offsets are real UTC). */
export function sdEventLabel(row: { startOffsetSeconds: number }): string {
  const off = row.startOffsetSeconds;
  if (off < -60) {
    const mins = Math.round(-off / 60);
    return mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min ago` : `${mins} min ago`;
  }
  if (off < 60) {
    return 'now';
  }
  const mins = Math.round(off / 60);
  return mins >= 60 ? `in ${Math.floor(mins / 60)} h ${mins % 60} min` : `in ${mins} min`;
}

/** "automatic retry after …" for a grab standing down, else null. */
export function sdRetryNote(grab: SdGrabStatus, nowMs: number = Date.now()): string | null {
  const at = grab.retryAt;
  if (!at) {
    return null;
  }
  const ms = at * 1000;
  if (ms <= nowMs) {
    return null;
  }
  return `automatic retry after ${new Date(ms).toLocaleString()}`;
}

/** "last attempt …" — dates a failure that may predate this launch. */
export function sdFailedAtNote(grab: SdGrabStatus): string | null {
  const at = grab.failedAt;
  if (!at) {
    return null;
  }
  return `last attempt ${new Date(at * 1000).toLocaleString()}`;
}

/**
 * The one refusal retrying cannot clear: Schedules Direct disabled JSON access
 * for the account (4005). Only SD support can re-enable it.
 */
export function sdAccountRefusalHint(grab: SdGrabStatus): string | null {
  const err = (grab.error ?? '').toLowerCase();
  if (!err) {
    return null;
  }
  const refused = ['4005', 'json has been disabled', 'json_account_access_disabled'].some(
    (marker) => err.includes(marker),
  );
  return refused
    ? 'Schedules Direct has disabled JSON access for this account — only Schedules Direct support can re-enable it (service@schedulesdirect.org), so automatic retries will not clear this.'
    : null;
}
