import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { PodcastBrowserComponent } from './podcast-browser.component';
import { PodcastService } from '../../services/podcast.service';
import { UiStateService } from '../../services/ui-state.service';
import { LocaleService } from '../../services/locale.service';
import { NativeMediaService } from '../../services/native-media.service';

describe('PodcastBrowserComponent', () => {
  let fixture: ComponentFixture<PodcastBrowserComponent>;
  let component: PodcastBrowserComponent;
  /** Whether a shell answers this page; a test flips it before creating one. */
  let nativeAvailable = true;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PodcastBrowserComponent],
      providers: [
        {
          provide: PodcastService,
          useValue: {
            // Never-emitting subject: ngOnInit's subscription chain must stay
            // inert so tests control component state via setPodcasts directly
            // (an of([]) here would synchronously wipe the data under test).
            getMyPodcastSubscriptions: () => new Subject(),
            browse: () => of({ content: [], totalPages: 0 }),
            getTopPodcasts: () => of({ content: [], totalPages: 0 }),
            getRecentPodcasts: () => of({ content: [], totalPages: 0 }),
            searchPodcasts: () => of({ content: [], totalPages: 0 }),
            getPodcastsByCategory: () => of({ content: [], totalPages: 0 }),
            getPodcastsByLanguage: () => of({ content: [], totalPages: 0 }),
            getCategories: () => of({ categories: [] }),
            getLanguageStats: () => of({ languages: [] }),
          },
        },
        {
          provide: UiStateService,
          useValue: {
            showFiltersPanel: () => false,
            closeFiltersPanel: () => undefined,
          },
        },
        {
          provide: LocaleService,
          useValue: {
            languageCode: () => '',
          },
        },
        {
          // A browser tab has no shell, and the catalogue is not fetched: it is
          // a snapshot inside the app. The empty state has to say so.
          provide: NativeMediaService,
          useValue: {
            get available() {
              return nativeAvailable;
            },
            // The page mounts the now-playing bar, which starts the podcast
            // pipeline's poll loop. A mock carrying only `available` makes
            // that loop reject UNHANDLED ("podcastAiProgress is not a
            // function"), and vitest counts an unhandled rejection as a
            // failure of the whole suite even though every test passed.
            podcastAiEpisodes: async () => [],
            podcastAiProgress: async () => [],
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PodcastBrowserComponent);
    component = fixture.componentInstance;
    // These tests exercise the browse grid; the page now defaults to the
    // subscriptions-first view, which hides the catalog entirely.
    component.pageView.set('browse');
  });

  it('lands on My Subscriptions even when a browse tab was stored', () => {
    // Subscribed-first is the landing view; browse is per-session only.
    localStorage.setItem('podcast_page_view', 'browse');
    const fresh = TestBed.createComponent(PodcastBrowserComponent);
    expect(fresh.componentInstance.pageView()).toBe('mine');
    fresh.destroy();
    localStorage.removeItem('podcast_page_view');
  });

  it('says the catalogue ships inside the app when no shell answers it', () => {
    nativeAvailable = false;
    const offline = TestBed.createComponent(PodcastBrowserComponent);
    offline.componentInstance.pageView.set('browse');
    offline.componentInstance.setPodcasts([]);
    offline.detectChanges();
    const note = (offline.nativeElement as HTMLElement).querySelector('.shellless-note');
    expect(note?.textContent).toContain('ships inside the app');
    offline.destroy();

    // A shell that answers says nothing extra: the note is about a MISSING
    // source, not about an empty catalogue.
    nativeAvailable = true;
    const grounded = TestBed.createComponent(PodcastBrowserComponent);
    grounded.componentInstance.pageView.set('browse');
    grounded.componentInstance.setPodcasts([]);
    grounded.detectChanges();
    expect((grounded.nativeElement as HTMLElement).querySelector('.shellless-note')).toBeNull();
    grounded.destroy();
  });

  it('renders a safe fallback when a podcast title is missing', () => {
    component.setPodcasts([
      {
        id: 1,
        url: 'https://example.com/feed.xml',
        link: 'https://example.com',
        title: undefined as any,
        episodeCount: 0,
        popularityScore: 0,
      },
    ]);

    fixture.detectChanges();

    const fallback = fixture.nativeElement.querySelector('.pb-card__art-fallback span');
    expect(fallback?.textContent.trim()).toBe('P');
  });

  it('applies category and language filters to the displayed list', () => {
    component.setPodcasts([
      {
        id: 1,
        url: 'https://example.com/feed1.xml',
        title: 'Tech Talk',
        language: 'English',
        category1: 'Technology',
        episodeCount: 10,
        popularityScore: 5,
      } as any,
      {
        id: 2,
        url: 'https://example.com/feed2.xml',
        title: 'Daily News',
        language: 'Spanish',
        category1: 'News',
        episodeCount: 12,
        popularityScore: 6,
      } as any,
    ]);

    component.selectedCategory.set('Technology');
    component.selectedLanguage.set('english');

    expect(component.filteredPodcasts().map((podcast) => podcast.id)).toEqual([1]);
  });

  it('applies media type, content rating and popularity filters', () => {
    component.setPodcasts([
      {
        id: 1, url: 'https://example.com/video.xml', title: 'Video Show',
        medium: 'video', explicit: 1, popularityScore: 20, episodeCount: 4,
      } as any,
      {
        id: 2, url: 'https://example.com/music.xml', title: 'Music Show',
        medium: 'music', explicit: 0, popularityScore: 3, episodeCount: 8,
      } as any,
      {
        id: 3, url: 'https://example.com/news.xml', title: 'Clean News',
        medium: 'audio', explicit: 0, popularityScore: 50, episodeCount: 12,
      } as any,
    ]);

    component.selectedMedium.set('video');
    expect(component.filteredPodcasts().map((p) => p.id)).toEqual([1]);

    component.selectedMedium.set('');
    component.selectedExplicit.set('clean');
    expect(component.filteredPodcasts().map((p) => p.id)).toEqual([2, 3]);

    component.selectedExplicit.set('');
    component.minPopularity.set(10);
    expect(component.filteredPodcasts().map((p) => p.id)).toEqual([1, 3]);
  });
});
