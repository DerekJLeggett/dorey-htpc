import { Injectable } from '@angular/core';

/**
 * Ask the browser to make origin storage persistent so recordings and
 * offline caches are never evicted under disk pressure. Best-effort: the
 * promise resolves false when the UA denies (e.g. no engagement yet) or the
 * API is missing; callers proceed either way.
 *
 * Called automatically before the first OPFS write in each media service
 * (radio recording, podcast cache, IPTV recording) — the user no longer has
 * to find the Settings toggle first.
 */
@Injectable({ providedIn: 'root' })
export class StoragePersistService {
  private requested = false;

  async requestOnce(): Promise<boolean> {
    if (this.requested) { return true; }
    try {
      if (!navigator.storage?.persist) { return false; }
      if (await navigator.storage.persisted()) {
        this.requested = true;
        return true;
      }
      const granted = await navigator.storage.persist();
      this.requested = granted;
      return granted;
    } catch {
      return false;
    }
  }
}
