import { Injectable, computed, effect, inject, signal, isDevMode } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom, from, timeout } from 'rxjs';
import { NativeBridgeService } from './native-bridge.service';
import { ProfileService } from './profile.service';
import { isBrowserKiosk, isLanClient } from './platform-info';
import { EnergyVad } from './voice-vad';
import type { Utterance } from './voice-vad';
import { isSleepPhrase, stripWakePhrase, wakeGreeting } from './voice-wake';
import { parseBattleIntent } from './battle-voice.util';
import type { Az511Camera } from '../models/az511.model';
import {
  distanceMiles,
  matchRouteTrip,
  matchRouteTrips,
  parseRouteTrips,
  pathCameras,
} from './az511.util';
import type { RoutePoint, RouteTrip } from './az511.util';

/** Voice preferences are per machine, not per profile: they describe the box. */
function readVoicePref<T extends string | boolean>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`thedorey.voice.${key}`);
    if (raw === null) {
      return fallback;
    }
    return (typeof fallback === 'boolean' ? raw === '1' : raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * The user's OWN choice about a pref, or null when they have never made one.
 *
 * "turned off" and "never pressed the button" are different answers, and a
 * pref that cannot tell them apart leaves a wall-mounted kiosk silent for ever
 * (nobody walks over to a TV to press a mic): see resumeListeningIfItWasOn.
 */
function readVoicePrefChoice(key: string): boolean | null {
  try {
    const raw = localStorage.getItem(`thedorey.voice.${key}`);
    return raw === null ? null : raw === '1';
  } catch {
    return null;
  }
}

function writeVoicePref(key: string, value: string | boolean): void {
  try {
    localStorage.setItem(
      `thedorey.voice.${key}`,
      typeof value === 'boolean' ? (value ? '1' : '0') : value,
    );
  } catch {
    // Private mode / quota: the choice just does not survive a reload.
  }
}

/**
 * A page on the box ITSELF — the browser kiosk — rather than a tab somebody
 * opened from another device. Both are LAN clients (the shim fakes the shell),
 * so the ORIGIN is what tells them apart: a phone's tab is never loopback, and
 * its microphone is in somebody's pocket, not on this TV.
 */
export function isHostOwnPage(hostname: string, lanClient: boolean): boolean {
  return lanClient && (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1');
}

/**
 * Does a page arm the assistant on load?
 *
 * `choice` is the user's own pref: true, false, or null for "never chose". An
 * explicit OFF always wins. An explicit ON arms ANY page, which is what a phone
 * needs — the microphone is in the hand of the person who asked for it, and a
 * pocket device that must be unlocked and pressed before it can hear "Hey
 * Dorey" is not hands-free. The untouched default arms only the box's own page,
 * because the microphone there is in the room the TV is watching, while a tab
 * on somebody else's laptop must never be the reason a microphone opens.
 */
export function shouldArmOnLoad(
  choice: boolean | null,
  hostname: string,
  lanClient: boolean,
): boolean {
  if (choice === false) {
    return false;
  }
  return choice === true || isHostOwnPage(hostname, lanClient);
}

import { carQueryFromArgs, isEmptyCarQuery, refineCarQuery } from './car-followup.util';
import type { CarQuery } from '../models/car-shopper.model';

interface VoiceCommand {
  keywords: string[];
  action: () => void;
  description: string;
}

interface LlmToolCall {
  tool:
    | 'navigate'
    | 'open_url'
    | 'answer'
    | 'wait'
    | 'play_radio'
    | 'search_radio'
    | 'youtube_search'
    | 'youtube_follow'
    | 'twitch_search'
    | 'play_recording'
    | 'check_trip'
    | 'compare_trips'
    | 'car_search'
    | 'kroger_price'
    | 'control_playback';
  args?: {
    /** The grocery item to price — a price only exists AT a store. */
    term?: string;
    route?: string;
    url?: string;
    text?: string;
    action?: string;
    ms?: number;
    station?: string;
    tag?: string;
    country?: string;
    language?: string;
    query?: string;
    title?: string;
    episode?: number;
    /** The saved trip's name, for `check_trip`. */
    name?: string;
    /** Both saved trips, for `compare_trips` — one string the model can write. */
    names?: string;
    // Car shopper (Auto.dev). The plan schema asks for camelCase; a model
    // that answers with snake_case is the same request, so both are legal.
    make?: string;
    model?: string;
    yearMin?: number;
    year_min?: number;
    yearMax?: number;
    year_max?: number;
    priceMax?: number;
    price_max?: number;
    milesMax?: number;
    miles_max?: number;
    state?: string;
    used?: boolean;
  };
}

interface LlmIntentResponse {
  matched: boolean;
  toolCalls?: LlmToolCall[];
  reason?: string;
  /** The model asked instead of acting; the next utterance answers it. */
  ask?: string;
}

/** One earlier exchange, sent with each plan as the conversation's context. */
interface VoiceExchange {
  heard: string;
  said: string;
}

type MicPermissionState = 'granted' | 'denied' | 'prompt' | 'unsupported' | 'unknown';

@Injectable({
  providedIn: 'root'
})
export class VoiceControlService {
  private router = inject(Router);
  private nativeBridge = inject(NativeBridgeService);

  /**
   * Open a streaming service where the screen can come back from.
   *
   * On the browser kiosk the app IS the kiosk window: navigating this tab to a
   * streaming site would unload the app (and its voice and phone-remote
   * listeners), so the shell opens the site in its own Chromium window on the
   * TV and Home closes it again. Anywhere else a new tab is right.
   */
  private openStreamingSite(url: string): void {
    if (this.nativeBridge.onKioskScreen()) {
      void this.nativeBridge.openStreamingWindow(url).then((started) => {
        if (!started) {
          window.location.assign(url);
        }
      });
      return;
    }
    window.open(url, '_blank');
  }
  private recognition: any;
  private isListening = signal(false);
  private isEnabled = signal(false);
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private healthCheckTimer: ReturnType<typeof setInterval> | null = null;
  private restartGuardTimer: ReturnType<typeof setTimeout> | null = null;
  private llmExecutionId = 0;
  /**
   * The last few exchanges, sent with every plan. A follow-up ("the other
   * one", "yes, under thirty thousand") is otherwise indistinguishable from a
   * brand new request. Bounded in count AND in age: a turn from ten minutes
   * ago is not context, it is a different conversation.
   */
  private readonly recentTurns: Array<VoiceExchange & { atMs: number }> = [];
  private readonly maxRecentTurns = 3;
  private readonly historyWindowMs = 5 * 60_000;
  /** The last car search this person made, so "what about under twenty
   *  grand?" refines it instead of asking for every cheap car in the country. */
  private lastCarQuery: CarQuery | null = null;
  private lastCarAtMs = 0;
  /**
   * What this box has SAID in the last few seconds, and until when the
   * microphone is pointed at a speaker rather than a person.
   *
   * The hands-free mic hears the answer it just gave — a kiosk has one speaker
   * and one microphone in the same room — and a transcript of "Yes Derek, how
   * can I help you?" is an utterance like any other, so the assistant answered
   * itself. Frames are dropped while it speaks, and a clip that was already
   * captured is discarded when its words are the words just spoken.
   */
  private readonly spokenRecently: Array<{ text: string; atMs: number }> = [];
  private speakingUntilMs = 0;
  private speakingNow = false;
  /** Local models (first call loads weights) need far longer than the LAN
   *  endpoint; the plan itself is capped separately by llmMaxPlanMs.
   *
   *  This MUST outlast the shell's own interactive budget (180 s,
   *  `THEDOREY_OLLAMA_TIMEOUT_SECS`): the shell's Err is the real failure, and a
   *  tab that gives up FIRST speaks "my local model is not answering" over a
   *  turn that answers seconds later. Measured on media-box (2026-11-18): two turns
   *  logged `ok` in the voice log at 29.7 s and 36.1 s while the page had
   *  already said the model was dead after 25 s. A cold load on a LAN model
   *  host is the normal case here, not a fault. */
  private readonly localLlmTimeoutMs = 200_000;
  private readonly llmMaxPlanMs = 8000;
  /** Push-to-talk: clip cap + the 16 kHz mono PCM the shell transcribes. */
  private readonly pushToTalkMaxMs = 60000;
  private readonly pushToTalkSampleRate = 16000;
  private pushToTalkSession: {
    stream: MediaStream;
    context: AudioContext;
    source: MediaStreamAudioSourceNode;
    processor: ScriptProcessorNode;
    sink: GainNode;
    chunks: Float32Array[];
    startedAt: number;
  } | null = null;
  public isRecordingPushToTalk = signal(false);
  public isTranscribing = signal(false);
  private awaitingUserGesture = false;
  private consecutiveRestarts = 0;
  private readonly maxConsecutiveRestarts = 6;
  private readonly maxBackoffDelayMs = 16000;
  private lastRecognitionError: string | null = null;
  private permissionStatusRef: PermissionStatus | null = null;
  private intentionalRestartPending = false;
  private pendingRecoveryReason: string | null = null;
  private lastRecognitionStartAt = 0;
  private readonly healthCheckIntervalMs = 15000;
  private readonly maxContinuousSessionMs = 120000;
  private readonly staleRestartGuardMs = 2500;
  public listeningStatus = signal<string>('');
  // Last "meaningful" voice event (heard commands, voice actions, errors).
  // Deliberately excludes listening chatter so UI surfaces only what matters.
  public notableStatus = signal<string>('');
  public lastCommand = signal<string>('');
  public recognitionSupported = signal<boolean>(false);
  public secureContext = signal<boolean>(false);
  public originAllowed = signal<boolean>(false);
  public micPermission = signal<MicPermissionState>('unknown');
  public lastErrorCode = signal<string>('none');
  /** Push-to-talk needs the desktop shell (shell-side whisper) and a mic. */
  public pushToTalkAvailable = computed(
    () =>
      this.nativeBridge.isDesktop &&
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia,
  );

  /**
   * Always-on listening needs the same shell whisper + mic as push-to-talk.
   * It replaces Web Speech on the desktop, where the webview has no speech
   * service (and the browser one is cloud-backed anyway).
   */
  public handsFreeAvailable = computed(
    () =>
      this.nativeBridge.isDesktop &&
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia,
  );
  private handsFreeSession: {
    stream: MediaStream;
    context: AudioContext;
    source: MediaStreamAudioSourceNode;
    processor: ScriptProcessorNode;
    sink: GainNode;
    vad: EnergyVad;
    busy: boolean;
  } | null = null;
  public isHandsFree = signal(false);

  /** Wake word ("Hey Dorey") gates commands while the mic is always on. */
  public readonly wakeWordEnabled = signal(readVoicePref<boolean>('wake', true));
  /** True inside the awake window — the overlay is visible exactly then. */
  public readonly isAwake = signal(false);
  /**
   * Who is being answered ("Yes Derek, how can I help you?"). The app shell
   * fills it from the active profile; empty is a real answer and the greeting
   * then omits the name instead of saying "Yes Default".
   */
  public readonly userName = signal('');
  /** Called by the shell whenever the active profile changes. */
  setUserName(name: string | null | undefined): void {
    this.userName.set((name ?? '').trim());
  }
  /** What whisper heard for the last utterance (the overlay's transcript). */
  public readonly lastHeard = signal('');
  /** Chosen synthesiser voice; empty = the OS default. */
  public readonly selectedVoice = signal(readVoicePref<string>('voice', ''));
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly wakeWindowMs = 20_000;

  private readonly commands: VoiceCommand[] = [
    {
      keywords: ['tv', 'iptv'],
      action: () => this.router.navigate(['/iptv']),
      description: 'Navigate to TV'
    },
    {
      keywords: ['radio'],
      action: () => this.router.navigate(['/radio']),
      description: 'Navigate to Radio'
    },
    {
      keywords: ['podcasts', 'podcast'],
      action: () => this.router.navigate(['/podcasts']),
      description: 'Navigate to Podcasts'
    },
    {
      keywords: ['rss', 'feeds', 'news'],
      action: () => this.router.navigate(['/feeds']),
      description: 'Navigate to RSS Feeds'
    },
    {
      keywords: ['media', 'movies', 'videos'],
      action: () => this.router.navigate(['/media']),
      description: 'Navigate to Media'
    },
    // The pages a person actually asks for by name, so the basics never need a
    // model turn: "recordings", "coming up", "music", "cars", "about".
    {
      keywords: ['recordings', 'recording', 'library', 'now playing'],
      action: () => this.router.navigate(['/iptv/recordings']),
      description: 'Open the recordings library'
    },
    {
      keywords: ['guide', 'tv guide', 'channel guide'],
      action: () => this.router.navigate(['/iptv']),
      description: 'Open the TV guide'
    },
    {
      keywords: ['coming up', 'upcoming', 'what is coming up'],
      action: () => this.router.navigate(['/upcoming']),
      description: 'Open Coming up'
    },
    {
      keywords: ['music', 'songs', 'music library'],
      action: () => this.router.navigate(['/music']),
      description: 'Open the music library'
    },
    {
      keywords: ['cars', 'car', 'car shopper'],
      action: () => this.router.navigate(['/cars']),
      description: 'Open the car shopper'
    },
    {
      keywords: ['youtube'],
      action: () => this.router.navigate(['/youtube']),
      description: 'Open YouTube'
    },
    {
      keywords: ['twitch'],
      action: () => this.router.navigate(['/gaming']),
      description: 'Open Twitch'
    },
    {
      keywords: ['about', 'settings'],
      action: () => this.router.navigate(['/about']),
      description: 'Open About'
    },
    {
      keywords: ['pose demo', 'pose detection', 'pose'],
      action: () => this.router.navigate(['/pose-demo']),
      description: 'Open Pose Demo'
    },
    {
      keywords: ['netflix'],
      action: () => this.openStreamingSite('https://www.netflix.com'),
      description: 'Open Netflix'
    },
    {
      keywords: ['paramount', 'paramount plus'],
      action: () => this.openStreamingSite('https://www.paramountplus.com'),
      description: 'Open Paramount Plus'
    },
    {
      keywords: ['pluto', 'pluto tv'],
      action: () => this.openStreamingSite('https://pluto.tv'),
      description: 'Open Pluto TV'
    },
    {
      keywords: ['peacock'],
      action: () => this.openStreamingSite('https://www.peacocktv.com'),
      description: 'Open Peacock'
    },
    {
      keywords: ['hulu'],
      action: () => this.openStreamingSite('https://www.hulu.com'),
      description: 'Open Hulu'
    },
    {
      keywords: ['npr', 'national public radio'],
      action: () => window.open('https://www.npr.org', '_blank'),
      description: 'Open NPR'
    },
    {
      keywords: ['home'],
      action: () => {
        // Home also closes a streaming window open on the TV (or the desktop's
        // in-app browser window), so one word gets back from a streaming site.
        void this.nativeBridge.closeStreamingWindow?.().catch(() => false);
        this.router.navigate(['/']);
      },
      description: 'Go to Home'
    },
    {
      keywords: ['cancel', 'stop', 'never mind'],
      action: () => this.cancelActiveLlmExecution(),
      description: 'Cancel current voice task'
    }
  ];

  constructor() {
    // The shell narrates briefings on its own schedule, so it needs the same
    // spoken voice: push the choice (and the one restored from last time) into
    // its prefs. A browser/LAN tab has no shell and this is a no-op there.
    effect(() => {
      const voice = this.selectedVoice();
      // ?.(): a test double (or an older shell) may not carry this yet; the
      // assistant still speaks, it just does not share its voice with the
      // background narration.
      void this.nativeBridge.setTtsVoicePref?.(voice || null);
    });
    this.refreshDiagnostics();
    this.resumeListeningIfItWasOn();
    this.initializeSpeechRecognition();
    this.ensureHealthCheckTimer();

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          void this.refreshMicPermission();
          this.recoverListeningIfNeeded('visible');
        }
      });
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', () => this.recoverListeningIfNeeded('pageshow'));
      window.addEventListener('focus', () => this.recoverListeningIfNeeded('focus'));
    }

    if (isDevMode() && typeof window !== 'undefined') {
      // Dev/diagnostic seam: lets tooling (e.g. e2e tests) inject a status
      // message without real speech input. Not registered in production.
      window.addEventListener('voice-diagnostic-status', (event) => {
        const detail = (event as CustomEvent<string>).detail;
        if (typeof detail === 'string' && detail.trim()) {
          this.listeningStatus.set(detail);
          this.notableStatus.set(detail);
        }
      });
    }
  }

  private initializeSpeechRecognition(): void {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    this.recognitionSupported.set(!!SpeechRecognition);
    
    if (!SpeechRecognition) {
      // Desktop shells ride the on-box loop instead (mic → whisper → planner),
      // so a missing Web Speech service is normal there, not an error.
      if (!this.handsFreeAvailable()) {
        console.warn('Web Speech API not supported in this browser');
        this.listeningStatus.set('Speech recognition not supported');
        this.notableStatus.set('Speech recognition not supported');
      }
      return;
    }

    this.recognition = new SpeechRecognition();
    this.recognition.continuous = true;
    this.recognition.interimResults = false;
    this.recognition.lang = 'en-US';

    this.recognition.onstart = () => {
      console.log('[Voice] onstart');
      this.lastRecognitionError = null;
      this.lastErrorCode.set('none');
      this.lastRecognitionStartAt = Date.now();
      this.isListening.set(true);
      if (this.pendingRecoveryReason) {
        this.listeningStatus.set(`♻️ Mic auto-recovered (${this.pendingRecoveryReason}). Listening...`);
        this.pendingRecoveryReason = null;
      } else {
        this.listeningStatus.set('🎤 Listening...');
      }
    };

    this.recognition.onaudiostart = () => console.log('[Voice] onaudiostart - mic opened');
    this.recognition.onsoundstart = () => console.log('[Voice] onsoundstart - sound detected');
    this.recognition.onspeechstart = () => {
      console.log('[Voice] onspeechstart - speech detected!');
      this.listeningStatus.set('🎤 Hearing you...');
    };
    this.recognition.onspeechend = () => console.log('[Voice] onspeechend');
    this.recognition.onaudioend = () => console.log('[Voice] onaudioend');

    this.recognition.onend = () => {
      console.log('[Voice] onend');
      this.isListening.set(false);
      this.clearRestartGuard();

      if (!this.isEnabled()) {
        this.listeningStatus.set('Voice control off');
        return;
      }

      if (this.intentionalRestartPending) {
        this.intentionalRestartPending = false;
        this.scheduleRestart(150);
        return;
      }

      if (this.lastRecognitionError === 'no-speech') {
        // Silence timeout is normal; keep listening without counting toward failure threshold.
        this.scheduleRestart(500);
        return;
      }

      if (this.lastRecognitionError === 'network') {
        // Network errors often indicate blocked speech service, not a broken microphone.
        this.consecutiveRestarts++;
        const backoffMs = Math.min(2000 * Math.pow(2, this.consecutiveRestarts - 1), 60000);
        if (this.isLikelyLinuxChromium()) {
          this.listeningStatus.set('⚠️ Voice error: network. Debian Chromium often lacks Web Speech backend; use Google Chrome for voice input.');
        } else {
          this.listeningStatus.set('⚠️ Voice error: network. Check internet/DNS/firewall on kiosk.');
        }
        this.notableStatus.set(this.listeningStatus());
        this.scheduleRestart(backoffMs);
        return;
      }

      // Don't double-count: onerror for no-speech already set status; onend always fires after
      // Only increment restart counter here (single source of truth)
      this.consecutiveRestarts++;
      if (this.consecutiveRestarts > this.maxConsecutiveRestarts) {
        console.warn('[Voice] Max consecutive restarts reached');
        this.listeningStatus.set('⚠️ Mic not capturing audio. Check mic permissions/hardware.');
        this.notableStatus.set(this.listeningStatus());
        this.isEnabled.set(false);
        return;
      }

      const backoffMs = Math.min(1000 * Math.pow(2, this.consecutiveRestarts - 1), this.maxBackoffDelayMs);
      this.scheduleRestart(backoffMs);
    };

    this.recognition.onerror = (event: any) => {
      console.error('[Voice] onerror:', event.error);
      this.lastRecognitionError = event?.error ?? 'unknown';
      this.lastErrorCode.set(this.lastRecognitionError ?? 'unknown');

      if (!this.isEnabled()) return;

      if (event?.error === 'not-allowed' || event?.error === 'service-not-allowed') {
        if (!this.isVoiceRecognitionAllowedOnCurrentOrigin()) {
          this.listeningStatus.set('🚫 Voice blocked: use HTTPS or localhost origin for microphone access.');
        } else {
          this.listeningStatus.set('🚫 Mic blocked. Allow microphone permission, then click Voice again.');
        }
        this.notableStatus.set(this.listeningStatus());
        this.consecutiveRestarts = this.maxConsecutiveRestarts + 1; // prevent onend from restarting
        this.isEnabled.set(false);
        if (this.isVoiceRecognitionAllowedOnCurrentOrigin()) {
          this.bindOneTimeGestureRetry();
        }
        return;
      }

      if (event?.error === 'audio-capture') {
        this.listeningStatus.set('⚠️ No mic found. Check audio hardware.');
        this.notableStatus.set(this.listeningStatus());
        this.consecutiveRestarts = this.maxConsecutiveRestarts + 1;
        this.isEnabled.set(false);
        return;
      }

      if (event?.error === 'no-speech') {
        // Expected: silence timeout. onend will fire after and schedule restart.
        this.listeningStatus.set('🎤 No speech detected. Still listening...');
        return;
      }

      // For other errors (network, etc), onend will fire and restart
      this.listeningStatus.set(`⚠️ Voice error: ${event.error}`);
      this.notableStatus.set(this.listeningStatus());
    };

    this.recognition.onresult = (event: any) => {
      let transcript = '';
      let hasFinalResult = false;
      let interimTranscript = '';

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const resultTranscript = result?.[0]?.transcript ?? '';
        
        if (result?.isFinal) {
          hasFinalResult = true;
          transcript += resultTranscript;
        } else {
          interimTranscript += resultTranscript;
        }
      }

      console.log(`[Voice] onresult: final=${hasFinalResult}, transcript="${transcript}", interim="${interimTranscript}"`);

      if (hasFinalResult && transcript.trim().length > 0) {
        console.log(`[Voice] Processing final transcript: "${transcript}"`);
        this.consecutiveRestarts = 0;
        this.processCommand(transcript);
      }
    };
  }

  private processCommand(transcript: string): void {
    // Whisper punctuates what it hears: "go home." is the same command as "go
    // home", and the navigation table matches whole words, so a trailing stop
    // sent a plain page change to the planner — 60 s of the one model slot on a
    // busy box (bench 2026-11-19).
    const normalized = transcript.toLowerCase().trim().replace(/[.,!?;:]+$/, '');
    // The browser's own recogniser captures the speakers too, so the same two
    // guards apply here: an answer just spoken is not a command.
    if (this.handsFreeAvailable() && (this.isSpeaking() || this.echoesOwnVoice(normalized))) {
      return;
    }
    console.log(`[Voice] processCommand: normalized="${normalized}"`);
    // On the drive, the room owns the scoreboard: a battle question is answered
    // by the page that can see it, not by the planner. The wake word was
    // stripped already, so these are the words addressed to the assistant.
    if (this.router.url.startsWith('/drive') && parseBattleIntent(normalized) !== 'unknown') {
      window.dispatchEvent(
        new CustomEvent('voice-battle-question', { detail: { transcript: normalized } }),
      );
      this.listeningStatus.set(`Battle: “${normalized}”`);
      this.notableStatus.set(this.listeningStatus());
      return;
    }
    this.lastCommand.set(normalized);
    this.listeningStatus.set(`Heard: "${normalized}"`);
    this.notableStatus.set(this.listeningStatus());

    if (this.tryHandlePoseCoachCommand(normalized)) {
      return;
    }

    if (this.tryHandleMediaPlayCommand(normalized)) {
      return;
    }

    if (this.tryHandleRadioCommand(normalized)) {
      return;
    }

    // "Find cars with a crew cab" is a question about the cars already on this
    // machine, not an Auto.dev lookup — and on the watch table a bare phrase IS
    // the question, which is all a TV's dictation box can give a remote.
    if (this.tryHandleCarAttributeCommand(normalized)) {
      return;
    }

    // Pause and resume answer HERE, with no model turn: on a box whose model is
    // busy with a recording pass a spoken "pause" must not cost minutes.
    if (this.tryHandlePlaybackCommand(normalized)) {
      return;
    }

    // Navigation matches the WHOLE phrase, never a substring: "play the news
    // podcast" used to hit the 'news' keyword and leave the podcasts page for
    // the feeds page.
    const command = this.matchCommand(normalized);
    if (command) {
      console.log(`[Voice] ✓ Command matched: ${command.description}`);
      command.action();
      return;
    }

    // Room noise is not a command: the kiosk's own microphone hears a laugh or
    // a chair and whisper writes down "nice" or a bare letter, and each one
    // used to buy a WHOLE model turn — minutes of the only slot, with the next
    // real command queued behind it. Only when nothing above matched, so
    // "pause" and "jazz" are untouched.
    if (!this.worthAModelTurn(normalized)) {
      this.listeningStatus.set(`Heard: "${normalized}" — not a command`);
      this.notableStatus.set(this.listeningStatus());
      return;
    }

    if (this.isSmallTalk(normalized)) {
      const reply = 'Any time.';
      this.listeningStatus.set(`Answer: ${reply}`);
      this.notableStatus.set(this.listeningStatus());
      this.speakText(reply);
      return;
    }

    console.log(`[Voice] No match for: "${normalized}"`);
    void this.handleLlmIntent(normalized);
  }

  /**
   * Pause/resume by voice, with no model turn.
   *
   * The shell applies the action to every live media element, exactly as the
   * planner's `control_playback` tool does, so one path drives radio, podcasts,
   * IPTV and recordings. `stop` is deliberately NOT here: this service's table
   * has meant "cancel the voice task" for it since the first build, and a
   * phrase that silently changed meaning is worse than one that still asks.
   */
  private tryHandlePlaybackCommand(normalized: string): boolean {
    const cleaned = normalized
      .replace(/^(?:please\s+)?/, '')
      .replace(/\s+(?:please|now)$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const match = /^(pause|resume|unpause|play)(?:\s+(?:playback|playing))?$/.exec(cleaned);
    if (!match) {
      return false;
    }
    const action = match[1] === 'pause' ? 'pause' : 'resume';
    window.dispatchEvent(new CustomEvent('voice-playback-command', { detail: { action } }));
    this.listeningStatus.set(`Voice action: ${action}`);
    this.notableStatus.set(this.listeningStatus());
    return true;
  }

  /**
   * The navigation/browser table, matched on the whole phrase once the filler is
   * stripped: "open radio", "go to my recordings" and a bare "radio" all land,
   * while a sentence the planner should answer is left to it instead of being
   * sent somewhere by one word inside it.
   */
  private matchCommand(normalized: string): VoiceCommand | null {
    const stripped = normalized
      .replace(/^(?:please\s+)?/, '')
      .replace(
        /^(?:open|go\s+to|goto|show|show\s+me|take\s+me\s+to|switch\s+to|bring\s+up)\s+/,
        '',
      )
      .replace(/^(?:the|my|a)\s+/, '')
      .replace(/\s+(?:page|screen|tab)$/, '')
      .replace(/\s+(?:please|now)$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    // A short phrase NAMING the page ("watch tv", "iptv guide") is a press; a
    // sentence is not, so more than three words goes to the planner instead of
    // being torn apart for one word inside it.
    const words = stripped.split(' ').filter(Boolean);
    if (!words.length || words.length > 3) {
      return null;
    }
    const phrase = ` ${words.join(' ')} `;
    return (
      this.commands.find((command) =>
        command.keywords.some((keyword) => phrase.includes(` ${keyword} `)),
      ) ?? null
    );
  }

  /**
   * Is this utterance worth the model at all?
   *
   * A single short word, or one of the sounds whisper reliably produces from a
   * room, is not a command. Anything the parsers and the navigation table
   * already answered never reaches here, so this only decides whether the
   * PLANNER is asked — and on a six-core box that is minutes of the one model
   * slot, which is exactly what a real command would then wait behind.
   */
  private worthAModelTurn(normalized: string): boolean {
    const words = normalized.split(' ').filter(Boolean);
    if (words.length !== 1) {
      return words.length > 1;
    }
    const only = words[0].replace(/[^a-z0-9]/g, '');
    // "jazz", "camry", "movies" are real asks; "s", "ok" and "hm" are not.
    if (only.length <= 3) {
      return false;
    }
    const noise = new Set([
      'nice', 'yeah', 'yep', 'okay', 'thanks', 'thank', 'hello', 'there',
      'hmm', 'huh', 'um', 'uh', 'wow', 'cool', 'right', 'sure', 'sorry',
    ]);
    return !noise.has(only);
  }

  /**
   * "Find cars with a crew cab" asks the WATCH TABLE a question; it is not a
   * listing search. The words go to `/cars`, where every one is matched against
   * what this machine already knows about each car — the listing's own fields,
   * the free VIN decode, the documents, the picture read. No lookup, no model
   * turn, and no keyboard: a TV's remote can only dictate.
   *
   * Two shapes reach it. Off the page the sentence has to name a car and say
   * what it wants ("cars that say tow package"), because a bare phrase there is
   * a question the planner answers better. ON the watch table a bare phrase is
   * taken as the words to look for — that is the whole point of a dictation box
   * on a screen with no keyboard — unless it is itself a question or a command
   * (a word list below), which the parsers and the planner already answer.
   */
  private tryHandleCarAttributeCommand(normalized: string): boolean {
    if (typeof window === 'undefined') {
      return false;
    }
    const onCars = this.router.url.startsWith('/cars');
    const named = /\b(?:cars?|trucks?|suvs?|vehicles?)\b/.test(normalized);
    const ask = /\b(?:with|having|matching|mentioning|that\s+(?:have|has|say|says|mention|mentions|match|matches))\b/.exec(
      normalized,
    );
    let words = '';
    if (named && ask) {
      words = normalized.slice((ask.index ?? 0) + ask[0].length);
    } else if (onCars) {
      // A question, or a command another parser owns, is not a search.
      if (
        /\b(?:what|who|why|when|where|which|how|is|are|does|do|can|could|will|would|should|tell|open|play|pause|stop|say)\b/.test(
          normalized,
        )
      ) {
        return false;
      }
      words = normalized;
    } else {
      return false;
    }
    words = words
      .replace(/^(?:please\s+)?(?:find|show|search(?:\s+for)?|look\s+for)\s+(?:me\s+)?/, '')
      .replace(/^(?:a|an|the)\s+/, '')
      .replace(/\b(?:please|for me|now)\b/g, ' ')
      .replace(/[.?!,;]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    // A sentence is a conversation, not a search: the box takes WORDS.
    if (!words || words.split(' ').length > 6 || words.length > 60) {
      return false;
    }
    if (onCars) {
      window.dispatchEvent(
        new CustomEvent('voice-car-attribute', {
          detail: { text: words, transcript: normalized },
        }),
      );
    } else {
      const navigation = this.router.navigate(['/cars'], { queryParams: { q: words } }) as
        | Promise<unknown>
        | undefined;
      void navigation?.catch(() => undefined);
    }
    this.listeningStatus.set(`Voice action: cars matching “${words}”`);
    this.notableStatus.set(this.listeningStatus());
    return true;
  }

  private tryHandlePoseCoachCommand(normalizedTranscript: string): boolean {
    if (!this.router.url.startsWith('/pose-demo')) {
      return false;
    }

    let mode: 'boxing' | 'dance' | 'yoga' | null = null;

    if (/(?:switch|change|set|use|start|enable)?\s*(?:to\s+)?(?:boxing|boxing mode|box)/i.test(normalizedTranscript)) {
      mode = 'boxing';
    } else if (/(?:switch|change|set|use|start|enable)?\s*(?:to\s+)?(?:dancing|dance|dance mode)/i.test(normalizedTranscript)) {
      mode = 'dance';
    } else if (/(?:switch|change|set|use|start|enable)?\s*(?:to\s+)?(?:yoga|yoga mode)/i.test(normalizedTranscript)) {
      mode = 'yoga';
    }

    if (!mode || typeof window === 'undefined') {
      return false;
    }

    window.dispatchEvent(new CustomEvent('voice-pose-coach-command', {
      detail: {
        mode,
        transcript: normalizedTranscript,
      }
    }));

    this.listeningStatus.set(`Voice action: switch pose coach to ${mode}`);
    this.notableStatus.set(this.listeningStatus());
    return true;
  }

  /**
   * Small talk is not a command, and the model answered it with an ACTION:
   * bench 2026-11-12 on media-box, "thank you" planned `navigate /`, which moved
   * the screen away from whatever the person was watching. A courtesy gets a
   * courtesy, and it never costs a model turn.
   */
  private isSmallTalk(normalized: string): boolean {
    const words = normalized
      .replace(/['\u2019]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean);
    if (words.length === 0 || words.length > 5) {
      return false;
    }
    const padded = ` ${words.join(' ')} `;
    return [
      ' thank you ',
      ' thanks ',
      ' thanks a lot ',
      ' many thanks ',
      ' cheers ',
      ' never mind ',
      ' nevermind ',
      ' that s all ',
      ' that is all ',
      ' that s it ',
      ' good job ',
      ' nice work ',
      ' you re the best ',
      ' ok thanks ',
      ' okay thanks ',
    ].some((phrase) => padded.includes(phrase));
  }

  /**
   * The screens a spoken "open X" may go to. A model invents paths out of the
   * sentence it was given — bench 2026-11-12: "show me the guide" planned
   * `/iptv/go to /guide` — and the router takes any string that starts with a
   * slash, so an unchecked route is a blank page.
   */
  private isKnownVoiceRoute(route: string): boolean {
    const clean = route.split('?')[0]?.replace(/\/+$/, '') || '/';
    return [
      '/',
      '/radio',
      '/iptv',
      '/iptv/recordings',
      '/upcoming',
      '/gaming',
      '/podcasts',
      '/podcasts/subscribed',
      '/feeds',
      '/subscriptions',
      '/media',
      '/music',
      '/about',
      '/entities',
      '/remote',
    ].includes(clean === '' ? '/' : clean);
  }

  /** What the assistant SAYS when it heard words but no action it can take. */
  /**
   * The profile a spoken per-profile write belongs to.
   *
   * The voice service holds no store handle, so it reads the pick the profile
   * picker wrote — the same number the YouTube page sends with a follow. No
   * pick (a plain browser) means the shell's own default.
   */
  private activeProfileId(): number | null {
    try {
      const stored = Number(localStorage.getItem(ProfileService.ACTIVE_KEY));
      return Number.isFinite(stored) && stored > 0 ? stored : null;
    } catch {
      return null;
    }
  }

  private noActionHeard(): void {
    const reply =
      'I did not catch an action there. Try “open radio”, “play jazz” or “pause”.';
    this.listeningStatus.set(reply);
    this.notableStatus.set(reply);
    this.speakText(reply);
  }

  private tryHandleMediaPlayCommand(normalizedTranscript: string): boolean {
    // The library plays recordings too, and there "play the last Duck Dynasty"
    // is not a radio station: bench 2026-11-12 planned `search_radio` for it on
    // /iptv/recordings and navigated away from the page being watched.
    const onLibrary = this.router.url.startsWith('/iptv/recordings');
    if (!this.router.url.startsWith('/media') && !onLibrary) {
      return false;
    }

    const match = normalizedTranscript.match(/^(?:please\s+)?(?:play|watch|open)\s+(.+)$/i);
    if (!match) {
      return false;
    }

    const rawTitle = match[1]?.trim();
    if (!rawTitle) {
      return false;
    }

    let title = rawTitle
      .replace(/^the\s+(?:last|latest|newest)\s+/i, '')
      .replace(/^the\s+show\s+/i, '')
      .replace(/^show\s+/i, '')
      .replace(/[.!?]+$/g, '')
      .trim();

    let episodeNumber: number | null = null;
    const episodeOfMatch = title.match(/^(?:episode|ep)\s*(\d+)\s+of\s+(.+)$/i);
    if (episodeOfMatch) {
      episodeNumber = Number(episodeOfMatch[1]);
      title = (episodeOfMatch[2] ?? '').trim();
    } else {
      const titleEpisodeMatch = title.match(/^(.+?)\s+(?:episode|ep)\s*(\d+)$/i);
      if (titleEpisodeMatch) {
        episodeNumber = Number(titleEpisodeMatch[2]);
        title = (titleEpisodeMatch[1] ?? '').trim();
      }
    }

    if (episodeNumber != null && (!Number.isFinite(episodeNumber) || episodeNumber < 1)) {
      episodeNumber = null;
    }

    if (!title) {
      return false;
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('voice-play-media-show', {
        detail: {
          title,
          episodeNumber,
          transcript: normalizedTranscript
        }
      }));
      this.listeningStatus.set(
        episodeNumber
          ? `Voice action: play episode ${episodeNumber} of "${title}"`
          : `Voice action: play "${title}"`
      );
      this.notableStatus.set(this.listeningStatus());
      return true;
    }

    return false;
  }

  private tryHandleRadioCommand(normalizedTranscript: string): boolean {
    if (!this.router.url.startsWith('/radio')) {
      return false;
    }

    let action: 'play' | 'filter_tag' | 'filter_language' | 'filter_country' | 'search' | 'clear_filters' | null = null;
    let value = '';

    const clearMatch = normalizedTranscript.match(/^(?:clear|reset)\s+(?:radio\s+)?(?:filters|filter)$/i);
    if (clearMatch) {
      action = 'clear_filters';
    }

    if (!action) {
      const playMatch = normalizedTranscript.match(/^(?:please\s+)?(?:play|tune\s+to|listen\s+to)\s+(.+)$/i);
      if (playMatch) {
        action = 'play';
        value = (playMatch[1] ?? '').trim();
      }
    }

    if (!action) {
      const tagMatch = normalizedTranscript.match(/^(?:filter\s+(?:by\s+)?)?(?:tag|genre)\s+(.+)$/i)
        || normalizedTranscript.match(/^filter\s+by\s+(.+)$/i);
      if (tagMatch) {
        action = 'filter_tag';
        value = (tagMatch[1] ?? '').trim();
      }
    }

    if (!action) {
      const languageMatch = normalizedTranscript.match(/^(?:filter\s+(?:by\s+)?)?language\s+(.+)$/i);
      if (languageMatch) {
        action = 'filter_language';
        value = (languageMatch[1] ?? '').trim();
      }
    }

    if (!action) {
      const countryMatch = normalizedTranscript.match(/^(?:filter\s+(?:by\s+)?)?country\s+(.+)$/i);
      if (countryMatch) {
        action = 'filter_country';
        value = (countryMatch[1] ?? '').trim();
      }
    }

    if (!action) {
      const searchMatch = normalizedTranscript.match(/^(?:search\s+(?:for\s+)?)\s*(.+)$/i);
      if (searchMatch) {
        action = 'search';
        value = (searchMatch[1] ?? '').trim();
      }
    }

    if (!action) {
      return false;
    }

    if (typeof window === 'undefined') {
      return false;
    }

    window.dispatchEvent(new CustomEvent('voice-radio-command', {
      detail: {
        action,
        value,
        transcript: normalizedTranscript
      }
    }));

    if (action === 'clear_filters') {
      this.listeningStatus.set('Voice action: clear radio filters');
    } else if (action === 'play') {
      this.listeningStatus.set(`Voice action: play station "${value}"`);
    } else {
      this.listeningStatus.set(`Voice action: ${action.replace('_', ' ')} "${value}"`);
    }
    this.notableStatus.set(this.listeningStatus());

    return true;
  }

  /** The turns worth sending: recent, and never more than a few. */
  private historyForPlanner(): VoiceExchange[] {
    const cutoff = Date.now() - this.historyWindowMs;
    return this.recentTurns
      .filter((turn) => turn.atMs >= cutoff)
      .slice(-this.maxRecentTurns)
      .map((turn) => ({ heard: turn.heard, said: turn.said }));
  }

  private noteTurn(heard: string, said: string): void {
    this.recentTurns.push({
      heard: heard.trim().slice(0, 200),
      said: said.trim().slice(0, 200),
      atMs: Date.now(),
    });
    while (this.recentTurns.length > this.maxRecentTurns) {
      this.recentTurns.shift();
    }
  }

  /** What the assistant did, in words the NEXT plan can read. */
  private describePlan(intent: LlmIntentResponse): string {
    const calls = intent.toolCalls ?? [];
    if (!calls.length) return intent.reason?.trim() || 'answered without acting';
    return calls
      .map((call) => {
        const args = call.args ?? {};
        const json = JSON.stringify(args);
        return `${call.tool}${json === '{}' ? '' : ` ${json}`}`;
      })
      .join('; ');
  }

  private async handleLlmIntent(transcript: string): Promise<void> {
    const executionId = ++this.llmExecutionId;

    try {
      const intent = await this.requestLlmIntent(transcript);

      if (executionId !== this.llmExecutionId) {
        return;
      }

      if (!intent?.matched) {
        this.noActionHeard();
        return;
      }

      // A question IS the assistant's turn: say it and keep the context, so
      // the next utterance answers THIS request rather than starting a new
      // one. That is what makes a spoken search a conversation.
      const question = (intent.ask ?? '').trim();
      if (question) {
        // A question can HOLD a request. The planner is told to include the
        // partial `car_search` beside its question, so "what is your budget?"
        // remembers the Camry and the answer refines THAT search — a 3B model
        // otherwise re-emits only the budget and the car is lost (measured on
        // media-box 2026-11-12: `{"priceMax":{"$":"20000"}}` alone). Holding
        // it spends nothing: the search is not executed while asking.
        const held = (intent.toolCalls ?? []).find((call) => call.tool === 'car_search');
        if (held) {
          this.lastCarQuery = carQueryFromArgs(held.args);
          this.lastCarAtMs = Date.now();
        }
        this.noteTurn(transcript, `asked: ${question}`);
        this.listeningStatus.set(`Answer: ${question}`);
        this.notableStatus.set(this.listeningStatus());
        this.speakText(question);
        return;
      }

      this.noteTurn(transcript, this.describePlan(intent));
      await this.executeLlmToolPlan(intent, executionId, transcript);
    } catch (error) {
      console.warn('LLM voice intent unavailable:', error);
      // Name the reason when there is one: "the model is not answering" is a
      // CLAIM, and a 500 from a model that answered badly reads as a dead box.
      // Bounded, so a stack trace is never read aloud.
      const reason =
        error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      const short = reason.replace(/\s+/g, ' ').trim().slice(0, 110);
      const reply = short
        ? `The local model did not answer that — ${short}. The simple commands still work.`
        : 'My local model is not answering, so only the simple commands work right now.';
      this.listeningStatus.set(reply);
      this.notableStatus.set(reply);
      this.speakText(reply);
    }
  }

  /**
   * Ask for a plan from the LOCAL Ollama model through the native bridge (no
   * network, no API key) — the retired `/api/voice/intent` endpoint is gone.
   * The plan's tools are executed through the same DOM events the regex
   * parsers use, so the model can only do things the app already exposes.
   */
  private async requestLlmIntent(transcript: string): Promise<LlmIntentResponse> {
    if (this.nativeBridge.isDesktop) {
      const plan = await firstValueFrom(
        from(
          this.nativeBridge.ollamaVoiceIntent(
            transcript,
            this.router.url,
            undefined,
            this.historyForPlanner(),
          )
        ).pipe(timeout(this.localLlmTimeoutMs))
      );
      return {
        matched: plan?.matched ?? false,
        toolCalls: (plan?.toolCalls ?? []).map((call) => ({
          tool: call.tool as LlmToolCall['tool'],
          args: call.args ?? {},
        })),
        reason: plan?.reason ?? undefined,
        ask: plan?.ask ?? undefined,
      };
    }
    // Outside the desktop shell there is no model to ask: match nothing and
    // let the deterministic parsers (already tried) be the whole story.
    return { matched: false, toolCalls: [] };
  }

  /** The map's saved trips: the box's copy first, this browser's as the fallback. */
  private async loadRouteTrips(): Promise<RouteTrip[]> {
    const stored = await Promise.resolve(this.nativeBridge.az511TripsGet()).catch(() => null);
    const trips = parseRouteTrips(stored ?? null);
    if (trips.length) return trips;
    try {
      return parseRouteTrips(localStorage.getItem('thedorey.az511.routes'));
    } catch {
      return [];
    }
  }

  /**
   * One trip's corridor, measured exactly as the map measures it.
   *
   * `null` means the trip has no START (it was saved before starts were kept),
   * which is a question for a person rather than a distance to invent.
   */
  private async measureRouteTrip(
    trip: RouteTrip,
    feed: Az511Camera[],
  ): Promise<{ miles: number; cameras: number } | null> {
    if (trip.fromLat === undefined || trip.fromLon === undefined) return null;
    const from: RoutePoint = { lat: trip.fromLat, lon: trip.fromLon };
    const to: RoutePoint = { lat: trip.toLat, lon: trip.toLon };
    let points: RoutePoint[] = [from, to];
    let miles = distanceMiles(from.lat, from.lon, to.lat, to.lon);
    if (trip.roads) {
      const road = await Promise.resolve(
        this.nativeBridge.az511Route(from.lat, from.lon, to.lat, to.lon),
      ).catch(() => null);
      if (road && Array.isArray(road.points) && road.points.length >= 2) {
        points = road.points.map(([lat, lon]) => ({ lat, lon }));
        if (road.miles > 0.1) miles = road.miles;
      }
    }
    const found = pathCameras(feed, points, {
      miles: trip.miles,
      limit: Number.MAX_SAFE_INTEGER,
    });
    return { miles, cameras: found.length };
  }

  /**
   * Write a check's answer onto the trip that was measured.
   *
   * One writer for every spoken check: the dashboard chip and the trip row read
   * these fields, so a check only the assistant knew about would leave both
   * quoting an older drive.
   */
  private async noteTripCheck(
    trips: RouteTrip[],
    trip: RouteTrip,
    measured: { miles: number; cameras: number },
  ): Promise<RouteTrip[]> {
    const updated = trips.map((row) =>
      row.name === trip.name
        ? {
            ...row,
            lastMiles: Math.round(measured.miles),
            lastCameras: measured.cameras,
            lastCheckedMs: Date.now(),
          }
        : row,
    );
    const json = JSON.stringify(updated);
    try {
      localStorage.setItem('thedorey.az511.routes', json);
    } catch {
      // The box copy below is the one that matters.
    }
    await Promise.resolve(this.nativeBridge.az511TripsSet(json)).catch(() => false);
    return updated;
  }

  /** The camera feed, or the sentence to speak when there is nothing to count. */
  private async routeCameraFeed(): Promise<Az511Camera[] | string> {
    let feed: Awaited<ReturnType<NativeBridgeService['az511Cameras']>> = null;
    try {
      feed = await this.nativeBridge.az511Cameras();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const cameras = feed ?? [];
    return cameras.length
      ? cameras
      : 'The AZ 511 camera feed answered nothing, so there is nothing to count.';
  }

  private async executeLlmToolPlan(
    intent: LlmIntentResponse,
    executionId: number,
    transcript: string,
  ): Promise<void> {
    const toolCalls = Array.isArray(intent.toolCalls) ? intent.toolCalls : [];
    if (toolCalls.length === 0) {
      this.noActionHeard();
      return;
    }

    const startedAt = Date.now();
    for (const call of toolCalls) {
      if (executionId !== this.llmExecutionId) {
        return;
      }
      if (Date.now() - startedAt > this.llmMaxPlanMs) {
        this.listeningStatus.set('Voice task timed out');
        this.notableStatus.set(this.listeningStatus());
        return;
      }

      const args = call.args ?? {};
      switch (call.tool) {
        case 'navigate': {
          const route = (args.route ?? '').trim();
          if (!this.isKnownVoiceRoute(route)) {
            const reply = "I don't have a screen called that.";
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          await this.router.navigate([route]);
          this.listeningStatus.set(`Voice action: open ${route}`);
          this.notableStatus.set(this.listeningStatus());
          break;
        }
        case 'open_url': {
          const url = (args.url ?? '').trim();
          if (url.startsWith('http://') || url.startsWith('https://')) {
            window.open(url, '_blank');
            this.listeningStatus.set(`Voice action: open ${url}`);
            this.notableStatus.set(this.listeningStatus());
          }
          break;
        }
        case 'answer': {
          const text = (args.text ?? '').trim();
          if (text) {
            this.listeningStatus.set(`Answer: ${text}`);
            this.notableStatus.set(this.listeningStatus());
            this.speakText(text);
          }
          break;
        }
        case 'wait': {
          const ms = Number(args.ms ?? 0);
          if (Number.isFinite(ms) && ms >= 200 && ms <= 3000) {
            await this.sleep(ms);
          }
          break;
        }
        case 'control_playback': {
          const action = (args.action ?? '').trim().toLowerCase();
          const allowed = [
            'pause',
            'resume',
            'stop',
            'volume_up',
            'volume_down',
            'mute',
            'unmute',
          ];
          if (allowed.includes(action)) {
            // Act on whatever media element is live; the shell listens for
            // this and applies it to every playing audio/video element, so
            // radio, podcasts, IPTV and recordings all obey one tool.
            window.dispatchEvent(
              new CustomEvent('voice-playback-command', { detail: { action } }),
            );
            this.listeningStatus.set(`Voice action: ${action.replace('_', ' ')}`);
            this.notableStatus.set(this.listeningStatus());
          }
          break;
        }
        case 'kroger_price': {
          // A grocery price is a fact about ONE store, so the store the person
          // picked on the Grocery page is what this prices at — the page's own
          // saved record, so a spoken question needs no second choice. Without
          // one, the answer is that store, not a guess at a shop.
          const rawTerm = args.term ?? args.query;
          const term = typeof rawTerm === 'string' ? rawTerm.trim() : '';
          if (term.length < 3) {
            const question = 'What should I price at the store?';
            this.noteTurn(transcript, `asked: ${question}`);
            this.listeningStatus.set(`Answer: ${question}`);
            this.notableStatus.set(this.listeningStatus());
            this.speakText(question);
            break;
          }
          const saved = (() => {
            try {
              return JSON.parse(localStorage.getItem('thedorey.grocery') ?? 'null') as {
                store?: { locationId?: string; name?: string } | null;
              } | null;
            } catch {
              return null;
            }
          })();
          const storeId = saved?.store?.locationId?.trim();
          if (!storeId) {
            const reply =
              'Pick a store on the Grocery page first — a price only exists at one store.';
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          const shelf = await this.nativeBridge.krogerProducts(term, storeId, false);
          const cheapest = shelf?.products
            .filter((row) => (row.promo ?? row.regular) !== null)
            .sort((a, b) => (a.promo ?? a.regular ?? 0) - (b.promo ?? b.regular ?? 0))[0];
          const reply = shelf
            ? shelf.products.length === 0
              ? (shelf.note ?? `Nothing for ${term} at that store.`)
              : cheapest
                ? `${cheapest.description}${cheapest.size ? ` (${cheapest.size})` : ''} is $${(
                    cheapest.promo ?? cheapest.regular ?? 0
                  ).toFixed(2)} at ${saved?.store?.name ?? 'the store'}${
                    cheapest.promo !== null ? ' — on offer' : ''
                  }.`
                : `${shelf.products.length} rows for ${term}, none of them priced.`
            : (this.nativeBridge.lastKrogerError ?? 'I could not reach the grocery store.');
          this.listeningStatus.set(reply);
          this.notableStatus.set(reply);
          this.speakText(reply);
          if (shelf?.products.length && !this.router.url.startsWith('/grocery')) {
            void this.router.navigateByUrl('/grocery');
          }
          break;
        }
        case 'car_search': {
          // One Auto.dev call (the shell counts the day), then ONE sentence:
          // how many cars and the cheapest. The page opens behind it so the
          // person can see them, and a spoken search never spends a second
          // call to summarise.
          const spoken = carQueryFromArgs(args, 6);
          // "What about under twenty grand?" names no car, so a turn inside
          // the conversation window refines the last search. The spoken answer
          // still names every filter (the shell's own `query` sentence), so a
          // wrong inheritance is audible rather than silent.
          const withinWindow = Date.now() - this.lastCarAtMs < this.historyWindowMs;
          const followUp = refineCarQuery(withinWindow ? this.lastCarQuery : null, spoken);
          // A plan whose search names nothing asks for a car the way the
          // planner's own `ask` would: spending a lookup on "any car" is the
          // guess the question exists to avoid, and the turn is carried the
          // same way so the answer refines it.
          if (isEmptyCarQuery(followUp.query)) {
            const question =
              'What kind of car are you looking for, and what is your budget?';
            this.noteTurn(transcript, `asked: ${question}`);
            this.listeningStatus.set(`Answer: ${question}`);
            this.notableStatus.set(this.listeningStatus());
            this.speakText(question);
            break;
          }
          const search = await this.nativeBridge.carSearch(followUp.query);
          if (search) {
            this.lastCarQuery = followUp.query;
            this.lastCarAtMs = Date.now();
          }
          const cheapest = search?.listings.find((row) => row.price !== null);
          const reply = search
            ? search.listings.length === 0
              ? search.note
                ? `No cars to show: ${search.note}`
                : `No cars matched ${search.query}.`
              : `${search.listings.length} ${search.listings.length === 1 ? 'car' : 'cars'} for ${search.query}${
                  cheapest ? ` — cheapest is a ${cheapest.title} at $${cheapest.price!.toLocaleString('en-US')}` : ''
                }.`
            : this.nativeBridge.lastCarError ?? 'I could not reach the car shopper.';
          this.listeningStatus.set(reply);
          this.notableStatus.set(reply);
          this.speakText(reply);
          if (search?.listings.length && !this.router.url.startsWith('/cars')) {
            await this.router.navigate(['/cars']).catch(() => undefined);
          }
          break;
        }
        case 'play_radio': {
          // The radio page owns station selection and playback. Navigate
          // first (off-route there is no listener), then hand the query over.
          if (!this.router.url.startsWith('/radio')) {
            await this.router.navigate(['/radio']);
            await this.sleep(400);
          }
          const detail = {
            action: 'play_query',
            station: (args.station ?? '').trim(),
            tag: (args.tag ?? '').trim(),
            country: (args.country ?? '').trim(),
            language: (args.language ?? '').trim(),
            transcript: this.lastCommand(),
          };
          const label = detail.station || detail.tag || detail.language || detail.country;
          if (label) {
            window.dispatchEvent(new CustomEvent('voice-radio-command', { detail }));
            this.listeningStatus.set(`Voice action: play radio "${label}"`);
            this.notableStatus.set(this.listeningStatus());
          }
          break;
        }
        case 'search_radio': {
          const query = (args.query ?? '').trim();
          if (!query) {
            break;
          }
          if (!this.router.url.startsWith('/radio')) {
            await this.router.navigate(['/radio']);
            await this.sleep(400);
          }
          window.dispatchEvent(
            new CustomEvent('voice-radio-command', {
              detail: { action: 'search', value: query, transcript: this.lastCommand() },
            }),
          );
          this.listeningStatus.set(`Voice action: search radio "${query}"`);
          this.notableStatus.set(this.listeningStatus());
          break;
        }
        case 'youtube_search': {
          // A spoken search is the PAGE's search: `/youtube?q=` runs the one
          // path that spends the day's 100 units, keeps a repeat free and
          // re-reads the count afterwards. The sign-in is checked first, so a
          // box that cannot search is told which press is missing instead of
          // being walked to a search box that can only fail.
          const raw = args.query;
          const query = typeof raw === 'string' ? raw.trim() : '';
          if (!query) {
            const question = 'What should I search YouTube for?';
            this.noteTurn(transcript, `asked: ${question}`);
            this.listeningStatus.set(`Answer: ${question}`);
            this.notableStatus.set(this.listeningStatus());
            this.speakText(question);
            break;
          }
          const status = await this.nativeBridge.youtubeStatus();
          if (!status?.searchable) {
            const reply =
              'YouTube has no search key on this box yet — add one in About, Connection and Storage.';
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            if (!this.router.url.startsWith('/youtube')) {
              await this.router.navigate(['/youtube']);
            }
            break;
          }
          if (this.router.url.startsWith('/youtube')) {
            // Already here: an unchanged query param would not re-run the
            // page's own search, so the words go over the page's event.
            window.dispatchEvent(
              new CustomEvent('voice-youtube-search', { detail: { query } }),
            );
          } else {
            await this.router.navigate(['/youtube'], { queryParams: { q: query } });
          }
          this.listeningStatus.set(`Voice action: search YouTube for "${query}"`);
          this.notableStatus.set(this.listeningStatus());
          break;
        }
        case 'twitch_search': {
          // Twitch's API searches CHANNELS and GAMES, so the words name one of
          // those. The PAGE runs the search: it mints the app token on first
          // use and shows the results where the player is, and a repeat costs
          // nothing. A box with no client pair is told which press is missing
          // instead of being walked to a search box that can only fail.
          const raw = args.query;
          const query = typeof raw === 'string' ? raw.trim() : '';
          if (!query) {
            break;
          }
          const status = await this.nativeBridge.twitchStatus();
          if (!status || status.configured !== true) {
            const reply =
              'Twitch has no client id on this box yet — add the app pair in About, Connection and Storage.';
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            if (!this.router.url.startsWith('/gaming')) {
              await this.router.navigate(['/gaming']);
            }
            break;
          }
          if (this.router.url.startsWith('/gaming')) {
            // Already here: an unchanged query param would not re-run the
            // page's own search, so the words go over the page's event.
            window.dispatchEvent(
              new CustomEvent('voice-twitch-search', { detail: { query } }),
            );
          } else {
            await this.router.navigate(['/gaming'], { queryParams: { q: query } });
          }
          this.listeningStatus.set(`Voice action: search Twitch for "${query}"`);
          this.notableStatus.set(this.listeningStatus());
          break;
        }
        case 'youtube_follow': {
          // A follow is a LOCAL row: no Google account, no quota. The shell
          // resolves the words (a link or id is free, an @handle or a name
          // costs quota and its note says so), then writes the row for the
          // profile the picker has open — the same number the page would send.
          const raw = args.query ?? args.url;
          const query = typeof raw === 'string' ? raw.trim() : '';
          if (!query) {
            const question = 'Which YouTube channel should I follow?';
            this.noteTurn(transcript, `asked: ${question}`);
            this.listeningStatus.set(`Answer: ${question}`);
            this.notableStatus.set(this.listeningStatus());
            this.speakText(question);
            break;
          }
          const answer = await this.nativeBridge.youtubeChannelResolve(query);
          if (!answer) {
            const reply = this.nativeBridge.lastYoutubeError ?? 'I could not look that channel up.';
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          const channel = answer.channel;
          if (!channel) {
            // A name can match several channels, and following the wrong one is
            // not a mistake anybody can undo by asking again: it is a question.
            const names = (answer.candidates ?? []).slice(0, 3).map((row) => row.title);
            const reply =
              answer.note ??
              (names.length
                ? `Which channel — ${names.join(', ')}? Open the YouTube page to pick one.`
                : 'No channel answered to that.');
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            if (!this.router.url.startsWith('/youtube')) {
              await this.router.navigate(['/youtube']);
            }
            break;
          }
          const saved = await this.nativeBridge.youtubeSubscribe(
            channel.id,
            channel.title,
            channel.thumbnailUrl,
            this.activeProfileId(),
          );
          const reply = saved
            ? `Following ${saved.title} on this box — the bell says when it posts. Nothing was written to a Google account.`
            : (this.nativeBridge.lastYoutubeError ?? 'I could not follow that channel.');
          this.listeningStatus.set(reply);
          this.notableStatus.set(reply);
          this.speakText(reply);
          if (!this.router.url.startsWith('/youtube')) {
            await this.router.navigate(['/youtube']);
          }
          break;
        }
        case 'check_trip': {
          // The trips are the MAP's own record on this box, so a spoken check
          // reads that list rather than a model's memory of it — measures the
          // same corridor the page would, and writes the answer back so the
          // dashboard chip and the trip row quote this check too.
          const wanted = (args.name ?? args.query ?? '').trim();
          const trips = await this.loadRouteTrips();
          if (!trips.length) {
            const reply =
              'No trip is saved on this box yet — save one on the map’s AZ 511 panel and I can check it.';
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          // A shortened name is the same drive ("Tucson" → "Phoenix to
          // Tucson"); a name that matches two trips or none is a QUESTION.
          const match =
            (wanted ? matchRouteTrip(trips, wanted) : null) ??
            (trips.length === 1 ? trips[0] : null);
          if (!match) {
            const names = trips.slice(0, 3).map((trip) => trip.name).join(', ');
            const reply = wanted
              ? `No saved trip matches “${wanted}” — this box has ${names}.`
              : `Which trip — ${names}?`;
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          if (match.fromLat === undefined || match.fromLon === undefined) {
            const reply = `“${match.name}” was saved without a start point, so I cannot tell where the drive begins — open the map and check it there.`;
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          const feed = await this.routeCameraFeed();
          if (typeof feed === 'string') {
            this.listeningStatus.set(feed);
            this.notableStatus.set(feed);
            this.speakText(feed);
            break;
          }
          const measured = await this.measureRouteTrip(match, feed);
          if (!measured) {
            const reply = `“${match.name}” was saved without a start point, so I cannot tell where the drive begins — open the map and check it there.`;
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          await this.noteTripCheck(trips, match, measured);
          const count =
            measured.cameras === 0
              ? 'no camera'
              : measured.cameras === 1
                ? '1 camera'
                : `${measured.cameras} cameras`;
          const reply = `${match.name}: ${count} within ${match.miles} mi of the ${Math.round(
            measured.miles,
          )} mi ${match.roads ? 'road route' : 'straight line'}.`;
          this.listeningStatus.set(reply);
          this.notableStatus.set(reply);
          this.speakText(reply);
          if (!this.router.url.startsWith('/world')) {
            await this.router.navigate(['/world'], {
              queryParams: { az511: 1, trip: match.name },
            });
          }
          break;
        }
        case 'compare_trips': {
          // Two drives, ONE camera read: a comparison is a single question, so
          // it must not spend two round trips or leave one trip's numbers
          // written and the other's stale. Only the first two are compared —
          // "which is quieter" is a question about a pair, and a third name
          // would make the sentence a list.
          const wanted = (args.names ?? args.name ?? args.query ?? '').trim();
          const trips = await this.loadRouteTrips();
          if (!trips.length) {
            const reply =
              'No trip is saved on this box yet — save two on the map’s AZ 511 panel and I can compare them.';
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          const picked = (wanted ? matchRouteTrips(trips, wanted) : []).slice(0, 2);
          if (picked.length < 2) {
            const names = trips.slice(0, 4).map((trip) => trip.name).join(', ');
            const reply =
              wanted && picked.length === 0
                ? `No saved trip matches “${wanted}” — this box has ${names}.`
                : `Which two trips should I compare — ${names}?`;
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          const startless = picked.find(
            (trip) => trip.fromLat === undefined || trip.fromLon === undefined,
          );
          if (startless) {
            const reply = `“${startless.name}” was saved without a start point, so I cannot tell where that drive begins — open the map and check it there.`;
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          const feed = await this.routeCameraFeed();
          if (typeof feed === 'string') {
            this.listeningStatus.set(feed);
            this.notableStatus.set(feed);
            this.speakText(feed);
            break;
          }
          const rows: { trip: RouteTrip; miles: number; cameras: number }[] = [];
          let updated = trips;
          for (const trip of picked) {
            const answer = await this.measureRouteTrip(trip, feed);
            if (!answer) continue;
            rows.push({ trip, miles: answer.miles, cameras: answer.cameras });
            updated = await this.noteTripCheck(updated, trip, answer);
          }
          if (rows.length < 2) {
            const reply =
              'I could not measure both of those trips — open the map’s AZ 511 panel and check them there.';
            this.listeningStatus.set(reply);
            this.notableStatus.set(reply);
            this.speakText(reply);
            break;
          }
          const countText = (cameras: number): string =>
            cameras === 0 ? 'no camera' : cameras === 1 ? '1 camera' : `${cameras} cameras`;
          const [left, right] = rows;
          const quiet = right.cameras < left.cameras ? right : left;
          const loud = quiet === left ? right : left;
          const reply =
            left.cameras === right.cameras
              ? `${left.trip.name} and ${right.trip.name} both carry ${countText(left.cameras)} — nothing between them.`
              : `${quiet.trip.name} is the quieter drive: ${countText(quiet.cameras)} against ${countText(loud.cameras)} on ${loud.trip.name}, a difference of ${loud.cameras - quiet.cameras}.`;
          this.listeningStatus.set(reply);
          this.notableStatus.set(reply);
          this.speakText(reply);
          if (!this.router.url.startsWith('/world')) {
            await this.router.navigate(['/world'], {
              queryParams: { az511: 1, trip: quiet.trip.name },
            });
          }
          break;
        }
        case 'play_recording': {
          // "play the last Duck Dynasty" names a recording by its recency, and
          // the model hands the whole phrase over as the title.
          const title = (args.title ?? '')
            .replace(/^the\s+(?:last|latest|newest)\s+/i, '')
            .trim();
          if (!title) {
            break;
          }
          const episode = Number(args.episode);
          if (!this.router.url.startsWith('/iptv') && !this.router.url.startsWith('/media')) {
            await this.router.navigate(['/iptv/recordings']);
            await this.sleep(400);
          }
          window.dispatchEvent(
            new CustomEvent('voice-play-media-show', {
              detail: {
                title,
                episodeNumber: Number.isFinite(episode) && episode > 0 ? episode : null,
                transcript: this.lastCommand(),
              },
            }),
          );
          this.listeningStatus.set(`Voice action: play recording "${title}"`);
          this.notableStatus.set(this.listeningStatus());
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Hands-free listening (desktop shell): mic → energy VAD → shell whisper →
  // the same parsers/planner push-to-talk uses. No Web Speech, no network.
  // -------------------------------------------------------------------------

  // ---- Wake word + spoken voice settings ---------------------------------

  setWakeWord(enabled: boolean): void {
    this.wakeWordEnabled.set(enabled);
    writeVoicePref('wake', enabled);
    if (!enabled) {
      // Without the gate every utterance is a command again; there is no
      // awake window to show.
      this.sleepNow();
      this.listeningStatus.set('🎧 Listening on this machine…');
    } else if (this.isHandsFree()) {
      this.listeningStatus.set('🎧 Waiting for “Hey Dorey”…');
    }
  }

  setVoice(name: string): void {
    const voice = name.trim();
    this.selectedVoice.set(voice);
    writeVoicePref('voice', voice);
  }

  /** Public so the overlay's Sleep button (and the sleep phrase) share a path. */
  sleepNow(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.isAwake.set(false);
    this.lastHeard.set('');
    if (this.isHandsFree()) {
      this.listeningStatus.set(
        this.wakeWordEnabled() ? '🎧 Waiting for “Hey Dorey”…' : '🎧 Listening on this machine…',
      );
    }
  }

  /** Open (or renew) the 20 s window in which plain commands are executed. */
  private wake(): void {
    this.isAwake.set(true);
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
    }
    this.wakeTimer = setTimeout(() => this.sleepNow(), this.wakeWindowMs);
  }

  private async startHandsFree(): Promise<void> {
    if (this.handsFreeSession) {
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const context = new AudioContext();
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      // ScriptProcessor only runs while connected to the destination; a zero
      // gain sink keeps it alive without echoing the mic to the speakers.
      const sink = context.createGain();
      sink.gain.value = 0;
      const session = {
        stream,
        context,
        source,
        processor,
        sink,
        vad: new EnergyVad(),
        busy: false,
      };
      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        // One utterance at a time. Whisper is slower than speech, so a clip
        // that arrives mid-transcription is dropped, not queued: a queued
        // command would act on a screen the user has already left.
        if (session.busy) {
          return;
        }
        // A microphone in the same room as the speaker hears the answer. Drop
        // those frames entirely (and reset the VAD, so the speech does not
        // bleed into the start of the next utterance).
        if (this.isSpeaking()) {
          session.vad.reset();
          return;
        }
        const chunk = new Float32Array(event.inputBuffer.getChannelData(0));
        const utterance = session.vad.push(chunk, event.timeStamp || Date.now());
        if (utterance) {
          void this.handleHandsFreeUtterance(session, utterance);
        }
      };
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);
      this.handsFreeSession = session;
      this.isHandsFree.set(true);
      this.isListening.set(true);
      this.listeningStatus.set(
        this.wakeWordEnabled() ? '🎧 Waiting for “Hey Dorey”…' : '🎧 Listening on this machine…',
      );
      this.notableStatus.set(this.listeningStatus());
    } catch (error) {
      console.warn('On-box listening unavailable:', error);
      this.isEnabled.set(false);
      // The intent stays ON (startListening wrote it): a mic that could not
      // open this second — a boot race, the device held by a capture — is not
      // the user's decision, and writing '0' here would leave the box deaf
      // across every reload instead of retrying on the next one.
      this.isHandsFree.set(false);
      this.listeningStatus.set('⚠️ Mic unavailable — allow microphone access');
      this.notableStatus.set(this.listeningStatus());
    }
  }

  private stopHandsFree(): void {
    const session = this.handsFreeSession;
    this.handsFreeSession = null;
    this.isHandsFree.set(false);
    this.isListening.set(false);
    if (!session) {
      return;
    }
    try {
      session.vad.reset();
      session.stream.getTracks().forEach((track) => track.stop());
      session.processor.disconnect();
      session.source.disconnect();
      session.sink.disconnect();
      void session.context.close();
    } catch {
      // Teardown races are harmless — the mic tracks are already stopped.
    }
  }

  private async handleHandsFreeUtterance(
    session: {
      context: AudioContext;
      busy: boolean;
    },
    utterance: Utterance,
  ): Promise<void> {
    session.busy = true;
    this.isTranscribing.set(true);
    this.listeningStatus.set('⏳ Transcribing…');
    try {
      const pcm = this.downsampleToPcm16(utterance.chunks, session.context.sampleRate);
      const text = pcm
        ? (await this.nativeBridge.sttTranscribeAudio(pcm, this.pushToTalkSampleRate))?.trim() ?? ''
        : '';
      if (text && this.echoesOwnVoice(text)) {
        // Audio captured before the speaking gate closed: acting on it would
        // make the assistant answer its own answer.
        this.listeningStatus.set('🔇 Heard my own voice — still listening');
      } else if (text) {
        this.routeHeardUtterance(text);
      } else if (this.isHandsFree()) {
        this.listeningStatus.set(
          this.isAwake()
            ? '🎤 Listening…'
            : this.wakeWordEnabled()
              ? '🎧 Waiting for “Hey Dorey”…'
              : '🎧 Listening on this machine…',
        );
      }
    } catch (error) {
      console.warn('On-box transcription failed:', error);
      this.listeningStatus.set(
        typeof error === 'string' ? error : 'Transcription failed (check Speech-to-text in About)',
      );
      this.notableStatus.set(this.listeningStatus());
    } finally {
      session.busy = false;
      this.isTranscribing.set(false);
    }
  }

  /**
   * Wake-word gate for on-box listening. With the gate on, only speech that
   * follows "Hey Dorey" acts; an utterance inside the awake window is a
   * command, and "go to sleep" closes the window. Without the gate every
   * utterance is a command (the push-to-talk behaviour, hands-free).
   */
  private routeHeardUtterance(text: string): void {
    if (!this.wakeWordEnabled()) {
      this.lastHeard.set(text);
      this.listeningStatus.set(`🎤 Heard: “${text}”`);
      this.processCommand(text);
      return;
    }
    if (this.isAwake() && isSleepPhrase(text)) {
      this.lastHeard.set(text);
      this.listeningStatus.set('😴 Going to sleep');
      this.notableStatus.set(this.listeningStatus());
      this.sleepNow();
      return;
    }
    const match = stripWakePhrase(text);
    if (match.woken) {
      this.wake();
      // What the assistant acted on, not the wake word itself.
      this.lastHeard.set(match.rest || text);
      if (match.rest) {
        this.listeningStatus.set(`🎤 Heard: “${match.rest}”`);
        this.processCommand(match.rest);
      } else {
        const greeting = wakeGreeting(this.userName());
        this.listeningStatus.set(`🎤 ${greeting}`);
        this.notableStatus.set('Awake — listening');
        this.speakText(greeting);
      }
      return;
    }
    if (this.isAwake()) {
      this.wake(); // a command renews the window
      this.lastHeard.set(text);
      this.listeningStatus.set(`🎤 Heard: “${text}”`);
      this.processCommand(text);
      return;
    }
    // Dormant: speech that was not addressed to the assistant is ignored.
    this.listeningStatus.set('🎧 Waiting for “Hey Dorey”…');
  }

  private cancelActiveLlmExecution(): void {
    this.llmExecutionId += 1;
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    this.listeningStatus.set('Cancelled');
    this.notableStatus.set('Cancelled');
  }

  /**
   * True while the synthesiser is speaking, and for a short tail after it.
   * The tail is load-bearing: the last syllable is still in the air (and in the
   * room's reverb) when the process exits.
   */
  private isSpeaking(): boolean {
    return this.speakingNow || Date.now() < this.speakingUntilMs;
  }

  /** Remember what was said, so its echo can be recognised as ours. */
  private noteSpoken(text: string): void {
    const body = (text ?? '').trim();
    if (!body) {
      return;
    }
    const now = Date.now();
    this.spokenRecently.push({ text: body, atMs: now });
    while (this.spokenRecently.length > 6) {
      this.spokenRecently.shift();
    }
    const words = body.split(/\s+/).filter(Boolean).length;
    // ~420 ms a word is a slow speaker, which is what a synthesiser at a
    // default rate sounds like; the floor covers a one-word answer.
    this.speakingUntilMs = Math.max(this.speakingUntilMs, now + Math.max(1200, words * 420 + 700));
  }

  /**
   * Is this utterance the assistant's own answer coming back?
   *
   * A transcript of the speakers is rarely word-for-word (whisper drops a word,
   * hears "Dorey" for "Derek"), so the test is the share of the heard words
   * that the spoken sentence contains — three of them, and most of what was
   * heard. Anything shorter than that is somebody saying "stop", which must
   * still work.
   */
  private echoesOwnVoice(heard: string): boolean {
    const normalize = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const said = normalize(heard);
    const words = said.split(' ').filter(Boolean);
    if (words.length < 3) {
      return false;
    }
    const now = Date.now();
    while (this.spokenRecently.length && now - this.spokenRecently[0].atMs > 20_000) {
      this.spokenRecently.shift();
    }
    return this.spokenRecently.some((entry) => {
      const spoken = new Set(normalize(entry.text).split(' ').filter(Boolean));
      const matched = words.filter((word) => spoken.has(word)).length;
      return matched >= 3 && matched / words.length >= 0.6;
    });
  }

  private speakText(text: string): void {
    const body = (text ?? '').trim();
    if (!body) {
      return;
    }
    // Before anything is spoken: the mic is about to hear this, so it must be
    // known as ours and the frames must stop arriving.
    this.noteSpoken(body);
    // Desktop: speak with the OS synthesiser. WebKitGTK has no
    // speechSynthesis at all, and using both would read every answer twice
    // in WebView2 (which has one). A LAN tab is a browser on another machine —
    // use its own speechSynthesis instead of playing from the host's speakers.
    if (this.nativeBridge.isDesktop && (!isLanClient() || isBrowserKiosk())) {
      this.speakingNow = true;
      const estimate = Math.max(1500, body.split(/\s+/).filter(Boolean).length * 500 + 1500);
      // A shell that never resolves its promise must not leave the mic dead:
      // the estimate is the backstop, the promise is the accurate answer.
      const release = setTimeout(() => {
        this.speakingNow = false;
      }, estimate + 15_000);
      const done = this.nativeBridge.speakText(body, this.selectedVoice() || undefined);
      void Promise.resolve(done)
        .catch(() => undefined)
        .then(() => {
          clearTimeout(release);
          this.speakingNow = false;
        });
      return;
    }
    if (!('speechSynthesis' in window)) {
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(body);
    utterance.lang = 'en-US';
    this.speakingNow = true;
    const done = () => {
      this.speakingNow = false;
    };
    utterance.onend = done;
    utterance.onerror = done;
    window.speechSynthesis.speak(utterance);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  public startListening(): void {
    this.refreshDiagnostics();
    // Desktop: on-box listening, every time. Web Speech there is either
    // absent (WebKitGTK) or a cloud call (WebView2), and the whole point of
    // the voice assistant is that it stays on this machine.
    if (this.handsFreeAvailable()) {
      this.isEnabled.set(true);
      writeVoicePref('enabled', true);
      void this.startHandsFree();
      return;
    }
    if (!this.isVoiceRecognitionAllowedOnCurrentOrigin()) {
      this.isEnabled.set(false);
      // The box's own kiosk is loopback and therefore already allowed; this is
      // the tab on somebody's laptop seen over http, which needs the gateway's
      // https port. Name the address rather than two ports from an old box.
      const host = typeof location === 'undefined' ? '' : location.hostname;
      this.listeningStatus.set(
        host
          ? `🚫 Voice needs a secure page — open https://${host}:8743 instead of http`
          : '🚫 Voice needs https or localhost',
      );
      this.notableStatus.set(this.listeningStatus());
      return;
    }

    this.isEnabled.set(true);
    writeVoicePref('enabled', true);
    this.ensureHealthCheckTimer();
    this.consecutiveRestarts = 0;
    this.listeningStatus.set('🎤 Starting...');
    this.awaitingUserGesture = false;
    this.tryStartRecognition();
  }

  public stopListening(): void {
    this.isEnabled.set(false);
    writeVoicePref('enabled', false);
    this.stopHandsFree();
    this.sleepNow();
    this.cancelActiveLlmExecution();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearRestartGuard();
    this.intentionalRestartPending = false;

    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch (error) {
        console.warn('Error stopping speech recognition:', error);
      }
    }

    this.listeningStatus.set('Voice control off');
  }

  public isActive(): boolean {
    return this.isEnabled();
  }

  public getCommands(): VoiceCommand[] {
    return this.commands;
  }

  public toggleListening(): void {
    if (this.isEnabled()) {
      this.stopListening();
    } else {
      this.startListening();
    }
  }

  /**
   * Arm the assistant on the box's OWN page — by default, not only when the
   * user left it on.
   *
   * A page on this box (the browser kiosk, i.e. the TV's own screen) has the
   * microphone in the room it is watching, so "Hey Dorey" is the whole point
   * of it — and the pref that used to gate this was only ever written by a
   * PRESS, which on a wall-mounted box is nobody (bench 2026-11-12: media-box's
   * kiosk profile held no `thedorey.voice.*` record at all, so the assistant
   * had never been armed since that profile existed and the TV was deaf).
   * An explicit turn-off still wins and survives a reload.
   *
   * And an explicit turn-ON arms ANY page, which is what a phone needs: the
   * microphone is in the hand of the person who asked for it, and a pocket
   * device that had to be unlocked and pressed to say "Hey Dorey" is not
   * hands-free at all. The untouched default (no pref written, `null`) still
   * arms only the box's own page, so a stranger's tab on the LAN is never the
   * reason a microphone opens — the assistant is opt-in off this box, and
   * hands-free by default ON it.
   */
  public resumeListeningIfItWasOn(): void {
    if (this.isEnabled() || !this.handsFreeAvailable()) {
      return;
    }
    if (typeof window === 'undefined') {
      return;
    }
    const choice = readVoicePrefChoice('enabled');
    if (!shouldArmOnLoad(choice, window.location.hostname, isLanClient())) {
      return;
    }
    this.startListening();
  }

  /**
   * Run a command that arrived as TEXT rather than audio.
   *
   * A TV browser hands the app no microphone — webOS/LG process the remote's
   * mic themselves and type the transcript into the focused field, and those
   * browsers carry no Web Speech service. The TV command box collects that
   * dictation (or typed text) and calls this, so the whole keyword/LLM router
   * works unchanged on a TV.
   */
  public submitCommand(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    this.lastHeard.set(trimmed);
    this.listeningStatus.set(`🎤 Heard: “${trimmed}”`);
    this.notableStatus.set(this.listeningStatus());
    this.processCommand(trimmed);
  }

  // -------------------------------------------------------------------------
  // Push-to-talk (desktop shell): mic → shell whisper → same parsers/planner.
  // Web Speech is unavailable in WebView2/WebKitGTK, so the click-to-talk
  // button is the only voice input there.
  // -------------------------------------------------------------------------

  public async togglePushToTalk(): Promise<void> {
    if (this.isTranscribing()) {
      return;
    }
    if (this.pushToTalkSession) {
      await this.finishPushToTalk();
      return;
    }
    await this.startPushToTalk();
  }

  private async startPushToTalk(): Promise<void> {
    if (!this.pushToTalkAvailable() || this.pushToTalkSession) {
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const context = new AudioContext();
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      // ScriptProcessor only runs while connected to the destination; a zero
      // gain sink keeps it alive without echoing the mic to the speakers.
      const sink = context.createGain();
      sink.gain.value = 0;
      const session = {
        stream,
        context,
        source,
        processor,
        sink,
        chunks: [] as Float32Array[],
        startedAt: Date.now(),
      };
      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        session.chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
        if (Date.now() - session.startedAt > this.pushToTalkMaxMs) {
          void this.finishPushToTalk();
        }
      };
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);
      this.pushToTalkSession = session;
      this.isRecordingPushToTalk.set(true);
      this.listeningStatus.set('🎙️ Recording — press again to transcribe');
      this.notableStatus.set(this.listeningStatus());
    } catch (error) {
      console.warn('Push-to-talk mic unavailable:', error);
      this.listeningStatus.set('⚠️ Mic unavailable — allow microphone access');
      this.notableStatus.set(this.listeningStatus());
    }
  }

  private async finishPushToTalk(): Promise<void> {
    const session = this.pushToTalkSession;
    if (!session) {
      return;
    }
    this.pushToTalkSession = null;
    this.isRecordingPushToTalk.set(false);
    try {
      session.stream.getTracks().forEach((track) => track.stop());
      session.processor.disconnect();
      session.source.disconnect();
      session.sink.disconnect();
      await session.context.close();
    } catch {
      // Teardown races are harmless — the captured chunks are already ours.
    }

    const sampleRate = session.context.sampleRate;
    const pcm = this.downsampleToPcm16(session.chunks, sampleRate);
    if (!pcm) {
      this.listeningStatus.set('No audio captured');
      this.notableStatus.set(this.listeningStatus());
      return;
    }

    this.isTranscribing.set(true);
    this.listeningStatus.set('⏳ Transcribing…');
    this.notableStatus.set(this.listeningStatus());
    try {
      const text = (await this.nativeBridge.sttTranscribeAudio(pcm, this.pushToTalkSampleRate))?.trim();
      if (!text) {
        this.listeningStatus.set('Heard nothing in that clip');
        this.notableStatus.set(this.listeningStatus());
        return;
      }
      this.processCommand(text);
    } catch (error) {
      console.warn('Push-to-talk transcription failed:', error);
      this.listeningStatus.set(
        typeof error === 'string' ? error : 'Transcription failed (check Speech-to-text in About)',
      );
      this.notableStatus.set(this.listeningStatus());
    } finally {
      this.isTranscribing.set(false);
    }
  }

  /**
   * Merge the recorded float frames, resample to 16 kHz, and return base64
   * 16-bit mono PCM — the shell writes a WAV from it (no codec in the loop).
   */
  private downsampleToPcm16(chunks: Float32Array[], sourceRate: number): string {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    if (total === 0 || !Number.isFinite(sourceRate) || sourceRate <= 0) {
      return '';
    }
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const ratio = sourceRate / this.pushToTalkSampleRate;
    const outLength = Math.max(1, Math.floor(total / ratio));
    const out = new Int16Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const i0 = Math.min(Math.floor(pos), merged.length - 1);
      const i1 = Math.min(i0 + 1, merged.length - 1);
      const frac = pos - i0;
      const value = merged[i0] * (1 - frac) + merged[i1] * frac;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)));
    }
    const bytes = new Uint8Array(out.buffer);
    let binary = '';
    const CHUNK = 0x4000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  private scheduleRestart(delayMs: number): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
    }

    console.log(`[Voice] Scheduling restart in ${delayMs}ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      console.log('[Voice] Executing scheduled restart');
      this.tryStartRecognition();
    }, delayMs);
  }

  private tryStartRecognition(): void {
    if (!this.recognition || !this.isEnabled() || this.isListening()) {
      console.log(`[Voice] tryStartRecognition skipped: recognition=${!!this.recognition}, enabled=${this.isEnabled()}, listening=${this.isListening()}`);
      return;
    }

    try {
      console.log('[Voice] Calling recognizer.start()');
      this.recognition.start();
    } catch (error) {
      console.warn('[Voice] Error starting speech recognition:', error);
      const errMsg = String((error as any)?.message ?? '').toLowerCase();
      if (errMsg.includes('not-allowed') || errMsg.includes('permission') || errMsg.includes('gesture')) {
        this.listeningStatus.set('Mic needs user gesture. Click Voice button once.');
        this.bindOneTimeGestureRetry();
        return;
      }

      this.listeningStatus.set('Voice unavailable. Click Voice to retry.');
    }
  }

  private ensureHealthCheckTimer(): void {
    if (this.healthCheckTimer) {
      return;
    }

    this.healthCheckTimer = setInterval(() => {
      if (!this.isEnabled()) {
        return;
      }

      const docHidden = typeof document !== 'undefined' && document.visibilityState !== 'visible';
      if (docHidden) {
        return;
      }

      if (!this.isListening()) {
        if (!this.restartTimer) {
          this.markAutoRecoveryPending('health-check');
          this.tryStartRecognition();
        }
        return;
      }

      const now = Date.now();
      if (this.lastRecognitionStartAt > 0 && (now - this.lastRecognitionStartAt) > this.maxContinuousSessionMs) {
        console.log('[Voice] Rotating recognition session after inactivity window');
        this.markAutoRecoveryPending('inactivity-rotate');
        this.forceRecognitionRestart('inactivity-rotate');
      }
    }, this.healthCheckIntervalMs);
  }

  private recoverListeningIfNeeded(reason: 'visible' | 'pageshow' | 'focus'): void {
    if (!this.isEnabled()) {
      return;
    }

    console.log(`[Voice] Recovery check triggered: ${reason}`);
    if (this.isListening()) {
      this.markAutoRecoveryPending(reason);
      this.forceRecognitionRestart(reason);
      return;
    }

    if (!this.restartTimer) {
      this.markAutoRecoveryPending(reason);
      this.scheduleRestart(200);
    }
  }

  private forceRecognitionRestart(reason: string): void {
    if (!this.recognition || !this.isEnabled()) {
      return;
    }

    if (this.restartGuardTimer) {
      return;
    }

    this.markAutoRecoveryPending(reason);
    this.intentionalRestartPending = true;
    this.listeningStatus.set('🎤 Reconnecting microphone...');
    console.log(`[Voice] Forcing recognition restart (${reason})`);

    try {
      this.recognition.stop();
    } catch (error) {
      console.warn('[Voice] Failed to stop recognizer for restart:', error);
      this.intentionalRestartPending = false;
      if (this.isEnabled()) {
        this.scheduleRestart(300);
      }
      return;
    }

    this.restartGuardTimer = setTimeout(() => {
      this.restartGuardTimer = null;
      if (!this.isEnabled()) {
        return;
      }

      if (this.isListening()) {
        return;
      }

      this.intentionalRestartPending = false;
      this.scheduleRestart(150);
    }, this.staleRestartGuardMs);
  }

  private clearRestartGuard(): void {
    if (this.restartGuardTimer) {
      clearTimeout(this.restartGuardTimer);
      this.restartGuardTimer = null;
    }
  }

  private markAutoRecoveryPending(reason: string): void {
    this.pendingRecoveryReason = reason;
  }

  private isVoiceRecognitionAllowedOnCurrentOrigin(): boolean {
    if (typeof window === 'undefined') {
      return false;
    }

    if ((window as any).isSecureContext) {
      return true;
    }

    const host = window.location.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  }

  public refreshDiagnostics(): void {
    this.secureContext.set(typeof window !== 'undefined' ? !!(window as any).isSecureContext : false);
    this.originAllowed.set(this.isVoiceRecognitionAllowedOnCurrentOrigin());
    void this.refreshMicPermission();
  }

  private async refreshMicPermission(): Promise<void> {
    if (typeof navigator === 'undefined') {
      this.micPermission.set('unknown');
      return;
    }

    const anyNav = navigator as any;
    if (!anyNav.permissions?.query) {
      this.micPermission.set('unsupported');
      return;
    }

    try {
      const status = await anyNav.permissions.query({ name: 'microphone' as PermissionName });
      this.permissionStatusRef = status;
      const updateState = () => {
        const state = (status.state as MicPermissionState) ?? 'unknown';
        this.micPermission.set(state);
      };
      updateState();
      status.onchange = updateState;
    } catch {
      this.micPermission.set('unsupported');
    }
  }

  private bindOneTimeGestureRetry(): void {
    if (this.awaitingUserGesture || typeof window === 'undefined') {
      return;
    }
    this.awaitingUserGesture = true;

    const retry = () => {
      window.removeEventListener('click', retry, true);
      window.removeEventListener('keydown', retry, true);
      window.removeEventListener('touchstart', retry, true);
      this.awaitingUserGesture = false;
      if (this.isEnabled() && !this.isListening()) {
        this.listeningStatus.set('🎤 Retrying mic...');
        this.tryStartRecognition();
      }
    };

    window.addEventListener('click', retry, true);
    window.addEventListener('keydown', retry, true);
    window.addEventListener('touchstart', retry, true);
  }

  private isLikelyLinuxChromium(): boolean {
    if (typeof navigator === 'undefined') {
      return false;
    }

    const ua = (navigator.userAgent || '').toLowerCase();
    const platform = (navigator.platform || '').toLowerCase();
    const isLinux = platform.includes('linux') || ua.includes('linux');
    const hasChromiumToken = ua.includes('chromium');

    return isLinux && hasChromiumToken;
  }
}
