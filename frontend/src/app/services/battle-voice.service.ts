/**
 * The drive's spoken battle assistant, running on the user's own machine.
 *
 * A driver can press Voice (or V) and ask about the fight without looking away
 * from the road: "how much paint have I got", "who's near me", "who hit me",
 * "is the phoenix up". The answer is arithmetic over the room's own snapshot
 * (`battle-voice.util`), so it costs no model turn and cannot invent a fact the
 * scoreboard disagrees with.
 *
 * Speech never leaves the tab. In a browser, the microphone is captured here
 * and transcribed by Whisper running in the page through Transformers.js
 * (WASM, threaded when the page is cross-origin isolated); the answer is spoken
 * by an on-device OS voice. The models are fetched once and cached by the
 * browser. Inside the desktop shell, the microphone and speaker belong to the
 * app: its whisper install transcribes the same 16 kHz PCM, and its TTS speaks.
 *
 * Hands-free differs by home for the same reason. The app already runs a
 * "Hey Dorey" wake-word loop in its global assistant, which routes battle
 * questions into this page; the hosted page runs its own local loop — an
 * energy VAD cuts utterances out of the mic stream and the same on-device
 * Whisper hears them.
 */
import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { isBossId } from '../components/drive/boss-model';
import { NativeBridgeService } from './native-bridge.service';
import { isBrowserKiosk, isLanClient } from './platform-info';
import { MultiplayerService } from './multiplayer.service';
import {
  HIT_DAMAGE,
  battleAnswer,
  battleName,
  parseBattleIntent,
  foeAlert,
  taggedAlert,
} from './battle-voice.util';
import type { BattleState } from './battle-voice.util';
import {
  USS_ARIZONA_BERTH,
  USS_ARIZONA_GUN_RANGE_M,
} from '../components/drive/battleship';
import {
  SNAPSHOT_SECONDS,
  assistantContacts,
  assistantShip,
  collisionCallout,
  directionsAnswer,
  directionsQuestion,
  encouragement,
  incomingCallout,
  mapEdgeCallout,
  incomingThreat,
  lockCallout,
  lockLabel,
  policeWarning,
  trafficAhead,
} from './battle-assistant.util';
import type {
  AssistantAlert,
  AssistantBriefing,
  AssistantPlace,
  AssistantPose,
  DirectionsPose,
  ShotMotion,
} from './battle-assistant.util';
import { isSleepPhrase, stripWakePhrase, wakeGreeting } from './voice-wake';
import { EnergyVad } from './voice-vad';
import type { Utterance } from './voice-vad';

/** Alerts are on unless this is '0'; the choice is per browser, like the drive's own. */
const MUTED_KEY = 'thedorey.drive.battle.voice';
/** A question clip is this long; the local model transcribes fixed audio well. */
const QUESTION_MS = 6_000;
/** The shell's whisper and the local model both want 16 kHz mono. */
const SAMPLE_RATE = 16_000;
/** The small English Whisper; about 40 MB once, then cached. */
// The onnx-community export's decoder graph is rejected by ORT-web (a
// subgraph returns the outer-scope "logits" directly), so use the export the
// browser Whisper demo ships with.
const MODEL = 'Xenova/whisper-tiny.en';
/** Two alerts closer than this are one event to a driver. */
const ALERT_GAP_MS = 4_000;
/** How long a bare "Hey Dorey" keeps the next utterance a command. */
const AWAKE_WINDOW_MS = 20_000;
/** A spoken answer can be at most this long, and still be fresh in the air. */
const ECHO_TAIL_MS = 12_000;

type LocalAsrOutput = { text?: string } | Array<{ text?: string }>;
type LocalAsr = (
  audio: Float32Array,
  options?: Record<string, unknown>,
) => Promise<LocalAsrOutput>;

interface QuestionClip {
  /** 16-bit little-endian mono PCM, for the shell's transcribe command. */
  pcm: string;
  /** The same audio as samples, for the in-page model. */
  samples: Float32Array;
  rate: number;
}

function readMuted(): boolean {
  try {
    return localStorage.getItem(MUTED_KEY) === '0';
  } catch {
    return false;
  }
}

function audioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const scope = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

/** Base64 for a byte array, in chunks a call stack can take. */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** Linear resample; the models only take 16 kHz of a 44.1/48 kHz capture. */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to || !input.length) {
    return input;
  }
  const ratio = from / to;
  const length = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const fraction = position - left;
    output[index] = input[left] + (input[right] - input[left]) * fraction;
  }
  return output;
}

/** 16-bit little-endian mono PCM, as the shell's transcribe command takes it. */
function pcm16Base64(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return toBase64(new Uint8Array(pcm.buffer));
}

function mergeChunks(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

@Injectable({ providedIn: 'root' })
export class BattleVoiceService {
  private readonly multiplayer = inject(MultiplayerService);
  private readonly bridge = inject(NativeBridgeService);
  private readonly desktop = this.bridge.isDesktop;
  /**
   * Spoken output belongs to the device the page is actually on. A LAN tab is
   * a browser on another machine: `desktop` is true there only because the
   * gateway fakes the shell bridge, so the shell's TTS would play on the host's
   * speakers. The box's own kiosk screen keeps the shell voice.
   */
  private readonly hostVoice = this.desktop && (!isLanClient() || isBrowserKiosk());
  private readonly micAvailable =
    typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  /** Whether a question can be heard here at all. */
  readonly canAsk = signal(this.micAvailable);
  readonly listening = signal(false);
  readonly transcribing = signal(false);
  /** 0..100 while the on-device model downloads; null when it is not. */
  readonly modelProgress = signal<number | null>(null);
  readonly lastHeard = signal('');
  readonly lastAnswer = signal('');
  readonly alertsMuted = signal(readMuted());
  /**
   * The assistant's latest urgent line, for the windshield and for a screen
   * reader. It clears itself after a few seconds; the contacts below do not.
   */
  readonly alert = signal<AssistantAlert | null>(null);
  /**
   * The whole briefing: the radar's contacts in the driver's frame, paint and
   * score, and the one thing that needs attention now.
   *
   * It is derived from the ROOM's snapshot, not from a second radar: `lock` is
   * the turret's own contact, and every range and clock angle is the same
   * geometry the scope draws.
   */
  readonly briefing = computed<AssistantBriefing>(() => {
    const self = this.multiplayer.self();
    const police: AssistantPose[] = this.multiplayer.police().map((unit) => ({
      id: unit.id,
      name: 'Police',
      lat: unit.lat,
      lon: unit.lon,
      bearing: unit.bearing,
      altitude: 0,
      mode: 'drive',
      health: 1,
      speedMph: unit.speedMph,
    }));
    const all = assistantContacts(
      self,
      [...this.multiplayer.players(), ...police],
      self?.lock ?? null,
      10,
    );
    return {
      contacts: all.slice(0, 3),
      contactCount: all.length,
      ship: assistantShip(self, USS_ARIZONA_BERTH, USS_ARIZONA_GUN_RANGE_M),
      paint: self ? Math.max(0, Math.round(self.health)) : null,
      score: self?.score ?? null,
      alert: this.alert(),
    };
  });
  /**
   * The hosted page's hands-free loop. The desktop app does not need one: its
   * global "Hey Dorey" assistant already owns the microphone there, and battle
   * questions are routed into this page (see `voice-battle-question`).
   */
  readonly handsFree = signal(false);
  readonly canListen = signal(!this.desktop && this.micAvailable);

  private localAsr: Promise<LocalAsr> | null = null;
  private lastAnswerText = '';
  private lastAlertAtMs = 0;
  private lastSpokeAtMs = 0;
  private seeded = false;
  private lastSplatId = 0;
  private foeWasAloft = false;
  /** The last monster seen, so a fall can name it after its row is gone. */
  private foeName = 'The monster';
  /** Balls already warned about, by id, so one shot is one warning. */
  private warnedShots = new Set<number>();
  /** Where each ball was on the previous snapshot, for its velocity. */
  private shotTrack = new Map<
    number,
    { lat: number; lon: number; altitude: number; tick: number }
  >();
  private lastLockId: string | null = null;
  private lastTrafficId: string | null = null;
  private lastTrafficAtMs = 0;
  private lastPoliceId: string | null = null;
  private lastPoliceAtMs = 0;
  /** The places the road read found, and the pose directions are measured from. */
  private places: AssistantPlace[] = [];
  private placePose: DirectionsPose | null = null;
  private lastPlacesRef: readonly unknown[] | null = null;
  private hitStreak = 0;
  private lastPaint: number | null = null;
  private lastFoeHealth: number | null = null;
  private alertTimer: ReturnType<typeof setTimeout> | null = null;

  private handsFreeStream: MediaStream | null = null;
  private handsFreeContext: AudioContext | null = null;
  private handsFreeProcessor: ScriptProcessorNode | null = null;
  private handsFreeSink: GainNode | null = null;
  private handsFreeVad: EnergyVad | null = null;
  private handsFreeBusy = false;

  constructor() {
    // The desktop shell's global assistant hears "Hey Dorey" with its own
    // whisper loop and dispatches the words it stripped here.
    if (typeof window !== 'undefined') {
      window.addEventListener('voice-battle-question', this.onGlobalQuestion);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this.stopHandsFree();
        }
      });
    }

    // The room's splats are the whole alert story: a fresh hit on THIS car is
    // "tagged", and a hit that takes the last paint is "wrecked". Seeded on
    // join so the room's 2.5 s of remembered history is not announced as news.
    effect(() => {
      const selfId = this.multiplayer.playerId();
      const splats = this.multiplayer.splats();
      const players = this.multiplayer.players();
      const self = this.multiplayer.self();

      if (!selfId) {
        this.seeded = false;
        this.foeWasAloft = false;
        this.hitStreak = 0;
        this.lastPaint = null;
        this.lastFoeHealth = null;
        this.lastLockId = null;
        this.lastTrafficId = null;
        this.lastPoliceId = null;
        this.shotTrack.clear();
        this.warnedShots.clear();
        return;
      }

      if (!this.seeded) {
        this.seeded = true;
        this.lastSplatId = splats.reduce((best, splat) => Math.max(best, splat.id), 0);
        this.foeWasAloft = players.some((player) => isBossId(player.id));
        this.lastPaint = self ? Math.max(0, Math.round(self.health)) : null;
        this.lastFoeHealth = players.find((player) => isBossId(player.id))?.health ?? null;
        return;
      }

      const fresh = splats.filter((splat) => splat.id > this.lastSplatId);
      if (fresh.length) {
        this.lastSplatId = fresh.reduce(
          (best, splat) => Math.max(best, splat.id),
          this.lastSplatId,
        );
        const tagged = fresh.filter((splat) => splat.victim === selfId).pop();
        if (tagged) {
          const base = taggedAlert(
            this.nameOf(tagged.shooter),
            Math.max(0, Math.round(self?.health ?? 0)),
          );
          // A police round is the one hit whose cost the paint line does not
          // show: say the point out loud, because the scoreboard can be busy
          // climbing on laps while the cruiser behind is taking it back.
          const line =
            tagged.shooter === 'police'
              ? `${base.replace(/\.$/, '')} — one point gone.`
              : base;
          this.showAlert(line, 'warn', 5_000);
          this.announce(line, 700);
        }
        // A hit BY this driver is encouragement; a hit ON them is a warning.
        // Splats are the room's own record, so this cannot congratulate a shot
        // that missed.
        const scored = fresh.filter(
          (splat) => splat.shooter === selfId && splat.victim !== selfId,
        );
        if (scored.length) {
          this.hitStreak += scored.length;
          const line = encouragement(
            this.nameOf(scored[scored.length - 1].victim),
            this.hitStreak,
          );
          this.showAlert(line, 'hit', 3_400);
          this.announce(line, 1_100);
        }
      }

      const paint = self ? Math.max(0, Math.round(self.health)) : null;
      if (
        paint !== null &&
        this.lastPaint !== null &&
        paint > 0 &&
        paint <= HIT_DAMAGE &&
        this.lastPaint > HIT_DAMAGE
      ) {
        const line = 'Paint critical — one more hit wrecks you.';
        this.showAlert(line, 'warn', 5_000);
        this.announce(line, 900);
      }
      this.lastPaint = paint;

      const foe = players.find((player) => isBossId(player.id));
      const aloft = foe !== null;
      if (foe) {
        this.foeName = foe.name;
      }
      // A foe has no splat row (its paint is in the air), so a health drop is
      // how the room says it was hit. `lastHitBy` is the credit.
      if (
        foe &&
        this.foeWasAloft &&
        this.lastFoeHealth !== null &&
        foe.health < this.lastFoeHealth
      ) {
        if (foe.lastHitBy === selfId) {
          this.hitStreak += 1;
          const line = encouragement(foe.name, this.hitStreak);
          this.showAlert(line, 'hit', 3_400);
          this.announce(line, 1_100);
        } else {
          this.showAlert(
            `${foe.name} is hit — ${Math.round(foe.health)} percent paint left.`,
            'warn',
            3_200,
          );
        }
      }
      this.lastFoeHealth = foe ? foe.health : null;
      if (aloft !== this.foeWasAloft) {
        this.foeWasAloft = aloft;
        this.announce(foeAlert(aloft, this.foeName));
      }
    });

    // The per-snapshot read: where the contacts are, whether a ball is about to
    // arrive, and whether the car in front is closing. This runs on the room's
    // tick, not the render loop, so a warning is one snapshot old at worst.
    effect(() => {
      const self = this.multiplayer.self();
      const shots = this.multiplayer.shots();
      const tick = this.multiplayer.snapshotTick();
      const players = this.multiplayer.players();
      const policeUnits = this.multiplayer.police();
      if (!self || self.health <= 0) {
        this.shotTrack.clear();
        this.warnedShots.clear();
        this.lastLockId = null;
        this.lastTrafficId = null;
        return;
      }

      const next = new Map<
        number,
        { lat: number; lon: number; altitude: number; tick: number }
      >();
      const motions: ShotMotion[] = [];
      for (const shot of shots) {
        if (shot.shooter === self.id) {
          continue;
        }
        const previous = this.shotTrack.get(shot.id);
        if (previous && tick > previous.tick) {
          const seconds = (tick - previous.tick) * SNAPSHOT_SECONDS;
          if (seconds > 0) {
            motions.push({
              shot,
              east:
                ((shot.lon - previous.lon) *
                  111_320 *
                  Math.cos((self.lat * Math.PI) / 180)) /
                seconds,
              north: ((shot.lat - previous.lat) * 111_320) / seconds,
              up: ((Number(shot.altitude) || 0) - previous.altitude) / seconds,
            });
          }
        }
        next.set(shot.id, {
          lat: shot.lat,
          lon: shot.lon,
          altitude: Number(shot.altitude) || 0,
          tick,
        });
      }
      this.shotTrack = next;
      for (const id of [...this.warnedShots]) {
        if (!next.has(id)) {
          this.warnedShots.delete(id);
        }
      }

      const incoming = incomingThreat(self, motions);
      if (incoming && !this.warnedShots.has(incoming.id)) {
        this.warnedShots.add(incoming.id);
        const line = incomingCallout(incoming);
        this.showAlert(line, 'incoming', 3_600);
        this.announce(line, 800);
      }

      const traffic = trafficAhead(self, players);
      const now = Date.now();
      if (
        traffic &&
        (traffic.id !== this.lastTrafficId || now - this.lastTrafficAtMs > 6_000)
      ) {
        this.lastTrafficId = traffic.id;
        this.lastTrafficAtMs = now;
        const line = `Traffic ahead — ${traffic.rangeText}, ${traffic.clock}. ${traffic.advice}.`;
        this.showAlert(line, 'collision', 3_200);
        this.announce(line, 2_400);
      }

      const patrol = policeWarning(
        self,
        policeUnits.map((unit) => ({
          id: unit.id,
          name: 'Police',
          lat: unit.lat,
          lon: unit.lon,
          bearing: unit.bearing,
          altitude: 0,
          speedMph: unit.speedMph,
        })),
        90,
      );
      if (
        patrol &&
        patrol.speedMph > 5 &&
        (patrol.id !== this.lastPoliceId || now - this.lastPoliceAtMs > 6_000)
      ) {
        this.lastPoliceId = patrol.id;
        this.lastPoliceAtMs = now;
        const line = `Police closing — ${patrol.rangeText}, ${patrol.clock}.`;
        this.showAlert(line, 'warn', 4_200);
        this.announce(line, 2_500);
      }

      const lock = self.lock ?? null;
      if (lock !== this.lastLockId) {
        this.lastLockId = lock;
        if (lock) {
          const contact = assistantContacts(self, players, lock, 1)[0];
          if (contact) {
            const line = lockCallout(contact);
            const label = lockLabel(contact);
            const blocked = !contact.inReach;
            const spoken = blocked
              ? `${contact.reachText.charAt(0).toUpperCase()}${contact.reachText.slice(1)}. ${line}`
              : line;
            this.showAlert(`${label} — ${line}`, blocked ? 'warn' : 'contact', 5_000);
            this.announce(spoken, 7_000);
          }
        }
      }
    });
  }

  /**
   * Fetch and load the speech model before anybody asks.
   *
   * The first question otherwise pays the whole download inside the press —
   * 20.5 s cold in a browser, measured 2026-12-07. Start with the voice
   * request so WASM initialization cannot stall an ordinary drive. Nothing is
   * heard and nothing is sent: this only fetches weights the browser caches and
   * builds the pipeline, and `modelProgress` is what a page shows meanwhile.
   */
  warm(): void {
    if (this.desktop || !this.micAvailable) {
      return;
    }
    void this.ensureTranscriber().catch(() => {
      // A press will try again and say what failed; a prefetch that fails while
      // nobody is asking is not worth speaking.
    });
  }

  /** A press of the Voice button: listen once, answer once. */
  async ask(): Promise<void> {
    if (this.listening() || this.transcribing()) {
      return;
    }
    this.lastHeard.set('');
    this.stopSpeaking();
    // One microphone: a single question takes over from the continuous loop.
    this.stopHandsFree();
    if (this.desktop) {
      await this.askTheShell();
      return;
    }
    this.warm();
    await this.askLocally();
  }

  /** Alerts on/off, spoken so a press confirms itself. */
  toggleAlerts(): void {
    this.setMuted(!this.alertsMuted());
  }

  /** The hosted page's local "Hey Dorey" loop, on demand and never by default. */
  async toggleHandsFree(): Promise<void> {
    if (this.handsFree()) {
      this.stopHandsFree('Hands-free off.');
      return;
    }
    if (this.desktop) {
      this.speakAnswer(
        'Say “Hey Dorey” to the app’s own assistant, then your battle question.',
      );
      return;
    }
    await this.startHandsFree();
  }

  speak(text: string): void {
    this.lastSpokeAtMs = Date.now();
    if (this.hostVoice) {
      void this.bridge.speakText(text);
      return;
    }
    if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 1.05;
    // Prefer a voice the OS owns: Chrome's "Google" voices are network-backed,
    // and a battle callout must not need the cloud to be heard.
    const local = speechSynthesis
      .getVoices()
      .find((voice) => voice.localService && voice.lang.toLowerCase().startsWith('en'));
    if (local) {
      utterance.voice = local;
    }
    speechSynthesis.cancel();
    speechSynthesis.speak(utterance);
  }

  stopSpeaking(): void {
    if (this.hostVoice) {
      void this.bridge.stopSpeaking();
      return;
    }
    if (typeof speechSynthesis !== 'undefined') {
      speechSynthesis.cancel();
    }
  }

  private setMuted(muted: boolean): void {
    this.alertsMuted.set(muted);
    try {
      localStorage.setItem(MUTED_KEY, muted ? '0' : '1');
    } catch {
      // Private mode: the choice just does not survive a reload.
    }
    this.speakAnswer(muted ? 'Alerts off.' : 'Alerts on.');
  }

  /**
   * The in-page Whisper, loaded once and kept for the life of the tab.
   *
   * The model weights come from the Hugging Face Hub on first use and are
   * cached by the browser; the audio itself is only ever in this page's memory.
   */
  private ensureTranscriber(): Promise<LocalAsr> {
    if (!this.localAsr) {
      this.localAsr = (async () => {
        const mod = await import('@huggingface/transformers');
        mod.env.allowLocalModels = false;
        const progress = (event: { status?: string; progress?: number }): void => {
          if (event?.status === 'progress' && typeof event.progress === 'number') {
            this.modelProgress.set(Math.round(event.progress));
          } else if (event?.status === 'ready') {
            this.modelProgress.set(null);
          }
        };
        // This export has no fp16 weights, so WASM q8 is the only build.
        const attempts: Array<{ device: 'wasm'; dtype: 'q8' }> = [
          { device: 'wasm', dtype: 'q8' },
        ];
        let lastError: unknown = null;
        for (const attempt of attempts) {
          try {
            const asr = await mod.pipeline('automatic-speech-recognition', MODEL, {
              ...attempt,
              progress_callback: progress,
            });
            return asr as unknown as LocalAsr;
          } catch (error) {
            lastError = error;
          }
        }
        throw lastError ?? new Error('no speech model could be loaded');
      })().catch((error) => {
        this.localAsr = null;
        this.modelProgress.set(null);
        throw error;
      });
    }
    return this.localAsr;
  }

  private async transcribe(samples: Float32Array): Promise<string> {
    const asr = await this.ensureTranscriber();
    const output = await asr(samples, { sampling_rate: SAMPLE_RATE });
    const text = Array.isArray(output) ? (output[0]?.text ?? '') : (output?.text ?? '');
    return text.trim();
  }

  private async askLocally(): Promise<void> {
    this.listening.set(true);
    const clip = await this.recordQuestion();
    this.listening.set(false);
    if (!clip) {
      this.speakAnswer('I could not open the microphone.');
      return;
    }
    this.transcribing.set(true);
    try {
      // A first press pays the model download; say so on screen, not aloud.
      if (!this.localAsr) {
        this.lastAnswer.set('Loading the on-device voice model (about 40 MB, once)…');
      }
      const heard = await this.transcribe(clip.samples);
      this.transcribing.set(false);
      if (heard) {
        this.handle(heard);
      } else {
        this.speakAnswer('I heard nothing. Press Voice and speak.');
      }
    } catch (error) {
      this.transcribing.set(false);
      console.error('Battle voice model:', error);
      const reason = (error instanceof Error ? error.message : String(error ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 90);
      this.speakAnswer(
        reason
          ? `The on-device model could not run — ${reason}.`
          : 'The on-device model could not run in this browser.',
      );
    }
  }

  private async askTheShell(): Promise<void> {
    this.listening.set(true);
    const clip = await this.recordQuestion();
    this.listening.set(false);
    if (!clip) {
      this.speakAnswer('I could not open the microphone.');
      return;
    }
    this.transcribing.set(true);
    try {
      const heard = (await this.bridge.sttTranscribeAudio(clip.pcm, clip.rate)).trim();
      this.transcribing.set(false);
      if (heard) {
        this.handle(heard);
      } else {
        this.speakAnswer('I heard nothing. Press Voice and speak.');
      }
    } catch (error) {
      this.transcribing.set(false);
      const reason = (error instanceof Error ? error.message : String(error ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 90);
      this.speakAnswer(
        reason
          ? `I could not hear that — ${reason}.`
          : 'I could not hear that. The shell’s speech-to-text is not answering.',
      );
    }
  }

  /** Record a fixed-length question and return it as 16 kHz PCM and samples. */
  private async recordQuestion(): Promise<QuestionClip | null> {
    const Ctor = audioContextCtor();
    if (!this.micAvailable || !Ctor) {
      return null;
    }
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    let sink: GainNode | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      context = new Ctor();
      await context.resume();
      source = context.createMediaStreamSource(stream);
      processor = context.createScriptProcessor(4096, 1, 1);
      const chunks: Float32Array[] = [];
      processor.onaudioprocess = (event) => {
        chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      sink = context.createGain();
      sink.gain.value = 0;
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);

      await new Promise((resolve) => setTimeout(resolve, QUESTION_MS));
      const rate = context.sampleRate;

      source.disconnect();
      processor.disconnect();
      sink.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      await context.close();

      if (!chunks.length) {
        return null;
      }
      const samples = resample(mergeChunks(chunks), rate, SAMPLE_RATE);
      return { pcm: pcm16Base64(samples), samples, rate: SAMPLE_RATE };
    } catch {
      return null;
    } finally {
      try {
        source?.disconnect();
        processor?.disconnect();
        sink?.disconnect();
        stream?.getTracks().forEach((track) => track.stop());
        if (context && context.state !== 'closed') {
          void context.close();
        }
      } catch {
        // Cleanup is best-effort; the message already says what failed.
      }
    }
  }

  /**
   * The local hands-free loop: capture, cut utterances with the energy VAD,
   * and send each one through the same in-page Whisper. The wake phrase still
   * gates the answer, so the microphone hearing the engine does nothing.
   */
  private async startHandsFree(): Promise<void> {
    const Ctor = audioContextCtor();
    if (!Ctor || !this.micAvailable) {
      this.speakAnswer('No microphone is available, so hands-free is off.');
      return;
    }
    this.handsFree.set(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const context = new Ctor();
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;
      const vad = new EnergyVad({ maxMs: 10_000 });

      processor.onaudioprocess = (event) => {
        if (this.handsFreeBusy || !this.handsFree()) {
          return;
        }
        const chunk = new Float32Array(event.inputBuffer.getChannelData(0));
        const utterance = vad.push(chunk, performance.now());
        if (utterance) {
          void this.hearLocally(utterance, context.sampleRate);
        }
      };
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);

      this.handsFreeStream = stream;
      this.handsFreeContext = context;
      this.handsFreeProcessor = processor;
      this.handsFreeSink = sink;
      this.handsFreeVad = vad;
      this.speakAnswer('Hands-free on. Say “Hey Dorey”, then your question.');
    } catch {
      this.stopHandsFree();
      this.speakAnswer('The microphone could not be opened, so hands-free is off.');
    }
  }

  private async hearLocally(utterance: Utterance, rate: number): Promise<void> {
    if (this.handsFreeBusy) {
      return;
    }
    this.handsFreeBusy = true;
    this.transcribing.set(true);
    try {
      const samples = resample(mergeChunks(utterance.chunks), rate, SAMPLE_RATE);
      if (samples.length < SAMPLE_RATE * 0.3) {
        return;
      }
      const heard = await this.transcribe(samples);
      this.transcribing.set(false);
      if (heard) {
        this.routeWakeWord(heard);
      }
    } catch (error) {
      this.transcribing.set(false);
      const reason = (error instanceof Error ? error.message : String(error ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      this.stopHandsFree(
        reason
          ? `Hands-free stopped — ${reason}.`
          : 'Hands-free stopped because the on-device model failed.',
      );
    } finally {
      this.handsFreeBusy = false;
    }
  }

  private stopHandsFree(message?: string): void {
    const wasOn = this.handsFree();
    this.handsFree.set(false);
    this.handsFreeVad?.reset();
    this.handsFreeVad = null;
    try {
      this.handsFreeProcessor?.disconnect();
      this.handsFreeSink?.disconnect();
      this.handsFreeStream?.getTracks().forEach((track) => track.stop());
      if (this.handsFreeContext && this.handsFreeContext.state !== 'closed') {
        void this.handsFreeContext.close();
      }
    } catch {
      // Already torn down.
    }
    this.handsFreeProcessor = null;
    this.handsFreeSink = null;
    this.handsFreeStream = null;
    this.handsFreeContext = null;
    this.handsFreeBusy = false;
    if (message && wasOn) {
      this.speakAnswer(message);
    }
  }

  /**
   * The wake gate, as the hosted page hears it: the phrase must be said, or the
   * window it opened must still be warm, for a question to be answered.
   */
  private routeWakeWord(text: string): void {
    if (this.echoesAnswer(text)) {
      return;
    }
    const now = Date.now();
    const match = stripWakePhrase(text);
    if (match.woken) {
      this.awakeUntilMs = now + AWAKE_WINDOW_MS;
      if (match.rest) {
        this.handle(match.rest);
      } else {
        this.speakAnswer(wakeGreeting(''));
      }
      return;
    }
    if (this.awakeUntilMs <= now) {
      return;
    }
    if (isSleepPhrase(text)) {
      this.awakeUntilMs = 0;
      this.speakAnswer('Sleeping. Say “Hey Dorey” to wake me.');
      return;
    }
    this.awakeUntilMs = now + AWAKE_WINDOW_MS;
    this.handle(text);
  }

  private awakeUntilMs = 0;

  /** The global assistant's routed battle question (desktop hands-free). */
  private readonly onGlobalQuestion = (event: Event): void => {
    const heard = (event as CustomEvent<{ transcript?: string }>).detail?.transcript ?? '';
    if (!heard || this.echoesAnswer(heard)) {
      return;
    }
    this.handle(heard);
  };

  private handle(heard: string): void {
    this.lastHeard.set(heard);
    // A spoken question may still carry its wake phrase ("hey dorey, how much
    // paint"), and the parsers want the question, not the address.
    const match = stripWakePhrase(heard);
    const words = match.woken && match.rest ? match.rest : heard;
    // Directions are the page's map, not the room's snapshot. They work in solo
    // and in a room, so they are answered before the battle-intent parser.
    if (directionsQuestion(words)) {
      this.speakAnswer(directionsAnswer(words, this.placePose, this.places));
      return;
    }
    const intent = parseBattleIntent(words);
    if (intent === 'quiet') {
      this.setMuted(true);
      return;
    }
    if (intent === 'alerts-on') {
      this.setMuted(false);
      return;
    }
    if (intent === 'repeat') {
      this.speakAnswer(this.lastAnswerText || 'Nothing to repeat yet.');
      return;
    }
    const answer =
      battleAnswer(intent, this.battleState()) ??
      'I did not catch a battle question. Try status, or who is near.';
    this.speakAnswer(answer);
  }

  /**
   * A collision the page's own map found, said while it is happening.
   *
   * The room has no buildings, so this is the one warning the page reports into
   * the assistant rather than deriving from a snapshot. It is still shown when
   * the voice alerts are muted: muting is about the speaker, not the glass.
   */
  /**
   * The places on this street and the pose directions are measured from.
   *
   * Called from the page's own layout loop, so the reference check keeps a
   * 60 Hz call from rebuilding the list; the pose is a small assignment. The
   * page owns the map read, which is why the assistant is handed the result
   * rather than trying to read OSM itself.
   */
  setPlaces(
    places: readonly { id: string; name: string | null; kind: string; lat: number; lon: number }[],
    pose: DirectionsPose | null,
  ): void {
    if (places !== this.lastPlacesRef) {
      this.lastPlacesRef = places;
      this.places = places.map((place) => ({
        id: place.id,
        name: place.name ?? '',
        kind: place.kind,
        lat: place.lat,
        lon: place.lon,
      }));
    }
    this.placePose = pose;
  }

  reportCollision(kind: 'building' | 'traffic', reverse = 'reverse'): void {
    const line = collisionCallout(kind, reverse);
    this.showAlert(line, 'collision', 5_000);
    this.announce(line, 1_200);
  }

  /**
   * The edge of the map: a warning when a drift starts counting down, and a
   * short word when the map has brought the car back.
   *
   * The countdown is long enough that a second warning would only talk over the
   * driver's own steering, so this speaks the crossing once each way.
   */
  reportMapEdge(kind: 'outside' | 'final' | 'returned'): void {
    const line = mapEdgeCallout(kind);
    this.showAlert(line, 'warn', 4_000);
    // The three-second line has less room than the first one; cutting its gap
    // lets it follow the opening warning rather than being swallowed by it.
    this.announce(line, kind === 'final' ? 1_200 : 2_000);
  }

  private speakAnswer(text: string): void {
    this.lastAnswerText = text;
    this.lastAnswer.set(text);
    this.speak(text);
  }

  /**
   * Put a line on the glass. A higher-priority alert already less than a second
   * old is not replaced by a lower one, so a contact callout cannot bury an
   * incoming ball; the timer clears the line so a warning does not sit there
   * for the rest of the race.
   */
  private showAlert(
    text: string,
    tone: AssistantAlert['tone'],
    ttlMs = 4_500,
  ): void {
    const priority: Record<AssistantAlert['tone'], number> = {
      contact: 1,
      hit: 2,
      warn: 2,
      collision: 3,
      incoming: 4,
    };
    // `untracked`: this is called from effects, and a warning must not make the
    // snapshot effect depend on the warning it just raised.
    const current = untracked(this.alert);
    const now = Date.now();
    if (
      current &&
      now - current.atMs < 900 &&
      priority[current.tone] > priority[tone]
    ) {
      return;
    }
    this.alert.set({ text, tone, atMs: now });
    if (this.alertTimer) {
      clearTimeout(this.alertTimer);
    }
    this.alertTimer = setTimeout(() => {
      if (this.alert()?.atMs === now) {
        this.alert.set(null);
      }
    }, ttlMs);
  }

  /** An automatic callout, unless alerts are off or the last one was a moment ago. */
  private announce(text: string, minGapMs = ALERT_GAP_MS): void {
    if (this.alertsMuted()) {
      return;
    }
    const now = Date.now();
    if (now - this.lastAlertAtMs < minGapMs) {
      return;
    }
    this.lastAlertAtMs = now;
    this.lastAnswerText = text;
    this.lastAnswer.set(text);
    this.speak(text);
  }

  /**
   * Is this transcript just the answer still in the air?
   *
   * An always-on microphone hears the speaker, and an answer that names the
   * monster would otherwise ask about it again for ever. A generous tail plus
   * the words themselves: a real follow-up seconds later is still answered.
   */
  private echoesAnswer(heard: string): boolean {
    if (Date.now() - this.lastSpokeAtMs > ECHO_TAIL_MS) {
      return false;
    }
    const clean = (text: string): string =>
      text
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const said = clean(heard);
    const answer = clean(this.lastAnswerText);
    return said.length > 6 && answer.includes(said);
  }

  private nameOf(id: string): string {
    return battleName(this.battleState(), id);
  }

  private battleState(): BattleState {
    return {
      selfId: this.multiplayer.playerId(),
      players: this.multiplayer.players(),
      splats: this.multiplayer.splats(),
    };
  }
}
