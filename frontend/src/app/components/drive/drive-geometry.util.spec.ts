import { describe, expect, it } from 'vitest';
import {
  radarBearing,
  radarMetres,
  skylineBounds,
  terrainTileBox,
  wallExtent,
} from './drive-geometry.util';

describe('drive geometry helpers', () => {
  it('measures flat metres and bearings in the local frame', () => {
    expect(radarMetres(0, 0, 0, 1)).toBeCloseTo(111_320, 0);
    expect(radarBearing(0, 0, 1, 0)).toBeCloseTo(0, 5);
    expect(radarBearing(0, 0, 0, 1)).toBeCloseTo(90, 5);
    expect(radarBearing(0, 0, 0, 0)).toBe(0);
  });

  it('turns a DEM tile coordinate into a lon/lat box only at detailed zooms', () => {
    const box = terrainTileBox({ canonical: { z: 10, x: 0, y: 0 } });
    expect(box).not.toBeNull();
    expect(box!.west).toBe(-180);
    expect(box!.east).toBeCloseTo(-180 + 360 / 1024, 6);
    expect(box!.north).toBeCloseTo(85.0511, 3);
    expect(terrainTileBox({ canonical: { z: 9, x: 0, y: 0 } })).toBeNull();
    expect(terrainTileBox(undefined)).toBeNull();
  });

  it('reads skyline bounds from a vector-tile polygon', () => {
    const bounds = skylineBounds(
      { _vectorTileFeature: { type: 3, extent: 4096, bbox: () => [0, 0, 4096, 4096] } },
      { x: 0, y: 0, z: 1 },
    );
    expect(bounds).not.toBeNull();
    expect(bounds!.minLon).toBeCloseTo(-180, 6);
    expect(bounds!.maxLon).toBeCloseTo(0, 6);
    expect(bounds!.minLat).toBeCloseTo(0, 3);
    expect(bounds!.maxLat).toBeCloseTo(85.0511, 3);
  });

  it('extents polygons and multipolygons, and refuses other shapes', () => {
    expect(
      wallExtent({
        type: 'Polygon',
        coordinates: [[[0, 0], [2, 0], [2, 1], [0, 1], [0, 0]]],
      }),
    ).toEqual({ minLon: 0, maxLon: 2, minLat: 0, maxLat: 1 });
    expect(wallExtent({ type: 'Point', coordinates: [1, 2] })).toBeNull();
    expect(wallExtent({ type: 'Polygon' })).toBeNull();
  });
});
