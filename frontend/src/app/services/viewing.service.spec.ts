import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewingService } from './viewing.service';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';

describe('Profile viewing state', () => {
  const profile = signal(1);
  const rows = new Map<string, Map<string, string>>();
  const api = {
    available: true,
    favoritesList: vi.fn(async (kind: string, owner: number) =>
      Array.from(rows.get(owner + kind) ?? [], ([station_id, name]) => ({ station_id, name }))),
    favoriteSet: vi.fn(async (kind: string, id: string, name: string, on: boolean, owner: number) => {
      const list = rows.get(owner + kind) ?? new Map<string, string>();
      if (on) list.set(id, name);
      else list.delete(id);
      rows.set(owner + kind, list);
      return true;
    }),
  };
  let viewing: ViewingService;
  beforeEach(async () => {
    profile.set(1);
    rows.clear();
    localStorage.clear();
    vi.clearAllMocks();
    TestBed.configureTestingModule({providers: [
      { provide: ProfileService, useValue: { activeProfileId: profile } },
      { provide: NativeMediaService, useValue: api },
    ]});
    viewing = TestBed.inject(ViewingService);
    await viewing.load(1);
  });

  it('limits legacy positions to Default and migrates them on playback', () => {
    localStorage.setItem('recording-resume:show', '123');
    expect(viewing.get('show')?.seconds).toBe(123);
    expect(viewing.get('show', 2)).toBeNull();
    viewing.remember('show', 145, 3600, false, 1);
    expect(viewing.get('show')?.seconds).toBe(145);
    expect(localStorage.getItem('recording-resume:show')).toBeNull();
  });

  it('picks up paused and completed captures without browser storage', async () => {
    viewing.remember('show', 325, 3600, false, 1, true);
    await vi.waitFor(() => expect(api.favoriteSet).toHaveBeenCalledTimes(1));
    localStorage.clear();
    profile.set(2);
    await viewing.load(2);
    expect(viewing.get('show')).toBeNull();
    profile.set(1);
    await viewing.load(1);
    expect(viewing.get('show')?.seconds).toBe(325);
    viewing.remember('show', 0, 3600, true, 1);
    expect(viewing.get('show')?.finished).toBe(true);
    await vi.waitFor(() => expect(api.favoriteSet).toHaveBeenCalledTimes(2));
  });

  it('saves and removes a title for just one profile', async () => {
    await viewing.toggle('Walker, Texas Ranger');
    expect(viewing.saved().has('walker texas ranger')).toBe(true);
    profile.set(2);
    await viewing.load(2);
    expect(viewing.saved().size).toBe(0);
    profile.set(1);
    await viewing.load(1);
    await viewing.toggle('Walker Texas Ranger');
    expect(viewing.saved().size).toBe(0);
  });

  it('ignores a pending read that completes after a save', async () => {
    let release!: () => void;
    api.favoritesList.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve([]);
    }));
    const stale = viewing.load(1);
    await viewing.toggle('Midway');
    release();
    await stale;
    expect(viewing.saved().get('midway')).toBe('Midway');
  });

  it('refreshes another device’s updates without rebuilding unchanged lists', async () => {
    const saved = viewing.saved();
    const history = viewing.points();
    await viewing.load(1);
    expect(viewing.saved()).toBe(saved);
    expect(viewing.points()).toBe(history);
    await api.favoriteSet('dvr-watchlist-v1', 'midway', 'Midway', true, 1);
    await api.favoriteSet('dvr-progress-v1', 'movie', JSON.stringify({
      updated: 5000, duration: 1200, seconds: 311, finished: false,
    }), true, 1);
    await viewing.load(1);
    expect(viewing.saved().get('midway')).toBe('Midway');
    expect(viewing.get('movie')?.seconds).toBe(311);
    await api.favoriteSet('dvr-watchlist-v1', 'midway', 'Midway', false, 1);
    await viewing.load(1);
    expect(viewing.saved().size).toBe(0);
  });

  it('leaves the watchlist unchanged on a rejected write', async () => {
    api.favoriteSet.mockResolvedValueOnce(false);
    await viewing.toggle('Midway');
    expect(viewing.saved().size).toBe(0);
    expect(viewing.warning()).toContain('could not be saved');
  });
});
