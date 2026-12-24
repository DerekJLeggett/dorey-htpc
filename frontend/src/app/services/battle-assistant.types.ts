/** Pure constants, types and interfaces for the battle assistant. */

/** The radar's reach, in metres: the same ring the turret's scope draws. */
export const ASSISTANT_RADAR_M = 140;
/** The battleship's main battery: she is a contact far outside the car radar. */
export const ASSISTANT_SHIP_RANGE_M = 650;
/** A ball passing this close to the driver will be called incoming. */
export const INCOMING_RADIUS_M = 7;
/** How far ahead a car has to be before traffic is worth mentioning. */
export const TRAFFIC_RANGE_M = 40;
/** The nose cone a traffic warning is about: anything else is a side contact. */
export const TRAFFIC_CONE_DEG = 36;
/** Below this closing speed a car is drifting relative to us, not a collision. */
export const TRAFFIC_CLOSING_MPS = 1.2;
/**
 * The room's paintball, for deciding whether a lock can actually be shot:
 * `multiplayer::SHOT_RANGE_M`, `SHOT_SPEED_MPS`, `SHOT_GRAVITY_MPS2` and
 * `MUZZLE_HEIGHT_M`. A contact past the reach, or too high for any arc under
 * 45 degrees, is tracked by the radar but no ball leaves the gun.
 */
export const SHOT_RANGE_M = 38;
export const SHOT_SPEED_MPS = 60;
export const SHOT_GRAVITY_MPS2 = 9.81;
export const MUZZLE_HEIGHT_M = 1.15;
/** Seconds of room snapshot clock between two poses. */
export const SNAPSHOT_SECONDS = 0.05;

export const BOSS_NAMES: Record<string, string> = {
  phoenix: 'Phoenix',
  godzilla: 'Godzilla',
  kong: 'King Kong',
};

export type ContactKind = 'car' | 'plane' | 'monster' | 'ship' | 'police';

/** Why a paintball cannot reach a contact now; empty when it can. */
export type ContactReach = '' | 'out of range' | 'too steep';

export type AlertTone = 'incoming' | 'collision' | 'hit' | 'contact' | 'warn';

export interface AssistantAlert {
  text: string;
  tone: AlertTone;
  /** `Date.now()` when it was raised, so a newer one can win. */
  atMs: number;
}

export interface AssistantPose {
  id: string;
  name: string;
  lat: number;
  lon: number;
  bearing: number;
  altitude: number;
  mode?: string;
  health?: number;
  score?: number;
  speedMph?: number;
  /** A flier's nose attitude, positive climbing. */
  pitch?: number;
  /** The last driver the room says hit this row, for a foe's health bar. */
  lastHitBy?: string | null;
}

export interface AssistantContact {
  id: string;
  name: string;
  kind: ContactKind;
  /** CAR / PLANE / MONSTER, for the small type tag. */
  typeLabel: string;
  isFoe: boolean;
  /** The room's lock, if this is the contact the turret is holding. */
  hot: boolean;
  distanceM: number;
  /** `84 m`, short enough for a HUD row. */
  rangeText: string;
  /** Degrees clockwise from north. */
  bearingDeg: number;
  /** `2 o’clock`, from the driver's own nose. */
  clock: string;
  /** Positive is above the driver. */
  elevationDeg: number;
  /** `+12°`, `−3°`, or `LEVEL`. */
  elevationText: string;
  /** True when a paintball can leave the gun and reach this contact now. */
  inReach: boolean;
  /** Why a paintball cannot reach this contact now, or '' when it can. */
  reachText: ContactReach;
  /** A ship's own line, like the range her guns cover. */
  detail?: string;
}

export interface AssistantBriefing {
  contacts: AssistantContact[];
  /** How many contacts are inside the ring, including the ones not listed. */
  contactCount: number;
  /** The anchored battleship, when her guns can reach this car. */
  ship: AssistantContact | null;
  paint: number | null;
  score: number | null;
  alert: AssistantAlert | null;
}

export interface AssistantShot {
  id: number;
  shooter: string;
  lat: number;
  lon: number;
  altitude: number;
}

export interface ShotMotion {
  shot: AssistantShot;
  east: number;
  north: number;
  up: number;
}

export interface IncomingThreat {
  id: number;
  bearingDeg: number;
  clock: string;
  elevationDeg: number;
  distanceM: number;
  rangeText: string;
  seconds: number;
}

export interface TrafficThreat {
  id: string;
  name: string;
  clock: string;
  rangeText: string;
  seconds: number;
  /** What to do about it, in the driver's hands. */
  advice: string;
}

export interface ClosestApproach {
  seconds: number;
  metres: number;
}

export const DEG = Math.PI / 180;
