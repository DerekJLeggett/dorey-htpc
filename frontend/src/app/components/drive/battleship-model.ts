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
 * cranes aft, her hull number 39 on both bows, and both anchor chains out
 * through the hawse pipes. The mesh is built in units of her LENGTH (1.0 bow to
 * stern) and scaled by `ussArizonaModelMatrix`, which is the same `T * R * S`
 * every car on the page uses; z = 0 is her waterline, so the matrix's altitude
 * is the lake's surface and the hull's lower half is simply under it.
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
/** The painted hull number, pale grey on the dark bow. */
const HULL_NUMBER: readonly [number, number, number] = [214, 220, 226];
/** Anchor chains, hawse pipes and the iron fittings around them. */
const IRON: readonly [number, number, number] = [48, 52, 58];
/** The dark boot-topping band at the waterline. */
const BOOT: readonly [number, number, number] = [40, 44, 50];
/** Searchlight drums and bare steel fittings. */
const STEEL: readonly [number, number, number] = [164, 172, 180];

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

/**
 * The hull's half-beam at a length station y: its own ellipse in plan, so
 * anything painted or hung on her side sits on the hull and not in the air.
 */
function hullHalfBeam(y: number): number {
  const ry = 0.5;
  const rx = 0.0798;
  const t = Math.max(0, 1 - (y / ry) ** 2);
  return rx * Math.sqrt(t);
}

/** One painted hull number, "39", on a bow — both sides carry it. */
function hullNumberOnSide(side: 1 | -1): MeshShape[] {
  const depth = 0.0007;
  const width = 0.0062;
  const height = 0.0135;
  const stroke = 0.0014;
  const zc = 0.0225;
  // Both sides read "39" from outside: on the port side the bow is to the
  // viewer's right, so the digits swap ends there.
  const positions = side === 1 ? [-0.424, -0.416] : [-0.416, -0.424];
  const digits: { y: number; segments: string[] }[] = [
    {
      y: positions[0],
      segments: ['top', 'upper-right', 'middle', 'lower-right', 'bottom'],
    },
    {
      y: positions[1],
      segments: ['top', 'upper-left', 'upper-right', 'middle', 'lower-right', 'bottom'],
    },
  ];
  const parts: MeshShape[] = [];
  for (const digit of digits) {
    for (const segment of digit.segments) {
      let y = digit.y;
      let z = zc;
      let sy = stroke;
      let sz = stroke;
      if (segment === 'top') {
        z = zc + height / 2 - stroke / 2;
      } else if (segment === 'bottom') {
        z = zc - height / 2 + stroke / 2;
      } else if (segment !== 'middle') {
        y =
          digit.y +
          (segment.endsWith('left') ? -(width / 2 - stroke / 2) : width / 2 - stroke / 2);
        z = zc + (segment.startsWith('upper') ? height / 4 : -height / 4);
        sz = height / 2 - stroke;
      }
      if (segment === 'top' || segment === 'bottom' || segment === 'middle') {
        sy = width;
      }
      parts.push({
        shape: 'box',
        center: [side * (hullHalfBeam(y) + depth / 2 + 0.0002), y, z],
        size: [depth, sy, sz],
        bevel: 0.0002,
        rgb: HULL_NUMBER,
      });
    }
  }
  return parts;
}

/** A main turret's gunhouse, barbette and three barrels, at an aft/fore station. */
function mainTurret(y: number, deckZ: number, facing: 1 | -1): MeshShape[] {
  const base = deckZ + 0.001;
  const top = base + 0.02;
  const barrelZ = base + 0.01;
  const muzzle = y + facing * 0.13;
  const breech = y + facing * 0.022;
  const sleeve = breech + facing * 0.026;
  const barrels = [-0.0165, 0, 0.0165].flatMap((x): MeshShape[] => [
    {
      shape: 'loft',
      axis: 'y',
      segments: 8,
      rgb: MAST,
      rings: [
        { z: breech, rx: 0.0032, ry: 0.0032, cx: barrelZ, cy: x },
        { z: breech + facing * 0.02, rx: 0.0024, ry: 0.0024, cx: barrelZ, cy: x },
        { z: muzzle, rx: 0.0019, ry: 0.0019, cx: barrelZ, cy: x },
      ],
    },
    // The blast bag around each 14-inch root, darker than the barrel.
    {
      shape: 'loft',
      axis: 'y',
      segments: 8,
      rgb: CAP,
      rings: [
        { z: breech, rx: 0.0042, ry: 0.0042, cx: barrelZ, cy: x },
        { z: sleeve, rx: 0.0034, ry: 0.0034, cx: barrelZ, cy: x },
      ],
    },
  ]);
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
    // The rangefinder hoods on the gunhouse flanks: the protruding "ears" that
    // make a 14-inch turret read as Arizona's rather than as a plain box.
    {
      shape: 'box',
      center: [0.036, y - facing * 0.004, base + 0.014],
      size: [0.009, 0.016, 0.007],
      bevel: 0.002,
      rgb: TURRET,
    },
    {
      shape: 'box',
      center: [-0.036, y - facing * 0.004, base + 0.014],
      size: [0.009, 0.016, 0.007],
      bevel: 0.002,
      rgb: TURRET,
    },
    // The roof hatch and its low rim.
    {
      shape: 'box',
      center: [0, y, top + 0.001],
      size: [0.016, 0.014, 0.002],
      bevel: 0.0008,
      rgb: MAST,
    },
    ...barrels,
  ];
}

/** One 5-inch casemate gun, with its shield plate on the hull side. */
function casemateGun(y: number, side: 1 | -1): MeshShape[] {
  const surface = hullHalfBeam(y);
  return [
    {
      shape: 'loft',
      axis: 'x',
      segments: 8,
      mirrorX: side === -1,
      rgb: MAST,
      rings: [
        { z: 0.07, rx: 0.005, ry: 0.005, cx: y, cy: 0.02 },
        { z: 0.083, rx: 0.0039, ry: 0.0039, cx: y, cy: 0.02 },
      ],
    },
    {
      shape: 'box',
      center: [side * (surface + 0.0006), y, 0.02],
      size: [0.0014, 0.013, 0.010],
      bevel: 0.0008,
      rgb: TURRET,
    },
  ];
}

/** One funnel: an oval stack, raked aft, with a dark cap, band and steam pipe. */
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
    // The dark identification band around the stack.
    {
      shape: 'loft',
      segments: 14,
      rgb: CAP,
      rings: [
        { z: 0.13, rx: 0.0153, ry: 0.0234, cy: y + 0.0046 },
        { z: 0.135, rx: 0.0152, ry: 0.0233, cy: y + 0.0048 },
      ],
    },
    // The steam pipe running up the funnel's flank.
    {
      shape: 'loft',
      segments: 6,
      rgb: MAST,
      rings: [
        { z: 0.086, rx: 0.0016, ry: 0.0016, cx: 0.014, cy: y + 0.014 },
        { z: 0.148, rx: 0.0012, ry: 0.0012, cx: 0.012, cy: y + 0.012 },
      ],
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

/** A thin stay or halyard between two points on the ship. */
function riggingWire(
  fromY: number,
  fromZ: number,
  toY: number,
  toZ: number,
  radius = 0.00045,
): MeshShape {
  return {
    shape: 'loft',
    segments: 5,
    rgb: MAST,
    rings: [
      { z: fromZ, rx: radius, ry: radius, cy: fromY },
      { z: toZ, rx: radius * 0.8, ry: radius * 0.8, cy: toY },
    ],
  };
}

/** The two anchor chains, out through the hawse pipes and down into the lake. */
function anchorChain(side: 1 | -1): MeshShape[] {
  const parts: MeshShape[] = [];
  const startY = -0.452;
  const startZ = 0.0245;
  const startX = hullHalfBeam(startY);
  // The dark hawse pipe lip on the bow.
  parts.push({
    shape: 'loft',
    axis: 'x',
    segments: 8,
    mirrorX: side === -1,
    rgb: IRON,
    rings: [
      { z: startX - 0.0012, rx: 0.0042, ry: 0.0032, cx: startY, cy: startZ },
      { z: startX + 0.0016, rx: 0.0038, ry: 0.0028, cx: startY, cy: startZ },
    ],
  });
  const links = 11;
  for (let index = 0; index < links; index += 1) {
    const t = (index + 0.5) / links;
    const y = startY - 0.034 * t;
    const x = hullHalfBeam(y) + 0.0018 + 0.0025 * t;
    const z = startZ - 0.018 * t;
    const tall = index % 2 === 0;
    parts.push({
      shape: 'box',
      center: [side * x, y, z],
      size: [0.0011, tall ? 0.0011 : 0.0027, tall ? 0.0027 : 0.0011],
      bevel: 0.0003,
      rgb: IRON,
    });
  }
  return parts;
}

/** The row of dark scuttles along each side of the hull. */
function portholes(): MeshShape[] {
  const parts: MeshShape[] = [];
  const stations = [
    -0.32, -0.275, -0.23, -0.185, -0.14, -0.095, -0.05, -0.005, 0.04, 0.085, 0.13, 0.175,
    0.22, 0.265, 0.31,
  ];
  for (const side of [1, -1] as const) {
    for (const y of stations) {
      parts.push({
        shape: 'box',
        center: [side * (hullHalfBeam(y) + 0.00035), y, 0.0285],
        size: [0.0007, 0.0022, 0.0022],
        bevel: 0.0002,
        rgb: CAP,
      });
    }
  }
  return parts;
}

/** The forecastle and quarterdeck fittings: breakwater, windlass, capstans, bollards. */
function deckFittings(): MeshShape[] {
  const parts: MeshShape[] = [
    // The breakwater across the forecastle.
    {
      shape: 'box',
      center: [0, -0.447, 0.0365],
      size: [0.045, 0.003, 0.006],
      bevel: 0.001,
      rgb: HOUSE,
    },
    // The anchor windlass abaft it.
    {
      shape: 'box',
      center: [0, -0.425, 0.037],
      size: [0.024, 0.014, 0.007],
      bevel: 0.002,
      rgb: MAST,
    },
    // A deck hatch amidships.
    {
      shape: 'box',
      center: [0, 0.13, 0.0345],
      size: [0.016, 0.012, 0.002],
      bevel: 0.0006,
      rgb: CAP,
    },
  ];
  for (const x of [-0.010, 0.010]) {
    parts.push({
      shape: 'loft',
      segments: 8,
      rgb: MAST,
      rings: [
        { z: 0.034, rx: 0.0032, ry: 0.0032, cx: x, cy: -0.430 },
        { z: 0.042, rx: 0.0027, ry: 0.0027, cx: x, cy: -0.430 },
      ],
    });
  }
  for (const y of [-0.405, 0.415]) {
    for (const x of [-0.02, 0.02]) {
      parts.push({
        shape: 'box',
        center: [x, y, 0.037],
        size: [0.004, 0.004, 0.006],
        bevel: 0.001,
        rgb: MAST,
      });
    }
  }
  for (const x of [-0.012, 0.012]) {
    parts.push({
      shape: 'loft',
      segments: 8,
      rgb: MAST,
      rings: [
        { z: 0.034, rx: 0.0032, ry: 0.0032, cx: x, cy: 0.435 },
        { z: 0.042, rx: 0.0027, ry: 0.0027, cx: x, cy: 0.435 },
      ],
    });
  }
  return parts;
}

const USS_ARIZONA_PARTS: readonly MeshShape[] = [
  // The hull itself: one vertical loft, so her plan is an ellipse the waterline
  // cuts and her sides flare from the keel to the deck.
  { shape: 'loft', segments: 24, rgb: HULL, rings: HULL_RINGS },
  // The dark boot-topping band at the waterline, a shade proud of the hull.
  {
    shape: 'loft',
    segments: 24,
    rgb: BOOT,
    rings: [
      { z: 0.0095, rx: 0.0797, ry: 0.4983 },
      { z: 0.015, rx: 0.07985, ry: 0.499 },
    ],
  },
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

  // Her number on both bows and the scuttles along each side.
  ...hullNumberOnSide(1),
  ...hullNumberOnSide(-1),
  ...portholes(),

  // Both anchor chains, out and down into the lake.
  ...anchorChain(1),
  ...anchorChain(-1),

  // Forecastle and quarterdeck fittings.
  ...deckFittings(),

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
  // The pilot-house and bridge windows: a dark stripe front and both sides.
  {
    shape: 'box',
    center: [0, -0.1475, 0.063],
    size: [0.05, 0.001, 0.0035],
    bevel: 0.0003,
    rgb: CAP,
  },
  {
    shape: 'box',
    center: [0, -0.1395, 0.098],
    size: [0.038, 0.001, 0.004],
    bevel: 0.0003,
    rgb: CAP,
  },
  {
    shape: 'box',
    center: [0.0262, -0.118, 0.098],
    size: [0.001, 0.028, 0.004],
    bevel: 0.0003,
    rgb: CAP,
  },
  {
    shape: 'box',
    center: [-0.0262, -0.118, 0.098],
    size: [0.001, 0.028, 0.004],
    bevel: 0.0003,
    rgb: CAP,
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
  // The signal platform around it and the fire-control director on top.
  {
    shape: 'box',
    center: [0, -0.082, 0.109],
    size: [0.058, 0.04, 0.003],
    bevel: 0.0008,
    rgb: MAST,
  },
  {
    shape: 'box',
    center: [0, -0.086, 0.118],
    size: [0.018, 0.018, 0.012],
    bevel: 0.002,
    rgb: HOUSE,
  },
  {
    shape: 'box',
    center: [0, -0.086, 0.125],
    size: [0.038, 0.005, 0.004],
    bevel: 0.001,
    rgb: MAST,
  },
  // The tripod foremast: the mast itself and the two legs that make it a tripod.
  mastLeg(0.24, 0.0042, -0.055, -0.055, 0.1),
  mastLeg(0.175, 0.0022, -0.076, -0.06, 0.085),
  mastLeg(0.175, 0.0022, -0.034, -0.06, 0.085),
  // Cross-braces between the tripod legs.
  {
    shape: 'box',
    center: [0, -0.058, 0.135],
    size: [0.002, 0.02, 0.002],
    bevel: 0.0006,
    rgb: MAST,
  },
  {
    shape: 'box',
    center: [0, -0.061, 0.158],
    size: [0.002, 0.017, 0.002],
    bevel: 0.0006,
    rgb: MAST,
  },
  // Its fighting top, yardarm, topmast and the fire-control rangefinder aloft.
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
  {
    shape: 'box',
    center: [0, -0.055, 0.247],
    size: [0.018, 0.016, 0.008],
    bevel: 0.002,
    rgb: HOUSE,
  },
  {
    shape: 'box',
    center: [0, -0.055, 0.252],
    size: [0.034, 0.005, 0.004],
    bevel: 0.001,
    rgb: MAST,
  },
  mastLeg(0.29, 0.0016, -0.055, -0.055, 0.24),

  // Two funnels, close together amidships — her 1930s refit trunked them into
  // this pair, and that silhouette is what separates her from her sister ship.
  ...funnel(0.0),
  ...funnel(0.07),
  // The searchlight platform in the gap between the funnels.
  {
    shape: 'box',
    center: [0, 0.035, 0.098],
    size: [0.07, 0.014, 0.0025],
    bevel: 0.0008,
    rgb: MAST,
  },
  ...[ -0.03, 0.03 ].map(
    (x): MeshShape => ({
      shape: 'loft',
      segments: 8,
      rgb: STEEL,
      rings: [
        { z: 0.1015, rx: 0.0055, ry: 0.0055, cx: x, cy: 0.035 },
        { z: 0.114, rx: 0.0055, ry: 0.0055, cx: x, cy: 0.035 },
      ],
    }),
  ),

  // The mainmast aft of the funnels, with its platform, gaff and topmast.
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
  {
    shape: 'box',
    center: [0, 0.162, 0.171],
    size: [0.03, 0.02, 0.002],
    bevel: 0.0006,
    rgb: MAST,
  },
  mastLeg(0.232, 0.0016, 0.162, 0.162, 0.198),
  riggingWire(0.162, 0.16, 0.23, 0.13, 0.0015),

  // The standing rigging between the masts, bow and stern.
  riggingWire(-0.055, 0.225, -0.46, 0.038),
  riggingWire(-0.055, 0.225, 0.16, 0.19),
  riggingWire(0.16, 0.19, 0.46, 0.06),

  // The after deckhouse, between the funnels and turret 3.
  {
    shape: 'box',
    center: [0, 0.178, 0.05],
    size: [0.05, 0.06, 0.03],
    bevel: 0.003,
    rgb: HOUSE,
  },

  // Twelve 5-inch casemate guns, six to a side, along the hull's upper strake.
  ...[-0.16, -0.105, -0.05, 0.005, 0.06, 0.115].flatMap((y) => casemateGun(y, 1)),
  ...[-0.16, -0.105, -0.05, 0.005, 0.06, 0.115].flatMap((y) => casemateGun(y, -1)),

  // Four cowl ventilators on the boat deck.
  ...[
    [-0.048, -0.03],
    [0.048, -0.03],
    [-0.048, 0.06],
    [0.048, 0.06],
  ].map(
    ([x, y]): MeshShape => ({
      shape: 'loft',
      segments: 8,
      rgb: HOUSE,
      rings: [
        { z: 0.0335, rx: 0.0046, ry: 0.0046, cx: x, cy: y },
        { z: 0.05, rx: 0.0042, ry: 0.0042, cx: x, cy: y },
        { z: 0.054, rx: 0.0052, ry: 0.0052, cx: x, cy: y },
      ],
    }),
  ),

  // Her boats on their cradles beside the funnels, the davits beside them, and
  // the two cranes that lifted them — the busy midships deck that reads as a
  // battleship at 80 m.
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
  ...[
    [-1, 0.0],
    [-1, 0.045],
    [-1, 0.085],
    [-1, 0.13],
    [1, 0.0],
    [1, 0.045],
    [1, 0.085],
    [1, 0.13],
  ].map(
    ([side, y]): MeshShape => ({
      shape: 'loft',
      segments: 5,
      rgb: MAST,
      rings: [
        { z: 0.034, rx: 0.0015, ry: 0.0015, cx: side * 0.058, cy: y },
        { z: 0.052, rx: 0.0011, ry: 0.0011, cx: side * 0.06, cy: y - 0.006 },
      ],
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

  // Her jackstaff forward and ensign staff aft.
  mastLeg(0.065, 0.0012, -0.482, -0.482, 0.0335),
  mastLeg(0.08, 0.0012, 0.475, 0.475, 0.0335),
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
