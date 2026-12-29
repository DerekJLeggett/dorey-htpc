import { describe, expect, it } from 'vitest';

import {
  mercatorUnitsPerMetre,
  mercatorX,
  mercatorY,
} from '../world-view/aircraft-model';
import {
  SANDBOX,
  SANDBOX_BODY,
  SANDBOX_KINDS,
  fromLocal,
  placementPose,
  sandboxMesh,
  sandboxModelMatrix,
  sandboxPlacements,
  toLocal,
  yawQuaternion,
} from './sandbox-model';

/** A short street running ~556 m north and then ~750 m east. */
const ROUTE = [
  { lat: 33.4255, lon: -111.94 },
  { lat: 33.4305, lon: -111.94 },
  { lat: 33.4305, lon: -111.932 },
];

/** A long route, so the placement cap is exercised. */
const LONG_ROUTE = Array.from({ length: 12 }, (_, index) => ({
  lat: 33.42 + index * 0.01,
  lon: -111.94 + (index % 2) * 0.002,
}));

/** Distance from a point to the nearest route segment, in local metres. */
function distanceToRoute(
  lat: number,
  lon: number,
  route: readonly { lat: number; lon: number }[],
): number {
  const origin = route[0];
  const point = toLocal(origin.lat, origin.lon, lat, lon);
  let best = Infinity;
  for (let index = 0; index < route.length - 1; index += 1) {
    const a = toLocal(origin.lat, origin.lon, route[index].lat, route[index].lon);
    const b = toLocal(origin.lat, origin.lon, route[index + 1].lat, route[index + 1].lon);
    const dx = b.eastM - a.eastM;
    const dz = b.northM - a.northM;
    const lengthSq = dx * dx + dz * dz;
    const t = lengthSq > 0
      ? Math.max(0, Math.min(1, ((point.eastM - a.eastM) * dx + (point.northM - a.northM) * dz) / lengthSq))
      : 0;
    const nearestEast = a.eastM + dx * t;
    const nearestNorth = a.northM + dz * t;
    best = Math.min(best, Math.hypot(point.eastM - nearestEast, point.northM - nearestNorth));
  }
  return best;
}

describe('sandbox course', () => {
  it('lays out the same course twice and leaves a short route empty', () => {
    const first = sandboxPlacements(ROUTE);
    const second = sandboxPlacements(ROUTE);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
    expect(sandboxPlacements([])).toEqual([]);
    expect(sandboxPlacements([ROUTE[0]])).toEqual([]);
    expect(new Set(first.map((prop) => prop.id)).size).toBe(first.length);
  });

  it('uses every kind of prop and never exceeds its cap', () => {
    const kinds = new Set(sandboxPlacements(LONG_ROUTE).map((prop) => prop.kind));
    for (const kind of SANDBOX_KINDS) {
      expect(kinds.has(kind)).toBe(true);
    }
    const long = sandboxPlacements(LONG_ROUTE);
    expect(long.length).toBeLessThanOrEqual(SANDBOX.maxProps);
  });

  it('keeps every prop on the carriageway, alongside the route', () => {
    for (const prop of sandboxPlacements(ROUTE)) {
      expect(Number.isFinite(prop.lat)).toBe(true);
      expect(Number.isFinite(prop.lon)).toBe(true);
      const reach = SANDBOX.hitReachM + 1.5;
      expect(distanceToRoute(prop.lat, prop.lon, ROUTE)).toBeLessThanOrEqual(reach);
      expect(Math.abs(prop.headingDeg)).toBeGreaterThanOrEqual(0);
    }
  });

  it('stacks the crate cluster, and only a crate, above the ground', () => {
    const lifted = sandboxPlacements(ROUTE).filter((prop) => prop.liftM > 0);
    expect(lifted.length).toBeGreaterThan(0);
    for (const prop of lifted) {
      expect(prop.kind).toBe('crate');
      expect(prop.liftM).toBeCloseTo(SANDBOX_BODY.crate.half[1] * 2, 6);
    }
  });

  it('round-trips local metres to lat/lon and back', () => {
    const point = fromLocal(33.4255, -111.94, 120, -80);
    const local = toLocal(33.4255, -111.94, point.lat, point.lon);
    expect(local.eastM).toBeCloseTo(120, 4);
    expect(local.northM).toBeCloseTo(-80, 4);
  });
});

describe('sandbox meshes', () => {
  it('builds a paletted, non-empty mesh for every kind', () => {
    for (const kind of SANDBOX_KINDS) {
      const mesh = sandboxMesh(kind);
      expect(mesh.positions.length).toBeGreaterThan(60);
      expect(mesh.normals.length).toBe(mesh.positions.length);
      expect(mesh.indices.length).toBe(mesh.positions.length / 3);
      expect(mesh.colours?.length).toBe(mesh.positions.length);
      expect(mesh.shade?.length).toBe(mesh.indices.length);
    }
  });

  it('stands each mesh on z = 0 and tops out at its body height', () => {
    const tops: Record<string, number> = { cone: 0.72, barrel: 0.93, crate: 0.66, barrier: 0.87 };
    for (const kind of SANDBOX_KINDS) {
      const mesh = sandboxMesh(kind);
      let low = Infinity;
      let high = -Infinity;
      for (let index = 2; index < mesh.positions.length; index += 3) {
        low = Math.min(low, mesh.positions[index]);
        high = Math.max(high, mesh.positions[index]);
      }
      expect(low).toBeGreaterThanOrEqual(0);
      expect(low).toBeLessThan(0.06);
      expect(high).toBeCloseTo(tops[kind], 2);
      expect(high).toBeLessThanOrEqual(SANDBOX_BODY[kind].half[1] * 2 + 0.06);
    }
  });
});

describe('sandbox pose matrix', () => {
  const origin = { lat: 33.4255, lon: -111.94 };

  it('places a resting body at its map position and ground height', () => {
    const placement = {
      id: 'p',
      kind: 'cone' as const,
      lat: origin.lat,
      lon: origin.lon,
      headingDeg: 0,
      liftM: 0,
    };
    const pose = placementPose(origin.lat, origin.lon, placement);
    const units = mercatorUnitsPerMetre(origin.lat);
    const matrix = sandboxModelMatrix(origin, 397, pose);
    expect(matrix[12]).toBeCloseTo(mercatorX(origin.lon), 7);
    expect(matrix[13]).toBeCloseTo(mercatorY(origin.lat), 7);
    expect(matrix[14] / units).toBeCloseTo(397, 3);
    // Mesh up is map up, and mesh +y is south (mercator y grows south), so the
    // mesh's forward (-y) points north.
    expect(matrix[10]).toBeCloseTo(units, 7);
    expect(matrix[4]).toBeCloseTo(0, 7);
    expect(matrix[5]).toBeCloseTo(units, 7);
    expect(matrix[6]).toBeCloseTo(0, 7);
  });

  it('adds the body offset east and north of the route origin', () => {
    const units = mercatorUnitsPerMetre(origin.lat);
    const pose = {
      id: 'p',
      kind: 'crate' as const,
      lat: origin.lat,
      lon: origin.lon,
      eastM: 12,
      northM: 30,
      upM: 1.5,
      rotation: yawQuaternion(0),
    };
    const matrix = sandboxModelMatrix(origin, 0, pose);
    expect(matrix[12] - mercatorX(origin.lon)).toBeCloseTo(12 * units, 6);
    // Mercator y grows south, so a point north of the origin is a smaller y.
    expect(mercatorY(origin.lat) - matrix[13]).toBeCloseTo(30 * units, 6);
    expect(matrix[14] / units).toBeCloseTo(1.5 - SANDBOX_BODY.crate.half[1], 5);
    const inverted = sandboxModelMatrix(origin, 0, {
      ...pose, rotation: { x: 1, y: 0, z: 0, w: 0 },
    });
    expect(inverted[14] / units).toBeCloseTo(1.5 + SANDBOX_BODY.crate.half[1], 5);
  });

  it('turns a heading of 90° so the mesh nose points east', () => {
    const units = mercatorUnitsPerMetre(origin.lat);
    const pose = {
      id: 'p',
      kind: 'barrier' as const,
      lat: origin.lat,
      lon: origin.lon,
      eastM: 0,
      northM: 0,
      upM: 0.43,
      rotation: yawQuaternion(90),
    };
    const matrix = sandboxModelMatrix(origin, 0, pose);
    // Forward is mesh -y, which is -column 1.
    expect(-matrix[4]).toBeCloseTo(units, 6);
    expect(-matrix[5]).toBeCloseTo(0, 6);
    expect(-matrix[6]).toBeCloseTo(0, 6);
  });
});
