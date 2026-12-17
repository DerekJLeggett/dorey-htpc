import { Injectable, inject, signal, effect } from '@angular/core';

import { LocalMediaDbService, LOCAL_MEDIA_STORES } from './local-media-db';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';

/**
 * RSS feed subscriptions.
 *
 * Storage is server-first: when the media server store is reachable (desktop
 * shell or a LAN client through the /__lan bridge) rows live in the server's
 * SQLite store scoped to the active user profile — shared across every
 * device on the LAN. Plain browsers without the bridge keep the IndexedDB
 * fallback (per-browser). Pre-store IndexedDB rows are imported into the
 * active profile once, the first time the store is reachable.
 *
 * Feed content itself is fetched at read time (see BrowserFeedContentService);
 * only subscription rows persist here.
 */
export interface LocalFeedSubscription {
  /** Primary key: normalized feed URL. */
  feedUrl: string;
  title: string;
  /** Logo/website URL if discovered from the feed. */
  siteUrl?: string;
  logoUrl?: string;
  description?: string;
  subscribedAt: string;
  /** ISO timestamp of last successful refresh (informational). */
  lastFetchedAt?: string;
  /** ISO timestamp of the newest item seen — powers unread counts. */
  latestItemDate?: string;
  /** ISO timestamp of the user's last read of this feed. */
  lastReadAt?: string;
}

/** Server store row shape (Rust `FeedSubscription`, snake_case). */
interface FeedSubscriptionRow {
  feed_url: string;
  title: string;
  site_url: string | null;
  logo_url: string | null;
  description: string | null;
  subscribed_at: string;
  last_fetched_at: string | null;
  latest_item_date: string | null;
  last_read_at: string | null;
}

@Injectable({ providedIn: 'root' })
export class LocalFeedSubscriptionService {
  private static readonly STORE = LOCAL_MEDIA_STORES.feedSubscriptions;
  private static readonly LEGACY_KEY = 'local_feed_subscriptions';
  /** One-time IndexedDB → server-store import flag (per browser). */
  private static readonly IMPORTED_KEY = 'feed_subs_server_imported';

  private readonly db = inject(LocalMediaDbService);
  private readonly native = inject(NativeMediaService);
  private readonly profiles = inject(ProfileService);

  readonly subscriptions = signal<LocalFeedSubscription[]>([]);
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
    feedUrl: string;
    title: string;
    siteUrl?: string;
    logoUrl?: string;
    description?: string;
  }): Promise<void> {
    const key = this.normalize(input.feedUrl);
    if (!key) { throw new Error('Empty feed URL'); }
    if (this.isSubscribed(key)) { return; } // idempotent
    const row: LocalFeedSubscription = {
      ...input,
      feedUrl: key,
      title: input.title || key,
      subscribedAt: new Date().toISOString(),
    };
    if (this.serverBacked) {
      const ok = await this.native.feedSub(
        {
          feed_url: row.feedUrl,
          title: row.title,
          site_url: row.siteUrl ?? null,
          logo_url: row.logoUrl ?? null,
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
    const key = this.normalize(feedUrl);
    if (this.serverBacked) {
      const ok = await this.native.feedUnsub(key, this.profiles.activeProfileId());
      if (!ok) { throw new Error('Could not remove the subscription on the media server'); }
      await this.load();
      return;
    }
    await this.delete(key);
    await this.load();
  }

  isSubscribed(feedUrl: string): boolean {
    const key = this.normalize(feedUrl);
    return this.subscriptions().some((s) => s.feedUrl === key);
  }

  async markRead(feedUrl: string): Promise<void> {
    const key = this.normalize(feedUrl);
    const now = new Date().toISOString();
    if (this.serverBacked) {
      await this.native.feedMarkRead(key, now, this.profiles.activeProfileId());
      await this.load();
      return;
    }
    const row = await this.get(key);
    if (!row) { return; }
    row.lastReadAt = now;
    await this.put(row);
    await this.load();
  }

  /** Update newest-seen item date (+ optional metadata) after a refresh. */
  async recordLatestItem(feedUrl: string, latestItemDate?: string): Promise<void> {
    const key = this.normalize(feedUrl);
    const now = new Date().toISOString();
    if (this.serverBacked) {
      await this.native.feedRecordLatest(key, latestItemDate ?? null, now, this.profiles.activeProfileId());
      await this.load();
      return;
    }
    const row = await this.get(key);
    if (!row) { return; }
    if (latestItemDate) { row.latestItemDate = latestItemDate; }
    row.lastFetchedAt = now;
    await this.put(row);
    await this.load();
  }

  /** True when the feed has items newer than the user's last read. */
  isUnread(sub: LocalFeedSubscription): boolean {
    if (!sub.latestItemDate) { return false; }
    if (!sub.lastReadAt) { return true; }
    return new Date(sub.latestItemDate) > new Date(sub.lastReadAt);
  }

  /** Re-read subscriptions from storage (UI refresh entry point). */
  async refresh(): Promise<void> {
    await this.load();
  }

  // ---- Loading (server-first, IndexedDB fallback) -------------------------

  private async load(): Promise<void> {
    const seq = ++this.loadSeq;
    const rows = this.serverBacked ? await this.loadFromServer() : await this.loadFromIndexedDb();
    if (seq !== this.loadSeq) { return; } // superseded by a newer load
    rows.sort((a, b) => a.title.localeCompare(b.title));
    this.subscriptions.set(rows);
    this.loaded.set(true);
  }

  /**
   * Server store rows for the active profile. Falls back to IndexedDB only
   * when the store is unreachable (null) — an empty server list is a real
   * empty list, not a reason to diverge. Pre-store IndexedDB rows are
   * imported once, the first time the store is reachable and empty.
   */
  private async loadFromServer(): Promise<LocalFeedSubscription[]> {
    let stored = await this.native.feedsList(this.profiles.activeProfileId());
    if (stored === null) {
      return this.loadFromIndexedDb();
    }
    if (stored.length === 0 && !this.importDone()) {
      const local = await this.readIndexedDbRows();
      for (const row of local) {
        await this.native.feedSub(
          {
            feed_url: row.feedUrl,
            title: row.title,
            site_url: row.siteUrl ?? null,
            logo_url: row.logoUrl ?? null,
            description: row.description ?? null,
            subscribed_at: row.subscribedAt,
          },
          this.profiles.activeProfileId(),
        );
      }
      this.markImportDone();
      if (local.length > 0) {
        stored = (await this.native.feedsList(this.profiles.activeProfileId())) ?? [];
      }
    }
    return stored.map((r) => this.fromStore(r));
  }

  private async loadFromIndexedDb(): Promise<LocalFeedSubscription[]> {
    let rows = await this.readIndexedDbRows();
    // One-time import from the pre-IndexedDB localStorage prototype
    if (rows.length === 0) {
      const legacy = this.readLegacyLocalStorage();
      if (legacy.length > 0) {
        for (const row of legacy) { await this.put(row); }
        try { localStorage.removeItem(LocalFeedSubscriptionService.LEGACY_KEY); } catch { /* ignore */ }
        rows = legacy;
      }
    }
    return rows;
  }

  private async readIndexedDbRows(): Promise<LocalFeedSubscription[]> {
    try {
      return await this.getAll();
    } catch {
      return [];
    }
  }

  private fromStore(row: FeedSubscriptionRow): LocalFeedSubscription {
    return {
      feedUrl: row.feed_url,
      title: row.title,
      siteUrl: row.site_url ?? undefined,
      logoUrl: row.logo_url ?? undefined,
      description: row.description ?? undefined,
      subscribedAt: row.subscribed_at,
      lastFetchedAt: row.last_fetched_at ?? undefined,
      latestItemDate: row.latest_item_date ?? undefined,
      lastReadAt: row.last_read_at ?? undefined,
    };
  }

  private importDone(): boolean {
    try { return localStorage.getItem(LocalFeedSubscriptionService.IMPORTED_KEY) === '1'; } catch { return true; }
  }

  private markImportDone(): void {
    try { localStorage.setItem(LocalFeedSubscriptionService.IMPORTED_KEY, '1'); } catch { /* ignore */ }
  }

  private readLegacyLocalStorage(): LocalFeedSubscription[] {
    try {
      const raw = localStorage.getItem(LocalFeedSubscriptionService.LEGACY_KEY);
      return raw ? (JSON.parse(raw) as LocalFeedSubscription[]) : [];
    } catch { return []; }
  }

  private normalize(url: string): string {
    return (url ?? '').trim();
  }

  // ---- IndexedDB plumbing (shared 'thedorey-local-media' DB) -------------

  private openDb(): Promise<IDBDatabase> {
    return this.db.open().then((db) => {
      if (!db || !this.db.hasStore(db, LocalFeedSubscriptionService.STORE)) {
        db?.close();
        throw new Error('Local feed storage is unavailable in this browser');
      }
      return db;
    });
  }

  private async getAll(): Promise<LocalFeedSubscription[]> {
    const db = await this.openDb();
    const rows = await new Promise<LocalFeedSubscription[]>((resolve, reject) => {
      const tx = db.transaction(LocalFeedSubscriptionService.STORE, 'readonly');
      const req = tx.objectStore(LocalFeedSubscriptionService.STORE).getAll();
      req.onsuccess = () => resolve(req.result as LocalFeedSubscription[]);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return rows;
  }

  private async get(key: string): Promise<LocalFeedSubscription | null> {
    const db = await this.openDb();
    const row = await new Promise<LocalFeedSubscription | null>((resolve, reject) => {
      const tx = db.transaction(LocalFeedSubscriptionService.STORE, 'readonly');
      const req = tx.objectStore(LocalFeedSubscriptionService.STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return row;
  }

  private async put(row: LocalFeedSubscription): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LocalFeedSubscriptionService.STORE, 'readwrite');
      tx.objectStore(LocalFeedSubscriptionService.STORE).put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  private async delete(key: string): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LocalFeedSubscriptionService.STORE, 'readwrite');
      tx.objectStore(LocalFeedSubscriptionService.STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }
}
