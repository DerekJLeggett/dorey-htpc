/**
 * The pure half of the 3D world view.
 *
 * Everything MapLibre needs is built here rather than in the component, so the
 * shapes (the terrain source, the height expression, the overlay layers, the
 * wording for a refused location) can be tested without WebGL — jsdom has none,
 * and MapLibre cannot construct a map without it.
 *
 * What the free stack actually is, verified on this box 2026-11-23:
 *
 *  - the BASEMAP is OpenFreeMap's `liberty`: an OpenStreetMap-derived vector
 *    style, no key, no account, and `access-control-allow-origin: *` on the
 *    style AND the tiles. It already carries a `building-3d` fill-extrusion
 *    layer driven by `render_height`/`render_min_height`, which is why a tilt
 *    shows buildings with no extra data source.
 *  - the TERRAIN is AWS's Open Data terrain tiles, `encoding: 'terrarium'`
 *    (heights are packed into RGB, so the encoding is not optional), CORS `*`,
 *    maxzoom 15.
 *  - OVERTURE is NOT a browser source. Its buildings theme ships 1,026 zstd
 *    PARQUET parts in `s3://overturemaps-us-west-2/release/2026-11-18.0/
 *    theme=buildings/` — there is no PMTiles product in the bucket — so a page
 *    cannot fetch it. What this file supports is a PMTiles file built from
 *    Overture (see docs/WORLD-VIEW.md for the command) served over http(s).
 */
import type { Feature, FeatureCollection, GeoJSON, Geometry } from 'geojson';
import type { Aircraft, FlightInfo } from '../../models/adsb.model';
import { distanceMiles } from '../../services/az511.util';
import { aircraftDetailsText, flightRouteCodes, flightRouteNames } from '../../services/flight-info.util';
import type {
  ExpressionSpecification,
  FilterSpecification,
  LayerSpecification,
  LightSpecification,
  SkySpecification,
  SourceSpecification,
} from 'maplibre-gl';

/** OpenFreeMap's keyless vector style (OSM-derived, CORS `*`). */
export const BASEMAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';

/**
 * Where MapLibre 6's tile-parsing worker is served from.
 *
 * The file lives in node_modules and Angular never emits it, so `angular.json`
 * copies it to `maplibre/`; an absolute path resolves the same on the gateway,
 * the dev server and the desktop shell. One constant because a second caller
 * (the drive page's city view) must not carry a second copy of the path.
 */
export const MAPLIBRE_WORKER_URL = '/maplibre/maplibre-gl-worker.mjs';

export const TERRAIN_SOURCE_ID = 'world-terrain';
export const HILLSHADE_LAYER_ID = 'world-hillshade';
export const OVERTURE_SOURCE_ID = 'overture';

/** AWS Open Data terrain tiles, terrarium-encoded (RGB-packed metres). */
export const TERRAIN_TILE_URL =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

/** The whole world, tilted just enough to read as a globe-less relief view. */
export const WORLD_CENTER: [number, number] = [0, 20];
export const WORLD_ZOOM = 1.4;

export const OVERLAY_SOURCE_ID = 'overlay';

export type OverlayKind = 'points' | 'line' | 'area';

/** A complex paint expression is an array in the style spec; this keeps the
 *  intent visible at the definition site instead of scattering `as never`. */
const expression = (value: unknown): ExpressionSpecification =>
  value as ExpressionSpecification;

export function terrainSource(): SourceSpecification {
  return {
    type: 'raster-dem',
    tiles: [TERRAIN_TILE_URL],
    // Terrarium packs height in R*256 + G + B/256 - 32768. Without this the
    // renderer reads the PNG as plain greyscale and the relief is nonsense.
    encoding: 'terrarium',
    tileSize: 256,
    maxzoom: 15,
    attribution:
      'Terrain: <a href="https://registry.opendata.aws/terrain-tiles/">AWS Terrain Tiles</a> (USGS/NASA)',
  };
}

/** Relief shading for the slopes terrain alone leaves flat-looking. */
export function hillshadeLayer(): LayerSpecification {
  return {
    id: HILLSHADE_LAYER_ID,
    type: 'hillshade',
    source: TERRAIN_SOURCE_ID,
    paint: {
      'hillshade-exaggeration': 0.35,
      'hillshade-shadow-color': '#3b3b3b',
      'hillshade-highlight-color': '#ffffff',
    },
  };
}

/**
 * Height of an Overture building: its `height` in metres, else its floor count
 * at 3.2 m a floor, else a low default. `num_floors` is kept as the fallback
 * because Overture carries both and only some cities populate `height`.
 */
export const BUILDING_HEIGHT = expression([
  'coalesce',
  ['to-number', ['get', 'height'], -1],
  ['*', ['to-number', ['get', 'num_floors'], 2], 3.2],
  8,
]);

/** Where a building starts: `min_height` when the data has it, else ground. */
export const BUILDING_BASE = expression([
  'coalesce',
  ['to-number', ['get', 'min_height'], -1],
  0,
]);

/**
 * Extruded buildings from a vector tile source Layer.
 *
 * `sourceLayer` defaults to `building` because that is what tippecanoe names a
 * layer exported from Overture's buildings theme (see the docs' build command).
 */
export function overtureLayers(
  source: string = OVERTURE_SOURCE_ID,
  sourceLayer = 'building',
): LayerSpecification[] {
  return [
    {
      id: `${source}-buildings`,
      type: 'fill-extrusion',
      source,
      'source-layer': sourceLayer,
      minzoom: 13,
      paint: {
        'fill-extrusion-height': BUILDING_HEIGHT,
        'fill-extrusion-base': BUILDING_BASE,
        'fill-extrusion-opacity': 0.85,
        'fill-extrusion-color': expression([
          'interpolate',
          ['linear'],
          ['coalesce', ['to-number', ['get', 'height'], 0], 0],
          0,
          '#c9c2b6',
          120,
          '#a89f92',
          300,
          '#8d857a',
        ]),
      },
    },
  ];
}

/** What kind of overlay a GeoJSON document is, from its geometry. */
export function overlayKindFor(data: GeoJSON): OverlayKind {
  const types = new Set<string>();
  const collect = (geometry: Geometry | null | undefined): void => {
    if (geometry) types.add(geometry.type);
  };
  if (data.type === 'FeatureCollection') {
    for (const feature of data.features) collect(feature.geometry);
  } else if (data.type === 'Feature') {
    collect(data.geometry);
  } else {
    types.add(data.type);
  }
  if (types.has('Polygon') || types.has('MultiPolygon')) return 'area';
  if (types.has('LineString') || types.has('MultiLineString')) return 'line';
  return 'points';
}

export function overlaySource(id: string, data: GeoJSON): SourceSpecification {
  return { type: 'geojson', data };
}

/**
 * One visible layer per overlay kind. Ids are derived from the source id so a
 * caller can remove exactly what it added (the component removes all three
 * before re-adding, because a second overlay may be a different geometry).
 */
export function overlayLayers(id: string, kind: OverlayKind): LayerSpecification[] {
  if (kind === 'area') {
    return [
      {
        id: `${id}-area`,
        type: 'fill',
        source: id,
        paint: { 'fill-color': '#38bdf8', 'fill-opacity': 0.35 },
      },
      {
        id: `${id}-area-line`,
        type: 'line',
        source: id,
        paint: { 'line-color': '#0ea5e9', 'line-width': 2 },
      },
    ];
  }
  if (kind === 'line') {
    return [
      {
        id: `${id}-line`,
        type: 'line',
        source: id,
        paint: { 'line-color': '#f97316', 'line-width': 3 },
      },
    ];
  }
  return [
    {
      id: `${id}-points`,
      type: 'circle',
      source: id,
      paint: {
        'circle-radius': expression(['interpolate', ['linear'], ['zoom'], 4, 4, 14, 7]),
        'circle-color': '#f43f5e',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    },
  ];
}

/** Overlay ids this module owns, so a re-load can clear the previous kind. */
export const OVERLAY_LAYER_IDS = (id = OVERLAY_SOURCE_ID): string[] => [
  `${id}-points`,
  `${id}-line`,
  `${id}-area`,
  `${id}-area-line`,
];

/** Three points near a place: something to SEE an overlay with, no network. */
export function sampleOverlay(lat: number, lon: number): FeatureCollection {
  const point = (offsetLat: number, offsetLon: number, name: string): Feature => ({
    type: 'Feature',
    properties: { name },
    geometry: { type: 'Point', coordinates: [lon + offsetLon, lat + offsetLat] },
  });
  return {
    type: 'FeatureCollection',
    features: [
      point(0.004, 0.004, 'Sample A'),
      point(-0.003, 0.006, 'Sample B'),
      point(0.001, -0.005, 'Sample C'),
    ],
  };
}

/**
 * Why a location fix did not happen, in words a person can act on.
 *
 * Code 2 is the one this box actually hits: WebKitGTK asks GeoClue, and a
 * headless unit has no provider at all, so "position unavailable" is the normal
 * answer there — not a bug in the page. The manual coordinates exist for it.
 */
export function geoFailureMessage(code: number | undefined): string {
  switch (code) {
    case 1:
      return 'This browser refused the location permission — allow it, or type coordinates below.';
    case 2:
      return 'No location provider answered (a Linux box needs GeoClue; a headless unit has none) — type coordinates below.';
    case 3:
      return 'The location fix timed out — type coordinates below, or press Centre on me again.';
    default:
      return 'Location is unavailable in this browser — type coordinates below.';
  }
}

/**
 * A pasted PMTiles address, as MapLibre takes it.
 *
 * `pmtiles://` is what `addProtocol('pmtiles')` registers; an http(s) URL is
 * accepted because that is what a person copies out of a browser. Anything
 * else (an empty box, a `javascript:` URL) is refused rather than guessed at.
 */
export function pmtilesUrl(text: string): string | null {
  const raw = (text || '').trim();
  if (!raw) return null;
  if (raw.startsWith('pmtiles://')) {
    return raw.length > 'pmtiles://'.length ? raw : null;
  }
  if (!/^https?:\/\//i.test(raw)) return null;
  return `pmtiles://${raw}`;
}

/** A place, clamped to what the projection can show and wrapped to ±180°. */
export function flyTarget(lat: number, lon: number): { lat: number; lon: number } {
  const safeLat = Math.max(-85, Math.min(85, Number.isFinite(lat) ? lat : 0));
  let safeLon = Number.isFinite(lon) ? lon : 0;
  // Wrapping an in-range longitude is arithmetic it does not need, and it
  // moves the value (a flight to −112.074 landed on −112.07400000000001), so
  // only an out-of-range one is wrapped.
  if (safeLon < -180 || safeLon > 180) {
    safeLon = ((((safeLon + 180) % 360) + 360) % 360) - 180;
  }
  return { lat: safeLat, lon: safeLon };
}

/** `33.4484° N, 112.0740° W` — hemisphere letters, not negative numbers. */
export function formatCoords(lat: number, lon: number): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(4)}° ${ns}, ${Math.abs(lon).toFixed(4)}° ${ew}`;
}

/** "33.4484" / "-112.074" as numbers, or null when either is not a coordinate. */
export function parseCoordinates(
  latText: string,
  lonText: string,
): { lat: number; lon: number } | null {
  const lat = Number.parseFloat((latText || '').trim());
  const lon = Number.parseFloat((lonText || '').trim());
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

// ---------------------------------------------------------------------------
// Aircraft (ADS-B): the RTL-SDR's 1090 MHz rows, drawn on the same map
// ---------------------------------------------------------------------------

export const AIRCRAFT_SOURCE_ID = 'adsb-aircraft';
export const AIRCRAFT_LAYER_ID = 'adsb-aircraft-dot';
export const AIRCRAFT_LABEL_LAYER_ID = 'adsb-aircraft-label';

/** What a map label says: the callsign, else the ICAO address. */
export function aircraftLabel(craft: Aircraft): string {
  const name = (craft.flight || '').trim();
  return name || craft.hex.toUpperCase();
}

/** 35000 → "35,000": a comma every three digits, whatever the browser locale. */
function thousands(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * The line under a callsign: altitude, speed and bearing, each dropped when the
 * decoder did not report it. Used by the map label, the popup and the panel.
 */
export function aircraftDetail(craft: Aircraft, from?: LatLon | null): string {
  const parts: string[] = [];
  if (craft.ground) parts.push('On ground');
  else if (craft.altitudeFt !== null && Number.isFinite(craft.altitudeFt)) {
    parts.push(`${thousands(craft.altitudeFt)} ft`);
  }
  if (craft.speedKts !== null && Number.isFinite(craft.speedKts)) {
    parts.push(`${Math.round(craft.speedKts)} kt`);
  }
  if (craft.track !== null && Number.isFinite(craft.track)) {
    const bearing = ((Math.round(craft.track) % 360) + 360) % 360;
    parts.push(`${String(bearing).padStart(3, '0')}°`);
  }
  if (from) {
    const miles = aircraftDistanceMiles(craft, from);
    if (Number.isFinite(miles)) parts.push(`${distanceText(miles)} away`);
  }
  return parts.join(' · ');
}

/**
 * A decoder row as a GeoJSON point. Only the fields a POPUP needs are carried
 * as properties; the layer itself uses altitude to colour the dot.
 */
export function aircraftCollection(list: Aircraft[], from?: LatLon | null): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: list.map((craft) => ({
      type: 'Feature',
      properties: {
        hex: craft.hex,
        label: aircraftLabel(craft),
        detail: aircraftDetail(craft, from),
        altitude: craft.altitudeFt,
        ground: craft.ground,
        speed: craft.speedKts,
        track: craft.track,
        squawk: craft.squawk,
      },
      geometry: { type: 'Point', coordinates: [craft.lon, craft.lat] },
    })),
  };
}

/**
 * Two layers for one source: a dot coloured by altitude (grey on the ground)
 * and its label. The label is a `symbol` layer, which is why the style's glyphs
 * matter — the basemap carries them.
 */
export function aircraftLayers(): LayerSpecification[] {
  return [
    {
      id: AIRCRAFT_LAYER_ID,
      type: 'circle',
      source: AIRCRAFT_SOURCE_ID,
      paint: {
        'circle-radius': expression(['interpolate', ['linear'], ['zoom'], 3, 3, 10, 6]),
        'circle-color': expression([
          'case',
          ['boolean', ['get', 'ground'], false],
          '#94a3b8',
          [
            'interpolate',
            ['linear'],
            ['coalesce', ['to-number', ['get', 'altitude'], 0], 0],
            0,
            '#38bdf8',
            10000,
            '#22d3ee',
            25000,
            '#a3e635',
            40000,
            '#f97316',
          ],
        ]),
        'circle-stroke-color': '#0f172a',
        'circle-stroke-width': 1,
      },
    },
    {
      id: AIRCRAFT_LABEL_LAYER_ID,
      type: 'symbol',
      source: AIRCRAFT_SOURCE_ID,
      layout: {
        // Callsign on the first line, then altitude · speed · bearing under it,
        // so the facts a glance asks for are readable without pressing a plane.
        'text-field': expression([
          'format',
          ['get', 'label'],
          {},
          '\n',
          {},
          ['get', 'detail'],
          { 'font-scale': 0.85 },
        ]),
        'text-size': 11,
        'text-offset': [0, 1.2],
        'text-anchor': 'top',
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': '#e2e8f0',
        'text-halo-color': '#0f172a',
        'text-halo-width': 1.2,
      },
    },
  ];
}

export const AIRCRAFT_TRAIL_SOURCE_ID = 'adsb-aircraft-trail';
export const AIRCRAFT_TRAIL_LAYER_ID = 'adsb-aircraft-trail-line';
/** How many polls of one aircraft's path a trail keeps (2 s apart → ~3 min). */
export const TRAIL_MAX_POINTS = 90;

/** Metres above the ground, from the decoder's feet; null with no fix at all. */
export function altitudeMetres(craft: Aircraft): number | null {
  if (craft.ground) return 0;
  if (craft.altitudeFt === null || !Number.isFinite(craft.altitudeFt)) return null;
  return Math.max(0, craft.altitudeFt * 0.3048);
}

/**
 * A heading between two polls, the SHORT way round.
 *
 * A plane turning through north reports 350° then 10°; the plain difference is
 * −340 and a linear lerp would spin the model the long way for two seconds. The
 * delta is folded into ±180 first, which is the whole rule.
 */
export function lerpHeading(
  from: number | null,
  to: number | null,
  t: number,
): number | null {
  if (to === null || !Number.isFinite(to)) return null;
  if (from === null || !Number.isFinite(from)) return to;
  const delta = ((to - from + 540) % 360) - 180;
  return (from + delta * t + 360) % 360;
}

/**
 * One aircraft between two polls.
 *
 * The decoder reports twice a second and a plane is not teleporting, so a model
 * that jumps every poll reads as a stutter. `t` is 0 at the previous position
 * and 1 at the new one; a field the decoder did not report keeps the new value
 * rather than a made-up interpolation.
 */
export function interpolateAircraft(
  from: Aircraft | undefined,
  to: Aircraft,
  t: number,
): Aircraft {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 1));
  if (!from || clamped >= 1) return to;
  if (clamped <= 0) return { ...to, lat: from.lat, lon: from.lon };
  const lerp = (start: number, end: number): number => start + (end - start) * clamped;
  return {
    ...to,
    lat: lerp(from.lat, to.lat),
    lon: lerp(from.lon, to.lon),
    altitudeFt:
      from.altitudeFt !== null && to.altitudeFt !== null
        ? lerp(from.altitudeFt, to.altitudeFt)
        : to.altitudeFt,
    track: lerpHeading(from.track, to.track, clamped),
  };
}

/**
 * How often the aircraft motion repaints the map, in ms.
 *
 * A repaint is the WHOLE scene — terrain, hillshade, extrusions — so it costs
 * 40-90x a marker move, and the decoder reports at 2 s so 14 Hz of motion is
 * already smoother than the data. Measured on the bench (2026-12-01, software
 * WebGL): a 60 Hz chain held the page at **1 fps**, and 14 Hz is the same
 * motion at a fifth of the scene cost.
 */
export const AIRCRAFT_REPAINT_MS = 70;

/**
 * The longest a single repaint may take and still be worth animating, in ms.
 *
 * A repaint is the whole scene, and this app runs on boxes with no desktop GPU:
 * measured on the bench (2026-12-01, software WebGL) one repaint of terrain and
 * extrusions took ~1 s, so a 14 Hz chain still held the page at **1 fps**. A
 * scene that costs more than this budget gets ONE repaint per poll (the models
 * still land where the decoder says) and no motion in between, which is the
 * difference between a chunky sky and a page nobody can use.
 */
export const AIRCRAFT_REPAINT_BUDGET_MS = 45;

/** Every row of `next`, placed between `previous` and itself at `t`. */
export function stepAircraft(
  previous: Aircraft[],
  next: Aircraft[],
  t: number,
): Aircraft[] {
  const before = new Map(previous.map((craft) => [craft.hex, craft]));
  return next.map((craft) => interpolateAircraft(before.get(craft.hex), craft, t));
}

/** One point of an aircraft's path: where it was and how high it was then. */
export interface AircraftTrailPoint {
  lon: number;
  lat: number;
  /** Altitude in feet above sea level; 0 when it was on the ground. */
  altFt: number;
}

/** One aircraft's path, keyed by ICAO address, in draw order. */
export type AircraftTrails = Record<string, AircraftTrailPoint[]>;

/**
 * Extend every heard aircraft's trail with where it is now.
 *
 * Pure and BOUNDED on purpose: the poll runs every two seconds for as long as
 * the map is open, so an unbounded history is a leak that grows with uptime.
 * A trail belongs to an aircraft still being heard — a row the decoder stopped
 * reporting is dropped, because keeping it would draw a path under a dot that
 * is no longer on the map.
 */
export function pushTrails(
  trails: AircraftTrails,
  list: Aircraft[],
  maxPoints = TRAIL_MAX_POINTS,
): AircraftTrails {
  const next: AircraftTrails = {};
  for (const craft of list) {
    const previous = trails[craft.hex] ?? [];
    const last = previous[previous.length - 1];
    // A parked aircraft reports the same position every poll; a duplicate
    // point is a zero-length segment, not a movement.
    const moved =
      !last ||
      Math.abs(last.lon - craft.lon) > 1e-6 ||
      Math.abs(last.lat - craft.lat) > 1e-6;
    const points: AircraftTrailPoint[] = moved
      ? [
          ...previous,
          {
            lon: craft.lon,
            lat: craft.lat,
            altFt: craft.ground ? 0 : Math.max(0, craft.altitudeFt ?? 0),
          },
        ]
      : previous.slice();
    next[craft.hex] =
      points.length > maxPoints ? points.slice(points.length - maxPoints) : points;
  }
  return next;
}

/**
 * The trails that are a LINE yet. One point is a dot, and the dot is drawn by
 * the aircraft layer already — a one-point LineString draws nothing.
 */
export function trailCollection(trails: AircraftTrails): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: Object.entries(trails)
      .filter(([, points]) => points.length >= 2)
      .map(([hex, points]) => ({
        type: 'Feature' as const,
        properties: { hex },
        geometry: {
          type: 'LineString' as const,
          coordinates: points.map((point) => [point.lon, point.lat]),
        },
      })),
  };
}

/** The trail layer, added UNDER the dots so a path never hides an aircraft. */
export function trailLayers(): LayerSpecification[] {
  return [
    {
      id: AIRCRAFT_TRAIL_LAYER_ID,
      type: 'line',
      source: AIRCRAFT_TRAIL_SOURCE_ID,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#38bdf8',
        'line-width': expression(['interpolate', ['linear'], ['zoom'], 3, 1, 10, 2.5]),
        'line-opacity': 0.55,
      },
    },
  ];
}

/**
 * What the panel narrows the sky by. Every field is optional, because "no
 * choice" is show everything — an empty filter can never hide an aircraft.
 */
export interface AircraftFilter {
  /** Callsign or ICAO address, case-insensitive substring. */
  query?: string;
  /** Only aircraft at or above this altitude; ground rows drop out. */
  minAltitudeFt?: number | null;
  hideGround?: boolean;
}

/**
 * The altitude choices the panel offers, as the number they filter by.
 * `flying` is not an altitude — it is "not on the ground" — so the mapping
 * lives here instead of parsing a number out of an option's label.
 */
export function aircraftMinAltitude(choice: string): number | null {
  switch ((choice || '').trim()) {
    case '5000':
      return 5000;
    case '10000':
      return 10000;
    case '25000':
      return 25000;
    default:
      return null;
  }
}

/**
 * The rows a filter keeps. A query matches the callsign OR the ICAO address,
 * because a person may know one and not the other, and the two are what a
 * controller says. An aircraft with no altitude fix is NOT "above 10,000 ft" —
 * the decoder reports `ground` separately, so both are a no.
 */
export function filterAircraft(
  list: Aircraft[],
  filter: AircraftFilter = {},
): Aircraft[] {
  const query = (filter.query ?? '').trim().toLowerCase();
  const min = filter.minAltitudeFt ?? null;
  return list.filter((craft) => {
    if (filter.hideGround && craft.ground) return false;
    if (min !== null) {
      if (craft.altitudeFt === null || craft.altitudeFt < min) return false;
    }
    if (!query) return true;
    const name = (craft.flight ?? '').toLowerCase();
    return name.includes(query) || craft.hex.toLowerCase().includes(query);
  });
}

/**
 * The sentence under the controls: silence when nothing is hidden, because a
 * "showing all 7" line is noise over a summary that already says 7.
 */
export function aircraftFilterNote(shown: number, total: number): string {
  if (shown === total) return '';
  return `${shown} of ${total} aircraft match the filter — ${total - shown} hidden.`;
}

/** A follow target by ICAO address, or null when it has left the sky. */
export function followedAircraft(list: Aircraft[], hex: string | null): Aircraft | null {
  if (!hex) return null;
  return list.find((craft) => craft.hex === hex) ?? null;
}

/**
 * The follow picker's label: the name, then the one fact that tells two
 * aircraft apart when a callsign is shared or missing.
 */
export function aircraftOptionLabel(craft: Aircraft): string {
  const name = aircraftLabel(craft);
  if (craft.ground) return `${name} — on the ground`;
  if (craft.altitudeFt !== null) return `${name} — ${Math.round(craft.altitudeFt)} ft`;
  return name;
}

/**
 * One sentence for the panel: how many, and the two facts a glance asks for.
 * "No aircraft" is worded as the normal case, because an empty sky is not a
 * failure — the decoder said so.
 */
export function aircraftSummary(list: Aircraft[]): string {
  if (!list.length) return 'No aircraft are being heard right now.';
  const flying = list.filter((craft) => !craft.ground && craft.altitudeFt !== null);
  const highest = flying.reduce(
    (top, craft) => Math.max(top, craft.altitudeFt ?? 0),
    0,
  );
  const onGround = list.filter((craft) => craft.ground).length;
  const parts = [`${list.length} aircraft in range`];
  if (highest > 0) parts.push(`highest ${Math.round(highest)} ft`);
  if (onGround) parts.push(`${onGround} on the ground`);
  return `${parts.join(' · ')}.`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/**
 * A pressed aircraft's popup. Everything here comes from a radio message, so
 * the callsign and the squawk are ESCAPED: a transmitter is not trusted input.
 * `flight` is the optional directory answer (airline, logo, route, airframe)
 * shown above the radio facts; it is escaped the same way.
 */
export function aircraftPopupHtml(
  craft: Aircraft,
  flight: FlightInfo | null = null,
  from?: LatLon | null,
): string {
  const rows: string[] = [];
  if (craft.ground) rows.push('On the ground');
  else if (craft.altitudeFt !== null) rows.push(`${Math.round(craft.altitudeFt)} ft`);
  if (craft.speedKts !== null) rows.push(`${Math.round(craft.speedKts)} kt`);
  if (craft.track !== null) rows.push(`${Math.round(craft.track)}°`);
  if (from) {
    const miles = aircraftDistanceMiles(craft, from);
    if (Number.isFinite(miles)) rows.push(`${distanceText(miles)} from you`);
  }
  if (craft.squawk) rows.push(`squawk ${escapeHtml(craft.squawk)}`);
  const meta = rows.length ? `<div>${rows.join(' · ')}</div>` : '';
  const logo = flight?.airline?.logoUrl
    ? `<img src="${escapeHtml(flight.airline.logoUrl)}" alt="" width="36" height="36" ` +
      `style="width:36px;height:36px;object-fit:contain;flex:none">`
    : '';
  const airline = flight?.airline?.name
    ? `<div><strong>${escapeHtml(flight.airline.name)}</strong></div>`
    : '';
  const codes = escapeHtml(flightRouteCodes(flight));
  const names = escapeHtml(flightRouteNames(flight));
  const route = codes || names ? `<div>${codes}</div><div>${names}</div>` : '';
  const airframe = escapeHtml(aircraftDetailsText(flight?.aircraft ?? null));
  const airframeLine = airframe ? `<div>${airframe}</div>` : '';
  const header = logo
    ? `<div style="display:flex;gap:8px;align-items:flex-start">${logo}<div>` +
      `<strong>${escapeHtml(aircraftLabel(craft))}</strong>${airline}</div></div>`
    : `<strong>${escapeHtml(aircraftLabel(craft))}</strong>${airline}`;
  return (
    header +
    `<div><code>${escapeHtml(craft.hex)}</code></div>` +
    route +
    airframeLine +
    meta
  );
}


// ---------------------------------------------------------------------------
// Satellite imagery: a photograph of the ground UNDER the buildings
// ---------------------------------------------------------------------------

export const SATELLITE_SOURCE_ID = 'world-satellite';
export const SATELLITE_LAYER_ID = 'world-satellite-imagery';

/**
 * Esri's World Imagery tiles, keyless.
 *
 * The path order is `{z}/{y}/{x}` — ROW before COLUMN, which is the reverse of
 * the terrain source above. Swapping them still answers 200 (verified on this
 * box 2026-12-03: `image/jpeg`, 16,698 B), so a wrong order draws a picture
 * of somewhere else rather than an error, which is exactly what a map must
 * never do. If the imagery ever looks like another part of the world, check
 * this string before anything else.
 */
export const SATELLITE_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

export const SATELLITE_ATTRIBUTION =
  'Imagery: <a href="https://www.esri.com/">Esri</a>, Maxar, Earthstar Geographics';

export function satelliteSource(): SourceSpecification {
  return {
    type: 'raster',
    tiles: [SATELLITE_TILE_URL],
    tileSize: 256,
    maxzoom: 19,
    attribution: SATELLITE_ATTRIBUTION,
  };
}

export function satelliteLayer(): LayerSpecification {
  return {
    id: SATELLITE_LAYER_ID,
    type: 'raster',
    source: SATELLITE_SOURCE_ID,
    // A hair under full: the photograph is 2D and slightly flat beside an
    // extruded building, and letting a little of the basemap's colour through
    // makes the two read as one map rather than a picture with boxes on it.
    paint: { 'raster-opacity': 0.95 },
  };
}

/** The two fields of a style layer this module's ordering rule reads. */
export interface StyleLayerRef {
  id: string;
  type: string;
}

export const REFERENCE_SOURCE_ID = 'world-satellite-reference';
export const REFERENCE_LAYER_ID = 'world-satellite-reference-layer';

/**
 * Esri's boundaries-and-places raster: the transparent half of a hybrid view.
 *
 * A photograph of the ground carries no street names, so on its own it reads as
 * somewhere rather than a place you can navigate. These tiles are a
 * TRANSPARENT PNG drawn over the imagery — boundaries and labels, no ground —
 * so the pair is the familiar satellite-with-labels view.
 *
 * `Reference/` is part of the path, and leaving it out is a 404 on every tile
 * while the imagery beside it works: Esri keeps the overlays in that folder and
 * the imagery at the root, so the two services are not siblings. Measured from
 * this box 2026-12-03: without the folder every level answered 404
 * `text/html` (669 B), and with it a z2 tile answered 200 `image/png` 7,397 B
 * (a z5/z10 tile there is an empty 872-byte png, which is normal for ocean).
 */
export const REFERENCE_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}';

export const REFERENCE_ATTRIBUTION =
  'Labels: <a href="https://www.esri.com/">Esri</a> — World Boundaries and Places';

export function referenceSource(): SourceSpecification {
  return {
    type: 'raster',
    tiles: [REFERENCE_TILE_URL],
    tileSize: 256,
    maxzoom: 19,
    attribution: REFERENCE_ATTRIBUTION,
  };
}

export function referenceLayer(): LayerSpecification {
  return {
    id: REFERENCE_LAYER_ID,
    type: 'raster',
    source: REFERENCE_SOURCE_ID,
    paint: { 'raster-opacity': 0.9 },
  };
}

/**
 * Where the imagery goes: above the basemap's GROUND fills, under everything
 * that is drawn on top of the ground.
 *
 * A raster is opaque, so both directions are wrong in their own way. At the
 * TOP it hides every street name and covers the extrusions, and the map reads
 * as a photograph with nothing to navigate by. Under the basemap's land, water
 * and land-use fills it is INVISIBLE, because those fills are opaque too — and
 * that is the mistake the first version of this function made: in the live
 * `liberty` style the first `line` layer is `park_outline` at index 3, while
 * `landuse`/`landcover`/`water` come after it, so "before the first line" put
 * a photograph underneath flat colour (measured against the real style,
 * 111 layers, 2026-12-03).
 *
 * So the index is the layer after the LAST ground fill that precedes the first
 * label: everything the basemap uses to paint land, water and land use is a
 * `fill`, roads and runways are `line`s drawn after those, buildings are
 * `fill-extrusion`s, and labels are `symbol`s. That leaves the imagery over the
 * ground and under the roads, the buildings and the place names.
 *
 * It is an insert index and not a `setStyle`: a style swap drops every source
 * and layer this page adds by hand (terrain, hillshade, aircraft, AZ 511
 * cameras, the corridor, an Overture file), so `setStyle` would replace the
 * map rather than dress it.
 */
export function satelliteInsertBefore(
  layers: StyleLayerRef[] | undefined,
): string | undefined {
  const list = layers ?? [];
  const firstLabel = list.findIndex((layer) => layer.type === 'symbol');
  const ground = firstLabel === -1 ? list.length : firstLabel;
  let lastGround = -1;
  for (let i = 0; i < ground; i += 1) {
    if (list[i].type === 'fill' || list[i].type === 'background') lastGround = i;
  }
  if (lastGround >= 0 && lastGround + 1 < list.length) return list[lastGround + 1].id;
  // A style with no ground fills at all: fall back to the first thing that
  // must stay visible, which is still above nothing it should cover.
  const above = list.find(
    (layer) =>
      layer.type === 'line' || layer.type === 'symbol' || layer.type === 'fill-extrusion',
  );
  return above?.id;
}

/**
 * Where the globe sea goes: under the photograph when it is on, else at the
 * ground/label boundary.
 *
 * Both answers are above the basemap's own `water` fill — the photograph is
 * inserted after the last ground fill, and so is the fallback — which is what
 * lets the calm tile replace the flat blue. It must go BELOW the raster: a
 * photograph is opaque, and an ocean painted over it is a texture on a picture.
 * `addLayer(sea, raster)` is what puts it there.
 */
export function worldWaterInsertBefore(
  layers: StyleLayerRef[] | undefined,
  satelliteLayerId: string = SATELLITE_LAYER_ID,
): string | undefined {
  if ((layers ?? []).some((layer) => layer.id === satelliteLayerId)) return satelliteLayerId;
  return satelliteInsertBefore(layers);
}

/**
 * The night pass: one translucent veil over the whole map, labels included.
 *
 * Dimming only the land would leave dark labels on dark ground; dimming the
 * land and recolouring the labels means remembering and restoring every symbol
 * layer's paint, which a view preference cannot depend on. One veil is the
 * reversible answer — the sea has already taken its own night palette, and the
 * photograph, the buildings and the labels all go down with the land. It is a
 * `background` layer on top of the style, so turning the switch off removes one
 * layer and restores exactly what was there.
 */
export const NIGHT_VEIL_LAYER_ID = 'world-night-veil';
/** The sea-night switch's own veil strength. */
export const NIGHT_SEA_VEIL_ALPHA = 0.34;
export const NIGHT_VEIL_COLOR = `rgba(6, 12, 20, ${NIGHT_SEA_VEIL_ALPHA})`;

/** The strongest the hour-driven veil gets: a dimming, never a blackout. */
export const NIGHT_VEIL_ALPHA = 0.5;

/** The veil's colour at a chosen strength, for the hour-driven dimming. */
export function nightVeilColor(alpha: number = NIGHT_VEIL_ALPHA): string {
  const safe = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : NIGHT_VEIL_ALPHA));
  return `rgba(6, 12, 20, ${safe.toFixed(2)})`;
}

export function nightVeilLayer(color: string = NIGHT_VEIL_COLOR): LayerSpecification {
  return {
    id: NIGHT_VEIL_LAYER_ID,
    type: 'background',
    paint: { 'background-color': color },
  };
}

// ---------------------------------------------------------------------------
// The view switches, remembered per profile
// ---------------------------------------------------------------------------

/**
 * A view preference is the READER's, and per profile: two people sharing one
 * box can legitimately want different maps, and the profile picker is the only
 * thing this app calls "whose settings are these". Kept in the browser, like
 * the AZ 511 roads toggle beside it, because it is a way of LOOKING at the page
 * rather than data the box has to hold.
 */
export interface ViewPrefs {
  satellite: boolean;
  labels: boolean;
  /** The sea's own hour: independent of the imagery switches. */
  nightSea: boolean;
}

/** What a first visit opens with: the photograph on, no labels, daylight sea. */
export const VIEW_DEFAULTS: ViewPrefs = Object.freeze({
  satellite: true,
  labels: false,
  nightSea: false,
});

/** One key per profile, so one person's map cannot be another's. */
export function viewPrefsKey(profileId: number): string {
  return `thedorey.world.view.${profileId}`;
}

/**
 * A stored document, or the defaults — and labels never stand without the
 * imagery they annotate, the same rule the switch applies. Enforced on the way
 * IN so a hand-edited, half-written or older value cannot open the page in a
 * state its own UI could not produce.
 */
export function parseViewPrefs(raw: string | null | undefined): ViewPrefs {
  if (!raw) return { ...VIEW_DEFAULTS };
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return { ...VIEW_DEFAULTS };
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return { ...VIEW_DEFAULTS };
  }
  const record = stored as Record<string, unknown>;
  // A field of the wrong type is that field's DEFAULT, never a crash and never
  // a truthy guess: `"satellite": "off"` reads as the page's own opening
  // state, which is the only answer a store cannot get wrong.
  const satellite =
    typeof record['satellite'] === 'boolean' ? record['satellite'] : VIEW_DEFAULTS.satellite;
  const labels = typeof record['labels'] === 'boolean' ? record['labels'] : VIEW_DEFAULTS.labels;
  const nightSea =
    typeof record['nightSea'] === 'boolean' ? record['nightSea'] : VIEW_DEFAULTS.nightSea;
  return { satellite, labels: satellite && labels, nightSea };
}

/** The imagery switch, and the labels it carries: turning it off drops both. */
export function withSatellite(prefs: ViewPrefs, on: boolean): ViewPrefs {
  return { satellite: on, labels: on ? prefs.labels : false, nightSea: prefs.nightSea };
}

/** The labels switch: labels over nothing imply the imagery they annotate. */
export function withLabels(prefs: ViewPrefs, on: boolean): ViewPrefs {
  return { satellite: prefs.satellite || on, labels: on, nightSea: prefs.nightSea };
}

/** The sea's switch: independent of the imagery, so it changes only itself. */
export function withNightSea(prefs: ViewPrefs, on: boolean): ViewPrefs {
  return { satellite: prefs.satellite, labels: prefs.labels, nightSea: on };
}

export function serializeViewPrefs(prefs: ViewPrefs): string {
  return JSON.stringify({
    satellite: prefs.satellite,
    labels: prefs.labels,
    nightSea: prefs.nightSea,
  });
}

// ---------------------------------------------------------------------------
// Compass ring and elevation ladder (the view's own HUD)
// ---------------------------------------------------------------------------

export interface LatLon {
  lat: number;
  lon: number;
}

/** MapLibre's default vertical field of view, in degrees. */
export const HUD_FOV_DEG = 36.87;
/** How far the compass ring sits inside the view's edge, in pixels. */
export const HUD_INSET_PX = 14;

/** One step along a rhumb-ish great-circle path, for projecting a direction. */
export function bearingPoint(
  lat: number,
  lon: number,
  bearingDeg: number,
  distanceM: number,
): LatLon {
  const toRad = Math.PI / 180;
  const angle = bearingDeg * toRad;
  const delta = distanceM / 6371000;
  const lat1 = lat * toRad;
  const lon1 = lon * toRad;
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(delta) + Math.cos(lat1) * Math.sin(delta) * Math.cos(angle),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(angle) * Math.sin(delta) * Math.cos(lat1),
      Math.cos(delta) - Math.sin(lat1) * Math.sin(lat2),
    );
  return {
    lat: lat2 / toRad,
    lon: (((lon2 / toRad + 540) % 360) - 180),
  };
}

export interface CompassMark {
  bearing: number;
  label: string;
  major: boolean;
  /** Tick from the rim inward: (x1, y1) at the rim, (x2, y2) its inner end. */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Where the text sits, just inside the tick. */
  tx: number;
  ty: number;
}

const COMPASS_NAMES: Record<number, string> = {
  0: 'N',
  45: 'NE',
  90: 'E',
  135: 'SE',
  180: 'S',
  225: 'SW',
  270: 'W',
  315: 'NW',
};

/**
 * Bearing markers around the edge of the current view.
 *
 * `project` is the map's own `(lat, lon) => screen point`, so the ring follows
 * rotation AND tilt: each bearing is a real place a short way from the centre,
 * its screen direction is measured from the view's middle, and that ray meets
 * the inset frame. A north-up flat map puts N at the top, E at the right; a
 * tilted or rotated map moves the ring with the ground it names.
 */
export function compassMarks(
  project: (lat: number, lon: number) => { x: number; y: number },
  centre: LatLon,
  radiusM: number,
  width: number,
  height: number,
  inset: number = HUD_INSET_PX,
): CompassMark[] {
  const cx = width / 2;
  const cy = height / 2;
  const hx = Math.max(1, width / 2 - inset);
  const hy = Math.max(1, height / 2 - inset);
  const marks: CompassMark[] = [];
  for (let bearing = 0; bearing < 360; bearing += 15) {
    const point = bearingPoint(centre.lat, centre.lon, bearing, radiusM);
    const screen = project(point.lat, point.lon);
    let angle = Math.atan2(screen.y - cy, screen.x - cx);
    if (!Number.isFinite(angle) || (screen.x === cx && screen.y === cy)) {
      // A projection that cannot tell the direction falls back to the plain
      // north-up answer, which is still the right label in the right place.
      angle = ((bearing - 90) * Math.PI) / 180;
    }
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const tx = Math.abs(dx) < 1e-9 ? Infinity : hx / Math.abs(dx);
    const ty = Math.abs(dy) < 1e-9 ? Infinity : hy / Math.abs(dy);
    const reach = Math.min(tx, ty);
    const x1 = cx + dx * reach;
    const y1 = cy + dy * reach;
    const major = bearing % 45 === 0;
    const tick = major ? 14 : bearing % 30 === 0 ? 9 : 5;
    const label =
      COMPASS_NAMES[bearing] ?? (bearing % 30 === 0 ? `${String(bearing).padStart(3, '0')}°` : '');
    const gap = tick + 12;
    marks.push({
      bearing,
      label,
      major,
      x1,
      y1,
      x2: x1 - dx * tick,
      y2: y1 - dy * tick,
      tx: x1 - dx * gap,
      ty: y1 - dy * gap,
    });
  }
  return marks;
}

export interface ElevationTick {
  /** Degrees above the horizon: 0 is level, -90 is straight down. */
  deg: number;
  /** 0 at the top of the ladder, 1 at the bottom. */
  frac: number;
  label: string;
}

export interface ElevationScale {
  topDeg: number;
  bottomDeg: number;
  centreDeg: number;
  centreFrac: number;
  ticks: ElevationTick[];
}

function clampNumber(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * The vertical angle of the view, read off MapLibre's pitch.
 *
 * Pitch is the camera's tilt from straight down (0 = straight down, 85 = almost
 * level), so the middle of the screen looks at `pitch - 90` degrees above the
 * horizon and the top and bottom edges span one vertical field of view around
 * it. The ladder is clipped at -90 (straight down) and at 0 (the horizon).
 */
export function elevationScale(
  pitchDeg: number,
  fovDeg: number = HUD_FOV_DEG,
): ElevationScale {
  const pitch = clampNumber(Number.isFinite(pitchDeg) ? pitchDeg : 0, 0, 90);
  const topDeg = clampNumber(pitch + fovDeg / 2 - 90, -90, 0);
  const bottomDeg = clampNumber(pitch - fovDeg / 2 - 90, -90, 0);
  const span = topDeg - bottomDeg;
  const fracOf = (deg: number): number =>
    span <= 1e-6 ? 0.5 : clampNumber((topDeg - deg) / span, 0, 1);
  const label = (deg: number): string => `${deg === 0 ? '0' : String(deg).replace('-', '−')}°`;
  const ticks: ElevationTick[] = [];
  for (let deg = Math.ceil(bottomDeg / 15) * 15; deg <= topDeg + 1e-6; deg += 15) {
    ticks.push({ deg, frac: fracOf(deg), label: label(deg) });
  }
  const topLabel = Math.round(topDeg);
  if (!ticks.some((tick) => Math.abs(tick.deg - topLabel) < 1)) {
    ticks.push({ deg: topLabel, frac: 0, label: label(topLabel) });
  }
  const bottomLabel = Math.round(bottomDeg);
  if (!ticks.some((tick) => Math.abs(tick.deg - bottomLabel) < 1)) {
    ticks.push({ deg: bottomLabel, frac: 1, label: label(bottomLabel) });
  }
  ticks.sort((a, b) => b.deg - a.deg);
  const centreDeg = clampNumber(pitch - 90, -90, 0);
  return { topDeg, bottomDeg, centreDeg, centreFrac: fracOf(centreDeg), ticks };
}

// ---------------------------------------------------------------------------
// Clouds and rain radar (keyless rasters)
// ---------------------------------------------------------------------------

export const CLOUD_SOURCE_ID = 'world-clouds';
export const CLOUD_LAYER_ID = 'world-clouds-layer';
/**
 * NOAA GOES-East clean infrared (Band 13) through NASA GIBS, keyless.
 *
 * The tile order is `{z}/{y}/{x}` (row before column), matrix set Level 6, and
 * no timestamp in the path means the newest pass. Verified 2026-12-23: 200,
 * `image/png`, RGBA, `access-control-allow-origin: *`.
 */
export const CLOUD_TILE_URL =
  'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png';
export const CLOUD_ATTRIBUTION = 'Clouds: NASA GIBS / NOAA GOES-East (Band 13 infrared)';

export function cloudSource(): SourceSpecification {
  return {
    type: 'raster',
    tiles: [CLOUD_TILE_URL],
    tileSize: 256,
    maxzoom: 6,
    attribution: CLOUD_ATTRIBUTION,
  };
}

export function cloudLayer(): LayerSpecification {
  return {
    id: CLOUD_LAYER_ID,
    type: 'raster',
    source: CLOUD_SOURCE_ID,
    paint: { 'raster-opacity': 0.62 },
  };
}

export const RAIN_SOURCE_ID = 'world-rain';
export const RAIN_LAYER_ID = 'world-rain-layer';
export const RAINVIEWER_MAPS_URL = 'https://api.rainviewer.com/public/weather-maps.json';
export const RAIN_ATTRIBUTION = 'Rain radar: RainViewer';

export interface RainFrame {
  tileUrl: string;
  timeMs: number;
}

/** The newest radar frame in RainViewer's public index, or null. */
export function latestRainFrame(payload: unknown): RainFrame | null {
  const root = payload as { host?: unknown; radar?: { past?: unknown } } | null;
  const host = typeof root?.host === 'string' ? root.host.replace(/\/+$/, '') : '';
  const past = root?.radar?.past;
  if (!host || !Array.isArray(past) || !past.length) return null;
  const last = past[past.length - 1] as { time?: unknown; path?: unknown } | null;
  if (typeof last?.path !== 'string' || !last.path.startsWith('/')) return null;
  const timeMs =
    typeof last.time === 'number' && Number.isFinite(last.time) ? last.time * 1000 : 0;
  return { tileUrl: `${host}${last.path}/256/{z}/{x}/{y}/2/1_1.png`, timeMs };
}

export function rainSource(tileUrl: string): SourceSpecification {
  return {
    type: 'raster',
    tiles: [tileUrl],
    tileSize: 256,
    maxzoom: 10,
    attribution: RAIN_ATTRIBUTION,
  };
}

export function rainLayer(): LayerSpecification {
  return {
    id: RAIN_LAYER_ID,
    type: 'raster',
    source: RAIN_SOURCE_ID,
    paint: { 'raster-opacity': 0.68 },
  };
}

// ---------------------------------------------------------------------------
// Wind (Open-Meteo, keyless)
// ---------------------------------------------------------------------------

export const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';

export interface WindSample extends LatLon {
  speedKts: number;
  /** Direction the wind comes FROM, degrees clockwise from north. */
  directionDeg: number;
}

export interface ViewBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * A few wind sample points spread across the view, centred on the map.
 *
 * The span is bounded (8° of latitude, 10° of longitude): a zoomed-out world
 * view must not turn one request into a worldwide grid, and a telephone on the
 * LAN should not spend a dozen reads on a place it cannot see. Markers are
 * inset from the edges so none sits under the panel or half off screen.
 */
export function windGrid(
  bounds: ViewBounds,
  centre: LatLon,
  options: { cols?: number; rows?: number; maxLatSpan?: number; maxLonSpan?: number } = {},
): LatLon[] {
  const cols = Math.max(1, Math.round(options.cols ?? 4));
  const rows = Math.max(1, Math.round(options.rows ?? 3));
  const maxLat = options.maxLatSpan ?? 8;
  const maxLon = options.maxLonSpan ?? 10;
  const rawLat = Math.abs(bounds.north - bounds.south) / 2;
  const rawLon = Math.abs(bounds.east - bounds.west) / 2;
  const halfLat = clampNumber(Number.isFinite(rawLat) && rawLat > 0 ? rawLat : maxLat / 2, 0.02, maxLat);
  const halfLon = clampNumber(Number.isFinite(rawLon) && rawLon > 0 ? rawLon : maxLon / 2, 0.02, maxLon);
  const points: LatLon[] = [];
  for (let row = 0; row < rows; row += 1) {
    const rowFrac = rows === 1 ? 0.5 : 0.16 + (0.68 * row) / (rows - 1);
    const lat = clampNumber(centre.lat - halfLat + 2 * halfLat * rowFrac, -85, 85);
    for (let col = 0; col < cols; col += 1) {
      const colFrac = cols === 1 ? 0.5 : 0.16 + (0.68 * col) / (cols - 1);
      const lon = (((centre.lon - halfLon + 2 * halfLon * colFrac + 540) % 360) - 180);
      points.push({ lat, lon });
    }
  }
  return points;
}

/** One Open-Meteo request for every point; wind speed in knots. */
export function windUrl(points: LatLon[]): string {
  const lats = points.map((point) => point.lat.toFixed(3)).join(',');
  const lons = points.map((point) => point.lon.toFixed(3)).join(',');
  return (
    `${OPEN_METEO_URL}?latitude=${lats}&longitude=${lons}` +
    '&current=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&timezone=UTC'
  );
}

/** Open-Meteo answers one object per requested point, in request order. */
export function parseWind(json: unknown, points: LatLon[]): WindSample[] {
  if (!Array.isArray(json)) return [];
  const out: WindSample[] = [];
  json.forEach((entry, index) => {
    const point = points[index];
    const current = (entry as { current?: Record<string, unknown> } | null)?.current;
    const speed = current?.['wind_speed_10m'];
    const direction = current?.['wind_direction_10m'];
    if (
      !point ||
      typeof speed !== 'number' ||
      !Number.isFinite(speed) ||
      typeof direction !== 'number' ||
      !Number.isFinite(direction)
    ) {
      return;
    }
    out.push({
      lat: point.lat,
      lon: point.lon,
      speedKts: speed,
      directionDeg: ((direction % 360) + 360) % 360,
    });
  });
  return out;
}

/** Where an arrow should point on screen for a wind that blows FROM `directionDeg`. */
export function windArrowRotation(directionDeg: number): number {
  return (((directionDeg + 90) % 360) + 360) % 360;
}

// ---------------------------------------------------------------------------
// Freeway markers (OpenStreetMap vector tiles, keyless)
// ---------------------------------------------------------------------------

export const ROADS_SOURCE_ID = 'world-freeways';
export const ROADS_SOURCE_URL = 'https://tiles.openfreemap.org/planet';
export const FREEWAY_LINE_LAYER_ID = 'world-freeway-line';
export const FREEWAY_LABEL_LAYER_ID = 'world-freeway-label';

export function freewaySource(): SourceSpecification {
  return { type: 'vector', url: ROADS_SOURCE_URL };
}

/**
 * Motorways and their route numbers as map layers.
 *
 * The basemap already draws motorways and interstate shields, but the shields
 * start at zoom 7. These layers add a bright line from zoom 4 and a route label
 * (I 10, 101, ...) from zoom 4 up to 7, where the basemap's own shields take
 * over; `sourceId` is the first symbol layer's insert target in the component.
 */
export function freewayLayers(sourceId: string = ROADS_SOURCE_ID): LayerSpecification[] {
  const lineFilter = [
    'all',
    ['==', ['get', 'class'], 'motorway'],
    ['!=', ['get', 'ramp'], 1],
  ] as unknown as FilterSpecification;
  const labelFilter = [
    'all',
    ['==', ['get', 'class'], 'motorway'],
    ['has', 'ref'],
    ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
  ] as unknown as FilterSpecification;
  return [
    {
      id: FREEWAY_LINE_LAYER_ID,
      type: 'line',
      source: sourceId,
      'source-layer': 'transportation',
      minzoom: 4,
      filter: lineFilter,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#fbbf24',
        'line-opacity': 0.85,
        'line-width': expression(['interpolate', ['linear'], ['zoom'], 4, 1.0, 7, 2.2, 12, 3.6]),
      },
    },
    {
      id: FREEWAY_LABEL_LAYER_ID,
      type: 'symbol',
      source: sourceId,
      'source-layer': 'transportation_name',
      minzoom: 4,
      maxzoom: 7,
      filter: labelFilter,
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 320,
        'text-field': expression([
          'case',
          ['==', ['get', 'network'], 'us-interstate'],
          ['concat', 'I ', ['get', 'ref']],
          ['get', 'ref'],
        ]),
        'text-font': ['Noto Sans Regular'],
        'text-size': 11,
        'text-pitch-alignment': 'viewport',
        'text-rotation-alignment': 'viewport',
        'text-allow-overlap': false,
        'text-optional': true,
      },
      paint: {
        'text-color': '#fde68a',
        'text-halo-color': '#0f172a',
        'text-halo-width': 1.4,
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// Farthest-heard tally (from the reader's own location)
// ---------------------------------------------------------------------------

export interface FarthestHeard {
  miles: number;
  hex: string;
  label: string;
  atMs: number;
}

/** One key per profile, like the view switches. */
export function farthestKey(profileId: number): string {
  return `thedorey.world.farthest.${profileId}`;
}

/** "12 mi" (rounded), with one decimal the number is small enough to need. */
export function distanceText(miles: number): string {
  if (!Number.isFinite(miles) || miles < 0) return '';
  return miles < 10 ? `${miles.toFixed(1)} mi` : `${Math.round(miles)} mi`;
}

export function aircraftDistanceMiles(craft: Aircraft, from: LatLon): number {
  return distanceMiles(from.lat, from.lon, craft.lat, craft.lon);
}

export function parseFarthest(raw: string | null | undefined): FarthestHeard | null {
  if (!raw) return null;
  try {
    const stored: unknown = JSON.parse(raw);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
    const record = stored as Record<string, unknown>;
    const miles = record['miles'];
    const hex = record['hex'];
    if (typeof miles !== 'number' || !Number.isFinite(miles) || miles <= 0) return null;
    if (typeof hex !== 'string' || !hex) return null;
    const label = record['label'];
    const atMs = record['atMs'];
    return {
      miles,
      hex,
      label: typeof label === 'string' && label ? label : hex.toUpperCase(),
      atMs: typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : 0,
    };
  } catch {
    return null;
  }
}

export function serializeFarthest(record: FarthestHeard): string {
  return JSON.stringify({
    miles: record.miles,
    hex: record.hex,
    label: record.label,
    atMs: record.atMs,
  });
}

/**
 * The new record when a heard aircraft is farther than the stored one.
 *
 * Returns `current` unchanged when nothing beats it, so the caller can compare
 * identity to know whether it has to save. A tie never replaces the holder.
 */
export function updateFarthest(
  current: FarthestHeard | null,
  list: Aircraft[],
  from: LatLon,
  nowMs: number = Date.now(),
): FarthestHeard | null {
  let bestCraft: Aircraft | null = null;
  let bestMiles = -1;
  for (const craft of list) {
    if (!craft.hex || !Number.isFinite(craft.lat) || !Number.isFinite(craft.lon)) continue;
    const miles = aircraftDistanceMiles(craft, from);
    if (!Number.isFinite(miles) || miles <= bestMiles) continue;
    bestMiles = miles;
    bestCraft = craft;
  }
  if (!bestCraft || bestMiles <= 0) return current;
  if (current && bestMiles <= current.miles) return current;
  return {
    miles: bestMiles,
    hex: bestCraft.hex,
    label: aircraftLabel(bestCraft),
    atMs: nowMs,
  };
}

// ---------------------------------------------------------------------------
// Time of day: the sun, the sky, the light and the shadows it casts
// ---------------------------------------------------------------------------

export interface SunPosition {
  /** Compass degrees clockwise from north: 0 N, 90 E, 180 S, 270 W. */
  azimuthDeg: number;
  /** Degrees above the horizon; negative when the sun is down. */
  elevationDeg: number;
}

const SUN_RAD = Math.PI / 180;

/**
 * Where the sun is for a moment and a place, from the NOAA solar equations
 * (the short form: good to a small fraction of a degree, which is finer than
 * any shadow a viewer can tell apart).
 *
 * `atMs` is a Unix time in milliseconds; `lat` and `lon` are degrees with east
 * positive. The answer is the SUN's own place, not the box's clock reading:
 * the hour angle comes from the UTC time and the longitude, so a simulation
 * at 17:00 in Phoenix puts the sun where it really is at 17:00 in Phoenix.
 */
export function sunPosition(atMs: number, lat: number, lon: number): SunPosition {
  const jd = atMs / 86_400_000 + 2_440_587.5;
  const t = (jd - 2_451_545) / 36_525; // Julian centuries from J2000.0
  const l0 = (280.46646 + t * (36_000.76983 + t * 0.0003032)) % 360;
  const m = 357.52911 + t * (35_999.05029 - t * 0.0001537); // mean anomaly, degrees
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const mRad = m * SUN_RAD;
  const centre =
    Math.sin(mRad) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * mRad) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * mRad) * 0.000289;
  const omega = 125.04 - 1934.136 * t;
  const lambda = l0 + centre - 0.00569 - 0.00478 * Math.sin(omega * SUN_RAD);
  const meanObliq = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
  const obliq = meanObliq + 0.00256 * Math.cos(omega * SUN_RAD);
  const obliqRad = obliq * SUN_RAD;
  const decl = Math.asin(Math.sin(obliqRad) * Math.sin(lambda * SUN_RAD)); // radians
  // Equation of time in minutes: how far the real sun runs from the mean one.
  const y = Math.tan(obliqRad / 2) ** 2;
  const l0Rad = l0 * SUN_RAD;
  const eqMinutes =
    (4 / SUN_RAD) *
    (y * Math.sin(2 * l0Rad) -
      2 * e * Math.sin(mRad) +
      4 * e * y * Math.sin(mRad) * Math.cos(2 * l0Rad) -
      0.5 * y * y * Math.sin(4 * l0Rad) -
      1.25 * e * e * Math.sin(2 * mRad));
  const utcMs = ((atMs % 86_400_000) + 86_400_000) % 86_400_000;
  const solarMinutes = utcMs / 60_000 + eqMinutes + 4 * lon;
  const hourAngle = (solarMinutes / 4 - 180) * SUN_RAD; // radians, west positive
  const phi = Math.max(-89.9, Math.min(89.9, lat)) * SUN_RAD;
  const sinElev =
    Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(hourAngle);
  const elevRad = Math.asin(Math.max(-1, Math.min(1, sinElev)));
  const azimuthFromSouth = Math.atan2(
    Math.sin(hourAngle),
    Math.cos(hourAngle) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi),
  );
  const azimuthDeg = (((azimuthFromSouth / SUN_RAD + 180) % 360) + 360) % 360;
  return { azimuthDeg, elevationDeg: elevRad / SUN_RAD };
}

export type SunPhase = 'day' | 'golden' | 'twilight' | 'night';

export interface SunScene {
  phase: SunPhase;
  /** One word for the hour, for the label beside the slider. */
  label: string;
  /** The sun's own place, which the compass marker draws. */
  sun: SunPosition;
  /** Direction TOWARD the light, in MapLibre's mercator axes (x east, y south, z up). */
  lightVector: [number, number, number];
  /** MapLibre's own light: the shaded sides of extruded buildings follow it. */
  light: LightSpecification;
  /** MapLibre's sky and fog, so the horizon agrees with the light. */
  sky: SkySpecification;
  /** How much brightness the aircraft keep on their shaded side (0..1). */
  ambient: number;
  /** How dark the map is veiled at this hour (0 by day, up to NIGHT_VEIL_ALPHA at night). */
  veilOpacity: number;
  /** True while the sun is up enough to cast an aircraft's shadow. */
  shadows: boolean;
}

/** A direction toward a light at a compass azimuth and an elevation, in mercator axes. */
function lightFrom(azimuthDeg: number, elevationDeg: number): [number, number, number] {
  const az = azimuthDeg * SUN_RAD;
  const el = elevationDeg * SUN_RAD;
  const horizontal = Math.cos(el);
  return [Math.sin(az) * horizontal, -Math.cos(az) * horizontal, Math.sin(el)];
}

const DAY_SKY: SkySpecification = {
  'sky-color': '#75a9d8',
  'horizon-color': '#dbeafe',
  'fog-color': '#cfdae3',
  'fog-ground-blend': 0.3,
  'horizon-fog-blend': 0.1,
  'sky-horizon-blend': 0.45,
  'atmosphere-blend': 0.25,
};

const DUSK_SKY: SkySpecification = {
  'sky-color': '#43507d',
  'horizon-color': '#f5a86a',
  'fog-color': '#c88a63',
  'fog-ground-blend': 0.35,
  'horizon-fog-blend': 0.16,
  'sky-horizon-blend': 0.5,
  'atmosphere-blend': 0.32,
};

const TWILIGHT_SKY: SkySpecification = {
  'sky-color': '#141c36',
  'horizon-color': '#b0685e',
  'fog-color': '#5d5a70',
  'fog-ground-blend': 0.4,
  'horizon-fog-blend': 0.18,
  'sky-horizon-blend': 0.55,
  'atmosphere-blend': 0.36,
};

const NIGHT_SKY: SkySpecification = {
  'sky-color': '#080e1c',
  'horizon-color': '#25304d',
  'fog-color': '#1d2a44',
  'fog-ground-blend': 0.45,
  'horizon-fog-blend': 0.2,
  'sky-horizon-blend': 0.55,
  'atmosphere-blend': 0.4,
};

/**
 * What a sun's place does to the scene: phase, light, sky, veil and shadows.
 *
 * MapLibre's light `position` is `[radial, azimuth, polar]` with the polar
 * angle measured from straight up, so the altitude is `90 - polar`. The phases
 * are the ones a person names: day, the golden hour at and under 10°, twilight
 * down to −8°, then night. At night the light is a moon-and-sky glow from high
 * and opposite the sun, and no shadow is claimed for a sun under the horizon.
 */
export function sunScene(sun: SunPosition): SunScene {
  const el = Number.isFinite(sun.elevationDeg) ? sun.elevationDeg : 45;
  const az = (((Number.isFinite(sun.azimuthDeg) ? sun.azimuthDeg : 180) % 360) + 360) % 360;
  const clean: SunPosition = { azimuthDeg: az, elevationDeg: el };
  const opposite = (az + 180) % 360;
  if (el >= 10) {
    return {
      phase: 'day',
      label: 'Day',
      sun: clean,
      lightVector: lightFrom(az, el),
      light: { anchor: 'map', position: [1.15, az, 90 - el], color: '#ffffff', intensity: 0.5 },
      sky: { ...DAY_SKY },
      ambient: 0.42,
      veilOpacity: 0,
      shadows: true,
    };
  }
  if (el >= 0) {
    const low = Math.max(el, 3);
    return {
      phase: 'golden',
      label: 'Golden hour',
      sun: clean,
      lightVector: lightFrom(az, low),
      light: { anchor: 'map', position: [1.15, az, 90 - low], color: '#ffb27a', intensity: 0.62 },
      sky: { ...DUSK_SKY },
      ambient: 0.38,
      veilOpacity: (1 - el / 10) * 0.22,
      shadows: true,
    };
  }
  if (el >= -8) {
    const deep = (0 - el) / 8;
    return {
      phase: 'twilight',
      label: 'Twilight',
      sun: clean,
      lightVector: lightFrom(opposite, 25),
      light: { anchor: 'map', position: [1.15, az, 65], color: '#8ea3cc', intensity: 0.42 },
      sky: { ...TWILIGHT_SKY },
      ambient: 0.32,
      veilOpacity: 0.22 + deep * (NIGHT_VEIL_ALPHA - 0.22),
      shadows: false,
    };
  }
  return {
    phase: 'night',
    label: 'Night',
    sun: clean,
    lightVector: lightFrom(opposite, 55),
    light: { anchor: 'map', position: [1.15, opposite, 35], color: '#c3d3ee', intensity: 0.4 },
    sky: { ...NIGHT_SKY },
    ambient: 0.22,
    veilOpacity: NIGHT_VEIL_ALPHA,
    shadows: false,
  };
}

const COMPASS_POINTS = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
];

/** The compass name for a bearing: 'S' for 180, 'WSW' for 248. */
export function compassName(azimuthDeg: number): string {
  if (!Number.isFinite(azimuthDeg)) return '';
  const index = Math.round((((azimuthDeg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS_POINTS[index];
}

export interface RimPoint {
  x: number;
  y: number;
}

/**
 * Where a bearing meets the inset frame of the view: the compass ring's own
 * maths, shared with the sun marker, which sits just inside the rim.
 */
export function rimPoint(
  project: (lat: number, lon: number) => { x: number; y: number },
  centre: LatLon,
  radiusM: number,
  width: number,
  height: number,
  bearingDeg: number,
  inset: number = HUD_INSET_PX,
): RimPoint {
  const cx = width / 2;
  const cy = height / 2;
  const hx = Math.max(1, width / 2 - inset);
  const hy = Math.max(1, height / 2 - inset);
  const point = bearingPoint(centre.lat, centre.lon, bearingDeg, radiusM);
  const screen = project(point.lat, point.lon);
  let angle = Math.atan2(screen.y - cy, screen.x - cx);
  if (!Number.isFinite(angle) || (screen.x === cx && screen.y === cy)) {
    angle = ((bearingDeg - 90) * Math.PI) / 180;
  }
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const tx = Math.abs(dx) < 1e-9 ? Infinity : hx / Math.abs(dx);
  const ty = Math.abs(dy) < 1e-9 ? Infinity : hy / Math.abs(dy);
  const reach = Math.min(tx, ty) * 0.94;
  return { x: cx + dx * reach, y: cy + dy * reach };
}

