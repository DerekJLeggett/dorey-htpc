import type { ScheduleStatus } from '../../models/system-status.model';
import {
  idleBars,
  idleShareLine,
  jobLines,
  scheduleBusyLine,
} from '../../services/schedule-status.util';
import type { TtsRateOption } from '../../services/tts-rate.util';
import type {
  CacheLimits,
  IptvHostCap,
  LiveLease,
  OtaOptions,
  RadioBuffer,
  SttSettings,
  WorkerSwitch,
} from '../../services/native-media.service';
import { parseRate, rateChoice, rateHint, rateOptions } from '../../services/tts-rate.util';
import { RouterLink } from '@angular/router';

import { environment } from '../../../environments/environment';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import {
  EpgCandidate,
  EpgCandidates,
  EpgCoverage,
  EpgProgress,
  NativeMediaService,
  PsipChannelGuide,
  PsipEventRow,
  PsipGuide,
  SD_OTA_LINEUP,
  SdEpgStatus,
  SdGrabStatus,
  SdGuide,
  SdStationInfo,
  TunerScanStatus,
  LibraryOrganizeAutoStatus,
  IptvCaptureCap,
  EntityAnalysisHealth,
  EntityQuoteProgress,
} from '../../services/native-media.service';
import { IptvRecordingSchedulerService } from '../../services/iptv-recording-scheduler.service';
import {
  RetentionPolicy, getKeepCount, loadPolicy, savePolicy, setKeepCount,
} from '../../services/recording-retention.util';
import { quoteBackfillStalled, timeAgo } from '../../services/entity-quote.util';
import {
  AttentionRow,
  attentionInputFromWire,
  attentionRows,
} from '../../services/dvr-attention.util';
import { analysisQueueLine } from '../../services/analysis-backlog.util';
import { irPill } from '../../services/ir-summary.util';
import { missingBuiltinTools } from '../../services/mcp-allowlist.util';
import {
  repairBarPercent,
  repairTrend,
  repairTrendLine as repairTrendSentence,
} from '../../services/repair-trend.util';
import type { RepairTrendDay } from '../../services/repair-trend.util';
import { AppUpdateService } from '../../services/app-update.service';
import { McpToolsComponent } from '../mcp-tools/mcp-tools.component';
import { AccountAuthComponent } from '../account-auth/account-auth.component';
import { OtaRadioComponent } from '../radio-browser/ota-radio.component';
import { isSdMappedStationId } from '../iptv-viewer/sd-broadcast-channels';
import { RadioNowPlayingComponent } from '../radio-player/radio-now-playing.component';
import { Component, OnDestroy, computed, inject, signal } from '@angular/core';
import type { MailStatus } from '../../models/mail-status.model';
import type { GroceryDealStatus } from '../../models/kroger.model';
import { dealWatchLine, dealWatchPill } from '../../services/grocery-watch.util';
import { DatePipe, DecimalPipe } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { watchHealthSentence } from '../../services/car-watch-health.util';
import {
  facebookExpiryLine,
  facebookRedirectLine,
  facebookSentence,
  facebookVerifySentence,
} from '../../services/facebook-status.util';

import { NativeBridgeService } from '../../services/native-bridge.service';
import type { OllamaLanExposure } from '../../services/native-bridge.service';
import type {
  ArtworkCacheStats,
  CutCapture,
  DeployCut,
  DeployVersion,
  RecoveryRepairEntry,
  HardwareStatus,
  HardwareIrStatus,
  OllamaCrash,
  OllamaEndpoint,
  OllamaModelChoice,
  OllamaFitModel,
  OllamaModelFit,
  OllamaStatus,
  OllamaTaskPick,
  OllamaTaskRouting,
  SttEndpoint,
  SttStatus,
  TtsVoice,
  TunerToolStatus,
} from '../../services/native-bridge.service';
import type { AdsbStatus, DongleReset } from '../../models/adsb.model';
import { VoiceControlService } from '../../services/voice-control.service';
import { getPlatformInfo, isLanClient } from '../../services/platform-info';
import { RecordingIndexService } from '../../services/recording-index.service';
import { RecordingPostprocessService } from '../../services/recording-postprocess.service';
import {
  SERVER_URL_STORAGE_KEY,
  normalizeServerUrl,
  configuredServerUrl,
} from '../../services/native-http.util';

/** One model choice on About's AI panel: the jobs that share it. */
export interface RoutingGroup {
  key: string;
  label: string;
  tasks: string[];
  rows: OllamaTaskRouting[];
  /** The pin every job in the group shares (null = none, or they differ). */
  pinned: string | null;
  /** True when the group's jobs are pinned to different models. */
  mixedPins: boolean;
  /** The model every job resolves to (null when they differ). */
  model: string | null;
}

/**
 * Which jobs share ONE model choice, and which need their own.
 *
 * Live captions, summaries, chapters and tool chat are all text work on the
 * same chat context, so four pickers only invited a box to load four models —
 * they are one choice. A thumbnail needs an image model and semantic search an
 * embedding model, and a model that can do one cannot do the other, so those
 * two stay separate.
 */
const ROUTING_GROUPS: Array<{ key: string; label: string; tasks: string[] }> = [
  {
    key: 'text',
    label: 'Text jobs — live captions, summaries, chapters, tool chat',
    tasks: ['live', 'analysis', 'chapters', 'tools'],
  },
  { key: 'vision', label: '', tasks: ['vision'] },
  { key: 'embedding', label: '', tasks: ['embedding'] },
];

/** One media_health snapshot (mirrors Rust media.rs SessionHealth). */
export interface MediaHealthSnapshot {
  sessions: Array<{ id: string; kind: string; title: string; channel: string; producing: boolean }>;
  dongle: 'present' | 'busy' | 'absent' | 'unknown';
  storeOk: boolean;
  /** WebKitGTK renderer state (older shells omit it — optional). */
  gpu?: string;
  /** Physical OTA tuners on the host (older shells omit it — optional). */
  tuners?: number;
  /**
   * OTA captures the host can carry at once: `tuners` capped by what the
   * encode path sustains (a Pi 4B has 2 tuners and carries one HD capture).
   * 0/absent = unknown.
   */
  otaCapacity?: number;
  /**
   * Live views the shell freed because their client vanished (a closed tab,
   * a kiosk reload) — `media::sweep_idle_views`, newest first. Optional:
   * an older shell omits it. The session itself is already gone from
   * `sessions`, so this is the only place that says a picture was stopped
   * on purpose rather than dying.
   */
  idleViewsFreed?: Array<{ atMs: number; kind: string; title: string; channel: string }>;
}

/**
 * Consolidated About & Settings page. One route (/about) with tabs:
 *  - about:      project documentation
 *  - connection: server URL (desktop shell) + local storage status
 *  - tuners:     OTA tuner scan + station mapping (desktop shell only)
 *
 * Two-mode contract: the app talks only to the public API and the Tauri
 * shell's native services — the old thedoreyclient Client Host/IP editor
 * and its health probe are gone. The tuner admin tab is back as a NATIVE
 * tab (538d7cc dropped it with the jar endpoints; 5adaa70 rebuilt the
 * scan/mapping UI on the shell's Rust commands but buried it inside the
 * Connection tab, leaving no visible tuner admin in the desktop app).
 */
/** Alnum-uppercase squeeze for fuzzy identity joins ("KAZT-CD" → "KAZTCD"). */
function normId(s: string): string {
  return s.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

/** One auto-map suggestion: the SD station, the matched scan row and why. */
interface SdAutoMapSuggestion {
  rowId: string;
  station: SdStationInfo;
  why: 'broadcaster facts' | 'virtual channel' | 'callsign' | 'name';
}

/** One stored SD mapping that points at the wrong station, and its fix. */
interface SdMappingRepair {
  rowId: string;
  /** Station id the row is stored against now (wrong). */
  fromId: string;
  /** That station's record (for the channum shown in the button). */
  from: SdStationInfo;
  /** Station on the row's own virtual channel (the fix). */
  to: SdStationInfo;
}

/**
 * Autocomplete options for the station-ID mapping inputs, built from the
 * OTA stations of the local Schedules Direct capture. Sorted by display
 * name and capped: a datalist with thousands of options is slow to build
 * and the browser's own filtering does the rest while typing.
 */
export function sdStationOptions(
  stations: SdStationInfo[] | null,
  limit = 2500,
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  for (const st of [...(stations ?? [])]
    .filter((s) => typeof s?.stationId === 'string' && s.stationId.trim().length > 0)
    .sort((a, b) =>
      String(a.displayName ?? a.callsign).localeCompare(String(b.displayName ?? b.callsign)),
    )) {
    if (seen.has(st.stationId)) {
      continue;
    }
    seen.add(st.stationId);
    const label = [st.displayName ?? st.callsign, st.channum ?? null]
      .filter(Boolean)
      .join(' · ');
    options.push({ value: st.stationId, label });
    if (options.length >= limit) {
      break;
    }
  }
  return options;
}

@Component({
  selector: 'app-about',
  standalone: true,
  imports: [
    AccountAuthComponent,
    DatePipe,
    DecimalPipe,
    RouterLink,
    OtaRadioComponent,
    RadioNowPlayingComponent,
    ProxiedArtworkDirective,
    McpToolsComponent,
  ],
  templateUrl: './about.component.html',
  styleUrls: ['./about.component.css'],
})
export class AboutComponent implements OnDestroy {
  /** Tabs of the consolidated page; kept out of the URL on purpose so TV
   *  remotes / kiosk links always land on the default About tab. */
  readonly tabs = [
    { id: 'about', label: 'About' },
    { id: 'connection', label: 'Connection & Storage' },
    { id: 'tuners', label: 'TV Tuner Admin' },
  ] as const;

  activeTab = signal<'about' | 'connection' | 'tuners'>('about');

  /**
   * Stable URL of the Linux desktop installer (.deb). The file is built and
   * staged by scripts/build-desktop-deb.sh into frontend/public/downloads/
   * and served at /downloads by every web tier (prod docroot and the local
   * Apache ingress), so the same link works everywhere.
   */
  readonly desktopDebUrl = '/downloads/thedorey-desktop-amd64.deb';

  /**
   * Stable URL of the Raspberry Pi / arm64 Linux installer (.deb), built by
   * scripts/build-desktop-deb-arm64.sh (local cross-compile in Docker) and
   * staged next to the amd64 deb.
   */
  readonly desktopDebArm64Url = '/downloads/thedorey-desktop-aarch64.deb';

  /**
   * Stable URL of the Windows desktop installer (NSIS). Built by the deploy
   * workflow's Windows leg and staged next to the .deb so the About page can
   * link it from any browser.
   */
  readonly desktopWindowsUrl = '/downloads/thedorey-desktop-x64-setup.exe';

  /** Deep link: /about?tab=connection opens that tab directly (e2e, bookmarks). */
  constructor() {
    const query = inject(ActivatedRoute).snapshot.queryParamMap;
    const tab = query.get('tab');
    if (tab && this.tabs.some(t => t.id === tab)) {
      this.activeTab.set(tab as 'about' | 'connection' | 'tuners');
    }
    // A link can arrive with a drawer already open: the bell's starved-index
    // notice points here, because the queue and the things that starve it
    // (the tuners, the store, the model's host) are all on this page.
    void this.openDrawerFromRoute(query.get('drawer'), query.get('focus'));
  }

  /**
   * Open a drawer named by a link. Only a drawer this page really has opens
   * anything, and a repeat arrival is not a toggle — a bookmark, a reload and
   * a bell press all mean "show me this", never "hide it".
   */
  async openDrawerFromRoute(drawer: string | null, focus: string | null = null): Promise<void> {
    // The drawer is drawn by the tuner admin tab, so a link names it by DRAWER
    // and the page picks the tab: the library's marker and the bell's
    // starved-index notice both arrive this way, and one of them used to land
    // on a tab that does not render it at all.
    if (drawer === 'media-health' && this.activeTab() !== 'tuners') {
      this.activeTab.set('tuners');
    }
    if (drawer === 'media-health' && !this.mediaHealthOpen()) {
      await this.toggleMediaHealth();
    }
    // The library's marker links here with `focus=deploy-cuts`: the drawer is a
    // long page, and the record of what the update cut is the reason for the
    // press — landing at the top leaves the reader scrolling past the index,
    // the tuners and the stopped streams to find it.
    if (drawer === 'media-health' && focus === 'deploy-cuts') {
      this.scrollToDeployRecord();
    }
  }

  /**
   * Bring the deploy record into view once the drawer has drawn it.
   *
   * The row is rendered from an await (the record is a shell read), so it is
   * retried for a moment rather than assumed: a missing element is the normal
   * state for the first frame, and a scroll that silently does nothing is how
   * this ends up looking like a link that only opens the drawer.
   *
   * ONE scroll is not enough, which is the trap this cost (bench 2026-11-22):
   * the drawer's reads land at different times, so the record exists while the
   * stopped-streams and repair sections above it are still arriving — the first
   * scroll centres a row that then moves 900px down, and the press reads as
   * "opens the drawer, leaves you at the top". So it re-centres until the row's
   * position stops moving, then stops; a person who scrolls away after that is
   * not fighting a timer.
   */
  private scrollToDeployRecord(attempt = 0, lastY = Number.NaN): void {
    if (typeof document === 'undefined') { return; }
    const row = document.getElementById('deploy-record');
    if (!row) {
      if (attempt < 20) {
        setTimeout(() => this.scrollToDeployRecord(attempt + 1, lastY), 100);
      }
      return;
    }
    // Not every DOM has it (a unit harness renders without layout), and the
    // scroll is a nicety — the drawer is open either way. No `smooth`: an
    // animated scroll measured against a layout that is still growing is the
    // very race this loop exists to settle.
    row.scrollIntoView?.({ block: 'center' });
    const y = row.getBoundingClientRect().top;
    const onScreen = y >= 0 && y < (globalThis.innerHeight ?? 0);
    const still = Number.isFinite(lastY) && Math.abs(y - lastY) < 8;
    if (onScreen && still) { return; }
    if (attempt < 20) {
      setTimeout(() => this.scrollToDeployRecord(attempt + 1, y), 150);
    }
  }

  selectTab(tab: 'about' | 'connection' | 'tuners'): void {
    this.activeTab.set(tab);
  }

  /**
   * Autocomplete options for the station-ID mapping inputs, built from the
   * OTA lineup of the LOCAL Schedules Direct capture (ids minted
   * `<CALLSIGN>.us@SD`). Mappings join guide rows by these ids — both the
   * Rust guide and the XMLTV bridge mint the same shape — so the picker must
   * offer exactly that namespace. (An earlier version pulled the backend's
   * station-catalog, whose ids live in the IPTV/XMLTV import namespace;
   * mapping a tuner to one of those left the guide empty.) Capped: a
   * datalist with thousands of options is slow to build and the browser's
   * own filtering does the rest while typing.
   */
  readonly stationOptions = computed(() => sdStationOptions(this.sdStations()));

  readonly bridge = inject(NativeBridgeService);

  /**
   * True when this page came from the LAN gateway: the shim fakes
   * `__TAURI_INTERNALS__`, so `bridge.isDesktop` is true there too, but the
   * gateway refuses the commands that act on the HOST machine
   * (`plugin:autostart|`, `plugin:dialog|`). Those controls (launch on
   * startup, the recordings-folder picker) must not be offered — and the
   * autostart READ is skipped for the same reason: it is a 403 on every
   * About open, on a page nobody can act on it from.
   */
  lanClient(): boolean {
    return isLanClient();
  }
  /** Wake word + spoken-voice settings live with the assistant service. */
  readonly voiceControl = inject(VoiceControlService);
  readonly ttsVoices = signal<TtsVoice[]>([]);

  /** The machine's spoken-word rate: About's choice and the one in force. */
  readonly ttsRate = signal<number | null>(null);
  readonly ttsRateWpm = signal<number | null>(null);
  readonly recordingIndex = inject(RecordingIndexService);
  readonly postprocess = inject(RecordingPostprocessService);
  readonly environment = environment;

  // ---- Desktop auto-update (shell only; idle/unsupported elsewhere) ------

  readonly appUpdates = inject(AppUpdateService);
  /** True when this shell can self-update (Windows NSIS swap). */
  readonly updatesSupported = computed(() => this.appUpdates.state().phase !== 'unsupported');
  /** Linux shells can't self-swap a system .deb — they get a download hint. */
  readonly isLinuxShell = getPlatformInfo()?.type === 'linux';
  /** Verbose download percentage while an update is being applied. */
  readonly updatePercent = computed(() => {
    const state = this.appUpdates.state();
    if (state.phase !== 'downloading' || !state.total) { return null; }
    return Math.min(100, Math.round((state.downloaded / state.total) * 100));
  });
  /** Template-friendly views of the discriminated update state. */
  readonly updateVersion = computed(() => {
    const state = this.appUpdates.state();
    return state.phase === 'available' || state.phase === 'ready' ? state.version : null;
  });
  readonly updateNotes = computed(() => {
    const state = this.appUpdates.state();
    return state.phase === 'available' ? state.notes ?? null : null;
  });
  readonly updateMessage = computed(() => {
    const state = this.appUpdates.state();
    return state.phase === 'error' ? state.message : null;
  });
  readonly updatePhase = computed(() => this.appUpdates.state().phase);

  checkForUpdates(): void {
    void this.appUpdates.checkNow();
  }

  /** About's optional automatic check switch. */
  setUpdateAutoCheck(event: Event): void {
    this.appUpdates.setAutoCheck((event.target as HTMLInputElement).checked);
  }

  installUpdate(): void {
    void this.appUpdates.install();
  }

  relaunchAfterUpdate(): void {
    void this.appUpdates.relaunch();
  }

  // ---- Desktop shell: ffmpeg / autostart / recordings dir ---------------

  readonly ffmpeg = signal<{ ffmpeg: string | null; ffprobe: string | null } | null>(null);
  readonly autostartEnabled = signal(false);
  readonly autostartBusy = signal(false);
  readonly recordingDir = signal<{ path: string; isDefault: boolean } | null>(null);
  readonly recordingDirBusy = signal(false);
  readonly recordingDirNotice = signal<string | null>(null);
  readonly recordingCount = signal<number | null>(null);
  readonly sqliteAvailable = signal<boolean | null>(null);

  /** Speech-to-text status (whisper): About-page pills + installer polling. */
  readonly stt = signal<SttStatus | null>(null);
  readonly ollama = signal<OllamaStatus | null>(null);
  readonly sttBusy = signal(false);

  // ---- Ollama host -------------------------------------------------------
  // A headless box (media-box) can drive the desktop's GPU (gpu-box) instead of
  // running models itself. The shell keeps the choice, so every AI task —
  // summaries, voice, MCP, fit report — follows it after a restart too.
  readonly ollamaHost = signal<OllamaEndpoint | null>(null);
  readonly ollamaHostDraft = signal('');
  readonly ollamaHostBusy = signal(false);
  readonly ollamaHostNotice = signal<string | null>(null);

  /** Who else is using this machine's Ollama (null = not asked / no shell). */
  readonly ollamaLan = signal<OllamaLanExposure | null>(null);

  /** A second Ollama used once when the primary does not answer at all. */
  readonly ollamaFallbackDraft = signal('');
  readonly ollamaFallbackBusy = signal(false);

  // ---- Speech-to-text host ----------------------------------------------
  // Batch transcription (recordings, podcast episodes) can run on a GPU box
  // instead of this machine's CPU, and live radio captions follow it when a
  // window comes back inside the 10 s tick (the daemon falls back locally).
  // The voice assistant stays local: the wake word transcribes room audio
  // nobody asked to keep.
  readonly sttHost = signal<SttEndpoint | null>(null);
  readonly sttHostDraft = signal('');
  readonly sttHostBusy = signal(false);
  readonly sttHostNotice = signal<string | null>(null);
  /** Poll cadence while the shell-side installer runs (test-override). */
  sttPollIntervalMs = 10_000;
  /** Windows-only affordance: the shell's whisper installer button. */
  readonly isWindowsShell = /Windows/.test(navigator.userAgent);

  /** Tuner tool inventory (About "Tuner setup"): tsp / rtl-* / nrsc5 / redsea. */
  readonly tunerTools = signal<TunerToolStatus[] | null>(null);
  readonly tunerCopied = signal<string | null>(null);
  readonly tunerFoundCount = computed(
    () => this.tunerTools()?.filter((t) => t.found).length ?? 0,
  );
  readonly tunerToolCount = computed(() => this.tunerTools()?.length ?? 0);

  /**
   * The SDR's other job: the world map starts an ADS-B decoder with the same
   * stick, so "the map hears nothing" is answered here without opening it.
   * `adsb_status` is cheap by design — it never probes the dongle.
   */
  readonly adsbStatus = signal<AdsbStatus | null>(null);
  readonly adsbInstalledCount = computed(
    () => this.adsbStatus()?.decoders?.filter((row) => row.installed).length ?? 0,
  );
  /** The last USB-port reset's answer, shown under the SDR USB row. */
  readonly adsbReset = signal<DongleReset | null>(null);
  readonly adsbResetBusy = signal(false);

  /** Install guidance per tool (Windows-first; data lives with the copy).
   *  Shown only when a tool is NOT found — the Windows installer carries the
   *  wingetless five (rtl_test/rtl_fm/rtl_power/nrsc5/redsea) as sidecars
   *  next to thedorey.exe, so a healthy install never surfaces these rows. */
  readonly tunerGuide: Record<
    string,
    { role: string; winget?: string; url?: string; note?: string }
  > = {
    tsp: {
      role: 'OTA TV tuning (BDA) → ffmpeg capture',
      winget: 'winget install -e --id TSDuck.TSDuck',
    },
    rtl_test: {
      role: 'RTL-SDR radio: dongle/address check',
      url: 'https://github.com/osmocom/rtl-sdr/releases',
      note:
        'Windows tools zip: put rtl_*.exe AND the DLLs (rtlsdr.dll, ' +
        'libusb-1.0.dll) in one PATH folder; the dongle itself needs the ' +
        'WinUSB driver (Zadig, zadig.akeo.ie).',
    },
    rtl_fm: {
      role: 'RTL-SDR radio: analog FM demod',
      url: 'https://github.com/osmocom/rtl-sdr/releases',
    },
    rtl_power: {
      role: 'RTL-SDR radio: band scans',
      url: 'https://github.com/osmocom/rtl-sdr/releases',
    },
    nrsc5: {
      role: 'HD Radio decode (optional; enables the HD tabs + song art)',
      url: 'https://github.com/theori-io/nrsc5/releases',
    },
    redsea: {
      role: 'RDS station names (optional; analog FM freshness)',
      url: 'https://github.com/windytan/redsea',
    },
  };

  // (MediaHealthSnapshot declared at module scope, below the class.)

  // ---- TV tuner (OTA) scanning + station mapping (desktop shell) ---------

  private readonly nativeMedia = inject(NativeMediaService);
  readonly tuners = signal<string[]>([]);
  /**
   * Platform-specific explanation when the tuner list is empty. Only the
   * DESKTOP shell can be empty-with-a-hint: a browser renders the "Desktop app
   * required" card instead of this panel, so an empty list here always comes
   * from a machine that really has no tuner (Linux → /dev/dvb, Windows → the
   * BDA/TSDuck fix).
   */
  readonly tunerHint = signal<string>('');
  readonly scanFiles = signal<string[]>([]);
  readonly defaultScanFile = signal('');
  readonly scanAdapter = signal(0);
  readonly scanFile = signal('');
  readonly scanBusy = signal(false);
  /** Live progress line while a native scan job runs (Rust-side poll). */
  readonly scanProgress = signal<string | null>(null);
  readonly scanNotice = signal<string | null>(null);
  readonly scanError = signal<string | null>(null);
  readonly scannedChannels = signal<
    Array<{ id: string; rf_channel: number; service_id: number; vchannel: string | null; service_name: string | null }>
  >([]);
  readonly stationMappings = signal<Record<string, string>>({});
  readonly mappingInputs = signal<Record<string, string>>({});
  readonly mappingBusy = signal<Record<string, boolean>>({});
  readonly mappingError = signal<string | null>(null);
  /** Summary of the most recent completed scan (tab header line). */
  readonly lastScanSummary = signal<{ imported: number; finishedAtMs: number; outputFile: string | null } | null>(null);

  // ---- On-air EPG (PSIP) — native tuner EPG fetch (desktop shell) --------

  /** The last fetched mux guide; null until a fetch succeeds. */
  readonly epgGuide = signal<PsipGuide | null>(null);
  /** RF channel input for the next EPG fetch. */
  readonly epgRf = signal(2);
  /** Channel whose events are expanded in the guide table. */
  readonly epgOpenChannel = signal<string | null>(null);
  readonly epgBusy = signal(false);
  readonly epgError = signal<string | null>(null);
  /** Live stage of the running fetch (tuner_epg_status poll). */
  readonly epgProgress = signal<EpgProgress | null>(null);
  /** Channel whose events are shown; null = collapsed (header rows only). */
  readonly epgVisibleChannels = computed(() =>
    (this.epgGuide()?.channels ?? []).filter((c) => c.events.length > 0),
  );

  /**
   * Fetch the on-air EPG for one RF channel (PSIP over the native tuner).
   * Holds the DVB adapter ~10–25 s — the button disables while busy and
   * the same adapter-busy errors the scan path shows will surface here.
   */
  async fetchEpg(): Promise<void> {
    if (this.epgBusy()) {
      return;
    }
    const rf = this.epgRf();
    if (!Number.isFinite(rf) || rf < 2 || rf > 69) {
      this.epgError.set('Enter an ATSC RF channel (2–69).');
      return;
    }
    this.epgBusy.set(true);
    this.epgError.set(null);
    this.epgProgress.set(null);
    try {
      // The status poll fills epgProgress while the mux read runs.
      const guide = await this.nativeMedia.fetchTunerEpgWithProgress(rf, (p) =>
        this.epgProgress.set(p),
      );
      if (guide) {
        this.epgGuide.set(guide);
        this.epgOpenChannel.set(null);
      } else {
        this.epgError.set(
          this.nativeMedia.lastInvokeError() || 'EPG fetch is unavailable in this shell.',
        );
      }
    } finally {
      this.epgBusy.set(false);
    }
  }

  /** Human line for the running fetch's current stage. */
  epgProgressLabel(): string {
    const p = this.epgProgress();
    if (!p) {
      return 'Starting…';
    }
    switch (p.stage) {
      case 'tuning': return 'Tuning the mux…';
      case 'tables': return 'Reading guide tables…';
      case 'eit':
        return p.total > 0
          ? `Reading schedules (EIT ${p.done}/${p.total})…`
          : 'Reading schedules…';
      case 'ett':
        return p.total > 0
          ? `Reading descriptions (ETT ${p.done}/${p.total})…`
          : 'Reading descriptions…';
      case 'done': return 'Almost done…';
      default: return 'Working…';
    }
  }

  /** Toggle the expanded channel; only one stays open at a time. */
  toggleEpgChannel(vchannel: string): void {
    this.epgOpenChannel.update((cur) => (cur === vchannel ? null : vchannel));
  }

  /** The STT-anchored wall-clock time of one event row (start or end). */
  epgEventTime(row: PsipEventRow, end = false): string | null {
    const guide = this.epgGuide();
    if (!guide) {
      return null;
    }
    // station_clock_age_days > 0 (the Phoenix case: −7314 d) means the
    // encoder clock is dead — offsets are the only honest display.
    if (guide.stationClockAgeDays !== 0) {
      return null;
    }
    const gps = guide.stationGpsSeconds + row.startOffsetSeconds + (end ? row.durationSeconds : 0);
    return new Date((gps - 315_964_800) * 1000).toLocaleString();

  }

  /** Human line for an event's start: wall clock when anchored, else relative. */
  epgStartLabel(row: PsipEventRow): string {
    const when = this.epgEventTime(row);
    if (when) {
      return when;
    }
    const off = row.startOffsetSeconds;
    if (off < -60) {
      return `${Math.round(-off / 60)} min ago`;
    }
    if (off < 60) {
      return 'now';
    }
    return `in ${Math.round(off / 60)} min`;
  }

  // ---- Schedules Direct local-DB EPG (~/.xmltv/SchedulesDirect.DB) -------
  // The user's own SD capture written by tv_grab_zz_sdjson_sqlite:
  // account-scoped data staying on the account holder's machine, no tuner
  // time consumed, and 14 days of guide data instead of PSIP's 12 hours.

  /** Probe result for the local capture; null until the first probe. */
  readonly sdStatus = signal<SdEpgStatus | null>(null);
  /** Lineup selected for the next fetch (first found preselected). */
  readonly sdLineup = signal('');
  /** The last fetched lineup guide; null until a fetch succeeds. */
  readonly sdGuide = signal<SdGuide | null>(null);
  readonly sdBusy = signal(false);
  readonly sdError = signal<string | null>(null);
  /** Channel whose events are expanded in the SD guide table. */
  readonly sdOpenChannel = signal<string | null>(null);
  /** Channels with schedule rows, ready for the table. */
  readonly sdVisibleChannels = computed(() =>
    (this.sdGuide()?.channels ?? []).filter((c) => c.events.length > 0),
  );

  /** Probe the local SD capture and preselect the first lineup. */
  async probeSdEpg(): Promise<void> {
    const status = await this.nativeMedia.sdEpgStatus();
    if (status) {
      this.sdStatus.set(status);
      if (!this.sdLineup() && status.lineups.length > 0) {
        // Prefer an OTA lineup (the tuner-focused default) — the capture can
        // also hold satellite/cable lineups with thousands of channels whose
        // fetch takes minutes; the first-found alphabetical one is often such.
        const preferred =
          status.lineups.find((l) => l.lineup.includes('OTA')) ?? status.lineups[0];
        this.sdLineup.set(preferred.lineup);
      }
    } else {
      this.sdError.set(
        this.nativeMedia.lastInvokeError() || 'Schedules Direct probe is unavailable in this shell.',
      );
    }
  }

  /** Fetch the whole guide for the selected lineup (async read, seconds). */
  async fetchSdEpg(): Promise<void> {
    if (this.sdBusy()) {
      return;
    }
    const lineup = this.sdLineup();
    if (!lineup) {
      this.sdError.set('Choose a lineup first.');
      return;
    }
    this.sdBusy.set(true);
    this.sdError.set(null);
    try {
      const guide = await this.nativeMedia.fetchSdEpg(lineup);
      if (guide) {
        this.sdGuide.set(guide);
        this.sdOpenChannel.set(null);
      } else {
        this.sdError.set(
          this.nativeMedia.lastInvokeError() || 'Schedules Direct fetch is unavailable in this shell.',
        );
      }
    } finally {
      this.sdBusy.set(false);
    }
  }

  /** Toggle the expanded SD channel; only one stays open at a time. */
  toggleSdChannel(vchannel: string): void {
    this.sdOpenChannel.update((cur) => (cur === vchannel ? null : vchannel));
  }

  // ---- native SD capture client (link credentials + grab control) -------
  // The app refreshes the capture itself — no Perl/Strawberry on Windows,
  // no cron dependency. The link form posts a REAL login to validate, saves
  // username+hash into the capture exactly like the grabber's --configure,
  // and starts the first grab. Catch-up grabs run in-process afterwards.

  readonly sdGrab = signal<SdGrabStatus | null>(null);

  /** "automatic retry after …" for a grab standing down, else null. A
   *  refused account waits a day rather than re-logging in every tick. */
  sdRetryNote(grab: SdGrabStatus): string | null {
    const at = grab.retryAt;
    if (!at) {
      return null;
    }
    const ms = at * 1000;
    if (ms <= Date.now()) {
      return null;
    }
    return `automatic retry after ${new Date(ms).toLocaleString()}`;
  }

  /** "last attempt …" — dates a failure that may predate this launch. The
   *  shell persists the last outcome, so a capture that stopped days ago
   *  still says WHEN it stopped, not just why. */
  sdFailedAtNote(grab: SdGrabStatus): string | null {
    const at = grab.failedAt;
    if (!at) {
      return null;
    }
    return `last attempt ${new Date(at * 1000).toLocaleString()}`;
  }

  /** The one refusal retrying cannot clear: SD disabling JSON access for the
   *  account (4005). Saying so is the difference between "try again later"
   *  and knowing the fix is an email to SD support. */
  sdAccountRefusalHint(grab: SdGrabStatus): string | null {
    const err = (grab.error ?? '').toLowerCase();
    if (!err) {
      return null;
    }
    const refused = ['4005', 'json has been disabled', 'json_account_access_disabled'].some(
      (marker) => err.includes(marker),
    );
    return refused
      ? 'Schedules Direct has disabled JSON access for this account — only Schedules Direct support can re-enable it (service@schedulesdirect.org), so automatic retries will not clear this.'
      : null;
  }
  readonly sdLinkUser = signal('');
  readonly sdLinkPass = signal('');
  readonly sdLinkBusy = signal(false);
  readonly sdLinkError = signal<string | null>(null);
  private sdUnlisten: (() => void) | null = null;

  /** One-shot probe + subscription; idempotent across reloads. */
  async probeSdGrab(): Promise<void> {
    const status = await this.nativeMedia.sdGrabStatus();
    if (status) {
      this.sdGrab.set(status);
    }
    if (!this.sdUnlisten) {
      this.sdUnlisten = (await this.nativeMedia.onSdGrabEvent((s) => {
        // Every phase tick lands here — “lineups”, “schedules”, … — so the
        // button never needs a poll loop.
        this.sdGrab.set(s);
        if (s.error) {
          this.sdLinkError.set(s.error);
        } else if (!s.running) {
          // A finished grab may have pulled a NEW lineup (or changed the
          // channels one carries), so the guide-source list and the coverage
          // are both stale from that moment on. Re-read them here: the user
          // has just done the one thing adding a lineup needs.
          void this.afterSdGrab();
        }
      })) ?? null;
    }
  }

  /** Validate + save credentials, then fire the first grab. */
  async linkSdAccount(): Promise<void> {
    if (this.sdLinkBusy()) {
      return;
    }
    this.sdLinkBusy.set(true);
    this.sdLinkError.set(null);
    try {
      const ok = await this.nativeMedia.sdLinkAccount(
        this.sdLinkUser().trim(),
        this.sdLinkPass(),
      );
      if (ok === null) {
        this.sdLinkError.set(
          this.nativeMedia.lastInvokeError() || 'SD linking is unavailable in this shell.',
        );
      } else {
        // The grab phase events stream in via sd://grab.
        this.sdLinkPass.set('');
      }
    } catch (e) {
      this.sdLinkError.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.sdLinkBusy.set(false);
    }
  }

  /** Re-read the capture and the coverage after a grab finishes. */
  private async afterSdGrab(): Promise<void> {
    if (!this.bridge.isDesktop) {
      return;
    }
    await this.probeSdEpg();
    if (this.epgCoverage()) {
      await this.loadEpgCoverage(true);
    }
  }

  /** Manual refresh — the scheduler also grabs on launch/per hour. */
  async grabSdNow(): Promise<void> {
    await this.nativeMedia.sdGrabNow();
  }

  ngOnDestroy(): void {
    this.sdUnlisten?.();
    this.sdUnlisten = null;
  }

  /**
   * Human freshness line for the local capture: a stale grab must be
   * visible, not silently trusted (the guide's own clock pins it to the
   * day the grab last ran).
   */
  sdFreshnessLabel(): string | null {
    const status = this.sdStatus();
    if (!status?.available) {
      return null;
    }
    const age = status.ageDays;
    if (age == null) {
      return null;
    }
    if (age <= 0) {
      return 'Capture downloaded today — fresh.';
    }
    if (age <= 7) {
      return `Capture downloaded ${age} day${age === 1 ? '' : 's'} ago.`;
    }
    return `Capture downloaded ${age} days ago — re-run tv_grab_zz_sdjson_sqlite to refresh.`;
  }

  /** Wall-clock label for an SD event boundary (offsets are real UTC). */
  sdEventLabel(row: { startOffsetSeconds: number }): string {
    const off = row.startOffsetSeconds;
    if (off < -60) {
      const mins = Math.round(-off / 60);
      return mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min ago` : `${mins} min ago`;
    }
    if (off < 60) {
      return 'now';
    }
    const mins = Math.round(off / 60);
    return mins >= 60 ? `in ${Math.floor(mins / 60)} h ${mins % 60} min` : `in ${mins} min`;
  }

  // ---- Media subsystem diagnostics (media_health drawer) -----------------

  readonly mediaHealth = signal<MediaHealthSnapshot | null>(null);
  readonly mediaHealthError = signal<string | null>(null);
  readonly mediaHealthOpen = signal(false);

  /**
   * The background gate's own record. A nightly job only runs on a quiet box,
   * so a box that records all evening defers all of it — and nothing anywhere
   * else would ever say that the feed summaries were waiting for a window.
   * `null` means this shell cannot answer, which is not the same as "idle".
   */
  readonly schedule = signal<ScheduleStatus | null>(null);

  async refreshSchedule(): Promise<void> {
    try {
      this.schedule.set(await this.bridge.scheduleStatus());
    } catch {
      this.schedule.set(null);
    }
  }

  readonly scheduleBusyLine = computed(() => scheduleBusyLine(this.schedule()));
  readonly scheduleIdleLine = computed(() => idleShareLine(this.schedule()));
  readonly scheduleBars = computed(() => idleBars(this.schedule()));
  readonly scheduleJobs = computed(() => jobLines(this.schedule()));

  /**
   * The DVR queue's attention list, for this drawer.
   *
   * A headless box has no page open, and a scheduled capture that never
   * recorded is exactly what somebody opens About to find out about. The rows
   * come from the SAME `attentionRows` Coming up draws — one computation, so the
   * two surfaces cannot describe one queue differently.
   */
  readonly attention = signal<AttentionRow[]>([]);
  readonly attentionLoaded = signal(false);

  async refreshAttention(): Promise<void> {
    try {
      const rows = await this.nativeMedia.dvrSchedulesList();
      this.attention.set(rows ? attentionRows(rows.map(attentionInputFromWire), Date.now()) : []);
    } catch {
      // An older shell (or a LAN gateway that does not route it) is not a
      // drawer that will not open: the queue is a read, and a failed read is an
      // empty section rather than a broken tab.
      this.attention.set([]);
    } finally {
      this.attentionLoaded.set(true);
    }
  }

  async toggleMediaHealth(): Promise<void> {
    this.mediaHealthOpen.set(!this.mediaHealthOpen());
    if (this.mediaHealthOpen()) {
      // A fresh open reads the record as it is; last visit's "cleared N" is not
      // a fact about this one. Both reads are cheap (in-memory state, one small
      // file) and both belong to the drawer, so they load together.
      this.freedViewsNotice.set(null);
      await Promise.all([
        this.refreshMediaHealth(),
        this.refreshDeployCuts(),
        this.refreshDeployVersions(),
        // The repair record's own shape is drawn here beside the other records,
        // so the drawer reads it with them rather than relying on the
        // Connection tab having been opened first.
        this.refreshRepairs(),
        // The index is the one worker here that raises nothing when it stops.
        this.refreshEntityStall(),
        // And the gate those workers wait on: idle windows and what is stuck.
        this.refreshSchedule(),
        // ...and the DVR queue itself: an airing waiting for a slot or one that
        // never recorded, read where a box with no screen can answer.
        this.refreshAttention(),
      ]);
    }
  }

  // ---- Deploy record (About → Media health) -------------------------------
  //
  // A deploy replaces the binary, and dpkg stops the unit doing it: a scheduled
  // capture in flight is cut. The app resumes the airing at startup and joins
  // the parts, so the library shows one continuous capture and NOTHING else on
  // the box names the interruption. The deploy script writes
  // `<app-data>/deploy-cuts.json` itself once the new build is live, and every
  // deploy writes an entry — a quiet deploy says `none`, which is how it is
  // told apart from a box nobody has deployed (a record with no entries).
  readonly deployCuts = signal<DeployCut[]>([]);
  readonly deployCutsLoaded = signal(false);

  async refreshDeployCuts(): Promise<void> {
    // A LAN gateway can answer 500 for anything it does not route and an older
    // shell has no such command: the record is a nicety, so a failure is an
    // empty list rather than a drawer that will not open.
    try {
      this.deployCuts.set(await this.bridge.deployCuts());
    } catch {
      this.deployCuts.set([]);
    } finally {
      this.deployCutsLoaded.set(true);
    }
  }

  /**
   * One sentence for a deploy entry: what it did to the scheduled recordings.
   *
   * The rows are the app's own naming ("Bull (ION) — ends 18:00"), so the
   * sentence names them rather than counting, and a long night is shortened —
   * a list of twelve is not readable at ten feet.
   */
  deployCutSentence(cut: DeployCut): string {
    const rows = (cut.recordings ?? []).map((row) => row.trim()).filter((row) => !!row);
    const named = (limit: number): string => {
      const shows = rows.slice(0, limit).join(', ');
      return rows.length > limit ? `${shows} and ${rows.length - limit} more` : shows;
    };
    switch (cut.outcome) {
      case 'cut':
        if (!rows.length) return 'cut a recording in flight';
        return `cut ${rows.length === 1 ? 'a recording' : `${rows.length} recordings`}: ${named(2)}`;
      case 'waited':
        if (!rows.length) return `waited ${cut.waitedSecs}s for a recording to finish`;
        return `waited ${cut.waitedSecs}s for ${named(2)} to finish`;
      case 'unknown':
        // The last look that could ask is what the rows are; saying so keeps a
        // stale list from reading as this deploy's own finding.
        return rows.length
          ? `could not ask what was recording — the last look said ${named(2)}`
          : 'could not ask the app what was recording';
      case 'none':
        return 'no recording in flight — nothing was cut';
      default:
        return cut.outcome ? `outcome: ${cut.outcome}` : 'no outcome recorded';
    }
  }

  // ---- Deploy versions (About → Media health) ----------------------------
  //
  // The cut record above answers "did that update cut a recording?"; this
  // answers "which builds has this box actually run?", which is what a version
  // number in a support conversation is asking — and the only trace a deploy
  // that cut nothing leaves. The ledger is the box's own file, written once a
  // build is proven live, so it outlives the process it replaced. \`null\` is
  // "this shell cannot answer" (an older build, no desktop runtime), which is
  // not the same as an empty ledger.
  readonly deployVersions = signal<DeployVersion[] | null>(null);
  /** The captures whose own sidecar says a deploy cut them. */
  readonly cutCaptures = signal<CutCapture[]>([]);

  /** The build running NOW — what makes a rollback visible in both records. */
  readonly appVersion = signal<string | null>(null);

  async refreshDeployVersions(): Promise<void> {
    try {
      this.deployVersions.set(await this.bridge.deployVersions());
      this.appVersion.set(await this.bridge.appVersion());
      this.cutCaptures.set(await this.bridge.deployCutCaptures());
    } catch {
      this.deployVersions.set(null);
    }
  }

  /**
   * The library row a deploy's cut became, when the capture's own mark names
   * that build. Two deploys can carry the same version only with the repeat
   * override, so the nearest stamp decides between them.
   */
  cutCapture(cut: DeployCut): CutCapture | null {
    const same = this.cutCaptures().filter((row) => row.version === cut.version);
    if (!same.length) return null;
    return same.reduce((best, row) =>
      Math.abs(row.atMs - cut.atMs) < Math.abs(best.atMs - cut.atMs) ? row : best,
    );
  }

  /** "the capture it cut is in the library: Bull — one file made of 3 parts". */
  cutCaptureNote(cut: DeployCut): string {
    const capture = this.cutCapture(cut);
    if (!capture) return '';
    const title = capture.title || 'a capture';
    const parts =
      capture.parts > 1 ? ` — one file made of ${capture.parts} parts` : '';
    return `the capture it cut is in the library: ${title}${parts}`;
  }

  /** The `0.2.N` build number, for comparing two versions; null if neither is one. */
  private buildNumber(version: string | null | undefined): number | null {
    const match = String(version ?? '').match(/\d+\.\d+\.(\d+)/);
    return match ? Number(match[1]) : null;
  }

  /** Did the shell answer the ledger read at all? (An array, even empty.) */
  ledgerAnswered(): boolean {
    return Array.isArray(this.deployVersions());
  }

  /** Is a deploy-record entry one of the versions this box's ledger knows? */
  cutInLedger(cut: DeployCut): boolean {
    return (this.deployVersions() ?? []).some((entry) => entry.version === cut.version);
  }

  /**
   * Where a deploy-record entry stands against the build RUNNING now: the one
   * that is installed says so, and one NEWER than it means the box has since
   * been rolled back. An older entry is ordinary history and says nothing.
   */
  cutStanding(cut: DeployCut): string {
    const current = this.buildNumber(this.appVersion());
    const mine = this.buildNumber(cut.version);
    if (current === null || mine === null) return '';
    if (mine === current) return 'installed now';
    return mine > current ? 'newer than the build running now' : '';
  }

  /**
   * The rollback neither record states on its own: some build newer than the
   * one running has been deployed HERE. A hand-installed older deb writes no
   * ledger line and no cut record, so the newest entry is the evidence.
   */
  rollbackNote(): string {
    const current = this.buildNumber(this.appVersion());
    if (current === null) return '';
    const newer = (this.deployVersions() ?? [])
      .filter((entry) => (this.buildNumber(entry.version) ?? 0) > current)
      .sort((a, b) => (this.buildNumber(b.version) ?? 0) - (this.buildNumber(a.version) ?? 0))[0];
    if (!newer) return '';
    return `this box has run ${newer.version} — an older build is installed now (rolled back?)`;
  }

  private async refreshMediaHealth(): Promise<void> {
    const snapshot = await this.nativeMedia.mediaHealth();
    if (snapshot) {
      this.mediaHealth.set(snapshot);
      this.mediaHealthError.set(null);
    } else {
      this.mediaHealthError.set(this.nativeMedia.lastInvokeError() ?? 'media_health unavailable');
    }
  }

  /** What the last Clear of the stopped-stream record did (null = never pressed). */
  readonly freedViewsNotice = signal<string | null>(null);

  /**
   * Forget the stopped-stream record (the lease janitor's log in
   * `<app-data>/freed-views.json`).
   *
   * It is a DIAGNOSTIC: a sweep is reported once and then the next one should
   * start clean, so this clears in place rather than re-reading `media_health`
   * (a clear touches no session, and the sessions list above is what a re-read
   * would repaint). A shell that cannot answer is said so plainly — the record
   * is still there, and a button that empties the page anyway would be lying.
   */
  async clearFreedViews(): Promise<void> {
    const dropped = await this.bridge.freedViewsClear();
    if (dropped === null) {
      this.freedViewsNotice.set('this build cannot clear the record');
      return;
    }
    const health = this.mediaHealth();
    if (health) {
      this.mediaHealth.set({ ...health, idleViewsFreed: [] });
    }
    this.freedViewsNotice.set(
      dropped > 0 ? `cleared ${dropped} stopped stream${dropped === 1 ? '' : 's'}` : 'nothing to clear',
    );
  }

  /** GPU pill for the media-health drawer; undefined-safe for older shells. */
  gpuLabel(): string {
    const gpu = this.mediaHealth()?.gpu;
    if (!gpu) return '❓ unknown';
    return gpu.startsWith('accelerated') ? `✅ ${gpu}` : `⚠️ ${gpu}`;
  }

  dongleLabel(): string {
    switch (this.mediaHealth()?.dongle) {
      case 'present': return '✅ attached';
      case 'busy': return '⚠️ busy (another tool holds it)';
      case 'absent': return '❌ not found';
      default: return '❓ unknown';
    }
  }

  /**
   * The DVR's real concurrency ceiling, the way the shell computes it: the
   * tuner count capped by what the encode path can carry (`dvr_ota_capacity`).
   * A Pi 4B enumerates two tuners and carries one HD capture, so the pill says
   * which of the two is the limit — the answer to "why did my second recording
   * not start?" without a bench session.
   */
  otaCapacityLabel(): string {
    const health = this.mediaHealth();
    const tuners = Number(health?.tuners ?? 0);
    const capacity = Number(health?.otaCapacity ?? 0);
    if (!health || (capacity <= 0 && tuners <= 0)) {
      return '❓ unknown';
    }
    // An older shell reports tuners only — the adapter count is then the one
    // limit known, and it is a limit, so do not call it unknown.
    if (capacity <= 0) {
      return tuners === 1 ? '1 at a time (1 tuner)' : `${tuners} at a time (${tuners} tuners)`;
    }
    const atATime = `${capacity} at a time`;
    if (capacity < tuners) {
      return `⚠️ ${atATime} (${tuners} tuners — the encode path is the limit)`;
    }
    return `✅ ${atATime} (${tuners} ${tuners === 1 ? 'tuner' : 'tuners'})`;
  }

  /** The play URL a mapping points at (jar scheme): atsc://rf=<ch>;program=<sid>. */
  atscUrlFor(rf: number, serviceId: number): string {
    return `atsc://rf=${rf};program=${serviceId}`;
  }

  private async refreshTuners(): Promise<void> {
    const info = await this.nativeMedia.listTuners();
    if (!info) {
      return;
    }
    this.tuners.set(info.tuners);
    this.tunerHint.set(info.hint ?? '');
    this.scanFiles.set(info.scanFiles);
    this.defaultScanFile.set(info.defaultScanFile);
    if (!this.scanFile()) {
      this.scanFile.set(info.defaultScanFile || info.scanFiles[0] || '');
    }
  }

  private async refreshScannedChannels(): Promise<void> {
    const [channels, mappings] = await Promise.all([
      this.nativeMedia.listScannedChannels(),
      this.nativeMedia.listStationMappings(),
    ]);
    this.scannedChannels.set(
      channels.map((c) => ({
        id: c.id,
        rf_channel: c.rf_channel,
        service_id: c.service_id,
        vchannel: c.vchannel,
        service_name: c.service_name,
      })),
    );
    const map: Record<string, string> = {};
    for (const m of mappings) {
      map[m.scanned_channel_id] = m.station_id;
    }
    this.stationMappings.set(map);
  }

  async runTunerScan(): Promise<void> {
    if (this.scanBusy()) {
      return;
    }
    this.scanBusy.set(true);
    this.scanNotice.set(null);
    this.scanError.set(null);
    try {
      const result = await this.nativeMedia.runTunerScan({
        scanFile: this.scanFile() || undefined,
        adapter: this.scanAdapter(),
        replaceExisting: false,
      });
      if (!result) {
        // The invoke failed and returned null — show the real reason (Rust
        // error string) rather than a generic "unavailable".
        this.scanError.set(
          this.nativeMedia.lastInvokeError() || 'Tuner scanning is unavailable in this shell.',
        );
        return;
      }
      if (result.started) {
        // Native background job accepted: poll its status to completion.
        await this.awaitNativeScan();
        return;
      }
      if (result.native) {
        // started=false + native=true means a job is already running.
        this.scanError.set('A scan is already running.');
        return;
      }
      // Legacy dvbv5-scan fallback: resolves when the sweep is finished.
      if (result.success) {
        this.scanNotice.set(`Scan finished — imported ${result.imported} service(s).`);
        this.lastScanSummary.set({
          imported: result.imported,
          finishedAtMs: Date.now(),
          outputFile: result.outputFile,
        });
        await this.refreshScannedChannels();
      } else {
        this.scanError.set(result.error || 'The scan failed.');
      }
    } finally {
      this.scanBusy.set(false);
    }
  }

  /** Stop the running band scan (Windows: tsscan sweeps for minutes). */
  async cancelScan(): Promise<void> {
    const cancelled = await this.nativeMedia.cancelTunerScan();
    if (cancelled) {
      this.scanNotice.set('Stopping the scan…');
    } else {
      this.scanNotice.set('This scan cannot be interrupted.');
    }
  }

  /** Poll the native scan job every 500 ms until it reaches a terminal phase. */
  private async awaitNativeScan(): Promise<void> {
    for (;;) {
      const status: TunerScanStatus | null = await this.nativeMedia.tunerScanStatus();
      if (!status) {
        this.scanError.set('Lost contact with the scan job.');
        return;
      }
      if (status.phase === 'scanning') {
        // Windows band scans report locked muxes while sweeping (services
        // only appear once the tables are read), so show whichever counter
        // the job actually fills.
        // `locked` only exists on the Windows job (and is 0 while sweeping),
        // so test for presence, not truthiness — and never print undefined.
        const detail =
          status.locked !== undefined && status.locked !== null
            ? `${status.locked} mux(es) locked`
            : `${status.found ?? 0} service(s) found`;
        this.scanProgress.set(
          `Scanning RF ${status.currentRf} (${status.done}/${status.total}) — ${detail}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      if (status.phase === 'error') {
        this.scanError.set(status.error || 'The scan failed.');
        return;
      }
      this.scanProgress.set(null);
      if (status.imported === 0) {
        // A zero-service scan is a signal answer, not a failure: say WHICH
        // one (nothing locked = no RF reaching the tuner).
        const why = status.locked
          ? `${status.locked} mux(es) locked but no tables readable`
          : 'no locked mux — check the antenna/tuner';
        const reaped = status.reaped ? `; cleared ${status.reaped} stale scan process(es)` : '';
        this.scanNotice.set(`Scan finished — no services found (${why}${reaped}).`);
      } else {
        const locked = status.locked ? `, ${status.locked} mux(es) locked` : '';
        this.scanNotice.set(
          `Scan finished — imported ${status.imported} service(s)${locked}.`,
        );
      }
      this.lastScanSummary.set({
        imported: status.imported,
        finishedAtMs: Date.now(),
        outputFile: status.outputFile ?? null,
      });
      await this.refreshScannedChannels();
      return;
    }
  }

  onMappingInput(id: string, value: string): void {
    this.mappingInputs.update((m) => ({ ...m, [id]: value }));
  }

  // ---- SD capture stations for the mapping picker -------------------------
  // The local Schedules Direct capture holds the user's OWN account-scoped
  // station list; its ids (<CALLSIGN>.us@SD) join the sweep directly, and
  // the XMLTV bridge mints the same ids — three views of one convention.

  /** Stations from the capture, channum-ordered; null while loading. */
  readonly sdStations = signal<SdStationInfo[] | null>(null);
  /** The capture error, distinct from "no OTA lineup in the capture". */
  readonly sdStationsError = signal<string | null>(null);
  /** The scan row whose picker is open (one at a time). */
  readonly sdPickerFor = signal<string | null>(null);
  /** Filter text for the open picker. */
  readonly sdStationFilter = signal('');
  /** Logo URLs that failed to load (offline / blocked) → monogram instead. */
  readonly sdLogoFailures = signal<Set<string>>(new Set());
  /** The open picker's rows, filtered (case-insensitive contains). */
  readonly sdPickerOptions = computed(() => {
    const q = this.sdStationFilter().trim().toLowerCase();
    const base = this.sdStations() ?? [];
    const filtered = q
      ? base.filter(
          (s) =>
            s.callsign.toLowerCase().includes(q) ||
            (s.displayName ?? '').toLowerCase().includes(q) ||
            (s.affiliate ?? '').toLowerCase().includes(q) ||
            (s.channum ?? '').includes(q),
        )
      : base;
    // Cap the DOM: a 120-station lineup renders fine, 2k would not.
    return filtered.slice(0, 60);
  });

  logoFailed(stationId: string): boolean {
    return this.sdLogoFailures().has(stationId);
  }

  markLogoFailed(stationId: string): void {
    this.sdLogoFailures.update((s) => new Set(s).add(stationId));
  }

  /**
   * Auto-map suggestions for every unmapped scan row, ranked. Joins, in
   * order of trust:
   *  1. Broadcaster facts — SD's lineup entry carries the physical RF
   *     (uhfVhf) and minor virtual number (atscMinor): scan row
   *     (rf, service_id) == (uhfVhf, atscMinor) is the tuner's own
   *     identity and survives every remap (virtual 22.7 on physical 18).
   *  2. Virtual channel — scan vchannel == SD channum ("33.4").
   *  3. Callsign — squeezed scan name == squeezed SD callsign.
   *  4. Name — squeezed scan name (≥4 chars) inside SD name/affiliate.
   * Each scan row takes at most ONE suggestion (its best); rows with a
   * short squeezed name only match by facts or vchannel — "3" matches
   * dozens of names.
   */
  readonly sdAutoMapSuggestions = computed<SdAutoMapSuggestion[]>(() => {
    const stations = this.sdStations() ?? [];
    if (stations.length === 0) {
      return [];
    }
    const out: SdAutoMapSuggestion[] = [];
    for (const row of this.scannedChannels()) {
      if (this.stationMappings()[row.id]) {
        continue; // mapped rows stay untouched
      }
      let pick: SdAutoMapSuggestion | null = null;
      for (const st of stations) {
        let why: SdAutoMapSuggestion['why'] | null = null;
        if (
          st.uhfVhf != null && st.atscMinor != null &&
          st.uhfVhf === row.rf_channel && st.atscMinor === row.service_id
        ) {
          why = 'broadcaster facts';
        } else if (row.vchannel && st.channum === row.vchannel) {
          why = 'virtual channel';
        }
        const name = normId(row.service_name ?? '');
        if (!why && name.length >= 4) {
          if (name === normId(st.callsign)) {
            why = 'callsign';
          } else if (
            [st.displayName ?? '', st.affiliate ?? '']
              .map(normId)
              .some((h) => h.includes(name))
          ) {
            why = 'name';
          }
        }
        if (why && (!pick || rank(why) < rank(pick.why))) {
          pick = { rowId: row.id, station: st, why };
        }
      }
      if (pick) {
        out.push(pick);
      }
    }
    return out;

    function rank(why: SdAutoMapSuggestion['why']): number {
      switch (why) {
        case 'broadcaster facts': return 0;
        case 'virtual channel': return 1;
        case 'callsign': return 2;
        default: return 3;
      }
    }
  });

  /** This row's auto-map suggestion, if the row is still unfilled. */
  sdSuggestionFor(rowId: string): SdAutoMapSuggestion | null {
    if (this.mappingInputs()[rowId] || this.stationMappings()[rowId]) {
      return null;
    }
    return this.sdAutoMapSuggestions().find((s) => s.rowId === rowId) ?? null;
  }

  /**
   * Apply every auto-map suggestion whose station is not already claimed
   * by an earlier row (double-picking a guide station would double-count
   * its schedule rows). Idempotent and conservative: rows that already
   * have a saved mapping OR a typed/filled input are left alone. Returns
   * how many inputs were filled.
   */
  autoMapSd(): number {
    const claimed = new Set<string>(
      [...Object.values(this.stationMappings()), ...Object.values(this.mappingInputs())].filter(
        (id) => this.isSdStationId(id),
      ),
    );
    let applied = 0;
    for (const sug of this.sdAutoMapSuggestions()) {
      if (
        claimed.has(sug.station.stationId) ||
        this.mappingInputs()[sug.rowId] ||
        this.stationMappings()[sug.rowId]
      ) {
        continue;
      }
      this.onMappingInput(sug.rowId, sug.station.stationId);
      claimed.add(sug.station.stationId);
      applied++;
    }
    return applied;
  }

  /**
   * Stored SD mappings that point at the WRONG station, with the station
   * they should point at.
   *
   * Why this exists: SD lists one callsign PER SUBCHANNEL (KUTPDT,
   * KUTPDT2, KUTPDT3…), while a scan row carries the parent brand on its
   * own virtual channel ("45.1 KUTP"). A mapping saved one subchannel off
   * (KUTPDT4 for 45.1) is silently accepted and then fills that channel's
   * guide with its NEIGHBOUR's schedule — the row looks populated, so
   * nothing signals the mistake. Bench 2026-10-24: 16 of 60 saved
   * mappings were off by one like this.
   *
   * Detection is the scan row's OWN identity: its vchannel must equal the
   * mapped station's channum. When it does not, the replacement is the
   * station on that vchannel — preferring the unique one whose
   * broadcaster facts (physical RF + minor) match the scan row, then a
   * lone candidate. Two candidates and no fact match = left alone (the
   * capture legitimately lists some virtual numbers twice, e.g. two 35.1
   * rows), because guessing there would rewrite a right mapping.
   */
  readonly sdMappingRepairs = computed<SdMappingRepair[]>(() => {
    const stations = this.sdStations() ?? [];
    if (stations.length === 0) {
      return [];
    }
    const byId = new Map<string, SdStationInfo>();
    const byChannel = new Map<string, SdStationInfo[]>();
    for (const st of stations) {
      byId.set(st.stationId.trim().toLowerCase(), st);
      const vch = (st.channum ?? '').trim();
      if (!vch) {
        continue;
      }
      const bucket = byChannel.get(vch);
      if (bucket) {
        bucket.push(st);
      } else {
        byChannel.set(vch, [st]);
      }
    }
    const out: SdMappingRepair[] = [];
    for (const row of this.scannedChannels()) {
      const mappedId = (this.stationMappings()[row.id] ?? '').trim();
      if (!this.isSdMapping(mappedId)) {
        continue;
      }
      const current = byId.get(mappedId.toLowerCase());
      const vch = (row.vchannel ?? '').trim();
      if (!current || !vch || !current.channum || current.channum === vch) {
        continue;
      }
      const candidates = (byChannel.get(vch) ?? []).filter(
        (st) => st.stationId.trim().toLowerCase() !== mappedId.toLowerCase(),
      );
      const facts = candidates.filter(
        (st) =>
          st.uhfVhf != null &&
          st.atscMinor != null &&
          st.uhfVhf === row.rf_channel &&
          st.atscMinor === row.service_id,
      );
      const to = facts.length === 1 ? facts[0] : candidates.length === 1 ? candidates[0] : null;
      if (to) {
        out.push({ rowId: row.id, fromId: mappedId, from: current, to });
      }
    }
    return out;
  });

  /** True while the mapping-repair sweep runs. */
  readonly repairSdBusy = signal(false);

  /**
   * Re-point every wrong SD mapping at the station its own virtual channel
   * names, and persist it (the row keeps its tuner URL, so playback is
   * untouched — only the guide source changes). Returns how many were
   * rewritten. Never deletes a mapping and never touches a row whose
   * mapping is already right.
   */
  async repairSdMappings(): Promise<number> {
    if (this.repairSdBusy()) {
      return 0;
    }
    this.repairSdBusy.set(true);
    this.mappingError.set(null);
    let fixed = 0;
    try {
      for (const repair of this.sdMappingRepairs()) {
        const row = this.scannedChannels().find((r) => r.id === repair.rowId);
        if (!row) {
          continue;
        }
        const ok = await this.nativeMedia.putStationMapping({
          scannedChannelId: row.id,
          stationId: repair.to.stationId,
          channelUrl: this.atscUrlFor(row.rf_channel, row.service_id),
          channelName: null,
          confidence: 'repaired',
        });
        if (ok) {
          this.stationMappings.update((m) => ({ ...m, [row.id]: repair.to.stationId }));
          this.mappingInputs.update((m) => ({ ...m, [row.id]: repair.to.stationId }));
          fixed++;
        } else {
          this.mappingError.set(
            this.nativeMedia.lastInvokeError() ?? 'Failed to save the mapping.',
          );
          break;
        }
      }
    } finally {
      this.repairSdBusy.set(false);
    }
    return fixed;
  }

  // ---- IPTV guide coverage ----------------------------------------------
  //
  // The name bridge covers most brands, but a FAST channel the one streaming
  // lineup does not carry (or one whose guide name is nothing like the
  // catalog's) stays a guide gap forever. This is the honest answer instead of
  // guessing: show the gap, offer the closest guide channels, and let the user
  // pick once. The choice is stored in `iptv_epg_map` and wins over the bridge
  // on every later collection.

  readonly epgCoverage = signal<EpgCoverage | null>(null);
  readonly epgCoverageBusy = signal(false);
  readonly epgCoverageError = signal<string | null>(null);
  /** Station whose guide picker is open (one at a time). */
  readonly epgPickerFor = signal<string | null>(null);
  readonly epgCandidates = signal<EpgCandidates | null>(null);
  readonly epgPickerBusy = signal(false);
  readonly epgMapNotice = signal<string | null>(null);

  /**
   * Every lineup in the capture, with whether the internet guide READS it.
   * `sd_epg::iptv_lineups` takes every non-OTA lineup, so a satellite or
   * cable package is a guide source too — that is the whole point of showing
   * this list: a brand no current lineup carries may still be covered by one
   * the account could add.
   */
  readonly epgLineups = computed(() =>
    (this.sdStatus()?.lineups ?? []).map((lu) => ({
      ...lu,
      read: !lu.lineup.includes('OTA'),
    })),
  );

  /** Open the Schedules Direct account page, where a lineup is added. */
  openSdLineups(): void {
    void this.bridge.openExternal('https://schedulesdirect.org/');
  }

  /** Read the coverage summary for every starred IPTV channel. */
  async loadEpgCoverage(forceCapture = false): Promise<void> {
    if (!this.bridge.isDesktop || this.epgCoverageBusy()) {
      return;
    }
    this.epgCoverageBusy.set(true);
    this.epgCoverageError.set(null);
    try {
      // The panel names the lineups it READS, and a lineup added on the
      // Schedules Direct account only shows up after a grab — so the button
      // and a finished grab re-probe the capture instead of reusing a stale
      // answer (opening the tab already probes it once).
      if (forceCapture || !this.sdStatus()) {
        await this.probeSdEpg();
      }
      const favorites = (await this.nativeMedia.favoritesList('iptv')) ?? [];
      const ids = favorites.map((f) => f.station_id).filter(Boolean);
      this.epgCoverage.set(await this.nativeMedia.iptvEpgCoverage(ids));
    } catch {
      this.epgCoverageError.set(
        this.nativeMedia.lastInvokeError() ?? 'Could not read the guide coverage.',
      );
    } finally {
      this.epgCoverageBusy.set(false);
    }
  }

  /** Open (or close) the guide-channel list for one station. */
  async toggleEpgPicker(stationId: string): Promise<void> {
    if (this.epgPickerFor() === stationId) {
      this.epgPickerFor.set(null);
      this.epgCandidates.set(null);
      return;
    }
    this.epgPickerFor.set(stationId);
    this.epgCandidates.set(null);
    this.epgMapNotice.set(null);
    this.epgPickerBusy.set(true);
    try {
      this.epgCandidates.set(await this.nativeMedia.iptvEpgCandidates(stationId));
    } catch {
      this.epgCoverageError.set(
        this.nativeMedia.lastInvokeError() ?? 'Could not read the capture’s channels.',
      );
    } finally {
      this.epgPickerBusy.set(false);
    }
  }

  /** Store one hand-picked guide channel and collect its rows right away. */
  async saveEpgMap(stationId: string, candidate: EpgCandidate): Promise<void> {
    if (this.epgPickerBusy()) {
      return;
    }
    this.epgPickerBusy.set(true);
    this.epgMapNotice.set(null);
    try {
      const label = `${candidate.name || candidate.callsign || candidate.sdStation} · ${candidate.vchannel}`;
      const saved = await this.nativeMedia.iptvEpgMapSet(
        stationId,
        candidate.sdStation,
        candidate.lineup,
        label,
      );
      if (!saved) {
        this.epgMapNotice.set(
          this.nativeMedia.lastInvokeError() ?? 'Could not save that guide channel.',
        );
        return;
      }
      const refreshed = await this.nativeMedia.iptvEpgRefresh([stationId]);
      this.epgPickerFor.set(null);
      this.epgCandidates.set(null);
      this.epgMapNotice.set(
        refreshed && refreshed.stations > 0
          ? 'Mapped — the guide now has airings for this channel.'
          : 'Mapped. The capture holds no airings for it yet (refresh the capture, then try again).',
      );
      await this.loadEpgCoverage();
    } finally {
      this.epgPickerBusy.set(false);
    }
  }

  /** Drop the hand-picked channel and let the bridge decide again. */
  async clearEpgMap(stationId: string): Promise<void> {
    if (this.epgPickerBusy()) {
      return;
    }
    this.epgPickerBusy.set(true);
    this.epgMapNotice.set(null);
    try {
      await this.nativeMedia.iptvEpgMapSet(stationId, null);
      await this.nativeMedia.iptvEpgRefresh([stationId]);
      this.epgMapNotice.set('Back to automatic matching.');
      await this.loadEpgCoverage();
    } finally {
      this.epgPickerBusy.set(false);
    }
  }

  /** Load the capture's station list (once; retried by request). */
  async loadSdStations(): Promise<void> {
    if (this.sdStations() !== null && !this.sdStationsError()) {
      return;
    }
    this.sdStationsError.set(null);
    // Scope to the OTA lineup: the capture may also carry satellite
    // lineups whose thousands of channels don't belong in a tuner map.
    // An empty answer means the capture lacks that exact lineup id —
    // fall back to "any OTA lineup" before giving up.
    let stations = await this.nativeMedia.sdEpgStations(SD_OTA_LINEUP);
    if (stations && stations.length === 0) {
      stations = await this.nativeMedia.sdEpgStations();
    }
    if (stations && stations.length > 0) {
      this.sdStations.set(stations);
    } else {
      this.sdStationsError.set(
        this.nativeMedia.lastInvokeError()
          ?? 'No OTA stations found in the Schedules Direct capture.',
      );
    }
  }

  /** Open the picker for one row, loading the capture list on first use. */
  async openSdPicker(rowId: string): Promise<void> {
    if (this.sdPickerFor() === rowId) {
      this.sdPickerFor.set(null);
      return;
    }
    this.sdPickerFor.set(rowId);
    this.sdStationFilter.set('');
    await this.loadSdStations();
  }

  /** Fill the row's mapping input with the picked SD station id. */
  pickSdStation(rowId: string, stationId: string): void {
    this.onMappingInput(rowId, stationId);
    this.sdPickerFor.set(null);
  }

  /**
   * True when the stored mapping points at a Schedules Direct station
   * (`<CALLSIGN>.<cc>@SD`). The country is part of the mint, so `.ca@SD` is
   * just as much an SD station as `.us@SD` — a `.us`-only test made a
   * Canadian mapping look like a catalog id and drop out of every lookup.
   */
  isSdStationId(stationId: string | undefined | null): boolean {
    return !!stationId && isSdMappedStationId(stationId);
  }

  /** True when the stored mapping points at a Schedules Direct station. */
  isSdMapping(stationId: string | undefined): boolean {
    return this.isSdStationId(stationId);
  }

  async saveMapping(row: { id: string; rf_channel: number; service_id: number }): Promise<void> {
    const stationId = (this.mappingInputs()[row.id] ?? this.stationMappings()[row.id] ?? '').trim();
    if (!stationId) {
      this.mappingError.set('Enter a station ID before saving.');
      return;
    }
    this.sdPickerFor.set(null);
    this.mappingBusy.update((m) => ({ ...m, [row.id]: true }));
    this.mappingError.set(null);
    const ok = await this.nativeMedia.putStationMapping({
      scannedChannelId: row.id,
      stationId,
      channelUrl: this.atscUrlFor(row.rf_channel, row.service_id),
      channelName: null,
      confidence: 'manual',
    });
    this.mappingBusy.update((m) => ({ ...m, [row.id]: false }));
    if (ok) {
      this.stationMappings.update((m) => ({ ...m, [row.id]: stationId }));
    } else {
      // Surface the shell's real reason (SQLite failure, bad args, …) —
      // lastInvokeError holds the most recent failed invoke's message.
      this.mappingError.set(
        this.nativeMedia.lastInvokeError() ?? 'Failed to save the mapping.',
      );
    }
  }

  /** Filled-but-unsaved mapping inputs — drives the Save all button. */
  readonly pendingMappingCount = computed(
    () =>
      this.scannedChannels().filter(
        (row) =>
          (this.mappingInputs()[row.id] ?? '').trim() &&
          this.mappingInputs()[row.id] !== this.stationMappings()[row.id],
      ).length,
  );

  /** True while a Save all sweep is running. */
  readonly saveAllBusy = signal(false);

  /**
   * Save every row whose input is filled but not yet persisted — the
   * one-click counterpart to per-row Save after Auto-map (or hand-filling)
   * fills many inputs. Untouched rows and already-saved mappings are
   * skipped; per-row busy flags give live progress. Returns how many
   * saves succeeded.
   */
  async saveAllMappings(): Promise<number> {
    if (this.saveAllBusy()) {
      return 0;
    }
    this.saveAllBusy.set(true);
    try {
      const pending = this.scannedChannels().filter(
        (row) =>
          (this.mappingInputs()[row.id] ?? '').trim() &&
          this.mappingInputs()[row.id] !== this.stationMappings()[row.id],
      );
      let saved = 0;
      for (const row of pending) {
        await this.saveMapping(row);
        // saveMapping reports its own per-row error; only count real saves.
        if (this.stationMappings()[row.id] === this.mappingInputs()[row.id]) {
          saved++;
        }
      }
      return saved;
    } finally {
      this.saveAllBusy.set(false);
    }
  }

  async removeMapping(row: { id: string }): Promise<void> {
    const stationId = this.stationMappings()[row.id];
    if (!stationId) {
      return;
    }
    this.mappingBusy.update((m) => ({ ...m, [row.id]: true }));
    this.mappingError.set(null);
    await this.nativeMedia.deleteStationMapping(stationId);
    this.mappingBusy.update((m) => ({ ...m, [row.id]: false }));
    this.stationMappings.update((m) => {
      const next = { ...m };
      delete next[row.id];
      return next;
    });
    this.mappingInputs.update((m) => ({ ...m, [row.id]: '' }));
  }

  async loadDesktopFeatures(): Promise<void> {
    if (!this.bridge.isDesktop) {
      return;
    }
    // Awaited so callers (tests, deep links) see complete state, not a race.
    await Promise.all([
      this.ffmpegStatus(),
      this.sttStatus(),
      this.voiceSetup(),
      this.ollamaStatus(),
      this.refreshOllamaHost(),
      this.refreshSttHost(),
      this.tunerSetup(),
      this.refreshAdsbStatus(),
      // Host-only: the gateway refuses `plugin:autostart|`, so reading it
      // from a LAN tab is a 403 on every About open.
      ...(this.lanClient() ? [] : [this.refreshAutostart()]),
      this.refreshRecordingDir(),
      this.refreshTuners(),
      this.refreshScannedChannels(),
      // A directory listing — cheap, and the artwork cache row should show
      // its real size the first time the tab is opened.
      this.refreshArtworkCache(),
      // The recovery pass's own log: what it repaired without being asked.
      this.refreshRepairs(),
      // Local SQLite read — cheap, and the section can show readiness
      // (DB present? which lineups?) without any user action.
      this.probeSdEpg(),
      // A directory listing — cheap, and the artwork cache row should show
      // its real size the first time the tab is opened.
      this.refreshArtworkCache(),
      // Stored preference, read shell-side.
      this.refreshCaptionLanguage(),
      this.refreshCaptureCap(),
      this.refreshHostCap(),
      this.refreshRadioBuffer(),
      this.refreshCacheLimits(),
      this.refreshOtaAndWorkers(),
      this.refreshPodcastKeep(),
      this.refreshFeedRetention(),
      // Whether the shell already holds an Auto.dev key (never the key).
      this.refreshCarKey(),
      // The same question for Arizona DOT's key: the world map's cameras and
      // road weather are the only things that spend it.
      this.refreshAz511Key(),
      this.refreshArcgisKey(),
      // What the watches have done lately: a READ (the page that spends a
      // lookup is /cars), so opening About stays free.
      this.refreshCarWatchHealth(),
      // The Facebook sign-in state (read-only here: a sign-in opens a browser,
      // and that belongs on the page with the cars).
      this.refreshFacebookStatus(),
      this.refreshCarHistoryKey(),
      // The box's own mail setup (neomutt), read-only and never a secret.
      this.refreshMail(),
      // The organizer's last survey and whether it is allowed to move files.
      this.refreshOrganizeAuto(),
      this.refreshMusicAds(),
      // Two stored prefs: which media types the entity worker may read.
      this.refreshEntityKinds(),
      // Two config reads: whether the app's own MCP allowlist is a snapshot
      // that predates a tool this build ships.
      this.refreshMcpAllowlist(),
      // Which starred IPTV channels the capture can guide (reads favorites +
      // the local capture; no model, no network).
      this.loadEpgCoverage(),
      // sysfs reads plus one throwaway encoder frame — on the tab's first
      // open, never polled.
      this.refreshHardware(),
    ]);
    // Station list for mapping suggestions: fire-and-forget so the tuners
    // tab paints first; suggestion chips appear when the read lands.
    void this.loadSdStations();
  }

  // ---- Caption language --------------------------------------------------
  //
  // Caption transcripts come from the programme's own captions (CEA-608/708).
  // A channel can broadcast two languages — Ocean's Twelve on Cinemax put
  // SPANISH on the service ffmpeg decodes by default and English on the
  // other — so the language to transcribe is a setting, not a coin flip.
  readonly captionLanguage = signal('en');
  readonly captionLanguageBusy = signal(false);
  readonly captionLanguages = [
    { code: 'en', label: 'English' },
    { code: 'es', label: 'Spanish' },
    { code: 'fr', label: 'French' },
    { code: 'de', label: 'German' },
    { code: 'pt', label: 'Portuguese' },
    { code: 'it', label: 'Italian' },
    { code: 'any', label: 'Any language the channel offers' },
  ] as const;

  captionLanguageLabel(code: string): string {
    return this.captionLanguages.find((l) => l.code === code)?.label ?? code;
  }

  readonly captureCap = signal<IptvCaptureCap | null>(null);
  readonly captureCapBusy = signal(false);

  private async refreshCaptureCap(): Promise<void> {
    const cap = await (this.nativeMedia.iptvCaptureCap?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.captureCap.set(cap);
  }

  /** `null` clears the choice; a number (0 = no bound) is saved. */
  async setCaptureCap(value: number | null): Promise<void> {
    if (this.captureCapBusy()) {
      return;
    }
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 64)) {
      this.recordingDirNotice.set('Pick a whole number between 0 and 64.');
      return;
    }
    this.captureCapBusy.set(true);
    try {
      await this.nativeMedia.iptvCaptureCapSet?.(value);
      await this.refreshCaptureCap();
    } catch (err) {
      this.recordingDirNotice.set(`Could not save the capture limit: ${err}`);
    } finally {
      this.captureCapBusy.set(false);
    }
  }

  // ---- Per-provider capture bound ----------------------------------------
  //
  // The limit above prices this machine's CPU; this one prices the PROVIDER.
  // A provider serves a couple of streams per address and stalls the rest with
  // a playlist that keeps answering 200, so three scheduled Pluto airings
  // captured 410 s of 1,680, 1,094 of 1,500 and 2,283 of 3,240 (bench
  // 2026-11-12), each restart costing the airing minutes.
  readonly hostCap = signal<IptvHostCap | null>(null);
  readonly hostCapBusy = signal(false);

  private async refreshHostCap(): Promise<void> {
    const cap = await (this.nativeMedia.iptvHostCap?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.hostCap.set(cap);
  }

  /** `null` clears the choice; a number (0 = no bound) is saved. */
  async setHostCap(value: number | null): Promise<void> {
    if (this.hostCapBusy()) {
      return;
    }
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 32)) {
      this.recordingDirNotice.set('Pick a whole number between 0 and 32.');
      return;
    }
    this.hostCapBusy.set(true);
    try {
      await this.nativeMedia.iptvHostCapSet?.(value);
      await this.refreshHostCap();
    } catch (err) {
      this.recordingDirNotice.set(`Could not save the provider limit: ${err}`);
    } finally {
      this.hostCapBusy.set(false);
    }
  }

  // ---- Internet-radio rewind window --------------------------------------
  //
  // A listen keeps a rolling HLS buffer so it can be paused and rewound; the
  // window is DISK as well as time (~28 MB per half hour). A small card and a
  // long interview want different numbers, and neither should need a shell.
  readonly radioBuffer = signal<RadioBuffer | null>(null);
  readonly radioBufferBusy = signal(false);
  readonly radioBufferPresets = [15, 30, 60, 120] as const;

  private async refreshRadioBuffer(): Promise<void> {
    const buffer = await (this.nativeMedia.radioBuffer?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.radioBuffer.set(buffer);
  }

  /** The presets, plus whatever odd window this machine already holds. */
  radioBufferChoices(): number[] {
    const stored = this.radioBuffer()?.chosen ?? null;
    const options: number[] = [...this.radioBufferPresets];
    if (stored !== null && !options.includes(stored)) {
      options.push(stored);
    }
    return options.sort((a, b) => a - b);
  }

  /**
   * The select's value as a STRING: its option values are strings, and binding
   * a number to a `<select>` leaves it blank (the voice and rate pickers' own
   * lesson, learned again here by the live suite).
   */
  radioBufferChoice(): string {
    const buffer = this.radioBuffer();
    const value = buffer?.chosen ?? buffer?.effective ?? null;
    return value === null ? '' : String(value);
  }

  /**
   * Whether an option is the one in force.
   *
   * The `<select>`'s own `[value]` is applied BEFORE `@for` has created the
   * options, so the browser answers with its first one ("a box keeping 30
   * minutes read 15" — the live suite's own report, twice: once as a number
   * and once as a string). Each option therefore marks itself, exactly as the
   * voice picker does.
   */
  radioBufferSelected(minutes: number): boolean {
    return String(minutes) === this.radioBufferChoice();
  }

  async setRadioBuffer(minutes: number | null): Promise<void> {
    if (this.radioBufferBusy()) {
      return;
    }
    this.radioBufferBusy.set(true);
    try {
      await this.nativeMedia.radioBufferSet?.(minutes);
      await this.refreshRadioBuffer();
    } catch (err) {
      this.recordingDirNotice.set(`Could not save the rewind window: ${err}`);
    } finally {
      this.radioBufferBusy.set(false);
    }
  }

  // ---- Podcast captures --------------------------------------------------
  //
  // The shell downloads and keeps only the newest N episodes of each show;
  // everything older is deleted, and the podcasts page lists it only when
  // asked. What those captures added to the knowledge index (entities, quotes,
  // analyses) is its own table, so retention never unlearns a source.
  readonly podcastKeep = signal<{
    effective: number;
    chosen: number | null;
    default: number;
    envSet: boolean;
    /** Shows keeping their own number, keyed by feed URL (the shell's map). */
    overrides?: Record<string, number>;
  } | null>(null);
  readonly podcastKeepBusy = signal(false);

  /**
   * The shows that keep their own number, sorted, so the global count above and
   * the exceptions are readable in one place instead of only on each card's
   * field. Read from the shell's own answer — never a second copy of it.
   */
  readonly keepOverrides = computed(() =>
    Object.entries(this.podcastKeep()?.overrides ?? {})
      .map(([feedUrl, count]) => ({ feedUrl, count }))
      .sort((a, b) => a.feedUrl.localeCompare(b.feedUrl)),
  );

  private async refreshPodcastKeep(): Promise<void> {
    // Optional call: an older shell (and a test double) predates the command,
    // and a missing answer must not break the storage panel.
    const keep = await (this.nativeMedia.podcastKeepEpisodes?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.podcastKeep.set(keep);
  }

  /** `null` clears the choice (the env var / default apply again). */
  async setPodcastKeep(value: number | null): Promise<void> {
    if (this.podcastKeepBusy()) {
      return;
    }
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 20)) {
      this.recordingDirNotice.set('Pick a whole number between 1 and 20.');
      return;
    }
    this.podcastKeepBusy.set(true);
    try {
      const keep = await this.nativeMedia.podcastKeepEpisodesSet?.(value);
      if (keep) {
        this.podcastKeep.set(keep);
      } else {
        await this.refreshPodcastKeep();
      }
    } catch (err) {
      this.recordingDirNotice.set(`Could not save the podcast episode limit: ${err}`);
    } finally {
      this.podcastKeepBusy.set(false);
    }
  }

  // ---- RSS article retention ----------------------------------------------
  //
  // The shell prefetches subscribed feeds into SQLite and deletes stored
  // articles older than the chosen number of days.
  readonly feedRetention = signal<{
    effectiveDays: number;
    chosenDays: number | null;
    defaultDays: number;
    envSet: boolean;
  } | null>(null);
  readonly feedRetentionBusy = signal(false);

  private async refreshFeedRetention(): Promise<void> {
    const retention = await (this.nativeMedia.feedRetentionGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.feedRetention.set(retention);
  }

  /** `null` clears the choice (the env var / default apply again). */
  async setFeedRetention(value: number | null): Promise<void> {
    if (this.feedRetentionBusy()) {
      return;
    }
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 365)) {
      this.recordingDirNotice.set('Pick a whole number of days between 1 and 365.');
      return;
    }
    this.feedRetentionBusy.set(true);
    try {
      const retention = await this.nativeMedia.feedRetentionSet?.(value);
      if (retention) {
        this.feedRetention.set(retention);
      } else {
        await this.refreshFeedRetention();
      }
    } catch (err) {
      this.recordingDirNotice.set(`Could not save the RSS article retention: ${err}`);
    } finally {
      this.feedRetentionBusy.set(false);
    }
  }

  // ---- YouTube API key ----------------------------------------------------
  //
  // The /youtube page has no credential field: a search authenticates with a
  // Data API KEY, which is a machine fact like the car shopper's key and lives
  // here with the rest of them. Nothing about the person leaves this box — a
  // key searches public data with no Google account attached.
  readonly youtubeKeySet = signal<boolean | null>(null);
  readonly youtubeKeyBusy = signal(false);
  readonly youtubeKeyNotice = signal<string | null>(null);

  private async refreshYoutubeKey(): Promise<void> {
    // Optional call: an older shell (and a test double) predates the command,
    // and `null` keeps the row from claiming "no key" about a build it could
    // not ask.
    const status = await (this.bridge.youtubeStatus?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.youtubeKeySet.set(status ? status.keyed === true : null);
  }

  /** The typed key goes to the shell and nowhere else; the page keeps nothing. */
  async saveYoutubeKey(input: HTMLInputElement): Promise<void> {
    if (this.youtubeKeyBusy()) {
      return;
    }
    const draft = input.value.trim();
    if (!draft) {
      this.youtubeKeyNotice.set(
        'Paste the YouTube Data API key first — it is under Google Cloud console → Credentials.',
      );
      return;
    }
    this.youtubeKeyBusy.set(true);
    try {
      const stored = await this.bridge.youtubeKeySet(draft);
      if (stored === null) {
        this.youtubeKeyNotice.set(
          'This build cannot store the key — the shell has no YouTube command.',
        );
        return;
      }
      input.value = '';
      await this.refreshYoutubeKey();
      this.youtubeKeyNotice.set(
        stored
          ? 'Saved. The YouTube page searches with it; no Google account is attached.'
          : 'The shell did not store the key — try again.',
      );
    } finally {
      this.youtubeKeyBusy.set(false);
    }
  }

  async clearYoutubeKey(): Promise<void> {
    if (this.youtubeKeyBusy()) {
      return;
    }
    this.youtubeKeyBusy.set(true);
    try {
      await this.bridge.youtubeKeySet(null);
      await this.refreshYoutubeKey();
      this.youtubeKeyNotice.set('Removed. The YouTube page names About again when it needs a key.');
    } finally {
      this.youtubeKeyBusy.set(false);
    }
  }

  // ---- Car shopper key ---------------------------------------------------
  //
  // Auto.dev's listings need a key, and it belongs to the MACHINE (one
  // account, one monthly allowance), not to a profile — the same rule the
  // capture directory follows. The /cars page has its own field; this row is
  // here because About is where every credential-like setting lives, and a
  // person should not have to remember which page holds it.
  readonly carKeySet = signal<boolean | null>(null);
  readonly carKeyBusy = signal(false);
  readonly carKeyNotice = signal<string | null>(null);

  private async refreshCarKey(): Promise<void> {
    // Optional call: an older shell (and a test double) predates the command,
    // and a missing answer must not take the whole storage panel down with it.
    // `null` (not false) keeps the row from claiming "no key" about a build it
    // could not ask.
    const configured = await (this.bridge.carKeyGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.carKeySet.set(configured);
  }

  /** The typed key goes to the shell and nowhere else; the page keeps nothing. */
  async saveCarKey(input: HTMLInputElement): Promise<void> {
    if (this.carKeyBusy()) {
      return;
    }
    const draft = input.value.trim();
    if (!draft) {
      this.carKeyNotice.set(
        'Paste the Auto.dev key first — it is under your account’s API keys.',
      );
      return;
    }
    this.carKeyBusy.set(true);
    try {
      const stored = await this.bridge.carKeySet(draft);
      if (stored === null) {
        this.carKeyNotice.set(
          'This build cannot store the key — the shell has no car-shopper command.',
        );
        return;
      }
      input.value = '';
      this.carKeySet.set(stored);
      this.carKeyNotice.set(
        stored
          ? 'Saved. Searches on this machine use it; the key is never shown again.'
          : 'The shell did not store the key — try again.',
      );
    } finally {
      this.carKeyBusy.set(false);
    }
  }

  async clearCarKey(): Promise<void> {
    if (this.carKeyBusy()) {
      return;
    }
    this.carKeyBusy.set(true);
    try {
      await this.bridge.carKeySet(null);
      await this.refreshCarKey();
      this.carKeyNotice.set('Removed. A search now asks for a key again.');
    } finally {
      this.carKeyBusy.set(false);
    }
  }

  // ---- AZ 511 developer key ---------------------------------------------
  //
  // Arizona DOT's traffic cameras and road-weather stations for /world. The
  // world page carries its own field; this row is here because About is where
  // every credential-like setting lives, and the key belongs to the MACHINE
  // (one key, one ten-calls-a-minute allowance), not to a profile. Only
  // "configured" is ever rendered — the key is the API's `key` query parameter
  // and never comes back across an IPC boundary.
  readonly az511KeySet = signal<boolean | null>(null);
  readonly az511KeyBusy = signal(false);
  readonly az511KeyNotice = signal<string | null>(null);

  private async refreshAz511Key(): Promise<void> {
    // Optional call: an older shell predates the command, and `null` (not
    // false) keeps the row from claiming "no key" about a build it could not ask.
    const status = await (this.bridge.az511Status?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.az511KeySet.set(status ? status.configured === true : null);
  }

  /** The typed key goes to the shell and nowhere else; the page keeps nothing. */
  async saveAz511Key(input: HTMLInputElement): Promise<void> {
    if (this.az511KeyBusy()) {
      return;
    }
    const draft = input.value.trim();
    if (!draft) {
      this.az511KeyNotice.set(
        'Paste the AZ 511 key first — az511.gov/developers/doc issues them.',
      );
      return;
    }
    this.az511KeyBusy.set(true);
    try {
      const stored = await (this.bridge.az511KeySet?.(draft) ?? Promise.resolve(false));
      input.value = '';
      this.az511KeySet.set(stored);
      this.az511KeyNotice.set(
        stored
          ? 'Saved. The world map can draw Arizona cameras and road weather now; the key is never shown again.'
          : 'The shell did not store the key — try again.',
      );
    } catch (error) {
      this.az511KeyNotice.set(`Could not save the key: ${(error as Error).message}`);
    } finally {
      this.az511KeyBusy.set(false);
    }
  }

  // ---- ArcGIS API key (the optional Esri 3D scene on /world) --------------
  //
  // A second map engine needs a second credential, and Esri's terms ask for an
  // ArcGIS Location Platform account (pay-as-you-go) or an ArcGIS Online /
  // Enterprise organisation for an app that ships a scene — which is why the
  // scene is opt-in and MapLibre stays the default. Only "configured" renders
  // here: the key itself is read by the map page alone, because the SDK runs in
  // the browser and a scene cannot be built without it there.
  readonly arcgisKeySet = signal<boolean | null>(null);
  readonly arcgisKeyBusy = signal(false);
  readonly arcgisKeyNotice = signal<string | null>(null);

  private async refreshArcgisKey(): Promise<void> {
    // Optional call, like the AZ 511 row: a shell that predates the command
    // answers `null` ("this build cannot say"), and an OPTIONAL call keeps a
    // bridge without the method from taking the whole page down — a rejection
    // here is an unhandled rejection in `ngOnInit`, which fails every row after
    // it.
    const stored = await (this.bridge.arcgisKeyGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.arcgisKeySet.set(stored);
  }

  async saveArcgisKey(input: HTMLInputElement): Promise<void> {
    if (this.arcgisKeyBusy()) {
      return;
    }
    const draft = input.value.trim();
    if (!draft) {
      this.arcgisKeyNotice.set(
        'Paste the ArcGIS API key first — developers.arcgis.com issues them.',
      );
      return;
    }
    this.arcgisKeyBusy.set(true);
    try {
      const stored = await (this.bridge.arcgisKeySet?.(draft) ?? Promise.resolve(false))
        .catch((error: unknown) => {
          this.arcgisKeyNotice.set(
            `Could not save the key: ${
              typeof error === 'string' ? error : ((error as Error)?.message ?? 'the shell refused it')
            }`,
          );
          return false;
        });
      input.value = '';
      await this.refreshArcgisKey();
      if (stored) {
        this.arcgisKeyNotice.set(
          'Saved. /world can open the Esri scene now; the key is never shown here again.',
        );
      }
    } finally {
      this.arcgisKeyBusy.set(false);
    }
  }

  async clearArcgisKey(): Promise<void> {
    if (this.arcgisKeyBusy()) {
      return;
    }
    this.arcgisKeyBusy.set(true);
    try {
      await (this.bridge.arcgisKeySet?.('') ?? Promise.resolve(false));
      await this.refreshArcgisKey();
      this.arcgisKeyNotice.set(
        'Removed. The world map keeps using MapLibre, which needs no key at all.',
      );
    } catch (error) {
      this.arcgisKeyNotice.set(
        `Could not clear the key: ${
          typeof error === 'string' ? error : ((error as Error)?.message ?? 'the shell refused it')
        }`,
      );
    } finally {
      this.arcgisKeyBusy.set(false);
    }
  }

  async clearAz511Key(): Promise<void> {
    if (this.az511KeyBusy()) {
      return;
    }
    this.az511KeyBusy.set(true);
    try {
      await (this.bridge.az511KeySet?.('') ?? Promise.resolve(false));
      await this.refreshAz511Key();
      this.az511KeyNotice.set('Removed. The world map asks for a key again.');
    } catch (error) {
      this.az511KeyNotice.set(`Could not clear the key: ${(error as Error).message}`);
    } finally {
      this.az511KeyBusy.set(false);
    }
  }

  // ---- Car watches -------------------------------------------------------
  //
  // The watches spend the SAME daily allowance a search does, and their last
  // pass is the only place "it has not looked since Tuesday" is visible without
  // opening /cars. Read-only on purpose: a run here would buy a lookup on a page
  // about settings, and which watch to run belongs where the cars are.
  readonly carWatchHealth = signal<
    import('../../models/car-shopper.model').CarWatchHealth | null
  >(null);
  /** The shell answered the read, so `null` reads as "no watch has run" rather
   *  than "this build cannot say" — the two are different answers. */
  readonly carWatchKnown = signal(false);

  /** The Facebook sign-in, as the shell answers it (never the token). The
   *  `known` flag keeps "this build has no such command" apart from "nobody
   *  signed in" — the same split the car-watches row uses, for the same reason. */
  readonly facebook = signal<
    import('../../models/car-shopper.model').FacebookStatus | null
  >(null);
  readonly facebookKnown = signal(false);
  readonly facebookVerifying = signal(false);
  /** What the last Check now answered, in the same words the Cars page uses. */
  readonly facebookNotice = signal<string | null>(null);

  private async refreshFacebookStatus(): Promise<void> {
    const status = await (this.bridge.facebookStatus?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.facebookKnown.set(status !== null);
    this.facebook.set(status ?? null);
  }

  /** One sentence for the sign-in state: no app yet, nobody signed in, signed in
   *  as whom, or a token that has expired (which still names the account). */
  facebookLine(): string {
    return facebookSentence(this.facebook());
  }

  /** The redirect the Meta dashboard must list, because
   *  `redirect_uri_mismatch` is otherwise a dead end with no clue in it. */
  facebookRedirect(): string | null {
    return facebookRedirectLine(this.facebook());
  }

  /** Renewal is only worth mentioning inside the week before it lapses. */
  facebookExpiry(): string | null {
    return facebookExpiryLine(this.facebook());
  }

  /** Ask Meta whether the stored token still works.
   *
   *  This is the token's one job, and About is where the sign-in is REPORTED, so
   *  a session that has lapsed has to be discoverable here: otherwise the first
   *  evidence is a Marketplace hand-off that opens a login wall. A refusal
   *  prunes the token shell-side and the row repaints into "was signed in, token
   *  expired" — which is a different sentence from the one it showed before.
   */
  async verifyFacebook(): Promise<void> {
    this.facebookVerifying.set(true);
    try {
      const status = await (this.bridge.facebookVerify?.() ?? Promise.resolve(null)).catch(
        () => null,
      );
      if (!status) {
        this.facebookNotice.set(
          facebookVerifySentence(null, this.bridge.lastFacebookError ?? null),
        );
        await this.refreshFacebookStatus();
        return;
      }
      this.facebookKnown.set(true);
      this.facebook.set(status);
      this.facebookNotice.set(facebookVerifySentence(status));
    } finally {
      this.facebookVerifying.set(false);
    }
  }

  private async refreshCarWatchHealth(): Promise<void> {
    const health = await (this.bridge.carWatchHealth?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.carWatchKnown.set(health !== null);
    this.carWatchHealth.set(health);
  }

  /** ONE sentence: when it last looked, what it holds, what today has cost. */
  carWatchSentence(): string {
    return watchHealthSentence(this.carWatchHealth());
  }

  // ---- Paid vehicle-history key -------------------------------------------
  //
  // Its own row, not a second field on the Auto.dev one: this key BUYS a report
  // (about a dollar a lookup), so it is off until somebody opts in. With no key
  // the watch buys nothing and the car rows say the free facts are all there
  // is. Only "configured" and the provider's own blurb ever render.
  readonly carHistoryKey = signal<
    import('../../models/car-shopper.model').CarHistoryKey | null
  >(null);
  readonly carHistoryKeyBusy = signal(false);
  readonly carHistoryKeyNotice = signal<string | null>(null);

  private async refreshCarHistoryKey(): Promise<void> {
    // Optional call: an older shell (and a test double) predates the command,
    // and `null` keeps this row from claiming "no key" about a build it could
    // not ask.
    const status = await (this.bridge.carHistoryKeyGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.carHistoryKey.set(status);
  }

  /** What a key buys and what it costs, in the shell's own words — so About
   *  cannot price one provider as another. */
  carHistoryBlurb(): string {
    const provider = this.carHistoryKey()?.providers?.[0];
    if (!provider) return 'vehicle history key configured';
    return `${provider.label} — ${provider.price}`;
  }

  async saveCarHistoryKey(input: HTMLInputElement): Promise<void> {
    if (this.carHistoryKeyBusy()) {
      return;
    }
    const draft = input.value.trim();
    if (!draft) {
      this.carHistoryKeyNotice.set(
        'Paste the provider’s API key first — it is on the account page the provider links.',
      );
      return;
    }
    this.carHistoryKeyBusy.set(true);
    try {
      const stored = await this.bridge.carHistoryKeySet(draft);
      if (stored === null) {
        this.carHistoryKeyNotice.set(
          'This build cannot store the key — the shell has no vehicle-history command.',
        );
        return;
      }
      input.value = '';
      await this.refreshCarHistoryKey();
      this.carHistoryKeyNotice.set(
        stored
          ? 'Saved. Each watch buys one report per pass, and a press on a car buys one now.'
          : 'The shell did not store the key — try again.',
      );
    } finally {
      this.carHistoryKeyBusy.set(false);
    }
  }

  async clearCarHistoryKey(): Promise<void> {
    if (this.carHistoryKeyBusy()) {
      return;
    }
    this.carHistoryKeyBusy.set(true);
    try {
      await this.bridge.carHistoryKeySet(null);
      await this.refreshCarHistoryKey();
      this.carHistoryKeyNotice.set('Removed. The watch buys no further history reports.');
    } finally {
      this.carHistoryKeyBusy.set(false);
    }
  }

  // ---- Mail on this box --------------------------------------------------
  //
  // There is no mail client here on purpose: the shell has no keychain, so an
  // in-app Gmail reader would mean a plaintext app password in the database —
  // and Gmail retired basic-auth IMAP. The box's own neomutt is the client, so
  // this row only checks that it is installed, pointed at Gmail and reading a
  // private password file. It never opens a mailbox and never shows a secret.
  readonly mail = signal<MailStatus | null>(null);
  readonly mailBusy = signal(false);

  readonly mailLine = computed(() => {
    const mail = this.mail();
    if (!mail) return 'This build cannot read the mail setup.';
    const parts: string[] = [mail.client ?? 'neomutt not installed'];
    parts.push(
      mail.configPresent
        ? mail.gmail
          ? 'Gmail config'
          : 'config does not point at Gmail'
        : 'no ~/.muttrc',
    );
    if (mail.secretPresent) {
      parts.push(
        mail.secretMode ? `password file mode ${mail.secretMode}` : 'password file present',
      );
    } else {
      parts.push('no password file');
    }
    return parts.join(' · ');
  });

  /** Read-only, on the tab's open and on Recheck — never polled. */
  async refreshMail(): Promise<void> {
    if (this.mailBusy()) {
      return;
    }
    this.mailBusy.set(true);
    try {
      // Optional call: an older shell (and a test double) predates the command,
      // and a missing answer must not take the storage panel down with it.
      const status = await (this.bridge.mailStatus?.() ?? Promise.resolve(null)).catch(
        () => null,
      );
      this.mail.set(status);
    } finally {
      this.mailBusy.set(false);
    }
  }

  private async refreshCaptionLanguage(): Promise<void> {
    // Optional call: older shells (and test doubles) predate this command, and
    // a missing preference must not break the whole storage panel.
    const stored = await (this.nativeMedia.captionLanguage?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    if (stored) {
      this.captionLanguage.set(stored);
    }
  }

  async setCaptionLanguage(code: string): Promise<void> {
    if (this.captionLanguageBusy()) {
      return;
    }
    const previous = this.captionLanguage();
    this.captionLanguageBusy.set(true);
    this.captionLanguage.set(code);
    try {
      await this.nativeMedia.captionLanguageSet?.(code);
    } catch (err) {
      this.captionLanguage.set(previous);
      this.recordingDirNotice.set(`Could not save the caption language: ${err}`);
    } finally {
      this.captionLanguageBusy.set(false);
    }
  }

  // ---- Recording storage & series retention ------------------------------
  //
  // Moved off the recordings page: "Now Playing" is the recordings, and how
  // much disk they may spend is a setting. The policy lives in
  // `recording-retention.util` (localStorage), so the library reads the same
  // value while it plays and this card writes it.
  private readonly retentionScheduler = inject(IptvRecordingSchedulerService, { optional: true });
  private readonly retentionRev = signal(0);
  readonly retentionPolicy = signal<RetentionPolicy>(loadPolicy());
  /** Enabled series rules — the shows whose kept-episode count can be set. */
  readonly enabledSeriesRules = computed(() =>
    (this.retentionScheduler?.seriesRules() ?? []).filter((rule) => rule.enabled),
  );

  updateRetentionPolicy(patch: Partial<RetentionPolicy>): void {
    const next = { ...this.retentionPolicy(), ...patch };
    this.retentionPolicy.set(next);
    savePolicy(next);
  }

  keepFor(key: string): number {
    this.retentionRev();
    return getKeepCount(key);
  }

  setSeriesKeep(key: string, event: Event): void {
    setKeepCount(key, Number((event.target as HTMLSelectElement).value));
    this.retentionRev.update((n) => n + 1);
  }
  private async ffmpegStatus(): Promise<void> {
    this.ffmpeg.set(await this.bridge.ffmpegStatus());
  }

  private async sttStatus(): Promise<void> {
    this.stt.set(await this.bridge.sttStatus());
  }

  private async ollamaStatus(): Promise<void> {
    this.ollama.set(await this.bridge.ollamaStatus());
    await this.refreshOllamaModel();
  }

  private async refreshOllamaHost(): Promise<void> {
    // Optional call: older shells (and test doubles) predate this command.
    const endpoint = await (this.bridge.ollamaUrlGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    if (!endpoint) {
      return;
    }
    this.ollamaHost.set(endpoint);
    this.ollamaHostDraft.set(endpoint.preferred ?? endpoint.url);
    await this.refreshOllamaLan();
    const fallback = await (this.bridge.ollamaFallbackGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.ollamaFallbackDraft.set(fallback ?? '');
  }

  onOllamaFallbackInput(value: string): void {
    this.ollamaFallbackDraft.set(value);
  }

  /** Save the typed fallback host (empty clears it) and echo what stuck. */
  async saveOllamaFallback(): Promise<void> {
    if (this.ollamaFallbackBusy() || !this.bridge.ollamaFallbackSet) {
      return;
    }
    this.ollamaFallbackBusy.set(true);
    try {
      const saved = await this.bridge.ollamaFallbackSet(this.ollamaFallbackDraft().trim() || null);
      this.ollamaFallbackDraft.set(saved ?? '');
      this.ollamaHostNotice.set(
        saved ? `Fallback host saved: ${saved}.` : 'Fallback host cleared.',
      );
    } catch (e) {
      this.ollamaHostNotice.set(String(e).replace(/^.*?:\s*/, ''));
    } finally {
      this.ollamaFallbackBusy.set(false);
    }
  }

  private async refreshOllamaLan(): Promise<void> {
    // Optional call: older shells (and test doubles) predate this command.
    const lan = await (this.bridge.ollamaLanStatus?.() ?? Promise.resolve(null)).catch(() => null);
    if (lan) {
      this.ollamaLan.set(lan);
    }
  }

  /** Say that this box IS meant to be another machine's AI host (or stop saying it). */
  async toggleSharedHost(shared: boolean): Promise<void> {
    const lan = await (this.bridge.ollamaLanStatus?.(shared) ?? Promise.resolve(null)).catch(
      () => null,
    );
    if (lan) {
      this.ollamaLan.set(lan);
    }
  }

  /**
   * What the page says about this Ollama's exposure, or null when there is
   * nothing to say (bound to this machine, or a host on another machine).
   *
   * Ollama answers one request per model, so a device streaming turns to this
   * box makes the app's own analyses wait their turn — the GPU reads busy while
   * the index does not grow (bench 2026-11-04: one device held five sockets and
   * a one-word prompt on a resident model did not answer within 400 s).
   */
  readonly ollamaLanLine = computed(() => {
    const lan = this.ollamaLan();
    if (!lan || !lan.local) {
      return null;
    }
    const devices = lan.peers.length;
    const who = lan.peers
      .map((peer) => (peer.count > 1 ? `${peer.addr} (${peer.count})` : peer.addr))
      .join(', ');
    if (lan.shared) {
      return devices
        ? `Shared AI host: ${devices === 1 ? 'a device is' : `${devices} devices are`} using this machine's Ollama (${who}). Their turns are served first, so local AI work waits its turn.`
        : `Shared AI host: other devices may use this Ollama (port ${lan.port}). Their turns are served first.`;
    }
    if (!lan.listeningOnAll) {
      return null;
    }
    if (!devices) {
      return `This Ollama is reachable from your network (port ${lan.port}) — bind it to this machine with OLLAMA_HOST=127.0.0.1 and restart Ollama, or tick "Shared AI host" if that is intended.`;
    }
    return `${devices === 1 ? 'A device is' : `${devices} devices are`} using this machine's Ollama right now (${who}), so local AI work queues behind theirs — the GPU looks busy while the index does not grow. Bind it to this machine (OLLAMA_HOST=127.0.0.1, then restart Ollama) or tick "Shared AI host" if that is intended.`;
  });

  onOllamaHostInput(value: string): void {
    this.ollamaHostDraft.set(value);
  }

  /** Save the typed host, then immediately test it and report what answered. */
  async saveOllamaHost(): Promise<void> {
    if (this.ollamaHostBusy()) {
      return;
    }
    const draft = this.ollamaHostDraft().trim();
    this.ollamaHostBusy.set(true);
    this.ollamaHostNotice.set(null);
    try {
      const endpoint = await this.bridge.ollamaUrlSet?.(draft || null);
      if (endpoint) {
        this.ollamaHost.set(endpoint);
        this.ollamaHostDraft.set(endpoint.url);
      }
      await this.ollamaStatus();
      const status = this.ollama();
      const url = endpoint?.url ?? draft;
      this.ollamaHostNotice.set(
        status?.reachable
          ? `Ollama answered at ${status.url}.`
          : `No answer from ${url}${status?.error ? ` — ${status.error}` : ''}`,
      );
      await this.refreshOllamaLan();
    } catch (err) {
      this.ollamaHostNotice.set(`Could not save the host: ${err}`);
    } finally {
      this.ollamaHostBusy.set(false);
    }
  }

  async resetOllamaHost(): Promise<void> {
    this.ollamaHostDraft.set('');
    await this.saveOllamaHost();
    await this.refreshOllamaHost();
  }

  private async refreshSttHost(): Promise<void> {
    // Optional call: older shells (and test doubles) predate this command.
    const endpoint = await (this.bridge.sttUrlGet?.() ?? Promise.resolve(null)).catch(() => null);
    if (!endpoint) {
      return;
    }
    this.sttHost.set(endpoint);
    this.sttHostDraft.set(endpoint.preferred ?? endpoint.url ?? '');
  }

  onSttHostInput(value: string): void {
    this.sttHostDraft.set(value);
  }

  /** Save the typed host, then report what the health probe found. */
  async saveSttHost(): Promise<void> {
    if (this.sttHostBusy()) {
      return;
    }
    const draft = this.sttHostDraft().trim();
    this.sttHostBusy.set(true);
    this.sttHostNotice.set(null);
    try {
      const endpoint = await this.bridge.sttUrlSet?.(draft || null);
      if (endpoint) {
        this.sttHost.set(endpoint);
        this.sttHostDraft.set(endpoint.url ?? '');
      }
      await this.sttStatus();
      const remote = this.stt()?.remote ?? null;
      if (!draft) {
        this.sttHostNotice.set(
          this.stt()?.whisperOk
            ? 'Transcription is back on this machine.'
            : 'No host configured — install faster-whisper here to transcribe.',
        );
      } else if (remote?.ready) {
        this.sttHostNotice.set(
          `${remote.url} answered${remote.model ? ` (${remote.model}${remote.device ? `, ${remote.device}` : ''})` : ''}.`,
        );
      } else {
        this.sttHostNotice.set(
          `No answer from ${remote?.url ?? draft}${remote?.error ? ` — ${remote.error}` : ''}. ` +
            'Start the server there (scripts/stt-server.py) or leave the field empty to transcribe here.',
        );
      }
    } catch (err) {
      this.sttHostNotice.set(`Could not save the host: ${err}`);
    } finally {
      this.sttHostBusy.set(false);
    }
  }

  async resetSttHost(): Promise<void> {
    this.sttHostDraft.set('');
    await this.saveSttHost();
    await this.refreshSttHost();
  }

  // ---- Library organizer (a survey always, moves only when asked) --------
  //
  // The shell surveys the recordings library every few hours and reports what
  // it found. It MOVES files only when this is on: rearranging a library
  // nobody asked to have rearranged is a surprise, while a report is not.
  readonly organizeAuto = signal<LibraryOrganizeAutoStatus | null>(null);
  readonly organizeAutoBusy = signal(false);
  readonly organizeAutoNotice = signal<string | null>(null);

  /** The music library's ad-tag cleanup: how many rows are left, and the off. */
  readonly musicAds = signal<{
    enabled: boolean;
    deploymentOff: boolean;
    tagged: number;
  } | null>(null);
  readonly musicAdsBusy = signal(false);

  private async refreshMusicAds(): Promise<void> {
    // Optional call: a shell older than the switch (or a test double) has no
    // answer, and a missing one must not break the storage panel.
    const status = await (this.nativeMedia.musicAdsGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    if (status) this.musicAds.set(status);
  }

  async setMusicAds(on: boolean): Promise<void> {
    if (this.musicAdsBusy()) return;
    this.musicAdsBusy.set(true);
    try {
      const status = await this.nativeMedia.musicAdsSet?.(on);
      if (status) this.musicAds.set(status);
    } finally {
      this.musicAdsBusy.set(false);
    }
  }

  /** One sentence for the row: what the switch does, and what is left to drop. */
  musicAdsLine(): string {
    const status = this.musicAds();
    if (!status) return '';
    if (status.deploymentOff) {
      return 'Turned off for this deployment (THEDOREY_MUSIC_ADS=0), so this switch cannot lift it.';
    }
    if (!status.enabled) {
      return status.tagged
        ? `${status.tagged} broadcast ad tag(s) still in the music library — they stay until the cleanup press.`
        : 'Off — a tagged ad break stays in the music library until you clean up.';
    }
    return status.tagged
      ? `${status.tagged} broadcast ad tag(s) in the music library — the next music pass drops them.`
      : 'On — a tagged ad break is dropped from the library on the music worker’s next pass.';
  }

  private async refreshOrganizeAuto(): Promise<void> {
    // Optional call: an older shell (or a test double) has no organizer, and
    // a missing answer must not break the storage panel.
    const status = await (
      this.nativeMedia.libraryOrganizeAuto?.() ?? Promise.resolve(null)
    ).catch(() => null);
    if (status) {
      this.organizeAuto.set(status);
    }
  }

  async setOrganizeAuto(on: boolean): Promise<void> {
    if (this.organizeAutoBusy()) {
      return;
    }
    this.organizeAutoBusy.set(true);
    this.organizeAutoNotice.set(null);
    try {
      await this.nativeMedia.libraryOrganizeAutoSet?.(on);
      await this.refreshOrganizeAuto();
      this.organizeAutoNotice.set(
        on
          ? 'The library is tidied automatically now; the next pass moves each capture into its show folder.'
          : 'The library is surveyed but never moved.',
      );
    } catch (err) {
      this.organizeAutoNotice.set(`Could not change the organizer: ${err}`);
    } finally {
      this.organizeAutoBusy.set(false);
    }
  }

  /** One pass now, instead of waiting for the shell's six-hour tick. */
  async surveyLibraryNow(): Promise<void> {
    if (this.organizeAutoBusy()) {
      return;
    }
    this.organizeAutoBusy.set(true);
    this.organizeAutoNotice.set(null);
    try {
      const status = await this.nativeMedia.libraryOrganizeAutoRun?.();
      if (status) {
        this.organizeAuto.set(status);
        // A refused prune is an unmounted folder, not a clean library: say so
        // rather than reporting "nothing was moved" over rows nobody judged.
        const cleared = status.pruned?.refused
          ? ' Nothing was cleared: the recordings folder is probably not mounted.'
          : (status.pruned?.count ?? 0) > 0
            ? ` ${status.pruned?.count} stale row(s) cleared.`
            : '';
        this.organizeAutoNotice.set(
          status.applied
            ? `Surveyed and tidied: ${status.applied.count ?? 0} capture(s) moved.${cleared}`
            : `Surveyed: ${status.report?.captures ?? 0} capture(s) — nothing was moved.${cleared}`,
        );
      }
    } catch (err) {
      this.organizeAutoNotice.set(`The survey could not run: ${err}`);
    } finally {
      this.organizeAutoBusy.set(false);
    }
  }

  // ---- Entity extraction by media type ----------------------------------
  //
  // One model turn per article and per transcribed episode, so a busy feed (or
  // a podcast library nobody reads dossiers from) can be switched off on its
  // own. Off stops NEW analysis of that kind; everything already extracted
  // stays readable. `THEDOREY_ENTITIES=0` overrides both, and the panel says so
  // rather than leaving two checkboxes that do nothing.
  readonly entityKinds = signal<Record<string, boolean>>({ article: true, episode: true });
  readonly entityKindsEnvOff = signal(false);
  readonly entityKindsBusy = signal(false);
  readonly entityKindsNotice = signal<string | null>(null);

  /** How much of the entity quote backfill is left (null = shell too old). */
  readonly entityQuotes = signal<EntityQuoteProgress | null>(null);

  /** Analyses the shell could not finish (null = none, or a shell too old). */
  readonly entityAnalysis = signal<EntityAnalysisHealth | null>(null);
  readonly entityThroughput = signal<{ analysed: number; hours: number; perHour: number } | null>(
    null,
  );
  readonly entityHistory = signal<{ dayStartMs: number; analysed: number }[]>([]);
  readonly entityBacklog = signal(0);

  /**
   * The quote backfill's state in one sentence, or null when there is nothing
   * to say. An index that predates the quote prompt has thousands of mentions
   * with no sentence, and the page showed those as empty dossiers with no way
   * to tell "still filling in" from "nothing was found".
   */
  readonly entityQuotesLine = computed(() => {
    const q = this.entityQuotes();
    if (!q || q.missing <= 0) {
      return null;
    }
    const now = Date.now();
    const mentions = q.missing === 1 ? '1 mention' : `${q.missing.toLocaleString()} mentions`;
    const sources = q.sources === 1 ? '1 source' : `${q.sources.toLocaleString()} sources`;
    const asked = q.asked > 0 ? ` ${q.asked} of them asked so far` : '';
    const last = q.asked > 0 && q.lastMs ? ` (last one ${timeAgo(q.lastMs, now)})` : '';
    // An hour of silence with work queued is a model or worker problem, and the
    // count alone would read as a queue that is merely slow.
    const stalled = quoteBackfillStalled(q, now)
      ? ' Nothing has been asked for over an hour, so the model may be busy or down.'
      : '';
    return `Quote backfill: ${mentions} in ${sources} still have no quote — the shell fills them in a source at a time in the background.${asked}${last}.${stalled}`;
  });

  /**
   * Parked analyses in one sentence, or null when there are none.
   *
   * A failed source is parked for six hours and adds NOTHING to the index
   * meanwhile, so without this the panel reads as a healthy worker that has
   * simply found nothing — which is exactly how "only 2 sources after days"
   * looked (bench 2026-11-04, while every turn timed out).
   */
  readonly entityAnalysisLine = computed(() => {
    const a = this.entityAnalysis();
    if (!a || a.failed <= 0) {
      return null;
    }
    const n = a.failed === 1 ? '1 source' : `${a.failed.toLocaleString()} sources`;
    const last =
      a.lastMs > 0 ? ` The last one failed ${timeAgo(a.lastMs, Date.now())}.` : '';
    const error = (a.lastError || '').trim().replace(/\.$/, '');
    const said = error
      ? ` ${a.model ? `${a.model} said` : 'The shell said'}: “${error}”.`
      : '';
    return `Analysis: ${n} could not be analysed, so nothing they name is in the index.${last}${said} They are retried every 6 h.`;
  });

  /** The shell's own words for each kind, so both sides cannot drift. */
  /**
   * How fast the index is growing, in one sentence.
   *
   * Neither the indexed count nor the failure count separates a starved worker
   * from a library with nothing new; a RATE does. "0 analysed in 24 h" is the
   * answer to "is anything happening?" on a box where every other line looks
   * healthy (bench 2026-11-04).
   */
  readonly entityThroughputLine = computed(() => {
    const t = this.entityThroughput();
    if (!t || t.hours <= 0) {
      return null;
    }
    const hours = t.hours === Math.round(t.hours) ? `${t.hours}` : t.hours.toFixed(1);
    if (t.analysed <= 0) {
      return `Index growth: nothing analysed in the last ${hours} h — the model has had no turn, or there is nothing new to read.`;
    }
    const n = t.analysed.toLocaleString();
    return `Index growth: ${n} source${t.analysed === 1 ? '' : 's'} analysed in the last ${hours} h (${t.perHour}/h).`;
  });

  /**
   * The last week of the index's growth, as one bar per day.
   *
   * A single rate hides the shape that matters: an analyser that turned twice
   * this morning and not for the four days before has the same "per hour" as
   * one working steadily. Trailing empty days are named for the same reason.
   */
  readonly entityTrendLine = computed(() => {
    const history = this.entityHistory();
    if (!history.length) {
      return null;
    }
    const dayMs = 86_400_000;
    const today = Math.floor(Date.now() / dayMs) * dayMs;
    const byDay = new Map(history.map((d) => [d.dayStartMs, d.analysed]));
    // The store only reports days that had work; the gaps are the point.
    const counts = Array.from({ length: 7 }, (_, i) => {
      const day = today - (6 - i) * dayMs;
      return byDay.get(day) ?? 0;
    });
    const total = counts.reduce((a, b) => a + b, 0);
    if (total <= 0) {
      return 'Index growth trend: nothing analysed in the last 7 days.';
    }
    const bars = '▁▂▃▄▅▆▇█';
    const peak = Math.max(...counts);
    const spark = counts
      .map((n) => bars[n === 0 ? 0 : Math.max(1, Math.ceil((n / peak) * (bars.length - 1)))])
      .join('');
    // Today is usually part-done, so the stall count starts from yesterday.
    let stalled = 0;
    for (let i = counts.length - 2; i >= 0 && counts[i] === 0; i--) {
      stalled++;
    }
    const tail = stalled >= 2 ? ` — nothing at all for ${stalled} days before today` : '';
    return `Index growth trend: ${spark} ${total} in 7 days (today ${counts[6]})${tail}.`;
  });

  /**
   * What is still waiting for a first analysis, priced at the measured rate.
   *
   * The sentence itself lives in `analysis-backlog.util.ts`, because the entities
   * page shows the same queue: one number read two ways is how a person stops
   * believing both.
   */
  /**
   * What the box has SUSTAINED, from the same week the trend line draws.
   *
   * A 24 h figure can be one catch-up burst after the model came back, and
   * promising that pace is how an estimate reads "8 h" for a week of work.
   */
  readonly entityWeekRate = computed(() => {
    const history = this.entityHistory();
    if (!history.length) {
      return 0;
    }
    const total = history.reduce((sum, day) => sum + day.analysed, 0);
    return total / (7 * 24);
  });

  readonly entityBacklogLine = computed(() =>
    // The same helper the home card and the entity index use, silence included:
    // About is where the queue is fixed (the model, the host, the checkboxes),
    // so it is the one page that must not price a starved index as healthy.
    analysisQueueLine(
      this.entityBacklog(),
      this.entityThroughput()?.perHour ?? 0,
      this.entityWeekRate(),
      this.entityAnalysis()?.lastDoneMs ?? 0,
    ),
  );

  readonly entityKindRows: { kind: string; label: string; help: string }[] = [
    {
      kind: 'article',
      label: 'RSS articles',
      help: 'Every story from a feed you subscribe to, 30 days back.',
    },
    {
      kind: 'episode',
      label: 'Podcast episodes',
      help: 'Episodes of subscribed shows once their transcript has finished.',
    },
  ];

  /** "Reading RSS articles and podcast episodes", in the shell's own words. */
  readonly entityKindsLabel = computed(() => {
    const on = this.entityKindRows
      .filter((r) => this.entityKinds()[r.kind] !== false)
      .map((r) => r.label.toLowerCase());
    return `Reading ${on.join(' and ')}`;
  });

  private async refreshEntityKinds(): Promise<void> {
    const res = await (this.nativeMedia.entityExtraction?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    if (res) {
      this.entityKinds.set(res.kinds);
      this.entityKindsEnvOff.set(res.disabledByEnv);
      this.entityQuotes.set(res.quotes ?? null);
      this.entityAnalysis.set(res.analysis ?? null);
      this.entityThroughput.set(res.throughput ?? null);
      this.entityHistory.set(res.history ?? []);
      this.entityBacklog.set(res.backlog ?? 0);
    }
  }

  async setEntityKind(kind: string, on: boolean): Promise<void> {
    if (this.entityKindsBusy()) {
      return;
    }
    this.entityKindsBusy.set(true);
    this.entityKindsNotice.set(null);
    try {
      const ok = await (this.nativeMedia.setEntityExtraction?.(kind, on) ??
        Promise.resolve(false));
      await this.refreshEntityKinds();
      const label = this.entityKindRows.find((r) => r.kind === kind)?.label ?? kind;
      this.entityKindsNotice.set(
        ok
          ? on
            ? `${label} are analysed again; the backlog this kind built up starts draining on the next pass.`
            : `New ${label.toLowerCase()} are no longer analysed. Names, quotes and categories already extracted stay.`
          : `The shell did not accept that change.`,
      );
    } catch (err) {
      this.entityKindsNotice.set(`Could not change entity extraction: ${err}`);
    } finally {
      this.entityKindsBusy.set(false);
    }
  }

  /**
   * Clearing the stall notice stamp is a diagnostic, so it says what it FOUND.
   *
   * "Nothing rang" has three causes — no work, a queue that is moving, or a
   * notice already sent today — and the shell's own answer is the only thing
   * that can tell them apart.
   */
  readonly entityStallBusy = signal(false);
  readonly entityStallNotice = signal<string | null>(null);

  async resetEntityStall(): Promise<void> {
    if (this.entityStallBusy()) {
      return;
    }
    this.entityStallBusy.set(true);
    this.entityStallNotice.set(null);
    try {
      const res = await (this.nativeMedia.entityStallReset?.() ?? Promise.resolve(null));
      if (!res) {
        // Saying "cleared" for a shell that has no such command would be a lie
        // the next starved pass contradicts.
        this.entityStallNotice.set(
          'this shell cannot clear the stall notice — update it to test the notice here.',
        );
        return;
      }
      const holders = res.holders.length
        ? ` — ${res.holders.join(', ')} holds the model`
        : '';
      this.entityStallNotice.set(
        res.starved
          ? `stamp cleared: the next idle pass will ring about ${res.backlog} source(s) waiting${holders}.`
          : res.backlog === 0
            ? 'stamp cleared: nothing is waiting, so there is nothing to ring about.'
            : `stamp cleared: the queue is moving (${res.backlog} still waiting), so the notice waits for a real stall.`,
      );
      await this.refreshEntityKinds();
      // The queue row states the same thing the sentence just did — the stamp is
      // part of it (`noticeSentToday`) — and a drawer left showing the old answer
      // would contradict the notice printed underneath it.
      await this.refreshEntityStall();
    } catch (err) {
      this.entityStallNotice.set(`Could not clear the stall notice: ${err}`);
    } finally {
      this.entityStallBusy.set(false);
    }
  }

  /**
   * The queue's state, not just its size: whether anything is moving and who
   * else is holding the model. Read-only — the Clear button is what touches the
   * bell's once-a-day stamp.
   */
  readonly entityStall = signal<Awaited<ReturnType<NativeMediaService['entityStallReport']>>>(null);

  private async refreshEntityStall(): Promise<void> {
    try {
      this.entityStall.set((await this.nativeMedia.entityStallReport()) ?? null);
    } catch {
      this.entityStall.set(null);
    }
  }

  /**
   * The app's own MCP server grants a FIXED list, and the config that uses it
   * stores a snapshot of it — so a release can ship a tool an existing install
   * silently withholds. The MCP panel says so where the button is; this is the
   * page that says the button is worth pressing.
   */
  readonly mcpMissingTools = signal<string[]>([]);

  readonly mcpAllowlistLine = computed(() => {
    const missing = this.mcpMissingTools();
    if (!missing.length) {
      return null;
    }
    return `MCP tools: this build ships ${missing.length} tool(s) your allowlist does not grant yet (${missing.join(', ')}) — update it under More → MCP tools.`;
  });

  private async refreshMcpAllowlist(): Promise<void> {
    // Both are config reads (no child is spawned), and a shell that predates
    // either command is not an error: the line simply stays off.
    try {
      const fresh = await this.bridge.mcpBuiltinServer();
      const stored = await this.bridge.mcpServersLoad();
      const entry = (stored ?? []).find((s) => s.id === fresh?.id) ?? null;
      this.mcpMissingTools.set(missingBuiltinTools(fresh ?? null, entry));
    } catch {
      this.mcpMissingTools.set([]);
    }
  }

  readonly mcpAllowlistBusy = signal(false);
  readonly mcpAllowlistNotice = signal<string | null>(null);

  /**
   * Grant the tools this build ships, from the line that names them.
   *
   * The same two calls the MCP panel's button makes (`mcp_builtin_server`, then
   * `mcp_servers_save` with the fresh config and the user's Enabled choice
   * kept), so the two surfaces cannot produce different configs — but reachable
   * from the page that said something was missing, without hunting for a panel.
   */
  async grantMcpMissingTools(): Promise<void> {
    if (this.mcpAllowlistBusy()) {
      return;
    }
    this.mcpAllowlistBusy.set(true);
    this.mcpAllowlistNotice.set(null);
    try {
      const fresh = await this.bridge.mcpBuiltinServer();
      if (!fresh) {
        this.mcpAllowlistNotice.set(
          'this shell cannot build its own MCP config — update it to grant the tools here.',
        );
        return;
      }
      const stored = (await this.bridge.mcpServersLoad()) ?? [];
      const existing = stored.find((s) => s.id === fresh.id);
      const next = existing
        ? stored.map((s) => (s.id === fresh.id ? { ...fresh, enabled: s.enabled } : s))
        : [...stored, fresh];
      const granted = this.mcpMissingTools();
      const ok = await this.bridge.mcpServersSave(next);
      await this.refreshMcpAllowlist();
      this.mcpAllowlistNotice.set(
        !ok
          ? 'the shell did not save that change.'
          : this.mcpMissingTools().length
            ? 'saved, but the stored allowlist still differs from this build.'
            : `${existing ? 'granted' : 'added'} ${granted.length} tool(s) — the assistant can use them on its next question.`,
      );
    } catch (err) {
      this.mcpAllowlistNotice.set(`could not update the allowlist: ${err}`);
    } finally {
      this.mcpAllowlistBusy.set(false);
    }
  }

  // ---- Artwork cache (About) --------------------------------------------
  //
  // Every station logo, podcast show art and poster is downloaded once and kept
  // in `<app-data>/artwork-cache`; this row reports the size and lets the user
  // reclaim the space without hunting for the folder.
  readonly artworkCache = signal<ArtworkCacheStats | null>(null);
  readonly artworkCacheBusy = signal(false);
  readonly artworkCacheNotice = signal<string | null>(null);
  readonly artworkCacheSummary = computed(() => {
    const stats = this.artworkCache();
    if (!stats) {
      return '…';
    }
    const mb = (stats.bytes / 1_000_000).toFixed(stats.bytes < 10_000_000 ? 1 : 0);
    const limit = (stats.limitBytes / 1_000_000).toFixed(0);
    const images = `${stats.entries} image${stats.entries === 1 ? '' : 's'}`;
    return `${images} · ${mb} MB of ${limit} MB`;
  });

  private async refreshArtworkCache(): Promise<void> {
    this.artworkCache.set(await this.bridge.artworkCacheStats());
  }

  // ---- Cache bounds, the live-view lease and whisper ----------------------
  //
  // Four process-wide settings the shell reads on a background thread (the
  // cache sweepers, the lease janitor, every whisper spawn). Each answers the
  // same four facts — what is in force, what About chose, the default, and
  // whether a deployment pinned it — because a saved choice that a restart
  // quietly forgot is the failure this whole row exists to prevent.

  readonly artworkLimits = signal<CacheLimits | null>(null);
  readonly podcastLimits = signal<CacheLimits | null>(null);
  readonly liveLease = signal<LiveLease | null>(null);
  readonly sttSettings = signal<SttSettings | null>(null);
  readonly limitsBusy = signal(false);
  readonly limitsNotice = signal<string | null>(null);
  readonly sttDevices = ['auto', 'cpu', 'cuda'];

  async refreshCacheLimits(): Promise<void> {
    // A shell that predates these commands, or a plain browser, leaves the
    // rows absent rather than breaking the tab: they are settings, not the
    // page's reason for existing.
    try {
      const [artwork, podcast, lease, stt] = await Promise.all([
        this.nativeMedia.artworkCacheLimits(),
        this.nativeMedia.podcastAudioLimits(),
        this.nativeMedia.liveLease(),
        this.nativeMedia.sttSettings(),
      ]);
      this.artworkLimits.set(artwork);
      this.podcastLimits.set(podcast);
      this.liveLease.set(lease);
      this.sttSettings.set(stt);
    } catch {
      this.artworkLimits.set(null);
      this.podcastLimits.set(null);
      this.liveLease.set(null);
      this.sttSettings.set(null);
    }
  }

  /** A blank field is "automatic" — the shell's default or the deployment's. */
  private optionalNumber(raw: string): number | null {
    const text = raw.trim();
    return text === '' ? null : Number(text);
  }

  private async saveLimits(
    which: 'artwork' | 'podcast',
    maxMb: string,
    ttlDays: string,
  ): Promise<void> {
    this.limitsBusy.set(true);
    this.limitsNotice.set(null);
    try {
      const mb = this.optionalNumber(maxMb);
      const days = this.optionalNumber(ttlDays);
      if (which === 'artwork') {
        await this.nativeMedia.artworkCacheLimitsSet(mb, days);
      } else {
        await this.nativeMedia.podcastAudioLimitsSet(mb, days);
      }
      await this.refreshCacheLimits();
      await this.refreshArtworkCache();
      const limits = which === 'artwork' ? this.artworkLimits() : this.podcastLimits();
      const label = which === 'artwork' ? 'Artwork' : 'Podcast audio';
      this.limitsNotice.set(
        `${label} cache: ${limits?.maxMb ?? mb ?? '…'} MB, re-fetched after ${limits?.ttlDays ?? days ?? '…'} days.`,
      );
    } catch (err) {
      this.limitsNotice.set(`Could not save the limit: ${err}`);
    } finally {
      this.limitsBusy.set(false);
    }
  }

  async saveArtworkLimits(maxMb: string, ttlDays: string): Promise<void> {
    await this.saveLimits('artwork', maxMb, ttlDays);
  }

  async savePodcastLimits(maxMb: string, ttlDays: string): Promise<void> {
    await this.saveLimits('podcast', maxMb, ttlDays);
  }

  async resetArtworkLimits(): Promise<void> {
    await this.saveLimits('artwork', '', '');
  }

  async resetPodcastLimits(): Promise<void> {
    await this.saveLimits('podcast', '', '');
  }

  async saveLiveLease(seconds: string): Promise<void> {
    this.limitsBusy.set(true);
    this.limitsNotice.set(null);
    try {
      await this.nativeMedia.liveLeaseSet(this.optionalNumber(seconds));
      await this.refreshCacheLimits();
      const lease = this.liveLease();
      this.limitsNotice.set(
        lease?.effective === 0
          ? 'A live stream is never freed on the lease.'
          : `An abandoned stream is freed after ${lease?.effective ?? '…'} seconds.`,
      );
    } catch (err) {
      this.limitsNotice.set(`Could not save the lease: ${err}`);
    } finally {
      this.limitsBusy.set(false);
    }
  }

  async resetLiveLease(): Promise<void> {
    await this.saveLiveLease('');
  }

  async saveSttSettings(device: string, threads: string): Promise<void> {
    this.limitsBusy.set(true);
    this.limitsNotice.set(null);
    try {
      await this.nativeMedia.sttSettingsSet(
        device.trim() === '' ? null : device,
        this.optionalNumber(threads),
      );
      await this.refreshCacheLimits();
      const stt = this.sttSettings();
      this.limitsNotice.set(
        `Whisper: ${stt?.device ?? '…'}, ${stt?.threads === 0 ? 'all cores' : (stt?.threads ?? '…') + ' thread(s)'}.`,
      );
    } catch (err) {
      this.limitsNotice.set(`Could not save the speech-to-text settings: ${err}`);
    } finally {
      this.limitsBusy.set(false);
    }
  }

  // ---- Live OTA switches and the background workers ----------------------
  //
  // The transcode is what a live channel costs this box, and the worker
  // switches are what else is allowed to spend it. Both are one press from the
  // page somebody is already on when the screen stutters.

  readonly otaOptions = signal<OtaOptions | null>(null);
  readonly workerList = signal<WorkerSwitch[]>([]);
  readonly workerNotice = signal<string | null>(null);

  async refreshOtaAndWorkers(): Promise<void> {
    try {
      const [ota, workers] = await Promise.all([
        this.nativeMedia.otaOptions(),
        this.nativeMedia.workers(),
      ]);
      this.otaOptions.set(ota);
      this.workerList.set(workers?.workers ?? []);
    } catch {
      this.otaOptions.set(null);
      this.workerList.set([]);
    }
  }

  async saveOta(transcode: boolean, captions: boolean): Promise<void> {
    this.workerNotice.set(null);
    try {
      await this.nativeMedia.otaOptionsSet(transcode, captions);
      await this.refreshOtaAndWorkers();
      const ota = this.otaOptions();
      this.workerNotice.set(
        ota
          ? `Live TV: ${ota.transcode ? 're-encoding for browsers' : 'copying the stream (no transcode)'}, captions ${ota.captions ? 'on' : 'off'} — from the next channel you tune.`
          : 'Saved.',
      );
    } catch (err) {
      this.workerNotice.set(`Could not save the live TV switches: ${err}`);
    }
  }

  async toggleWorker(id: string, on: boolean): Promise<void> {
    const off = this.workerList()
      .filter((worker) => (worker.id === id ? !on : worker.chosenOff))
      .map((worker) => worker.id);
    this.workerNotice.set(null);
    try {
      await this.nativeMedia.workersSet(off);
      await this.refreshOtaAndWorkers();
      this.workerNotice.set(
        'Saved. A worker that is already running stops at its next pass; one that checks only at launch stops at the next restart.',
      );
    } catch (err) {
      this.workerNotice.set(`Could not save the worker switch: ${err}`);
      await this.refreshOtaAndWorkers();
    }
  }

  async resetSttSettings(): Promise<void> {
    this.limitsBusy.set(true);
    this.limitsNotice.set(null);
    try {
      await this.nativeMedia.sttSettingsSet(null, null);
      await this.refreshCacheLimits();
      this.limitsNotice.set('Whisper settings are automatic again.');
    } catch (err) {
      this.limitsNotice.set(`Could not clear the speech-to-text settings: ${err}`);
    } finally {
      this.limitsBusy.set(false);
    }
  }

  // ---- Recent repairs (About) --------------------------------------------
  //
  // The recovery pass repairs partial captures with nobody watching, and the
  // header's chip for it fades after ten minutes. This is the durable record:
  // `<app-data>/recovery/repairs.json`, written by the pass itself, newest
  // first. Read-only and cheap (one small file), so it is read on tab open.
  readonly repairs = signal<RecoveryRepairEntry[]>([]);
  readonly repairsLoaded = signal(false);
  private readonly router = inject(Router);

  /**
   * '' = every show.
   *
   * The log is per CAPTURE, but the question that starts most of these is about
   * one show: a series whose feed is cut every night fills this record with the
   * same name, and sixteen rows of Duck Dynasty read as sixteen incidents
   * rather than one. `repairShows` counts them, biggest first, so the picker's
   * own options answer "which shows is this about?" before anything is pressed.
   */
  readonly repairFilter = signal('');

  /**
   * Hours back, 0 = any time.
   *
   * The record spans weeks, so "what was cut last night?" is a window as much as
   * it is a show: a bad night that cut four airings reads as four rows among
   * fifty until the record is narrowed to the hours they happened in.
   */
  readonly repairWindow = signal(0);

  readonly repairWindows = computed(() => {
    const now = Date.now();
    const entries = this.repairs();
    const since = (hours: number) =>
      entries.filter((entry) => entry.atMs > 0 && now - entry.atMs <= hours * 3_600_000).length;
    // Counted, like the shows: a window that holds nothing is an answer, and the
    // option says so before it is pressed.
    return [
      { hours: 0, label: `any time (${entries.length})` },
      { hours: 24, label: `last 24 h (${since(24)})` },
      { hours: 168, label: `last 7 days (${since(168)})` },
      { hours: 720, label: `last 30 days (${since(720)})` },
    ];
  });

  /**
   * The record as a SHAPE: repairs per day over the last two weeks.
   *
   * A series whose feed is cut every night fills this log with a hundred rows of
   * one name, and nothing in a newest-first list says "every night". The bars
   * come from `visibleRepairs`, so narrowing to a show or a window draws THAT
   * show's run beside the rows it narrowed, and the sentence names the longest
   * run of consecutive days — the one fact rows cannot carry.
   */
  readonly repairTrendData = computed(() => repairTrend(this.visibleRepairs()));

  readonly repairTrendPeak = computed(() =>
    Math.max(1, ...this.repairTrendData().days.map((day) => day.count)),
  );

  readonly repairTrendLine = computed(() => repairTrendSentence(this.repairTrendData()));

  /** Bar height as a percentage of the busiest day; a quiet day keeps a baseline. */
  repairBarHeight(day: RepairTrendDay): number {
    return repairBarPercent(day.count, this.repairTrendPeak());
  }

  /**
   * The drawer's rows: the record's HEAD under the shape, not a second copy of
   * the Connection tab's list. Five is enough to see that it is the same show
   * over and over, which is the only thing the rows add to the bars.
   */
  readonly drawerRepairLimit = 5;
  readonly drawerRepairs = computed(() =>
    this.visibleRepairs().slice(0, this.drawerRepairLimit),
  );


  readonly repairShows = computed(() => {
    const counts = new Map<string, number>();
    for (const entry of this.repairs()) {
      const title = (entry.title ?? '').trim();
      if (!title) continue;
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([title, count]) => ({ title, count }))
      .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
  });

  readonly visibleRepairs = computed(() => {
    const show = this.repairFilter();
    const hours = this.repairWindow();
    const now = Date.now();
    return this.repairs().filter((entry) => {
      if (show && (entry.title ?? '').trim() !== show) return false;
      return !hours || (entry.atMs > 0 && now - entry.atMs <= hours * 3_600_000);
    });
  });

  /**
   * "2 of 3 repair(s) came from Bull in the last 24 h", or null when the whole
   * record is on screen.
   *
   * One sentence for both narrowings, because two sentences stacked under a
   * short list read as two different counts of the same thing.
   */
  readonly repairScopeLine = computed(() => {
    const show = this.repairFilter();
    const hours = this.repairWindow();
    if (!show && !hours) return null;
    const window = hours === 168 ? '7 days' : hours === 720 ? '30 days' : `${hours} h`;
    const scope = [show ? `came from ${show}` : '', hours ? `in the last ${window}` : '']
      .filter(Boolean)
      .join(' ');
    return `${this.visibleRepairs().length} of ${this.repairs().length} repair(s) ${scope}.`;
  });

  async refreshRepairs(): Promise<void> {
    // An older shell has no such command and a LAN gateway can answer 500 for
    // anything it does not route: the log is a nicety, so a failure is an
    // empty list rather than a tab that will not open.
    try {
      this.repairs.set(await this.bridge.recoveryRepairLog());
      // The log is capped and newest-first, so the show a filter names can fall
      // out of it. Clearing it here is what stops an old filter rendering an
      // empty list over a record that has entries.
      const show = this.repairFilter();
      if (show && !this.repairShows().some((entry) => entry.title === show)) {
        this.repairFilter.set('');
      }
    } catch {
      this.repairs.set([]);
    } finally {
      this.repairsLoaded.set(true);
    }
  }

  /**
   * "12 min ago" / "3 h ago" / "2 d ago".
   *
   * The log spans weeks and an exact timestamp answers "when was this?" worse
   * than a distance does; anything older than a month keeps its date instead
   * of a huge number of days.
   */
  /** `0.2.682 · thedorey-headless.service`, or null for an entry written before
   *  the pass recorded either. A deploy restarts the process that made the
   *  repair, so this is the only thing on the row that dates the pass itself. */
  repairBuild(repair: RecoveryRepairEntry): string | null {
    const version = (repair.version ?? '').trim();
    const unit = (repair.unit ?? '').trim();
    if (!version && !unit) return null;
    if (!unit) return version;
    if (!version) return unit;
    return `${version} · ${unit}`;
  }

  /**
   * Open the library on the show a repaired capture belonged to.
   *
   * The pass marks the row failed and the DVR rebooks the airing, so the library
   * is where the remains of that capture are — and `?show=` is the link the
   * bell's deploy notice already uses, which selects a show group when one
   * exists and leaves the grid alone when the capture was cleared.
   */
  openRepair(repair: RecoveryRepairEntry): void {
    const show = (repair.title ?? '').trim();
    void this.router.navigate(['/iptv/recordings'], { queryParams: show ? { show } : {} });
  }

  repairWhen(atMs: number): string {
    if (!atMs || atMs <= 0) {
      return 'unknown';
    }
    const minutes = Math.round((Date.now() - atMs) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.round(hours / 24);
    if (days <= 30) return `${days} d ago`;
    return new Date(atMs).toLocaleDateString();
  }

  /** Delete the cached artwork; the next view downloads what it shows again. */
  async clearArtworkCache(): Promise<void> {
    if (this.artworkCacheBusy()) {
      return;
    }
    this.artworkCacheBusy.set(true);
    this.artworkCacheNotice.set(null);
    try {
      const cleared = await this.bridge.artworkCacheClear();
      if (cleared) {
        this.artworkCache.set(cleared);
        this.artworkCacheNotice.set('Artwork cache cleared — logos will download again as they are shown.');
      }
    } catch (err) {
      this.artworkCacheNotice.set(`Could not clear the artwork cache: ${err}`);
    } finally {
      this.artworkCacheBusy.set(false);
    }
  }

  // ---- Hardware acceleration (About) ------------------------------------
  //
  // Two failures that are otherwise invisible: a firmware clock clamp (the
  // package held at 800 MHz while every sysfs file looks healthy) and a live
  // TV transcode that silently fell back from the iGPU to libx264. The shell
  // does both probes; this only renders the verdict and its remedy.
  readonly hardware = signal<HardwareStatus | null>(null);
  readonly hardwareBusy = signal(false);

  /**
   * Every IR receiver this box registers, best first.
   *
   * A tuner's own receiver can be refused by its driver while a USB dongle
   * beside it works, so the card must not stop at the first device: an older
   * shell reported only that one (as `ir`), and it is still a list of one.
   */
  irRows(hw: HardwareStatus): HardwareIrStatus[] {
    if (hw.receivers?.length) return hw.receivers;
    return hw.ir ? [hw.ir] : [];
  }
  /**
   * One receiver's pill: the shell's verdict plus the boot half, as ONE string.
   *
   * The words live in `irPill` because the header chip's tooltip renders the
   * same summary — two surfaces must not word one remote differently. The boot
   * half is drawn for the LEADER only: the keymap unit is one per box.
   */
  irPillText(hw: HardwareStatus, ir: HardwareIrStatus, leader: boolean): string {
    return irPill(ir, hw.keymapBoot, leader);
  }
  /** "3.7 GHz max · 2.4 GHz now · powersave · 6 threads" */
  readonly cpuClockLabel = computed(() => {
    const cpu = this.hardware()?.cpu;
    if (!cpu) {
      return 'Checking…';
    }
    const ghz = (mhz: number | null) => (mhz ? `${(mhz / 1000).toFixed(1)} GHz` : null);
    const max = ghz(cpu.maxMhz);
    const parts = [`${max ?? 'unknown'} max`];
    const now = ghz(cpu.curMhz);
    if (now) parts.push(`${now} now`);
    if (cpu.governor) parts.push(cpu.governor);
    parts.push(`${cpu.threads} thread${cpu.threads === 1 ? '' : 's'}`);
    return parts.join(' · ');
  });

  async refreshHardware(): Promise<void> {
    if (!this.bridge.isDesktop || this.hardwareBusy()) {
      return;
    }
    this.hardwareBusy.set(true);
    try {
      this.hardware.set(await this.bridge.hardwareStatus());
    } finally {
      this.hardwareBusy.set(false);
    }
  }

  // ---- Ollama model choice (About) --------------------------------------
  //
  // One app-wide model, persisted by the shell. Installed models are offered
  // directly; a registry candidate (a fit recommendation that is not pulled
  // yet) can be downloaded here, and the background pulls the shell starts on
  // its own are listed while they run.
  readonly ollamaModel = signal<OllamaModelChoice | null>(null);
  /** Model name currently downloading/being applied (null = idle). */
  readonly ollamaModelBusy = signal<string | null>(null);
  readonly ollamaNotice = signal<string | null>(null);
  readonly ollamaPulling = signal<string[]>([]);
  readonly ollamaModelOptions = computed(() => {
    const models = this.ollama()?.models ?? [];
    const preferred = this.ollamaModel()?.preferred;
    return preferred && !models.includes(preferred)
      ? [preferred, ...models]
      : models;
  });
  /**
   * Which model each job ACTUALLY uses, straight from the shell's router (they
   * can differ: image model for thumbnails, embedding model for search, best
   * fitting prose model when nothing is pinned). Each row can be pinned on its
   * own, so one job can take the big model without moving the rest.
   */
  readonly routingRows = computed<OllamaTaskRouting[]>(() => this.ollamaModel()?.routing ?? []);

  /**
   * The routing rows as model CHOICES: one for the text jobs, one each for the
   * thumbnail and transcript-search jobs.
   */
  readonly routingGroups = computed<RoutingGroup[]>(() => {
    const rows = this.routingRows();
    const used = new Set<string>();
    const groups: RoutingGroup[] = [];
    for (const spec of ROUTING_GROUPS) {
      const grouped = spec.tasks
        .map((task) => rows.find((row) => row.task === task))
        .filter((row): row is OllamaTaskRouting => !!row);
      if (!grouped.length) continue;
      grouped.forEach((row) => used.add(row.task));
      groups.push(this.routingGroup(spec.key, spec.label || grouped[0].label, grouped));
    }
    // A job this build does not know about still gets a row of its own: hiding
    // it would leave a pin that nothing on the page can clear.
    for (const row of rows) {
      if (!used.has(row.task)) groups.push(this.routingGroup(row.task, row.label, [row]));
    }
    return groups;
  });

  private routingGroup(key: string, label: string, rows: OllamaTaskRouting[]): RoutingGroup {
    const pins = new Set(rows.map((row) => row.pinned ?? ''));
    const models = new Set(rows.map((row) => row.model));
    return {
      key,
      label,
      tasks: rows.map((row) => row.task),
      rows,
      pinned: pins.size === 1 ? rows[0].pinned ?? null : null,
      mixedPins: pins.size > 1,
      model: models.size === 1 ? rows[0].model : null,
    };
  }

  /** The picker's empty option: the shared model, or that the jobs differ. */
  routingGroupDefault(group: RoutingGroup): string {
    if (group.mixedPins) return 'Mixed — pick one for all of them';
    return group.model ? `Automatic — ${group.model}` : 'Automatic — a different model per job';
  }

  /** A pin that this machine cannot use for one of the group's jobs. */
  routingGroupPinIgnored(group: RoutingGroup): boolean {
    return !!group.pinned && group.rows.some((row) => row.model !== group.pinned);
  }

  routingGroupLoadHint(group: RoutingGroup): string {
    return group.model ? this.routingLoadHint(group.rows[0]) : '';
  }

  routingGroupPinCost(group: RoutingGroup): string {
    return group.pinned ? this.routingPinCost(group.rows[0]) : '';
  }

  /**
   * The jobs in a group that will NOT run the model the group shares, and the
   * model each uses instead. A text job needs only completion, so a fallback
   * means a pin this machine refuses or a context the model cannot hold —
   * either way it is a SECOND model loaded beside the others, which is the
   * cost the one-choice row exists to avoid. Said once, in one line.
   */
  routingGroupFallbacks(group: RoutingGroup): string {
    if (group.rows.length < 2) return '';
    const shared = group.pinned ?? group.model;
    if (!shared) return '';
    const off = group.rows.filter((row) => row.model !== shared);
    if (!off.length) return '';
    const named = off
      .map((row) => `${this.shortJobLabel(row.label)} (${row.model})`)
      .join(', ');
    return `On its own model: ${named} — the text model here cannot run ${off.length > 1 ? 'those jobs' : 'that job'}.`;
  }

  /** A pin that this machine cannot use for that job (the shell ignored it). */
  routingPinIgnored(row: OllamaTaskRouting): boolean {
    return !!row.pinned && row.pinned !== row.model;
  }

  /**
   * Pin EVERY job in a group to one model (or clear them all).
   *
   * One row per job is how a box ends up loading a second model: a pin
   * outlives the picker, so pinning the summary and leaving chapters
   * automatic splits the same kind of work across two tags.
   */
  async setRoutingGroupModel(group: RoutingGroup, model: string): Promise<void> {
    if (group.tasks.length === 1) {
      return this.setTaskModel(group.rows[0], model);
    }
    if (this.ollamaModelBusy()) {
      return;
    }
    this.ollamaModelBusy.set(model || `automatic:${group.key}`);
    this.ollamaNotice.set(null);
    try {
      let choice: OllamaModelChoice | null = null;
      for (const task of group.tasks) {
        choice = (await this.bridge.ollamaTaskModelSet(task, model || null)) ?? choice;
      }
      if (choice) {
        this.ollamaModel.set(choice);
        const stuck = (choice.routing ?? [])
          .filter((row) => group.tasks.includes(row.task) && !!model && row.model !== model)
          .map((row) => row.label);
        this.ollamaNotice.set(
          !model
            ? `${group.label} follows the app-wide model again.`
            : stuck.length
              ? `${model} cannot run ${stuck.join(', ')}, so ${stuck.length > 1 ? 'those jobs keep their own model' : 'that job keeps its own model'}.`
              : `${group.label} now uses ${model}.`,
        );
      }
    } catch (err) {
      this.ollamaNotice.set(`Could not change those jobs' model: ${err}`);
    } finally {
      this.ollamaModelBusy.set(null);
    }
  }

  /**
   * Pin one task's model. Empty clears the pin so that task follows the
   * app-wide choice again; a task that needs a capability the pin lacks is
   * reported instead of silently ignored.
   */
  async setTaskModel(row: OllamaTaskRouting, model: string): Promise<void> {
    if (this.ollamaModelBusy()) {
      return;
    }
    this.ollamaModelBusy.set(model || `automatic:${row.task}`);
    this.ollamaNotice.set(null);
    try {
      const choice = await this.bridge.ollamaTaskModelSet(row.task, model || null);
      if (choice) {
        this.ollamaModel.set(choice);
        const updated = choice.routing.find((r) => r.task === row.task);
        this.ollamaNotice.set(
          !model
            ? `${row.label} follows the app-wide model again.`
            : updated && updated.model !== model
              ? `${model} cannot run ${row.label.toLowerCase()} here, so ${updated.model} is used instead.`
              : `${row.label} now uses ${model}.`,
        );
      }
    } catch (err) {
      this.ollamaNotice.set(`Could not change that task's model: ${err}`);
    } finally {
      this.ollamaModelBusy.set(null);
    }
  }

  /**
   * One press: the app-wide pick AND every job it can serve, with the per-task
   * pins cleared.
   *
   * "Automatic" resolves a model per job, and a pin outlives the picker — so one
   * job left on another model keeps Ollama loading a second one, evicting the
   * model the next turn needs (bench 2026-11-04: three loads in 41 s on a
   * 7.9 GiB card, one of them 433 s, while the index sat at two sources).
   */
  async unifyModels(): Promise<void> {
    const model = this.ollamaModel()?.preferred;
    if (!model || this.ollamaModelBusy()) {
      return;
    }
    this.ollamaModelBusy.set(model);
    this.ollamaNotice.set(null);
    try {
      const res = await this.bridge.ollamaModelUnify(model);
      if (res) {
        this.ollamaModel.set(res.choice);
        const rest = res.separators.length
          ? ` Still on their own model: ${res.separators.join(', ')}.`
          : '';
        this.ollamaNotice.set(
          `Every job ${model} can run now uses it, and no task pins are left.${rest} Ollama then loads one model instead of switching between turns.`,
        );
      }
    } catch (err) {
      this.ollamaNotice.set(`Could not apply that model to every task: ${err}`);
    } finally {
      this.ollamaModelBusy.set(null);
    }
  }

  private async refreshOllamaModel(): Promise<void> {
    this.ollamaModel.set(await this.bridge.ollamaModelGet());
    this.ollamaPulling.set(await this.bridge.ollamaPulling());
  }

  /** Pick the app-wide model; an empty value clears the choice. */
  async setOllamaModel(name: string): Promise<void> {
    if (this.ollamaModelBusy()) {
      return;
    }
    this.ollamaModelBusy.set(name || 'automatic');
    this.ollamaNotice.set(null);
    try {
      const choice = await this.bridge.ollamaModelSet(name || null);
      if (choice) {
        this.ollamaModel.set(choice);
        this.ollamaNotice.set(
          choice.preferred
            ? `${choice.model} is used for every task it can serve (pin any row below to differ).`
            : 'Each task now uses the best fitting model for its job.',
        );
      }
    } catch (err) {
      this.ollamaNotice.set(`Could not change the model: ${err}`);
    } finally {
      // The shell's answer is authoritative; no status re-read is needed
      // (and an unawaited one would race the choice the user just made).
      this.ollamaModelBusy.set(null);
    }
  }

  /** Download a model from the registry, then refresh the facts on screen. */
  async downloadOllamaModel(name: string): Promise<void> {
    if (this.ollamaModelBusy()) {
      return;
    }
    this.ollamaModelBusy.set(name);
    this.ollamaNotice.set(`Downloading ${name} — this can take a while.`);
    try {
      await this.bridge.ollamaPullModel(name);
      this.ollamaNotice.set(`${name} is installed.`);
    } catch (err) {
      this.ollamaNotice.set(`Could not download ${name}: ${err}`);
    } finally {
      this.ollamaModelBusy.set(null);
      await this.ollamaStatus();
      if (this.modelFitOpen()) {
        this.modelFit.set(await this.bridge.ollamaModelFit());
      }
    }
  }

  /**
   * One click from a fit row: a not-installed recommendation downloads first,
   * then becomes the app-wide model.
   */
  async applyFitPick(pick: OllamaTaskPick): Promise<void> {
    const model = pick.model;
    if (!model || this.ollamaModelBusy()) {
      return;
    }
    if (!pick.installed) {
      await this.downloadOllamaModel(model);
    }
    if (this.ollama()?.models.includes(model) || pick.installed) {
      await this.setOllamaModel(model);
    }
  }

  /** Installed synthesiser voices (empty when the OS cannot list them). */
  private async voiceSetup(): Promise<void> {
    const voices = await this.bridge.ttsVoices();
    this.ttsVoices.set(voices);
    this.reconcileTtsVoice(voices);
    await this.readTtsRate();
  }

  /** The pace row's options: the presets, plus a stored value that is not one. */
  ttsRateOptions(): TtsRateOption[] {
    return rateOptions(this.ttsRate());
  }

  ttsRateChoice(): string {
    return rateChoice(this.ttsRate());
  }

  ttsRateHint(): string {
    return rateHint(this.ttsRate(), this.ttsRateWpm());
  }

  async setTtsRate(value: string): Promise<void> {
    await this.bridge.setTtsRatePref(parseRate(value));
    // Read back rather than trusting the press: the shell clamps, and a
    // deployment override can still be the pace that speaks.
    await this.readTtsRate();
  }

  private async readTtsRate(): Promise<void> {
    const rate = await this.bridge.ttsRate();
    this.ttsRate.set(rate?.stored ?? null);
    this.ttsRateWpm.set(rate?.wpm ?? null);
  }

  /**
   * Bring the stored voice in line with what this machine reports.
   *
   * A voice list is not stable across time: installing espeak-ng swaps legacy
   * espeak's names (`english-us`) for its own labels, and the old build stored
   * a LABEL (`English_(America)`) that no engine accepts as a voice. Matching
   * on the human name keeps the user's intent through an engine swap; anything
   * else is cleared, because a select whose stored value matches no option
   * shows an empty box that means nothing. An EMPTY list means the OS could
   * not be asked at all (headless, no synthesiser) — that must not wipe a
   * choice that still works.
   */
  private reconcileTtsVoice(voices: TtsVoice[]): void {
    const stored = this.voiceControl.selectedVoice();
    if (!stored || !voices.length) {
      return;
    }
    if (voices.some((voice) => voice.id === stored)) {
      return;
    }
    const norm = (s: string) =>
      s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const match = voices.find((voice) => norm(voice.name) === norm(stored));
    this.voiceControl.setVoice(match ? match.id : '');
  }

  setWakeWord(enabled: boolean): void {
    this.voiceControl.setWakeWord(enabled);
  }

  /** What the browser says about the microphone, in words a person can act on. */
  micPermissionLabel(): string {
    switch (this.voiceControl.micPermission()) {
      case 'granted':
        return 'Allowed';
      case 'denied':
        return 'Blocked';
      case 'prompt':
        return 'Not allowed yet';
      case 'unsupported':
        return 'Not reported by this browser';
      default:
        return 'Unknown';
    }
  }

  /**
   * The REMEDY, not just the state: a kiosk cannot answer Chromium's permission
   * bubble, so "allow it" is useless advice there and the launcher flag is the
   * answer (the browser kiosk passes --use-fake-ui-for-media-stream).
   */
  micPermissionHint(): string {
    const state = this.voiceControl.micPermission();
    if (state === 'granted') {
      return 'The assistant can hear this machine.';
    }
    if (state === 'denied') {
      return 'The browser is blocking the microphone — allow it for this site, then press the mic again.';
    }
    if (state === 'prompt') {
      return this.bridge.isDesktop && isLanClient()
        ? 'This page has not been granted the microphone. A kiosk has nobody to answer that prompt, so its launcher must grant it (--use-fake-ui-for-media-stream).'
        : 'The browser asks the first time the assistant listens — press the mic and allow it.';
    }
    return '';
  }

  setTtsVoice(name: string): void {
    this.voiceControl.setVoice(name);
  }

  /** Let the picker be judged by ear, in the selected voice. */
  testVoice(): void {
    const voice = this.voiceControl.selectedVoice();
    void this.bridge.speakText('This is the voice TheDorey will use.', voice || undefined);
  }

  // ---- Ollama crash history (About drawer) ------------------------------
  //
  // Read on open, never polled: the list spans days of Ollama's own log, and
  // support usually wants it AFTER something stopped working.
  readonly ollamaCrashes = signal<OllamaCrash[]>([]);
  readonly ollamaCrashesOpen = signal(false);

  async toggleOllamaCrashes(): Promise<void> {
    this.ollamaCrashesOpen.set(!this.ollamaCrashesOpen());
    if (this.ollamaCrashesOpen()) {
      this.ollamaCrashes.set(await this.bridge.ollamaCrashLog());
    }
  }

  // ---- Ollama model fit (About drawer) ----------------------------------
  //
  // Hardware + per-task recommendation from the shell. Read on open only: the
  // probe runs nvidia-smi and one /api/show per installed model, and nothing
  // here changes what any task uses — it explains what the recommendation
  // would be, and why.
  readonly modelFit = signal<OllamaModelFit | null>(null);
  readonly modelFitOpen = signal(false);
  readonly modelFitBusy = signal(false);

  async toggleModelFit(): Promise<void> {
    this.modelFitOpen.set(!this.modelFitOpen());
    if (!this.modelFitOpen() || this.modelFitBusy()) {
      return;
    }
    this.modelFitBusy.set(true);
    try {
      this.modelFit.set(await this.bridge.ollamaModelFit());
    } finally {
      this.modelFitBusy.set(false);
    }
  }

  /** The tags actually pulled here — the fit report's own shelf list. */
  installedModels(fit: OllamaModelFit): OllamaFitModel[] {
    return fit.models.filter((model) => model.installed);
  }

  /**
   * The shelf, best-first: the tags a job already picks (worth switching to by
   * definition), then anything else this box can run, then the tags it is too
   * slow for — each carrying the note that says what to use instead.
   *
   * Inside a group the model Ollama has RESIDENT leads, because switching to it
   * costs no load at all, then the largest parameter count: the shelf's own
   * answer to "what else could I run?" is its biggest capable tag, not the one
   * whose name sorts first.
   */
  shelfModels(fit: OllamaModelFit): OllamaFitModel[] {
    const picked = new Set(
      fit.picks.map((pick) => pick.model).filter((name): name is string => !!name),
    );
    const group = (model: OllamaFitModel) => (model.capNote ? 2 : picked.has(model.name) ? 0 : 1);
    return this.installedModels(fit).sort(
      (a, b) =>
        group(a) - group(b) ||
        Number(b.loaded) - Number(a.loaded) ||
        (b.paramsB ?? 0) - (a.paramsB ?? 0) ||
        a.name.localeCompare(b.name),
    );
  }

  /**
   * Which jobs pick this tag right now, so the shelf and the per-job routing
   * rows above read as one picture: a tag with jobs is not "another model to
   * try", it is the one those jobs already run on — which is exactly why the
   * shelf leads with it.
   */
  shelfJobs(name: string): string[] {
    return this.routingRows()
      .filter((row) => row.model === name)
      .map((row) => row.label);
  }

  /** " · serves Live captions, Analysis +2" — nothing when no job uses it. */
  shelfJobsHint(name: string): string {
    const labels = this.shelfJobs(name);
    if (!labels.length) return '';
    const named = labels.slice(0, 2).join(', ');
    return ` · serves ${named}${labels.length > 2 ? ` +${labels.length - 2}` : ''}`;
  }

  /** A job's label at the width a shelf row has room for. */
  private shortJobLabel(label: string): string {
    const head = String(label ?? '')
      .split(',')[0]
      .split('(')[0]
      .trim();
    return head.length > 30 ? `${head.slice(0, 29)}…` : head;
  }

  /** Can this tag do that job AT ALL? (An embedder cannot summarize.) */
  private shelfCanServe(model: OllamaFitModel, task: string): boolean {
    const caps = model.capabilities ?? [];
    if (task === 'embedding') return caps.includes('embedding');
    if (task === 'vision') return caps.includes('vision');
    return caps.includes('completion') || caps.includes('tools');
  }

  /**
   * Which jobs would WAIT for this tag to load if it were chosen: every job not
   * already on it that it can actually serve.
   *
   * The duration is already on the row (`loadHint`), so this names the waiters
   * rather than repeating the number. A resident tag costs nobody a load, and a
   * tag this box has never loaded has no measurement to promise — both say
   * nothing.
   */
  shelfWaitHint(model: OllamaFitModel): string {
    if (model.loaded || !model.lastLoadMs) return '';
    const waiting = this.routingRows().filter(
      (row) => row.model !== model.name && this.shelfCanServe(model, row.task),
    );
    if (!waiting.length) return '';
    const named = waiting.slice(0, 2).map((row) => this.shortJobLabel(row.label)).join(', ');
    const more = waiting.length > 2 ? ` +${waiting.length - 2}` : '';
    return ` · ${named}${more} would wait for that load`;
  }

  /**
   * What switching to this tag would COST, in this machine's own measured
   * terms: Ollama reports how long it spent loading the model on the turn that
   * paid for it, and that is the number a person deciding whether to switch
   * actually wants. A resident tag needs nothing (the row already says
   * "loaded now"), and a tag this box has never loaded says NOTHING — an
   * invented duration would be the one claim the shelf cannot support.
   */
  loadHint(model: OllamaFitModel): string {
    if (model.loaded || !model.lastLoadMs) return '';
    return ` · switching costs a load — last one took ${this.loadTook(model.lastLoadMs)}${this.loadAgo(model.lastLoadAtMs)}`;
  }

  /**
   * What the last load of THAT tag cost, for a routing row. The row names the
   * model a job will use, and the routing read is a pure lookup — it cannot say
   * whether a switch is about to happen — so it reports the measurement itself,
   * and nothing at all for a tag this machine has never loaded.
   */
  routingLoadHint(row: OllamaTaskRouting): string {
    if (!row.lastLoadMs) return '';
    return ` · last load took ${this.loadTook(row.lastLoadMs)}${this.loadAgo(row.lastLoadAtMs)}`;
  }

  /**
   * What a PINNED row costs the REST of the box.
   *
   * A job pinned away from the app-wide model makes the shell load a second
   * tag, and on a box that keeps one model resident — which is how this app's
   * churn looked on the bench, three loads in 41 s — the jobs still on the
   * shared model reload after it. The row already carries the measured load
   * duration; this names who else pays it.
   *
   * When the fit report is open it also says whether the two tags can even be
   * resident together (their own sizes against the machine's budget), because
   * "evicts" and "coexists" are different costs and only the report knows
   * which one this box pays. That is arithmetic on the report, never a claim
   * about what is loaded right now — the routing read does not ask `/api/ps`.
   */
  routingPinCost(row: OllamaTaskRouting): string {
    const pinned = row.pinned;
    if (!pinned) return '';
    const shared = this.ollamaModel()?.model ?? null;
    if (!shared || pinned === shared) return '';
    const others = this.routingRows().filter((other) => other.model !== pinned);
    if (!others.length) return '';
    const named = others.slice(0, 2).map((other) => this.shortJobLabel(other.label)).join(', ');
    const more = others.length > 2 ? ` +${others.length - 2}` : '';
    const both = this.pinEvicts(pinned, shared);
    if (both === null) {
      return ` · pinned away from ${shared}: ${named}${more} reload after it`;
    }
    const budget = this.modelFit()?.budgetMb ?? 0;
    return (
      ` · ${pinned} and ${shared} do not fit together here ` +
      `(${this.fitGb(both)} of ${this.fitGb(budget)}), so the pin evicts ${shared}: ` +
      `${named}${more} reload after it`
    );
  }

  /**
   * The two tags' combined footprint, when they cannot both be resident.
   *
   * Null means either that the fit report has not been read (so nothing is
   * known — the row keeps its plain wording) or that the two DO fit, where the
   * pin still costs a load but evicts nobody. A tag the report does not list is
   * not priced at all rather than treated as free.
   */
  private pinEvicts(pinned: string, shared: string): number | null {
    const fit = this.modelFit();
    if (!fit?.budgetMb) return null;
    const size = (name: string): number | null =>
      fit.models.find((model) => model.name === name && model.installed)?.sizeMb ?? null;
    const a = size(pinned);
    const b = size(shared);
    if (!a || !b) return null;
    const both = a + b;
    return both > fit.budgetMb ? both : null;
  }

  private loadTook(ms: number): string {
    return ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 1000).toFixed(1)} s`;
  }

  private loadAgo(atMs: number | null | undefined): string {
    if (!atMs) return '';
    const days = Math.floor((Date.now() - atMs) / 86_400_000);
    if (days >= 2) return ` (${days} days ago)`;
    if (days === 1) return ' (yesterday)';
    const hours = Math.floor((Date.now() - atMs) / 3_600_000);
    return hours >= 1 ? ` (${hours} h ago)` : ' (just now)';
  }

  /** "6.0 GB" — the unit the fit report words its own numbers in. */
  fitGb(mb: number): string {
    return `${(mb / 1024).toFixed(1)} GB`;
  }

  /** "RTX 5050 · 8.0 GB VRAM · 7.0 GB usable (cuda) · 6 models". */
  fitHardwareSummary(fit: OllamaModelFit): string {
    const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
    const gpu = fit.hardware.gpus.length
      ? `${fit.hardware.gpus[0].name} · ${gb(fit.hardware.gpus[0].vramMb)} VRAM`
      : `no GPU · ${fit.hardware.ramMb ? gb(fit.hardware.ramMb) : 'unknown'} RAM`;
    // Registry candidates ride the same list; the hardware line counts what
    // is actually on the machine.
    const count = fit.models.filter((m) => m.installed).length;
    return `${gpu} · ${gb(fit.budgetMb)} usable (${fit.hardware.backend}) · ${count} model${count === 1 ? '' : 's'}`;
  }

  private async tunerSetup(): Promise<void> {
    this.tunerTools.set(await this.bridge.tunerSetup());
  }

  /** Re-read the decoder inventory (About has a Recheck press beside it). */
  async refreshAdsbStatus(): Promise<void> {
    this.adsbStatus.set(await this.bridge.adsbStatus());
  }

  /**
   * Reset the SDR's USB port (sysfs `authorized` 0 → 1) and re-read both the
   * port and the decoder inventory, so the row says whether the stick came
   * back. A shell that cannot answer is said, not guessed at.
   */
  async resetDongle(): Promise<void> {
    if (this.adsbResetBusy()) return;
    this.adsbResetBusy.set(true);
    try {
      const answer = (await this.bridge.dongleReset?.()) ?? null;
      if (!answer) {
        this.adsbReset.set({
          ok: false,
          port: null,
          product: null,
          wasPresent: false,
          present: false,
          note: 'This build cannot reset the SDR’s USB port.',
        });
        return;
      }
      this.adsbReset.set(answer);
      await this.refreshAdsbStatus();
    } finally {
      this.adsbResetBusy.set(false);
    }
  }

  /** Copy a row's winget one-liner (best-effort; the code text stands alone). */
  copyTunerInstall(cmd: string): void {
    try {
      void navigator.clipboard.writeText(cmd);
      this.tunerCopied.set(cmd);
      setTimeout(() => {
        if (this.tunerCopied() === cmd) {
          this.tunerCopied.set(null);
        }
      }, 1500);
    } catch {
      /* private mode / no clipboard permission: the text is still visible */
    }
  }

  /** About-page one-click whisper installer: kick, then poll to settled. */
  async installSttWhisper(): Promise<void> {
    if (this.sttBusy()) {
      return;
    }
    this.sttBusy.set(true);
    try {
      await this.bridge.installSttWhisper();
      // running → done/failed; the shell-side thread does the real work
      // (venv + pip), and each poll refreshes the pill/button state.
      for (let i = 0; i < 300; i++) {
        await new Promise((resolve) => setTimeout(resolve, this.sttPollIntervalMs));
        await this.sttStatus();
        const state = this.stt();
        if (!state || state.installPhase !== 'running') {
          return;
        }
      }
    } finally {
      this.sttBusy.set(false);
    }
  }

  private async refreshAutostart(): Promise<void> {
    this.autostartEnabled.set(await this.bridge.autostartEnabled());
  }

  async toggleAutostart(): Promise<void> {
    if (this.autostartBusy()) {
      return;
    }
    this.autostartBusy.set(true);
    try {
      const next = !this.autostartEnabled();
      await this.bridge.setAutostart(next);
      this.autostartEnabled.set(next);
    } catch (err) {
      this.recordingDirNotice.set(`Could not update launch-on-startup: ${err}`);
    } finally {
      this.autostartBusy.set(false);
    }
  }

  private async refreshRecordingDir(): Promise<void> {
    this.recordingDir.set(await this.bridge.getRecordingDir());
    // Local index: probe SQLite so the status reflects a real open, then
    // count indexed recordings when it works.
    this.sqliteAvailable.set(await this.recordingIndex.probe());
    if (this.sqliteAvailable()) {
      const rows = await this.recordingIndex.listRecent(1000);
      this.recordingCount.set(rows.length);
    }
  }

  async chooseRecordingDir(): Promise<void> {
    if (this.recordingDirBusy()) {
      return;
    }
    this.recordingDirBusy.set(true);
    this.recordingDirNotice.set(null);
    try {
      const dir = await this.bridge.pickDirectory('Choose recordings folder');
      if (!dir) {
        return;
      }
      const updated = await this.bridge.setRecordingDir(dir);
      if (updated) {
        this.recordingDir.set(updated);
        this.recordingDirNotice.set(`Recordings will be saved to ${updated.path}`);
      }
    } finally {
      this.recordingDirBusy.set(false);
    }
  }

  async togglePostprocess(): Promise<void> {
    this.postprocess.setEnabled(!this.postprocess.enabled());
  }

  async resetRecordingDir(): Promise<void> {
    if (this.recordingDirBusy()) {
      return;
    }
    this.recordingDirBusy.set(true);
    this.recordingDirNotice.set(null);
    try {
      const updated = await this.bridge.resetRecordingDir();
      if (updated) {
        this.recordingDir.set(updated);
        this.recordingDirNotice.set(`Recordings reset to the default folder ${updated.path}`);
      }
    } finally {
      this.recordingDirBusy.set(false);
    }
  }

  // ---- Server URL (desktop shell only) ---------------------------------

  editingServerUrl = signal(false);
  serverUrlNotice = signal<string | null>(null);

  /** Effective server URL for the public API (desktop shell). */
  serverUrl = signal(this.readServerUrl());

  /** '' shows as the placeholder fallback text in the template. */
  serverUrlDisplay(): string {
    return this.serverUrl() || '';
  }

  private readServerUrl(): string {
    return configuredServerUrl((key) => {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    });
  }

  startEditServerUrl(): void {
    this.serverUrlNotice.set(null);
    this.editingServerUrl.set(true);
  }

  setServerUrl(rawUrl: string): void {
    const normalized = normalizeServerUrl(rawUrl);
    if (rawUrl.trim() && !normalized) {
      this.serverUrlNotice.set(
        `"${rawUrl.trim()}" is not a valid http(s) URL — expected something like http://media-box`,
      );
      return;
    }
    if (normalized) {
      localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
    } else {
      localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    }
    this.editingServerUrl.set(false);
    this.serverUrlNotice.set(null);
    this.serverUrl.set(this.readServerUrl());
  }

  // --- The grocery history, in About because a headless box's operator lives
  // here. Both facts come from the shell, so this page and the grocery page
  // cannot describe the same background pass differently; the sentences are
  // shared (`grocery-watch.util.ts`).
  readonly groceryWatch = signal<GroceryDealStatus | null>(null);
  readonly groceryExporting = signal(false);
  readonly groceryExportNote = signal<string | null>(null);

  async loadGroceryWatch(): Promise<void> {
    this.groceryWatch.set(await this.bridge.groceryDealStatus());
  }

  /** The row's sentence, from the same helper the grocery page uses. */
  groceryLine(watch: GroceryDealStatus): string {
    return dealWatchLine(watch);
  }

  groceryPill(watch: GroceryDealStatus): string {
    return dealWatchPill(watch);
  }

  /** The export is the one press here: it writes a file the import reads back. */
  async exportGrocery(): Promise<void> {
    this.groceryExportNote.set(null);
    this.groceryExporting.set(true);
    const report = await this.bridge.groceryPurchaseExport();
    this.groceryExporting.set(false);
    this.groceryExportNote.set(
      report
        ? `Exported ${report.rows} row(s) to ${report.path}.`
        : 'Nothing was written — this shell has no export, or the history holds nothing yet.',
    );
  }

  ngOnInit() {
    void this.loadDesktopFeatures();
    void this.probeSdGrab();
    void this.loadGroceryWatch();
    // A cheap status read, and reachable over the LAN bridge: the YouTube key
    // is a machine setting a kiosk may need to set from its own page.
    void this.refreshYoutubeKey();
    // Same reason as the YouTube key, and the same two surfaces: a box with no
    // shell writes it from its own page, and About is where the pair is found.
    // The Steam key is the same shape of machine setting, and the same two
    // surfaces: /twitch (where the games are) and this row.
  }
}
