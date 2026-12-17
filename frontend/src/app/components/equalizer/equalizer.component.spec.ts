import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed, type ComponentFixture } from '@angular/core/testing';

import { EqualizerComponent } from './equalizer.component';

/**
 * The visualizer wires a Web Audio MediaElementAudioSourceNode onto the
 * element it is given. That node TAKES OVER the element's output, and Web
 * Audio only receives samples for CORS-same-origin media — so wiring a
 * podcast enclosure (served from its own host, no CORS headers) silenced
 * playback while the transport kept advancing (bench meter: -77 dBFS on the
 * speakers vs 0.07-0.62 for a plain element loading the same mp3).
 *
 * These tests pin the guard: cross-origin media without a CORS request must
 * never be wired; CORS-readable media must be.
 */
describe('EqualizerComponent audio-graph guard', () => {
  const sourceNodes: HTMLMediaElement[] = [];
  let analyserConnections: unknown[] = [];

  class FakeAnalyser {
    fftSize = 256;
    frequencyBinCount = 128;
    getByteFrequencyData(): void { /* no samples in jsdom */ }
    connect(node: unknown): void { analyserConnections.push(node); }
    disconnect(): void { /* no-op */ }
  }

  class FakeAudioContext {
    destination = { name: 'destination' };
    state = 'suspended';
    createMediaElementSource(el: HTMLMediaElement) {
      sourceNodes.push(el);
      return { connect: (node: unknown) => analyserConnections.push(node) };
    }
    createAnalyser() { return new FakeAnalyser(); }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  }

  function makeElement(src: string): HTMLAudioElement {
    const el = document.createElement('audio');
    // jsdom never loads media, so currentSrc stays '' — the guard reads it
    // first (exactly what a real element reports after loading).
    Object.defineProperty(el, 'currentSrc', { value: src, configurable: true });
    return el;
  }

  function mount(el: HTMLAudioElement): ComponentFixture<EqualizerComponent> {
    const fixture = TestBed.createComponent(EqualizerComponent);
    fixture.componentRef.setInput('audioElement', el);
    fixture.detectChanges(); // ngAfterViewInit binds the 'playing' listener
    return fixture;
  }

  beforeEach(() => {
    sourceNodes.length = 0;
    analyserConnections = [];
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
    // jsdom has no 2D canvas; a stub keeps the paint loop (and its console
    // noise) out of the assertions.
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: () => undefined,
      fillRect: () => undefined,
      fillStyle: '',
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  it('does not wire cross-origin media that carries no CORS (podcast enclosures)', () => {
    const el = makeElement('https://audio-cdn.test/episode.mp3');
    mount(el);

    el.dispatchEvent(new Event('playing'));
    el.dispatchEvent(new Event('playing'));

    expect(sourceNodes).toEqual([]);
    expect(analyserConnections).toEqual([]);
  });

  it('wires same-origin media', () => {
    const el = makeElement(`${window.location.origin}/assets/episode.mp3`);
    mount(el);

    el.dispatchEvent(new Event('playing'));

    expect(sourceNodes).toEqual([el]);
    // source → analyser → destination: no disconnected graph that would
    // swallow the element's audio.
    expect(analyserConnections.length).toBe(2);
  });

  it('wires blob: media (MSE/timeshift and on-device cached episodes)', () => {
    const el = makeElement('blob:http://localhost/6f0d1c2e');
    mount(el);

    el.dispatchEvent(new Event('playing'));

    expect(sourceNodes).toEqual([el]);
  });

  it('wires cross-origin media loaded with an explicit CORS request', () => {
    const el = makeElement('https://audio-cdn.test/episode.mp3');
    el.crossOrigin = 'anonymous';
    mount(el);

    el.dispatchEvent(new Event('playing'));

    expect(sourceNodes).toEqual([el]);
  });

  it('paints frames only while the element is playing', () => {
    const el = makeElement(`${window.location.origin}/a.mp3`);
    const fixture = mount(el);
    // Private, but this is the loop itself: an id means a frame callback is
    // queued, i.e. the canvas is repainting a static picture forever.
    const loop = fixture.componentInstance as unknown as { animationId?: number };

    el.dispatchEvent(new Event('playing'));
    expect(loop.animationId).toBeDefined();

    el.dispatchEvent(new Event('pause'));
    expect(loop.animationId).toBeUndefined();

    el.dispatchEvent(new Event('playing'));
    expect(loop.animationId).toBeDefined();
    fixture.destroy();
  });

  it('wires only once, and keeps a source-less element unwired', () => {
    const el = makeElement('');
    mount(el);
    el.dispatchEvent(new Event('playing'));
    expect(sourceNodes).toEqual([]);

    const sameOrigin = makeElement(`${window.location.origin}/a.mp3`);
    const fixture = mount(sameOrigin);
    sameOrigin.dispatchEvent(new Event('playing'));
    sameOrigin.dispatchEvent(new Event('playing'));
    expect(sourceNodes).toEqual([sameOrigin]);
    fixture.destroy();
  });
});
