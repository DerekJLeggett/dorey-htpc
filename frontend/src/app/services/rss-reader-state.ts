import { Injectable, signal } from '@angular/core';

/**
 * Where the RSS reader was, so the app can put a person back there.
 *
 * A link in an article left the app on a ROUTE (when `/external` still existed:
 * the app stayed mounted, so Back was a press instead of a lost window). The
 * route change unmounted the reader, and the
 * feed and the expanded article are component state, so Back landed on
 * `/subscriptions` with no feed picked: the app came back, the thing being read
 * did not (bench media-box 2026-11-16).
 *
 * Deliberately in MEMORY, not `localStorage`: this answers "where was I a press
 * ago", and a browser tab reopened tomorrow should open the reader, not last
 * night's article. Nothing is fetched from it — the pages still read their own
 * data and only accept a remembered id they can actually find — so a stale id
 * costs one ignored comparison.
 */
@Injectable({ providedIn: 'root' })
export class RssReaderStateService {
  /** The feed the reader had open, or null when none was picked. */
  readonly feedId = signal<string | null>(null);
  /** The article expanded in that feed, or null when none was. */
  readonly articleLink = signal<string | null>(null);

  /**
   * The feed the person picked. Picking a DIFFERENT feed forgets the article:
   * an expanded card belongs to the list it came from.
   */
  rememberFeed(id: string | null): void {
    if (this.feedId() !== id) {
      this.articleLink.set(null);
    }
    this.feedId.set(id);
  }

  /** The article opened (or collapsed) in place. */
  rememberArticle(link: string | null): void {
    this.articleLink.set(link);
  }
}
