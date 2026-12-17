// What a wall does to a car: find the surface that was entered, remove the
// velocity into it, keep the rest. Pinned in a local frame, with no map.
import { describe, expect, it } from 'vitest';

import {
  WALL,
  alignToWall,
  fromBodyFrame,
  nearestWallNormal,
  opposingNormal,
  resolveWallHit,
  toBodyFrame,
  wallNormalAt,
} from './wall-response';

type RingGeometry = { type: string; coordinates: number[][][] };

// A 20 m x 20 m building centred on the origin, near the equator so a degree of
// longitude is the same size as one of latitude and the arithmetic is readable.
const DEG = 20 / 2 / 111_320;
const square: RingGeometry = {
  type: 'Polygon',
  coordinates: [
    [
      [-DEG, -DEG],
      [DEG, -DEG],
      [DEG, DEG],
      [-DEG, DEG],
      [-DEG, -DEG],
    ],
  ],
};
const insideSquare = (lon: number, lat: number) => Math.abs(lon) < DEG && Math.abs(lat) < DEG;
const metres = (m: number) => m / 111_320;

describe('wall response', () => {
  it('faces the east of a building east, wound either way', () => {
    const at = wallNormalAt(square, metres(9.8), 0, insideSquare);
    expect(at).not.toBeNull();
    expect(at!.nx).toBeGreaterThan(0.99);
    expect(Math.abs(at!.ny)).toBeLessThan(1e-6);
    // The same ring wound the other way: the answer comes from the geometry,
    // not the winding.
    const reversed: RingGeometry = {
      type: 'Polygon',
      coordinates: [[...square.coordinates[0]].reverse()],
    };
    const flipped = wallNormalAt(reversed, metres(9.8), 0, insideSquare);
    expect(flipped!.nx).toBeGreaterThan(0.99);
  });

  it('points every face away from the solid', () => {
    const faces: [number, number, number, number][] = [
      [metres(0), metres(9.9), 0, 1],
      [metres(0), metres(-9.9), 0, -1],
      [metres(-9.9), metres(0), -1, 0],
    ];
    for (const [lon, lat, nx, ny] of faces) {
      const normal = wallNormalAt(square, lon, lat, insideSquare);
      expect(normal).not.toBeNull();
      expect(Math.abs(normal!.nx - nx)).toBeLessThan(1e-6);
      expect(Math.abs(normal!.ny - ny)).toBeLessThan(1e-6);
    }
  });

  it('still finds the face a point went inside through', () => {
    const normal = wallNormalAt(square, metres(9.5), metres(0.5), insideSquare);
    expect(normal!.nx).toBeGreaterThan(0.99);
  });

  it('faces a hole in a footprint INTO the courtyard', () => {
    const hole = 4 / 111_320;
    const courtyard: RingGeometry = {
      type: 'Polygon',
      coordinates: [
        square.coordinates[0],
        [
          [-hole, -hole],
          [-hole, hole],
          [hole, hole],
          [hole, -hole],
          [-hole, -hole],
        ],
      ],
    };
    const solid = (lon: number, lat: number) =>
      insideSquare(lon, lat) && !(Math.abs(lon) < hole && Math.abs(lat) < hole);
    // Standing in the courtyard next to its east wall: the open air is west.
    const normal = wallNormalAt(courtyard, metres(3.8), 0, solid);
    expect(normal).not.toBeNull();
    expect(normal!.nx).toBeLessThan(-0.99);
  });

  it('calls nothing within reach no wall', () => {
    expect(wallNormalAt(square, metres(40), 0, insideSquare)).toBeNull();
    expect(wallNormalAt({ type: 'Point', coordinates: [0, 0] }, 0, 0, () => false)).toBeNull();
  });

  it('answers with the nearest of several footprints', () => {
    const shift = (geometry: RingGeometry, dLon: number): RingGeometry => ({
      type: 'Polygon',
      coordinates: [geometry.coordinates[0].map(([lon, lat]) => [lon + dLon, lat])],
    });
    const far = shift(square, metres(60));
    const box = (geometry: RingGeometry) => ({
      geometry,
      minLon: Math.min(...geometry.coordinates[0].map((p) => p[0])),
      maxLon: Math.max(...geometry.coordinates[0].map((p) => p[0])),
      minLat: -DEG,
      maxLat: DEG,
    });
    const inside = (lon: number, lat: number) =>
      insideSquare(lon, lat) || insideSquare(lon - metres(60), lat);
    const normal = nearestWallNormal([box(far), box(square)], metres(10.4), 0, inside);
    expect(normal!.nx).toBeGreaterThan(0.99);
    expect(normal!.distanceM).toBeLessThan(1);
  });

  it('stops a head-on hit with a small rebound, and reports how hard', () => {
    const hit = resolveWallHit({ x: -10, y: 0 }, { nx: 1, ny: 0 });
    expect(hit.impactMps).toBe(10);
    expect(Math.abs(hit.velocity.x - 10 * WALL.restitution)).toBeLessThan(1e-9);
    expect(hit.velocity.y).toBe(0);
  });

  it('stops a soft hit against the surface instead of rebounding', () => {
    const hit = resolveWallHit({ x: -1, y: 0 }, { nx: 1, ny: 0 });
    expect(hit.velocity.x).toBe(0);
    expect(hit.impactMps).toBe(1);
  });

  it('keeps most of a glancing blow’s pace along the wall', () => {
    const hit = resolveWallHit({ x: -3, y: 10 }, { nx: 1, ny: 0 });
    expect(hit.impactMps).toBe(3);
    expect(hit.velocity.y).toBeGreaterThan(9);
    expect(hit.velocity.y).toBeLessThan(10); // but not all of it
    expect(hit.velocity.x).toBeGreaterThan(0); // and no longer into the wall
  });

  it('scrubs more along-wall speed from a square hit than a shallow one', () => {
    const shallow = resolveWallHit({ x: -1, y: 10 }, { nx: 1, ny: 0 });
    const squareHit = resolveWallHit({ x: -7, y: 7 }, { nx: 1, ny: 0 });
    expect(shallow.velocity.y / 10).toBeGreaterThan(squareHit.velocity.y / 7);
  });

  it('leaves a velocity already leaving the wall alone', () => {
    const v = { x: 3, y: 4 };
    const hit = resolveWallHit(v, { nx: 1, ny: 0 });
    expect(hit.impactMps).toBe(0);
    expect(hit.velocity).toEqual(v);
  });

  it('answers a corner with the wall the car drives most squarely into', () => {
    const east = { nx: 1, ny: 0, distanceM: 0.2 };
    const north = { nx: 0, ny: 1, distanceM: 0.1 };
    // Heading mostly west and a little south: the east face is the one it hit.
    expect(opposingNormal([north, east], { x: -9, y: -1 })).toBe(east);
    expect(opposingNormal([null, null], { x: 1, y: 1 })).toBeNull();
    expect(opposingNormal([east], { x: 5, y: 0 })).toBeNull(); // moving away is no hit
  });

  it('swings a firm contact’s nose toward the wall and stops at the tangent', () => {
    const east = { nx: 1, ny: 0 };
    // Heading 300° (north-west-ish, into an east-facing wall's west side): the
    // wall runs north-south, so the nose swings to 360/0.
    const once = alignToWall(300, east, 1 / 60, 6);
    expect(once).toBeGreaterThan(300);
    expect(once).toBeLessThan(310);
    let nose = 300;
    for (let i = 0; i < 120; i += 1) nose = alignToWall(nose, east, 1 / 60, 6);
    expect(Math.abs(((nose + 180) % 360) - 180)).toBeLessThan(0.6); // settles on north
    // Heading south-ish swings to south instead: the tangent the nose leans to.
    let south = 200;
    for (let i = 0; i < 120; i += 1) south = alignToWall(south, east, 1 / 60, 6);
    expect(Math.abs(south - 180)).toBeLessThan(0.6);
  });

  it('turns a soft touch less than a firm one, and leaves a parallel nose alone', () => {
    const east = { nx: 1, ny: 0 };
    const firm = alignToWall(300, east, 1 / 60, 8) - 300;
    const soft = alignToWall(300, east, 1 / 60, 1) - 300;
    expect(firm).toBeGreaterThan(soft);
    expect(soft).toBeGreaterThan(0);
    expect(alignToWall(0, east, 1 / 60, 8)).toBe(0);
    expect(alignToWall(180, east, 1 / 60, 8)).toBe(180);
  });

  it('round-trips the body frame', () => {
    for (const bearing of [0, 37, 90, 181, 300]) {
      const v = fromBodyFrame(12, -3, bearing);
      const back = toBodyFrame(v, bearing);
      expect(Math.abs(back.forward - 12)).toBeLessThan(1e-9);
      expect(Math.abs(back.right + 3)).toBeLessThan(1e-9);
    }
    // North-facing: forward is north, right is east.
    const north = fromBodyFrame(5, 2, 0);
    expect(Math.abs(north.x - 2)).toBeLessThan(1e-9);
    expect(Math.abs(north.y - 5)).toBeLessThan(1e-9);
    // East-facing: forward is east, right is south.
    const east = fromBodyFrame(5, 2, 90);
    expect(Math.abs(east.x - 5)).toBeLessThan(1e-9);
    expect(Math.abs(east.y + 2)).toBeLessThan(1e-9);
  });
});
