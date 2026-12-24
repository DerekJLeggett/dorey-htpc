import { Component, OnInit, signal, inject, ChangeDetectionStrategy } from '@angular/core';
import { FeedItem } from '../../services/feed-content.service';
import { LocalFeedSubscriptionService } from '../../services/local-feed-subscription.service';
import { FeedBriefingService } from '../../services/feed-briefing.service';
import { FeedPickerComponent } from '../feed-picker/feed-picker.component';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { SubscriptionFeedViewComponent } from './subscription-feed-view.component';
import { RssReaderStateService } from '../../services/rss-reader-state';
@Component({
  selector: 'app-subscriptions',
  imports: [SubscriptionFeedViewComponent, FeedPickerComponent, ProxiedArtworkDirective],
  templateUrl: './subscriptions.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./subscriptions.component.css']
})
export class SubscriptionsComponent implements OnInit {
  activeFeedId = signal<string | null>(null);
  /** Kept for the feed-view's articleSelected wiring; reading now happens
   *  in place via the expandable article cards (no side reader pane). */
  selectedArticle = signal<FeedItem | null>(null);
  activeFeedChannelTitle = signal<string | null>(null);
  activeFeedChannelLogo = signal<string | null>(null);

  /** Local subscription store (IndexedDB in browsers; SQLite in the shell). */
  private localSubs = inject(LocalFeedSubscriptionService);
  /** Where the reader was, so the in-app viewer's Back puts it back there. */
  private readonly readerState = inject(RssReaderStateService);
  /**
   * Only for the locale handshake: the shell writes this page's per-feed
   * summaries on its own schedule, and it needs the UI language (and country)
   * before it writes one in the wrong language.
   */
  private briefings = inject(FeedBriefingService);

  subscriptions = signal<
    Array<{ id: string; feedUrl: string; title: string; logoUrl?: string; description?: string }>
  >([]);
  loading = signal(false);
  error = signal<string | null>(null);

  ngOnInit() {
    void this.briefings.syncLocale();
    void this.loadSubscriptions().then(() => this.restoreReader());
  }

  loadSubscriptions(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    return this.localSubs.refresh().then(() => {
      this.subscriptions.set(
        this.localSubs.subscriptions().map((s) => ({
          id: s.feedUrl,
          feedUrl: s.feedUrl,
          title: s.title,
          logoUrl: s.logoUrl,
          description: s.description,
        })),
      );
      this.loading.set(false);
    }).catch(() => {
      this.error.set('Failed to load subscriptions');
      this.loading.set(false);
    });
  }

  /**
   * Put the reader back where it was after the in-app viewer took the screen.
   *
   * Only a feed this profile still has is accepted: an id remembered from a
   * subscription that has since been removed leaves the page exactly as it
   * opens on its own, rather than picking nothing.
   */
  private restoreReader(): void {
    const remembered = this.readerState.feedId();
    if (this.activeFeedId() || !remembered) {
      return;
    }
    if (this.subscriptions().some((feed) => feed.feedUrl === remembered)) {
      this.selectFeed(remembered);
    }
  }

  selectFeed(feedUrl: string) {
    this.activeFeedId.set(feedUrl);
    this.readerState.rememberFeed(feedUrl);
    this.selectedArticle.set(null);
    this.activeFeedChannelTitle.set(null);
    this.activeFeedChannelLogo.set(null);
  }

  onChannelInfoLoaded(info: { title: string | null; logo: string | null }) {
    this.activeFeedChannelTitle.set(info.title);
    this.activeFeedChannelLogo.set(info.logo);
  }

  activeFeedTitle(): string | null {
    return this.subscriptions().find(f => f.feedUrl === this.activeFeedId())?.title || null;
  }
}
