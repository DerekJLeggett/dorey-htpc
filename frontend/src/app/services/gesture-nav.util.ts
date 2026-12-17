/**
 * Swipe detection for webcam gesture navigation, as arithmetic only.
 *
 * The camera half (frame differencing) is noisy by nature: a light changing, a
 * child walking past, somebody leaning back. So the decision does not live in
 * the pixel loop — it lives here, where it can be pinned without a camera:
 * a swipe is a DOMINANT horizontal or vertical displacement accumulated over a
 * short window, on top of a real amount of motion, followed by a quiet period.
 *
 * The output is a `RemoteAction` name from the phone remote's vocabulary, so a
 * gesture is dispatched through exactly the key pipeline a remote press uses
 * (spatial nav, a player that claimed the key, Back walking out of a layer).
 */

import type { RemoteAction } from './remote-key.service';

/** Directions a swipe can mean. `enter` is deliberately absent: without a hand
 *  model a "tap" is indistinguishable from a hand stopping, and guessing would
 *  press OK on whatever happens to be focused. */
export type SwipeAction = Extract<RemoteAction, 'up' | 'down' | 'left' | 'right'>;

/** One frame's worth of motion, in normalised frame units (0..1). */
export interface MotionSample {
  /** Horizontal displacement of the motion's centre since the last sample. */
  dx: number;
  /** Vertical displacement, positive downwards, like screen coordinates. */
  dy: number;
  /** How much of the frame changed (0..1) — a still room is ~0. */
  magnitude: number;
  atMs: number;
}

export interface SwipeOptions {
  /** How long a swipe may take. Longer is a lean, not a gesture. */
  windowMs: number;
  /** Total displacement (in frame widths) a swipe must reach. */
  minTravel: number;
  /** How much one axis must beat the other by to decide the direction. */
  dominance: number;
  /** Peak motion a sample must show before the window counts at all. */
  minMagnitude: number;
  /** Ignore gestures this soon after the last one (a hand leaving the frame
   *  moves exactly like the gesture that called it). */
  cooldownMs: number;
}

export const SWIPE_DEFAULTS: SwipeOptions = {
  windowMs: 500,
  // A third of the frame across half a second: a deliberate sweep, not a
  // twitch. A 320x240 stream is ~107 px of travel at this setting.
  minTravel: 0.33,
  dominance: 1.6,
  minMagnitude: 0.015,
  cooldownMs: 900,
};

/**
 * Accumulates motion samples and answers at most one action per swipe.
 *
 * `push` returns the action the swipe meant, or null. Callers feed it every
 * frame and dispatch what comes back; the tracker keeps its own history, so a
 * swipe split across many frames still resolves once.
 */
export class SwipeTracker {
  private readonly opts: SwipeOptions;
  private samples: MotionSample[] = [];
  private lastActionAt = Number.NEGATIVE_INFINITY;

  constructor(options: Partial<SwipeOptions> = {}) {
    this.opts = { ...SWIPE_DEFAULTS, ...options };
  }

  /** Drop the buffered window (camera closed, page hidden). */
  reset(): void {
    this.samples = [];
  }

  push(sample: MotionSample): SwipeAction | null {
    const now = sample.atMs;
    this.samples.push(sample);
    // A window is a DURATION, not a count: a slow camera and a fast one must
    // judge the same physical swipe the same way.
    const cutoff = now - this.opts.windowMs;
    while (this.samples.length > 0 && this.samples[0].atMs < cutoff) {
      this.samples.shift();
    }
    if (now - this.lastActionAt < this.opts.cooldownMs) {
      return null;
    }
    const peak = this.samples.reduce((best, s) => Math.max(best, s.magnitude), 0);
    if (peak < this.opts.minMagnitude) {
      return null;
    }
    const dx = this.samples.reduce((sum, s) => sum + s.dx, 0);
    const dy = this.samples.reduce((sum, s) => sum + s.dy, 0);
    const action = this.decide(dx, dy);
    if (!action) {
      return null;
    }
    this.lastActionAt = now;
    // The gesture is spent: keeping the samples would let the same travel
    // resolve a second action as soon as the cooldown expires.
    this.samples = [];
    return action;
  }

  private decide(dx: number, dy: number): SwipeAction | null {
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    const { minTravel, dominance } = this.opts;
    if (ax >= minTravel && ax >= ay * dominance) {
      return dx > 0 ? 'right' : 'left';
    }
    if (ay >= minTravel && ay >= ax * dominance) {
      // Screen coordinates: a hand moving UP the frame has a negative dy.
      return dy < 0 ? 'up' : 'down';
    }
    return null;
  }
}

/**
 * Why the camera cannot be opened, or null when it can.
 *
 * A browser removes `navigator.mediaDevices` ENTIRELY on an insecure origin, so
 * the honest-looking "this build has no camera API" was what a box with a
 * webcam plugged in said while it sat on `http://<box>:8780` (bench: media-box
 * has a Logitech C270 on `/dev/video0` and still reported no camera). The two
 * cases need different words and different actions, so the decision is here
 * where a test can hold it.
 */
export function cameraUnavailableReason(
  hasApi: boolean,
  secure: boolean,
  host: string,
  tlsPort = '8743',
): string | null {
  if (hasApi) {
    return null;
  }
  if (!secure) {
    const where = host ? `https://${host}:${tlsPort}` : `the gateway's https port (${tlsPort})`;
    return `the camera needs a secure page — open ${where} instead of http`;
  }
  return 'this build has no camera API';
}

/** Where the CHANGED part of a frame is, and how much of it changed. */
export interface MotionCentroid {
  /** Centre of the changed pixels, 0..1 across the frame. */
  x: number;
  y: number;
  /** Share of the frame that changed, 0..1. A still room reads ~0. */
  magnitude: number;
}

/**
 * The changed-pixel centroid between two downscaled grayscale frames.
 *
 * Deliberately crude arithmetic, no model: the centroid of what MOVED is the
 * hand, and its drift between consecutive frames is the swipe (`dx`/`dy` the
 * tracker accumulates). A brightness centroid alone would be moved by a lamp
 * switching on; differencing first is what makes this the hand.
 */
export function motionCentroid(
  previous: Uint8Array,
  current: Uint8Array,
  width: number,
  height: number,
  pixelThreshold = 18,
): MotionCentroid {
  let weight = 0;
  let sumX = 0;
  let sumY = 0;
  const count = Math.min(previous.length, current.length, width * height);
  for (let i = 0; i < count; i += 1) {
    const delta = Math.abs(current[i] - previous[i]);
    if (delta < pixelThreshold) {
      continue;
    }
    const x = i % width;
    const y = (i - x) / width;
    weight += delta;
    sumX += (x / width) * delta;
    sumY += (y / height) * delta;
  }
  if (weight === 0) {
    return { x: 0.5, y: 0.5, magnitude: 0 };
  }
  return {
    x: sumX / weight,
    y: sumY / weight,
    magnitude: Math.min(1, weight / (255 * count)),
  };
}
