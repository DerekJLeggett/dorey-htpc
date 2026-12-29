/**
 * The drive page's own physics sandbox: cones, barrels, crates and barriers
 * placed along a solo street.
 *
 * The street's surveyed furniture is OpenStreetMap's, and the page can only
 * knock over what the map happens to tag. A sandbox is the other thing a street
 * can be: a line of cones to clip, a row of barrels to scatter, a crate stack to
 * topple. These props are PAGE-GENERATED scenery — nothing here claims a
 * surveyed position — and their only rule is that they sit where the car can
 * reach them: inside the carriageway's width, on the road the driver is
 * following, deterministic from the route so the same street lays out the same
 * course on every reload.
 *
 * Each kind is a DETAILED mesh built with the same loft and box builder as the
 * hydrant (`detailedMesh`), with its own palette, in metres with its base at
 * z = 0. The matching body shape is in `SANDBOX_BODY`, which is the one place
 * both the mesh's silhouette and the physics box agree on a size.
 *
 * Kept out of the component because jsdom has no WebGL: placements, meshes and
 * the pose matrix are data a unit test can check, while the component owns the
 * GL buffers, the Rapier world (`sandbox-physics`) and the repaint.
 */
import type { AircraftMesh, Mat4, MeshShape, Rgb255 } from '../world-view/aircraft-model';
import {
  detailedMesh,
  mercatorUnitsPerMetre,
  mercatorX,
  mercatorY,
} from '../world-view/aircraft-model';
import { bearingBetween, offsetPoint } from '../../services/city-drive.util';
import { haversineMetres } from '../../services/drive.util';

export type SandboxKind = 'cone' | 'barrel' | 'crate' | 'barrier';

/** The kinds a street is laid out with, in the order the draw loop walks them. */
export const SANDBOX_KINDS: readonly SandboxKind[] = ['cone', 'barrel', 'crate', 'barrier'];

export const SANDBOX = {
  /** One cluster of props every 28 m of road. */
  spacingM: 28,
  /** The first cluster, in metres past the drop point, so the start is clear. */
  firstM: 14,
  /** A long route must not become a wall of props. */
  maxProps: 72,
  /** How close a car's CENTRE must pass a prop's centre to hit it, in metres. */
  hitReachM: 1.9,
} as const;

/**
 * One prop's body: its box half extents in metres, its mass in kilos, and how
 * much of the car's speed each kind takes.
 *
 * Half extents are in the physics body's own axes: x is the mesh's x (across a
 * barrier), y is up, z is the mesh's own y. A cone is light and flies; a
 * barrier is heavy and mostly shoves.
 */
export interface SandboxBodySpec {
  half: readonly [number, number, number];
  mass: number;
  /** How much of the car's speed the prop is pushed to along the car's heading. */
  transfer: number;
  /** How much of the car's speed becomes upward speed, in seconds, so it is a height. */
  hop: number;
}

export const SANDBOX_BODY: Record<SandboxKind, SandboxBodySpec> = {
  cone: { half: [0.23, 0.36, 0.23], mass: 2.4, transfer: 1.35, hop: 0.3 },
  barrel: { half: [0.3, 0.455, 0.3], mass: 16, transfer: 1.05, hop: 0.22 },
  crate: { half: [0.33, 0.33, 0.33], mass: 20, transfer: 0.95, hop: 0.16 },
  barrier: { half: [0.6, 0.43, 0.17], mass: 38, transfer: 0.72, hop: 0.1 },
};

/** One prop on the route, before the physics has touched it. */
export interface SandboxPlacement {
  id: string;
  kind: SandboxKind;
  lat: number;
  lon: number;
  /** Degrees clockwise from north. The mesh's x axis points at heading + 90°. */
  headingDeg: number;
  /** Metres the prop starts above the ground, for a crate stacked on another. */
  liftM: number;
}

/** A body's pose, as the physics reports it and the draw layer reads it. */
export interface SandboxPose {
  id: string;
  kind: SandboxKind;
  /** The map position, for ground-height lookup. */
  lat: number;
  lon: number;
  /** Metres east and north of the route's origin. */
  eastM: number;
  northM: number;
  /** Metres above the ground plane. */
  upM: number;
  /** The body's rotation, a unit quaternion in the physics frame (x east, y up, z north). */
  rotation: { x: number; y: number; z: number; w: number };
}

const METRES_PER_DEGREE = 111_320;

/** Flat-earth metres from a route origin to a map point. */
export function toLocal(
  originLat: number,
  originLon: number,
  lat: number,
  lon: number,
): { eastM: number; northM: number } {
  const scale = Math.max(0.05, Math.cos((originLat * Math.PI) / 180));
  return {
    eastM: (lon - originLon) * METRES_PER_DEGREE * scale,
    northM: (lat - originLat) * METRES_PER_DEGREE,
  };
}

/** The map point a local offset from the route origin lands on. */
export function fromLocal(
  originLat: number,
  originLon: number,
  eastM: number,
  northM: number,
): { lat: number; lon: number } {
  const scale = Math.max(0.05, Math.cos((originLat * Math.PI) / 180));
  return {
    lat: originLat + northM / METRES_PER_DEGREE,
    lon: originLon + eastM / (METRES_PER_DEGREE * scale),
  };
}

/** A heading (clockwise from north) as a yaw quaternion in the physics frame. */
export function yawQuaternion(headingDeg: number): { x: number; y: number; z: number; w: number } {
  const half = (((Number.isFinite(headingDeg) ? headingDeg : 0) * Math.PI) / 180) / 2;
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) };
}

/** Where a placement's body sits at rest, before any physics runs. */
export function placementPose(
  originLat: number,
  originLon: number,
  placement: SandboxPlacement,
): SandboxPose {
  const local = toLocal(originLat, originLon, placement.lat, placement.lon);
  const body = SANDBOX_BODY[placement.kind];
  return {
    id: placement.id,
    kind: placement.kind,
    lat: placement.lat,
    lon: placement.lon,
    eastM: local.eastM,
    northM: local.northM,
    upM: body.half[1] + (Number.isFinite(placement.liftM) ? placement.liftM : 0),
    rotation: yawQuaternion(placement.headingDeg),
  };
}

/**
 * Lay a sandbox course along a route.
 *
 * Clusters repeat every `SANDBOX.spacingM`: a slalom of three cones, a pair of
 * barrels, a crate stack, and a barrier with a cone at each end. Every prop is
 * within 2 m of the centre line, so a driver sees the course ahead and can
 * choose to clip it — the road is still drivable without touching a thing, and
 * knocking it all down is the point. Deterministic from the route: the same
 * points always place the same props in the same order.
 */
export function sandboxPlacements(
  route: readonly { lat: number; lon: number }[],
): SandboxPlacement[] {
  const out: SandboxPlacement[] = [];
  if (route.length < 2) {
    return out;
  }
  let walked = 0;
  let nextAt = SANDBOX.firstM;
  let station = 0;
  for (let index = 0; index < route.length - 1 && out.length < SANDBOX.maxProps; index += 1) {
    const from = route[index];
    const to = route[index + 1];
    if (!from || !to) {
      continue;
    }
    if (![from.lat, from.lon, to.lat, to.lon].every((value) => Number.isFinite(value))) {
      continue;
    }
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 1)) {
      continue;
    }
    const bearing = bearingBetween(from.lat, from.lon, to.lat, to.lon);
    while (nextAt <= walked + span && out.length < SANDBOX.maxProps) {
      const centre = offsetPoint(from.lat, from.lon, nextAt - walked, bearing);
      station += 1;
      addCluster(out, centre, bearing, station);
      nextAt += SANDBOX.spacingM;
    }
    walked += span;
  }
  return out;
}

/** One cluster's props, added until the cap is reached. */
function addCluster(
  out: SandboxPlacement[],
  centre: { lat: number; lon: number },
  bearing: number,
  station: number,
): void {
  let slot = 0;
  const push = (
    kind: SandboxKind,
    alongM: number,
    lateralM: number,
    liftM = 0,
  ): void => {
    if (out.length >= SANDBOX.maxProps) {
      return;
    }
    const base = offsetPoint(centre.lat, centre.lon, alongM, bearing);
    const spot = offsetPoint(base.lat, base.lon, lateralM, bearing + 90);
    slot += 1;
    out.push({
      id: `sandbox-${station}-${slot}`,
      kind,
      lat: spot.lat,
      lon: spot.lon,
      headingDeg: bearing,
      liftM,
    });
  };
  switch (station % 6) {
    case 4:
      // Bowling pins. A glancing hit can roll a drum into the next row.
      for (let row = 0; row < 3; row++) {
        for (let pin = 0; pin <= row; pin++) {
          push('barrel', row * 0.95, (pin - row / 2) * 0.9);
        }
      }
      break;
    case 5:
      // A low breakable wall with an interlocking top row.
      for (let i = -2; i <= 2; i++) {
        push('crate', 0, i * 0.68);
        if (i < 2) push('crate', 0, (i + 0.5) * 0.68, SANDBOX_BODY.crate.half[1] * 2);
      }
      break;
    case 0:
      // Slalom: three cones, alternating across the lane.
      push('cone', -2.6, -1.4);
      push('cone', 0, 0.1);
      push('cone', 2.6, 1.4);
      break;
    case 1:
      // Barrels: a pair across the lane with one behind them.
      push('barrel', 0, -1.1);
      push('barrel', 0, 1.1);
      push('barrel', 1.1, 0);
      break;
    case 2:
      // Crates: two on the road, one stacked on the left-hand one.
      push('crate', 0, -0.36);
      push('crate', 0, 0.36);
      push('crate', 0.02, -0.36, SANDBOX_BODY.crate.half[1] * 2);
      break;
    default:
      // A barrier across the lane, with a cone at each end.
      push('barrier', 0, 0);
      push('cone', 1.5, -1.7);
      push('cone', 1.5, 1.7);
      break;
  }
}

// ---------------------------------------------------------------------------
// The meshes: one per kind, in metres, base at z = 0
// ---------------------------------------------------------------------------

const CONE_ORANGE: Rgb255 = [240, 90, 22];
const CONE_WHITE: Rgb255 = [246, 246, 240];
const CONE_RUBBER: Rgb255 = [34, 36, 40];
const BARREL_BLUE: Rgb255 = [32, 82, 166];
const BARREL_WHITE: Rgb255 = [232, 236, 240];
const STEEL: Rgb255 = [150, 156, 164];
const WOOD: Rgb255 = [162, 114, 62];
const WOOD_LIGHT: Rgb255 = [196, 150, 90];
const BARRIER_ORANGE: Rgb255 = [230, 96, 20];

/** A traffic cone: rubber foot, tapered orange barrel, white band, domed tip. */
const CONE_PARTS: readonly MeshShape[] = [
  { shape: 'box', center: [0, 0, 0.03], size: [0.46, 0.46, 0.06], bevel: 0.012, rgb: CONE_RUBBER },
  {
    shape: 'loft',
    segments: 14,
    rgb: CONE_ORANGE,
    rings: [
      { z: 0.05, rx: 0.2, ry: 0.2 },
      { z: 0.15, rx: 0.17, ry: 0.17 },
      { z: 0.27, rx: 0.142, ry: 0.142 },
    ],
  },
  {
    shape: 'loft',
    segments: 14,
    rgb: CONE_WHITE,
    rings: [
      { z: 0.26, rx: 0.146, ry: 0.146 },
      { z: 0.4, rx: 0.105, ry: 0.105 },
    ],
  },
  {
    shape: 'loft',
    segments: 14,
    rgb: CONE_ORANGE,
    rings: [
      { z: 0.39, rx: 0.108, ry: 0.108 },
      { z: 0.56, rx: 0.07, ry: 0.07 },
      { z: 0.69, rx: 0.036, ry: 0.036 },
      { z: 0.72, rx: 0.024, ry: 0.024 },
    ],
  },
];

/** A steel drum: rolled ribs, a white band, and a steel lid. */
const BARREL_PARTS: readonly MeshShape[] = [
  {
    shape: 'loft',
    segments: 18,
    rgb: BARREL_BLUE,
    rings: [
      { z: 0, rx: 0.27, ry: 0.27 },
      { z: 0.03, rx: 0.29, ry: 0.29 },
      { z: 0.26, rx: 0.29, ry: 0.29 },
      { z: 0.29, rx: 0.31, ry: 0.31 },
      { z: 0.33, rx: 0.29, ry: 0.29 },
      { z: 0.57, rx: 0.29, ry: 0.29 },
      { z: 0.6, rx: 0.31, ry: 0.31 },
      { z: 0.64, rx: 0.29, ry: 0.29 },
      { z: 0.87, rx: 0.29, ry: 0.29 },
      { z: 0.9, rx: 0.275, ry: 0.275 },
    ],
  },
  {
    shape: 'loft',
    segments: 18,
    rgb: BARREL_WHITE,
    rings: [
      { z: 0.36, rx: 0.296, ry: 0.296 },
      { z: 0.54, rx: 0.296, ry: 0.296 },
    ],
  },
  {
    shape: 'loft',
    segments: 18,
    rgb: STEEL,
    rings: [
      { z: 0.88, rx: 0.282, ry: 0.282 },
      { z: 0.9, rx: 0.282, ry: 0.282 },
      { z: 0.92, rx: 0.25, ry: 0.25 },
      { z: 0.93, rx: 0.19, ry: 0.19 },
    ],
  },
];

/** Planks for one crate: the core box, corner posts, rails and a steel latch. */
function crateParts(): MeshShape[] {
  const parts: MeshShape[] = [
    { shape: 'box', center: [0, 0, 0.33], size: [0.6, 0.6, 0.6], bevel: 0.008, rgb: WOOD },
  ];
  const edge = 0.3;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      parts.push({
        shape: 'box',
        center: [sx * edge, sy * edge, 0.33],
        size: [0.07, 0.07, 0.66],
        bevel: 0.006,
        rgb: WOOD_LIGHT,
      });
    }
  }
  for (const sz of [0.035, 0.625]) {
    for (const sx of [-1, 1]) {
      parts.push({
        shape: 'box',
        center: [sx * edge, 0, sz],
        size: [0.07, 0.66, 0.07],
        bevel: 0.006,
        rgb: WOOD_LIGHT,
      });
    }
    for (const sy of [-1, 1]) {
      parts.push({
        shape: 'box',
        center: [0, sy * edge, sz],
        size: [0.66, 0.07, 0.07],
        bevel: 0.006,
        rgb: WOOD_LIGHT,
      });
    }
  }
  // One horizontal band on each face, and a small steel latch on the front.
  for (const sx of [-1, 1]) {
    parts.push({
      shape: 'box',
      center: [sx * 0.305, 0, 0.33],
      size: [0.04, 0.66, 0.09],
      bevel: 0.005,
      rgb: WOOD_LIGHT,
    });
  }
  for (const sy of [-1, 1]) {
    parts.push({
      shape: 'box',
      center: [0, sy * 0.305, 0.33],
      size: [0.66, 0.04, 0.09],
      bevel: 0.005,
      rgb: WOOD_LIGHT,
    });
  }
  parts.push({
    shape: 'box',
    center: [0, -0.36, 0.5],
    size: [0.08, 0.03, 0.1],
    bevel: 0.006,
    rgb: STEEL,
  });
  return parts;
}

/** A water-filled road barrier: a wide foot, a leaned body and white stripes. */
function barrierParts(): MeshShape[] {
  const parts: MeshShape[] = [
    { shape: 'box', center: [0, 0, 0.08], size: [1.2, 0.34, 0.16], bevel: 0.02, rgb: BARRIER_ORANGE },
    { shape: 'box', center: [0, 0, 0.42], size: [1.16, 0.2, 0.52], bevel: 0.03, rgb: BARRIER_ORANGE },
    { shape: 'box', center: [0, 0, 0.77], size: [1.1, 0.13, 0.2], bevel: 0.025, rgb: BARRIER_ORANGE },
  ];
  for (const sy of [-1, 1]) {
    for (const sx of [-0.36, 0, 0.36]) {
      parts.push({
        shape: 'box',
        center: [sx, sy * 0.101, 0.42],
        size: [0.17, 0.02, 0.34],
        bevel: 0.008,
        rgb: CONE_WHITE,
      });
    }
  }
  for (const sx of [-0.36, 0, 0.36]) {
    parts.push({
      shape: 'box',
      center: [sx, 0, 0.77],
      size: [0.17, 0.135, 0.02],
      bevel: 0.008,
      rgb: CONE_WHITE,
    });
  }
  return parts;
}

const SANDBOX_MESH_BUILDERS: Record<SandboxKind, () => AircraftMesh> = {
  cone: () => detailedMesh(CONE_PARTS, 0.008),
  barrel: () => detailedMesh(BARREL_PARTS, 0.008),
  crate: () => detailedMesh(crateParts(), 0.006),
  barrier: () => detailedMesh(barrierParts(), 0.01),
};

/** One sandbox prop's mesh, in metres, base at z = 0, with its own palette. */
export function sandboxMesh(kind: SandboxKind): AircraftMesh {
  return SANDBOX_MESH_BUILDERS[kind]();
}

// ---------------------------------------------------------------------------
// The pose matrix: a tumbling body drawn in the map's mercator frame
// ---------------------------------------------------------------------------

/**
 * Where one sandbox body goes this frame.
 *
 * The physics frame is local metres with x east, y up and z north; the mesh's
 * own frame has x right, y back (south at heading 0) and z up, the same frame
 * `vehicleModelMatrix` places a car in. The mesh is converted into the physics
 * frame, rotated by the body's quaternion, then written into mercator where
 * y grows SOUTH and z is height above sea level — the model's `altitudeMetres`
 * is the ground the caller measured, added to the body's own height.
 */
export function sandboxModelMatrix(
  origin: { lat: number; lon: number },
  altitudeMetres: number,
  pose: SandboxPose,
): Mat4 {
  const units = mercatorUnitsPerMetre(origin.lat);
  const q = pose.rotation;
  const norm = Math.hypot(q.x, q.y, q.z, q.w) || 1;
  const x = q.x / norm;
  const y = q.y / norm;
  const z = q.z / norm;
  const w = q.w / norm;
  // Rotation columns, in the physics frame.
  const c0 = [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)] as const;
  const c1 = [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)] as const;
  const c2 = [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)] as const;
  // The mesh's axes in the physics frame: x -> east, y -> south, z -> up.
  const meshX = c0;
  const meshY = [-c2[0], -c2[1], -c2[2]] as const;
  const meshZ = c1;
  const out = new Float32Array(16);
  const write = (column: number, v: readonly [number, number, number]): void => {
    // Physics (east, up, north) -> mercator (x, y, z): x = east, y = -north, z = up.
    out[column * 4] = v[0] * units;
    out[column * 4 + 1] = -v[2] * units;
    out[column * 4 + 2] = v[1] * units;
    out[column * 4 + 3] = 0;
  };
  write(0, meshX);
  write(1, meshY);
  write(2, meshZ);
  const altitude = Number.isFinite(altitudeMetres) ? altitudeMetres : 0;
  // Mesh vertices start at the sole, but Rapier rotates around the centre.
  // Move the sole along the rotated local up axis, even for a fallen drum.
  const half = SANDBOX_BODY[pose.kind].half[1];
  out[12] = mercatorX(origin.lon) + (pose.eastM - half * meshZ[0]) * units;
  out[13] = mercatorY(origin.lat) - (pose.northM - half * meshZ[2]) * units;
  out[14] = (altitude + pose.upM - half * meshZ[1]) * units;
  out[15] = 1;
  return out;
}
