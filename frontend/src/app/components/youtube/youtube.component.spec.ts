import { ComponentFixture, TestBed } from '@angular/core/testing';
import { YoutubeComponent } from './youtube.component';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { ActivatedRoute, convertToParamMap } from '@angular/router';

const REDIRECT = 'http://127.0.0.1:8784/youtube/callback';
const VIDEO = {
  videoId: 'abc123',
  title: 'A video',
  channel: 'C',
  description: '',
  publishedAt: null,
  thumbnailUrl: null,
};
const ROAD_TRIPS = { id: 'PL1', title: 'Road trips', itemCount: 3, privacy: 'private', thumbnailUrl: null };

function quota(over: Record<string, unknown> = {}) {
  return {
    unitsSpent: 200,
    unitsLimit: 10_000,
    unitsLeft: 9_800,
    searchesToday: 2,
    searchesLeft: 98,
    warn: false,
    note: '',
    ...over,
  };
}

function status(over: Record<string, unknown> = {}) {
  const merged: Record<string, unknown> = {
    configured: true,
    keyed: false,
    signedIn: false,
    channel: null,
    expiresAtMs: null,
    expired: false,
    scopes: ['https://www.googleapis.com/auth/youtube'],
    redirectUri: REDIRECT,
    scopeNote: 'the youtube scope is sensitive',
    quotaNote: 'a search costs 100 units',
    quota: quota(),
    note: null,
    ...over,
  };
  // The shell answers this itself; deriving it here means a test that sets
  // `signedIn` or `keyed` cannot leave the page in a state the shell never sends.
  merged['searchable'] =
    merged['searchable'] ?? (merged['signedIn'] === true || merged['keyed'] === true);
  return merged;
}

describe('YoutubeComponent', () => {
  let fixture: ComponentFixture<YoutubeComponent>;
  // The stub mixes spies with plain values (`lastYoutubeError`), so it is the
  // page's own loose shape rather than a spy map.
  let bridge: any;

  async function build(
    overrides: Record<string, unknown> = {},
    shell = true,
    params: Record<string, string> = {},
  ): Promise<void> {
    bridge = {
      youtubeStatus: vi.fn().mockResolvedValue(status()),
      youtubeClientSet: vi.fn().mockResolvedValue(true),
      youtubeBegin: vi.fn().mockResolvedValue({ authorizeUrl: 'https://accounts.google.com/x', redirectUri: REDIRECT }),
      youtubeSignOut: vi.fn().mockResolvedValue(true),
      youtubeSearch: vi.fn().mockResolvedValue({ query: 'cats', videos: [], total: 0, note: null }),
      youtubePlaylists: vi.fn().mockResolvedValue([]),
      youtubePlaylistPlan: vi
        .fn()
        .mockResolvedValue({ videoId: 'abc123', playlist: ROAD_TRIPS, candidates: [], note: null }),
      youtubePlaylistCreate: vi.fn().mockResolvedValue(null),
      youtubePlaylistAdd: vi.fn().mockResolvedValue('Added “A video” to the playlist.'),
      youtubeKeySet: vi.fn().mockResolvedValue(true),
      youtubeHistory: vi.fn().mockResolvedValue({ searches: [], watched: [], saved: [] }),
      youtubeHistoryClear: vi.fn().mockResolvedValue(true),
      youtubeHistoryForget: vi.fn().mockResolvedValue(true),
      youtubeWatch: vi.fn().mockResolvedValue(undefined),
      youtubeSave: vi.fn().mockResolvedValue(true),
      youtubeCategories: vi.fn().mockResolvedValue([
        { id: '10', title: 'Music' },
        { id: '28', title: 'Science & Technology' },
      ]),
      youtubeBrowse: vi.fn().mockResolvedValue({
        categoryId: '10',
        title: 'Music',
        channels: [{ channelId: 'UC1', title: 'MKBHD', thumbnailUrl: null, videos: ['A video'] }],
        fetchedMs: 0,
        note: null,
        nextPageToken: null,
      }),
      youtubeSubscriptions: vi.fn().mockResolvedValue([]),
      youtubeSubscribe: vi.fn().mockResolvedValue(null),
      youtubeChannelResolve: vi.fn().mockResolvedValue({ channel: null, candidates: [], note: null }),
      youtubeUnsubscribe: vi.fn().mockResolvedValue(true),
      youtubeChannelVideos: vi.fn().mockResolvedValue([]),
      youtubeChannelEpisodes: vi.fn().mockResolvedValue({
        channelId: 'UC1',
        title: 'MKBHD',
        videos: [
          {
            videoId: 'abc123XYZ',
            title: 'Shop tour',
            description: '0:00 Intro\n2:30 The lift\n',
            publishedMs: 0,
            thumbnailUrl: null,
          },
        ],
        fetchedMs: 0,
        nextPageToken: 'PAGE2',
        note: null,
      }),
      youtubeEpisodeAnalyse: vi.fn().mockResolvedValue({
        videoId: 'abc123XYZ',
        title: 'Shop tour',
        summary: 'A tour of the shop.',
        topics: ['shop tour'],
        segments: [{ startMs: 0, title: 'Intro' }, { startMs: 150_000, title: 'The lift' }],
        segmentSource: 'description',
        atMs: 1,
        model: 'llama3.2:3b',
        note: 'The sections are the chapter timestamps the creator wrote.',
        descriptionHash: 'x',
      }),
      youtubeEpisodeAnalysis: vi.fn().mockResolvedValue(null),
      youtubeEpisodeTranscribe: vi.fn().mockResolvedValue({
        videoId: 'abc123XYZ',
        source: 'audio',
        chars: 900,
        words: 180,
        excerpt: 'Welcome back to the shop.',
        atMs: 5,
        note: 'Read from the episode’s own audio on this machine.',
      }),
      youtubeSubscriptionsCheck: vi
        .fn()
        .mockResolvedValue({ checked: 0, newVideos: 0, errors: [] }),
      onKioskScreen: vi.fn().mockReturnValue(false),
      openExternal: vi.fn().mockResolvedValue(true),
      lastYoutubeError: null,
      ...overrides,
    };
    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [YoutubeComponent],
      providers: [
        { provide: NativeBridgeService, useValue: bridge },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap(params) } },
        },
        { provide: NativeMediaService, useValue: { available: shell } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(YoutubeComponent);
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const text = (): string => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('keeps every credential field and the sign-in prompt off this page', async () => {
    await build();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('#yt-sign-in')).toBeNull();
    expect(element.querySelector('input[type="password"]')).toBeNull();
    expect(element.querySelector('input[name="yt-api-key"]')).toBeNull();
    expect(element.querySelector('input[name="yt-client-id"]')).toBeNull();
    expect(text()).not.toContain('Sign in with Google');
  });

  it('points at About for the key when the box has nothing to search with', async () => {
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ configured: false, keyed: false })),
    });
    fixture.componentInstance.tab.set('browse');
    fixture.detectChanges();
    expect(text()).toContain('Connection & Storage');
    expect((fixture.nativeElement as HTMLElement).querySelector('#yt-search')).toBeNull();
  });

  it('lists every episode of a followed channel, and keeps what an analysis says', async () => {
    await build();
    const component = fixture.componentInstance;
    const sub = {
      channelId: 'UC1',
      title: 'MKBHD',
      thumbnailUrl: null,
      addedMs: 0,
      lastPollMs: null,
      lastError: null,
      newCount: 0,
      videoCount: 1,
      latest: null,
    } as never;

    await component.openEpisodes(sub);
    fixture.detectChanges();
    // One quota unit, and the cursor is the shell's own: Load more asks for the
    // page it named rather than redrawing the one on screen.
    expect(bridge['youtubeChannelEpisodes']).toHaveBeenCalledWith('UC1', 'MKBHD');
    expect(component.episodes().length).toBe(1);
    expect((fixture.nativeElement as HTMLElement).querySelectorAll('.yt-ep__row').length).toBe(1);
    expect((fixture.nativeElement as HTMLElement).querySelector('#yt-more-episodes')).not.toBeNull();

    await component.analyseEpisode(component.episodes()[0]);
    fixture.detectChanges();
    expect(bridge['youtubeEpisodeAnalyse']).toHaveBeenCalledWith('abc123XYZ', 'MKBHD', false);
    expect(component.analysisFor('abc123XYZ')?.topics).toEqual(['shop tour']);
    expect(text()).toContain('A tour of the shop.');
    // A section is the CREATOR's stamp, and pressing it opens the player AT that
    // minute — the one thing a made-up timestamp could never do.
    expect(text()).toContain('2:30');
    component.playEpisode(component.episodes()[0], 150_000);
    expect(component.playerStart()).toBe(150);
  });

  it('transcribes an episode from its own audio, then analyses what was said', async () => {
    await build({
      youtubeEpisodeAnalyse: vi.fn().mockResolvedValue({
        videoId: 'abc123XYZ',
        title: 'Shop tour',
        summary: 'A tour of the shop.',
        topics: ['shop tour'],
        segments: [],
        segmentSource: 'none',
        atMs: 2,
        model: 'llama3.2:3b',
        note: null,
        transcriptSource: 'audio',
        transcriptChars: 900,
        transcriptWords: 180,
        descriptionHash: 'x',
      }),
    });
    const component = fixture.componentInstance;
    await component.openEpisodes({
      channelId: 'UC1',
      title: 'MKBHD',
      thumbnailUrl: null,
      addedMs: 0,
      lastPollMs: null,
      lastError: null,
      newCount: 0,
      videoCount: 1,
      latest: null,
    } as never);

    await component.transcribeEpisode(component.episodes()[0]);
    fixture.detectChanges();

    // One press for one flow: the transcript is fetched HERE, and the analysis
    // that follows asks again rather than serving the description-only answer
    // from disk — a summary of what was SAID must not be the old one.
    expect(bridge['youtubeEpisodeTranscribe']).toHaveBeenCalledWith('abc123XYZ');
    expect(bridge['youtubeEpisodeAnalyse']).toHaveBeenCalledWith('abc123XYZ', 'MKBHD', true);
    expect(component.analysisFor('abc123XYZ')?.transcriptSource).toBe('audio');
    // And the row says how much speech the answer rests on, which is the claim
    // the page could not make before the audio was read.
    expect(text()).toContain('A tour of the shop.');
    expect(text()).toContain('180 word(s)');
  });

  it('reads the newest few episodes in one press, and skips what was already heard', async () => {
    const videos = ['v1aaaAAA', 'v2bbbBBB', 'v3cccCCC', 'v4dddDDD'].map((videoId, n) => ({
      videoId,
      title: `Ep ${n + 1}`,
      description: '',
      publishedMs: 0,
      thumbnailUrl: null,
    }));
    await build({
      youtubeChannelEpisodes: vi.fn().mockResolvedValue({
        channelId: 'UC1',
        title: 'MKBHD',
        videos,
        fetchedMs: 0,
        nextPageToken: null,
        note: null,
      }),
      youtubeEpisodeAnalyse: vi.fn(async (videoId: string) => ({
        videoId,
        title: 'Ep',
        summary: 'From the audio.',
        topics: [],
        segments: [],
        segmentSource: 'none',
        atMs: 1,
        model: 'llama3.2:3b',
        note: null,
        transcriptSource: 'audio',
        transcriptChars: 10,
        transcriptWords: 3,
        descriptionHash: 'h',
      })),
    });
    const component = fixture.componentInstance;
    await component.openEpisodes({
      channelId: 'UC1',
      title: 'MKBHD',
      thumbnailUrl: null,
      addedMs: 0,
      lastPollMs: null,
      lastError: null,
      newCount: 0,
      videoCount: videos.length,
      latest: null,
    } as never);
    const transcribe = bridge['youtubeEpisodeTranscribe'] as ReturnType<typeof vi.fn>;
    transcribe.mockClear();
    // The first row was already read from its audio earlier in the session, so
    // a second press must not pay for it again.
    component.analyses.set({ v1aaaAAA: { transcriptSource: 'audio' } as never });

    await component.analyseRecentEpisodes();

    // Cap three: the two unread rows are read, and the fourth is untouched.
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(transcribe).toHaveBeenCalledWith('v2bbbBBB');
    expect(transcribe).toHaveBeenCalledWith('v3cccCCC');
    expect(component.batchNote()).toContain('Read 2 episode(s)');
  });

  it('searches with the account’s own token and draws what came back', async () => {
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(
        status({ signedIn: true, channel: { id: 'UC1', title: 'Derek', thumbnailUrl: null } }),
      ),
      youtubeSearch: vi.fn().mockResolvedValue({
        query: 'cats',
        total: 2,
        note: null,
        videos: [VIDEO, { ...VIDEO, videoId: 'def456', title: 'Second' }],
      }),
      youtubePlaylists: vi.fn().mockResolvedValue([ROAD_TRIPS]),
    });
    const component = fixture.componentInstance;
    component.tab.set('browse');
    component.query = 'cats';
    await component.search();
    fixture.detectChanges();
    expect(bridge['youtubeSearch']).toHaveBeenCalledWith('cats', 24, false);
    expect(component.videos().length).toBe(2);
    const tiles = (fixture.nativeElement as HTMLElement).querySelectorAll('.yt__video');
    expect(tiles.length).toBe(2);
    expect(text()).toContain('Road trips');
  });

  it('searches the words a link, or a voice turn, brought with it', async () => {
    // `/youtube?q=` is how a spoken search lands here: the page runs its OWN
    // search, so the press and the voice spend the same 100 units.
    await build({ youtubeStatus: vi.fn().mockResolvedValue(status({ signedIn: true })) }, true, {
      q: 'cats',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(bridge['youtubeSearch']).toHaveBeenCalledWith('cats', 24, false);
    expect(fixture.componentInstance.query).toBe('cats');
  });

  it('does not spend a search on a box with neither credential, and names both ways', async () => {
    await build({}, true, { q: 'cats' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(bridge['youtubeSearch']).not.toHaveBeenCalled();
    const note = fixture.componentInstance.note() ?? '';
    // Both remedies, because "sign in" is not the only one any more and a
    // sentence naming only the account sends an anonymous person to Google.
    expect(note).toContain('Search not run');
    expect(note).toContain('API key');
    // The remedy is a machine setting now, not a consent screen.
    expect(note).toContain('About');
  });

  it('keeps a repeated answer free, and asks YouTube again only when pressed', async () => {
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ signedIn: true })),
      youtubePlaylists: vi.fn().mockResolvedValue([]),
      youtubeSearch: vi.fn().mockResolvedValue({
        query: 'cats',
        total: 1,
        note: 'kept from 42 min ago — no quota spent (asking YouTube again costs 100 units)',
        videos: [VIDEO],
      }),
    });
    const component = fixture.componentInstance;
    component.tab.set('browse');
    component.query = 'cats';
    await component.search();
    fixture.detectChanges();
    // A search costs 100 quota units, so the first press asks the shell to reuse
    // what it already holds.
    expect(bridge['youtubeSearch']).toHaveBeenCalledWith('cats', 24, false);
    expect(text()).toContain('no quota spent');
    await component.refreshResults();
    expect(bridge['youtubeSearch']).toHaveBeenLastCalledWith('cats', 24, true);
  });

  it('adds the chosen video to the chosen playlist, and says what the shell answered', async () => {
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ signedIn: true })),
      youtubePlaylists: vi.fn().mockResolvedValue([{ ...ROAD_TRIPS, itemCount: 0 }]),
    });
    const component = fixture.componentInstance;
    await component.addToPlaylist(VIDEO as never);
    expect(bridge['youtubePlaylistAdd']).toHaveBeenCalledWith('PL1', 'abc123');
    expect(component.playlistNote()).toContain('Added');
  });

  it('shows which playlist a press would write to, and writes nothing until Add', async () => {
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ signedIn: true })),
      youtubePlaylists: vi.fn().mockResolvedValue([ROAD_TRIPS]),
    });
    const component = fixture.componentInstance;
    await component.previewAdd(VIDEO as never);
    fixture.detectChanges();
    // The SHELL resolved it: the dropdown is what the page thinks the account
    // holds, and a playlist renamed since the load is caught right here.
    expect(bridge['youtubePlaylistPlan']).toHaveBeenCalledWith('abc123', 'PL1');
    expect(bridge['youtubePlaylistAdd']).not.toHaveBeenCalled();
    expect(text()).toContain('goes into Road trips');
    expect(text()).toContain('3 videos');
    expect(text()).toContain('nothing is written until you press Add');
    expect((fixture.nativeElement as HTMLElement).querySelector('#yt-confirm')).not.toBeNull();

    await component.confirmAdd();
    expect(bridge['youtubePlaylistAdd']).toHaveBeenCalledWith('PL1', 'abc123');
    expect(component.plan()).toBeNull();
  });

  it('asks which playlist when the dry run finds two of one name', async () => {
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ signedIn: true })),
      youtubePlaylists: vi.fn().mockResolvedValue([ROAD_TRIPS]),
      youtubePlaylistPlan: vi.fn().mockResolvedValue({
        videoId: 'abc123',
        playlist: null,
        candidates: [ROAD_TRIPS, { ...ROAD_TRIPS, id: 'PL2', title: 'Road trips 2026', itemCount: 0 }],
        note: 'more than one playlist matches “road trips” — which one should the video go into?',
      }),
    });
    const component = fixture.componentInstance;
    await component.previewAdd(VIDEO as never);
    fixture.detectChanges();
    expect(text()).toContain('which one');
    expect((fixture.nativeElement as HTMLElement).querySelector('#yt-confirm-add')).toBeNull();
    // The candidate IS the answer: pressing one writes to that one.
    await component.confirmAdd('PL2');
    expect(bridge['youtubePlaylistAdd']).toHaveBeenCalledWith('PL2', 'abc123');
  });

  it('warns before the press when the day’s searches are nearly spent', async () => {
    await build({
      youtubeStatus: vi
        .fn()
        .mockResolvedValue(
          status({
            signedIn: true,
            quota: quota({ unitsSpent: 9_500, unitsLeft: 500, searchesToday: 95, searchesLeft: 5, warn: true, note: 'About 5 search(es) left, then YouTube refuses more until its counter resets at midnight Pacific.' }),
          }),
        ),
    });
    fixture.componentInstance.tab.set('browse');
    fixture.detectChanges();
    expect(text()).toContain('Only 5 searches left today');
    expect(text()).toContain('9,500 of 10,000 quota units');
    // The shell's own consequence sentence, not a page-local guess.
    expect(text()).toContain('resets at midnight Pacific');
  });

  it('searches with an API key and no Google account, and keeps the history here', async () => {
    // The anonymous box: a key and NO OAuth client, which is what "work without
    // a Google account" means — there is nothing to sign in with, and nothing
    // to sign in FOR, since playlists are the only account-bound thing.
    await build({ youtubeStatus: vi.fn().mockResolvedValue(status({ configured: false, keyed: true })) });
    const element = fixture.nativeElement as HTMLElement;
    // The key is set in ABOUT, so this page draws no credential field at all —
    // and no sign-in prompt, because a key needs no account.
    expect(element.querySelector('#yt-sign-in')).toBeNull();
    expect(element.querySelector('input[type="password"]')).toBeNull();
    fixture.componentInstance.tab.set('browse');
    fixture.detectChanges();
    expect(element.querySelector('#yt-search')).not.toBeNull();
    expect(text()).toContain('Data API key');

    const component = fixture.componentInstance;
    component.query = 'cats';
    await component.search();
    expect(bridge['youtubeSearch']).toHaveBeenCalledWith('cats', 24, false);
    expect(bridge['youtubeWatch']).not.toHaveBeenCalled();
  });

  it('searches the words a link or the assistant brought on a key-only box', async () => {
    // The voice path checks `searchable`, so an anonymous box must be able to
    // take `?q=` — a box with a key but no account is the normal anonymous one.
    await build({ youtubeStatus: vi.fn().mockResolvedValue(status({ keyed: true })) }, true, {
      q: 'cats',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge['youtubeSearch']).toHaveBeenCalledWith('cats', 24, false);
  });

  it('draws the local record, runs a recent search, and keeps the stars through a clear', async () => {
    const now = Date.now();
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ keyed: true })),
      youtubeHistory: vi.fn().mockResolvedValue({
        searches: [{ query: 'cats', atMs: now - 3 * 60_000 }],
        watched: [{ video: VIDEO, atMs: now - 60 * 60_000 }],
        saved: [{ video: VIDEO, atMs: now - 90 * 60_000 }],
      }),
      youtubeSearch: vi.fn().mockResolvedValue({ query: 'cats', videos: [VIDEO], total: 1, note: null }),
    });
    fixture.componentInstance.tab.set('browse');
    fixture.detectChanges();
    expect(text()).toContain('Recent searches');
    expect(text()).toContain('3 min ago');
    expect(text()).toContain('Starred on this box');
    expect(text()).toContain('Recently played');
    // The star state comes from the shell's own file, not from this session.
    expect(fixture.componentInstance.isSaved('abc123')).toBe(true);

    await fixture.componentInstance.useHistorySearch('cats');
    expect(bridge['youtubeSearch']).toHaveBeenCalledWith('cats', 24, false);

    await fixture.componentInstance.clearHistory();
    expect(bridge['youtubeHistoryClear']).toHaveBeenCalled();
    expect(fixture.componentInstance.note()).toContain('starred');
  });

  it('forgets one question or one play, and says which list it forgot it from', async () => {
    const now = Date.now();
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ keyed: true })),
      youtubeHistory: vi.fn().mockResolvedValue({
        searches: [
          { query: 'cats', atMs: now - 2 * 60_000 },
          { query: 'jazz', atMs: now - 5 * 60_000 },
        ],
        watched: [{ video: VIDEO, atMs: now - 30 * 60_000 }],
        saved: [],
      }),
    });
    fixture.componentInstance.tab.set('browse');
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    // Every row carries its OWN press: one mistyped question used to mean
    // clearing the record, which also took the questions somebody wanted.
    expect(element.querySelector('[aria-label="Forget the search cats"]')).not.toBeNull();
    expect(element.querySelector('[aria-label="Forget that A video was played"]')).not.toBeNull();

    await fixture.componentInstance.forgetSearch('cats');
    expect(bridge['youtubeHistoryForget']).toHaveBeenCalledWith('search', 'cats');
    expect(fixture.componentInstance.note()).toContain('Forgot “cats”');

    // A play is a DIFFERENT list, so the same command names the kind and the
    // video id — and the star, if there is one, is not this command's business.
    await fixture.componentInstance.forgetWatched(VIDEO as never);
    expect(bridge['youtubeHistoryForget']).toHaveBeenLastCalledWith('watched', 'abc123');
    expect(fixture.componentInstance.note()).toContain('the star, if you kept it, stays');
  });

  it('keeps a video on this box without an account and without quota', async () => {
    await build({ youtubeStatus: vi.fn().mockResolvedValue(status({ keyed: true })) });
    await fixture.componentInstance.toggleSaved(VIDEO as never);
    expect(bridge['youtubeSave']).toHaveBeenCalledWith(VIDEO);
    expect(fixture.componentInstance.note()).toContain('Kept');
    expect(bridge['youtubePlaylistAdd']).not.toHaveBeenCalled();
  });

  it('records a play locally, and plays through YouTube\u2019s own player', async () => {
    await build({ youtubeStatus: vi.fn().mockResolvedValue(status({ signedIn: true })) });
    const component = fixture.componentInstance;
    component.play(VIDEO as never);
    expect(bridge['youtubeWatch']).toHaveBeenCalledWith(VIDEO);
    expect(component.playing()?.videoId).toBe('abc123');
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('iframe')).not.toBeNull();
  });

  it('opens the player as an overlay, and closes it on Escape or a backdrop press', async () => {
    await build({ youtubeStatus: vi.fn().mockResolvedValue(status({ signedIn: true })) });
    const component = fixture.componentInstance;
    component.play(VIDEO as never);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    // An overlay, not a block at the foot of the page: a dialog that covers the
    // screen, with the picture inside it.
    const overlay = element.querySelector('.yt-overlay');
    expect(overlay?.getAttribute('role')).toBe('dialog');
    expect(overlay?.getAttribute('aria-modal')).toBe('true');
    expect(overlay?.querySelector('.yt__frame iframe')).not.toBeNull();

    // The shell's Back handler listens on `document` in the BUBBLE phase, so the
    // overlay claims Escape at CAPTURE — a Back press closes the video instead
    // of navigating off the page it was opened from.
    // `cancelable: true`, or preventDefault() is a no-op and the flag below
    // would read false for a handler that claimed the key perfectly.
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(escape);
    fixture.detectChanges();
    expect(component.playing()).toBeNull();
    expect(element.querySelector('.yt-overlay')).toBeNull();
    expect(escape.defaultPrevented).toBe(true);

    // A press on the backdrop closes it; one INSIDE the picture does not — that
    // is YouTube's own player's business.
    component.play(VIDEO as never);
    fixture.detectChanges();
    const shell = element.querySelector('.yt-overlay') as HTMLElement;
    (shell.querySelector('.yt__frame') as HTMLElement).click();
    expect(component.playing()).not.toBeNull();
    shell.click();
    fixture.detectChanges();
    expect(component.playing()).toBeNull();
  });

  it('draws the channels this profile follows, and what this box holds of each', async () => {
    const now = Date.now();
    const sub = {
      channelId: 'UCabc',
      title: 'A channel',
      thumbnailUrl: null,
      addedMs: now - 86_400_000,
      lastPollMs: now - 5 * 60_000,
      lastError: null,
      newCount: 2,
      videoCount: 15,
      latest: {
        channelId: 'UCabc',
        videoId: 'vid1',
        title: 'Newest upload',
        publishedMs: now - 60_000,
        seen: false,
      },
    };
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ keyed: true })),
      youtubeSubscriptions: vi.fn().mockResolvedValue([sub]),
      youtubeChannelVideos: vi.fn().mockResolvedValue([sub.latest]),
    });
    fixture.detectChanges();
    expect(text()).toContain('Channels you follow');
    expect(text()).toContain('A channel');
    // The badge counts uploads nobody has OPENED here, not fetches — a fetch
    // counter would badge a channel for ever.
    expect(text()).toContain('2 new');
    expect(text()).toContain('15 uploads kept');

    const component = fixture.componentInstance;
    await component.openChannel(sub as never);
    // Reading the uploads list is what marks them seen, so the read happens
    // before the picture starts.
    expect(bridge['youtubeChannelVideos']).toHaveBeenCalled();
    expect(component.playing()?.videoId).toBe('vid1');
  });

  it('follows a channel by its link and unfollows it again, with no credential', async () => {
    const saved = {
      channelId: 'UCabc',
      title: 'A channel',
      thumbnailUrl: null,
      addedMs: Date.now(),
      lastPollMs: null,
      lastError: null,
      newCount: 0,
      videoCount: 0,
      latest: null,
    };
    await build({
      // No key and no account: a follow is a local row, so this must work on the
      // one box the anonymous mode exists for.
      youtubeStatus: vi.fn().mockResolvedValue(status({})),
      youtubeChannelResolve: vi.fn().mockResolvedValue({
        channel: { id: 'UCabc', title: 'A channel', thumbnailUrl: null },
        candidates: [],
        note: 'resolved from the channel id — no quota spent',
      }),
      youtubeSubscribe: vi.fn().mockResolvedValue(saved),
    });
    const component = fixture.componentInstance;
    component.followQuery = 'https://www.youtube.com/channel/UCabc';
    await component.resolveFollow();
    expect(bridge['youtubeChannelResolve']).toHaveBeenCalledWith(
      'https://www.youtube.com/channel/UCabc',
    );
    expect(bridge['youtubeSubscribe']).toHaveBeenCalled();
    // The PROFILE travels with the write (four arguments): omitting it put the
    // row on profile 1 while the page read the active one.
    expect(bridge['youtubeSubscribe'].mock.calls[0].length).toBe(4);
    // The shell's own sentence about what the resolution COST is not dropped.
    expect(component.followNote()).toContain('no quota spent');

    await component.unfollow(saved as never);
    expect(bridge['youtubeUnsubscribe']).toHaveBeenCalled();
    expect(component.followNote()).toContain('Unfollowed');
  });

  it('follows a channel from the browse grid on the same profile the list reads', async () => {
    const saved = {
      channelId: 'UC1',
      title: 'MKBHD',
      thumbnailUrl: null,
      addedMs: Date.now(),
      lastPollMs: null,
      lastError: null,
      newCount: 0,
      videoCount: 0,
      latest: null,
    };
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ keyed: true })),
      youtubeSubscribe: vi.fn().mockResolvedValue(saved),
    });
    const component = fixture.componentInstance;
    await component.followFromBrowse({
      channelId: 'UC1',
      title: 'MKBHD',
      thumbnailUrl: null,
      videos: ['A video'],
    });
    const call = bridge['youtubeSubscribe'].mock.calls[0];
    expect(call.slice(0, 3)).toEqual(['UC1', 'MKBHD', null]);
    // Four arguments: the PROFILE travels with the write. The old browse press
    // passed three, so the row landed on profile 1 while the page read another.
    expect(call.length).toBe(4);
    expect(call[3]).not.toBeUndefined();
    expect(component.followNote()).toContain('Following “MKBHD”');
  });

  it('loads the next page of channels into the same grid, once per channel', async () => {
    const first = {
      categoryId: '10',
      title: 'Music',
      channels: [
        { channelId: 'UC1', title: 'One', thumbnailUrl: null, videos: [] },
        { channelId: 'UC2', title: 'Two', thumbnailUrl: null, videos: [] },
      ],
      fetchedMs: 0,
      note: null,
      nextPageToken: 'CAoQAA',
    };
    const second = {
      categoryId: '10',
      title: 'Music',
      // YouTube's ranking shifts between calls, so the two pages can both carry
      // a channel: the grid draws it once.
      channels: [
        { channelId: 'UC2', title: 'Two', thumbnailUrl: null, videos: [] },
        { channelId: 'UC3', title: 'Three', thumbnailUrl: null, videos: [] },
      ],
      fetchedMs: 0,
      note: null,
      nextPageToken: null,
    };
    const browse = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await build({
      youtubeStatus: vi.fn().mockResolvedValue(status({ keyed: true })),
      youtubeBrowse: browse,
    });
    const component = fixture.componentInstance;
    await component.pickCategory({ id: '10', title: 'Music' });
    expect(component.browseNext()).toBe('CAoQAA');
    await component.loadMoreChannels();
    expect(component.browse()!.channels.map((row) => row.channelId)).toEqual(['UC1', 'UC2', 'UC3']);
    // The cursor travels WITH the press, and a last page leaves none behind.
    expect(browse.mock.calls[1].slice(0, 4)).toEqual(['10', 'Music', false, 'CAoQAA']);
    expect(component.browseNext()).toBeNull();
    // Nothing on the second page was new to the grid except one row.
    expect(component.browseNote()).toContain('1 more channel');
  });

  it('asks which channel when a name answers more than one, and follows nobody yet', async () => {
    await build({
      youtubeChannelResolve: vi.fn().mockResolvedValue({
        channel: null,
        candidates: [
          { id: 'UC1', title: 'One', thumbnailUrl: null },
          { id: 'UC2', title: 'Two', thumbnailUrl: null },
        ],
        note: null,
      }),
    });
    const component = fixture.componentInstance;
    component.followQuery = 'a channel';
    await component.resolveFollow();
    fixture.detectChanges();
    expect(component.followCandidates().length).toBe(2);
    expect(text()).toContain('Which channel did you mean?');
    expect(bridge['youtubeSubscribe']).not.toHaveBeenCalled();
  });

  it('says a plain browser has no shell behind the page', async () => {
    await build({}, false);
    expect((fixture.nativeElement as HTMLElement).querySelector('.shellless-note')).not.toBeNull();
  });
});
