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
import { RoamSegment, noise, toRadians } from './city-drive.util';

// ---------------------------------------------------------------------------
// Time of day: the sun, the sky, and what the street does after dark
// ---------------------------------------------------------------------------

export type TimeOfDay = 'day' | 'dusk' | 'night';

/** The chips the page draws, in the order a day runs. */
export const TIME_OF_DAY: readonly { key: TimeOfDay; label: string }[] = [
  { key: 'day', label: '☀️ Day' },
  { key: 'dusk', label: '🌇 Dusk' },
  { key: 'night', label: '🌙 Night' },
];

export interface TimeOfDayLook {
  /** Where the sun is: `[radial, azimuth, polar]`, the numbers MapLibre's
   * light takes, so the shadows on an extruded facade follow the clock. */
  light: LightSpecification;
  sky: SkySpecification;
  /** The lamp glow's opacity: none in daylight, full after dark. */
  lampGlow: number;
  /** Whether the facades light most of their windows. */
  nightWindows: boolean;
}

/**
 * The three hours this page offers, as one record the component renders.
 *
 * The sky and the light are MapLibre's own, so a shape's shaded sides follow
 * the sun rather than a texture, and the sky's fog colours are what tie the
 * scene to the distance it is drawn over. Dusk is deliberately warmer than
 * either neighbour: it is the hour that reads as neither.
 */
export function timeOfDayLook(kind: TimeOfDay): TimeOfDayLook {
  if (kind === 'dusk') {
    return {
      light: {
        anchor: 'map',
        position: [1.15, 268, 78],
        color: '#ffb27a',
        intensity: 0.62,
      },
      sky: {
        'sky-color': '#43507d',
        'horizon-color': '#f5a86a',
        'fog-color': '#c88a63',
        'fog-ground-blend': 0.35,
        'horizon-fog-blend': 0.16,
        'sky-horizon-blend': 0.5,
        'atmosphere-blend': 0.32,
      },
      lampGlow: 0.5,
      nightWindows: false,
    };
  }
  if (kind === 'night') {
    return {
      light: {
        anchor: 'map',
        position: [1.15, 320, 58],
        // A moonlit city is dark, not unlit: at 0.3 the walls were black and
        // the windows were the only thing left of the buildings.
        color: '#c3d3ee',
        intensity: 0.62,
      },
      sky: {
        'sky-color': '#080e1c',
        'horizon-color': '#25304d',
        // Fog this dark swallowed the far buildings whole: a night street has
        // distance in it, not a wall of black past the next block.
        'fog-color': '#1d2a44',
        'fog-ground-blend': 0.45,
        'horizon-fog-blend': 0.2,
        'sky-horizon-blend': 0.55,
        'atmosphere-blend': 0.4,
      },
      lampGlow: 1,
      nightWindows: true,
    };
  }
  return {
    light: {
      anchor: 'map',
      position: [1.15, 210, 30],
      color: '#ffffff',
      intensity: 0.42,
    },
    sky: {
      'sky-color': '#75a9d8',
      'horizon-color': '#dbeafe',
      'fog-color': '#cfdae3',
      'fog-ground-blend': 0.3,
      'horizon-fog-blend': 0.1,
      'sky-horizon-blend': 0.45,
      'atmosphere-blend': 0.25,
    },
    lampGlow: 0,
    nightWindows: false,
  };
}

/**
 * Building colour by WHAT the building is, read from the tiles themselves.
 *
 * A renderer carries one flat wall colour, so every footprint on the street
 * looked like the same concrete block. The tile's own `colour` tag wins when
 * it has one; otherwise the height the same tile already publishes decides,
 * which separates a tower's cool glass from a low block's warm masonry without
 * inventing a class the tileset does not carry. `night` darkens every band, so
 * the palette belongs to the hour rather than sitting lit under a dark sky.
 */
export function buildingColorExpression(night = false, damp = false): ExpressionSpecification {
  // Night wins over damp on purpose: after dark the lit-window facade REPLACES
  // this colour, so rain cannot un-dark a tower and there is nothing a wet
  // palette could say under a pattern.
  const tone = (day: string, dark: string, rainy: string): string =>
    night ? dark : damp ? rainy : day;
  const height: ExpressionSpecification = ['coalesce', ['get', 'render_height'], 8];
  return [
    'case',
    ['has', 'colour'],
    ['to-color', ['get', 'colour']],
    ['>=', height, 60],
    tone('#b4c0ca', '#2f3a48', '#8e9caa'),
    ['>=', height, 24],
    tone('#c9c1b0', '#3a3730', '#a29a8c'),
    ['>=', height, 10],
    tone('#d6ccbc', '#3c362e', '#ada395'),
    tone('#e0d8c9', '#38342d', '#b6ad9f'),
  ];
}

/**
 * Height by the tile's own tags, exactly as mapped.
 *
 * `render_height` is the basemap's pre-computed value; `height` and
 * `building:levels` are what a surveyed footprint carries when it has no render
 * height. A building stands as tall as OpenStreetMap says it does.
 *
 * This used to inflate anything over 45 m by 15 % and lift anything under 4 m to
 * 3.5, which made a skyline read as one and made every comparison against the
 * car wrong: a 60 m tower drew at 69 m beside a 4.6 m saloon. The free-for-all is
 * a place at a scale now, so the tags are passed through and only a footprint
 * with nothing at all falls back to a storey rather than vanishing.
 */
export function buildingHeightExpression(): ExpressionSpecification {
  return [
    'case',
    ['>', ['to-number', ['coalesce', ['get', 'render_height'], 0]], 0],
    ['to-number', ['get', 'render_height']],
    ['>', ['to-number', ['coalesce', ['get', 'height'], 0]], 0],
    ['to-number', ['get', 'height']],
    ['>', ['to-number', ['coalesce', ['get', 'building:levels'], 0]], 0],
    ['*', ['to-number', ['get', 'building:levels']], 3.2],
    // No height at all: one storey, not a skyscraper and not nothing.
    9,
  ];
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Roofs: the one face an extrusion cannot shade for itself
// ---------------------------------------------------------------------------

/**
 * A roof cap's thickness, in metres.
 *
 * MapLibre paints an extrusion's top face the same colour as its walls, so a
 * city of boxes reads as a city of blocks with no skyline edge. A second, thin
 * extrusion at each building's own height gives that face its own colour: 0.45
 * m is under a storey, so nothing gains a floor, and it is enough to read at
 * chase distance.
 */
export const ROOF_CAP_M = 0.45;

/** The roof's own colour: slate by day, near-black under a night sky. */
export function buildingRoofColor(night = false, damp = false): string {
  if (night) return '#1f252c';
  return damp ? '#7c766b' : '#8f887b';
}

/** What `buildingRoofLayer` needs to know about the walls it caps. */
export interface RoofLayerSpec {
  id: string;
  source: string;
  sourceLayer?: string;
  /** The SAME height expression the walls use, so the cap sits on the roof. */
  height: ExpressionSpecification;
  minzoom?: number;
  filter?: FilterSpecification;
  night?: boolean;
  damp?: boolean;
}

/**
 * The thin slab that gives every building a roof.
 *
 * `base` IS the wall height, so the slab starts exactly where the walls stop:
 * an overlap would z-fight along every parapet. The layer carries the same
 * source, `source-layer`, filter and minzoom as the walls it caps, because a
 * cap drawn over footprints its walls filtered out is a roof on an empty lot.
 */
export function buildingRoofLayer(spec: RoofLayerSpec): FillExtrusionLayerSpecification {
  const layer: FillExtrusionLayerSpecification = {
    id: spec.id,
    type: 'fill-extrusion',
    source: spec.source,
    paint: {
      'fill-extrusion-base': spec.height,
      'fill-extrusion-height': ['+', spec.height, ROOF_CAP_M],
      'fill-extrusion-color': buildingRoofColor(spec.night, spec.damp),
      // A cap is a surface, not a volume: it takes its own flat colour.
      'fill-extrusion-vertical-gradient': false,
      'fill-extrusion-opacity': 1,
    },
  };
  if (spec.sourceLayer) layer['source-layer'] = spec.sourceLayer;
  if (spec.minzoom !== undefined) layer.minzoom = spec.minzoom;
  if (spec.filter) layer.filter = spec.filter;
  return layer;
}

/**
 * Overture's buildings, coloured by the hour like the basemap's own.
 *
 * `overtureLayers()` on the world page paints them once, by height, because
 * that page has no hour. This one does, so a footprint set that ignored it
 * would stay beige beside OSM walls that went dark: the two are the SAME city,
 * drawn from two data sets. Overture names its own field `height` (with
 * `num_floors` as the fallback) and never the basemap's `render_height`.
 */
export function overtureBuildingColorExpression(
  night = false,
  damp = false,
): ExpressionSpecification {
  const tone = (day: string, dark: string, rainy: string): string =>
    night ? dark : damp ? rainy : day;
  const height: ExpressionSpecification = [
    'case',
    ['has', 'height'],
    ['to-number', ['get', 'height']],
    ['*', ['to-number', ['get', 'num_floors'], 2], 3.2],
  ];
  return [
    'case',
    ['>=', height, 60],
    tone('#aab7c2', '#2c3743', '#8794a1'),
    ['>=', height, 24],
    tone('#c2baa9', '#37342d', '#9d9488'),
    ['>=', height, 10],
    tone('#d1c7b7', '#3a342c', '#a89e90'),
    tone('#ddd4c5', '#36322b', '#b2a99b'),
  ];
}

// ---------------------------------------------------------------------------
// Imagery: a photograph of the ground, which is a DAYLIGHT fact
// ---------------------------------------------------------------------------

/**
 * Whether the aerial imagery should be drawn under this hour's city.
 *
 * A photograph of the street was taken in daylight and never changes, while this
 * drive paints a sky, a sun, lit windows and lamps for the hour it is at. So the
 * layer belongs to the day chip: under dusk or night it would be a sunlit street
 * with the streetlights on. The person's own switch is a veto at every hour —
 * "off" is not overruled by noon.
 */
export function imageryVisible(hour: TimeOfDay, on: boolean): boolean {
  return on && hour === 'day';
}

/** What the imagery chip does, or why it is doing nothing at this hour. */
export function imageryHint(hour: TimeOfDay, on: boolean): string {
  if (hour !== 'day') {
    return `The imagery is a photograph of this street in daylight, so it is hidden at ${hour} — switch to Day to see it.`;
  }
  return on
    ? "Esri's aerial photograph of the ground is drawn under the buildings. Press to go back to the plainly drawn street."
    : "Draw Esri's aerial photograph of the ground under the buildings — the real street, not a drawn one.";
}

// Conditions: the hour the box is at, and the sky the weather is under
// ---------------------------------------------------------------------------

/**
 * The hour the drive would be at right now, from the box's own clock.
 *
 * A wall kiosk has nobody to press "Night" at nine in the evening, so the page
 * can follow the hour instead. Local time on purpose: the drive is somewhere a
 * person is standing, not the UTC day the retention sweep runs on. A clock that
 * cannot be read answers noon, which is a daylight drive rather than midnight.
 */
export function hourOfDay(nowMs: number): number {
  const at = new Date(nowMs).getHours();
  return Number.isFinite(at) ? at : 12;
}

/**
 * Which of the three hours a clock reading belongs to.
 *
 * Daylight ends around 17:00 and the lamps come on then, because that is the
 * hour a street goes gold; night proper starts at 20:00. The morning is dusk
 * in reverse, which is why 06:00-08:00 is dusk too: the sky at seven is the
 * same colour as the sky at seven in the evening.
 */
export function timeOfDayForHour(hour: number): TimeOfDay {
  const at = ((Math.round(Number.isFinite(hour) ? hour : 12) % 24) + 24) % 24;
  if (at < 6 || at >= 20) {
    return 'night';
  }
  if (at < 8 || at >= 17) {
    return 'dusk';
  }
  return 'day';
}

/** One current reading, as the page draws it. */
export interface WeatherNow {
  /** The WMO code the service answered, kept for the record. */
  code: number;
  /** Fahrenheit, or null when the answer carried no temperature. */
  tempF: number | null;
  label: string;
  icon: string;
  /** A sky with no sun in it: fewer windows lit, a flat grey overhead. */
  overcast: boolean;
  wet: boolean;
  snow: boolean;
  fog: boolean;
}

/** The weather read: keyless, and no account, which is why it is this one. */
export function weatherUrl(lat: number, lon: number): string {
  return (
    'https://api.open-meteo.com/v1/forecast' +
    `?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    '&current=temperature_2m,weather_code' +
    '&temperature_unit=fahrenheit&timezone=auto'
  );
}

/**
 * A WMO weather code as a sentence and a flag.
 *
 * The flags are what the SCENE reads — an overcast sky is flat, rain hazes it,
 * snow whitens it — and the words are what the HUD says. The closed set is
 * Open-Meteo's own; a code this page has never seen is `unknown` rather than a
 * guessed forecast, and never a wet one.
 */
export function weatherLook(code: number): Omit<WeatherNow, 'code' | 'tempF'> {
  if (code === 0) {
    return { label: 'clear', icon: '☀️', overcast: false, wet: false, snow: false, fog: false };
  }
  if (code === 1) {
    return { label: 'mostly clear', icon: '🌤️', overcast: false, wet: false, snow: false, fog: false };
  }
  if (code === 2) {
    return { label: 'partly cloudy', icon: '⛅', overcast: false, wet: false, snow: false, fog: false };
  }
  if (code === 3) {
    return { label: 'overcast', icon: '☁️', overcast: true, wet: false, snow: false, fog: false };
  }
  if (code === 45 || code === 48) {
    return { label: 'fog', icon: '🌫️', overcast: true, wet: false, snow: false, fog: true };
  }
  if (code >= 51 && code <= 57) {
    return { label: 'drizzle', icon: '🌦️', overcast: true, wet: true, snow: false, fog: false };
  }
  if (code >= 61 && code <= 67) {
    return { label: 'rain', icon: '🌧️', overcast: true, wet: true, snow: false, fog: false };
  }
  if (code >= 71 && code <= 77) {
    return { label: 'snow', icon: '🌨️', overcast: true, wet: false, snow: true, fog: false };
  }
  if (code >= 80 && code <= 82) {
    return { label: 'showers', icon: '🌧️', overcast: true, wet: true, snow: false, fog: false };
  }
  if (code === 85 || code === 86) {
    return { label: 'snow showers', icon: '🌨️', overcast: true, wet: false, snow: true, fog: false };
  }
  if (code >= 95) {
    return { label: 'thunderstorms', icon: '⛈️', overcast: true, wet: true, snow: false, fog: false };
  }
  return { label: 'weather this page has no reading for', icon: '🌡️', overcast: false, wet: false, snow: false, fog: false };
}

/**
 * The reading in an Open-Meteo answer, or null when it is not one.
 *
 * Only `current` is read: the forecast's hourly arrays are megabytes the drive
 * has no use for, and a `weather_code` this page cannot number is not a
 * condition it will draw.
 */
export function parseWeather(payload: unknown): WeatherNow | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const current = (payload as { current?: unknown }).current;
  if (!current || typeof current !== 'object') {
    return null;
  }
  const row = current as { temperature_2m?: unknown; weather_code?: unknown };
  const code = Number(row.weather_code);
  if (!Number.isFinite(code)) {
    return null;
  }
  const temp = Number(row.temperature_2m);
  return {
    code,
    tempF: Number.isFinite(temp) ? temp : null,
    ...weatherLook(code),
  };
}

/** `🌧️ rain · 64°F`, or null when nothing was read. */
export function weatherLine(weather: WeatherNow | null): string | null {
  if (!weather) {
    return null;
  }
  const temp = weather.tempF === null ? '' : ` · ${Math.round(weather.tempF)}°F`;
  return `${weather.icon} ${weather.label}${temp}`;
}

/**
 * The sky an overcast or wet hour has, on top of the hour's own palette.
 *
 * The sun is not switched off — the street still has light — but the horizon
 * flattens, the fog comes in and the sky loses its blue, which is the one
 * change that makes a grey afternoon read as weather rather than as dusk. A
 * clear reading changes nothing at all, so the three Light chips still look
 * exactly as they did.
 */
export function weatherSky(kind: TimeOfDay, weather: WeatherNow | null): SkySpecification {
  const sky = timeOfDayLook(kind).sky;
  if (!weather || (!weather.overcast && !weather.wet && !weather.fog)) {
    return sky;
  }
  const haze = weather.wet ? 0.55 : weather.fog ? 0.65 : 0.42;
  if (kind === 'night') {
    return {
      'sky-color': '#05090f',
      'horizon-color': '#1b2434',
      'fog-color': '#0b1119',
      'fog-ground-blend': 0.8,
      'horizon-fog-blend': 0.3,
      'sky-horizon-blend': 0.6,
      'atmosphere-blend': haze,
    };
  }
  if (kind === 'dusk') {
    return {
      'sky-color': '#3b4256',
      'horizon-color': '#b78a74',
      'fog-color': '#9b8b82',
      'fog-ground-blend': 0.45,
      'horizon-fog-blend': 0.24,
      'sky-horizon-blend': 0.52,
      'atmosphere-blend': haze,
    };
  }
  return {
    'sky-color': '#7b8794',
    'horizon-color': '#c3ccd5',
    'fog-color': '#c8d1d9',
    'fog-ground-blend': 0.7,
    'horizon-fog-blend': 0.24,
    'sky-horizon-blend': 0.5,
    'atmosphere-blend': haze,
  };
}

// ---------------------------------------------------------------------------
// Road conditions: what the weather does to the surface under the wheels
// ---------------------------------------------------------------------------

/** How the weather has changed the road, and what the HUD says about it. */
export interface RoadCondition {
  /** How much bite the tyres have: 1 on dry tarmac, less when it is slick. */
  grip: number;
  /** `true` when the surfaces are washed: the building palette cools with it. */
  damp: boolean;
  /** The wash drawn UNDER the route line. */
  surface: string;
  /** That wash's opacity: 0 is a dry road, which draws nothing at all. */
  surfaceOpacity: number;
  /** The route's own line, tinted to the conditions. */
  route: string;
  /** What the HUD says, or null when the road is dry and needs no line. */
  label: string | null;
}

/**
 * What the weather has done to the road.
 *
 * The sky already carries the reading, but the road is the thing the car is ON,
 * so it is where a wet hour has to be FELT: rain tints the line and lays a wash
 * under it, snow whitens both, and the two take bite off the tyres (see
 * `stepVehicle`'s `grip`), which is the difference between a corner and a
 * slide. Fog changes nothing underfoot — it is a visibility fact, so the road
 * keeps its grip and only the sentence is said.
 *
 * Dry is the empty answer on purpose: no wash, no tint, no sentence. A line
 * reading "dry" on every clear afternoon is wallpaper, and the HUD already
 * carries the reading itself. An hour nothing could be read is dry too — no
 * reading is not evidence of rain.
 */
export function roadCondition(weather: WeatherNow | null): RoadCondition {
  if (weather?.snow) {
    return {
      grip: 0.55,
      damp: true,
      surface: '#e2e8f0',
      surfaceOpacity: 0.5,
      route: '#f1f5f9',
      label: '❄️ snow under the wheels — allow for the slide',
    };
  }
  if (weather?.wet) {
    return {
      grip: 0.8,
      damp: true,
      surface: '#38bdf8',
      surfaceOpacity: 0.3,
      route: '#7dd3fc',
      label: '🌧️ wet road — less grip in the corners',
    };
  }
  if (weather?.fog) {
    return {
      grip: 1,
      damp: false,
      surface: '#cbd5e1',
      surfaceOpacity: 0.18,
      route: '#cbd5e1',
      label: '🌫️ fog — the road is dry, the view is not',
    };
  }
  return {
    grip: 1,
    damp: false,
    surface: '#38bdf8',
    surfaceOpacity: 0,
    route: '#38bdf8',
    label: null,
  };
}

/** The film the sky is dropping on the windscreen, or null for a dry hour. */
export function weatherOverlay(weather: WeatherNow | null): 'rain' | 'snow' | null {
  if (weather?.snow) {
    return 'snow';
  }
  return weather?.wet ? 'rain' : null;
}

export * from './city-drive-traffic.util';
