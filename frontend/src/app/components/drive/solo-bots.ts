/**
 * The street's opponents when there is no room to host them.
 *
 * A hosted room owns its bots (`host/room.mjs`): a synthetic player row the
 * server steps, published in the snapshot like any other car. A solo drive has
 * no server, so the same idea has to live on the page — and it is a much smaller
 * one. These bots are plain cars stepped with the PAGE's own `stepVehicle`, the
 * same physics the driver's car uses, following the same `sequence()` the road
 * was built from. They are drawn by the multiplayer model layer because they
 * produce rows shaped like `MultiplayerPlayer`: a car does not care which
 * authority wrote its position.
 *
 * The physics and the flat-earth offset are INJECTED rather than imported. That
 * keeps this module a leaf — no runtime import for a bundler to inline and none
 * for `node --test` to resolve — and it means the test exercises the same
 * numbers a frame does, handed in by the caller.
 *
 * What a solo bot does NOT do is shoot. A solo drive has no room to resolve a
 * ball's hit, and inventing a second damage model on the page would make a
 * paintball mean one thing offline and another online. The offline opponents are
 * racers: something to chase, pass, and be passed by.
 */
import type { MultiplayerPlayer } from '../../services/multiplayer.service';

export type SoloBotLevel = 'rookie' | 'pro' | 'ace';

/** The four numbers that make a bot a driver: pace, corner, look-ahead, lock. */
export interface SoloBotProfile {
  /** Fraction of the car's ceiling the bot asks for on a straight. */
  pace: number;
  /** How much of that pace a full lock costs. */
  corner: number;
  /** Metres down the street the bot steers for. */
  lookaheadM: number;
  /** Heading error, in degrees, that means full lock. */
  turnFullDeg: number;
}

export const SOLO_BOT_PROFILES: Record<SoloBotLevel, SoloBotProfile> = {
  rookie: { pace: 0.62, corner: 0.7, lookaheadM: 11, turnFullDeg: 48 },
  pro: { pace: 0.8, corner: 0.62, lookaheadM: 14, turnFullDeg: 40 },
  ace: { pace: 0.94, corner: 0.55, lookaheadM: 18, turnFullDeg: 34 },
};

/** One frame of a car, in the shape `stepVehicle` returns. */
export interface SoloBotStep {
  speedMph: number;
  bearing: number;
  steer: number;
  lateralMps: number;
  moveBearing: number;
  moveMph: number;
}

/** What a step of the page's own physics looks like, without importing it. */
export interface SoloBotPhysics {
  step: (
    state: { speedMph: number; bearing: number; steer: number; lateralMps: number },
    input: { throttle: number | boolean; brake: number | boolean; steering: number },
    dtSec: number,
    maxMph?: number,
    grip?: number,
  ) => SoloBotStep;
  offset: (lat: number, lon: number, metres: number, bearingDeg: number) => { lat: number; lon: number };
  /** The car's own ceiling, mph (`DRIVE.maxMph`). */
  maxMph: number;
}

const BOT_NAMES = ['Ace', 'Rook', 'Pip'];
/** How close a route point must be before it counts as driven through. */
const REACH_M = 18;
/** Centre-to-centre distance at which two cars touch: the room's `CAR_CLEAR_M`. */
const CLEAR_M = 3.6;
/** How far ahead a car is looked for before a bot lifts. */
const SENSE_AHEAD_M = 7;

/** One opponent, as this page holds it: a pose, a wheel and a place in the street. */
export interface SoloBot {
  id: string;
  name: string;
  lat: number;
  lon: number;
  bearing: number;
  speedMph: number;
  steer: number;
  lateralMps: number;
  /** Index along the street's sequence the bot is driving toward. */
  waypoint: number;
  level: SoloBotLevel;
}

export interface SoloBotPose {
  lat: number;
  lon: number;
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function normalise360(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

/** Signed shortest way round, in degrees, positive to the right. */
function signedDeg(degrees: number): number {
  return ((degrees + 540) % 360) - 180;
}

function metresBetween(a: SoloBotPose, b: SoloBotPose): number {
  const north = (b.lat - a.lat) * 111_320;
  const east = (b.lon - a.lon) * 111_320 * Math.cos(toRadians(a.lat));
  return Math.hypot(north, east);
}

function bearingBetween(a: SoloBotPose, b: SoloBotPose): number {
  const north = (b.lat - a.lat) * 111_320;
  const east = (b.lon - a.lon) * 111_320 * Math.cos(toRadians(a.lat));
  return normalise360((Math.atan2(east, north) * 180) / Math.PI);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** The street point closest to a pose, so a midfield seat lands in the race. */
function nearestIndex(route: readonly SoloBotPose[], near: SoloBotPose | null): number {
  if (!near) {
    return 0;
  }
  let best = 0;
  let bestAway = Infinity;
  for (let index = 0; index < route.length; index += 1) {
    const away = metresBetween(near, route[index]);
    if (away < bestAway) {
      bestAway = away;
      best = index;
    }
  }
  return best;
}

/**
 * Seat a handful of opponents near the driver, a little up the street.
 *
 * `near` is where the driver is: a bot seated at the head of a street the driver
 * joined halfway down would spend the next minute catching up, and "opponents"
 * that never appear are not opponents. The seats are staggered along the route
 * so the field starts as a field rather than one car drawn three times.
 */
export function spawnSoloBots(
  route: readonly SoloBotPose[],
  {
    count = 3,
    level = 'pro',
    near = null,
  }: { count?: number; level?: SoloBotLevel; near?: SoloBotPose | null } = {},
): SoloBot[] {
  if (route.length < 2) {
    return [];
  }
  const first = nearestIndex(route, near);
  const bots: SoloBot[] = [];
  for (let index = 0; index < Math.min(count, BOT_NAMES.length); index += 1) {
    const seat = Math.min(first + 2 + index * 2, route.length - 1);
    const next = route[Math.min(seat + 1, route.length - 1)];
    const at = route[seat];
    bots.push({
      id: `solo-bot-${index + 1}`,
      name: BOT_NAMES[index],
      lat: at.lat,
      lon: at.lon,
      bearing: metresBetween(at, next) > 0.5 ? bearingBetween(at, next) : 0,
      speedMph: 0,
      steer: 0,
      lateralMps: 0,
      waypoint: seat,
      level,
    });
  }
  return bots;
}

/** Everything a bot must not drive through: the other opponents and the driver. */
function neighbours(
  bot: SoloBot,
  bots: readonly SoloBot[],
  player: SoloBotPose | null,
): SoloBotPose[] {
  const others: SoloBotPose[] = bots.filter((other) => other.id !== bot.id);
  if (player) {
    others.push(player);
  }
  return others;
}

/** Whether a point is clear of every car but the one asking. */
function clearAt(point: SoloBotPose, others: readonly SoloBotPose[]): boolean {
  return others.every((other) => metresBetween(point, other) > CLEAR_M);
}

/**
 * One frame for every opponent: look down the street, steer, price the corner,
 * step the car, and refuse a step that would drive through another car.
 *
 * The refusal is the room's rule, not a new one: only a step that ENTERS the
 * disc is refused, so two cars that start close can still pull apart.
 */
export function stepSoloBots(
  bots: SoloBot[],
  route: readonly SoloBotPose[],
  dtSec: number,
  player: SoloBotPose | null = null,
  physics: SoloBotPhysics | null = null,
): void {
  if (!physics || route.length < 2 || bots.length === 0) {
    return;
  }
  const dt = Math.min(Math.max(dtSec, 0), 0.05);
  if (dt <= 0) {
    return;
  }
  for (const bot of bots) {
    const profile = SOLO_BOT_PROFILES[bot.level] ?? SOLO_BOT_PROFILES.pro;
    const others = neighbours(bot, bots, player);

    // 1. Everything the car has already driven through is behind it.
    for (let guard = 0; guard < 8; guard += 1) {
      const at = route[bot.waypoint % route.length];
      if (metresBetween(bot, at) > REACH_M) {
        break;
      }
      bot.waypoint += 1;
    }

    // 2. Steer for the first point far enough ahead that the corner is readable.
    let target = route[bot.waypoint % route.length];
    for (let ahead = 1; ahead <= 6; ahead += 1) {
      const at = route[(bot.waypoint + ahead) % route.length];
      if (metresBetween(bot, at) >= profile.lookaheadM) {
        target = at;
        break;
      }
    }
    const error = signedDeg(bearingBetween(bot, target) - bot.bearing);
    const steering = clamp(error / profile.turnFullDeg, -1, 1);

    // 3. The fast part of a street is its straight part: a full lock costs pace.
    const wantMph = Math.max(
      20,
      physics.maxMph * profile.pace * (1 - profile.corner * Math.abs(steering)),
    );
    const ahead = physics.offset(bot.lat, bot.lon, SENSE_AHEAD_M, bot.bearing);
    const crowded = others.some((other) => metresBetween(ahead, other) <= CLEAR_M);
    const brake =
      crowded ||
      bot.speedMph > wantMph + 14 ||
      (Math.abs(error) > 75 && bot.speedMph > 35);

    const frame = physics.step(
      {
        speedMph: bot.speedMph,
        bearing: bot.bearing,
        steer: bot.steer,
        lateralMps: bot.lateralMps,
      },
      {
        throttle: !brake && bot.speedMph < wantMph - 3 ? 1 : 0,
        brake: brake ? 1 : 0,
        steering,
      },
      dt,
      physics.maxMph,
      1,
    );
    bot.steer = frame.steer;
    bot.lateralMps = frame.lateralMps;
    bot.bearing = frame.bearing;
    bot.speedMph = frame.speedMph;

    const next = physics.offset(
      bot.lat,
      bot.lon,
      frame.moveMph * 0.44704 * dt,
      frame.moveBearing,
    );
    // Only a step that ENTERS a car is refused; a car already overlapping can
    // still drive out of the overlap, exactly as the room's grid seats assume.
    const wasClear = clearAt(bot, others);
    if (wasClear && !clearAt(next, others)) {
      bot.speedMph = 0;
      continue;
    }
    bot.lat = next.lat;
    bot.lon = next.lon;
  }
}

/** The opponents as player rows, which is what the model layer already draws. */
export function soloBotRows(bots: readonly SoloBot[]): MultiplayerPlayer[] {
  return bots.map((bot) => ({
    id: bot.id,
    name: bot.name,
    lat: bot.lat,
    lon: bot.lon,
    bearing: bot.bearing,
    speedMph: bot.speedMph,
    mode: 'drive' as const,
    bot: true,
    altitude: 0,
    pitch: 0,
    roll: 0,
    health: 100,
    score: 0,
    lap: 0,
    checkpoint: 0,
    connected: true,
  }));
}

/** Whether a point is inside an opponent's disc: the solo car's bumper test. */
export function soloBotBlockedAt(
  bots: readonly SoloBot[],
  point: SoloBotPose,
  radiusM: number = CLEAR_M,
): boolean {
  return bots.some((bot) => metresBetween(point, bot) <= radiusM);
}

/** Transfer closing velocity along the line of impact. A separating pair is free to leave. */
export function hitSoloBot(
  bots: SoloBot[],
  driver: Pick<SoloBot, 'lat' | 'lon' | 'bearing' | 'speedMph' | 'lateralMps'>,
  next: SoloBotPose,
) {
  for (const bot of bots) {
    if (metresBetween(next, bot) > CLEAR_M) continue;
    const normal = bearingBetween(driver, bot);
    const axis = (bearing: number) => {
      const angle = toRadians(normal - bearing);
      return { forward: Math.cos(angle), right: Math.sin(angle) };
    };
    const a = axis(driver.bearing);
    const b = axis(bot.bearing);
    const closing = (driver.speedMph * a.forward - bot.speedMph * b.forward) * 0.44704
      + driver.lateralMps * a.right - bot.lateralMps * b.right;
    if (closing <= 0) continue;
    const impulse = closing * (closing > 2.5 ? 0.61 : 0.5);
    bot.speedMph += impulse * b.forward / 0.44704;
    bot.lateralMps += impulse * b.right;
    return {
      speedMph: driver.speedMph - impulse * a.forward / 0.44704,
      lateralMps: driver.lateralMps - impulse * a.right,
      impactMps: closing,
    };
  }
  return null;
}
