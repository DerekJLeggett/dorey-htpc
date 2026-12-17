/**
 * The About page's spoken-word rate.
 *
 * `tts::rate_wpm` speaks at a machine-wide pace (About's choice, else
 * `THEDOREY_TTS_RATE`, else 160 words a minute), and this is the picking half:
 * a short list a remote can step through, plus whatever odd value the shell
 * already holds. Pure, because the wording of "which pace is in force" is the
 * part that can be wrong.
 */
const PRESETS: ReadonlyArray<{ wpm: number; label: string }> = [
  { wpm: 130, label: 'Slow · 130 words a minute' },
  { wpm: 160, label: 'Normal · 160' },
  { wpm: 190, label: 'Brisk · 190' },
  { wpm: 220, label: 'Fast · 220' },
];

export interface TtsRateOption {
  value: string;
  label: string;
}

/**
 * The options to offer.
 *
 * A stored rate that is not one of the presets keeps a row of its own: a
 * `<select>` whose value matches no option renders blank, and blank would read
 * as "no rate chosen" while the shell really speaks at 175.
 */
export function rateOptions(stored: number | null): TtsRateOption[] {
  const options = PRESETS.map((preset) => ({ value: String(preset.wpm), label: preset.label }));
  if (stored !== null && !PRESETS.some((preset) => preset.wpm === stored)) {
    options.push({ value: String(stored), label: `${stored} words a minute` });
  }
  return options;
}

/** What the select shows: the stored rate, or `''` for this machine's own. */
export function rateChoice(stored: number | null): string {
  return stored === null ? '' : String(stored);
}

/** One sentence under the control, naming the pace actually in force. */
export function rateHint(stored: number | null, wpm: number | null): string {
  if (wpm === null) {
    return 'How fast the assistant and the narrated briefings are read.';
  }
  return stored === null
    ? `Reading aloud at about ${wpm} words a minute — this machine's own pace.`
    : `Reading aloud at about ${wpm} words a minute.`;
}

/** A select's value as a rate: blank is "system default", junk is ignored. */
export function parseRate(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const rate = Number(trimmed);
  return Number.isFinite(rate) && rate > 0 ? Math.round(rate) : null;
}
