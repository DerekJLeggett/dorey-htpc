/**
 * Minimal declarations for mux.js (VideoJS) — we only use the mp4.Transmuxer
 * for MPEG-TS → fMP4 transmuxing in the IPTV recorder.
 */
declare module 'mux.js' {
  interface Mp4Transmuxer {
    push(data: Uint8Array): void;
    flush(): void;
    on(event: 'data', cb: (seg: { initSegment: Uint8Array; data: Uint8Array; duration?: number }) => void): void;
    on(event: string, cb: (...args: unknown[]) => void): void;
  }
  export const mp4: { Transmuxer: new () => Mp4Transmuxer };
  export const mp2t: unknown;
}
