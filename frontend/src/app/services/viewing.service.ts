import { Injectable, inject, signal } from '@angular/core';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';
import { showKey } from './recording-title.util';

export interface ViewingPoint {
  seconds: number;
  duration: number;
  updated: number;
  finished: boolean;
}

const HISTORY = 'dvr-progress-v1';
const LIST = 'dvr-watchlist-v1';

function parsePoint(raw: string | null): ViewingPoint | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (p && Number.isFinite(p.seconds) && p.seconds >= 0 &&
        Number.isFinite(p.duration) && p.duration >= 0 &&
        Number.isFinite(p.updated) && typeof p.finished === 'boolean') return p;
  } catch { /* Ignore an unreadable entry, keep the rest of the shelf. */ }
  return null;
}

/** Use the existing profile-scoped favorites store with distinct kinds. A
 * recording's stable index id is the key, never a client-supplied playback URL. */
@Injectable({ providedIn: 'root' })
export class ViewingService {
  private media = inject(NativeMediaService);
  private profiles = inject(ProfileService);
  readonly profile = this.profiles.activeProfileId;
  readonly points = signal(new Map<string, ViewingPoint>());
  readonly saved = signal(new Map<string, string>());
  readonly warning = signal('');
  private owner = 0;
  private serial = 0;
  private listVersion = 0;
  private lastWrite = new Map<string, number>();
  private pending = new Map<string, Promise<void>>();

  private key(id: string, profile: number): string {
    return 'dvr-point:' + profile + ':' + id;
  }

  async load(profile: number): Promise<void> {
    const serial = ++this.serial;
    const version = this.listVersion;
    if (profile !== this.owner) {
      this.owner = profile;
      this.points.set(new Map());
      this.saved.set(new Map());
      this.warning.set('');
    }
    if (!this.media.available) return;
    const [history, list] = await Promise.all([HISTORY, LIST].map(kind =>
      this.media.favoritesList(kind, profile).catch(() => null)));
    if (profile !== this.profile() || serial !== this.serial) return;
    if (history) {
      const points = new Map(this.points());
      let changed = false;
      for (const row of history) {
        const p = parsePoint(row.name);
        if (p && p.updated > (points.get(row.station_id)?.updated ?? 0)) {
          points.set(row.station_id, p);
          changed = true;
        }
      }
      if (changed) this.points.set(points);
    }
    // A read that started before a successful save must not undo it.
    if (list && version === this.listVersion) {
      const next = new Map(list.filter(r => r.name).map(r => [r.station_id, r.name!]));
      const old = this.saved();
      if (next.size !== old.size || [...next].some(([k, v]) => old.get(k) !== v)) this.saved.set(next);
    }
  }

  get(id: string, profile = this.profile()): ViewingPoint | null {
    const remote = this.owner === profile ? this.points().get(id) : undefined;
    try {
      const local = parsePoint(localStorage.getItem(this.key(id, profile)));
      if (remote && (!local || remote.updated >= local.updated)) return remote;
      if (local) return local;
      // Old unscoped positions belonged to the original default profile.
      const seconds = profile === 1 ? Number(localStorage.getItem('recording-resume:' + id)) : 0;
      if (Number.isFinite(seconds) && seconds > 0) return { seconds, duration: 0, updated: 0, finished: false };
    } catch { /* Storage may be unavailable in a private window. */ }
    return remote ?? null;
  }

  remember(id: string, seconds: number, duration: number, finished: boolean, profile: number, flush = false): void {
    if (!id || !Number.isFinite(seconds) || seconds < 0 || (!finished && seconds < 1)) return;
    const key = this.key(id, profile);
    const now = Date.now();
    const previous = this.get(id, profile);
    if (finished && previous?.finished) return;
    if (!flush && !finished && previous && now - previous.updated < 1000) return;
    const point = { seconds, duration: Number.isFinite(duration) ? duration : 0, updated: now, finished };
    const raw = JSON.stringify(point);
    try {
      localStorage.setItem(key, raw);
      if (profile === 1) localStorage.removeItem('recording-resume:' + id);
    } catch { /* The shell can still store the position. */ }
    if (profile === this.owner) this.points.update(m => new Map(m).set(id, point));
    if (!this.media.available || (!flush && !finished && now - (this.lastWrite.get(key) ?? 0) < 30000)) return;
    this.lastWrite.set(key, now);
    // Keep a slow checkpoint from overwriting a later pause or completion.
    const job = (this.pending.get(key) ?? Promise.resolve()).then(async () => {
      const ok = await this.media.favoriteSet(HISTORY, id, raw, true, profile).catch(() => false);
      if (!ok && this.profile() === profile) this.warning.set('Playback progress could not sync to the server.');
    });
    this.pending.set(key, job);
    void job.finally(() => { if (this.pending.get(key) === job) this.pending.delete(key); });
  }

  readonly changing = signal(false);
  async toggle(title: string): Promise<void> {
    if (this.changing()) return;
    const profile = this.profile();
    const key = showKey(title);
    const add = !this.saved().has(key);
    this.changing.set(true);
    try {
      const ok = await this.media.favoriteSet(LIST, key, title, add, profile).catch(() => false);
      if (profile !== this.profile()) return;
      if (!ok) { this.warning.set('Watchlist could not be saved. Try again.'); return; }
      this.listVersion++;
      const next = new Map(this.saved());
      if (add) next.set(key, title);
      else next.delete(key);
      this.saved.set(next);
      this.warning.set('');
    } finally { this.changing.set(false); }
  }
}
