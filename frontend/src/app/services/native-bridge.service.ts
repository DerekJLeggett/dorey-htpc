import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import { resolveForNative } from './native-http.util';
import { isBrowserKiosk, isDesktopShell, isLanClient } from './platform-info';
import type { RemoteAction } from './remote-key.service';
import type { ScheduleStatus } from '../models/system-status.model';
import type { SigintReport } from '../models/sigint.model';
import type {
  Az511Alert,
  Az511Camera,
  Az511MessageSign,
  Az511Status,
  Az511WeatherStation,
  Az511RoadRoute,
  Az511TrafficEvent,
} from '../models/az511.model';
import type { MapillaryStatus, StreetImage } from '../models/mapillary.model';
import type { AdsbReport, AdsbStatus, DongleReset } from '../models/adsb.model';
import { normalizeYoutubeHistory } from '../models/youtube.model';

/** Outcome of a press on the /remote page (`remote_key`). */
export interface RemoteKeyResult {
  ok: boolean;
  /** Why nothing was pressed; null when it was. */
  error: string | null;
}

/**
 * One remote speech-to-text backend (About's "Speech-to-text host" row).
 * `ready` is a live health probe, not "a URL is saved": the podcasts and
 * recordings pipelines treat a configured-but-unreachable host as unusable
 * and fall back to this machine.
 */
export interface SttRemoteStatus {
  url: string;
  ready: boolean;
  /** Model the server reports it loaded (its choice, not ours). */
  model: string | null;
  device: string | null;
  error: string | null;
}

/** The host in force, plus where the value came from (About's Reset). */
export interface SttEndpoint {
  /** In force now; null means "this machine only". */
  url: string | null;
  /** The About choice; null when the value comes from the env. */
  preferred: string | null;
  envUrl: string | null;
}

/** Speech-to-text state for the desktop About page (shell `stt_status`). */
export interface SttStatus {
  /** A working interpreter resolves (venv or system Python). */
  pythonOk: boolean;
  /** The interpreter imports faster_whisper (local transcription). */
  whisperOk: boolean;
  /** Exact interpreter the daemon uses; null when none runs. */
  interpreter: string | null;
  /** The venv the daemon prefers (and the installer targets). */
  venv: string;
  /** About-page install action phase: idle | running | done | failed. */
  installPhase: 'idle' | 'running' | 'done' | 'failed';
  installError: string | null;
  /** Configured remote host and its probe result; null when none is set. */
  remote: SttRemoteStatus | null;
}

export type OllamaTaskKind = 'summary' | 'classify' | 'keypoints' | 'translate' | 'ask';

/** Post-recording analyses run over a whisper transcript. */
export type RecordingAnalysisKind = 'summary' | 'analysis' | 'keypoints' | 'ads';

/** What the library knows about a failed capture (the shell adds the log). */
export interface OllamaDiagnoseInput {
  kind?: string | null;
  title?: string | null;
  channel?: string | null;
  filePath?: string | null;
  sizeBytes?: number | null;
  durationSeconds?: number | null;
  error?: string | null;
}

/** A failed capture explained from its metadata + stderr log. */
export interface FailureDiagnosis {
  diagnosis: string;
  /** Tail of the capture log actually shown to the model (null: none). */
  logExcerpt: string | null;
  logSource: string | null;
}

/** A timestamped item in AI metadata (ad break, music segment). */
export interface RecordingAiMoment {
  at: string | null;
  note: string;
}

/**
 * Catalogue metadata extracted from a recording's transcript and persisted
 * beside the capture (`<capture>.ai.json`). No rating/review fields exist —
 * audience opinion is not in the audio.
 */
export interface RecordingAiMeta {
  title: string | null;
  summary: string | null;
  /** Long-form summary the automatic pipeline writes for the summary block.
   *  Absent on documents written before the pipeline existed. */
  transcriptSummary?: string | null;
  /** Structured analysis (overview, topics, ad/music breaks, moments), same
   *  persistence rules as `transcriptSummary`. */
  analysis?: string | null;
  topics: string[];
  tags: string[];
  people: string[];
  places: string[];
  organizations: string[];
  language: string | null;
  ads: RecordingAiMoment[];
  music: RecordingAiMoment[];
  model: string | null;
  generatedAtMs: number | null;
}

export interface RecordingAiMetaResult {
  meta: RecordingAiMeta;
  sidecarPath: string;
  /** True: the persisted sidecar was reused, no model call. */
  cached: boolean;
}

/** One semantic transcript hit (best-matching chunk of one recording). */
export interface RecordingSemanticHit {
  filePath: string;
  fileName: string;
  score: number;
  ts: string;
  text: string;
}

/** One "more like this" hit: a sibling capture ranked by AI-metadata
 *  embedding similarity (desktop only). */
export interface SimilarRecording {
  filePath: string;
  fileName: string;
  title: string;
  /** Cosine similarity to the target's metadata (0..1). */
  score: number;
  facets: string[];
}

/** A plan the local Ollama model built for one spoken command. */
export interface VoiceToolCall {
  tool:
    | 'play_radio'
    | 'search_radio'
    | 'play_recording'
    | 'check_trip'
    | 'compare_trips'
    | 'car_search'
    | 'kroger_price'
    | 'navigate'
    | 'answer';
  args: Record<string, unknown>;
}

export interface VoicePlan {
  matched: boolean;
  toolCalls: VoiceToolCall[];
  reason: string | null;
  /** A clarifying question to SAY, with the turn held open for the answer. */
  ask: string | null;
}

/** A vision-chosen thumbnail, persisted beside the capture. */
export interface RecordingThumbnail {
  thumbPath: string;
  caption: string;
  frameIndex: number;
  cached: boolean;
}

/** One local MCP server (stdio child process) the app can host. */
export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  /** Executable, spawned literally (no shell). */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Raw MCP tool names; empty = none; "*" = all. */
  allowedTools: string[];
}

/** A tool discovered from one MCP server. */
export interface McpToolInfo {
  /** Model-facing name (server-prefixed). */
  alias: string;
  name: string;
  description: string | null;
  readOnly: boolean | null;
}

export interface McpDiscovery {
  serverName: string | null;
  protocolVersion: string | null;
  tools: McpToolInfo[];
}

/** One executed tool call inside an MCP chat. */
export interface McpChatStep {
  tool: string;
  args: string;
  ok: boolean;
  result: string;
}

export interface McpChatResult {
  answer: string;
  steps: McpChatStep[];
  servers: string[];
  /** Servers that failed to start/discover (chat continued without them). */
  serverErrors: string[];
  stopReason: 'answered' | 'step-limit';
}

export interface OllamaStatus {
  reachable: boolean;
  url: string;
  /** Configured model (THEDOREY_OLLAMA_MODEL, default qwen3.5). */
  model: string;
  modelInstalled: boolean;
  models: string[];
  error: string | null;
}

/**
 * Where Ollama requests go. `url` is what the shell uses right now; `preferred`
 * is the About choice (null when the env var / default is in force).
 */
export interface OllamaEndpoint {
  url: string;
  preferred: string | null;
  envUrl: string | null;
  defaultUrl: string;
}

/**
 * One failed Ollama model load, from Ollama's own server log. `flashAttention`
 * marks the Blackwell CUDA kernel crash that OLLAMA_FLASH_ATTENTION=0 works
 * around — the About drawer shows that remedy only there.
 */
export interface OllamaCrash {
  at: string;
  model: string;
  reason: string;
  flashAttention: boolean;
}

/**
 * One GPU found by the shell's hardware probe (`nvidia-smi`, amdgpu sysfs,
 * macOS `system_profiler` / `hw.memsize`). `unified` marks shared memory
 * (Apple Silicon), where VRAM comes out of system RAM.
 */
export interface OllamaGpu {
  name: string;
  vramMb: number;
  unified: boolean;
  source: string;
}

export interface OllamaHardware {
  gpus: OllamaGpu[];
  ramMb: number | null;
  /** cuda | rocm | metal | cpu */
  backend: string;
}

/**
 * One model a placement decision can consider — installed, or a registry
 * candidate flagged `installed: false` (needs a download).
 */
export interface OllamaFitModel {
  name: string;
  sizeMb: number;
  paramsB: number | null;
  quant: string;
  context: number;
  capabilities: string[];
  installed: boolean;
  loaded: boolean;
  loadedVramMb: number | null;
  kvBytesPerToken: number | null;
  /**
   * Why this tag is over the machine's CPU cap, with the model to use
   * instead — set only for an installed model that fits in RAM and is still
   * too big to decode in time. Null for every other model.
   */
  capNote?: string | null;
  /**
   * Ollama's own measurement of the last load of this tag (`load_duration`),
   * and when. Absent/null when this machine has never loaded it: switching
   * to an unmeasured tag costs a load of unknown length, which the row says
   * by saying nothing rather than by inventing a number.
   */
  lastLoadMs?: number | null;
  lastLoadAtMs?: number | null;
}

/** Best model for one AI task on this machine. */
export interface OllamaTaskPick {
  task: string;
  label: string;
  /** null when no model (installed or catalogue) declares the capability. */
  model: string | null;
  /** false = the pick needs a registry download before it can be used. */
  installed: boolean;
  fits: boolean;
  estimateMb: number;
  reason: string;
}

/** What one AI task will actually use, and why. */
/**
 * What the CPU is actually doing. `state` is the verdict: `clamped` means the
 * firmware or the driver is holding the package at its lowest ratio (an
 * OptiPlex sat at 800 MHz this way), `degraded` means BD PROCHOT can still
 * pull it down, `unknown` means this box exposes no clocks to read.
 */
export interface HardwareCpuStatus {
  model: string;
  threads: number;
  /** Ceiling the firmware advertises (`cpuinfo_max_freq`), in MHz. */
  maxMhz: number | null;
  /** Ceiling the driver will actually use (`scaling_max_freq`), in MHz. */
  scalingMaxMhz: number | null;
  curMhz: number | null;
  governor: string | null;
  noTurbo: boolean | null;
  /** `IA32_MISC_ENABLE` bit 38, when the MSR device is readable. */
  turboDisable: boolean | null;
  /** `MSR_POWER_CTL` bit 0, when the MSR device is readable. */
  bdProchot: boolean | null;
  state: 'ok' | 'degraded' | 'clamped' | 'unknown';
  /** What to do about a clamp. */
  hint: string | null;
}

/** The encode path a live TV session would take right now. */
export interface HardwareVideoStatus {
  /** The iGPU (`vaapi`), a Raspberry Pi-class VPU (`v4l2m2m`), or software. */
  encode: 'vaapi' | 'v4l2m2m' | 'libx264';
  /** The node behind a hardware encode: renderD128, or the codec `videoN`. */
  device: string | null;
  /** Whether this process may open that node (`render` / `video` group). */
  nodeAccess: boolean | null;
  note: string;
}

export interface HardwareStatus {
  cpu: HardwareCpuStatus;
  video: HardwareVideoStatus;
  /** Audio/display routing; absent on a shell older than this card. */
  output?: HardwareOutputStatus | null;
  /** The tuner's IR receiver, when the box has one. */
  ir?: HardwareIrStatus | null;
  /**
   * Every rc receiver, best first (a usable remote before a refused one).
   * Absent on a shell older than this field, where `ir` is all there is.
   */
  receivers?: HardwareIrStatus[] | null;
  /**
   * Whether the keymap remap is reapplied at boot
   * (`thedorey-ir-keymap.service` installed AND enabled). A remap is driver
   * state, so without this row `keymapRead` is a fact about this boot only.
   * Absent on a shell older than this field.
   */
  keymapBoot?: boolean | null;
}

/**
 * The IR receiver a TV tuner brings. Its remote is an evdev keyboard, so "the
 * remote does nothing" is either the wrong rc protocol enabled or a keymap
 * that cannot produce the keys the app acts on (an rc `KEY_OK` has no keysym).
 */
export interface HardwareIrStatus {
  /** `rc0`. */
  device: string;
  /** The receiver's input name, e.g. "Hauppauge WinTV-dualHD 01595 ATSC/QAM". */
  name: string | null;
  /** As sysfs prints it, e.g. `rc-5 [nec] rc-6` (brackets = enabled). */
  protocols: string;
  /** The enabled decoders, unwrapped. */
  enabled: string[];
  /** Keys the app acts on that this keymap does not produce. */
  missing: string[];
  /** False when the keymap could not be read, so `missing` means nothing. */
  keymapRead: boolean;
  /**
   * Whether `ir-keytable` exists at all. `keymapRead: false` with this true is
   * a permission failure (the shell's user is not in `input`) — a different
   * fix from installing the tool. Absent on a shell older than this field.
   */
  keymapTool?: boolean;
}

/** Where the sound and the picture are going right now. */
export interface HardwareOutputStatus {
  /** The default sink's full name, e.g. `…hdmi-stereo`. */
  sink: string | null;
  /**
   * The audio server's own name (`PulseAudio (on PipeWire 1.0.5)`). `null` =
   * no server answered, which no mute or profile can explain; absent on a
   * shell older than this field.
   */
  server?: string | null;
  /** The card's active profile, e.g. `output:hdmi-stereo`. */
  profile: string | null;
  sound: 'hdmi' | 'analog' | 'usb' | 'bluetooth' | 'other' | 'unknown';
  /** The default sink is muted — the state that reads as "no sound". */
  sinkMuted?: boolean;
  /** The default microphone is muted, so nothing is captured. */
  sourceMuted?: boolean;
  /** Connected displays as `HDMI-A-2 1920x1080`. */
  displays: string[];
  note: string | null;
}

/** Size of the shell's persistent artwork cache (station logos, posters). */
export interface ArtworkCacheStats {
  entries: number;
  bytes: number;
  /** The bound eviction enforces (`THEDOREY_ARTWORK_MAX_MB`). */
  limitBytes: number;
  ttlDays: number;
}

/**
 * One partial capture the recovery pass repaired without being asked: the row
 * said `completed`, so no failure path ever saw it.
 */
export interface RecoveryRepairEntry {
  /** When the repair ran (the pass's own clock). */
  atMs: number;
  /** Show title, or the capture's file name when the row had none. */
  title: string;
  file: string;
  /** The app's own sentence: "capture ended early — 76 min of video for …". */
  note: string;
  /**
   * What that means, from the shell's signature table rather than a
   * post-mortem: a partial the pass repaired has no diagnosis of its own, so
   * this is the "why was it short?" answer without a model ever running.
   * Absent on an entry written before the field existed.
   */
  cause?: string | null;
  /** The build that made the repair (`0.2.682`) and the unit it ran under. A
   *  deploy restarts this process, so without these a reader cannot tell whether
   *  the pass behind a night's repair is the one running now. Absent on an entry
   *  written before the fields existed. */
  version?: string | null;
  unit?: string | null;
}

/**
 * One deploy's record of what it did to a recording, written by
 * `scripts/deploy-headless.sh` once the new build is proven live
 * (`<app-data>/deploy-cuts.json`).
 *
 * Replacing the binary stops the unit, so an airing in flight is cut — and the
 * app resumes it at startup and joins the parts, which is why the library shows
 * one continuous capture and nothing else on the box mentions the interruption.
 */
export interface DeployCut {
  /** Epoch ms of the deploy (the install's restart). */
  atMs: number;
  /** The box it ran on, as the deploy script knew it. */
  host: string;
  /** The deb version it installed (`0.2.388`). */
  version: string;
  /** The unit it restarted (`thedorey-headless`, `thedorey-kiosk + …`). */
  unit: string;
  /**
   * `cut` = it interrupted a recording, `waited` = it waited for one to finish,
   * `none` = nothing was in flight, `unknown` = it could not ask the app.
   */
  outcome: string;
  waitedSecs: number;
  /** One line per recording, as the app's scheduled-recordings read named it. */
  recordings: string[];
}

/**
 * One line of the box's deploy-version ledger (\`<app-data>/deploy-versions.txt\`),
 * written by \`scripts/deploy-headless.sh\` once a deploy is proven live. It is
 * the RECORD of this box, not of the repo — and the list a repeat deploy is
 * refused from.
 */
export interface DeployVersion {
  /** The deb version that ran here (\`0.2.503\`). */
  version: string;
  /** The short commit it was built from; \`-\` for the seed line. */
  commit: string;
  /** Epoch ms of the deploy that installed it. */
  atMs: number;
}

/**
 * A library capture whose OWN sidecar says a deploy cut it
 * (`<stem>.deploy.json`). `parts > 1` means the airing's parts were joined
 * into this one file, which is how "the deploy cut a recording" and the
 * library's one continuous capture are reconciled.
 */
export interface CutCapture {
  version: string;
  atMs: number;
  filePath: string;
  title: string;
  parts: number;
  startedAt: string;
}

export interface OllamaTaskRouting {
  task: string;
  label: string;
  model: string;
  /**
   * `task` = this job's own pin, `choice` = your app-wide pick, `fit` = best
   * model for that job, `default`.
   */
  source: 'task' | 'choice' | 'fit' | 'default';
  /** Model pinned to this task, if any (differs from `model` when it cannot serve). */
  pinned: string | null;
  /**
   * Ollama's own measurement of the last load this machine paid for `model`.
   * null = it has never loaded that tag, so the row says nothing rather than
   * inventing a duration.
   */
  lastLoadMs?: number | null;
  lastLoadAtMs?: number | null;
}

/** App-wide model in force, the About-screen choice behind it, and the
 *  per-task routing that decides each job's model. */
export interface OllamaModelChoice {
  model: string;
  /** null = no explicit choice (env var / built-in default applies). */
  preferred: string | null;
  routing: OllamaTaskRouting[];
}

/** Mirrors Rust `commands::ModelUnify`: one model for every job it can serve. */
export interface OllamaModelUnify {
  choice: OllamaModelChoice;
  /** Jobs this model cannot do; each keeps a model of its own. */
  separators: string[];
}

export interface OllamaLanPeer {
  addr: string;
  /** How many established connections that one device holds. */
  count: number;
}

/** Mirrors Rust `ollama_lan::LanExposure`: who else is using this Ollama. */
export interface OllamaLanExposure {
  url: string;
  /** The endpoint is THIS machine; a remote host manages its own exposure. */
  local: boolean;
  port: number;
  listeningOnAll: boolean;
  peers: OllamaLanPeer[];
  /** The person said this box is deliberately an AI host. */
  shared: boolean;
}

/** Automatic post-mortem a failed capture carries in its sidecar. */
export interface OllamaAutoDiagnosis {
  diagnosis: string;
  logExcerpt: string | null;
  logSource: string | null;
  model: string | null;
  generatedMs: number;
  /** `capture` | `transcription` | ... */
  kind: string;
  error: string | null;
}

/**
 * What the app can say about a failed capture: the stored post-mortem (null
 * until one runs) and the signature table's OWN sentence for the row's error,
 * which needs no model — so a capture the app itself ended reads as "stopped
 * from outside" at once instead of as an unexplained SIGKILL.
 */
export interface RecordingExplanation {
  diagnosis: OllamaAutoDiagnosis | null;
  cause: string | null;
  stoppedOutside: boolean;
}

const EMPTY_EXPLANATION: RecordingExplanation = {
  diagnosis: null,
  cause: null,
  stoppedOutside: false,
};

/** One timed caption cue from a recording's whisper `.vtt` sidecar. */
export interface TranscriptCue {
  startMs: number;
  endMs: number;
  text: string;
}

/**
 * Shell `ollama_model_fit` report: the best model per task on this machine,
 * installed or (flagged `installed: false`) still to be downloaded. The About
 * page explains the picks, offers the download, and can make one the
 * app-wide model.
 */
export interface OllamaModelFit {
  hardware: OllamaHardware;
  budgetMb: number;
  totalMb: number;
  configured: string;
  models: OllamaFitModel[];
  picks: OllamaTaskPick[];
  notes: string[];
}

/** One installed synthesiser voice, as the OS names it. */
export interface TtsVoice {
  /** What the picker shows. */
  name: string;
  /**
   * What is stored and handed back to the engine. Usually the name, but espeak
   * lists display labels its own `-v` rejects, so there it is the language
   * code (`en-us`) — always send `id`, never `name`.
   */
  id: string;
  locale: string | null;
}

/** One tuner tool PATH probe for the About page's setup block. */
export interface TunerToolStatus {
  tool: string;
  found: boolean;
}

/**
 * Bridge between the Angular app and the Tauri native shell.
 *
 * The web app stays fully functional in a plain browser (this service
 * degrades to browser APIs / no-ops). When running inside the Tauri 2 shell
 * (`window.__TAURI_INTERNALS__` present) the async methods route to the
 * native plugins: real filesystem storage, native dialogs, CORS-free http.
 *
 * TV tuners are NOT part of this bridge by design — they stay on the
 * thedoreyclient media host on the LAN (see HYBRID-APP.md).
 */

export interface NativeStorageRoot {
  path: string;
  label: string;
}

/** One row of the street's own board, as the shell's room keeps it. */
export interface DriveLeaderboardRow {
  rank: number;
  name: string;
  bestScore: number;
  laps: number;
}

/** Where this browser's callsign stands on that board. */
export interface DriveLeaderboardYou {
  rank: number | null;
  bestScore: number;
  laps: number;
  points: number;
}

export interface DriveLeaderboard {
  players: DriveLeaderboardRow[];
  you: DriveLeaderboardYou | null;
  roundMs: number;
}

/** One other car (or plane) the battle coach should know about. */
export interface DriveCoachRival {
  name?: string;
  mode?: string;
  altitudeM?: number;
  health?: number;
  score?: number;
  distanceM?: number;
  behind?: boolean;
}

/**
 * What `/drive` can see, as the battle coach is told it.
 *
 * Every field is optional: a solo drive has no room, a street may have no
 * traffic reading, and a page with no shell has no model at all. A missing
 * field is left out of the brief rather than sent as a zero.
 */
export interface DriveCoachState {
  street?: string;
  speedMph?: number;
  heading?: string;
  whereText?: string;
  mode?: string;
  altitudeM?: number;
  traffic?: string;
  trafficVehicles?: number;
  weather?: string;
  grip?: string;
  police?: string;
  speedLimitMph?: number;
  timeAttack?: string;
  score?: number;
  health?: number;
  lap?: number;
  players?: DriveCoachRival[];
  shotsInFlight?: number;
  splats?: number;
  roadKind?: string;
  straight?: boolean;
}

@Injectable({ providedIn: 'root' })
export class NativeBridgeService {
  private http = inject(HttpClient);

  /** True when running inside the Tauri webview (desktop or mobile shell). */
  get isNative(): boolean {
    return typeof window !== 'undefined' &&
      '__TAURI_INTERNALS__' in window;
  }

  /**
   * Enumerate LAN candidates for the thedoreyclient jar (native shells only;
   * null in a plain browser). See `lan_info` in src-tauri/src/lib.rs.
   */
  async lanCandidates(): Promise<{ url: string; source: string }[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return await core.invoke('lan_candidates');
    } catch {
      return null;
    }
  }

  async multiplayerEndpoint(): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke<string | null>('multiplayer_endpoint')) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The street's own board (best score per callsign), read from the shell.
   *
   * The standalone host serves this as `/leaderboard.json`; the app's room is a
   * Rust task with no page of its own, so the same table is a command. Null on a
   * page with no shell, which is what lets the lobby fall back to the host.
   */
  async driveLeaderboard(name?: string | null): Promise<DriveLeaderboard | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (
        (await core.invoke<DriveLeaderboard | null>('drive_leaderboard', {
          name: name ?? null,
        })) ?? null
      );
    } catch {
      return null;
    }
  }

  /**
   * One press on the battle coach: the state of the street and a question, and
   * this box's own model answers.
   *
   * Press-driven only — nothing here is polled — so a model turn never queues
   * in front of the player. A page with no shell throws the sentence the panel
   * shows, rather than pretending the model said nothing.
   */
  async driveAssistant(state: DriveCoachState, question?: string | null): Promise<string> {
    if (!this.isNative) {
      throw new Error(
        'The battle coach needs the desktop app — this page has no model to ask.',
      );
    }
    const core = await import('@tauri-apps/api/core');
    return core.invoke<string>('drive_assistant', {
      state,
      question: question ?? null,
    });
  }

  /**
   * Speech-to-text state for the About page (desktop shell only; null in a
   * plain browser): interpreter + faster_whisper availability, the target
   * venv, and the install action's phase (see `stt_status`).
   */
  async sttStatus(): Promise<SttStatus | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('stt_status')) as SttStatus;
    } catch {
      return null;
    }
  }

  /**
   * Speech-to-text host (About "Speech-to-text host"): where the
   * recordings/podcast pipeline sends audio, and where live radio captions
   * try each window first (the daemon falls back to this machine when a
   * round trip misses its tick). The voice assistant never uses it.
   * null = this machine only.
   */
  async sttUrlGet(): Promise<SttEndpoint | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('stt_url_get')) as SttEndpoint;
    } catch {
      return null;
    }
  }

  /** Save (or clear, with null) the speech-to-text host; returns the new state. */
  async sttUrlSet(url: string | null): Promise<SttEndpoint | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('stt_url_set', { url })) as SttEndpoint;
    } catch {
      return null;
    }
  }

  /**
   * Kick the faster-whisper venv install (About-page button, Windows
   * first). Returns immediately — poll sttStatus() for the phase
   * (running → done/failed); a failed run points at a temp log.
   */
  async installSttWhisper(): Promise<boolean | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return await core.invoke('stt_whisper_install');
    } catch {
      return null;
    }
  }

  /** Recent failed Ollama model loads (newest first); [] when no local log. */
  async ollamaCrashLog(): Promise<OllamaCrash[]> {
    if (!this.isDesktop) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('ollama_crash_log')) as OllamaCrash[];
    } catch {
      return [];
    }
  }

  /** Local Ollama reachability + model availability (desktop only). */
  async ollamaStatus(): Promise<OllamaStatus | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('ollama_status')) as OllamaStatus;
    } catch {
      return null;
    }
  }

  /** The Ollama endpoint in force, plus the About choice (desktop only). */
  async ollamaUrlGet(): Promise<OllamaEndpoint | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('ollama_url_get')) as OllamaEndpoint;
    } catch {
      return null;
    }
  }

  /**
   * Point every AI call at another Ollama server. The shell validates and
   * normalizes the value (bare host:port, trailing /, a pasted /api path) and
   * persists it, so a headless box keeps using the same server after a
   * restart. Null clears the choice (env var / default apply).
   */
  async ollamaUrlSet(url: string | null): Promise<OllamaEndpoint | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_url_set', { url })) as OllamaEndpoint;
  }

  /**
   * A second Ollama, used once when the primary does not answer at all. Null
   * clears it. Returns what the shell accepted (or threw on a bad URL).
   */
  async ollamaFallbackSet(url: string | null): Promise<string | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_fallback_set', { url })) as string | null;
  }

  async ollamaFallbackGet(): Promise<string | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_fallback_get')) as string | null;
  }

  /**
   * Speak an answer with the OS synthesiser (SAPI / say / espeak). Desktop
   * only: the Linux webview has no `speechSynthesis`, so a browser build
   * keeps its own voice. Returns as soon as speaking starts.
   */
  async speakText(text: string, voice?: string): Promise<boolean> {
    if (!this.isDesktop) return false;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('tts_speak', { text, voice: voice ?? null })) === true;
    } catch {
      return false;
    }
  }

  /** Stop a reading started with speakText. */
  async stopSpeaking(): Promise<boolean> {
    if (!this.isDesktop) return false;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('tts_stop')) === true;
    } catch {
      return false;
    }
  }

  /**
   * Tell the shell which synthesiser voice is chosen. Background work it does
   * without a webview (briefing narration) reads this copy, so the newsreader
   * and the assistant use the same voice.
   */
  async setTtsVoicePref(voice?: string | null): Promise<void> {
    if (!this.isDesktop) return;
    try {
      const core = await import('@tauri-apps/api/core');
      await core.invoke('tts_voice_pref_set', { voice: voice ?? null });
    } catch {
      // The shell keeps its previous voice; nothing here is worth surfacing.
    }
  }

  /**
   * The spoken-word rate: About's choice (`stored`, null = this machine's own)
   * and the pace actually in force. Desktop only — the assistant speaks on the
   * box, and a LAN tab hears its own device.
   */
  async ttsRate(): Promise<{ stored: number | null; wpm: number } | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('tts_rate_get')) as { stored: number | null; wpm: number };
    } catch {
      return null;
    }
  }

  /** Persist About's spoken-word rate (`null` clears the choice). */
  async setTtsRatePref(rate?: number | null): Promise<void> {
    if (!this.isDesktop) return;
    try {
      const core = await import('@tauri-apps/api/core');
      await core.invoke('tts_rate_pref_set', { rate: rate ?? null });
    } catch {
      // The shell keeps the pace it has; the row re-reads and says which.
    }
  }

  /** Installed synthesiser voices for the voice picker (desktop only). */
  async ttsVoices(): Promise<TtsVoice[]> {
    if (!this.isDesktop) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('tts_voices')) as TtsVoice[];
    } catch {
      return [];
    }
  }

  /**
   * Per-task model recommendation for this machine (desktop only; null in a
   * browser or when Ollama cannot be read). Expensive on purpose — it runs
   * `nvidia-smi` and `/api/show` per model — so call it on demand, never in
   * a poll loop.
   */
  async ollamaModelFit(): Promise<OllamaModelFit | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('ollama_model_fit')) as OllamaModelFit;
    } catch {
      return null;
    }
  }

  /** The app-wide Ollama model in force + the About-screen choice. */
  async ollamaModelGet(): Promise<OllamaModelChoice | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('ollama_model_get')) as OllamaModelChoice;
    } catch {
      return null;
    }
  }

  /**
   * Pick the app-wide model (About screen). Persisted by the shell, so every
   * AI task — chat, embeddings, vision, voice — follows it from the next call
   * on. Pass null to clear the choice.
   */
  async ollamaModelSet(model: string | null): Promise<OllamaModelChoice | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_model_set', { model })) as OllamaModelChoice;
  }

  /**
   * Pin ONE AI task to a model (About's routing rows), leaving every other
   * task on the app-wide choice. Pass null to clear that task's pin. The
   * returned routing is authoritative for what will run next.
   */
  async ollamaTaskModelSet(
    task: string,
    model: string | null,
  ): Promise<OllamaModelChoice | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_task_model_set', {
      task,
      model,
    })) as OllamaModelChoice;
  }

  /**
   * Make ONE model serve every job it can: set it app-wide and clear every
   * per-task pin (the sticky state that keeps a second model loading). The jobs
   * it cannot do keep their own and are named back in `separators`.
   */
  async ollamaModelUnify(model: string): Promise<OllamaModelUnify | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_model_unify', { model })) as OllamaModelUnify;
  }

  /**
   * Who else on the network is using this machine's Ollama. `shared` records
   * (or clears) that this box is MEANT to be an AI host, and comes back in the
   * answer so the page never has to guess state.
   */
  async ollamaLanStatus(shared?: boolean): Promise<OllamaLanExposure | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_lan_status', {
      shared: shared ?? null,
    })) as OllamaLanExposure;
  }

  /**
   * Download one model from the Ollama registry. Blocks until the pull
   * finishes (multi-GB), so the caller's busy state is truthful; rejects with
   * the shell's message when the registry refuses.
   */
  async ollamaPullModel(model: string): Promise<string> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_pull_model', { model })) as string;
  }

  /** Models the shell is downloading in the background right now. */
  async ollamaPulling(): Promise<string[]> {
    if (!this.isDesktop) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('ollama_pulling')) as string[];
    } catch {
      return [];
    }
  }

  /**
   * What the app can say about a failed capture: the automatic post-mortem
   * stored beside it (`<capture>.diagnosis.json`, null until one runs) AND the
   * shell's own sentence for the row's error, which needs no model at all.
   */
  async recordingFailureDiagnosis(
    filePath: string,
    error?: string | null,
  ): Promise<RecordingExplanation> {
    if (!this.isDesktop) return EMPTY_EXPLANATION;
    try {
      const core = await import('@tauri-apps/api/core');
      const answer = (await core.invoke('recording_failure_diagnosis', {
        filePath,
        error: error ?? null,
      })) as RecordingExplanation | null;
      // A shell from before this answer existed returned the post-mortem
      // alone; an empty one is the honest shape for that (and for null).
      return answer && typeof answer === 'object'
        ? {
            diagnosis: answer.diagnosis ?? null,
            cause: answer.cause ?? null,
            stoppedOutside: answer.stoppedOutside === true,
          }
        : EMPTY_EXPLANATION;
    } catch {
      return EMPTY_EXPLANATION;
    }
  }

  /**
   * Timed transcript cues for a recording's playback captions (whisper `.vtt`
   * beside the media). Empty when no transcript exists yet.
   */
  async recordingTranscriptCues(filePath: string): Promise<TranscriptCue[]> {
    if (!this.isDesktop) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('recording_transcript_cues', {
        filePath,
      })) as TranscriptCue[];
    } catch {
      return [];
    }
  }

  /**
   * Summarize a finished recording's transcript (desktop only; long
   * transcripts are chunked shell-side, so this can take a minute or more).
   */
  async ollamaSummarizeRecording(text: string, model?: string): Promise<string> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_summarize_recording', { text, model })) as string;
  }

  /**
   * Run an LLM task over live radio caption text (desktop only). Rejects
   * with the shell's message (no text yet, Ollama down).
   */
  async ollamaTranscriptTask(
    kind: OllamaTaskKind,
    text: string,
    arg?: string,
    model?: string,
  ): Promise<string> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_transcript_task', { kind, text, arg, model })) as string;
  }

  /**
   * Answer a question about what is on the current page (desktop or LAN shell
   * only). The page sends its own visible facts; the shell grounds the local
   * model on that context and nothing else.
   */
  async ollamaAskContext(context: string, question: string): Promise<string> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_ask_context', { context, question })) as string;
  }

  /**
   * Structured post-recording analysis over a transcript (desktop only).
   * `analysis` returns overview + topics + ads/music + timestamped moments;
   * long captures are sampled and map-reduced shell-side.
   */
  async ollamaAnalyzeRecording(
    kind: RecordingAnalysisKind,
    text: string,
    model?: string,
  ): Promise<string> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_analyze_recording', { kind, text, model })) as string;
  }

  /**
   * Explain a failed capture from its row + the capture's own stderr log
   * (desktop only). The shell reads `<capture>.err.log` beside the file (and
   * the legacy session logs as a fallback), so the UI sends no log text.
   */
  async ollamaDiagnoseRecording(
    input: OllamaDiagnoseInput,
    model?: string,
  ): Promise<FailureDiagnosis> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_diagnose_recording', { input, model })) as FailureDiagnosis;
  }

  /**
   * Catalogue metadata from a recording's transcript (desktop only). The
   * shell persists it to `<capture>.ai.json`; pass `refresh` to re-run the
   * model even when a sidecar exists. `text` may be omitted when the whisper
   * `<stem>.txt` sidecar is present.
   */
  async ollamaRecordingMetadata(
    filePath: string,
    text?: string,
    model?: string,
    refresh?: boolean,
  ): Promise<RecordingAiMetaResult> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_recording_metadata', {
      filePath,
      text,
      model,
      refresh,
    })) as RecordingAiMetaResult;
  }

  /** Persisted AI metadata for a recording, or null when none exists yet. */
  async recordingAiMetaLoad(filePath: string): Promise<RecordingAiMeta | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('recording_ai_meta_load', { filePath })) as RecordingAiMeta | null;
    } catch {
      return null;
    }
  }

  /**
   * Plan a spoken command with the LOCAL Ollama model (desktop only). The
   * returned tools are executed by the webview through existing DOM events,
   * so nothing here touches playback state.
   */
  async ollamaVoiceIntent(
    transcript: string,
    route?: string,
    model?: string,
    /** The last few exchanges, so a follow-up has something to refer to. */
    history?: Array<{ heard: string; said: string }>,
  ): Promise<VoicePlan | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_voice_intent', {
      transcript,
      route,
      model,
      history,
    })) as VoicePlan;
  }

  /**
   * Transcribe a push-to-talk clip: base64 16-bit mono PCM at `sampleRate`.
   * Uses the same faster-whisper install as recording transcripts; rejects
   * with an actionable message when it isn't installed.
   */
  async sttTranscribeAudio(pcmBase64: string, sampleRate: number): Promise<string> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('stt_transcribe_audio', {
      pcmBase64,
      sampleRate,
    })) as string;
  }

  /**
   * "More like this": rank sibling captures by the similarity of their AI
   * catalogue metadata (desktop only; rejects when embeddings are
   * unavailable).
   */
  async recordingsSimilar(
    filePath: string,
    limit?: number,
    model?: string,
  ): Promise<SimilarRecording[]> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('recordings_similar', {
      filePath,
      limit,
      model,
    })) as SimilarRecording[];
  }

  /**
   * Semantic search over the library's whisper transcripts using local
   * embeddings (desktop only). Finds paraphrases the substring search
   * misses; rejects when the embedding model is not pulled.
   */
  async ollamaTranscriptSearch(
    query: string,
    limit?: number,
    model?: string,
  ): Promise<RecordingSemanticHit[]> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_transcript_search', {
      query,
      limit,
      model,
    })) as RecordingSemanticHit[];
  }

  /**
   * Vision-chosen thumbnail + caption for a VIDEO capture (desktop only).
   * Frame sampling runs in the shell; `refresh` resamples when one exists.
   */
  async ollamaRecordingThumbnail(
    filePath: string,
    model?: string,
    refresh?: boolean,
  ): Promise<RecordingThumbnail> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_recording_thumbnail', {
      filePath,
      model,
      refresh,
    })) as RecordingThumbnail;
  }

  /**
   * MCP servers configured in About (desktop only; null elsewhere). A
   * missing config file is an empty list.
   */
  async mcpServersLoad(): Promise<McpServerConfig[] | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('mcp_servers_load')) as McpServerConfig[];
    } catch (e) {
      throw typeof e === 'string' ? e : 'Could not read MCP server config.';
    }
  }

  /** Persist the MCP server list (validated shell-side). */
  async mcpServersSave(servers: McpServerConfig[]): Promise<boolean> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('mcp_servers_save', { servers })) as boolean;
  }

  /**
   * Config for the app's OWN MCP server: this binary re-entered with
   * `--mcp-server`, so the guide and library tools need no extra install.
   * About's "Use TheDorey's own tools" button saves the returned config.
   */
  async mcpBuiltinServer(): Promise<McpServerConfig> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('mcp_builtin_server')) as McpServerConfig;
  }

  /**
   * Start one server, handshake, list its tools, and stop it. This is the
   * explicit consent step before any tool is allowed.
   */
  async mcpServerDiscover(config: McpServerConfig): Promise<McpDiscovery> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('mcp_server_discover', { config })) as McpDiscovery;
  }

  /**
   * Ask the local model with every enabled, allowlisted MCP tool attached.
   * Runs at most `maxSteps` model turns; steps come back for the UI ledger.
   */
  async ollamaMcpChat(
    question: string,
    model?: string,
    maxSteps?: number,
  ): Promise<McpChatResult> {
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('ollama_mcp_chat', {
      question,
      model,
      maxSteps,
    })) as McpChatResult;
  }

  /** A persisted AI thumbnail, or null when none was generated yet. */
  async recordingThumbnailLoad(filePath: string): Promise<RecordingThumbnail | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('recording_thumbnail_load', {
        filePath,
      })) as RecordingThumbnail | null;
    } catch {
      return null;
    }
  }

  /** Asset-protocol URL for an absolute native path (desktop only). */
  async nativePathUrl(path: string): Promise<string | null> {
    if (!this.isDesktop || !path) return null;
    try {
      const { convertFileSrc } = await import('@tauri-apps/api/core');
      return convertFileSrc(path);
    } catch {
      return null;
    }
  }

  /**
   * Tuner tool inventory (desktop About page; null elsewhere): tsp,
   * the rtl-sdr trio, and the optional nrsc5/redsea helpers, each with a
   * PATH-found flag so the setup block can show winget/zip guidance.
   */
  async tunerSetup(): Promise<TunerToolStatus[] | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('tuner_setup')) as TunerToolStatus[];
    } catch {
      return null;
    }
  }

  /**
   * Native filesystem base directory for downloads/recordings.
   * Returns null in a plain browser (use OPFS / IndexedDB instead).
   */
  async appDataDir(): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const mod = await import('@tauri-apps/api/path');
      return await mod.appDataDir();
    } catch {
      return null;
    }
  }

  /**
   * Ask the user for a native folder (e.g. media library location).
   * Returns null in a plain browser.
   */
  async pickDirectory(title: string): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const mod = await import('@tauri-apps/plugin-dialog');
      const dir = await mod.open({ directory: true, title });
      return typeof dir === 'string' ? dir : null;
    } catch {
      return null;
    }
  }

  /**
   * Write a file under the native app-data dir. Returns the path written,
   * or null in a plain browser (caller should fall back to OPFS).
   */
  async writeFile(relPath: string, data: Uint8Array): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const [pathMod, fsMod] = await Promise.all([
        import('@tauri-apps/api/path'),
        import('@tauri-apps/plugin-fs'),
      ]);
      const base = await pathMod.appDataDir();
      const full = base.endsWith('/') ? base + relPath : base + '/' + relPath;
      // ensure parent dirs
      const dir = full.substring(0, full.lastIndexOf('/'));
      if (dir && !dir.endsWith(':')) {
        try { await fsMod.mkdir(dir, { recursive: true }); } catch { /* exists */ }
      }
      await fsMod.writeFile(full, data);
      return full;
    } catch {
      return null;
    }
  }

  /**
   * Stream a download into the native app-data dir chunk by chunk (native
   * only). Returns the path written, or null in a plain browser (caller
   * should fall back to OPFS). Cleans up the partial file on failure.
   */
  async writeFileStream(
    relPath: string,
    source: ReadableStream<Uint8Array>,
    onProgress?: (bytesSoFar: number) => void,
  ): Promise<number> {
    if (!this.isNative) return 0;
    const [pathMod, fsMod] = await Promise.all([
      import('@tauri-apps/api/path'),
      import('@tauri-apps/plugin-fs'),
    ]);
    const base = await pathMod.appDataDir();
    const full = base.endsWith('/') ? base + relPath : base + '/' + relPath;
    const dir = full.substring(0, full.lastIndexOf('/'));
    if (dir && !dir.endsWith(':')) {
      try { await fsMod.mkdir(dir, { recursive: true }); } catch { /* exists */ }
    }
    let received = 0;
    const handle = await fsMod.open(full, { write: true, create: true, truncate: true });
    const reader = source.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await handle.write(value);
        received += value.byteLength;
        onProgress?.(received);
      }
    } finally {
      try { await handle.close(); } catch { /* already closed */ }
    }
    return received;
  }

  /** True when a file exists under the native app-data dir (native only). */
  async fileExists(relPath: string): Promise<boolean> {
    if (!this.isNative) return false;
    try {
      const [pathMod, fsMod] = await Promise.all([
        import('@tauri-apps/api/path'),
        import('@tauri-apps/plugin-fs'),
      ]);
      const base = await pathMod.appDataDir();
      const full = base.endsWith('/') ? base + relPath : base + '/' + relPath;
      return await fsMod.exists(full);
    } catch {
      return false;
    }
  }

  /** Delete a file under the native app-data dir (native only). */
  async removeFile(relPath: string): Promise<void> {
    if (!this.isNative) return;
    try {
      const [pathMod, fsMod] = await Promise.all([
        import('@tauri-apps/api/path'),
        import('@tauri-apps/plugin-fs'),
      ]);
      const base = await pathMod.appDataDir();
      const full = base.endsWith('/') ? base + relPath : base + '/' + relPath;
      await fsMod.remove(full);
    } catch { /* already gone */ }
  }

  /**
   * Content URL for a file under the native app-data dir, playable by webview
   * media elements (see `mediaFileUrl`). Null in a browser.
   */
  async fileUrl(relPath: string): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const pathMod = await import('@tauri-apps/api/path');
      const base = await pathMod.appDataDir();
      const full = base.endsWith('/') ? base + relPath : base + '/' + relPath;
      return this.mediaFileUrl(full);
    } catch {
      return null;
    }
  }

  /**
   * Read a file previously written via writeFile (native only).
   */
  async readFile(relPath: string): Promise<Uint8Array | null> {
    if (!this.isNative) return null;
    try {
      const [pathMod, fsMod] = await Promise.all([
        import('@tauri-apps/api/path'),
        import('@tauri-apps/plugin-fs'),
      ]);
      const base = await pathMod.appDataDir();
      const full = base.endsWith('/') ? base + relPath : base + '/' + relPath;
      return await fsMod.readFile(full);
    } catch {
      return null;
    }
  }

  /**
   * CORS-free fetch through the Tauri http plugin. Native URLs are resolved
   * through the shared native resolver (Server URL → Client Host/IP →
   * webview origin) so relative/pseudo-origin URLs work exactly like they do
   * through HttpClient. Falls back to window.fetch in a plain browser
   * (subject to normal CORS rules).
   */
  /**
   * Local file for a remote image, via the shell's persistent artwork cache
   * (station logos, podcast art, posters). Downloaded once per URL, then read
   * off disk over the asset protocol — across restarts and LAN page loads.
   * Null means "not available here" (plain browser, or the fetch failed), and
   * the caller should fall back to a live fetch.
   */
  /** What the on-disk artwork cache holds (About → Connection & Storage). */
  /**
   * CPU clocks plus the live video encode path (About → Hardware
   * acceleration). Read on open only: the shell probes the encoder with one
   * throwaway frame, so this must never be polled.
   */
  /**
   * Only the audio/display routing — no video probe, so a page may read it on
   * every visit (the home page's status chip does).
   */
  async avStatus(): Promise<HardwareOutputStatus | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('av_status')) as HardwareOutputStatus;
    } catch {
      return null;
    }
  }

  /**
   * Press one remote button on the shell's own screen (the /remote page).
   *
   * Allowed from a LAN client on purpose — that is the whole point: a phone
   * drives the machine that is showing the app. `error` carries the shell's
   * reason (an unknown action, or a headless host with no screen to press on)
   * so the page can say why a button did nothing.
   */
  /**
   * `http://<lan-ip>:8780/remote` — what a phone on this network opens to use
   * the remote page (the kiosk renders it as a QR code). Null in a plain
   * browser, or when no routable address exists.
   */
  async lanRemoteUrl(): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('lan_remote_url')) as string | null;
    } catch {
      return null;
    }
  }

  async remoteKey(action: RemoteAction): Promise<RemoteKeyResult> {
    if (!this.isNative) {
      return {
        ok: false,
        error:
          'This page needs the app, or the LAN address of the machine running it ' +
          '(http://<host>:8780/remote) — a plain browser has no screen to press on.',
      };
    }
    try {
      const core = await import('@tauri-apps/api/core');
      await core.invoke('remote_key', { action });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async hardwareStatus(): Promise<HardwareStatus | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('hardware_status')) as HardwareStatus;
    } catch {
      return null;
    }
  }

  /**
   * Time, load, CPU temperature and the library's disk — the header chip.
   *
   * Deliberately not `hardware_status`: that one runs a throwaway ffmpeg frame
   * for the video path, while this is a few sysfs/proc reads, so the bar may
   * poll it. Null when no shell answers or this build predates the command,
   * and the chip then shows the clock alone rather than an invented zero.
   */
  async systemStatus(): Promise<import('../models/system-status.model').SystemStatus | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('system_status')) as import('../models/system-status.model').SystemStatus;
    } catch {
      return null;
    }
  }

  /**
   * Is the tuner and the SDR on the USB bus? A sysfs read in the shell — no
   * `rtl_test` — so a kiosk can ask this on every load without spawning a probe
   * that can block behind a kernel DVB driver. Null means no shell answered.
   */
  async usbHealth(): Promise<import('../models/usb-health.model').UsbHealth | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('usb_health')) as import('../models/usb-health.model').UsbHealth;
    } catch {
      return null;
    }
  }

  async artworkCacheStats(): Promise<ArtworkCacheStats | null> {
    if (!this.isDesktop) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('artwork_cache_stats')) as ArtworkCacheStats;
    } catch {
      return null;
    }
  }

  /**
   * Partial captures the recovery pass repaired on its own, newest first.
   *
   * The header chip for a repair fades after ten minutes and the pass runs
   * with nobody watching, so this file is the durable record: About lists it,
   * and it survives a restart. Read-only, one small file.
   */
  /**
   * What the background gate has been doing: idle windows, the nightly jobs
   * still waiting for one, and whether the box is free this second. Null on a
   * shell that predates the command (or a tab with no shell at all), so About
   * draws no block rather than claiming everything is fine.
   */
  async scheduleStatus(): Promise<ScheduleStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const answer = (await core.invoke('schedule_status')) as ScheduleStatus | null;
      return answer && typeof answer === 'object' ? answer : null;
    } catch {
      return null;
    }
  }

  async recoveryRepairLog(): Promise<RecoveryRepairEntry[]> {
    if (!this.isNative) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      const entries = (await core.invoke('recovery_repair_log')) as RecoveryRepairEntry[] | null;
      return Array.isArray(entries) ? entries.filter((e) => !!e && typeof e === 'object') : [];
    } catch {
      // An older shell has no such command: an empty list, never a broken tab.
      return [];
    }
  }

  /**
   * What the last deploys did to a recording (About → Media health → Deploy
   * record), newest first.
   *
   * Written by `scripts/deploy-headless.sh` on the box, not by the app: dpkg
   * stops the unit, the app resumes the airing at startup, and the library then
   * shows one continuous capture — so this file is the only place the
   * interruption is named. Every deploy writes an entry (a `none` outcome means
   * it ran and cut nothing), so an EMPTY list means no deploy has run here.
   * Read-only, one small file; an older shell has no such command and answers
   * an empty list rather than breaking the drawer.
   */
  async deployCuts(): Promise<DeployCut[]> {
    if (!this.isNative) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      const entries = (await core.invoke('deploy_cuts')) as DeployCut[] | null;
      return Array.isArray(entries) ? entries.filter((e) => !!e && typeof e === 'object') : [];
    } catch {
      return [];
    }
  }

  /**
   * What the box's own receiver last measured on the air (`/sigint`), with the
   * difference since the survey before it.
   *
   * `scripts/sigint.py survey` writes one snapshot per pass and the
   * `thedorey-sigint-survey` timer runs it hourly, so this reads a RECORD
   * rather than sweeping: a live sweep owns the dongle, and a page opening must
   * never be the reason a recording or a voice turn waits. Read-only.
   *
   * `null` means this shell cannot answer (an older build, or no desktop
   * runtime) and is deliberately different from an empty report — the page says
   * it cannot read the record rather than claiming nothing is on the air.
   */
  async sigintSurveys(): Promise<SigintReport | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const report = (await core.invoke('sigint_surveys')) as SigintReport | null;
      return report && typeof report === 'object' ? report : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether an AZ 511 (Arizona DOT) developer key is in force (`/world`).
   *
   * Never the key: it is the API's `key` query parameter, so it stays shell-side
   * and this only says whether one is saved and which half answered. `null`
   * means this shell cannot answer, which the page words as "update the shell"
   * rather than "no key".
   */
  async az511Status(): Promise<Az511Status | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('az511_status')) as Az511Status;
    } catch {
      return null;
    }
  }

  /** Save (or clear, with an empty value) the AZ 511 key. Answers configured. */
  async az511KeySet(key: string): Promise<boolean> {
    if (!this.isNative) return false;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_key_set', { key })) as boolean;
  }

  /**
   * Whether an ArcGIS API key is stored, for the optional Esri scene. Never the
   * key: About draws this, and `null` means the shell cannot answer (an older
   * build) rather than "no key".
   */
  async arcgisKeyGet(): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('arcgis_key_get')) === true;
    } catch {
      return null;
    }
  }

  /**
   * The ArcGIS key itself, for the map page only.
   *
   * Esri's 3D SDK runs in the browser, so a scene cannot be built without the
   * value here — unlike every other key in this app, which the shell spends
   * itself. Nothing but the world page asks for it.
   */
  async arcgisKeyForScene(): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const key = (await core.invoke('arcgis_key_for_scene')) as string | null;
      return typeof key === 'string' && key.trim() ? key.trim() : null;
    } catch {
      return null;
    }
  }

  /** Save (or clear, with an empty value) the ArcGIS API key. Answers stored. */
  async arcgisKeySet(key: string): Promise<boolean> {
    if (!this.isNative) return false;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('arcgis_key_set', { key })) === true;
  }

  /**
   * Every Arizona DOT traffic camera, with a still per enabled view. Throws the
   * shell's own sentence (a refused key, a throttled box) so the page can show
   * it; `null` only when there is no shell at all.
   */
  async az511Cameras(): Promise<Az511Camera[] | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_cameras')) as Az511Camera[];
  }

  /** Every AZ 511 road-weather station (RWIS): temperatures, wind, grip. */
  async az511Weather(): Promise<Az511WeatherStation[] | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_weather')) as Az511WeatherStation[];
  }

  /**
   * Every live AZ 511 traffic event (crashes, closures, roadwork) — the drive
   * page's own answer to "how busy is the road right now".
   *
   * Throws the shell's own sentence (a refused key, a throttled box) so the page
   * can say WHY its level is estimated; `null` only when there is no shell.
   */
  async az511Events(): Promise<Az511TrafficEvent[] | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_events')) as Az511TrafficEvent[];
  }

  /**
   * Every AZ 511 dynamic message sign, with the text each board is showing.
   *
   * Throws the shell's own sentence (a refused key, a throttled box) — the drive
   * page treats that as "no board to show", never as a broken drive; `null`
   * only when there is no shell at all.
   */
  async az511Signs(): Promise<Az511MessageSign[] | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_signs')) as Az511MessageSign[];
  }

  /**
   * Every AZ 511 alert — the agency's regional notices.
   *
   * No coordinate comes with one (only the regions it affects), so the drive
   * shows the newest CURRENT alert as a warning line. A refused feed throws the
   * shell's sentence and leaves the driving alone; `null` only with no shell.
   */
  async az511Alerts(): Promise<Az511Alert[] | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_alerts')) as Az511Alert[];
  }

  /**
   * The world page's saved trips, as the page last wrote them on this box
   * (`""` = none kept). `null` when no shell answers, so a page can tell
   * "nothing saved" from "cannot ask" — the same distinction the status calls
   * make.
   */
  async az511TripsGet(): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('az511_trips_get')) as string;
    } catch {
      return null;
    }
  }

  /**
   * Keep the page's trip document on the box. One list for the machine, so the
   * kiosk and a phone see the same trips; throws the shell's own sentence when
   * it refuses the document.
   */
  async az511TripsSet(trips: string): Promise<boolean> {
    if (!this.isNative) return false;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_trips_set', { trips })) as boolean;
  }

  /**
   * The streets `/drive` has already roamed, as the page last wrote them on
   * this box (`""` = none kept). `null` when no shell answers, so the page can
   * tell "nothing stored here" from "cannot ask" and keep its own copy.
   */
  async driveRoadsGet(): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('drive_roads_get')) as string;
    } catch {
      return null;
    }
  }

  /**
   * Keep the streets `/drive` has roamed on the box, so a fresh browser context
   * (a test, a phone, the kiosk) drives the same corner without asking
   * OpenStreetMap again. Throws the shell's own sentence when it refuses.
   */
  async driveRoadsSet(roads: string): Promise<boolean> {
    if (!this.isNative) return false;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('drive_roads_set', { roads })) as boolean;
  }

  /**
   * A driving route between two points (OSRM's public demo server, no key).
   * Throws the shell's sentence when it cannot route, so the caller can draw the
   * straight line and say why; `null` only when there is no shell at all.
   */
  async az511Route(
    fromLat: number,
    fromLon: number,
    toLat: number,
    toLon: number,
  ): Promise<Az511RoadRoute | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('az511_route', {
      fromLat,
      fromLon,
      toLat,
      toLon,
    })) as Az511RoadRoute;
  }

  /**
   * Whether a Mapillary client token is in force (`/drive`).
   *
   * Never the token: it is a query parameter on the graph endpoint, so it stays
   * shell-side and this only says whether one is saved and which half answered.
   * `null` means this shell cannot answer, which the page reports instead of
   * asking for a token it may already have.
   */
  async mapillaryStatus(): Promise<MapillaryStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('mapillary_status')) as MapillaryStatus;
    } catch {
      return null;
    }
  }

  /** Save (or clear, with an empty value) the Mapillary client token. */
  async mapillaryTokenSet(token: string): Promise<boolean> {
    if (!this.isNative) return false;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('mapillary_token_set', { token })) as boolean;
  }

  /**
   * Save (or clear, with two empty values) the app's Mapillary client id and
   * secret; the shell builds the client token (`MLY|id|secret`) from the pair.
   * The secret is never read back — only `mapillaryStatus().client` says it is
   * set, and throws the shell's own sentence for a malformed pair.
   */
  async mapillaryClientSet(clientId: string, clientSecret: string): Promise<boolean> {
    if (!this.isNative) return false;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('mapillary_client_set', {
      clientId,
      clientSecret,
    })) as boolean;
  }

  /**
   * Street-level pictures around a point, nearest first. Throws the shell's own
   * sentence (no token, a refused token, a rate limit) so the page can show it;
   * `null` only when there is no shell at all.
   */
  async mapillaryImages(
    lat: number,
    lon: number,
    radiusM = 500,
    limit = 60,
  ): Promise<StreetImage[] | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('mapillary_images', {
      lat,
      lon,
      radiusM,
      limit,
    })) as StreetImage[];
  }

  /** One capture sequence in drive order — the street a `/drive` session walks. */
  async mapillarySequence(sequenceId: string): Promise<StreetImage[] | null> {
    if (!this.isNative) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('mapillary_sequence', { sequenceId })) as StreetImage[];
  }

  /**
   * Whether the aircraft tracker is running, and whether this machine could run
   * it at all (`/world`). `null` means no shell answered — an older build, or
   * a plain browser — and the panel says so rather than offering a Start that
   * cannot work.
   */
  async adsbStatus(): Promise<AdsbStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('adsb_status')) as AdsbStatus;
    } catch {
      return null;
    }
  }

  /**
   * Toggle the SDR's USB port `authorized` switch (0 → 1) to re-enumerate it.
   * `null` means no shell answered — an older build, or a plain browser.
   */
  async dongleReset(): Promise<DongleReset | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('dongle_reset')) as DongleReset;
    } catch {
      return null;
    }
  }

  /**
   * Claim the SDR and start a decoder. Throws the shell's own sentence when it
   * refuses (no dongle, no decoder, the dongle is busy), so the page can show
   * exactly which half is missing.
   */
  async adsbStart(): Promise<AdsbStatus> {
    if (!this.isNative) {
      throw new Error('This page has no shell to start an SDR decoder with.');
    }
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('adsb_start')) as AdsbStatus;
  }

  /** Kill the decoder and free the dongle. Idempotent. */
  async adsbStop(): Promise<boolean> {
    if (!this.isNative) return false;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('adsb_stop')) as boolean;
    } catch {
      return false;
    }
  }

  /** The decoder's current aircraft, already filtered by the shell. */
  async adsbAircraft(): Promise<AdsbReport | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('adsb_aircraft')) as AdsbReport;
    } catch {
      return null;
    }
  }

  /**
   * The versions this box has actually run (About → Media health → Deploy
   * versions), newest first.
   *
   * \`null\` means this shell cannot answer (an older build, or no desktop
   * runtime) and is deliberately different from an EMPTY ledger: the page drops
   * the row rather than claiming nothing has ever been deployed here.
   */
  /**
   * The version THIS process runs (the shell's own \`getVersion\`).
   *
   * The cut record and the version ledger are both histories; which of those
   * builds is installed NOW is a third fact, and it is what turns "this box ran
   * 0.2.506" into a visible rollback. \`null\` when the shell cannot answer.
   */
  async appVersion(): Promise<string | null> {
    try {
      const { getVersion } = await import('@tauri-apps/api/app');
      return (await getVersion()) ?? null;
    } catch {
      return null;
    }
  }

  /** The library rows that carry a deploy mark (see `CutCapture`). */
  async deployCutCaptures(): Promise<CutCapture[]> {
    if (!this.isNative) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('deploy_cut_captures')) as CutCapture[] | null;
      return Array.isArray(rows) ? rows.filter((row) => !!row && typeof row === 'object') : [];
    } catch {
      return [];
    }
  }

  /** The makes NHTSA's vPIC lists for passenger cars: the suggestion list
   *  behind the form's Make field. Free and keyless, so it costs no Auto.dev
   *  lookup. Null = this build has no such command (the form is still a form). */
  async carVpicMakes(): Promise<import('../models/car-shopper.model').VpicList | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const list = (await core.invoke('car_vpic_makes')) as
        | import('../models/car-shopper.model').VpicList
        | null;
      return list && Array.isArray(list.names) ? list : null;
    } catch {
      return null;
    }
  }

  /** The models vPIC knows for one make (and year, when the form has one). */
  async carVpicModels(
    make: string,
    year: number | null = null,
  ): Promise<import('../models/car-shopper.model').VpicList | null> {
    if (!this.isNative || !make.trim()) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const list = (await core.invoke('car_vpic_models', { make, year })) as
        | import('../models/car-shopper.model').VpicList
        | null;
      return list && Array.isArray(list.names) ? list : null;
    } catch {
      return null;
    }
  }

  /** The reason the last car search failed, so the page can say the shell's
   *  own sentence (“no key yet”, a 401, an empty daily budget). */
  lastCarError: string | null = null;

  /** Auto.dev listings — ONE API call per search, counted by the shell for the
   *  day. Null when this build has no such command, never a silent empty list. */
  async carSearch(
    query: import('../models/car-shopper.model').CarQuery,
  ): Promise<import('../models/car-shopper.model').CarSearch | null> {
    this.lastCarError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const result = await core.invoke('car_search', { query });
      return (result ?? null) as import('../models/car-shopper.model').CarSearch | null;
    } catch (e) {
      this.lastCarError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Whether an Auto.dev key is configured — never the key itself. */
  async carKeyGet(): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('car_key_get')) === true;
    } catch {
      return null;
    }
  }

  /** Save (or clear, with null) the Auto.dev key. Null = this build has no
   *  such command, which the page says rather than claiming it stored it. */
  async carKeySet(key: string | null): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('car_key_set', { key })) === true;
    } catch {
      return null;
    }
  }

  /** The reason the last grocery command failed, so the page says the shell's
   *  own sentence (a refused pair, a 403 scope, a rate limit) instead of a
   *  generic failure. */
  lastKrogerError: string | null = null;

  /** What the box has for Kroger — configured, which half is missing, and
   *  never the values. Null = this build has no such command, which the page
   *  keeps distinct from "nothing configured". */
  async krogerStatus(): Promise<import('../models/kroger.model').KrogerStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_status')) as import('../models/kroger.model').KrogerStatus;
    } catch {
      return null;
    }
  }

  /** Save (or clear, with null) the app's Kroger client pair. */
  async krogerCredentialsSet(
    clientId: string | null,
    clientSecret: string | null,
  ): Promise<import('../models/kroger.model').KrogerStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_credentials_set', { clientId, clientSecret })) as
        import('../models/kroger.model').KrogerStatus;
    } catch {
      return null;
    }
  }

  /** Stores near a ZIP. One read; the answer is cached by the shell for ten
   *  minutes, so pressing twice costs nothing. */
  async krogerLocations(
    zip: string,
    radiusMiles: number | null = null,
  ): Promise<import('../models/kroger.model').KrogerStores | null> {
    this.lastKrogerError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_locations', { zip, radiusMiles })) as
        import('../models/kroger.model').KrogerStores;
    } catch (e) {
      this.lastKrogerError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Whether a Kroger ACCOUNT is signed in here, and the redirect the app's
   *  settings must list — never the token. Null = this build has no such
   *  command, which the page keeps distinct from "nobody signed in". */
  async krogerCartStatus(): Promise<import('../models/kroger.model').KrogerCartStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_cart_status')) as import(
        '../models/kroger.model'
      ).KrogerCartStatus;
    } catch {
      return null;
    }
  }

  /** Start a customer sign-in and answer the consent URL at once, so a page that
   *  IS the screen can show the consent page itself. Null = refused (a LAN tab,
   *  or no client pair), with the reason in `lastKrogerError`. */
  async krogerCartBegin(
    returnUrl: string | null = null,
  ): Promise<import('../models/kroger.model').KrogerBegin | null> {
    this.lastKrogerError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_cart_begin', { returnUrl })) as import(
        '../models/kroger.model'
      ).KrogerBegin;
    } catch (e) {
      this.lastKrogerError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Add one shelf row to the signed-in customer's cart at a store. The only
   *  WRITE here, and it needs a person's own consent. */
  /** The history this box keeps: what it added, and what an export brought. */
  async groceryPurchases(
    limit = 400,
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryPurchaseList | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_purchases', {
        profileId,
        limit,
      })) as import('../models/kroger.model').GroceryPurchaseList;
    } catch {
      return null;
    }
  }

  /** ONE product's own page — picture, nutrition, allergens, aisle, rating.
   *  `null` = a shell that predates the command, never an empty product. */
  async krogerProductDetail(
    upc: string,
    locationId: string | null = null,
  ): Promise<import('../models/kroger.model').GroceryProductDetail | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_product_detail', {
        upc,
        locationId,
      })) as import('../models/kroger.model').GroceryProductDetail;
    } catch {
      return null;
    }
  }

  /** Is the background deal watch on, when did it last run — and how much is
   *  there to watch. `null` = a shell without the command. */
  async groceryDealStatus(
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryDealStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_deal_status', {
        profileId,
      })) as import('../models/kroger.model').GroceryDealStatus;
    } catch {
      return null;
    }
  }

  /** Turn that pass on or off. The answer is the status AFTER the change. */
  async groceryDealsSet(
    on: boolean,
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryDealStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_deals_set', {
        profileId,
        on,
      })) as import('../models/kroger.model').GroceryDealStatus;
    } catch {
      return null;
    }
  }

  /** Read a receipt FILE into the history: a PDF through its own text layer, a
   *  photo through the box's vision model. `data` is base64 from the page's own
   *  File API, because the file is the page's to read. */
  async groceryReceiptImport(
    name: string,
    data: string,
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryReceiptReport | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_receipt_import', {
        profileId,
        name,
        data,
      })) as import('../models/kroger.model').GroceryReceiptReport;
    } catch (e) {
      this.lastKrogerError = String(e);
      return null;
    }
  }

  /** Give receipt rows their product name back: a receipt prints the item and
   *  then its code on the next line, so an older import can hold rows called
   *  "UPC". The code is exact, so the shelf can name it — and every row carrying
   *  that code is renamed, without deleting a purchase. */
  async groceryRepairNames(
    storeId: string | null,
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryRepairReport | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_repair_names', {
        profileId,
        storeId,
        limit: 20,
      })) as import('../models/kroger.model').GroceryRepairReport;
    } catch (e) {
      this.lastKrogerError = String(e);
      return null;
    }
  }

  /** Write the history to a JSON file the box holds, in the shape the import
   *  reads — an export that a reinstall cannot take away. */
  async groceryPurchaseExport(
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryExportReport | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_purchase_export', {
        profileId,
      })) as import('../models/kroger.model').GroceryExportReport;
    } catch {
      return null;
    }
  }

  /** Give the history rows that name no store the one on screen. `null` = a
   *  shell without the command. */
  async groceryStoreAdopt(
    locationId: string,
    storeName: string | null = null,
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryStoreAdopt | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_store_adopt', {
        profileId,
        locationId,
        storeName,
      })) as import('../models/kroger.model').GroceryStoreAdopt;
    } catch {
      return null;
    }
  }

  /** Paste older receipts into it. `null` = a shell without the command. */
  async groceryPurchaseImport(
    text: string,
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryImportReport | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_purchase_import', {
        profileId,
        text,
      })) as import('../models/kroger.model').GroceryImportReport;
    } catch {
      return null;
    }
  }

  /** Price the products bought repeatedly at one store. */
  async groceryDealWatch(
    storeId: string | null = null,
    profileId: number | null = null,
  ): Promise<import('../models/kroger.model').GroceryDealWatch | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('grocery_deal_watch', {
        profileId,
        storeId,
      })) as import('../models/kroger.model').GroceryDealWatch;
    } catch {
      return null;
    }
  }

  async krogerCartAdd(
    locationId: string,
    upc: string,
    quantity = 1,
    modality: 'PICKUP' | 'DELIVERY' = 'PICKUP',
    label: string | null = null,
    profileId: number | null = null,
    item: import('../models/kroger.model').PurchaseInput | null = null,
  ): Promise<import('../models/kroger.model').KrogerCartAdd | null> {
    this.lastKrogerError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_cart_add', {
        locationId,
        upc,
        profileId,
        item,
        quantity,
        modality,
        label,
      })) as import('../models/kroger.model').KrogerCartAdd;
    } catch (e) {
      this.lastKrogerError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  async krogerCartSignOut(): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_cart_sign_out')) === true;
    } catch {
      return null;
    }
  }

  /** One store's shelf for a term. A store is required: without a locationId
   *  Kroger answers nationwide rows with no price. */
  async krogerProducts(
    term: string,
    locationId: string,
    dealsOnly = false,
  ): Promise<import('../models/kroger.model').KrogerProductSearch | null> {
    this.lastKrogerError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('kroger_products', { term, locationId, dealsOnly })) as
        import('../models/kroger.model').KrogerProductSearch;
    } catch (e) {
      this.lastKrogerError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** The reason the last watch command failed, so the page says the shell's
   *  own sentence instead of a generic failure. */
  lastCarWatchError: string | null = null;

  /** What every watch has done lately, and what today has cost. Null = this
   *  build has no such command, which the page keeps distinct from "no watch
   *  has run yet" (an older shell, not a quiet one). */
  async carWatchHealth(): Promise<import('../models/car-shopper.model').CarWatchHealth | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const health = await core.invoke('car_watch_health');
      return (health ?? null) as import('../models/car-shopper.model').CarWatchHealth | null;
    } catch {
      return null;
    }
  }

  /** What the shell knows about the Facebook account: configured, signed in,
   *  who it is — never the token. Null = this build has no such command, which
   *  the page says instead of claiming nobody is signed in. */
  async facebookStatus(): Promise<import('../models/car-shopper.model').FacebookStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('facebook_status')) as import('../models/car-shopper.model').FacebookStatus;
    } catch {
      return null;
    }
  }

  /** The app's own Meta credentials. Null = no such command; false = cleared. */
  async facebookAppSet(appId: string | null, secret: string | null): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('facebook_app_set', { appId, secret })) === true;
    } catch (e) {
      this.lastFacebookError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** The reason the last Facebook call failed, so the page can say the shell's
   *  own sentence (a refused redirect URI, a cancelled dialog). */
  lastFacebookError: string | null = null;

  /** Start the OAuth flow. It BLOCKS until the browser comes back (or four
   *  minutes pass), because the code arrives on the host's loopback listener. */
  async facebookSignIn(): Promise<import('../models/car-shopper.model').FacebookStatus | null> {
    if (!this.isNative) return null;
    this.lastFacebookError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('facebook_sign_in')) as import('../models/car-shopper.model').FacebookStatus;
    } catch (e) {
      this.lastFacebookError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Start a sign-in WITHOUT waiting for it. The shell binds its loopback
   *  listener and answers the consent URL at once, so a page that IS the screen
   *  (a browser kiosk on the box's own `127.0.0.1:8780`) shows Facebook in the
   *  window a person is looking at — there is no desktop browser to launch
   *  there, which is why `facebookSignIn` opened nothing. Null = refused (a LAN
   *  tab on another device) or no such command; `lastFacebookError` says which. */
  async facebookBegin(
    returnUrl: string | null = null,
  ): Promise<import('../models/car-shopper.model').FacebookBegin | null> {
    if (!this.isNative) return null;
    this.lastFacebookError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('facebook_begin', { returnUrl })) as import(
        '../models/car-shopper.model'
      ).FacebookBegin;
    } catch (e) {
      this.lastFacebookError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Ask Meta whether the stored session still works, and refresh the expiry
   *  and the avatar from its answer. This is the ONLY caller of the stored
   *  token: the shell refuses it off the host's own page, because a LAN tab
   *  must not be able to spend a credential that lives here. Null = refused or
   *  no such command; `lastFacebookError` says which. */
  async facebookVerify(): Promise<import('../models/car-shopper.model').FacebookStatus | null> {
    if (!this.isNative) return null;
    this.lastFacebookError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('facebook_verify')) as import(
        '../models/car-shopper.model'
      ).FacebookStatus;
    } catch (e) {
      this.lastFacebookError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * What the shell knows about the person's YouTube account: configured, signed
   * in, which channel — never a token. Null = this build has no such command,
   * which the page says instead of claiming nobody is signed in.
   */
  async youtubeStatus(): Promise<import('../models/youtube.model').YoutubeStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_status')) as import('../models/youtube.model').YoutubeStatus;
    } catch {
      return null;
    }
  }

  /** The reason the last YouTube call failed, so the page can say the shell's own
   *  sentence (a refusal, a spent quota, a cancelled consent screen). */
  lastYoutubeError: string | null = null;

  /** The OAuth client from the Google Cloud console. Null = no such command;
   *  false = cleared. An empty pair clears BOTH halves. */
  async youtubeClientSet(clientId: string | null, secret: string | null): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_client_set', { clientId, secret })) === true;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Start a sign-in WITHOUT waiting for it: the shell binds its loopback
   *  listener and answers the consent URL at once, so the page navigates there
   *  and the callback page returns it to `returnUrl`. Null = refused (a LAN tab
   *  on another device) or no such command; `lastYoutubeError` says which. */
  async youtubeBegin(
    returnUrl: string | null = null,
  ): Promise<import('../models/youtube.model').YoutubeBegin | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_begin', { returnUrl })) as import(
        '../models/youtube.model'
      ).YoutubeBegin;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget the refresh token and the channel it was stored with. */
  async youtubeSignOut(): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_sign_out')) === true;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * Search with the signed-in account's own token, so private videos answer too.
   *
   * A search costs 100 quota units of the day's 10,000, so the shell KEEPS an
   * answer for six hours; `refresh` is the page's own "ask YouTube again".
   */
  async youtubeSearch(
    query: string,
    max = 24,
    refresh = false,
  ): Promise<import('../models/youtube.model').YoutubeSearchPage | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_search', { query, max, refresh })) as import(
        '../models/youtube.model'
      ).YoutubeSearchPage;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * Which playlist a press WOULD write to — resolved by the shell, nothing
   * written. One cheap read, and it is what makes a stale dropdown (a playlist
   * renamed or deleted since the page loaded) a sentence instead of a failure.
   */
  async youtubePlaylistPlan(
    videoId: string,
    playlist: string,
  ): Promise<import('../models/youtube.model').YoutubeAddPlan | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_playlist_plan', { videoId, playlist })) as import(
        '../models/youtube.model'
      ).YoutubeAddPlan;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  async youtubePlaylists(): Promise<import('../models/youtube.model').YoutubePlaylist[] | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_playlists')) as import(
        '../models/youtube.model'
      ).YoutubePlaylist[];
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  async youtubePlaylistCreate(
    title: string,
    privacy: string,
  ): Promise<import('../models/youtube.model').YoutubePlaylist | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_playlist_create', { title, privacy })) as import(
        '../models/youtube.model'
      ).YoutubePlaylist;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Answers the shell's own sentence ("Added “…” to the playlist."). */
  async youtubePlaylistAdd(playlistId: string, videoId: string): Promise<string | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_playlist_add', { playlistId, videoId })) as string;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * The ANONYMOUS credential: a YouTube API key, which searches with no Google
   * account. Null = no such command; false = cleared.
   */
  async youtubeKeySet(key: string | null): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastYoutubeError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_key_set', { key })) === true;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** What this box remembers locally: recent searches, plays and stars. */
  async youtubeHistory(): Promise<import('../models/youtube.model').YoutubeHistory | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      // The shell sends each history row FLAT (video fields + atMs); the page's
      // model nests the video under `video`. Normalise here so every reader
      // (the YouTube page and the dashboard chip) gets one shape.
      return normalizeYoutubeHistory(await core.invoke('youtube_history'));
    } catch {
      return null;
    }
  }

  /** A video opened in the player, so the page can offer it again. */
  async youtubeWatch(video: import('../models/youtube.model').YoutubeVideo): Promise<void> {
    if (!this.isNative) return;
    try {
      const core = await import('@tauri-apps/api/core');
      await core.invoke('youtube_watch', { video });
    } catch {
      // A history row is a nicety: a shell that cannot write one must not fail
      // the play it was recording.
    }
  }

  /** Star a video locally; answers whether it is kept NOW. */
  async youtubeSave(
    video: import('../models/youtube.model').YoutubeVideo,
  ): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_save', { video })) === true;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget the searches and what was played, KEEPING the stars. */
  async youtubeHistoryClear(): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_history_clear')) === true;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget ONE row of the local record: a search's words, or a video id. */
  async youtubeHistoryForget(kind: 'search' | 'watched', key: string): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_history_forget', { kind, key })) === true;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * Twitch: public videos on the app's OWN client credentials.
   *
   * There is no account and no sign-in — the shell mints an app access token
   * from the saved client pair and every call here reads public data. Null = no
   * such command or a refused call; `lastTwitchError` carries the shell's own
   * sentence (a rejected pair, a rate limit, no credential yet).
   */
  lastTwitchError: string | null = null;

  async twitchStatus(): Promise<import('../models/twitch.model').TwitchStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_status')) as import(
        '../models/twitch.model'
      ).TwitchStatus;
    } catch {
      return null;
    }
  }

  /** Save (or clear) the client credentials. An id ALONE is a complete Public
   *  app; an empty pair clears BOTH. */
  async twitchClientSet(
    clientId: string | null,
    secret: string | null,
  ): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_client_set', { clientId, secret })) === true;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * Start Twitch's device code flow (a Public app's only way in: no secret, no
   * listener). The `device_code` never crosses this boundary — only the code a
   * person types and the address to type it on.
   */
  async twitchDeviceBegin(): Promise<
    import('../models/twitch.model').TwitchDeviceStart | null
  > {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_device_begin')) as import(
        '../models/twitch.model'
      ).TwitchDeviceStart;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** One poll of that code; the shell keeps the token as soon as Twitch answers
   *  with one, so an `authorized` state is already saved. */
  async twitchDevicePoll(): Promise<
    import('../models/twitch.model').TwitchDevicePoll | null
  > {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_device_poll')) as import(
        '../models/twitch.model'
      ).TwitchDevicePoll;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget the token, keeping the client id saved. */
  async twitchSignOut(): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_sign_out')) === true;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  // ---- Steam -------------------------------------------------------------
  //
  // The store card needs no credential; the LIVE PLAYER COUNT is the one read
  // the machine's Steam Web API key buys. The key never crosses this boundary
  // in either direction: `steamKeyGet` answers whether one is saved, and
  // `steamKeySet` sends a value the other way only when a person pastes one.

  lastSteamError: string | null = null;

  /** Whether a Steam Web API key is saved — never the key. */
  async steamKeyGet(): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_key_get')) === true;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Save (or clear) the key. A blank clears it; the shell validates the shape. */
  async steamKeySet(key: string | null): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_key_set', { key })) === true;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** The store card behind a Twitch game, by name or by app id. */
  async steamGame(query: string): Promise<import('../models/steam.model').SteamGame | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_game', { query })) as import(
        '../models/steam.model'
      ).SteamGame;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * Start Steam's OpenID sign-in. The shell binds a loopback listener and
   * answers the URL AT ONCE, so a kiosk page can take the whole window (cage
   * has no second window and no browser chrome) while a desktop hands it to the
   * OS browser and polls `steamAccount` for the result.
   */
  async steamOpenidBegin(
    back: string | null,
  ): Promise<import('../models/steam.model').SteamBegin | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_openid_begin', { back })) as import(
        '../models/steam.model'
      ).SteamBegin;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Who is signed in to Steam here; a read, so a LAN tab may ask too. */
  async steamAccount(): Promise<import('../models/steam.model').SteamAccount | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_account')) as import(
        '../models/steam.model'
      ).SteamAccount;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** The shell's reason the last local-app press failed; null when it worked. */
  lastDesktopAppError: string | null = null;

  /**
   * The desktop apps this box may start (Steam, Steam Link) and whether each is
   * really installed. A READ — the shell resolves its own allowlist, so a page
   * can never name a program.
   */
  async desktopApps(): Promise<import('../models/desktop-app.model').DesktopApp[]> {
    if (!this.isNative) return [];
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('desktop_apps')) as import(
        '../models/desktop-app.model'
      ).DesktopApp[];
    } catch {
      // An older shell predates the command: no row rather than a claim.
      return [];
    }
  }

  /**
   * Start one allowlisted app. Only the ID crosses: the shell owns the list,
   * resolves the executable and answers with what it started (or why it could
   * not). Reachable over the LAN on purpose — `/remote` is the phone's control
   * surface for the box's screen, and the allowlist is what bounds the press.
   */
  /**
   * Close one allowlisted app the box started. A kiosk's compositor shows one
   * surface and cannot Alt-Tab, so this is the only way out of a full-screen
   * client — the same press the phone's Close button sends.
   */
  async desktopAppStop(id: string): Promise<string | null> {
    if (!this.isNative) return null;
    this.lastDesktopAppError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('desktop_app_stop', { id })) as string;
    } catch (e) {
      this.lastDesktopAppError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  async desktopAppLaunch(id: string): Promise<string | null> {
    if (!this.isNative) return null;
    this.lastDesktopAppError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('desktop_app_launch', { id })) as string;
    } catch (e) {
      this.lastDesktopAppError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * The games the signed-in account owns. Needs the machine's key AND a Steam
   * sign-in; a missing one comes back as the shell's sentence, not a null list.
   */
  async steamLibrary(): Promise<import('../models/steam.model').SteamLibrary | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_library')) as import(
        '../models/steam.model'
      ).SteamLibrary;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** One game's Steam news — public, so no key or sign-in is needed. */
  async steamNews(appId: number): Promise<import('../models/steam.model').SteamNews | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_news', { appId })) as import(
        '../models/steam.model'
      ).SteamNews;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget the SteamID. The store card does not depend on it. */
  async steamSignOut(): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastSteamError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('steam_sign_out')) === true;
    } catch (e) {
      this.lastSteamError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * The top live channel in a game's category — the link a Steam library row
   * makes to Twitch. A read: it costs the app token and nothing else.
   */
  async twitchGameStream(
    game: string,
  ): Promise<import('../models/twitch.model').TwitchStream | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_game_stream', { game })) as import(
        '../models/twitch.model'
      ).TwitchStream;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  async twitchSearchChannels(
    query: string,
    first = 20,
  ): Promise<import('../models/twitch.model').TwitchChannel[] | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_search_channels', { query, first })) as import(
        '../models/twitch.model'
      ).TwitchChannel[];
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  async twitchSearchCategories(
    query: string,
    first = 20,
  ): Promise<import('../models/twitch.model').TwitchCategory[] | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_search_categories', { query, first })) as import(
        '../models/twitch.model'
      ).TwitchCategory[];
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Exactly one of `userId`/`gameId`; `cursor` asks for the next page. */
  async twitchVideos(options: {
    userId?: string | null;
    gameId?: string | null;
    first?: number;
    cursor?: string | null;
  }): Promise<import('../models/twitch.model').TwitchVideoPage | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_videos', {
        userId: options.userId ?? null,
        gameId: options.gameId ?? null,
        first: options.first ?? 24,
        cursor: options.cursor ?? null,
      })) as import('../models/twitch.model').TwitchVideoPage;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Game records behind category ids or exact names (`/helix/games`). */
  async twitchGames(
    ids: string[] = [],
    names: string[] = [],
  ): Promise<import('../models/twitch.model').TwitchGame[] | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_games', { ids, names })) as import(
        '../models/twitch.model'
      ).TwitchGame[];
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * The Twitch channels this profile follows on this box. LOCAL: no network,
   * no credential — the list is a row per channel in the app's own SQLite.
   */
  async twitchFollows(
    profileId: number | null = null,
  ): Promise<import('../models/twitch.model').TwitchFollow[] | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_follows', { profileId })) as import(
        '../models/twitch.model'
      ).TwitchFollow[];
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Follow one channel. LOCAL, always — nothing is written to Twitch. */
  async twitchFollow(
    channelId: string,
    login: string,
    displayName: string,
    thumbnailUrl: string | null,
    profileId: number | null = null,
  ): Promise<import('../models/twitch.model').TwitchFollow | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_follow', {
        channelId,
        login,
        displayName,
        thumbnailUrl,
        profileId,
      })) as import('../models/twitch.model').TwitchFollow;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  async twitchUnfollow(
    channelId: string,
    profileId: number | null = null,
  ): Promise<boolean | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_unfollow', { channelId, profileId })) === true;
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * The followed channels with who is LIVE right now — one streams read for the
   * whole list, cached by the shell for two minutes. A refused read leaves every
   * row followed-but-not-live, so the local list survives a network failure.
   */
  async twitchFollowsLive(
    profileId: number | null = null,
  ): Promise<import('../models/twitch.model').TwitchFollow[] | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_follows_live', { profileId })) as import(
        '../models/twitch.model'
      ).TwitchFollow[];
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** What Twitch is being watched most right now (`/helix/games/top`). */
  async twitchTopGames(
    first = 12,
  ): Promise<import('../models/twitch.model').TwitchGame[] | null> {
    if (!this.isNative) return null;
    this.lastTwitchError = null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('twitch_top_games', { first })) as import(
        '../models/twitch.model'
      ).TwitchGame[];
    } catch (e) {
      this.lastTwitchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * The channels THIS profile follows on this box.
   *
   * A follow is a local row: no Google account, no OAuth scope, no quota. The
   * read is cheap and profile-scoped, so the page can draw the list with no
   * credential at all.
   */
  async youtubeSubscriptions(
    profileId: number | null = null,
  ): Promise<import('../models/youtube.model').YoutubeSub[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('youtube_subscriptions', { profileId })) as
        | import('../models/youtube.model').YoutubeSub[]
        | null;
      return Array.isArray(rows) ? rows.filter((row) => !!row && !!row.channelId) : [];
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** YouTube's own categories, kept by the shell for a week. Null = cannot say. */
  async youtubeCategories(
    refresh = false,
  ): Promise<import('../models/youtube.model').YoutubeCategory[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('youtube_categories', { refresh })) as
        | import('../models/youtube.model').YoutubeCategory[]
        | null;
      return Array.isArray(rows) ? rows : [];
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * The channels in one category: 100 quota units, kept for a day.
   *
   * `pageToken` is the page AFTER the one already on screen (the shell answers
   * `nextPageToken` with each page), so a Load-more press asks YouTube for the
   * page it named rather than for the same answer again.
   */
  async youtubeBrowse(
    categoryId: string,
    title: string | null = null,
    refresh = false,
    pageToken: string | null = null,
  ): Promise<import('../models/youtube.model').YoutubeBrowse | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_browse', { categoryId, title, refresh, pageToken })) as
        import('../models/youtube.model').YoutubeBrowse;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * One page of a followed channel's uploads: 1 quota unit, kept for a day.
   *
   * A hundredth of a search, which is why paging a channel is a Load-more press
   * rather than a purchase: `playlistItems.list` is a read, and the page names
   * the token the shell answered with.
   */
  async youtubeChannelEpisodes(
    channelId: string,
    title: string | null = null,
    refresh = false,
    pageToken: string | null = null,
  ): Promise<import('../models/youtube.model').YoutubeEpisodes | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_channel_episodes', {
        channelId,
        title,
        refresh,
        pageToken,
      })) as import('../models/youtube.model').YoutubeEpisodes;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * Analyse one episode: the creator's chapters, then a local model's summary.
   *
   * A model turn is the expensive half, so the shell answers from disk when the
   * description has not changed; `force` is the page's "ask again" press.
   */
  async youtubeEpisodeAnalyse(
    videoId: string,
    channel: string | null = null,
    force = false,
  ): Promise<import('../models/youtube.model').YoutubeEpisodeAnalysis | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_episode_analyse', {
        videoId,
        channel,
        force,
      })) as import('../models/youtube.model').YoutubeEpisodeAnalysis;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /**
   * Transcribe one episode's own SPOKEN audio.
   *
   * Two long halves on the shell's side — an external download and a whisper
   * batch — so this can take minutes; the page says so while it runs. `force`
   * re-does both, for a transcript that came back wrong.
   */
  async youtubeEpisodeTranscribe(
    videoId: string,
    force = false,
  ): Promise<import('../models/youtube.model').YoutubeTranscript | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_episode_transcribe', {
        videoId,
        force,
      })) as import('../models/youtube.model').YoutubeTranscript;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** What this box already knows about an episode. No model, no quota. */
  async youtubeEpisodeAnalysis(
    videoId: string,
  ): Promise<import('../models/youtube.model').YoutubeEpisodeAnalysis | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_episode_analysis', { videoId })) as
        | import('../models/youtube.model').YoutubeEpisodeAnalysis
        | null;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Follow one channel — a local write, and it needs no credential. */
  async youtubeSubscribe(
    channelId: string,
    title: string | null = null,
    thumbnailUrl: string | null = null,
    profileId: number | null = null,
  ): Promise<import('../models/youtube.model').YoutubeSub | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_subscribe', {
        profileId,
        channelId,
        title,
        thumbnailUrl,
      })) as import('../models/youtube.model').YoutubeSub;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Which channel a pasted id, link, @handle or name means. */
  async youtubeChannelResolve(
    query: string,
  ): Promise<import('../models/youtube.model').YoutubeResolve | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_channel_resolve', { query })) as import(
        '../models/youtube.model'
      ).YoutubeResolve;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Unfollow a channel, dropping what this box stored for it. */
  async youtubeUnsubscribe(
    channelId: string,
    profileId: number | null = null,
  ): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_unsubscribe', { profileId, channelId })) === true;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** One channel's stored uploads — reading them clears the new badge. */
  async youtubeChannelVideos(
    channelId: string,
    profileId: number | null = null,
  ): Promise<import('../models/youtube.model').YoutubeChannelVideo[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('youtube_channel_videos', { profileId, channelId })) as
        | import('../models/youtube.model').YoutubeChannelVideo[]
        | null;
      return Array.isArray(rows) ? rows.filter((row) => !!row && !!row.videoId) : [];
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Poll the follows now (the page's Check now press). Spends no quota. */
  async youtubeSubscriptionsCheck(
    profileId: number | null = null,
  ): Promise<import('../models/youtube.model').YoutubePollReport | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('youtube_subscriptions_check', { profileId })) as import(
        '../models/youtube.model'
      ).YoutubePollReport;
    } catch (e) {
      this.lastYoutubeError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget the token and the account name it was stored with. */
  async facebookSignOut(): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('facebook_sign_out')) === true;
    } catch (e) {
      this.lastFacebookError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** The searches that keep looking. Null = this build has no such command. */
  async carWatchList(
    profileId: number | null = null,
  ): Promise<import('../models/car-shopper.model').CarWatch[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('car_watch_list', { profileId })) as
        | import('../models/car-shopper.model').CarWatch[]
        | null;
      return Array.isArray(rows) ? rows.filter((row) => !!row && typeof row === 'object') : [];
    } catch {
      return null;
    }
  }

  /** Create (no id) or edit a watch. Null = the shell could not store it. */
  async carWatchSave(
    query: import('../models/car-shopper.model').CarQuery,
    label: string | null = null,
    id: number | null = null,
    enabled = true,
    profileId: number | null = null,
  ): Promise<import('../models/car-shopper.model').CarWatch | null> {
    this.lastCarWatchError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const row = await core.invoke('car_watch_save', { id, profileId, label, query, enabled });
      return (row ?? null) as import('../models/car-shopper.model').CarWatch | null;
    } catch (e) {
      this.lastCarWatchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget a watch and what it stored. Null = this build cannot. */
  async carWatchDelete(id: number): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('car_watch_delete', { id })) === true;
    } catch {
      return null;
    }
  }

  /** Run a watch now (one Auto.dev call), or every enabled one. */
  /** Check a watch. `pages` looks deeper into the same price-sorted result set,
   *  and every page is one paid lookup — so the default is the shell's own
   *  configured depth, and only a press asks for more. */
  async carWatchRun(
    id: number | null = null,
    pages?: number,
  ): Promise<import('../models/car-shopper.model').CarWatchRun[] | null> {
    this.lastCarWatchError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const runs = (await core.invoke('car_watch_run', { id, pages })) as
        | import('../models/car-shopper.model').CarWatchRun[]
        | null;
      return Array.isArray(runs) ? runs : [];
    } catch (e) {
      this.lastCarWatchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Why a Carfax fetch failed — a shell that has no such command, an answer
   *  that was not a report. Null once a fetch answers at all. */
  lastCarfaxError: string | null = null;

  /** One car's Carfax report: the shell asks carfax.com once and stores the
   *  answer — the page when one really comes back, the refusal otherwise. No
   *  Auto.dev lookup is spent. */
  async carCarfaxFetch(
    vin: string,
    url: string,
  ): Promise<import('../models/car-shopper.model').CarfaxReport | null> {
    this.lastCarfaxError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const report = (await core.invoke('car_carfax_fetch', { vin, url })) as
        | import('../models/car-shopper.model').CarfaxReport
        | null;
      return report ?? null;
    } catch (e) {
      this.lastCarfaxError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Why the last window-sticker lookup failed (the service's daily allowance,
   *  a network error). */
  lastCarStickerError: string | null = null;

  /** One car's original factory window sticker (the Monroney label).
   *  windowsticker.org is free and the shell keeps the PDF, so a press costs no
   *  Auto.dev lookup and the second open is local. "No factory label" is a
   *  normal answer for the makes that stopped publishing one. */
  async carStickerFetch(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarSticker | null> {
    this.lastCarStickerError = null;
    if (!this.isNative) {
      this.lastCarStickerError = 'This build cannot fetch a window sticker.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const sticker = await core.invoke('car_sticker_fetch', { vin });
      return (sticker ?? null) as import('../models/car-shopper.model').CarSticker | null;
    } catch (e) {
      this.lastCarStickerError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Why the last profile read failed (no model, a turn that timed out). */
  lastCarAnalysisError: string | null = null;

  /** The reason the last vehicle-history call failed, so a row says the
   *  shell's own sentence instead of a generic failure. */
  lastCarHistoryError: string | null = null;

  /** Buy ONE paid vehicle-history record (NMVTIS) for a stored car.
   *
   * About a dollar a report, and the only lookup in the car shopper that is not
   * free and not Auto.dev's. The key is the MACHINE's; with none the shell
   * answers with the sentence that says so rather than spending anything, and
   * either way the answer is stored, so a second press on the same car is free.
   * Null = this build cannot ask. */
  async carHistoryFetch(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarHistory | null> {
    this.lastCarHistoryError = null;
    if (!this.isNative) {
      this.lastCarHistoryError = 'This build cannot buy a vehicle-history record.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const record = await core.invoke('car_history_fetch', { vin });
      return (record ?? null) as import('../models/car-shopper.model').CarHistory | null;
    } catch (e) {
      this.lastCarHistoryError = String((e as { message?: string })?.message ?? e);
      return null;
    }
  }

  /** Whether a paid history key is set, what it buys and what it costs — never
   *  the key itself. Null = this build cannot say (About words that as "cannot
   *  say", not as "no key"). */
  async carHistoryKeyGet(): Promise<
    import('../models/car-shopper.model').CarHistoryKey | null
  > {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const status = await core.invoke('car_history_key_get');
      return (status ?? null) as import('../models/car-shopper.model').CarHistoryKey | null;
    } catch {
      return null;
    }
  }

  /** Save (or clear, with null) the vehicle-history key. */
  async carHistoryKeySet(key: string | null): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('car_history_key_set', { key })) === true;
    } catch {
      return null;
    }
  }

  /** Why the last picture/vision/comparison call failed, in the shell's own
   *  words (a build with no such command, a picture that was not an image). */
  lastCarPhotoError: string | null = null;
  lastCarVisionError: string | null = null;
  lastCarCompareError: string | null = null;

  /** Keep the seller's picture of one car. FREE: the URL arrived with the
   *  search that stored the car, and only an https URL that really returns an
   *  image is kept. Null = this build cannot ask. */
  async carPhotoFetch(
    vin: string,
    url: string,
  ): Promise<import('../models/car-shopper.model').CarPhoto | null> {
    this.lastCarPhotoError = null;
    if (!this.isNative) {
      this.lastCarPhotoError = 'This build cannot keep a listing picture.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const photo = await core.invoke('car_photo_fetch', { vin, url });
      return (photo ?? null) as import('../models/car-shopper.model').CarPhoto | null;
    } catch (e) {
      this.lastCarPhotoError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** What this machine already holds about a car's picture — no request. */
  async carPhotoGet(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarPhoto | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const photo = await core.invoke('car_photo_get', { vin });
      return (photo ?? null) as import('../models/car-shopper.model').CarPhoto | null;
    } catch {
      return null;
    }
  }

  /** The picture's BYTES as a data URL. The gateway's asset route refuses an
   *  app-data path, so a thumbnail asks the shell for the image itself rather
   *  than for a URL that draws a broken image. Null = nothing saved. */
  async carPhotoData(vin: string): Promise<string | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const data = await core.invoke('car_photo_data', { vin });
      return typeof data === 'string' && data ? data : null;
    } catch {
      return null;
    }
  }

  /** What the vision model read from a car's picture — no model turn. */
  async carVisionGet(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarVision | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const read = await core.invoke('car_vision_get', { vin });
      return (read ?? null) as import('../models/car-shopper.model').CarVision | null;
    } catch {
      return null;
    }
  }

  /** Ask the vision model what the seller's picture shows: condition and
   *  visible damage, never a price and never reliability. One turn, one photo. */
  async carVisionRun(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarVision | null> {
    this.lastCarVisionError = null;
    if (!this.isNative) {
      this.lastCarVisionError = 'This build cannot read a picture.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const read = await core.invoke('car_vision_run', { vin });
      return (read ?? null) as import('../models/car-shopper.model').CarVision | null;
    } catch (e) {
      this.lastCarVisionError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Keep AND read every stored car's picture: one press, a drain on the
   *  shell's own thread, and `carVisionProgress` while it runs. Null = this
   *  build cannot ask. */
  async carVisionBackfill(): Promise<
    import('../models/car-shopper.model').CarVisionProgress | null
  > {
    this.lastCarVisionError = null;
    if (!this.isNative) {
      this.lastCarVisionError = 'This build cannot read the whole list.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const started = await core.invoke('car_vision_backfill');
      return (started ?? null) as import('../models/car-shopper.model').CarVisionProgress | null;
    } catch (e) {
      this.lastCarVisionError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** What a whole-list read is doing — no model turn, no store read. Null on a
   *  build that predates the command, which the page words as "cannot say". */
  async carVisionProgress(): Promise<
    import('../models/car-shopper.model').CarVisionProgress | null
  > {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const now = await core.invoke('car_vision_progress');
      return (now ?? null) as import('../models/car-shopper.model').CarVisionProgress | null;
    } catch {
      return null;
    }
  }

  /** Keep the picture of EVERY stored car, with no model turn: one press, a
   *  sweep on the shell's own thread, and `carPhotosProgress` while it runs.
   *  Null = this build cannot ask. */
  async carPhotosBackfill(): Promise<
    import('../models/car-shopper.model').CarPhotosProgress | null
  > {
    this.lastCarPhotoError = null;
    if (!this.isNative) {
      this.lastCarPhotoError = 'This build cannot keep the whole column.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const started = await core.invoke('car_photos_backfill');
      return (started ?? null) as import('../models/car-shopper.model').CarPhotosProgress | null;
    } catch (e) {
      this.lastCarPhotoError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** What a picture sweep is doing — no network, no store read. */
  async carPhotosProgress(): Promise<
    import('../models/car-shopper.model').CarPhotosProgress | null
  > {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const now = await core.invoke('car_photos_progress');
      return (now ?? null) as import('../models/car-shopper.model').CarPhotosProgress | null;
    } catch {
      return null;
    }
  }

  /** Why the last document/evidence call failed. */
  lastCarDocsError: string | null = null;

  /** Everything filed under one car: the documents a person attached or
   *  imported, the factory label the shell fetched, and their text. Null = this
   *  build cannot ask (a plain browser has no shell to file a file with). */
  async carDocsGet(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarDocs | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const docs = await core.invoke('car_docs_get', { vin });
      return (docs ?? null) as import('../models/car-shopper.model').CarDocs | null;
    } catch {
      return null;
    }
  }

  /** File ONE document against a car. The page reads the file itself and sends
   *  the bytes base64, so a LAN tab and the desktop shell use one path. */
  async carDocsAttach(
    vin: string,
    name: string,
    data: string,
  ): Promise<import('../models/car-shopper.model').CarDoc | null> {
    this.lastCarDocsError = null;
    if (!this.isNative) {
      this.lastCarDocsError = 'This build cannot file a document.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const doc = await core.invoke('car_docs_attach', { vin, name, data });
      return (doc ?? null) as import('../models/car-shopper.model').CarDoc | null;
    } catch (e) {
      this.lastCarDocsError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** File a SET of dropped files, each under the VIN its own text or name
   *  names — a Downloads folder holds reports for several cars. `vin` is only
   *  the fallback for a file that names none (a photo off a phone), and the
   *  answer names every file that could not be placed. */
  async carDocsAttachMany(
    vin: string | null,
    files: Array<{ name: string; data: string }>,
  ): Promise<import('../models/car-shopper.model').CarImport | null> {
    this.lastCarDocsError = null;
    if (!this.isNative) {
      this.lastCarDocsError = 'This build cannot file a dropped file.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const report = await core.invoke('car_docs_attach_many', { vin, docs: files });
      return (report ?? null) as import('../models/car-shopper.model').CarImport | null;
    } catch (e) {
      this.lastCarDocsError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Read a folder and file every document in it under the VIN its own text (or
   *  its name) names. Fifteen CARFAX reports should not have to be uploaded one
   *  at a time. Null = this build cannot ask. */
  async carDocsImport(
    dir: string,
  ): Promise<import('../models/car-shopper.model').CarImport | null> {
    this.lastCarDocsError = null;
    if (!this.isNative) {
      this.lastCarDocsError = 'This build cannot read a folder.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const report = await core.invoke('car_docs_import', { dir });
      return (report ?? null) as import('../models/car-shopper.model').CarImport | null;
    } catch (e) {
      this.lastCarDocsError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget one attached document. */
  async carDocsDelete(vin: string, id: string): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('car_docs_delete', { vin, id })) === true;
    } catch {
      return null;
    }
  }

  /** The facts the extra evidence already established — no model turn. */
  async carEnrichGet(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarDerived | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const derived = await core.invoke('car_enrich_get', { vin });
      return (derived ?? null) as import('../models/car-shopper.model').CarDerived | null;
    } catch {
      return null;
    }
  }

  /** The derived facts for SEVERAL cars at once — the watch table's columns in
   *  one read instead of one per row. `null` at a position is a car nothing has
   *  read yet; the whole thing is null on a build without the command. */
  async carEnrichGetMany(
    vins: string[],
  ): Promise<Array<import('../models/car-shopper.model').CarDerived | null> | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = await core.invoke('car_enrich_get_many', { vins });
      return (rows ?? null) as Array<
        import('../models/car-shopper.model').CarDerived | null
      > | null;
    } catch {
      return null;
    }
  }

  /** Is a read of this car's evidence running? A model turn over a report is
   *  minutes on a CPU box, so the page asks instead of waiting on a spinner. */
  async carEnrichRunning(vin: string): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('car_enrich_running', { vin })) === true;
    } catch {
      return null;
    }
  }

  /** Read EVERY document and picture this machine holds for one car and write
   *  down what they establish: body style, size class, cab, engine, drivetrain
   *  and the equipment (adaptive cruise, leather, CarPlay…), each with its
   *  source. One model turn, so a CPU box takes a while. */
  async carEnrichRun(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarDerived | null> {
    this.lastCarDocsError = null;
    if (!this.isNative) {
      this.lastCarDocsError = 'This build cannot read documents.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const derived = await core.invoke('car_enrich_run', { vin });
      return (derived ?? null) as import('../models/car-shopper.model').CarDerived | null;
    } catch (e) {
      this.lastCarDocsError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Keep EVERY picture a listing carries, not just the one it chose. */
  async carPhotoFetchAll(
    vin: string,
    urls: string[],
  ): Promise<import('../models/car-shopper.model').CarPhoto[] | null> {
    this.lastCarPhotoError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const kept = await core.invoke('car_photo_fetch_all', { vin, urls });
      return (kept ?? null) as import('../models/car-shopper.model').CarPhoto[] | null;
    } catch (e) {
      this.lastCarPhotoError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Compare two or three stored cars with the local model. The set is the
   *  person's: the shell drops a pick outside it rather than recommending a car
   *  nobody asked about. Null = this build cannot ask. */
  async carCompare(
    vins: string[],
  ): Promise<import('../models/car-shopper.model').CarComparison | null> {
    this.lastCarCompareError = null;
    if (!this.isNative) {
      this.lastCarCompareError = 'This build cannot compare cars.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const verdict = await core.invoke('car_compare', { vins });
      return (verdict ?? null) as import('../models/car-shopper.model').CarComparison | null;
    } catch (e) {
      this.lastCarCompareError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Ask the local model about ONE stored car: description, value and
   *  reliability. The shell builds the profile from facts it already holds, so
   *  this spends no Auto.dev lookup. Null = this build cannot ask. */
  async carAnalysisRun(
    vin: string,
  ): Promise<import('../models/car-shopper.model').CarAnalysis | null> {
    this.lastCarAnalysisError = null;
    if (!this.isNative) {
      this.lastCarAnalysisError = 'This build cannot read a car’s profile.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const read = await core.invoke('car_analysis_run', { vin });
      return (read ?? null) as import('../models/car-shopper.model').CarAnalysis | null;
    } catch (e) {
      this.lastCarAnalysisError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** What a watch has stored, newest first (gone ones included unless asked). */
  async carWatchListings(
    id: number,
    includeGone = true,
  ): Promise<import('../models/car-shopper.model').WatchedCarListing[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('car_watch_listings', { id, includeGone })) as
        | import('../models/car-shopper.model').WatchedCarListing[]
        | null;
      return Array.isArray(rows) ? rows.filter((row) => !!row && !!row.listing) : [];
    } catch {
      return null;
    }
  }

  /** Star or un-star one car, for the profile the page has active.
   *
   * Kept by the shell in its own table keyed by VIN, so every pass that rewrites
   * the listing leaves the star alone. Null = this build has no such command,
   * and the page puts the star back rather than claiming it stuck. */
  async carFavoriteSet(profileId: number, vin: string, on: boolean): Promise<boolean | null> {
    this.lastCarWatchError = null;
    if (!this.isNative) {
      this.lastCarWatchError = 'This build cannot keep a favourite.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const stored = await core.invoke('car_favorite_set', { profileId, vin, on });
      return stored === null || stored === undefined ? on : !!stored;
    } catch (e) {
      this.lastCarWatchError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** The cars this profile starred, across EVERY watch, newest star first.
   *
   * A star belongs to the car, so the shortlist is not the property of whichever
   * watch found it. Every row is already on this machine, so this costs no
   * Auto.dev call. Null = this build has no such command, and the page then says
   * it cannot list favourites rather than claiming nothing is starred. */
  async carFavoritesList(
    profileId: number,
  ): Promise<import('../models/car-shopper.model').StarredCar[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('car_favorites_list', { profileId })) as
        | import('../models/car-shopper.model').StarredCar[]
        | null;
      return Array.isArray(rows) ? rows.filter((row) => !!row && !!row.car?.listing) : [];
    } catch {
      return null;
    }
  }

  /** The reason the last spec-sheet lookup failed (the plan does not include
   *  the endpoint, the day's lookups are spent), for the page to say aloud. */
  lastCarSpecsError: string | null = null;

  /** One car's specs, by VIN. NHTSA's decode is free; `equipment` adds
   *  Auto.dev's factory-options sheet, which is paid and cached on disk, so the
   *  same car costs one call ever. Null = this build cannot ask. */
  async carSpecs(
    vin: string,
    wanted: string[] = [],
    equipment = false,
  ): Promise<import('../models/car-shopper.model').CarSpecs | null> {
    this.lastCarSpecsError = null;
    if (!this.isNative) {
      this.lastCarSpecsError = 'This build cannot look up a spec sheet.';
      return null;
    }
    try {
      const core = await import('@tauri-apps/api/core');
      const sheet = await core.invoke('car_specs', { vin, wanted, equipment });
      return (sheet ?? null) as import('../models/car-shopper.model').CarSpecs | null;
    } catch (e) {
      this.lastCarSpecsError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Judge a watch's STORED cars against the criteria it holds now. Spends no
   *  Auto.dev call — the cars are already on this machine. */
  async carWatchReapply(
    id: number,
  ): Promise<import('../models/car-shopper.model').CarReapply | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const row = await core.invoke('car_watch_reapply', { id });
      return (row ?? null) as import('../models/car-shopper.model').CarReapply | null;
    } catch {
      return null;
    }
  }

  /** Mark a watch's new cars as announced; answers how many are left. */
  async carWatchAck(id: number | null = null): Promise<number | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const left = await core.invoke('car_watch_ack', { id });
      return typeof left === 'number' ? left : null;
    } catch {
      return null;
    }
  }

  /** The searches this profile kept, newest first. Null when this build has no
   *  such command — the page then says so instead of claiming an empty list. */
  async carSavedList(
    profileId: number | null = null,
  ): Promise<import('../models/car-shopper.model').SavedCarSearch[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const rows = (await core.invoke('car_saved_list', { profileId })) as
        | import('../models/car-shopper.model').SavedCarSearch[]
        | null;
      return Array.isArray(rows) ? rows.filter((row) => !!row && typeof row === 'object') : [];
    } catch {
      return null;
    }
  }

  /** The reason a kept search could not be stored, so the page can say the
   *  shell's own sentence instead of a generic failure. */
  lastCarSaveError: string | null = null;

  /** Keep a search with the cars it showed. Null = this build cannot keep one. */
  async carSavedSave(
    query: import('../models/car-shopper.model').CarQuery,
    search: import('../models/car-shopper.model').CarSearch,
    label: string | null = null,
    profileId: number | null = null,
  ): Promise<import('../models/car-shopper.model').SavedCarSearch | null> {
    this.lastCarSaveError = null;
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const row = await core.invoke('car_search_save', { query, search, label, profileId });
      return (row ?? null) as import('../models/car-shopper.model').SavedCarSearch | null;
    } catch (e) {
      this.lastCarSaveError = e instanceof Error ? e.message : String(e);
      return null;
    }
  }

  /** Forget one kept search. Null = this build cannot; false = it was already
   *  gone (both different answers from "removed"). */
  async carSavedDelete(id: number): Promise<boolean | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      return (await core.invoke('car_saved_delete', { id })) === true;
    } catch {
      return null;
    }
  }

  /** Whether this machine's own mail is set up: neomutt installed, ~/.muttrc
   *  pointed at Gmail, and a private app-password file. Read-only — the app
   *  deliberately has no mail client. Null when this build has no such
   *  command (an older shell), never a made-up "not ready". */
  async mailStatus(): Promise<import('../models/mail-status.model').MailStatus | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const row = (await core.invoke('mail_status')) as
        | import('../models/mail-status.model').MailStatus
        | null;
      return row && typeof row === 'object' ? row : null;
    } catch {
      return null;
    }
  }

  async deployVersions(): Promise<DeployVersion[] | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const entries = (await core.invoke('deploy_versions')) as DeployVersion[] | null;
      if (!Array.isArray(entries)) return [];
      return entries.filter((e) => !!e && typeof e === 'object' && !!e.version);
    } catch {
      return null;
    }
  }

  /**
   * Forget the live views the shell stopped because nothing was watching them
   * (About → Media health → Stopped streams).
   *
   * The record is a diagnostic rather than history, so it is cleared once it
   * has been read — the next sweep should start on an empty page. Returns how
   * many entries were dropped, or `null` when this shell cannot answer (an
   * older build, or no desktop runtime), which the page reports instead of
   * pretending the record is gone.
   */
  async freedViewsClear(): Promise<number | null> {
    if (!this.isNative) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const dropped = (await core.invoke('freed_views_clear')) as number;
      return typeof dropped === 'number' ? dropped : null;
    } catch {
      return null;
    }
  }

  /** Delete every cached logo/poster; the next view downloads again. */
  async artworkCacheClear(): Promise<ArtworkCacheStats | null> {
    if (!this.isDesktop) return null;
    const core = await import('@tauri-apps/api/core');
    return (await core.invoke('artwork_cache_clear')) as ArtworkCacheStats;
  }

  async artworkCacheGet(url: string): Promise<string | null> {
    if (!this.isDesktop || !/^https?:/i.test(url.trim())) return null;
    try {
      const core = await import('@tauri-apps/api/core');
      const path = (await core.invoke('artwork_cache_get', { url })) as string | null;
      return path ? core.convertFileSrc(path) : null;
    } catch {
      return null;
    }
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    if (!this.isNative) return window.fetch(url, init);
    const resolved = resolveForNative(url) ?? url;
    try {
      const mod = await import('@tauri-apps/plugin-http');
      return await mod.fetch(resolved, init);
    } catch { /* fall through */ }
    return window.fetch(resolved, init);
  }

  /**
   * Probe a thedoreyclient base URL. Works both in-browser (CORS applies)
   * and natively (no CORS). Returns true when /health answers 200.
   */
  async probeClientHealth(baseUrl: string): Promise<boolean> {
    const root = baseUrl.replace(/\/+$/, '');
    const url = root.endsWith('/api') ? root + '/health' : root + '/api/health';
    try {
      const res = await this.fetch(url, { method: 'GET' });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Fetch JSON via the bridge (native CORS-free when available).
   */
  async getJson<T>(url: string): Promise<T | null> {
    try {
      const res = await this.fetch(url);
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------
  // Desktop shell extras: ffmpeg (shell plugin), autostart, recordings dir
  // ------------------------------------------------------------------

  /** True in a Tauri *desktop* shell (ffmpeg/autostart need one). */
  get isDesktop(): boolean {
    return this.isNative && isDesktopShell();
  }

  /**
   * Probe ffmpeg/ffprobe availability + versions via the shell plugin
   * (scoped to exactly those two programs in the capabilities). Null when
   * neither is installed or the shell plugin is unavailable.
   */
  async ffmpegStatus(): Promise<{ ffmpeg: string | null; ffprobe: string | null }> {
    if (!this.isDesktop) {
      return { ffmpeg: null, ffprobe: null };
    }
    const probe = async (program: 'ffmpeg' | 'ffprobe'): Promise<string | null> => {
      try {
        const { Command } = await import('@tauri-apps/plugin-shell');
        const out = await Command.create(program, ['-version']).execute();
        if (out.code !== 0) {
          return null;
        }
        const firstLine = out.stdout.split('\n')[0]?.trim() ?? '';
        return firstLine || null;
      } catch {
        return null;
      }
    };
    const [ffmpeg, ffprobe] = await Promise.all([probe('ffmpeg'), probe('ffprobe')]);
    return { ffmpeg, ffprobe };
  }

  /**
   * Run ffmpeg with the given arguments (desktop only). Resolves with the
   * process output; a non-zero exit is surfaced, not thrown.
   */
  async runFfmpeg(
    args: string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string } | null> {
    if (!this.isDesktop) {
      return null;
    }
    try {
      const { Command } = await import('@tauri-apps/plugin-shell');
      const out = await Command.create('ffmpeg', args).execute();
      return { code: out.code, stdout: out.stdout, stderr: out.stderr };
    } catch (err) {
      console.warn('[native-bridge] ffmpeg failed:', err);
      return null;
    }
  }

  /** Launch-on-login state (desktop only; false elsewhere). */
  async autostartEnabled(): Promise<boolean> {
    if (!this.isDesktop) {
      return false;
    }
    try {
      const mod = await import('@tauri-apps/plugin-autostart');
      return await mod.isEnabled();
    } catch {
      return false;
    }
  }

  async setAutostart(enabled: boolean): Promise<void> {
    if (!this.isDesktop) {
      return;
    }
    const mod = await import('@tauri-apps/plugin-autostart');
    if (enabled) {
      await mod.enable();
    } else {
      await mod.disable();
    }
  }

  /** Active recordings directory (desktop only; null elsewhere). */
  async getRecordingDir(): Promise<{ path: string; isDefault: boolean } | null> {
    if (!this.isDesktop) {
      return null;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<{ path: string; isDefault: boolean }>('recording_dir');
    } catch {
      return null;
    }
  }

  /**
   * Write a finished recording file into the active recordings directory
   * (desktop only). Creates the directory if needed. Returns the absolute
   * path written, or null when unavailable.
   */
  async writeRecordingFile(fileName: string, data: Uint8Array): Promise<string | null> {
    if (!this.isDesktop) {
      return null;
    }
    try {
      const info = await this.getRecordingDir();
      if (!info) {
        return null;
      }
      const fsMod = await import('@tauri-apps/plugin-fs');
      const dir = info.path.replace(/\/+$/, '');
      await fsMod.mkdir(dir, { recursive: true }).catch(() => undefined);
      const full = `${dir}/${fileName}`;
      await fsMod.writeFile(full, data);
      return full;
    } catch (err) {
      console.warn('[native-bridge] writeRecordingFile failed:', err);
      return null;
    }
  }

  /**
   * Point recordings at a user-picked directory: persists the choice and
   * widens the fs plugin scope so writes there succeed (desktop only).
   */
  async setRecordingDir(
    dir: string,
  ): Promise<{ path: string; isDefault: boolean } | null> {
    if (!this.isDesktop) {
      return null;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<{ path: string; isDefault: boolean }>('grant_recording_dir', {
        dir,
      });
    } catch (err) {
      console.warn('[native-bridge] grant_recording_dir failed:', err);
      return null;
    }
  }

  /** Reset recordings to the default directory (desktop only). */
  async resetRecordingDir(): Promise<{ path: string; isDefault: boolean } | null> {
    if (!this.isDesktop) {
      return null;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<{ path: string; isDefault: boolean }>('reset_recording_dir');
    } catch (err) {
      console.warn('[native-bridge] reset_recording_dir failed:', err);
      return null;
    }
  }

  /**
   * Playback URL for a file in the recordings directory via the asset
   * protocol (desktop only; null elsewhere / when unavailable). Recording
   * files live outside app-data, so the generic fileUrl() cannot reach them.
   */
  async recordingFileUrl(fileName: string): Promise<string | null> {
    if (!this.isDesktop) {
      return null;
    }
    try {
      const info = await this.getRecordingDir();
      if (!info) {
        return null;
      }
      return this.mediaFileUrl(`${info.path.replace(/\/+$/, '')}/${fileName}`);
    } catch {
      return null;
    }
  }

  /**
   * Playback URL for a LIBRARY ROW — its own absolute path first, the
   * recordings folder plus a bare file name only as a fallback.
   *
   * A capture is not always directly in the recordings folder: the organizer
   * moves one into `<recordings>/<Show>/`, and every row that keeps the new
   * absolute path (they all do) was still being played from
   * `<recordings>/<fileName>`, which 404s — bench 2026-10-28: every organized
   * capture was unplayable (the LAN tab asked for a path without the show
   * folder and got a 404 → `MEDIA_ELEMENT_ERROR: Format error`). The basename
   * fallback stays for a legacy row (or an OPFS entry) that has no path.
   */
  async recordingRowUrl(row: {
    filePath?: string | null;
    fileName?: string | null;
  }): Promise<string | null> {
    const absolute = (row?.filePath ?? '').trim();
    if (absolute) {
      const url = await this.absoluteFileUrl(absolute);
      if (url) {
        return url;
      }
    }
    const name = (row?.fileName ?? absolute.split(/[\\/]/).pop() ?? '').trim();
    return name ? this.recordingFileUrl(name) : null;
  }

  /**
   * Playback URL for an ABSOLUTE path the shell owns (a music-library song, a
   * capture, a kept podcast episode). Null in a plain browser.
   */
  async absoluteFileUrl(path: string): Promise<string | null> {
    if (!this.isDesktop || !path) {
      return null;
    }
    return this.mediaFileUrl(path);
  }

  /**
   * URL a `<video>`/`<audio>` can actually LOAD for a local file.
   *
   * NOT the asset protocol on Linux: WebKitGTK cannot play media from a
   * registered custom scheme at all — `asset://…` gives the element
   * `MEDIA_ERR_SRC_NOT_SUPPORTED` (probed 2026-10-28 on the kiosk box with a
   * standalone WebKit2GTK page: `asset://` and `file://` both failed, the same
   * mp4 over `http://127.0.0.1` played at readyState 4). So the desktop shell
   * streams local media through its own loopback gateway (`/__lan/asset` is the
   * same asset-scope reader with Range support), and the command answers the
   * base URL for it. Artwork stays on `nativePathUrl`/`asset://` on purpose:
   * `<img>` has no media pipeline and renders fine there.
   *
   * Windows/macOS keep `asset://` when the gateway is off, and a LAN tab keeps
   * the shim's convertFileSrc (already same-origin `/__lan/asset`).
   */
  async mediaFileUrl(path: string): Promise<string | null> {
    if (!this.isDesktop || !path) {
      return null;
    }
    const base = await this.localAssetBase();
    if (base) {
      return `${base}/__lan/asset/${encodeURIComponent(path)}`;
    }
    try {
      const { convertFileSrc } = await import('@tauri-apps/api/core');
      return convertFileSrc(path);
    } catch {
      return null;
    }
  }

  /** Resolved once per session: the shell's loopback gateway, if it has one. */
  private localAssetBasePromise: Promise<string | null> | null = null;

  private localAssetBase(): Promise<string | null> {
    // A LAN tab fakes `__TAURI_INTERNALS__` and would be handed the HOST's
    // loopback base, which is not reachable from the client — the shim's own
    // convertFileSrc is the right answer there.
    if (!this.isDesktop || isLanClient()) {
      return Promise.resolve(null);
    }
    if (!this.localAssetBasePromise) {
      this.localAssetBasePromise = (async () => {
        try {
          const core = await import('@tauri-apps/api/core');
          const base = await core.invoke<string | null>('local_asset_base');
          return typeof base === 'string' && base ? base.replace(/\/+$/, '') : null;
        } catch {
          return null;
        }
      })();
    }
    return this.localAssetBasePromise;
  }

  /**
   * Open an http(s)/mailto link in the user's REAL browser.
   *
   * The webview has no browser chrome: a `target="_blank"` anchor is dropped
   * silently there (the RSS reader's "Read original article" link did
   * nothing), and a plain external anchor navigates the whole app away from
   * the site. The shell hands the validated URL to the OS opener
   * (`open_external_url`); a LAN tab opens it in ITS OWN browser instead —
   * the gateway refuses `open_external_url` so a remote client can never pop
   * a window on the host. Returns false for anything that is not web/mail.
   */
  async openExternal(url: string): Promise<boolean> {
    const target = (url ?? '').trim();
    if (!/^(https?:|mailto:)/i.test(target)) {
      return false;
    }
    if (!this.isNative || isLanClient()) {
      // A browser kiosk has ONE Chromium window under cage, and cage cannot
      // cycle windows: `window.open` there is a window with no chrome, no tab
      // strip and no close button, so the app is gone for good (bench media-box
      // 2026-11-16, an RSS article link). The page goes into the app's OWN
      // viewer instead, which keeps the header, the kiosk bar and Back on
      // screen and the route the link was pressed on in history.
      if (/^https?:/i.test(target) && this.onKioskScreen()) {
        // Full kiosk, one tab: the site takes the WHOLE window (its own origin,
        // no sandbox), and the launcher makes this page the browser's home.
        window.location.assign(target);
        return true;
      }
      window.open(target, '_blank', 'noopener,noreferrer');
      return true;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_external_url', { url: target });
      return true;
    } catch (err) {
      console.warn('[native-bridge] open_external_url failed:', err);
      return false;
    }
  }

  /**
   * True when this page is the box's OWN screen painted by a browser — the
   * kiosk shape, where `cage` shows one window at a time and cannot cycle them.
   * A method (not a bare call) so a test can pin what each shape does without
   * pretending to be a different hostname.
   */
  onKioskScreen(): boolean {
    return isBrowserKiosk();
  }

  /**
   * Show a web page in the app's own browser window — a bar (back / forward /
   * reload / open-in-your-browser / close) above the site itself, inside the
   * app instead of a browser tab.
   *
   * The page is a real third-party origin in its own webview, which the ACL
   * gives NO IPC (`capabilities/browser-chrome.json` covers the bar alone).
   * Desktop only: it pops a window on the HOST desktop, and the gateway refuses
   * the command, so a LAN tab falls back to its own browser.
   * Returns false when the shell cannot do it (LAN, browser build, older
   * shell), which is the caller's cue to `openExternal` instead.
   */
  async openInAppBrowser(url: string): Promise<boolean> {
    const target = (url ?? '').trim();
    if (!/^https?:/i.test(target) || !this.isDesktop || isLanClient()) {
      return false;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('in_app_browser_open', { url: target });
      return true;
    } catch (err) {
      console.warn('[native-bridge] in_app_browser_open failed:', err);
      return false;
    }
  }

  /**
   * Open a streaming service in a chromeless Chromium app window
   * (`--app=<url>`; desktop shell only, never a LAN client — this pops a
   * window on the HOST desktop, and the gateway refuses the command too).
   * The Rust side validates the URL against a streaming-host allow-list
   * before spawning. Returns the launching binary, null when unavailable
   * (not desktop, LAN client, no Chrome, or rejected).
   */
  async openAppWindow(url: string): Promise<string | null> {
    if (!this.isDesktop || isLanClient()) {
      return null;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<string>('open_app_window', { url });
    } catch (err) {
      console.warn('[native-bridge] open_app_window failed:', err);
      return null;
    }
  }

  /**
   * Open a streaming service in its own browser window on the TV (browser
   * kiosk): the app page stays loaded behind it, so voice and the phone remote
   * keep working. Returns the launching binary, null when the shell could not
   * open one (not native, no browser, host refused) — the caller then falls
   * back to navigating its own tab.
   */
  async openStreamingWindow(url: string): Promise<string | null> {
    if (!this.isNative) {
      return null;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<string>('streaming_window_open', { url });
    } catch (err) {
      console.warn('[native-bridge] streaming_window_open failed:', err);
      return null;
    }
  }

  /**
   * Close the streaming window a previous `openStreamingWindow` opened — or,
   * on the desktop shell, the app's own browser window. The phone remote's
   * Home and the voice "home" command call this before going to the app's
   * home page; false when nothing was open.
   */
  async closeStreamingWindow(): Promise<boolean> {
    if (!this.isNative) {
      return false;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return (await invoke<boolean>('streaming_window_close')) === true;
    } catch (err) {
      console.warn('[native-bridge] streaming_window_close failed:', err);
      return false;
    }
  }
}
