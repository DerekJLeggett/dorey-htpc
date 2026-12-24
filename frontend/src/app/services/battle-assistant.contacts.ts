/**
 * Contacts, ranges, bearings, clock positions, paintball reach and police
 * warnings for the battle assistant.
 */
import {
  ASSISTANT_RADAR_M,
  ASSISTANT_SHIP_RANGE_M,
  BOSS_NAMES,
  DEG,
  MUZZLE_HEIGHT_M,
  SHOT_GRAVITY_MPS2,
  SHOT_RANGE_M,
  SHOT_SPEED_MPS,
  type AssistantContact,
  type AssistantPose,
  type ContactKind,
  type ContactReach,
} from './battle-assistant.types';

export function isAssistantBoss(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(BOSS_NAMES, id);
}

export function assistantBossName(id: string): string {
  return BOSS_NAMES[id] ?? 'Monster';
}

/** A compact distance for the glass: metres under a kilometre, then miles. */
export function rangeText(metres: number): string {
  if (!Number.isFinite(metres) || metres < 0) {
    return '—';
  }
  return metres < 1_000 ? `${Math.round(metres)} m` : `${(metres / 1_609.344).toFixed(1)} mi`;
}

/** A spoken distance: the unit is a word, not a letter. */
export function distanceText(metres: number): string {
  if (!Number.isFinite(metres) || metres < 0) {
    return 'an unknown distance';
  }
  return metres < 1_000
    ? `${Math.round(metres)} metres`
    : `${(metres / 1_609.344).toFixed(1)} miles`;
}

/** Flat metres between two points, in the room's own local frame. */
export function flatMetres(
  aLat: number,
  aLon: number,
  bLat: number,
  bLon: number,
): number {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return Math.hypot(north, east);
}

/** The initial bearing from one point to another, degrees clockwise from north. */
export function bearingBetween(
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
): number {
  const fromLat = from.lat * DEG;
  const toLat = to.lat * DEG;
  const deltaLon = (to.lon - from.lon) * DEG;
  const y = Math.sin(deltaLon) * Math.cos(toLat);
  const x =
    Math.cos(fromLat) * Math.sin(toLat) -
    Math.sin(fromLat) * Math.cos(toLat) * Math.cos(deltaLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Which clock position a bearing is, from the driver's own nose. */
export function clockDirection(selfBearing: number, targetBearing: number): string {
  if (!Number.isFinite(selfBearing) || !Number.isFinite(targetBearing)) {
    return '12 o’clock';
  }
  const delta = ((targetBearing - selfBearing + 540) % 360) - 180;
  if (Math.abs(delta) < 15) {
    return '12 o’clock';
  }
  const clock = Math.round(((delta + 360) % 360) / 30) % 12;
  return `${clock === 0 ? 12 : clock} o’clock`;
}

/** The elevation of a target above the driver's horizon, in degrees. */
export function elevationDegrees(
  horizontalM: number,
  riseM: number,
): number {
  if (!Number.isFinite(horizontalM) || !Number.isFinite(riseM)) {
    return 0;
  }
  return (Math.atan2(riseM, Math.max(horizontalM, 0.5)) * 180) / Math.PI;
}

/** `+12°` above, `−3°` below, `LEVEL` on the horizon. */
export function elevationText(degrees: number): string {
  if (!Number.isFinite(degrees) || Math.abs(degrees) < 0.8) {
    return 'LEVEL';
  }
  const rounded = Math.round(degrees);
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded)}°`;
}

/**
 * Whether a paintball can fly from the muzzle to a target `riseM` above it,
 * `metres` away, and if not, why. This is the room's own arc
 * (`multiplayer::launch_pitch_deg`): past 38 m the target is out of range;
 * on top of it, or higher than any lob at 45 degrees or under can pass
 * through, the shot is too steep. Either way the radar may still hold a lock.
 */
export function paintballReachText(metres: number, riseM: number): ContactReach {
  if (!Number.isFinite(metres) || !Number.isFinite(riseM) || metres > SHOT_RANGE_M) {
    return 'out of range';
  }
  if (!(metres > 0.5)) {
    return 'too steep';
  }
  const v2 = SHOT_SPEED_MPS * SHOT_SPEED_MPS;
  const root =
    v2 * v2 - SHOT_GRAVITY_MPS2 * (SHOT_GRAVITY_MPS2 * metres * metres + 2 * riseM * v2);
  if (root < 0) {
    return 'too steep';
  }
  const pitch = (Math.atan2(v2 - Math.sqrt(root), SHOT_GRAVITY_MPS2 * metres) * 180) / Math.PI;
  return Number.isFinite(pitch) && Math.abs(pitch) <= 45 ? '' : 'too steep';
}

/** Whether a paintball can fly from the muzzle to a target `riseM` above it. */
export function paintballReach(metres: number, riseM: number): boolean {
  return paintballReachText(metres, riseM) === '';
}

/** The kind of body a row is, for the type tag and the spoken callout. */
export function contactKind(player: AssistantPose): ContactKind {
  if (player.id === 'arizona') {
    return 'ship';
  }
  if (player.id === 'police' || player.id.startsWith('police-')) {
    return 'police';
  }
  if (isAssistantBoss(player.id)) {
    return 'monster';
  }
  return player.mode === 'fly' ? 'plane' : 'car';
}

export function contactTypeLabel(kind: ContactKind): string {
  return kind === 'monster'
    ? 'MONSTER'
    : kind === 'ship'
      ? 'SHIP'
      : kind === 'police'
        ? 'POLICE'
        : kind === 'plane'
          ? 'PLANE'
          : 'CAR';
}

function contactOf(
  self: AssistantPose,
  player: AssistantPose,
  lock: string | null,
): AssistantContact {
  const metres = flatMetres(self.lat, self.lon, player.lat, player.lon);
  const bearing = bearingBetween(self, player);
  const kind = contactKind(player);
  const rise = (Number(player.altitude) || 0) - (Number(self.altitude) || 0);
  const elevation = elevationDegrees(metres, rise);
  const reach = paintballReachText(metres, rise - MUZZLE_HEIGHT_M);
  return {
    id: player.id,
    name:
      kind === 'ship'
        ? 'USS Arizona'
        : kind === 'police'
          ? 'Police'
          : isAssistantBoss(player.id)
            ? assistantBossName(player.id)
            : player.name,
    kind,
    typeLabel: contactTypeLabel(kind),
    isFoe: kind === 'monster' || kind === 'ship' || kind === 'police',
    hot: player.id === lock,
    distanceM: metres,
    rangeText: rangeText(metres),
    bearingDeg: bearing,
    clock: clockDirection(self.bearing, bearing),
    elevationDeg: elevation,
    elevationText: elevationText(elevation),
    inReach: reach === '',
    reachText: reach,
  };
}

/**
 * The radar's contacts as the assistant reads them: bearing, clock, elevation,
 * type and range, locked contact first and then nearest.
 *
 * One hundred and forty metres is the turret's own ring. A contact beyond it is
 * not on the scope, so calling it out would be a second radar with a different
 * answer. A dead row is not a contact; the foe while it is aloft is.
 */
export function assistantContacts(
  self: AssistantPose | null,
  players: readonly AssistantPose[],
  lock: string | null,
  limit = 3,
): AssistantContact[] {
  if (!self || (self.health ?? 1) <= 0 || !(limit > 0)) {
    return [];
  }
  const contacts: AssistantContact[] = [];
  for (const player of players) {
    if (player.id === self.id || (player.health ?? 1) <= 0) {
      continue;
    }
    const contact = contactOf(self, player, lock);
    if (contact.distanceM <= ASSISTANT_RADAR_M) {
      contacts.push(contact);
    }
  }
  contacts.sort(
    (left, right) =>
      Number(right.hot) - Number(left.hot) || left.distanceM - right.distanceM,
  );
  return contacts.slice(0, Math.floor(limit));
}

/**
 * The anchored battleship as a contact, when her main battery can reach us.
 *
 * She is not in `players` and never moves, so she is not on the car radar's
 * 140 m ring; her guns reach 650 m, which is the range that matters. The line
 * carries that range explicitly, because a SHIP contact 400 m away is not a
 * contact the turret can paint.
 */
export function assistantShip(
  self: AssistantPose | null,
  berth: { lat: number; lon: number; headingDeg: number } | null,
  gunRangeM = ASSISTANT_SHIP_RANGE_M,
): AssistantContact | null {
  if (!self || (self.health ?? 1) <= 0 || !berth) {
    return null;
  }
  const ship: AssistantPose = {
    id: 'arizona',
    name: 'USS Arizona',
    lat: berth.lat,
    lon: berth.lon,
    bearing: berth.headingDeg,
    altitude: 0,
    mode: 'ship',
    health: 1,
  };
  const contact = contactOf(self, ship, null);
  if (!(contact.distanceM <= gunRangeM)) {
    return null;
  }
  return { ...contact, detail: `Guns ${Math.round(gunRangeM)} m` };
}

export interface PoliceWarning {
  id: string;
  distanceM: number;
  clock: string;
  rangeText: string;
  speedMph: number;
}

/** The nearest cruiser inside the assistant's warning ring, if one is. */
export function policeWarning(
  self: AssistantPose | null,
  police: readonly AssistantPose[],
  rangeM = 90,
): PoliceWarning | null {
  if (!self || (self.health ?? 1) <= 0) {
    return null;
  }
  let best: PoliceWarning | null = null;
  for (const unit of police) {
    if (!Number.isFinite(unit.lat) || !Number.isFinite(unit.lon)) {
      continue;
    }
    const metres = flatMetres(self.lat, self.lon, unit.lat, unit.lon);
    if (!(metres <= rangeM) || (best && metres >= best.distanceM)) {
      continue;
    }
    const bearing = bearingBetween(self, unit);
    best = {
      id: unit.id,
      distanceM: metres,
      clock: clockDirection(self.bearing, bearing),
      rangeText: rangeText(metres),
      speedMph: Number(unit.speedMph) || 0,
    };
  }
  return best;
}
