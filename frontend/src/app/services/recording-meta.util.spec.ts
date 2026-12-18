import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadRecordingMeta, saveRecordingMeta } from './recording-meta.util';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('recording meta storage', () => {
  it('saves and loads metadata per schedule id', () => {
    saveRecordingMeta('sched-1', { sdProgramId: 'EP1', cast: ['A', 'B'], iconUrl: 'x.png' });
    saveRecordingMeta('sched-2', { sdProgramId: null });
    expect(loadRecordingMeta('sched-1')).toEqual({
      sdProgramId: 'EP1',
      cast: ['A', 'B'],
      iconUrl: 'x.png',
    });
    expect(loadRecordingMeta('sched-2')).toEqual({ sdProgramId: null });
    expect(loadRecordingMeta('missing')).toBeNull();
  });

  it('returns null for corrupt or unavailable storage', () => {
    localStorage.setItem('recording-meta:bad', '{not json');
    expect(loadRecordingMeta('bad')).toBeNull();

    vi.spyOn(localStorage, 'getItem').mockImplementationOnce(() => {
      throw new Error('blocked');
    });
    expect(loadRecordingMeta('sched-1')).toBeNull();

    vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota');
    });
    expect(() => saveRecordingMeta('sched-3', { cast: [] })).not.toThrow();
  });
});
