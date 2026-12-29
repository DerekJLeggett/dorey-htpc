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
import type { TimeOfDay, TimeOfDayLook } from './city-drive-world.util';
import {
  FREE_ROAM,
  FURNITURE_LABEL,
  FacadeTone,
  StreetFurnitureKind,
  RgbaImage,
  RoamPoint,
  StreetFurniture,
  bearingBetween,
  groundHash,
  groundNoise,
  positionInRing,
  toRadians,
} from './city-drive.util';

// ---------------------------------------------------------------------------
// A bus stop gets a bench under a canopy
// ---------------------------------------------------------------------------

/**
 * A bus stop in OpenStreetMap is one NODE on the kerb — no length, no depth, no
 * shelter — so the page builds the shelter the tag implies: a canopy, a glass
 * back and a bench, turned to face the road the stop is on. The stop is the
 * anchor; nothing here invents a stop nobody tagged.
 */
export const SHELTER = {
  /** Along the kerb, where the canopy runs. */
  lengthM: 3.6,
  /** How far the canopy reaches back from the kerb. */
  depthM: 1.6,
  /** Clear height under the canopy's underside. */
  canopyBaseM: 2.36,
  canopyThicknessM: 0.14,
  benchHeightM: 0.46,
  benchDepthM: 0.42,
  backThicknessM: 0.1,
  postM: 0.14,
} as const;

export interface BusShelter {
  id: string;
  lat: number;
  lon: number;
  /** The road's bearing at the stop, so the canopy runs along the kerb. */
  bearing: number;
  /** A unit vector pointing AWAY from the road, in north/east metres. */
  away: { north: number; east: number };
}

/**
 * The nearest road segment's bearing and the direction away from it.
 *
 * The direction is measured from the road's nearest point TO the stop rather
 * than from a sign convention: a bus stop is on the pavement, so "away from the
 * road" is the vector from the carriageway to the stop however the way happens
 * to be drawn. A stop sitting on the centre line has no side, and gets one.
 */
function roadFrame(
  road: readonly RoamPoint[],
  lat: number,
  lon: number,
): { bearing: number; away: { north: number; east: number } } {
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  const project = (point: RoamPoint) => ({
    north: (point.lat - lat) * CITY.metresPerDegree,
    east: (point.lon - lon) * CITY.metresPerDegree * cosLat,
  });
  let bestBearing = 0;
  let bestAway = { north: 0, east: 1 };
  let bestDistance = Infinity;
  for (let index = 1; index < road.length; index += 1) {
    const from = road[index - 1];
    const to = road[index];
    const a = project(from);
    const b = project(to);
    const dx = b.east - a.east;
    const dy = b.north - a.north;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq < 0.01) {
      continue;
    }
    // The stop is the origin, so the segment is `a` away from it.
    const t = Math.max(0, Math.min(1, -(a.east * dx + a.north * dy) / lengthSq));
    const near = { east: a.east + dx * t, north: a.north + dy * t };
    const distance = Math.hypot(near.east, near.north);
    if (distance >= bestDistance) {
      continue;
    }
    bestDistance = distance;
    bestBearing = bearingBetween(from.lat, from.lon, to.lat, to.lon);
    if (distance > 0.4) {
      bestAway = { north: -near.north / distance, east: -near.east / distance };
    } else {
      const angle = toRadians(bestBearing + 90);
      bestAway = { north: Math.cos(angle), east: Math.sin(angle) };
    }
  }
  return { bearing: bestBearing, away: bestAway };
}

/** Every tagged bus stop, with the road's frame at that point. */
export function busShelters(
  furniture: readonly StreetFurniture[],
  road: readonly RoamPoint[],
): BusShelter[] {
  const shelters: BusShelter[] = [];
  for (const item of furniture) {
    if (item.kind !== 'bus_stop') {
      continue;
    }
    const frame = road.length >= 2 ? roadFrame(road, item.lat, item.lon) : null;
    shelters.push({
      id: item.id,
      lat: item.lat,
      lon: item.lon,
      bearing: frame?.bearing ?? 0,
      away: frame?.away ?? { north: 0, east: 1 },
    });
  }
  return shelters;
}

/**
 * One shelter as extrusions: a canopy over the stop, a glass back behind it and
 * a bench under it, plus the two posts holding the roof.
 *
 * The frame is `bearing` along the kerb and `away` off it, so the canopy hangs
 * out over the pavement and the bench sits behind it — the way a person waits
 * under one. `base` is what makes the canopy a roof rather than a plinth.
 */
export function shelterCollection(
  shelters: readonly BusShelter[],
): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  for (const shelter of shelters) {
    const cosLat = Math.max(0.01, Math.cos(toRadians(shelter.lat)));
    const angle = toRadians(shelter.bearing);
    const forward = { north: Math.cos(angle), east: Math.sin(angle) };
    const corner = (alongM: number, acrossM: number) => {
      const north = forward.north * alongM + shelter.away.north * acrossM;
      const east = forward.east * alongM + shelter.away.east * acrossM;
      return [
        shelter.lon + east / (CITY.metresPerDegree * cosLat),
        shelter.lat + north / CITY.metresPerDegree,
      ];
    };
    const part = (
      name: 'canopy' | 'back' | 'bench' | 'post',
      alongMin: number,
      alongMax: number,
      acrossMin: number,
      acrossMax: number,
      base: number,
      height: number,
    ) => {
      features.push({
        type: 'Feature',
        properties: { id: `${shelter.id}:${name}`, part: name, base, height },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              corner(alongMin, acrossMin),
              corner(alongMin, acrossMax),
              corner(alongMax, acrossMax),
              corner(alongMax, acrossMin),
              corner(alongMin, acrossMin),
            ],
          ],
        },
      });
    };
    const half = SHELTER.lengthM / 2;
    // Over the stop, hanging back toward the kerb: a canopy at the very edge of
    // the pavement would leave the person standing in the rain beside it.
    part('canopy', -half, half, -0.5, SHELTER.depthM - 0.5, SHELTER.canopyBaseM, SHELTER.canopyBaseM + SHELTER.canopyThicknessM);
    // The glass back, behind the bench.
    part('back', -half, half, SHELTER.depthM - SHELTER.backThicknessM, SHELTER.depthM, 0.08, SHELTER.canopyBaseM);
    // The bench, at sitting height and set back from the kerb.
    part('bench', -1.1, 1.1, SHELTER.depthM - 0.25 - SHELTER.benchDepthM, SHELTER.depthM - 0.25, 0.06, SHELTER.benchHeightM);
    // Two posts, so the roof has something under it.
    for (const side of [-1, 1]) {
      part(
        'post',
        side * (half - SHELTER.postM) - SHELTER.postM / 2,
        side * (half - SHELTER.postM) + SHELTER.postM / 2,
        SHELTER.depthM - SHELTER.postM - 0.12,
        SHELTER.depthM - 0.12,
        0,
        SHELTER.canopyBaseM,
      );
    }
  }
  return { type: 'FeatureCollection', features };
}

/**
 * What a shelter count reads as, for the page's own tally.
 *
 * A tagged stop is a stop; the shelter is what this page draws at it, so the
 * sentence says both rather than claiming OpenStreetMap mapped a canopy.
 */
export function shelterSummary(shelters: readonly BusShelter[]): string | null {
  if (!shelters.length) {
    return null;
  }
  return `${shelters.length} bus shelter${shelters.length === 1 ? '' : 's'}`;
}

/**
 * A small repeating facade: concrete, window glass, lit windows and floor lines.
 *
 * `night` swaps the concrete for dark masonry and lights most of the windows,
 * which is what makes an evening street read as evening rather than as a grey
 * afternoon with the sun switched off.
 *
 * `tone` is the material and `shade` its lighter or darker cut: the two
 * facade layers take the same tone in two shades, so buildings beside each
 * other are still not a single repeated wall. `glass` widens the panes and
 * thins the mullions, which is the whole difference between a brick block and
 * a curtain wall at this scale.
 */
export function facadePatternImage(
  night = false,
  tone: FacadeTone = 'mixed',
  shade: 0 | 1 = 0,
): RgbaImage {
  // Mixed is the two materials on the two layers — the street this page draws
  // before anybody has chosen. Every other tone is the same material in two
  // shades, so the layer split still separates neighbours. A record rather than
  // a conditional: adding a tone is a compile error here until it has a stone.
  const MATERIAL_OF: Record<FacadeTone, 'concrete' | 'sandstone' | 'brick' | 'glass'> = {
    mixed: shade === 1 ? 'sandstone' : 'concrete',
    concrete: 'concrete',
    sandstone: 'sandstone',
    brick: 'brick',
    glass: 'glass',
  };
  const material = MATERIAL_OF[tone];
  const glass = material === 'glass';
  const width = 256;
  const height = 256;
  const data = new Uint8ClampedArray(width * height * 4);
  const pixel = (x: number, y: number, color: [number, number, number, number]) => {
    const at = (y * width + x) * 4;
    data[at] = color[0];
    data[at + 1] = color[1];
    data[at + 2] = color[2];
    data[at + 3] = color[3];
  };
  // One table, four materials: a tone is a district's whole masonry, so the
  // palette is a lookup rather than a filter over one stone. Brick is the older
  // stock — darker and redder than sandstone, and warm enough that the street
  // reads as clay rather than as concrete wearing a coat.
  const STONE: Record<
    'concrete' | 'sandstone' | 'brick' | 'glass',
    {
      light: [number, number, number];
      dark: [number, number, number];
      nightLight: [number, number, number];
      nightDark: [number, number, number];
    }
  > = {
    concrete: {
      light: [194, 186, 173],
      dark: [174, 166, 153],
      nightLight: [98, 100, 106],
      nightDark: [84, 86, 92],
    },
    sandstone: {
      light: [188, 170, 152],
      dark: [170, 150, 132],
      nightLight: [112, 100, 88],
      nightDark: [96, 86, 76],
    },
    brick: {
      light: [156, 96, 82],
      dark: [138, 82, 70],
      nightLight: [86, 54, 48],
      nightDark: [72, 45, 40],
    },
    glass: {
      light: [176, 198, 212],
      dark: [158, 180, 196],
      nightLight: [70, 90, 106],
      nightDark: [58, 78, 94],
    },
  };
  const palette = STONE[material];
  // The second layer takes the same stone one shade down, so picking a material
  // does not put the whole street back on one repeated wall.
  const dim = shade === 1 ? 18 : 0;
  const wall = (source: readonly number[]): [number, number, number, number] => [
    source[0] - dim,
    source[1] - dim,
    source[2] - dim,
    255,
  ];
  const wallStoneLight = wall(night ? palette.nightLight : palette.light);
  const wallStoneDark = wall(night ? palette.nightDark : palette.dark);
  // Eight floors per repeating tile. Recesses and blinds stay fixed as the
  // light changes so a window keeps its identity across a day/night switch.
  const bay = glass ? 64 : 32;
  const insetX = glass ? 1 : material === 'brick' ? 9 : material === 'sandstone' ? 8 : 5;
  const insetY = glass ? 3 : material === 'brick' ? 8 : 5;
  for (let y = 0; y < height; y++) {
    const floor = y >> 5;
    const row = y % 32;
    for (let x = 0; x < width; x++) {
      const col = Math.floor(x / bay);
      const u = x % bay;
      const room = groundHash(27 + shade, col, floor);
      const side = Math.min(u, bay - 1 - u) - insetX;
      const top = row - insetY;
      const bottom = 31 - row - insetY;
      const edge = Math.min(side, top, bottom);
      if (edge >= 0) {
        const bar = glass ? u % 16 === 0 : u === 15 && material !== 'brick';
        const lit = room < (night ? (glass ? 0.5 : 0.75) : 0.1);
        const blinds = groundHash(7, col, floor);
        const blind = blinds > 0.68 && top < (blinds - 0.68) * 44;
        const sky = bottom / (32 - insetY * 2);
        const reflection = 22 * groundNoise(x + y * 0.25, y, 6, 74, width);
        const light = lit ? 1 : night ? 0.24 : 1;
        const rgb = lit
          ? [253, 186 + blinds * 43, 101 + blinds * 64]
          : [34 + sky * 51 + reflection, 55 + sky * 59 + reflection, 72 + sky * 63 + reflection];
        const shadow = top < 3 || u === insetX + 1 ? 0.63 : bottom === 1 ? 0.8 : 1;
        if (edge === 0 || bar || (material === 'brick' && row === 15)) {
          pixel(x, y, night ? [33, 38, 46, 255] : [55, 63, 73, 255]);
        } else {
          const slat = blind ? (row % 3 === 0 ? 0.42 : 0.74) : 1;
          const gain = light * shadow * slat;
          pixel(x, y, [rgb[0] * gain, rgb[1] * gain, rgb[2] * gain, 255]);
        }
      } else {
        const stone = groundHash(41, col, floor) < 0.28 ? wallStoneDark : wallStoneLight;
        const mortar = material === 'brick' && (row % 4 === 0 || (x + (row & 4)) % 9 === 0);
        const sill = side >= -2 && bottom === -1;
        const ledge = row === 0 || (floor % 4 === 0 && row === 1);
        const relief = sill ? 32 : ledge ? -42 : row === 2 || (bottom === -2 && side >= -2)
          ? -23 : u === 0 ? -14 : mortar ? 18 : (groundHash(51, x, y) - 0.5) * 11;
        pixel(x, y, [stone[0] + relief, stone[1] + relief, stone[2] + relief, 255]);
      }
    }
  }
  return { width, height, data };
}

/** A green street blade, drawn procedurally so the scene ships no image asset. */
export function streetSignImage(): RgbaImage {
  const width = 160;
  const height = 36;
  const data = new Uint8ClampedArray(width * height * 4);
  const pixel = (x: number, y: number, color: [number, number, number, number]) => {
    const at = (y * width + x) * 4;
    data[at] = color[0];
    data[at + 1] = color[1];
    data[at + 2] = color[2];
    data[at + 3] = color[3];
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const rounded = (x < 5 || x >= width - 5) && (y < 3 || y >= height - 3);
      pixel(x, y, rounded ? [0, 0, 0, 0] : [20, 103, 72, y < 2 || y >= height - 2 ? 255 : 238]);
    }
  }
  return { width, height, data };
}

/** A simple traffic control sprite, with a pole and a lit lens. */
export function trafficSignImage(kind: StreetFurnitureKind, night = false): RgbaImage {
  const width = 42;
  const height = 58;
  const data = new Uint8ClampedArray(width * height * 4);
  const set = (x: number, y: number, rgba: [number, number, number, number]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const at = (y * width + x) * 4;
    data[at] = rgba[0];
    data[at + 1] = rgba[1];
    data[at + 2] = rgba[2];
    data[at + 3] = rgba[3];
  };
  const box = (left: number, top: number, right: number, bottom: number, rgba: [number, number, number, number]) => {
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) set(x, y, rgba);
    }
  };
  const circle = (cx: number, cy: number, radius: number, rgba: [number, number, number, number]) => {
    for (let y = cy - radius; y <= cy + radius; y += 1) {
      for (let x = cx - radius; x <= cx + radius; x += 1) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) set(x, y, rgba);
      }
    }
  };
  box(20, 28, 24, height, [42, 47, 51, 255]);
  if (kind === 'traffic_signals') {
    box(10, 2, 34, 34, [23, 29, 34, 255]);
    // A lit lens reads brighter after dark, the way a signal does from a car.
    circle(22, 10, 4, night ? [236, 70, 70, 255] : [188, 42, 42, 255]);
    circle(22, 20, 4, night ? [120, 104, 46, 255] : [83, 73, 38, 255]);
    circle(22, 30, 4, night ? [64, 220, 130, 255] : [38, 150, 84, 255]);
  } else if (kind === 'crossing') {
    box(8, 4, 36, 36, [35, 89, 143, 255]);
    for (let stripe = 0; stripe < 4; stripe += 1) {
      box(11 + stripe * 6, 8, 15 + stripe * 6, 31, [245, 248, 250, 255]);
    }
  } else {
    const red = kind === 'stop';
    circle(22, 20, 18, red ? [181, 42, 45, 255] : [238, 238, 238, 255]);
    if (!red) {
      for (let y = 8; y <= 27; y += 1) {
        set(18, y, [194, 38, 42, 255]);
        set(26, y, [194, 38, 42, 255]);
      }
    }
  }
  return { width, height, data };
}

/**
 * One sprite per street prop, drawn procedurally so the scene ships no assets.
 *
 * A tree, a lamp, a bench and a bus stop are each a few rectangles and circles
 * on the same 42x58 pole-shaped canvas the traffic controls use, so the map's
 * `icon-anchor: bottom` puts every one of them on the ground. `night` is only
 * read by the lamp (its pool of light) and the signal lenses.
 */
/**
 * The plate a place's name is painted on.
 *
 * A sign, not a caption: a dark board with a lit edge, fitted to the words by
 * the layer (`icon-text-fit`) and stretched only in its middle (`stretchX`), so
 * the rounded ends survive whatever the name is. The NAME comes from
 * OpenStreetMap — this is only the board it goes on, which is why a shopfront
 * reads as a shopfront without a single invented word.
 */
export function shopSignImage(night = false): RgbaImage {
  const width = 128;
  const height = 40;
  const data = new Uint8ClampedArray(width * height * 4);
  const body: [number, number, number] = night ? [30, 41, 59] : [15, 23, 42];
  const edge: [number, number, number] = night ? [253, 230, 138] : [148, 163, 184];
  const radius = 6;
  const border = 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // A pixel outside the plate's own rounded corner stays clear, so the sign
      // has no square shoulders when the text is short.
      const dx = x < radius ? radius - x : x >= width - radius ? x - (width - radius - 1) : 0;
      const dy = y < radius ? radius - y : y >= height - radius ? y - (height - radius - 1) : 0;
      if (dx && dy && dx * dx + dy * dy > radius * radius) {
        continue;
      }
      const onEdge =
        x < border || x >= width - border || y < border || y >= height - border;
      const colour = onEdge ? edge : body;
      const offset = (y * width + x) * 4;
      data[offset] = colour[0];
      data[offset + 1] = colour[1];
      data[offset + 2] = colour[2];
      data[offset + 3] = onEdge ? 235 : 216;
    }
  }
  return { width, height, data };
}

export function propSpriteImage(kind: StreetFurnitureKind, night = false): RgbaImage {
  if (
    kind === 'traffic_signals' ||
    kind === 'stop' ||
    kind === 'give_way' ||
    kind === 'crossing'
  ) {
    return trafficSignImage(kind, night);
  }
  const width = kind === 'tree' ? 48 : 42;
  const height = kind === 'tree' ? 64 : 58;
  const data = new Uint8ClampedArray(width * height * 4);
  const set = (x: number, y: number, rgba: [number, number, number, number]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const at = (y * width + x) * 4;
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
      for (let x = left; x < right; x += 1) set(x, y, rgba);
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
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) set(x, y, rgba);
      }
    }
  };
  if (kind === 'street_lamp') {
    if (night) {
      // Two translucent discs: a soft pool of light on the ground and the
      // brighter cone under the head. A daytime sprite has neither, which is
      // what the spec pins.
      circle(21, 20, 12, [255, 226, 150, 34]);
      circle(21, 14, 8, [255, 232, 168, 58]);
    }
    box(20, 12, 23, height, [58, 62, 66, 255]);
    box(13, 6, 30, 12, [38, 42, 46, 255]);
    circle(21, 10, 4, night ? [255, 238, 186, 255] : [150, 158, 164, 255]);
  } else if (kind === 'tree') {
    box(22, 40, 26, height, [82, 62, 42, 255]);
    circle(24, 26, 17, night ? [26, 58, 40, 255] : [58, 110, 64, 255]);
    circle(16, 30, 12, night ? [22, 52, 36, 255] : [46, 96, 56, 255]);
    circle(32, 31, 11, night ? [30, 64, 44, 255] : [66, 120, 70, 255]);
  } else if (kind === 'bench') {
    box(8, 30, 34, 34, [126, 96, 64, 255]);
    box(8, 34, 34, 38, [104, 78, 52, 255]);
    box(10, 38, 13, height, [58, 62, 66, 255]);
    box(29, 38, 32, height, [58, 62, 66, 255]);
  } else if (kind === 'bus_stop') {
    // A bus stop: a post under a blue flag with a white route band.
    box(20, 14, 23, height, [58, 62, 66, 255]);
    box(9, 4, 33, 22, night ? [38, 76, 150, 255] : [30, 96, 168, 255]);
    box(12, 8, 30, 12, [240, 244, 248, 255]);
    box(12, 14, 26, 18, [226, 232, 238, 255]);
  } else if (kind === 'fire_hydrant') {
    // Short and red: a hydrant is the one prop a driver sees from the road.
    box(17, 44, 27, 52, [96, 26, 24, 255]);
    box(14, 32, 30, 45, night ? [128, 30, 28, 255] : [190, 38, 36, 255]);
    box(8, 34, 14, 40, [154, 32, 30, 255]);
    box(30, 34, 36, 40, [154, 32, 30, 255]);
    circle(22, 28, 7, night ? [150, 36, 34, 255] : [214, 48, 46, 255]);
  } else if (kind === 'waste_basket') {
    box(12, 28, 32, 52, night ? [34, 48, 36, 255] : [56, 74, 58, 255]);
    box(10, 24, 34, 29, [40, 56, 44, 255]);
    box(16, 33, 19, 50, [88, 108, 90, 255]);
  } else if (kind === 'planter') {
    // A low stone box with clipped greenery standing out of the top.
    circle(16, 30, 8, night ? [28, 62, 40, 255] : [54, 106, 62, 255]);
    circle(28, 31, 7, night ? [26, 56, 38, 255] : [62, 116, 68, 255]);
    circle(22, 23, 7, night ? [34, 68, 44, 255] : [74, 128, 74, 255]);
    box(8, 34, 36, 38, [122, 118, 110, 255]);
    box(9, 38, 35, 55, night ? [66, 64, 60, 255] : [144, 140, 132, 255]);
    box(12, 42, 32, 45, night ? [54, 52, 48, 255] : [122, 118, 110, 255]);
  } else {
    // A post box: a pillar of red with the collection slot under its cap.
    box(13, 24, 31, 52, night ? [128, 26, 26, 255] : [176, 34, 34, 255]);
    box(11, 20, 33, 26, [198, 44, 44, 255]);
    box(16, 30, 28, 34, [40, 30, 30, 255]);
  }
  return { width, height, data };
}

// ---------------------------------------------------------------------------
// Working traffic signals: one cycle, shared by every head on the street
// ---------------------------------------------------------------------------

/** One full red-amber-green cycle, in milliseconds. */
export const SIGNAL_CYCLE_MS = 16_000;
/** Green runs longest; amber is the short warning between the two. */
export const SIGNAL_GREEN_MS = 7_000;
export const SIGNAL_AMBER_MS = 2_000;

export type SignalLamp = 'red' | 'amber' | 'green';

/**
 * The lamp a signal head shows `offsetMs` into its cycle at `nowMs`.
 *
 * Pure and shared, so a DOM head and a test read the same clock: green for the
 * first seven seconds, amber for two, red for the rest of the sixteen. A clock
 * that moves backwards wraps rather than going negative.
 */
export function signalLamp(nowMs: number, offsetMs = 0): SignalLamp {
  const cycle = SIGNAL_CYCLE_MS;
  const phase = ((nowMs + offsetMs) % cycle + cycle) % cycle;
  if (phase < SIGNAL_GREEN_MS) {
    return 'green';
  }
  if (phase < SIGNAL_GREEN_MS + SIGNAL_AMBER_MS) {
    return 'amber';
  }
  return 'red';
}

/**
 * Where in its cycle one head starts, from its own junction id.
 *
 * Staggered so a street of signals does not blink in unison like a clock; the
 * id is the OSM crossing's, so a junction keeps its phase across reloads.
 */
export function signalOffsetMs(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % SIGNAL_CYCLE_MS;
}

