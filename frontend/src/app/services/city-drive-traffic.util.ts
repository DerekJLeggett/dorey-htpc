import type { Feature, FeatureCollection, LineString, Point, Polygon } from 'geojson';
import type {
  ExpressionSpecification,
  FillExtrusionLayerSpecification,
  FilterSpecification,
  LayerSpecification,
  LightSpecification,
  SkySpecification,
} from 'maplibre-gl';

import type { StreetImage } from '../models/mapillary.model';
import { clamp, driveAt, haversineMetres } from './drive.util';
import { CITY, offsetPoint, type CityPoint } from './city-drive-camera.util';
import type { WeatherNow } from './city-drive-world.util';
import { toRadians } from './city-drive.util';

// ---------------------------------------------------------------------------
// Traffic: how busy the road is, and the cars that say so
// ---------------------------------------------------------------------------

/** How much of the road's capacity is in use, in words. */
export type TrafficLevel = 'clear' | 'light' | 'steady' | 'busy' | 'jammed';

/** The most 3D cars one drive ever draws, at a standstill-jam level. */
export const TRAFFIC_VEHICLES_MAX = 18;

/**
 * How far from the drive an AZ 511 incident still says something about it.
 *
 * Three kilometres is about two minutes of driving and the distance at which an
 * incident on the next freeway is a different road: a crash across the valley
 * must not price the street under the wheels.
 */
export const TRAFFIC_EVENT_RADIUS_M = 3000;

/**
 * The traffic each hour carries on a weekday, as a share of a jammed road.
 *
 * The commute is the whole shape — 07:00-09:00 and 16:00-18:00 — with a smaller
 * lunch bump and a quiet night. These are a MODEL, not a measurement: the HUD
 * says where the number came from, and only AZ 511's own event feed makes it a
 * reading.
 */
const WEEKDAY_HOURS: readonly number[] = [
  0.1, 0.08, 0.07, 0.07, 0.1, 0.18, 0.32, 0.55, 0.62, 0.45, 0.34, 0.3, 0.32, 0.3, 0.32,
  0.4, 0.52, 0.62, 0.5, 0.34, 0.26, 0.2, 0.15, 0.12,
];

/** A Saturday's traffic is shoppers rather than commuters: weight at midday. */
const WEEKEND_HOURS: readonly number[] = [
  0.12, 0.1, 0.07, 0.06, 0.06, 0.08, 0.12, 0.18, 0.24, 0.32, 0.4, 0.46, 0.5, 0.48, 0.44, 0.4,
  0.38, 0.36, 0.34, 0.32, 0.28, 0.24, 0.2, 0.16,
];

/** How much busier each class of road is than the hour alone says. */
const CLASS_SHARE: Record<string, number> = {
  motorway: 0.12,
  motorway_link: 0.1,
  trunk: 0.1,
  trunk_link: 0.08,
  primary: 0.08,
  primary_link: 0.06,
  secondary: 0.05,
  secondary_link: 0.04,
  tertiary: 0.02,
  residential: -0.03,
  living_street: -0.06,
  service: -0.06,
  unclassified: -0.02,
};

const TRAFFIC_ICON: Record<TrafficLevel, string> = {
  clear: '🟢',
  light: '🚗',
  steady: '🚦',
  busy: '🟠',
  jammed: '🔴',
};

export interface TrafficInput {
  /** The local hour the drive is at, 0-23. */
  hour: number;
  /** JS day-of-week: 0 Sunday … 6 Saturday. */
  weekday: number;
  /** The road's own OSM class (a `RoamSegment` highway), or null. */
  roadClass: string | null;
  weather: WeatherNow | null;
  /** Incidents AZ 511 reports inside `TRAFFIC_EVENT_RADIUS_M`. */
  incidents?: number;
  /** How many of those shut the road. */
  closures?: number;
  /** The nearest incident's roadway, for the sentence. */
  nearest?: string | null;
  /** Whether the AZ 511 event feed answered at all. */
  live?: boolean;
  /** Why the live feed could not be read, when it could not. */
  error?: string | null;
}

export interface TrafficReading {
  level: TrafficLevel;
  /** 0-1: how much of the road's capacity is in use. */
  share: number;
  /** How many 3D vehicles to place on the drive. */
  vehicles: number;
  /** 0-1: how fast traffic is moving, against a free-flowing road. */
  speedShare: number;
  /** What the HUD says: `🚦 steady traffic · 8 vehicles`. */
  label: string;
  /** Where the reading came from, in one sentence. */
  note: string;
  source: 'live' | 'estimated';
}

/**
 * How busy the road under the car is.
 *
 * Two halves, and which one is in force is said out loud. The BASE is the
 * hour's own curve moved by the road's class and the weather — a commute on a
 * motorway in the rain is the busiest this page can describe. The LIVE half is
 * AZ 511's own events within the drive's radius: each incident adds, a closure
 * adds more, and the note names the nearest one. A feed that could not be read
 * (no key, a refused key, a throttled box) leaves the estimate standing, because
 * a drive must not lose its traffic level to a credential — what it must never
 * do is call an estimate live.
 */
export function trafficCondition(input: TrafficInput): TrafficReading {
  const hour = ((Math.round(Number.isFinite(input.hour) ? input.hour : 12) % 24) + 24) % 24;
  const weekend = input.weekday === 0 || input.weekday === 6;
  const curve = weekend ? WEEKEND_HOURS : WEEKDAY_HOURS;
  let share = curve[hour] ?? 0.2;
  share += CLASS_SHARE[(input.roadClass ?? '').toLowerCase()] ?? 0;
  if (input.weather?.snow) {
    share += 0.14;
  } else if (input.weather?.wet) {
    share += 0.08;
  } else if (input.weather?.fog) {
    share += 0.06;
  } else if (input.weather?.overcast) {
    share += 0.02;
  }
  const incidents = Math.max(0, Math.floor(input.incidents ?? 0));
  const closures = Math.max(0, Math.min(incidents, Math.floor(input.closures ?? 0)));
  // Three incidents already describe a bad road, and a closure outweighs any
  // number of lane restrictions: the road is gone rather than slower.
  share = clamp(share + Math.min(3, incidents) * 0.1 + Math.min(2, closures) * 0.12, 0, 1);
  const level: TrafficLevel =
    share < 0.22
      ? 'clear'
      : share < 0.38
        ? 'light'
        : share < 0.58
          ? 'steady'
          : share < 0.78
            ? 'busy'
            : 'jammed';
  const vehicles = Math.min(
    TRAFFIC_VEHICLES_MAX,
    Math.max(0, Math.round(TRAFFIC_VEHICLES_MAX * share)),
  );
  // A jam does not stop: it creeps at about a fifth of a free-flowing road, so
  // the models keep moving and an oncoming car still passes.
  const speedShare = clamp(1 - 0.8 * share ** 1.2, 0.15, 1);
  const wording = level === 'clear' ? 'no traffic' : `${level} traffic`;
  return {
    level,
    share,
    vehicles,
    speedShare,
    // "7 vehicles" read as seven cars in the road ahead, and the road ahead was
    // empty on every frame (bench 2026-12-11): the number is the whole street's
    // traffic, so it says where it is.
    label: `${TRAFFIC_ICON[level]} ${wording} · ${vehicles} ${vehicles === 1 ? 'vehicle' : 'vehicles'} nearby`,
    note: trafficSourceLine(input, incidents, closures),
    source: input.live ? 'live' : 'estimated',
  };
}

/** The sentence under the level: whose number this is, and why it is one. */
function trafficSourceLine(input: TrafficInput, incidents: number, closures: number): string {
  const clock = `${clockHourText(input.hour)} on a ${dayName(input.weekday)}`;
  if (input.live) {
    if (incidents === 0) {
      return `AZ 511 · no incidents within ${Math.round(TRAFFIC_EVENT_RADIUS_M / 1000)} km of this drive · ${clock}`;
    }
    const closing = closures > 0 ? `, ${closures} closing the road` : '';
    const where = input.nearest ? ` · nearest on ${input.nearest}` : '';
    return `AZ 511 · ${incidents} incident${incidents === 1 ? '' : 's'} within ${
      Math.round(TRAFFIC_EVENT_RADIUS_M / 1000)
    } km${closing}${where} · ${clock}`;
  }
  // No key and a dead feed are different fixes, so they are different sentences.
  // A driver does not have an AZ 511 key and cannot get one: the sentence says
  // what the road is, not which environment variable the host is missing.
  const why = input.error
    ? `the live feed could not be read (${clipSentence(input.error, 80)})`
    : 'no live traffic feed is configured';
  return `estimated from ${clock} · ${why}`;
}

/**
 * A shell sentence trimmed to fit a HUD line, cut at a WORD boundary.
 *
 * A refusal is routinely longer than the chip holding it (`AZ 511 refused the
 * key (Invalid Key). Set a current developer key in AZ511_API_KEY and restart
 * the host.`), and the plain `.slice(0, 80)` this replaced cut mid-word and
 * left the opening parenthesis unclosed — which reads as a bug in the page
 * rather than as a long answer from the shell. The FIRST sentence is kept
 * whole whenever it fits, because that is the one that says what happened;
 * the advice after it is the part worth losing.
 */
export function clipSentence(text: string, max: number): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!Number.isFinite(max) || max <= 1) return '';
  if (clean.length <= max) return clean;
  const end = clean.search(/[.!?](\s|$)/);
  if (end >= 0 && end + 1 <= max) return clean.slice(0, end + 1);
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  // A cut that landed INSIDE a word backs up to the space; a single word too
  // long for the chip has no boundary to find and keeps the cut.
  const body = (space > 0 && cut.length > space + 1 ? cut.slice(0, space) : cut).replace(
    /[\s(:,;.\-[{]+$/,
    '',
  );
  return `${body}…`;
}

/** `5 PM`, from a 24-hour clock. */
function clockHourText(hour: number): string {
  const at = ((Math.round(Number.isFinite(hour) ? hour : 12) % 24) + 24) % 24;
  const twelve = at % 12 === 0 ? 12 : at % 12;
  return `${twelve} ${at < 12 ? 'AM' : 'PM'}`;
}

function dayName(weekday: number): string {
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const at = ((Math.round(Number.isFinite(weekday) ? weekday : 1) % 7) + 7) % 7;
  return names[at] ?? 'day';
}

/** The paints a traffic car wears, cycled deterministically. */
export type TrafficTone = 'white' | 'silver' | 'slate' | 'red' | 'blue';

export const TRAFFIC_TONES: readonly TrafficTone[] = ['white', 'silver', 'slate', 'red', 'blue'];

export interface TrafficCar {
  /** Metres along the drive's own route. */
  metres: number;
  /** +1 the driver's carriageway, -1 the oncoming one. */
  lane: 1 | -1;
  tone: TrafficTone;
}

export interface TrafficFleet {
  /** The route's length in metres. */
  routeMetres: number;
  /** 0-1 from `trafficCondition`: the spacing follows it. */
  share: number;
  /** How many cars to place. */
  count: number;
  /** Seconds since the drive started; the cars keep their own clock. */
  elapsedSec: number;
}

/**
 * Where the traffic is at this second.
 *
 * The cars are anchored to the ROUTE, not to the player: a car at 140 m is at
 * 140 m whether or not anybody is driving, which is what makes passing one
 * meaningful. Both carriageways are used and the oncoming lane travels the
 * other way, so a two-way street reads as one. `share` sets the SPACING (10 m
 * nose to tail in a jam, 55 m on a quiet road), so the level is visible as
 * density and not only as a count — six cars spread over a mile is a clear
 road
 * and six cars nose to tail is a jam.
 */
export function trafficCars(fleet: TrafficFleet): TrafficCar[] {
  const route = Number.isFinite(fleet.routeMetres) ? fleet.routeMetres : 0;
  const count = Math.max(0, Math.min(TRAFFIC_VEHICLES_MAX, Math.floor(fleet.count)));
  if (route < 10 || count === 0) {
    return [];
  }
  const share = clamp(Number.isFinite(fleet.share) ? fleet.share : 0.3, 0, 1);
  const spacing = 10 + 45 * (1 - share);
  const speed = Math.max(1.5, (1 - 0.8 * share ** 1.2) * 14);
  const elapsed = Math.max(0, Number.isFinite(fleet.elapsedSec) ? fleet.elapsedSec : 0);
  const wrap = (value: number) => ((value % route) + route) % route;
  const cars: TrafficCar[] = [];
  for (let index = 0; index < count; index += 1) {
    const lane: 1 | -1 = index % 2 === 0 ? 1 : -1;
    // A little unevenness, so a queue is not a row of beads.
    const jitter = ((index * 37) % 11) - 5;
    const base = spacing * (index + 1) + jitter;
    const metres = lane === 1 ? wrap(base + speed * elapsed) : wrap(route - base - speed * elapsed);
    cars.push({ metres, lane, tone: TRAFFIC_TONES[(index * 3 + 1) % TRAFFIC_TONES.length] });
  }
  return cars;
}

/**
 * How close a traffic car has to be for the drive to call it a hit, in metres.
 *
 * Centre to centre: two cars touch at about 1.9 m (the player's body samples
 * reach 0.95 m either side of its centre line), and the traffic sits 2.6 m off
 * the centre line in each lane — so the radius has to stay UNDER a lane offset
 * or merely passing a car in the next lane would count as a crash.
 */
export const TRAFFIC_HIT = {
  radiusM: 2.4,
} as const;

/**
 * Whether the car has reached one of the cars the layer is drawing.
 *
 * The road's traffic is a model on its own clock (`trafficCars`), so a hit is
 * the car's position against wherever those cars are THIS frame — not a stored
 * crash. The caller stops the step and the traffic moves on, which is what
 * makes a collision a moment rather than a wall.
 */
export function trafficHitAt(
  cars: readonly { lat: number; lon: number }[],
  lat: number,
  lon: number,
): boolean {
  if (!cars.length || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return false;
  }
  return cars.some((car) => haversineMetres(lat, lon, car.lat, car.lon) <= TRAFFIC_HIT.radiusM);
}

/**
 * The rear-view mirror: what sits behind the car, and where on the glass.
 *
 * A windscreen covers the half of the road the driver is not watching, which is
 * exactly the half the traffic comes from, so the page keeps a small mirror.
 */
export const MIRROR = {
  /** Metres behind the car the glass reaches. */
  windowM: 40,
  /**
   * Half the ground the glass shows, either side of the car, in metres.
   *
   * Wider than a lane on purpose: the player drives the centre line while the
   * traffic model puts each carriageway 2.6 m off it, so a projection as narrow
   * as one lane would pin every car to an edge.
   */
  halfWidthM: 6.5,
  /** Cars drawn at once: past this the glass is a queue, not a mirror. */
  maxCars: 6,
} as const;

export interface MirrorCar {
  /** -1 the left edge of the glass, +1 the right, 0 straight behind. */
  x: number;
  /** 0 at the bumper, 1 at the far edge of the glass. */
  depth: number;
  /** The paint the model wears, so the mirror and the road agree. */
  tone: TrafficTone;
  /** A police car behind you reads differently on the glass. */
  police: boolean;
}

/**
 * The cars behind the car, on the glass's own coordinates.
 *
 * It projects the placements the layer is DRAWING rather than the fleet's own
 * metres, so the mirror shows the cars a driver can see ahead of them at the
 * positions they are really at — and it keeps working on a box that draws no
 * models, because the mirror is DOM and the cars are not. `forward` is the
 * offset along the car's heading, so only what is BEHIND is kept: a car a metre
 * ahead is in the windscreen, not the mirror. Left and right are the driver's
 * own, so a car in the oncoming lane (5.2 m to the left) sits at the left of the
 * glass, which is where a rear-view mirror puts it.
 */
export function mirrorView(
  cars: readonly { lat: number; lon: number; tone?: TrafficTone; police?: boolean }[],
  lat: number,
  lon: number,
  bearing: number,
  windowM: number = MIRROR.windowM,
  halfWidthM: number = MIRROR.halfWidthM,
): MirrorCar[] {
  if (!cars.length || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return [];
  }
  const reach = Number.isFinite(windowM) && windowM > 1 ? windowM : MIRROR.windowM;
  const half =
    Number.isFinite(halfWidthM) && halfWidthM > 0.5 ? halfWidthM : MIRROR.halfWidthM;
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  const angle = toRadians(Number.isFinite(bearing) ? bearing : 0);
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const behind: MirrorCar[] = [];
  for (const car of cars) {
    if (!Number.isFinite(car.lat) || !Number.isFinite(car.lon)) {
      continue;
    }
    const north = (car.lat - lat) * CITY.metresPerDegree;
    const east = (car.lon - lon) * CITY.metresPerDegree * cosLat;
    const forward = north * cos + east * sin;
    const side = east * cos - north * sin;
    if (forward >= 0 || forward < -reach || Math.abs(side) > half) {
      continue;
    }
    behind.push({
      x: clamp(side / half, -1, 1),
      depth: -forward / reach,
      tone: car.tone ?? 'slate',
      police: car.police === true,
    });
  }
  return behind.sort((a, b) => a.depth - b.depth).slice(0, MIRROR.maxCars);
}

// ---------------------------------------------------------------------------
// The police: where they are posted, what the limit is, and when they react
// ---------------------------------------------------------------------------

/**
 * The police, and what they care about.
 *
 * The numbers are a street's, not a simulator's: a patrol car creeps so a
 * parked cruiser is not a parked car, a few miles over is not a crime until it
 * holds, and a pursuit closes at the limit times a generous factor because the
 * point is to be caught eventually rather than to lose the car on a straight.
 */
export const POLICE = {
  /** Patrol cars posted on one street, at most. */
  count: 3,
  /** A patrol car's own pace along the road, mph. */
  patrolMph: 18,
  /** Over the posted limit by this much starts a pursuit... */
  toleranceMph: 6,
  /** ...for this long, so a burst of speed past a driveway is not a crime. */
  speedingMs: 2_200,
  /** An infraction older than this cannot start a pursuit on its own. */
  infractionMs: 10_000,
  /** A pursuit closes at the limit times this... */
  chaseFactor: 1.6,
  /** ...up to this, so a residential street's cruiser is not a dragster. */
  chaseMaxMph: 85,
  /** Inside this a chasing car has you. */
  caughtM: 9,
  /** Inside this a cruiser fires; outside it the pursuit is still closing. */
  fireM: 34,
  /** One police round each this often while the car is in range. */
  fireMs: 1_400,
  /** How long a police round takes to cross the gap it was fired across. */
  shotFlightMs: 450,
  /** How long the lights say `pulled over` before the car goes back on patrol. */
  pulledMs: 6_000,
  /** A pursuit with nothing illegal for this long stands down. */
  giveUpMs: 6_000,
  /** A chasing car this far behind has lost the car... */
  escapeM: 240,
  /** ...once the pursuit has had this long to close the gap. */
  escapeGraceMs: 3_000,
  /** A police car is drawn (strobing) inside this distance. */
  strobeM: 150,
  /** Metres behind the car a cruiser resumes patrol after pulling somebody over. */
  resumeBehindM: 30,
} as const;

/**
 * The posted limit for a road class, in mph.
 *
 * The class comes from OpenStreetMap's own `highway` tag (`roadClassAt`), so a
 * residential street is a 25 and a trunk road is a 55 without anybody typing a
 * number: the limit a player is judged against is the road they are on. An
 * unknown stretch gets a street's 30 rather than a freeway's, because a limit
 * nobody can see is the one a drive must not be punished for.
 */
export function speedLimitMph(roadClass: string | null | undefined): number {
  switch ((roadClass ?? '').toLowerCase()) {
    case 'motorway':
    case 'motorway_link':
      return 65;
    case 'trunk':
    case 'trunk_link':
      return 55;
    case 'primary':
    case 'primary_link':
      return 45;
    case 'secondary':
    case 'secondary_link':
      return 35;
    case 'tertiary':
    case 'tertiary_link':
      return 30;
    case 'residential':
    case 'living_street':
    case 'service':
      return 25;
    default:
      return 30;
  }
}

export type PoliceAlert = 'none' | 'speeding' | 'infraction';

/**
 * Whether the police have a reason to put their lights on.
 *
 * A hydrant or a car hit is an infraction for ten seconds however fast the
 * driver then goes; otherwise it is sustained speeding — over the limit by the
 * tolerance, held for the window — so a hill that takes a heavy foot does not
 * start a pursuit. Both are facts about THIS moment, so the caller resets what
 * it has to and nothing is remembered across a stop.
 */
export function policeAlert(input: {
  overMs: number;
  infractionAtMs?: number | null;
  nowMs: number;
}): PoliceAlert {
  const now = Number.isFinite(input.nowMs) ? input.nowMs : 0;
  const at = input.infractionAtMs;
  if (
    typeof at === 'number' &&
    Number.isFinite(at) &&
    now >= at &&
    now - at <= POLICE.infractionMs
  ) {
    return 'infraction';
  }
  const over = Number.isFinite(input.overMs) ? input.overMs : 0;
  return over >= POLICE.speedingMs ? 'speeding' : 'none';
}

/**
 * Where the patrol cars are posted along this street, in metres from its start.
 *
 * Random-looking and REPEATABLE: the offset comes from a hash of the slot, so a
 * reload puts the same cruisers on the same road instead of teleporting them,
 * and a street 350 m long carries one while a mile carries three. Each post sits
 * inside its own slot with a jitter, so they are spread out rather than bunched
 * at the ends.
 */
export function patrolPosts(routeMetres: number, count: number = POLICE.count): number[] {
  const route = Number.isFinite(routeMetres) ? routeMetres : 0;
  if (route < 40 || count < 1) {
    return [];
  }
  const posts = Math.max(1, Math.min(POLICE.count, Math.floor(route / 350) || 1));
  const total = Math.min(Math.floor(count), posts);
  const slot = route / (total + 1);
  const out: number[] = [];
  for (let index = 0; index < total; index += 1) {
    const noise = Math.sin((index + 1) * 127.1 + 311.7) * 43758.5453;
    const jitter = (noise - Math.floor(noise) - 0.5) * slot * 0.7;
    out.push(Math.max(5, Math.min(route - 5, slot * (index + 1) + jitter)));
  }
  return out;
}

/** Every this many metres of solo driving is worth one point. */
export const SOLO_SCORE_STEP_M = 100;

/** A patrol car's next position, wrapped inside its own road. */
export function patrolStep(metres: number, metresStep: number, routeMetres: number): number {
  const route = Number.isFinite(routeMetres) ? routeMetres : 0;
  if (route < 1 || !Number.isFinite(metres) || !Number.isFinite(metresStep)) {
    return 0;
  }
  return (((metres + metresStep) % route) + route) % route;
}
