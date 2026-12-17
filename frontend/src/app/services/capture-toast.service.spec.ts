import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CaptureToastService, type CaptureToast } from './capture-toast.service';

/**
 * The capture toast stack is plain signal state — no Angular injector
 * needed. Timers run against vitest's fake clock so success auto-dismiss
 * TTLs are deterministic.
 */
describe('CaptureToastService', () => {
  let svc: CaptureToastService;

  beforeEach(() => {
    vi.useFakeTimers();
    svc = new CaptureToastService();
  });
  afterEach(() => {
    vi.useRealTimers();
  });


  function ids(): number[] {
    return svc.toasts().map((t) => t.id);
  }

  it('assigns incrementing ids and keeps insertion order', () => {
    svc.push({ tone: 'error', title: 'a', detail: '' });
    svc.push({ tone: 'error', title: 'b', detail: '' });
    expect(svc.toasts().map((t) => t.title)).toEqual(['a', 'b']);
    const all = ids();
    expect(all[0]).toBeLessThan(all[1]);
  });

  it('auto-dismisses success toasts after 6 s', () => {
    svc.push({ tone: 'success', title: 'saved', detail: '' });
    expect(svc.toasts()).toHaveLength(1);
    vi.advanceTimersByTime(5999);
    expect(svc.toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(svc.toasts()).toHaveLength(0);
  });

  it('never auto-dismisses error toasts', () => {
    svc.push({ tone: 'error', title: 'failed', detail: '' });
    vi.advanceTimersByTime(60_000);
    expect(svc.toasts()).toHaveLength(1);
  });

  it('drops the oldest toast beyond 3 visible', () => {
    for (let i = 1; i <= 4; i++) {
      svc.push({ tone: 'error', title: `t${i}`, detail: '' });
    }
    expect(svc.toasts().map((t) => t.title)).toEqual(['t2', 't3', 't4']);
  });

  it('dismiss cancels the pending success timer (no double-dismiss side effects)', () => {
    svc.push({ tone: 'success', title: 'x', detail: '' });
    svc.dismiss(ids()[0]);
    expect(svc.toasts()).toHaveLength(0);
    // Timer already fired / cleared: advancing time must be a no-op.
    vi.advanceTimersByTime(10_000);
    expect(svc.toasts()).toHaveLength(0);
  });

  describe('pushGrouped', () => {
    it('creates a toast and then updates it in place on the same groupKey', () => {
      const first = svc.pushGrouped('CHAN 7', {
        tone: 'success',
        title: 'REC start',
        detail: 'started',
      });
      const second = svc.pushGrouped('CHAN 7', {
        tone: 'error',
        title: 'REC failed',
        detail: 'no stream URL',
      });
      expect(second).toBe(first);
      const list = svc.toasts();
      expect(list).toHaveLength(1);
      expect(list[0].title).toBe('REC failed');
      expect(list[0].tone).toBe('error');
      expect(list[0].id).toBe(first);
    });

    it('keeps groups with different keys stacked separately', () => {
      svc.pushGrouped('a', { tone: 'error', title: 'A', detail: '' });
      svc.pushGrouped('b', { tone: 'error', title: 'B', detail: '' });
      expect(svc.toasts().map((t) => t.groupKey)).toEqual(['a', 'b']);
    });

    it('re-arms the success TTL on an in-place update (started → saved keeps dismissing)', () => {
      const id: number = svc.pushGrouped('g', { tone: 'success', title: 'start', detail: '' });
      expect(id).toBeGreaterThan(0);
      vi.advanceTimersByTime(4000);
      svc.pushGrouped('g', { tone: 'success', title: 'saved', detail: '' });
      // The old timer fired once the toast was replaced (4s in, +6s more = 10s
      // beyond the group's second timer arm).
      vi.advanceTimersByTime(5999);
      expect(svc.toasts()).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(svc.toasts()).toHaveLength(0);
      expect(id).toBeGreaterThan(0);
    });

    it('clears the TTL when a success transitions to error', () => {
      svc.pushGrouped('g', { tone: 'success', title: 'start', detail: '' });
      svc.pushGrouped('g', { tone: 'error', title: 'failed', detail: '' });
      // 6s after the first arm: the old timer was cleared, nothing dismisses.
      vi.advanceTimersByTime(10_000);
      expect(svc.toasts()).toHaveLength(1);
    });
  });

  describe('activate', () => {
    it('records the last action (kind + fileName) and dismisses the toast', () => {
      const toast: Omit<CaptureToast, 'id'> = {
        tone: 'success',
        title: 'saved',
        detail: '',
        action: { kind: 'open-library', label: 'Open library' },
      };
      svc.push(toast);
      svc.activate(ids()[0]);
      expect(svc.toasts()).toHaveLength(0);
      expect(svc.lastAction()).toMatchObject({ kind: 'open-library' });
    });

    it('dismisses toasts without an action and leaves lastAction alone', () => {
      svc.push({ tone: 'error', title: 'x', detail: '' });
      svc.activate(ids()[0]);
      expect(svc.toasts()).toHaveLength(0);
      expect(svc.lastAction()).toBeNull();
    });
  });

  it('lastAction carries a fileName for play-opfs actions', () => {
    svc.push({
      tone: 'success',
      title: 'saved',
      detail: '',
      action: { kind: 'play-opfs', label: 'Play', fileName: 'rec1.mp4' },
    });
    svc.activate(ids()[0]);
    expect(svc.lastAction()).toEqual({
      kind: 'play-opfs',
      fileName: 'rec1.mp4',
      at: expect.any(Number),
    });
  });
});
