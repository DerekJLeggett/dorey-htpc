import { describe, expect, it, vi, beforeEach } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { ArtistInfoService } from './artist-info.service';
import { NativeBridgeService } from './native-bridge.service';
import { WikimediaService, type ArtistPageInfo } from './wikimedia.service';

/**
 * The now-playing bar's enrichment lookup: iTunes Search API for album
 * artwork, WikimediaService for the artist photo + bio + MusicBrainz link.
 * The Wikipedia half used to be a bare REST summary call, which returned
 * nothing for disambiguation pages and names whose article title differs
 * from the tag; the scoped search lives in WikimediaService (and is tested
 * there) — this spec pins the composition and the bar's bio budget.
 */
describe('ArtistInfoService', () => {
  let getJson: ReturnType<typeof vi.fn>;
  let lookupArtist: ReturnType<typeof vi.fn>;

  const setup = (itunes: unknown, wiki: ArtistPageInfo | null) => {
    getJson = vi.fn((url: string) => {
      if (url.includes('itunes.apple.com')) {
        return Promise.resolve(itunes);
      }
      return Promise.resolve(null);
    });
    lookupArtist = vi.fn(() => Promise.resolve(wiki));
    TestBed.overrideProvider(NativeBridgeService, {
      useValue: { getJson, fetch: vi.fn() },
    });
    TestBed.overrideProvider(WikimediaService, {
      useValue: { lookupArtist },
    });
    return TestBed.inject(ArtistInfoService);
  };

  beforeEach(() => {
    TestBed.configureTestingModule({});
  });

  it('combines iTunes artwork with the Wikipedia photo, bio and MusicBrainz link', async () => {
    const svc = setup(
      { results: [{ artworkUrl100: 'https://mzstatic.com/x/100x100bb.jpg' }] },
      {
        title: 'The Beatles',
        extract:
          'The Beatles were an English rock band formed in Liverpool in 1960. ' + 'x'.repeat(400),
        image: 'https://thumb.wikimedia.org/fabfour.png',
        url: 'https://en.wikipedia.org/wiki/The_Beatles',
        musicbrainzUrl: 'https://musicbrainz.org/artist/b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d',
      },
    );
    const info = await svc.lookup('Imagine', 'John Lennon');
    expect(info.songArtwork).toContain('600x600bb');
    expect(info.artistImage).toBe('https://thumb.wikimedia.org/fabfour.png');
    expect(info.bio).toMatch(/English rock band/);
    // Truncated to a short excerpt with an ellipsis, not a full article dump.
    expect(info.bio!.length).toBeLessThan(330);
    expect(info.bio!.endsWith('…')).toBe(true);
    expect(info.wikiUrl).toBe('https://en.wikipedia.org/wiki/The_Beatles');
    expect(info.musicbrainzUrl).toContain('musicbrainz.org/artist/');
  });

  it('shows no bio when Wikimedia resolves nothing (disambiguation, no article)', async () => {
    const svc = setup({ results: [] }, null);
    const info = await svc.lookup('Radio', 'Radio');
    expect(info.artistImage).toBeUndefined();
    expect(info.bio).toBeUndefined();
    expect(info.musicbrainzUrl).toBeUndefined();
  });

  it('resolves to empty fields when both lookups fail (never throws)', async () => {
    getJson = vi.fn(() => Promise.reject(new Error('offline')));
    lookupArtist = vi.fn(() => Promise.reject(new Error('offline')));
    TestBed.overrideProvider(NativeBridgeService, {
      useValue: { getJson, fetch: vi.fn() },
    });
    TestBed.overrideProvider(WikimediaService, {
      useValue: { lookupArtist },
    });
    const svc = TestBed.inject(ArtistInfoService);
    const info = await svc.lookup('Song', 'Artist');
    expect(info).toEqual({});
  });

  it('caches a song/artist pair — a 15 s metadata poll re-hits nothing', async () => {
    const svc = setup({ results: [] }, null);
    await svc.lookup('Song', 'Artist');
    const calls = getJson.mock.calls.length;
    await svc.lookup('Song', 'Artist');
    await svc.lookup('Song', 'Artist');
    expect(getJson.mock.calls.length).toBe(calls);
  });

  it('no song and no artist → no catalog request at all', async () => {
    const svc = setup({ results: [] }, null);
    await svc.lookup(undefined, undefined);
    expect(getJson).not.toHaveBeenCalled();
    expect(lookupArtist).not.toHaveBeenCalled();
  });
});
