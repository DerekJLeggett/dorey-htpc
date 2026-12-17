import { TestBed } from '@angular/core/testing';
import { TwitchComponent } from './twitch.component';
import { twitchFollowsChip } from '../../models/twitch.model';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { ActivatedRoute, convertToParamMap } from '@angular/router';

const CHANNEL = {
  id: '1',
  login: 'shroud',
  displayName: 'shroud',
  gameName: 'VALORANT',
  title: 'ranked',
  thumbnailUrl: null,
  isLive: true,
};
const CATEGORY = { id: '509658', name: 'Just Chatting', boxArtUrl: null };
const GAME = { id: '509658', name: 'Just Chatting', boxArtUrl: null, igdbId: '490401' };
const VIDEO = {
  id: '1234',
  title: 'A video',
  channel: 'shroud',
  channelLogin: 'shroud',
  url: 'https://www.twitch.tv/videos/v1',
  thumbnailUrl: null,
  publishedAt: null,
  durationSeconds: 3723,
  viewCount: 1200,
  kind: 'highlight',
  viewable: 'public',
  language: 'en',
};
const FOLLOW = {
  channelId: '1',
  login: 'shroud',
  displayName: 'shroud',
  thumbnailUrl: null,
  addedMs: 1,
  live: true,
  viewers: 12_345,
  streamTitle: 'ranked',
  gameName: 'VALORANT',
};
const STEAM = {
  query: 'Just Chatting',
  appId: 570,
  name: 'Just Chatting',
  storeUrl: 'https://store.steampowered.com/app/570/',
  headerUrl: null,
  shortDescription: 'A free game.',
  genres: ['Action', 'Free to Play'],
  price: 'Free',
  release: '9 Jul, 2013',
  platforms: ['Windows', 'macOS'],
  playersNow: 12_345,
  note: null,
};
const SIGNED_OUT = {
  signedIn: false,
  steamId: null,
  personaName: null,
  avatarUrl: null,
  profileUrl: null,
  presence: null,
  gameName: null,
  note: null,
};
const SIGNED_IN = {
  signedIn: true,
  steamId: '76561197960287930',
  personaName: 'Derek',
  avatarUrl: null,
  profileUrl: 'https://steamcommunity.com/profiles/76561197960287930',
  presence: 'in game: Dota 2',
  gameName: 'Dota 2',
  note: null,
};
const STREAM = {
  id: 's1',
  userId: '1',
  userLogin: 'shroud',
  userName: 'shroud',
  gameId: '509658',
  gameName: 'VALORANT',
  title: 'ranked',
  viewerCount: 12_345,
  startedAt: '2026-11-20T09:00:00Z',
  thumbnailUrl: null,
  language: 'en',
  isMature: false,
};

function status(over: Record<string, unknown> = {}) {
  return {
    configured: true,
    canMint: true,
    needsAuthorization: false,
    connected: true,
    expiresAtMs: null,
    searchNote: "Twitch's API searches CHANNELS and CATEGORIES, not video titles.",
    note: null,
    ...over,
  };
}

describe('TwitchComponent', () => {
  let fixture: { componentInstance: TwitchComponent; nativeElement: HTMLElement; detectChanges(): void; whenStable(): Promise<unknown> };
  let bridge: any;

  async function build(
    overrides: Record<string, unknown> = {},
    shell = true,
    params: Record<string, string> = {},
  ): Promise<void> {
    bridge = {
      twitchStatus: vi.fn().mockResolvedValue(status()),
      twitchClientSet: vi.fn().mockResolvedValue(true),
      twitchDeviceBegin: vi.fn().mockResolvedValue(null),
      twitchDevicePoll: vi.fn().mockResolvedValue(null),
      twitchSignOut: vi.fn().mockResolvedValue(true),
      twitchSearchChannels: vi.fn().mockResolvedValue([CHANNEL]),
      twitchSearchCategories: vi.fn().mockResolvedValue([CATEGORY]),
      // A listing answers BOTH halves in one call, which is what `videos()`
      // returns: the VODs, the live channels and the game record behind it.
      twitchVideos: vi.fn().mockImplementation((options: { gameId?: string | null }) =>
        Promise.resolve({
          videos: [VIDEO],
          cursor: 'next',
          streams: [STREAM],
          game: options?.gameId ? GAME : null,
        }),
      ),
      twitchGames: vi.fn().mockResolvedValue([GAME]),
      twitchTopGames: vi.fn().mockResolvedValue([GAME]),
      twitchFollows: vi.fn().mockResolvedValue([]),
      twitchFollowsLive: vi.fn().mockResolvedValue([]),
      twitchFollow: vi.fn().mockResolvedValue(FOLLOW),
      twitchUnfollow: vi.fn().mockResolvedValue(true),
      steamKeyGet: vi.fn().mockResolvedValue(false),
      steamKeySet: vi.fn().mockResolvedValue(true),
      steamGame: vi.fn().mockResolvedValue(STEAM),
      steamAccount: vi.fn().mockResolvedValue(SIGNED_OUT),
      steamOpenidBegin: vi.fn().mockResolvedValue(null),
      steamSignOut: vi.fn().mockResolvedValue(true),
      steamLibrary: vi.fn().mockResolvedValue({
        signedIn: true,
        steamId: '76561197960287930',
        games: [],
        totalMinutes: 0,
        note: null,
      }),
      steamNews: vi.fn().mockResolvedValue({ appId: 570, items: [], note: null }),
      desktopApps: vi.fn().mockResolvedValue([]),
      desktopAppLaunch: vi.fn().mockResolvedValue('Started.'),
      desktopAppStop: vi.fn().mockResolvedValue('Closed.'),
      twitchGameStream: vi.fn().mockResolvedValue(STREAM),
      openExternal: vi.fn().mockResolvedValue(true),
      onKioskScreen: vi.fn().mockReturnValue(false),
      lastTwitchError: null,
      lastSteamError: null,
      ...overrides,
    };
    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [TwitchComponent],
      providers: [
        { provide: NativeBridgeService, useValue: bridge },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap(params) } },
        },
        { provide: NativeMediaService, useValue: { available: shell } },
      ],
    }).compileComponents();
    const created = TestBed.createComponent(TwitchComponent);
    await created.whenStable();
    created.detectChanges();
    fixture = created as never;
  }

  const text = (): string => fixture.nativeElement.textContent ?? '';
  const query = (selector: string): Element | null => fixture.nativeElement.querySelector(selector);



  /// A Public app has ONLY a client id. The form used to refuse it without a
  /// secret, which is exactly the credential Twitch does not give it.

  /// The page is GAMING now, and the address a Public app's sign-in depends on
  /// is a LINK — the shell hands out a bare host, which needs a scheme before
  /// an anchor can follow it.

  /// The library is the account's OWN, so it is read only when somebody is
  /// signed in — and a tile links the game to the channel streaming it.
  it('lists the signed-in account’s library and links a game to its top channel', async () => {
    await build({
      steamAccount: vi.fn().mockResolvedValue(SIGNED_IN),
      steamLibrary: vi.fn().mockResolvedValue({
        signedIn: true,
        steamId: SIGNED_IN.steamId,
        games: [
          {
            appId: 570,
            name: 'Dota 2',
            playtimeMinutes: 745,
            playtimeTwoWeeks: 12,
            lastPlayedMs: null,
            iconUrl: null,
            headerUrl: null,
          },
        ],
        totalMinutes: 745,
        note: null,
      }),
      steamNews: vi.fn().mockResolvedValue({
        appId: 570,
        items: [
          {
            title: 'The International returns',
            url: 'https://store.steampowered.com/news/1',
            author: 'Valve',
            contents: 'A short announcement.',
            dateMs: null,
            feed: 'Steam',
          },
        ],
        note: null,
      }),
      twitchGameStream: vi.fn().mockResolvedValue(STREAM),
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(bridge.steamLibrary).toHaveBeenCalled();
    expect(text()).toContain('Dota 2');
    // 745 minutes is the model's words, not a raw number.
    expect(text()).toContain('12.4 h');

    (query('.steam-lib__press') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(text()).toContain('The International returns');
    expect(text()).toContain('shroud');
    // The details are a DIALOG now, and Escape leaves it without leaving the
    // page (the same key the remote's Back sends).
    expect(query('.steam-detail')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(query('.steam-detail')).toBeNull();
    expect(text()).toContain('Dota 2');
  });

  it('plays a YouTube announcement inside the game dialog, and Back stops it first', async () => {
    await build({
      steamAccount: vi.fn().mockResolvedValue(SIGNED_IN),
      steamLibrary: vi.fn().mockResolvedValue({
        signedIn: true,
        steamId: SIGNED_IN.steamId,
        games: [
          {
            appId: 570,
            name: 'Dota 2',
            playtimeMinutes: 745,
            playtimeTwoWeeks: 12,
            lastPlayedMs: null,
            iconUrl: null,
            headerUrl: null,
          },
        ],
        totalMinutes: 745,
        note: null,
      }),
      steamNews: vi.fn().mockResolvedValue({
        appId: 570,
        items: [
          {
            title: 'The International trailer',
            url: 'https://www.youtube.com/watch?v=abc123XYZ_-',
            author: 'Valve',
            contents: '',
            dateMs: null,
            feed: 'Steam',
          },
        ],
        note: null,
      }),
      twitchGameStream: vi.fn().mockResolvedValue(STREAM),
    });
    await fixture.whenStable();
    fixture.detectChanges();
    (query('.steam-lib__press') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    // A video announcement is a PLAY press, not an anchor that leaves the app.
    expect(query('.steam-lib__news-title[href]')).toBeNull();
    (query('.steam-lib__news-play') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const frame = query('.steam-lib__video iframe') as HTMLIFrameElement;
    expect(frame).not.toBeNull();
    expect(frame.getAttribute('src')).toContain('/embed/abc123XYZ_-');

    // Back is a layer: the video goes first, the game dialog stays.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(query('.steam-lib__video')).toBeNull();
    expect(query('.steam-detail')).not.toBeNull();
  });

  /// The device flow is the whole sign-in for a Public app: a code on screen,
  /// typed somewhere else, and the shell polling until Twitch answers.

  /// Steam answers the game a Twitch category names: the store card is the
  /// shell's read, and the player count is the one number the machine's key
  /// buys. A missing count carries its reason rather than a zero.
  it('draws the Steam card behind the game it opened', async () => {
    await build();
    const component = fixture.componentInstance;
    await component.openCategory({ id: '509658', name: 'Just Chatting', boxArtUrl: null } as never);
    // The Steam read is fired beside the videos on purpose (a failing store call
    // must not delay them), so the spec waits for it instead of assuming it.
    await fixture.whenStable();
    fixture.detectChanges();
    expect(bridge.steamGame).toHaveBeenCalledWith('Just Chatting');
    expect(query('.steam-card')).not.toBeNull();
    expect(text()).toContain('12,345 playing now');
    expect(text()).toContain('Free');
    expect(text()).toContain('Windows · macOS');
    expect(text()).toContain('Open on Steam');
  });

  /// The key is the machine's, so this page asks only whether one is saved and
  /// hands a pasted value straight to the shell — the field is gone once it
  /// lands, which is what keeps the page from holding a credential.

  /// OpenID gives an IDENTITY, and the profile under it is the machine's key
  /// reading it. The page draws both and never handles a token.

  /// A desktop hands the Steam URL to the OS browser; the shell already bound
  /// the loopback listener, so the page only has to wait for the answer.

  /// Every account and key moved to About, so the TV surface no longer asks for
  /// one — and the press a kiosk cannot make from a remote (starting the
  /// client) is here, from the shell's own allowlist.
  it('points at About for accounts, and starts an app the shell lists', async () => {
    await build({
      desktopApps: vi.fn().mockResolvedValue([
        { id: 'steam', label: 'Steam', installed: true, path: '/usr/bin/steam', note: null },
      ]),
      desktopAppLaunch: vi.fn().mockResolvedValue('Started Steam.'),
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect((query('h2') as HTMLElement).textContent).toContain('Gaming');
    expect(text()).toContain('About \u2192 Connection & Storage');
    expect(query('input[aria-label="Twitch client id"]')).toBeNull();
    expect(query('input[aria-label="Steam Web API key"]')).toBeNull();

    const button = query('.steam-lib__launch button') as HTMLButtonElement;
    expect(button.textContent).toContain('Launch Steam');
    button.click();
    await vi.waitFor(() => expect(bridge.desktopAppLaunch).toHaveBeenCalledWith('steam'));
    fixture.detectChanges();
    expect(text()).toContain('Started Steam.');
  });

  /// A kiosk's compositor shows one surface and cannot Alt-Tab, so the press
  /// that ends a launched client is the only way out of it.
  it('closes an app it launched, and says when it had already gone', async () => {
    await build({
      desktopApps: vi.fn().mockResolvedValue([
        { id: 'steamlink', label: 'Steam Link', installed: true, path: '/usr/bin/flatpak', note: null },
      ]),
      desktopAppStop: vi.fn().mockResolvedValue('Steam Link was not running.'),
    });
    await fixture.whenStable();
    fixture.detectChanges();

    const close = query('.steam-lib__off') as HTMLButtonElement;
    expect(close.getAttribute('aria-label')).toBe('Close Steam Link');
    close.click();
    await vi.waitFor(() => expect(bridge.desktopAppStop).toHaveBeenCalledWith('steamlink'));
    fixture.detectChanges();
    expect(text()).toContain('Steam Link was not running.');
  });

  it('searches channels and games in one press, and opens each on its own id', async () => {
    await build();
    const component = fixture.componentInstance;

    component.query = 'shroud';
    await component.search();
    fixture.detectChanges();
    // One argument: the page-size default lives in the bridge, so a spec that
    // demanded it here would be asserting where the default is NOT.
    expect(bridge.twitchSearchChannels).toHaveBeenCalledWith('shroud');
    expect(bridge.twitchSearchCategories).toHaveBeenCalledWith('shroud');
    expect(queryAllTexts('.tw-chan')).toContain('shroud');
    expect(query('button[aria-label="Show videos for Just Chatting"]')).not.toBeNull();

    await component.openChannel(CHANNEL);
    fixture.detectChanges();
    expect(bridge.twitchVideos).toHaveBeenCalledWith({ userId: '1' });
    // A channel is not a game, so there is no game card over its videos.
    expect(query('.tw-game-head')).toBeNull();
    expect(queryAllTexts('.tw-video')).toContain('A video');

    await component.openCategory(CATEGORY);
    fixture.detectChanges();
    expect(bridge.twitchVideos).toHaveBeenCalledWith({ gameId: '509658' });
    expect(query('.tw-game-head')).not.toBeNull();
    expect(text()).toContain('IGDB #490401');
  });

  it('turns a game from the popular strip into its videos', async () => {
    await build();
    const component = fixture.componentInstance;
    await component.openGame(GAME);
    fixture.detectChanges();
    expect(bridge.twitchVideos).toHaveBeenCalledWith({ gameId: '509658' });
    expect(text()).toContain("These are this game's videos");
  });

  it('draws the categories as browse pills, and a press opens that category', async () => {
    await build();
    expect(queryAllTexts('.tw-pill')).toContain('Just Chatting');
    const pill = fixture.nativeElement.querySelector('.tw-pill') as HTMLButtonElement;
    expect(pill.getAttribute('aria-label')).toContain('Just Chatting');

    pill.click();
    await vi.waitFor(() =>
      expect(bridge.twitchVideos).toHaveBeenCalledWith({ gameId: '509658' }),
    );
    fixture.detectChanges();
    expect(text()).toContain("These are this game's videos");
  });

  it('follows a live channel found while browsing a category', async () => {
    await build({
      twitchFollowsLive: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([FOLLOW]),
    });
    const component = fixture.componentInstance;
    await component.openChannel(CHANNEL);
    fixture.detectChanges();

    const follow = fixture.nativeElement.querySelector('.tw-stream__follow') as HTMLButtonElement;
    expect(follow.textContent).toContain('Follow');
    follow.click();

    await vi.waitFor(() => expect(component.isFollowed('1')).toBe(true));
    // The stream's own user fields are the row's identity — no lookup, and the
    // same local row the channel search writes.
    expect(bridge.twitchFollow).toHaveBeenCalledWith('1', 'shroud', 'shroud', null, 1);
    fixture.detectChanges();
    expect(follow.textContent).toContain('Following');
  });

  it('draws the channels that are live beside the videos, and watches one by login', async () => {
    await build();
    const component = fixture.componentInstance;
    await component.openChannel(CHANNEL);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('.tw-stream').length).toBe(1);
    expect(text()).toContain('12.3K watching');
    expect(text()).toContain('Live now');

    component.watchLive(STREAM);
    fixture.detectChanges();
    // A live embed is the CHANNEL's, not a video's — the distinction this
    // strip exists for.
    const src = fixture.nativeElement.querySelector('iframe')?.getAttribute('src') ?? '';
    expect(src).toContain('channel=shroud');
    expect(src).not.toContain('video=v');
    expect(src).toContain('parent=');
  });

  it('plays a video in Twitch’s own player, and closes it on Escape', async () => {
    await build();
    const component = fixture.componentInstance;
    await component.openChannel(CHANNEL);
    component.play(VIDEO);
    fixture.detectChanges();

    const iframe = fixture.nativeElement.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toContain('video=v1234');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('iframe')).toBeNull();
  });

  it('follows a channel on this box, and unfollows it again', async () => {
    await build({
      // The init read, then the list as it stands after the press. The third
      // read (after the unfollow) legitimately answers nothing.
      twitchFollowsLive: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([FOLLOW]),
    });
    const component = fixture.componentInstance;
    component.query = 'shroud';
    await component.search();
    fixture.detectChanges();
    expect(component.isFollowed('1')).toBe(false);

    await component.followChannel(CHANNEL);
    fixture.detectChanges();
    // LOCAL and per profile: no client pair, and this box's store is the
    // record. ProfileService resolves the active profile (1) even here, which
    // is the profile the row really belongs to.
    expect(bridge.twitchFollow).toHaveBeenCalledWith('1', 'shroud', 'shroud', null, 1);
    expect(component.isFollowed('1')).toBe(true);
    expect(text()).toContain('Following');
    expect(text()).toContain('12.3K watching');

    await component.unfollowRow(FOLLOW);
    fixture.detectChanges();
    expect(bridge.twitchUnfollow).toHaveBeenCalledWith('1', 1);
    expect(component.isFollowed('1')).toBe(false);
  });

  it('says a plain browser has no shell behind the page', async () => {
    await build({}, false);
    expect(text()).toContain('browser tab');
  });

  it('says the shell’s refusal when a search cannot be made', async () => {
    await build({
      twitchSearchChannels: vi.fn().mockResolvedValue(null),
      twitchSearchCategories: vi.fn().mockResolvedValue(null),
      lastTwitchError: 'Twitch is rate-limiting this app right now — try again shortly.',
    });
    const component = fixture.componentInstance;
    component.query = 'shroud';
    await component.search();
    fixture.detectChanges();
    expect(query('.tw__note--bad')?.textContent).toContain('rate-limiting');
  });

  function queryAllTexts(selector: string): string {
    return Array.from(fixture.nativeElement.querySelectorAll(selector))
      .map((element) => element.textContent ?? '')
      .join(' ');
  }
});

describe('twitchFollowsChip', () => {
  it('names who is live, and says nobody is rather than showing a zero', () => {
    expect(twitchFollowsChip(null)).toBeNull();
    expect(twitchFollowsChip([])).toBeNull();
    const quiet = twitchFollowsChip([{ ...FOLLOW, live: false }]);
    expect(quiet?.text).toContain('nobody live');
    const live = twitchFollowsChip([FOLLOW]);
    expect(live?.text).toContain('1 live');
    expect(live?.hint).toContain('shroud');
  });
});
