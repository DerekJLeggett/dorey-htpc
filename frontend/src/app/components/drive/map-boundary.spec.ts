import { describe, expect, it } from 'vitest';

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
} from './map-boundary';
import { DEFAULT_MAP_RADIUS_MI, clampMapRadiusMiles } from '../../services/map-radius';

function routeOf(count: number, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

const ROUTE = routeOf(20);
const MID = ROUTE[Math.floor(ROUTE.length / 2)];

/** A point `metres` from `point` along a compass bearing. */
function offsetPoint(point: { lat: number; lon: number }, metres: number, bearingDeg: number) {
  const radians = (bearingDeg * Math.PI) / 180;
  const cos = Math.cos((point.lat * Math.PI) / 180);
  return {
    lat: point.lat + (Math.cos(radians) * metres) / 111_320,
    lon: point.lon + (Math.sin(radians) * metres) / (111_320 * cos),
  };
}

describe('map boundary', () => {
  it('is five miles either side of the street', () => {
    expect(MAP_RADIUS_M).toBe(5 * 1609.344);
    expect(routeAwayM(ROUTE, MID)).toBeLessThan(0.5);

    const near = offsetPoint(MID, MAP_RADIUS_M - 50, 90);
    expect(routeAwayM(ROUTE, near)).toBeLessThan(MAP_RADIUS_M);

    const far = offsetPoint(MID, MAP_RADIUS_M + 500, 90);
    expect(routeAwayM(ROUTE, far)).toBeGreaterThan(MAP_RADIUS_M);

    // The street's own far end must be inside its map.
    const end = ROUTE[ROUTE.length - 1];
    expect(routeAwayM(ROUTE, end)).toBeLessThan(0.5);
  });

  it('projects onto the nearest road point rather than the nearest sample', () => {
    const halfway = {
      lat: (ROUTE[4].lat + ROUTE[5].lat) / 2,
      lon: ROUTE[0].lon + 0.01,
    };
    const near = nearestOnRoute(ROUTE, halfway);
    expect(near).not.toBeNull();
    expect(
      Math.abs((near?.away ?? 0) - 0.01 * 111_320 * Math.cos((MID.lat * Math.PI) / 180)),
    ).toBeLessThan(1);
    expect(near?.lat ?? 0).toBeGreaterThan(ROUTE[4].lat);
    expect(near?.lat ?? 0).toBeLessThan(ROUTE[5].lat);
  });

  it('pulls a point outside the corridor onto its edge and keeps an inside one', () => {
    const outside = offsetPoint(MID, MAP_RADIUS_M + 500, 90);
    const clamped = clampToRoute(ROUTE, outside, MAP_RADIUS_M);
    expect(Math.abs(routeAwayM(ROUTE, clamped) - MAP_RADIUS_M)).toBeLessThan(2);

    const inside = offsetPoint(MID, 100, 90);
    expect(clampToRoute(ROUTE, inside, MAP_RADIUS_M)).toEqual(inside);

    // At the end of the street the corridor closes as a half-disc.
    const end = ROUTE[ROUTE.length - 1];
    const beyondEnd = offsetPoint(end, MAP_RADIUS_M + 500, 0);
    const pulled = clampToRoute(ROUTE, beyondEnd, MAP_RADIUS_M);
    expect(Math.abs(routeAwayM(ROUTE, pulled) - MAP_RADIUS_M)).toBeLessThan(2);
  });

  it('draws the corridor as a closed edge a radius from the street', () => {
    const parts = routeBufferParts(ROUTE, MAP_RADIUS_M, 8);
    expect(parts.length).toBe(1);
    const ring = parts[0];
    expect(ring.length).toBeGreaterThan(ROUTE.length * 2);
    const first = { lat: ring[0][1], lon: ring[0][0] };
    const last = { lat: ring[ring.length - 1][1], lon: ring[ring.length - 1][0] };
    expect(routeAwayM([first], last)).toBeLessThan(0.01);
    for (const [lon, lat] of ring) {
      const away = routeAwayM(ROUTE, { lat, lon });
      expect(Math.abs(away - MAP_RADIUS_M)).toBeLessThan(2);
    }
    expect(routeBufferParts([], MAP_RADIUS_M)).toEqual([]);
  });

  it('has no folded edge inside the corridor at a hairpin', () => {
    // Out 200 m, then back 40 m to the north: the two legs are well inside each
    // other's 300 m corridor, so a straight-line join would fold through it.
    const start = { lat: 33.45, lon: -112.07 };
    const route: { lat: number; lon: number }[] = [];
    for (let distance = 0; distance <= 200; distance += 20) {
      route.push(offsetPoint(start, distance, 90));
    }
    for (let distance = 200; distance >= 0; distance -= 20) {
      route.push(offsetPoint(offsetPoint(start, distance, 90), 40, 0));
    }
    const parts = routeBufferParts(route, 300, 8);
    expect(parts.length).toBeGreaterThanOrEqual(1);
    for (const part of parts) {
      for (const [lon, lat] of part) {
        // A point inside the corridor is not on its boundary.
        expect(routeAwayM(route, { lat, lon })).toBeGreaterThanOrEqual(300 - 2);
      }
      for (let index = 1; index < part.length; index += 1) {
        const mid = {
          lat: (part[index - 1][1] + part[index][1]) / 2,
          lon: (part[index - 1][0] + part[index][0]) / 2,
        };
        expect(routeAwayM(route, mid)).toBeGreaterThanOrEqual(150);
      }
    }
  });

  it('sets a map radius in miles, within bounds', () => {
    expect(mapRadiusFromMiles(5)).toBe(MAP_RADIUS_M);
    expect(mapRadiusFromMiles('2')).toBe(2 * 1609.344);
    expect(mapRadiusFromMiles(null)).toBe(MAP_RADIUS_M);
    expect(mapRadiusFromMiles(0.1)).toBe(MAP_MIN_RADIUS_M);
    expect(mapRadiusFromMiles(999)).toBe(MAP_MAX_RADIUS_M);

    expect(clampMapRadiusMiles('3')).toBe(3);
    expect(clampMapRadiusMiles(0.1)).toBe(1);
    expect(clampMapRadiusMiles(999)).toBe(20);
    expect(clampMapRadiusMiles('nonsense')).toBe(DEFAULT_MAP_RADIUS_MI);
    expect(DEFAULT_MAP_RADIUS_MI).toBe(5);
  });

  it('points the compass marker back at the street', () => {
    expect(compassPoint(0)).toBe('N');
    expect(compassPoint(90)).toBe('E');
    expect(compassPoint(200)).toBe('S');
    expect(compassPoint(315)).toBe('NW');

    const east = offsetPoint(MID, 500, 90);
    const bearing = routeBearing(ROUTE, east);
    expect(bearing).not.toBeNull();
    expect(Math.abs((bearing ?? 0) - 270)).toBeLessThan(0.5);
    // On the road there is no direction in, and the caller keeps the car's own.
    expect(routeBearing(ROUTE, MID)).toBeNull();
  });

  it('measures the edge chip from the nose, not from north', () => {
    // Far from the edge the arrow points the way out; at the edge it points the
    // way back, and its angle is relative to the car because the map is car-up.
    const far = edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: 270, bearing: 90 });
    expect(far?.level).toBe('far');
    // Directly behind: −180 and +180 are the same half-turn.
    expect(Math.abs(Math.abs(far?.off ?? 0) - 180)).toBeLessThan(1e-9);

    const near = edgeGuidance({
      awayM: MAP_RADIUS_M - 20,
      radiusM: MAP_RADIUS_M,
      toRoad: 270,
      bearing: 90,
    });
    expect(near?.level).toBe('near');

    const outside = edgeGuidance({
      awayM: MAP_RADIUS_M + 120,
      radiusM: MAP_RADIUS_M,
      toRoad: 270,
      bearing: 0,
    });
    expect(outside?.level).toBe('outside');
    expect(Math.abs((outside?.streetM ?? 0) - (MAP_RADIUS_M + 120))).toBeLessThan(1e-6);
    // A north-facing car with the street to its west: the arrow turns right.
    expect(Math.abs((outside?.off ?? 0) + 90)).toBeLessThan(1e-9);

    // Facing south, the street to the east is on the left.
    const left = edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: 90, bearing: 180 });
    expect(Math.abs((left?.off ?? 0) + 90)).toBeLessThan(1e-9);

    // No street, no guidance; a car with no bearing still gets an angle.
    expect(edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: null, bearing: 0 })).toBeNull();
    expect(edgeGuidance({ awayM: NaN, radiusM: MAP_RADIUS_M, toRoad: 0, bearing: 0 })).toBeNull();
    const noBearing = edgeGuidance({ awayM: 100, radiusM: MAP_RADIUS_M, toRoad: 45, bearing: NaN });
    expect(noBearing?.off).toBe(45);
  });

  it('says left, right or behind, not just an angle', () => {
    expect(edgeTurnWord(0)).toBe('ahead');
    expect(edgeTurnWord(20)).toBe('ahead');
    // + is the street to the right, which is the arrow's clockwise turn.
    expect(edgeTurnWord(90)).toBe('right');
    expect(edgeTurnWord(-90)).toBe('left');
    expect(edgeTurnWord(180)).toBe('behind');
    expect(edgeTurnWord(-170)).toBe('behind');
    // A wrapped angle is still the same way round.
    expect(edgeTurnWord(320)).toBe('left');
    expect(edgeTurnWord(370)).toBe('ahead');
    expect(edgeTurnWord(NaN)).toBe('ahead');
  });

  it("names the turn and the metres in the edge chip's sentence", () => {
    expect(edgeReturnText({ level: 'near', off: -90, streetM: 30, leftMs: null })).toBe(
      'Turn left — street 30 m',
    );
    expect(edgeReturnText({ level: 'near', off: 170, streetM: 8, leftMs: null })).toBe(
      'Turn around — street 8 m',
    );
    expect(edgeReturnText({ level: 'near', off: 4, streetM: 12.4, leftMs: null })).toBe(
      'Street ahead — 12 m',
    );
    // The countdown and the way back are one sentence: both are live at once.
    expect(edgeReturnText({ level: 'outside', off: 60, streetM: 210, leftMs: 4_000 })).toBe(
      'Return — street 210 m on your right · 4s',
    );
    expect(edgeReturnText({ level: 'outside', off: -175, streetM: 0, leftMs: null })).toBe(
      'Past the map edge — street 1 m behind you',
    );
  });
});
