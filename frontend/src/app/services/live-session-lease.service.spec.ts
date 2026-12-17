import { TestBed } from '@angular/core/testing';

import { LEASE_HEARTBEAT_MS, LiveSessionLeaseService } from './live-session-lease.service';
import { NativeMediaService } from './native-media.service';

/**
 * The heartbeat's contract with the shell: a view that is held beats at once
 * and then every 30 s, a released view stops being beaten, and an id the shell
 * no longer has is dropped instead of being beaten for the life of the page.
 * `media::sweep_idle_views` is what acts on it (a leased session nobody has
 * heard from is stopped), so none of this may be silent.
 */
describe('LiveSessionLeaseService', () => {
  let keepAlive: ReturnType<typeof vi.fn>;
  let service: LiveSessionLeaseService;

  beforeEach(() => {
    vi.useFakeTimers();
    keepAlive = vi.fn().mockResolvedValue(true);
    TestBed.configureTestingModule({
      providers: [{ provide: NativeMediaService, useValue: { keepAlive } }],
    });
    service = TestBed.inject(LiveSessionLeaseService);
  });

  afterEach(() => {
    service.releaseAll();
    vi.useRealTimers();
  });

  it('beats as soon as a session is held, then on every heartbeat', async () => {
    service.hold('media-1-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(keepAlive).toHaveBeenCalledTimes(1);
    expect(keepAlive).toHaveBeenCalledWith('media-1-1');
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
    expect(keepAlive).toHaveBeenCalledTimes(2);
    expect(service.sessions()).toEqual(['media-1-1']);
  });

  it('stops beating a view the viewer left, and the timer with it', async () => {
    service.hold('media-1-1');
    await vi.advanceTimersByTimeAsync(0);
    service.release('media-1-1');
    expect(service.sessions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS * 3);
    expect(keepAlive).toHaveBeenCalledTimes(1);
  });

  it('beats several sessions (a buffer and its caption capture) from one timer', async () => {
    service.hold('media-2-1');
    service.hold('media-2-2');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
    expect(keepAlive.mock.calls.map((c) => c[0]).sort()).toEqual([
      'media-2-1', 'media-2-1', 'media-2-2', 'media-2-2',
    ]);
  });

  it('drops a session the shell no longer has', async () => {
    keepAlive.mockResolvedValueOnce(true).mockResolvedValue(false);
    service.hold('media-3-1');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
    expect(service.sessions()).toEqual([]);
  });

  it('ignores a blank id and beats nothing on its own', async () => {
    service.hold(null);
    service.hold('   ');
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS * 2);
    expect(keepAlive).not.toHaveBeenCalled();
    expect(service.sessions()).toEqual([]);
  });

  it('releaseAll stops everything (a route change)', async () => {
    service.hold('media-4-1');
    service.hold('media-4-2');
    await vi.advanceTimersByTimeAsync(0);
    service.releaseAll();
    await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS * 2);
    expect(keepAlive).toHaveBeenCalledTimes(2);
    expect(service.sessions()).toEqual([]);
  });
});
