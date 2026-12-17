/**
 * The USS Arizona, as a mesh.
 *
 * The drive page's one landmark and the only thing it draws that nobody drives,
 * shoots or knocks over: a Pennsylvania-class battleship moored in Tempe Town
 * Lake (`battleship.ts` holds her berth). Sketchfab and similar are not an
 * import path for this page — its models are typed arrays built at load — so she
 * is lofted here in the same language as the hydrant and the monsters: rings for
 * everything round, boxes for plates and houses, one palette per part.
 *
 * Her own numbers, in metres, are the model's numbers: 185.4 m long, 29.6 m
 * beam, a 1941 silhouette — four triple 14-inch turrets in two superfiring
 * pairs, the tripod foremast, two funnels, twelve 5-inch casemates, the boat
 * cranes aft. The mesh is built in units of her LENGTH (1.0 bow to stern) and
 * scaled by `ussArizonaModelMatrix`, which is the same `T * R * S` every car on
 * the page uses; z = 0 is her waterline, so the matrix's altitude is the lake's
 * surface and the hull's lower half is simply under it.
 */
import type { AircraftMesh, Mat4, MeshShape } from '../world-view/aircraft-model';
import { detailedMesh } from '../world-view/aircraft-model';
import type { VehiclePlacement } from './vehicle-model';
import { vehicleModelMatrix } from './vehicle-model';
import {
  USS_ARIZONA_BERTH,
  USS_ARIZONA_DRAW_DEEPER_M,
  USS_ARIZONA_LENGTH_M,
  ussArizonaMotion,
} from './battleship';

/**
 * Her paint, 1941: Measure 1 dark grey, a linoleum weather deck, near-black
 * funnel caps.
 *
 * A hull that takes the light like the grey of a road is the one way a 185 m
 * ship disappears into a city: the deck is deliberately browner and the
 * superstructure lighter than the hull, so the silhouette has three values in it
 * at a hundred metres.
 */
const HULL: readonly [number, number, number] = [96, 104, 112];
const DECK: readonly [number, number, number] = [122, 94, 74];
const HOUSE: readonly [number, number, number] = [134, 142, 150];
const TURRET: readonly [number, number, number] = [120, 128, 136];
const FUNNEL: readonly [number, number, number] = [76, 82, 90];
const CAP: readonly [number, number, number] = [30, 32, 36];
const BOAT: readonly [number, number, number] = [168, 172, 176];
const MAST: readonly [number, number, number] = [92, 98, 104];

/** Her hull's plan and flare: half-beam by half-length, at a height. */
const HULL_RINGS = [
  // The keel is narrow and the sides flare out to the deck, which is what makes
  // a hull a hull rather than a box floating on its corner.
  { z: -0.044, rx: 0.050, ry: 0.428 },
  { z: -0.030, rx: 0.068, ry: 0.468 },
  { z: -0.010, rx: 0.077, ry: 0.491 },
  { z: 0.010, rx: 0.0793, ry: 0.498 },
  { z: 0.026, rx: 0.0798, ry: 0.5 },
  { z: 0.030, rx: 0.0798, ry: 0.5 },
];

/** A main turret's gunhouse, barbette and three barrels, at an aft/fore station. */
function mainTurret(y: number, deckZ: number, facing: 1 | -1): MeshShape[] {
  const base = deckZ + 0.001;
  const top = base + 0.02;
  const barrelZ = base + 0.01;
  const muzzle = y + facing * 0.13;
  const breech = y + facing * 0.022;
  return [
    // The barbette, the fixed ring the gunhouse turns on.
    {
      shape: 'loft',
      segments: 14,
      rgb: TURRET,
      rings: [
        { z: base - 0.006, rx: 0.031, ry: 0.034, cy: y },
        { z: base + 0.004, rx: 0.031, ry: 0.034, cy: y },
      ],
    },
    // The gunhouse: a flat-faced box, which is what a turret is.
    {
      shape: 'box',
      center: [0, y, (base + top) / 2],
      size: [0.062, 0.05, 0.02],
      bevel: 0.003,
      rgb: TURRET,
    },
    // Three 14-inch barrels, 0.55 m radius, spaced 3 m apart.
    ...[ -0.0165, 0, 0.0165 ].map(
      (x): MeshShape => ({
        shape: 'loft',
        axis: 'y',
        segments: 8,
        rgb: MAST,
        rings: [
          { z: breech, rx: 0.0032, ry: 0.0032, cx: barrelZ, cy: x },
          { z: breech + facing * 0.02, rx: 0.0024, ry: 0.0024, cx: barrelZ, cy: x },
          { z: muzzle, rx: 0.0019, ry: 0.0019, cx: barrelZ, cy: x },
        ],
      }),
    ),
  ];
}

/** One 5-inch casemate gun, protruding from the hull's side. */
function casemateGun(y: number, side: 1 | -1): MeshShape {
  return {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    mirrorX: side === -1,
    rgb: MAST,
    rings: [
      { z: 0.07, rx: 0.005, ry: 0.005, cx: y, cy: 0.02 },
      { z: 0.083, rx: 0.0039, ry: 0.0039, cx: y, cy: 0.02 },
    ],
  };
}

/** One funnel: an oval stack, raked aft, with a dark cap. */
function funnel(y: number): MeshShape[] {
  return [
    {
      shape: 'loft',
      segments: 14,
      rgb: FUNNEL,
      rings: [
        { z: 0.08, rx: 0.017, ry: 0.025, cy: y },
        { z: 0.118, rx: 0.016, ry: 0.024, cy: y + 0.003 },
        { z: 0.15, rx: 0.0145, ry: 0.0225, cy: y + 0.006 },
      ],
    },
    {
      shape: 'box',
      center: [0, y + 0.006, 0.151],
      size: [0.029, 0.045, 0.004],
      bevel: 0.001,
      rgb: CAP,
    },
  ];
}

/**
 * One mast's leg: a tapered tube whose top has drifted, so a tripod leans.
 */
function mastLeg(
  topZ: number,
  radius: number,
  fromY: number,
  toY: number,
  baseZ = 0.09,
): MeshShape {
  return {
    shape: 'loft',
    segments: 6,
    rgb: MAST,
    rings: [
      { z: baseZ, rx: radius, ry: radius, cy: fromY },
      { z: topZ, rx: radius * 0.45, ry: radius * 0.45, cy: toY },
    ],
  };
}

const USS_ARIZONA_PARTS: readonly MeshShape[] = [
  // The hull itself: one vertical loft, so her plan is an ellipse the waterline
  // cuts and her sides flare from the keel to the deck.
  { shape: 'loft', segments: 24, rgb: HULL, rings: HULL_RINGS },
  // The weather deck, a shade proud of the hull so its edge is a bulwark rather
  // than a hairline, and browner than the grey around it.
  {
    shape: 'loft',
    segments: 24,
    rgb: DECK,
    rings: [
      { z: 0.0285, rx: 0.0788, ry: 0.4943 },
      { z: 0.0335, rx: 0.0795, ry: 0.4975 },
    ],
  },

  // A turret 1, B turret 2, and their two aft sisters, superfiring in pairs.
  ...mainTurret(-0.33, 0.0335, -1),
  ...mainTurret(-0.245, 0.0535, -1),
  ...mainTurret(0.225, 0.0535, 1),
  ...mainTurret(0.31, 0.0335, 1),

  // The forward tower: the armoured conning tower inside a bridge that steps out
  // over it, which is the shape a person recognises from the memorial's photographs.
  {
    shape: 'box',
    center: [0, -0.095, 0.058],
    size: [0.064, 0.104, 0.049],
    bevel: 0.004,
    rgb: HOUSE,
  },
  {
    shape: 'box',
    center: [0, -0.115, 0.0815],
    size: [0.09, 0.066, 0.008],
    bevel: 0.002,
    rgb: HOUSE,
  },
  {
    shape: 'box',
    center: [0, -0.118, 0.0955],
    size: [0.052, 0.042, 0.021],
    bevel: 0.003,
    rgb: HOUSE,
  },
  // The conning tower, the one round thing in the forward tower.
  {
    shape: 'loft',
    segments: 12,
    rgb: HOUSE,
    rings: [
      { z: 0.096, rx: 0.017, ry: 0.015, cy: -0.082 },
      { z: 0.15, rx: 0.009, ry: 0.008, cy: -0.082 },
    ],
  },
  // The tripod foremast: the mast itself and the two legs that make it a tripod.
  mastLeg(0.24, 0.0042, -0.055, -0.055, 0.1),
  mastLeg(0.175, 0.0022, -0.076, -0.06, 0.085),
  mastLeg(0.175, 0.0022, -0.034, -0.06, 0.085),
  // Its fighting top and yardarm.
  {
    shape: 'box',
    center: [0, -0.055, 0.222],
    size: [0.02, 0.02, 0.005],
    bevel: 0.001,
    rgb: MAST,
  },
  {
    shape: 'box',
    center: [0, -0.055, 0.186],
    size: [0.076, 0.003, 0.003],
    bevel: 0.0008,
    rgb: MAST,
  },

  // Two funnels, close together amidships — her 1930s refit trunked them into
  // this pair, and that silhouette is what separates her from her sister ship.
  ...funnel(0.0),
  ...funnel(0.07),

  // The mainmast aft of the funnels.
  mastLeg(0.198, 0.0048, 0.165, 0.16, 0.09),
  {
    shape: 'box',
    center: [0, 0.162, 0.203],
    size: [0.015, 0.015, 0.004],
    bevel: 0.001,
    rgb: MAST,
  },
  {
    shape: 'box',
    center: [0, 0.162, 0.165],
    size: [0.05, 0.003, 0.003],
    bevel: 0.0008,
    rgb: MAST,
  },

  // The after deckhouse, between the funnels and turret 3.
  {
    shape: 'box',
    center: [0, 0.178, 0.05],
    size: [0.05, 0.06, 0.03],
    bevel: 0.003,
    rgb: HOUSE,
  },

  // Twelve 5-inch casemate guns, six to a side, along the hull's upper strake.
  ...[-0.16, -0.105, -0.05, 0.005, 0.06, 0.115].map((y) => casemateGun(y, 1)),
  ...[-0.16, -0.105, -0.05, 0.005, 0.06, 0.115].map((y) => casemateGun(y, -1)),

  // Three of her boats on their cradles beside the funnels, and the two cranes
  // that lifted them — the busy midships deck that reads as a battleship at 80 m.
  ...[0.02, 0.105].map(
    (y): MeshShape => ({
      shape: 'box',
      center: [0.045, y, 0.0395],
      size: [0.018, 0.046, 0.012],
      bevel: 0.003,
      rgb: BOAT,
    }),
  ),
  ...[0.02, 0.105].map(
    (y): MeshShape => ({
      shape: 'box',
      center: [-0.045, y, 0.0395],
      size: [0.018, 0.046, 0.012],
      bevel: 0.003,
      rgb: BOAT,
    }),
  ),
  {
    shape: 'loft',
    segments: 6,
    rgb: MAST,
    rings: [
      { z: 0.042, rx: 0.0035, ry: 0.0035, cx: 0.03, cy: 0.19 },
      { z: 0.075, rx: 0.0022, ry: 0.0022, cx: 0.032, cy: 0.232 },
    ],
  },
  {
    shape: 'loft',
    segments: 6,
    rgb: MAST,
    rings: [
      { z: 0.042, rx: 0.0035, ry: 0.0035, cx: -0.03, cy: 0.19 },
      { z: 0.075, rx: 0.0022, ry: 0.0022, cx: -0.032, cy: 0.232 },
    ],
  },
];

/** Her mesh: one unit long, bow at -y, waterline at z = 0. */
export function ussArizonaMesh(): AircraftMesh {
  // A 1.6 mm bevel in model units is 0.3 m at her size: enough to catch a deck
  // edge, not enough to round her turrets into pillows.
  return detailedMesh(USS_ARIZONA_PARTS, 0.0016);
}

/**
 * Where her model goes: the berth, her heading, her length and the water's own
 * height — at the moment `elapsedMs` names.
 *
 * The altitude is the call's, because z = 0 in a custom layer is SEA LEVEL and a
 * ship drawn there would be a hull buried 355 m under Tempe. The caller passes
 * the ground the map draws under her — the lake surface — exactly as it does for
 * a car's wheels; `USS_ARIZONA_DRAW_DEEPER_M` then puts the waterline in the
 * water rather than on it, and `ussArizonaMotion` swings her on her cable.
 */
export function ussArizonaModelMatrix(altitudeMetres: number, elapsedMs = 0): Mat4 {
  const motion = ussArizonaMotion(elapsedMs);
  return vehicleModelMatrix({
    lat: USS_ARIZONA_BERTH.lat,
    lon: USS_ARIZONA_BERTH.lon,
    headingDeg: motion.headingDeg,
    lengthMetres: USS_ARIZONA_LENGTH_M,
    altitudeMetres: Math.max(0, altitudeMetres) - USS_ARIZONA_DRAW_DEEPER_M,
    rollDeg: motion.rollDeg,
  } satisfies VehiclePlacement);
}
