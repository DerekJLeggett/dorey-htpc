import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { WebcodecsHlsRecordingService } from './webcodecs-hls-recording.service';
import { NativeBridgeService } from './native-bridge.service';

function answer(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  } as unknown as Response;
}

/**
 * A live recording outlives weak Wi-Fi, CDN errors and token refreshes. A
 * failed playlist fetch used to throw out of record() and discard every
 * segment already muxed. These tests pin that a hiccup pauses the recording
 * and the segment loop resumes when the playlist answers again.
 */
describe('live HLS playlist fetch', () => {
  let svc: WebcodecsHlsRecordingService;
  let bridge: NativeBridgeService;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [] });
    svc = TestBed.inject(WebcodecsHlsRecordingService);
    bridge = TestBed.inject(NativeBridgeService);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a failed or non-OK playlist fetch instead of ending the recording', async () => {
    const calls: string[] = [];
    let n = 0;
    vi.spyOn(bridge, 'fetch').mockImplementation(async (url: string) => {
      calls.push(url);
      n++;
      if (n === 1) {
        throw new Error('network down');
      }
      if (n === 2) {
        return answer(503, '<html>Service Unavailable</html>');
      }
      return answer(200, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg1.ts\n');
    });
    const seen: string[] = [];
    const controller = new AbortController();
    const done = (svc as unknown as {
      forEachSegment: (
        signal: AbortSignal,
        url: string,
        onSegment: (url: string, kind: 'mp4' | 'ts', key: null) => Promise<boolean>,
      ) => Promise<void>;
    }).forEachSegment(
      controller.signal,
      'https://cdn.example/live.m3u8',
      async (url: string) => {
        seen.push(url);
        return false;
      },
    );

    // First failure waits 1 s, the second 2 s (linear backoff).
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    await done;

    // Resolve retries the network error and the 503; the media-playlist loop
    // then fetches the same URL once and delivers its segment.
    expect(calls).toEqual([
      'https://cdn.example/live.m3u8',
      'https://cdn.example/live.m3u8',
      'https://cdn.example/live.m3u8',
      'https://cdn.example/live.m3u8',
    ]);
    expect(seen).toEqual(['https://cdn.example/seg1.ts']);
  });

  it('resolves a master playlist after an HTTP error', async () => {
    let masterCalls = 0;
    vi.spyOn(bridge, 'fetch').mockImplementation(async (url: string) => {
      if (url === 'https://cdn.example/master.m3u8') {
        masterCalls++;
        if (masterCalls === 1) {
          return answer(502, 'Bad Gateway');
        }
        return answer(
          200,
          [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=800000',
            'low/index.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=2400000',
            'high/index.m3u8',
          ].join('\n'),
        );
      }
      if (url === 'https://cdn.example/high/index.m3u8') {
        return answer(200, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n');
      }
      throw new Error(`unexpected url ${url}`);
    });
    const seen: string[] = [];
    const controller = new AbortController();
    const done = (svc as unknown as {
      forEachSegment: (
        signal: AbortSignal,
        url: string,
        onSegment: (url: string, kind: 'mp4' | 'ts', key: null) => Promise<boolean>,
      ) => Promise<void>;
    }).forEachSegment(
      controller.signal,
      'https://cdn.example/master.m3u8',
      async (url: string) => {
        seen.push(url);
        return false;
      },
    );

    await vi.advanceTimersByTimeAsync(1000);
    await done;

    expect(masterCalls).toBe(2);
    expect(seen).toEqual(['https://cdn.example/high/seg.ts']);
  });

  it('stops retrying when the user presses Stop', async () => {
    const fetchSpy = vi.spyOn(bridge, 'fetch').mockRejectedValue(new Error('offline'));
    const controller = new AbortController();
    const done = (svc as unknown as {
      forEachSegment: (
        signal: AbortSignal,
        url: string,
        onSegment: (url: string, kind: 'mp4' | 'ts', key: null) => Promise<boolean>,
      ) => Promise<void>;
    }).forEachSegment(
      controller.signal,
      'https://cdn.example/live.m3u8',
      async () => true,
    );

    await vi.advanceTimersByTimeAsync(10);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
