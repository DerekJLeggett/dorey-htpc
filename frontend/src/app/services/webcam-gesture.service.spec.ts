import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { WebcamGestureService } from './webcam-gesture.service';

const KEY = 'thedorey.gestures';

/**
 * These tests describe a box with NO camera, and that has to be stated rather
 * than assumed: other specs (voice control, the pose coach) install a working
 * `navigator.mediaDevices.getUserMedia`, vitest shares a worker's globals
 * between files, and with a camera present this service takes its ASYNC path —
 * so the status is still "starting" when the assertion below runs. That made
 * these three tests pass or fail depending on which spec shared the worker.
 */
const originalMediaDevices = navigator.mediaDevices;

describe('WebcamGestureService', () => {
  beforeEach(() => {
    localStorage.removeItem(KEY);
    Object.defineProperty(navigator, 'mediaDevices', {
      value: undefined,
      configurable: true,
      writable: true,
    });
  });

  afterAll(() => {
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: originalMediaDevices,
        configurable: true,
        writable: true,
      });
    }
  });

  it('starts itself on a remembered choice, so a reload is not a switch that lies', () => {
    // No camera API here, so the start says so — but `enabled` must not read
    // TRUE while nothing is running, which is what a bare pref read would do.
    localStorage.setItem(KEY, '1');
    const service = new WebcamGestureService();
    expect(service.status()).toContain('camera');
    expect(service.enabled()).toBe(false);
  });

  it('does not forget the choice when the camera could not open at load', () => {
    // A camera that is busy for a second (another page holding it, a slow boot)
    // must not cost the setting: the pref is what ASKED for swipes, so the next
    // load retries. This is the same rule the microphone follows.
    localStorage.setItem(KEY, '1');
    new WebcamGestureService();
    expect(localStorage.getItem(KEY)).toBe('1');
  });

  it('does clear it when a press is refused, and when it is turned off', async () => {
    localStorage.setItem(KEY, '1');
    const service = new WebcamGestureService();

    // Somebody pressed the switch, and it could not start: that is a decision
    // and it is written through.
    await expect(service.enable()).resolves.toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();

    localStorage.setItem(KEY, '1');
    service.disable();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(service.status()).toBe('off');
  });
});
