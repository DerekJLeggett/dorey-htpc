import { describe, expect, it } from 'vitest';

import {
  SWIPE_DEFAULTS,
  SwipeTracker,
  cameraUnavailableReason,
  motionCentroid,
} from './gesture-nav.util';

/**
 * The gesture detector is the part of webcam navigation that decides what a
 * hand DID, so it is pinned without a camera: the camera only supplies motion,
 * and every one of these cases is a frame loop a person can produce.
 */
describe('webcam gesture swipes', () => {
  /**
   * Push one swipe in `steps` frames and answer the action it produced.
   *
   * It answers the FIRST action the loop produced, not the last sample's: a
   * gesture resolves mid-loop, so whatever the same travel does afterwards
   * (nothing, by design) must not hide that it fired.
   */
  function swipe(tracker: SwipeTracker, dx: number, dy: number, steps = 5, startMs = 1000) {
    let fired: ReturnType<SwipeTracker['push']> = null;
    for (let i = 1; i <= steps; i += 1) {
      const action = tracker.push({ dx: dx / steps, dy: dy / steps, magnitude: 0.06, atMs: startMs + i * 80 });
      fired = fired ?? action;
    }
    return fired;
  }

  it('a hand travelling right across a third of the frame is a Right press', () => {
    expect(swipe(new SwipeTracker(), 0.4, 0.02)).toBe('right');
  });

  it('reads the left, up and down directions too', () => {
    expect(swipe(new SwipeTracker(), -0.4, 0)).toBe('left');
    expect(swipe(new SwipeTracker(), 0, -0.4)).toBe('up');
    expect(swipe(new SwipeTracker(), 0, 0.4)).toBe('down');
  });

  it('ignores a still room, however many frames it is fed', () => {
    const tracker = new SwipeTracker();
    for (let i = 0; i < 30; i += 1) {
      expect(tracker.push({ dx: 0, dy: 0, magnitude: 0, atMs: 1000 + i * 80 })).toBeNull();
    }
  });

  it('does not guess a direction from a small drift', () => {
    // Short of the travel threshold: a lean, not a gesture.
    expect(swipe(new SwipeTracker(), 0.12, 0.01)).toBeNull();
  });

  it('does not guess when neither axis dominates', () => {
    // A diagonal wave of equal parts is ambiguous, and a wrong arrow moves the
    // D-pad somewhere nobody asked for.
    expect(swipe(new SwipeTracker(), 0.3, 0.3)).toBeNull();
  });

  it('fires once per swipe, not once per frame', () => {
    const tracker = new SwipeTracker();
    const action = swipe(tracker, 0.5, 0);
    expect(action).toBe('right');
    // The same travel continuing in the next frames must not press again.
    expect(tracker.push({ dx: 0.3, dy: 0, magnitude: 0.06, atMs: 1500 })).toBeNull();
  });

  it('a second swipe presses again once the cooldown has passed', () => {
    const tracker = new SwipeTracker();
    expect(swipe(tracker, 0.5, 0, 5, 1000)).toBe('right');
    expect(swipe(tracker, -0.5, 0, 5, 1000 + SWIPE_DEFAULTS.cooldownMs + 200)).toBe('left');
  });

  it('a swipe spread over more than the window is a lean and is dropped', () => {
    const tracker = new SwipeTracker();
    let last: ReturnType<SwipeTracker['push']> = null;
    for (let i = 0; i < 12; i += 1) {
      last = tracker.push({ dx: 0.05, dy: 0, magnitude: 0.06, atMs: 1000 + i * 100 });
    }
    // 0.6 of travel, but over 1.1 s: the window never holds enough of it.
    expect(last).toBeNull();
  });
});

describe('why the camera will not open', () => {
  it('says nothing when the page has the camera API', () => {
    expect(cameraUnavailableReason(true, true, 'media-box')).toBeNull();
    expect(cameraUnavailableReason(true, false, 'media-box')).toBeNull();
  });

  /**
   * The bench's own mistake: a box with a Logitech C270 plugged in reported
   * "this build has no camera API" because the browser removes the API
   * entirely on http. The message has to name the action, not the symptom.
   */
  it('sends an insecure page to the https gateway, with the host it is on', () => {
    const reason = cameraUnavailableReason(false, false, 'media-box') ?? '';
    expect(reason).toContain('https://media-box:8743');
    expect(reason).toContain('needs a secure page');
  });

  it('still says the build has no camera when the page IS secure', () => {
    expect(cameraUnavailableReason(false, true, 'media-box')).toBe('this build has no camera API');
  });

  it('uses the gateway https port a box was given, not a hardcoded one', () => {
    expect(cameraUnavailableReason(false, false, 'box', '9443')).toContain('https://box:9443');
  });
});

describe('changed-pixel centroid', () => {
  function frame(width: number, height: number, paint: (x: number, y: number) => number) {
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        out[y * width + x] = paint(x, y);
      }
    }
    return out;
  }

  it('puts the centre on the part of the frame that changed', () => {
    const width = 8;
    const height = 8;
    const before = frame(width, height, () => 40);
    const after = frame(width, height, (x, y) => (x >= 6 && y < 4 ? 200 : 40));
    const motion = motionCentroid(before, after, width, height);

    expect(motion.magnitude).toBeGreaterThan(0);
    // Columns 6-7 of 8, rows 0-3 of 8.
    expect(motion.x).toBeGreaterThan(0.7);
    expect(motion.y).toBeLessThan(0.3);
  });

  it('reports no motion for the same frame twice', () => {
    const before = frame(4, 4, (x) => x * 10);
    expect(motionCentroid(before, before, 4, 4)).toEqual({ x: 0.5, y: 0.5, magnitude: 0 });
  });
});
