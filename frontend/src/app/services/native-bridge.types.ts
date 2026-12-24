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

/** What a backup restore put back (About → Connection & Storage). */
export interface BackupSummary {
  profiles: number;
  favorites: number;
  subscriptions: number;
  schedules: number;
  seriesRules: number;
  recordings: number;
  settings: number;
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

export const EMPTY_EXPLANATION: RecordingExplanation = {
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
