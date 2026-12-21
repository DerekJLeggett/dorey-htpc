/**
 * The battle assistant's arithmetic, kept pure.
 *
 * The room already publishes everything the assistant needs: every player's
 * pose, the foe's row, every ball in flight, and the splats it remembers. What
 * a driver needs is not another radar picture but a sentence — who is where,
 * how high, what kind of contact it is, and what is about to hit them.
 *
 * This module turns those numbers into that sentence. It imports nothing, so
 * the wording and the geometry can be tested without a room, a browser or a
 * speech engine (the drive's tests load `.ts` directly).
 */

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

const BOSS_NAMES: Record<string, string> = {
  phoenix: 'Phoenix',
  godzilla: 'Godzilla',
  kong: 'King Kong',
};

export type ContactKind = 'car' | 'plane' | 'monster' | 'ship' | 'police';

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

const DEG = Math.PI / 180;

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

/** Why a paintball cannot reach a contact now; empty when it can. */
export type ContactReach = '' | 'out of range' | 'too steep';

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

/** A place the assistant can give directions to, as the map read names it. */
export interface AssistantPlace {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lon: number;
}

export interface DirectionsPose {
  lat: number;
  lon: number;
  bearing: number;
}

/**
 * What each spoken kind of place is in OpenStreetMap's vocabulary.
 *
 * A driver says "gas station" and "drugstore"; the map says `fuel` and
 * `pharmacy`. This is the only synonym table, so the parser and the answer
 * cannot disagree about what was asked for.
 */
const PLACE_WORDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['hospital', ['hospital', 'emergency room', 'the er']],
  ['clinic', ['clinic', 'doctor', 'doctors office']],
  ['pharmacy', ['pharmacy', 'drugstore', 'drug store', 'chemist']],
  ['school', ['school', 'elementary', 'high school']],
  ['university', ['university', 'college', 'campus']],
  ['church', ['church', 'chapel', 'cathedral', 'temple']],
  ['fire_station', ['fire station', 'firehouse', 'fire house']],
  ['police', ['police station', 'police']],
  ['library', ['library']],
  ['hotel', ['hotel', 'motel', 'hostel', 'lodging']],
  ['fuel', ['gas station', 'gas', 'fuel', 'petrol', 'charging station', 'charger']],
  ['restaurant', ['restaurant', 'food', 'diner', 'eatery']],
  ['cafe', ['cafe', 'coffee', 'coffee shop', 'bakery']],
  ['bank', ['bank', 'atm', 'credit union']],
  ['supermarket', ['supermarket', 'grocery', 'groceries', 'market']],
  ['parking', ['parking', 'parking lot', 'garage']],
  ['post_office', ['post office', 'mail']],
  ['cinema', ['cinema', 'movie theater', 'movies', 'theater']],
];

const PLACE_LABEL: Record<string, string> = {
  hospital: 'hospital',
  clinic: 'clinic',
  pharmacy: 'pharmacy',
  school: 'school',
  university: 'university',
  church: 'church',
  fire_station: 'fire station',
  police: 'police station',
  library: 'library',
  hotel: 'hotel',
  fuel: 'gas station',
  restaurant: 'restaurant',
  cafe: 'cafe',
  bank: 'bank',
  supermarket: 'supermarket',
  parking: 'parking',
  post_office: 'post office',
  cinema: 'cinema',
};

function normalizePlace(text: string): string {
  return text
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PLACE_STOP_WORDS = new Set([
  'directions',
  'direction',
  'take',
  'me',
  'to',
  'the',
  'nearest',
  'closest',
  'how',
  'do',
  'can',
  'i',
  'get',
  'where',
  'is',
  'find',
  'a',
  'an',
  'please',
  'you',
  'tell',
  'route',
  'drive',
  'go',
  'there',
  'from',
  'here',
  'and',
  'what',
  'way',
  'around',
  'nearby',
  'monster',
  'phoenix',
  'godzilla',
  'kong',
  'foe',
  'players',
  'player',
  'driver',
  'drivers',
  'car',
  'cars',
  'ball',
  'balls',
  'paint',
  'score',
  'leader',
]);

function placeQuery(text: string): { kinds: Set<string>; tokens: string[] } {
  const heard = ` ${normalizePlace(text)} `;
  const kinds = new Set<string>();
  for (const [kind, words] of PLACE_WORDS) {
    if (words.some((word) => heard.includes(` ${word} `))) {
      kinds.add(kind);
    }
  }
  const kindWords = new Set(PLACE_WORDS.flatMap(([, words]) => words.flatMap((word) => word.split(' '))));
  const tokens = normalizePlace(text)
    .split(' ')
    .filter(
      (token) =>
        token.length >= 3 &&
        !PLACE_STOP_WORDS.has(token) &&
        !kindWords.has(token) &&
        token !== 'station' &&
        token !== 'shop' &&
        token !== 'office',
    );
  return { kinds, tokens };
}

/** Whether a spoken sentence is asking for directions, not a battle fact. */
export function directionsQuestion(text: string): boolean {
  const heard = normalizePlace(text);
  if (!heard) {
    return false;
  }
  const explicit = /\b(directions?|take me|route to|guide me)\b/.test(heard);
  const place = placeQuery(heard);
  const how = /\bhow (do|can) i get\b/.test(heard);
  return (
    explicit ||
    (how && (place.kinds.size > 0 || place.tokens.length > 0)) ||
    (place.kinds.size > 0 && /\b(where|find|nearest|closest|get to)\b/.test(heard)) ||
    (place.tokens.length > 0 && /\b(where|find|get to)\b/.test(heard)) ||
    (/\b(nearest|closest)\b/.test(heard) && place.kinds.size > 0)
  );
}

function placeLabel(place: AssistantPlace): string {
  return place.name.trim() || PLACE_LABEL[place.kind] || place.kind.replace(/_/g, ' ');
}

/**
 * Directions to the nearest matching place, in the words a driver can act on.
 *
 * There is no routing graph here: the road read has places beside ONE street,
 * so the honest instruction is a turn relative to the nose, the distance and
 * the clock. A named place is matched by the name the map carries; otherwise
 * the spoken kind picks the nearest of that kind.
 */
export function directionsAnswer(
  text: string,
  pose: DirectionsPose | null,
  places: readonly AssistantPlace[],
): string {
  if (!pose) {
    return 'I do not have a car position yet.';
  }
  const query = placeQuery(text);
  if (!query.kinds.size && !query.tokens.length) {
    return 'Which place? Try directions to the nearest hospital or gas station.';
  }
  if (!places.length) {
    return 'I have not read the places on this street yet.';
  }
  const named = query.tokens.length
    ? places.filter((place) => {
        const name = normalizePlace(place.name);
        return name && query.tokens.some((token) => name.includes(token));
      })
    : [];
  const pool = named.length
    ? named
    : query.kinds.size
      ? places.filter((place) => query.kinds.has(place.kind))
      : [];
  if (!pool.length) {
    const label = [...query.kinds]
      .map((kind) => PLACE_LABEL[kind] ?? kind.replace(/_/g, ' '))
      .join(' or ');
    return label
      ? `I do not know a ${label} on this street.`
      : 'I do not know that place on this street.';
  }
  let best = pool[0];
  let bestMetres = flatMetres(pose.lat, pose.lon, best.lat, best.lon);
  for (const place of pool.slice(1)) {
    const metres = flatMetres(pose.lat, pose.lon, place.lat, place.lon);
    if (metres < bestMetres) {
      best = place;
      bestMetres = metres;
    }
  }
  const bearing = bearingBetween(pose, best);
  const delta = ((bearing - pose.bearing + 540) % 360) - 180;
  const turn =
    Math.abs(delta) < 20
      ? 'Continue straight'
      : Math.abs(delta) > 150
        ? 'Turn around'
        : delta > 0
          ? 'Turn right'
          : 'Turn left';
  const clock = clockDirection(pose.bearing, bearing);
  const name = placeLabel(best);
  if (bestMetres < 25) {
    return `You are at ${name}.`;
  }
  return `${turn}. ${name} is ${distanceText(bestMetres)} away at your ${clock}.`;
}

/** A row's ground velocity, from the pose the room publishes. */
export function velocityOf(player: AssistantPose): { east: number; north: number; up: number } {
  const speed = (Number(player.speedMph) || 0) * 0.44704;
  const bearing = (Number(player.bearing) || 0) * DEG;
  const pitch = player.mode === 'fly' ? (Number(player.pitch) || 0) * DEG : 0;
  const horizontal = speed * Math.cos(pitch);
  return {
    east: horizontal * Math.sin(bearing),
    north: horizontal * Math.cos(bearing),
    up: speed * Math.sin(pitch),
  };
}

/**
 * When a straight-moving point comes closest to the origin.
 *
 * `relative` is the target's position from the driver, `velocity` its velocity
 * relative to the driver. The projection of the position onto the closing
 * direction is the time of closest approach; the point at that time is the
 * miss distance. Null when the relative motion is too small to tell or the
 * point is already opening.
 */
export function closestApproach(
  relative: { east: number; north: number; up: number },
  velocity: { east: number; north: number; up: number },
): ClosestApproach | null {
  const vv =
    velocity.east * velocity.east +
    velocity.north * velocity.north +
    velocity.up * velocity.up;
  if (!(vv > 1e-6)) {
    return null;
  }
  const dot =
    relative.east * velocity.east +
    relative.north * velocity.north +
    relative.up * velocity.up;
  if (dot >= 0) {
    return null;
  }
  const seconds = -dot / vv;
  if (!(seconds > 0.02)) {
    return null;
  }
  const east = relative.east + velocity.east * seconds;
  const north = relative.north + velocity.north * seconds;
  const up = relative.up + velocity.up * seconds;
  return { seconds, metres: Math.hypot(east, north, up) };
}

/**
 * The soonest ball that is going to pass through the driver.
 *
 * Only a shot whose closest approach is inside a car's own width and inside
 * the next second and a half is worth interrupting the road for. A ball that
 * has already gone past is not incoming, however close it was.
 */
export function incomingThreat(
  self: AssistantPose,
  motions: readonly ShotMotion[],
): IncomingThreat | null {
  const own = velocityOf(self);
  let best: { motion: ShotMotion; approach: ClosestApproach; bearing: number; metres: number } | null =
    null;
  for (const motion of motions) {
    const shot = motion.shot;
    const north = (shot.lat - self.lat) * 111_320;
    const east =
      (shot.lon - self.lon) * 111_320 * Math.cos((self.lat * Math.PI) / 180);
    const up = (Number(shot.altitude) || 0) - (Number(self.altitude) || 0);
    const approach = closestApproach(
      { east, north, up },
      {
        east: motion.east - own.east,
        north: motion.north - own.north,
        up: motion.up - own.up,
      },
    );
    if (
      !approach ||
      approach.seconds > 1.5 ||
      approach.metres > INCOMING_RADIUS_M
    ) {
      continue;
    }
    const metres = Math.hypot(east, north);
    const bearing = bearingBetween(self, shot);
    if (!best || approach.seconds < best.approach.seconds) {
      best = { motion, approach, bearing, metres };
    }
  }
  if (!best) {
    return null;
  }
  return {
    id: best.motion.shot.id,
    bearingDeg: best.bearing,
    clock: clockDirection(self.bearing, best.bearing),
    elevationDeg: elevationDegrees(best.metres, best.motion.shot.altitude - self.altitude),
    distanceM: best.metres,
    rangeText: rangeText(best.metres),
    seconds: best.approach.seconds,
  };
}

/**
 * The nearest car in front that is closing on us, if one is.
 *
 * The cone is the nose, not a ring: a car alongside is a contact, not a
 * collision. Height is part of it too — a plane over the roof is not traffic.
 * The miss distance is not enough on its own: a car twenty metres ahead doing
 * the same speed is a convoy, so the closing speed has to be real and the time
 * to it inside a couple of seconds.
 */
export function trafficAhead(
  self: AssistantPose,
  players: readonly AssistantPose[],
  horizonSeconds = 2.6,
): TrafficThreat | null {
  const own = velocityOf(self);
  let best: TrafficThreat | null = null;
  for (const player of players) {
    if (
      player.id === self.id ||
      (player.health ?? 1) <= 0 ||
      isAssistantBoss(player.id)
    ) {
      continue;
    }
    const north = (player.lat - self.lat) * 111_320;
    const east =
      (player.lon - self.lon) * 111_320 * Math.cos((self.lat * Math.PI) / 180);
    const up = (Number(player.altitude) || 0) - (Number(self.altitude) || 0);
    if (Math.abs(up) > 7) {
      continue;
    }
    const metres = Math.hypot(east, north);
    if (metres > TRAFFIC_RANGE_M || metres < 2) {
      continue;
    }
    const bearing = bearingBetween(self, player);
    const delta = ((bearing - self.bearing + 540) % 360) - 180;
    if (Math.abs(delta) > TRAFFIC_CONE_DEG) {
      continue;
    }
    const pace = velocityOf(player);
    const closing =
      -((east * (pace.east - own.east) + north * (pace.north - own.north)) / metres);
    if (closing < TRAFFIC_CLOSING_MPS) {
      continue;
    }
    const seconds = metres / closing;
    if (seconds > horizonSeconds) {
      continue;
    }
    if (!best || seconds < best.seconds) {
      const side = delta < -8 ? 'left' : delta > 8 ? 'right' : null;
      best = {
        id: player.id,
        name: player.name,
        clock: clockDirection(self.bearing, bearing),
        rangeText: rangeText(metres),
        seconds,
        advice: side ? `Brake and steer ${side}` : 'Brake — dead ahead',
      };
    }
  }
  return best;
}

const HIT_LINES = [
  'Direct hit on {name}. Keep it up.',
  'Splash on {name}. Nicely placed.',
  'That one painted {name}. Good shooting.',
  'On target — {name} is marked.',
  'Clean hit on {name}. Stay on them.',
];

const STREAK_LINES = [
  'Two in a row on {name}. You are on a roll.',
  'Another one on {name} — they cannot shake you.',
  'That is two straight hits on {name}. Keep the pressure on.',
];

/** Encouragement for a hit, varied by the streak so it does not loop one line. */
export function encouragement(name: string, streak: number): string {
  const safe = name || 'the target';
  const lines = streak >= 2 ? STREAK_LINES : HIT_LINES;
  const index = Math.max(0, Math.floor(streak) - 1) % lines.length;
  return lines[index].replace('{name}', safe);
}

/** The warning when a ball is about to arrive. */
export function incomingCallout(threat: IncomingThreat): string {
  const when =
    threat.seconds < 1 ? `${threat.seconds.toFixed(1)} seconds` : 'about a second';
  return `Incoming — ${threat.clock}, ${distanceText(threat.distanceM)} out. Impact in ${when}.`;
}

/** The map edge: the warning, its last seconds, and the return. */
export function mapEdgeCallout(kind: 'outside' | 'final' | 'returned'): string {
  if (kind === 'returned') {
    return 'Back on the map.';
  }
  if (kind === 'final') {
    return 'Three seconds — the map is taking the car.';
  }
  return 'Past the map edge — turn back.';
}

/** The warning when the car is about to meet the street's furniture. */
export function collisionCallout(
  kind: 'building' | 'traffic',
  reverse = 'reverse',
): string {
  return kind === 'building'
    ? `Building ahead — brake, then hold ${reverse} to reverse.`
    : 'Traffic ahead — brake or steer clear.';
}

/** `LOCK` when the gun can take the shot, else the reason it cannot. */
export function lockLabel(contact: AssistantContact): string {
  return contact.inReach ? 'LOCK' : contact.reachText.toUpperCase();
}

/** A lock callout: type, clock, elevation and range in one sentence. */
export function lockCallout(contact: AssistantContact): string {
  const height =
    contact.elevationText === 'LEVEL'
      ? 'level'
      : `${Math.abs(Math.round(contact.elevationDeg))} degrees ${contact.elevationDeg > 0 ? 'up' : 'down'}`;
  return `${contact.name}, ${contact.typeLabel.toLowerCase()}, ${contact.clock}, ${height}, ${distanceText(contact.distanceM)}.`;
}
