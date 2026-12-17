/**
 * Energy-gated endpointing for on-box (Whisper) voice input.
 *
 * The desktop shell has no Web Speech, so continuous listening means cutting
 * the microphone stream into utterances ourselves. This is deliberately the
 * simplest detector that works for spoken commands: RMS over fixed audio
 * blocks, open after a run of loud blocks, close after a stretch of quiet.
 * No model, no dependency — a mis-detected boundary costs one Whisper run,
 * not a wrong action, because every transcript still goes through the same
 * command parsers and the planner.
 */

export interface Utterance {
  /** Float frames in capture order (the service downsamples them to 16 kHz). */
  chunks: Float32Array[];
  startedAt: number;
  endedAt: number;
}

export interface VadOptions {
  /** RMS above which a block counts as speech (float samples, 0..1). */
  threshold?: number;
  /** Consecutive loud blocks that open an utterance. */
  openBlocks?: number;
  /** Quiet time that closes an utterance. */
  closeMs?: number;
  /** Hard cap on one utterance; commands are short. */
  maxMs?: number;
  /** Anything shorter is a cough or a door, not a command. */
  minMs?: number;
  /** Audio kept before the first loud block so the onset is not clipped. */
  preRollBlocks?: number;
}

const DEFAULTS: Required<VadOptions> = {
  threshold: 0.015,
  openBlocks: 2,
  closeMs: 600,
  maxMs: 12_000,
  minMs: 350,
  preRollBlocks: 3,
};

function rms(samples: Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.sqrt(sum / samples.length);
}

export class EnergyVad {
  private readonly options: Required<VadOptions>;
  private pre: Float32Array[] = [];
  private buffer: Float32Array[] = [];
  private loudBlocks = 0;
  private speaking = false;
  private startedAt = 0;
  private silentSince: number | null = null;

  constructor(options: VadOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** True while an utterance is being captured. */
  get active(): boolean {
    return this.speaking;
  }

  /** Throw away any half-captured utterance (mode switched off, mic error). */
  reset(): void {
    this.pre = [];
    this.buffer = [];
    this.loudBlocks = 0;
    this.speaking = false;
    this.silentSince = null;
    this.startedAt = 0;
  }

  /**
   * Feed one block. Returns a finished utterance on the block that closes it,
   * otherwise null. `nowMs` is any monotonic clock in milliseconds — the
   * caller passes the audio event timestamp, so this stays a pure function of
   * its inputs and is testable without an AudioContext.
   */
  push(chunk: Float32Array, nowMs: number): Utterance | null {
    const loud = rms(chunk) >= this.options.threshold;

    if (!this.speaking) {
      this.pre.push(chunk);
      this.trimPreRoll();
      this.loudBlocks = loud ? this.loudBlocks + 1 : 0;
      if (this.loudBlocks < this.options.openBlocks) {
        return null;
      }
      // Open with the pre-roll so the first syllable is not clipped.
      this.speaking = true;
      this.buffer = this.pre.slice();
      this.pre = [];
      this.loudBlocks = 0;
      this.startedAt = nowMs;
      this.silentSince = null;
      return null;
    }

    this.buffer.push(chunk);
    if (loud) {
      this.silentSince = null;
    } else if (this.silentSince === null) {
      this.silentSince = nowMs;
    }

    const duration = nowMs - this.startedAt;
    const quietFor = this.silentSince === null ? 0 : nowMs - this.silentSince;
    const tooLong = duration >= this.options.maxMs;
    if (!tooLong && (this.silentSince === null || quietFor < this.options.closeMs)) {
      return null;
    }

    const utterance: Utterance = {
      chunks: this.buffer,
      startedAt: this.startedAt,
      // The utterance ended where speech stopped, not where the timer fired.
      endedAt: nowMs - quietFor,
    };
    this.reset();
    return duration >= this.options.minMs ? utterance : null;
  }

  private trimPreRoll(): void {
    const max = Math.max(1, this.options.preRollBlocks);
    while (this.pre.length > max) {
      this.pre.shift();
    }
  }
}
