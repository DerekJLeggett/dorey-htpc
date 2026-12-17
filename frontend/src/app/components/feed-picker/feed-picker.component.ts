import { Component, ChangeDetectionStrategy, computed, input, output, signal } from '@angular/core';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';

/** One subscribed feed as the picker renders it (URL-keyed, jar-free). */
export interface PickerFeed {
  /** Primary key: the feed URL. */
  id: string;
  title: string;
  logoUrl?: string;
  description?: string;
}

export type FeedPickerVariant = 'sidebar' | 'bar';

/**
 * Shared feed picker used by the RSS reader.
 *
 * Renders the user's feed subscriptions in two layouts driven by the same data:
 * - `sidebar`: a searchable vertical list (desktop/tablet).
 * - `bar`: a compact horizontal chip strip (phones, where the sidebar is hidden).
 *
 * State is owned here (search filter, active highlight, loading/error/empty
 * states); selection is emitted for the parent to act on. Feeds are keyed by
 * their URL — the local subscription store's primary key — not by a numeric
 * backend id.
 */
@Component({
  selector: 'app-feed-picker',
  imports: [ProxiedArtworkDirective],
  templateUrl: './feed-picker.component.html',
  styleUrl: './feed-picker.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FeedPickerComponent {
  /** Full list of subscribed feeds (unfiltered). */
  readonly feeds = input<PickerFeed[]>([]);
  readonly loading = input(false);
  readonly error = input<string | null>(null);
  readonly activeId = input<string | null>(null);
  readonly variant = input<FeedPickerVariant>('sidebar');

  readonly feedSelected = output<string>();
  readonly retryRequested = output<void>();

  readonly searchQuery = signal('');
  readonly skeletonRows = [1, 2, 3, 4, 5, 6];

  readonly filteredFeeds = computed(() => {
    const query = this.searchQuery().trim().toLowerCase();
    if (!query) {
      return this.feeds();
    }
    return this.feeds().filter(
      (feed) =>
        (feed.title || '').toLowerCase().includes(query) ||
        (feed.description || '').toLowerCase().includes(query)
    );
  });

  onSearchInput(event: Event): void {
    this.searchQuery.set((event.target as HTMLInputElement).value);
  }

  initials(name?: string): string {
    if (!name) return '?';
    return name.trim().slice(0, 2).toUpperCase();
  }
}
