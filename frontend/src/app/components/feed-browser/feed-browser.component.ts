import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectionStrategy,
  signal,
  computed,
  inject,
} from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { FeedMetadata } from '../../models/feed-metadata.model';
import { FeedMetadataService } from '../../services/feed-metadata.service';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { SubscriptionsComponent } from '../subscriptions/subscriptions.component';
import { UiStateService } from '../../services/ui-state.service';
import { LocalFeedSubscriptionService } from '../../services/local-feed-subscription.service';
import type { FeedItem } from '../../services/feed-content.service';

import { NativeMediaService } from '../../services/native-media.service';

interface Toast { message: string; type: 'success' | 'error'; }
type QuickFilterId = 'all' | 'subscribed' | 'with-logo' | 'error';

@Component({
  selector: 'app-feed-browser',
  standalone: true,
  imports: [CommonModule, FormsModule, DatePipe, SubscriptionsComponent, ProxiedArtworkDirective],
  templateUrl: './feed-browser.component.html',
  styleUrls: ['./feed-browser.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FeedBrowserComponent implements OnInit, OnDestroy {

  // ── Services ──────────────────────────────────────────────
  private feedService        = inject(FeedMetadataService);
  // Feed fetch rides the native bridge (plugin-http on desktop): CORS-free
  // and cookie-free — the webview jar otherwise accumulates 3rd-party
  // tracking cookies from feed hosts and re-sends them on every fetch.
  private bridge             = inject(NativeBridgeService);
  private localFeedSubs = inject(LocalFeedSubscriptionService);
  /**
   * No shell behind this page: the feed catalogue is a snapshot that SHIPS
   * INSIDE the app (the retired central API is gone), so a browser tab has none
   * to browse. The empty state then says which source is missing instead of
   * telling the reader to adjust filters that were never the problem.
   */
  protected readonly shellless = !inject(NativeMediaService).available;
  uiState                    = inject(UiStateService);
  viewingFeedId              = signal<number | null>(null);

  // ── State ─────────────────────────────────────────────────
  feeds            = signal<FeedMetadata[]>([]);
  loading          = signal(false);
  error            = signal<string | null>(null);
  categories       = signal<{ id: number; name: string }[]>([]);
  selectedCategory = signal<{ id: number; name: string } | null>(null);
  searchQuery      = signal('');
  viewStyle        = signal<'grid' | 'list'>('grid');
  /** Page view: the user's subscribed feeds reader (where every visit
   *  starts) or the discovery catalog. Mirrors the radio/TV lineup pattern;
   *  the browse choice is per-session, never restored. */
  pageView         = signal<'mine' | 'browse'>('mine');
  activeFilter     = signal<QuickFilterId>('all');
  toast            = signal<Toast | null>(null);
  viewMode         = signal<'all' | 'logos' | 'category' | 'search'>('all');

  skeletons = Array.from({ length: 12 });

  stats = signal<{ total: number; withLogos: number; byStatus: { [key: string]: number } }>(
    { total: 0, withLogos: 0, byStatus: {} }
  );

  quickFilters: { id: QuickFilterId; label: string }[] = [
    { id: 'all',        label: 'All' },
    { id: 'subscribed', label: 'Subscribed' },
    { id: 'with-logo',  label: 'Has Artwork' },
    { id: 'error',      label: 'Errors' },
  ];

  private toastTimer?: ReturnType<typeof setTimeout>;

  // ── Computed ──────────────────────────────────────────────
  subscribedCount = computed(() =>
    this.feeds().filter(f => this.isSubscribed(f)).length
  );

  displayedFeeds = computed(() => {
    let feeds = this.feeds();

    // Quick filter
    switch (this.activeFilter()) {
      case 'subscribed': feeds = feeds.filter(f => this.isSubscribed(f)); break;
      case 'with-logo':  feeds = feeds.filter(f => !!f.logoUrl); break;
      case 'error':      feeds = feeds.filter(f => f.fetchStatus === 'error'); break;
    }

    // Category (only if not already fetched from backend)
    if (this.viewMode() !== 'category') {
      const cat = this.selectedCategory();
      if (cat) feeds = feeds.filter(f => f.categoryId === cat.id);
    }

    // Search
    const q = this.searchQuery().toLowerCase();
    if (q) {
      feeds = feeds.filter(f =>
        f.feedTitle?.toLowerCase().includes(q) ||
        f.feedDescription?.toLowerCase().includes(q) ||
        f.feedUrl?.toLowerCase().includes(q)
      );
    }

    return feeds;
  });

  // ── Lifecycle ─────────────────────────────────────────────
  ngOnInit() {
    // The subscriptions reader (default view) loads its own feeds; skip the
    // discovery catalog fetch when it isn't shown.
    if (this.pageView() === 'browse') {
      this.loadCategories();
      this.loadAllFeeds();
    }
    this.loadStats();
  }

  /**
   * Fallback when GET /api/feeds/stats is unavailable (400/404 on backends
   * without the endpoint): derive the same numbers from the page list.
   * Keeps the hero stat consistent with the cards the user can see instead
   * of sticking at "0 FEEDS".
   */
  private applyDerivedStats(): void {
    const feeds = this.feeds();
    if (feeds.length > 0) {
      this.stats.set({
        total: feeds.length,
        withLogos: feeds.filter(f => !!f.logoUrl).length,
        byStatus: feeds.reduce<{ [key: string]: number }>((acc, f) => {
          const status = f.fetchStatus || 'unknown';
          acc[status] = (acc[status] ?? 0) + 1;
          return acc;
        }, {}),
      });
    }
  }

  // ── Data loading ──────────────────────────────────────────
  ngOnDestroy() {
    if (this.toastTimer) clearTimeout(this.toastTimer);
  }

  // ── Data loading ──────────────────────────────────────────
  statsLoaded = false;

  loadStats() {
    this.feedService.getStats().subscribe({
      next: (s) => {
        this.statsLoaded = true;
        this.stats.set({ total: s.totalFeeds, withLogos: s.feedsWithLogos, byStatus: s.byStatus });
      },
      error: () => {
        // Backends without GET /api/feeds/stats used to 400 here, leaving the
        // hero stuck at "0 FEEDS" even with a full catalog. Derive the numbers
        // from the page list — the stat must never contradict the cards the
        // user can actually see.
        this.statsLoaded = false;
        this.applyDerivedStats();
      },
    });
  }

  loadCategories() {
    this.feedService.getAllCategories().subscribe({
      next: (categories: any[]) => {
        if (Array.isArray(categories) && categories.length && typeof categories[0] === 'object' && 'id' in categories[0]) {
          this.categories.set(categories.map(c => ({ id: c.id, name: c.name })));
        } else {
          const unique = new Set<string>();
          categories.forEach(cat => {
            const s = typeof cat === 'string' ? cat : String(cat?.category ?? '');
            s.split(',').forEach(c => { const t = c.trim(); if (t) unique.add(t); });
          });
          this.categories.set(Array.from(unique).map((name, idx) => ({ id: idx, name })));
        }
      },
      error: () => this.error.set('Failed to load categories'),
    });
  }

  /** Switch page view (reader / catalog). On first entry the catalog loads
   *  lazily. */
  setPageView(view: 'mine' | 'browse'): void {
    this.pageView.set(view);
    if (view === 'browse' && this.feeds().length === 0) {
      this.loadCategories();
      this.loadAllFeeds();
    }
  }

  loadAllFeeds() {
    this.loading.set(true);
    this.error.set(null);
    this.viewMode.set('all');
    this.feedService.getAllFeeds(0, 500).subscribe({
      next: (response) => {
        this.feeds.set(response.feeds.map(f => this.fixDate(f)));
        this.loading.set(false);
        if (!this.statsLoaded) this.applyDerivedStats();
      },
      error: () => {
        this.error.set('Failed to load feeds');
        this.loading.set(false);
      },
    });
  }

  loadFeedsWithLogos() {
    this.loading.set(true);
    this.error.set(null);
    this.viewMode.set('logos');
    this.feedService.getFeedsWithLogos().subscribe({
      next: (feeds) => { this.feeds.set(feeds.map(f => this.fixDate(f))); this.loading.set(false); if (!this.statsLoaded) this.applyDerivedStats(); },
      error: () => { this.error.set('Failed to load feeds'); this.loading.set(false); },
    });
  }

  private fixDate(feed: FeedMetadata): FeedMetadata {
    if (feed.lastFetched && typeof feed.lastFetched === 'string') {
      const parts = feed.lastFetched.split(',');
      if (parts.length === 6) {
        const [y, m, d, h, min, s] = parts.map(Number);
        feed.lastFetched = new Date(y, m - 1, d, h, min, s).toISOString();
      }
    }
    return feed;
  }

  // ── Filter actions ────────────────────────────────────────
  filterByCategory(cat: { id: number; name: string }) {
    this.selectedCategory.set(cat);
    this.loading.set(true);
    this.error.set(null);
    this.viewMode.set('category');
    this.feedService.getFeedsByCategory(cat.id).subscribe({
      next: (feeds) => { this.feeds.set(feeds.map(f => this.fixDate(f))); this.loading.set(false); if (!this.statsLoaded) this.applyDerivedStats(); },
      error: () => { this.error.set('Failed to load feeds'); this.loading.set(false); },
    });
  }

  clearCategoryFilter() {
    this.selectedCategory.set(null);
    if (this.viewMode() === 'category') this.loadAllFeeds();
  }

  onSearch(query: string) {
    this.searchQuery.set(query);
    if (query.trim().length >= 2) {
      this.loading.set(true);
      this.error.set(null);
      this.viewMode.set('search');
      this.feedService.searchFeeds(query).subscribe({
        next: (feeds) => { this.feeds.set(feeds.map(f => this.fixDate(f))); this.loading.set(false); if (!this.statsLoaded) this.applyDerivedStats(); },
        error: () => { this.error.set('Failed to search feeds'); this.loading.set(false); },
      });
    } else if (!query.trim()) {
      this.loadAllFeeds();
    }
  }

  clearSearch() {
    this.searchQuery.set('');
    this.loadAllFeeds();
  }

  setActiveFilter(id: QuickFilterId) {
    this.activeFilter.set(id);
  }

  resetFilters() {
    this.selectedCategory.set(null);
    this.searchQuery.set('');
    this.activeFilter.set('all');
    this.loadAllFeeds();
  }

  // ── Card helpers ──────────────────────────────────────────
  getFeedInitials(feed: FeedMetadata): string {
    const title = feed.feedTitle || feed.feedUrl || '?';
    return title.replace(/https?:\/\//i, '')
      .split(/[\s\-_./]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(w => w[0].toUpperCase())
      .join('');
  }

  getFeedGradient(feed: FeedMetadata): string {
    const palettes = [
      'linear-gradient(135deg,#667eea,#764ba2)',
      'linear-gradient(135deg,#f093fb,#f5576c)',
      'linear-gradient(135deg,#4facfe,#00f2fe)',
      'linear-gradient(135deg,#43e97b,#38f9d7)',
      'linear-gradient(135deg,#fa709a,#fee140)',
      'linear-gradient(135deg,#a18cd1,#fbc2eb)',
      'linear-gradient(135deg,#ffecd2,#fcb69f)',
      'linear-gradient(135deg,#a1c4fd,#c2e9fb)',
      'linear-gradient(135deg,#fd7043,#ff8a65)',
      'linear-gradient(135deg,#26c6da,#00acc1)',
    ];
    let hash = 0;
    const key = feed.feedTitle || feed.feedUrl || '';
    for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) & 0xffffffff;
    return palettes[Math.abs(hash) % palettes.length];
  }

  shortUrl(url: string): string {
    try {
      const u = new URL(url);
      return u.hostname.replace(/^www\./, '');
    } catch {
      return url.substring(0, 40);
    }
  }

  relativeTime(isoString: string): string {
    const now = Date.now();
    const then = new Date(isoString).getTime();
    const diffMs = now - then;
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 30) return `${days}d ago`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months}mo ago`;
    return `${Math.floor(months / 12)}y ago`;
  }

  onImgError(event: Event) {
    const el = event.target as HTMLImageElement;
    el.style.display = 'none';
    const parent = el.closest('.fb-card__artwork');
    if (parent) {
      const span = parent.querySelector('.fb-card__initials') as HTMLElement | null;
      if (span) span.style.display = 'flex';
    }
  }

  // ── Category helpers ──────────────────────────────────────
  getFeedCategories(feed: FeedMetadata): number[] {
    if (feed.categoryId == null) return [];
    if (Array.isArray(feed.categoryId)) return feed.categoryId;
    return [feed.categoryId];
  }

  getCategoryNameById(id: number): string {
    return this.categories().find(c => c.id === id)?.name ?? String(id);
  }

  categoryIndexOf(catId: number): number {
    const idx = this.categories().findIndex(c => c.id === catId);
    return idx >= 0 ? idx : 0;
  }

  onCategoryTagClick(catId: number, event: Event) {
    event.stopPropagation();
    const cat = this.categories().find(c => c.id === catId);
    if (cat) this.filterByCategory(cat);
  }

  getCategoryColor(index: number): string {
    const colors = [
      '#6366f1','#10b981','#f59e0b','#ef4444','#06b6d4',
      '#8b5cf6','#f97316','#14b8a6','#ec4899','#84cc16',
    ];
    return colors[index % colors.length];
  }

  getStatusColor(status: string): string {
    switch (status) {
      case 'success': return '#10b981';
      case 'pending': return '#f59e0b';
      case 'error':   return '#ef4444';
      default:        return '#94a3b8';
    }
  }

  // ── Subscriptions (local IndexedDB — no thedoreyclient) ──────────────
  isSubscribed(feed: FeedMetadata): boolean {
    return this.localFeedSubs.isSubscribed(feed.feedUrl);
  }

  subscribeToFeed(feed: FeedMetadata, event: Event) {
    event.stopPropagation();
    this.localFeedSubs.subscribe({
      feedUrl: feed.feedUrl,
      title: feed.feedTitle || feed.feedUrl,
      logoUrl: feed.logoUrl,
      siteUrl: feed.siteUrl,
      description: feed.feedDescription,
    }).then(
      () => this.showToast(`Subscribed to ${feed.feedTitle || 'feed'}`, 'success'),
      (err) => this.showToast('Failed to subscribe: ' + (err?.message ?? err), 'error'),
    );
  }

  unsubscribeFromFeed(feed: FeedMetadata, event: Event) {
    event.stopPropagation();
    this.localFeedSubs.unsubscribe(feed.feedUrl).then(
      () => this.showToast(`Unsubscribed from ${feed.feedTitle || 'feed'}`, 'success'),
      () => this.showToast('Failed to unsubscribe', 'error'),
    );
  }

  openFeed(feed: FeedMetadata) {
    // Podcast rows carry the show's website; opening the raw RSS XML would be
    // a dead end for listeners.
    window.open(feed.siteUrl || feed.feedUrl, '_blank', 'noopener,noreferrer');
  }

  /**
   * View a feed's articles in human-readable form in a new tab.
   * Fetches the feed directly from its own origin (the desktop shell goes
   * through the Rust http plugin, which is CORS-free).
   */
  viewFeedArticles(feed: FeedMetadata, event: Event): void {
    event.stopPropagation();
    if (this.viewingFeedId() === feed.id) {
      return;
    }

    // Open the tab synchronously within the click handler so browsers don't treat it as a
    // blocked popup once we're a few async hops away from the original user gesture.
    // Note: 'noopener'/'noreferrer' features make window.open() return null in some browsers,
    // so they're omitted here since we need the reference to write content into the tab.
    const win = window.open('', '_blank');
    if (!win) {
      this.showToast('Please allow pop-ups to view this feed.', 'error');
      return;
    }
    win.opener = null; // sever the new tab's back-reference without losing our own handle
    this.writeLoadingPlaceholder(win, feed.feedTitle || feed.feedUrl);
    this.parseFeedClientSide(feed, win);
  }

  private parseFeedClientSide(feed: FeedMetadata, win: Window): void {
    this.viewingFeedId.set(feed.id);
    this.bridge.fetch(feed.feedUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to fetch feed (${res.status})`);
        return res.text();
      })
      .then((xmlText) => {
        const xmlDoc = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (xmlDoc.querySelector('parsererror')) {
          throw new Error('Feed could not be parsed.');
        }
        this.viewingFeedId.set(null);
        this.renderArticles(win, feed.feedTitle || feed.feedUrl, this.extractFeedItems(xmlDoc));
      })
      .catch((err) => {
        this.viewingFeedId.set(null);
        console.warn('[FeedBrowser] Client-side feed fetch blocked (likely CORS):', err);
        // Navigate the tab we already opened straight to the raw feed, matching the IPTV/radio/podcast
        // pattern. A feed-reader browser extension (e.g. Feedbro, RSS Preview Feed Reader) will format
        // it automatically; otherwise the browser shows the raw XML.
        win.location.href = feed.feedUrl;
        this.maybeSuggestFeedReaderExtension();
      });
  }

  private suggestedFeedReaderExtension = false;
  private maybeSuggestFeedReaderExtension(): void {
    if (this.suggestedFeedReaderExtension) return;
    this.suggestedFeedReaderExtension = true;
    this.showToast(
      'This feed can\'t be read directly by the app. Install a feed-reader extension (e.g. Feedbro, RSS Preview Feed Reader) for a formatted view.',
      'error'
    );
  }

  private readonly FEED_VIEWER_STYLES = `
    body { font-family: system-ui, sans-serif; background: #0f1117; color: #e5e7eb; margin: 0; padding: 2rem 1.5rem; }
    .fv-wrap { max-width: 760px; margin: 0 auto; }
    h1 { color: #fff; }
    article { background: #1a1c23; border-radius: 8px; padding: 1.25rem; margin-bottom: 1.5rem; }
    article img { max-width: 100%; border-radius: 6px; margin-bottom: .75rem; display: block; }
    article h2 { margin: 0 0 .25rem; font-size: 1.15rem; }
    article h2 a { color: #8ab4f8; text-decoration: none; }
    article h2 a:hover { text-decoration: underline; }
    .fv-pubdate { color: #94a3b8; font-size: .85rem; margin-bottom: .5rem; }
    .fv-desc { color: #cbd5e1; line-height: 1.5; white-space: pre-line; }
  `;

  private writeLoadingPlaceholder(win: Window, feedTitle: string): void {
    const doc = win.document;
    doc.title = feedTitle || 'RSS Feed';
    const style = doc.createElement('style');
    style.textContent = this.FEED_VIEWER_STYLES;
    doc.head.appendChild(style);
    const p = doc.createElement('p');
    p.textContent = `Loading ${feedTitle || 'feed'}…`;
    doc.body.appendChild(p);
  }

  private extractFeedItems(xmlDoc: Document): FeedItem[] {
    const nodes = Array.from(xmlDoc.getElementsByTagName('item'))
      .concat(Array.from(xmlDoc.getElementsByTagName('entry')));

    return nodes.map((node) => {
      const title = this.firstTagText(node, ['title']) || 'Untitled';
      const link = this.extractLink(node);
      const pubDate = this.firstTagText(node, ['pubDate', 'published', 'updated']);
      const description = this.firstTagText(node, ['content:encoded', 'description', 'summary', 'content']);
      const imageUrl = this.extractImageUrl(node, description);
      return { title, link, pubDate, description, imageUrl } as FeedItem;
    });
  }

  private firstTagText(node: Element, tagNames: string[]): string {
    for (const tag of tagNames) {
      const el = node.getElementsByTagName(tag)[0];
      if (el?.textContent) return el.textContent.trim();
    }
    return '';
  }

  private extractLink(node: Element): string {
    const linkEls = Array.from(node.getElementsByTagName('link'));
    for (const el of linkEls) {
      const href = el.getAttribute('href');
      if (href) return href;
    }
    return linkEls[0]?.textContent?.trim() || '';
  }

  private extractImageUrl(node: Element, descriptionHtml: string): string {
    const enclosure = node.getElementsByTagName('enclosure')[0];
    if (enclosure) {
      const type = enclosure.getAttribute('type') || '';
      const url = enclosure.getAttribute('url') || '';
      if (url && (type.startsWith('image/') || !type)) return url;
    }

    const media = node.getElementsByTagName('media:content')[0] || node.getElementsByTagName('media:thumbnail')[0];
    const mediaUrl = media?.getAttribute('url');
    if (mediaUrl) return mediaUrl;

    if (descriptionHtml) {
      // Parsed via DOMParser so embedded scripts/images are inert and never fetched or executed.
      const parsedHtml = new DOMParser().parseFromString(descriptionHtml, 'text/html');
      const src = parsedHtml.querySelector('img')?.getAttribute('src');
      if (src) return src;
    }

    return '';
  }

  private stripHtml(html: string): string {
    if (!html) return '';
    // Parsed via DOMParser so embedded scripts/images are inert and never fetched or executed.
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    return (parsed.body.textContent || '').trim();
  }

  private renderArticles(win: Window, feedTitle: string, items: FeedItem[]): void {
    const doc = win.document;
    doc.title = feedTitle || 'RSS Feed';
    doc.head.innerHTML = '';
    doc.body.innerHTML = '';

    const style = doc.createElement('style');
    style.textContent = this.FEED_VIEWER_STYLES;
    doc.head.appendChild(style);

    const wrap = doc.createElement('div');
    wrap.className = 'fv-wrap';

    const h1 = doc.createElement('h1');
    h1.textContent = feedTitle || 'RSS Feed';
    wrap.appendChild(h1);

    if (items.length === 0) {
      const empty = doc.createElement('p');
      empty.textContent = 'No articles found in this feed.';
      wrap.appendChild(empty);
    }

    for (const item of items) {
      const art = doc.createElement('article');
      const imageUrl = item.imageUrl || item.images?.[0];

      if (imageUrl) {
        const img = doc.createElement('img');
        img.src = imageUrl;
        img.alt = item.title || '';
        img.loading = 'lazy';
        art.appendChild(img);
      }

      const h2 = doc.createElement('h2');
      if (item.link) {
        const a = doc.createElement('a');
        a.href = item.link;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = item.title || 'Untitled';
        h2.appendChild(a);
      } else {
        h2.textContent = item.title || 'Untitled';
      }
      art.appendChild(h2);

      if (item.pubDate) {
        const pd = doc.createElement('div');
        pd.className = 'fv-pubdate';
        pd.textContent = new Date(item.pubDate).toLocaleString();
        art.appendChild(pd);
      }

      const desc = doc.createElement('div');
      desc.className = 'fv-desc';
      desc.textContent = this.stripHtml(item.contentEncoded || item.description || '');
      art.appendChild(desc);

      wrap.appendChild(art);
    }

    doc.body.appendChild(wrap);
  }

  // ── Toast ─────────────────────────────────────────────────
  private showToast(message: string, type: 'success' | 'error') {
    this.toast.set({ message, type });
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toast.set(null), 3500);
  }
}
