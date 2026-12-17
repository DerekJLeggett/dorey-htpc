import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

// All Tauri modules are dynamically imported by the bridge; vitest intercepts
// every one of them below (same seam as iptv-recording-engine.spec.ts).
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  convertFileSrc: vi.fn(),
}));

import { NativeMediaService } from './native-media.service';

/**
 * Caption track plumbing for live OTA TV (tuner_caption_url). Pins the
 * contract: null outside the shell; cache-busting appended for the
 * WebKitGTK asset:// cache; passthrough when the recorder has no track
 * (ccextractor missing or station without captions).
 */
function useShell(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) {
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
  } else {
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
  }
}

describe('NativeMediaService tuner captions', () => {
  beforeEach(() => {
    invoke.mockReset();
    TestBed.configureTestingModule({ providers: [] });
  });

  afterEach(() => {
    useShell(false);
  });

  it('returns null outside the shell (no invoke)', async () => {
    useShell(false);
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionUrl('s1', 'cb=1')).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('appends the cache buster to the asset URL', async () => {
    useShell(true);
    invoke.mockResolvedValue('asset://localhost/%2Fhome%2Fcc.vtt');
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionUrl('s1', 'cb=123'))
      .resolves.toBe('asset://localhost/%2Fhome%2Fcc.vtt?cb=123');
    expect(invoke).toHaveBeenCalledWith('tuner_caption_url', { id: 's1' });
  });

  it('re-joins onto an existing query string', async () => {
    useShell(true);
    invoke.mockResolvedValue('asset://localhost/x.vtt?cb=1');
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionUrl('s1', 'cb=2'))
      .resolves.toBe('asset://localhost/x.vtt?cb=1&cb=2');
  });

  it('passes through null while no track exists yet', async () => {
    useShell(true);
    invoke.mockResolvedValue(null);
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionUrl('s1', 'cb=1')).resolves.toBeNull();
  });
});

describe('NativeMediaService translated live captions', () => {
  beforeEach(() => {
    invoke.mockReset();
    TestBed.configureTestingModule({ providers: [] });
  });

  afterEach(() => {
    useShell(false);
  });

  it('asks the shell for the translated track, with the same cache buster', async () => {
    useShell(true);
    invoke.mockResolvedValue('asset://localhost/%2Fhome%2Fcc-es.vtt');
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionTranslate('s1', 'es', 'cb=42'))
      .resolves.toBe('asset://localhost/%2Fhome%2Fcc-es.vtt?cb=42');
    expect(invoke).toHaveBeenCalledWith('tuner_caption_translate', { id: 's1', lang: 'es' });
  });

  it('passes through null while no caption track exists to translate', async () => {
    useShell(true);
    invoke.mockResolvedValue(null);
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionTranslate('s1', 'en', 'cb=1')).resolves.toBeNull();
  });

  it('records a translator failure for the player to explain', async () => {
    // A missing/offline local model is the translator's answer, not a dead
    // station: the call resolves null and lastInvokeError names the reason,
    // so the player keeps playing and shows one plain sentence.
    useShell(true);
    invoke.mockRejectedValue(
      new Error('caption translation needs the local model: connect ECONNREFUSED 127.0.0.1:11434'),
    );
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionTranslate('s1', 'en', 'cb=1')).resolves.toBeNull();
    expect(media.lastInvokeError()).toContain('ECONNREFUSED');
  });

  it('returns null outside the shell without invoking', async () => {
    useShell(false);
    const media = TestBed.inject(NativeMediaService);
    await expect(media.tunerCaptionTranslate('s1', 'en', 'cb=1')).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});
