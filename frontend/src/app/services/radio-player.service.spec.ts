import { describe, expect, it, vi } from 'vitest';

import { RadioPlayerService } from './radio-player.service';

/**
 * The single-player seam: only one source (internet stream or OTA tuner)
 * may hold the now-playing bar at a time. Claiming stops the previous
 * holder; release is source-scoped so a stale stop can't clear another
 * source's claim; update() can't patch across sources.
 */
describe('RadioPlayerService', () => {
  function snapshot(source: 'internet' | 'ota', stop = vi.fn()) {
    return {
      source,
      name: `${source} station`,
      subtitle: 'live',
      controls: { stop },
    };
  }

  it('holds the claiming source and exposes its snapshot', () => {
    const svc = new RadioPlayerService();
    const stop = vi.fn();
    svc.claim(snapshot('internet', stop));
    expect(svc.nowPlaying()?.source).toBe('internet');
    expect(svc.nowPlaying()?.name).toBe('internet station');
    expect(stop).not.toHaveBeenCalled();
  });

  it('claiming one source stops the other (one player page-wide)', () => {
    const svc = new RadioPlayerService();
    const stopInternet = vi.fn();
    const stopOta = vi.fn();
    svc.claim(snapshot('internet', stopInternet));
    svc.claim(snapshot('ota', stopOta));

    expect(stopInternet).toHaveBeenCalledTimes(1);
    expect(stopOta).not.toHaveBeenCalled();
    expect(svc.nowPlaying()?.source).toBe('ota');
  });

  it('re-claiming the same source does NOT stop it (station switches)', () => {
    const svc = new RadioPlayerService();
    const stop = vi.fn();
    svc.claim(snapshot('internet', stop));
    svc.claim({ ...snapshot('internet', stop), name: 'other station' });
    expect(stop).not.toHaveBeenCalled();
    expect(svc.nowPlaying()?.name).toBe('other station');
  });

  it('release is source-scoped: a stale release cannot clear the other source', () => {
    const svc = new RadioPlayerService();
    svc.claim(snapshot('internet'));
    svc.release('ota');
    expect(svc.nowPlaying()?.source).toBe('internet');
    svc.release('internet');
    expect(svc.nowPlaying()).toBeNull();
  });

  it('release is a no-op when nothing plays', () => {
    const svc = new RadioPlayerService();
    svc.release('internet');
    expect(svc.nowPlaying()).toBeNull();
  });

  it('update patches only the holder it names', () => {
    const svc = new RadioPlayerService();
    svc.claim(snapshot('ota'));
    svc.update('ota', { song: 'Song A', artist: 'Artist A' });
    expect(svc.nowPlaying()).toMatchObject({ song: 'Song A', artist: 'Artist A' });

    // A late OTA event after the internet source claimed the bar: dropped.
    svc.claim(snapshot('internet'));
    svc.update('ota', { song: 'STALE' });
    expect(svc.nowPlaying()?.song).toBeUndefined();

    svc.update('internet', { song: 'Real Title' });
    expect(svc.nowPlaying()?.song).toBe('Real Title');
  });

  it('stop() drives the current holder and is safe when idle', () => {
    const svc = new RadioPlayerService();
    svc.stop(); // idle: no throw
    const stop = vi.fn();
    svc.claim(snapshot('ota', stop));
    svc.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('otaAudioElement publishes the live element for the bar equalizer', () => {
    const svc = new RadioPlayerService();
    expect(svc.otaAudioElement()).toBeNull();
    const el = document.createElement('audio');
    svc.otaAudioElement.set(el);
    expect(svc.otaAudioElement()).toBe(el);
  });
});
