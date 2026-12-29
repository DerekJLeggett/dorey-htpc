import { computed, inject, Injectable, signal } from '@angular/core';
import { NativeMediaService } from '../../services/native-media.service';
import { ProfileService } from '../../services/profile.service';

const kind = 'home-layout-v1';
const slot = 'layout';
const key = (id: number) => 'thedorey.home.v1.' + id;

export const rows = ['continue', 'recent', 'watchlist', 'live', 'picks', 'played'] as const;
type Row = typeof rows[number];
export const labels = {
  continue: 'Continue watching', recent: 'Recently recorded', watchlist: 'Watchlist',
  live: 'Live now', picks: 'Recommendations', played: 'Recently played',
  feature: 'Featured recordings', streaming: 'Streaming services', overview: 'Overview',
};
export type Section = keyof typeof labels;
export type Layout = { order: Row[]; hidden: Section[] };

function parseLayout(raw: string | null): Layout | null {
  try {
    const data = JSON.parse(raw ?? 'null');
    if (!Array.isArray(data?.order) || !Array.isArray(data?.hidden)) return null;
    return {
      order: [...new Set<Row>([...data.order.filter((id: Row) => rows.includes(id)), ...rows])],
      hidden: data.hidden.filter((id: Section) => Object.hasOwn(labels, id)),
    };
  } catch {
    return null;
  }
}

function cached(id: number): Layout | null {
  try { return parseLayout(localStorage.getItem(key(id))); } catch { return null; }
}

function cache(id: number, layout: Layout): boolean {
  try {
    localStorage.setItem(key(id), JSON.stringify(layout));
    return true;
  } catch { return false; }
}

function profileState(id: number) {
  const local = cached(id);
  return {
    layout: signal<Layout>(local ?? { order: [...rows], hidden: [] }),
    message: signal(''),
    migrate: !!local,
    version: 0,
    reading: false,
    writing: null as Promise<void> | null,
    unsaved: false,
  };
}

/** One server record per profile, independent of the DVR and channel favorites. */
@Injectable({ providedIn: 'root' })
export class HomeLayoutService {
  private readonly media = inject(NativeMediaService);
  readonly profile = inject(ProfileService).activeProfileId;
  private readonly states = new Map<number, ReturnType<typeof profileState>>();
  readonly layout = computed(() => this.state(this.profile()).layout());
  readonly message = computed(() => this.state(this.profile()).message());
  readonly canRetry = computed(() => !!this.message() && this.state(this.profile()).unsaved);
  readonly connected = this.media.available;

  private state(id: number) {
    let state = this.states.get(id);
    if (!state) {
      state = profileState(id);
      this.states.set(id, state);
    }
    return state;
  }

  async refresh(id: number): Promise<void> {
    const state = this.state(id);
    if (!this.connected || state.reading || state.writing || state.unsaved) return;
    const version = state.version;
    state.reading = true;
    try {
      const entries = await this.media.favoritesList(kind, id).catch(() => null);
      if (version !== state.version || id !== this.profile()) return;
      if (!Array.isArray(entries)) {
        state.message.set('Home sync unavailable. Showing the last layout on this device.');
        return;
      }
      const entry = entries.find(e => e.station_id === slot);
      if (!entry && state.migrate) {
        // Import the former device-only layout only when this profile has no shared one.
        await this.save(state.layout());
        return;
      }
      state.migrate = false;
      state.message.set('');
      if (!entry) return;
      const remote = parseLayout(entry.name);
      if (!remote) {
        state.message.set('Unable to read this profile’s shared layout.');
        return;
      }
      if (JSON.stringify(remote) !== JSON.stringify(state.layout())) {
        state.layout.set(remote);
        cache(id, remote);
      }
    } finally {
      state.reading = false;
    }
  }

  async save(layout: Layout): Promise<void> {
    const id = this.profile();
    const state = this.state(id);
    const version = ++state.version;
    state.layout.set(layout);
    state.migrate = false;
    const stored = cache(id, layout);
    if (!this.connected) {
      state.message.set(stored ? '' : 'Browser storage unavailable. Layout applied for this visit.');
      return;
    }
    state.unsaved = false;
    state.message.set('Saving layout…');
    // Serialize rapid saves, even if the page closes before the first one completes.
    const job = (state.writing ?? Promise.resolve()).then(async () => {
      const ok = await this.media.favoriteSet(kind, slot, JSON.stringify(layout), true, id).catch(() => false);
      if (state.version !== version) return;
      state.unsaved = !ok;
      state.message.set(ok ? '' : stored ? 'Layout saved locally. Sync failed.' : 'Layout not saved. Sync failed.');
      state.writing = null;
    });
    state.writing = job;
    await job;
  }
}
