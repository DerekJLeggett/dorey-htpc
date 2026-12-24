import { TestBed } from '@angular/core/testing';
import { provideHttpClient, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firstValueFrom } from 'rxjs';

import { FeedMetadataService } from './feed-metadata.service';
import { NativeMediaService } from './native-media.service';
import { FeedMetadata } from '../models/feed-metadata.model';

const FEEDS: FeedMetadata[] = [
  {
    id: 2,
    feedUrl: 'https://beta.example/rss',
    feedTitle: 'Beta',
    feedDescription: 'Second',
    logoUrl: 'https://beta.example/logo.png',
    categoryId: 10,
    fetchStatus: 'success',
  },
  {
    id: 1,
    feedUrl: 'https://alpha.example/rss',
    feedTitle: 'alpha',
    feedDescription: 'First',
    categoryId: 10,
    fetchStatus: 'warning (no entries)',
  },
  {
    id: 3,
    feedUrl: 'https://gamma.example/rss',
    feedTitle: 'Gamma',
    feedDescription: 'Third',
    categoryId: 11,
    fetchStatus: 'success',
  },
];

const CATEGORIES = [
  { id: 10, name: 'News' },
  { id: 11, name: 'Technology' },
];

describe('FeedMetadataService (bundled catalog)', () => {
  let service: FeedMetadataService;
  let http: HttpTestingController;
  let native: {
    available: boolean;
    rssCatalogFeeds: ReturnType<typeof vi.fn>;
    rssCatalogCategories: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    native = {
      available: true,
      rssCatalogFeeds: vi.fn().mockResolvedValue(FEEDS),
      rssCatalogCategories: vi.fn().mockResolvedValue(CATEGORIES),
    };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr()),
        provideHttpClientTesting(),
        { provide: NativeMediaService, useValue: native },
      ],
    });
    service = TestBed.inject(FeedMetadataService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('lists, searches and filters feeds from the shipped snapshot with no HTTP', async () => {
    const page = await firstValueFrom(service.getAllFeeds(0, 500));
    expect(page.totalItems).toBe(3);
    expect(page.totalPages).toBe(1);
    expect(page.feeds.map((f) => f.feedTitle)).toEqual(['alpha', 'Beta', 'Gamma']);

    const search = await firstValueFrom(service.searchFeeds('gam'));
    expect(search.map((f) => f.id)).toEqual([3]);

    const byCategory = await firstValueFrom(service.getFeedsByCategory(10));
    expect(byCategory.map((f) => f.id)).toEqual([2, 1]);

    const withLogos = await firstValueFrom(service.getFeedsWithLogos());
    expect(withLogos.map((f) => f.id)).toEqual([2]);

    expect(native.rssCatalogFeeds).toHaveBeenCalledTimes(1);
    // afterEach http.verify() fails on any unexpected request.
  });

  it('computes stats and categories locally', async () => {
    const stats = await firstValueFrom(service.getStats());
    expect(stats.totalFeeds).toBe(3);
    expect(stats.feedsWithLogos).toBe(1);
    expect(stats.totalCategories).toBe(2);
    expect(stats.byStatus['success']).toBe(2);
    expect(stats.byStatus['warning (no entries)']).toBe(1);

    const categories = await firstValueFrom(service.getAllCategories());
    expect(categories).toEqual(CATEGORIES);
  });

  it('returns nothing in a plain browser, where no catalog ships', async () => {
    // The bundled snapshot lives in the shell; the retired public API used to
    // stand in for it here, so an empty list is now the honest answer.
    native.available = false;
    native.rssCatalogFeeds.mockResolvedValue(null);
    native.rssCatalogCategories.mockResolvedValue(null);

    const rows = await firstValueFrom(service.getFeedsByCategory(10));
    expect(rows).toEqual([]);
    // afterEach http.verify() proves no fallback request was made.
  });
});
