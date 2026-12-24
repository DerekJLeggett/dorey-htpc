/**
 * Plain geometry helpers for the drive page, kept free of Angular and the map
 * so they can be pinned by unit tests: radar distances and bearings, DEM tile
 * boxes, and vector-tile bounds for the wall and skyline caches.
 */

/** Flat metres between two points, in the room's own local frame. */
export function radarMetres(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return Math.hypot(north, east);
}

/** The bearing from one point to another, degrees clockwise from north. */
export function radarBearing(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}

const TERRAIN_TILE_MIN_Z = 10;

/** The lng/lat box of an arrived DEM tile, or null when its zoom is too coarse. */
export function terrainTileBox(
  coord: { canonical?: { z: number; x: number; y: number } } | undefined,
): { west: number; south: number; east: number; north: number } | null {
  const tile = coord?.canonical;
  if (!tile || tile.z < TERRAIN_TILE_MIN_Z) {
    return null;
  }
  const n = 2 ** tile.z;
  const west = (tile.x / n) * 360 - 180;
  const east = ((tile.x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * tile.y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + 1)) / n))) * 180) / Math.PI;
  return { west, south, east, north };
}

// MapLibre projects every vertex on the first geometry read. Index native
// Mercator building tiles by their inexpensive vector bounds first. Only
// nearby collisions and shadow casters need the full polygon.
export function skylineBounds(feature: unknown, tile: {x: number; y: number; z: number}) {
  const raw = (feature as {_vectorTileFeature?: {
    type: number; extent: number; bbox?: () => number[];
  }})._vectorTileFeature;
  if (raw?.type !== 3 || !raw.bbox || !raw.extent) return null;
  const [left, top, right, bottom] = raw.bbox();
  if (![left, top, right, bottom].every(Number.isFinite)) return null;
  const scale = 2 ** tile.z;
  const lon = (x: number) => (tile.x + x / raw.extent) / scale * 360 - 180;
  const lat = (y: number) => Math.atan(Math.sinh(Math.PI *
    (1 - 2 * (tile.y + y / raw.extent) / scale))) * 180 / Math.PI;
  return {minLon: lon(left), maxLon: lon(right), minLat: lat(bottom), maxLat: lat(top)};
}

/** The extent of every vertex in a polygon or multipolygon, or null for anything else. */
export function wallExtent(geometry: {
  type: string;
  coordinates?: unknown;
}): { minLon: number; maxLon: number; minLat: number; maxLat: number } | null {
  if (geometry.coordinates === undefined) {
    return null;
  }
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const visit = (node: unknown): void => {
    if (!Array.isArray(node)) {
      return;
    }
    if (typeof node[0] === 'number' && typeof node[1] === 'number') {
      minLon = Math.min(minLon, node[0]);
      maxLon = Math.max(maxLon, node[0]);
      minLat = Math.min(minLat, node[1]);
      maxLat = Math.max(maxLat, node[1]);
      return;
    }
    for (const child of node) {
      visit(child);
    }
  };
  if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') {
    return null;
  }
  visit(geometry.coordinates);
  return Number.isFinite(minLon) ? { minLon, maxLon, minLat, maxLat } : null;
}
