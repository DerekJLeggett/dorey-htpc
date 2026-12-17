import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, it, expect, vi } from 'vitest';

// A kept file is played through the bridge's MEDIA url (loopback gateway in
// the desktop shell — asset:// media does not play on WebKitGTK), so the
// bridge is what this suite stubs. jsdom has no Tauri internals either.
function asMediaUrl(path: string): string {
  return `http://127.0.0.1:8780/__lan/asset/${encodeURIComponent(path)}`;
}

import { NativeBridgeService } from './native-bridge.service';
import { PodcastAiService } from './podcast-ai.service';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';
import type { PodcastAiEpisode, PodcastCaptureProgress } from '../models/podcast-ai.model';

function row(overrides: Partial<PodcastAiEpisode> = {}): PodcastAiEpisode {
  return {
    episodeId: 'feed#1',
    feedUrl: 'https://show.test/rss',
    podcastTitle: 'The Show',
    title: 'Testing Hardware',
    link: 'https://show.test/1',
    audioUrl: 'https://cdn.test/1.mp3',
    published: null,
    publishedMs: 1,
    durationSeconds: null,
    filePath: 'C:/cache/1.mp3',
    downloadState: 'downloaded',
    downloadError: null,
    bytes: 100,
    transcriptState: 'done',
    transcriptError: null,
    transcriptChars: 500,
    summary: null,
    summaryModel: null,
    summarizedMs: null,
    chapters: null,
    chaptersMs: null,
    wanted: true,
    requested: false,
    updatedMs: 1,
    ...overrides,
  };
}

function setup(rows: PodcastAiEpisode[], available = true) {
  const native = {
    available,
    podcastAiEpisodes: vi.fn(async () => rows),
    podcastAiRefresh: vi.fn(async () => rows),
    podcastAiRequest: vi.fn(async () => rows),
    podcastAiProgress: vi.fn(async () => [] as PodcastCaptureProgress[]),
    podcastAudioCached: vi.fn(
      async (urls: string[]): Promise<Array<string | null>> => urls.map(() => null),
    ),
    podcastAudioCache: vi.fn(async () => null as string | null),
    podcastKeepEpisodes: vi.fn(async () => ({
      effective: 4,
      chosen: null,
      default: 3,
      envSet: true,
    })),
    lastInvokeError: () => null,
  };
  const profiles = { activeProfileId: signal(1) };
  const bridge = {
    mediaFileUrl: vi.fn(async (path: string) => asMediaUrl(path)),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: NativeMediaService, useValue: native },
      { provide: NativeBridgeService, useValue: bridge },
      { provide: ProfileService, useValue: profiles },
    ],
  });
  return { service: TestBed.inject(PodcastAiService), native };
}

describe('PodcastAiService', () => {
  it('maps stored rows onto the episodes the page parsed from each feed', async () => {
    const { service } = setup([
      row(),
      row({ episodeId: 'feed#2', audioUrl: null, link: 'https://show.test/2', title: 'Two' }),
    ]);
    await service.load();

    // Matched by enclosure URL, then by link/title for feeds without one.
    expect(service.forEpisode('https://show.test/rss', { audioUrl: 'https://cdn.test/1.mp3' })).toBeTruthy();
    expect(
      service.forEpisode('https://show.test/rss', { audioUrl: 'https://cdn.test/1.mp3' })?.title,
    ).toBe('Testing Hardware');
    expect(service.forEpisode('https://show.test/rss', { link: 'https://show.test/2' })?.title).toBe('Two');
    // Another profile's show must never match.
    expect(service.forEpisode('https://other.test/rss', { link: 'https://show.test/2' })).toBeNull();
  });

  it('lists the episodes the shell keeps, and survives a shell that cannot say', async () => {
    const { service, native } = setup([]);
    await vi.waitFor(() => expect(service.keepCount()).toBe(4));

    // An older shell predates the command: the page falls back to the default
    // rather than throwing out of the service constructor.
    delete (native as { podcastKeepEpisodes?: unknown }).podcastKeepEpisodes;
    service.keepCount.set(3);
    await service.loadKeepCount();
    expect(service.keepCount()).toBe(3);
  });

  it('labels each pipeline stage and explains a blocked one', () => {
    const { service } = setup([]);
    expect(service.stageLabel(row({ downloadState: 'downloading' }))).toBe('Downloading…');
    expect(service.stageLabel(row({ transcriptState: 'running' }))).toBe('Transcribing…');
    expect(service.stageLabel(row({ transcriptState: 'pending', transcriptError: 'x' }))).toBe(
      'Waiting for speech-to-text',
    );
    expect(service.stageLabel(row({ downloadState: 'failed' }))).toBe('Download failed');
    expect(service.stageLabel(row({ summary: 'done', summaryModel: 'm' }))).toBe('Summarized');

    expect(service.failureFor(row({ downloadState: 'failed', downloadError: '404' }))).toBe('404');
    expect(service.failureFor(row({ transcriptState: 'failed', transcriptError: 'whisper' }))).toBe(
      'whisper',
    );
    expect(service.failureFor(row({ summary: 'done' }))).toBeNull();
  });

  it('formats live capture progress so a long video episode moves', async () => {
    const { service, native } = setup([
      row({ durationSeconds: 4459, summary: null, downloadState: 'downloading' }),
    ]);
    await service.load();
    const episode = service.episodes()[0];
    // Nothing in flight: the plain stage words.
    expect(service.progressFor(episode)).toBeNull();
    expect(service.progressLabel(episode)).toBe('Downloading…');

    native.podcastAiProgress.mockResolvedValue([
      {
        episodeId: 'feed#1',
        feedUrl: 'https://show.test/rss',
        stage: 'extracting',
        percent: 42.4,
        bytes: 21_000_000,
        seconds: 190,
      },
    ]);
    await service.loadProgress();
    expect(service.progressFor(episode)?.stage).toBe('extracting');
    expect(service.progressLabel(episode)).toBe(
      'Extracting audio… · 42% · 3:10 of 1:14:19',
    );

    // An unknown total still shows bytes, so a plain audio download moves too.
    native.podcastAiProgress.mockResolvedValue([
      {
        episodeId: 'feed#1',
        feedUrl: 'https://show.test/rss',
        stage: 'downloading',
        percent: null,
        bytes: 12_000_000,
        seconds: null,
      },
    ]);
    await service.loadProgress();
    expect(service.progressLabel(episode)).toBe('Downloading… · 12.0 MB');

    // An episode the shell is not working on never shows another's progress.
    expect(
      service.progressFor(row({ episodeId: 'feed#other', feedUrl: 'https://show.test/rss' })),
    ).toBeNull();
  });

  it('plays kept episode audio from disk and asks for the rest', async () => {
    const url = 'https://cdn.test/1.mp3';
    const { service, native } = setup([row()]);
    native.podcastAudioCached.mockResolvedValue(['C:/cache/1.mp3']);

    await service.hydrateAudio([url]);
    expect(service.localAudioFor(url)).toBe(asMediaUrl('C:/cache/1.mp3'));
    // A second page load does not re-ask about a URL it already checked.
    await service.hydrateAudio([url]);
    expect(native.podcastAudioCached).toHaveBeenCalledTimes(1);

    // Keeping an episode that is already on disk is a no-op.
    await service.cacheAudio(url);
    expect(native.podcastAudioCache).not.toHaveBeenCalled();

    // A new episode is cached once; the next play finds it locally.
    native.podcastAudioCache.mockResolvedValue('C:/cache/2.mp3');
    await service.cacheAudio('https://cdn.test/2.mp3');
    expect(native.podcastAudioCache).toHaveBeenCalledWith('https://cdn.test/2.mp3');
    expect(service.localAudioFor('https://cdn.test/2.mp3')).toBe(asMediaUrl('C:/cache/2.mp3'));
    // Nothing cached / not a shell: null, never a broken src.
    expect(service.localAudioFor('https://cdn.test/3.mp3')).toBeNull();
  });

  it('exposes stored topic markers sorted, for the feed and for the player bar', async () => {
    const { service } = setup([
      row({
        chapters: [
          { startSeconds: 754, title: 'Interview: Ada Lovelace' },
          { startSeconds: 0, title: 'Cold open' },
          { startSeconds: -3, title: ' Bogus ' },
        ],
        chaptersMs: 5,
      }),
    ]);
    await service.load();

    expect(service.chaptersFor('https://show.test/rss', { audioUrl: 'https://cdn.test/1.mp3' })).toEqual(
      [
        { startSeconds: 0, title: 'Cold open' },
        { startSeconds: 0, title: 'Bogus' },
        { startSeconds: 754, title: 'Interview: Ada Lovelace' },
      ],
    );
    // The player bar only knows the media URL and title.
    expect(service.chaptersForMedia('https://cdn.test/1.mp3', null).length).toBe(3);
    expect(service.chaptersForMedia(null, 'Testing Hardware').length).toBe(3);
    expect(service.chaptersForMedia('https://cdn.test/unknown.mp3', 'Other').length).toBe(0);
  });

  it('returns an empty timeline for rows the shell has not captured', async () => {
    const { service } = setup([row({ chapters: null })]);
    await service.load();
    expect(service.chaptersFor('https://show.test/rss', { audioUrl: 'https://cdn.test/1.mp3' })).toEqual(
      [],
    );
    expect(service.chaptersFor('https://show.test/rss', { audioUrl: 'https://cdn.test/none.mp3' })).toEqual(
      [],
    );
  });

  it('degrades quietly in a plain browser (no shell)', async () => {
    const { service, native } = setup([row()], false);
    await service.load();
    await service.request('k', 'https://show.test/rss', 'https://cdn.test/1.mp3');
    expect(native.podcastAiEpisodes).not.toHaveBeenCalled();
    expect(native.podcastAiRequest).not.toHaveBeenCalled();
    expect(service.episodes()).toEqual([]);
  });
});
