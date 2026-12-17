import { describe, expect, it } from 'vitest';

import { isOutsideStop, OUTSIDE_STOP_LINE, scheduleReasonText } from './capture-stop.util';

describe('outside-stop post-mortems', () => {
  it('recognises both rule phrases and nothing else', () => {
    expect(
      isOutsideStop(
        'Likely cause: The recorder was stopped from outside — ffmpeg did not fail on the stream',
      ),
    ).toBe(true);
    // The stall reaper's own, more specific sentence (the capture log carried it).
    expect(
      isOutsideStop('Likely cause: The provider stopped advancing the playlist: ffmpeg had nothing'),
    ).toBe(true);

    // A capture that failed for its own reason is not an outside stop, however
    // its process ended.
    expect(isOutsideStop('Likely cause: Codec ac3 is not supported by aac_adtstoasc')).toBe(false);
    expect(isOutsideStop('')).toBe(false);
    expect(isOutsideStop(null)).toBe(false);
    expect(isOutsideStop(undefined)).toBe(false);
  });

  /// The schedule row's flag is the SHELL's judgement (its signature table puts
  /// a content failure above the kill that followed it), so the wording must
  /// follow the flag and never re-match the error text here: an AC-3 capture
  /// that ended in a signal carries the same note as one a deploy cut.
  it('words a schedule row from the shell flag, not from its error text', () => {
    const kill = 'SIGKILL — no stderr at all: an external kill (an app restart or the OOM killer)';

    expect(scheduleReasonText({ error: kill, stoppedOutside: true })).toBe(OUTSIDE_STOP_LINE);
    // The shell said no (or has not classified it): the row's own words stand,
    // even though they contain the same signal note.
    expect(scheduleReasonText({ error: kill, stoppedOutside: false })).toBe(kill);
    expect(scheduleReasonText({ error: kill })).toBe(kill);

    // Deferred rows keep the reason the scheduler wrote ("no free tuner").
    expect(scheduleReasonText({ error: 'no free tuner — 1 of 1 in use: CBS 5' })).toBe(
      'no free tuner — 1 of 1 in use: CBS 5',
    );
    expect(scheduleReasonText({ error: null, stoppedOutside: false })).toBe('');
    expect(scheduleReasonText(null)).toBe('');
  });

  /// The engine's reason says what happened to the ROW; when the shell's rules
  /// recognise the failure their sentence is the answer, and the raw wording is
  /// only the fallback for a failure nothing recognises.
  it('prefers the shell cause over the engine reason, and the outside flag over both', () => {
    expect(
      scheduleReasonText({
        error: 'capture produced no data',
        cause: 'The app exited while this capture was running, so the recorder stopped with it.',
      }),
    ).toContain('The app exited while this capture was running');

    // The outside flag wins: it is a different fact from the cause.
    expect(
      scheduleReasonText({
        error: 'capture produced no data',
        cause: 'anything',
        stoppedOutside: true,
      }),
    ).toBe(OUTSIDE_STOP_LINE);

    // Nothing recognised: the engine's own words stand, never an empty string.
    expect(scheduleReasonText({ error: 'window passed while the engine was busy', cause: null })).toBe(
      'window passed while the engine was busy',
    );
    expect(scheduleReasonText({ error: 'no signal', cause: '   ' })).toBe('no signal');
  });
});
