/**
 * Radio speech-to-text captions: WebVTT parsing shared by the OTA radio
 * page's live ST strip and the recordings library's transcript panel.
 * Both consume the whisper daemon's session/recording WebVTT files
 * (radio_stt.py, the radio sibling of scripts/captions.py's TV output),
 * fetched through asset-protocol URLs with per-request cache busters —
 * WebKitGTK freezes in-place-rewritten asset responses otherwise.
 */

export interface CaptionCue {
  /** WebVTT timestamp as written (MM:SS.mmm or HH:MM:SS.mmm). */
  start: string;
  end: string;
  text: string;
}

/** Seconds for a MM:SS.mmm / HH:MM:SS.mmm WebVTT timestamp. */
export function vttSeconds(ts: string): number {
  const parts = ts.trim().split(':').map((p) => parseFloat(p));
  if (parts.some((p) => !Number.isFinite(p))) {
    return NaN;
  }
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/**
 * Parse cue bodies out of a WebVTT file. Pinned to the exact shape the
 * whisper daemon writes (WEBVTT header, `start --> end`, text, blank);
 * NOTE/STYLE blocks and coordinate payloads on the --> line are ignored,
 * so honest failures return an empty list (UI shows no strip) instead of
 * garbage text.
 */
export function parseVttCues(vtt: string): CaptionCue[] {
  const cues: CaptionCue[] = [];
  const lines = vtt.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line.includes('-->')) {
      const [startRaw, endRaw] = line.split('-->').map((t) => t.trim());
      const end = (endRaw ?? '').split(/\s+/)[0] ?? '';
      if (startRaw && end && Number.isFinite(vttSeconds(startRaw))) {
        const text: string[] = [];
        i++;
        while (i < lines.length && lines[i].trim() !== '') {
          if (!lines[i].trim().startsWith('NOTE')) {
            text.push(lines[i].trimEnd());
          }
          i++;
        }
        if (text.join('').trim() !== '') {
          cues.push({ start: startRaw.trim(), end, text: text.join('\n') });
        }
        continue;
      }
    }
    i++;
  }
  return cues;
}

/**
 * The rolling strip window: the last `count` cues (radio is live-listened;
 * the strip shows what's being said now, not a page of history).
 */
export function lastCues(cues: CaptionCue[], count: number): CaptionCue[] {
  // slice(-0) === slice(0) returns the WHOLE array — never take that path.
  if (count <= 0 || cues.length === 0) {
    return [];
  }
  return cues.slice(-count);
}

/** Flat transcript text (cues with timestamps) for the recordings panel. */
export function cuesToTranscript(cues: CaptionCue[]): string {
  return cues.map((c) => `[${c.start}] ${c.text}`).join('\n');
}
