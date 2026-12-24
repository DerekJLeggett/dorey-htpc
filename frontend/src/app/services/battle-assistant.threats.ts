/**
 * Moving threats and spoken callouts: incoming paintballs, cars ahead, police
 * and the encouraging lines the assistant reads after a hit.
 */
import {
  INCOMING_RADIUS_M,
  TRAFFIC_CLOSING_MPS,
  TRAFFIC_CONE_DEG,
  TRAFFIC_RANGE_M,
  DEG,
  type AssistantContact,
  type AssistantPose,
  type ClosestApproach,
  type IncomingThreat,
  type ShotMotion,
  type TrafficThreat,
} from './battle-assistant.types';
import {
  bearingBetween,
  clockDirection,
  distanceText,
  elevationDegrees,
  isAssistantBoss,
  rangeText,
} from './battle-assistant.contacts';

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
