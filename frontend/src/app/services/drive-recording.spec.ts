import { describe, expect, it } from 'vitest';

import {
  DriveRecorder,
  MAX_RECORDING_MS,
  bestRecorderMime,
  recorderMimeTypes,
  recordingClock,
  recordingExtension,
  recordingFileName,
  withRecordingExtension,
} from './drive-recording';

describe('recording a drive', () => {
  it('names the file after the second the take started', () => {
    expect(recordingFileName(new Date(2026, 11, 7, 15, 30, 9))).toBe(
      'thedorey-drive-20261207-153009.webm',
    );
    expect(recordingFileName(new Date(2027, 0, 2, 4, 5, 6))).toBe(
      'thedorey-drive-20270102-040506.webm',
    );
  });

  it('counts the take in whole minutes and seconds', () => {
    expect(recordingClock(0)).toBe('0:00');
    expect(recordingClock(999)).toBe('0:00');
    expect(recordingClock(42_000)).toBe('0:42');
    expect(recordingClock(MAX_RECORDING_MS)).toBe('5:00');
    expect(recordingClock(Number.NaN)).toBe('0:00');
    expect(recordingClock(-5)).toBe('0:00');
  });

  it('asks for H.264 in an MP4 first, and keeps WebM right behind it', () => {
    const types = recorderMimeTypes();
    // Measured 2026-12-07: avc1 is h264 in mp4, 83 KB for a 2.2 s take, and the
    // only one of the three with a duration a player can seek.
    expect(types[0]).toBe('video/mp4;codecs=avc1.42E01E');
    expect(types).toContain('video/webm;codecs=vp9');
    // Plain `video/mp4` is the LAST resort: Chrome answers it with VP9 in an
    // MP4 box, an .mp4 that an editor refuses — the file MP4 was chosen to
    // avoid. It is still there for the browser that records no WebM at all.
    expect(types.indexOf('video/mp4')).toBe(types.length - 1);
    expect(recordingExtension('video/mp4;codecs=avc1')).toBe('.mp4');
    expect(recordingExtension('video/webm;codecs=vp9')).toBe('.webm');
    // No MediaRecorder in this environment: the page must not name a type.
    expect(bestRecorderMime()).toBe('');
  });

  it('names the saved file for the container it actually became', () => {
    const base = 'thedorey-drive-20261207-153009.webm';
    expect(withRecordingExtension(base, 'video/mp4;codecs=avc1.42001f')).toBe(
      'thedorey-drive-20261207-153009.mp4',
    );
    expect(withRecordingExtension(base, 'video/webm;codecs=vp9')).toBe(base);
    // A recorder that names no type is a WebM, which is what the browser
    // without MediaRecorder.isTypeSupported was handed.
    expect(withRecordingExtension(base, '')).toBe(base);
    // A name that never had an extension is left alone rather than mangled.
    expect(withRecordingExtension('clip', 'video/mp4')).toBe('clip');
  });

  it('refuses to start where the canvas cannot be captured', async () => {
    const recorder = new DriveRecorder();
    expect(recorder.recording).toBe(false);
    // Nothing was recording, so there is no file to name — and the page says
    // that rather than claiming a save.
    await expect(recorder.stop()).resolves.toBeNull();
    // jsdom has no MediaRecorder, which is exactly the "this browser cannot
    // record" case the page reports instead of claiming a press worked.
    expect(recorder.start({} as HTMLCanvasElement)).toBe(false);
    expect(recorder.recording).toBe(false);
  });
});

/** The browser's own chunk stream, faked: a take can end with no frames at all. */
class FakeStream {
  getTracks() {
    return [];
  }
}

class FakeMediaRecorder extends EventTarget {
  static last: FakeMediaRecorder | null = null;
  static isTypeSupported() {
    return true;
  }
  state: 'inactive' | 'recording' = 'inactive';
  readonly mimeType: string;
  constructor(_stream: unknown, options?: { mimeType?: string }) {
    super();
    this.mimeType = options?.mimeType ?? 'video/webm';
    FakeMediaRecorder.last = this;
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.dispatchEvent(new Event('stop'));
  }
  hand(size: number) {
    const event = new Event('dataavailable') as Event & { data: Blob };
    event.data = new Blob([new Uint8Array(size)]);
    this.dispatchEvent(event);
  }
}

/**
 * A take the browser encoded NOTHING for (a software-rendered WebGL canvas, a
 * headless SwiftShader one) hands over a zero-byte chunk and no file. The page
 * must say so instead of naming a file that was never written.
 */
describe('a take with no frames', () => {
  const globals = globalThis as { MediaRecorder?: unknown };
  const original = globals.MediaRecorder;
  const canvas = { captureStream: () => new FakeStream() } as unknown as HTMLCanvasElement;

  it('comes back as nothing saved', async () => {
    globals.MediaRecorder = FakeMediaRecorder;
    try {
      const recorder = new DriveRecorder();
      expect(recorder.start(canvas)).toBe(true);
      await expect(recorder.stop()).resolves.toBeNull();
    } finally {
      globals.MediaRecorder = original;
    }
  });

  it('a take with frames comes back as the file it named', async () => {
    globals.MediaRecorder = FakeMediaRecorder;
    const url = URL as unknown as {
      createObjectURL: () => string;
      revokeObjectURL: (value: string) => void;
    };
    const createObjectURL = url.createObjectURL;
    const revokeObjectURL = url.revokeObjectURL;
    url.createObjectURL = () => 'blob:take';
    url.revokeObjectURL = () => {};
    try {
      const recorder = new DriveRecorder();
      expect(recorder.start(canvas)).toBe(true);
      FakeMediaRecorder.last?.hand(2048);
      // The fake answers every type, so the FIRST choice wins — H.264 in an
      // MP4 — and that is the extension the page announces.
      await expect(recorder.stop()).resolves.toMatch(/^thedorey-drive-\d{8}-\d{6}\.mp4$/);
      expect(recorder.recording).toBe(false);
    } finally {
      globals.MediaRecorder = original;
      url.createObjectURL = createObjectURL;
      url.revokeObjectURL = revokeObjectURL;
    }
  });
});
