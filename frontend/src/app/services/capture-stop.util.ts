/**
 * One sentence for a capture the app (or the system) ended from OUTSIDE.
 *
 * A signal death leaves ffmpeg no stderr, so the row's own error can only name
 * the signal: "SIGKILL — no stderr at all: an external kill (an app restart or
 * the OOM killer)" — which reads as an unexplained crash. The stored
 * post-mortem says which of three things it was, and BOTH phrasings count: the
 * rules' "stopped from outside" and the stall reaper's own, more specific "the
 * provider stopped advancing the playlist" (written when the capture's log
 * carried the reaper's sentence). Only the post-mortem is trusted here — the
 * row's error embeds the exit note even when the stream itself failed, so
 * matching it would label a genuine ffmpeg failure as an outside stop.
 */
export function isOutsideStop(diagnosis: string | null | undefined): boolean {
  const text = String(diagnosis ?? '');
  return text.includes('stopped from outside') || text.includes('provider stopped advancing');
}

/**
 * Why a capture ended from outside, in the words the library row shows.
 *
 * Deliberately not "failed": a deploy-nudged recording is still playable, and
 * what a person needs is the difference between "the stream broke" and "the app
 * stopped it".
 */
export const OUTSIDE_STOP_HINT =
  'The app (or the system) ended this capture — a deploy or restart, the stall reaper taking down a ' +
  'capture whose provider froze, or the OOM killer. ffmpeg did not fail on the stream, which is why ' +
  'there is no error log.';

/**
 * The ONE sentence for a capture the app ended from outside, wherever it is
 * shown: a library row, a DVR schedule row, a repaired partial. Deliberately
 * not "failed" — the media that landed still plays, and the two failures a
 * person has to tell apart are "the stream broke" and "the app stopped it".
 */
export const OUTSIDE_STOP_LINE = 'Stopped from outside — the app ended this capture, not the stream';

/**
 * A schedule row's reason, worded for a person.
 *
 * The row's `stoppedOutside` and `cause` fields are the shell's judgement (its
 * signature table orders a content failure above the kill that followed it),
 * so this must not re-match the error text: a schedule row that failed on an
 * AC-3 track and was then killed carries the same signal note as a capture a
 * deploy cut, and only the shell can tell them apart.
 *
 * `cause` comes second: the engine's `error` describes what happened to the ROW
 * ("capture produced no data", "window passed while the engine was busy"), and
 * when the rules recognise the failure their sentence is the better answer.
 * A row nothing matches keeps the engine's own words.
 */
export function scheduleReasonText(
  row:
    | { error?: string | null; cause?: string | null; stoppedOutside?: boolean }
    | null
    | undefined,
): string {
  if (row?.stoppedOutside === true) {
    return OUTSIDE_STOP_LINE;
  }
  const cause = String(row?.cause ?? '').trim();
  if (cause) {
    return cause;
  }
  return String(row?.error ?? '').trim();
}
