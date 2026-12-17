import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';

import { VoiceControlService, isHostOwnPage, shouldArmOnLoad } from './voice-control.service';
import { NativeBridgeService } from './native-bridge.service';
import { ProfileService } from './profile.service';

/**
 * TestBed specs for the voice-control command parsers — the
 * transcript→intent regexes and keyword matching that decide what a spoken
 * command does. The interpreter loop (mic, timers, recovery) is heavily
 * I/O-wired and covered behaviorally by the e2e suite; these tests pin the
 * parsing contract: what "play X on /media" dispatches, how radio filters
 * parse, which keyword wins when several match, and that page-gated parsers
 * stay silent on the wrong route.
 *
 * The parsers are private; tests reach them through a structural type (the
 * established TS pattern for under-test seams) rather than widening the
 * public API.
 */
describe('VoiceControlService command parsing', () => {
  type Parsers = {
    tryHandleMediaPlayCommand(t: string): boolean;
    tryHandleRadioCommand(t: string): boolean;
    tryHandlePoseCoachCommand(t: string): boolean;
    tryHandleCarAttributeCommand(t: string): boolean;
    isSmallTalk(t: string): boolean;
    isKnownVoiceRoute(route: string): boolean;
  };

  let svc: VoiceControlService;
  let parsers: Parsers;
  let currentUrl = '/';
  const router = {
    get url() {
      return currentUrl;
    },
    set url(v: string) {
      currentUrl = v;
    },
    navigate: vi.fn(),
  };
  /** Last CustomEvent dispatched by a parser, by type name. */
  let lastEvent: Record<string, CustomEvent> = {};

  beforeAll(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterAll(() => {
    vi.mocked(console.log).mockRestore();
    vi.mocked(console.warn).mockRestore();
  });

  beforeEach(() => {
    lastEvent = {};
    currentUrl = '/';
    router.navigate.mockClear();

    TestBed.configureTestingModule({
      providers: [{ provide: Router, useValue: router }],
    });
    svc = TestBed.inject(VoiceControlService);
    parsers = svc as unknown as Parsers;

    for (const type of [
      'voice-play-media-show',
      'voice-radio-command',
      'voice-pose-coach-command',
      'voice-car-attribute',
    ]) {
      window.addEventListener(type, (ev) => {
        lastEvent[type] = ev as CustomEvent;
      });
    }
  });

  afterEach(() => {
    // The service installs timers in its constructor (health check); stop it
    // like the UI would so dangling intervals don't leak across specs.
    svc.stopListening();
    TestBed.resetTestingModule();
    lastEvent = {};
  });

  function detail(type: string): any {
    return lastEvent[type]?.detail;
  }

  /** The watch table searches what this machine already knows about each car —
   *  the listing's fields, the free VIN decode, the documents, the picture read.
   *  So a spoken question about a CAR is a table query: no Auto.dev lookup, no
   *  model turn, and no keyboard on a TV where there is none. */
  describe('cars by attribute', () => {
    it('takes “cars that say …” to the watch table with the words', () => {
      expect(parsers.tryHandleCarAttributeCommand('find cars that say tow package')).toBe(true);
      expect(router.navigate).toHaveBeenCalledWith(['/cars'], {
        queryParams: { q: 'tow package' },
      });
    });

    it('on the watch table a bare phrase IS the question a TV dictated', () => {
      currentUrl = '/cars';
      expect(parsers.tryHandleCarAttributeCommand('crew cab')).toBe(true);
      expect(detail('voice-car-attribute').text).toBe('crew cab');
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('leaves a question, and a command another parser owns, to them', () => {
      currentUrl = '/cars';
      expect(parsers.tryHandleCarAttributeCommand('what is on tv right now')).toBe(false);
      expect(parsers.tryHandleCarAttributeCommand('play jazz')).toBe(false);
    });

    it('needs a car and a want off the page, and refuses a sentence anywhere', () => {
      currentUrl = '/';
      expect(parsers.tryHandleCarAttributeCommand('crew cab')).toBe(false);
      currentUrl = '/cars';
      expect(
        parsers.tryHandleCarAttributeCommand(
          'the one my brother in law almost bought last summer in tucson',
        ),
      ).toBe(false);
    });

    it('drops the asking words, so the box holds the attribute itself', () => {
      currentUrl = '/cars';
      expect(parsers.tryHandleCarAttributeCommand('show me a tow package')).toBe(true);
      expect(detail('voice-car-attribute').text).toBe('tow package');
    });
  });

  describe('small talk and invented routes', () => {
    // Bench 2026-11-12: "thank you" planned `navigate /` and "show me the guide"
    // planned `/iptv/go to /guide`, which the router happily navigates to.
    it('treats a courtesy as small talk, not a command', () => {
      expect(parsers.isSmallTalk('thank you')).toBe(true);
      expect(parsers.isSmallTalk("that's all")).toBe(true);
      expect(parsers.isSmallTalk('okay thanks very much')).toBe(true);
      expect(parsers.isSmallTalk('play some jazz')).toBe(false);
      expect(parsers.isSmallTalk('thank you for playing the whole album of jazz')).toBe(false);
    });

    it('accepts the screens the app has and refuses a route made from a sentence', () => {
      expect(parsers.isKnownVoiceRoute('/radio')).toBe(true);
      expect(parsers.isKnownVoiceRoute('/iptv/recordings/')).toBe(true);
      expect(parsers.isKnownVoiceRoute('/')).toBe(true);
      expect(parsers.isKnownVoiceRoute('/iptv/go to /guide')).toBe(false);
      expect(parsers.isKnownVoiceRoute('guide')).toBe(false);
    });
  });

  describe('tryHandleMediaPlayCommand', () => {
    it('plays a recording by title from the recordings library', () => {
      currentUrl = '/iptv/recordings';
      expect(parsers.tryHandleMediaPlayCommand('play the last duck dynasty')).toBe(true);
      expect(detail('voice-play-media-show')).toMatchObject({
        title: 'duck dynasty',
        episodeNumber: null,
      });
    });

    it('is silent off /media', () => {
      currentUrl = '/radio';
      expect(parsers.tryHandleMediaPlayCommand('play dark')).toBe(false);
      expect(lastEvent['voice-play-media-show']).toBeUndefined();
    });

    it('matches "play <title>" and strips leading filler', () => {
      currentUrl = '/media';
      expect(parsers.tryHandleMediaPlayCommand('play the show dark knight')).toBe(true);
      expect(detail('voice-play-media-show')).toEqual({
        title: 'dark knight',
        episodeNumber: null,
        transcript: 'play the show dark knight',
      });
    });

    it("parses 'episode N of X' and 'X episode N' shapes", () => {
      currentUrl = '/media';
      expect(parsers.tryHandleMediaPlayCommand('please play episode 4 of friends')).toBe(true);
      const evA = detail('voice-play-media-show');
      expect(evA.episodeNumber).toBe(4);
      expect(evA.title).toBe('friends');

      expect(parsers.tryHandleMediaPlayCommand('watch friends episode 2')).toBe(true);
      const evB = detail('voice-play-media-show');
      expect(evB).toMatchObject({ title: 'friends', episodeNumber: 2 });
    });

    it('drops non-positive episode numbers but keeps the stripped title', () => {
      currentUrl = '/media';
      // "episode 0" parses as an episode marker, is rejected (< 1), and the
      // suffix is still stripped — the残 title alone is what gets played.
      expect(parsers.tryHandleMediaPlayCommand('play clips episode 0')).toBe(true);
      expect(detail('voice-play-media-show')).toMatchObject({
        title: 'clips',
        episodeNumber: null,
      });
    });

    it('returns false when there is no play phrase at all', () => {
      currentUrl = '/media';
      expect(parsers.tryHandleMediaPlayCommand('what time is it')).toBe(false);
    });
  });

  describe('tryHandleRadioCommand', () => {
    it('is silent off /radio', () => {
      currentUrl = '/media';
      expect(parsers.tryHandleRadioCommand('play npr news')).toBe(false);
    });

    it('parses play / tune to / listen to', () => {
      currentUrl = '/radio';
      expect(parsers.tryHandleRadioCommand('tune to 94.5')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'play', value: '94.5' });

      expect(parsers.tryHandleRadioCommand('listen to jazz')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'play', value: 'jazz' });
    });

    it('parses tag/genre, language and country filters', () => {
      currentUrl = '/radio';
      expect(parsers.tryHandleRadioCommand('filter tag jazz')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'filter_tag', value: 'jazz' });

      expect(parsers.tryHandleRadioCommand('filter by jazz')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'filter_tag', value: 'jazz' });

      expect(parsers.tryHandleRadioCommand('genre news')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'filter_tag', value: 'news' });

      expect(parsers.tryHandleRadioCommand('language spanish')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'filter_language', value: 'spanish' });

      expect(parsers.tryHandleRadioCommand('country germany')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'filter_country', value: 'germany' });
    });

    it('parses search and clear filters', () => {
      currentUrl = '/radio';
      expect(parsers.tryHandleRadioCommand('search for jazz')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'search', value: 'jazz' });

      expect(parsers.tryHandleRadioCommand('clear filters')).toBe(true);
      expect(detail('voice-radio-command')).toMatchObject({ action: 'clear_filters', value: '' });
    });
  });

  describe('tryHandlePoseCoachCommand', () => {
    it('is silent off /pose-demo', () => {
      currentUrl = '/';
      expect(parsers.tryHandlePoseCoachCommand('switch to yoga')).toBe(false);
    });

    it('dispatches boxing, dancing and yoga modes on /pose-demo', () => {
      currentUrl = '/pose-demo';
      expect(parsers.tryHandlePoseCoachCommand('switch to boxing')).toBe(true);
      expect(detail('voice-pose-coach-command')).toMatchObject({ mode: 'boxing' });

      expect(parsers.tryHandlePoseCoachCommand('change to dance')).toBe(true);
      expect(detail('voice-pose-coach-command')).toMatchObject({ mode: 'dance' });

      expect(parsers.tryHandlePoseCoachCommand('yoga mode')).toBe(true);
      expect(detail('voice-pose-coach-command')).toMatchObject({ mode: 'yoga' });
    });

    it('ignores unknown modes', () => {
      currentUrl = '/pose-demo';
      expect(parsers.tryHandlePoseCoachCommand('switch to pilates')).toBe(false);
    });
  });

  it('keyword commands navigate via the router ("open radio")', () => {
    svc['processCommand']('radio');
    expect(router.navigate).toHaveBeenCalledWith(['/radio']);
  });

  it('matches a command whisper punctuated, instead of buying a model turn', () => {
    // Whisper writes "go home." — the trailing stop used to leave the whole
    // phrase unmatched and send a plain page change to the planner.
    currentUrl = '/upcoming';
    svc['processCommand']('go home.');
    expect(router.navigate).toHaveBeenCalledWith(['/']);
  });

  it('"tv" and "iptv" both route to /iptv', () => {
    svc['processCommand']('watch tv');
    expect(router.navigate).toHaveBeenCalledWith(['/iptv']);
    svc['processCommand']('iptv guide');
    expect(router.navigate).toHaveBeenLastCalledWith(['/iptv']);
  });

  it('keeps "news" on /feeds ("rss" group wins over media)', () => {
    // 'news' is an rss/feeds keyword; the media parser only runs on /media
    // so it must not intercept this transcript while off that route.
    currentUrl = '/';
    svc['processCommand']('show news');
    expect(router.navigate).toHaveBeenCalledWith(['/feeds']);
  });
});

/**
 * Desktop path: plans come from the LOCAL Ollama model through the native
 * bridge, and are executed only through the events the regex parsers already
 * use. Also pins the push-to-talk PCM contract (16 kHz mono int16 base64).
 */
describe('VoiceControlService local plan + push-to-talk', () => {
  let svc: VoiceControlService;
  let events: Record<string, CustomEvent> = {};
  const bridge = {
    isDesktop: true,
    ollamaVoiceIntent: vi.fn(),
    carSearch: vi.fn(),
    youtubeStatus: vi.fn(),
    youtubeChannelResolve: vi.fn(),
    youtubeSubscribe: vi.fn(),
    az511TripsGet: vi.fn(),
    az511TripsSet: vi.fn(),
    az511Route: vi.fn(),
    az511Cameras: vi.fn(),
    sttTranscribeAudio: vi.fn(),
    speakText: vi.fn().mockResolvedValue(true),
  };
  const router = { url: '/radio', navigate: vi.fn() };

  beforeEach(() => {
    events = {};
    // Voice prefs persist to localStorage: start from the defaults so one
    // test's toggle cannot decide another test's path.
    localStorage.removeItem('thedorey.voice.wake');
    localStorage.removeItem('thedorey.voice.voice');
    bridge.ollamaVoiceIntent.mockReset();
    bridge.carSearch.mockReset();
    bridge.youtubeStatus.mockReset();
    bridge.youtubeStatus.mockResolvedValue({
      configured: true,
      keyed: false,
      searchable: true,
      signedIn: true,
    });
    bridge.youtubeChannelResolve.mockReset();
    bridge.youtubeSubscribe.mockReset();
    bridge.az511TripsGet.mockReset();
    bridge.az511TripsSet.mockReset();
    bridge.az511Route.mockReset();
    bridge.az511Cameras.mockReset();
    bridge.sttTranscribeAudio.mockReset();
    router.navigate.mockClear();
    router.url = '/radio';
    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: router },
        { provide: NativeBridgeService, useValue: bridge },
      ],
    });
    svc = TestBed.inject(VoiceControlService);
    svc.setWakeWord(true);
    for (const type of ['voice-radio-command', 'voice-play-media-show', 'voice-playback-command']) {
      window.addEventListener(type, (ev) => {
        events[type] = ev as CustomEvent;
      });
    }
  });

  afterEach(() => {
    svc.stopListening();
    TestBed.resetTestingModule();
  });

  it('sends a spoken YouTube search to the page that owns the quota', async () => {
    // The page's own search is the only path that spends the day's units,
    // keeps a repeat free and re-reads the count, so a spoken search is a
    // navigation with the words — not a second search implementation.
    // A box with NO account but a search KEY can search: `searchable` (account
    // or key) is the rule, and `signedIn` only gates playlists.
    bridge.youtubeStatus.mockResolvedValue({
      configured: false,
      keyed: true,
      searchable: true,
      signedIn: false,
    });
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'youtube_search', args: { query: 'cats' } }],
    });
    router.url = '/';
    await svc['handleLlmIntent']('search youtube for cats');

    expect(router.navigate).toHaveBeenCalledWith(['/youtube'], { queryParams: { q: 'cats' } });
    expect(svc['listeningStatus']()).toContain('search YouTube for "cats"');
  });

  it('waits longer for the planner than the shell itself will', () => {
    // A page that gives up before the shell does speaks "the model is not
    // answering" over a turn that finishes seconds later: media-box logged two
    // successful planner turns at 29.7 s and 36.1 s while the tab had already
    // failed at 25 s. The shell's own interactive budget is 180 s, so the page
    // must outlast it.
    expect(svc['localLlmTimeoutMs']).toBeGreaterThan(180_000);
  });

  it('says WHY the planner failed instead of claiming the model is dead', async () => {
    bridge.ollamaVoiceIntent.mockRejectedValue(
      new Error('HTTP 500: prediction aborted, token repeat limit reached'),
    );
    router.url = '/';

    await svc['handleLlmIntent']('open radio');

    const spoken = bridge.speakText.mock.calls.at(-1)?.[0] as string;
    // The shell's own reason, and the fallback that still works.
    expect(spoken).toContain('prediction aborted');
    expect(spoken).toContain('simple commands');
  });

  it('tells a box with no key and no account which press is missing instead of searching', async () => {
    // Neither source: no key on this box and nobody signed in, so a search can
    // only fail — the sentence names the press to make, and the page to make it.
    bridge.youtubeStatus.mockResolvedValue({
      configured: false,
      keyed: false,
      searchable: false,
      signedIn: false,
    });
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'youtube_search', args: { query: 'cats' } }],
    });
    router.url = '/';
    await svc['handleLlmIntent']('search youtube for cats');

    expect(bridge.speakText).toHaveBeenCalledWith(
      expect.stringContaining('no search key'),
      undefined,
    );
    // And it still lands on the page that fixes it.
    expect(router.navigate).toHaveBeenCalledWith(['/youtube']);
  });

  it('follows a channel on this box when asked, and writes nothing to Google', async () => {
    // The profile picker's choice, not the shell's default: a follow is per
    // person and the YouTube page would have sent the same number.
    localStorage.setItem(ProfileService.ACTIVE_KEY, '3');
    bridge.youtubeChannelResolve.mockResolvedValue({
      channel: { id: 'UCaaaaaaaaaaaaaaaaaaaaaa', title: 'Duck Dynamics', thumbnailUrl: null },
      candidates: [],
      note: null,
    });
    bridge.youtubeSubscribe.mockResolvedValue({
      channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      title: 'Duck Dynamics',
      thumbnailUrl: null,
      addedMs: Date.now(),
      lastPollMs: null,
      lastError: null,
      newCount: 0,
      videoCount: 0,
      latest: null,
    });
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [
        {
          tool: 'youtube_follow',
          args: { query: 'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa' },
        },
      ],
    });
    router.url = '/radio';
    await svc['handleLlmIntent']('follow the duck dynamics channel');

    expect(bridge.youtubeChannelResolve).toHaveBeenCalledWith(
      'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa',
    );
    expect(bridge.youtubeSubscribe).toHaveBeenCalledWith(
      'UCaaaaaaaaaaaaaaaaaaaaaa',
      'Duck Dynamics',
      null,
      3,
    );
    expect(bridge.speakText).toHaveBeenCalledWith(
      expect.stringContaining('Following Duck Dynamics'),
      undefined,
    );
    // It says where the news will arrive, and where nothing was written.
    expect(bridge.speakText).toHaveBeenCalledWith(
      expect.stringContaining('Nothing was written to a Google account'),
      undefined,
    );
    localStorage.removeItem(ProfileService.ACTIVE_KEY);
  });

  it('asks which channel a name means instead of following the wrong one', async () => {
    bridge.youtubeChannelResolve.mockResolvedValue({
      channel: null,
      candidates: [
        { id: 'UCaaaaaaaaaaaaaaaaaaaaaa', title: 'Duck Dynamics', thumbnailUrl: null },
        { id: 'UCbbbbbbbbbbbbbbbbbbbbbb', title: 'Duck Dynasty', thumbnailUrl: null },
      ],
      note: null,
    });
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'youtube_follow', args: { query: 'duck' } }],
    });
    router.url = '/';
    await svc['handleLlmIntent']('follow duck');

    // A wrong follow is not something asking again can undo, so nothing is written.
    expect(bridge.youtubeSubscribe).not.toHaveBeenCalled();
    expect(bridge.speakText).toHaveBeenCalledWith(
      expect.stringContaining('Which channel'),
      undefined,
    );
    expect(router.navigate).toHaveBeenCalledWith(['/youtube']);
  });

  it('executes a local play_radio plan through the radio event', async () => {
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'play_radio', args: { tag: 'jazz' } }],
    });
    await svc['handleLlmIntent']('play some jazz');

    expect(bridge.ollamaVoiceIntent).toHaveBeenCalledWith('play some jazz', '/radio', undefined, []);
    expect(events['voice-radio-command']?.detail).toMatchObject({
      action: 'play_query',
      tag: 'jazz',
    });
  });

  it('routes a spoken recording title to the recordings listener', async () => {
    router.url = '/iptv';
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'play_recording', args: { title: 'Morning News', episode: 2 } }],
    });
    await svc['handleLlmIntent']('play episode 2 of morning news');

    expect(events['voice-play-media-show']?.detail).toMatchObject({
      title: 'Morning News',
      episodeNumber: 2,
    });
  });

  it('drops a recency word from a title the model hands over', async () => {
    router.url = '/iptv/recordings';
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'play_recording', args: { title: 'The Last Duck Dynasty' } }],
    });
    await svc['handleLlmIntent']('play the last duck dynasty');

    // Bench 2026-11-12: the planner passed "The Last Duck Dynasty" through and
    // no library row is called that.
    expect(events['voice-play-media-show']?.detail).toMatchObject({ title: 'Duck Dynasty' });
  });

  it('checks a saved trip and writes the camera count back where the chip reads it', async () => {
    // The trips are the MAP's record on this box, so a spoken check reads that
    // list, measures the corridor the page would, and stores the answer the
    // dashboard chip quotes — a check only the assistant knew about would leave
    // the chip showing an older drive.
    const trips = [
      {
        name: 'Phoenix to Tucson',
        toLat: 32.2226,
        toLon: -110.9747,
        miles: 10,
        fromLat: 33.4484,
        fromLon: -112.074,
        roads: true,
      },
    ];
    bridge.az511TripsGet.mockResolvedValue(JSON.stringify(trips));
    bridge.az511TripsSet.mockResolvedValue(true);
    bridge.az511Route.mockResolvedValue({
      miles: 113.14,
      points: [
        [33.4484, -112.074],
        [32.8355, -111.52435],
        [32.2226, -110.9747],
      ],
    });
    bridge.az511Cameras.mockResolvedValue([
      {
        id: 1,
        source: 'AZDOT',
        source_id: 'x',
        name: 'I-10 @Riggs Rd',
        roadway: 'I-10',
        direction: 'Eastbound',
        lat: 32.8355,
        lon: -111.52435,
        image_url: null,
        view_count: 0,
      },
    ]);
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'check_trip', args: { name: 'Phoenix to Tucson' } }],
    });
    router.url = '/radio';
    await svc['handleLlmIntent']('check the trip to tucson');

    const spoken = bridge.speakText.mock.calls.at(-1)?.[0] as string;
    expect(spoken).toContain('Phoenix to Tucson');
    expect(spoken).toContain('1 camera');
    expect(spoken).toContain('113 mi road route');
    // Written back for the dashboard chip and the trip row.
    expect(bridge.az511TripsSet).toHaveBeenCalledWith(
      expect.stringContaining('"lastCameras":1'),
    );
    // And the map opens on the trip that was just checked.
    expect(router.navigate).toHaveBeenCalledWith(['/world'], {
      queryParams: { az511: 1, trip: 'Phoenix to Tucson' },
    });
  });

  it('asks which trip when no name was given and several are saved', async () => {
    bridge.az511TripsGet.mockResolvedValue(
      JSON.stringify([
        { name: 'Phoenix to Tucson', toLat: 32.2, toLon: -110.9, miles: 2 },
        { name: 'Flagstaff', toLat: 35.19, toLon: -111.65, miles: 5 },
      ]),
    );
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'check_trip', args: {} }],
    });
    router.url = '/radio';
    await svc['handleLlmIntent']('check my trip');

    // Measuring the wrong drive is worse than asking: nothing is fetched.
    expect(bridge.az511Cameras).not.toHaveBeenCalled();
    expect(bridge.speakText).toHaveBeenCalledWith(
      expect.stringContaining('Which trip'),
      undefined,
    );
  });


  it('compares two saved trips and says which drive is quieter', async () => {
    // Two corridors in different ends of the state, so neither one's cameras
    // can count for the other: the answer has to come from measuring EACH trip.
    const trips = [
      {
        name: 'Southern run',
        toLat: 32,
        toLon: -109,
        miles: 2,
        fromLat: 32,
        fromLon: -110,
      },
      {
        name: 'Northern run',
        toLat: 36,
        toLon: -111,
        miles: 2,
        fromLat: 36,
        fromLon: -112,
      },
    ];
    bridge.az511TripsGet.mockResolvedValue(JSON.stringify(trips));
    bridge.az511TripsSet.mockResolvedValue(true);
    bridge.az511Cameras.mockResolvedValue([
      {
        id: 1,
        source: 'AZDOT',
        source_id: 'a',
        name: 'I-19 @Valencia',
        roadway: 'I-19',
        direction: 'Northbound',
        lat: 32,
        lon: -109.5,
        image_url: null,
        view_count: 0,
      },
      {
        id: 2,
        source: 'AZDOT',
        source_id: 'b',
        name: 'I-40 @Flagstaff',
        roadway: 'I-40',
        direction: 'Eastbound',
        lat: 36,
        lon: -111.5,
        image_url: null,
        view_count: 0,
      },
      {
        id: 3,
        source: 'AZDOT',
        source_id: 'c',
        name: 'I-40 @Winona',
        roadway: 'I-40',
        direction: 'Eastbound',
        lat: 36,
        lon: -111.2,
        image_url: null,
        view_count: 0,
      },
    ]);
    // The planner is given the SHORT names the person said, and resolving those
    // to the saved rows is the executor's job.
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'compare_trips', args: { names: 'southern run and northern run' } }],
    });
    router.url = '/radio';
    await svc['handleLlmIntent']('which route has fewer cameras');

    const spoken = bridge.speakText.mock.calls.at(-1)?.[0] as string;
    expect(spoken).toContain('Southern run is the quieter drive');
    expect(spoken).toContain('1 camera');
    expect(spoken).toContain('2 cameras');
    expect(spoken).toContain('difference of 1');
    // BOTH checks are written back: one trip's numbers must not go stale while
    // the other's are stored.
    const written = bridge.az511TripsSet.mock.calls.at(-1)?.[0] as string;
    expect(written).toContain('"lastCameras":1');
    expect(written).toContain('"lastCameras":2');
    // And the map opens on the drive the answer picked.
    expect(router.navigate).toHaveBeenCalledWith(['/world'], {
      queryParams: { az511: 1, trip: 'Southern run' },
    });
  });

  it('executes a control_playback plan through the playback event', async () => {
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'control_playback', args: { action: 'pause' } }],
    });
    await svc['handleLlmIntent']('pause');

    expect(events['voice-playback-command']?.detail).toEqual({ action: 'pause' });
  });

  it('asks a question and carries it into the next turn', async () => {
    // A missing detail is the assistant's turn, not a dropped command: it
    // speaks the question, executes nothing, and the NEXT utterance arrives
    // with the question in context — which is what makes a spoken search a
    // conversation instead of three unrelated requests.
    bridge.ollamaVoiceIntent.mockResolvedValueOnce({
      matched: true,
      reason: null,
      ask: 'Which city?',
      toolCalls: [],
    });
    await svc['handleLlmIntent']('find me a camry');

    expect(bridge.speakText).toHaveBeenCalledWith('Which city?', undefined);
    expect(events['voice-radio-command']).toBeUndefined();

    bridge.ollamaVoiceIntent.mockResolvedValueOnce({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'play_radio', args: { tag: 'jazz' } }],
    });
    await svc['handleLlmIntent']('phoenix');

    expect(bridge.ollamaVoiceIntent).toHaveBeenLastCalledWith('phoenix', '/radio', undefined, [
      { heard: 'find me a camry', said: 'asked: Which city?' },
    ]);
  });

  it('holds the car request while it asks, so the answer keeps the car', async () => {
    // A missing budget is a QUESTION, and the planner is told to carry the
    // details it already has beside it. Holding them spends no Auto.dev call;
    // without it the answer re-emits only the budget and searches every cheap
    // car in the country (bench 2026-11-12).
    bridge.ollamaVoiceIntent.mockResolvedValueOnce({
      matched: true,
      reason: null,
      ask: 'What is your budget?',
      toolCalls: [
        { tool: 'car_search', args: { make: 'Toyota', model: 'Camry', yearMin: 2019 } },
      ],
    });
    await svc['handleLlmIntent']('find me a camry');

    expect(bridge.carSearch).not.toHaveBeenCalled();
    expect(bridge.speakText).toHaveBeenCalledWith('What is your budget?', undefined);

    bridge.carSearch.mockResolvedValue({
      listings: [],
      total: null,
      query: '2019+ Toyota Camry under $20,000',
      callsToday: 1,
      dailyCap: 25,
      note: null,
    });
    // The planner answers with the budget alone — and in the wrapper shape the
    // bench's model actually emits.
    bridge.ollamaVoiceIntent.mockResolvedValueOnce({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'car_search', args: { priceMax: { $: '20000' } } }],
    });
    await svc['handleLlmIntent']('under twenty thousand dollars');

    expect(bridge.carSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        make: 'Toyota',
        model: 'Camry',
        yearMin: 2019,
        priceMax: 20_000,
      }),
    );
  });

  it('turns a car search that names nothing into the question it should have asked', async () => {
    // Measured on media-box 2026-11-12: "find me a car" came back as a
    // `car_search` with every field blank. Sending that spends one of the
    // day's Auto.dev lookups on "any car".
    bridge.ollamaVoiceIntent.mockResolvedValueOnce({
      matched: true,
      reason: null,
      toolCalls: [
        { tool: 'car_search', args: { make: '', model: '', priceMax: '0', yearMin: '0' } },
      ],
    });
    await svc['handleLlmIntent']('find me a car');

    expect(bridge.carSearch).not.toHaveBeenCalled();
    expect(bridge.speakText).toHaveBeenCalledWith(
      'What kind of car are you looking for, and what is your budget?',
      undefined,
    );
  });

  it('speaks an answer with the OS synthesiser on desktop', async () => {
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'answer', args: { text: 'Nothing is playing.' } }],
    });
    await svc['handleLlmIntent']('what is playing');

    // WebKitGTK has no speechSynthesis; the shell's TTS is the only voice
    // (no chosen voice here, so the OS default is passed through as undefined).
    expect(bridge.speakText).toHaveBeenCalledWith('Nothing is playing.', undefined);
  });

  // ---- Wake word -------------------------------------------------------

  const fakeSession = () => ({ context: { sampleRate: 16_000 } as AudioContext, busy: false });
  const utterance = (at: number) => ({
    chunks: [new Float32Array(16_000)],
    startedAt: at,
    endedAt: at + 1,
  });

  it('stays dormant until “Hey Dorey”, then acts on the command', async () => {
    svc.setWakeWord(true);
    bridge.sttTranscribeAudio.mockResolvedValue('jazz please');
    await svc['handleHandsFreeUtterance'](fakeSession(), utterance(0));

    // Not addressed to the assistant: nothing is planned or executed.
    expect(bridge.ollamaVoiceIntent).not.toHaveBeenCalled();
    expect(svc.isAwake()).toBe(false);

    bridge.sttTranscribeAudio.mockResolvedValue('Hey Dorey, jazz please');
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'control_playback', args: { action: 'resume' } }],
    });
    await svc['handleHandsFreeUtterance'](fakeSession(), utterance(2));

    expect(svc.isAwake()).toBe(true);
    // The overlay shows the command, not the wake phrase.
    expect(svc.lastHeard()).toBe('jazz please');
    expect(bridge.ollamaVoiceIntent).toHaveBeenCalledWith('jazz please', '/radio', undefined, []);
    // The plan is executed asynchronously (processCommand does not await it).
    await vi.waitFor(() =>
      expect(events['voice-playback-command']?.detail).toEqual({ action: 'resume' }),
    );
  });

  it('keeps acting on follow-up commands until the sleep phrase', async () => {
    svc.setWakeWord(true);
    bridge.sttTranscribeAudio.mockResolvedValue('Hey Dorey');
    await svc['handleHandsFreeUtterance'](fakeSession(), utterance(0));
    expect(svc.isAwake()).toBe(true);

    bridge.sttTranscribeAudio.mockResolvedValue('jazz please');
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'control_playback', args: { action: 'pause' } }],
    });
    await svc['handleHandsFreeUtterance'](fakeSession(), utterance(1));
    await vi.waitFor(() =>
      expect(events['voice-playback-command']?.detail).toEqual({ action: 'pause' }),
    );

    bridge.sttTranscribeAudio.mockResolvedValue('go to sleep');
    await svc['handleHandsFreeUtterance'](fakeSession(), utterance(2));
    expect(svc.isAwake()).toBe(false);
  });

  it('acts on every utterance when the wake word is off', async () => {
    svc.setWakeWord(false);
    bridge.sttTranscribeAudio.mockResolvedValue('jazz please');
    bridge.ollamaVoiceIntent.mockResolvedValue({
      matched: true,
      reason: null,
      toolCalls: [{ tool: 'control_playback', args: { action: 'pause' } }],
    });
    await svc['handleHandsFreeUtterance'](fakeSession(), utterance(0));

    expect(bridge.ollamaVoiceIntent).toHaveBeenCalledWith('jazz please', '/radio', undefined, []);
    svc.setWakeWord(true);
  });

  it('sends 16 kHz mono int16 PCM for a push-to-talk clip', () => {
    const frames = [new Float32Array(48_000).fill(0.5)];
    const pcm = svc['downsampleToPcm16'](frames, 48_000);
    const bytes = Uint8Array.from(atob(pcm), (c) => c.charCodeAt(0));
    expect(bytes.length).toBe(16_000 * 2);
    const samples = new Int16Array(bytes.buffer);
    expect(samples.length).toBe(16_000);
    // A constant signal survives resampling exactly (within rounding).
    expect(Math.abs(samples[0] - 16384)).toBeLessThanOrEqual(1);
    expect(Math.abs(samples[15_999] - 16384)).toBeLessThanOrEqual(1);
  });
});

/**
 * A kiosk reload (a deploy, a power cycle, a crash) used to leave the assistant
 * off until somebody walked over and pressed the mic. These pin the resume and,
 * just as hard, the two cases it must NOT fire in: a box nobody turned it on
 * for, and a tab opened from another device (whose mic is in a pocket).
 */
describe('VoiceControlService resuming listening on the box itself', () => {
  const w = window as unknown as Record<string, unknown>;
  let svc: VoiceControlService;

  beforeEach(() => {
    localStorage.clear();
    // A browser kiosk: the gateway shim's marker plus an origin on the box.
    w['__LAN_GATEWAY__'] = true;
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: () => undefined }],
          getAudioTracks: () => [{ label: 'Default' }],
        })),
      },
      configurable: true,
    });
    (window as unknown as { AudioContext: unknown }).AudioContext = class {
      destination = {};
      async resume(): Promise<void> {
        return;
      }
      createMediaStreamSource() {
        return { connect: () => undefined };
      }
      createScriptProcessor() {
        return { connect: () => undefined, onaudioprocess: null };
      }
      createGain() {
        return { gain: { value: 1 }, connect: () => undefined };
      }
    };
    TestBed.configureTestingModule({
      providers: [{ provide: Router, useValue: { navigate: vi.fn(), url: '/' } }],
    });
  });

  /**
   * Built AFTER the test arranges its prefs on purpose: the constructor itself
   * arms the assistant on the box's own page, so a service injected too early
   * would arm before the pref under test exists.
   */
  const makeService = () => (svc = TestBed.inject(VoiceControlService));

  afterEach(() => {
    svc?.stopListening();
    delete w['__LAN_GATEWAY__'];
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
    TestBed.resetTestingModule();
  });

  it('is only an option for a page on the box itself', () => {
    expect(isHostOwnPage('127.0.0.1', true)).toBe(true);
    expect(isHostOwnPage('localhost', true)).toBe(true);
    expect(isHostOwnPage('media-box', true)).toBe(false);
    expect(isHostOwnPage('127.0.0.1', false)).toBe(false);
  });

  /**
   * A phone that turned the assistant on is hands-free; a phone that never did
   * is not a reason for a microphone to open. The three prefs are the whole
   * rule, and they are answered without a browser so the phone case can be
   * tested without pretending to be one.
   */
  it('arms a phone that asked for it, and never one that did not', () => {
    // A tab on another device (`media-box` is not loopback) that chose ON.
    expect(shouldArmOnLoad(true, 'media-box', true)).toBe(true);
    // The same tab with no choice: silent — nobody asked for its microphone.
    expect(shouldArmOnLoad(null, 'media-box', true)).toBe(false);
    // The box's own page arms on the default, because the mic is in the room.
    expect(shouldArmOnLoad(null, '127.0.0.1', true)).toBe(true);
    // An explicit turn-off wins everywhere, the box included.
    expect(shouldArmOnLoad(false, '127.0.0.1', true)).toBe(false);
    expect(shouldArmOnLoad(false, 'media-box', true)).toBe(false);
  });

  it('resumes the listening the user left on', async () => {
    localStorage.setItem('thedorey.voice.enabled', '1');
    makeService();
    expect(svc.handsFreeAvailable()).toBe(true);
    svc.resumeListeningIfItWasOn();
    await vi.waitFor(() => expect(svc.isHandsFree()).toBe(true));
    expect(svc.listeningStatus()).toContain('Hey Dorey');
  });

  /**
   * The box's own page arms itself: the microphone is in the room the TV is
   * watching, and bench media-box's kiosk had NO voice pref at all — the assistant
   * had never been armed since that profile existed, because the only thing
   * that ever wrote the pref was a press on a wall-mounted TV.
   */
  it('arms itself on the box own page when nobody ever chose', async () => {
    expect(localStorage.getItem('thedorey.voice.enabled')).toBeNull();
    makeService();
    await vi.waitFor(() => expect(svc.isHandsFree()).toBe(true));
    expect(svc.listeningStatus()).toContain('Hey Dorey');
  });

  it('stays silent when the user turned it OFF on this box', async () => {
    localStorage.setItem('thedorey.voice.enabled', '0');
    makeService();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(svc.isHandsFree()).toBe(false);
    expect(localStorage.getItem('thedorey.voice.enabled')).toBe('0');
  });

  /**
   * A mic that could not open is not a decision to stop listening: the pref
   * stays "on" so the next reload tries again, and only a real turn-off writes
   * '0'. Writing '0' on a boot race would leave the box deaf for ever.
   */
  it('does not record a mic that failed to open as turned off', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: () => Promise.reject(new Error('NotAllowedError')) },
      configurable: true,
    });
    makeService();
    await vi.waitFor(() => expect(svc.listeningStatus()).toContain('Mic unavailable'));
    expect(svc.isHandsFree()).toBe(false);
    expect(localStorage.getItem('thedorey.voice.enabled')).not.toBe('0');
  });

  it('remembers the choice it was given', () => {
    makeService();
    svc.startListening();
    expect(localStorage.getItem('thedorey.voice.enabled')).toBe('1');
    svc.stopListening();
    expect(localStorage.getItem('thedorey.voice.enabled')).toBe('0');
  });
});
