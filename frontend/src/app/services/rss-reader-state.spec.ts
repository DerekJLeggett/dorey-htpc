import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { RssReaderStateService } from './rss-reader-state';

/**
 * The reader's place, across the in-app page viewer. `/external` is a route, so
 * going to a link and coming back rebuilds the reader — this is what it rebuilds
 * itself FROM.
 */
describe('RssReaderStateService', () => {
  beforeEach(() => TestBed.resetTestingModule());

  const make = () => TestBed.inject(RssReaderStateService);

  it('remembers the feed and the article being read', () => {
    const state = make();
    state.rememberFeed('https://daily.test/rss');
    state.rememberArticle('https://daily.test/b');

    expect(state.feedId()).toBe('https://daily.test/rss');
    expect(state.articleLink()).toBe('https://daily.test/b');
  });

  it('forgets the article when another feed is picked', () => {
    const state = make();
    state.rememberFeed('https://daily.test/rss');
    state.rememberArticle('https://daily.test/b');

    state.rememberFeed('https://other.test/rss');

    // An expanded card belongs to the list it came from, so a different feed
    // must not try to reopen it.
    expect(state.articleLink()).toBeNull();
    expect(state.feedId()).toBe('https://other.test/rss');
  });

  it('keeps the article when the same feed is restored, which is the Back path', () => {
    const state = make();
    state.rememberFeed('https://daily.test/rss');
    state.rememberArticle('https://daily.test/b');

    // Restoring the page picks the feed it already had: that is not a change.
    state.rememberFeed('https://daily.test/rss');

    expect(state.articleLink()).toBe('https://daily.test/b');
  });

  it('closing the article leaves the feed where it was', () => {
    const state = make();
    state.rememberFeed('https://daily.test/rss');
    state.rememberArticle('https://daily.test/b');

    state.rememberArticle(null);

    expect(state.articleLink()).toBeNull();
    expect(state.feedId()).toBe('https://daily.test/rss');
  });
});
