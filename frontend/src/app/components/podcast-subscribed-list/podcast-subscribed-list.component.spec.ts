import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';

import { PodcastSubscribedListComponent } from './podcast-subscribed-list.component';
import { PodcastService } from '../../services/podcast.service';
import { PodcastAiService } from '../../services/podcast-ai.service';
import { ArtworkProxyService } from '../../services/artwork-proxy.service';
import type { PodcastAiEpisode, PodcastCaptureProgress } from '../../models/podcast-ai.model';

const PODCAST = {
  id: 'pod-1',
  url: 'https://show.test/rss',
  title: 'The Show',
  description: 'A show about things.',
  episodeCount: 2,
} as never;

const EPISODE = {
  title: 'Testing Hardware',
  link: 'https://show.test/episode-1',
  pubDate: 'Wed, 21 Oct 2026 12:00:00 GMT',
  audioUrl: 'https://cdn.test/1.mp3',
};

function aiRow(overrides: Partial<PodcastAiEpisode> = {}): PodcastAiEpisode {
  return {
    episodeId: 'https://show.test/rss#g1',
    feedUrl: 'https://show.test/rss',
    podcastTitle: 'The Show',
    title: 'Testing Hardware',
    link: 'https://show.test/episode-1',
    audioUrl: 'https://cdn.test/1.mp3',
    published: 'Wed, 21 Oct 2026 12:00:00 GMT',
    publishedMs: 1_792_584_000_000,
    durationSeconds: 120,
    filePath: 'C:/cache/deadbeef.mp3',
    downloadState: 'downloaded',
    downloadError: null,
    bytes: 4_000_000,
    transcriptState: 'done',
    transcriptError: null,
    transcriptChars: 1200,
    summary: 'A simulated lunar environment tests hardware against dust.',
    summaryModel: 'qwen3.5:latest',
    summarizedMs: Date.now() - 2 * 60 * 60 * 1000,
    chapters: null,
    chaptersMs: null,
    wanted: true,
    requested: false,
    updatedMs: Date.now(),
    ...overrides,
  };
}

describe('PodcastSubscribedListComponent AI summaries', () => {
  function setup(
    row: PodcastAiEpisode | null,
    available = true,
    episodes: unknown[] = [EPISODE],
    failure: string | null = null,
    live: PodcastCaptureProgress | null = null,
    localAudio: string | null = null,
  ) {
    // The card reads a per-show window through `keepFor`, and a stub that
    // ignored the signals would leave the template with nothing to track: an
    // OnPush component then renders once and never again, which reads as a
    // page that ignores a saved number.
    const keepCount = signal(3);
    const keepOverrides = signal<Record<string, number>>({});
    const ai = {
      available,
      error: signal<string | null>(null),
      refreshing: signal(false),
      requesting: signal<Record<string, boolean>>({}),
      keepCount,
      startPolling: vi.fn(),
      stopPolling: vi.fn(),
      forEpisode: vi.fn(() => row),
      chaptersFor: vi.fn(() => row?.chapters ?? []),
      chaptersForMedia: vi.fn(() => []),
      stageLabel: vi.fn((r: PodcastAiEpisode) => (r.summary ? 'Summarized' : 'Downloading…')),
      progressFor: vi.fn(() => live),
      localAudioFor: vi.fn(() => localAudio),
      hydrateAudio: vi.fn(async () => undefined),
      cacheAudio: vi.fn(async () => undefined),
      progressLabel: vi.fn((r: PodcastAiEpisode) =>
        live
          ? `Extracting audio… · ${Math.round(live.percent ?? 0)}%`
          : r.summary
            ? 'Summarized'
            : 'Downloading…',
      ),
      failureFor: vi.fn(() => failure),
      relativeTime: vi.fn(() => '2h ago'),
      request: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
      episodes: signal(row ? [row] : []),
      trimming: signal<Record<string, boolean>>({}),
      trimShow: vi.fn(async () => 0),
      keepOverrides,
      keepFor: vi.fn((url: string) => keepOverrides()[url] ?? keepCount()),
      setKeepOverride: vi.fn(async () => 3),
    };
    TestBed.configureTestingModule({
      imports: [PodcastSubscribedListComponent],
      providers: [
        {
          provide: PodcastService,
          useValue: {
            getMyPodcastSubscriptions: () => of([PODCAST]),
            getPodcastEpisodes: () => of(episodes),
            unsubscribeFromPodcast: () => of({}),
          },
        },
        { provide: PodcastAiService, useValue: ai },
        {
          provide: ArtworkProxyService,
          useValue: { resolve: async (url: string) => url },
        },
      ],
    });
    const fixture = TestBed.createComponent(PodcastSubscribedListComponent);
    fixture.detectChanges();
    return { fixture, ai };
  }

  it('renders a stored summary under its episode', () => {
    const { fixture } = setup(aiRow());
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('AI summary');
    expect(text).toContain('A simulated lunar environment tests hardware against dust.');
    expect(text).toContain('qwen3.5:latest');
    expect(text).toContain('2h ago');
    // A summarized row never shows the "request" button.
    expect(text).not.toContain('Queued…');
  });

  it('says how much the whole cache holds', () => {
    const { fixture } = setup(aiRow());
    // The fixture's one captured row is 4 MB; the header totals what the shell
    // really has on disk, not what the feeds advertise.
    expect(fixture.nativeElement.textContent).toContain('3.8 MB');
  });

  it('applies a show\'s retained window from its own card', async () => {
    const { fixture, ai } = setup(aiRow());
    const host = fixture.nativeElement as HTMLElement;
    const trim = Array.from(host.querySelectorAll('button')).find((button) =>
      (button.textContent || '').includes('Trim now'),
    ) as HTMLButtonElement | undefined;
    expect(trim).toBeTruthy();
    trim!.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(ai.trimShow).toHaveBeenCalled();
    // 0 captures removed is an ANSWER: the shell already enforces the window
    // on its own passes, so the card says so instead of going silent.
    expect(host.textContent).toContain('already keeping 3');
  });

  it('lists only the newest episodes the shell keeps, and the rest on request', () => {
    const four = [1, 2, 3, 4].map((n) => ({
      ...EPISODE,
      title: `Episode ${n}`,
      link: `https://show.test/${n}`,
      audioUrl: `https://cdn.test/${n}.mp3`,
    }));
    const { fixture, ai } = setup(aiRow(), true, four);
    ai.keepCount.set(2);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const rows = () => host.querySelectorAll('.episode-item').length;
    // The header says what the window holds, so the count is visible before the
    // list is expanded.
    // Two kept of the four the feed published — the badge is the window, not
    // the feed's size (which the `episodes` badge beside it already names).
    expect(host.textContent).toContain('2 kept');
    expect(rows()).toBe(2);
    expect(host.textContent).toContain('Show older episodes (2 more)');
    // The window is dated by the oldest episode it keeps, and revealing the
    // rest of the feed must not move that date (it is the KEPT window, not the
    // list on screen).
    const since = () =>
      Array.from(host.querySelectorAll('.episodes-since')).map((n) =>
        (n.textContent || '').replace(/\s+/g, ' ').trim(),
      );
    expect(since()[0]).toMatch(/^kept back to /);
    // Two kept episodes × the fixture row's 4 MB, in the binary units the app
    // uses everywhere else.
    expect(host.textContent).toContain('7.6 MB on disk');

    (host.querySelector('.episode-older-btn') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(rows()).toBe(4);
    expect(host.textContent).toContain('Show only the newest 2');

    (host.querySelector('.episode-older-btn') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(rows()).toBe(2);
  });

  it('lists a show at the number of episodes it keeps itself', () => {
    const four = [1, 2, 3, 4].map((n) => ({
      ...EPISODE,
      title: `Episode ${n}`,
      link: `https://show.test/${n}`,
      audioUrl: `https://cdn.test/${n}.mp3`,
    }));
    const { fixture, ai } = setup(aiRow(), true, four);
    ai.keepCount.set(3);
    // The shell says this show keeps one, whatever the global count is.
    ai.keepOverrides.set({ 'https://show.test/rss': 1 });
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelectorAll('.episode-item').length).toBe(1);
    expect(host.textContent).toContain('1 kept');
    const field = host.querySelector('.keep-field input') as HTMLInputElement;
    expect(field.value).toBe('1');
  });

  it("saves a show's own window from its card", async () => {
    const { fixture, ai } = setup(aiRow());
    const host = fixture.nativeElement as HTMLElement;
    const field = host.querySelector('.keep-field input') as HTMLInputElement;
    expect(field).toBeTruthy();
    field.value = '2';
    field.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(ai.setKeepOverride).toHaveBeenCalledWith(expect.any(String), 2);
    // The field shows what the shell reports, so a number it refused cannot
    // stay on screen as if it had been saved.
    expect(field.value).toBe('3');
  });

  it("keeps the badge on a show's window when its feed lists fewer episodes", () => {
    // The window is what the card's own field says; the `episodes` badge beside
    // it is the feed's size. Capping one by the other is how a card showed
    // "1 kept" while its keep field read 3.
    const { fixture, ai } = setup(aiRow(), true, [EPISODE]);
    ai.keepCount.set(5);
    fixture.detectChanges();

    const badge = fixture.nativeElement.querySelector('.meta-badge--kept') as HTMLElement;
    expect((badge.textContent || '').replace(/\s+/g, ' ').trim()).toBe('5 kept');
  });

  it('marks an episode the user asked for as kept past retention', () => {
    const { fixture } = setup(aiRow({ requested: true, wanted: false }));
    const kept = fixture.nativeElement.querySelector('.episode-kept') as HTMLElement | null;
    expect(kept?.textContent?.trim()).toBe('Kept');
    expect(kept?.getAttribute('title')).toContain('kept even after retention');
  });

  it('plays a kept episode from disk and asks to keep a new one', () => {
    const kept = 'asset://localhost/C%3A/cache/1.mp3';
    const { fixture, ai } = setup(aiRow(), true, [EPISODE], null, null, kept);
    const component = fixture.componentInstance as unknown as {
      toggleEpisode(episode: unknown, podcastId: string): void;
      getMediaUrl(episode: unknown): string;
    };

    component.toggleEpisode(EPISODE, 'pod-1');
    expect(component.getMediaUrl(EPISODE)).toBe(kept);
    // Already on disk: nothing to download.
    expect(ai.cacheAudio).not.toHaveBeenCalled();
  });

  it('asks the shell to keep an episode that is not on disk yet', () => {
    const { fixture, ai } = setup(aiRow(), true, [EPISODE]);
    (fixture.componentInstance as unknown as {
      toggleEpisode(episode: unknown, podcastId: string): void;
      getMediaUrl(episode: unknown): string;
    }).toggleEpisode(EPISODE, 'pod-1');

    // Streaming for now, kept for the next play (and offline).
    expect(
      (fixture.componentInstance as unknown as { getMediaUrl(e: unknown): string }).getMediaUrl(
        EPISODE,
      ),
    ).toBe('https://cdn.test/1.mp3');
    // The page hydrates the whole list on load; the selection adds this one.
    expect(ai.hydrateAudio).toHaveBeenCalled();
    expect(ai.cacheAudio).toHaveBeenCalledWith('https://cdn.test/1.mp3');
  });

  it('does not mark an automatic capture as kept', () => {
    // Automatic captures are what retention sweeps; only a user's own ask is
    // exempt, so a badge there would be a lie.
    const { fixture } = setup(aiRow({ requested: false }));
    expect(fixture.nativeElement.querySelector('.episode-kept')).toBeNull();
  });

  it('shows live extraction progress with a fill while a video is captured', () => {
    const { fixture } = setup(
      aiRow({ summary: null, transcriptState: 'pending', downloadState: 'downloading' }),
      true,
      [EPISODE],
      null,
      {
        episodeId: 'https://show.test/rss#g1',
        feedUrl: 'https://show.test/rss',
        stage: 'extracting',
        percent: 42.4,
        bytes: 21_000_000,
        seconds: 190,
      },
    );
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Extracting audio… · 42%');
    const bar = fixture.nativeElement.querySelector('.episode-ai__bar > span') as HTMLElement | null;
    expect(bar?.style.width).toBe('42.4%');
  });

  it('shows progress instead of a summary while the pipeline runs', () => {
    const { fixture } = setup(aiRow({ summary: null, transcriptState: 'running' }));
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Downloading…');
    expect(text).not.toContain('A simulated lunar environment');
  });

  it('keeps a retry on a failed episode instead of a dead end', () => {
    const { fixture, ai } = setup(
      aiRow({ summary: null, transcriptState: 'failed', transcriptError: 'no text sidecar' }),
      true,
      [EPISODE],
      'no text sidecar',
    );
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Retry AI summary');
    expect(text).toContain('no text sidecar');

    const button = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((b) => b.textContent?.trim() === 'Retry AI summary');
    button!.click();
    expect(ai.request).toHaveBeenCalledWith(
      'https://show.test/rss|https://cdn.test/1.mp3',
      'https://show.test/rss',
      'https://cdn.test/1.mp3',
    );
  });

  it('offers an on-demand summary for episodes the shell has not seen yet', () => {
    const { fixture, ai } = setup(null);
    const button = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((b) => b.textContent?.trim() === 'AI summary');
    expect(button).toBeTruthy();

    button!.click();
    expect(ai.request).toHaveBeenCalledWith(
      'https://show.test/rss|https://cdn.test/1.mp3',
      'https://show.test/rss',
      'https://cdn.test/1.mp3',
    );
  });

  it('lists topic markers under the summary and jumps to one on click', () => {
    const { fixture } = setup(
      aiRow({
        chapters: [
          { startSeconds: 0, title: 'Cold open' },
          { startSeconds: 754, title: 'Interview: Ada Lovelace' },
        ],
      }),
    );
    const chips = Array.from(
      fixture.nativeElement.querySelectorAll('.topic-chip') as NodeListOf<HTMLButtonElement>,
    );
    expect(chips.length).toBe(2);
    expect(chips[1].textContent?.trim()).toBe('12:34 Interview: Ada Lovelace');
    expect(chips[1].getAttribute('title')).toBe('Play from 12:34');

    // Clicking a topic selects its episode; the seek lands once metadata has
    // loaded (a fresh <audio> src resets currentTime).
    const component = fixture.componentInstance as unknown as {
      pendingSeekSeconds: number | null;
      onMiniLoadedMetadata(event: Event): void;
    };
    chips[1].click();
    expect(component.pendingSeekSeconds).toBe(754);

    const audio = document.createElement('audio');
    Object.defineProperty(audio, 'duration', { value: 1800, configurable: true });
    component.onMiniLoadedMetadata({ target: audio } as unknown as Event);
    expect(audio.currentTime).toBe(754);
    expect(component.pendingSeekSeconds).toBeNull();
  });

  it('offers a summary for a video-only episode (the shell extracts its audio)', () => {
    const { fixture, ai } = setup(null, true, [
      {
        title: 'Video Episode',
        link: 'https://show.test/video-1',
        videoUrl: 'https://media-cdn.test/ep1.mp4',
        mediaType: 'video',
      },
    ]);

    const button = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((b) => b.textContent?.trim() === 'AI summary');
    expect(button).toBeTruthy();
    expect(button!.getAttribute('title')).toContain('Extract this video episode');

    button!.click();
    expect(ai.request).toHaveBeenCalledWith(
      'https://show.test/rss|https://media-cdn.test/ep1.mp4',
      'https://show.test/rss',
      'https://media-cdn.test/ep1.mp4',
    );
  });

  it('renders the subscribed shows before any feed has answered', () => {
    // A slow feed must not hold the whole page: the shows are on screen as soon
    // as the subscription list arrives, each card filling in on its own.
    const feed = new Subject<unknown[]>();
    TestBed.configureTestingModule({
      imports: [PodcastSubscribedListComponent],
      providers: [
        {
          provide: PodcastService,
          useValue: {
            getMyPodcastSubscriptions: () => of([PODCAST]),
            getPodcastEpisodes: () => feed.asObservable(),
            unsubscribeFromPodcast: () => of({}),
          },
        },
        {
          provide: PodcastAiService,
          useValue: {
            available: false,
            episodes: signal([]),
            trimming: signal<Record<string, boolean>>({}),
            trimShow: vi.fn(async () => null),
            keepOverrides: signal<Record<string, number>>({}),
            keepFor: vi.fn(() => 3),
            setKeepOverride: vi.fn(async () => null),
            error: signal<string | null>(null),
            refreshing: signal(false),
            requesting: signal<Record<string, boolean>>({}),
      keepCount: signal(3),
            startPolling: vi.fn(),
            forEpisode: vi.fn(() => null),
            chaptersFor: vi.fn(() => []),
            progressFor: vi.fn(() => null),
            localAudioFor: vi.fn(() => null),
            hydrateAudio: vi.fn(async () => undefined),
            cacheAudio: vi.fn(async () => undefined),
            progressLabel: vi.fn(() => ''),
            failureFor: vi.fn(() => null),
            relativeTime: vi.fn(() => null),
            request: vi.fn(async () => undefined),
            refresh: vi.fn(async () => undefined),
          },
        },
        {
          provide: ArtworkProxyService,
          useValue: { resolve: async (url: string) => url },
        },
      ],
    });
    const fixture = TestBed.createComponent(PodcastSubscribedListComponent);
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('The Show');
    expect(text).not.toContain('Loading subscriptions...');
    expect(text).toContain('Loading recent episodes');

    // The feed lands later and fills that card in place.
    feed.next([EPISODE]);
    feed.complete();
    fixture.detectChanges();
    const after = fixture.nativeElement.textContent as string;
    expect(after).toContain('Testing Hardware');
    expect(after).not.toContain('Loading recent episodes');
  });

  it('hides the AI affordances in a plain browser (no shell)', () => {
    const { fixture } = setup(null, false);
    const text = fixture.nativeElement.textContent as string;
    expect(text).not.toContain('AI summary');
    expect(text).not.toContain('Check for new episodes');
  });
});
