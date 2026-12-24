import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient, withXhr } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';

import { AboutComponent } from './about.component';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { RecordingIndexService } from '../../services/recording-index.service';
import { RecordingPostprocessService } from '../../services/recording-postprocess.service';

function useNativeDesktop(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) {
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
  } else {
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
  }
}

/**
 * The desktop handlers live on AboutComponent but the component injects many
 * services in its constructor (EPG, client, discovery, HttpClient). Fakes are
 * provided for everything the constructor touches; the assertions target only
 * the desktop-feature state.
 */
describe('AboutComponent desktop features', () => {
  beforeEach(() => {
    localStorage.clear();
    useNativeDesktop(true);
  });

  afterEach(() => {
    useNativeDesktop(false);
  });

  async function makeComponent(overrides: Record<string, unknown> = {}) {
    const bridge = {
      isNative: true,
      isDesktop: true,
      openExternal: vi.fn().mockResolvedValue(true),
      ffmpegStatus: vi.fn().mockResolvedValue({ ffmpeg: 'ffmpeg version 6', ffprobe: 'ffprobe version 6' }),
      autostartEnabled: vi.fn().mockResolvedValue(false),
      setAutostart: vi.fn().mockResolvedValue(undefined),
      getRecordingDir: vi.fn().mockResolvedValue({ path: '/rec', isDefault: true }),
      // Local AI (Ollama) reachable with the configured model pulled.
      ollamaStatus: vi.fn().mockResolvedValue({
        reachable: true,
        url: 'http://127.0.0.1:11434',
        model: 'qwen3.5',
        modelInstalled: true,
        models: ['qwen3.5:latest'],
        error: null,
      }),
      // Ollama host: no About choice yet, the built-in default in force.
      ollamaUrlGet: vi.fn().mockResolvedValue({
        url: 'http://127.0.0.1:11434',
        preferred: null,
        envUrl: null,
        defaultUrl: 'http://127.0.0.1:11434',
      }),
      ollamaUrlSet: vi.fn().mockImplementation(async (url: string | null) => ({
        url: url || 'http://127.0.0.1:11434',
        preferred: url,
        envUrl: null,
        defaultUrl: 'http://127.0.0.1:11434',
      })),
      // App-wide model choice: nothing picked yet, nothing downloading.
      ollamaModelGet: vi.fn().mockResolvedValue({
        model: 'qwen3.5',
        preferred: null,
        routing: [
          { task: 'analysis', label: 'Recording summary, tags, briefings, capture diagnosis', model: 'qwen3.5', source: 'fit' },
          { task: 'tools', label: 'MCP tool chat', model: 'qwen3:4b', source: 'fit' },
          { task: 'vision', label: 'Thumbnail pick & caption', model: 'bonsai-2', source: 'fit' },
          { task: 'embedding', label: 'Transcript semantic search', model: 'nomic-embed-text', source: 'fit' },
        ],
      }),
      ollamaPulling: vi.fn().mockResolvedValue([]),
      ollamaModelSet: vi.fn().mockImplementation(async (model: string | null) => ({
        model: model || 'qwen3.5',
        preferred: model,
        routing: [],
      })),
      // Persistent artwork cache: what is on disk and the way to clear it.
      artworkCacheStats: vi.fn().mockResolvedValue({
        entries: 42,
        bytes: 3_400_000,
        limitBytes: 400_000_000,
        ttlDays: 30,
      }),
      artworkCacheClear: vi.fn().mockResolvedValue({
        entries: 0,
        bytes: 0,
        limitBytes: 400_000_000,
        ttlDays: 30,
      }),
      // The two map credentials (AZ 511 and the optional Esri scene): nothing
      // stored yet. Both are read on every load, so a missing fake is a rejected
      // `ngOnInit` that fails every row after it rather than one test.
      az511Status: vi.fn().mockResolvedValue({ configured: false, source: null }),
      az511KeySet: vi.fn().mockResolvedValue(true),
      arcgisKeyGet: vi.fn().mockResolvedValue(false),
      arcgisKeySet: vi.fn().mockResolvedValue(true),
      // The grocery deal watch: a shell that has run no pass yet, and the
      // export writer. Both are on the bridge the component injects, so a
      // missing fake is an unhandled rejection in `ngOnInit` — which fails the
      // whole unit run without failing a test.
      groceryDealStatus: vi.fn().mockResolvedValue(null),
      groceryPurchaseExport: vi.fn().mockResolvedValue(null),
      // Stopped-stream record: one entry to clear.
      freedViewsClear: vi.fn().mockResolvedValue(1),
      // Deploy record: the last update cut two airings, the one before it waited
      // a capture out, and the one before that found nothing in flight.
      deployCuts: vi.fn().mockResolvedValue([
        {
          atMs: Date.now() - 2 * 60 * 60_000,
          host: 'media-box',
          version: '0.2.387',
          unit: 'thedorey-headless',
          outcome: 'cut',
          waitedSecs: 0,
          recordings: ['Bull (ION) — ends 18:00', 'Law & Order (BBC America) — ends 18:00'],
        },
        {
          atMs: Date.now() - 3 * 24 * 60 * 60_000,
          host: 'media-box',
          version: '0.2.380',
          unit: 'thedorey-kiosk + thedorey-headless',
          outcome: 'waited',
          waitedSecs: 130,
          recordings: ['Blue Bloods (WXYZ) — ends 19:00'],
        },
        {
          atMs: Date.now() - 5 * 24 * 60 * 60_000,
          host: 'media-box',
          version: '0.2.379',
          unit: 'thedorey-headless',
          outcome: 'none',
          waitedSecs: 0,
          recordings: [],
        },
      ]),
      // The library's side: one capture carries the mark of the 0.2.387 deploy,
      // joined from three parts.
      deployCutCaptures: vi.fn().mockResolvedValue([
        {
          version: '0.2.387',
          atMs: Date.now() - 2 * 60 * 60_000,
          filePath: '/rec/Bull/Bull__ION.mp4',
          title: 'Bull',
          parts: 3,
          startedAt: '2026-11-10 17:00',
        },
      ]),
      // What this process runs — the build a deploy entry is placed against.
      appVersion: vi.fn().mockResolvedValue('0.2.503'),
      // The versions this box has actually run: the deploy script's ledger.
      deployVersions: vi.fn().mockResolvedValue([
        { version: '0.2.503', commit: '783e166', atMs: Date.now() - 2 * 60 * 60_000 },
        { version: '0.2.502', commit: 'a67182d', atMs: Date.now() - 26 * 60 * 60_000 },
      ]),
      // The app's own MCP server: the stored allowlist is a snapshot that
      // predates one tool this build ships — what the start-up line is about.
      mcpBuiltinServer: vi.fn().mockResolvedValue({
        id: 'thedorey',
        name: 'TheDorey',
        command: 'thedorey',
        args: ['--mcp-server'],
        allowedTools: ['epg_now', 'list_recordings', 'analysis_queue'],
      }),
      mcpServersLoad: vi.fn().mockResolvedValue([
        {
          id: 'thedorey',
          name: 'TheDorey',
          command: 'thedorey',
          args: [],
          allowedTools: ['epg_now'],
        },
      ]),
      // The recovery pass's own log: a capture it repaired without being asked
      // (its row said `completed`, so nothing else ever mentioned it).
      recoveryRepairLog: vi.fn().mockResolvedValue([
        {
          atMs: Date.now() - 3 * 60 * 60_000,
          title: 'Bull',
          file: 'Bull__ION_1793134800008.mp4',
          note: 'capture ended early — 21 min of video for a 60 min window',
          cause:
            'This capture is a PARTIAL of its airing: the recorder stopped before the window closed.',
        },
      ]),
      // Hardware probe: a healthy CPU and the iGPU encoder.
      hardwareStatus: vi.fn().mockResolvedValue({
        cpu: {
          model: 'Intel(R) Core(TM) i5-9500T CPU @ 2.20GHz',
          threads: 6,
          maxMhz: 3_700,
          scalingMaxMhz: 3_400,
          curMhz: 2_400,
          governor: 'powersave',
          noTurbo: false,
          turboDisable: false,
          bdProchot: false,
          state: 'ok',
          hint: null,
        },
        video: {
          encode: 'vaapi',
          device: '/dev/dri/renderD128',
          nodeAccess: true,
          note: 'Hardware H.264 (h264_vaapi, QP 26).',
        },
      }),
      // Per-task pin: the shell echoes the row it just changed.
      ollamaTaskModelSet: vi.fn().mockImplementation(async (task: string, model: string | null) => ({
        model: 'qwen3.5',
        preferred: null,
        routing: [
          { task, label: 'Recording summary, tags, briefings, capture diagnosis', model: model || 'qwen3.5', source: model ? 'task' : 'fit', pinned: model },
        ],
      })),
      ollamaPullModel: vi.fn().mockResolvedValue('success'),
      // Ollama's failed model loads (About drawer); opened on demand only.
      ollamaCrashLog: vi.fn().mockResolvedValue([]),
      // Voice assistant: synthesiser inventory for the picker + spoken test.
      ttsVoices: vi.fn().mockResolvedValue([
        { name: 'Microsoft Zira Desktop', id: 'Microsoft Zira Desktop', locale: 'en-US' },
      ]),
      // Speaking rate: no About choice on this machine, so the shell's own
      // pace is what the hint names.
      ttsRate: vi.fn().mockResolvedValue({ stored: null, wpm: 160 }),
      setTtsRatePref: vi.fn().mockResolvedValue(undefined),
      speakText: vi.fn().mockResolvedValue(true),
      // Per-task model fit (About drawer): a hardware probe plus /api/show
      // per model, so it is read on open only.
      ollamaModelFit: vi.fn().mockResolvedValue(null),
      // Speech-to-text (About page): whisper present via a python3, no
      // remote host configured.
      sttStatus: vi.fn().mockResolvedValue({
        pythonOk: true,
        whisperOk: true,
        interpreter: 'python3',
        venv: '/home/user/git/rss/.venv-whisper',
        installPhase: 'idle',
        installError: null,
        remote: null,
      }),
      installSttWhisper: vi.fn().mockResolvedValue(true),
      // Speech-to-text host: local transcription in force.
      sttUrlGet: vi.fn().mockResolvedValue({ url: null, preferred: null, envUrl: null }),
      sttUrlSet: vi.fn().mockImplementation(async (url: string | null) => ({
        url,
        preferred: url,
        envUrl: null,
      })),
      // Tuner tool inventory: tsp + HD/RDS helpers missing on this stubbed
      // machine; the rtl-sdr trio present (the radio-ready shape).
      tunerSetup: vi.fn().mockResolvedValue([
        { tool: 'tsp', found: false },
        { tool: 'rtl_test', found: true },
        { tool: 'rtl_fm', found: true },
        { tool: 'rtl_power', found: true },
        { tool: 'nrsc5', found: false },
        { tool: 'redsea', found: false },
      ]),
      // The SDR's ADS-B half: readsb on PATH, the other two absent.
      adsbStatus: vi.fn().mockResolvedValue({
        running: false,
        decoder: null,
        installed: true,
        decoders: [
          { name: 'readsb', installed: true, path: '/usr/bin/readsb' },
          { name: 'dump1090-fa', installed: false, path: null },
          { name: 'dump1090', installed: false, path: null },
        ],
        updatedSecsAgo: null,
        logPath: '/home/user/.local/share/com.leggett.thedorey/adsb/decoder.log',
        // The shell's hint is the SOURCE build: Debian's packaged readsb is
        // compiled without librtlsdr and cannot open a dongle (2026-11-24).
        installHint: 'git clone https://github.com/wiedehopf/readsb && make RTLSDR=yes',
        installNote: 'Debian 13\'s packaged readsb has no RTL-SDR support.',
        note: 'Nothing is listening. Press Start to tune 1090 MHz.',
        usb: {
          probed: true,
          enumerated: true,
          port: '1-2',
          product: 'NESDR SMArt v5',
          events: 184,
          disconnects: 22,
          enableFailures: 39,
          gaveUp: 8,
          newest: '2026-11-24T16:57:47,773624-07:00',
          ledger: '/home/user/.local/share/com.leggett.thedorey/dongle-usb-events.tsv',
          note: 'NESDR SMArt v5 is on the USB bus (1-2).',
        },
      }),
      dongleReset: vi.fn().mockResolvedValue({
        ok: true,
        port: '1-2',
        product: 'RTL2838 DVB-T',
        wasPresent: true,
        present: true,
        note: 'Reset USB port 1-2 — the SDR is back on the bus (RTL2838 DVB-T).',
      }),
      setRecordingDir: vi.fn().mockResolvedValue({ path: '/chosen', isDefault: false }),
      resetRecordingDir: vi.fn().mockResolvedValue({ path: '/rec', isDefault: true }),
      pickDirectory: vi.fn().mockResolvedValue('/chosen'),
      ...overrides,
    };
    const index = {
      available: () => true,
      probe: vi.fn().mockResolvedValue(true),
      listRecent: vi.fn().mockResolvedValue(
        Array.from({ length: 3 }, (_, i) => ({
          filePath: `/rec/r${i}.mp4`,
          kind: 'iptv',
          startedAt: '2026-09-19T12:00:00Z',
          sizeBytes: 100,
        })),
      ),
    };
    const postprocess = {
      enabled: vi.fn(() => true),
      setEnabled: vi.fn(),
      lastResult: vi.fn(() => null),
    };
    // Real services would dynamic-import @tauri-apps/api (slow, and jsdom has
    // no Tauri runtime); fakes keep the rendered fixtures deterministic.
    const nativeMedia = {
      lastInvokeError: vi.fn(() => null),
      // The Tuners tab renders <app-ota-radio>, which reads these at
      // construction and subscribes to radio metadata events
      available: false,
      // Native SD capture client: unlinked / no events in this mock.
      sdGrabStatus: vi.fn().mockResolvedValue({
        linked: true,
        running: false,
        phase: null,
        ok: '2026-10-15 04:30:00',
        error: null,
      }),
      sdLinkAccount: vi.fn().mockResolvedValue(true),
      sdGrabNow: vi.fn().mockResolvedValue(false),
      onSdGrabEvent: vi.fn().mockResolvedValue(null),
      onRadioMeta: vi.fn(() => Promise.resolve()),
      lastSessionFinished: vi.fn(() => null),
      // MCP tools panel: no servers in this fixture (renders an empty list).
      mcpServersLoad: vi.fn().mockResolvedValue([]),
      mcpServersSave: vi.fn().mockResolvedValue(true),
      mcpServerDiscover: vi.fn().mockResolvedValue({ serverName: null, protocolVersion: null, tools: [] }),
      ollamaMcpChat: vi.fn().mockResolvedValue({
        answer: '', steps: [], servers: [], serverErrors: [], stopReason: 'answered',
      }),
      // OtaRadioComponent's constructor reads (stations + HD subchannels,
      // manual logos, favorites): empty results keep its async refreshes
      // inert. The favorites stub is shared with the IPTV coverage panel
      // below (one key per object literal), and the radio panels only read
      // the ids into a Set, so IPTV ids there are inert.
      listRadioOtaStations: vi.fn().mockResolvedValue([]),
      radioOtaHdSubchannels: vi.fn().mockResolvedValue([]),
      radioOtaLogosAll: vi.fn().mockResolvedValue(null),
      // Profile surface: no store in this test → implicit Default profile.
      profilesList: vi.fn().mockResolvedValue(null),
      profileCreate: vi.fn().mockResolvedValue(null),
      profileUpdate: vi.fn().mockResolvedValue(false),
      profileDelete: vi.fn().mockResolvedValue(false),
      // Media health drawer: one live view the shell stopped because its
      // client stopped checking in (a closed tab, a kiosk reload).
      mediaHealth: vi.fn().mockResolvedValue({
        sessions: [],
        dongle: 'present',
        tuners: 2,
        otaCapacity: 1,
        otaUnits: 3,
        otaUnitsUsed: 0,
        otaHdUnits: 3,
        otaProgramUnits: {},
        iptvCapacity: 3,
        iptvRunning: 0,
        storeOk: true,
        gpu: 'accelerated (dmabuf)',
        idleViewsFreed: [
          {
            atMs: Date.now() - 4 * 60_000,
            kind: 'radio-ts',
            title: 'Freed View Probe',
            channel: 'TS',
          },
        ],
      }),
      listTuners: vi.fn().mockResolvedValue(null),
      listScannedChannels: vi.fn().mockResolvedValue([]),
      listStationMappings: vi.fn().mockResolvedValue([]),
      putStationMapping: vi.fn().mockResolvedValue(true),
      sdEpgStatus: vi.fn().mockResolvedValue({
        available: true,
        dbPath: '/home/tester/.xmltv/SchedulesDirect.DB',
        lineups: [
          // Alphabetically-first NON-OTA lineup: the preselection must skip
          // it (2048-channel satellite fetch takes minutes) for the OTA one.
          { lineup: 'USA-AMZPV-X', name: 'Satellite', location: null, transport: 'Satellite', channels: 2048 },
          { lineup: 'USA-OTA-85345', name: 'Phoenix antenna', location: '85004', transport: 'Antenna', channels: 70 },
        ],
        stations: 70,
        lastDay: '2026-10-09',
        lastDownloaded: '2026-09-26 17:48:41',
        ageDays: 0,
        error: null,
      }),
      sdEpgStations: vi.fn().mockResolvedValue([
        { stationId: 'KAETDT.us@SD', callsign: 'KAETDT', displayName: 'Arizona PBS', affiliate: 'PBS', logoUrl: null, channum: '8.1', atscMajor: 8, atscMinor: 1, uhfVhf: 18, ota: true, scheduleRows: 340 },
        { stationId: 'KTVWDT.us@SD', callsign: 'KTVWDT', displayName: 'Univision 33', affiliate: null, logoUrl: null, channum: '33.1', atscMajor: 33, atscMinor: 1, uhfVhf: 33, ota: true, scheduleRows: 450 },
        { stationId: 'KDECDT.us@SD', callsign: 'KDECDT', displayName: 'Decades', affiliate: null, logoUrl: null, channum: '33.3', atscMajor: 33, atscMinor: 3, uhfVhf: 33, ota: true, scheduleRows: 0 },
      ]),
      // IPTV guide coverage: the starred lineup, one gap, and the picker's
      // candidates for it. The panel reads favorites shell-side.
      favoritesList: vi.fn().mockResolvedValue([
        { kind: 'iptv', station_id: 'IONTV.us', name: 'ION TV', added_at_ms: 1 },
        { kind: 'iptv', station_id: 'PlutoTVAction.us', name: 'Pluto TV Action', added_at_ms: 2 },
        // A star from the retired central directory: the catalog has no such id.
        { kind: 'iptv', station_id: '46c15402-92e9-4aee-9b2d-e8512c33696a', name: null, added_at_ms: 3 },
      ]),
      iptvEpgCoverage: vi.fn().mockResolvedValue({
        stations: 3,
        catalogStations: 2,
        covered: 1,
        mapped: 0,
        unknown: 1,
        unknowns: [
          {
            stationId: '46c15402-92e9-4aee-9b2d-e8512c33696a',
            reason: 'a retired directory uuid — the bundled catalog has no station by that id any more',
          },
        ],
        lineups: ['USA-AMZPV-X'],
        gaps: [
          {
            stationId: 'PlutoTVAction.us',
            name: 'Pluto TV Action',
            mapped: false,
            reason: 'no lineup in the capture carries this brand (read: USA-AMZPV-X) — a wider lineup may',
          },
        ],
      }),
      iptvEpgCandidates: vi.fn().mockResolvedValue({
        stationId: 'PlutoTVAction.us',
        stationName: 'Pluto TV Action',
        country: 'US',
        mapped: null,
        lineups: ['USA-AMZPV-X'],
        candidates: [
          {
            lineup: 'USA-AMZPV-X',
            sdStation: 'sd-2608',
            callsign: 'ACTION',
            name: 'Action Plus',
            vchannel: '2608',
            score: 9,
            reason: 'shares "action"',
            current: false,
          },
        ],
      }),
      iptvEpgMapSet: vi.fn().mockResolvedValue(true),
      iptvEpgRefresh: vi.fn().mockResolvedValue({
        stations: 1,
        programs: 40,
        lineups: ['USA-AMZPV-X'],
        missing: 0,
        errors: [],
      }),
      fetchSdEpg: vi.fn().mockResolvedValue({
        lineup: 'USA-OTA-85345',
        nowUtcSeconds: 1_789_000_000,
        channels: [
          {
            vchannel: '8.1',
            shortName: 'KAETDT',
            stationId: 'KAETDT.us@SD',
            displayName: 'Arizona PBS',
            events: [
              { title: 'Jeopardy!', description: 'Quiz show.', rating: 'TV-G', startOffsetSeconds: 120, endOffsetSeconds: 1920, programId: 'EP000000000001' },
              { title: 'Wheel of Fortune', description: null, rating: 'TV-G', startOffsetSeconds: 1920, endOffsetSeconds: 3720, programId: 'EP000000000002' },
            ],
          },
        ],
      }),
    };

    await TestBed.configureTestingModule({
      imports: [AboutComponent],
      providers: [
        provideHttpClient(withXhr()),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: NativeBridgeService, useValue: bridge },
        { provide: RecordingIndexService, useValue: index },
        { provide: RecordingPostprocessService, useValue: postprocess },
        { provide: NativeMediaService, useValue: nativeMedia },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(AboutComponent);
    return {
      fixture,
      component: fixture.componentInstance,
      bridge,
      index,
      postprocess,
      nativeMedia,
    };
  }

  it('loads and saves the caption language (a channel can broadcast two)', async () => {
    const { component, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as {
      captionLanguage: () => Promise<string | null>;
      captionLanguageSet: (code: string) => Promise<void>;
    };
    // Stored preference is Spanish (Ocean's Twelve case), the user switches
    // back to English.
    media.captionLanguage = vi.fn().mockResolvedValue('es');
    media.captionLanguageSet = vi.fn().mockResolvedValue(undefined);

    await component.loadDesktopFeatures();
    expect(component.captionLanguage()).toBe('es');

    await component.setCaptionLanguage('en');
    expect(media.captionLanguageSet).toHaveBeenCalledWith('en');
    expect(component.captionLanguage()).toBe('en');
  });

  it('reads and saves how many episodes of each show are kept', async () => {
    const { component, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as {
      podcastKeepEpisodes: () => Promise<{
        effective: number;
        chosen: number | null;
        default: number;
        envSet: boolean;
        overrides?: Record<string, number>;
      }>;
      podcastKeepEpisodesSet: (count: number | null) => Promise<{
        effective: number;
        chosen: number | null;
        default: number;
        envSet: boolean;
        overrides?: Record<string, number>;
      }>;
    };
    const keep = (
      effective: number,
      chosen: number | null,
      overrides: Record<string, number> = {},
    ) => ({
      effective,
      chosen,
      default: 3,
      envSet: false,
      overrides,
    });
    media.podcastKeepEpisodes = vi
      .fn()
      .mockResolvedValue(
        keep(3, null, { 'https://two.test/rss': 2, 'https://one.test/rss': 7 }),
      );
    media.podcastKeepEpisodesSet = vi.fn().mockResolvedValue(keep(5, 5));

    await component.loadDesktopFeatures();
    expect(component.podcastKeep()?.effective).toBe(3);
    // The shows that keep their own number are named beside the global count,
    // sorted, instead of only on each card's own page.
    expect(component.keepOverrides()).toEqual([
      { feedUrl: 'https://one.test/rss', count: 7 },
      { feedUrl: 'https://two.test/rss', count: 2 },
    ]);

    await component.setPodcastKeep(5);
    expect(media.podcastKeepEpisodesSet).toHaveBeenCalledWith(5);
    // The shell answers with what it really enforces after its own sweep, so
    // the panel shows that rather than the typed number.
    expect(component.podcastKeep()?.chosen).toBe(5);
    expect(component.podcastKeep()?.effective).toBe(5);

    await component.setPodcastKeep(99);
    expect(media.podcastKeepEpisodesSet).toHaveBeenCalledTimes(1);
  });

  it('names the IPTV channels with no guide and maps one by hand', async () => {
    const { component, nativeMedia, fixture } = await makeComponent();

    await component.loadDesktopFeatures();
    const coverage = component.epgCoverage();
    expect(coverage?.covered).toBe(1);
    expect(coverage?.catalogStations).toBe(2);
    // Only the station the capture does NOT carry is a gap.
    expect(coverage?.gaps.map((g) => g.name)).toEqual(['Pluto TV Action']);
    // The id the catalog cannot resolve is NAMED, not just counted: an opaque
    // id nobody can see is an id nobody can re-star.
    expect(coverage?.unknowns.map((u) => u.stationId)).toEqual([
      '46c15402-92e9-4aee-9b2d-e8512c33696a',
    ]);
    // The coverage card lives in the TV Tuner tab, so the panel must be the one
    // on screen for its rows to exist at all.
    component.activeTab.set('tuners');
    fixture.detectChanges();
    const rendered = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(rendered).toContain('46c15402-92e9-4aee-9b2d-e8512c33696a');
    expect(rendered).toContain('retired directory uuid');

    await component.toggleEpgPicker('PlutoTVAction.us');
    const candidates = component.epgCandidates();
    expect(candidates?.candidates[0].reason).toContain('action');
    await component.saveEpgMap('PlutoTVAction.us', candidates!.candidates[0]);

    const media = nativeMedia as unknown as {
      iptvEpgMapSet: ReturnType<typeof vi.fn>;
      iptvEpgRefresh: ReturnType<typeof vi.fn>;
    };
    // The pick is stored with its lineup (so a stale lineup can be detected
    // later) and collected immediately, not on the next arbitrarily timed pass.
    expect(media.iptvEpgMapSet).toHaveBeenCalledWith(
      'PlutoTVAction.us',
      'sd-2608',
      'USA-AMZPV-X',
      'Action Plus · 2608',
    );
    expect(media.iptvEpgRefresh).toHaveBeenCalledWith(['PlutoTVAction.us']);
    expect(component.epgMapNotice()).toContain('Mapped');
    expect(component.epgPickerFor()).toBeNull();
  });

  it('names the lineups the guide reads and where a wider one is added', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();

    // Every non-OTA lineup is a guide source; an OTA lineup is the tuner's,
    // not the internet guide's — the panel has to say which is which, because
    // adding a wider lineup is the only fix for a brand no lineup carries.
    expect(component.epgLineups().map((lu) => [lu.lineup, lu.read])).toEqual([
      ['USA-AMZPV-X', true],
      ['USA-OTA-85345', false],
    ]);

    component.openSdLineups();
    expect((bridge as unknown as { openExternal: ReturnType<typeof vi.fn> }).openExternal)
      .toHaveBeenCalledWith('https://schedulesdirect.org/');
  });

  it('reads the organizer survey and lets the user opt into moving files', async () => {
    const { component, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as {
      libraryOrganizeAuto: () => Promise<unknown>;
      libraryOrganizeAutoSet: (on: boolean) => Promise<void>;
      libraryOrganizeAutoRun: () => Promise<unknown>;
    };
    const survey = {
      generatedMs: 1_760_000_000_000,
      enabled: false,
      report: {
        action: 'report',
        captures: 12,
        shows: 5,
        failed: 1,
        organized: 3,
        note: 'report note',
      },
      applied: null,
    };
    media.libraryOrganizeAuto = vi.fn().mockResolvedValue(survey);
    media.libraryOrganizeAutoSet = vi.fn().mockResolvedValue(undefined);
    media.libraryOrganizeAutoRun = vi.fn().mockResolvedValue(survey);

    await component.loadDesktopFeatures();
    // The shell surveys whatever the setting says; the checkbox is consent to
    // MOVE, so the panel has to show the real state, not an assumed one.
    expect(component.organizeAuto()?.enabled).toBe(false);
    expect(component.organizeAuto()?.report?.captures).toBe(12);

    await component.setOrganizeAuto(true);
    expect(media.libraryOrganizeAutoSet).toHaveBeenCalledWith(true);
    expect(component.organizeAutoNotice()).toContain('tidied automatically');

    await component.surveyLibraryNow();
    expect(media.libraryOrganizeAutoRun).toHaveBeenCalledOnce();
    expect(component.organizeAutoNotice()).toContain('nothing was moved');

    // The same pass clears rows whose capture a join consumed, and that is the
    // only place it is ever said (nothing else on the page mentions a prune).
    media.libraryOrganizeAutoRun = vi.fn().mockResolvedValue({
      ...survey,
      pruned: { action: 'prune_stale', count: 2, freedMib: 0.1, removed: [], note: 'cleared 2' },
    });
    await component.surveyLibraryNow();
    expect(component.organizeAutoNotice()).toContain('2 stale row(s) cleared');

    // A REFUSED prune is an unmounted folder, not a clean library.
    media.libraryOrganizeAutoRun = vi.fn().mockResolvedValue({
      ...survey,
      pruned: { action: 'prune_stale', count: 0, refused: 'none of the 12 capture(s) in scope is on disk' },
    });
    await component.surveyLibraryNow();
    expect(component.organizeAutoNotice()).toContain('probably not mounted');
  });

  it('turns entity extraction off one media type at a time', async () => {
    const { component, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as {
      entityExtraction: () => Promise<unknown>;
      setEntityExtraction: (kind: string, on: boolean) => Promise<boolean>;
    };
    // Both kinds on by default: absent prefs mean ON in the shell, so the page
    // must not render two unchecked boxes over a worker that is running.
    media.entityExtraction = vi
      .fn()
      .mockResolvedValue({ kinds: { article: true, episode: true }, disabledByEnv: false });
    media.setEntityExtraction = vi
      .fn()
      .mockImplementation(async (kind: string, on: boolean) => {
        media.entityExtraction = vi
          .fn()
          .mockResolvedValue({ kinds: { article: false, episode: true, [kind]: on }, disabledByEnv: false });
        return true;
      });

    await component.loadDesktopFeatures();
    expect(component.entityKinds()['article']).toBe(true);
    expect(component.entityKindsLabel()).toBe('Reading rss articles and podcast episodes');

    await component.setEntityKind('article', false);
    expect(media.setEntityExtraction).toHaveBeenCalledWith('article', false);
    // The panel re-reads the shell rather than trusting its own click.
    expect(component.entityKinds()['article']).toBe(false);
    expect(component.entityKindsLabel()).toBe('Reading podcast episodes');
    expect(component.entityKindsNotice()).toContain('no longer analysed');
  });

  /**
   * A library that predates the quote prompt has thousands of mentions with no
   * sentence. Without a figure in About, the entity page's "N need a quote"
   * badges look like a permanent state rather than a queue being drained.
   */
  it('says how much quote backfill is left', async () => {
    const { component, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as { entityExtraction: () => Promise<unknown> };
    media.entityExtraction = vi.fn().mockResolvedValue({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 1237, sources: 112, asked: 28, lastMs: Date.now() - 6 * 60_000 },
    });

    await component.loadDesktopFeatures();
    const line = component.entityQuotesLine()!;
    expect(line).toContain('1,237 mentions in 112 sources');
    expect(line).toContain('28 of them asked so far');
    expect(line).toContain('last one 6 min ago');
    expect(line).not.toContain('model may be busy or down');

    // An hour of silence with work queued is the model, not a slow queue.
    media.entityExtraction = vi.fn().mockResolvedValue({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 1237, sources: 112, asked: 28, lastMs: Date.now() - 4 * 3_600_000 },
    });
    await component.loadDesktopFeatures();
    expect(component.entityQuotesLine()).toContain('model may be busy or down');

    // A drained (or fully quoted) index says nothing at all — no empty promise.
    media.entityExtraction = vi.fn().mockResolvedValue({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 112, lastMs: 1 },
    });
    await component.loadDesktopFeatures();
    expect(component.entityQuotesLine()).toBeNull();
  });

  /**
   * A failed analysis is parked for six hours and adds nothing to the index, so
   * a stalled analyser and a library with nothing new look identical without
   * this sentence (bench 2026-11-04: two sources for days while every turn
   * timed out).
   */
  it('says which analyses the shell could not finish', async () => {
    const { component, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as { entityExtraction: () => Promise<unknown> };
    media.entityExtraction = vi.fn().mockResolvedValue({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 0, lastMs: 0 },
      analysis: {
        failed: 3,
        lastMs: Date.now() - 12 * 60_000,
        lastError: 'qwen2.5-coder-8k:latest did not answer within 900 s of analysis work',
        model: 'qwen2.5-coder-8k:latest',
      },
      retryMs: 6 * 3_600_000,
    });

    await component.loadDesktopFeatures();
    const line = component.entityAnalysisLine()!;
    expect(line).toContain('3 sources could not be analysed');
    expect(line).toContain('12 min ago');
    expect(line).toContain('did not answer within 900 s');
    expect(line).toContain('qwen2.5-coder-8k:latest said');

    // Nothing parked: a healthy worker says nothing at all.
    media.entityExtraction = vi.fn().mockResolvedValue({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 0, lastMs: 0 },
      analysis: { failed: 0, lastMs: 0, lastError: '', model: '' },
      retryMs: 6 * 3_600_000,
    });
    await component.loadDesktopFeatures();
    expect(component.entityAnalysisLine()).toBeNull();
  });

  /**
   * Neither the indexed count nor the failure count separates a starved worker
   * from a library with nothing new; a RATE does, which is why it is its own
   * line (bench 2026-11-04: the index sat still for days while every other
   * number on the panel looked healthy).
   */
  it('states how fast the entity index is growing', async () => {
    const { component, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as { entityExtraction: () => Promise<unknown> };
    const base = {
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 0, lastMs: 0 },
      analysis: { failed: 0, lastMs: 0, lastError: '', model: '' },
      retryMs: 6 * 3_600_000,
    };

    media.entityExtraction = vi.fn().mockResolvedValue({
      ...base,
      throughput: { analysed: 12, hours: 24, perHour: 0.5 },
    });
    await component.loadDesktopFeatures();
    const line = component.entityThroughputLine()!;
    expect(line).toContain('12 sources analysed in the last 24 h');
    expect(line).toContain('0.5/h');

    // A worker that has had no turn says so instead of showing a bare zero.
    media.entityExtraction = vi.fn().mockResolvedValue({
      ...base,
      throughput: { analysed: 0, hours: 24, perHour: 0 },
    });
    await component.loadDesktopFeatures();
    expect(component.entityThroughputLine()).toContain('nothing analysed in the last 24 h');

    // A shell that predates the field says nothing rather than inventing a rate.
    media.entityExtraction = vi.fn().mockResolvedValue(base);
    await component.loadDesktopFeatures();
    expect(component.entityThroughputLine()).toBeNull();
  });

  /**
   * A single rate hides the shape: an analyser that turned twice this morning
   * and not for the three days before has the same per-hour figure as one
   * working steadily, and "nothing at all for 3 days" is the answer somebody
   * staring at a stalled index needs.
   */
  it('shows the shape of the index growth over a week', async () => {
    const { component } = await makeComponent();
    const dayMs = 86_400_000;
    const today = Math.floor(Date.now() / dayMs) * dayMs;

    component.entityHistory.set([
      { dayStartMs: today - 5 * dayMs, analysed: 20 },
      { dayStartMs: today - 4 * dayMs, analysed: 4 },
    ]);
    const line = component.entityTrendLine()!;
    expect(line).toContain('24 in 7 days');
    expect(line).toContain('today 0');
    expect(line).toContain('nothing at all for 3 days before today');

    // A week of nothing says exactly that, and an older shell says nothing.
    component.entityHistory.set([]);
    expect(component.entityTrendLine()).toBeNull();
    component.entityHistory.set([{ dayStartMs: today - dayMs, analysed: 0 }]);
    expect(component.entityTrendLine()).toContain('nothing analysed in the last 7 days');
  });

  /**
   * A backlog is only useful priced: "40 waiting" says nothing about whether
   * that is an hour or a week, and a backlog with NO rate is the stall said in
   * the other direction — the honest answer there is that there is no estimate.
   */
  it('prices the analysis backlog at the measured rate', async () => {
    const { component } = await makeComponent();

    component.entityThroughput.set({ analysed: 12, hours: 24, perHour: 0.5 });
    component.entityBacklog.set(4);
    expect(component.entityBacklogLine()).toContain('4 sources waiting');
    expect(component.entityBacklogLine()).toContain('about 8 h at the current rate');

    // One source is not "sources", and under an hour is not "0 h".
    component.entityThroughput.set({ analysed: 24, hours: 24, perHour: 24 });
    component.entityBacklog.set(1);
    expect(component.entityBacklogLine()).toContain('1 source waiting');
    expect(component.entityBacklogLine()).toContain('under an hour');

    // Nothing coming off the queue: no flattering estimate.
    component.entityThroughput.set({ analysed: 0, hours: 24, perHour: 0 });
    component.entityBacklog.set(40);
    expect(component.entityBacklogLine()).toContain('no estimate until the model answers');

    // A burst today must not promise a pace the box has not HELD: the week's
    // own trend is the only evidence of what it sustains, so the slower of the
    // two rates is the one the estimate uses — and it says which.
    component.entityThroughput.set({ analysed: 12, hours: 24, perHour: 0.5 });
    component.entityHistory.set([{ dayStartMs: Date.now(), analysed: 24 }]);
    component.entityBacklog.set(4);
    expect(component.entityBacklogLine()).toContain("this week's pace of 0.1/h");
    expect(component.entityBacklogLine()).toContain('about 28 h');

    // A drained queue says nothing at all — the growth line already speaks.
    component.entityBacklog.set(0);
    expect(component.entityBacklogLine()).toBeNull();
  });

  /**
   * The entity index is the one worker in this drawer that raises NOTHING when
   * it stops, so the queue has to be spoken here too — same helper, same
   * sentence, and the same silence when the queue is drained.
   */
  it('shows the analysis queue in the media health drawer', async () => {
    const { component, fixture } = await makeComponent();
    component.activeTab.set('tuners');
    fixture.detectChanges();
    component.entityThroughput.set({ analysed: 12, hours: 24, perHour: 0.5 });
    component.entityBacklog.set(4);

    await component.toggleMediaHealth();
    fixture.detectChanges();

    const line = fixture.nativeElement.querySelector('.mh-queue') as HTMLElement | null;
    expect(line?.textContent).toContain('4 sources waiting');
    expect(line?.textContent).toContain('about 8 h at the current rate');

    // A drained queue says nothing, here as on every other surface.
    component.entityBacklog.set(0);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.mh-queue')).toBeNull();
  });

  /**
   * The repair record's SHAPE, in the drawer that answers "what happened while
   * nobody was looking?". The rows in the Connection tab say WHICH captures; a
   * run of nights is the fact a newest-first list cannot say. Its sentence is
   * deliberately not `.mh-queue` — that class is the index queue's, and the test
   * above asserts a drained queue leaves it absent.
   */
  it('draws the repair trend in the media health drawer', async () => {
    const now = Date.now();
    const entry = (title: string, file: string, atMs: number) => ({
      atMs,
      title,
      file,
      note: 'capture ended early — 21 min of video for a 60 min window',
      cause: 'This capture is a PARTIAL of its airing: the recorder stopped before the window closed.',
      version: '0.2.694',
      unit: 'thedorey-headless.service',
    });
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockResolvedValue([
        entry('Bull', '/rec/Bull-1.mp4', now - 3_600_000),
        entry('NCIS', '/rec/NCIS.mp4', now - 26 * 3_600_000),
      ]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('tuners');
    await component.toggleMediaHealth();
    fixture.detectChanges();

    // Fourteen days, a bar each, whether or not the day had a repair.
    const bars = fixture.nativeElement.querySelectorAll(
      '.mh-repairs + .repairs-trend .repairs-trend-bar',
    );
    expect(bars.length).toBe(14);
    const line = fixture.nativeElement.querySelector('.mh-repairs-line') as HTMLElement | null;
    expect(line?.textContent).toContain('2 repairs in the last 14 days');
    expect(fixture.nativeElement.querySelector('.mh-queue')).toBeNull();

    // The record's HEAD sits under the shape: the bars say "two nights", the
    // rows say it was two shows — which a row of bars cannot.
    const rows = fixture.nativeElement.querySelectorAll('.mh-repair-row');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('Bull');
    expect(rows[0].textContent).toContain('capture ended early');
    expect(fixture.nativeElement.querySelector('.mh-repair-show')?.textContent).toContain('Bull');
    // Two of five rows: no "newest N of M" sentence over a list that is whole.
    expect(fixture.nativeElement.textContent).not.toContain('the newest 5 of');
  });

  /**
   * The backlog line says how long the queue is; the STATE says whether it is
   * moving at all, and the holders name what it waits behind — the three facts
   * that answer "why is nothing new?" without a shell on the box.
   */
  it('shows the analysis queue state and its holders in Media health', async () => {
    const { component, fixture, nativeMedia } = await makeComponent();
    (nativeMedia as unknown as { entityStallReport: unknown }).entityStallReport = async () => ({
      backlog: 7,
      lastDoneMs: Date.now() - 9 * 3_600_000,
      hoursSince: 9,
      starved: true,
      noticeSentToday: false,
      holders: ['192.0.2.237 (5 socket(s))'],
    });
    component.activeTab.set('tuners');
    await component.toggleMediaHealth();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.mh-index-queue') as HTMLElement | null;
    expect(row?.textContent).toContain('stalled');
    expect(row?.textContent).toContain('7 waiting');
    expect(row?.textContent).toContain('192.0.2.237 (5 socket(s))');
    expect(row?.textContent).toContain('last analysis 9 h ago');
  });

  /**
   * A link can arrive with the drawer already open — the bell's starved-index
   * notice points here, because the queue and what starves it sit on this page.
   * A name this page does not have must open nothing, and a second arrival is
   * not a toggle that closes what the first one opened.
   */
  it('opens the media health drawer from a linked name', async () => {
    const { component, fixture } = await makeComponent();
    component.activeTab.set('tuners');
    fixture.detectChanges();
    expect(component.mediaHealthOpen()).toBe(false);

    await component.openDrawerFromRoute('media-health');
    expect(component.mediaHealthOpen()).toBe(true);
    expect(component.mediaHealth()).not.toBeNull();

    await component.openDrawerFromRoute('media-health');
    expect(component.mediaHealthOpen()).toBe(true);
    await component.openDrawerFromRoute('nope');
    expect(component.mediaHealthOpen()).toBe(true);
  });

  /**
   * The drawer is DRAWN by the tuner admin tab, so a link that names only the
   * drawer picks the tab itself: the library's marker used to arrive on
   * Connection & Storage, set the flag, and show an empty page.
   */
  it('draws a linked drawer on the tab that has it', async () => {
    const { component } = await makeComponent();
    component.activeTab.set('connection');

    await component.openDrawerFromRoute('media-health', 'deploy-cuts');

    expect(component.activeTab()).toBe('tuners');
    expect(component.mediaHealthOpen()).toBe(true);
  });

  /**
   * A tool an install never got is invisible: the assistant works, the panel it
   * lives in is behind a menu, and nothing says the allowlist is a snapshot. So
   * the start-up page names it, and says nothing when there is nothing to fix.
   */
  it('says when the MCP allowlist is missing tools this build ships', async () => {
    const { component } = await makeComponent();
    await component.loadDesktopFeatures();

    const line = component.mcpAllowlistLine()!;
    expect(line).toContain('MCP tools: this build ships 2 tool(s)');
    expect(line).toContain('list_recordings, analysis_queue');
    expect(line).toContain('More → MCP tools');

    // Up to date is silence, not a reassuring zero.
    (component as unknown as { mcpMissingTools: { set: (v: string[]) => void } }).mcpMissingTools.set(
      [],
    );
    expect(component.mcpAllowlistLine()).toBeNull();
  });

  /**
   * A line that names a problem and offers nothing is a nag. The press grants
   * exactly what this build ships, keeps the user's Disable, and refreshes the
   * existing entry instead of adding a second one.
   */
  it('grants the missing tools from the line and keeps the user\u2019s Disable', async () => {
    const { component, bridge } = await makeComponent();
    let stored: Array<Record<string, unknown>> = [
      {
        id: 'thedorey',
        name: 'TheDorey',
        command: 'thedorey',
        args: ['--mcp-server'],
        allowedTools: ['epg_now'],
        enabled: false,
      },
    ];
    const fresh = {
      id: 'thedorey',
      name: 'TheDorey',
      command: 'thedorey',
      args: ['--mcp-server'],
      allowedTools: ['epg_now', 'list_recordings', 'analysis_queue'],
    };
    (bridge as unknown as { mcpBuiltinServer: unknown }).mcpBuiltinServer = async () => fresh;
    (bridge as unknown as { mcpServersLoad: unknown }).mcpServersLoad = async () => stored;
    (bridge as unknown as { mcpServersSave: unknown }).mcpServersSave = async (
      next: Array<Record<string, unknown>>,
    ) => {
      stored = next;
      return true;
    };

    await component.loadDesktopFeatures();
    expect(component.mcpAllowlistLine()).toContain('2 tool(s)');

    await component.grantMcpMissingTools();

    // One entry, granted, and their Disable choice survives the refresh.
    expect(stored).toHaveLength(1);
    expect(stored[0]['allowedTools']).toEqual(['epg_now', 'list_recordings', 'analysis_queue']);
    expect(stored[0]['enabled']).toBe(false);
    expect(component.mcpAllowlistLine()).toBeNull();
    expect(component.mcpAllowlistNotice()).toContain('granted 2 tool(s)');
  });

  /**
   * The stall notice is once a day, so a box that never rang looks exactly like
   * one with nothing to say. Clearing the stamp has to answer with which of the
   * two it was, and a shell that cannot clear it must not claim it did.
   */
  it('clears the stall notice stamp and says what it found', async () => {
    const { component, nativeMedia } = await makeComponent();
    // The command lives on the media bridge, not the native one: it is a shell
    // read (the queue) plus one store-free reset, like every other index call.
    const media = nativeMedia as unknown as {
      entityStallReset: () => Promise<unknown>;
    };
    const reset = vi.fn().mockResolvedValue({
      backlog: 5,
      lastDoneMs: 0,
      starved: true,
      noticeSentToday: false,
      holders: ['192.0.2.237 (2)'],
    });
    media.entityStallReset = reset;

    await component.resetEntityStall();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(component.entityStallNotice()).toContain('5 source(s) waiting');
    expect(component.entityStallNotice()).toContain('192.0.2.237 (2)');

    // A queue that is moving is not a stall, and the sentence says so instead
    // of promising a notice that will not come.
    reset.mockResolvedValue({
      backlog: 7,
      lastDoneMs: Date.now(),
      starved: false,
      noticeSentToday: false,
      holders: [],
    });
    await component.resetEntityStall();
    expect(component.entityStallNotice()).toContain('the queue is moving');

    // A shell without the command must not claim it cleared anything: the
    // stamp is still set, and the next starved pass would contradict the page.
    media.entityStallReset = vi.fn().mockResolvedValue(null);
    await component.resetEntityStall();
    expect(component.entityStallNotice()).toContain('cannot clear');
  });

  /**
   * The Clear button sits beside the queue it clears. The drawer is where "why
   * is nothing new?" gets asked, and the once-a-day stamp is the reason that
   * question has no answer — so the press belongs there, and it must report what
   * it found where it was pressed instead of sending the user to the AI card.
   */
  it('clears the stall notice stamp from the media health drawer', async () => {
    const { component, fixture, nativeMedia } = await makeComponent();
    const media = nativeMedia as unknown as {
      entityStallReport: () => Promise<unknown>;
      entityStallReset: () => Promise<unknown>;
    };
    media.entityStallReport = async () => ({
      backlog: 7,
      lastDoneMs: 0,
      hoursSince: 9,
      starved: true,
      noticeSentToday: true,
      holders: [],
    });
    const reset = vi.fn().mockResolvedValue({
      backlog: 7,
      lastDoneMs: 0,
      starved: true,
      noticeSentToday: false,
      holders: [],
    });
    media.entityStallReset = reset;
    component.activeTab.set('tuners');
    await component.toggleMediaHealth();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.mh-index-queue') as HTMLElement | null;
    const button = row?.querySelector('button') as HTMLButtonElement | null;
    expect(button?.textContent).toContain('Clear notice stamp');

    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(reset).toHaveBeenCalledTimes(1);
    const note = fixture.nativeElement.querySelector(
      '.mh-index-queue-note',
    ) as HTMLElement | null;
    expect(note?.textContent).toContain('stamp cleared');
    expect(note?.textContent).toContain('7 source(s) waiting');
  });

  /**
   * The fallback host is the answer to "the machine I point at is asleep": one
   * refused socket, then this one answers instead of every pipeline waiting out
   * its budget.
   */
  it('saves a fallback Ollama host and echoes what stuck', async () => {
    const { component, bridge } = await makeComponent();
    const api = bridge as unknown as {
      ollamaFallbackGet?: () => Promise<string | null>;
      ollamaFallbackSet?: (url: string | null) => Promise<string | null>;
    };
    api.ollamaFallbackGet = vi.fn().mockResolvedValue(null);
    api.ollamaFallbackSet = vi.fn(async (url: string | null) =>
      url ? 'http://192.0.2.237:11434' : null,
    );

    await component.loadDesktopFeatures();
    expect(component.ollamaFallbackDraft()).toBe('');

    component.onOllamaFallbackInput('192.0.2.237:11434');
    await component.saveOllamaFallback();
    expect(api.ollamaFallbackSet).toHaveBeenCalledWith('192.0.2.237:11434');
    expect(component.ollamaFallbackDraft()).toBe('http://192.0.2.237:11434');
    expect(component.ollamaHostNotice()).toContain('Fallback host saved');

    // Clearing it is a real save, not a no-op.
    component.onOllamaFallbackInput('');
    await component.saveOllamaFallback();
    expect(api.ollamaFallbackSet).toHaveBeenLastCalledWith(null);
    expect(component.ollamaFallbackDraft()).toBe('');
    expect(component.ollamaHostNotice()).toContain('cleared');
  });

  /**
   * "Automatic" resolves a model per job, and every job left on another model
   * is another whole llama-server load — which on a small card is the timeout.
   * One press must set the pick AND drop the sticky per-task pins.
   */
  it('applies one model to every task it can serve', async () => {
    const unify = vi.fn().mockResolvedValue({
      choice: {
        model: 'gemma3:4b',
        preferred: 'gemma3:4b',
        routing: [
          { task: 'analysis', label: 'Recording summary', model: 'gemma3:4b', source: 'choice', pinned: null },
          { task: 'vision', label: 'Thumbnail pick & caption', model: 'gemma3:4b', source: 'choice', pinned: null },
          { task: 'embedding', label: 'Transcript semantic search', model: 'nomic-embed-text', source: 'fit', pinned: null },
        ],
      },
      separators: ['Transcript semantic search'],
    });
    const { component, bridge } = await makeComponent({
      ollamaModelGet: vi.fn().mockResolvedValue({
        model: 'gemma3:4b',
        preferred: 'gemma3:4b',
        routing: [],
      }),
    });
    (bridge as unknown as { ollamaModelUnify: unknown }).ollamaModelUnify = unify;

    await component.loadDesktopFeatures();
    await component.unifyModels();
    expect(unify).toHaveBeenCalledWith('gemma3:4b');
    expect(component.ollamaNotice()).toContain('Every job gemma3:4b can run now uses it');
    expect(component.ollamaNotice()).toContain(
      'Still on their own model: Transcript semantic search.',
    );
    expect(component.routingRows().length).toBe(3);
  });

  /// Four text jobs share one model choice; an image job and an embedding job
  /// cannot (a model that does one cannot do the other), so they keep their
  /// own. Four pickers for the same chat context is how a box loads four
  /// models for one kind of work.
  it('offers one model choice for the text jobs and separate ones only where a model cannot serve', async () => {
    const { component } = await makeComponent({});
    component.ollamaModel.set({
      model: 'llama3.2:3b',
      preferred: null,
      routing: [
        { task: 'live', label: 'Live caption summary / classify / ask', model: 'llama3.2:3b', source: 'fit', pinned: null },
        { task: 'analysis', label: 'Recording summary, tags, briefings, capture diagnosis', model: 'llama3.2:3b', source: 'fit', pinned: null },
        { task: 'chapters', label: 'Podcast chapters (JSON over a transcript digest)', model: 'llama3.2:3b', source: 'fit', pinned: null },
        { task: 'tools', label: 'MCP tool chat', model: 'llama3.2:3b', source: 'fit', pinned: null },
        { task: 'vision', label: 'Thumbnail pick & caption', model: 'gemma3:4b', source: 'fit', pinned: null },
        { task: 'embedding', label: 'Transcript semantic search', model: 'mxbai-embed-large', source: 'fit', pinned: null },
      ],
    } as never);

    const groups = component.routingGroups();
    expect(groups.map((group) => group.key)).toEqual(['text', 'vision', 'embedding']);
    expect(groups[0].tasks).toEqual(['live', 'analysis', 'chapters', 'tools']);
    expect(groups[0].model).toBe('llama3.2:3b');
    expect(component.routingGroupDefault(groups[0])).toBe('Automatic — llama3.2:3b');
    // The two capability-specific jobs name themselves and nothing else.
    expect(groups[1].label).toBe('Thumbnail pick & caption');
    expect(groups[2].label).toBe('Transcript semantic search');

    // A job left pinned on its own is VISIBLE, not silently folded in: the
    // select says the jobs differ instead of claiming they share a model.
    component.ollamaModel.update(
      (choice) =>
        ({
          ...choice!,
          routing: choice!.routing.map((row) =>
            row.task === 'chapters'
              ? { ...row, model: 'qwen3:4b', source: 'task', pinned: 'qwen3:4b' }
              : row,
          ),
        }) as never,
    );
    const split = component.routingGroups()[0];
    expect(split.mixedPins).toBe(true);
    expect(split.pinned).toBeNull();
    expect(component.routingGroupDefault(split)).toBe('Mixed — pick one for all of them');
  });

  /// One selection, four jobs: picking a text model must not leave three of
  /// them on another tag, because a surviving pin is another whole load.
  it('pins every text job at once, so one choice cannot leave a job behind', async () => {
    const calls: string[] = [];
    const pin = vi.fn().mockImplementation(async (task: string, model: string | null) => {
      calls.push(`${task}=${model ?? 'auto'}`);
      return {
        model: 'llama3.2:3b',
        preferred: null,
        routing: ['live', 'analysis', 'chapters', 'tools'].map((name) => ({
          task: name,
          label: name,
          model: model || 'llama3.2:3b',
          source: model ? 'task' : 'fit',
          pinned: model,
        })),
      };
    });
    const { component } = await makeComponent({ ollamaTaskModelSet: pin });
    const rows = (model: string | null) =>
      ['live', 'analysis', 'chapters', 'tools'].map((task) => ({
        task,
        label: task === 'analysis' ? 'Recording summary' : task,
        model: 'qwen3:4b',
        source: model ? 'task' : 'fit',
        pinned: model,
      }));
    component.ollamaModel.set({
      model: 'qwen3:4b',
      preferred: null,
      routing: rows(null),
    } as never);

    await component.setRoutingGroupModel(component.routingGroups()[0], 'llama3.2:3b');
    expect(calls).toEqual([
      'live=llama3.2:3b',
      'analysis=llama3.2:3b',
      'chapters=llama3.2:3b',
      'tools=llama3.2:3b',
    ]);
    expect(component.ollamaNotice()).toContain('Text jobs');
    expect(component.ollamaNotice()).toContain('now uses llama3.2:3b');

    // Clearing the choice returns every one of them to the shared model.
    await component.setRoutingGroupModel(component.routingGroups()[0], '');
    expect(calls.slice(-4)).toEqual([
      'live=auto',
      'analysis=auto',
      'chapters=auto',
      'tools=auto',
    ]);
    expect(component.ollamaNotice()).toContain('follows the app-wide model again');
  });

  /**
   * Ollama answers one request per model, so a device on the LAN streaming
   * turns to this box makes the app's own analyses wait — the GPU reads busy
   * while the index does not grow, and nothing else on the page said so (bench
   * 2026-11-04: five sockets from one device, a one-word prompt unanswered in
   * 400 s).
   */
  it('warns when another device is using this machine as its AI host', async () => {
    const { component, bridge } = await makeComponent();
    const stub = bridge as unknown as { ollamaLanStatus: unknown };
    stub.ollamaLanStatus = vi.fn().mockResolvedValue({
      url: 'http://127.0.0.1:11434',
      local: true,
      port: 11434,
      listeningOnAll: true,
      shared: false,
      peers: [{ addr: '192.0.2.237', count: 5 }],
    });

    await component.loadDesktopFeatures();
    const line = component.ollamaLanLine()!;
    expect(line).toContain('192.0.2.237 (5)');
    expect(line).toContain('queues behind theirs');
    expect(line).toContain('OLLAMA_HOST=127.0.0.1');

    // Marking the box as a shared host turns the warning into a statement.
    stub.ollamaLanStatus = vi.fn().mockResolvedValue({
      url: 'http://127.0.0.1:11434',
      local: true,
      port: 11434,
      listeningOnAll: true,
      shared: true,
      peers: [{ addr: '192.0.2.237', count: 5 }],
    });
    await component.toggleSharedHost(true);
    expect(stub.ollamaLanStatus).toHaveBeenCalledWith(true);
    expect(component.ollamaLanLine()).toContain('Shared AI host');
    expect(component.ollamaLanLine()).toContain('served first');
  });

  /** A shell bound to this machine only says nothing at all. */
  it('says nothing about an Ollama only this machine can reach', async () => {
    const { component, bridge } = await makeComponent();
    (bridge as unknown as { ollamaLanStatus: unknown }).ollamaLanStatus = vi
      .fn()
      .mockResolvedValue({
        url: 'http://127.0.0.1:11434',
        local: true,
        port: 11434,
        listeningOnAll: false,
        shared: false,
        peers: [],
      });

    await component.loadDesktopFeatures();
    expect(component.ollamaLanLine()).toBeNull();
  });

  it('loadDesktopFeatures() refreshes ffmpeg, autostart, dir and library status', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();

    expect(bridge.ffmpegStatus).toHaveBeenCalled();
    expect(component.ffmpeg()).toEqual({ ffmpeg: 'ffmpeg version 6', ffprobe: 'ffprobe version 6' });
    expect(component.autostartEnabled()).toBe(false);
    expect(component.recordingDir()).toEqual({ path: '/rec', isDefault: true });
    expect(component.sqliteAvailable()).toBe(true);
    // 3 faked rows from listRecent
    expect(component.recordingCount()).toBe(3);
  });

  it('skips all desktop probes when not in the desktop shell', async () => {
    useNativeDesktop(false);
    const { component, bridge } = await makeComponent({ isDesktop: false });
    await component.loadDesktopFeatures();

    expect(bridge.ffmpegStatus).not.toHaveBeenCalled();
    expect(component.ffmpeg()).toBeNull();
    expect(component.sqliteAvailable()).toBeNull();
  });

  it('points the app at another Ollama host and reports whether it answered', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();
    // The field starts on what is in force, resolved by the shell.
    expect(component.ollamaHostDraft()).toBe('http://127.0.0.1:11434');

    component.onOllamaHostInput('192.0.2.237:11434');
    await component.saveOllamaHost();

    expect(bridge.ollamaUrlSet).toHaveBeenCalledWith('192.0.2.237:11434');
    // The shell echoes the endpoint it persisted, and the field shows that.
    expect(component.ollamaHostDraft()).toBe('192.0.2.237:11434');
    expect(component.ollamaHostNotice()).toContain('answered');
    // Reachability is re-probed against the NEW host, not reused from load.
    expect(bridge.ollamaStatus).toHaveBeenCalledTimes(2);
  });

  it('points batch speech-to-text at another machine and reports what answered', async () => {
    const remoteStatus = (overrides: Record<string, unknown>) => ({
      pythonOk: false,
      whisperOk: false,
      interpreter: null,
      venv: '/venv',
      installPhase: 'idle',
      installError: null,
      ...overrides,
    });
    const { component, bridge } = await makeComponent({
      sttStatus: vi.fn().mockResolvedValue(
        remoteStatus({
          remote: {
            url: 'http://gpu-box:8021',
            ready: true,
            model: 'small.en',
            device: 'cuda',
            error: null,
          },
        }),
      ),
    });
    await component.loadDesktopFeatures();
    // Nothing saved yet: the field is empty, meaning "this machine".
    expect(component.sttHostDraft()).toBe('');

    component.onSttHostInput('http://gpu-box:8021');
    await component.saveSttHost();

    expect(bridge.sttUrlSet).toHaveBeenCalledWith('http://gpu-box:8021');
    expect(component.sttHostNotice()).toContain('answered');
    expect(component.sttHostNotice()).toContain('small.en');
    // A host that answers is a working backend even with no local whisper.
    expect(component.stt()?.remote?.ready).toBe(true);
    expect(component.sttHostBusy()).toBe(false);
  });

  it('an unreachable speech-to-text host says why and falls back here', async () => {
    const { component } = await makeComponent({
      sttStatus: vi.fn().mockResolvedValue({
        pythonOk: true,
        whisperOk: true,
        interpreter: 'python3',
        venv: '/venv',
        installPhase: 'idle',
        installError: null,
        remote: {
          url: 'http://gpu-box:8021',
          ready: false,
          model: null,
          device: null,
          error: 'connection refused',
        },
      }),
    });
    await component.loadDesktopFeatures();
    component.onSttHostInput('http://gpu-box:8021');
    await component.saveSttHost();

    expect(component.sttHostNotice()).toContain('No answer');
    expect(component.sttHostNotice()).toContain('connection refused');
  });

  it('clearing the speech-to-text host puts transcription back on this machine', async () => {
    const { component, bridge } = await makeComponent({
      sttUrlGet: vi.fn().mockResolvedValue({
        url: 'http://gpu-box:8021',
        preferred: 'http://gpu-box:8021',
        envUrl: null,
      }),
    });
    await component.loadDesktopFeatures();
    expect(component.sttHostDraft()).toBe('http://gpu-box:8021');

    await component.resetSttHost();

    expect(bridge.sttUrlSet).toHaveBeenCalledWith(null);
    expect(component.sttHostNotice()).toContain('back on this machine');
  });

  it('a rejected host keeps the field usable and shows why', async () => {
    const { component, bridge } = await makeComponent({
      ollamaUrlSet: vi.fn().mockRejectedValue("'ftp://gpu-box' must be http:// or https://"),
    });
    await component.loadDesktopFeatures();
    component.onOllamaHostInput('ftp://gpu-box');
    await component.saveOllamaHost();

    expect(component.ollamaHostNotice()).toContain('http:// or https://');
    expect(component.ollamaHostBusy()).toBe(false);
  });

  it('ollamaStatus() fills the local AI status via loadDesktopFeatures', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();

    expect(bridge.ollamaStatus).toHaveBeenCalled();
    expect(component.ollama()?.modelInstalled).toBe(true);
  });

  it('opens the Ollama crash drawer lazily and shows the flash-attention remedy', async () => {
    const { component, bridge, fixture } = await makeComponent({
      ollamaCrashLog: vi.fn().mockResolvedValue([
        {
          at: '2026-10-20 18:57:05',
          model: 'qwen3.5:latest',
          reason:
            'llama-server crashed in the CUDA flash-attention kernel (shared object initialization failed)',
          flashAttention: true,
        },
        {
          at: '2026-10-20 07:59:26',
          model: 'ornith:latest',
          reason: 'llama-server reported out-of-memory during startup',
          flashAttention: false,
        },
      ]),
    });
    await component.loadDesktopFeatures();
    // Reading a log on page load would be a tax on every About visit.
    expect(bridge.ollamaCrashLog).not.toHaveBeenCalled();

    // The Ollama block lives on the Connection tab (About is the default).
    component.activeTab.set('connection');
    await component.toggleOllamaCrashes();
    fixture.detectChanges();

    expect(bridge.ollamaCrashLog).toHaveBeenCalledTimes(1);
    expect(component.ollamaCrashes().length).toBe(2);
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Recent Ollama crashes');
    expect(text).toContain('qwen3.5:latest');
    expect(text).toContain('out-of-memory');
    expect(text).toContain('OLLAMA_FLASH_ATTENTION=0');

    // Closing does not re-read the log.
    await component.toggleOllamaCrashes();
    expect(bridge.ollamaCrashLog).toHaveBeenCalledTimes(1);
  });

  it('toggleModelFit() reads the hardware report on open and renders the picks', async () => {
    const { component, bridge, fixture } = await makeComponent({
      ollamaModelFit: vi.fn().mockResolvedValue({
        hardware: {
          gpus: [
            {
              name: 'NVIDIA GeForce RTX 5050 Laptop GPU',
              vramMb: 8151,
              unified: false,
              source: 'nvidia-smi',
            },
          ],
          ramMb: 16384,
          backend: 'cuda',
        },
        budgetMb: 7127,
        totalMb: 8151,
        configured: 'qwen3.5',
        models: [
          {
            name: 'llava:7b',
            sizeMb: 4600,
            paramsB: 7,
            quant: 'Q4_0',
            context: 4096,
            capabilities: ['completion', 'vision'],
            installed: true,
            loaded: false,
            loadedVramMb: null,
            kvBytesPerToken: null,
            capNote:
              "llava:7b is 7B — over this machine's 4.5B CPU cap, so it fits in RAM " +
              'and still decodes far slower than real time while captures and ' +
              'transcription share the cores. Nothing smaller in llava is installed, ' +
              'but gemma3:4b (4B, 3.0 GB) can do the same job inside that budget.',
          },
        ],
        picks: [
          {
            task: 'analysis',
            label: 'Recording summary, tags, capture diagnosis',
            model: 'ornith:latest',
            fits: true,
            estimateMb: 6174,
            reason: '9B Q4_K_M - 6.0 GB of 7.0 GB budget at 16k context',
          },
          {
            task: 'vision',
            label: 'Thumbnail pick & caption',
            model: 'bonsai-2:latest',
            fits: true,
            estimateMb: 3488,
            reason: '9B Q2_0 - 3.4 GB of 7.0 GB budget at 16k context',
          },
        ],
        notes: [
          'qwen3.5 is loaded with 9.5 GB in VRAM on a 8.0 GB card - it is already running partly in shared memory.',
        ],
      }),
    });
    await component.loadDesktopFeatures();
    // A hardware probe on every About visit would be a tax; read on open.
    expect(bridge.ollamaModelFit).not.toHaveBeenCalled();

    component.activeTab.set('connection');
    await component.toggleModelFit();
    fixture.detectChanges();

    expect(bridge.ollamaModelFit).toHaveBeenCalledTimes(1);
    expect(component.modelFit()?.picks.length).toBe(2);
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Model fit for this machine');
    expect(text).toContain('RTX 5050');
    expect(text).toContain('ornith:latest');
    expect(text).toContain('shared memory');
    // The CPU-cap sentence rides the MODEL row it is about, and it names a
    // model that can do the same job rather than leaving a dead end.
    expect(text).toContain("llava:7b is 7B — over this machine's 4.5B CPU cap");
    expect(text).toContain('gemma3:4b (4B, 3.0 GB) can do the same job');
  });

  /// The shelf is ordered by what a tag can DO here, not by its name: the tags
  /// a job already picks lead, then anything else the box can run (the resident
  /// one first, since switching to it costs no load), then the tags it is too
  /// slow for — each of those carrying its own remedy.
  it('shelves the models best-first: picked, runnable, then too slow', async () => {
    const { component } = await makeComponent({});
    const model = (name: string, paramsB: number, extra: Record<string, unknown> = {}) => ({
      name,
      sizeMb: paramsB * 700,
      paramsB,
      quant: 'Q4_K_M',
      context: 8192,
      capabilities: ['completion'],
      installed: true,
      loaded: false,
      loadedVramMb: null,
      kvBytesPerToken: null,
      capNote: null,
      ...extra,
    });
    const fit = {
      hardware: { gpus: [], ramMb: 15872, backend: 'cpu' },
      budgetMb: 9000,
      totalMb: 9000,
      configured: null,
      notes: [],
      picks: [
        {
          task: 'analysis',
          label: 'Recording summary, tags, capture diagnosis',
          model: 'qwen3:4b',
          installed: true,
          fits: true,
          estimateMb: 3000,
          reason: 'fits',
        },
      ],
      models: [
        model('llava:7b', 7, { capNote: 'over the cap — use gemma3:4b instead' }),
        model('mistral:7b', 7),
        model('llama3.2:3b', 3.2, { loaded: true }),
        model('qwen3:4b', 4),
        // A registry candidate is a download, not a shelf.
        model('gemma3:27b', 27, { installed: false }),
      ],
    };

    const order = component
      .shelfModels(fit as unknown as Parameters<typeof component.shelfModels>[0])
      .map((m) => m.name);
    expect(order).toEqual([
      // A job already picks it: worth switching to by definition.
      'qwen3:4b',
      // Runnable, and Ollama has it RESIDENT — the cheapest switch there is.
      'llama3.2:3b',
      // Runnable, but bigger, so it sits behind the loaded one.
      'mistral:7b',
      // Too slow for this box: last, with the note that says what to use.
      'llava:7b',
    ]);
  });

  /// Switching a model is not free here — every switch is a fresh
  /// llama-server load (measured 433 s on the bench while another generation
  /// held the GPU) — so a row says what that cost the LAST time this machine
  /// paid it, and says nothing at all when it never has.
  it('says what switching to a tag would cost, once it has been measured', async () => {
    const { component } = await makeComponent({});
    const row = (extra: Record<string, unknown>) =>
      ({
        name: 'probe:1b',
        sizeMb: 1_000,
        paramsB: 1,
        quant: 'Q4_K_M',
        context: 8192,
        capabilities: ['completion'],
        installed: true,
        loaded: false,
        loadedVramMb: null,
        kvBytesPerToken: null,
        capNote: null,
        lastLoadMs: null,
        lastLoadAtMs: null,
        ...extra,
      }) as unknown as Parameters<typeof component.loadHint>[0];

    // Resident: nothing to say, the row already reads "loaded now".
    expect(component.loadHint(row({ loaded: true, lastLoadMs: 433_000 }))).toBe('');
    // Never loaded on this box: no number, not a zero.
    expect(component.loadHint(row({ lastLoadMs: null }))).toBe('');
    expect(
      component.loadHint(row({ lastLoadMs: 43_000, lastLoadAtMs: Date.now() - 3 * 86_400_000 })),
    ).toBe(' · switching costs a load — last one took 43 s (3 days ago)');
    expect(component.loadHint(row({ lastLoadMs: 1_500 }))).toBe(
      ' · switching costs a load — last one took 1.5 s',
    );
  });

  /// The routing rows name the model each JOB will use, so the same measurement
  /// prices the switch there too. The routing read is a pure lookup and cannot
  /// know residency, so the row reports the cost of loading that tag — and says
  /// nothing for a tag this box never loaded.
  it("prices a job's model in the routing rows, from the same measurement", async () => {
    const { component } = await makeComponent({});
    const row = (extra: Record<string, unknown>) =>
      ({
        task: 'analysis',
        label: 'Recording summary',
        model: 'probe:1b',
        source: 'fit',
        pinned: null,
        ...extra,
      }) as unknown as Parameters<typeof component.routingLoadHint>[0];

    expect(
      component.routingLoadHint(
        row({ lastLoadMs: 43_000, lastLoadAtMs: Date.now() - 3 * 86_400_000 }),
      ),
    ).toBe(' · last load took 43 s (3 days ago)');
    expect(component.routingLoadHint(row({ lastLoadMs: 1_500 }))).toBe(
      ' · last load took 1.5 s',
    );
    // Never loaded here: no number, not a zero.
    expect(component.routingLoadHint(row({ lastLoadMs: null }))).toBe('');
    expect(component.routingLoadHint(row({}))).toBe('');
  });

  // A pin is not free: it loads a second tag, and the jobs still on the shared
  // model reload after it on a box that keeps one model resident.
  it('says which jobs reload after a pinned model', async () => {
    const { component } = await makeComponent();
    const row = (extra: Record<string, unknown>) =>
      ({
        task: 'chapters',
        label: 'Chapter markers',
        model: 'qwen3:4b',
        source: 'task',
        pinned: 'qwen3:4b',
        ...extra,
      }) as never;

    component.ollamaModel.set({
      model: 'llama3.2:3b',
      preferred: null,
      routing: [
        {
          task: 'analysis',
          label: 'Recording summary, tags, briefings, capture diagnosis',
          model: 'llama3.2:3b',
          source: 'fit',
          pinned: null,
        },
        { task: 'tools', label: 'MCP tool chat', model: 'llama3.2:3b', source: 'fit', pinned: null },
        {
          task: 'embedding',
          label: 'Transcript semantic search',
          model: 'nomic-embed-text',
          source: 'fit',
          pinned: null,
        },
        {
          task: 'chapters',
          label: 'Chapter markers',
          model: 'qwen3:4b',
          source: 'task',
          pinned: 'qwen3:4b',
        },
      ],
    } as never);

    expect(component.routingPinCost(row({}))).toBe(
      ' · pinned away from llama3.2:3b: Recording summary, MCP tool chat +1 reload after it',
    );
    // With the fit report read, the row also says whether the two tags can be
    // resident TOGETHER — the same pin, two different costs.
    component.modelFit.set({
      budgetMb: 4096,
      models: [
        { name: 'qwen3:4b', sizeMb: 2500, installed: true },
        { name: 'llama3.2:3b', sizeMb: 2000, installed: true },
      ],
    } as never);
    expect(component.routingPinCost(row({}))).toBe(
      ' · qwen3:4b and llama3.2:3b do not fit together here (4.4 GB of 4.0 GB), so the pin evicts llama3.2:3b: Recording summary, MCP tool chat +1 reload after it',
    );
    // A budget that holds both keeps the plain wording: the pin still costs a
    // load, but it evicts nobody.
    component.modelFit.update(
      (fit) =>
        ({
          ...fit!,
          budgetMb: 8192,
          models: fit!.models.map((model) => ({ ...model, sizeMb: 1500 })),
        }) as never,
    );
    expect(component.routingPinCost(row({}))).toBe(
      ' · pinned away from llama3.2:3b: Recording summary, MCP tool chat +1 reload after it',
    );
    // A tag the report does not list is not priced as free — the plain
    // wording stands rather than an invented eviction.
    component.modelFit.set({ budgetMb: 1024, models: [] } as never);
    expect(component.routingPinCost(row({}))).toBe(
      ' · pinned away from llama3.2:3b: Recording summary, MCP tool chat +1 reload after it',
    );
    component.modelFit.set(null);
    // No pin, or a pin that IS the shared model, adds nothing.
    expect(component.routingPinCost(row({ pinned: null }))).toBe('');
    expect(component.routingPinCost(row({ pinned: 'llama3.2:3b' }))).toBe('');
  });

  /// The shelf and the per-job rows are ONE picture: a tag with jobs is not
  /// "another model to try", it is the tag those jobs already run on — which is
  /// why the shelf leads with it.
  it('says which jobs already run on a shelved model', async () => {
    const { component } = await makeComponent();
    const choice = (routing: unknown[]) =>
      ({ model: 'probe:1b', preferred: null, routing }) as never;

    component.ollamaModel.set(
      choice([
        { task: 'a', label: 'Analysis', model: 'probe:1b', source: 'fit', pinned: null },
      ]),
    );
    expect(component.shelfJobs('probe:1b')).toEqual(['Analysis']);
    expect(component.shelfJobsHint('probe:1b')).toBe(' · serves Analysis');

    // A row wraps at two names and counts the rest.
    component.ollamaModel.set(
      choice([
        { task: 'a', label: 'Analysis', model: 'probe:1b', source: 'fit', pinned: null },
        { task: 'b', label: 'Chapters', model: 'probe:1b', source: 'fit', pinned: null },
        { task: 'c', label: 'Tools', model: 'probe:1b', source: 'fit', pinned: null },
      ]),
    );
    expect(component.shelfJobsHint('probe:1b')).toBe(' · serves Analysis, Chapters +1');

    // A tag no job uses says nothing rather than "serves nothing".
    expect(component.shelfJobsHint('mistral:7b')).toBe('');
  });

  /// One app-wide model, chosen here and persisted by the shell (every AI
  /// task follows it); a registry download is one click from the fit rows.
  it('picks the app-wide AI model and can download a recommendation', async () => {
    const setModel = vi
      .fn()
      .mockImplementation(async (model: string | null) => ({
        model: model || 'qwen3.5',
        preferred: model,
      }));
    const pullModel = vi.fn().mockResolvedValue('success');
    const { component, fixture } = await makeComponent({
      // The shell returns what it persisted; model this so a concurrent
      // status read cannot look like the choice was lost.
      ollamaModelGet: vi.fn().mockResolvedValue({
        model: 'ornith:latest',
        preferred: 'ornith:latest',
        routing: [
          { task: 'analysis', label: 'Recording summary', model: 'ornith:latest', source: 'choice' },
          { task: 'embedding', label: 'Transcript semantic search', model: 'nomic-embed-text', source: 'fit' },
        ],
      }),
      ollamaModelSet: setModel,
      ollamaPullModel: pullModel,
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('AI model');

    await component.setOllamaModel('ornith:latest');
    expect(setModel).toHaveBeenCalledWith('ornith:latest');
    expect(component.ollamaNotice()).toContain('ornith:latest');
    // The picker offers the persisted choice.
    expect(component.ollamaModelOptions()).toContain('ornith:latest');
    // Every job's actual model is its own row: a pin covers what it can serve,
    // the embedding job keeps its own specialist.
    const rows = component.routingRows();
    expect(rows.find((r) => r.task === 'analysis')?.model).toBe('ornith:latest');
    expect(rows.find((r) => r.task === 'embedding')?.model).toBe('nomic-embed-text');
    expect(fixture.nativeElement.textContent).toContain('Transcript semantic search');

    // Clearing the choice goes back to the automatic/env model.
    await component.setOllamaModel('');
    expect(setModel).toHaveBeenLastCalledWith(null);

    // A fit row that is not installed downloads before it is used.
    await component.applyFitPick({
      task: 'embedding',
      label: 'Transcript semantic search',
      model: 'mxbai-embed-large',
      installed: false,
      fits: true,
      estimateMb: 700,
      reason: 'not installed: 0.7 GB download',
    });
    expect(pullModel).toHaveBeenCalledWith('mxbai-embed-large');
  });

  /// A per-task pin is the narrow instruction: one job takes another model
  /// while the app-wide choice (and every other job) stays put.
  it('pins one AI task without changing the app-wide model', async () => {
    // The shell is stateful: it returns whatever it persisted. A late status
    // read therefore cannot look like the pin was lost.
    type Routing = {
      task: string;
      label: string;
      model: string;
      source: 'task' | 'choice' | 'fit' | 'default';
      pinned: string | null;
    };
    let state: { model: string; preferred: string | null; routing: Routing[] } = {
      model: 'ornith:latest',
      preferred: 'ornith:latest',
      routing: [
        { task: 'chapters', label: 'Podcast chapters', model: 'ornith:latest', source: 'choice', pinned: null },
        { task: 'vision', label: 'Thumbnail pick & caption', model: 'bonsai-2', source: 'fit', pinned: null },
      ],
    };
    const pinTask = vi.fn().mockImplementation(async (task: string, model: string | null) => {
      state = {
        ...state,
        routing: state.routing.map((row) =>
          row.task === task
            ? {
                ...row,
                model: model || 'ornith:latest',
                source: model ? 'task' : 'choice',
                pinned: model,
              }
            : row,
        ),
      };
      return state;
    });
    const { component, fixture } = await makeComponent({
      ollamaModelGet: vi.fn(async () => state),
      ollamaTaskModelSet: pinTask,
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const row = component.routingRows().find((r) => r.task === 'chapters')!;
    await component.setTaskModel(row, 'llama3.3:70b');
    expect(pinTask).toHaveBeenCalledWith('chapters', 'llama3.3:70b');
    expect(
      component.ollamaModel()?.routing.find((r) => r.task === 'chapters')?.pinned,
    ).toBe('llama3.3:70b');
    expect(component.ollamaNotice()).toContain('Podcast chapters now uses llama3.3:70b');
    // The app-wide pick is untouched by a per-task pin, and the other job keeps
    // its own model.
    expect(component.ollamaModel()?.preferred).toBe('ornith:latest');
    expect(component.ollamaModel()?.routing.find((r) => r.task === 'vision')?.model).toBe('bonsai-2');

    // Clearing the pin returns that task to the app-wide model.
    await component.setTaskModel(row, '');
    expect(pinTask).toHaveBeenLastCalledWith('chapters', null);
    expect(component.ollamaNotice()).toContain('follows the app-wide model again');
  });

  /// The one-choice row must say who is NOT on it: a fallback is a second model
  /// loaded beside the first, and the row is the only place that is answered
  /// before a load shows up as a slow turn.
  it('names the text jobs that are on a model of their own', async () => {
    const { component } = await makeComponent({});
    component.ollamaModel.set({
      model: 'llama3.2:3b',
      preferred: 'llama3.2:3b',
      routing: [
        { task: 'live', label: 'Live caption summary / classify / ask', model: 'llama3.2:3b', source: 'choice', pinned: 'llama3.2:3b' },
        { task: 'analysis', label: 'Recording summary, tags, briefings, capture diagnosis', model: 'llama3.2:3b', source: 'choice', pinned: 'llama3.2:3b' },
        // Pinned to the group's model but RESOLVED to another one: this machine
        // refused the pin for that job, which is exactly a fallback.
        { task: 'chapters', label: 'Podcast chapters (JSON over a transcript digest)', model: 'qwen3:4b', source: 'task', pinned: 'llama3.2:3b' },
        { task: 'tools', label: 'MCP tool chat', model: 'llama3.2:3b', source: 'choice', pinned: 'llama3.2:3b' },
        { task: 'vision', label: 'Thumbnail pick & caption', model: 'gemma3:4b', source: 'fit', pinned: null },
      ],
    } as never);

    expect(component.routingGroupFallbacks(component.routingGroups()[0])).toBe(
      'On its own model: Podcast chapters (qwen3:4b) — the text model here cannot run that job.',
    );

    // A group that agrees says nothing; nor does a job that IS its own choice.
    component.ollamaModel.update(
      (choice) =>
        ({
          ...choice!,
          routing: choice!.routing.map((row) =>
            row.task === 'chapters' ? { ...row, model: 'llama3.2:3b' } : row,
          ),
        }) as never,
    );
    expect(component.routingGroupFallbacks(component.routingGroups()[0])).toBe('');
    expect(component.routingGroupFallbacks(component.routingGroups()[1])).toBe('');
  });

  it('reports the artwork cache size and clears it on request', async () => {
    const clear = vi.fn().mockResolvedValue({
      entries: 0,
      bytes: 0,
      limitBytes: 400_000_000,
      ttlDays: 30,
    });
    const { component, fixture } = await makeComponent({ artworkCacheClear: clear });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Artwork cache');
    expect(component.artworkCacheSummary()).toBe('42 images · 3.4 MB of 400 MB');

    await component.clearArtworkCache();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(component.artworkCacheSummary()).toBe('0 images · 0.0 MB of 400 MB');
    expect(component.artworkCacheNotice()).toContain('cleared');
  });

  // A picture that stopped on its own is the one thing a closed tab leaves
  // behind: the session is already gone from the list above, so this row is the
  // explanation — and it is a diagnostic, so a person can forget it once read.
  it('lists the streams it stopped and clears the record on request', async () => {
    const clear = vi.fn().mockResolvedValue(1);
    const { component, fixture } = await makeComponent({ freedViewsClear: clear });
    component.activeTab.set('tuners');
    fixture.detectChanges();

    await component.toggleMediaHealth();
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('.status-stopped-streams') as HTMLElement | null;
    expect(row?.textContent).toContain('Stopped streams');
    expect(row?.textContent).toContain('Freed View Probe');
    expect(row?.textContent).toContain('(TS)');

    const button = row!.querySelector('button') as HTMLButtonElement;
    expect(button.textContent).toContain('Clear');
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(clear).toHaveBeenCalledTimes(1);
    expect(component.mediaHealth()?.idleViewsFreed).toEqual([]);
    expect(component.freedViewsNotice()).toBe('cleared 1 stopped stream');
    const after = fixture.nativeElement.querySelector('.status-stopped-streams') as HTMLElement;
    expect(after.textContent).toContain('none');
    expect(after.textContent).not.toContain('Freed View Probe');
  });

  // A shell with no such command must not make the page claim the record is
  // gone: the file is still there and a reopen would list it again.
  it('keeps the record when the shell cannot clear it', async () => {
    const { component, fixture } = await makeComponent({
      freedViewsClear: vi.fn().mockResolvedValue(null),
    });
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    await component.clearFreedViews();
    fixture.detectChanges();
    expect(component.freedViewsNotice()).toContain('cannot clear');
    expect(component.mediaHealth()?.idleViewsFreed?.length).toBe(1);
  });

  // A deploy replaces the binary, and dpkg stops the unit doing it: an airing
  // in flight is cut, and the app resumes it so smoothly that nothing else on
  // the box ever mentions it. The drawer is where "did that update cut my
  // recording?" is answered, one sentence per deploy.
  it('names what the last deploys did to a recording', async () => {
    const { component, fixture } = await makeComponent();
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.status-deploy-cuts') as HTMLElement;
    expect(row.textContent).toContain('Deploy record');
    const items = Array.from(
      fixture.nativeElement.querySelectorAll('.deploy-cut-list .repairs-item'),
    ) as HTMLElement[];
    expect(items.length).toBe(3);
    // Newest first, and each outcome says what it did — the shows are the app's
    // own naming, not a count nobody can act on.
    expect(items[0].textContent).toContain('0.2.387');
    expect(items[0].textContent).toContain(
      'cut 2 recordings: Bull (ION) — ends 18:00, Law & Order (BBC America) — ends 18:00',
    );
    expect(items[1].textContent).toContain(
      'waited 130s for Blue Bloods (WXYZ) — ends 19:00 to finish',
    );
    // A quiet deploy is an entry, not silence: that is what keeps an empty
    // record meaning "this box has not been deployed".
    expect(items[2].textContent).toContain('no recording in flight — nothing was cut');
    // And the entry points at the file that cut became: the library holds ONE
    // row for an airing the app rejoined, which nothing else on the box says.
    expect(items[0].textContent).toContain(
      'the capture it cut is in the library: Bull — one file made of 3 parts',
    );
    expect(items[1].textContent).not.toContain('the capture it cut is in the library');
  });

  // The library used to mark these on each show tile; a deploy mark belongs in
  // the record, where the question "what did that update cut?" is asked.
  it('lists the captures an update began mid-programme', async () => {
    const { component, fixture } = await makeComponent();
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.status-cut-captures') as HTMLElement;
    expect(row.textContent).toContain('Resumed captures');
    const items = Array.from(
      fixture.nativeElement.querySelectorAll('.cut-capture-list .repairs-item'),
    ) as HTMLElement[];
    expect(items.length).toBe(1);
    expect(items[0].textContent).toContain('Bull');
    expect(items[0].textContent).toContain('0.2.387 cut this airing');
    expect(items[0].textContent).toContain('one file made of 3 parts');
  });

  it('says a deploy record is empty only when no deploy has run', async () => {
    const { component, fixture } = await makeComponent({
      deployCuts: vi.fn().mockResolvedValue([]),
    });
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.status-deploy-cuts') as HTMLElement;
    expect(row.textContent).toContain('none');
    expect(row.textContent).toContain('no deploy has run here since this record existed');
    expect(fixture.nativeElement.querySelector('.deploy-cut-list')).toBeNull();
  });

  // The cut record answers "did that update cut a recording?"; this answers
  // "which builds has this box run?", which is what a version in a support
  // conversation asks — and the only trace of a deploy that cut nothing.
  it('lists the builds this box has run, newest first', async () => {
    const { component, fixture } = await makeComponent();
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.status-deploy-versions') as HTMLElement;
    expect(row.textContent).toContain('Deploy versions');
    const items = Array.from(
      fixture.nativeElement.querySelectorAll('.deploy-version-list .repairs-item'),
    ) as HTMLElement[];
    expect(items.length).toBe(2);
    expect(items[0].textContent).toContain('0.2.503');
    expect(items[0].textContent).toContain('783e166');
    expect(items[1].textContent).toContain('0.2.502');
  });

  // An older shell cannot answer the command: the row is absent rather than
  // reporting an empty ledger on a box that has obviously been deployed.
  it('omits the version ledger on a shell that cannot answer it', async () => {
    const { component, fixture } = await makeComponent({
      deployVersions: vi.fn().mockResolvedValue(null),
    });
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.status-deploy-versions')).toBeNull();
  });

  // An empty ledger is a real answer: no deploy has written one here yet.
  it('says the version ledger is empty only when no deploy has recorded one', async () => {
    const { component, fixture } = await makeComponent({
      deployVersions: vi.fn().mockResolvedValue([]),
    });
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.status-deploy-versions') as HTMLElement;
    expect(row.textContent).toContain('none');
    expect(row.textContent).toContain('no deploy has recorded a version here yet');
    expect(fixture.nativeElement.querySelector('.deploy-version-list')).toBeNull();
  });

  // A cut record says what a deploy did; the running build says whether that
  // deploy is still the one on the box. A version NEWER than the running build
  // is a rollback, and neither record states that on its own.
  it('places a deploy entry against the build running now', async () => {
    const { component } = await makeComponent();
    const cut = (version: string) => ({ version }) as never;
    // The ledger and the running build are read together, when the drawer opens.
    await component.refreshDeployVersions();
    expect(component.cutStanding(cut('0.2.503'))).toBe('installed now');
    expect(component.cutStanding(cut('0.2.506'))).toBe('newer than the build running now');
    // Ordinary history says nothing.
    expect(component.cutStanding(cut('0.2.499'))).toBe('');

    // An entry the ledger does not know is named as such — but only when the
    // shell answered the ledger read at all.
    await component.refreshDeployVersions();
    expect(component.cutInLedger(cut('0.2.502'))).toBe(true);
    expect(component.cutInLedger(cut('0.2.401'))).toBe(false);
    expect(component.ledgerAnswered()).toBe(true);
  });

  it('names a rollback the deploy record cannot state on its own', async () => {
    const { component, fixture } = await makeComponent({
      appVersion: vi.fn().mockResolvedValue('0.2.503'),
      deployVersions: vi.fn().mockResolvedValue([
        { version: '0.2.506', commit: 'aaaaaaa', atMs: Date.now() - 60 * 60_000 },
        { version: '0.2.503', commit: 'bbbbbbb', atMs: Date.now() - 26 * 60 * 60_000 },
      ]),
    });
    component.activeTab.set('tuners');
    fixture.detectChanges();
    await component.toggleMediaHealth();
    fixture.detectChanges();

    expect(component.rollbackNote()).toBe(
      'this box has run 0.2.506 — an older build is installed now (rolled back?)',
    );
    expect(fixture.nativeElement.textContent).toContain('rolled back?');
  });

  it('says nothing about a rollback when the running build is the newest', async () => {
    const { component } = await makeComponent();
    component.activeTab.set('tuners');
    await component.toggleMediaHealth();
    expect(component.rollbackNote()).toBe('');
  });

  // The shelf's load cost is already on the row; this names the jobs that would
  // sit behind it, so "switch to this" is priced in the user's own terms.
  it('says which jobs would wait for a shelf tag to load', async () => {
    const { component } = await makeComponent();
    component.ollamaModel.set({
      model: 'qwen3.5',
      preferred: null,
      routing: [
        {
          task: 'analysis',
          label: 'Recording summary, tags, briefings, capture diagnosis',
          model: 'qwen3.5',
          source: 'fit',
          pinned: null,
        },
        { task: 'tools', label: 'MCP tool chat', model: 'qwen3:4b', source: 'fit', pinned: null },
        {
          task: 'embedding',
          label: 'Transcript semantic search',
          model: 'nomic-embed-text',
          source: 'fit',
          pinned: null,
        },
      ],
    } as never);

    const tag = (extra: Record<string, unknown> = {}) =>
      ({
        name: 'mistral:7b',
        sizeMb: 4_000,
        paramsB: 7,
        quant: 'Q4_K_M',
        context: 8192,
        capabilities: ['completion', 'tools'],
        installed: true,
        loaded: false,
        loadedVramMb: null,
        kvBytesPerToken: null,
        capNote: null,
        lastLoadMs: 5_600,
        lastLoadAtMs: null,
        ...extra,
      }) as unknown as Parameters<typeof component.shelfWaitHint>[0];

    expect(component.shelfWaitHint(tag())).toBe(
      ' · Recording summary, MCP tool chat would wait for that load',
    );
    // Resident: nobody waits. Never loaded: nothing measured to promise.
    expect(component.shelfWaitHint(tag({ loaded: true }))).toBe('');
    expect(component.shelfWaitHint(tag({ lastLoadMs: null }))).toBe('');
    // A tag that cannot do the job does not make it wait.
    expect(component.shelfWaitHint(tag({ capabilities: ['embedding'] }))).toBe(
      ' · Transcript semantic search would wait for that load',
    );
  });

  // The rows of an `unknown` entry are the last look that could ask, so the
  // sentence must not present them as this deploy's own finding.
  it('words a deploy that could not ask, and a long list, in one readable line', async () => {
    const { component } = await makeComponent();
    expect(
      component.deployCutSentence({
        atMs: 1,
        host: 'media-box',
        version: '0.2.390',
        unit: 'thedorey-headless',
        outcome: 'unknown',
        waitedSecs: 0,
        recordings: ['Bull (ION) — ends 18:00'],
      }),
    ).toBe('could not ask what was recording — the last look said Bull (ION) — ends 18:00');
    expect(
      component.deployCutSentence({
        atMs: 1,
        host: 'media-box',
        version: '0.2.390',
        unit: 'thedorey-headless',
        outcome: 'cut',
        waitedSecs: 0,
        recordings: ['A', 'B', 'C', 'D'],
      }),
    ).toBe('cut 4 recordings: A, B and 2 more');
  });

  // The header chip for a repair fades after ten minutes, and the pass runs
  // with nobody watching — About is the record that survives the restart.
  it('lists the partial captures the recovery pass repaired on its own', async () => {
    const { component, fixture } = await makeComponent();
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(component.repairs().length).toBe(1);
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Recent repairs');
    expect(text).toContain('Bull');
    expect(text).toContain('21 min of video for a 60 min window');
    // The note counts the minutes; the rules' sentence says what stopped the
    // recorder, which is the answer a repaired partial otherwise never gets
    // (the pass runs with nobody watching and writes no post-mortem).
    expect(text).toContain('This capture is a PARTIAL of its airing');
    expect(fixture.nativeElement.querySelectorAll('.repairs-list .repairs-cause').length).toBe(1);
    expect(text).toContain('3 h ago');
    // It is the pass's log, not a live count: nothing here ACTS on the record.
    // The one button a row may carry is a link to the library, which changes
    // nothing — the repair itself is the pass's, never a press.
    expect(
      fixture.nativeElement.querySelectorAll('.repairs-list button:not(.repairs-open)'),
    ).toHaveLength(0);
  });

  // The process that wrote an entry has been restarted by a deploy since, so the
  // build and the unit on the row are the only things that date the pass — and an
  // entry written before the fields existed must not grow an empty line.
  it('names the build and unit that made a repair, and only where an entry has them', async () => {
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockResolvedValue([
        {
          atMs: Date.now() - 3 * 3_600_000,
          title: 'Bull',
          file: '/rec/Bull.mp4',
          note: 'capture ended early — 21 min of video for a 60 min window',
          cause: null,
          version: '0.2.682',
          unit: 'thedorey-headless.service',
        },
        {
          atMs: Date.now() - 4 * 3_600_000,
          title: 'Older capture',
          file: '/rec/Older.mp4',
          note: 'capture ended early — 10 min of video for a 30 min window',
          cause: null,
        },
      ]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const builds = fixture.nativeElement.querySelectorAll('.repairs-list .repairs-build');
    expect(builds.length, 'one entry carries a build, the older one predates the field').toBe(1);
    expect(builds[0].textContent).toContain('0.2.682');
    expect(builds[0].textContent).toContain('thedorey-headless.service');

    // The row opens the library on the show it repaired: the pass marked that
    // capture failed and rebooked the airing, so the library is where what is
    // left of it is — a record that names a show and cannot show it is a dead
    // end at ten feet.
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const open = fixture.nativeElement.querySelector(
      '.repairs-list .repairs-open',
    ) as HTMLButtonElement | null;
    expect(open, 'the row can be opened in the library').toBeTruthy();
    open!.click();
    expect(navigate).toHaveBeenCalledWith(['/iptv/recordings'], {
      queryParams: { show: 'Bull' },
    });
  });

  // The question that starts most of these is about ONE show: a series whose feed
  // is cut every night fills the log with the same name, and sixteen rows of it
  // read as sixteen separate incidents. The counts say which shows those are and
  // the picker narrows the record to one.
  it('narrows the repair record to one show, and says how many came from it', async () => {
    const entry = (title: string, file: string, atMs: number) => ({
      atMs,
      title,
      file,
      note: 'capture ended early — 21 min of video for a 60 min window',
      cause: null,
      version: '0.2.684',
    });
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockResolvedValue([
        entry('Bull', '/rec/Bull-1.mp4', Date.now() - 60_000),
        entry('Bull', '/rec/Bull-2.mp4', Date.now() - 3_600_000),
        entry('NCIS', '/rec/NCIS.mp4', Date.now() - 7_200_000),
      ]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const select = fixture.nativeElement.querySelector(
      '#repairs-show-filter',
    ) as HTMLSelectElement | null;
    expect(select, 'two shows in the record can be told apart').toBeTruthy();
    expect([...select!.options].map((option) => option.textContent?.trim())).toEqual([
      'all shows (3)',
      'Bull (2)',
      'NCIS (1)',
    ]);
    expect(fixture.nativeElement.querySelectorAll('.repairs-list .repairs-item')).toHaveLength(3);

    select!.value = 'Bull';
    select!.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const items = fixture.nativeElement.querySelectorAll('.repairs-list .repairs-item');
    expect(items).toHaveLength(2);
    expect(
      [...items].map((item: HTMLElement) => item.querySelector('.repairs-show')?.textContent),
    ).toEqual(['Bull', 'Bull']);
    expect(fixture.nativeElement.querySelector('.repairs-filtered').textContent).toContain(
      '2 of 3 repair(s) came from Bull',
    );
  });

  // A bad night cuts several airings, so the window is how they read as one
  // night instead of as rows among fifty — and each window is counted from the
  // log before it is pressed.
  it('narrows the repair record to a window, and says which one it is showing', async () => {
    const now = Date.now();
    const entry = (title: string, file: string, atMs: number) => ({
      atMs,
      title,
      file,
      note: 'capture ended early — 21 min of video for a 60 min window',
      cause: null,
      version: '0.2.688',
    });
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockResolvedValue([
        entry('Bull', '/rec/Bull-last-night.mp4', now - 3_600_000),
        entry('NCIS', '/rec/NCIS-3d.mp4', now - 3 * 86_400_000),
        entry('Bull', '/rec/Bull-20d.mp4', now - 20 * 86_400_000),
      ]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const select = fixture.nativeElement.querySelector(
      '#repairs-window-filter',
    ) as HTMLSelectElement | null;
    expect(select, 'the record spans weeks, so the window is offered').toBeTruthy();
    expect([...select!.options].map((option) => option.textContent?.trim())).toEqual([
      'any time (3)',
      'last 24 h (1)',
      'last 7 days (2)',
      'last 30 days (3)',
    ]);

    select!.value = '24';
    select!.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('.repairs-list .repairs-item')).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('.repairs-filtered').textContent).toContain(
      '1 of 3 repair(s) in the last 24 h.',
    );

    // Both narrowings at once read as ONE sentence, not two counts.
    select!.value = '168';
    select!.dispatchEvent(new Event('change'));
    component.repairFilter.set('Bull');
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('.repairs-list .repairs-item')).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('.repairs-filtered').textContent).toContain(
      '1 of 3 repair(s) came from Bull in the last 7 days.',
    );
  });

  // A show cut every night is a hundred rows of one name, and a newest-first
  // list cannot say "every night": the bars and the run in the sentence can.
  it('draws the repair record per day and names a run of nights', async () => {
    // Local noon on each day, so a test running near midnight still lands the
    // entries on the calendar days it names.
    const noon = (offsetDays: number): number => {
      const date = new Date();
      date.setDate(date.getDate() + offsetDays);
      date.setHours(12, 0, 0, 0);
      return date.getTime();
    };
    const entry = (title: string, file: string, atMs: number) => ({
      atMs,
      title,
      file,
      note: 'capture ended early — 21 min of video for a 60 min window',
      cause: null,
      version: '0.2.690',
    });
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockResolvedValue([
        entry('Bull', '/rec/Bull-today.mp4', noon(0)),
        entry('Bull', '/rec/Bull-1d.mp4', noon(-1)),
        entry('Bull', '/rec/Bull-2d.mp4', noon(-2)),
        entry('NCIS', '/rec/NCIS-20d.mp4', noon(-20)),
      ]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    // Fourteen days, a bar each: the three nights are bars, and the twenty-day
    // old repair is outside the window rather than in the first bar.
    const bars = fixture.nativeElement.querySelectorAll('.repairs-trend-bar');
    expect(bars).toHaveLength(14);
    expect(fixture.nativeElement.querySelectorAll('.repairs-trend-bar--empty')).toHaveLength(11);
    expect(bars[13].getAttribute('title')).toContain('1 repair');
    const line = fixture.nativeElement.querySelector('.repairs-trend-line').textContent;
    expect(line).toContain('3 repairs in the last 14 days');
    expect(line).toContain('3 days in a row');

    // The bars follow the SAME narrowing the rows do: the whole record on
    // screen is one sentence about one record, not two counts of two things.
    component.repairFilter.set('NCIS');
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('.repairs-trend-line').textContent,
    ).toContain('no repair in the last 14 days');
  });

  // A record with one show has nothing to narrow, and a control that offers one
  // choice is furniture.
  it('offers no show filter when every repair came from the same show', async () => {
    const { component, fixture } = await makeComponent();
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(component.repairShows()).toEqual([{ title: 'Bull', count: 1 }]);
    expect(fixture.nativeElement.querySelector('#repairs-show-filter')).toBeNull();
  });

  // An entry written before the shell carried a cause (an older build, or a
  // log line still on disk) keeps its note and grows no empty line.
  it('lists an older repair entry that carries no cause', async () => {
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockResolvedValue([
        {
          atMs: Date.now() - 3 * 60 * 60_000,
          title: 'NCIS',
          file: 'NCIS.mp4',
          note: 'capture ended early — 5 min of video for a 60 min window',
        },
      ]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('5 min of video for a 60 min window');
    expect(fixture.nativeElement.querySelector('.repairs-list .repairs-cause')).toBeNull();
  });

  it('says so when nothing has needed repair', async () => {
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockResolvedValue([]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(component.repairs()).toEqual([]);
    expect(fixture.nativeElement.textContent).toContain('No partial recording has needed repair');
  });

  // A shell from before the command existed answers nothing at all; the tab
  // must still open (this is the same shape a LAN gateway returns on a 500).
  it('opens the tab when the shell cannot answer the repair log', async () => {
    const { component, fixture } = await makeComponent({
      recoveryRepairLog: vi.fn().mockRejectedValue(new Error('not found')),
    });
    await expect(component.loadDesktopFeatures()).resolves.toBeUndefined();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(component.repairs()).toEqual([]);
    expect(fixture.nativeElement.textContent).toContain('No partial recording has needed repair');
  });

  // Mail is the BOX's job: the app deliberately has no client, so this row
  // only reports the setup it can see — and never a secret.
  it('reports the box\'s mail setup without reading a mailbox', async () => {
    const { component, fixture } = await makeComponent({
      mailStatus: vi.fn().mockResolvedValue({
        client: 'NeoMutt 20250510',
        configPath: '~/.muttrc',
        configPresent: true,
        gmail: true,
        secretPath: '~/.gmail-app-password',
        secretPresent: true,
        secretPrivate: true,
        secretMode: '600',
        addressSet: true,
        ready: true,
        note:
          'neomutt is installed and configured for Gmail, and its app-password file is private. The app itself never reads the mailbox.',
      }),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(component.mailLine()).toBe(
      'NeoMutt 20250510 · Gmail config · password file mode 600',
    );
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Mail (neomutt)');
    expect(text).toContain('never reads the mailbox');
  });

  // A shell from before the command existed answers nothing at all; the tab
  // must still open and the row must say it cannot see the setup.
  it('opens the tab when the shell cannot report the mail setup', async () => {
    const { component, fixture } = await makeComponent({
      mailStatus: vi.fn().mockRejectedValue(new Error('not found')),
    });
    await expect(component.loadDesktopFeatures()).resolves.toBeUndefined();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(component.mail()).toBeNull();
    expect(component.mailLine()).toContain('cannot read the mail setup');
  });

  it('reports the CPU clocks and the live TV encode path', async () => {
    const { component, fixture } = await makeComponent();
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Hardware acceleration');
    expect(component.cpuClockLabel()).toBe('3.7 GHz max · 2.4 GHz now · powersave · 6 threads');
    expect(fixture.nativeElement.textContent).toContain('Hardware (VAAPI)');
    expect(component.hardware()?.cpu.hint).toBeNull();
  });

  // A Raspberry Pi encodes on the VPU, and the card used to call that
  // "Software (libx264)" — the one reading that would send someone hunting for
  // an iGPU they do not have.
  it('names the VPU when the live transcode runs on a Pi', async () => {
    const vpu = vi.fn().mockResolvedValue({
      cpu: {
        model: 'Cortex-A72',
        threads: 4,
        maxMhz: 1500,
        scalingMaxMhz: 1500,
        curMhz: 600,
        governor: 'ondemand',
        noTurbo: null,
        turboDisable: null,
        bdProchot: null,
        state: 'ok',
        hint: null,
      },
      video: {
        encode: 'v4l2m2m',
        device: '/dev/video11',
        nodeAccess: true,
        note: 'Hardware H.264 on the VPU (h264_v4l2m2m, 3500k) at /dev/video11.',
      },
    });
    const { component, fixture } = await makeComponent({ hardwareStatus: vpu });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Hardware (VPU)');
    expect(text).toContain('/dev/video11');
    expect(text).not.toContain('Software (libx264)');
  });

  it('shows the remedy when a firmware clamp is holding the CPU down', async () => {
    const clamped = vi.fn().mockResolvedValue({
      cpu: {
        model: 'Intel(R) Core(TM) i5-9500T CPU @ 2.20GHz',
        threads: 6,
        maxMhz: 800,
        scalingMaxMhz: 800,
        curMhz: 800,
        governor: 'powersave',
        noTurbo: false,
        turboDisable: true,
        bdProchot: false,
        state: 'clamped',
        hint: 'Firmware set IA32_MISC_ENABLE bit 38 (Turbo Mode Disable).',
      },
      video: {
        encode: 'libx264',
        device: null,
        nodeAccess: false,
        note: 'Software H.264 (libx264, CRF 23) — the render node exists but this process is not in its group.',
      },
    });
    const { component, fixture } = await makeComponent({ hardwareStatus: clamped });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(component.cpuClockLabel()).toContain('0.8 GHz max');
    expect(text).toContain('bit 38');
    expect(text).toContain('Software (libx264)');
    expect(component.hardware()?.cpu.state).toBe('clamped');
  });

  it('says which output the sound and picture are on', async () => {
    const routed = vi.fn().mockResolvedValue({
      cpu: {
        model: 'Intel(R) Core(TM) i5-9500T CPU @ 2.20GHz',
        threads: 6,
        maxMhz: 3_700,
        scalingMaxMhz: 3_400,
        curMhz: 3_400,
        governor: 'powersave',
        noTurbo: false,
        turboDisable: false,
        bdProchot: false,
        state: 'ok',
        hint: null,
      },
      video: {
        encode: 'vaapi',
        device: '/dev/dri/renderD128',
        nodeAccess: true,
        note: 'Hardware H.264 (h264_vaapi, QP 26).',
      },
      output: {
        sink: 'alsa_output.pci-0000_00_1f.3.hdmi-stereo',
        profile: 'output:hdmi-stereo',
        sound: 'hdmi',
        displays: ['HDMI-A-2 1920x1080'],
        note: "Sound is on the display's own speakers.",
      },
    });
    const { component, fixture } = await makeComponent({ hardwareStatus: routed });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('HDMI (display speakers)');
    expect(text).toContain('HDMI-A-2 1920x1080');
    expect(text).toContain("display's own speakers");
  });

  // A muted sink or microphone is "no sound" / "it cannot hear me" with every
  // level on the box looking healthy, which is exactly the state that took a
  // shell session to find on this bench (2026-11-22).
  it('says when the sound output or the microphone is muted', async () => {
    const routed = vi.fn().mockResolvedValue({
      cpu: {
        model: 'Intel(R) Core(TM) i5-9500T CPU @ 2.20GHz',
        threads: 6,
        maxMhz: 3_700,
        scalingMaxMhz: 3_400,
        curMhz: 3_400,
        governor: 'powersave',
        noTurbo: false,
        turboDisable: false,
        bdProchot: false,
        state: 'ok',
        hint: null,
      },
      video: {
        encode: 'vaapi',
        device: '/dev/dri/renderD128',
        nodeAccess: true,
        note: 'Hardware H.264 (h264_vaapi, QP 26).',
      },
      output: {
        sink: 'alsa_output.pci-0000_64_00.6.analog-stereo',
        profile: 'output:analog-stereo',
        sound: 'analog',
        sinkMuted: true,
        sourceMuted: true,
        displays: ['eDP-2 1920x1200'],
        note: 'Both the sound output and the microphone are MUTED.',
      },
    });
    const { component, fixture } = await makeComponent({ hardwareStatus: routed });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Muted — nothing audible');
    expect(text).toContain('Muted — nothing recorded');
    expect(text).toContain('Both the sound output and the microphone are MUTED.');
  });

  // A shell that predates the fields says nothing about the microphone rather
  // than claiming it is ready — the same rule every capability row here follows.
  it('draws no microphone row when the shell cannot answer for it', async () => {
    const routed = vi.fn().mockResolvedValue({
      cpu: {
        model: 'Intel(R) Core(TM) i5-9500T CPU @ 2.20GHz',
        threads: 6,
        maxMhz: 3_700,
        scalingMaxMhz: 3_400,
        curMhz: 3_400,
        governor: 'powersave',
        noTurbo: false,
        turboDisable: false,
        bdProchot: false,
        state: 'ok',
        hint: null,
      },
      video: {
        encode: 'libx264',
        device: null,
        nodeAccess: false,
        note: 'Software H.264.',
      },
      output: {
        sink: 'alsa_output.pci-0000_00_1f.3.analog-stereo',
        profile: 'output:analog-stereo',
        sound: 'analog',
        displays: [],
        note: null,
      },
    });
    const { component, fixture } = await makeComponent({ hardwareStatus: routed });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Analog / built-in');
    // The VOICE section has a microphone row of its own, so the absence is read
    // from the mute pills, which exist only in the hardware card.
    expect(text).not.toContain('Muted — nothing audible');
    expect(text).not.toContain('Muted — nothing recorded');
  });

  // The one sound fault a routing card cannot express: with no server there is
  // no sink to unmute and no profile to switch, so "unknown" reads as a driver
  // problem instead of a service that is not running (bench 2026-11-22).
  it('names a box with no sound server instead of a routing it cannot know', async () => {
    const routed = vi.fn().mockResolvedValue({
      cpu: {
        model: 'Intel(R) Core(TM) i5-9500T CPU @ 2.20GHz',
        threads: 6,
        maxMhz: 3_700,
        scalingMaxMhz: 3_400,
        curMhz: 3_400,
        governor: 'powersave',
        noTurbo: false,
        turboDisable: false,
        bdProchot: false,
        state: 'ok',
        hint: null,
      },
      video: {
        encode: 'vaapi',
        device: '/dev/dri/renderD128',
        nodeAccess: true,
        note: 'Hardware H.264 (h264_vaapi, QP 26).',
      },
      output: {
        sink: null,
        profile: null,
        sound: 'unknown',
        server: null,
        sinkMuted: false,
        sourceMuted: false,
        displays: ['eDP-2 1920x1200'],
        note: 'No sound server is running in this session.',
      },
    });
    const { component, fixture } = await makeComponent({ hardwareStatus: routed });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('No sound server');
    expect(text).toContain('not running');
    expect(text).toContain('cold — no sound server');
    expect(text).toContain('No sound server is running in this session.');
    // A routing claim would be a lie: there is no sink to report.
    expect(text).not.toContain('Analog / built-in');
  });

  // A tuner's remote is an evdev keyboard, so "my remote does nothing" is
  // almost never the app: it is an rc protocol that is not enabled, or a
  // keymap that decodes OK to KEY_OK (no keysym, never reaches a webview).
  const irStatus = (missing: string[]) => ({
      cpu: {
        model: 'Intel(R) Core(TM) i5-9500T CPU @ 2.20GHz',
        threads: 6,
        maxMhz: 3_700,
        scalingMaxMhz: 3_400,
        curMhz: 3_400,
        governor: 'powersave',
        noTurbo: false,
        turboDisable: false,
        bdProchot: false,
        state: 'ok',
        hint: null,
      },
      video: {
        encode: 'vaapi',
        device: '/dev/dri/renderD128',
        nodeAccess: true,
        note: 'Hardware H.264 (h264_vaapi, QP 26).',
      },
      output: {
        sink: 'alsa_output.pci-0000_00_1f.3.analog-stereo',
        profile: 'output:analog-stereo',
        sound: 'analog',
        displays: [],
        note: null,
      },
      ir: {
        device: 'rc0',
        name: 'Hauppauge WinTV-dualHD 01595 ATSC/QAM',
        protocols: 'rc-5 [nec] rc-6',
        enabled: ['nec'],
        missing,
        keymapRead: true,
        keymapTool: true,
      },
      keymapBoot: true,
  });

  it('names the keys a remote cannot produce', async () => {
    const broken = await makeComponent({
      hardwareStatus: vi.fn().mockResolvedValue(irStatus(['KEY_ENTER', 'KEY_ESC'])),
    });
    await broken.component.loadDesktopFeatures();
    broken.component.activeTab.set('connection');
    broken.fixture.detectChanges();
    const brokenText: string = broken.fixture.nativeElement.textContent;
    expect(brokenText).toContain('2 key(s) missing');
    expect(brokenText).toContain('KEY_ENTER');
    // The fix is on the box, so the card names the command rather than a menu.
    expect(brokenText).toContain('ir-remote-keymap.sh');
  });

  it('calls a fully bound remote ready', async () => {
    const ready = await makeComponent({
      hardwareStatus: vi.fn().mockResolvedValue(irStatus([])),
    });
    await ready.component.loadDesktopFeatures();
    ready.component.activeTab.set('connection');
    ready.fixture.detectChanges();
    const readyText: string = ready.fixture.nativeElement.textContent;
    expect(readyText).toContain('nec · keymap bound · remap at boot');
    // A bound keymap is not "the remote works" — the driver can refuse the
    // receiver (the em28xx WinTV-dualHD does), so the card says what it means.
    expect(readyText).toContain('not proof the receiver delivers');
    // The boot half rides the pill rather than a row of its own: the unit is
    // one per box, and two rows for one remote read as two separate facts.
    expect(readyText).not.toContain('Keymap at boot');
  });

  /// The other half: a box that remapped its receiver but never installed the
  /// oneshot unit. It works until it is rebooted, and nothing else on the card
  /// says so — which is how a remote is set up and found dead the next day.
  it('says when the remap is not reapplied at boot', async () => {
    const notAtBoot = irStatus([]);
    notAtBoot.keymapBoot = false;
    const oneBoot = await makeComponent({
      hardwareStatus: vi.fn().mockResolvedValue(notAtBoot),
    });
    await oneBoot.component.loadDesktopFeatures();
    oneBoot.component.activeTab.set('connection');
    oneBoot.fixture.detectChanges();
    const text: string = oneBoot.fixture.nativeElement.textContent;
    expect(text).toContain('nec · keymap bound · remap this boot only');
    expect(text).toContain('lasts until the next reboot');
    expect(text).toContain('ir-remote-keymap.sh --apply --install');
    expect(text).not.toContain('Keymap at boot');
  });

  /// A tuner whose own receiver the kernel refuses (rc0) beside a USB IR
  /// dongle that works (rc1) is a real box — and the card must say so, with
  /// the dongle leading, instead of describing only the dead one.
  it('lists every receiver the box registers, best first', async () => {
    const two = irStatus([]) as unknown as { receivers: unknown };
    two.receivers = [
      {
        device: 'rc1',
        name: 'MCE USB IR',
        protocols: 'rc-5 [nec] rc-6',
        enabled: ['nec'],
        missing: [],
        keymapRead: true,
      },
      {
        device: 'rc0',
        name: 'Hauppauge WinTV-dualHD 01595 ATSC/QAM',
        protocols: '[rc-5] nec rc-6',
        enabled: ['rc-5'],
        missing: ['KEY_ENTER'],
        keymapRead: true,
      },
    ];
    const both = await makeComponent({
      hardwareStatus: vi.fn().mockResolvedValue(two),
    });
    await both.component.loadDesktopFeatures();
    both.component.activeTab.set('connection');
    both.fixture.detectChanges();
    const text: string = both.fixture.nativeElement.textContent;
    expect(text).toContain('IR remote · rc1');
    expect(text).toContain('IR remote · rc0');
    expect(text).toContain('2 receivers');
    // rc0's own pill still says what it cannot decode, but the FIX paragraph
    // is bound to the leader — the dongle — so it must not draw at all.
    expect(text).toContain('1 key(s) missing');
    expect(text).not.toContain('This remote cannot drive the app');
    // One unit per box, one suffix: the boot fact belongs to the leader's pill.
    expect((text.match(/· remap at boot/g) ?? []).length).toBe(1);
  });

  /// `keymapRead: false` has two causes and they are different fixes: no
  /// ir-keytable (install it) and a keymap the shell's user may not read (add
  /// the user to `input`). A card that says "install ir-keytable" over the
  /// second sends somebody to apt for something they already have.
  it('calls an unreadable keymap a permission problem, not a missing tool', async () => {
    const unreadHardware = irStatus([]);
    unreadHardware.ir.keymapRead = false;
    const unread = await makeComponent({
      hardwareStatus: vi.fn().mockResolvedValue(unreadHardware),
    });
    await unread.component.loadDesktopFeatures();
    unread.component.activeTab.set('connection');
    unread.fixture.detectChanges();
    const text: string = unread.fixture.nativeElement.textContent;
    expect(text).toContain('installed but could not read');
    expect(text).toContain('input');
    expect(text).toContain('setup-tuner-firmware.sh');
    expect(text).not.toContain('Install ir-keytable');
  });

  it('shows the voice assistant wake gate and the synthesiser voice picker', async () => {
    localStorage.setItem('thedorey.voice.voice', 'Microsoft Zira Desktop');
    const { component, fixture } = await makeComponent();
    await component.loadDesktopFeatures();
    // The block lives on the Connection tab, like the other shell settings.
    component.activeTab.set('connection');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Voice assistant');
    expect(text).toContain('Wakes on “Hey Dorey”');
    // The microphone's own state, and the kiosk's remedy: a wall box has nobody
    // to answer Chromium's prompt, so the hint names the launcher flag rather
    // than telling somebody to click Allow on a television.
    expect(text).toContain('Microphone');
    (window as unknown as Record<string, unknown>)['__LAN_GATEWAY__'] = true;
    component.voiceControl.micPermission.set('prompt');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('--use-fake-ui-for-media-stream');
    delete (window as unknown as Record<string, unknown>)['__LAN_GATEWAY__'];
    // The picker lists what the OS reported, plus the default option.
    expect(text).toContain('Microsoft Zira Desktop');
    expect(component.ttsVoices().length).toBe(1);

    // ...and the stored voice marks its own option. `[value]` on the select is
    // applied before `@for` has built the list, which left the box showing
    // "System default" while the shell spoke in the chosen voice.
    const select = [...fixture.nativeElement.querySelectorAll('select')].find(
      (s: HTMLSelectElement) => [...s.options].some((o) => o.value === 'Microsoft Zira Desktop'),
    ) as HTMLSelectElement;
    expect(select.value).toBe('Microsoft Zira Desktop');
    localStorage.removeItem('thedorey.voice.voice');
  });

  it('re-picks a stored voice that this engine names differently', async () => {
    // What an espeak-ng install did to a choice made on legacy espeak: the
    // stored value was the LABEL espeak-ng prints in its table, which no
    // engine accepts as a voice.
    localStorage.setItem('thedorey.voice.voice', 'English_(America)');
    const { component } = await makeComponent({
      ttsVoices: vi.fn().mockResolvedValue([
        { name: 'English (America)', id: 'en-us', locale: null },
        { name: 'English (Great Britain)', id: 'en-gb', locale: null },
      ]),
    });
    await component.loadDesktopFeatures();

    // The intent (American English) survives; the id is what gets spoken.
    expect(component.voiceControl.selectedVoice()).toBe('en-us');
    expect(localStorage.getItem('thedorey.voice.voice')).toBe('en-us');
    localStorage.removeItem('thedorey.voice.voice');
  });

  it('clears a stored voice the machine no longer reports', async () => {
    localStorage.setItem('thedorey.voice.voice', 'Microsoft Zira Desktop');
    const { component, fixture } = await makeComponent({
      ttsVoices: vi.fn().mockResolvedValue([{ name: 'English (America)', id: 'en-us', locale: null }]),
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    // A select whose stored value matches no option renders an empty box that
    // means nothing, so the choice is dropped back to the system default.
    expect(component.voiceControl.selectedVoice()).toBe('');
    localStorage.removeItem('thedorey.voice.voice');
  });

  it('keeps a stored voice when the OS cannot list any', async () => {
    localStorage.setItem('thedorey.voice.voice', 'Microsoft Zira Desktop');
    // Headless box, no synthesiser to ask: an empty list is not evidence the
    // choice stopped working.
    const { component } = await makeComponent({ ttsVoices: vi.fn().mockResolvedValue([]) });
    await component.loadDesktopFeatures();
    expect(component.voiceControl.selectedVoice()).toBe('Microsoft Zira Desktop');
    localStorage.removeItem('thedorey.voice.voice');
  });

  it('sttStatus() fills the whisper status and refreshes with loadDesktopFeatures', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();

    expect(bridge.sttStatus).toHaveBeenCalled();
    expect(component.stt()?.whisperOk).toBe(true);
  });

  it('installSttWhisper() kicks the installer and polls until the phase settles', async () => {
    const { component, bridge } = await makeComponent();
    component.sttPollIntervalMs = 1;
    await component.loadDesktopFeatures();

    const calls = () => (bridge.sttStatus as ReturnType<typeof vi.fn>).mock.calls.length;
    const before = calls();
    await component.installSttWhisper();
    expect(bridge.installSttWhisper).toHaveBeenCalled();
    // Initial status + at least one poll tick.
    expect(calls()).toBeGreaterThan(before);
  });

  it('tunerSetup() renders the inventory with copyable install hints', async () => {
    const { component, bridge, fixture } = await makeComponent();
    await component.loadDesktopFeatures();

    expect(bridge.tunerSetup).toHaveBeenCalled();
    expect(component.tunerToolCount()).toBe(6);
    expect(component.tunerFoundCount()).toBe(3);
    // The Tuner Setup block renders inside the "Connection & Storage" tab's
    // platform notes — activate it before asserting on the rendered DOM.
    component.activeTab.set('connection');
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('TSDuck.TSDuck');
    expect(text).toContain('Not found');
  });

  it('reports which ADS-B decoder is installed, and how to get one', async () => {
    const { component, bridge, fixture } = await makeComponent();
    vi.mocked(bridge.adsbStatus).mockResolvedValue({
      running: false,
      decoder: null,
      installed: false,
      decoders: [
        { name: 'readsb', installed: false, path: null },
        { name: 'dump1090-fa', installed: false, path: null },
        { name: 'dump1090', installed: false, path: null },
      ],
      updatedSecsAgo: null,
      logPath: '/home/user/.local/share/com.leggett.thedorey/adsb/decoder.log',
      installHint: 'git clone https://github.com/wiedehopf/readsb && make RTLSDR=yes',
      installNote: 'Debian 13\'s packaged readsb has no RTL-SDR support.',
      note: 'No ADS-B decoder is installed.',
      // Measured on the bench (2026-11-24): the stick dropped out and the
      // kernel answered `Cannot enable` until it gave up. The row has to say
      // that, because it is a cable fault and not a missing decoder.
      usb: {
        probed: true,
        enumerated: false,
        port: null,
        product: null,
        events: 184,
        disconnects: 22,
        enableFailures: 39,
        gaveUp: 8,
        newest: '2026-11-24T16:57:47,773624-07:00',
        ledger: '/home/user/.local/share/com.leggett.thedorey/dongle-usb-events.tsv',
        note:
          'The stick is NOT on the USB bus now. The kernel logged 22 disconnect(s), 39 `Cannot ' +
          'enable. Maybe the USB cable is bad?` refusal(s) and 8 time(s) it gave up enumerating.',
      },
    });
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(bridge.adsbStatus).toHaveBeenCalled();
    expect(component.adsbInstalledCount()).toBe(0);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    // The three decoders are NAMED, not just counted: which one this box has
    // is the question, and the copyable command is the platform's own — a row
    // that says "not installed" with no way to fix it is the report this row
    // exists to answer.
    expect(text).toContain('readsb');
    expect(text).toContain('dump1090-fa');
    expect(text).toContain('make RTLSDR=yes');
    expect(text).toContain('No ADS-B decoder is installed.');
    // The SDR's own link is a different fact from the decoder's: an installed
    // decoder over a dead cable hears nothing, and that is the report this row
    // answers without a shell on the box.
    expect(text).toContain('Not on the bus');
    expect(text).toContain('22 disconnect(s)');
  });

  it('draws the installed ADS-B decoder without an install hint', async () => {
    const { component, fixture } = await makeComponent();
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    expect(component.adsbInstalledCount()).toBe(1);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Available');
    // An installed decoder must not be told how to install itself.
    expect(text).not.toContain('make RTLSDR=yes');
    // The stick the bench's box really has: named where a person looks, so
    // `dongle: absent` on the map is not the first anyone hears of it.
    expect(text).toContain('NESDR SMArt v5');
    // …and the PORT, because "on the bus" does not say which socket to
    // re-seat when it drops.
    expect(text).toContain('1-2');
    expect(text).toContain('socket to re-seat');
  });

  it('re-reads the SDR link from its own row, so "is it still there?" is one press', async () => {
    const { component, bridge, fixture } = await makeComponent();
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    const row = (fixture.nativeElement as HTMLElement).querySelector(
      '.status-line[aria-label="RTL-SDR USB link"]',
    ) as HTMLElement;
    expect(row.textContent).toContain('1-2');

    // Pressing the row's own Recheck asks the shell again — `adsb_status` reads
    // sysfs (never `rtl_test`), so the press costs a directory read.
    vi.mocked(bridge.adsbStatus).mockClear();
    (row.querySelector('#sdr-usb-recheck') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.adsbStatus).toHaveBeenCalledTimes(1);
  });

  it('resets the SDR’s USB port and re-reads the link', async () => {
    const { component, bridge, fixture } = await makeComponent();
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    vi.mocked(bridge.adsbStatus).mockClear();
    vi.mocked(bridge.dongleReset).mockClear();
    const button = (fixture.nativeElement as HTMLElement).querySelector(
      '#sdr-usb-reset',
    ) as HTMLButtonElement;
    expect(button).toBeTruthy();
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(bridge.dongleReset).toHaveBeenCalledTimes(1);
    expect(bridge.adsbStatus).toHaveBeenCalledTimes(1);
    expect(component.adsbReset()?.ok).toBe(true);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('back on the bus');
  });

  it('says so when this build cannot reset the SDR’s USB port', async () => {
    const { component, bridge, fixture } = await makeComponent();
    vi.mocked(bridge.dongleReset).mockResolvedValue(null);
    await component.loadDesktopFeatures();
    component.activeTab.set('connection');
    fixture.detectChanges();

    await component.resetDongle();
    fixture.detectChanges();
    expect(component.adsbReset()?.ok).toBe(false);
    expect(component.adsbReset()?.note).toContain('cannot reset');
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('This build cannot reset the SDR’s USB port.');
  });

  it('toggleAutostart() flips the state through the bridge', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();

    await component.toggleAutostart();
    expect(bridge.setAutostart).toHaveBeenCalledWith(true);
    expect(component.autostartEnabled()).toBe(true);

    await component.toggleAutostart();
    expect(bridge.setAutostart).toHaveBeenCalledWith(false);
    expect(component.autostartEnabled()).toBe(false);
  });

  /**
   * A LAN tab fakes `__TAURI_INTERNALS__`, so `isDesktop` is true there — but
   * the gateway refuses `plugin:autostart|` and `plugin:dialog|`, which makes
   * the launch-on-startup toggle and the folder picker dead controls on a
   * page nobody can act on them from. Everything else on the card is
   * shell-side state a LAN client reads normally, so it must stay.
   */
  it('hides the host-only controls on a LAN client and keeps the shell state', async () => {
    const w = window as unknown as Record<string, unknown>;
    w['__LAN_GATEWAY__'] = true;
    try {
      const { component, bridge, fixture } = await makeComponent();
      component.activeTab.set('connection');
      await component.loadDesktopFeatures();
      fixture.detectChanges();

      const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
      expect(text).not.toContain('Launch on startup');
      expect(text).not.toContain('Choose…');
      // The autostart READ is skipped too: over the gateway it is a 403 on
      // every About open.
      expect(bridge.autostartEnabled).not.toHaveBeenCalled();
      // Shell-side state still renders: the LAN client is looking at THIS
      // box's tools, and the STT/artwork/caption rows are readable over IPC.
      expect(text).toContain('ffprobe');
      expect(text).toContain('Recordings folder');
      expect(text).toContain('/rec');
    } finally {
      delete w['__LAN_GATEWAY__'];
    }
  });

  it('chooseRecordingDir() adopts the picked directory', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();

    await component.chooseRecordingDir();
    expect(bridge.pickDirectory).toHaveBeenCalledWith('Choose recordings folder');
    expect(bridge.setRecordingDir).toHaveBeenCalledWith('/chosen');
    expect(component.recordingDir()).toEqual({ path: '/chosen', isDefault: false });
    expect(component.recordingDirNotice()).toContain('/chosen');
  });

  it('chooseRecordingDir() is a no-op when the user cancels the picker', async () => {
    const { component, bridge } = await makeComponent({
      pickDirectory: vi.fn().mockResolvedValue(null),
    });
    await component.loadDesktopFeatures();

    await component.chooseRecordingDir();
    expect(bridge.setRecordingDir).not.toHaveBeenCalled();
  });

  it('resetRecordingDir() restores the default and reports it', async () => {
    const { component, bridge } = await makeComponent();
    await component.loadDesktopFeatures();

    // Start from a non-default dir so the state actually changes.
    component.recordingDir.set({ path: '/chosen', isDefault: false });

    await component.resetRecordingDir();
    expect(bridge.resetRecordingDir).toHaveBeenCalled();
    expect(component.recordingDir()).toEqual({ path: '/rec', isDefault: true });
    expect(component.recordingDirNotice()).toContain('default');
  });

  it('togglePostprocess() flips the post-process toggle', async () => {
    const { component, postprocess } = await makeComponent();

    await component.togglePostprocess();
    expect(postprocess.setEnabled).toHaveBeenCalledWith(false);

    (postprocess.enabled as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await component.togglePostprocess();
    expect(postprocess.setEnabled).toHaveBeenCalledWith(true);
  });

  it('probeSdEpg() loads capture status and preselects the first lineup', async () => {
    const { component, nativeMedia } = await makeComponent();
    expect(component.sdStatus()).toBeNull();
    await component.probeSdEpg();

    expect(nativeMedia.sdEpgStatus).toHaveBeenCalled();
    const status = component.sdStatus()!;
    expect(status.available).toBe(true);
    expect(status.lineups.length).toBe(2);
    // OTA preferred over the alphabetically-first satellite lineup.
    expect(component.sdLineup()).toBe('USA-OTA-85345');
    expect(component.sdError()).toBeNull();
  });

  it('probeSdEpg() surfaces the invoke error when the probe returns null', async () => {
    const { component, nativeMedia } = await makeComponent({});
    (nativeMedia.sdEpgStatus as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await component.probeSdEpg();

    expect(component.sdStatus()).toBeNull();
    expect(component.sdError()).toContain('unavailable');
  });

  it('fetchSdEpg() stores the guide and resets the expanded channel', async () => {
    const { component, nativeMedia } = await makeComponent();
    await component.probeSdEpg();
    await component.fetchSdEpg();

    expect(nativeMedia.fetchSdEpg).toHaveBeenCalledWith('USA-OTA-85345');
    const guide = component.sdGuide()!;
    expect(guide.lineup).toBe('USA-OTA-85345');
    expect(component.sdVisibleChannels().length).toBe(1);
    expect(component.sdVisibleChannels()[0].events[0].title).toBe('Jeopardy!');
    expect(component.sdBusy()).toBe(false);
    expect(component.sdError()).toBeNull();
  });

  it('fetchSdEpg() without a lineup reports the validation error', async () => {
    const { component, nativeMedia } = await makeComponent();
    await component.fetchSdEpg();

    expect(nativeMedia.fetchSdEpg).not.toHaveBeenCalled();
    expect(component.sdError()).toContain('Choose a lineup');
  });

  it('sdFreshnessLabel() escalates with capture age', async () => {
    const { component } = await makeComponent();
    await component.probeSdEpg();
    expect(component.sdFreshnessLabel()).toContain('today');

    component.sdStatus.update((s) => (s ? { ...s, ageDays: 3 } : s));
    expect(component.sdFreshnessLabel()).toBe('Capture downloaded 3 days ago.');

    component.sdStatus.update((s) => (s ? { ...s, ageDays: 30 } : s));
    expect(component.sdFreshnessLabel()).toContain('re-run');
  });

  it('a refused capture says when it stopped and that only SD support clears it', async () => {
    const nowSecs = Math.floor(Date.now() / 1000);
    const { component, nativeMedia } = await makeComponent();
    (nativeMedia.sdGrabStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      linked: true,
      running: false,
      phase: null,
      ok: null,
      error: 'SD API error (HTTP 400): Access to account via JSON has been disabled.',
      retryAt: nowSecs + 86_400,
      failedAt: nowSecs - 3_600,
    });
    await component.probeSdGrab();
    const grab = component.sdGrab()!;
    // The shell persists the outcome, so a failure from before this launch
    // still carries a date and the stand-down it recorded.
    expect(component.sdFailedAtNote(grab)).toContain('last attempt');
    expect(component.sdRetryNote(grab)).toContain('automatic retry after');
    expect(component.sdAccountRefusalHint(grab)).toContain('service@schedulesdirect.org');

    // A network fault may clear on its own: no support address, no date claim.
    component.sdGrab.set({
      ...grab,
      error: 'SD request GET /status: connection reset by peer',
      failedAt: null,
    });
    expect(component.sdAccountRefusalHint(component.sdGrab()!)).toBeNull();
    expect(component.sdFailedAtNote(component.sdGrab()!)).toBeNull();
  });

  it('sdEventLabel() renders relative starts in both directions', async () => {
    const { component } = await makeComponent();
    expect(component.sdEventLabel({ startOffsetSeconds: -1500 })).toBe('25 min ago');
    expect(component.sdEventLabel({ startOffsetSeconds: -5400 })).toBe('1 h 30 min ago');
    expect(component.sdEventLabel({ startOffsetSeconds: 30 })).toBe('now');
    expect(component.sdEventLabel({ startOffsetSeconds: 300 })).toBe('in 5 min');
    expect(component.sdEventLabel({ startOffsetSeconds: 4500 })).toBe('in 1 h 15 min');
  });

  it('openSdPicker() loads the capture stations and pickSdStation() fills the input', async () => {
    const { component, nativeMedia } = await makeComponent();
    await component.openSdPicker('rf8-program1');
    expect(component.sdPickerFor()).toBe('rf8-program1');
    expect(nativeMedia.sdEpgStations).toHaveBeenCalled();
    expect(component.sdStations()!.length).toBe(3);

    // Filter narrows by callsign fragment, case-insensitive.
    component.sdStationFilter.set('kaet');
    expect(component.sdPickerOptions().map((s) => s.callsign)).toEqual(['KAETDT']);
    component.sdStationFilter.set('');

    component.pickSdStation('rf8-program1', 'KTVWDT.us@SD');
    expect(component.mappingInputs()['rf8-program1']).toBe('KTVWDT.us@SD');
    expect(component.sdPickerFor()).toBeNull();
    expect(component.isSdMapping('KTVWDT.us@SD')).toBe(true);
    expect(component.isSdMapping('Nosey.us@US')).toBe(false);
  });

  it('mapping autocomplete options come from the SD OTA lineup, not the IPTV catalog', async () => {
    const { component, nativeMedia } = await makeComponent();
    await component.loadSdStations();
    // The picker must request the user's OTA lineup explicitly — the old
    // datalist was fed by the backend station-catalog (IPTV/XMLTV ids).
    expect(nativeMedia.sdEpgStations).toHaveBeenCalledWith('USA-OTA-85345');
    const opts = component.stationOptions();
    expect(opts.map((o) => o.value)).toEqual([
      'KAETDT.us@SD', 'KDECDT.us@SD', 'KTVWDT.us@SD', // sorted by display name
    ]);
    expect(opts[0].label).toBe('Arizona PBS · 8.1');
  });

  it('falls back to any OTA lineup when the pinned one is missing', async () => {
    const { component, nativeMedia } = await makeComponent();
    const fn = nativeMedia.sdEpgStations as ReturnType<typeof vi.fn>;
    fn.mockImplementation(async (lineup?: string | null) =>
      lineup
        ? [] // the pinned USA-OTA-85345 is absent from this capture
        : [{ stationId: 'KPHODT.us@SD', callsign: 'KPHODT', displayName: 'CBS 5', affiliate: null, logoUrl: null, channum: '5.1', atscMajor: 5, atscMinor: 1, uhfVhf: 17, ota: true, scheduleRows: 100 }],
    );
    await component.loadSdStations();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[1][0]).toBeUndefined();
    expect(component.sdStations()!.map((s) => s.stationId)).toEqual(['KPHODT.us@SD']);
  });

  it('openSdPicker() surfaces a capture error instead of an empty list', async () => {
    const { component, nativeMedia } = await makeComponent();
    (nativeMedia.sdEpgStations as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await component.openSdPicker('rf8-program1');
    expect(component.sdStations()).toBeNull();
    expect(component.sdStationsError()).toContain('Schedules Direct');
  });

  it('sdAutoMapSuggestions ranks broadcaster facts above names and autoMapSd fills inputs', async () => {
    const { component } = await makeComponent();
    await component.loadSdStations();
    // The fake scanned rows are empty in this harness; seed two rows:
    // r1 matches KAETDT by BOTH broadcaster facts (rf 18 = uhfVhf 18,
    // program 1 = minor 1) AND vchannel (8.1) — facts must win the rank.
    // r2 matches KTVWDT by broadcaster facts (rf 33 = uhfVhf 33).
    component.scannedChannels.set([
      { id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: null },
      { id: 'r2', rf_channel: 33, service_id: 1, vchannel: '33.1', service_name: 'Univision' },
    ]);
    const sugs = component.sdAutoMapSuggestions();
    expect(sugs.map((s) => [s.rowId, s.station.callsign, s.why])).toEqual([
      ['r1', 'KAETDT', 'broadcaster facts'],
      ['r2', 'KTVWDT', 'broadcaster facts'],
    ]);
    // Applying fills both inputs; a second run is a no-op (inputs filled).
    expect(component.autoMapSd()).toBe(2);
    expect(component.mappingInputs()['r1']).toBe('KAETDT.us@SD');
    expect(component.mappingInputs()['r2']).toBe('KTVWDT.us@SD');
    expect(component.autoMapSd()).toBe(0);
  });

  it('autoMapSd() never suggests a short scan name by fuzzy match', async () => {
    const { component } = await makeComponent();
    await component.loadSdStations();
    // "AZ" squeezes to 2 chars: a name match would hit "Arizona PBS" —
    // it must not suggest on that basis alone (no vchannel/facts either).
    component.scannedChannels.set([
      { id: 'r1', rf_channel: 99, service_id: 9, vchannel: null, service_name: 'AZ' },
    ]);
    expect(component.sdAutoMapSuggestions()).toEqual([]);
    expect(component.autoMapSd()).toBe(0);
  });

  it('sdMappingRepairs re-points a mapping saved one subchannel off', async () => {
    // SD lists one callsign per subchannel (KAETDT, KDECDT…), so a mapping
    // saved against the neighbour's callsign renders THAT neighbour's guide
    // under this channel. The scan row's own vchannel is the truth.
    const { component, nativeMedia } = await makeComponent();
    await component.loadSdStations();
    component.scannedChannels.set([
      { id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: 'PBS' },
    ]);
    component.stationMappings.set({ r1: 'KTVWDT.us@SD' });
    const repairs = component.sdMappingRepairs();
    expect(repairs.map((r) => [r.rowId, r.fromId, r.to.stationId])).toEqual([
      ['r1', 'KTVWDT.us@SD', 'KAETDT.us@SD'],
    ]);

    expect(await component.repairSdMappings()).toBe(1);
    expect(nativeMedia.putStationMapping).toHaveBeenCalledWith(
      expect.objectContaining({
        scannedChannelId: 'r1',
        stationId: 'KAETDT.us@SD',
        channelUrl: 'atsc://rf=18;program=1',
      }),
    );
    expect(component.stationMappings()['r1']).toBe('KAETDT.us@SD');
    // Now consistent — a second sweep is a no-op.
    expect(component.sdMappingRepairs()).toEqual([]);
    expect(await component.repairSdMappings()).toBe(0);
  });

  it('sdMappingRepairs leaves a right mapping alone and never guesses between twins', async () => {
    const { component } = await makeComponent();
    await component.loadSdStations();
    // r1 is already correct (8.1 → KAETDT on 8.1). r3 maps to a station on
    // 33.3 while its own vchannel appears TWICE in the capture (the real
    // capture lists some virtual numbers twice): with no broadcaster-fact
    // match a guess would be a coin flip, so it must be skipped.
    component.scannedChannels.set([
      { id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: 'PBS' },
      { id: 'r3', rf_channel: 40, service_id: 9, vchannel: '40.9', service_name: null },
    ]);
    (component as any).sdStations.set([
      { stationId: 'KAETDT.us@SD', callsign: 'KAETDT', displayName: 'Arizona PBS', affiliate: 'PBS', logoUrl: null, channum: '8.1', atscMajor: 8, atscMinor: 1, uhfVhf: 18, ota: true, scheduleRows: 340 },
      { stationId: 'KDECDT.us@SD', callsign: 'KDECDT', displayName: 'Decades', affiliate: null, logoUrl: null, channum: '33.3', atscMajor: 33, atscMinor: 3, uhfVhf: 33, ota: true, scheduleRows: 10 },
      { stationId: 'KTWIN1.us@SD', callsign: 'KTWIN1', displayName: 'Twin One', affiliate: null, logoUrl: null, channum: '40.9', atscMajor: 40, atscMinor: 9, uhfVhf: 12, ota: true, scheduleRows: 10 },
      { stationId: 'KTWIN2.us@SD', callsign: 'KTWIN2', displayName: 'Twin Two', affiliate: null, logoUrl: null, channum: '40.9', atscMajor: 40, atscMinor: 9, uhfVhf: 44, ota: true, scheduleRows: 10 },
    ]);
    component.stationMappings.set({ r1: 'KAETDT.us@SD', r3: 'KDECDT.us@SD' });
    expect(component.sdMappingRepairs()).toEqual([]);
  });

  it('saveAllMappings persists every filled input and skips saved rows', async () => {
    const { component, nativeMedia } = await makeComponent();
    component.scannedChannels.set([
      { id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: null },
      { id: 'r2', rf_channel: 33, service_id: 1, vchannel: '33.1', service_name: null },
    ]);
    // r1 already saved; r2 filled but unsaved; r3-type untouched rows skip.
    component.stationMappings.set({ r1: 'KAETDT.us@SD' });
    component.mappingInputs.set({ r2: 'KTVWDT.us@SD' });
    expect(component.pendingMappingCount()).toBe(1);

    const saved = await component.saveAllMappings();
    expect(saved).toBe(1);
    expect(nativeMedia.putStationMapping).toHaveBeenCalledTimes(1);
    expect(nativeMedia.putStationMapping).toHaveBeenCalledWith(
      expect.objectContaining({ scannedChannelId: 'r2', stationId: 'KTVWDT.us@SD' }),
    );
    // The successful save is reflected in the stored mappings.
    expect(component.stationMappings()['r2']).toBe('KTVWDT.us@SD');
    expect(component.pendingMappingCount()).toBe(0);
  });

  it('saveAllMappings leaves the input in place when the save fails', async () => {
    const { component, nativeMedia } = await makeComponent();
    (nativeMedia.putStationMapping as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    component.scannedChannels.set([
      { id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: null },
    ]);
    component.mappingInputs.set({ r1: 'KAETDT.us@SD' });
    expect(component.pendingMappingCount()).toBe(1);

    const saved = await component.saveAllMappings();
    expect(saved).toBe(0);
    expect(component.stationMappings()['r1']).toBeUndefined();
    // The input keeps its value so the user can retry or fix it.
    expect(component.mappingInputs()['r1']).toBe('KAETDT.us@SD');
    expect(component.pendingMappingCount()).toBe(1);
  });

  it('shows the desktop-only card — not an empty tuner list — in browser mode', async () => {
    // The 2026-10-16 report ("Tuners None detected … no frequency list") cannot
    // be this surface: a browser view renders the desktop-only card instead of
    // the tuner panel, so an empty list beside an empty frequency list always
    // comes from a desktop build. Pin that so the card can't regress into a
    // bare "None detected".
    const { fixture, component } = await makeComponent({ isNative: false, isDesktop: false });
    await fixture.whenStable();
    component.selectTab('tuners');
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Desktop app required');
    expect(text).toContain('administer TV tuners');
    expect(text).not.toContain('None detected');
    expect(text).not.toContain('Frequency list');
    fixture.destroy();
  });

  it("renders the shell's own empty-tuner hint verbatim (Windows / TSDuck text)", async () => {
    // Desktop shell with no tuner attached: the Rust side owns the explanation
    // (Windows names the BDA/TSDuck fix, Linux names /dev/dvb) and the page
    // shows it as-is next to the empty frequency list.
    const { fixture, component, nativeMedia } = await makeComponent();
    nativeMedia.available = true;
    nativeMedia.listTuners = vi.fn().mockResolvedValue({
      tuners: [],
      scanFiles: ['US ATSC — TSDuck region usa (VHF 1-13, UHF 14-36)'],
      defaultScanFile: 'US ATSC — TSDuck region usa (VHF 1-13, UHF 14-36)',
      hint: 'no BDA tuner found — attach an ATSC/DVB tuner (TSDuck is installed)',
    });
    await fixture.whenStable();
    component.selectTab('tuners');
    await component.loadDesktopFeatures();
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('None detected');
    expect(text).toContain('no BDA tuner found — attach an ATSC/DVB tuner (TSDuck is installed)');
    expect(text).toContain('Frequency list');
    fixture.destroy();
  });

  it('offers the desktop .deb download on the About tab in browser mode', async () => {
    const { fixture } = await makeComponent({ isNative: false, isDesktop: false });
    await fixture.whenStable();
    fixture.detectChanges();

    const link = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>(
      'a[data-desktop-deb]',
    );
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('/downloads/thedorey-desktop-amd64.deb');
    expect(link!.textContent).toContain('.deb');
    fixture.destroy();
  });

  it('offers the Windows installer download on the About tab in browser mode', async () => {
    const { fixture } = await makeComponent({ isNative: false, isDesktop: false });
    await fixture.whenStable();
    fixture.detectChanges();

    const link = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>(
      'a[data-desktop-windows]',
    );
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('/downloads/thedorey-desktop-x64-setup.exe');
    expect(link!.textContent).toContain('Windows');
    fixture.destroy();
  });

  it('offers the Raspberry Pi .deb download on the About tab in browser mode', async () => {
    const { fixture } = await makeComponent({ isNative: false, isDesktop: false });
    await fixture.whenStable();
    fixture.detectChanges();

    const link = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>(
      'a[data-desktop-deb-arm64]',
    );
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('/downloads/thedorey-desktop-aarch64.deb');
    expect(link!.textContent).toContain('Raspberry Pi');
    fixture.destroy();
  });

  it('hides the desktop .deb download inside the desktop shell', async () => {
    const { fixture } = await makeComponent();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(
      (fixture.nativeElement as HTMLElement).querySelector('a[data-desktop-deb]'),
    ).toBeNull();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('a[data-desktop-windows]'),
    ).toBeNull();
    fixture.destroy();
  });
});
