import { Injectable, inject } from '@angular/core';

import { LocalFeedSubscriptionService } from './local-feed-subscription.service';
import { NativeBridgeService } from './native-bridge.service';
import type { FeedItem } from './feed-content.service';

/**
 * Phase 4: fetch + parse subscribed RSS feeds entirely in the client —
 * no server proxy.
 *
 * Fetch strategy:
 *   1. Direct fetch — works when the feed host sends permissive CORS
 *      headers (many do).
 *   2. Fail visibly — caller falls back to what it did before (raw XML
 *      tab / extension suggestion).
 *
 * In the desktop shell bridge.fetch routes through the Tauri http plugin
 * (CORS-free), so every feed resolves there.
 *
 * Parsing is pure DOMParser, same as the feeds page does today
 * (RSS `item` + Atom `entry`).
 */
@Injectable({ providedIn: 'root' })
export class BrowserFeedContentService {
  private localSubs = inject(LocalFeedSubscriptionService);
  private bridge = inject(NativeBridgeService);

  /**
   * Fetch and parse a feed. Resolves with parsed items, or throws with a
   * readable message when every strategy failed (caller decides fallback).
   */
  async fetchFeed(feedUrl: string): Promise<ParsedFeed> {
    const xmlText = await this.fetchXml(feedUrl);
    const parsed = parseFeedXml(xmlText);

    // Bookkeeping for local subscriptions: track newest item for unread dots
    const key = feedUrl.trim();
    if (this.localSubs.isSubscribed(key) && parsed.items.length > 0) {
      const newest = parsed.items
        .map((i) => i.pubDate ? new Date(i.pubDate).getTime() : NaN)
        .filter((t) => Number.isFinite(t))
        .reduce((a, b) => Math.max(a, b), 0);
      await this.localSubs.recordLatestItem(key, newest > 0 ? new Date(newest).toISOString() : undefined)
        .catch(() => undefined);
    }
    return parsed;
  }  private async fetchXml(feedUrl: string): Promise<string> {
    // AbortSignal.timeout: a stalled connection must not hang the add-flow
    // (busy spinner) forever. bridge.fetch routes through the Tauri http
    // plugin in the native shell (CORS-free) and is plain window.fetch in
    // browsers.
    const resp = await this.bridge.fetch(feedUrl, {
      headers: { Accept: 'application/rss+xml, application/xml, text/xml, */*' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) { throw new Error(`HTTP ${resp.status}`); }
    const text = await resp.text();
    if (!text.trimStart().startsWith('<')) {
      throw new Error('Response was not XML');
    }
    return text;
  }
}

export interface ParsedFeed {
  channelTitle?: string;
  channelDescription?: string;
  channelLogo?: string;
  items: FeedItem[];
}

/**
 * Parse RSS 2.0 / Atom into FeedItem[] using DOMParser (no dependencies).
 * Namespace-agnostic enough for real-world feeds.
 */
export function parseFeedXml(xmlText: string): ParsedFeed {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('Feed XML could not be parsed.');
  }

  const channel = doc.querySelector('channel') ?? doc.querySelector('feed');
  const pick = (scope: Element | Document, tags: string[]): string => {
    for (const tag of tags) {
      const el = scope.querySelector(tag);
      if (el?.textContent?.trim()) { return el.textContent.trim(); }
    }
    return '';
  };

  const channelTitle = channel ? pick(channel, ['title']) : '';
  const channelDescription = channel ? pick(channel, ['description', 'subtitle']) : '';
  const channelLogo = channel
    ? (channel.querySelector('image > url')?.textContent?.trim()
      || channel.querySelector('logo')?.getAttribute('href')?.trim()
      || undefined)
    : undefined;

  const nodes = Array.from(doc.getElementsByTagName('item'))
    .concat(Array.from(doc.getElementsByTagName('entry')));

  const items: FeedItem[] = nodes.map((node) => {
    const title = pick(node, ['title']) || 'Untitled';
    const link = extractLink(node);
    const pubDate = pick(node, ['pubDate', 'published', 'updated']) || undefined;
    const description = pick(node, ['content\\:encoded', 'description', 'summary', 'content']) || undefined;
    const imageUrl = extractImageUrl(node, description);
    return { title, link, pubDate, description, imageUrl } as FeedItem;
  });

  return { channelTitle, channelDescription, channelLogo, items };
}

function extractLink(node: Element): string {
  const plain = node.querySelector('link');
  if (plain?.textContent?.trim()) { return plain.textContent.trim(); }
  // Atom: <link rel="alternate" href="...">
  const atomLinks = Array.from(node.querySelectorAll('link'));
  const alternate = atomLinks.find((l) => (l.getAttribute('rel') ?? 'alternate') === 'alternate' && l.getAttribute('href'));
  if (alternate) { return alternate.getAttribute('href')!.trim(); }
  const anyHref = atomLinks.find((l) => l.getAttribute('href'));
  return anyHref ? anyHref.getAttribute('href')!.trim() : '';
}

function extractImageUrl(node: Element, description?: string): string | undefined {
  const explicit =
    node.querySelector('enclosure[purpose="image"], enclosure')?.getAttribute('url')
    || node.querySelector('media\\:thumbnail, thumbnail')?.getAttribute('url')
    || node.querySelector('media\\:content, content')?.getAttribute('url')
    || node.querySelector('image > url')?.textContent?.trim();
  if (explicit) { return explicit; }
  if (description) {
    const m = /<img[^>]+src=["']([^"']+)["']/i.exec(description);
    if (m) { return m[1]; }
  }
  return undefined;
}
