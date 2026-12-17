// What a wall does to a car: find the surface that was entered, remove the
// velocity into it, keep the rest. Pinned in a local frame, with no map.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WALL,
  alignToWall,
  fromBodyFrame,
  nearestWallNormal,
  opposingNormal,
  resolveWallHit,
  toBodyFrame,
  wallNormalAt,
} from '../src/app/services/wall-response.ts';

// A 20 m x 20 m building centred on the origin, near the equator so a degree of
// longitude is the same size as one of latitude and the arithmetic is readable.
const DEG = 20 / 2 / 111_320;
const square = {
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
const insideSquare = (lon, lat) => Math.abs(lon) < DEG && Math.abs(lat) < DEG;
const metres = (m) => m / 111_320;

test('the east face of a building faces east, wound either way', () => {
  const at = wallNormalAt(square, metres(9.8), 0, insideSquare);
  assert.ok(at);
  assert.ok(at.nx > 0.99 && Math.abs(at.ny) < 1e-6, `${at.nx},${at.ny}`);
  // The same ring wound the other way: the answer comes from the geometry, not the winding.
  const reversed = { type: 'Polygon', coordinates: [[...square.coordinates[0]].reverse()] };
  const flipped = wallNormalAt(reversed, metres(9.8), 0, insideSquare);
  assert.ok(flipped.nx > 0.99);
});

test('every face points away from the solid', () => {
  const faces = [
    [metres(0), metres(9.9), 0, 1],
    [metres(0), metres(-9.9), 0, -1],
    [metres(-9.9), metres(0), -1, 0],
  ];
  for (const [lon, lat, nx, ny] of faces) {
    const normal = wallNormalAt(square, lon, lat, insideSquare);
    assert.ok(normal);
    assert.ok(Math.abs(normal.nx - nx) < 1e-6 && Math.abs(normal.ny - ny) < 1e-6, `${lon},${lat}`);
  }
});

test('a point that has gone inside still finds the face it came through', () => {
  const normal = wallNormalAt(square, metres(9.5), metres(0.5), insideSquare);
  assert.ok(normal && normal.nx > 0.99);
});

test('a hole in a footprint faces INTO the courtyard', () => {
  const hole = 4 / 111_320;
  const courtyard = {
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
  const solid = (lon, lat) =>
    insideSquare(lon, lat) && !(Math.abs(lon) < hole && Math.abs(lat) < hole);
  // Standing in the courtyard next to its east wall: the open air is to the west.
  const normal = wallNormalAt(courtyard, metres(3.8), 0, solid);
  assert.ok(normal);
  assert.ok(normal.nx < -0.99, `${normal.nx}`);
});

test('nothing within reach is no wall', () => {
  assert.equal(wallNormalAt(square, metres(40), 0, insideSquare), null);
  assert.equal(wallNormalAt({ type: 'Point', coordinates: [0, 0] }, 0, 0, () => false), null);
});

test('the nearest of several footprints is the one that answers', () => {
  const shift = (geometry, dLon) => ({
    type: 'Polygon',
    coordinates: [geometry.coordinates[0].map(([lon, lat]) => [lon + dLon, lat])],
  });
  const far = shift(square, metres(60));
  const box = (g) => ({
    geometry: g,
    minLon: Math.min(...g.coordinates[0].map((p) => p[0])),
    maxLon: Math.max(...g.coordinates[0].map((p) => p[0])),
    minLat: -DEG,
    maxLat: DEG,
  });
  const inside = (lon, lat) => insideSquare(lon, lat) || insideSquare(lon - metres(60), lat);
  const normal = nearestWallNormal([box(far), box(square)], metres(10.4), 0, inside);
  assert.ok(normal && normal.nx > 0.99);
  assert.ok(normal.distanceM < 1);
});

test('a head-on hit is stopped with a small rebound, and reports how hard', () => {
  const hit = resolveWallHit({ x: -10, y: 0 }, { nx: 1, ny: 0 });
  assert.equal(hit.impactMps, 10);
  assert.ok(Math.abs(hit.velocity.x - 10 * WALL.restitution) < 1e-9);
  assert.equal(hit.velocity.y, 0);
});

test('a soft hit stops against the surface instead of rebounding', () => {
  const hit = resolveWallHit({ x: -1, y: 0 }, { nx: 1, ny: 0 });
  assert.equal(hit.velocity.x, 0);
  assert.equal(hit.impactMps, 1);
});

test('a glancing blow keeps most of its pace along the wall', () => {
  const v = { x: -3, y: 10 };
  const hit = resolveWallHit(v, { nx: 1, ny: 0 });
  assert.equal(hit.impactMps, 3);
  assert.ok(hit.velocity.y > 9, `kept ${hit.velocity.y}`);
  assert.ok(hit.velocity.y < 10, 'but not all of it');
  assert.ok(hit.velocity.x > 0, 'and no longer going into the wall');
});

test('a square hit scrubs more along-wall speed than a shallow one', () => {
  const shallow = resolveWallHit({ x: -1, y: 10 }, { nx: 1, ny: 0 });
  const square = resolveWallHit({ x: -7, y: 7 }, { nx: 1, ny: 0 });
  assert.ok(shallow.velocity.y / 10 > square.velocity.y / 7);
});

test('a velocity already leaving the wall is left alone', () => {
  const v = { x: 3, y: 4 };
  const hit = resolveWallHit(v, { nx: 1, ny: 0 });
  assert.equal(hit.impactMps, 0);
  assert.deepEqual(hit.velocity, v);
});

test('a corner answers the wall the car is driving most squarely into', () => {
  const east = { nx: 1, ny: 0, distanceM: 0.2 };
  const north = { nx: 0, ny: 1, distanceM: 0.1 };
  // Heading mostly west and a little south: the east face is the one it hit.
  assert.equal(opposingNormal([north, east], { x: -9, y: -1 }), east);
  assert.equal(opposingNormal([null, null], { x: 1, y: 1 }), null);
  assert.equal(opposingNormal([east], { x: 5, y: 0 }), null, 'moving away is no hit');
});

test('a firm contact swings the nose toward the wall and stops at the tangent', () => {
  const east = { nx: 1, ny: 0 };
  // Heading 300° (north-west-ish, into an east-facing wall's west side): the wall
  // runs north-south, so the nose swings to 360/0.
  const once = alignToWall(300, east, 1 / 60, 6);
  assert.ok(once > 300 && once < 310, `${once}`);
  let nose = 300;
  for (let i = 0; i < 120; i += 1) nose = alignToWall(nose, east, 1 / 60, 6);
  assert.ok(Math.abs(((nose + 180) % 360) - 180) < 0.6, `settles on north: ${nose}`);
  // Heading south-ish swings to south instead: the tangent the nose already leans to.
  let south = 200;
  for (let i = 0; i < 120; i += 1) south = alignToWall(south, east, 1 / 60, 6);
  assert.ok(Math.abs(south - 180) < 0.6, `${south}`);
});

test('a soft touch turns the car less than a firm one, and a parallel nose is left alone', () => {
  const east = { nx: 1, ny: 0 };
  const firm = alignToWall(300, east, 1 / 60, 8) - 300;
  const soft = alignToWall(300, east, 1 / 60, 1) - 300;
  assert.ok(firm > soft && soft > 0);
  assert.equal(alignToWall(0, east, 1 / 60, 8), 0);
  assert.equal(alignToWall(180, east, 1 / 60, 8), 180);
});

test('the body frame round-trips', () => {
  for (const bearing of [0, 37, 90, 181, 300]) {
    const v = fromBodyFrame(12, -3, bearing);
    const back = toBodyFrame(v, bearing);
    assert.ok(Math.abs(back.forward - 12) < 1e-9);
    assert.ok(Math.abs(back.right + 3) < 1e-9);
  }
  // North-facing: forward is north, right is east.
  const north = fromBodyFrame(5, 2, 0);
  assert.ok(Math.abs(north.x - 2) < 1e-9 && Math.abs(north.y - 5) < 1e-9);
  // East-facing: forward is east, right is south.
  const east = fromBodyFrame(5, 2, 90);
  assert.ok(Math.abs(east.x - 5) < 1e-9 && Math.abs(east.y + 2) < 1e-9);
});
