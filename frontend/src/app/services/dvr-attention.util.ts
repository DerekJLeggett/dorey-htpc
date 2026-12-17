import type { DvrScheduleRow } from './native-media.service';
import { scheduleReasonText } from './capture-stop.util';

/**
 * The DVR queue's own attention list, computed ONCE.
 *
 * Two surfaces read it — Coming up's panel (where the next airing is booked) and
 * About → Media health (where a headless box is read with no page open) — and
 * one queue described two ways is how a reader stops believing either. The
 * filter, the order, the six-row cap and the wording all live here; a caller
 * only supplies the rows and a clock.
 */

/** How many rows a panel lists before it stops being readable. */
export const ATTENTION_ROWS = 6;
/** How long a missed or failed airing stays news — the library's own window. */
export const ATTENTION_DAYS_MS = 3 * 24 * 3_600_000;

/** One schedule row, in the pages' own camelCase shape. */
export interface AttentionInput {
  id: string;
  stationId: string;
  showTitle: string;
  channelName: string;
  startTimeMs: number;
  endTimeMs: number;
  status: string;
  error?: string | null;
  cause?: string | null;
  stoppedOutside?: boolean;
}

/** One airing the queue could not record, in the words the surfaces show. */
export interface AttentionRow {
  id: string;
  stationId: string;
  title: string;
  channel: string;
  /** `8:00 PM–9:00 PM`, in local time. */
  windowText: string;
  /** The shell's own sentence, else the engine's reason. */
  reason: string;
  /** Still waiting to start, rather than already over. */
  waiting: boolean;
  /** `42 min left to start` while the window is open; '' once it has closed. */
  leftText: string;
  /** The airing's end, so a caller can re-price it without re-reading the row. */
  endMs: number;
  /**
   * The airing's start. The library opens the capture that BEGAN at a stamp
   * (`?show=<title>&at=<ms>`), which is how a row leads to the episode it names
   * rather than to the show's whole list.
   */
  startMs: number;
}

/** `8:00 PM–9:00 PM`, the wording the conflict panel already uses. */
export function clockWindow(startMs: number, endMs: number): string {
  const time = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${time(startMs)}–${time(endMs)}`;
}

/**
 * How long an airing has left to START, in the page's own words.
 *
 * A row waiting for a slot is only useful while its window is open — the engine
 * stops trying when the airing ends — and "waiting to start" on its own gives no
 * sense of whether that is two hours or two minutes away. Empty once the window
 * has closed: a zero is not a deadline, and the row already says the airing is
 * over.
 */
export function windowLeftText(endMs: number, nowMs: number): string {
  const left = endMs - nowMs;
  if (!(left > 0)) {
    return '';
  }
  const minutes = Math.floor(left / 60_000);
  if (minutes < 1) {
    return 'less than a minute left to start';
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const span = hours > 0 ? (rest ? `${hours} h ${rest} m` : `${hours} h`) : `${minutes} min`;
  return `${span} left to start`;
}

/**
 * A row still `scheduled` carrying a reason is WAITING (a busy tuner, a full
 * disk, a stream slot); `missed`/`failed` are what it turned into.
 *
 * A waiting row is the one that can still be saved, so it leads; among those,
 * the window closing soonest. A failure that is already over is history, and the
 * NEWEST is the one a reader can still act on — the panel is six rows, and a
 * month of old failures would otherwise fill it and hide last night's.
 */
export function attentionRows(
  rows: ReadonlyArray<AttentionInput>,
  nowMs: number,
): AttentionRow[] {
  return rows
    .filter(
      (row) =>
        row.status === 'missed' ||
        row.status === 'failed' ||
        (row.status === 'scheduled' && !!String(row.error ?? '').trim()),
    )
    .filter((row) => row.status === 'scheduled' || row.endTimeMs >= nowMs - ATTENTION_DAYS_MS)
    .sort((a, b) => {
      const waitingA = a.status === 'scheduled' ? 0 : 1;
      const waitingB = b.status === 'scheduled' ? 0 : 1;
      if (waitingA !== waitingB) {
        return waitingA - waitingB;
      }
      return waitingA === 0 ? a.startTimeMs - b.startTimeMs : b.endTimeMs - a.endTimeMs;
    })
    .slice(0, ATTENTION_ROWS)
    .map((row) => ({
      id: row.id,
      stationId: row.stationId,
      title: row.showTitle || 'Untitled',
      channel: row.channelName || '',
      windowText: clockWindow(row.startTimeMs, row.endTimeMs),
      reason: scheduleReasonText(row) || 'no reason recorded',
      waiting: row.status === 'scheduled',
      leftText: windowLeftText(row.endTimeMs, nowMs),
      endMs: row.endTimeMs,
      startMs: row.startTimeMs,
    }));
}

/**
 * The shell's wire row (snake_case) as this module's shape.
 *
 * About reads `dvr_schedules_list` directly, and that answer is the store's own
 * column names; converting here keeps the ONE computation free of a second
 * spelling, and keeps the conversion beside the filter that depends on it.
 */
export function attentionInputFromWire(row: DvrScheduleRow): AttentionInput {
  return {
    id: row.id,
    stationId: row.station_id,
    showTitle: row.show_title,
    channelName: row.channel_name,
    startTimeMs: row.start_time_ms,
    endTimeMs: row.end_time_ms,
    status: row.status,
    error: row.error,
    cause: row.cause ?? null,
    stoppedOutside: row.stoppedOutside ?? false,
  };
}
