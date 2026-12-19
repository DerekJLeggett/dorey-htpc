import { describe, expect, it, vi, beforeEach } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { SubscriptionFeedViewComponent } from './subscription-feed-view.component';
import { BrowserFeedContentService } from '../../services/browser-feed-content.service';
import { NativeMediaService, FeedSummary } from '../../services/native-media.service';
import { RssReaderStateService } from '../../services/rss-reader-state';

const NOW = Date.now();

function summary(overrides: Partial<FeedSummary> = {}): FeedSummary {
  return {
    feedUrl: 'https://daily.test/rss',
    provider: 'Daily Planet',
    summary: 'The council approved the bridge budget. Two schools reopen next week.',
    articleCount: 4,
    model: 'llama3.2:3b',
    generatedMs: NOW - 20 * 60_000,
    newestMs: NOW - 30 * 60_000,
    ...overrides,
  };
}

describe('SubscriptionFeedViewComponent feed summary', () => {
  /** `lastInvokeError` is a signal in the real service: the component reads it. */
  let lastError: string | null = null;
  const native = {
    available: true,
    lastInvokeError: () => lastError,
    feedSummaries: vi.fn(async () => [] as FeedSummary[]),
    feedSummaryRefresh: vi.fn(async () => null as FeedSummary | null),
    // The component injects the local subscription store for the feed's title
    // and logo when it renders stored articles.
    feedsList: vi.fn(async () => []),
    // An expanded article mounts `app-source-synopsis`, which reads this.
    sourceAnalysis: vi.fn(async () => null),
  };
  const feedContent = {
    fetchFeed: vi.fn(async () => ({ items: [], channelTitle: 'Daily Planet' })),
  };

  function create(
    feedId = 'https://daily.test/rss',
    prep?: (state: RssReaderStateService) => void,
  ) {
    TestBed.configureTestingModule({
      imports: [SubscriptionFeedViewComponent],
      providers: [
        { provide: NativeMediaService, useValue: native },
        { provide: BrowserFeedContentService, useValue: feedContent },
      ],
    });
    prep?.(TestBed.inject(RssReaderStateService));
    const fixture = TestBed.createComponent(SubscriptionFeedViewComponent);
    fixture.componentInstance.feedId = feedId;
    fixture.detectChanges();
    return fixture;
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !check(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  beforeEach(() => {
    native.available = true;
    lastError = null;
    native.feedSummaries.mockReset();
    native.feedSummaries.mockImplementation(async () => []);
    native.feedSummaryRefresh.mockReset();
    native.feedSummaryRefresh.mockImplementation(async () => null);
    feedContent.fetchFeed.mockClear();
  });

  it("shows the shell's summary for the feed it was opened on", async () => {
    native.feedSummaries.mockImplementation(async () => [
      summary(),
      summary({ feedUrl: 'https://other.test/rss', summary: 'Something else entirely.' }),
    ]);
    const component = create().componentInstance;
    await until(() => component.summary() !== null);

    expect(component.summary()?.feedUrl).toBe('https://daily.test/rss');
    expect(component.summary()?.summary).toContain('bridge budget');
  });

  it('asks the shell to summarize this feed and renders the fresh answer', async () => {
    const fresh = summary({ summary: 'A new council vote passed.', generatedMs: NOW });
    native.feedSummaryRefresh.mockImplementation(async () => fresh);
    const component = create().componentInstance;
    await until(() => native.feedSummaries.mock.calls.length > 0);

    expect(component.summary()).toBeNull();
    await component.summariseNow();

    expect(native.feedSummaryRefresh).toHaveBeenCalledWith('https://daily.test/rss', 1);
    expect(component.summary()).toEqual(fresh);
    expect(component.summaryError()).toBeNull();
  });

  it('explains a refused summary instead of leaving the card empty', async () => {
    native.feedSummaryRefresh.mockImplementation(async () => {
      lastError = 'this feed has no stored stories yet';
      return null;
    });
    const component = create().componentInstance;
    await until(() => native.feedSummaries.mock.calls.length > 0);

    await component.summariseNow();

    expect(component.summary()).toBeNull();
    expect(component.summaryError()).toContain('no stored stories');
  });

  it('names the model that wrote the summary, under the card', async () => {
    // The model is an app-wide setting (About), so a card written by last
    // week's model has to say which one wrote it rather than just "AI".
    native.feedSummaries.mockImplementation(async () => [summary()]);
    const fixture = create();
    await until(() => fixture.componentInstance.summary() !== null);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Written by llama3.2:3b');
  });

  it('shows no byline for a summary whose model the shell did not record', async () => {
    native.feedSummaries.mockImplementation(async () => [summary({ model: null })]);
    const fixture = create();
    await until(() => fixture.componentInstance.summary() !== null);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).not.toContain('Written by');
  });

  it('opens the article the reader was on before the viewer took the screen', async () => {
    feedContent.fetchFeed.mockImplementation(
      async () =>
        ({
          items: [
            { link: 'https://daily.test/a', title: 'Bridge budget' },
            { link: 'https://daily.test/b', title: 'Schools reopen' },
          ],
          channelTitle: 'Daily Planet',
        }) as never,
    );
    // Back from the in-app viewer rebuilds this reader from scratch, so the
    // page AND the article have to come back — the report was "the app is
    // gone", and landing on a feed-less page is the same page minus the story.
    const fixture = create('https://daily.test/rss', (state) => {
      state.rememberFeed('https://daily.test/rss');
      state.rememberArticle('https://daily.test/b');
    });
    const component = fixture.componentInstance;
    await until(() => component.feedItems().length > 0);

    expect(component.expandedLink()).toBe('https://daily.test/b');
  });

  it('remembers the article it expanded, and forgets it when collapsed', async () => {
    feedContent.fetchFeed.mockImplementation(
      async () =>
        ({
          items: [{ link: 'https://daily.test/a', title: 'Bridge budget' }],
          channelTitle: 'Daily Planet',
        }) as never,
    );
    const fixture = create();
    const component = fixture.componentInstance;
    const state = TestBed.inject(RssReaderStateService);
    await until(() => component.feedItems().length > 0);

    component.toggleArticle(component.feedItems()[0]);
    expect(component.expandedLink()).toBe('https://daily.test/a');
    expect(state.articleLink()).toBe('https://daily.test/a');

    component.toggleArticle(component.feedItems()[0]);
    expect(component.expandedLink()).toBeNull();
    expect(state.articleLink()).toBeNull();
  });

  it('offers no summary in a plain browser, which has no shell store', async () => {
    native.available = false;
    const component = create().componentInstance;
    await until(() => feedContent.fetchFeed.mock.calls.length > 0);

    expect(native.feedSummaries).not.toHaveBeenCalled();
    expect(component.canSummarize).toBe(false);
  });
});
