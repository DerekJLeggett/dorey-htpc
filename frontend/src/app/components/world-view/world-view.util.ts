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
import { aircraftDetailsText, flightRouteCodes, flightRouteNames } from '../../services/flight-info.util';
import type {
  ExpressionSpecification,
  LayerSpecification,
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
export function aircraftDetail(craft: Aircraft): string {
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
  return parts.join(' · ');
}

/**
 * A decoder row as a GeoJSON point. Only the fields a POPUP needs are carried
 * as properties; the layer itself uses altitude to colour the dot.
 */
export function aircraftCollection(list: Aircraft[]): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: list.map((craft) => ({
      type: 'Feature',
      properties: {
        hex: craft.hex,
        label: aircraftLabel(craft),
        detail: aircraftDetail(craft),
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
export function aircraftPopupHtml(craft: Aircraft, flight: FlightInfo | null = null): string {
  const rows: string[] = [];
  if (craft.ground) rows.push('On the ground');
  else if (craft.altitudeFt !== null) rows.push(`${Math.round(craft.altitudeFt)} ft`);
  if (craft.speedKts !== null) rows.push(`${Math.round(craft.speedKts)} kt`);
  if (craft.track !== null) rows.push(`${Math.round(craft.track)}°`);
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
export const NIGHT_VEIL_COLOR = 'rgba(6, 12, 20, 0.34)';

export function nightVeilLayer(): LayerSpecification {
  return {
    id: NIGHT_VEIL_LAYER_ID,
    type: 'background',
    paint: { 'background-color': NIGHT_VEIL_COLOR },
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

