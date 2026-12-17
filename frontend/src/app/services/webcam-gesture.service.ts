import { Injectable, signal } from '@angular/core';

import {
  SwipeTracker,
  cameraUnavailableReason,
  motionCentroid,
  type SwipeAction,
} from './gesture-nav.util';
import { dispatchRemoteAction } from './remote-key.service';

/** Opt-in: nothing opens the camera until somebody asks for it. */
const PREF_KEY = 'thedorey.gestures';
/** ~12 fps. A swipe lasts ~400 ms, so this catches it in four or five frames,
 *  while 3,072 pixels a frame stays invisible beside a 1080p page. */
const FRAME_MS = 80;
const FRAME_W = 64;
const FRAME_H = 48;

function readEnabled(): boolean {
  try {
    return localStorage.getItem(PREF_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Webcam gesture navigation: a swipe across the frame is a D-pad press.
 *
 * Why it exists: the pose demo already proves this box can see a person, and a
 * TV kiosk's remote is the one input that hardware keeps refusing (media-box's
 * tuner ships an IR receiver the kernel refuses to feed). A camera is a second
 * source of the SAME key events — swipes leave through `dispatchRemoteAction`,
 * so spatial navigation, a player that claimed a key, and Back walking out of
 * a layer all behave exactly as they do for a remote press. There is no second
 * navigation implementation to drift.
 *
 * It is deliberately coarse. Frame differencing gives the centre of what MOVED
 * (the hand) and a swipe is that centre travelling a third of the frame in one
 * dominant direction; the arithmetic and its thresholds live in
 * `gesture-nav.util.ts` where they are unit-tested without a camera. There is
 * no "tap"/OK gesture: without a hand model a hand stopping looks exactly like
 * a hand resting, and a wrong OK press is worse than no press.
 */
@Injectable({ providedIn: 'root' })
export class WebcamGestureService {
  readonly enabled = signal(readEnabled());
  /** One readable sentence for the UI: why it is off, or what it is doing. */
  readonly status = signal(readEnabled() ? 'starting' : 'off');
  readonly lastAction = signal<SwipeAction | null>(null);
  /** Frames seen / frames with motion / actions dispatched, for the panel. */
  readonly counters = signal({ frames: 0, motion: 0, actions: 0 });

  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private previous: Uint8Array | null = null;
  private centre: { x: number; y: number } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly tracker = new SwipeTracker();

  constructor() {
    // The pref is a PROMISE that swipes are running, not a memory of a press:
    // after a reload (or a kiosk restart) `enabled` would otherwise read true
    // while no camera was open, and the first press would turn OFF a stream
    // that had never started. A refusal here is not allowed to forget the
    // choice — a camera busy for a second must not cost the setting — so the
    // auto-start leaves the pref alone and the next load tries again.
    if (this.enabled()) {
      void this.enable(false);
    }
  }

  /** Turn it on, asking for the camera. Resolves to whether it is running. */
  async enable(remember = true): Promise<boolean> {
    if (this.stream) {
      return true;
    }
    const reason = cameraUnavailableReason(
      !!navigator?.mediaDevices?.getUserMedia,
      typeof window === 'undefined' || window.isSecureContext !== false,
      typeof location === 'undefined' ? '' : location.hostname,
    );
    if (reason) {
      this.status.set(reason);
      this.setEnabled(false, remember);
      return false;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 320, height: 240, frameRate: 15 },
      });
    } catch (error) {
      // A refused camera is the common case on a kiosk with no camera at all,
      // and it must read as "not available", never as a broken app.
      this.status.set('camera unavailable — allow it, or plug one in');
      this.setEnabled(false, remember);
      console.warn('gesture navigation: camera refused', error);
      return false;
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = this.stream;
    try {
      await video.play();
    } catch {
      // Autoplay can be refused on a page that was never touched; the frames
      // still arrive once it is, so keep going rather than tearing down.
    }
    this.video = video;
    const canvas = document.createElement('canvas');
    canvas.width = FRAME_W;
    canvas.height = FRAME_H;
    this.ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!this.ctx) {
      this.status.set('this build cannot read camera frames');
      this.stopStream();
      this.setEnabled(false, remember);
      return false;
    }
    this.previous = null;
    this.centre = null;
    this.tracker.reset();
    this.status.set('listening for swipes');
    this.setEnabled(true);
    this.timer = setInterval(() => this.sample(), FRAME_MS);
    return true;
  }

  /** Stop the camera and forget the buffered swipe. */
  disable(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopStream();
    this.tracker.reset();
    this.previous = null;
    this.centre = null;
    this.status.set('off');
    this.setEnabled(false);
  }

  /** What the pose demo's button calls. Resolves to the new state. */
  async toggle(): Promise<boolean> {
    if (this.enabled()) {
      this.disable();
      return false;
    }
    return this.enable();
  }

  /**
   * `remember` is false for the auto-start at load: the pref is what ASKED for
   * swipes, so a camera that could not open this second must not erase the
   * choice. A press is somebody's decision and writes through.
   */
  private setEnabled(on: boolean, remember = true): void {
    this.enabled.set(on);
    if (!remember) {
      return;
    }
    try {
      if (on) {
        localStorage.setItem(PREF_KEY, '1');
      } else {
        localStorage.removeItem(PREF_KEY);
      }
    } catch {
      // A private-mode browser cannot remember the choice; it still works for
      // this page's lifetime, which is all the toggle promised.
    }
  }

  private stopStream(): void {
    for (const track of this.stream?.getTracks() ?? []) {
      track.stop();
    }
    this.stream = null;
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    this.ctx = null;
  }

  private sample(): void {
    const { ctx, video } = this;
    if (!ctx || !video || video.readyState < 2 || document.hidden) {
      return;
    }
    ctx.drawImage(video, 0, 0, FRAME_W, FRAME_H);
    const data = ctx.getImageData(0, 0, FRAME_W, FRAME_H).data;
    const gray = new Uint8Array(FRAME_W * FRAME_H);
    for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
      // Rec. 601 luma: green dominates what a person's motion looks like.
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    const frames = this.counters().frames + 1;
    if (!this.previous) {
      this.previous = gray;
      this.counters.update((c) => ({ ...c, frames }));
      return;
    }
    const motion = motionCentroid(this.previous, gray, FRAME_W, FRAME_H);
    this.previous = gray;
    if (motion.magnitude === 0) {
      // A still room: drop the anchor so the next motion starts from where the
      // hand actually is, instead of measuring against where it used to be.
      this.centre = null;
      this.counters.update((c) => ({ ...c, frames }));
      return;
    }
    const moved = this.counters().motion + 1;
    let actions = this.counters().actions;
    const from = this.centre;
    this.centre = { x: motion.x, y: motion.y };
    if (from) {
      const action = this.tracker.push({
        dx: motion.x - from.x,
        dy: motion.y - from.y,
        magnitude: motion.magnitude,
        atMs: performance.now(),
      });
      if (action) {
        dispatchRemoteAction(action);
        this.lastAction.set(action);
        actions += 1;
        this.status.set(`swiped ${action}`);
      }
    }
    this.counters.set({ frames, motion: moved, actions });
  }
}
