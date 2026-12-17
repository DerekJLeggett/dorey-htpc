import { Injectable } from '@angular/core';

/**
 * Single owner of the shared `thedorey-local-media` IndexedDB.
 *
 * History: five services each had a private openDb() whose upgrade handlers
 * drifted — e.g. none created `podcast-subscriptions`, so whichever service
 * first created the DB left it permanently missing that store, and re-opening
 * at the same version never re-fires onupgradeneeded. This module is the one
 * canonical schema: every store is created idempotently in every upgrade, and
 * the version lives here alone.
 *
 * Opening strategy (v2 of this module):
 *   1. Open WITHOUT a version. Works against a DB at any current version —
 *      never throws VersionError when a stale app bundle meets a newer DB
 *      (the failure mode that killed feeds + podcasts after the v4 bump).
 *      A brand-new DB fires upgrade 0→1; the handler creates the full schema.
 *   2. After open, if any store is missing (e.g. a legacy v3 DB created by
 *      one of the old drifted handlers), close and reopen at
 *      LOCAL_MEDIA_DB_VERSION so the upgrade creates it — retrying through
 *      `onblocked` while other tabs/connections still hold the old version.
 *
 * Adding a store:
 *   1. Add it to STORES below.
 *   2. Bump DB_VERSION by 1.
 *   3. Import { openLocalMediaDb } — never write your own indexedDB.open.
 */

export const LOCAL_MEDIA_DB_NAME = 'thedorey-local-media';

/** v4: reconciled shared schema — adds the missing `podcast-subscriptions`
 * store for DBs created earlier by another service's opener. */
export const LOCAL_MEDIA_DB_VERSION = 4;

export const LOCAL_MEDIA_STORES = {
  feedSubscriptions: 'feed-subscriptions',
  radioRecordings: 'radio-recordings',
  podcastEpisodes: 'podcast-episodes',
  podcastPositions: 'podcast-positions',
  podcastSubscriptions: 'podcast-subscriptions',
  iptvSchedules: 'iptv-schedules',
  iptvSeries: 'iptv-series',
} as const;

/** Store definitions: keyPath + optional indexes. */
const STORE_DEFS: Record<string, { keyPath: string; indexes?: string[] }> = {
  [LOCAL_MEDIA_STORES.feedSubscriptions]: { keyPath: 'feedUrl' },
  [LOCAL_MEDIA_STORES.radioRecordings]: { keyPath: 'id', indexes: ['stationUuid', 'createdAt'] },
  [LOCAL_MEDIA_STORES.podcastEpisodes]: { keyPath: 'id', indexes: ['cachedAt'] },
  [LOCAL_MEDIA_STORES.podcastPositions]: { keyPath: 'id' },
  [LOCAL_MEDIA_STORES.podcastSubscriptions]: { keyPath: 'feedUrl', indexes: ['id'] },
  [LOCAL_MEDIA_STORES.iptvSchedules]: { keyPath: 'id', indexes: ['status', 'startTimeMs'] },
  [LOCAL_MEDIA_STORES.iptvSeries]: { keyPath: 'key' },
};

const ALL_STORE_NAMES = Object.keys(STORE_DEFS);

function hasAllStores(db: IDBDatabase): boolean {
  for (const name of ALL_STORE_NAMES) {
    if (!db.objectStoreNames.contains(name)) { return false; }
  }
  return true;
}

function createMissingStores(db: IDBDatabase): void {
  for (const [name, def] of Object.entries(STORE_DEFS)) {
    if (db.objectStoreNames.contains(name)) { continue; }
    const store = db.createObjectStore(name, { keyPath: def.keyPath });
    for (const idx of def.indexes ?? []) {
      store.createIndex(idx, idx);
    }
  }
}

const OPEN_TIMEOUT_MS = 10_000;
const BLOCKED_RETRY_DELAY_MS = 500;
const BLOCKED_MAX_RETRIES = 20;

/**
 * Open the shared local-media DB, creating/upgrading the full schema as
 * needed. Resolve-with-null (and close any opened handle) on error so callers
 * can degrade gracefully.
 */
export function openLocalMediaDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (db: IDBDatabase | null) => {
      if (settled) { return; }
      settled = true;
      resolve(db);
    };

    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(LOCAL_MEDIA_DB_NAME);
    } catch {
      done(null);
      return;
    }

    // Version-less open of a brand-new DB fires 0→1; create the full schema.
    let created = false;
    req.onupgradeneeded = (e) => {
      if (e.oldVersion === 0) { created = true; }
      createMissingStores(req.result);
    };

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      done(null);
    }, OPEN_TIMEOUT_MS);

    req.onsuccess = () => {
      clearTimeout(timer);
      const db = req.result;
      if (timedOut) {
        db.close();
        return;
      }
      // Let future version upgrades from other tabs proceed; our per-operation
      // open/close pattern re-establishes connections constantly.
      db.onversionchange = () => db.close();

      if (hasAllStores(db) && !created) {
        done(db);
        return;
      }
      // Either a legacy DB (pre-canonical schema) missing stores, or a DB we
      // just created at version 1: reopen at the canonical target version to
      // run the repair/normalize upgrade. We observed an equal-or-lower
      // version, so this cannot throw VersionError.
      db.close();
      repairUpgrade().then(done);
    };
    req.onerror = () => {
      clearTimeout(timer);
      req.result?.close();
      done(null);
    };
  });
}

/** Versioned repair open, retrying while blocked by old-version connections. */
function repairUpgrade(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let attempts = 0;
    const attempt = () => {
      attempts += 1;
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(LOCAL_MEDIA_DB_NAME, LOCAL_MEDIA_DB_VERSION);
      } catch {
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => createMissingStores(req.result);
      req.onblocked = () => {
        // Another tab holds an old-version connection. Wait it out; its
        // onversionchange handler (or tab close) releases us.
        setTimeout(() => {
          if (attempts < BLOCKED_MAX_RETRIES) { attempt(); } else { resolve(null); }
        }, BLOCKED_RETRY_DELAY_MS);
      };
      let timedOut = false;
      const kill = setTimeout(() => { timedOut = true; }, BLOCKED_RETRY_DELAY_MS * BLOCKED_MAX_RETRIES);
      req.onsuccess = () => {
        clearTimeout(kill);
        const db = req.result;
        if (timedOut) {
          db.close();
          resolve(null);
          return;
        }
        db.onversionchange = () => db.close();
        if (hasAllStores(db)) {
          resolve(db);
        } else {
          // Already at/above target yet incomplete — cannot upgrade further
          // without a schema bump. Hand the connection back anyway: stores
          // that DO exist keep working, per-service guards produce targeted
          // errors for the missing ones.
          console.warn('[local-media-db] stores incomplete at current version; bump DB_VERSION');
          resolve(db);
        }
      };
      req.onerror = () => {
        req.result?.close();
        resolve(null);
      };
    };
    attempt();
  });
}

/** True when the store exists on the given connection. */
export function hasStore(db: IDBDatabase, store: string): boolean {
  return db.objectStoreNames.contains(store);
}

/**
 * Angular-injectable façade over the shared opener so services can keep
 * constructor injection patterns and specs can mock the DB layer uniformly.
 */
@Injectable({ providedIn: 'root' })
export class LocalMediaDbService {
  /** Resolve the shared DB, or null when unavailable (private mode, blocked…). */
  open(): Promise<IDBDatabase | null> {
    return openLocalMediaDb();
  }

  hasStore(db: IDBDatabase, store: string): boolean {
    return hasStore(db, store);
  }
}
