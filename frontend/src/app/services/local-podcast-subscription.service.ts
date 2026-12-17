import { Injectable, inject, signal, effect } from '@angular/core';

import { LocalMediaDbService, LOCAL_MEDIA_STORES } from './local-media-db';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';

/**
 * Local podcast subscriptions.
 *
 * Storage is server-first: when the media server store is reachable (desktop
 * shell or a LAN client through the /__lan bridge) rows live in the server's
 * SQLite store scoped to the active user profile — shared across every
 * device on the LAN. Plain browsers without the bridge keep the IndexedDB
 * fallback (per-browser). Pre-store IndexedDB rows are imported into the
 * active profile once, the first time the store is reachable.
 *
 * Podcasts are stored by their public-API id + feed URL. Episodes are always
 * fetched fresh from the feed at read time (see PodcastService
 * .getPodcastEpisodes).
 */

export interface LocalPodcastSubscription {
  /** Public-API podcast id (podcastindex id). */
  id: number;
  /** Feed URL — the stable key used for episode fetching. */
  feedUrl: string;
  title: string;
  author?: string;
  image?: string;
  description?: string;
  subscribedAt: string;
}

/** Server store row shape (Rust `PodcastSubscription`, snake_case). */
interface PodcastSubscriptionRow {
  feed_url: string;
  podcast_id: number;
  title: string;
  author: string | null;
  image: string | null;
  description: string | null;
  subscribed_at: string;
}

@Injectable({ providedIn: 'root' })
export class LocalPodcastSubscriptionService {
  private static readonly STORE = LOCAL_MEDIA_STORES.podcastSubscriptions;
  /** One-time IndexedDB → server-store import flag (per browser). */
  private static readonly IMPORTED_KEY = 'podcast_subs_server_imported';

  private readonly db = inject(LocalMediaDbService);
  private readonly native = inject(NativeMediaService);
  private readonly profiles = inject(ProfileService);

  readonly subscriptions = signal<LocalPodcastSubscription[]>([]);
  readonly loaded = signal(false);

  /** Guards against an older (profile-switch) load overwriting a newer one. */
  private loadSeq = 0;

  constructor() {
    // Re-read on profile switch — each profile has its own subscriptions.
    effect(() => {
      this.profiles.activeProfileId();
      void this.load();
    });
  }

  /** True when subscriptions are backed by the media server store. */
  private get serverBacked(): boolean {
    return this.native.available;
  }

  async subscribe(input: {
    id: number;
    feedUrl: string;
    title: string;
    author?: string;
    image?: string;
    description?: string;
  }): Promise<void> {
    const feedUrl = (input.feedUrl || '').trim();
    if (!feedUrl) { throw new Error('Podcast has no feed URL to subscribe to'); }
    if (this.isSubscribed(feedUrl)) { return; } // idempotent
    const row: LocalPodcastSubscription = {
      ...input,
      feedUrl,
      title: input.title || feedUrl,
      subscribedAt: new Date().toISOString(),
    };
    if (this.serverBacked) {
      const ok = await this.native.podcastSub(
        {
          feed_url: row.feedUrl,
          podcast_id: row.id,
          title: row.title,
          author: row.author ?? null,
          image: row.image ?? null,
          description: row.description ?? null,
          subscribed_at: row.subscribedAt,
        },
        this.profiles.activeProfileId(),
      );
      if (!ok) { throw new Error('Could not save the subscription on the media server'); }
      await this.load();
      return;
    }
    await this.put(row);
    await this.load();
  }

  async unsubscribe(feedUrl: string): Promise<void> {
    const key = (feedUrl || '').trim();
    if (this.serverBacked) {
      const ok = await this.native.podcastUnsub(key, this.profiles.activeProfileId());
      if (!ok) { throw new Error('Could not remove the subscription on the media server'); }
      await this.load();
      return;
    }
    await this.deleteBy(key);
    await this.load();
  }

  isSubscribed(feedUrl: string | undefined | null): boolean {
    if (!feedUrl) { return false; }
    return this.subscriptions().some((s) => s.feedUrl === feedUrl.trim());
  }

  // ---- Loading (server-first, IndexedDB fallback) -------------------------

  private async load(): Promise<void> {
    const seq = ++this.loadSeq;
    const rows = this.serverBacked ? await this.loadFromServer() : await this.loadFromIndexedDb();
    if (seq !== this.loadSeq) { return; } // superseded by a newer load
    this.subscriptions.set(rows.sort((a, b) => a.title.localeCompare(b.title)));
    this.loaded.set(true);
  }

  /**
   * Server store rows for the active profile. Falls back to IndexedDB only
   * when the store is unreachable (null) — an empty server list is a real
   * empty list, not a reason to diverge. Pre-store IndexedDB rows are
   * imported once, the first time the store is reachable and empty.
   */
  private async loadFromServer(): Promise<LocalPodcastSubscription[]> {
    let stored = await this.native.podcastsList(this.profiles.activeProfileId());
    if (stored === null) {
      return this.loadFromIndexedDb();
    }
    if (stored.length === 0 && !this.importDone()) {
      const local = await this.readIndexedDbRows();
      for (const row of local) {
        await this.native.podcastSub(
          {
            feed_url: row.feedUrl,
            podcast_id: row.id,
            title: row.title,
            author: row.author ?? null,
            image: row.image ?? null,
            description: row.description ?? null,
            subscribed_at: row.subscribedAt,
          },
          this.profiles.activeProfileId(),
        );
      }
      this.markImportDone();
      if (local.length > 0) {
        stored = (await this.native.podcastsList(this.profiles.activeProfileId())) ?? [];
      }
    }
    return stored.map((r) => this.fromStore(r));
  }

  private async loadFromIndexedDb(): Promise<LocalPodcastSubscription[]> {
    return this.readIndexedDbRows();
  }

  private async readIndexedDbRows(): Promise<LocalPodcastSubscription[]> {
    try {
      const db = await this.openDb();
      const rows = await new Promise<LocalPodcastSubscription[]>((resolve, reject) => {
        const tx = db.transaction(LocalPodcastSubscriptionService.STORE, 'readonly');
        const req = tx.objectStore(LocalPodcastSubscriptionService.STORE).getAll();
        req.onsuccess = () => resolve(req.result as LocalPodcastSubscription[]);
        req.onerror = () => reject(req.error);
      });
      db.close();
      return rows;
    } catch {
      return [];
    }
  }

  private fromStore(row: PodcastSubscriptionRow): LocalPodcastSubscription {
    return {
      id: row.podcast_id,
      feedUrl: row.feed_url,
      title: row.title,
      author: row.author ?? undefined,
      image: row.image ?? undefined,
      description: row.description ?? undefined,
      subscribedAt: row.subscribed_at,
    };
  }

  private importDone(): boolean {
    try { return localStorage.getItem(LocalPodcastSubscriptionService.IMPORTED_KEY) === '1'; } catch { return true; }
  }

  private markImportDone(): void {
    try { localStorage.setItem(LocalPodcastSubscriptionService.IMPORTED_KEY, '1'); } catch { /* ignore */ }
  }

  // ---- IndexedDB plumbing (shared 'thedorey-local-media' DB) -------------

  private async openDb(): Promise<IDBDatabase> {
    const db = await this.db.open();
    if (!db || !this.db.hasStore(db, LocalPodcastSubscriptionService.STORE)) {
      db?.close();
      throw new Error('Local podcast storage is unavailable in this browser');
    }
    return db;
  }

  private async put(row: LocalPodcastSubscription): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LocalPodcastSubscriptionService.STORE, 'readwrite');
      tx.objectStore(LocalPodcastSubscriptionService.STORE).put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  private async deleteBy(feedUrl: string): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LocalPodcastSubscriptionService.STORE, 'readwrite');
      tx.objectStore(LocalPodcastSubscriptionService.STORE).delete(feedUrl);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }
}
