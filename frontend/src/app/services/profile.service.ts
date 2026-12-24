import { Injectable, inject, signal, computed } from '@angular/core';

import { NativeMediaService } from './native-media.service';

/** Built-in avatar set: the icon `key` is stored server-side, the emoji is UI. */
export const PROFILE_ICONS: Array<{ key: string; emoji: string }> = [
  { key: 'person', emoji: '🧑' },
  { key: 'fox', emoji: '🦊' },
  { key: 'panda', emoji: '🐼' },
  { key: 'owl', emoji: '🦉' },
  { key: 'bear', emoji: '🐻' },
  { key: 'cat', emoji: '🐱' },
  { key: 'dog', emoji: '🐶' },
  { key: 'frog', emoji: '🐸' },
  { key: 'penguin', emoji: '🐧' },
  { key: 'lion', emoji: '🦁' },
  { key: 'tiger', emoji: '🐯' },
  { key: 'koala', emoji: '🐨' },
  { key: 'unicorn', emoji: '🦄' },
  { key: 'turtle', emoji: '🐢' },
  { key: 'star', emoji: '⭐' },
  { key: 'heart', emoji: '❤️' },
  { key: 'rocket', emoji: '🚀' },
  { key: 'guitar', emoji: '🎸' },
  { key: 'headphones', emoji: '🎧' },
  { key: 'tv', emoji: '📺' },
  { key: 'film', emoji: '🎬' },
  { key: 'music', emoji: '🎵' },
  { key: 'game', emoji: '🎮' },
  { key: 'bolt', emoji: '⚡' },
];

/** Emoji for a stored icon key (unknown keys fall back to the plain person). */
export function profileIcon(key: string | null | undefined): string {
  return PROFILE_ICONS.find((i) => i.key === key)?.emoji ?? '🧑';
}

export interface ProfileInfo {
  id: number;
  name: string;
  icon: string;
  created_at_ms: number;
}

/**
 * User profiles. Favorites and podcast/RSS subscriptions are scoped per
 * profile in the media server's SQLite store — shared by every LAN client —
 * while the recording library stays shared across all profiles. The active
 * profile is a per-device choice (localStorage, "pick once and remember");
 * there is no login.
 */
@Injectable({ providedIn: 'root' })
export class ProfileService {
  /**
   * The localStorage key that remembers the pick.
   *
   * Public because a service with no store handle still has to send the SAME
   * profile a per-profile write belongs to (the voice assistant's follow), and
   * a second copy of this string would let those two disagree.
   */
  static readonly ACTIVE_KEY = 'active_profile_id';
  /** Server-side Default profile id (reserved in the Rust store schema). */
  static readonly DEFAULT_ID = 1;

  private readonly native = inject(NativeMediaService);

  readonly profiles = signal<ProfileInfo[]>([]);
  readonly activeProfileId = signal<number>(ProfileService.DEFAULT_ID);

  readonly activeProfile = computed(
    () => this.profiles().find((p) => p.id === this.activeProfileId()) ?? null,
  );

  constructor() {
    this.activeProfileId.set(this.readStoredActiveId());
    void this.reload();
  }

  /** True when profiles are backed by the server store (shell / LAN bridge). */
  get serverBacked(): boolean {
    return this.native.available;
  }

  async reload(): Promise<void> {
    // A bridge that cannot list profiles is ONE implicit profile, never a
    // rejection: a shell older than the profiles table, and a spec's stub
    // bridge, both answer nothing here — and the unhandled rejection that used
    // to escape (`this.native.profilesList is not a function`) failed a unit
    // run that never touched a profile and blocked a push (bench 2026-11-15,
    // raised from a component spec's bridge stub).
    let rows: ProfileInfo[] | null = null;
    try {
      rows = typeof this.native.profilesList === 'function' ? await this.native.profilesList() : null;
    } catch {
      rows = null;
    }
    if (rows && rows.length > 0) {
      this.profiles.set(rows);
      // Reset to a valid profile only when the server list no longer has the
      // stored choice (the profile was deleted elsewhere).
      if (!this.profiles().some((p) => p.id === this.activeProfileId())) {
        this.setActiveProfile(ProfileService.DEFAULT_ID);
      }
      return;
    }
    if (this.serverBacked && rows === null) {
      // A transient IPC failure is not proof the pick is gone: keep it, and add
      // a placeholder row so the picker still names it. Resetting here used to
      // throw the device back to Default after one busy-box timeout.
      const active = this.activeProfileId();
      const fallback: ProfileInfo[] = [
        { id: ProfileService.DEFAULT_ID, name: 'Default', icon: 'person', created_at_ms: 0 },
      ];
      if (active !== ProfileService.DEFAULT_ID) {
        fallback.push({ id: active, name: `Profile ${active}`, icon: 'person', created_at_ms: 0 });
      }
      this.profiles.set(fallback);
      return;
    }
    // No store (plain browser) or stubbed shell: a single implicit Default
    // profile keeps the picker and per-device scoping coherent.
    this.profiles.set([
      { id: ProfileService.DEFAULT_ID, name: 'Default', icon: 'person', created_at_ms: 0 },
    ]);
    if (this.activeProfileId() !== ProfileService.DEFAULT_ID) {
      this.setActiveProfile(ProfileService.DEFAULT_ID);
    }
  }

  setActiveProfile(id: number): void {
    this.activeProfileId.set(id);
    try {
      localStorage.setItem(ProfileService.ACTIVE_KEY, String(id));
    } catch { /* private mode */ }
  }

  async createProfile(name: string, icon: string): Promise<ProfileInfo | null> {
    const created = await this.native.profileCreate(name, icon);
    if (!created) { return null; }
    await this.reload();
    this.setActiveProfile(created.id);
    return created;
  }

  async updateProfile(id: number, name: string, icon: string): Promise<boolean> {
    const ok = await this.native.profileUpdate(id, name, icon);
    if (ok) { await this.reload(); }
    return ok;
  }

  async deleteProfile(id: number): Promise<boolean> {
    const ok = await this.native.profileDelete(id);
    if (ok) {
      if (this.activeProfileId() === id) {
        this.setActiveProfile(ProfileService.DEFAULT_ID);
      }
      await this.reload();
    }
    return ok;
  }

  private readStoredActiveId(): number {
    try {
      const raw = localStorage.getItem(ProfileService.ACTIVE_KEY);
      const id = raw === null ? NaN : Number(raw);
      return Number.isFinite(id) && id > 0 ? id : ProfileService.DEFAULT_ID;
    } catch {
      return ProfileService.DEFAULT_ID;
    }
  }
}
