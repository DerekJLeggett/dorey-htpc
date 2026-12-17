import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { SongIdentifyService } from './song-identify.service';
import { NativeBridgeService } from './native-bridge.service';

/**
 * Caption-based song identification: whisper transcribes sung lyrics like
 * speech; a distinctive lyric line is the key into LRCLIB's free
 * search-by-lyrics endpoint. Pins the hygiene rules (negative cache,
 * miss cooldown, short-line filter) that keep the live poll from
 * hammering the public API.
 */
describe('SongIdentifyService', () => {
  let getJson: ReturnType<typeof vi.fn>;

  const make = (responses: ((url: string) => unknown)[]) => {
    let i = 0;
    getJson = vi.fn((url: string) => Promise.resolve(responses[Math.min(i++, responses.length - 1)](url)));
    TestBed.overrideProvider(NativeBridgeService, {
      useValue: { getJson, fetch: vi.fn() },
    });
    return TestBed.inject(SongIdentifyService);
  };

  beforeEach(() => {
    TestBed.configureTestingModule({});
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });
  // Restore the REAL clock: without this, the fake clock outlives this
  // spec in the worker when file isolation is off, and any later spec that
  // awaits a real timer (locale.service's 0 ms flush) hangs to its test
  // timeout — bench 2026-10: the full-suite one-off flake that nom-med
  // three different specs by scheduling luck.
  afterEach(() => {
    vi.useRealTimers();
  });

  it('matches a lyric line to track + artist (and ups nothing else)', async () => {
    const svc = make([() => [
      { trackName: 'Imagine', artistName: 'John Lennon', albumName: 'Imagine' },
    ]]);
    const hit = await svc.identifyFromLines([
      'imagine all the people living life in peace',
      'short',
    ]);
    expect(hit).toEqual({
      title: 'Imagine',
      artist: 'John Lennon',
      album: 'Imagine',
    });
  });

  it('rejects lines too short to be distinctive lyrics', async () => {
    const svc = make([() => []]);
    await svc.identifyFromLines(['yeah', 'okay that is fine']);
    // Only lines ≥ 22 chars reach the catalog.
    expect(getJson).not.toHaveBeenCalled();
  });

  it('negative-caches a miss and cools down between network probes', async () => {
    const svc = make([() => []]);
    const line = 'we never talk about that night at the diner anymore';
    expect(await svc.identifyFromLines([line])).toBeNull();
    expect(getJson).toHaveBeenCalledTimes(1);
    // Same line, seconds later: served from the miss cache, no request.
    expect(await svc.identifyFromLines([line])).toBeNull();
    expect(getJson).toHaveBeenCalledTimes(1);
  });

  it('paces probes: a second candidate line waits out the miss cooldown', async () => {
    const svc = make([() => []]);
    expect(await svc.identifyFromLines([
      'the first candidate goes straight to the catalog here',
      'the second candidate has to wait its turn out there',
    ])).toBeNull();
    expect(getJson).toHaveBeenCalledTimes(1);
    // Cooldown not elapsed yet → still one probe (streak has doubled it).
    vi.advanceTimersByTime(10_000);
    expect(await svc.identifyFromLines([
      'the second candidate has to wait its turn out there',
    ])).toBeNull();
    expect(getJson).toHaveBeenCalledTimes(1);
    // Cooldown elapsed (BASE x streak) → the next candidate gets its probe.
    vi.advanceTimersByTime(90_000);
    await svc.identifyFromLines(['the second candidate has to wait its turn out there']);
    expect(getJson).toHaveBeenCalledTimes(2);
  });

  it('answers from the hit cache without any request on a repeat', async () => {
    const svc = make([() => [{ trackName: 'Yes', artistName: 'No' }]]);
    const line = 'a perfectly distinctive lyric line sticks in the mind';
    await svc.identifyFromLines([line]);
    expect(getJson).toHaveBeenCalledTimes(1);
    const again = await svc.identifyFromLines([line]);
    expect(again?.title).toBe('Yes');
    expect(getJson).toHaveBeenCalledTimes(1);
  });

  it('never throws on a catalog outage', async () => {
    getJson = vi.fn(() => Promise.reject(new Error('offline')));
    TestBed.overrideProvider(NativeBridgeService, {
      useValue: { getJson, fetch: vi.fn() },
    });
    const svc = TestBed.inject(SongIdentifyService);
    expect(await svc.identifyFromLines([
      'some decent length lyric line for the outage test |ok',
    ])).toBeNull();
  });
});
