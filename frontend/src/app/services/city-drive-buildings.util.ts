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
import { ringAreaM2 } from './city-drive-inset.util';
import {
  GroundRgb,
  RgbaImage,
  RoamPoint,
  groundHash,
  groundNoise,
  groundBlend,
} from './city-drive.util';

// ---------------------------------------------------------------------------
// What the buildings ARE: the places tagged on them, and a badge for each
// ---------------------------------------------------------------------------

/**
 * A drive is not only a road: the buildings along it are a hospital, a school,
 * a shop with a brand on it. OpenStreetMap already knows which, so the page
 * reads the places in the same ring as the road and draws each one a badge —
 * and a ladder of colours a driver can read from the far side of the street
 * without a photo of the building. `hospital` is the one the brief named: a
 * white badge with a red cross.
 *
 * Everything here is procedural on purpose. A hospital's cross, a police
 * badge and a supermarket's cart are drawn pixel by pixel, so the scene still
 * ships no image asset; a brand's own mark is the only fetched picture, and a
 * brand without one keeps its badge.
 */
export const POI_SOURCE = 'drive-pois';
export const POI_IMAGE_PREFIX = 'drive-poi-';
export const POI_LOGO_PREFIX = 'drive-poi-logo-';
/**
 * Logos one roam may fetch: a request each, to a third party, and only the
 * first few places are worth one. A failure is silent and the badge stands.
 */
export const POI_LOGO_MAX = 6;
/** Places one roam keeps; a downtown ring holds hundreds and a street needs tens. */
export const POI_LIMIT = 60;

export type PoiKind =
  | 'hospital'
  | 'clinic'
  | 'pharmacy'
  | 'school'
  | 'university'
  | 'church'
  | 'fire_station'
  | 'police'
  | 'library'
  | 'hotel'
  | 'fuel'
  | 'restaurant'
  | 'cafe'
  | 'bank'
  | 'supermarket'
  | 'parking'
  | 'post_office'
  | 'cinema';

export const POI_KINDS: PoiKind[] = [
  'hospital',
  'clinic',
  'pharmacy',
  'school',
  'university',
  'church',
  'fire_station',
  'police',
  'library',
  'hotel',
  'fuel',
  'restaurant',
  'cafe',
  'bank',
  'supermarket',
  'parking',
  'post_office',
  'cinema',
];

/** What each place is called on the map, and in the page's tally. */
export const POI_LABEL: Record<PoiKind, string> = {
  hospital: 'Hospital',
  clinic: 'Clinic',
  pharmacy: 'Pharmacy',
  school: 'School',
  university: 'University',
  church: 'Church',
  fire_station: 'Fire station',
  police: 'Police',
  library: 'Library',
  hotel: 'Hotel',
  fuel: 'Fuel',
  restaurant: 'Restaurant',
  cafe: 'Cafe',
  bank: 'Bank',
  supermarket: 'Supermarket',
  parking: 'Parking',
  post_office: 'Post office',
  cinema: 'Cinema',
};

/** The halo colour under a place, so a hospital reads white from a distance. */
export const POI_COLOR: Record<PoiKind, string> = {
  hospital: '#f8fafc',
  clinic: '#fee2e2',
  pharmacy: '#22c55e',
  school: '#facc15',
  university: '#f59e0b',
  church: '#e7e5e4',
  fire_station: '#dc2626',
  police: '#1e40af',
  library: '#b45309',
  hotel: '#1d4ed8',
  fuel: '#ea580c',
  restaurant: '#475569',
  cafe: '#92400e',
  bank: '#15803d',
  supermarket: '#0d9488',
  parking: '#2563eb',
  post_office: '#b91c1c',
  cinema: '#6b21a8',
};

type PoiGlyph =
  | 'cross'
  | 'flame'
  | 'star'
  | 'cap'
  | 'book'
  | 'bed'
  | 'pump'
  | 'fork'
  | 'columns'
  | 'cart'
  | 'p'
  | 'envelope'
  | 'film';

interface EmblemSpec {
  bg: [number, number, number];
  fg: [number, number, number];
  glyph: PoiGlyph;
}

const POI_EMBLEM: Record<PoiKind, EmblemSpec> = {
  // The brief's own example: a white badge with a red cross.
  hospital: { bg: [250, 250, 250], fg: [214, 38, 38], glyph: 'cross' },
  clinic: { bg: [248, 250, 252], fg: [220, 70, 70], glyph: 'cross' },
  pharmacy: { bg: [248, 250, 252], fg: [22, 163, 74], glyph: 'cross' },
  school: { bg: [250, 204, 21], fg: [66, 42, 8], glyph: 'cap' },
  university: { bg: [245, 158, 11], fg: [66, 32, 6], glyph: 'cap' },
  church: { bg: [231, 229, 228], fg: [120, 72, 40], glyph: 'cross' },
  fire_station: { bg: [220, 38, 38], fg: [254, 242, 242], glyph: 'flame' },
  police: { bg: [30, 64, 175], fg: [226, 232, 240], glyph: 'star' },
  library: { bg: [180, 83, 9], fg: [255, 247, 237], glyph: 'book' },
  hotel: { bg: [29, 78, 216], fg: [239, 246, 255], glyph: 'bed' },
  fuel: { bg: [234, 88, 12], fg: [255, 247, 237], glyph: 'pump' },
  restaurant: { bg: [71, 85, 105], fg: [248, 250, 252], glyph: 'fork' },
  cafe: { bg: [146, 64, 14], fg: [255, 247, 237], glyph: 'fork' },
  bank: { bg: [21, 128, 61], fg: [240, 253, 244], glyph: 'columns' },
  supermarket: { bg: [13, 148, 136], fg: [240, 253, 250], glyph: 'cart' },
  parking: { bg: [37, 99, 235], fg: [239, 246, 255], glyph: 'p' },
  post_office: { bg: [185, 28, 28], fg: [254, 242, 242], glyph: 'envelope' },
  cinema: { bg: [107, 33, 168], fg: [250, 245, 255], glyph: 'film' },
};

export interface Poi {
  id: string;
  lat: number;
  lon: number;
  kind: PoiKind;
  name: string | null;
  /** The brand's own site, when the tag carries one — the only logo source. */
  website: string | null;
  /**
   * The building's own outline, when the place is tagged ON the way that IS
   * the building rather than on a point inside it.
   *
   * Only a footprint can be painted: a cafe's node in an office block names a
   * suite, and painting the block would claim the whole building is a cafe.
   */
  footprint?: RoamPoint[];
  /**
   * Whether OpenStreetMap tags the outline as a BUILDING (`building=*`).
   *
   * An amenity on a way is often tagged on the GROUNDS rather than on the
   * building: `amenity=hospital` over a campus, `amenity=school` over its
   * playing fields. An outline like that is a plot, not a wall, and extruding it
   * stands a block in the street that crosses it.
   */
  building?: boolean;
  /** The footprint's own height, from `height` or `building:levels`. */
  height?: number;
  /** Where the footprint starts, from `min_height` / `building:min_level`. */
  minHeight?: number;
}

/** A tag in metres, accepting the shapes OpenStreetMap really carries. */
function tagMetres(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const found = /-?\d+(?:\.\d+)?/.exec(value);
  if (!found) {
    return null;
  }
  const metres = Number(found[0]);
  return Number.isFinite(metres) && metres >= 0 ? metres : null;
}

/**
 * How tall a footprint's own tags say it is, and where it starts.
 *
 * `height` is what a surveyed building carries; `building:levels` is the
 * storey count a mapper gave instead, priced at the same 3.2 m a level is
 * everywhere else on this page. A building that says nothing is NOT priced
 * here — `civicBuildingCollection` gives it a civic storey count, because a
 * hospital with no height tag is not a shed.
 */
export function footprintMetrics(tags: Record<string, string> | undefined): {
  height: number | null;
  minHeight: number;
} {
  if (!tags) {
    return { height: null, minHeight: 0 };
  }
  const levels = Number(tags['building:levels']);
  const height =
    tagMetres(tags['height']) ??
    (Number.isFinite(levels) && levels > 0 ? levels * 3.2 : null);
  const minLevels = Number(tags['building:min_level']);
  const minHeight =
    tagMetres(tags['min_height']) ??
    (Number.isFinite(minLevels) && minLevels > 0 ? minLevels * 3.2 : 0);
  return {
    height,
    minHeight: height !== null && minHeight >= height ? 0 : minHeight,
  };
}

/** A way's ring as drive coordinates, closed, or null when it is not a shape. */
function footprintOf(geometry: unknown): RoamPoint[] | null {
  if (!Array.isArray(geometry) || geometry.length < 3) {
    return null;
  }
  const points: RoamPoint[] = [];
  for (const raw of geometry) {
    const lat = Number((raw as { lat?: unknown })?.lat);
    const lon = Number((raw as { lon?: unknown })?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      continue;
    }
    points.push({ lat, lon });
  }
  if (points.length < 3) {
    return null;
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (first.lat !== last.lat || first.lon !== last.lon) {
    points.push({ ...first });
  }
  return points;
}

/** The middle of a ring, which is where its badge goes. */
function ringCentre(points: readonly RoamPoint[]): RoamPoint {
  const count = Math.max(1, points.length - 1);
  let lat = 0;
  let lon = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    lat += points[index].lat;
    lon += points[index].lon;
  }
  return { lat: lat / count, lon: lon / count };
}

/** Whether a point is inside a ring: the test the car's own footprints use. */
function insideRing(point: RoamPoint, ring: readonly RoamPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (
      a.lat > point.lat !== b.lat > point.lat &&
      point.lon < ((b.lon - a.lon) * (point.lat - a.lat)) / (b.lat - a.lat) + a.lon
    ) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Which place an OpenStreetMap thing is, or null when it is none of them.
 *
 * One rule for every read, so the query, the parser and the badges cannot
 * disagree about what a hospital is.
 */
export function poiKind(
  tags: Record<string, string> | undefined,
): PoiKind | null {
  if (!tags) {
    return null;
  }
  const amenity = (tags['amenity'] ?? '').trim().toLowerCase();
  switch (amenity) {
    case 'hospital':
      return 'hospital';
    case 'clinic':
    case 'doctors':
      return 'clinic';
    case 'pharmacy':
      return 'pharmacy';
    case 'school':
    case 'kindergarten':
      return 'school';
    case 'university':
    case 'college':
      return 'university';
    case 'place_of_worship':
      return 'church';
    case 'fire_station':
      return 'fire_station';
    case 'police':
      return 'police';
    case 'library':
      return 'library';
    case 'hotel':
    case 'hostel':
    case 'motel':
      return 'hotel';
    case 'fuel':
    case 'charging_station':
      return 'fuel';
    case 'restaurant':
      return 'restaurant';
    case 'cafe':
    case 'fast_food':
      return 'cafe';
    case 'bank':
      return 'bank';
    case 'supermarket':
    case 'convenience':
    case 'marketplace':
      return 'supermarket';
    case 'parking':
      return 'parking';
    case 'post_office':
      return 'post_office';
    case 'cinema':
    case 'theatre':
      return 'cinema';
    default:
      return null;
  }
}

/** The kinds a driver most needs to find, when a ring holds more than it keeps. */
export const POI_PRIORITY: PoiKind[] = [
  'hospital',
  'fire_station',
  'police',
  'school',
  'university',
  'library',
  'pharmacy',
  'clinic',
  'church',
  'bank',
  'post_office',
  'fuel',
  'supermarket',
  'hotel',
  'parking',
  'restaurant',
  'cafe',
  'cinema',
];

/**
 * The places in an Overpass answer, nearest-to-notability first and capped.
 *
 * A way tagged as the place carries its own OUTLINE (`out tags geom`), which is
 * both the badge's position and the only thing a building can be painted from;
 * a node carries a point. Anything without a point, or with an amenity this
 * page has no glyph for, is not a place here.
 */
export function parsePois(payload: unknown): Poi[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const raw = (payload as { elements?: unknown }).elements;
  if (!Array.isArray(raw)) {
    return [];
  }
  const found: Poi[] = [];
  /** One entry per OSM feature, because a way answers twice: centre, outline. */
  const byFeature = new Map<string, Poi>();
  for (const value of raw) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const row = value as {
      type?: unknown;
      id?: unknown;
      lat?: unknown;
      lon?: unknown;
      center?: { lat?: unknown; lon?: unknown };
      geometry?: Array<{ lat?: unknown; lon?: unknown }>;
      tags?: Record<string, string>;
    };
    const kind = poiKind(row.tags);
    if (!kind) {
      continue;
    }
    const tags = row.tags ?? {};
    const footprint = footprintOf(row.geometry);
    const centre = footprint ? ringCentre(footprint) : null;
    const lat = centre
      ? centre.lat
      : Number.isFinite(row.lat)
        ? (row.lat as number)
        : Number.isFinite(row.center?.lat)
          ? (row.center?.lat as number)
          : null;
    const lon = centre
      ? centre.lon
      : Number.isFinite(row.lon)
        ? (row.lon as number)
        : Number.isFinite(row.center?.lon)
          ? (row.center?.lon as number)
          : null;
    if (lat === null || lon === null) {
      continue;
    }
    // A way answers TWICE (its centre and its geometry), so a feature is ONE
    // entry however many rows it produced — and the outline is the richer one,
    // because it is the only answer a building can be painted from.
    const id = String(row.id ?? `${kind}:${lat.toFixed(5)}:${lon.toFixed(5)}`);
    const featureKey = `${kind}:${id}`;
    const prior = byFeature.get(featureKey);
    if (prior) {
      prior.building = prior.building || Boolean(tags['building']);
      if (footprint && !prior.footprint) {
        prior.footprint = footprint;
        prior.lat = lat;
        prior.lon = lon;
        const measured = footprintMetrics(tags);
        if (measured.height !== null) {
          prior.height = measured.height;
        }
        prior.minHeight = measured.minHeight;
      }
      continue;
    }
    const poi: Poi = {
      id,
      lat,
      lon,
      kind,
      name: (tags['name'] ?? tags['brand'] ?? '').trim() || null,
      building: Boolean(tags['building']),
      website:
        (tags['website'] ?? tags['contact:website'] ?? tags['brand:website'] ?? '').trim() ||
        null,
    };
    if (footprint) {
      poi.footprint = footprint;
      const measured = footprintMetrics(tags);
      if (measured.height !== null) {
        poi.height = measured.height;
      }
      poi.minHeight = measured.minHeight;
    }
    byFeature.set(featureKey, poi);
  }
  // One place, however it was tagged: a hospital's node inside its own outline
  // is the hospital, and the OUTLINE is kept because only a footprint can be
  // painted. Footprints are considered first, so the richer entry survives.
  const candidates = [...byFeature.values()].sort(
    (a, b) => (b.footprint ? 1 : 0) - (a.footprint ? 1 : 0),
  );
  for (const poi of candidates) {
    const nearby = found.some(
      (kept) =>
        kept.kind === poi.kind &&
        ((kept.lat.toFixed(5) === poi.lat.toFixed(5) &&
          kept.lon.toFixed(5) === poi.lon.toFixed(5)) ||
          (kept.footprint ? insideRing(poi, kept.footprint) : false) ||
          (poi.footprint ? insideRing(kept, poi.footprint) : false)),
    );
    if (!nearby) {
      found.push(poi);
    }
  }
  found.sort(
    (a, b) =>
      POI_PRIORITY.indexOf(a.kind) - POI_PRIORITY.indexOf(b.kind) ||
      (a.name ?? '').localeCompare(b.name ?? ''),
  );
  return found.slice(0, POI_LIMIT);
}

/** The places of two rings, one entry per place. */
export function mergePois(existing: Poi[], incoming: Poi[]): Poi[] {
  const merged = new Map<string, Poi>(existing.map((poi) => [poi.id, poi]));
  for (const poi of incoming) {
    merged.set(poi.id, poi);
  }
  return [...merged.values()].slice(0, POI_LIMIT);
}

/**
 * The places as map data, each carrying the image its layer draws: a brand's
 * own mark when one was fetched, else the badge for its kind.
 */
export function poiCollection(
  pois: readonly Poi[],
  logos: ReadonlyMap<string, string> = new Map<string, string>(),
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: pois.map(
      (poi): Feature<Point> => ({
        type: 'Feature',
        properties: {
          id: poi.id,
          kind: poi.kind,
          label: POI_LABEL[poi.kind],
          name: poi.name ?? POI_LABEL[poi.kind],
          color: POI_COLOR[poi.kind],
          image: logos.get(poi.id) ?? `${POI_IMAGE_PREFIX}${poi.kind}`,
        },
        geometry: { type: 'Point', coordinates: [poi.lon, poi.lat] },
      }),
    ),
  };
}

/**
 * What is around the drive, in one line: `2 hospitals · 1 school`.
 *
 * The badges say it one building at a time; a tally is what tells a driver the
 * read found anything at all, and null keeps an empty street silent.
 */
export function poiSummary(pois: readonly Poi[]): string | null {
  if (!pois.length) {
    return null;
  }
  const counts = new Map<string, number>();
  for (const poi of pois) {
    const label = POI_LABEL[poi.kind];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([label, count]) => `${count} ${label.toLowerCase()}${count === 1 ? '' : 's'}`);
  return `${pois.length} place${pois.length === 1 ? '' : 's'} · ${parts.join(' · ')}`;
}

/** The brand's own host, from the website tag — nothing else is ever fetched. */
export function poiLogoHost(poi: Poi): string | null {
  const raw = poi.website?.trim();
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    return /\.[a-z]{2,}$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** A brand's mark, served small: a favicon is the one logo a keyless read has. */
export function poiLogoUrl(host: string, size = 64): string {
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=${size}`;
}

/**
 * One badge per place, drawn pixel by pixel so the scene ships no asset.
 *
 * A rounded plate with the brand colour, and a shape that reads at a glance:
 * a red cross on white for a hospital, a flame for a fire station, a cap for a
 * school. 44x44 so two of them fit on a phone's map without swallowing it.
 */
export function poiEmblemImage(kind: PoiKind): RgbaImage {
  const size = 44;
  const data = new Uint8ClampedArray(size * size * 4);
  const set = (
    x: number,
    y: number,
    rgba: [number, number, number, number],
  ) => {
    if (x < 0 || x >= size || y < 0 || y >= size) {
      return;
    }
    const at = (y * size + x) * 4;
    data[at] = rgba[0];
    data[at + 1] = rgba[1];
    data[at + 2] = rgba[2];
    data[at + 3] = rgba[3];
  };
  const box = (
    left: number,
    top: number,
    right: number,
    bottom: number,
    rgba: [number, number, number, number],
  ) => {
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        set(x, y, rgba);
      }
    }
  };
  const circle = (
    cx: number,
    cy: number,
    radius: number,
    rgba: [number, number, number, number],
  ) => {
    for (let y = cy - radius; y <= cy + radius; y += 1) {
      for (let x = cx - radius; x <= cx + radius; x += 1) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) {
          set(x, y, rgba);
        }
      }
    }
  };
  const spec = POI_EMBLEM[kind];
  const plate: [number, number, number, number] = [spec.bg[0], spec.bg[1], spec.bg[2], 245];
  const ink: [number, number, number, number] = [spec.fg[0], spec.fg[1], spec.fg[2], 255];
  const edge: [number, number, number, number] = [248, 250, 252, 235];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = Math.min(x, size - 1 - x);
      const dy = Math.min(y, size - 1 - y);
      // A rounded corner: the square of the radius runs out past the plate.
      if (dx < 6 && dy < 6 && (6 - dx) ** 2 + (6 - dy) ** 2 > 36) {
        continue;
      }
      set(x, y, dx < 2 || dy < 2 ? edge : plate);
    }
  }
  if (spec.glyph === 'cross') {
    box(19, 10, 25, 34, ink);
    box(10, 19, 34, 25, ink);
  } else if (spec.glyph === 'flame') {
    circle(22, 27, 9, ink);
    box(19, 10, 25, 24, ink);
    box(15, 20, 19, 28, ink);
  } else if (spec.glyph === 'star') {
    circle(22, 22, 8, ink);
    box(20, 8, 24, 36, ink);
    box(8, 20, 36, 24, ink);
  } else if (spec.glyph === 'cap') {
    box(9, 20, 35, 26, ink);
    box(14, 11, 30, 20, ink);
    box(30, 26, 33, 36, ink);
  } else if (spec.glyph === 'book') {
    box(10, 12, 19, 32, ink);
    box(20, 12, 29, 32, ink);
    box(30, 12, 34, 32, ink);
  } else if (spec.glyph === 'bed') {
    box(8, 18, 13, 32, ink);
    box(8, 26, 36, 32, ink);
    box(14, 20, 24, 26, ink);
  } else if (spec.glyph === 'pump') {
    box(12, 10, 26, 34, ink);
    box(26, 14, 31, 19, ink);
    box(26, 19, 35, 23, ink);
    box(16, 14, 22, 21, plate);
  } else if (spec.glyph === 'fork') {
    box(16, 8, 19, 20, ink);
    box(21, 8, 24, 20, ink);
    box(26, 8, 29, 20, ink);
    box(20, 20, 25, 36, ink);
  } else if (spec.glyph === 'columns') {
    box(8, 16, 36, 21, ink);
    box(11, 23, 15, 34, ink);
    box(20, 23, 24, 34, ink);
    box(29, 23, 33, 34, ink);
    box(8, 34, 36, 38, ink);
  } else if (spec.glyph === 'cart') {
    box(8, 12, 14, 16, ink);
    box(12, 16, 34, 28, ink);
    circle(16, 33, 3, ink);
    circle(29, 33, 3, ink);
  } else if (spec.glyph === 'p') {
    box(16, 10, 20, 36, ink);
    box(20, 10, 28, 14, ink);
    box(24, 14, 28, 22, ink);
    box(20, 22, 28, 26, ink);
  } else if (spec.glyph === 'envelope') {
    box(9, 15, 35, 18, ink);
    box(9, 28, 35, 31, ink);
    box(9, 15, 12, 31, ink);
    box(32, 15, 35, 31, ink);
    box(19, 20, 25, 26, ink);
  } else {
    // A cinema: a screen inside a film strip.
    box(9, 12, 35, 32, ink);
    box(12, 15, 32, 29, plate);
    box(14, 18, 30, 26, ink);
  }
  return { width: size, height: size, data };
}

// ---------------------------------------------------------------------------
// What the buildings ARE, painted: a wall a driver can read from the road
// ---------------------------------------------------------------------------

/**
 * The kinds whose BUILDING is what a driver is looking for, walled rather than
 * badged.
 *
 * A hospital's outline painted white with red crosses says what the building
 * is from half a block away, where a 44 px badge on its roof says it only once
 * the driver is under it. The list is deliberately the places a person would
 * cross a street FOR; a cafe is a shopfront, not a civic wall.
 */
export const CIVIC_KINDS: PoiKind[] = [
  'hospital',
  'clinic',
  'pharmacy',
  'school',
  'university',
  'church',
  'fire_station',
  'police',
  'library',
  'hotel',
  'bank',
  'supermarket',
  'post_office',
  'cinema',
];

/** The GeoJSON source the painted footprints live in. */
export const CIVIC_SOURCE = 'drive-civic-buildings';
export const CIVIC_IMAGE_PREFIX = 'drive-civic-';
export const CIVIC_LAYER_PREFIX = 'drive-civic-walls-';
export const CIVIC_ROOF_LAYER = 'drive-civic-roofs';
/**
 * How far above the basemap's own wall the paint stands.
 *
 * The two extrusions share a footprint, so the paint has to clear the wall it
 * covers or the basemap's colour wins the depth test at every pixel. 0.3 m is
 * under a storey: nothing gains a floor and the roof cap still sits above it.
 */
export const CIVIC_TOP_M = 0.3;
/**
 * The largest outline a civic wall may be painted from, in square metres —
 * unless OpenStreetMap says the outline itself is a building.
 *
 * An `amenity=hospital` way is usually the CAMPUS (see `Poi.building`), and a
 * wall extruded over one covers whatever street crosses it: measured on the
 * bench 2026-12-08, Landakotsspítali's 7,245 m² grounds were drawn across the
 * driven street in Reykjavík — a block in the middle of the road, and a wall in
 * the collision layers the car stopped dead at. A single civic building is well
 * under this; a plot, a car park or playing fields are well over.
 */
export const CIVIC_FOOTPRINT_MAX_M2 = 3000;
/** A civic building tagged with no height is a hall, not a shed. */
export const CIVIC_DEFAULT_HEIGHT_M = 11;

export function civicImageId(kind: PoiKind): string {
  return `${CIVIC_IMAGE_PREFIX}${kind}`;
}

export function civicLayerId(kind: PoiKind): string {
  return `${CIVIC_LAYER_PREFIX}${kind}`;
}

export function isCivicKind(kind: PoiKind): boolean {
  return CIVIC_KINDS.includes(kind);
}

/**
 * A wall is not a badge: stone washed with the kind's own badge colour.
 *
 * MEASURED, and the first cut was wrong: blending 62 % of the badge colour into
 * white left a hospital's stone at 251 and the grain below (a +/-7 % blend) with
 * under a third of a channel to move in, so a 128 px tile came out with TEN
 * distinct tones in 16 384 pixels — a white sheet with windows on it, which at
 * 32 m a repeat reads as a flat wall. The stone stops short of white on purpose
 * (238 here) so courses, shadow and grain all have somewhere to go, and it is
 * still pale enough that `pale` (r,g,b all over 200/200/190) is most of the
 * tile, which is what makes a hospital read from across the street.
 */
function civicWallColour(spec: EmblemSpec, night: boolean): GroundRgb {
  const stone = groundBlend(spec.bg, [222, 216, 206], 0.55);
  return night ? groundBlend(stone, [8, 10, 14], 0.66) : stone;
}

/** After dark the emblem stays a lit sign rather than a painted one. */
function civicInk(spec: EmblemSpec, night: boolean): GroundRgb {
  return night ? groundBlend(spec.fg, [255, 255, 255], 0.3) : spec.fg;
}

/** Whether a sampled plate pixel is the emblem's GLYPH rather than its field. */
function isEmblemInk(sampled: GroundRgb, fg: readonly number[]): boolean {
  return (
    Math.abs(sampled[0] - fg[0]) +
      Math.abs(sampled[1] - fg[1]) +
      Math.abs(sampled[2] - fg[2]) <
    90
  );
}

/**
 * One wall tile for a kind: stone courses, a window row, and the kind's own
 * emblem repeated across the facade.
 *
 * Sized by MapLibre's own pattern arithmetic, not by eye: a 128 px image covers
 * `128 * pixelsToTileUnits * ...` — MEASURED from `fill_extrusion_pattern.
 * vertex.glsl` (`pos.y = elevation * u_height_factor`, `u_height_factor =
 * -2^z/512/8`) and `get_pattern_pos`, which divides by the image's pixel size:
 * at z18 the tile repeats every **32 m** in both directions (4 px per metre).
 * So a 64 px cell is a 16 m square of wall, its three windows are 3 m each, and
 * the 20 px emblem plate is a 5 m sign — a cross a driver reads from across the
 * street.
 *
 * The tile is OPAQUE (a wall is not a decal) and every mark is deterministic,
 * so a street looks the same on every load. At night the stone darkens, the
 * glyph stays lit, and a fixed subset of windows warm up.
 */
export function civicWallImage(kind: PoiKind, night = false): RgbaImage {
  const size = 128;
  const cell = 64;
  const data = new Uint8ClampedArray(size * size * 4);
  const spec = POI_EMBLEM[kind];
  const emblem = poiEmblemImage(kind);
  const wall = civicWallColour(spec, night);
  const nightInk = civicInk(spec, night);
  const mortar: GroundRgb = night ? [10, 12, 16] : [96, 96, 100];
  const glass: GroundRgb = night ? [22, 28, 40] : [44, 58, 74];
  const litGlass: GroundRgb = [255, 216, 152];
  for (let y = 0; y < size; y += 1) {
    const cy = y % cell;
    for (let x = 0; x < size; x += 1) {
      const cx = x % cell;
      const grain = groundNoise(x, y, 8, 53) * 0.6 + groundHash(71, x, y) * 0.4;
      // Two-sided on purpose: above the middle the stone catches light, below it
      // falls into its own shadow. A one-sided blend toward white can only move
      // a pale wall by a couple of levels, which is the flat tile the unit test
      // caught. Kept small so the wall stays a wall rather than a wash.
      const shift = grain - 0.5;
      let colour = groundBlend(
        wall,
        shift >= 0 ? [255, 255, 255] : night ? [4, 6, 10] : [64, 62, 58],
        Math.abs(shift) * (shift >= 0 ? 0.22 : 0.3),
      );
      // Stone courses every 2 m: a mortar shadow and the lip under it.
      if (cy % 8 === 0) {
        colour = groundBlend(colour, mortar, 0.22);
      } else if (cy % 8 === 1) {
        colour = groundBlend(colour, night ? wall : [255, 255, 255], night ? 0.12 : 0.18);
      }
      // One row of three 3 m windows per 16 m cell, warm after dark.
      if (cy >= 6 && cy < 17) {
        for (let slot = 0; slot < 3; slot += 1) {
          const left = 5 + slot * 19;
          if (cx >= left && cx < left + 13) {
            const frame =
              cx === left || cx === left + 12 || cy === 6 || cy === 16;
            const warm =
              night &&
              groundHash(97, ((x / cell) | 0) * 8 + slot, (y / cell) | 0) < 0.55;
            colour = frame
              ? groundBlend(wall, mortar, 0.5)
              : warm
                ? litGlass
                : glass;
          }
        }
      }
      const at = (y * size + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  // The emblem, one 5 m plate centred in each cell. Nearest-neighbour on
  // purpose: the badge's own palette and glyph are the one source of truth, so
  // a hospital's cross is the SAME red the badge on its roof uses.
  const plate = 20;
  const cells = size / cell;
  for (let row = 0; row < cells; row += 1) {
    for (let col = 0; col < cells; col += 1) {
      const left = col * cell + (cell - plate) / 2;
      const top = row * cell + 30;
      for (let py = 0; py < plate; py += 1) {
        const sy = Math.min(emblem.height - 1, Math.floor((py * emblem.height) / plate));
        for (let px = 0; px < plate; px += 1) {
          const sx = Math.min(emblem.width - 1, Math.floor((px * emblem.width) / plate));
          const source = (sy * emblem.width + sx) * 4;
          const alpha = (emblem.data[source + 3] ?? 0) / 255;
          if (alpha < 0.05) {
            continue;
          }
          const sampled: GroundRgb = [
            emblem.data[source],
            emblem.data[source + 1],
            emblem.data[source + 2],
          ];
          // A night plate is dimmed EXCEPT its glyph, so the sign still reads.
          const paint: GroundRgb = night
            ? isEmblemInk(sampled, spec.fg)
              ? nightInk
              : groundBlend(sampled, [6, 8, 12], 0.6)
            : sampled;
          const at = ((top + py) * size + left + px) * 4;
          data[at] = (data[at] ?? 0) * (1 - alpha) + paint[0] * alpha;
          data[at + 1] = (data[at + 1] ?? 0) * (1 - alpha) + paint[1] * alpha;
          data[at + 2] = (data[at + 2] ?? 0) * (1 - alpha) + paint[2] * alpha;
          data[at + 3] = 255;
        }
      }
    }
  }
  return { width: size, height: size, data };
}

/**
 * The painted footprints as map data: one polygon per civic building that HAS
 * one.
 *
 * A place tagged on a node is not here, and that is the honest answer — a
 * badge marks a suite, and only an outline says the building is the place. A
 * footprint with no height tag is given `CIVIC_DEFAULT_HEIGHT_M` so the wall
 * is a building rather than a kerb.
 */
export function civicBuildingCollection(pois: readonly Poi[]): FeatureCollection<Polygon> {
  const features: Array<Feature<Polygon>> = [];
  for (const poi of pois) {
    if (!poi.footprint || !isCivicKind(poi.kind) || poi.footprint.length < 3) {
      continue;
    }
    // Grounds, not a building: see `CIVIC_FOOTPRINT_MAX_M2`. A tagged building
    // keeps its wall however big it is; an untagged plot only if it could BE a
    // building.
    if (!poi.building && ringAreaM2(poi.footprint) > CIVIC_FOOTPRINT_MAX_M2) {
      continue;
    }
    const ring: Array<[number, number]> = poi.footprint.map((point) => [point.lon, point.lat]);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      ring.push([first[0], first[1]]);
    }
    if (ring.length < 4) {
      continue;
    }
    features.push({
      type: 'Feature',
      properties: {
        id: poi.id,
        kind: poi.kind,
        label: POI_LABEL[poi.kind],
        name: poi.name ?? POI_LABEL[poi.kind],
        height: poi.height ?? CIVIC_DEFAULT_HEIGHT_M,
        minHeight: poi.minHeight ?? 0,
      },
      geometry: { type: 'Polygon', coordinates: [ring] },
    });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * What the map is really painting, as `hospital:1,school:2`.
 *
 * The component answers with the kinds whose LAYER read back as this page's
 * own pattern — a tally of the collection would claim a hospital the map never
 * drew. Kinds are ordered by `CIVIC_KINDS`, so the string is stable.
 */
export function civicKindTally(
  collection: FeatureCollection<Polygon>,
  only?: readonly PoiKind[],
): string {
  const counts = new Map<string, number>();
  for (const feature of collection.features) {
    const kind = feature.properties?.['kind'] as string | undefined;
    if (!kind || (only && !only.includes(kind as PoiKind))) {
      continue;
    }
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return CIVIC_KINDS.filter((kind) => counts.has(kind))
    .map((kind) => `${kind}:${counts.get(kind)}`)
    .join(',');
}
