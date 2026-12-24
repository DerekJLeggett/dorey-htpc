import { Component, Input, OnInit, OnChanges, SimpleChanges, signal, inject, Output, EventEmitter, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { SourceSynopsisComponent } from '../source-synopsis/source-synopsis.component';
import { FeedItem } from '../../services/feed-content.service';
import { BrowserFeedContentService } from '../../services/browser-feed-content.service';
import {
  FeedSummary,
  NativeMediaService,
  StoredFeedArticle,
} from '../../services/native-media.service';
import { RssReaderStateService } from '../../services/rss-reader-state';
import { ProfileService } from '../../services/profile.service';
import { LocalFeedSubscriptionService } from '../../services/local-feed-subscription.service';

@Component({
  selector: 'app-subscription-feed-view',
  standalone: true,
  imports: [CommonModule, ProxiedArtworkDirective, SourceSynopsisComponent],
  templateUrl: './subscription-feed-view.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./subscription-feed-view.component.css']
})
export class SubscriptionFeedViewComponent implements OnInit, OnChanges {
  /** Primary key of the feed to render: its URL (local subscription key). */
  @Input() feedId: string | null = null;
  @Output() articleSelected = new EventEmitter<FeedItem>();
  @Output() channelInfoLoaded = new EventEmitter<{ title: string | null; logo: string | null }>();

  feedItems = signal<FeedItem[]>([]);
  channelTitle = signal<string | null>(null);
  channelDescription = signal<string | null>(null);
  channelLogo = signal<string | null>(null);
  loading = signal(false);
  error = signal<string | null>(null);
  selectedItemLink = signal<string | null>(null);
  /** Article expanded in place (its link is the stable key). */
  expandedLink = signal<string | null>(null);
  readonly skeletons = [1, 2, 3, 4, 5, 6, 7, 8];

  private feedContentService = inject(BrowserFeedContentService);
  /** The article the reader was on, across the in-app page viewer. */
  private readonly readerState = inject(RssReaderStateService);

  /**
   * What this publication is reporting right now, written by the shell's own
   * schedule from THIS feed's stored stories (`feed_summaries`). Notes about
   * one article live in `app-source-synopsis`; this is the feed's card, the
   * same way the TV, radio and podcast pages summarize their own material.
   */
  private readonly media = inject(NativeMediaService);
  private readonly profiles = inject(ProfileService);
  private readonly localSubs = inject(LocalFeedSubscriptionService);
  readonly summary = signal<FeedSummary | null>(null);
  readonly summaryLoading = signal(false);
  readonly summaryError = signal<string | null>(null);

  /** The shell can summarize; a plain browser has no store to summarize. */
  get canSummarize(): boolean {
    return this.media.available;
  }

  ngOnInit() {
    this.loadFeedContent();
  }

  ngOnChanges(changes: SimpleChanges) {
    if (changes['feedId'] && !changes['feedId'].firstChange) {
      this.selectedItemLink.set(null);
      this.expandedLink.set(null);
      this.loadFeedContent();
    }
  }

  /**
   * Read this feed's stored summary (cheap: one IPC, no model). The shell
   * writes it on its own schedule; the reader never triggers a pass by being
   * opened.
   */
  private async loadSummary(): Promise<void> {
    this.summary.set(null);
    this.summaryError.set(null);
    const feed = this.feedId?.trim();
    if (!feed || !this.canSummarize) {
      return;
    }
    const rows = await this.media.feedSummaries(this.profiles.activeProfileId());
    this.summary.set(rows.find((row) => row.feedUrl === feed) ?? null);
  }

  /** The reader's own ask: summarize this feed now, from its stored stories. */
  async summariseNow(): Promise<void> {
    const feed = this.feedId?.trim();
    if (!feed || this.summaryLoading()) {
      return;
    }
    this.summaryLoading.set(true);
    this.summaryError.set(null);
    try {
      const row = await this.media.feedSummaryRefresh(feed, this.profiles.activeProfileId());
      if (row) {
        this.summary.set(row);
      } else {
        this.summaryError.set(
          this.media.lastInvokeError() ?? 'That feed could not be summarized right now.',
        );
      }
    } finally {
      this.summaryLoading.set(false);
    }
  }

  loadFeedContent() {
    void this.loadSummary();
    const feed = this.feedId?.trim();
    if (!feed) {
      this.feedItems.set([]);
      this.channelTitle.set(null);
      this.channelDescription.set(null);
      this.channelLogo.set(null);
      this.loading.set(false);
      this.error.set(null);
      return;
    }
    this.loading.set(true);
    this.error.set(null);
    void this.loadFeed(feed);
  }

  /** Show the shell's stored copy first; fall back to a live fetch when empty. */
  private async loadFeed(feed: string): Promise<void> {
    const stored = await this.loadStored(feed);
    if (this.feedId?.trim() !== feed) {
      return;
    }
    if (stored) {
      this.loading.set(false);
      void this.prefetchFeed(feed);
      return;
    }
    try {
      const data = await this.feedContentService.fetchFeed(feed);
      if (this.feedId?.trim() !== feed) {
        return;
      }
      this.feedItems.set(data.items || []);
      this.channelTitle.set(data.channelTitle || null);
      this.channelDescription.set(data.channelDescription || null);
      this.channelLogo.set(data.channelLogo || null);
      this.channelInfoLoaded.emit({ title: data.channelTitle || null, logo: data.channelLogo || null });
      this.restoreRememberedArticle();
      this.loading.set(false);
      void this.prefetchFeed(feed);
    } catch {
      if (this.feedId?.trim() !== feed) {
        return;
      }
      this.error.set('Failed to load feed content');
      this.loading.set(false);
    }
  }

  private async loadStored(feed: string): Promise<boolean> {
    if (!this.canSummarize || !this.media.feedArticles) {
      return false;
    }
    const rows = await this.media
      .feedArticles(feed, this.profiles.activeProfileId())
      .catch(() => [] as StoredFeedArticle[]);
    if (!rows || rows.length === 0 || this.feedId?.trim() !== feed) {
      return false;
    }
    this.applyStored(feed, rows);
    return true;
  }

  /** Fetch fresh stories from the shell in the background and show them. */
  private async prefetchFeed(feed: string): Promise<void> {
    if (!this.canSummarize || !this.media.feedArticlesRefresh) {
      return;
    }
    const profile = this.profiles.activeProfileId();
    const written = await this.media.feedArticlesRefresh(feed, profile).catch(() => null);
    if (written === null || this.feedId?.trim() !== feed) {
      return;
    }
    const rows = await this.media.feedArticles(feed, profile).catch(() => [] as StoredFeedArticle[]);
    if (!rows || rows.length === 0 || this.feedId?.trim() !== feed) {
      return;
    }
    this.applyStored(feed, rows);
  }

  private applyStored(feed: string, rows: StoredFeedArticle[]): void {
    this.feedItems.set(
      rows.map((row) => ({
        title: row.titleLocal || row.title,
        description: row.excerpt ?? '',
        link: row.link ?? '',
        pubDate: row.published ?? undefined,
        author: row.author ?? undefined,
        category: row.tags?.split(',')[0]?.trim() || undefined,
        contentEncoded: row.contentHtml ?? undefined,
        imageUrl: row.imageUrl ?? undefined,
      })),
    );
    const sub = this.localSubs.subscriptions().find((s) => s.feedUrl === feed);
    if (sub) {
      this.channelTitle.set(sub.title || null);
      this.channelDescription.set(sub.description ?? null);
      this.channelLogo.set(sub.logoUrl ?? null);
      this.channelInfoLoaded.emit({ title: sub.title || null, logo: sub.logoUrl ?? null });
    } else {
      const provider = rows[0]?.provider?.trim() || null;
      if (provider && !this.channelTitle()) {
        this.channelTitle.set(provider);
        this.channelInfoLoaded.emit({ title: provider, logo: null });
      }
    }
    this.restoreRememberedArticle();
  }

  private restoreRememberedArticle(): void {
    // The article that was open before the page viewer took the screen is
    // open again, now that the list it belongs to is here.
    const remembered = this.readerState.articleLink();
    if (remembered && this.feedItems().some((item) => item.link === remembered)) {
      this.selectedItemLink.set(remembered);
      this.expandedLink.set(remembered);
    }
  }

  selectArticle(item: FeedItem) {
    this.selectedItemLink.set(item.link);
    this.articleSelected.emit(item);
  }

  /** Expand/collapse an article in place: expanded shows the full body. */
  toggleArticle(item: FeedItem) {
    this.selectedItemLink.set(item.link);
    this.expandedLink.update((cur) => (cur === item.link ? null : item.link));
    this.readerState.rememberArticle(this.expandedLink());
    if (this.expandedLink() === item.link) {
      this.articleSelected.emit(item);
    }
  }

  /** The full article HTML for in-place reading (content:encoded wins). */
  fullBody(item: FeedItem): string {
    return item.contentEncoded || item.description || '';
  }

  excerpt(item: FeedItem): string {
    const raw = (item.description || '').replace(/<[^>]*>/g, '').trim();
    return raw.length > 160 ? raw.slice(0, 160) + '\u2026' : raw;
  }

  readingTime(item: FeedItem): number {
    const raw = (item.contentEncoded || item.description || '').replace(/<[^>]*>/g, '');
    const words = raw.trim().split(/\s+/).filter((w: string) => w.length > 0).length;
    return Math.max(1, Math.round(words / 200));
  }

  /** "2h ago" for the summary's own millisecond stamp (templates cannot build a Date). */
  summaryWhen(ms: number): string {
    return ms > 0 ? this.relativeDate(new Date(ms).toISOString()) : '';
  }

  relativeDate(dateStr?: string): string {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const diff = Date.now() - d.getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 7) return `${days}d ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
}
