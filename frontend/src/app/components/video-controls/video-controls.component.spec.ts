import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimpleChange } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { VideoControlsComponent } from './video-controls.component';

/**
 * The overlay is one component for live TV and recordings, and its contract is
 * a set of gestures: click = pause/play, Left/Right pressed 1–3 times =
 * 2×/6×/16× scan (TiVo-style), play returns to normal speed. These tests
 * drive it with a stub video element, so they pin the gestures rather than the
 * DOM.
 */
interface VideoStub {
  paused: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  seekable: { length: number; start: (i: number) => number; end: (i: number) => number };
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  addEventListener: (type: string, fn: EventListener) => void;
  removeEventListener: (type: string, fn: EventListener) => void;
}

function makeVideo(): { video: VideoStub; asElement: HTMLVideoElement; emit: (type: string, e: Event) => void } {
  const listeners = new Map<string, Set<EventListener>>();
  const video: VideoStub = {
    paused: false,
    currentTime: 100,
    duration: 600,
    playbackRate: 1,
    seekable: { length: 1, start: () => 0, end: () => 600 },
    play: vi.fn(async () => {
      video.paused = false;
    }),
    pause: vi.fn(() => {
      video.paused = true;
    }),
    focus: vi.fn(),
    addEventListener: (type, fn) => {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
  };
  return {
    video,
    asElement: video as unknown as HTMLVideoElement,
    emit: (type, e) => listeners.get(type)?.forEach((fn) => fn(e)),
  };
}

function press(component: VideoControlsComponent, key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  // The element-level listener added in `attach`.
  component['onKeyDown'](event);
  return event;
}

describe('VideoControlsComponent', () => {
  let component: VideoControlsComponent;
  let stub: ReturnType<typeof makeVideo>;

  beforeEach(() => {
    vi.useFakeTimers();
    component = new VideoControlsComponent({
      nativeElement: document.createElement('div'),
    } as never);
    stub = makeVideo();
    component.video = stub.asElement;
    component.ngOnChanges({ video: new SimpleChange(null, stub.asElement, true) });
  });

  afterEach(() => {
    component.ngOnDestroy();
    vi.useRealTimers();
  });

  it('toggles play/pause on a click on the picture', () => {
    stub.emit('click', new MouseEvent('click'));
    expect(stub.video.pause).toHaveBeenCalledTimes(1);
    expect(component.paused()).toBe(true);

    stub.emit('click', new MouseEvent('click'));
    expect(stub.video.play).toHaveBeenCalledTimes(1);
  });

  it('Right once/twice/thrice fast-forwards at 2×/6×/16×, never faster', () => {
    press(component, 'ArrowRight');
    expect(component.shuttleDir()).toBe(1);
    expect(stub.video.playbackRate).toBe(2);
    press(component, 'ArrowRight');
    expect(stub.video.playbackRate).toBe(6);
    press(component, 'ArrowRight');
    expect(stub.video.playbackRate).toBe(16);
    press(component, 'ArrowRight');
    expect(stub.video.playbackRate).toBe(16);
    expect(stub.video.currentTime).toBe(100); // a scan is not a skip
  });

  it('the opposite arrow steps the speed back down to normal play', () => {
    press(component, 'ArrowRight');
    press(component, 'ArrowRight');
    press(component, 'ArrowLeft');
    expect(component.shuttleDir()).toBe(1);
    expect(stub.video.playbackRate).toBe(2);
    press(component, 'ArrowLeft');
    expect(component.shuttleDir()).toBe(0);
    expect(stub.video.playbackRate).toBe(1);
  });

  it('a click during a scan returns to normal play instead of pausing', () => {
    press(component, 'ArrowRight');
    stub.emit('click', new MouseEvent('click'));
    expect(component.shuttleDir()).toBe(0);
    expect(stub.video.playbackRate).toBe(1);
    expect(stub.video.pause).not.toHaveBeenCalled();
  });

  it('Left rewinds in steps until play is pressed', () => {
    press(component, 'ArrowLeft');
    expect(component.shuttleDir()).toBe(-1);
    expect(stub.video.pause).toHaveBeenCalled();

    const start = stub.video.currentTime;
    vi.advanceTimersByTime(1000);
    expect(stub.video.currentTime).toBeLessThan(start);

    press(component, 'Enter');
    expect(component.shuttleDir()).toBe(0);
    expect(stub.video.play).toHaveBeenCalled();
  });

  it('a rewind that reaches the start resumes normal play', () => {
    stub.video.currentTime = 1;
    press(component, 'ArrowLeft');
    vi.advanceTimersByTime(500);
    expect(component.shuttleDir()).toBe(0);
    expect(stub.video.currentTime).toBeCloseTo(0, 5);
    expect(stub.video.play).toHaveBeenCalled();
  });

  it('leaves the player on a remote Back press, even with no host key handler', () => {
    const spy = vi.fn();
    component.close.subscribe(spy);
    press(component, 'Escape');
    expect(spy).toHaveBeenCalledTimes(1);

    press(component, 'MediaStop');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('leaves Back to a host that handled it first (fullscreen, then player)', () => {
    const spy = vi.fn();
    component.close.subscribe(spy);
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    // The host's own video handler ran first and claimed the key.
    event.preventDefault();
    component['onKeyDown'](event);
    expect(spy).not.toHaveBeenCalled();
  });

  it('emits close from the back control', () => {
    const spy = vi.fn();
    component.close.subscribe(spy);
    component.closePlayer();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('claims Left/Right wherever focus is, ahead of the shell’s arrow navigation', () => {
    // The report behind this test: ff/rew did nothing in the player. The shell's
    // D-pad handler (app.ts) listens on `document` in the BUBBLE phase, moves
    // focus on an arrow and preventDefaults it, so a window-level listener in
    // the overlay never ran unless the video itself had focus — and a player
    // opens while its tile still does.
    const elsewhere = document.createElement('button');
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    const shellSaw: boolean[] = [];
    const shellHandler = (e: KeyboardEvent) => shellSaw.push(e.defaultPrevented);
    document.addEventListener('keydown', shellHandler);

    const event = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    elsewhere.dispatchEvent(event);

    document.removeEventListener('keydown', shellHandler);
    elsewhere.remove();
    // A scan started, and the shell's own handler saw the key already claimed.
    expect(component.shuttleDir()).toBe(1);
    expect(stub.video.playbackRate).toBe(2);
    expect(event.defaultPrevented).toBe(true);
    expect(shellSaw).toEqual([true]);
  });

  it('drives an audio player through a click surface, leaving its controls alone', () => {
    const surface = document.createElement('div');
    const button = document.createElement('button');
    surface.appendChild(button);
    document.body.appendChild(surface);

    component.headless = true;
    component.clickTarget = surface;
    component.ngOnChanges({ clickTarget: new SimpleChange(null, surface, true) });

    // A control inside the surface keeps its own click.
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(stub.video.pause).not.toHaveBeenCalled();

    // Clicking the surface itself is click-to-pause, exactly like a picture.
    surface.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(stub.video.pause).toHaveBeenCalledTimes(1);

    surface.remove();
  });

  it('leaves typing alone: a key in a text field is not a player command', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true });
    Object.defineProperty(event, 'target', { value: input });
    component['onKeyDown'](event);
    expect(stub.video.currentTime).toBe(100);
    input.remove();
  });
});

/** The template half: a rendered overlay must carry a usable way out. */
describe('VideoControlsComponent — rendered', () => {
  it('renders a back control that leaves the player, idle or not', () => {
    const video = document.createElement('video');
    document.body.appendChild(video);

    TestBed.configureTestingModule({ imports: [VideoControlsComponent] });
    const fixture = TestBed.createComponent(VideoControlsComponent);
    fixture.componentRef.setInput('video', video);
    fixture.detectChanges();

    const back = fixture.nativeElement.querySelector('.vc-back') as HTMLButtonElement | null;
    expect(back).not.toBeNull();
    expect(back?.getAttribute('aria-label')).toBe('Exit the player');
    expect(back?.textContent).toContain('Back');
    // In the transport row, never floating over the picture (live TV's PSIP
    // card lives in the top-left corner).
    expect(back?.closest('.vc-row')).not.toBeNull();

    let closed = 0;
    fixture.componentInstance.close.subscribe(() => closed++);
    back?.click();
    expect(closed).toBe(1);

    // Idle chrome fades the transports but keeps the way out on screen.
    fixture.componentInstance.chrome.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.vc')?.classList).toContain('vc-idle');
    expect(fixture.nativeElement.querySelector('.vc-back')).not.toBeNull();

    fixture.destroy();
    video.remove();
  });

  it('hides the back control only when the host asks for no close', () => {
    const video = document.createElement('video');
    document.body.appendChild(video);

    TestBed.configureTestingModule({ imports: [VideoControlsComponent] });
    const fixture = TestBed.createComponent(VideoControlsComponent);
    fixture.componentRef.setInput('video', video);
    fixture.componentRef.setInput('showClose', false);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.vc-back')).toBeNull();

    fixture.destroy();
    video.remove();
  });
});
