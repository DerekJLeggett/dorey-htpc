import { Component, ChangeDetectionStrategy, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

import { LocalFeedSubscriptionService, LocalFeedSubscription } from '../services/local-feed-subscription.service';
import { BrowserFeedContentService, ParsedFeed } from '../services/browser-feed-content.service';
import type { FeedItem } from './feed-content.service';

/**
 * Local RSS subscriptions (Phase 4): stored in IndexedDB, read in-browser.
 * No thedoreyclient, no account. Embedded above the remote subscriptions
 * page; hidden on browsers without IndexedDB.
 */
@Component({
  selector: 'app-local-feed-subscriptions',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
  @if (subs.loaded() && subs.subscriptions().length === 0 && !adding()) {
  <div class="lfs-empty-hint" aria-label="Local feed subscriptions">
    📰 You have no local subscriptions yet — <button class="lfs-link-btn" (click)="adding.set(true)">add your first feed</button>
    (stored in this browser, works without thedoreyclient)
  </div>
  }

  <section class="lfs-section" aria-label="Local feed subscriptions">
    <div class="lfs-head">
      <h2>📰 Local subscriptions <span class="lfs-note">(stored in this browser)</span></h2>
      <div style="display:flex;gap:.5rem;align-items:center;">
        @if (refreshing()) {<span class="lfs-note">refreshing…</span>}
        <button class="lfs-add-btn" (click)="refreshAll()" [disabled]="refreshing()" aria-label="Refresh feeds">⟳</button>
        <button class="lfs-add-btn" (click)="adding.set(!adding())">{{ adding() ? '✕ Cancel' : '+ Add feed' }}</button>
      </div>
    </div>

    @if (adding()) {
    <form class="lfs-form" (submit)="add($event)">
      <input class="lfs-input" type="url" required placeholder="https://example.com/feed.xml"
        [(ngModel)]="newUrl" name="feedUrl" aria-label="Feed URL" />
      <input class="lfs-input lfs-input--title" type="text" placeholder="Name (optional)"
        [(ngModel)]="newTitle" name="title" aria-label="Feed name" />
      <button class="lfs-add-btn" type="submit" [disabled]="busy()">Add</button>
    </form>
    @if (lastError()) {<p class="lfs-error">{{ lastError() }}</p>}
    }

    <ul class="lfs-list">
      @for (sub of subs.subscriptions(); track sub.feedUrl) {
      <li class="lfs-item" [class.lfs-item--unread]="subs.isUnread(sub)">
        <button class="lfs-read" (click)="read(sub)" [disabled]="busyFeed() === sub.feedUrl"
          [attr.aria-label]="'Read ' + sub.title">
          {{ busyFeed() === sub.feedUrl ? '…' : subs.isUnread(sub) ? '●' : '▶' }}
        </button>
        <div class="lfs-text">
          <span class="lfs-title">{{ sub.title }}</span>
          <span class="lfs-url">{{ sub.feedUrl }}</span>
        </div>
        <button class="lfs-del" (click)="remove(sub)" [attr.aria-label]="'Unsubscribe from ' + sub.title">🗑</button>
      </li>
      }
    </ul>

    @if (reading(); as view) {
    <div class="lfs-reader">
      <div class="lfs-reader-head">
        <h3>{{ view.feed.title }}</h3>
        <button class="lfs-add-btn" (click)="closeReader()">✕ Close</button>
      </div>
      <ul class="lfs-articles">
        @for (item of view.items; track item.link) {
        <li class="lfs-article">
          <a [href]="item.link" target="_blank" rel="noopener noreferrer">{{ item.title }}</a>
          <span class="lfs-date">{{ item.pubDate ? (item.pubDate | date:'mediumDate') : '' }}</span>
          @if (item.description) {
          <p class="lfs-desc" [innerHTML]="item.description"></p>
          }
        </li>
        }
      </ul>
    </div>
    }
  </section>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    /* Opaque dark panel + explicit colors: the old translucent rgba(15,17,23,.5)
       background plus inherited ink composited to a mid gray on the light
       subscriptions column and picked up bootstrap's dark ink on dark pages —
       both failed axe's 4.5:1 contrast rule. */
    .lfs-empty-hint { margin: 0 0 1.5rem; padding: 1rem 1.25rem; border: 1px dashed rgba(128,128,128,0.4); border-radius: 12px; background: #15171c; color: #e5e7eb; }
    /* Muted variants raised to ~4.6:1 on the panel: the old
       bare opacity (.55–.6) sank small text below WCAG AA. */
    .lfs-link-btn { background: none; border: none; color: #64b5f6; cursor: pointer; text-decoration: underline; padding: 0; font: inherit; }
    .lfs-section, .lfs-empty-hint { margin: 0 0 1.5rem; padding: 1rem 1.25rem; border-radius: 12px; background: #15171c; color: #e5e7eb; }
    .lfs-section { border: 1px solid rgba(128,128,128,0.3); }
    .lfs-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: .75rem; }
    .lfs-head h2 { font-size: 1.05rem; margin: 0; }
    .lfs-note { font-size: .75rem; font-weight: 400; color: #b6bcc8; opacity: 1; }
    .lfs-form { display: flex; gap: .5rem; margin-bottom: .75rem; flex-wrap: wrap; }
    .lfs-input { flex: 1 1 240px; padding: .45rem .7rem; border-radius: 8px;
      border: 1px solid rgba(128,128,128,0.4); background: rgba(0,0,0,0.25); color: #e5e7eb; }
    .lfs-input--title { flex: 0 1 160px; }
    .lfs-add-btn { background: #4f46e5; color: #fff; border: none; border-radius: 8px;
      padding: .45rem .9rem; cursor: pointer; font-size: .85rem; }
    .lfs-add-btn:disabled { opacity: .55; }
    .lfs-error { color: #f87171; font-size: .8rem; margin: .25rem 0; }
    .lfs-list { list-style: none; margin: 0; padding: 0; }
    .lfs-item { display: flex; align-items: center; gap: .75rem; padding: .5rem 0;
      border-bottom: 1px solid rgba(128,128,128,0.18); }
    .lfs-item:last-child { border-bottom: none; }
    .lfs-item--unread .lfs-title { font-weight: 700; }
    .lfs-read { flex: 0 0 auto; width: 2rem; height: 2rem; border-radius: 50%; border: none;
      background: rgba(128,128,128,0.2); cursor: pointer; color: #e5e7eb; }
    .lfs-item--unread .lfs-read { background: #4f46e5; color: #fff; }
    .lfs-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .lfs-title { font-size: .9rem; }
    .lfs-url { font-size: .72rem; color: #b6bcc8; opacity: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lfs-del { flex: 0 0 auto; width: 2rem; height: 2rem; border-radius: 50%; border: none;
      background: rgba(128,128,128,0.2); cursor: pointer; }
    .lfs-reader { margin-top: 1rem; padding-top: .75rem; border-top: 2px solid rgba(128,128,128,0.25); }
    .lfs-reader-head { display: flex; align-items: center; justify-content: space-between; }
    .lfs-reader-head h3 { margin: 0 0 .5rem; font-size: 1rem; }
    .lfs-articles { list-style: none; margin: 0; padding: 0; max-height: 60vh; overflow-y: auto; }
    .lfs-article { padding: .6rem 0; border-bottom: 1px solid rgba(128,128,128,0.15); }
    .lfs-article a { color: #93c5fd; font-weight: 600; text-decoration: none; }
    .lfs-article a:hover { text-decoration: underline; }
    .lfs-date { display: block; font-size: .72rem; color: #b6bcc8; opacity: 1; margin-top: .15rem; }
    .lfs-desc { font-size: .82rem; color: #b6bcc8; margin: .3rem 0 0; }
  `],
})
export class LocalFeedSubscriptionsComponent {
  readonly subs = inject(LocalFeedSubscriptionService);
  private content = inject(BrowserFeedContentService);

  adding = signal(false);
  busy = signal(false);
  busyFeed = signal<string | null>(null);
  lastError = signal<string | null>(null);
  reading = signal<{ feed: LocalFeedSubscription; items: FeedItem[] } | null>(null);
  /** Background refresh in progress for unread counts. */
  refreshing = signal(false);

  newUrl = '';
  newTitle = '';

  constructor() {
    // Refresh-on-open: re-fetch subscribed feeds (sequentially, best-effort)
    // so unread dots are current when the user sees the list.
    queueMicrotask(() => void this.refreshAll());
  }

  /** Sequentially refresh each subscription's newest-item date. */
  async refreshAll(): Promise<void> {
    if (this.refreshing()) { return; }
    const subs = this.subs.subscriptions();
    if (subs.length === 0) { return; }
    this.refreshing.set(true);
    for (const sub of subs) {
      try {
        const parsed = await this.content.fetchFeed(sub.feedUrl);
        const newest = parsed.items
          .map((i) => i.pubDate ? new Date(i.pubDate).getTime() : NaN)
          .filter((t) => Number.isFinite(t))
          .reduce((a, b) => Math.max(a, b), 0);
        await this.subs.recordLatestItem(sub.feedUrl, newest > 0 ? new Date(newest).toISOString() : undefined);
      } catch {
        // offline / blocked feed — keep previous state
      }
    }
    this.refreshing.set(false);
  }

  async add(event: Event): Promise<void> {
    event.preventDefault();
    const url = this.newUrl.trim();
    if (!url) { return; }
    this.busy.set(true);
    this.lastError.set(null);
    try {
      // Validate by fetching immediately — fails visibly on bad URLs/CORS
      const parsed = await this.content.fetchFeed(url);
      await this.subs.subscribe({
        feedUrl: url,
        title: this.newTitle.trim() || parsed.channelTitle || url,
        logoUrl: parsed.channelLogo,
        description: parsed.channelDescription,
      });
      this.newUrl = '';
      this.newTitle = '';
      this.adding.set(false);
    } catch (err) {
      this.lastError.set(
        `Could not read that feed (${err instanceof Error ? err.message : 'unknown error'}). ` +
        'The site may block browser access (CORS).');
    } finally {
      this.busy.set(false);
    }
  }

  async read(sub: LocalFeedSubscription): Promise<void> {
    if (this.busyFeed() === sub.feedUrl) { return; }
    this.busyFeed.set(sub.feedUrl);
    this.lastError.set(null);
    try {
      const parsed: ParsedFeed = await this.content.fetchFeed(sub.feedUrl);
      this.reading.set({ feed: sub, items: parsed.items.slice(0, 50) });
      await this.subs.markRead(sub.feedUrl);
    } catch (err) {
      this.lastError.set(
        `Could not read ${sub.title} (${err instanceof Error ? err.message : 'unknown'}). ` +
        'Opening the raw feed instead — a feed-reader extension can format it.');
      window.open(sub.feedUrl, '_blank', 'noopener,noreferrer');
    } finally {
      this.busyFeed.set(null);
    }
  }

  closeReader(): void {
    this.reading.set(null);
  }

  async remove(sub: LocalFeedSubscription): Promise<void> {
    if (this.reading()?.feed.feedUrl === sub.feedUrl) { this.closeReader(); }
    await this.subs.unsubscribe(sub.feedUrl);
  }
}
