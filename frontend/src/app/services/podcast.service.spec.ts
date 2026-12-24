import { TestBed } from '@angular/core/testing';
import { provideHttpClient, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import {
  PodcastService,
  episodeIsVideo,
  episodeMediaUrl,
  parsePodcastEpisodes,
} from './podcast.service';
import { NativeMediaService } from './native-media.service';
import { NativeBridgeService } from './native-bridge.service';
import { LocalPodcastSubscriptionService } from './local-podcast-subscription.service';
import { FeedMetadata } from '../models/feed-metadata.model';

const CATEGORIES = [
  { id: 10_001, name: 'Technology' },
  { id: 10_002, name: 'News' },
];

const ROWS: FeedMetadata[] = [
  {
    id: 1_000_000_001,
    feedUrl: 'https://tech.example/rss',
    siteUrl: 'https://tech.example/',
    feedTitle: 'Tech Talk',
    feedDescription: 'Gadgets and code',
    logoUrl: 'https://tech.example/art.png',
    categoryId: 10_001,
    fetchStatus: 'success',
    feedLanguage: 'en',
    feedItemCount: 20,
    lastFetched: '2026-10-01T00:00:00Z',
    kind: 'podcast',
    popularity: 10,
  },
  {
    id: 1_000_000_002,
    feedUrl: 'https://news.example/rss',
    siteUrl: 'https://news.example/',
    feedTitle: 'Daily Briefing',
    feedDescription: 'World news every morning',
    categoryId: 10_002,
    fetchStatus: 'success',
    feedLanguage: 'es',
    feedItemCount: 900,
    lastFetched: '2026-10-18T00:00:00Z',
    kind: 'podcast',
    popularity: 50,
  },
  {
    id: 7,
    feedUrl: 'https://blog.example/rss',
    feedTitle: 'A Blog',
    categoryId: 10,
    fetchStatus: 'success',
    kind: 'feed',
  },
];

describe('PodcastService (bundled Podcast Index catalog)', () => {
  let service: PodcastService;
  let http: HttpTestingController;
  let native: {
    available: boolean;
    rssCatalogFeeds: ReturnType<typeof vi.fn>;
    rssCatalogCategories: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    native = {
      available: true,
      rssCatalogFeeds: vi.fn().mockResolvedValue(ROWS),
      rssCatalogCategories: vi.fn().mockResolvedValue(CATEGORIES),
    };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr()),
        provideHttpClientTesting(),
        { provide: NativeMediaService, useValue: native },
        { provide: NativeBridgeService, useValue: { fetch: vi.fn() } },
        {
          provide: LocalPodcastSubscriptionService,
          useValue: {
            subscriptions: signal([]),
            loaded: signal(true),
            subscribe: vi.fn(),
            unsubscribe: vi.fn(),
          },
        },
      ],
    });
    service = TestBed.inject(PodcastService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('pages and sorts the local snapshot with no HTTP', async () => {
    const top = await firstValueFrom(service.getTopPodcasts(1));
    expect(top.content.map((p) => p.title)).toEqual(['Daily Briefing']);
    expect(top.totalItems).toBe(2);
    expect(top.totalPages).toBe(2);

    const recent = await firstValueFrom(service.getRecentPodcasts(0, 10));
    expect(recent.content.map((p) => p.title)).toEqual(['Daily Briefing', 'Tech Talk']);

    const page2 = await firstValueFrom(service.getTopPodcasts(1, 1));
    expect(page2.content.map((p) => p.title)).toEqual(['Tech Talk']);
    expect(page2.hasPrevious).toBe(true);

    expect(native.rssCatalogFeeds).toHaveBeenCalledWith('podcast');
    // afterEach http.verify() fails on any unexpected request.
  });

  it('maps catalog rows into the Podcast shape used by the page', async () => {
    const podcast = await firstValueFrom(service.getPodcastById(1_000_000_001));
    expect(podcast).toMatchObject({
      id: 1_000_000_001,
      url: 'https://tech.example/rss',
      link: 'https://tech.example/',
      title: 'Tech Talk',
      description: 'Gadgets and code',
      imageUrl: 'https://tech.example/art.png',
      language: 'en',
      episodeCount: 20,
      popularityScore: 10,
      category1: 'Technology',
    });
    expect(podcast.newestItemPubdate).toBe(Date.parse('2026-10-01T00:00:00Z') / 1000);
  });

  it('reports an id the bundled snapshot does not carry, with no API behind it', async () => {
    // A subscription created against the retired API keeps its old id; there
    // is no central catalog left to resolve it, so the lookup fails loudly.
    await expect(firstValueFrom(service.getPodcastById(499_394))).rejects.toThrow(
      'Podcast 499394 is not in the catalog',
    );
  });

  it('filters locally by search, category and language', async () => {
    const search = await firstValueFrom(service.searchPodcasts('code'));
    expect(search.content.map((p) => p.title)).toEqual(['Tech Talk']);

    const byCategory = await firstValueFrom(service.getPodcastsByCategory('Technology'));
    expect(byCategory.content.map((p) => p.title)).toEqual(['Tech Talk']);

    const byLanguage = await firstValueFrom(service.getPodcastsByLanguage('es'));
    expect(byLanguage.content.map((p) => p.title)).toEqual(['Daily Briefing']);

    const categories = await firstValueFrom(service.getCategories());
    expect(categories.categories.map((c) => c.name)).toEqual(['Technology', 'News']);

    const languages = await firstValueFrom(service.getLanguageStats());
    expect(languages.languages).toEqual([
      ['en', 1],
      ['es', 1],
    ]);
  });

  it('yields an empty page when the shell carries curated feeds but no podcasts', async () => {
    // Older shells answered the catalog call with RSS rows but no podcasts;
    // there is no API to fall back to, so the page is honestly empty.
    native.rssCatalogFeeds.mockResolvedValue([ROWS[2]]);

    const page = await firstValueFrom(service.getTopPodcasts(12));
    expect(page.content).toEqual([]);
    expect(page.totalItems).toBe(0);
  });

  it('yields an empty page in a plain browser, where no catalog ships', async () => {
    native.available = false;
    native.rssCatalogFeeds.mockResolvedValue(null);
    native.rssCatalogCategories.mockResolvedValue(null);

    const page = await firstValueFrom(service.getTopPodcasts(12));
    expect(page.content).toEqual([]);
    expect(page.totalItems).toBe(0);
  });
});

describe('parsePodcastEpisodes media detection', () => {
  function feed(items: string): string {
    return `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Show</title>${items}</channel></rss>`;
  }

  it('prefers a video media:content over an audio enclosure', () => {
    const [episode] = parsePodcastEpisodes(feed(`
      <item>
        <title>Video episode</title>
        <link>https://show.example/ep1</link>
        <enclosure url="https://cdn.example/audio.mp3" type="audio/mpeg" length="1" />
        <media:group>
          <media:content url="https://cdn.example/video.mp4" type="video/mp4" />
        </media:group>
      </item>`));

    expect(episode.mediaType).toBe('video');
    expect(episode.videoUrl).toBe('https://cdn.example/video.mp4');
    expect(episode.audioUrl).toBeUndefined();
    expect(episodeIsVideo(episode)).toBe(true);
    expect(episodeMediaUrl(episode)).toBe('https://cdn.example/video.mp4');
  });

  it('keeps audio episodes on their enclosure URL', () => {
    const [episode] = parsePodcastEpisodes(feed(`
      <item>
        <title>Audio episode</title>
        <enclosure url="https://cdn.example/audio.mp3" type="audio/mpeg" length="1" />
      </item>`));

    expect(episode.mediaType).toBe('audio');
    expect(episode.audioUrl).toBe('https://cdn.example/audio.mp3');
    expect(episode.videoUrl).toBeUndefined();
    expect(episodeIsVideo(episode)).toBe(false);
    expect(episodeMediaUrl(episode)).toBe('https://cdn.example/audio.mp3');
  });

  it('detects video from the enclosure MIME type or file extension', () => {
    const [byMime] = parsePodcastEpisodes(feed(`
      <item>
        <title>Mime episode</title>
        <enclosure url="https://cdn.example/media" type="video/mp4" length="1" />
      </item>`));
    expect(byMime.mediaType).toBe('video');

    const [byExtension] = parsePodcastEpisodes(feed(`
      <item>
        <title>Extension episode</title>
        <enclosure url="https://cdn.example/episode.webm?token=abc" type="application/octet-stream" length="1" />
      </item>`));
    expect(byExtension.mediaType).toBe('video');
    expect(byExtension.videoUrl).toBe('https://cdn.example/episode.webm?token=abc');
  });
});
