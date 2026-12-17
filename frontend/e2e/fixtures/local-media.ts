import type { Page } from '@playwright/test';

/**
 * Seeds the app's shared IndexedDB (`thedorey-local-media` — the single
 * local-store schema owned by src/app/services/local-media-db.ts) before any
 * app code runs.
 *
 * The local-first services (podcast subscriptions, radio recordings, feed
 * subscriptions, IPTV schedules) read from IndexedDB, not from HTTP APIs, so
 * page.route mocks cannot provide their data. This helper creates the same
 * stores/keys the app's version-4 schema defines (so the app's own open
 * succeeds without an upgrade) and fills the requested stores.
 *
 * The init script runs at document_start, so its `indexedDB.open` is requested
 * before the Angular bundle's — IndexedDB orders transactions by creation, and
 * the app's readonly transactions are created after the seed's readwrite ones,
 * which guarantees the app observes the seeded rows (no race).
 */

const DB_NAME = 'thedorey-local-media';
const DB_VERSION = 4;

/** Mirrors STORE_DEFS in local-media-db.ts. Keep in sync. */
const STORES: Array<{ name: string; keyPath: string; indexes?: string[] }> = [
  { name: 'feed-subscriptions', keyPath: 'feedUrl' },
  { name: 'radio-recordings', keyPath: 'id', indexes: ['stationUuid', 'createdAt'] },
  { name: 'podcast-episodes', keyPath: 'id', indexes: ['cachedAt'] },
  { name: 'podcast-positions', keyPath: 'id' },
  { name: 'podcast-subscriptions', keyPath: 'feedUrl', indexes: ['id'] },
  { name: 'iptv-schedules', keyPath: 'id', indexes: ['status', 'startTimeMs'] },
  { name: 'iptv-series', keyPath: 'key' },
];

type StoreDef = { name: string; keyPath: string; indexes?: string[] };

export async function seedLocalMedia(page: Page, data: Record<string, Array<Record<string, unknown>>>): Promise<void> {
  await page.addInitScript(
    ({ dbName, dbVersion, stores, rows }) => {
      const openReq = indexedDB.open(dbName, dbVersion);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        for (const def of stores) {
          if (db.objectStoreNames.contains(def.name)) { continue; }
          const store = db.createObjectStore(def.name, { keyPath: def.keyPath });
          for (const index of def.indexes ?? []) {
            store.createIndex(index, index);
          }
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const names = Object.keys(rows);
        if (names.length === 0) {
          db.close();
          return;
        }
        const tx = db.transaction(names, 'readwrite');
        for (const name of names) {
          const store = tx.objectStore(name);
          for (const row of rows[name]) {
            store.put(row);
          }
        }
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
        tx.onabort = () => db.close();
      };
      openReq.onerror = () => { /* let the app surface its own storage error */ };
    },
    { dbName: DB_NAME, dbVersion: DB_VERSION, stores: STORES as StoreDef[], rows: data },
  );
}
