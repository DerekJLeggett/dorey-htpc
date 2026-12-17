/**
 * The room's foe, drawn: the monster of the city whose street the room is
 * racing on.
 *
 * The room decides everything that matters (`host/room.mjs`): which city raises
 * which monster, where it patrols, when it spits, how much paint it has left.
 * This module is the drawing half, kept out of the component for the reason
 * `paintball-model` is — a mesh and a matrix are data a test can check, while
 * the component owns the GL program, the buffers and the clock.
 *
 * Three faces, one fight. Phoenix raises its fire bird, Tokyo raises Godzilla
 * and New York raises King Kong, and the room reports which as the row's id, so
 * a page that knows the id draws the city's monster and a page that does not
 * still draws a flier over the street.
 *
 * They are built here and not borrowed from the aeroplane mesh on purpose: the
 * room has to describe the foe to a page that has never heard of it (one extra
 * `fly` row), but a page that DOES know about it should not draw a Cessna. A
 * bird has wings that beat from the shoulder; a kaiju and a giant ape stand on
 * the road, so their models are built with their feet at z = 0 and their meshes
 * are sized by HEIGHT rather than by wingspan.
 *
 * Units are the model's own size in metres (the wingspan for the bird, the
 * height for the walkers), nose at -y, exactly like the aeroplane in
 * `world-view/aircraft-model`.
 *
 * The shapes are LOFTS rather than boxes, and that is the difference between a
 * monster and a stack of crates. An animal is round: its torso swells at the
 * chest and tapers at the hips, its tail is a cone that droops, its neck is a
 * tube that bends forward, and its plates stand off a spine. A chamfered box can
 * do none of those without a visible step at every joint, so the body is a ring
 * per change of width, the way the car's saloon is a real mesh rather than five
 * crates with wheels. Each part also carries a palette entry — hide, belly,
 * plates, horn, eye — because one `uColor` can only ever make a monster one
 * colour, and a kaiju that is a single flat green is a toy.
 */
import type { AircraftMesh, Mat4, MeshShape, Rgb255 } from '../world-view/aircraft-model';
import {
  aircraftModelMatrix,
  detailedMesh,
  mat4Identity,
  mat4Multiply,
  mat4RotationX,
  mat4RotationY,
  mat4RotationZ,
  mat4Scale,
} from '../world-view/aircraft-model';
import { bossFootfall, bossLegDegrees, bossStride, type BossStride } from './boss-stride';

export { bossFootfall, bossLegDegrees, bossStride };
export type { BossStride };

/** The monsters a room can raise. */
export type BossKind = 'phoenix' | 'godzilla' | 'kong';

const BOSS_KINDS: readonly BossKind[] = ['phoenix', 'godzilla', 'kong'];

/**
 * Which monster a `players` row is, or null when it is a person.
 *
 * The wire's one marker: a row whose id is one of these is the foe, not a
 * driver. The room gives its monster the city's own id (`phoenix`, `godzilla`,
 * `kong`), so the id is the whole contract — no extra field for an old page to
 * fail to read, and a page that does not know the id still draws it as a flier.
 */
export function bossKindOf(id: string | null | undefined): BossKind | null {
  return BOSS_KINDS.includes(id as BossKind) ? (id as BossKind) : null;
}

export function isBossId(id: string | null | undefined): id is BossKind {
  return bossKindOf(id) !== null;
}

type Rgb = [number, number, number];

interface BossProfile {
  name: string;
  /** The boss bar's emblem. */
  mark: string;
  /** What the model is drawn at, in metres: wingspan for the bird, height for a walker. */
  sizeMetres: number;
  body: Rgb;
  limb: Rgb;
}

const PROFILES: Record<BossKind, BossProfile> = {
  phoenix: { name: 'Phoenix', mark: '🔥', sizeMetres: 24, body: [232, 88, 16], limb: [251, 146, 24] },
  godzilla: { name: 'Godzilla', mark: '🦖', sizeMetres: 30, body: [64, 92, 66], limb: [82, 110, 76] },
  kong: { name: 'King Kong', mark: '🦍', sizeMetres: 26, body: [96, 66, 44], limb: [116, 82, 54] },
};

export function bossName(kind: BossKind): string {
  return PROFILES[kind].name;
}

export function bossMark(kind: BossKind): string {
  return PROFILES[kind].mark;
}

/**
 * How the monster is said out loud, where a name would read as something else:
 * "Phoenix is 30 metres away" sounds like the city, "the phoenix" does not.
 */
export function bossSpokenName(kind: BossKind): string {
  return kind === 'phoenix' ? 'the phoenix' : PROFILES[kind].name;
}

export function bossSizeMetres(kind: BossKind): number {
  return PROFILES[kind].sizeMetres;
}

function scaled(rgb: Rgb): Rgb {
  return rgb.map((channel) => channel / 255) as Rgb;
}

/** Ember for the body, flame for the wings: two tones, because one is a blob. */
export function bossBodyColor(kind: BossKind): Rgb {
  return scaled(PROFILES[kind].body);
}

export function bossLimbColor(kind: BossKind): Rgb {
  return scaled(PROFILES[kind].limb);
}

/**
 * The palette a monster's mesh carries, per part.
 *
 * The body and limb BULK stay the profile's colours (they are the boss bar's
 * emblem too, so a driver reads one animal in two places), while the belly,
 * plates, claws, beak and eye are their own entries — that is the whole reason
 * the mesh has a palette instead of a uniform.
 */
const HIDE: Record<BossKind, Rgb255> = {
  phoenix: [232, 88, 16],
  godzilla: [64, 92, 66],
  kong: [96, 66, 44],
};

const LIMB: Record<BossKind, Rgb255> = {
  phoenix: [251, 146, 24],
  godzilla: [82, 110, 76],
  kong: [116, 82, 54],
};

const BELLY: Record<BossKind, Rgb255> = {
  phoenix: [252, 186, 74],
  godzilla: [124, 138, 96],
  kong: [150, 112, 82],
};

const PLATE: Record<BossKind, Rgb255> = {
  phoenix: [252, 196, 96],
  godzilla: [206, 196, 164],
  kong: [72, 50, 34],
};

const BEAK: Rgb255 = [236, 190, 60];
const CLAW: Rgb255 = [214, 208, 188];
const EYE: Rgb255 = [232, 196, 72];

/**
 * Godzilla, standing on the road: feet at z = 0, the top of the head at 0.98.
 *
 * Legs, torso, neck, head, jaw, tail and dorsal plates. The belly is a loft of
 * its own, pushed just proud of the torso, because a reptile's underside is a
 * lighter slab and a palette entry cannot paint half a tube.
 *
 * The silhouette is Minus Zero's, approximated: an upright animal whose weight
 * is in the thighs and shoulders, a neck that carries the head FORWARD of the
 * hips, a long tail that comes down to the road behind it for balance, and a
 * row of jagged maple-leaf plates that runs from the skull to the end of the
 * tail — the plates are most of what makes a theropod read as THIS theropod.
 */
const GODZILLA_BODY: readonly MeshShape[] = [
  // The torso: hips, a deep chest, and shoulders that carry the head forward.
  // The legs and feet are NOT here: they have hip pivots of their own, because a
  // leg welded to the body can only rock with it (see `GODZILLA_LEGS`).
  {
    shape: 'loft',
    segments: 14,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.34, rx: 0.155, ry: 0.13 },
      { z: 0.48, rx: 0.205, ry: 0.158 },
      { z: 0.62, rx: 0.225, ry: 0.162 },
      { z: 0.74, rx: 0.195, ry: 0.142 },
      { z: 0.83, rx: 0.15, ry: 0.115 },
    ],
  },
  // The belly slab, proud of the chest.
  {
    shape: 'loft',
    segments: 12,
    rgb: BELLY.godzilla,
    rings: [
      { z: 0.36, rx: 0.085, ry: 0.045, cy: -0.105 },
      { z: 0.5, rx: 0.115, ry: 0.052, cy: -0.115 },
      { z: 0.64, rx: 0.11, ry: 0.048, cy: -0.108 },
      { z: 0.74, rx: 0.078, ry: 0.04, cy: -0.092 },
    ],
  },
  // The neck, leaning forward so the head is over the road, not the hips.
  {
    shape: 'loft',
    segments: 12,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.79, rx: 0.115, ry: 0.098, cy: -0.025 },
      { z: 0.87, rx: 0.095, ry: 0.086, cy: -0.055 },
      { z: 0.93, rx: 0.082, ry: 0.078, cy: -0.082 },
    ],
  },
  // The head, lofted front to back, with a heavy skull and a short snout.
  {
    shape: 'loft',
    axis: 'y',
    segments: 12,
    rgb: HIDE.godzilla,
    rings: [
      { z: -0.27, rx: 0.036, ry: 0.046, cx: 0.912 },
      { z: -0.19, rx: 0.058, ry: 0.072, cx: 0.945 },
      { z: -0.08, rx: 0.072, ry: 0.09, cx: 0.955 },
      { z: 0.04, rx: 0.07, ry: 0.085, cx: 0.945 },
      { z: 0.11, rx: 0.052, ry: 0.062, cx: 0.915 },
    ],
  },
  // The brow ridge, the one line that makes a reptile's face angry.
  { shape: 'box', center: [0, -0.2, 0.985], size: [0.15, 0.055, 0.028], rgb: PLATE.godzilla },
  // The jaw, set low and forward of the skull.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: BELLY.godzilla,
    rings: [
      { z: -0.31, rx: 0.03, ry: 0.052, cx: 0.876 },
      { z: -0.19, rx: 0.046, ry: 0.072, cx: 0.882 },
      { z: -0.1, rx: 0.05, ry: 0.078, cx: 0.888 },
    ],
  },
  // Teeth along the jaw line: four, because a mouth at this size is a shadow.
  { shape: 'box', center: [-0.046, -0.275, 0.906], size: [0.014, 0.022, 0.018], rgb: CLAW },
  { shape: 'box', center: [0.046, -0.275, 0.906], size: [0.014, 0.022, 0.018], rgb: CLAW },
  { shape: 'box', center: [-0.05, -0.22, 0.9], size: [0.012, 0.02, 0.016], rgb: CLAW },
  { shape: 'box', center: [0.05, -0.22, 0.9], size: [0.012, 0.02, 0.016], rgb: CLAW },
  // The tail: out of the HIPS at hip height and down to the road behind, which
  // is what keeps the animal standing up — a tail laid flat on the ground is a
  // second pair of legs.
  {
    shape: 'loft',
    axis: 'y',
    segments: 12,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.26, rx: 0.115, ry: 0.108, cx: 0.34 },
      { z: 0.42, rx: 0.095, ry: 0.086, cx: 0.3 },
      { z: 0.58, rx: 0.07, ry: 0.062, cx: 0.24 },
      { z: 0.72, rx: 0.045, ry: 0.04, cx: 0.17 },
      { z: 0.84, rx: 0.02, ry: 0.018, cx: 0.1 },
      { z: 0.9, rx: 0.01, ry: 0.009, cx: 0.07 },
    ],
  },
  // The dorsal plates: a jagged row from the skull to the tip of the tail,
  // biggest over the hips.
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.8, rx: 0.02, ry: 0.05, cy: 0.035 },
      { z: 0.88, rx: 0.012, ry: 0.034, cy: 0.045 },
      { z: 0.93, rx: 0.004, ry: 0.008, cy: 0.05 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.77, rx: 0.025, ry: 0.062, cy: 0.145 },
      { z: 0.87, rx: 0.015, ry: 0.042, cy: 0.16 },
      { z: 0.93, rx: 0.005, ry: 0.01, cy: 0.168 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.68, rx: 0.028, ry: 0.07, cy: 0.158 },
      { z: 0.8, rx: 0.017, ry: 0.046, cy: 0.172 },
      { z: 0.87, rx: 0.005, ry: 0.011, cy: 0.178 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.55, rx: 0.026, ry: 0.068, cy: 0.156 },
      { z: 0.66, rx: 0.016, ry: 0.044, cy: 0.17 },
      { z: 0.72, rx: 0.005, ry: 0.01, cy: 0.176 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.42, rx: 0.024, ry: 0.062, cy: 0.14 },
      { z: 0.51, rx: 0.014, ry: 0.04, cy: 0.152 },
      { z: 0.57, rx: 0.004, ry: 0.009, cy: 0.158 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.3, rx: 0.02, ry: 0.05, cy: 0.11 },
      { z: 0.37, rx: 0.012, ry: 0.032, cy: 0.122 },
      { z: 0.42, rx: 0.004, ry: 0.008, cy: 0.128 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.22, rx: 0.014, ry: 0.036, cy: 0.075 },
      { z: 0.27, rx: 0.008, ry: 0.022, cy: 0.085 },
      { z: 0.3, rx: 0.003, ry: 0.006, cy: 0.09 },
    ],
  },
  // The eyes, the only pair of parts that has to be exactly placed.
  { shape: 'box', center: [-0.05, -0.215, 0.95], size: [0.028, 0.028, 0.022], rgb: EYE },
  { shape: 'box', center: [0.05, -0.215, 0.95], size: [0.028, 0.028, 0.022], rgb: EYE },
];

/**
 * One leg and its foot, on the +x side: thigh, ankle, foot and the claws.
 *
 * These used to be part of the body. A leg welded to the body can only rock with
 * it, and a monster that rocks without stepping reads as a statue on a trolley,
 * so the leg got a mesh and a hip pivot of its own (`bossLegMatrix`). The shapes
 * are the ones the body carried; only their owner changed.
 *
 * The hip is the centre of the top ring — (0.125, 0, 0.46) — so that ring stays
 * put while the leg swings underneath it. A pivot lower than the ring would open
 * a gap at the joint on every step.
 */
const GODZILLA_LEGS: readonly MeshShape[] = [
  {
    shape: 'loft',
    segments: 12,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.0, rx: 0.1, ry: 0.118, cx: 0.128 },
      { z: 0.1, rx: 0.082, ry: 0.098, cx: 0.128 },
      { z: 0.22, rx: 0.074, ry: 0.088, cx: 0.132 },
      { z: 0.34, rx: 0.108, ry: 0.112, cx: 0.138 },
      { z: 0.46, rx: 0.118, ry: 0.118, cx: 0.125 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 9,
    rgb: HIDE.godzilla,
    rings: [
      { z: -0.19, rx: 0.032, ry: 0.062, cx: 0.032, cy: 0.135 },
      { z: -0.06, rx: 0.042, ry: 0.078, cx: 0.038, cy: 0.135 },
      { z: 0.08, rx: 0.032, ry: 0.06, cx: 0.04, cy: 0.135 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 6,
    rgb: CLAW,
    rings: [
      { z: -0.24, rx: 0.008, ry: 0.016, cx: 0.012, cy: 0.135 },
      { z: -0.19, rx: 0.012, ry: 0.022, cx: 0.016, cy: 0.135 },
    ],
  },
];

/**
 * One short, forward-reaching arm on the +x side, with three claws at the end.
 *
 * The arms are the joke of the design: heavy shoulders, and a forearm that ends
 * well short of the chest. They hang out along +x from the shoulder and drop in
 * z, so the swing lifts them rather than waving them.
 */
const GODZILLA_LIMBS: readonly MeshShape[] = [
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: LIMB.godzilla,
    rings: [
      { z: 0.12, rx: 0.075, ry: 0.075, cx: -0.02, cy: 0.66 },
      { z: 0.22, rx: 0.058, ry: 0.058, cx: -0.08, cy: 0.585 },
      { z: 0.3, rx: 0.044, ry: 0.044, cx: -0.13, cy: 0.515 },
      { z: 0.36, rx: 0.032, ry: 0.032, cx: -0.16, cy: 0.47 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    rgb: CLAW,
    rings: [
      { z: 0.36, rx: 0.026, ry: 0.026, cx: -0.185, cy: 0.455 },
      { z: 0.42, rx: 0.009, ry: 0.009, cx: -0.2, cy: 0.43 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 6,
    rgb: CLAW,
    rings: [
      { z: 0.36, rx: 0.014, ry: 0.014, cx: -0.17, cy: 0.425 },
      { z: 0.4, rx: 0.006, ry: 0.006, cx: -0.185, cy: 0.405 },
    ],
  },
];

/**
 * King Kong: a barrel chest, a brow, and arms long enough to reach the road.
 *
 * A low-poly ape is a SILHOUETTE question — the trapezius is wider than the
 * hips, the brow juts out over the eyes and the knuckles hang near the road — so
 * the shapes here are the big ones: a shoulder slab across the top, a chest that
 * hangs forward of the waist, a muzzle under a heavy brow, and a crest of hair
 * over the skull. Fangback's proportions, approximated in this file's own lofts.
 *
 * The arms are the limb mesh and they hang: the shoulder is at the model's own
 * origin, so the mesh runs out along +x while dropping in z, which is what makes
 * the swing read as an ape shifting its weight rather than a bird's wing beat.
 */
const KONG_BODY: readonly MeshShape[] = [
  // The torso: a waist that narrows to the hips and a chest that hangs FORWARD
  // of them, which is the hunch the whole silhouette hangs from. The legs and
  // feet live in `KONG_LEGS`: they swing from the hip now.
  {
    shape: 'loft',
    segments: 14,
    rgb: HIDE.kong,
    rings: [
      { z: 0.3, rx: 0.185, ry: 0.145, cy: 0.0 },
      { z: 0.44, rx: 0.235, ry: 0.175, cy: -0.015 },
      { z: 0.58, rx: 0.265, ry: 0.19, cy: -0.03 },
      { z: 0.7, rx: 0.25, ry: 0.175, cy: -0.045 },
      { z: 0.78, rx: 0.2, ry: 0.14, cy: -0.055 },
    ],
  },
  // The trapezius: one slab across the top, wider than the chest. This is the
  // shape a gorilla is recognised by at a hundred metres.
  {
    shape: 'loft',
    segments: 12,
    rgb: HIDE.kong,
    rings: [
      { z: 0.74, rx: 0.13, ry: 0.17, cy: -0.05 },
      { z: 0.8, rx: 0.11, ry: 0.155, cy: -0.045 },
      { z: 0.85, rx: 0.07, ry: 0.11, cy: -0.03 },
    ],
  },
  // The chest, a lighter slab across the front.
  {
    shape: 'loft',
    segments: 12,
    rgb: BELLY.kong,
    rings: [
      { z: 0.4, rx: 0.125, ry: 0.05, cy: -0.15 },
      { z: 0.52, rx: 0.155, ry: 0.058, cy: -0.165 },
      { z: 0.64, rx: 0.15, ry: 0.052, cy: -0.16 },
      { z: 0.73, rx: 0.105, ry: 0.042, cy: -0.13 },
    ],
  },
  // The neck: short, thick, and set forward under the trapezius.
  {
    shape: 'loft',
    segments: 11,
    rgb: HIDE.kong,
    rings: [
      { z: 0.78, rx: 0.115, ry: 0.1, cy: -0.03 },
      { z: 0.86, rx: 0.1, ry: 0.09, cy: -0.05 },
    ],
  },
  // The head: a heavy skull with a muzzle that juts, not a ball.
  {
    shape: 'loft',
    axis: 'y',
    segments: 12,
    rgb: HIDE.kong,
    rings: [
      { z: -0.22, rx: 0.055, ry: 0.062, cx: 0.885 },
      { z: -0.14, rx: 0.08, ry: 0.09, cx: 0.925 },
      { z: -0.02, rx: 0.088, ry: 0.098, cx: 0.94 },
      { z: 0.07, rx: 0.072, ry: 0.078, cx: 0.92 },
      { z: 0.12, rx: 0.045, ry: 0.05, cx: 0.89 },
    ],
  },
  // The sagittal crest: a low ridge of hair laid INTO the skull, so it reads as
  // a crest rather than a box left standing on the head.
  { shape: 'box', center: [0, -0.04, 1.005], size: [0.045, 0.1, 0.028], rgb: PLATE.kong },
  // The brow, the one ridge that makes an ape's face read.
  { shape: 'box', center: [0, -0.2, 0.975], size: [0.185, 0.062, 0.034], rgb: PLATE.kong },
  // The muzzle, in the lighter face tone, under the brow.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: BELLY.kong,
    rings: [
      { z: -0.3, rx: 0.042, ry: 0.06, cx: 0.895 },
      { z: -0.2, rx: 0.055, ry: 0.075, cx: 0.905 },
      { z: -0.13, rx: 0.05, ry: 0.07, cx: 0.91 },
    ],
  },
  // Nostrils, two dark pits in the muzzle.
  { shape: 'box', center: [-0.022, -0.295, 0.918], size: [0.016, 0.014, 0.012], rgb: PLATE.kong },
  { shape: 'box', center: [0.022, -0.295, 0.918], size: [0.016, 0.014, 0.012], rgb: PLATE.kong },
  // The ears, flat against the skull.
  { shape: 'box', center: [-0.125, -0.05, 0.955], size: [0.032, 0.055, 0.065], rgb: PLATE.kong },
  { shape: 'box', center: [0.125, -0.05, 0.955], size: [0.032, 0.055, 0.065], rgb: PLATE.kong },
  // The eyes, deep under the brow.
  { shape: 'box', center: [-0.045, -0.225, 0.945], size: [0.028, 0.026, 0.022], rgb: EYE },
  { shape: 'box', center: [0.045, -0.225, 0.945], size: [0.028, 0.026, 0.022], rgb: EYE },
];

/**
 * One leg and its splayed foot, on the +x side.
 *
 * Short, heavy, set wide: an ape stands on a squat. The foot is flat on the road
 * at rest, and the hip is the centre of the top ring — (0.14, 0, 0.36).
 */
const KONG_LEGS: readonly MeshShape[] = [
  {
    shape: 'loft',
    segments: 11,
    rgb: HIDE.kong,
    rings: [
      { z: 0.0, rx: 0.105, ry: 0.115, cx: 0.155 },
      { z: 0.11, rx: 0.098, ry: 0.105, cx: 0.155 },
      { z: 0.24, rx: 0.094, ry: 0.104, cx: 0.15 },
      { z: 0.36, rx: 0.122, ry: 0.12, cx: 0.14 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 9,
    rgb: HIDE.kong,
    // The centre is lifted to the ring's own half-height, so the sole sits ON
    // the road instead of a centimetre into it — an ankle that steps needs an
    // honest floor. (Kong's foot used to sink its own depth into the asphalt.)
    rings: [
      { z: -0.17, rx: 0.045, ry: 0.07, cx: 0.045, cy: 0.125 },
      { z: 0.0, rx: 0.058, ry: 0.095, cx: 0.058, cy: 0.125 },
      { z: 0.1, rx: 0.048, ry: 0.075, cx: 0.048, cy: 0.125 },
    ],
  },
];

/**
 * A long arm on the +x side, ending in a knuckle-dragging fist.
 *
 * The shoulder is a mass of its own, the forearm is thicker than the upper arm
 * (which is how an ape looks), and the fist is a block wide enough to be read as
 * a fist at a distance rather than as the end of a tube.
 */
const KONG_LIMBS: readonly MeshShape[] = [
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: LIMB.kong,
    rings: [
      { z: 0.16, rx: 0.095, ry: 0.095, cx: -0.02, cy: 0.72 },
      { z: 0.28, rx: 0.068, ry: 0.068, cx: -0.045, cy: 0.56 },
      { z: 0.38, rx: 0.062, ry: 0.062, cx: -0.055, cy: 0.4 },
      { z: 0.46, rx: 0.07, ry: 0.07, cx: -0.06, cy: 0.28 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: HIDE.kong,
    rings: [
      { z: 0.44, rx: 0.085, ry: 0.085, cx: -0.07, cy: 0.235 },
      { z: 0.52, rx: 0.078, ry: 0.085, cx: -0.075, cy: 0.21 },
      { z: 0.57, rx: 0.05, ry: 0.06, cx: -0.08, cy: 0.2 },
    ],
  },
  // Knuckle ridges, the four dark lines that make a block a fist.
  { shape: 'box', center: [0.5, -0.13, 0.15], size: [0.06, 0.02, 0.05], rgb: PLATE.kong },
];

/**
 * Phoenix: a swept body, an arched neck, a hooked beak, a crest, a fan of long
 * tail streamers and five feather panels per wing.
 *
 * The silhouette is the whole point of a fire bird, so the shapes do what a
 * soaring raptor does rather than what a box does: the chest is a point and the
 * hips a taper, the neck comes forward and UP out of the shoulders, the beak
 * turns down at the tip (a hook, not a cone), and the wings are LAYERED —
 * coverts over secondaries over long primaries, each panel swept a little
 * further back and a little thinner than the one above it. That layering is what
 * reads as feathers at a distance; one panel reads as a plank.
 *
 * Its wings are the limb mesh, because they beat from the shoulder — the same
 * pivot `bossLimbMatrix` has always used. The tip of the longest panel is at
 * exactly x = 0.5, so `sizeMetres` is the wingspan rather than something a
 * caller has to correct.
 *
 * Rings along a 'y' loft are (z: fore/aft, nose negative), rx: half-height with
 * cx its centre, and ry: half-width with cy its centre. Along an 'x' loft (a
 * wing) z is the SPAN, rx the chord with cx its centre (positive sweeps back)
 * and ry the thickness with cy its height.
 */
const PHOENIX_BODY: readonly MeshShape[] = [
  // The body: a point at the chest, full at the shoulders, tapered to the hips.
  {
    shape: 'loft',
    axis: 'y',
    segments: 13,
    rgb: HIDE.phoenix,
    rings: [
      { z: -0.32, rx: 0.026, ry: 0.03, cx: 0.045 },
      { z: -0.22, rx: 0.055, ry: 0.062, cx: 0.048 },
      { z: -0.08, rx: 0.072, ry: 0.082, cx: 0.046 },
      { z: 0.06, rx: 0.062, ry: 0.072, cx: 0.042 },
      { z: 0.2, rx: 0.038, ry: 0.042, cx: 0.036 },
      { z: 0.32, rx: 0.018, ry: 0.02, cx: 0.032 },
    ],
  },
  // The breast, in the lighter tone under the body.
  {
    shape: 'loft',
    axis: 'y',
    segments: 11,
    rgb: BELLY.phoenix,
    rings: [
      { z: -0.26, rx: 0.018, ry: 0.04, cx: 0.012 },
      { z: -0.12, rx: 0.024, ry: 0.056, cx: 0.006 },
      { z: 0.04, rx: 0.02, ry: 0.05, cx: 0.01 },
      { z: 0.16, rx: 0.012, ry: 0.032, cx: 0.016 },
    ],
  },
  // The neck: forward out of the shoulders, and UP, which is the raptor arc.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: HIDE.phoenix,
    rings: [
      { z: -0.3, rx: 0.034, ry: 0.034, cx: 0.072 },
      { z: -0.4, rx: 0.03, ry: 0.03, cx: 0.098 },
      { z: -0.48, rx: 0.028, ry: 0.028, cx: 0.116 },
      { z: -0.52, rx: 0.03, ry: 0.03, cx: 0.126 },
    ],
  },
  // The head: small, level with the crown of the neck.
  {
    shape: 'loft',
    axis: 'y',
    segments: 11,
    rgb: HIDE.phoenix,
    rings: [
      { z: -0.52, rx: 0.034, ry: 0.03, cx: 0.132 },
      { z: -0.56, rx: 0.034, ry: 0.032, cx: 0.134 },
      { z: -0.6, rx: 0.026, ry: 0.026, cx: 0.13 },
    ],
  },
  // The beak: long, and HOOKED — the tip turns down, which is what says eagle.
  {
    shape: 'loft',
    axis: 'y',
    segments: 9,
    rgb: BEAK,
    rings: [
      { z: -0.62, rx: 0.013, ry: 0.016, cx: 0.126 },
      { z: -0.68, rx: 0.009, ry: 0.012, cx: 0.123 },
      { z: -0.715, rx: 0.006, ry: 0.008, cx: 0.111 },
      { z: -0.72, rx: 0.003, ry: 0.004, cx: 0.1 },
    ],
  },
  // The crest: three plumes off the crown, swept back and splayed.
  {
    shape: 'loft',
    axis: 'y',
    segments: 6,
    rgb: PLATE.phoenix,
    rings: [
      { z: -0.56, rx: 0.012, ry: 0.01, cx: 0.156 },
      { z: -0.36, rx: 0.01, ry: 0.008, cx: 0.2 },
      { z: -0.1, rx: 0.004, ry: 0.003, cx: 0.218 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 6,
    rgb: LIMB.phoenix,
    rings: [
      { z: -0.55, rx: 0.01, ry: 0.008, cx: 0.15, cy: -0.02 },
      { z: -0.34, rx: 0.008, ry: 0.006, cx: 0.19, cy: -0.05 },
      { z: -0.12, rx: 0.003, ry: 0.003, cx: 0.205, cy: -0.07 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 6,
    rgb: LIMB.phoenix,
    mirrorX: true,
    rings: [
      { z: -0.55, rx: 0.01, ry: 0.008, cx: 0.15, cy: 0.02 },
      { z: -0.34, rx: 0.008, ry: 0.006, cx: 0.19, cy: 0.05 },
      { z: -0.12, rx: 0.003, ry: 0.003, cx: 0.205, cy: 0.07 },
    ],
  },
  // The tail: five long streamers, splayed and swept up past the hips.
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: PLATE.phoenix,
    rings: [
      { z: 0.2, rx: 0.024, ry: 0.03, cx: 0.038 },
      { z: 0.44, rx: 0.016, ry: 0.02, cx: 0.075 },
      { z: 0.58, rx: 0.005, ry: 0.007, cx: 0.1 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: LIMB.phoenix,
    rings: [
      { z: 0.2, rx: 0.022, ry: 0.026, cx: 0.038, cy: -0.04 },
      { z: 0.46, rx: 0.013, ry: 0.016, cx: 0.08, cy: -0.09 },
      { z: 0.6, rx: 0.004, ry: 0.006, cx: 0.105, cy: -0.12 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: LIMB.phoenix,
    mirrorX: true,
    rings: [
      { z: 0.2, rx: 0.022, ry: 0.026, cx: 0.038, cy: 0.04 },
      { z: 0.46, rx: 0.013, ry: 0.016, cx: 0.08, cy: 0.09 },
      { z: 0.6, rx: 0.004, ry: 0.006, cx: 0.105, cy: 0.12 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: PLATE.phoenix,
    rings: [
      { z: 0.18, rx: 0.018, ry: 0.022, cx: 0.04, cy: -0.08 },
      { z: 0.42, rx: 0.01, ry: 0.012, cx: 0.08, cy: -0.17 },
      { z: 0.54, rx: 0.003, ry: 0.005, cx: 0.1, cy: -0.22 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: PLATE.phoenix,
    mirrorX: true,
    rings: [
      { z: 0.18, rx: 0.018, ry: 0.022, cx: 0.04, cy: 0.08 },
      { z: 0.42, rx: 0.01, ry: 0.012, cx: 0.08, cy: 0.17 },
      { z: 0.54, rx: 0.003, ry: 0.005, cx: 0.1, cy: 0.22 },
    ],
  },
  // Eyes, set either side of the beak's root.
  { shape: 'box', center: [-0.02, -0.557, 0.146], size: [0.012, 0.011, 0.011], rgb: EYE },
  { shape: 'box', center: [0.02, -0.557, 0.146], size: [0.012, 0.011, 0.011], rgb: EYE },
];

/**
 * Five feather panels on the +x side, layered covert → secondary → primary.
 *
 * Each panel is a tapered, swept, lofted feather: the deepest chord at the
 * shoulder, thinning and sweeping back as it runs out, and each one set a
 * little lower and further back than the one above it. Together they read as a
 * wing made of feathers instead of a wing made of a plank. The outer two reach
 * exactly x = 0.5, the wingspan `sizeMetres` prices.
 */
const PHOENIX_LIMBS: readonly MeshShape[] = [
  // Coverts: the short, dark panel on top of the shoulder.
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: HIDE.phoenix,
    rings: [
      { z: 0.02, rx: 0.15, ry: 0.026, cx: -0.045, cy: 0.055 },
      { z: 0.12, rx: 0.14, ry: 0.022, cx: -0.01, cy: 0.062 },
      { z: 0.22, rx: 0.11, ry: 0.016, cx: 0.03, cy: 0.07 },
      { z: 0.27, rx: 0.06, ry: 0.01, cx: 0.06, cy: 0.074 },
    ],
  },
  // Secondaries: the broad middle of the wing.
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: LIMB.phoenix,
    rings: [
      { z: 0.04, rx: 0.135, ry: 0.02, cx: -0.02, cy: 0.058 },
      { z: 0.16, rx: 0.125, ry: 0.017, cx: 0.02, cy: 0.068 },
      { z: 0.3, rx: 0.09, ry: 0.012, cx: 0.06, cy: 0.08 },
      { z: 0.38, rx: 0.045, ry: 0.007, cx: 0.095, cy: 0.086 },
    ],
  },
  // Primaries: long, and swept hard at the tip.
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: PLATE.phoenix,
    rings: [
      { z: 0.06, rx: 0.115, ry: 0.016, cx: 0.0, cy: 0.06 },
      { z: 0.2, rx: 0.1, ry: 0.013, cx: 0.05, cy: 0.072 },
      { z: 0.36, rx: 0.07, ry: 0.009, cx: 0.105, cy: 0.086 },
      { z: 0.46, rx: 0.035, ry: 0.005, cx: 0.15, cy: 0.095 },
      { z: 0.5, rx: 0.012, ry: 0.002, cx: 0.175, cy: 0.1 },
    ],
  },
  // Outer primaries: the finger feathers, narrow and raked.
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: LIMB.phoenix,
    rings: [
      { z: 0.12, rx: 0.075, ry: 0.011, cx: 0.055, cy: 0.066 },
      { z: 0.28, rx: 0.06, ry: 0.009, cx: 0.105, cy: 0.08 },
      { z: 0.42, rx: 0.038, ry: 0.006, cx: 0.15, cy: 0.092 },
      { z: 0.5, rx: 0.01, ry: 0.002, cx: 0.19, cy: 0.1 },
    ],
  },
  // The underwing covert, in the body's own tone, so the wing has a thickness.
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: HIDE.phoenix,
    rings: [
      { z: 0.05, rx: 0.12, ry: 0.014, cx: -0.01, cy: 0.045 },
      { z: 0.18, rx: 0.1, ry: 0.011, cx: 0.03, cy: 0.052 },
      { z: 0.3, rx: 0.055, ry: 0.006, cx: 0.07, cy: 0.058 },
    ],
  },
];

const BODIES: Record<BossKind, readonly MeshShape[]> = {
  phoenix: PHOENIX_BODY,
  godzilla: GODZILLA_BODY,
  kong: KONG_BODY,
};

const LIMBS: Record<BossKind, readonly MeshShape[]> = {
  phoenix: PHOENIX_LIMBS,
  godzilla: GODZILLA_LIMBS,
  kong: KONG_LIMBS,
};

/**
 * The legs, one side's worth, swinging from the hip.
 *
 * The bird has none: a phoenix in flight is a body and two wings, and legs would
 * be two thin tubes nobody can resolve at the distance it is ever seen from.
 */
const LEGS: Record<BossKind, readonly MeshShape[]> = {
  phoenix: [],
  godzilla: GODZILLA_LEGS,
  kong: KONG_LEGS,
};

/**
 * Where a leg hangs from, on the +x side: the centre of its own top ring.
 *
 * The pivot is the ring itself, so the ring turns in place while the leg swings
 * beneath it and the hip joint never opens. `boss-stride` prices the step from
 * the same height, which is why the two numbers have to agree.
 */
const LEG_PIVOT: Record<BossKind, readonly [number, number, number]> = {
  phoenix: [0, 0, 0],
  godzilla: [0.125, 0, 0.46],
  kong: [0.14, 0, 0.36],
};

export function bossMesh(kind: BossKind): AircraftMesh {
  // A bevel of 0.8% of the model's own size: a chamfer the eye reads on a plate
  // or a boxed brow, and a rounding nobody resolves on a loft's own curve.
  return detailedMesh(BODIES[kind], 0.008);
}

/**
 * The limbs for one side.
 *
 * A loft is mirrored with its own flag (which also reverses its winding, so the
 * front face stays outside), and a box is the same box with its x centre
 * negated. Neither costs a second copy of the geometry in this file.
 */
/** One side's parts, with the other side reflected across x. */
function mirrorSide(parts: readonly MeshShape[], side: 1 | -1): readonly MeshShape[] {
  return side === 1
    ? parts
    : parts.map((part) =>
        part.shape === 'loft'
          ? { ...part, mirrorX: !part.mirrorX }
          : { ...part, center: [-part.center[0], part.center[1], part.center[2]] as const },
      );
}

export function bossLimbMesh(kind: BossKind, side: 1 | -1 = 1): AircraftMesh {
  return detailedMesh(mirrorSide(LIMBS[kind], side), 0.008);
}

/** The legs, drawn from the hip rather than from the body (see `bossLegMatrix`). */
export function bossLegMesh(kind: BossKind, side: 1 | -1 = 1): AircraftMesh {
  return detailedMesh(mirrorSide(LEGS[kind], side), 0.008);
}

/**
 * The ring a foot throws up when it lands, in the model's own units.
 *
 * One flat loft with a slight dome, white so the renderer can colour it: fresh
 * dust on the frame it lands, darkening toward the asphalt as it fades. There is
 * no blending on this layer, so the fade is a COLOUR — a disc that ends up the
 * colour of the road it lies on has faded out, which is what an alpha of zero
 * would have said if a custom layer could say it.
 */
const FOOTFALL_RING: readonly MeshShape[] = [
  {
    shape: 'loft',
    axis: 'z',
    segments: 18,
    // A mound, not a coin: three rings with a real height between them. Two
    // rings a centimetre apart at very different radii gave two nearly coplanar
    // caps, and the still render showed them z-fighting into radial wedges.
    rings: [
      { z: 0.004, rx: 0.42, ry: 0.42 },
      { z: 0.032, rx: 0.32, ry: 0.32 },
      { z: 0.078, rx: 0.14, ry: 0.14 },
    ],
    rgb: [255, 255, 255],
  },
];

export function bossFootfallMesh(): AircraftMesh {
  return detailedMesh(FOOTFALL_RING, 0.002);
}

/**
 * Where a planted foot's dust goes, in the model's own space but ON the road.
 *
 * The body's stride is deliberately NOT applied: the dust is left by the foot on
 * the asphalt, so it must not rise and fall with the hips that stepped onto it.
 * Only the model's placement (its position and facing) carries it into the world.
 */
export function bossFootfallMatrix(
  kind: BossKind,
  pose: BossPose,
  side: 1 | -1,
  elapsedMs = 0,
): Mat4 {
  return mat4Multiply(baseMatrix(kind, pose), bossFootfallLocalMatrix(kind, side, elapsedMs));
}

/** A footfall in the model's own space, for a check or a still render. */
export function bossFootfallLocalMatrix(
  kind: BossKind,
  side: 1 | -1,
  elapsedMs = 0,
): Mat4 {
  const fall = bossFootfall(kind, elapsedMs, side);
  const [hipX] = LEG_PIVOT[kind];
  // The puff grows as it fades: a fresh landing is a ring the width of the sole,
  // and what is left of it a third of a second later has spread out and
  // darkened. The ring's own radius is 0.42, so 0.62 is a 0.26-unit disc — the
  // foot is 0.24 long, and dust that starts INSIDE the foot is never seen.
  const spread = 0.62 + 0.95 * (1 - fall.strength);
  return mat4Multiply(mat4Translation(hipX * side, fall.forward, 0), mat4Scale(spread));
}

export interface BossPose {
  lat: number;
  lon: number;
  /** Metres above the STREET; the caller adds the ground under it. */
  altitudeMetres: number;
  /** Degrees clockwise from north. */
  headingDeg: number;
}

function baseMatrix(kind: BossKind, pose: BossPose): Mat4 {
  return aircraftModelMatrix({
    lat: pose.lat,
    lon: pose.lon,
    altitudeMetres: Math.max(0, pose.altitudeMetres),
    headingDeg: pose.headingDeg,
    spanMetres: bossSizeMetres(kind),
  });
}

/**
 * The step itself is arithmetic, and lives in `boss-stride.ts` where the test can
 * reach it: the legs' swing, the rock and the bob that keeps the lowest foot on
 * the road are one calculation, and no renderer is needed to check it.
 */

/** A translation in model units, for the files that only need a lift. */
function mat4Translation(x: number, y: number, z: number): Mat4 {
  const out = mat4Identity();
  out[12] = x;
  out[13] = y;
  out[14] = z;
  return out;
}

/**
 * The body's placement: rolled a little with the stroke, and stepping.
 *
 * A giant bird that holds perfectly level while its wings beat is a kite on a
 * wire; the small roll about its own forward axis is what makes the whole shape
 * answer the wings. The walkers lean far less, because a kaiju rolling like a
 * gull would read as falling over — so their life comes from the stride instead.
 */
export function bossBodyMatrix(kind: BossKind, pose: BossPose, elapsedMs = 0): Mat4 {
  const lean = kind === 'phoenix' ? 0.12 : 0.03;
  const swingDeg = bossSwingDegrees(kind, elapsedMs);
  const rolled = mat4Multiply(baseMatrix(kind, pose), mat4RotationY((swingDeg * lean * Math.PI) / 180));
  return mat4Multiply(rolled, strideMatrix(kind, elapsedMs));
}

/**
 * The step as one matrix, shared by the body and both limbs.
 *
 * Sharing it matters: the shoulder is part of the body, so an arm lifted by a
 * pitch the body did not take would come away from its socket. Both are turned
 * and lifted by the same transform, and only then does the limb swing on its own
 * pivot.
 */
function strideMatrix(kind: BossKind, elapsedMs: number): Mat4 {
  const stride = bossStride(kind, elapsedMs);
  const lift = mat4Translation(0, 0, stride.bob);
  if (!stride.pitchDeg) {
    return lift;
  }
  return mat4Multiply(lift, mat4RotationX((stride.pitchDeg * Math.PI) / 180));
}

/**
 * One limb's placement.
 *
 * The mesh extends along ±x from the shoulder, so a rotation about the model's
 * forward (y) axis lifts the tip. The two sides take OPPOSITE rotations for
 * both tips to rise together, which is why the sign is the side's and not the
 * swing's.
 *
 * The walkers add a swing about the model's up axis, and that one is the SAME
 * angle for both sides on purpose: a limb mirrored across x already swings the
 * other way, so one angle puts one arm forward and the other back — a stride,
 * not a jumping jack.
 */
export function bossLimbMatrix(
  kind: BossKind,
  pose: BossPose,
  side: 1 | -1,
  elapsedMs = 0,
): Mat4 {
  const swingDeg = bossSwingDegrees(kind, elapsedMs);
  const stride = bossStride(kind, elapsedMs);
  const stepped = mat4Multiply(baseMatrix(kind, pose), strideMatrix(kind, elapsedMs));
  const lifted = mat4Multiply(stepped, mat4RotationY((-side * swingDeg * Math.PI) / 180));
  if (!stride.armDeg) {
    return lifted;
  }
  return mat4Multiply(lifted, mat4RotationZ((stride.armDeg * Math.PI) / 180));
}

/**
 * The body's step in the model's own space: the rock, the lift, nothing else.
 *
 * This is what a check measures against, because the placement that follows it
 * is in mercator units — 30 m of monster is 7e-7 of the world — and a float32
 * matrix cannot hold a foot 3 cm above the road to that many digits. Here a
 * unit is the model's height, so a foothold is a number an eye can read.
 */
export function bossLocalStep(kind: BossKind, elapsedMs = 0): Mat4 {
  return strideMatrix(kind, elapsedMs);
}

/**
 * One leg's swing about its own hip, in the model's own space.
 *
 * Both legs take the same POSITIVE angle to swing forward: the mesh is mirrored
 * across x, which leaves y and z alone, so sharing a sign would move the two
 * legs together. They are out of phase instead — see `bossLegDegrees`.
 */
function legSwingMatrix(kind: BossKind, side: 1 | -1, elapsedMs: number): Mat4 {
  const swingDeg = bossLegDegrees(kind, elapsedMs, side);
  if (!swingDeg) {
    return mat4Identity();
  }
  const [hipX, hipY, hipZ] = LEG_PIVOT[kind];
  const pivot = mat4Translation(hipX * side, hipY, hipZ);
  const undo = mat4Translation(-hipX * side, -hipY, -hipZ);
  // NEGATIVE: a positive rotation about +x takes the leg's down axis toward
  // +y, which is BACKWARD (the nose is at -y), so forward is −swingDeg.
  return mat4Multiply(
    pivot,
    mat4Multiply(mat4RotationX((-swingDeg * Math.PI) / 180), undo),
  );
}

/** One arm's step in the model's own space, for a check or a still render. */
export function bossLimbLocalMatrix(kind: BossKind, side: 1 | -1, elapsedMs = 0): Mat4 {
  const swingDeg = bossSwingDegrees(kind, elapsedMs);
  const stride = bossStride(kind, elapsedMs);
  const lifted = mat4Multiply(
    strideMatrix(kind, elapsedMs),
    mat4RotationY((-side * swingDeg * Math.PI) / 180),
  );
  if (!stride.armDeg) {
    return lifted;
  }
  return mat4Multiply(lifted, mat4RotationZ((stride.armDeg * Math.PI) / 180));
}

/** One leg's step in the model's own space, for a check or a still render. */
export function bossLegLocalMatrix(kind: BossKind, side: 1 | -1, elapsedMs = 0): Mat4 {
  return mat4Multiply(strideMatrix(kind, elapsedMs), legSwingMatrix(kind, side, elapsedMs));
}

/**
 * One leg's placement: the body's step, then the leg's own swing about its hip.
 *
 * The stride matrix has to come FIRST, because it is what the body did: the hip
 * is carried by the rock and the bob, and a leg left at the unrocked hip would
 * tear away from the pelvis. Only then does the leg turn about its own pivot, so
 * a foot that swings forward lifts clear instead of skidding.
 */
export function bossLegMatrix(
  kind: BossKind,
  pose: BossPose,
  side: 1 | -1,
  elapsedMs = 0,
): Mat4 {
  return mat4Multiply(
    baseMatrix(kind, pose),
    mat4Multiply(strideMatrix(kind, elapsedMs), legSwingMatrix(kind, side, elapsedMs)),
  );
}

/**
 * The beat, in degrees, from a clock in milliseconds.
 *
 * The bird's 5.2 rad/s is about one beat every 1.2 s with a 30° swing: slow
 * enough to read as a heavy bird rather than a sparrow. Kong's arms swing at
 * half that pace and Godzilla's barely move, which is the difference between a
 * thing that flies and a thing that walks.
 */
export function bossSwingDegrees(kind: BossKind, elapsedMs: number): number {
  const seconds = Number.isFinite(elapsedMs) ? elapsedMs / 1000 : 0;
  if (kind === 'godzilla') {
    return 8 * Math.sin(seconds * 2.2);
  }
  if (kind === 'kong') {
    return 18 * Math.sin(seconds * 4.2);
  }
  return 30 * Math.sin(seconds * 5.2);
}
