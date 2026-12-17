import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import {
  WikimediaService,
  hitScore,
  licenseVerdict,
  pickSearchHit,
  plainText,
  retryAfterMs,
  stationSearchQuery,
  stripTrackingParams,
  withCorsOrigin,
} from './wikimedia.service';
import { NativeBridgeService } from './native-bridge.service';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';

/**
 * The Wikimedia client backs the station card, the artist bio fallback and
 * the licence-gated logo resolver. The traps it exists to avoid (all
 * observed against the live API):
 *  - "KJZZ" is a DISAMBIGUATION page (marked with an EMPTY pageprops value,
 *    so presence — not truthiness — is the signal); the station is "KJZZ (FM)".
 *  - Wikipedia hosts fair-use logos next to free ones — only free files may
 *    be shown.
 *  - CDN thumbnails arrive with utm_* campaign params.
 *  - A burst of requests earns HTTP 429 with a Retry-After.
 */
describe('WikimediaService', () => {
  type Handler = (url: URL) => unknown;
  let handler: Handler;
  let fetchMock: ReturnType<typeof vi.fn>;
  let nativeMedia: { available: boolean; wikiCacheGet: ReturnType<typeof vi.fn>; wikiCachePut: ReturnType<typeof vi.fn> };
  let activeProfile = 1;

  const page = (over: Record<string, unknown>) => ({
    query: { pages: [{ title: 'Article', ...over }] },
  });

  /** Payload → Response; a Response handler value passes through untouched. */
  const asResponse = (out: unknown): Response => {
    if (out instanceof Response) {
      return out;
    }
    if (out == null) {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const setup = (h: Handler): WikimediaService => {
    handler = h;
    fetchMock = vi.fn((url: string) => Promise.resolve(asResponse(handler(new URL(url)))));
    TestBed.overrideProvider(NativeBridgeService, {
      useValue: { fetch: fetchMock, getJson: vi.fn() },
    });
    TestBed.overrideProvider(NativeMediaService, { useValue: nativeMedia });
    TestBed.overrideProvider(ProfileService, {
      useValue: { activeProfileId: () => activeProfile },
    });
    return TestBed.inject(WikimediaService);
  };

  /** Dispatch on the Action API params a call actually sends. */
  const api = (over: { search?: unknown; pages?: unknown; imageinfo?: unknown; claims?: unknown }): Handler =>
    (url) => {
      if (url.searchParams.get('list') === 'search') return over.search ?? { query: { search: [] } };
      if (url.searchParams.get('prop') === 'imageinfo') return over.imageinfo ?? page({});
      if (url.searchParams.get('action') === 'wbgetclaims') return over.claims ?? { claims: {} };
      return over.pages ?? page({ missing: true });
    };

  beforeEach(() => {
    TestBed.configureTestingModule({});
    fetchMock = vi.fn();
    activeProfile = 1;
    nativeMedia = {
      available: false,
      wikiCacheGet: vi.fn(async () => null),
      wikiCachePut: vi.fn(async () => undefined),
    };
  });

  it('resolves a station article, its lead image and the Wikidata official site', async () => {
    const svc = setup(api({
      pages: page({
        title: 'KJZZ (FM)',
        extract: 'KJZZ (91.5 FM) is a National Public Radio member station in Phoenix, Arizona.',
        fullurl: 'https://en.wikipedia.org/wiki/KJZZ_(FM)',
        pageimage: 'KJZZ_logo.svg',
        thumbnail: {
          source:
            'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/KJZZ.svg/400px-KJZZ.svg.png?utm_source=en.wikipedia.org&utm_campaign=api',
        },
        pageprops: { wikibase_item: 'Q6331697', 'wikibase-shortdesc': 'NPR member station in Phoenix' },
      }),
      claims: { claims: { P856: [{ mainsnak: { datavalue: { value: 'https://kjzz.org' } } }] } },
    }));

    const info = await svc.lookupStation('KJZZ HD2');
    expect(info?.title).toBe('KJZZ (FM)');
    expect(info?.extract).toMatch(/National Public Radio/);
    expect(info?.description).toBe('NPR member station in Phoenix');
    expect(info?.officialSite).toBe('https://kjzz.org');
    expect(info?.image).toBe(
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/KJZZ.svg/400px-KJZZ.svg.png',
    );
    expect(info?.image).not.toContain('utm_');
  });

  it('falls back from a disambiguation page to the scored search hit', async () => {
    let searched = false;
    const svc = setup((url) => {
      const titles = url.searchParams.get('titles');
      if (url.searchParams.get('list') === 'search') {
        searched = true;
        return {
          query: {
            search: [
              { title: 'KJZZ', snippet: 'KJZZ may refer to:' },
              { title: 'KJZZ (FM)', snippet: 'KJZZ is a radio station in Phoenix' },
              { title: 'KJZZ-TV', snippet: 'KJZZ-TV is a television station in Salt Lake City' },
            ],
          },
        };
      }
      if (titles === 'KJZZ') {
        // The trap: a real page, but a disambiguation one — and the marker
        // is an EMPTY string, so `!!pageprops.disambiguation` would miss it.
        return page({ title: 'KJZZ', extract: 'KJZZ may refer to:', pageprops: { disambiguation: '' } });
      }
      return page({
        title: 'KJZZ (FM)',
        extract: 'KJZZ is an NPR member station.',
        pageprops: { wikibase_item: 'Q6331697' },
      });
    });

    const info = await svc.lookupStation('KJZZ');
    expect(searched).toBe(true);
    expect(info?.title).toBe('KJZZ (FM)');
    expect(info?.extract).not.toContain('may refer to');
  });

  it('returns the article lead image when its licence is free', async () => {
    const svc = setup((url) => {
      if (url.searchParams.get('prop') === 'imageinfo') {
        return page({
          imageinfo: [{
            thumburl: 'https://thumb.wikimedia.org/commons/kpnx.png?utm_campaign=api',
            descriptionurl: 'https://en.wikipedia.org/wiki/File:KPNX_12_logo.svg',
            extmetadata: {
              LicenseShortName: { value: 'Public domain' },
              Artist: { value: 'Gannett Company' },
            },
          }],
        });
      }
      return page({
        title: 'KPNX',
        pageimage: 'KPNX_12_logo.svg',
        pageprops: { wikibase_item: 'Q3191485' },
      });
    });

    const logo = await svc.resolveStationLogo('KPNX', 'tv');
    expect(logo?.url).toBe('https://thumb.wikimedia.org/commons/kpnx.png');
    expect(logo?.license).toBe('Public domain');
    expect(logo?.credit).toBe('Gannett Company');
    expect(logo?.filePage).toContain('File:KPNX_12_logo.svg');
  });

  it('refuses a fair-use lead image and never name-searches Commons for another station', async () => {
    const svc = setup((url) => {
      if (url.searchParams.get('prop') === 'imageinfo') {
        return page({
          imageinfo: [{
            thumburl: 'https://upload.wikimedia.org/non-free.png',
            descriptionurl: 'https://en.wikipedia.org/wiki/File:KJZZ_logo.png',
            extmetadata: {
              LicenseShortName: { value: 'Fair use' },
              NonFree: { value: 'true' },
            },
          }],
        });
      }
      return page({ title: 'KJZZ (FM)', pageimage: 'KJZZ_logo.png' });
    });

    expect(await svc.resolveStationLogo('KJZZ')).toBeNull();
    // A free-text "KJZZ logo" search returns the SALT LAKE CITY TV logo
    // (verified live), so the resolver must never make that request.
    const hosts = fetchMock.mock.calls.map(([u]) => new URL(String(u)).hostname);
    expect(new Set(hosts)).toEqual(new Set(['en.wikipedia.org']));
  });

  it('keeps a brand article that only mentions radio later in its lead', async () => {    // Live regression: a guide row named "ABC News" resolved to nothing
    // because the medium check matched "radio station" in a LATER sentence.
    const svc = setup(api({
      pages: page({
        title: 'ABC News',
        extract:
          'ABC News is the news division of the American television network ABC. ' +
          'Its radio service distributes hourly newscasts to affiliated radio stations.',
        pageprops: { 'wikibase-shortdesc': 'American television news division' },
      }),
    }));

    const info = await svc.lookupStation('ABC News', 'tv');
    expect(info?.title).toBe('ABC News');
  });

  it('does not re-pick the disambiguation page the search offered back', async () => {
    // Live regression: the guide row "ABC News" fetched the dab page (rejected),
    // then search returned that SAME bare title first — scored +1 off the word
    // "broadcast" — so the second fetch resolved the dab again and the card
    // rendered "No encyclopedia article found".
    const svc = setup((url) => {
      const titles = url.searchParams.get('titles');
      if (url.searchParams.get('list') === 'search') {
        return {
          query: {
            search: [
              { title: 'ABC News', snippet: 'ABC News broadcast television news division' },
              {
                title: 'ABC News (United States)',
                snippet: 'ABC News is the news division of the American television network ABC',
              },
            ],
          },
        };
      }
      if (titles === 'ABC News') {
        return page({
          title: 'ABC News',
          extract: 'ABC News most commonly refers to:',
          pageprops: { disambiguation: '' },
        });
      }
      return page({
        title: 'ABC News (United States)',
        extract: 'ABC News is the news division of the American television network ABC.',
        pageprops: { wikibase_item: 'Q287171', 'wikibase-shortdesc': 'News division of ABC' },
      });
    });

    const info = await svc.lookupStation('ABC News', 'tv');
    expect(info?.title).toBe('ABC News (United States)');
    expect(info?.extract).toContain('news division of the American television network');
  });

  it('ignores a namesake television station when resolving a radio call sign', async () => {
    const svc = setup((url) => {
      if (url.searchParams.get('list') === 'search') {
        return {
          query: {
            search: [
              { title: 'KJZZ-TV', snippet: 'KJZZ-TV is a television station in Salt Lake City' },
              { title: 'KJZZ (FM)', snippet: 'KJZZ (91.5 FM) is a National Public Radio member station' },
            ],
          },
        };
      }
      const titles = url.searchParams.get('titles');
      if (titles === 'KJZZ-TV') {
        // Exact title, but the wrong medium — must fall through to search.
        return page({
          title: 'KJZZ-TV',
          extract: 'KJZZ-TV (channel 14) is an independent television station in Salt Lake City.',
          pageprops: { 'wikibase-shortdesc': 'TV station in Salt Lake City' },
        });
      }
      return page({
        title: 'KJZZ (FM)',
        extract: 'KJZZ (91.5 FM) is a National Public Radio member station in Phoenix, Arizona.',
      });
    });

    const info = await svc.lookupStation('KJZZ HD2');
    expect(info?.title).toBe('KJZZ (FM)');
  });

  it('links an artist to MusicBrainz through Wikidata P434', async () => {
    const svc = setup(api({
      pages: page({
        title: 'The Beatles',
        extract: 'The Beatles were an English rock band formed in Liverpool in 1960.',
        fullurl: 'https://en.wikipedia.org/wiki/The_Beatles',
        pageprops: { wikibase_item: 'Q1299' },
      }),
      claims: {
        claims: {
          P434: [{ mainsnak: { datavalue: { value: 'b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d' } } }],
        },
      },
    }));

    const info = await svc.lookupArtist('The Beatles');
    expect(info?.musicbrainzUrl).toBe(
      'https://musicbrainz.org/artist/b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d',
    );
    expect(info?.url).toBe('https://en.wikipedia.org/wiki/The_Beatles');
  });

  it('collapses repeat lookups onto one request', async () => {
    const svc = setup(api({
      pages: page({ title: 'KJZZ (FM)', extract: 'NPR station.' }),
    }));

    await svc.lookupStation('KJZZ');
    const first = fetchMock.mock.calls.length;
    await svc.lookupStation('KJZZ');
    await svc.lookupStation('KJZZ HD1');
    expect(fetchMock.mock.calls.length).toBe(first);
  });

  it('does not remember a failed lookup', async () => {
    let fail = true;
    const svc = setup((url) => {
      if (url.searchParams.get('list') === 'search') return { query: { search: [] } };
      return fail ? null : page({ title: 'KJZZ (FM)', extract: 'NPR station.' });
    });

    expect(await svc.lookupStation('KJZZ')).toBeNull();
    fail = false;
    expect((await svc.lookupStation('KJZZ'))?.extract).toBe('NPR station.');
  });

  it('identifies itself to Wikimedia with Api-User-Agent', async () => {
    const svc = setup(api({ pages: page({ title: 'X', extract: 'y' }) }));
    await svc.lookupStation('X');
    const init = fetchMock.mock.calls[0][1] as RequestInit | undefined;
    expect((init?.headers as Record<string, string>)['Api-User-Agent']).toContain('thedorey');
  });

  it('serves a stored article without touching the network', async () => {
    nativeMedia.available = true;
    nativeMedia.wikiCacheGet.mockResolvedValue(
      JSON.stringify({ title: 'KJZZ (FM)', extract: 'Cached NPR station.' }),
    );
    const svc = setup(api({ pages: page({ title: 'SHOULD NOT FETCH', extract: 'x' }) }));

    const info = await svc.lookupStation('KJZZ');
    expect(info?.title).toBe('KJZZ (FM)');
    expect(info?.extract).toBe('Cached NPR station.');
    expect(fetchMock).not.toHaveBeenCalled();
    // Per-profile read with the 30-day TTL.
    expect(nativeMedia.wikiCacheGet).toHaveBeenCalledWith(
      'station:radio:kjzz',
      30 * 24 * 60 * 60 * 1000,
      1,
    );
  });

  it('persists a resolved article under the profile it was fetched for', async () => {
    nativeMedia.available = true;
    activeProfile = 7;
    const svc = setup(api({
      pages: page({ title: 'KJZZ (FM)', extract: 'NPR station.' }),
    }));

    await svc.lookupStation('KJZZ');
    expect(nativeMedia.wikiCachePut).toHaveBeenCalledTimes(1);
    const [key, payload, profileId] = nativeMedia.wikiCachePut.mock.calls[0];
    expect(key).toBe('station:radio:kjzz');
    expect(JSON.parse(payload).title).toBe('KJZZ (FM)');
    expect(profileId).toBe(7);
  });

  it('does not re-use another profile\'s in-memory result', async () => {
    const svc = setup(api({
      pages: page({ title: 'KJZZ (FM)', extract: 'NPR station.' }),
    }));

    await svc.lookupStation('KJZZ');
    const before = fetchMock.mock.calls.length;
    activeProfile = 2;
    await svc.lookupStation('KJZZ');
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
  });

  it('does not cache a miss (an article can appear later)', async () => {
    nativeMedia.available = true;
    const svc = setup((url) =>
      url.searchParams.get('list') === 'search' ? { query: { search: [] } } : page({ missing: true }),
    );

    expect(await svc.lookupStation('Nothing FM')).toBeNull();
    expect(nativeMedia.wikiCachePut).not.toHaveBeenCalled();
  });

  it('opts into CORS on every request (browser and LAN tabs need it)', async () => {
    const svc = setup(api({ pages: page({ title: 'X', extract: 'y' }) }));
    await svc.lookupStation('X');
    for (const [url] of fetchMock.mock.calls) {
      expect(new URL(String(url)).searchParams.get('origin')).toBe('*');
    }
  });

  it('parks every request on a 429 and resumes after Retry-After', async () => {
    vi.useFakeTimers();
    try {
      const svc = setup((url) => {
        if (url.searchParams.get('list') === 'search') return { query: { search: [] } };
        return new Response('too many requests', {
          status: 429,
          headers: { 'retry-after': '30' },
        });
      });

      expect(await svc.lookupStation('KJZZ')).toBeNull();
      const afterFirst = fetchMock.mock.calls.length;
      expect(svc.blocked).toBe(true);

      // A different station during the cool-off sends NOTHING (the whole
      // point: a scan over 20 stations must not dig the hole deeper).
      expect(await svc.lookupStation('KOOL')).toBeNull();
      expect(fetchMock.mock.calls.length).toBe(afterFirst);

      // Retry-After elapsed → the next lookup is allowed again.
      vi.setSystemTime(Date.now() + 31_000);
      expect(svc.blocked).toBe(false);
      expect(await svc.lookupStation('KOOL')).toBeNull();
      expect(fetchMock.mock.calls.length).toBeGreaterThan(afterFirst);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never runs two Wikimedia requests at once', async () => {
    let active = 0;
    let maxActive = 0;
    const svc = setup(api({ pages: page({ title: 'X', extract: 'y' }) }));
    fetchMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return asResponse(page({ title: 'X', extract: 'y' }));
    });

    await Promise.all([svc.lookupStation('One'), svc.lookupStation('Two')]);
    expect(maxActive).toBe(1);
  });
});

describe('wikimedia pure helpers', () => {
  it('scores a station article above a disambiguation page and an album', () => {
    const station = hitScore({ title: 'KJZZ (FM)', snippet: 'NPR radio station in Phoenix' }, 'station');
    const disambig = hitScore({ title: 'KJZZ', snippet: 'KJZZ may refer to:' }, 'station');
    const album = hitScore({ title: 'KJZZ (album)', snippet: 'studio album' }, 'station');
    expect(station).toBeGreaterThan(disambig);
    expect(station).toBeGreaterThan(album);
    expect(pickSearchHit(
      [
        { title: 'KJZZ', snippet: 'may refer to' },
        { title: 'KJZZ (FM)', snippet: 'radio station' },
      ],
      'station',
    )).toBe('KJZZ (FM)');
  });

  it('keeps the API\'s relevance order when no hit names the medium', () => {
    // Live: "ABC News" (the US news division) lost to the Australian public
    // broadcaster because its blurb happened to contain "broadcaster".
    const hits = [
      { title: 'ABC News (United States)', snippet: 'ABC News is the news division of the American television network ABC' },
      { title: 'Australian Broadcasting Corporation', snippet: "Australia's principal public broadcaster" },
      { title: 'ABC News (Australia)', snippet: 'Australian news service' },
    ];
    expect(pickSearchHit(hits, 'station', 'tv')).toBe('ABC News (United States)');
    expect(hitScore(hits[1], 'station', 'tv')).toBe(0);
  });

  it('scores the "most commonly refers to" dab snippet as a disambiguation page', () => {
    const station = hitScore(
      { title: 'ABC News (United States)', snippet: 'news division of the American television network ABC' },
      'station',
      'tv',
    );
    const dab = hitScore(
      { title: 'ABC News', snippet: 'ABC News most commonly refers to: broadcast news division' },
      'station',
      'tv',
    );
    expect(station).toBeGreaterThan(dab);
    // Even when the snippet gives no signal, the rejected title is skipped.
    expect(
      pickSearchHit(
        [
          { title: 'ABC News', snippet: 'broadcast television news division' },
          { title: 'ABC News (United States)', snippet: 'news division of the American network' },
        ],
        'station',
        'tv',
        'ABC News',
      ),
    ).toBe('ABC News (United States)');
    expect(
      pickSearchHit([{ title: 'ABC News', snippet: 'broadcast television news division' }], 'station', 'tv', 'abc news'),
    ).toBeNull();
  });

  it('picks the right namesake for the requested medium', () => {
    const hits = [
      { title: 'KJZZ-TV', snippet: 'KJZZ-TV is a television station in Salt Lake City' },
      { title: 'KJZZ (FM)', snippet: 'KJZZ (91.5 FM) is a National Public Radio member station' },
    ];
    expect(pickSearchHit(hits, 'station')).toBe('KJZZ (FM)');
    expect(pickSearchHit(hits, 'station', 'tv')).toBe('KJZZ-TV');
  });

  it('prefers the network a call sign names over its own namesakes (live: TBN)', () => {
    // Live defect: the guide row "TBN" rendered *TBN Ciskei* — a station of
    // the former bantustan — because a station article scored +5 while the
    // network's "operates four broadcast networks" blurb scored 0. The
    // "(TV network)"-qualified sibling is here too: its medium word is the
    // API's disambiguator, not evidence about the network asked for.
    const hits = [
      {
        title: 'Trinity Broadcasting Network',
        snippet: 'United States—TBN, TBN Inspire, & Positiv—and operates four broadcast networks in the United States',
      },
      {
        title: 'TBN Inspire',
        snippet: 'TBN Inspire is an American Christian broadcast television network owned by the Trinity Broadcasting Network',
      },
      { title: 'TBN', snippet: 'TBN may mean: Trinity Broadcasting Network, an international religious television network' },
      {
        title: 'Smile (TV network)',
        snippet: "The network was founded as the television branch of TBN's Smile of a Child ministry",
      },
      { title: 'TBN Ciskei', snippet: 'TBN Ciskei was a television station broadcasting from Bhisho' },
    ];
    expect(pickSearchHit(hits, 'station', 'tv')).toBe('Trinity Broadcasting Network');
  });

  it('prefers the television network over the word it is named after (live: ION)', () => {
    // Live defect: the channel row "ION" rendered the chemistry article *Ion*
    // on a tie — "Ion Television is an American broadcast television network"
    // matched no signal phrase at all.
    const hits = [
      { title: 'Ion', snippet: 'ion is an atom or molecule with a net electrical charge' },
      {
        title: 'Ion Television',
        snippet:
          'Ion Television (referred to on-air as simply Ion) is an American broadcast television network and group of FAST channels',
      },
    ];
    expect(pickSearchHit(hits, 'station', 'tv')).toBe('Ion Television');
    expect(hitScore(hits[0], 'station', 'tv')).toBe(0);
  });

  it('accepts free licences and rejects fair-use files', () => {
    expect(licenseVerdict({ LicenseShortName: { value: 'Public domain' } }).free).toBe(true);
    expect(licenseVerdict({ LicenseShortName: { value: 'CC BY-SA 4.0' } }).free).toBe(true);
    const fairUse = licenseVerdict({
      LicenseShortName: { value: 'Fair use' },
      NonFree: { value: 'true' },
    });
    expect(fairUse.free).toBe(false);
    expect(licenseVerdict({}).free).toBe(false);
    expect(licenseVerdict(null).free).toBe(false);
  });

  it('strips Wikimedia campaign params but keeps real ones', () => {
    expect(stripTrackingParams('https://thumb.wikimedia.org/a.png?utm_source=x&utm_campaign=y')).toBe(
      'https://thumb.wikimedia.org/a.png',
    );
    expect(stripTrackingParams('https://x.test/a.png?cb=7&utm_source=x')).toBe('https://x.test/a.png?cb=7');
    expect(stripTrackingParams(null)).toBeUndefined();
  });

  it('normalises OTA labels into article titles', () => {
    expect(stationSearchQuery('KJZZ HD2')).toBe('KJZZ');
    expect(stationSearchQuery('94.5 KOOL-FM')).toBe('KOOL-FM');
    expect(stationSearchQuery('  ')).toBe('');
  });

  it('flattens the HTML extmetadata embeds in credit lines', () => {
    expect(plainText('<a href="#" title="x">KJZZ</a>')).toBe('KJZZ');
    expect(plainText('A &amp; B')).toBe('A & B');
  });

  it('adds origin=* once, whatever the URL already carries', () => {
    expect(withCorsOrigin('https://x.test/w/api.php?a=1')).toBe('https://x.test/w/api.php?a=1&origin=*');
    expect(withCorsOrigin('https://x.test/w/api.php?a=1&origin=*')).toBe(
      'https://x.test/w/api.php?a=1&origin=*',
    );
  });

  it('reads Retry-After as seconds or a date, bounded', () => {
    expect(retryAfterMs(new Headers({ 'retry-after': '22' }))).toBe(22_000);
    expect(retryAfterMs(new Headers())).toBe(30_000);
    expect(retryAfterMs(new Headers({ 'retry-after': 'nonsense' }))).toBe(30_000);
    expect(retryAfterMs(new Headers({ 'retry-after': '99999' }))).toBe(300_000);
  });
});
