/**
 * The street's own furniture as bodies: a fire hydrant, and where the ones on
 * this road stand.
 *
 * The page already draws every OSM prop it reads — `parseStreetFurniture` keeps
 * hydrants, lamps, benches, crossings and the rest, and the symbol layer puts a
 * sprite at each one. A sprite is anchored at the prop's base and has no height,
 * which is fine for a crossing stripe from above and wrong for the two things a
 * driver gets close enough to hit: at the hood camera a hydrant isn't there at
 * all, it's a picture lying on the pavement.
 *
 * Trees took this route already (`treeCanopyCollection` → a fill-extrusion
 * canopy), which is why this module is hydrants ONLY: a canopy is a shape a
 * fill-extrusion can carry, and a hydrant's barrel, collar and cap are not. What
 * it replaces is the hydrant's sprite, and only while the hydrant is standing —
 * a knocked one keeps its sprite, because a body on its side is a picture the
 * sprite already draws well and the physics has already thrown it somewhere the
 * mesh layer has no instance for.
 *
 * Kept out of the component for the same reason as `vehicle-model`: jsdom has no
 * WebGL, and the mesh, the size and the yaw are data a unit test can hold.
 */
import type { AircraftMesh, Mat4, MeshShape } from '../world-view/aircraft-model';
import { detailedMesh } from '../world-view/aircraft-model';
import type { StreetFurniture } from '../../services/city-drive.util';
import type { VehiclePlacement } from './vehicle-model';
import { vehicleModelMatrix } from './vehicle-model';

/**
 * How tall a hydrant is drawn: 0.9 m, which is a real one beside a kerb.
 *
 * The mesh below is built in units of the hydrant's own height, so this is the
 * ONE number to change: every part scales with it, and `hydrantModelMatrix`
 * hands it to the same matrix arithmetic a car uses.
 */
export const HYDRANT_HEIGHT_M = 0.9;

/**
 * A hydrant's paint.
 *
 * The red the eye expects, because this is the one prop on the street whose
 * colour is a convention rather than a choice — and the one thing a driver
 * should be able to pick out of a pavement at a glance.
 */
const HYDRANT_RGB: readonly [number, number, number] = [196, 30, 58];

export function hydrantColor(): [number, number, number] {
  return HYDRANT_RGB.map((channel) => channel / 255) as [number, number, number];
}

/** The same red in the palette's 0…255 units, which is what the mesh stores. */
const HYDRANT_PAINT = HYDRANT_RGB;
const CAST_IRON: readonly [number, number, number] = [138, 34, 46];
const SILVER: readonly [number, number, number] = [186, 190, 198];
const BRASS: readonly [number, number, number] = [176, 146, 90];

/**
 * A hydrant, one unit tall and a real casting rather than five boxes.
 *
 * A fire hydrant is the one piece of street furniture a driver stands next to
 * at the hood camera, and a stack of prisms does not survive that distance: its
 * barrel is a cylinder with a swelling shoulder, its bonnet is a dome, and its
 * nozzles are tubes that end in a cap. Those are lofts — a ring per change of
 * width — and the boxes are gone entirely except for nothing at all, which is
 * the point of the builder the traffic car's saloon is drawn with.
 *
 * It is also the first prop here with a PALETTE: a hydrant is red with a silver
 * bonnet and a brass nut, and one `uColor` can only ever make it red all over.
 */
const HYDRANT_PARTS: readonly MeshShape[] = [
  // The foot flange, flared where it meets the pavement.
  {
    shape: 'loft',
    segments: 14,
    rgb: CAST_IRON,
    rings: [
      { z: 0, rx: 0.275, ry: 0.262 },
      { z: 0.02, rx: 0.288, ry: 0.274 },
      { z: 0.1, rx: 0.245, ry: 0.234 },
    ],
  },
  // The barrel, swelling into the collar.
  {
    shape: 'loft',
    segments: 16,
    rgb: HYDRANT_PAINT,
    rings: [
      { z: 0.06, rx: 0.17, ry: 0.162 },
      { z: 0.24, rx: 0.158, ry: 0.15 },
      { z: 0.46, rx: 0.164, ry: 0.156 },
      { z: 0.66, rx: 0.19, ry: 0.181 },
    ],
  },
  // The collar, the machined ring the bonnet sits on.
  {
    shape: 'loft',
    segments: 16,
    rgb: SILVER,
    rings: [
      { z: 0.635, rx: 0.203, ry: 0.194 },
      { z: 0.675, rx: 0.214, ry: 0.204 },
      { z: 0.7, rx: 0.178, ry: 0.17 },
    ],
  },
  // The bonnet: a dome, not a lid.
  {
    shape: 'loft',
    segments: 16,
    rgb: SILVER,
    rings: [
      { z: 0.685, rx: 0.172, ry: 0.164 },
      { z: 0.78, rx: 0.128, ry: 0.122 },
      { z: 0.855, rx: 0.072, ry: 0.069 },
      { z: 0.885, rx: 0.028, ry: 0.027 },
    ],
  },
  // The operating nut on top.
  {
    shape: 'loft',
    segments: 8,
    rgb: BRASS,
    rings: [
      { z: 0.872, rx: 0.058, ry: 0.05 },
      { z: 0.9, rx: 0.046, ry: 0.04 },
    ],
  },
  // The two side nozzles, one written and one mirrored.
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: SILVER,
    rings: [
      { z: 0.12, rx: 0.072, ry: 0.072, cy: 0.5 },
      { z: 0.26, rx: 0.062, ry: 0.062, cy: 0.5 },
      { z: 0.3, rx: 0.046, ry: 0.046, cy: 0.5 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: SILVER,
    mirrorX: true,
    rings: [
      { z: 0.12, rx: 0.072, ry: 0.072, cy: 0.5 },
      { z: 0.26, rx: 0.062, ry: 0.062, cy: 0.5 },
      { z: 0.3, rx: 0.046, ry: 0.046, cy: 0.5 },
    ],
  },
  // The front nozzle, facing the street.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: SILVER,
    rings: [
      { z: -0.1, rx: 0.066, ry: 0.066, cx: 0.52 },
      { z: -0.26, rx: 0.058, ry: 0.058, cx: 0.52 },
      { z: -0.3, rx: 0.042, ry: 0.042, cx: 0.52 },
    ],
  },
];

/** The hydrant mesh: one unit tall, standing on z = 0, painted per part. */
export function hydrantMesh(): AircraftMesh {
  return detailedMesh(HYDRANT_PARTS, 0.012);
}

export interface HydrantPlacement {
  lat: number;
  lon: number;
  headingDeg: number;
  altitudeMetres?: number;
}

/**
 * Where one hydrant's body goes.
 *
 * The same `T * R * S` a car uses, with the hydrant's HEIGHT as the scale: the
 * mesh is one unit tall, so the matrix is the whole of "make it 0.9 m".
 */
export function hydrantModelMatrix(placement: HydrantPlacement): Mat4 {
  return vehicleModelMatrix({
    lat: placement.lat,
    lon: placement.lon,
    headingDeg: placement.headingDeg,
    lengthMetres: HYDRANT_HEIGHT_M,
    altitudeMetres: placement.altitudeMetres,
  } satisfies VehiclePlacement);
}

/**
 * A hydrant's yaw, from its own id.
 *
 * Real hydrants face their nozzles at the street, and a row of them all turned
 * the same way reads as a fence. The id is stable (it is the OSM node), so a
 * hydrant does not spin when the road is re-read.
 */
export function hydrantHeading(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 360;
}

/**
 * The hydrants on this road that are still standing.
 *
 * A knocked one is left to the sprite layer on purpose: the page's own physics
 * has taken its body somewhere (`propPoses`) or, from a build without physics,
 * it lies over at its kerb — and a mesh drawn upright under a sprite that says
 * the prop is down is two answers to one question. Silent for every other kind:
 * this module draws hydrants, and the rest of the street is a symbol layer.
 */
export function hydrantsFor(
  furniture: readonly StreetFurniture[],
  knocked: ReadonlySet<string>,
): StreetFurniture[] {
  return furniture.filter((item) => item.kind === 'fire_hydrant' && !knocked.has(item.id));
}
