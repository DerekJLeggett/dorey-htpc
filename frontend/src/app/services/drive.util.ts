import type { MapillaryStatus, StreetImage } from '../models/mapillary.model';

/**
 * The drive view's numbers, kept pure so they can be pinned without WebGL.
 *
 * A Mapillary sequence is a straight walk of pictures a few metres apart; the
 * page walks it by METRES rather than by picture, so the road speeds up and
 * slows down like a vehicle instead of ticking from shot to shot. Everything
 * here is arithmetic over the shell's own rows — no clock, no DOM.
 */
export const DRIVE = {
  /**
   * The ceiling, and it is a DRIVE'S, not a road's: a street is 25-45, so this
   * is the speed a person asks for once, not the one the page expects. It costs
   * nothing to allow — the camera and the collision step are the same at 120 as
   * at 55 — so 120 keeps a long straight fun and still leaves the last third of
   * the dial for a genuine mistake.
   */
  maxMph: 120,
  accelMphPerSec: 20,
  brakeMphPerSec: 42,
  coastMphPerSec: 7,
  mphToMetresPerSec: 0.44704,
  /** Reverse: the brake pedal backs the car up once it has stopped. */
  reverseMph: 12,
  reverseMphPerSec: 9,
  /**
   * How far either side of the centre line a steered picture may sit.
   *
   * This bounds the PICTURE view only (`steerOffset`); the city drive is a
   * free roam on a plane and is not clamped to the road, which is why a prop
   * 6.66 m out is reachable there.
   */
  maxOffsetM: 3.2,
  steerMetresPerSec: 4.5,
  /** A hidden tab returns with a huge delta; never teleport the car. */
  maxFrameSec: 0.08,
  metresPerMile: 1609.344,
} as const;

export type DrivePad = 'throttle' | 'brake' | 'left' | 'right' | 'up' | 'down';

/**
 * The controls line under the windshield.
 *
 * A driver on a pad is not sent looking for keys they cannot press: the same
 * sentence names the buttons that are actually under their thumbs. The pads are
 * the standard W3C mapping the page already reads — left stick steer and
 * pedals, A the trigger, Y the turret, B the kicker, the right stick the look,
 * and the D-pad the view height — so the two lines are one list in two hands.
 */
export function controlsLine(pad: boolean): string {
  // The DEFAULT scheme, kept here so this module stays import-free for the
  // `node --test` reader; the page's live line is built from the player's own
  // bindings by `controls.util.ts`, with the same words.
  return pad
    ? 'Left stick steer · LT/RT pedals · A fire · Y turret · B jump · Right stick look · D-pad view'
    : 'W/S pedals · A/D steer · Space fire · T turret · J jump · Q/E look · ↑/↓ view';
}

/**
 * How hard a control is held, as a fraction of its travel.
 *
 * A gamepad trigger is ANALOG, and a throttle that only knows `pressed` is a
 * switch: a flight stick's spring-loaded trigger half-pulled is half a request
 * for power, and the same pull on a brake pedal is half the deceleration. A key
 * or an on-screen pad has no travel, so a press is 1. Anything unreadable is 0
 * rather than NaN — a controller that reports nothing is not a full pull.
 */
export function holdAmount(value: number | boolean): number {
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/**
 * The engine's own numbers, in Hz and linear gain.
 *
 * The sound is SYNTHESIZED, because this app ships no audio assets and a drive
 * should not download a sample to make a noise. The pitch walks an
 * octave-shaped curve rather than a straight line, so a car at 60 mph sounds
 * like a car and not like a siren, and the gains are set to sit UNDER the
 * master compressor (`EngineSound`) instead of beside it: a sawtooth at 0.5 is
 * loud on a TV, but peaks are what that compressor exists to catch, so these
 * are the levels a driver hears rather than the levels a graph adds up.
 *
 * The bed has four layers, and each one is a different fact about the drive:
 * the hum says the engine is turning (throttle and speed), the brake says the
 * pedal is down, the wind says the car is MOVING (the one cue speed alone
 * gives), and the squeal says the tyres are sliding — the same slip the stunt
 * chain pays for, so the corner a driver is proud of is the corner they hear.
 */
export const ENGINE = {
  /** Idle, and the floor a stationary engine still hums at while revving. */
  idleHz: 46,
  /** Flat out at `DRIVE.maxMph`. */
  maxHz: 132,
  idleGain: 0.05,
  /** How much a pressed throttle adds to the hum. */
  loadGain: 0.16,
  /** How much speed alone adds, for a car coasting with the pedal up. */
  speedGain: 0.07,
  /** The hum's ceiling: above this a sawtooth is a horn, not an engine. */
  maxGain: 0.5,
  /** How far the lowpass opens at load: a rev is brighter, not just louder. */
  filterIdleHz: 620,
  filterMaxHz: 1_900,
  /** Brake squeal, only while the car is really moving. */
  brakeGain: 0.2,
  brakeMaxGain: 0.32,
  /** Below this a car is stationary, so nothing is heard and nothing brakes. */
  stillMph: 0.4,
  /** A brake at walking pace is a pad, not a squeal. */
  brakeMinMph: 3,
  /**
   * Road and wind noise: the layer that makes speed audible on its own.
   *
   * A car coasting with the pedal up used to be almost silent, which made a
   * fast road feel like a slow one seen closer. This rises steeply with speed
   * and starts above walking pace, where a tyre actually makes noise.
   */
  windMinMph: 8,
  windMaxGain: 0.18,
  /** Tyre squeal under a slide, and the slide that is too small to hear. */
  screechMinMph: 18,
  screechMinDeg: 7,
  screechMaxGain: 0.22,
} as const;

export interface EngineTone {
  /** The engine's pitch, Hz. */
  freqHz: number;
  /** 0–1: what the engine hum is worth this frame (0 is silence). */
  gain: number;
  /** 0–1: the brake's own noise, on top of the engine. */
  brakeGain: number;
  /** 0–1: road and wind noise, the layer speed is heard in. */
  windGain: number;
  /** 0–1: tyre squeal while the car is sliding, on top of the road. */
  screechGain: number;
  /** The engine's lowpass cutoff, Hz: load brightens the hum as well as raising it. */
  filterHz: number;
}

/**
 * What the car should sound like, from what it is doing.
 *
 * A stationary car with the pedal up is SILENT on purpose: an always-on hum is
 * noise a person cannot turn off without muting the page, and this is a
 * background drive, not a simulator. Throttle adds pitch and volume at a
 * standstill (revving), speed raises the pitch steeply and the volume gently,
 * and the brake is its own layer — audible only above `brakeMinMph`, where a
 * brake makes a sound rather than a stop.
 */
export function engineTone(input: {
  speedMph: number;
  throttle?: number | boolean;
  brake?: number | boolean;
  /** Degrees off the nose the wheels are carrying, for the tyre squeal. */
  slipDeg?: number;
}): EngineTone {
  const speed = Number.isFinite(input.speedMph)
    ? Math.min(DRIVE.maxMph, Math.max(0, input.speedMph))
    : 0;
  const throttle = holdAmount(input.throttle ?? 0);
  const brake = holdAmount(input.brake ?? 0);
  const slip = Number.isFinite(input.slipDeg) ? Math.abs(input.slipDeg ?? 0) : 0;
  const part = speed / DRIVE.maxMph;
  const pitch = part ** 0.65;
  const freqHz = ENGINE.idleHz + (ENGINE.maxHz - ENGINE.idleHz) * pitch + throttle * 12;
  const moving = speed > ENGINE.stillMph;
  const gain =
    !moving && throttle < 0.02
      ? 0
      : Math.min(
          ENGINE.maxGain,
          ENGINE.idleGain + ENGINE.loadGain * throttle + ENGINE.speedGain * pitch,
        );
  const brakeGain =
    speed > ENGINE.brakeMinMph && brake > 0.02
      ? Math.min(ENGINE.brakeMaxGain, ENGINE.brakeGain * brake * Math.min(1, speed / 25))
      : 0;
  // Wind is the SOUND OF THE ROAD, so it starts where a tyre starts hissing and
  // rises faster than the speed does: 60 mph should sound twice as busy as 30,
  // not one and a bit times. Squaring the travel is that curve without a table.
  const windPart =
    speed > ENGINE.windMinMph
      ? Math.min(1, (speed - ENGINE.windMinMph) / (DRIVE.maxMph - ENGINE.windMinMph))
      : 0;
  const windGain = ENGINE.windMaxGain * windPart ** 2;
  // Squeal is priced by how far past a real slide the car is, and only while it
  // is moving fast enough for the tyres to complain rather than scrape.
  const screechGain =
    speed > ENGINE.screechMinMph && slip > ENGINE.screechMinDeg
      ? Math.min(
          ENGINE.screechMaxGain,
          ((slip - ENGINE.screechMinDeg) / 14) * ENGINE.screechMaxGain,
        )
      : 0;
  // Load opens the filter: a stationary car revving is a dark rumble, and a car
  // flat out is a harder, brighter note. Volume alone made a rev read as louder
  // rather than as more work.
  const filterHz =
    ENGINE.filterIdleHz +
    (ENGINE.filterMaxHz - ENGINE.filterIdleHz) * (pitch * 0.6 + throttle * 0.4);
  return { freqHz, gain, brakeGain, windGain, screechGain, filterHz };
}

export interface DrivePoint {
  /** The picture the viewer is nearest to (0-based). */
  index: number;
  /** The picture being blended towards; equals `index` at either end. */
  next: number;
  /** 0 at `index`, 1 at `next`. */
  blend: number;
}

export interface DrivePlace {
  name: string;
  lat: number;
  lon: number;
}

/** A few streets worth starting on, one per continent and a couple of islands. */
export const PRESETS: readonly DrivePlace[] = [
  // Tempe Town Lake, on East Rio Salado Parkway: the Phoenix boss's street runs
  // beside the lake, inside the USS Arizona's 650 m gun reach. Downtown Phoenix
  // is 13 km away, where the ship could never be part of the fight.
  { name: 'Phoenix', lat: 33.4302, lon: -111.936 },
  // Tempe Town Lake, where the USS Arizona is at anchor: the one city on this
  // list whose street has a landmark to fly over.
  { name: 'Tempe', lat: 33.4332, lon: -111.9355 },
  { name: 'Manhattan', lat: 40.758, lon: -73.9855 },
  { name: 'London', lat: 51.5074, lon: -0.1278 },
  { name: 'Paris', lat: 48.8586, lon: 2.2945 },
  { name: 'Tokyo', lat: 35.6595, lon: 139.7005 },
  { name: 'Sydney', lat: -33.8688, lon: 151.2093 },
  { name: 'Rio', lat: -22.9519, lon: -43.2105 },
  { name: 'Cape Town', lat: -33.9249, lon: 18.4241 },
  { name: 'Singapore', lat: 1.2834, lon: 103.8607 },
  { name: 'Reykjavík', lat: 64.1466, lon: -21.9426 },
];

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/** Great-circle metres between two points. */
export function haversineMetres(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = radians(toLat - fromLat);
  const dLon = radians(toLon - fromLon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(fromLat)) * Math.cos(radians(toLat)) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Metres from the first picture to each picture, in drive order. */
export function cumulativeMetres(rows: StreetImage[]): number[] {
  const out: number[] = [];
  let total = 0;
  rows.forEach((row, index) => {
    if (index > 0) {
      const previous = rows[index - 1];
      total += haversineMetres(previous.lat, previous.lon, row.lat, row.lon);
    }
    out.push(total);
  });
  return out;
}

export function sequenceMetres(cumulative: number[]): number {
  return cumulative.length ? cumulative[cumulative.length - 1] : 0;
}

/** Where a travelled distance sits along the sequence, and how much to blend. */
export function driveAt(cumulative: number[], metres: number): DrivePoint {
  const last = cumulative.length - 1;
  if (last <= 0) {
    return { index: 0, next: 0, blend: 0 };
  }
  const at = clamp(metres, 0, cumulative[last]);
  let index = 0;
  while (index < last && cumulative[index + 1] <= at) {
    index += 1;
  }
  if (index >= last) {
    return { index: last, next: last, blend: 0 };
  }
  const span = cumulative[index + 1] - cumulative[index];
  const blend = span > 0.01 ? clamp((at - cumulative[index]) / span, 0, 1) : 0;
  return { index, next: index + 1, blend };
}

/**
 * One frame of the speedometer: accelerate, brake, or coast down.
 *
 * Both pedals are AMOUNTS, not switches (see `holdAmount`): a trigger pulled
 * halfway accelerates at half the rate, so the car's speed rises in proportion
 * to the travel pulled rather than jumping to a full-throttle climb. A key press
 * is 1 and behaves exactly as it always did.
 */
export function integrateSpeed(
  mph: number,
  throttle: number | boolean,
  brake: number | boolean,
  dtSec: number,
  maxMph: number = DRIVE.maxMph,
): number {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const start = clamp(mph, -DRIVE.reverseMph, maxMph);
  const gas = holdAmount(throttle);
  const pedal = holdAmount(brake);
  // The brake is the same pedal in both directions: it slows a moving car to a
  // stop and then backs it up, which is what the down pad still read as dead
  // below 1 mph. Throttle from a reverse stops the car before driving it on.
  if (gas > 0) {
    return clamp(start + DRIVE.accelMphPerSec * gas * dt, -DRIVE.reverseMph, maxMph);
  }
  if (pedal > 0) {
    // Braking always brings the car to rest first; reverse is the NEXT frame.
    // A crawl that turned straight into backwards motion read as a bug.
    if (start > 0) {
      return clamp(start - DRIVE.brakeMphPerSec * pedal * dt, 0, maxMph);
    }
    return clamp(start - DRIVE.reverseMphPerSec * pedal * dt, -DRIVE.reverseMph, 0);
  }
  // Coasting comes back to rest from either side, never through it.
  const coast = Math.sign(start) * Math.min(Math.abs(start), DRIVE.coastMphPerSec * dt);
  return clamp(start - coast, -DRIVE.reverseMph, maxMph);
}

/**
 * How high over the street the drive's camera may climb, in metres.
 *
 * Up and down are the VIEW's height, not the car's: the street is the road a
 * person is driving, and the camera is the only thing that can rise over it (a
 * car that flew would have to leave the road the whole page is built on). The
 * mapping from a height to a zoom and a tilt is the camera's own business — see
 * `cityCameraView`.
 */
export const ALTITUDE = {
  /** High enough to see a district; low enough that the street is still there. */
  maxM: 120,
  /**
   * Metres a second at full press. Rising and lowering a view is a press, not a
   * climb, and the same linear rule as the pedals: half the travel is half the
   * rate.
   */
  metresPerSec: 30,
} as const;

/** One frame of the view height: up, down, or neither. Never leaves 0..max. */
export function integrateAltitude(
  metres: number,
  up: number | boolean,
  down: number | boolean,
  dtSec: number,
): number {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const start = clamp(metres, 0, ALTITUDE.maxM);
  const rise = holdAmount(up) - holdAmount(down);
  return clamp(start + rise * ALTITUDE.metresPerSec * dt, 0, ALTITUDE.maxM);
}

/** `street level` or `18 m up`, for the HUD. */
export function altitudeLine(metres: number): string {
  const height = Math.round(clamp(metres, 0, ALTITUDE.maxM));
  return height <= 0 ? 'street level' : `${height} m up`;
}

/**
 * `70 m up` for a FLIER, at the room's ceiling rather than the camera's.
 *
 * `altitudeLine` clamps to the view height (120 m) because a car's camera never
 * goes higher; a plane may climb to 300, and a HUD that stopped reading at 120
 * would claim the ceiling at less than half of it.
 */
export function flightAltitudeLine(metres: number, ceiling = 300): string {
  const height = Math.round(clamp(metres, 0, ceiling));
  return height <= 0 ? 'on the road' : `${height} m up`;
}

/** Lateral position on the road: left/right moves it, idle drifts back to centre. */
export function steerOffset(offsetM: number, direction: number, dtSec: number): number {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const start = clamp(offsetM, -DRIVE.maxOffsetM, DRIVE.maxOffsetM);
  const input = clamp(direction, -1, 1);
  if (input === 0) {
    const back = Math.sign(start) * Math.min(Math.abs(start), DRIVE.steerMetresPerSec * 0.6 * dt);
    return clamp(start - back, -DRIVE.maxOffsetM, DRIVE.maxOffsetM);
  }
  return clamp(start + input * DRIVE.steerMetresPerSec * dt, -DRIVE.maxOffsetM, DRIVE.maxOffsetM);
}

/**
 * The arcade vehicle's numbers.
 *
 * There is deliberately no tyre model here: nothing in a lateral-force curve or
 * a weight-transfer term can be FELT through a thumbstick, and on a 6 m street
 * the only thing a simulator's numbers buy is a car that is harder to place.
 * What this models is the three things a person does notice — the wheel takes a
 * moment to reach lock, a car cannot rotate while it is standing still, and a
 * hard corner at speed runs WIDE rather than turning like a turntable.
 *
 * The numbers are tuned for a full-throw thumbstick on a TV: full lock is about
 * a third of a second, slip only begins at ~17 mph (a street corner is not a
 * drift), and no slide scrubs more than 6 mph a second ON DRY TARMAC, so a
 * long corner is still a drive rather than a spin cycle. A wet or snowy road
 * passes a lower `grip` (see `city-drive.util.ts`'s `roadCondition`), which
 * widens the slip and sheds more speed through it — the same corner, driven
 * less well.
 *
 * The same numbers live in `multiplayer.rs` (`STEER_*`/`YAW_*`/`SLIP_*`), so a
 * room's car and a solo car are one vehicle. Change both together; the Rust
 * test `the_room_turns_like_the_page_and_never_on_the_spot` is where a drift
 * between them shows up.
 */
export const VEHICLE = {
  /** Full lock in about a third of a second. */
  steerRatePerSec: 3.2,
  /** A release centres the wheels faster than a press winds them on. */
  steerReturnPerSec: 6,
  /** Degrees a second at full lock, before the speed curve below. */
  yawDegPerSec: 58,
  /** Below this the wheels barely roll, so the nose barely comes round. */
  yawFloorMps: 2.6,
  /** The speed at which the curve has already halved the yaw rate. */
  yawHalfMps: 34,
  /** The slip angle at full lock once the car is really moving. */
  slipDeg: 20,
  /** Parking is never a drift, so slip arrives above this speed (~17 mph). */
  slipFromMps: 7.5,
  /** Full slip at ~54 mph, where a corner really is a slide. */
  slipFullMps: 24,
  /** Rubber scrubbed off in a slide, at full slip, in mph a second. */
  scrubMphPerSec: 6,
  /** The angle below which the HUD says nothing: a corner is not a drift. */
  slipNoticeDeg: 4,
  /**
   * How fast the tyres kill sideways velocity, per second, at a crawl.
   *
   * The car carries a real velocity VECTOR: the nose swings with the wheel, the
   * velocity stays where it was in the world, and whatever is left sideways to
   * the nose is bled off by the tyres at this rate. A crawling car re-aims its
   * velocity almost at once (a street corner is not a drift)...
   */
  lateralGripLow: 10,
  /**
   * ...and at speed the tyres hold on much less firmly, so the car is carried
   * wide of its nose before it comes round. The slip a steady turn settles at is
   * `atan(yaw rate / grip)`: with the nose turning at ~0.59 rad/s at 54 mph,
   * 1.2 per second is 26° if the speed were held, and about 21° in practice
   * because a slide bleeds speed (the old model's fixed 20°). It tapers with
   * speed on its own — ~17° at 90 mph — instead of being put in.
   */
  lateralGripHigh: 1.2,
} as const;

/**
 * How hard the tyres hold the car's sideways velocity at this speed, per second.
 *
 * It follows the same smooth speed curve the slip angle always did, so nothing
 * kinks at the crossover.
 */
export function lateralGrip(mps: number): number {
  const share = slipShare(mps);
  return VEHICLE.lateralGripLow + (VEHICLE.lateralGripHigh - VEHICLE.lateralGripLow) * share;
}

/** One frame of the steering wheel: it eases toward the input, never steps. */
export function steerToward(steer: number, input: number, dtSec: number): number {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const start = clamp(steer, -1, 1);
  const want = clamp(input, -1, 1);
  // Winding on and straightening are separate rates, so letting go always
  // straightens faster than holding on turns. Crossing the centre is a
  // straighten too: the wheels pass through zero before they turn the other way.
  const centring = want === 0 || (start !== 0 && Math.sign(start) !== Math.sign(want));
  const rate = centring ? VEHICLE.steerReturnPerSec : VEHICLE.steerRatePerSec;
  const delta = want - start;
  const step = rate * dt;
  return Math.abs(delta) <= step ? want : start + Math.sign(delta) * step;
}

/**
 * How much of full lock becomes yaw at this speed.
 *
 * Zero at a standstill — a car is not a turntable — most just off idle, and
 * ebbing as speed rises, which is arcade understeer: a fast corner feels wide
 * because the nose is allowed less rotation the faster it is going.
 */
export function yawShare(mps: number): number {
  const speed = Math.abs(mps);
  const rolling = clamp(speed / VEHICLE.yawFloorMps, 0, 1);
  return rolling / (1 + speed / VEHICLE.yawHalfMps);
}

/** The share of the full slip angle this speed can hold, 0..1. */
export function slipShare(mps: number): number {
  const speed = Math.abs(mps);
  // A CURVE, not a line: the straight ramp kinked at both ends, so a car
  // crossing ~17 mph gained slip in a single frame. Smoothstep keeps the same
  // ends — none below `slipFromMps`, all of it at `slipFullMps` — without the
  // step. The room and the Rust room carry the same curve.
  const at = clamp(
    (speed - VEHICLE.slipFromMps) / (VEHICLE.slipFullMps - VEHICLE.slipFromMps),
    0,
    1,
  );
  return at * at * (3 - 2 * at);
}

/**
 * The tyre's own friction curve, in the shape the engine defaults describe.
 *
 * Unity's `WheelCollider` and Bullet's `btRaycastVehicle` both price lateral
 * force with four numbers: an EXTREMUM slip where the tyre makes its most side
 * force, and an ASYMPTOTE it falls back to once it is sliding instead of
 * gripping. This is the same curve, in units of `VEHICLE.slipDeg` (1 is full
 * lock on dry tarmac).
 *
 * The slip ANGLE is deliberately not curved: an angle does not do that, and a
 * car sliding at 60 mph still points well off its travel. What the curve prices
 * is the FORCE the tyres are making, which is what a slide costs in speed — past
 * full lock an extra degree buys less drag than the first one did, and no slide
 * is ever free.
 */
export const SLIP_CURVE = {
  /** Side force peaks at full lock, which is the angle the model caps at. */
  extremumSlip: 1,
  extremumValue: 1,
  /** `stepVehicle` already caps the angle here (1.6 × full lock). */
  asymptoteSlip: 1.6,
  asymptoteValue: 0.72,
} as const;

/** The share of peak side force the tyres still make at this slip, 0..1. */
export function slipGrip(deg: number): number {
  const slip = Math.abs(deg) / VEHICLE.slipDeg;
  if (slip <= SLIP_CURVE.extremumSlip) {
    return clamp(slip / SLIP_CURVE.extremumSlip, 0, 1) * SLIP_CURVE.extremumValue;
  }
  const fall = clamp(
    (slip - SLIP_CURVE.extremumSlip) / (SLIP_CURVE.asymptoteSlip - SLIP_CURVE.extremumSlip),
    0,
    1,
  );
  return SLIP_CURVE.extremumValue - (SLIP_CURVE.extremumValue - SLIP_CURVE.asymptoteValue) * fall;
}

/**
 * How far the nose points off the way the car is travelling, in degrees.
 *
 * Positive is a right-hand corner: the nose is right of the travel, which is
 * what a drift looks like from the pavement. It mirrors with reverse, so a car
 * backing round a corner reads the same way it drives round one.
 */
export function slipDeg(steer: number, mps: number): number {
  const sign = mps < 0 ? -1 : 1;
  return clamp(steer, -1, 1) * VEHICLE.slipDeg * slipShare(mps) * sign;
}

/**
 * The HUD's word for a slide, or null when the car is driving normally.
 *
 * The angle alone is a number nobody can size (is 12° a lot?), so it says which
 * way the car is travelling relative to its nose — the direction a drift is
 * seen from the pavement. Silence below `slipNoticeDeg`: a car cornering at 25
 * mph is not drifting, and a permanent line reads as a gauge rather than news.
 * NaN is silence, never a made-up angle.
 */
export function slipLine(deg: number): string | null {
  if (!Number.isFinite(deg)) {
    return null;
  }
  const angle = Math.abs(deg);
  if (angle < VEHICLE.slipNoticeDeg) {
    return null;
  }
  return `Drifting ${Math.round(angle)}° ${deg > 0 ? 'right' : 'left'}`;
}

/**
 * How fast a car must still be moving for a slide to be worth showing.
 *
 * A stop can leave a huge last read behind it: `slipDeg` is
 * `atan2(lateral, forward)`, so a car brought to rest with any sideways
 * velocity left is 90° off its nose for the frames before the tyres finish the
 * job — a traffic car or a wall left the chip reading "Drifting 90° right" on a
 * car with its wheels stopped. The chip is a fact about driving, so the hold
 * gives way to the truth rather than outliving it.
 */
export const SLIP_STILL_MPH = 1;

/**
 * How long the HUD keeps saying "Drifting" after the slide has ended.
 *
 * The chip is news, and news that disappears in the frame it happens is not
 * read: a car straightens out of a corner at `steerReturnPerSec`, so the last
 * degrees of a real slide went by inside a single blink and the driver looking
 * at the road never saw the word. Half a second is long enough to catch, and
 * short enough that a parked car is never announced as drifting.
 */
export const SLIP_HOLD_MS = 500;

/** The slide the HUD is showing, and how long it may keep showing it. */
export interface SlipHold {
  /** The angle the HUD shows, degrees (signed like `slipDeg`). */
  deg: number;
  /** When the held angle stops standing in, on the caller's clock. */
  untilMs: number;
}

export const SLIP_HOLD_START: SlipHold = { deg: 0, untilMs: 0 };

/**
 * One frame of the HUD's slide read.
 *
 * A slide at or above `slipNoticeDeg` is shown and its hold refreshed; below
 * it the last angle stands in until the hold runs out, then the HUD goes quiet.
 * The angle is kept, not frozen to the threshold, so the chip reads the slide
 * that actually happened rather than a made-up 4°.
 *
 * A car that is not MOVING has no slide to report, whatever the last frame
 * said: a hold that outlived the car's speed announced a parked car as
 * drifting, which is exactly the frame a driver is most likely to look at.
 */
export function holdSlip(
  hold: SlipHold,
  deg: number,
  nowMs: number,
  moving = true,
): SlipHold {
  if (!moving) {
    return { ...SLIP_HOLD_START };
  }
  const angle = Number.isFinite(deg) ? deg : 0;
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  if (Math.abs(angle) >= VEHICLE.slipNoticeDeg) {
    return { deg: angle, untilMs: now + SLIP_HOLD_MS };
  }
  return now < hold.untilMs ? hold : { deg: angle, untilMs: 0 };
}

/** A car's frame: where it points, which way it carries, and how hard it is turning. */
export interface VehicleState {
  /** Signed forward speed, mph: the part of the velocity ALONG the nose. */
  speedMph: number;
  /** The way the NOSE points, degrees clockwise from north. */
  bearing: number;
  /** The steering wheel, -1..1. Smoothed by `stepVehicle`, never the raw press. */
  steer: number;
  /**
   * The part of the velocity to the RIGHT of the nose, m/s. Absent means 0: the
   * car is rolling exactly where it points, which is every caller that predates
   * the velocity vector.
   */
  lateralMps?: number;
}

export interface VehicleStep extends VehicleState {
  /** The sideways velocity after the tyres have had their say, m/s. */
  lateralMps: number;
  /** The way the car is actually TRAVELLING, degrees (the nose minus the slip). */
  moveBearing: number;
  /**
   * The speed along `moveBearing`, mph: the whole velocity, signed like the
   * forward speed (negative backing up). This is what moves the car; `speedMph`
   * is only the part of it the pedals and the dial care about.
   */
  moveMph: number;
  /** Slip angle in degrees, positive with the nose right of the travel. */
  slipDeg: number;
}

const normalise360 = (degrees: number): number => ((degrees % 360) + 360) % 360;

/**
 * One frame of the car: the wheel, the nose, and a velocity that has to catch up.
 *
 * The car carries a velocity VECTOR — along its nose and across it — instead of
 * a speed and an invented slip angle. The pedals work on the part along the
 * nose (`integrateSpeed`, so the pedals, the reverse gear and the 120 mph
 * ceiling are untouched); the wheel swings the nose at a rate the speed allows,
 * which leaves the velocity pointing off to one side of it, and the tyres bleed
 * that sideways part off at `lateralGrip` a second. So:
 *
 *   - a hard corner at speed runs wide and settles into a slide, and the slip
 *     angle is whatever that works out to rather than a number put in;
 *   - straightening up pulls the car back onto the line over a fraction of a
 *     second, which is weight the old model had no way to give;
 *   - a hit, a kicker or a slick road can all hand the car sideways velocity and
 *     it will carry on sliding until the tyres take it back — the same state
 *     `wall-response.ts` feeds in when a car scrapes a building.
 *
 * Less grip (`roadCondition`) is a slower turn of the nose AND a longer slide,
 * the same corner driven less well.
 */
export function stepVehicle(
  state: VehicleState,
  input: { throttle: number | boolean; brake: number | boolean; steering: number; airborne?: boolean },
  dtSec: number,
  maxMph: number = DRIVE.maxMph,
  /** Tyre bite, 1 dry: less grip is a wider slip (see `roadCondition`). */
  grip: number = 1,
): VehicleStep {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const traction = clamp(grip, 0.2, 1);
  const steer = steerToward(state.steer, input.steering, dt);
  // The wheel still winds on in flight, ready for touchdown. Only contact
  // with the road can change the horizontal velocity or turn the chassis.
  const contact = input.airborne ? 0 : traction;
  const driven = input.airborne
    ? state.speedMph
    : integrateSpeed(
        state.speedMph,
        holdAmount(input.throttle) * traction,
        holdAmount(input.brake) * traction,
        dt,
        maxMph,
      );
  const forward0 = driven * DRIVE.mphToMetresPerSec;
  const lateral0 = Number.isFinite(state.lateralMps) ? (state.lateralMps as number) : 0;
  // Reversing swings the nose the other way, and a stopped car does not swing
  // it at all: `sign(0)` is 0, which is exactly a turntable that is off. Less
  // grip is a slower turn of the nose as well — a slick road is steered early.
  const yaw = steer * VEHICLE.yawDegPerSec * yawShare(forward0) * Math.sign(forward0) * contact;
  const bearing = normalise360(state.bearing + yaw * dt);
  // The nose swings and the velocity does not: re-express it in the new frame.
  const turn = (yaw * dt * Math.PI) / 180;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  const forward = forward0 * cos + lateral0 * sin;
  const swung = lateral0 * cos - forward0 * sin;
  // The tyres take the sideways part back. Exact exponential decay, so a long
  // frame is not a stronger grip.
  const lateral =
    Math.abs(swung) < 1e-4 && contact ? 0 : swung * Math.exp(-lateralGrip(forward) * contact * dt);
  // The angle the nose points off the travel, positive nose-right. It mirrors
  // with reverse, so backing round a corner reads the way driving round one does.
  const direction = forward < 0 ? -1 : 1;
  const slipTrue = (((Math.atan2(-lateral, Math.abs(forward)) * 180) / Math.PI) * direction) || 0;
  const moveBearing = normalise360(bearing - slipTrue);
  // A slide costs speed in the square of the slip — momentum, so a long drift is
  // a slow one — and the tyre curve flattens its tail: past full lock the tyres
  // are sliding, so an extra degree buys less drag than the first one did. Less
  // grip costs MORE, because the tyres have less to push the car along with.
  // The price is capped where the old model capped the angle (1.6 x full lock):
  // a car sent sideways by a wall is not billed a full spin.
  const slipPriced = clamp(slipTrue, -VEHICLE.slipDeg * 1.6, VEHICLE.slipDeg * 1.6);
  const slide = clamp(Math.abs(slipPriced) / VEHICLE.slipDeg, 0, SLIP_CURVE.asymptoteSlip);
  const scrub = input.airborne
    ? 0
    : (VEHICLE.scrubMphPerSec * slide * slide * slipGrip(slipPriced) * dt) / traction;
  const rolledMph = forward / DRIVE.mphToMetresPerSec;
  const speedMph = clamp(
    rolledMph - Math.sign(rolledMph) * Math.min(Math.abs(rolledMph), scrub),
    -DRIVE.reverseMph,
    maxMph,
  );
  const lateralMph = lateral / DRIVE.mphToMetresPerSec;
  const moveMph = direction * Math.hypot(speedMph, lateralMph);
  return { speedMph, bearing, lateralMps: lateral, moveBearing, moveMph, steer, slipDeg: slipTrue };
}

/**
 * The shell's own sentence out of a rejected invoke.
 *
 * Tauri rejects with the Rust error STRING, not an `Error`, so a page that only
 * reads `(error as Error).message` gets `undefined` and replaces the one
 * sentence worth showing with a generic apology (bench 2026-11-23: the live
 * drive page answered "Mapillary could not answer." over the shell's "No
 * Mapillary token is saved on this box yet…").
 */
export function reasonText(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) {
      return message.trim();
    }
  }
  return fallback;
}

/** `33.4484° N, 112.0740° W` — the same shape the world page prints. */
export function placeText(lat: number, lon: number): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const we = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(4)}° ${ns}, ${Math.abs(lon).toFixed(4)}° ${we}`;
}

/**
 * The car's kicker: a hop priced by where it must get to and how long it should
 * take, rather than by a gravity and a launch picked by hand.
 *
 * `h = v₀²/2g` and `t = v₀/g`, solved the other way round: `2h/t` is the launch
 * that reaches the height exactly at the apex, and `2h/t²` the gravity that
 * brings the car back in the same time. A shade under three g, which is the
 * standard trick — at 9.8 the hop is over before a driver can read it.
 *
 * The room keeps the same numbers (`JUMP_*` in `host/room.mjs`), so a solo hop
 * and a room hop are one jump.
 */
const JUMP_HEIGHT_M = 5;
const JUMP_APEX_SEC = 0.6;
export const JUMP = {
  heightM: JUMP_HEIGHT_M,
  apexSec: JUMP_APEX_SEC,
  /** Below this the car is parked, and a parked car does not jump. */
  minMph: 18,
  launchMps: (2 * JUMP_HEIGHT_M) / JUMP_APEX_SEC,
  gravityMps2: (2 * JUMP_HEIGHT_M) / (JUMP_APEX_SEC * JUMP_APEX_SEC),
} as const;

/** One frame of a car in the air: up under the launch, then down, never below 0. */
export function stepHop(
  altitudeM: number,
  climbMps: number,
  dtSec: number,
): { altitudeM: number; climbMps: number } {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const next = climbMps - JUMP.gravityMps2 * dt;
  // Trapezoid, not the launch value alone: that step is exact for a parabola,
  // where the plain one overshoots the apex by `g·t·dt/2`.
  const up = Math.max(0, altitudeM) + ((climbMps + next) / 2) * dt;
  if (up <= 0) {
    return { altitudeM: 0, climbMps: 0 };
  }
  return { altitudeM: up, climbMps: next };
}

/**
 * The car's own weak words for a hop: nothing on the road, or how high it is.
 */
export function hopLine(metres: number): string | null {
  if (!Number.isFinite(metres) || metres < 0.5) {
    return null;
  }
  return `Air ${Math.round(metres)} m`;
}

/** The metres a solo flier slides sideways at full stick, per second. */
export const FLIGHT_STRAFE_MPS = 18;
/** Degrees a solo flier rolls into a strafe: a lean, not a turn. */
export const FLIGHT_BANK_DEG = 12;
/** Degrees the nose leans for the pedal: forward dips, back lifts. */
export const FLIGHT_LEAN_DEG = 4;

/**
 * The camera's horizon limit, and how far down a flier may look.
 *
 * MapLibre measures its own pitch from straight down: 0 is the ground under the
 * camera and 85 is as close to the horizon as the map can draw. A plane's
 * default aim is that horizon, so the number is shared rather than re-tuned.
 */
export const FLIGHT_MAX_PITCH = 85;
export const FLIGHT_MIN_PITCH = 40;

/**
 * The camera's pitch for a flier's nose, degrees.
 *
 * Straight FORWARD at rest: height changes the zoom, not the aim. A nose-down
 * attitude tips the aim down with it; a nose-up one is already at the horizon,
 * where the map's own limit is.
 */
export function flightAimPitch(noseDeg: number): number {
  const nose = Number.isFinite(noseDeg) ? noseDeg : 0;
  return clamp(FLIGHT_MAX_PITCH + Math.min(0, nose), FLIGHT_MIN_PITCH, FLIGHT_MAX_PITCH);
}

/** The roll for a strafe, degrees: positive is a right lean. */
export function flightBankDeg(steer: number): number {
  return clamp(steer, -1, 1) * FLIGHT_BANK_DEG;
}

/**
 * The nose's lean for the pedal, degrees: positive is nose-up.
 *
 * Forward flight tips the nose down a few degrees and the brake tips it back —
 * the lean a passenger reads as "moving forward", as opposed to the climb
 * attitude Up/Down own.
 */
export function flightLeanDeg(throttle: number, brake: number): number {
  return (clamp(brake, 0, 1) - clamp(throttle, 0, 1)) * FLIGHT_LEAN_DEG;
}

/** One ground sample the hill step keeps, by metres travelled. */
export interface HillSample {
  /** Metres driven when this ground was under the car. */
  distanceM: number;
  groundM: number;
}

/** One frame of a car's vertical state over uneven ground. */
export interface HillAirState {
  airborne: boolean;
  /** Metres above the ground under the car. */
  altitudeM: number;
  climbMps: number;
  /** The ground the last frame stood on; null before the first sample. */
  groundM: number | null;
  /** How fast that ground was rising, m/s. */
  riseMps: number;
  /** Metres driven so far, so samples can be aged by distance rather than time. */
  distanceM?: number;
  /** The ground over the last `HILL.windowM`, oldest first. */
  samples?: HillSample[];
}

export const HILL = {
  /** Below this the car is too slow to leave a crest. */
  minMph: 45,
  /** Gravity for a hill launch: real, unlike the kicker's arcade 27.8. */
  gravityMps2: 9.81,
  /** How far back a crest is read: a hill is a shape, not one frame. */
  windowM: 40,
  /** A crest must follow a climb of at least this many metres... */
  riseM: 0.5,
  /** ...and fall this far past the top before the car leaves it. */
  dropM: 0.6,
  /** The most upward speed a crest may hand the car. */
  maxLaunchMps: 6,
} as const;

/**
 * One frame of the car over a hill: follow the ground, or leave it.
 *
 * A car is glued to the road until the road falls away faster than it was
 * climbing. At a crest the ground's vertical speed flips sign in one frame; the
 * car keeps the upward speed it had, and from there gravity alone decides when
 * it lands. The ground is sampled by the caller (the map's terrain), so this
 * stays a pure step a test can drive over an invented hill.
 *
 * The crest is read over a DISTANCE window, not the previous frame: the map's
 * DEM is quantised into metre-ish steps, so at 60 fps the ground is identical
 * for several frames and then jumps in one. A frame-to-frame rise is therefore
 * 0 exactly when a car crosses the top, and the first version of this step
 * never launched on real terrain — a 58 mph run over a 107 m → 104 m crest in
 * San Francisco stayed on the road. Forty metres of samples see the climb the
 * car really drove, and the drop past the highest of them is the crest.
 */
export function stepHillAir(
  state: HillAirState,
  groundM: number,
  mph: number,
  dtSec: number,
): HillAirState {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const ground = Number.isFinite(groundM) ? groundM : 0;
  const travelM = Math.abs(Number.isFinite(mph) ? mph : 0) * DRIVE.mphToMetresPerSec * dt;
  const distanceM = (state.distanceM ?? 0) + travelM;
  const samples = [...(state.samples ?? []), { distanceM, groundM: ground }].filter(
    (sample) => sample.distanceM >= distanceM - HILL.windowM,
  );
  // Never let a parked car's samples pile up: the window is distance, so a
  // still frame adds a point at the same distance and trims none.
  if (samples.length > 400) {
    samples.splice(0, samples.length - 400);
  }

  // The highest ground in the window, and the lowest ground before it: the climb
  // the crest ended. A peak at the newest sample is a car still going up.
  let peakAt = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if (samples[index].groundM > samples[peakAt].groundM) peakAt = index;
  }
  let lowBefore = samples[peakAt].groundM;
  for (let index = 0; index < peakAt; index += 1) {
    lowBefore = Math.min(lowBefore, samples[index].groundM);
  }
  const climbM = samples[peakAt].groundM - lowBefore;
  const dropM = samples[peakAt].groundM - ground;
  const climbSeconds = Math.max(dt, (distanceM - samples[0].distanceM) / Math.max(1, Math.abs(mph) * DRIVE.mphToMetresPerSec));
  const rise = clamp(climbM / climbSeconds, -30, 30);
  let airborne = state.airborne;
  let climbMps = state.climbMps;
  let absolute = ground + Math.max(0, state.altitudeM);

  if (!airborne && peakAt < samples.length - 1) {
    const crest = climbM >= HILL.riseM && dropM >= HILL.dropM && rise >= HILL.riseM;
    if (crest && Math.abs(mph) >= HILL.minMph) {
      airborne = true;
      // The hilltop is where the car was; the ground has already fallen.
      absolute = samples[peakAt].groundM;
      climbMps = clamp(rise, 0.5, HILL.maxLaunchMps);
    }
  }

  if (airborne) {
    climbMps -= HILL.gravityMps2 * dt;
    absolute += climbMps * dt;
    if (absolute <= ground) {
      absolute = ground;
      airborne = false;
      climbMps = 0;
    }
  } else {
    absolute = ground;
  }

  return {
    airborne,
    altitudeM: Math.max(0, absolute - ground),
    climbMps,
    groundM: ground,
    riseMps: rise,
    distanceM,
    samples,
  };
}

export function speedLine(mph: number): string {
  const speed = clamp(mph, -DRIVE.reverseMph, DRIVE.maxMph);
  const shown = Math.round(Math.abs(speed));
  // A reversing car reads its own speed and says which way it is going: a
  // second odometer falling with "6 mph" beside it reads as a bug.
  return shown === 0 ? '0 mph' : `${shown} mph${speed < 0 ? ' R' : ''}`;
}

export function captureYear(ms: number | null): string {
  if (!ms || !Number.isFinite(ms)) {
    return 'year unknown';
  }
  return String(new Date(ms).getUTCFullYear());
}

/** The years a sequence was captured, as one label: `2019` or `2018–2020`. */
export function yearSpan(rows: StreetImage[]): string {
  const years = rows
    .map((row) => row.captured_at_ms)
    .filter((ms): ms is number => !!ms && Number.isFinite(ms))
    .map((ms) => new Date(ms).getUTCFullYear());
  if (!years.length) {
    return 'year unknown';
  }
  const low = Math.min(...years);
  const high = Math.max(...years);
  return low === high ? String(low) : `${low}–${high}`;
}

export function progressLine(
  metres: number,
  totalMetres: number,
  points: number,
  at: DrivePoint,
): string {
  const miles = clamp(metres, 0, totalMetres) / DRIVE.metresPerMile;
  const total = totalMetres / DRIVE.metresPerMile;
  const point = Math.min(Math.max(1, points), at.index + 1);
  return `${miles.toFixed(2)} of ${total.toFixed(2)} mi · point ${point} of ${Math.max(1, points)}`;
}

/** One drivable street: a sequence, as the area read must present it. */
export interface StreetOption {
  sequence: string;
  firstImageId: string;
  shots: number;
  /** The nearest picture's distance from the point asked about, in miles. */
  miles: number | null;
  label: string;
  meta: string;
}

/**
 * Group an area read into streets. Mapillary answers pictures, and several of
 * them share a sequence — only a sequence can be driven, so a lone picture is
 * left out rather than offered as a one-shot street.
 */
export function streetOptions(rows: StreetImage[]): StreetOption[] {
  const bySequence = new Map<string, StreetImage[]>();
  for (const row of rows) {
    const sequence = (row.sequence ?? '').trim();
    if (!sequence) {
      continue;
    }
    const list = bySequence.get(sequence);
    if (list) {
      list.push(row);
    } else {
      bySequence.set(sequence, [row]);
    }
  }
  const out: StreetOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const sequence = (row.sequence ?? '').trim();
    if (!sequence || seen.has(sequence)) {
      continue;
    }
    seen.add(sequence);
    const shots = bySequence.get(sequence) ?? [row];
    const miles =
      typeof row.miles === 'number' && Number.isFinite(row.miles) ? row.miles : null;
    const pano = shots.some((shot) => shot.is_pano);
    out.push({
      sequence,
      firstImageId: row.id,
      shots: shots.length,
      miles,
      label: `${shots.length} picture${shots.length === 1 ? '' : 's'} from ${yearSpan(shots)}`,
      meta: `${miles === null ? 'distance unknown' : `${miles.toFixed(2)} mi away`}${
        pano ? ' · panorama' : ''
      }`,
    });
  }
  return out;
}

/** Which credential answers a read, and what that means. */
export interface CredentialLine {
  /** One short name, for the badge. */
  label: string;
  /** What it is, or what to do when there is none. */
  detail: string;
}

/**
 * The Mapillary credential in force, in the page's own words.
 *
 * Three different things answer a read on this box — a saved client token, a
 * saved client id + secret the shell joins into one, or `MAPILLARY_TOKEN` from
 * the deployment — and `configured` alone cannot say WHICH one a paste
 * replaced. Bench 2026-11-24: the dashboard's secret column copies as
 * `MLY||<secret>` (a token with no client id), the page read "configured", and
 * the only symptom was an empty street list. The shell's `secretOnly` flag is
 * its own verdict on that stored value, so this never has to match the note's
 * wording to find out.
 */
export function credentialLine(status: MapillaryStatus | null): CredentialLine {
  if (!status) {
    return {
      label: 'Unknown',
      detail: 'This build cannot read the Mapillary status, so it cannot say which credential is in force.',
    };
  }
  if (status.secretOnly) {
    return {
      label: 'Client secret only',
      detail:
        "The value saved here is the app's client SECRET (the dashboard's secret column copies as MLY||… with no client id), which the image endpoint answers with an empty list for ever. Save the client id and the secret together, or paste the Client token.",
    };
  }
  switch (status.source) {
    case 'settings':
      return {
        label: 'Client token',
        detail: 'Using the client token saved on this box — an images read is a read-only query with it.',
      };
    case 'client':
      return {
        label: 'Client id + secret',
        detail:
          'Using the client id and secret saved on this box; the shell joins them into the client token for every read.',
      };
    case 'environment':
      return {
        label: 'MAPILLARY_TOKEN',
        detail: 'Using the MAPILLARY_TOKEN this box was started with — nothing is saved in its settings.',
      };
    default:
      return {
        label: 'No credential',
        detail:
          'No usable Mapillary credential yet. Paste the Client token from the dashboard, or the Client id and its secret, before pressing Find streets.',
      };
  }
}

/**
 * Two stores of the same rows as one list: one per key, the newer copy wins.
 *
 * A street can come from the host (prebuilt, or the box's own document) and
 * from this browser, and a page that kept only whichever list it read last
 * either ignored the host's copy or threw away today's read. The cap is the
 * caller's, because it is the store's rule rather than this merge's.
 */
export function mergeByKey<T extends { key: string; atMs: number }>(
  first: readonly T[],
  second: readonly T[],
  max: number,
): T[] {
  const byKey = new Map<string, T>();
  for (const row of [...first, ...second]) {
    const kept = byKey.get(row.key);
    if (!kept || row.atMs > kept.atMs) {
      byKey.set(row.key, row);
    }
  }
  return [...byKey.values()].sort((a, b) => b.atMs - a.atMs).slice(0, max);
}

