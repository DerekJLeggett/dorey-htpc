import { test, type Page } from '@playwright/test';

/**
 * Seeds the browser's OPFS directory `iptv-recordings/` — the store behind
 * LocalIptvRecordingsService (files written by WebCodecsHlsRecordingService).
 *
 * OPFS is async-only, so seeding cannot run as an init script: the recordings
 * component lists the directory during bootstrap and would race the writes.
 * Instead the home route is loaded first (same origin — OPFS is origin-bound),
 * files are written via page.evaluate, and the caller navigates afterwards so
 * the component's initial refresh() observes the seeded files.
 *
 * File names carry the metadata (recording-filename.util.ts):
 *   `<Show>__<Channel>_YYYYMMDD_HHMM.mp4` (legacy: `iptv-<epochMs>.mp4`).
 *
 * The write goes through a dedicated Blob-URL worker using
 * createSyncAccessHandle: WebKit (the e2e suite's webkit project) does not
 * implement createWritable() on the main thread — it fails with
 * "UnknownError: The operation failed for an unknown transient reason" —
 * while sync access handles inside workers work on every engine.
 */

/** ~100KB of placeholder bytes: enough for the duration probe to resolve to 0s. */
const FAKE_MP4_BYTES = new Uint8Array(100 * 1024);

const WORKER_SOURCE = `
self.onmessage = async (event) => {
  const { names, bytes } = event.data;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('iptv-recordings', { create: true });
    // Best-effort cleanup so expectations on file counts hold regardless of
    // run order. entries() iteration is unsupported on some engines — the
    // per-context storage isolation makes clearing redundant there.
    try {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'file') { await dir.removeEntry(name); }
      }
    } catch (cleanupError) { /* keep pre-existing files */ }
    const payload = new Uint8Array(bytes);
    for (const name of names) {
      const handle = await dir.getFileHandle(name, { create: true });
      const access = await handle.createSyncAccessHandle();
      access.write(payload, { at: 0 });
      access.truncate(payload.length);
      access.flush();
      access.close();
    }
    self.postMessage({ ok: true });
  } catch (error) {
    self.postMessage({ ok: false, error: String(error) });
  }
};
`;

/**
 * Write the given file names into OPFS (clearing the directory first).
 *
 * Playwright's WebKit build cannot write OPFS at all — even a directory
 * handle with { create: true } rejects with "UnknownError" (verified by
 * probe; main-thread createWritable, sync access handles, and worker-based
 * writes all fail the same way). The app itself hides recording features on
 * engines without OPFS write support, so tests skip (not fail) there.
 */
export async function seedOpfsFiles(page: Page, fileNames: string[]): Promise<void> {
  await page.goto('/');
  try {
    await seedViaWorker(page, fileNames);
  } catch (err) {
    if (String(err).includes('UnknownError')) {
      test.info().skip(true, 'Engine lacks OPFS write support (WebKitGTK build)');
      return;
    }
    throw err;
  }
}

async function seedViaWorker(page: Page, fileNames: string[]): Promise<void> {
  await page.evaluate(
    ({ source, names, bytes }) => {
      return new Promise<void>((resolve, reject) => {
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const worker = new Worker(url);
        worker.onmessage = (event: MessageEvent<{ ok: boolean; error?: string }>) => {
          worker.terminate();
          URL.revokeObjectURL(url);
          if (event.data.ok) {
            resolve();
          } else {
            reject(new Error(`OPFS seed failed: ${event.data.error}`));
          }
        };
        worker.onerror = (event) => {
          worker.terminate();
          URL.revokeObjectURL(url);
          reject(new Error(`OPFS seed worker error: ${event.message}`));
        };
        worker.postMessage({ names, bytes });
      });
    },
    { source: WORKER_SOURCE, names: fileNames, bytes: Array.from(FAKE_MP4_BYTES) },
  );
}
