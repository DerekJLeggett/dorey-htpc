import { TestBed } from '@angular/core/testing';
import { ProfileService, PROFILE_ICONS } from './profile.service';
import { NativeMediaService } from './native-media.service';

describe('ProfileService', () => {
  beforeEach(() => {
    localStorage.clear();
    // Shell specs in the same vitest worker may have left the Tauri stub
    // behind; the "no store" tests need the browser branch pinned.
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  /** Without a shell the bridge is unavailable → implicit Default profile. */
  it('falls back to a single implicit Default profile without the store', async () => {
    const svc = TestBed.inject(ProfileService);
    await svc.reload();

    expect(svc.serverBacked).toBe(false);
    expect(svc.profiles().length).toBe(1);
    expect(svc.profiles()[0]).toEqual({
      id: 1, name: 'Default', icon: 'person', created_at_ms: 0,
    });
    expect(svc.activeProfileId()).toBe(1);
    expect(svc.activeProfile()?.name).toBe('Default');
  });

  /**
   * A bridge that CANNOT answer is not a failure. `profilesList` is missing on
   * a shell older than the profiles table and on plenty of component-spec
   * stubs, and the rejection that used to escape (`is not a function`) failed a
   * unit run that never touched a profile (bench 2026-11-15).
   */
  it('falls back to the implicit Default profile when the bridge cannot list them', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{
        provide: NativeMediaService,
        useValue: { available: true, profilesList: () => Promise.reject(new Error('no store')) },
      }],
    });
    const svc = TestBed.inject(ProfileService);
    await svc.reload();

    expect(svc.profiles().length).toBe(1);
    expect(svc.profiles()[0].id).toBe(1);
    expect(svc.activeProfileId()).toBe(1);
  });

  it('remembers the active profile per device (localStorage)', () => {
    const svc = TestBed.inject(ProfileService);
    svc.setActiveProfile(3);
    expect(svc.activeProfileId()).toBe(3);
    expect(localStorage.getItem('active_profile_id')).toBe('3');

    // A fresh service instance reads the persisted choice back.
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    const second = TestBed.inject(ProfileService);
    expect(second.activeProfileId()).toBe(3);
  });

  it('resets to the Default profile when the stored choice no longer exists', async () => {
    localStorage.setItem('active_profile_id', '99');
    const svc = TestBed.inject(ProfileService);
    await svc.reload();
    expect(svc.activeProfileId()).toBe(1);
  });

  it('keeps the stored profile when the server list fails', async () => {
    localStorage.setItem('active_profile_id', '40');
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{
        provide: NativeMediaService,
        useValue: { available: true, profilesList: () => Promise.reject(new Error('busy')) },
      }],
    });
    const svc = TestBed.inject(ProfileService);
    await svc.reload();

    expect(svc.activeProfileId()).toBe(40);
    expect(localStorage.getItem('active_profile_id')).toBe('40');
    expect(svc.profiles().some((p) => p.id === 40)).toBe(true);
  });

  it('resets to Default only when the server list lacks the stored profile', async () => {
    localStorage.setItem('active_profile_id', '40');
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{
        provide: NativeMediaService,
        useValue: {
          available: true,
          profilesList: () => Promise.resolve([
            { id: 1, name: 'Default', icon: 'person', created_at_ms: 0 },
          ]),
        },
      }],
    });
    const svc = TestBed.inject(ProfileService);
    await svc.reload();

    expect(svc.activeProfileId()).toBe(1);
    expect(localStorage.getItem('active_profile_id')).toBe('1');
  });

  it('exposes a built-in avatar set with unique keys and a person fallback', () => {
    const keys = PROFILE_ICONS.map((i) => i.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('person');
    expect(PROFILE_ICONS.length).toBeGreaterThanOrEqual(24);
  });
});
