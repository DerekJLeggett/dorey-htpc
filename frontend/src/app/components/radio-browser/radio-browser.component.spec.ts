import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { provideRouter } from '@angular/router';

import { RadioBrowserComponent } from './radio-browser.component';
import { RadioService } from '../../services/radio.service';
import { NativeMediaService } from '../../services/native-media.service';
import { RadioPlayerService } from '../../services/radio-player.service';
import { RadioStation } from '../../models/radio-station.model';

/**
 * Internet radio pagination: client-side paging over the filtered list plus
 * transparent server-side "load more" chunks for the default top-stations
 * browse. The component mounts with a fake RadioService (no network).
 */
describe('RadioBrowserComponent pagination', () => {
  function station(i: number): RadioStation {
    return {
      id: i,
      stationUuid: `uuid-${i}`,
      name: `Station ${i}`,
      url: `http://stream/${i}`,
      homepage: '',
      codec: 'MP3',
      tags: '',
    } as RadioStation;
  }

  function response(n: number, start = 0) {
    return {
      count: n,
      stations: Array.from({ length: n }, (_, i) => station(start + i)),
    };
  }

  let getTop: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    getTop = vi.fn().mockReturnValue(of(response(300)));
    const radio = {
      getTopStations: getTop,
      getAllTags: vi.fn().mockReturnValue(of({ tags: [] })),
      getStationsByTag: vi.fn().mockReturnValue(of(response(0))),
      getStationsByLanguage: vi.fn().mockReturnValue(of(response(0))),
      searchStationsByUuid: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
    };
    await TestBed.configureTestingModule({
      // RouterLink is in the component's imports; provide a bare router.
      providers: [{ provide: RadioService, useValue: radio }, provideRouter([])],
    }).compileComponents();
  });

  function create(): {
    fixture: ReturnType<typeof TestBed.createComponent<RadioBrowserComponent>>;
    comp: RadioBrowserComponent;
  } {
    const fixture = TestBed.createComponent(RadioBrowserComponent);
    fixture.detectChanges(); // ngOnInit → initial 300-station load
    return { fixture, comp: fixture.componentInstance };
  }

  it('loads 300 stations and pages 50 at a time', () => {
    const { comp } = create();
    expect(getTop).toHaveBeenCalledWith(300, 0);
    expect(comp.stations().length).toBe(300);
    expect(comp.pageCount()).toBe(6);
    expect(comp.pagedStations().length).toBe(comp.PAGE_SIZE);
    expect(comp.pagedStations()[0].stationUuid).toBe('uuid-0');

    comp.nextPage();
    expect(comp.page()).toBe(1);
    expect(comp.pagedStations()[0].stationUuid).toBe('uuid-50');

    comp.previousPage();
    expect(comp.page()).toBe(0);
    comp.previousPage(); // clamps at 0
    expect(comp.page()).toBe(0);
  }, 15_000); // first test pays the suite's one-time TestBed compile — the
  // 5 s default overflowed (~5.5 s) on the bench box while the EPG refresh
  // hogs CPU. Time budget only; the assertions are unchanged.

  it('fetches the next server chunk when paging past the loaded window', () => {
    const { comp } = create();
    for (let i = 0; i < 5; i++) {
      comp.nextPage(); // within loaded data — no fetch
    }
    expect(comp.page()).toBe(5);
    expect(getTop).toHaveBeenCalledTimes(1);

    getTop.mockReturnValue(of(response(300, 300)));
    comp.nextPage(); // end of loaded data → server chunk

    expect(getTop).toHaveBeenCalledWith(300, 300);
    expect(comp.stations().length).toBe(600);
    expect(comp.page()).toBe(6);
    expect(comp.pagedStations()[0].stationUuid).toBe('uuid-300');
  });

  it('marks the server exhausted on a short chunk and stops fetching', () => {
    const { comp } = create();
    for (let i = 0; i < 5; i++) {
      comp.nextPage();
    }
    getTop.mockReturnValue(of(response(10, 300)));
    comp.nextPage();

    expect(comp.stations().length).toBe(310);
    expect(comp.canLoadMoreServer()).toBe(false);
    comp.nextPage(); // last page, exhausted → no-op
    expect(getTop).toHaveBeenCalledTimes(2);
  });

  it('resets the page when a filter changes', async () => {
    const { fixture, comp } = create();
    comp.nextPage();
    comp.nextPage();
    expect(comp.page()).toBe(2);

    comp.searchQuery.set('jazz');
    await fixture.whenStable(); // flush the filter-reset effect
    expect(comp.page()).toBe(0);
  });

  it('tag views never load deeper server pages', async () => {
    const { fixture, comp } = create();
    comp.selectedTag.set('jazz');
    await fixture.whenStable(); // effect reset
    comp.allStations.set(Array.from({ length: 50 }, (_, i) => station(i)));

    expect(comp.canLoadMoreServer()).toBe(false);
    comp.nextPage(); // single page, no more server data → no-op
    expect(getTop).toHaveBeenCalledTimes(1);
    expect(comp.page()).toBe(0);
  });

  it('lineup mode lists the starred stations in star order', async () => {
    const { comp } = create();
    comp.favorites.set(new Set(['uuid-5', 'uuid-1']));
    await comp.setChannelMode('lineup');

    expect(comp.channelMode()).toBe('lineup');
    expect(comp.internetFavorites().map((s) => s.stationUuid)).toEqual(['uuid-5', 'uuid-1']);
    // Both resolve from the loaded catalog — no per-uuid API calls needed.
    expect(getTop).toHaveBeenCalledTimes(1);

    // Back to browse: paging resets and the full list returns.
    await comp.setChannelMode('stations');
    expect(comp.stations().length).toBe(300);
  });

  it('opens in My Lineup on every visit, ignoring a stored browse tab', async () => {
    // Subscribed-first is the landing view; browsing is per-session only.
    localStorage.setItem('radio_channel_mode', 'stations');
    const first = create();
    expect(first.comp.channelMode()).toBe('lineup');
    await first.comp.setChannelMode('ota');
    expect(localStorage.getItem('radio_channel_mode')).toBe('stations');
    first.fixture.destroy();

    const second = create();
    expect(second.comp.channelMode()).toBe('lineup');
    second.fixture.destroy();
    localStorage.removeItem('radio_channel_mode');
  });
});

/**
 * Timeshift handover, the "station plays for a couple of seconds then stops"
 * regression (bench 2026-10-16, installed Windows app): the template gated the
 * internet <audio> element on nowPlayingUrl(), which returns null the moment
 * the radio-ts buffer joins — so the element the listener was hearing was
 * DESTROYED mid-listen. Webviews pause media removed from the document
 * (WebView2 probe: paused=true the instant el.remove() ran), the TS reader
 * meant to take over had no element left to attach to, and the direct-stream
 * watchdog is disabled in timeshift mode — the station never came back.
 *
 * The element must survive the handover: the direct-stream node is retired
 * and REPLACED by a fresh, src-less MSE node (hls.js binds one MediaSource
 * per attachMedia — re-attaching onto the element the direct stream was
 * using is the reattach race that wedges WebKitGTK), and at no point is the
 * component left without an element to attach to / to hear.
 */
describe('RadioBrowserComponent timeshift handover', () => {
  const station = {
    id: 7,
    stationUuid: 'uuid-7',
    name: 'MANGORADIO',
    url: 'https://mango.example/live',
    homepage: '',
    codec: 'MP3',
    tags: '',
  } as RadioStation;

  let media: Record<string, unknown>;
  /** Pending `sessionAlive` probes — the harness decides when the capture is
   *  declared gone (which is what triggers the direct-stream fallback). */
  let pendingAlive: Array<(alive: boolean) => void>;

  beforeEach(async () => {
    const radio = {
      getTopStations: vi.fn().mockReturnValue(of({ count: 1, stations: [station] })),
      getAllTags: vi.fn().mockReturnValue(of({ tags: [] })),
      getStationsByTag: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
      getStationsByLanguage: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
      searchStationsByUuid: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
    };
    pendingAlive = [];
    media = {
      available: true,
      radioInternetTsStart: vi.fn().mockResolvedValue('sess-ts-1'),
      radioOtaLivePlaylistUrl: vi
        .fn()
        .mockResolvedValue('asset://localhost/%2Ftmp%2Fradio-ts-sess-ts-1%2Flive.m3u8'),
      // Held open: jsdom's missing MediaSource makes every attach fatal, and
      // an immediate "alive" answer would burn the whole bounded recovery
      // (invisible to a polling assertion). The test releases it explicitly.
      sessionAlive: vi.fn(
        () => new Promise<boolean>((resolve) => pendingAlive.push(resolve)),
      ),
      stop: vi.fn().mockResolvedValue(undefined),
      // Whisper rides the listen (OTA parity): the stream-caption capture
      // starts with the playback, and ST is the off switch.
      radioInternetStStart: vi.fn().mockResolvedValue('sess-stt-1'),
      // The listen's sessions are LEASED: the player beats for them so a closed
      // tab frees the capture (live-session-lease.service.ts).
      keepAlive: vi.fn().mockResolvedValue(true),
      radioCaptionUrl: vi.fn().mockResolvedValue(null),
      // With the bridge "available" the boot path reaches the native store:
      // favorites (restoreFavorites) and profiles (ProfileService's ctor
      // reload). Unanswered methods reject unhandled and vitest fails the run.
      favoritesList: vi.fn().mockResolvedValue([]),
      favoritesReplace: vi.fn().mockResolvedValue(undefined),
      radioSubscriptionsList: vi.fn().mockResolvedValue([]),
      radioSubscriptionSave: vi.fn().mockResolvedValue(true),
      radioSubscriptionRemove: vi.fn().mockResolvedValue(true),
      profilesList: vi.fn().mockResolvedValue([]),
      onRadioMeta: vi.fn().mockResolvedValue(() => undefined),
      lastSessionFinished: () => null,
    };
    await TestBed.configureTestingModule({
      providers: [
        { provide: RadioService, useValue: radio },
        { provide: NativeMediaService, useValue: media },
        provideRouter([]),
      ],
    }).compileComponents();
  });

  it('hands the buffer a fresh element, then falls back to the direct stream', async () => {
    const fixture = TestBed.createComponent(RadioBrowserComponent);
    const comp = fixture.componentInstance;
    const player = TestBed.inject(RadioPlayerService);
    // The browse view: no embedded tuner card in this harness.
    comp.channelMode.set('stations');
    fixture.detectChanges(); // the playback element is in the template from the start

    const templateEl = comp.audioPlayerRef()?.nativeElement ?? null;
    expect(templateEl).toBeTruthy();
    expect(templateEl!.isConnected).toBe(true);

    comp.playStation(station);
    fixture.detectChanges();

    // Direct streaming: the element carries the station URL itself.
    expect(comp.nowPlayingUrl()).toBe('https://mango.example/live');
    const directEl = player.internetAudioElement() ?? null;
    expect(directEl).toBeTruthy();
    expect(directEl!.getAttribute('src')).toBe('https://mango.example/live');
    const directPause = vi.spyOn(directEl!, 'pause');
    const directLoad = vi.spyOn(directEl!, 'load');

    // The radio-ts capture's playlist lands (the component polls every 500 ms)
    // and hls.js takes over — on a FRESH, src-less node, never the element the
    // direct stream was using (one MediaSource per attachMedia).
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(comp.nowPlayingUrl()).toBeNull();
      expect(player.internetAudioElement()).not.toBe(directEl);
    }, { timeout: 8_000 });
    const mseEl = player.internetAudioElement()!;
    expect(mseEl.isConnected).toBe(true); // still in the document
    expect(mseEl.getAttribute('src')).toBeNull();
    // The outgoing element is RELEASED (paused + unloaded) before its clone
    // takes over. Replacing a still-playing node in the same instant the clone
    // is handed a MediaSource wedges WebKitGTK's MSE buffering: the first ~8 s
    // append, then appends stall, the element starves at the end of that
    // buffer and the station is silent while the player looks healthy
    // (bench 2026-10-30, WebKitGTK 4.1 — the reported "stops after a couple of
    // seconds"). Teardown first, and the identical handover runs clean.
    expect(directPause).toHaveBeenCalled();
    expect(directLoad).toHaveBeenCalled();

    // The capture dies (sessionAlive answers false): the recovery gives up and
    // the DIRECT stream must come back on a fresh element, instead of the
    // listener being left with nothing — that silence was the reported bug.
    expect(pendingAlive.length).toBeGreaterThan(0); // the fatal attach asked
    pendingAlive.forEach((resolve) => resolve(false));
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(comp.nowPlayingUrl()).toBe('https://mango.example/live');
      expect(player.internetAudioElement()).not.toBe(mseEl);
    }, { timeout: 8_000 });
    const back = player.internetAudioElement()!;
    expect(back.isConnected).toBe(true);
    expect(back.getAttribute('src')).toBe('https://mango.example/live');
    expect(media['radioInternetTsStart']).toHaveBeenCalledWith(
      'https://mango.example/live',
      'MANGORADIO',
    );
    fixture.destroy();
  }, 30_000); // real 500 ms playlist poll + real hls.js construction/recovery

  it('starts the whisper capture with the listen, and ST is the off switch', async () => {
    const fixture = TestBed.createComponent(RadioBrowserComponent);
    const comp = fixture.componentInstance;
    const player = TestBed.inject(RadioPlayerService);
    comp.channelMode.set('stations');
    fixture.detectChanges();

    comp.playStation(station);

    // No ST press: the capture is requested for the playing station, exactly
    // like the OTA tuner's session daemon (the reported gap — whisper only
    // launched for OTA radio).
    await vi.waitFor(() => {
      expect(media['radioInternetStStart']).toHaveBeenCalledWith(
        'https://mango.example/live',
        'MANGORADIO',
      );
      expect(player.sttActive()).toBe(true);
    });

    // ST turns captions off (the listen keeps playing)...
    await comp.toggleStreamStt();
    expect(media['stop']).toHaveBeenCalledWith('sess-stt-1');
    expect(player.sttActive()).toBe(false);

    // ...and back on, without touching the audio element.
    await comp.toggleStreamStt();
    expect(media['radioInternetStStart']).toHaveBeenCalledTimes(2);
    expect(player.sttActive()).toBe(true);

    fixture.destroy();
  });
});

/**
 * Browse & Subscribe: the directory is the browsing source, but a subscription
 * is stored LOCALLY as the whole station record. My Lineup then renders -
 * and plays - without any directory request, including after a restart.
 */
describe('RadioBrowserComponent local subscriptions', () => {
  const station: RadioStation = {
    id: 0,
    stationUuid: 'uuid-sub',
    name: 'KEXP',
    url: 'https://kexp.example/live',
    homepage: 'https://kexp.example',
    country: 'United States',
    countryCode: 'US',
    tags: 'alternative,indie',
    codec: 'MP3',
    bitrate: 128,
    votes: 42,
  };

  let stored: RadioStation[];
  let media: Record<string, ReturnType<typeof vi.fn> | unknown>;
  let searchByUuid: ReturnType<typeof vi.fn>;

  async function create() {
    const fixture = TestBed.createComponent(RadioBrowserComponent);
    // These cases exercise browse/lineup plumbing, not the tuner card; pin
    // the browse view so the embedded OTA component stays out of the DOM.
    fixture.componentInstance.channelMode.set('stations');
    fixture.detectChanges();
    // ngOnInit restores favorites/subscriptions asynchronously.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { fixture, comp: fixture.componentInstance };
  }

  beforeEach(async () => {
    localStorage.clear();
    stored = [];
    searchByUuid = vi.fn().mockReturnValue(of({ count: 0, stations: [] }));
    const radio = {
      getTopStations: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
      getAllTags: vi.fn().mockReturnValue(of({ tags: [] })),
      getStationsByTag: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
      getStationsByLanguage: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
      searchStations: vi.fn().mockReturnValue(of({ count: 0, stations: [] })),
      searchStationsByUuid: searchByUuid,
    };
    media = {
      available: true,
      favoritesList: vi.fn().mockResolvedValue([]),
      favoritesReplace: vi.fn().mockResolvedValue(undefined),
      keepAlive: vi.fn().mockResolvedValue(true),
      radioSubscriptionsList: vi.fn(async () => [...stored]),
      radioSubscriptionSave: vi.fn(async (st: RadioStation) => {
        stored = [...stored.filter((row) => row.stationUuid !== st.stationUuid), st];
        return true;
      }),
      radioSubscriptionRemove: vi.fn(async (uuid: string) => {
        stored = stored.filter((row) => row.stationUuid !== uuid);
        return true;
      }),
      profilesList: vi.fn().mockResolvedValue([]),
    };
    await TestBed.configureTestingModule({
      providers: [
        { provide: RadioService, useValue: radio },
        { provide: NativeMediaService, useValue: media },
        provideRouter([]),
      ],
    }).compileComponents();
  });

  it('stores the full record on subscribe and the lineup reads it offline', async () => {
    const first = await create();
    first.comp.toggleFavorite(station);
    await vi.waitFor(() => expect(media['radioSubscriptionSave']).toHaveBeenCalled());

    expect(media['radioSubscriptionSave']).toHaveBeenCalledWith(
      expect.objectContaining({ stationUuid: 'uuid-sub', url: 'https://kexp.example/live' }),
      expect.anything(),
    );
    expect(localStorage.getItem('radio_subscriptions')).toContain('uuid-sub');
    first.fixture.destroy();

    // Restart: the directory returns nothing, yet the lineup still resolves
    // the subscription from the local store and makes no per-uuid call.
    searchByUuid.mockClear();
    const second = await create();
    await second.comp.setChannelMode('lineup');
    expect(second.comp.internetFavorites().map((s) => s.stationUuid)).toEqual(['uuid-sub']);
    expect(second.comp.internetFavorites()[0].url).toBe('https://kexp.example/live');
    expect(searchByUuid).not.toHaveBeenCalled();
    second.fixture.destroy();
  });

  it('treats a stored subscription record as membership when the favorite index is missing', async () => {
    // Simulate a profile whose favorites rows were lost but whose subscription
    // records survived: the record itself must keep the station in the lineup.
    stored = [station];
    const { comp } = await create();

    expect([...comp.favorites()]).toContain('uuid-sub');
    await comp.setChannelMode('lineup');
    expect(comp.internetFavorites().map((s) => s.stationUuid)).toEqual(['uuid-sub']);
    expect(searchByUuid).not.toHaveBeenCalled();
  });

  it('unsubscribe removes the local record and the lineup row', async () => {
    const { fixture, comp } = await create();
    comp.toggleFavorite(station);
    await vi.waitFor(() => expect(media['radioSubscriptionSave']).toHaveBeenCalled());
    await comp.setChannelMode('lineup');
    expect(comp.internetFavorites().length).toBe(1);

    comp.toggleFavorite(station);
    await vi.waitFor(() => expect(media['radioSubscriptionRemove']).toHaveBeenCalledWith('uuid-sub', expect.anything()));
    expect(localStorage.getItem('radio_subscriptions')).not.toContain('uuid-sub');
    // The lineup view repaints immediately — no manual tab switch needed.
    await vi.waitFor(() => expect(comp.internetFavorites()).toEqual([]));
    await comp.setChannelMode('lineup');
    expect(comp.internetFavorites()).toEqual([]);
    fixture.destroy();
  });
});
