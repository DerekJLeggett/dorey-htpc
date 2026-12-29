import { DRIVE, ENGINE } from './drive.util';
import type { EngineTone } from './drive.util';
import type { StreetFurnitureKind } from './city-drive.util';

/**
 * The siren a pursuit brings with it.
 *
 * Synthesized for the same reason the engine is — the page ships no audio file
 * — and a wail is one square wave whose pitch a slow oscillator sways. It fades
 * IN over the first moments of a pursuit rather than arriving at full volume
 * behind somebody who has just been overtaken, which is what a cruiser closing
 * from behind actually sounds like.
 */
export const SIREN = {
  /** The wail's own pitch, and how far one cycle swings it. */
  wailHz: 720,
  swingHz: 240,
  /** One sway every two seconds: the rise and fall of a car coming up behind. */
  lfoHz: 0.5,
  /** An amplitude beside the engine's ceiling of 0.35, so it is heard over the road. */
  gain: 0.18,
  /** How long the wail takes to become audible… */
  fadeSec: 0.6,
  /** …and how quickly it goes, because a stop is over the moment it happens. */
  offSec: 0.3,
} as const;

/**
 * The Apache's rotor: a low blade-passing thump rather than a note.
 *
 * A helicopter is heard as its blades long before its turbine: one low triangle
 * carries the body of the sound and a sine at the blade-passing rate swings its
 * gain, which is the "wop-wop" a person recognises. Both rise with airspeed,
 * because a rotor under load turns faster and chops the air harder.
 */
export const ROTOR = {
  /** Rotor and blade-passing rates at a hover, in Hz. */
  idleHz: 54,
  bladeHz: 11,
  /** Their rates at the room's flying ceiling. */
  maxHz: 92,
  bladeMaxHz: 18,
  /** The bed's own level: beside the engine, never over it. */
  gain: 0.16,
  idleGain: 0.07,
} as const;

/**
 * The drive's engine and brake, synthesized with WebAudio.
 *
 * There is no audio file anywhere in this app, and a street should not download
 * one to make a noise: two oscillators through a lowpass are an engine and a
 * looped noise burst through a bandpass is a brake. The class owns the whole
 * graph, so a page that never drives creates nothing and a page that leaves
 * closes the context.
 *
 * Two rules it exists to keep:
 * - **A context is created inside a user gesture.** A drive starts from a
 *   press, so `enable()` is called from there; browsers refuse to start audio
 *   otherwise, and a suspended context is silent with no error.
 * - **The graph outlives a frame.** Building nodes per frame would crackle and
 *   leak, so `update()` only moves gains and frequencies with
 *   `setTargetAtTime`, which is also what stops a sudden pitch jump reading as
 *   a click.
 *
 * Everything reaches the speakers through ONE master gain and one compressor.
 * The bed is now five layers wide (engine, sub, brake, wind, tyres) and a crash
 * lands on top of all of them; mixing those by hand with a per-node ceiling is
 * how a drive gets quiet enough to be boring and still clips on a hit. The
 * compressor lets the bed sit louder and lets the one-shots punch through it,
 * which is what "pronounced" actually means here — not a bigger number on each
 * node, but a mix that survives being loud.
 */
/**
 * Every one-shot this page asked for, newest last. A probe reads
 * `window.__driveSounds` to tell a missing sound is a logic fault and not a
 * muted speaker; it is a debug log, not a mixer.
 */
export interface SoundEvent {
  name: string;
  atMs: number;
}

const soundLog: SoundEvent[] = [];
if (typeof window !== 'undefined') {
  (window as unknown as { __driveSounds?: SoundEvent[] }).__driveSounds = soundLog;
}

function noteSound(name: string): void {
  soundLog.push({ name, atMs: Date.now() });
  if (soundLog.length > 200) {
    soundLog.shift();
  }
}

export class EngineSound {
  private ctx: AudioContext | null = null;
  /** Disconnect on mute so pending echoes cannot leak into the next drive. */
  private effects: GainNode | null = null;
  private shotNoise: AudioBuffer | null = null;
  private master: GainNode | null = null;
  private engineGain: GainNode | null = null;
  private brakeGain: GainNode | null = null;
  private osc: OscillatorNode | null = null;
  private sub: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private brakeSource: AudioBufferSourceNode | null = null;
  private windGain: GainNode | null = null;
  private windSource: AudioBufferSourceNode | null = null;
  private screechGain: GainNode | null = null;
  private screechSource: AudioBufferSourceNode | null = null;
  private rotorGain: GainNode | null = null;
  private rotorOsc: OscillatorNode | null = null;
  private rotorBlade: OscillatorNode | null = null;
  private sirenGain: GainNode | null = null;
  private sirenOsc: OscillatorNode | null = null;
  private sirenLfo: OscillatorNode | null = null;
  /** Whether the wail is wanted NOW, so a frame cannot re-schedule a fade. */
  private sirenWanted = false;
  /** A browser with no WebAudio, or a refused context: never try again. */
  private unavailable = false;
  private disposed = false;

  /**
   * Build the graph and un-suspend it, or resume one that a tab hid.
   *
   * Safe to call on every press and every frame: the first call builds, later
   * ones resume, and a browser that cannot do this is remembered rather than
   * retried.
   */
  enable(): void {
    if (this.disposed) {
      return;
    }
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }
    if (this.unavailable) {
      return;
    }
    const Ctor =
      typeof window === 'undefined'
        ? undefined
        : (window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
    if (!Ctor) {
      this.unavailable = true;
      return;
    }
    try {
      const ctx = new Ctor();
      // The bus: a small makeup gain into a soft compressor. Attack is a few
      // milliseconds so a crash keeps its transient, and the release is slow
      // enough that the compressor ducks a hit rather than pumping the road
      // between them — a bed that breathes with every wall would be worse than
      // the quiet one it replaced.
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -20;
      compressor.knee.value = 22;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.004;
      compressor.release.value = 0.2;
      compressor.connect(ctx.destination);
      const master = ctx.createGain();
      master.gain.value = 1.3;
      master.connect(compressor);
      const engine = ctx.createGain();
      engine.gain.value = 0;
      engine.connect(master);
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = ENGINE.filterIdleHz;
      filter.Q.value = 2.5;
      filter.connect(engine);
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = ENGINE.idleHz;
      osc.connect(filter);
      osc.start();
      // A square an octave down is the body under the sawtooth; one oscillator
      // alone reads as a motor whine rather than an engine.
      const sub = ctx.createOscillator();
      sub.type = 'square';
      sub.frequency.value = ENGINE.idleHz / 2;
      sub.connect(filter);
      sub.start();

      const brake = ctx.createGain();
      brake.gain.value = 0;
      brake.connect(master);
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.value = 2200;
      band.Q.value = 1.1;
      band.connect(brake);
      const source = ctx.createBufferSource();
      source.buffer = noiseBuffer(ctx);
      source.loop = true;
      source.connect(band);
      source.start();

      // The siren: a square wail through a lowpass, its pitch swayed by one
      // slow sine oscillator. Silent until `siren(true)`, and it stays in the
      // graph for the life of the context — building it per pursuit would
      // crackle on the first press and leak one node per chase.
      const siren = ctx.createGain();
      siren.gain.value = 0;
      siren.connect(master);
      const sirenFilter = ctx.createBiquadFilter();
      sirenFilter.type = 'lowpass';
      sirenFilter.frequency.value = 2400;
      sirenFilter.Q.value = 0.8;
      sirenFilter.connect(siren);
      const wail = ctx.createOscillator();
      wail.type = 'square';
      wail.frequency.value = SIREN.wailHz;
      wail.connect(sirenFilter);
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = SIREN.lfoHz;
      const swing = ctx.createGain();
      swing.gain.value = SIREN.swingHz;
      lfo.connect(swing);
      swing.connect(wail.frequency);
      wail.start();
      lfo.start();

      // Wind: the same looped noise as the brake, high-passed so it is air
      // rather than rumble. Silent until the car is actually moving, because a
      // parked car behind a running engine still makes no wind.
      const wind = ctx.createGain();
      wind.gain.value = 0;
      const air = ctx.createBiquadFilter();
      air.type = 'highpass';
      air.frequency.value = 780;
      air.Q.value = 0.7;
      const windSource = ctx.createBufferSource();
      windSource.buffer = noiseBuffer(ctx);
      windSource.loop = true;
      windSource.connect(air);
      air.connect(wind);
      wind.connect(master);
      windSource.start();

      // Tyres: noise in a narrow band, which is the squeal's shape. A wide band
      // is a hiss; a narrow one at 1.5 kHz is rubber skipping on tarmac.
      const screech = ctx.createGain();
      screech.gain.value = 0;
      const squeal = ctx.createBiquadFilter();
      squeal.type = 'bandpass';
      squeal.frequency.value = 1_500;
      squeal.Q.value = 6;
      const screechSource = ctx.createBufferSource();
      screechSource.buffer = noiseBuffer(ctx);
      screechSource.loop = true;
      screechSource.connect(squeal);
      squeal.connect(screech);
      screech.connect(master);
      screechSource.start();

      // The rotor: a low triangle through a soft filter, its gain swung by a
      // sine at the blade-passing rate. Silent until `rotor(true)`.
      const rotor = ctx.createGain();
      rotor.gain.value = 0;
      const rotorFilter = ctx.createBiquadFilter();
      rotorFilter.type = 'lowpass';
      rotorFilter.frequency.value = 320;
      rotorFilter.Q.value = 1.3;
      const rotorOsc = ctx.createOscillator();
      rotorOsc.type = 'triangle';
      rotorOsc.frequency.value = ROTOR.idleHz;
      rotorOsc.connect(rotorFilter);
      const thump = ctx.createGain();
      // Base below the latest blade assumes a swing above it: 0.1…1.0, never a
      // negative gain, which would invert the rotor instead of silencing it.
      thump.gain.value = 0.55;
      const blade = ctx.createOscillator();
      blade.type = 'sine';
      blade.frequency.value = ROTOR.bladeHz;
      const bladeDepth = ctx.createGain();
      bladeDepth.gain.value = 0.45;
      blade.connect(bladeDepth);
      bladeDepth.connect(thump.gain);
      rotorFilter.connect(thump);
      thump.connect(rotor);
      rotor.connect(master);
      rotorOsc.start();
      blade.start();

      this.ctx = ctx;
      this.master = master;
      this.engineGain = engine;
      this.brakeGain = brake;
      this.osc = osc;
      this.sub = sub;
      this.engineFilter = filter;
      this.brakeSource = source;
      this.windGain = wind;
      this.windSource = windSource;
      this.screechGain = screech;
      this.screechSource = screechSource;
      this.rotorGain = rotor;
      this.rotorOsc = rotorOsc;
      this.rotorBlade = blade;
      this.sirenGain = siren;
      this.sirenOsc = wail;
      this.sirenLfo = lfo;
      this.sirenWanted = false;
      void ctx.resume();
    } catch {
      this.unavailable = true;
    }
  }

  /**
   * Move the whole bed toward what the car is doing now.
   *
   * Five layers and the filter, each with its own time constant: the tyre layer
   * answers a slide fastest, the engine hum is the slowest, and the filter lags
   * the gain so a lift closes the note before the volume falls away. Every value
   * is clamped, because a gain outside 0–1 is a bug in a graph rather than a
   * louder car.
   */
  update(tone: EngineTone): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const at = ctx.currentTime;
    const freq = Number.isFinite(tone.freqHz) ? tone.freqHz : ENGINE.idleHz;
    this.osc?.frequency.setTargetAtTime(freq, at, 0.05);
    this.sub?.frequency.setTargetAtTime(freq / 2, at, 0.05);
    this.engineGain?.gain.setTargetAtTime(clampGain(tone.gain), at, 0.08);
    this.brakeGain?.gain.setTargetAtTime(clampGain(tone.brakeGain), at, 0.05);
    this.windGain?.gain.setTargetAtTime(clampGain(tone.windGain), at, 0.1);
    this.screechGain?.gain.setTargetAtTime(clampGain(tone.screechGain), at, 0.09);
    // The filter follows load a little slower than the gains do: a rev opens it
    // as the note rises, and a lift closes it again without a wobble.
    this.engineFilter?.frequency.setTargetAtTime(
      Number.isFinite(tone.filterHz) ? Math.max(80, tone.filterHz) : ENGINE.filterIdleHz,
      at,
      0.08,
    );
  }

  /**
   * Bring the rotor up, or take it away, priced by airspeed.
   *
   * Called every frame from the drive's own sound tick like `update`, so the
   * targets are moved rather than rebuilt; a landing fades the blades out
   * instead of cutting them. A speed outside the car's dial is clamped: flying
   * has its own (higher) ceiling and the rotor must not transpose past it.
   */
  rotor(on: boolean, speedMph = 0): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const speed = Number.isFinite(speedMph)
      ? Math.min(1, Math.max(0, speedMph) / DRIVE.maxMph)
      : 0;
    const at = ctx.currentTime;
    this.rotorOsc?.frequency.setTargetAtTime(
      ROTOR.idleHz + (ROTOR.maxHz - ROTOR.idleHz) * speed,
      at,
      0.2,
    );
    this.rotorBlade?.frequency.setTargetAtTime(
      ROTOR.bladeHz + (ROTOR.bladeMaxHz - ROTOR.bladeHz) * speed,
      at,
      0.2,
    );
    this.rotorGain?.gain.setTargetAtTime(
      on ? Math.min(ROTOR.gain, ROTOR.idleGain + speed * ROTOR.gain) : 0,
      at,
      on ? 0.25 : 0.18,
    );
  }

  /**
   * Bring the wail up, or take it away.
   *
   * Called every frame from the drive's own sound tick, so the wanted state is
   * remembered: scheduling the same ramp sixty times a second is a graph doing
   * nothing for a car that has not moved.
   */
  siren(on: boolean): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const want = !!on;
    if (want === this.sirenWanted) {
      return;
    }
    this.sirenWanted = want;
    this.sirenGain?.gain.setTargetAtTime(
      want ? SIREN.gain : 0,
      ctx.currentTime,
      want ? SIREN.fadeSec : SIREN.offSec,
    );
  }

  /**
   * A paintball bursting, or one bursting on THIS car.
   *
   * Synthesized for the same reason the engine is: the page ships no audio file.
   * A splat is a short band of noise whose centre falls fast — paint hitting a
   * panel, not a tone — and being tagged drops it lower and holds it longer,
   * because that is the one a driver has to hear over their own engine.
   */
  splat(kind: 'hit' | 'tagged' = 'hit'): void {
    noteSound(`splat:${kind}`);
    if (kind === 'tagged') {
      this.burst(920, 260, 0.26, 0.3);
      this.burst(2100, 380, 0.14, 0.16, 0.012);
      this.tone(118, 0, 0.22, 0.16, 62);
      return;
    }
    this.burst(2100, 620, 0.16, 0.24);
    this.burst(640, 220, 0.2, 0.14, 0.018);
    this.tone(190, 0, 0.12, 0.08, 95);
  }

  /**
   * A paintball leaving the barrel: a short, bright pop.
   *
   * Nothing else on this page fires, so the trigger had no sound of its own and
   * a press was silent until something was hit — the one moment a driver needs
   * to know the shot went out. A bright pop over a low thump, both short enough
   * that a held trigger's cooldown reads as a rhythm rather than a drone.
   */
  shot(kind: 'turret' | 'gatling' | 'police' = 'turret'): void {
    noteSound(kind === 'turret' ? 'shot' : `shot:${kind}`);
    if (kind === 'gatling') {
      // The nose gun's faster beat: a tighter pop with a mechanical snap.
      this.burst(2900, 1050, 0.055, 0.19);
      this.burst(610, 220, 0.08, 0.14);
      this.burst(5200, 2800, 0.022, 0.08);
      this.burst(1500, 600, 0.1, 0.07, 0.03);
      return;
    }
    if (kind === 'police') {
      // A police marker is heard from further off: deeper and with a tail.
      this.burst(2100, 720, 0.1, 0.24);
      this.burst(430, 140, 0.13, 0.2);
      this.burst(3600, 1800, 0.03, 0.12);
      this.burst(900, 280, 0.28, 0.1, 0.06);
      return;
    }
    // The roof turret: compressed-air pop, brass clack, low thump and an echo.
    this.burst(2800, 980, 0.065, 0.2);
    this.burst(520, 180, 0.1, 0.15);
    this.burst(4600, 2400, 0.024, 0.1);
    this.burst(1400, 460, 0.22, 0.095, 0.05);
    this.tone(240, 0, 0.08, 0.06, 170);
  }

  /** The kicker lifting: a cushioned thump and a short upward hiss. */
  hop(): void {
    noteSound('hop');
    this.burst(190, 70, 0.2, 0.26);
    this.tone(96, 0, 0.22, 0.18, 58);
    this.burst(520, 1600, 0.18, 0.1, 0.02);
  }

  /**
   * A piece of street furniture going over: hollow metal, wood, glass or water,
   * chosen by what the car actually hit. The speed prices it the same way a
   * crash is priced — a lamp nudged at a crawl is not a hydrant torn out at 60.
   */
  propHit(kind: StreetFurnitureKind, mph = 20): void {
    const power = clampGain(0.2 + Math.abs(mph) / 80);
    noteSound(`prop:${kind}`);
    switch (kind) {
      case 'fire_hydrant':
        this.burst(2600, 900, 0.12, power * 0.4);
        this.tone(720, 0, 0.42, power * 0.24, 430);
        this.tone(1180, 0.04, 0.32, power * 0.14, 760);
        this.burst(1400, 420, 0.85, power * 0.34, 0.05);
        this.burst(3200, 1800, 0.4, power * 0.16, 0.12);
        break;
      case 'street_lamp':
        this.tone(430, 0, 0.72, power * 0.24, 260);
        this.burst(2200, 600, 0.18, power * 0.42);
        this.burst(5600, 3400, 0.09, power * 0.2, 0.03);
        this.burst(3800, 2200, 0.1, power * 0.14, 0.12);
        break;
      case 'bench':
        this.burst(680, 190, 0.18, power * 0.42);
        this.tone(176, 0, 0.24, power * 0.2, 96);
        this.burst(1500, 520, 0.13, power * 0.2, 0.04);
        break;
      case 'tree':
        this.burst(300, 110, 0.3, power * 0.36);
        this.burst(2400, 900, 0.28, power * 0.24, 0.03);
        this.tone(84, 0, 0.34, power * 0.16, 52);
        break;
      case 'waste_basket':
      case 'post_box':
        this.tone(520, 0, 0.42, power * 0.22, 310);
        this.burst(1700, 480, 0.2, power * 0.38);
        this.burst(900, 280, 0.24, power * 0.18, 0.05);
        break;
      default:
        this.burst(1200, 320, 0.2, power * 0.34);
        this.tone(310, 0, 0.3, power * 0.18, 170);
        this.burst(3200, 1200, 0.16, power * 0.2, 0.045);
    }
  }

  /**
   * The street's foe rising: a low roar that climbs as the monster comes in.
   *
   * Two noise sweeps UP, so it reads as a rising rather than a hit, with a low
   * tone under them for the growl. Long enough to be noticed before the first
   * volley, and unlike any one-shot the car itself makes.
   */
  bossRise(): void {
    noteSound('bossRise');
    this.burst(110, 620, 1.5, 0.4);
    this.burst(62, 180, 1.8, 0.32);
    this.tone(96, 0.05, 1.3, 0.22);
    this.tone(144, 0.35, 1.2, 0.16);
  }

  /** The Phoenix spitting fire: a hot whoosh that falls away fast. */
  bossShot(): void {
    noteSound('bossShot');
    this.burst(1100, 180, 0.45, 0.34);
    this.burst(260, 70, 0.35, 0.3);
    this.tone(150, 0, 0.28, 0.16);
  }

  /** USS Arizona. Stagger the reports within one broadside, then let
   * the low pressure wave and progressively darker reflections decay. */
  shipShot(): void {
    noteSound('shipShot');
    for (const delay of [0, 0.086, 0.205]) {
      this.burst(3300, 380, 0.28, 0.42, delay);
      this.burst(480, 65, 1.15, 0.62, delay + 0.012);
      this.tone(105, delay + 0.018, 0.85, 0.28, 48);
    }
    this.tone(61, 0.07, 2.4, 0.32, 40);
    this.burst(260, 48, 2.65, 0.55, 0.16);
    this.burst(820, 150, 1.05, 0.26, 0.46);
    this.burst(490, 92, 1.35, 0.19, 0.81);
  }

  /** A direct shell strike, distinct from the distant muzzle report. */
  shipImpact(): void {
    noteSound('shipImpact');
    this.burst(3900, 730, 0.33, 0.52);
    this.tone(152, 0, 0.68, 0.36, 46);
    this.burst(640, 90, 1.35, 0.53, 0.035);
    this.tone(725, 0.08, 0.72, 0.08, 530);
    this.burst(2900, 1100, 0.54, 0.15, 0.22);
  }

  sandboxHit(kind: 'cone' | 'crate' | 'barrel' | 'barrier', mph: number): void {
    const power = Math.min(1, 0.2 + Math.abs(mph) / 55);
    noteSound('sandbox-' + kind);
    switch (kind) {
      case 'barrel':
        this.burst(1800, 250, 0.35, power * 0.4);
        this.tone(193, 0, 0.72, power * 0.21);
        this.tone(347, 0.09, 0.48, power * 0.11);
        break;
      case 'crate':
        this.burst(680, 140, 0.28, power * 0.5);
        this.burst(2400, 480, 0.21, power * 0.33, 0.052);
        this.tone(138, 0, 0.24, power * 0.23);
        break;
      case 'barrier':
        this.tone(108, 0, 0.55, power * 0.3, 52);
        this.burst(1250, 200, 0.88, power * 0.5);
        break;
      case 'cone':
        this.tone(345, 0, 0.19, power * 0.13, 142);
        this.burst(1600, 600, 0.24, power * 0.22);
    }
  }

  /** A car wrecked: the thud first, then the crumple, glass and settling debris. */
  wreck(): void {
    noteSound('wreck');
    this.burst(180, 52, 0.55, 0.34);
    this.burst(2600, 900, 0.3, 0.16);
    this.burst(900, 200, 0.7, 0.22, 0.04);
    this.burst(5200, 3200, 0.1, 0.12, 0.09);
    this.burst(4200, 2400, 0.12, 0.1, 0.18);
    this.tone(128, 0, 0.62, 0.16, 54);
  }

  /**
   * A solo car meeting a wall or another car: the one hit that used to be silent.
   *
   * The speed prices it, because that is the driver's own memory of the moment:
   * a nudge into a kerb and a 90 mph nose-in should not be the same noise. A
   * wall is the deep thud plus a scrape, a car is the same thud sharper and with
   * a metal edge, so the two are tellable apart with your eyes on the road.
   */
  crash(kind: 'building' | 'traffic', speedMph = 30): void {
    const speed = Number.isFinite(speedMph) ? Math.min(DRIVE.maxMph, Math.abs(speedMph)) : 0;
    const hit = clampGain(0.18 + (speed / DRIVE.maxMph) * 0.34);
    const hard = clampGain(hit * (0.35 + speed / DRIVE.maxMph));
    noteSound(`crash:${kind}`);
    // Bumper crack, deep body thud, crumple, glass and a debris rattle.
    this.burst(3600, 1100, 0.07, hit * 0.55);
    this.burst(150, 46, 0.46, hit);
    this.burst(2400, 500, 0.2, hit * 0.55);
    this.burst(860, 190, 0.42, hit * 0.46, 0.03);
    this.burst(5200, 3000, 0.09, hard * 0.3, 0.055);
    this.burst(3100, 1700, 0.12, hard * 0.22, 0.16);
    if (kind === 'traffic') {
      this.burst(3600, 1400, 0.14, hit * 0.4);
      this.tone(286, 0.01, 0.32, hit * 0.2, 150);
      this.burst(1700, 700, 0.26, hit * 0.25, 0.11);
      return;
    }
    // Sheet metal against stone grinds a little longer than paint against paint.
    this.burst(900, 260, 0.26, hit * 0.4);
    this.tone(122, 0, 0.5, hit * 0.26, 58);
    this.burst(4000, 900, 0.6, hit * 0.32, 0.08);
    this.burst(2600, 1200, 0.18, hit * 0.2, 0.24);
  }

  /**
   * A car passing close enough to count: air moving past the door.
   *
   * A near miss is a pass, not a hit, so this is a sweep UP through the band
   * while the other car goes by — the sound of the gap closing and opening
   * again. It is deliberately the quietest one-shot: it happens often, and it
   * should reward the ear without covering the engine it was earned beside.
   */
  whoosh(): void {
    noteSound('whoosh');
    this.burst(380, 2100, 0.3, 0.17);
    this.burst(160, 420, 0.26, 0.1);
  }

  /**
   * The chain stepping up: a two-note ping that climbs with the multiplier.
   *
   * This is the SOUND OF BEING REWARDED, and it is a pitch rather than a noise
   * burst so it cannot be mistaken for the road. A higher step is a higher
   * note, which is what makes ×2 and ×7 read as different achievements even
   * with the HUD out of sight — and the fifth above it keeps it musical rather
   * than shrill at the cap.
   */
  chain(level = 2): void {
    const step = Number.isFinite(level) ? Math.max(2, Math.min(8, Math.round(level))) : 2;
    const base = 560 * 1.09 ** (step - 2);
    noteSound(`chain:${step}`);
    this.tone(base, 0, 0.16, 0.15);
    this.tone(base * 1.5, 0.07, 0.24, 0.11);
  }

  /** Wheels back on the road: a thud priced by how far the car fell. */
  landing(metres = 1): void {
    const height = Number.isFinite(metres) ? Math.max(0, Math.min(6, metres)) : 0;
    noteSound('landing');
    this.burst(130, 44, 0.3, clampGain(0.13 + height * 0.025));
  }

  /**
   * One short pitched note, with an envelope quiet enough to start and stop.
   *
   * A bare oscillator switching on is a click, so the gain ramps up over a few
   * milliseconds and decays exponentially; the node is stopped when its tail is
   * done rather than left running silent.
   */
  private effectsBus(ctx: AudioContext): GainNode {
    if (!this.effects) {
      this.effects = ctx.createGain();
      this.effects.connect(this.master ?? ctx.destination);
    }
    return this.effects;
  }

  private tone(freqHz: number, delaySec: number, seconds: number, peak: number, endHz?: number): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed) {
      return;
    }
    try {
      const start = ctx.currentTime + Math.max(0, delaySec);
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(Math.max(40, freqHz), start);
      if (endHz) osc.frequency.exponentialRampToValueAtTime(endHz, start + seconds * 0.32);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(clampGain(peak), start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + seconds);
      osc.connect(gain);
      gain.connect(this.effectsBus(ctx));
      osc.start(start);
      osc.stop(start + seconds + 0.02);
    } catch {
      // A closed context: the drive is over, and this sound is not worth a throw.
    }
  }

  /**
   * One noise burst with a falling centre frequency.
   *
   * A fresh buffer source per call, stopped when it is done: a splat happens a
   * few times a second at most, and a permanent node per possible sound would
   * be a graph doing nothing for the rest of the drive.
   */
  private burst(startHz: number, endHz: number, seconds: number, peak: number, delaySec = 0): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed) {
      return;
    }
    try {
      const at = ctx.currentTime + delaySec;
      const source = ctx.createBufferSource();
      source.buffer = this.shotNoise ??= noiseBuffer(ctx);
      source.loop = true;
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.Q.value = 1.3;
      band.frequency.setValueAtTime(Math.max(40, startHz), at);
      band.frequency.exponentialRampToValueAtTime(Math.max(40, endHz), at + seconds);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.linearRampToValueAtTime(clampGain(peak), at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
      source.connect(band);
      band.connect(gain);
      gain.connect(this.effectsBus(ctx));
      source.start(at);
      source.stop(at + seconds + 0.02);
    } catch {
      // A closed context: the drive is over, and this sound is not worth a throw.
    }
  }

  /** Stop without tearing the graph down: a stopped drive can start again. */
  silence(): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const at = ctx.currentTime;
    this.effects?.disconnect();
    this.effects = null;
    this.engineGain?.gain.setTargetAtTime(0, at, 0.04);
    this.brakeGain?.gain.setTargetAtTime(0, at, 0.04);
    this.windGain?.gain.setTargetAtTime(0, at, 0.04);
    this.screechGain?.gain.setTargetAtTime(0, at, 0.04);
    this.rotorGain?.gain.setTargetAtTime(0, at, 0.04);
    this.sirenGain?.gain.setTargetAtTime(0, at, 0.04);
    // Forgetting the wanted state matters: a siren asked for again while the
    // graph is at zero must ramp UP, not be told it is already where it is.
    this.sirenWanted = false;
  }

  /** Leave the page: close the context, which is what releases the device. */
  dispose(): void {
    this.disposed = true;
    try {
      this.osc?.stop();
      this.sub?.stop();
      this.brakeSource?.stop();
      this.windSource?.stop();
      this.screechSource?.stop();
      this.rotorOsc?.stop();
      this.rotorBlade?.stop();
      this.sirenOsc?.stop();
      this.sirenLfo?.stop();
    } catch {
      // Already stopped by the context closing.
    }
    const ctx = this.ctx;
    this.shotNoise = null;
    this.effects = null;
    this.ctx = null;
    this.master = null;
    this.engineGain = null;
    this.brakeGain = null;
    this.osc = null;
    this.sub = null;
    this.engineFilter = null;
    this.brakeSource = null;
    this.windGain = null;
    this.windSource = null;
    this.screechGain = null;
    this.screechSource = null;
    this.rotorGain = null;
    this.rotorOsc = null;
    this.rotorBlade = null;
    this.sirenGain = null;
    this.sirenOsc = null;
    this.sirenLfo = null;
    this.sirenWanted = false;
    try {
      void ctx?.close();
    } catch {
      // Nothing to release.
    }
  }
}

/** A gain is an amplitude: anything outside 0–1 is a bug, not a louder car. */
function clampGain(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** Half a second of white noise is enough for a loop a listener cannot hear. */
function noiseBuffer(ctx: AudioContext): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * 0.5));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let index = 0; index < length; index += 1) {
    data[index] = Math.random() * 2 - 1;
  }
  return buffer;
}
