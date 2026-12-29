import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NativeMediaService } from '../../services/native-media.service';
import { ProfileService } from '../../services/profile.service';
import { HomeLayoutService, rows, type Layout } from './home-layout.service';

describe('Home layout sync', () => {
  const profile = signal(1);
  const read = vi.fn();
  const write = vi.fn();
  const custom: Layout = { order: [...rows].reverse(), hidden: ['feature'] };
  const standard: Layout = { order: [...rows], hidden: [] };
  const result = (layout: Layout) => [{ station_id: 'layout', name: JSON.stringify(layout) }];
  let service: HomeLayoutService;

  beforeEach(() => {
    profile.set(1);
    read.mockReset().mockResolvedValue([]);
    write.mockReset().mockResolvedValue(true);
    TestBed.configureTestingModule({ providers: [
      { provide: ProfileService, useValue: { activeProfileId: profile } },
      { provide: NativeMediaService, useValue: { available: true, favoritesList: read, favoriteSet: write } },
    ] });
    service = TestBed.inject(HomeLayoutService);
  });
  afterEach(() => {
    for (const id of [1, 2]) localStorage.removeItem('thedorey.home.v1.' + id);
  });

  it('imports a previous local layout only for an empty server profile', async () => {
    localStorage.setItem('thedorey.home.v1.1', JSON.stringify(custom));
    await service.refresh(1);
    expect(write).toHaveBeenCalledWith('home-layout-v1', 'layout', JSON.stringify(custom), true, 1);
    profile.set(2);
    expect(service.layout()).toEqual(standard);
    read.mockResolvedValue(result(custom));
    await service.refresh(2);
    expect(service.layout()).toEqual(custom);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('keeps a late response from reverting a newer layout', async () => {
    let finish!: (entries: unknown[]) => void;
    read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = service.refresh(1);
    await service.save(custom);
    finish(result(standard));
    await pending;
    expect(service.layout()).toEqual(custom);
    await service.save(standard);
    expect(JSON.parse(write.mock.calls[1][2])).toEqual(standard);
  });

  it('keeps failed saves available for retry and isolates the other profile', async () => {
    write.mockResolvedValueOnce(false);
    await service.save(custom);
    expect(service.canRetry()).toBe(true);
    await service.refresh(1);
    expect(read).not.toHaveBeenCalled();
    profile.set(2);
    expect(service.canRetry()).toBe(false);
    expect(service.layout()).toEqual(standard);
    profile.set(1);
    await service.save(service.layout());
    expect(service.canRetry()).toBe(false);
    expect(service.layout()).toEqual(custom);
  });
});
