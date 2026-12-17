// The page's half of the map boundary: the same five-mile corridor the room
// enforces, the outline it draws, and the compass marker. Pure arithmetic, no
// map and no DOM.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAP_MAX_RADIUS_M,
  MAP_MIN_RADIUS_M,
  MAP_RADIUS_M,
  clampToRoute,
  compassPoint,
  edgeGuidance,
  edgeReturnText,
  edgeTurnWord,
  mapRadiusFromMiles,
  nearestOnRoute,
  routeAwayM,
  routeBearing,
  routeBufferParts,
} from '../src/app/components/drive/map-boundary.ts';
import {
  DEFAULT_MAP_RADIUS_MI,
  clampMapRadiusMiles,
} from '../src/app/services/map-radius.ts';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

const ROUTE = routeOf(20);
const MID = ROUTE[Math.floor(ROUTE.length / 2)];

/** A point `metres` from `point` along a compass bearing. */
function offsetPoint(point, metres, bearingDeg) {
  const radians = (bearingDeg * Math.PI) / 180;
  const cos = Math.cos((point.lat * Math.PI) / 180);
  return {
    lat: point.lat + (Math.cos(radians) * metres) / 111_320,
    lon: point.lon + (Math.sin(radians) * metres) / (111_320 * cos),
  };
}

test('the map is five miles either side of the street', () => {
  assert.equal(MAP_RADIUS_M, 5 * 1609.344);
  assert.ok(routeAwayM(ROUTE, MID) < 0.5);

  const near = offsetPoint(MID, MAP_RADIUS_M - 50, 90);
  assert.ok(routeAwayM(ROUTE, near) < MAP_RADIUS_M);

  const far = offsetPoint(MID, MAP_RADIUS_M + 500, 90);
  assert.ok(routeAwayM(ROUTE, far) > MAP_RADIUS_M);

  // The street's own far end must be inside its map.
  const end = ROUTE[ROUTE.length - 1];
  assert.ok(routeAwayM(ROUTE, end) < 0.5);
});

test('the nearest road point is a projection, not the nearest sample', () => {
  const halfway = {
    lat: (ROUTE[4].lat + ROUTE[5].lat) / 2,
    lon: ROUTE[0].lon + 0.01,
  };
  const near = nearestOnRoute(ROUTE, halfway);
  assert.ok(near);
  assert.ok(Math.abs(near.away - 0.01 * 111_320 * Math.cos((MID.lat * Math.PI) / 180)) < 1);
  assert.ok(near.lat > ROUTE[4].lat && near.lat < ROUTE[5].lat);
});

test('a point outside the corridor is pulled onto its edge; an inside point is kept', () => {
  const outside = offsetPoint(MID, MAP_RADIUS_M + 500, 90);
  const clamped = clampToRoute(ROUTE, outside, MAP_RADIUS_M);
  assert.ok(Math.abs(routeAwayM(ROUTE, clamped) - MAP_RADIUS_M) < 2);

  const inside = offsetPoint(MID, 100, 90);
  assert.deepEqual(clampToRoute(ROUTE, inside, MAP_RADIUS_M), inside);

  // At the end of the street the corridor closes as a half-disc.
  const end = ROUTE[ROUTE.length - 1];
  const beyondEnd = offsetPoint(end, MAP_RADIUS_M + 500, 0);
  const pulled = clampToRoute(ROUTE, beyondEnd, MAP_RADIUS_M);
  assert.ok(Math.abs(routeAwayM(ROUTE, pulled) - MAP_RADIUS_M) < 2);
});

test('the drawn corridor is a closed edge, a radius from the street', () => {
  const parts = routeBufferParts(ROUTE, MAP_RADIUS_M, 8);
  assert.equal(parts.length, 1, 'a straight street has one edge');
  const ring = parts[0];
  assert.ok(ring.length > ROUTE.length * 2);
  const first = { lat: ring[0][1], lon: ring[0][0] };
  const last = { lat: ring[ring.length - 1][1], lon: ring[ring.length - 1][0] };
  assert.ok(routeAwayM([first], last) < 0.01, 'the ring closes');
  for (const [lon, lat] of ring) {
    const away = routeAwayM(ROUTE, { lat, lon });
    assert.ok(Math.abs(away - MAP_RADIUS_M) < 2, `vertex at ${away} m`);
  }
  assert.deepEqual(routeBufferParts([], MAP_RADIUS_M), []);
});

test('a hairpin has no folded edge inside the corridor', () => {
  // Out 200 m, then back 40 m to the north: the two legs are well inside each
  // other's 300 m corridor, so the old straight-line join folded through it.
  const start = { lat: 33.45, lon: -112.07 };
  const route = [];
  for (let distance = 0; distance <= 200; distance += 20) {
    route.push(offsetPoint(start, distance, 90));
  }
  for (let distance = 200; distance >= 0; distance -= 20) {
    route.push(offsetPoint(offsetPoint(start, distance, 90), 40, 0));
  }
  const parts = routeBufferParts(route, 300, 8);
  assert.ok(parts.length >= 1, 'the edge survives the hairpin');
  for (const part of parts) {
    for (const [lon, lat] of part) {
      const away = routeAwayM(route, { lat, lon });
      assert.ok(away >= 300 - 2, `a point ${away} m out is inside the corridor`);
    }
    for (let index = 1; index < part.length; index += 1) {
      const mid = {
        lat: (part[index - 1][1] + part[index][1]) / 2,
        lon: (part[index - 1][0] + part[index][0]) / 2,
      };
      const away = routeAwayM(route, mid);
      assert.ok(away >= 150, `the edge folds through the corridor (${away} m)`);
    }
  }
});

test('a map radius can be set in miles, within bounds', () => {
  assert.equal(mapRadiusFromMiles(5), MAP_RADIUS_M);
  assert.equal(mapRadiusFromMiles('2'), 2 * 1609.344);
  assert.equal(mapRadiusFromMiles(null), MAP_RADIUS_M);
  assert.equal(mapRadiusFromMiles(0.1), MAP_MIN_RADIUS_M);
  assert.equal(mapRadiusFromMiles(999), MAP_MAX_RADIUS_M);

  assert.equal(clampMapRadiusMiles('3'), 3);
  assert.equal(clampMapRadiusMiles(0.1), 1);
  assert.equal(clampMapRadiusMiles(999), 20);
  assert.equal(clampMapRadiusMiles('nonsense'), DEFAULT_MAP_RADIUS_MI);
  assert.equal(DEFAULT_MAP_RADIUS_MI, 5);
});

test('the compass marker points back to the street', () => {
  assert.equal(compassPoint(0), 'N');
  assert.equal(compassPoint(90), 'E');
  assert.equal(compassPoint(200), 'S');
  assert.equal(compassPoint(315), 'NW');

  const east = offsetPoint(MID, 500, 90);
  const bearing = routeBearing(ROUTE, east);
  assert.ok(bearing !== null);
  assert.ok(Math.abs(bearing - 270) < 0.5, `expected west, got ${bearing}`);
  // On the road there is no direction in, and the caller keeps the car's own.
  assert.equal(routeBearing(ROUTE, MID), null);
});

test('the edge chip measures the street from the nose, not from north', () => {
  // Far from the edge the arrow points the way out; at the edge it points the
  // way back, and its angle is relative to the car because the map is car-up.
  const far = edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: 270, bearing: 90 });
  assert.equal(far.level, 'far');
  // Directly behind: −180 and +180 are the same half-turn.
  assert.ok(Math.abs(Math.abs(far.off) - 180) < 1e-9, `street off the nose: ${far.off}`);

  const near = edgeGuidance({
    awayM: MAP_RADIUS_M - 20,
    radiusM: MAP_RADIUS_M,
    toRoad: 270,
    bearing: 90,
  });
  assert.equal(near.level, 'near');

  const outside = edgeGuidance({
    awayM: MAP_RADIUS_M + 120,
    radiusM: MAP_RADIUS_M,
    toRoad: 270,
    bearing: 0,
  });
  assert.equal(outside.level, 'outside');
  assert.ok(Math.abs(outside.streetM - (MAP_RADIUS_M + 120)) < 1e-6);
  // A north-facing car with the street to its west: the arrow turns right.
  assert.ok(Math.abs(outside.off + 90) < 1e-9, `street off the nose: ${outside.off}`);

  // Facing south, the street to the east is on the left.
  const left = edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: 90, bearing: 180 });
  assert.ok(Math.abs(left.off + 90) < 1e-9, `street off the nose: ${left.off}`);

  // No street, no guidance; a car with no bearing still gets an angle.
  assert.equal(edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: null, bearing: 0 }), null);
  assert.equal(edgeGuidance({ awayM: NaN, radiusM: MAP_RADIUS_M, toRoad: 0, bearing: 0 }), null);
  const noBearing = edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: 45, bearing: NaN });
  assert.equal(noBearing.off, 45);
});

test('the edge chip says left, right or behind, not just an angle', () => {
  assert.equal(edgeTurnWord(0), 'ahead');
  assert.equal(edgeTurnWord(20), 'ahead');
  // + is the street to the right, which is the arrow's clockwise turn.
  assert.equal(edgeTurnWord(90), 'right');
  assert.equal(edgeTurnWord(-90), 'left');
  assert.equal(edgeTurnWord(180), 'behind');
  assert.equal(edgeTurnWord(-170), 'behind');
  // A wrapped angle is still the same way round.
  assert.equal(edgeTurnWord(320), 'left');
  assert.equal(edgeTurnWord(370), 'ahead');
  assert.equal(edgeTurnWord(NaN), 'ahead');
});

test("the edge chip's sentence names the turn and the metres", () => {
  assert.equal(
    edgeReturnText({ level: 'near', off: -90, streetM: 30, leftMs: null }),
    'Turn left — street 30 m',
  );
  assert.equal(
    edgeReturnText({ level: 'near', off: 170, streetM: 8, leftMs: null }),
    'Turn around — street 8 m',
  );
  assert.equal(
    edgeReturnText({ level: 'near', off: 4, streetM: 12.4, leftMs: null }),
    'Street ahead — 12 m',
  );
  // The countdown and the way back are one sentence: both are live at once.
  assert.equal(
    edgeReturnText({ level: 'outside', off: 60, streetM: 210, leftMs: 4_000 }),
    'Return — street 210 m on your right · 4s',
  );
  assert.equal(
    edgeReturnText({ level: 'outside', off: -175, streetM: 0, leftMs: null }),
    'Past the map edge — street 1 m behind you',
  );
});
