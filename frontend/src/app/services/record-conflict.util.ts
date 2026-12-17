import {
  describeConflictHeadline,
  describeTunerConflict,
  TunerConflictGroup,
} from './tuner-conflict.util';

/**
 * What the "you just scheduled a clashing airing" panel shows.
 *
 * The conflict is known the moment the airing is scheduled — `findTunerConflicts`
 * has already priced it against the host's tuners/stream slots — so the press
 * that created it is the right place to resolve it, not a bell entry that sends
 * the user to another page. Nothing is cancelled for them: the panel names every
 * airing in the group, marks the one just scheduled, and lets the user pick the
 * one to give up.
 */
export interface RecordConflictRow {
  id: string;
  title: string;
  channel: string;
  /** `8:00 PM–9:00 PM` — the airing's own window, in local time. */
  windowText: string;
  /** True for the airing the user just scheduled. */
  mine: boolean;
}

export interface RecordConflictPanel {
  /** The bound that made it a conflict (`Not enough tuners: 2 available.`). */
  headline: string;
  /** The full sentence, naming the window and what the host can carry. */
  sentence: string;
  rows: RecordConflictRow[];
  /** The airing just scheduled, when it is one of the group's rows. */
  mineId: string | null;
}

function windowText(startMs: number, endMs: number): string {
  const time = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${time(startMs)}–${time(endMs)}`;
}

/**
 * The panel for a group an airing landed in, or null when the airing fits.
 *
 * `scheduledId` is the row the user just created: it is marked rather than
 * hidden, because a list of "the other shows" with no explanation of why this
 * one is not on it reads like the app complaining without a subject.
 */
export function recordConflictPanel(
  group: TunerConflictGroup | undefined | null,
  scheduledId: string,
): RecordConflictPanel | null {
  if (!group) {
    return null;
  }
  const mine = group.recordings.some((row) => row.id === scheduledId);
  if (!mine) {
    return null;
  }
  return {
    headline: describeConflictHeadline(group),
    sentence: describeTunerConflict(group),
    rows: group.recordings
      .slice()
      .sort((a, b) => a.startMs - b.startMs)
      .map((row) => ({
        id: row.id,
        title: row.showTitle || 'Untitled',
        channel: row.channelName || '',
        windowText: windowText(row.startMs, row.endMs),
        mine: row.id === scheduledId,
      })),
    mineId: scheduledId,
  };
}
