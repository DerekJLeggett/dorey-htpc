/**
 * What a wall does to a car that has driven into it.
 *
 * The drive used to answer a wall with fixed turns: stop the step, retry it at
 * 18°, 36° and 54° either side, and give up. That scrapes along a straight wall
 * by luck and has no idea how hard the car hit. A wall has a SURFACE, so the
 * response here is the one every arcade engine uses: find the edge that was
 * entered, take its normal, remove the part of the car's velocity that points
 * into it (keeping a little as a bounce), and let the part along it carry on,
 * scrubbed by the contact. A glancing blow is a scrape, a head-on one is a stop
 * with a rebound, and how hard it was is a number the sound and the HUD can read.
 *
 * Everything is pure arithmetic in a local frame (x east, y north, metres), so
 * it is pinned without a map.
 */

/** A vector in the local frame: x east, y north, metres or metres a second. */
export interface Vec2 {
  x: number;
  y: number;
}

/** The surface a car hit: a unit normal pointing OUT of the solid. */
export interface WallNormal {
  nx: number;
  ny: number;
  /** How far the probe point was from the edge, in metres. */
  distanceM: number;
}

export const WALL = {
  /**
   * The share of the INTO-wall speed that comes back out. A car is not a ball:
   * a building takes almost all of it, and the little that rebounds is what
   * keeps a held throttle from gluing the car to the plaster.
   */
  restitution: 0.18,
  /**
   * The most of the speed ALONG the wall a contact may scrub, at a dead-on hit.
   * A glancing blow scrubs proportionally less, so a car brushing a long wall
   * keeps most of its pace.
   */
  friction: 0.3,
  /** How far a corrected step is pushed off the surface, so it does not re-enter. */
  clearM: 0.06,
  /** Edges further than this from the entering point are not the wall that was hit. */
  probeM: 6,
  /** An impact softer than this is a scrape: no crash, no chip flash. */
  scrapeMps: 1.2,
  /**
   * How fast a contact swings the nose toward the wall's own direction, in
   * degrees a second at a firm hit. A car that clips a wall is turned along it by
   * the contact; without this a driver holding the nose into a wall at an angle
   * has the forward velocity cancelled every single frame and scrapes to a halt.
   */
  alignDegPerSec: 160,
  /** The impact at which that swing is at full strength; softer ones turn the car less. */
  alignFullImpactMps: 4,
  /**
   * A hit softer than this does not rebound at all. A held throttle against a
   * wall is a stream of tiny hits, and a rebound on each would be a car
   * chattering a few centimetres back and forth; a real crash still bounces.
   */
  bounceMinMps: 2.5,
} as const;

/** Metres a degree of latitude spans; the room and the shell use the same flat earth. */
const METRES_PER_DEG = 111_320;

interface Ring {
  /** [lon, lat] vertices. */
  points: number[][];
}

/** Every ring of a polygon or multipolygon, holes included. */
function ringsOf(geometry: { type: string; coordinates?: unknown }): Ring[] {
  const rings: Ring[] = [];
  const add = (polygon: unknown): void => {
    if (!Array.isArray(polygon)) {
      return;
    }
    for (const ring of polygon) {
      if (Array.isArray(ring) && ring.length >= 3) {
        rings.push({ points: ring as number[][] });
      }
    }
  };
  if (geometry.type === 'Polygon') {
    add(geometry.coordinates);
  } else if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
    for (const polygon of geometry.coordinates) {
      add(polygon);
    }
  }
  return rings;
}

/**
 * The surface of a footprint nearest a point, and the way it faces.
 *
 * `inside` answers "is this longitude/latitude solid?" and is how the normal is
 * oriented: both perpendiculars of an edge are candidates, and the one whose
 * probe lands in the open is the outward one. Asking the geometry — rather than
 * trusting a ring's winding — is what makes a hole's wall face INTO the hole,
 * which is where the open air is, and survives a feed whose rings are wound the
 * wrong way. Returns null when no edge is within `maxM`.
 */
export function wallNormalAt(
  geometry: { type: string; coordinates?: unknown },
  lon: number,
  lat: number,
  inside: (lon: number, lat: number) => boolean,
  maxM: number = WALL.probeM,
): WallNormal | null {
  const eastPerDeg = METRES_PER_DEG * Math.cos((lat * Math.PI) / 180);
  let best: { dist: number; nx: number; ny: number; px: number; py: number } | null = null;
  for (const ring of ringsOf(geometry)) {
    const { points } = ring;
    for (let index = 0; index < points.length; index += 1) {
      const a = points[index];
      const b = points[(index + 1) % points.length];
      if (!a || !b) {
        continue;
      }
      // The probe is the origin of this local frame.
      const ax = (a[0] - lon) * eastPerDeg;
      const ay = (a[1] - lat) * METRES_PER_DEG;
      const bx = (b[0] - lon) * eastPerDeg;
      const by = (b[1] - lat) * METRES_PER_DEG;
      const dx = bx - ax;
      const dy = by - ay;
      const length2 = dx * dx + dy * dy;
      if (length2 < 1e-12) {
        continue;
      }
      const t = Math.min(1, Math.max(0, -(ax * dx + ay * dy) / length2));
      const px = ax + dx * t;
      const py = ay + dy * t;
      const dist = Math.hypot(px, py);
      if (dist > maxM || (best && dist >= best.dist)) {
        continue;
      }
      const length = Math.sqrt(length2);
      best = { dist, nx: -dy / length, ny: dx / length, px, py };
    }
  }
  if (!best) {
    return null;
  }
  // Orient it: step a little off the edge along the candidate, and ask the world.
  const probe = 0.5;
  const testLon = lon + (best.px + best.nx * probe) / eastPerDeg;
  const testLat = lat + (best.py + best.ny * probe) / METRES_PER_DEG;
  const flip = inside(testLon, testLat);
  return {
    nx: flip ? -best.nx : best.nx,
    ny: flip ? -best.ny : best.ny,
    distanceM: best.dist,
  };
}

/** A footprint with the box that lets a lookup skip the ones that are nowhere near. */
export interface WallShape {
  geometry: { type: string; coordinates?: unknown };
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

/** The nearest surface to a point across every footprint close enough to matter. */
export function nearestWallNormal(
  walls: readonly WallShape[],
  lon: number,
  lat: number,
  inside: (lon: number, lat: number) => boolean,
  maxM: number = WALL.probeM,
): WallNormal | null {
  const padLat = maxM / METRES_PER_DEG;
  const padLon = maxM / (METRES_PER_DEG * Math.cos((lat * Math.PI) / 180));
  let best: WallNormal | null = null;
  for (const wall of walls) {
    if (
      lon < wall.minLon - padLon ||
      lon > wall.maxLon + padLon ||
      lat < wall.minLat - padLat ||
      lat > wall.maxLat + padLat
    ) {
      continue;
    }
    const normal = wallNormalAt(wall.geometry, lon, lat, inside, maxM);
    if (normal && (!best || normal.distanceM < best.distanceM)) {
      best = normal;
    }
  }
  return best;
}

/**
 * Of the normals the car's corners met, the one it is driving most squarely into.
 *
 * A car that clips a corner touches two walls at once; the one to answer is the
 * one whose normal opposes the velocity most. Null when none opposes it at all.
 */
export function opposingNormal(
  normals: readonly (WallNormal | null)[],
  velocity: Vec2,
): WallNormal | null {
  let best: WallNormal | null = null;
  let bestDot = 0;
  for (const normal of normals) {
    if (!normal) {
      continue;
    }
    const dot = velocity.x * normal.nx + velocity.y * normal.ny;
    if (dot < bestDot) {
      bestDot = dot;
      best = normal;
    }
  }
  return best;
}

export interface WallHit {
  /** The velocity after the contact. */
  velocity: Vec2;
  /** How fast the car was going INTO the surface, m/s. 0 when it was not. */
  impactMps: number;
}

/**
 * The velocity left after meeting a surface.
 *
 * Split into the part into the wall and the part along it. The part into it is
 * removed and a `restitution` share returned outward; the part along it is kept,
 * scrubbed in proportion to how square the hit was. A velocity already leaving
 * the surface is untouched, so a car backing off a wall is never held by it.
 */
export function resolveWallHit(
  velocity: Vec2,
  normal: Pick<WallNormal, 'nx' | 'ny'>,
  restitution: number = WALL.restitution,
  friction: number = WALL.friction,
): WallHit {
  const into = velocity.x * normal.nx + velocity.y * normal.ny;
  if (into >= 0) {
    return { velocity, impactMps: 0 };
  }
  const tx = velocity.x - into * normal.nx;
  const ty = velocity.y - into * normal.ny;
  const speed = Math.hypot(velocity.x, velocity.y);
  const squareness = speed > 1e-6 ? Math.min(1, -into / speed) : 0;
  const keep = 1 - Math.min(0.6, friction * squareness);
  // Only a real impact rebounds; a soft one just stops against the surface.
  const bounce = -into >= WALL.bounceMinMps ? restitution : 0;
  return {
    velocity: {
      x: tx * keep - bounce * into * normal.nx,
      y: ty * keep - bounce * into * normal.ny,
    },
    impactMps: -into,
  };
}

/**
 * The nose bearing after a contact has turned the car toward the wall's direction.
 *
 * The surface has two tangents; the one the nose already leans toward is the one
 * it is swung to, by the shortest way, at `alignDegPerSec` scaled by how firm the
 * hit was and never past the tangent itself. A nose already parallel is left
 * alone, so a car rubbing along a wall is not wobbled.
 */
export function alignToWall(
  noseDeg: number,
  normal: Pick<WallNormal, 'nx' | 'ny'>,
  dtSec: number,
  impactMps: number,
): number {
  const nose = (noseDeg * Math.PI) / 180;
  const fx = Math.sin(nose);
  const fy = Math.cos(nose);
  // Tangent candidates are (-ny, nx) and its opposite: keep the one ahead of the nose.
  const lead = -normal.ny * fx + normal.nx * fy >= 0 ? 1 : -1;
  const tx = -normal.ny * lead;
  const ty = normal.nx * lead;
  const target = ((Math.atan2(tx, ty) * 180) / Math.PI + 360) % 360;
  const delta = ((((target - noseDeg) % 360) + 540) % 360) - 180;
  if (Math.abs(delta) < 0.5) {
    return ((noseDeg % 360) + 360) % 360;
  }
  const firm = Math.min(1, Math.max(0, impactMps) / WALL.alignFullImpactMps);
  const reach = WALL.alignDegPerSec * firm * Math.max(0, dtSec);
  const turn = Math.max(-reach, Math.min(reach, delta));
  return (((noseDeg + turn) % 360) + 360) % 360;
}

/** A velocity in the car's own frame: m/s along the nose and to its right. */
export function toBodyFrame(velocity: Vec2, noseBearingDeg: number): { forward: number; right: number } {
  const angle = (noseBearingDeg * Math.PI) / 180;
  const fx = Math.sin(angle);
  const fy = Math.cos(angle);
  return {
    forward: velocity.x * fx + velocity.y * fy,
    // Right of a north-facing car is east.
    right: velocity.x * fy - velocity.y * fx,
  };
}

/** The world velocity of a car moving `forward` along its nose and `right` of it. */
export function fromBodyFrame(forward: number, right: number, noseBearingDeg: number): Vec2 {
  const angle = (noseBearingDeg * Math.PI) / 180;
  const fx = Math.sin(angle);
  const fy = Math.cos(angle);
  return { x: forward * fx + right * fy, y: forward * fy - right * fx };
}
