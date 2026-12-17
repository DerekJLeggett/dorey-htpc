/**
 * The street, recorded to a file on this machine.
 *
 * A record press captures the map's own canvas — the same WebGL surface the
 * extrusion layers and the car are drawn on — and saves the result as a video
 * file the browser downloads. Nothing is uploaded and no server is involved:
 * a recording is a local artefact, exactly as the drive is a local drive.
 *
 * WHY MediaRecorder AND NOT ffmpeg.wasm: ffmpeg cannot CAPTURE. It encodes a
 * file it is handed, so a recording built on it would still need
 * `canvas.captureStream()` — and then a wasm transcode of a 300 s 1080p clip in
 * a worker, for a codec the browser already has in hardware. The page's own
 * encoder writes the clip as it plays, costs no download and keeps it in memory
 * only while it is being made. For an MP4 out of a WebM, ffmpeg.wasm's 30 MB
 * would have to re-encode the lot (its build has no H.264 encoder to remux to),
 * where the browser will record H.264 directly: this is the converter nobody
 * needs once the recorder asks for the right container.
 *
 * The cap is one match (`MAX_RECORDING_MS`): a five-minute clip is already tens
 * of megabytes in memory, and a tab that records for an hour is a tab that
 * crashes at the end of it and loses the whole thing.
 */
export const RECORD_FPS = 30;
export const MAX_RECORDING_MS = 300_000;

/**
 * The container and codec the tab will probably choose, best first.
 *
 * H.264 in MP4 leads because it is the file that opens anywhere — QuickTime, an
 * editor, a phone's gallery — and because it is the smallest and the only one
 * that carries its own duration. Measured 2026-12-07 in Chromium 153, one 2.2 s
 * 640x360 take of the same canvas, read back with ffprobe:
 *
 * | asked for | got | size | duration |
 * | --- | --- | --- | --- |
 * | `video/mp4;codecs=avc1.42E01E` | h264 in mp4 | 83 KB | 2.209 s |
 * | `video/webm;codecs=vp9` | vp9 in webm | 206 KB | none reported |
 * | `video/mp4` | **vp9 in mp4** | 217 KB | 2.215 s |
 *
 * That last row is why bare `video/mp4` is LAST: Chrome reads it as "an MP4, any
 * codec you like" and writes VP9 into one, which is the very file an editor and
 * a phone refuse. It stays on the list because the browser that answers none of
 * the WebM types (Safari) is also the one that answers plain `video/mp4` with
 * H.264 — a last resort, not a preference.
 */
export function recorderMimeTypes(): string[] {
  return [
    'video/mp4;codecs=avc1.42E01E',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
  ];
}

/** The first type this browser will actually record, or '' for its default. */
export function bestRecorderMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  return recorderMimeTypes().find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
}

/** A filename a person can find again: the day and the second it started. */
export function recordingFileName(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp =
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `thedorey-drive-${stamp}.webm`;
}

/** The elapsed clip as a clock: 0:42, 4:59. */
export function recordingClock(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** The extension that belongs to a recorder's mime type. */
export function recordingExtension(mimeType: string): string {
  return mimeType.toLowerCase().includes('mp4') ? '.mp4' : '.webm';
}

/**
 * The take named for the container it actually became.
 *
 * The name is built before the recorder is asked what it chose, and the answer
 * is not always the type that was asked for (see `recorderMimeTypes`), so the
 * extension is taken from what the recorder reports rather than from the wish.
 * A page that said "saved as …webm" over an `.mp4` on disk would be wrong
 * exactly when the format is the interesting part.
 */
export function withRecordingExtension(name: string, mimeType: string): string {
  return name.replace(/\.[a-z0-9]+$/i, recordingExtension(mimeType));
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

/** Hand the browser a download of `blob`, named `name`. */
function saveBlob(blob: Blob, name: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Long enough for the download to have started; a revoked early URL saves
  // the tab a few megabytes of nothing.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * One recording at a time, from a canvas to a file.
 *
 * The class owns no timer: the page ticks `elapsedMs()` and decides when the
 * cap is reached, so the same recorder works in a page, in a test and in a
 * worker-driven clock. `stop()` is synchronous and the save happens on the
 * recorder's own `stop` event, which is where the last chunk arrives.
 */
export class DriveRecorder {
  private media: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private startedAtMs = 0;
  private name = '';
  /** How `stop()` hears whether a file was written (see `finish`). */
  private resolveStop: ((name: string | null) => void) | null = null;
  /** The container the recorder says it is writing, for the file's name. */
  private mimeType = '';

  get recording(): boolean {
    return this.media !== null;
  }

  /** How much footage has been taken, or 0 when nothing is being recorded. */
  elapsedMs(now = Date.now()): number {
    return this.media ? Math.max(0, now - this.startedAtMs) : 0;
  }

  /**
   * Start recording `canvas`. False means this browser cannot do it — the
   * caller says so rather than pretending a press did something.
   */
  start(canvas: HTMLCanvasElement, now = Date.now()): boolean {
    if (this.media) {
      return false;
    }
    if (typeof MediaRecorder === 'undefined' || typeof canvas?.captureStream !== 'function') {
      return false;
    }
    let stream: MediaStream;
    try {
      stream = canvas.captureStream(RECORD_FPS);
    } catch {
      return false;
    }
    const mimeType = bestRecorderMime();
    let media: MediaRecorder;
    try {
      media = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch {
      stopTracks(stream);
      return false;
    }
    this.chunks = [];
    this.stream = stream;
    this.media = media;
    this.startedAtMs = now;
    this.name = recordingFileName(new Date(now));
    // What the recorder ACTUALLY chose: asking for one codec can be answered
    // with another, and the file has to be named for the one on disk.
    this.mimeType = media.mimeType || mimeType;
    media.addEventListener('dataavailable', (event) => {
      if (event.data && event.data.size) {
        this.chunks.push(event.data);
      }
    });
    media.addEventListener('stop', () => this.finish());
    try {
      // A chunk a second: a crash loses a second of a match, not the match.
      media.start(1_000);
    } catch {
      this.finish();
      return false;
    }
    return true;
  }

  /**
   * Stop and save.
   *
   * Resolves with the file's name, or null when NOTHING was captured — the
   * browser can hand over a zero-byte chunk when it will not encode the canvas
   * (a software-rendered WebGL surface does exactly that), and a page that
   * announced a save anyway would be lying about the one thing the press was
   * for. The save happens on the recorder's own `stop` event, which is where
   * the last chunk arrives, so the answer waits for it.
   */
  stop(): Promise<string | null> {
    const media = this.media;
    if (!media) {
      return Promise.resolve(null);
    }
    const answer = new Promise<string | null>((resolve) => {
      this.resolveStop = resolve;
    });
    if (media.state !== 'inactive') {
      // The recorder's own `stop` event writes the file, once the last chunk
      // has been handed over.
      media.stop();
    } else {
      this.finish();
    }
    return answer;
  }

  private finish(): void {
    const media = this.media;
    const chunks = this.chunks;
    const stream = this.stream;
    const mimeType = this.mimeType;
    const name = withRecordingExtension(
      this.name || recordingFileName(new Date()),
      mimeType,
    );
    const resolve = this.resolveStop;
    this.media = null;
    this.chunks = [];
    this.stream = null;
    this.name = '';
    this.mimeType = '';
    this.resolveStop = null;
    if (stream) {
      stopTracks(stream);
    }
    if (!chunks.length) {
      // No frames, no file. `stop()` says so rather than naming a file that
      // was never written.
      resolve?.(null);
      return;
    }
    const type = media?.mimeType || mimeType || 'video/webm';
    saveBlob(new Blob(chunks, { type }), name);
    resolve?.(name);
  }
}
