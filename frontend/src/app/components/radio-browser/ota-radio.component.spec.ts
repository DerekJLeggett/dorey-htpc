import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { OtaRadioComponent } from './ota-radio.component';
import { of } from 'rxjs';

import { NativeMediaService } from '../../services/native-media.service';
import { RadioPlayerService } from '../../services/radio-player.service';
import { RadioService } from '../../services/radio.service';
import { WikimediaService } from '../../services/wikimedia.service';

/**
 * The OTA radio section is desktop-gated and drives the dongle through the
 * Tauri bridge — these tests mount the component with a fake
 * NativeMediaService (no hardware, no shell). jsdom has no MediaSource, so
 * hls.js takes the native-audio-src branch and nothing streams: the
 * assertions target the tuning state machine and the now-playing dial.
 */
describe('OtaRadioComponent dial', () => {
  const STATIONS = [
    {
      frequencyKhz: 101100,
      name: 'KUPD 101.1',
      rdsPs: 'KUPDFM',
      signalScore: 82,
      // HD carrier: the station row is HD1, the subchannel rows follow it.
      hd: true,
      band: 'fm',
      createdAtMs: 1,
      lastSeenAtMs: 1,
    },
    {
      frequencyKhz: 89500,
      name: null,
      rdsPs: null,
      signalScore: 44,
      hd: false,
      band: 'fm',
      createdAtMs: 2,
      lastSeenAtMs: 2,
    },
  ];

  /** What the scan's single nrsc5 probe reported for the 101.1 mux. */
  const HD_SUBCHANNELS = [
    { frequencyKhz: 101100, program: 1, format: 'Rock' },
    { frequencyKhz: 101100, program: 2, format: null },
  ];

  let liveStopped = 0;
  let keepAliveMock: ReturnType<typeof vi.fn>;
  let favoriteSetMock: ReturnType<typeof vi.fn>;
  let favoriteRows: Array<{ kind: string; station_id: string; name: string | null; added_at_ms: number }> = [];

  function fakeMedia(): Record<string, unknown> {
    // The tuner session is LEASED: the shell frees a live view whose client
    // stopped checking in (a closed tab holds the dongle otherwise).
    keepAliveMock = vi.fn().mockResolvedValue(true);
    favoriteSetMock = vi.fn().mockResolvedValue(true);
    return {
      available: true,
      listRadioOtaStations: vi.fn().mockResolvedValue(STATIONS),
      radioOtaHdSubchannels: vi.fn().mockResolvedValue(HD_SUBCHANNELS),
      // Manual station logos: none by default in this harness.
      radioOtaLogosAll: vi.fn().mockResolvedValue(null),
      radioOtaStationLogoSet: vi.fn().mockResolvedValue(null),
      // No native finish events in this harness (bar-held recordings).
      favoritesList: vi.fn().mockImplementation(async (kind: string) =>
        kind === 'radio_ota' ? favoriteRows : null),
      favoriteSet: favoriteSetMock,
      startRadioOtaLive: vi.fn().mockResolvedValue('sess-1'),
      startRadioOtaHdLive: vi.fn().mockResolvedValue('sess-hd-1'),
      startRadioOtaHdRecording: vi.fn().mockResolvedValue('rec-hd-1'),
      onRadioMeta: vi.fn().mockResolvedValue(() => {}),
      radioOtaLivePlaylistUrl: vi.fn().mockResolvedValue('http://localhost/fake/live.m3u8'),
      // Whisper ST captions: no track in this harness — the strip stays hidden.
      radioCaptionUrl: vi.fn().mockResolvedValue(null),
      keepAlive: keepAliveMock,
      lastSessionFinished: () => null,
      sessionAlive: vi.fn().mockResolvedValue(true),
      stop: vi.fn().mockImplementation(() => {
        liveStopped += 1;
        return Promise.resolve(true);
      }),
      // OTA tuner hardware: the stub shell "has" the rtl-sdr tools.
      tunerHardware: vi.fn().mockResolvedValue(true),
      radioOtaDongleState: vi.fn().mockResolvedValue('present'),
      runRadioOtaScan: vi.fn().mockResolvedValue({ started: false, busy: false }),
      cancelRadioOtaScan: vi.fn().mockResolvedValue(undefined),
      radioOtaScanStatus: vi.fn().mockResolvedValue(null),
      renameRadioOtaStation: vi.fn().mockResolvedValue(true),
      deleteRadioOtaStation: vi.fn().mockResolvedValue(true),
      // Profile surface: no store in this test → implicit Default profile.
      profilesList: vi.fn().mockResolvedValue(null),
      profileCreate: vi.fn().mockResolvedValue(null),
      profileUpdate: vi.fn().mockResolvedValue(false),
      profileDelete: vi.fn().mockResolvedValue(false),
      startRadioOtaRecording: vi.fn().mockResolvedValue(null),
      lastInvokeError: vi.fn().mockReturnValue(null),
    };
  }

  beforeEach(() => {
    // jsdom lacks media-element methods; silence the not-implemented noise.
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    liveStopped = 0;
    // Favorites are per-test state: a lineup test must not leak its starred
    // rows into the next test's star assertions.
    favoriteRows = [];
    const w = window as unknown as Record<string, unknown>;
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
    TestBed.configureTestingModule({
      providers: [
        { provide: NativeMediaService, useValue: fakeMedia() },
        provideRouter([]), // the sub text links to About → Tuner Admin
      ],
    });
  });

  /** Let the constructor's refreshStations() (stations + HD subchannels
   *  in one Promise.all) settle before asserting on the rendered rows. */
  async function flushLoad() {
    await new Promise((r) => setTimeout(r, 0));
  }

  async function makeComponent() {
    const fixture = TestBed.createComponent(OtaRadioComponent);
    // The admin surface (scan + full list) — the Radio page's lineup card
    // defaults to hidden, which these dial tests must see through.
    fixture.componentRef.setInput('admin', true);
    fixture.detectChanges();
    // Constructor kicks off refreshStations() — let the microtasks land.
    await flushLoad();
    fixture.detectChanges();
    return fixture;
  }

  function tuneButton(fixture: ReturnType<typeof makeComponent> extends Promise<infer F> ? F : never) {
    const el = fixture.nativeElement as HTMLElement;
    return Array.from(el.querySelectorAll('button')).find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('Listen to KUPD'),
    );
  }

  it('claims the shared player bar (name + MHz subtitle) while a live session runs', async () => {
    const fixture = await makeComponent();
    const btn = tuneButton(fixture);
    expect(btn).toBeTruthy();
    btn!.click();
    // toggleLive: invoke resolves → playlist poll (500 ms) → attach → live state.
    await new Promise((r) => setTimeout(r, 700));
    fixture.detectChanges();

    // The dial moved into the Radio page's SHARED now-playing bar — the
    // component surfaces through RadioPlayerService instead of template DOM.
    const np = TestBed.inject(RadioPlayerService).nowPlaying();
    expect(np?.source).toBe('ota');
    expect(np?.name).toBe('KUPD 101.1');
    // HD carrier: the station row IS HD1, and the bar says so.
    expect(np?.subtitle).toContain('FM 101.1 MHz');
    expect(np?.subtitle).toContain('HD1');
    expect(typeof np?.controls.stop).toBe('function');

    // The session is leased from the moment it exists: that heartbeat is what
    // lets the shell free the dongle if this page never says goodbye.
    expect(keepAliveMock).toHaveBeenCalledWith('sess-hd-1');

    fixture.componentRef.destroy();
    expect(liveStopped).toBe(1);
    // Destroying the tuner releases the shared bar.
    expect(TestBed.inject(RadioPlayerService).nowPlaying()).toBeNull();
  });

  /**
   * Local stations usually have no Radio-Browser entry with artwork, and
   * the row used to stay logo-less forever. The licence-checked Wikimedia
   * resolver is the fallback — this pins that it is actually consulted and
   * its URL reaches the row tile.
   */
  it('falls back to the licence-checked Wikimedia logo when the directory has none', async () => {
    const resolveStationLogo = vi.fn().mockResolvedValue({
      url: 'https://thumb.wikimedia.org/wikipedia/commons/kupd.png',
      license: 'CC BY-SA 4.0',
      credit: 'KJZZ',
    });
    TestBed.overrideProvider(RadioService, {
      useValue: { searchStations: vi.fn(() => of({ count: 0, stations: [] })) },
    });
    TestBed.overrideProvider(WikimediaService, {
      useValue: { resolveStationLogo, lookupStation: vi.fn() },
    });

    const fixture = await makeComponent();
    await new Promise((r) => setTimeout(r, 0));

    const row = fixture.componentInstance.rows().find((r) => r.station.frequencyKhz === 101100);
    expect(row).toBeTruthy();
    expect(resolveStationLogo).toHaveBeenCalled();
    expect(fixture.componentInstance.rowLogoUrl(row!)).toBe(
      'https://thumb.wikimedia.org/wikipedia/commons/kupd.png',
    );
    // A CC BY-SA file needs its credit somewhere visible: the tile tooltip.
    expect(fixture.componentInstance.rowLogoTip(row!)).toBe('CC BY-SA 4.0 · KJZZ');
  });

  it('refuses to tune without a dongle and says why instead of doing nothing', async () => {
    // Windows box with no enumerated NESDR (unplugged / Code 43): before the
    // gate, Play spawned the probe chain and failed with NO visible error.
    const media = TestBed.inject(NativeMediaService) as unknown as {
      radioOtaDongleState: { mockResolvedValue: (v: string) => void };
      startRadioOtaLive: ReturnType<typeof vi.fn>;
    };
    media.radioOtaDongleState.mockResolvedValue('absent');
    const fixture = await makeComponent();

    tuneButton(fixture)!.click();
    await new Promise((r) => setTimeout(r, 50));
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('No RTL-SDR dongle found');
    expect(media.startRadioOtaLive).not.toHaveBeenCalled();
    expect(TestBed.inject(RadioPlayerService).nowPlaying()).toBeNull();
    fixture.componentRef.destroy();
  });

  it('releases the shared player bar when the station is toggled off', async () => {
    const fixture = await makeComponent();
    const btn = tuneButton(fixture);
    btn!.click();
    await new Promise((r) => setTimeout(r, 700));
    fixture.detectChanges();
    expect(TestBed.inject(RadioPlayerService).nowPlaying()?.source).toBe('ota');

    btn!.click(); // same station → toggle off
    fixture.detectChanges();
    expect(TestBed.inject(RadioPlayerService).nowPlaying()).toBeNull();

    fixture.componentRef.destroy();
  });

  it('starring a station persists to the native store and reflects immediately', async () => {
    // Pin the active profile: the component sends it with every favorite_set.
    localStorage.removeItem('active_profile_id');
    const fixture = await makeComponent();
    const el = fixture.nativeElement as HTMLElement;
    const star = Array.from(el.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label')?.includes('Add KUPD 101.1 to My Lineup'),
    );
    expect(star).toBeTruthy();
    expect(el.querySelector('.ota-radio__icon-btn.starred')).toBeNull();

    star!.click();
    await Promise.resolve();
    fixture.detectChanges();

    expect(favoriteSetMock).toHaveBeenCalledWith('radio_ota', '101100', 'KUPD 101.1', true, 1);
    expect(el.querySelector('.ota-radio__icon-btn.starred')).toBeTruthy();

    // Toggling again clears the star.
    const unstar = Array.from(el.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label')?.includes('Remove KUPD 101.1 from My Lineup'),
    );
    unstar!.click();
    await Promise.resolve();
    fixture.detectChanges();
    expect(favoriteSetMock).toHaveBeenLastCalledWith('radio_ota', '101100', 'KUPD 101.1', false, 1);
    fixture.componentRef.destroy();
  });

  it('lineup card lists favorites only and hides the scan controls', async () => {
    favoriteRows = [{ kind: 'radio_ota', station_id: '101100', name: 'KUPD 101.1', added_at_ms: 1 }];
    const fixture = TestBed.createComponent(OtaRadioComponent);
    fixture.componentRef.setInput('lineupMode', true);
    fixture.detectChanges();
    await flushLoad();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    expect(el.querySelector('.ota-radio__title')?.textContent).toContain('Over-the-air favorites');
    expect(el.textContent).toContain('KUPD 101.1');
    // 89.5 has no favorite row — it must not appear in the lineup card.
    expect(el.textContent).not.toContain('89.5');
    // Scan controls belong to the admin surface only.
    expect(el.textContent).not.toContain('Scan FM band');
    fixture.componentRef.destroy();
  });

  it('lists HD subchannels as their own stations and tunes that program', async () => {
    const fixture = await makeComponent();
    const el = fixture.nativeElement as HTMLElement;
    // The mux's program type names the row; a subchannel with no SIS format
    // still lists (no empty parentheses).
    expect(el.textContent).toContain('KUPD 101.1 HD2 (Rock)');
    expect(el.textContent).toContain('KUPD 101.1 HD3');

    const sub = Array.from(el.querySelectorAll('button')).find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('Listen to KUPD 101.1 HD2'),
    );
    expect(sub).toBeTruthy();
    sub!.click();
    await new Promise((r) => setTimeout(r, 700));
    fixture.detectChanges();

    const media = TestBed.inject(NativeMediaService) as unknown as {
      startRadioOtaHdLive: ReturnType<typeof vi.fn>;
    };
    expect(media.startRadioOtaHdLive).toHaveBeenCalledWith(
      expect.objectContaining({
        frequencyKhz: 101100,
        program: 1,
        name: 'KUPD 101.1 HD2 (Rock)',
      }),
    );
    // The parent station row must not read as active while HD2 plays — the
    // subchannel row owns the session.
    const activeRow = el.querySelector('.ota-radio__station.playing .ota-radio__name');
    expect(activeRow?.textContent).toContain('HD2');
    fixture.componentRef.destroy();
  });

  it('stars an HD subchannel under its own row key, not the carrier\'s', async () => {
    const fixture = await makeComponent();
    const el = fixture.nativeElement as HTMLElement;
    const subRow = el.querySelector('.ota-radio__station--sub');
    expect(subRow).toBeTruthy();
    const subStar = Array.from(subRow!.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === 'Add KUPD 101.1 HD2 (Rock) to My Lineup',
    );
    expect(subStar).toBeTruthy();

    subStar!.click();
    await Promise.resolve();
    fixture.detectChanges();

    // "101100#1" (frequency#program) — a bare frequency would star the
    // carrier (HD1) instead of the subchannel the user clicked.
    expect(favoriteSetMock).toHaveBeenCalledWith(
      'radio_ota',
      '101100#1',
      'KUPD 101.1 HD2 (Rock)',
      true,
      1,
    );
    fixture.componentRef.destroy();
  });

  it('records the HD subchannel\'s own program', async () => {
    const fixture = await makeComponent();
    const el = fixture.nativeElement as HTMLElement;
    const subRow = el.querySelector('.ota-radio__station--sub')!;
    const record = Array.from(subRow.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').trim() === 'Record',
    );
    expect(record).toBeTruthy();

    const media = TestBed.inject(NativeMediaService) as unknown as {
      startRadioOtaHdRecording: ReturnType<typeof vi.fn>;
    };
    record!.click();
    // Record now checks the dongle first (a missing/busy device must explain
    // itself), so the spawn lands a microtask later.
    await vi.waitFor(() => expect(media.startRadioOtaHdRecording).toHaveBeenCalled());
    fixture.detectChanges();

    // HD capture (44.1 kHz stereo), pinned to program 1 = HD2.
    expect(media.startRadioOtaHdRecording).toHaveBeenCalledWith(
      expect.objectContaining({
        frequencyKhz: 101100,
        program: 1,
        name: 'KUPD 101.1 HD2 (Rock)',
      }),
    );
    fixture.componentRef.destroy();
  });

  it('plays HD1 from the station row without lighting up a subchannel row', async () => {
    const fixture = await makeComponent();
    const el = fixture.nativeElement as HTMLElement;
    const btn = tuneButton(fixture);
    btn!.click();
    await new Promise((r) => setTimeout(r, 700));
    fixture.detectChanges();

    const media = TestBed.inject(NativeMediaService) as unknown as {
      startRadioOtaHdLive: ReturnType<typeof vi.fn>;
    };
    expect(media.startRadioOtaHdLive).toHaveBeenCalledWith(
      expect.objectContaining({ frequencyKhz: 101100, program: 0 }),
    );
    // Exactly one row reads as playing, and it is the carrier (HD1) — the
    // HD2/HD3 rows must not match an HD1 session.
    const playing = el.querySelectorAll('.ota-radio__station.playing');
    expect(playing.length).toBe(1);
    expect(playing[0].querySelector('.ota-radio__name')?.textContent).toBe('KUPD 101.1');
    fixture.componentRef.destroy();
  });

  it('lineup lists a starred subchannel without its parent carrier', async () => {
    favoriteRows = [
      { kind: 'radio_ota', station_id: '101100#1', name: 'KUPD 101.1 HD2 (Rock)', added_at_ms: 1 },
    ];
    const fixture = TestBed.createComponent(OtaRadioComponent);
    fixture.componentRef.setInput('lineupMode', true);
    fixture.detectChanges();
    await flushLoad();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const rows = el.querySelectorAll('.ota-radio__station');
    // Only the starred subchannel lists — not its unstarred parent carrier.
    expect(rows.length).toBe(1);
    expect(rows[0].classList.contains('ota-radio__station--sub')).toBe(true);
    expect(rows[0].textContent).toContain('KUPD 101.1 HD2 (Rock)');
    fixture.componentRef.destroy();
  });

  it('is hidden entirely outside admin and lineup surfaces', async () => {
    const fixture = TestBed.createComponent(OtaRadioComponent);
    fixture.detectChanges();
    await flushLoad();
    fixture.detectChanges();
    // The Radio page's default (stations) view renders no tuner card.
    expect((fixture.nativeElement as HTMLElement).querySelector('.ota-radio')).toBeNull();
    fixture.componentRef.destroy();
  });
});
