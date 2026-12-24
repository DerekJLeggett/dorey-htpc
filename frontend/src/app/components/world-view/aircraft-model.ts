/**
 * The 3D half of the aircraft layer: a low-poly aeroplane, and the matrix
 * arithmetic that puts it at a reported position.
 *
 * This lives outside the component because jsdom has no WebGL. The mesh, the
 * matrices, the span and the colour are pure data a unit test can check, while
 * the component owns the GL program, the buffers and the animation clock.
 *
 * Coordinates follow MapLibre's own mercator space — x east, y SOUTH, z up, all
 * in world units — which is why the model is built pointing NORTH (-y): a
 * heading of 0° then needs no rotation at all, and +90° is the rotation that
 * turns -y into +x, i.e. east. Read `MercatorCoordinate`'s own conventions and
 * this matches them without importing maplibre into a test that cannot run it.
 */

export const AIRCRAFT_MODEL_LAYER_ID = 'adsb-aircraft-model';

/** Metres per world unit: 1 unit is the whole map's width, i.e. the equator. */
const EARTH_CIRCUMFERENCE_M = 40075016.686;

/** Mercator's own latitude limit (`atan(sinh(π))`), where y reaches 0 and 1. */
const MAX_MERCATOR_LAT = 85.05112878;

/**
 * The aeroplane, in units of its own wingspan (1.0 across x), nose at -y.
 *
 * Four boxes on purpose: a fuselage, a wing, a tailplane and a fin. A sphere or
 * a detailed model would be hundreds of times the vertices for a shape that is
 * a few dozen pixels wide at every zoom this page is used at.
 */
interface BoxPart {
  center: readonly [number, number, number];
  size: readonly [number, number, number];
}

export const AIRPLANE_PARTS: readonly BoxPart[] = [
  // Fuselage: 1.0 long along the flight axis, a little taller than it is wide.
  { center: [0, 0, 0], size: [0.16, 1.0, 0.18] },
  // Main wings, swept nowhere (a box) and thin.
  { center: [0, -0.02, 0.02], size: [1.0, 0.22, 0.03] },
  // Tailplane.
  { center: [0, 0.42, 0.03], size: [0.38, 0.12, 0.025] },
  // Fin, standing up from the tail.
  { center: [0, 0.44, 0.14], size: [0.03, 0.14, 0.24] },
];

export interface AircraftMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
  /**
   * Per-vertex ambient occlusion: 1 is open sky, lower is a crease. Optional,
   * because the aeroplane and the paintball are built by other paths; a mesh
   * without it is drawn at full shade.
   */
  shade?: Float32Array;
  /**
   * Each part's slice of the vertex arrays, in part order.
   *
   * A palette is assigned per PART (the far car's body is white, its glass is
   * dark), and a beveled part does not have the fixed 24 vertices a hard box
   * has. The range is what keeps a palette correct whatever the geometry costs.
   */
  ranges?: readonly MeshRange[];
  /**
   * Each part's slice of the INDEX array, in part order.
   *
   * The world page's aeroplane is drawn part by part when a livery is known
   * (fuselage and wings in the main colour, tail in the second colour), so the
   * draw call needs the index offset of each part, not the vertex one.
   */
  indexRanges?: readonly MeshRange[];
  /**
   * Per-vertex palette, 0…255 a channel, drawn NORMALISED by the drive page's
   * shader and multiplied by its `uColor`.
   *
   * This is the other half of what made the baked saloon read as a car: a
   * windscreen and a tyre are the same object as the paint, and a plain
   * `uColor` cannot say so. Meshes without it (the world page's aeroplane, a
   * paintball) are drawn at one colour, exactly as before.
   */
  colours?: Uint8Array;
}

export interface MeshRange {
  start: number;
  count: number;
}

/**
 * One flat-shaded box per part, unwelded.
 *
 * Unwelded is deliberate: every face owns its four vertices, so each face's
 * normal is its own and the Lambert shading has hard edges — which is what makes
 * a four-box aeroplane read as an aeroplane instead of a grey blob.
 */
export function aircraftMesh(parts: readonly BoxPart[] = AIRPLANE_PARTS): AircraftMesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const ranges: MeshRange[] = [];
  const indexRanges: MeshRange[] = [];
  for (const part of parts) {
    const partStart = positions.length / 3;
    const partIndexStart = indices.length;
    const [cx, cy, cz] = part.center;
    const hx = part.size[0] / 2;
    const hy = part.size[1] / 2;
    const hz = part.size[2] / 2;
    const faces: { normal: [number, number, number]; corners: [number, number, number][] }[] = [
      {
        normal: [0, 0, 1],
        corners: [
          [-hx, -hy, hz],
          [hx, -hy, hz],
          [hx, hy, hz],
          [-hx, hy, hz],
        ],
      },
      {
        normal: [0, 0, -1],
        corners: [
          [-hx, hy, -hz],
          [hx, hy, -hz],
          [hx, -hy, -hz],
          [-hx, -hy, -hz],
        ],
      },
      {
        normal: [0, -1, 0],
        corners: [
          [-hx, -hy, -hz],
          [hx, -hy, -hz],
          [hx, -hy, hz],
          [-hx, -hy, hz],
        ],
      },
      {
        normal: [0, 1, 0],
        corners: [
          [-hx, hy, hz],
          [hx, hy, hz],
          [hx, hy, -hz],
          [-hx, hy, -hz],
        ],
      },
      {
        normal: [1, 0, 0],
        corners: [
          [hx, -hy, -hz],
          [hx, hy, -hz],
          [hx, hy, hz],
          [hx, -hy, hz],
        ],
      },
      {
        normal: [-1, 0, 0],
        corners: [
          [-hx, hy, -hz],
          [-hx, -hy, -hz],
          [-hx, -hy, hz],
          [-hx, hy, hz],
        ],
      },
    ];
    for (const face of faces) {
      const base = positions.length / 3;
      for (const corner of face.corners) {
        positions.push(cx + corner[0], cy + corner[1], cz + corner[2]);
        normals.push(face.normal[0], face.normal[1], face.normal[2]);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    ranges.push({ start: partStart, count: positions.length / 3 - partStart });
    indexRanges.push({ start: partIndexStart, count: indices.length - partIndexStart });
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint16Array(indices),
    ranges,
    indexRanges,
  };
}

type Vec3 = [number, number, number];

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normal3(a: Vec3): Vec3 {
  const length = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / length, a[1] / length, a[2] / length];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** The six quads of a hard box, in the part's own centred coordinates. */
function boxPolys(half: Vec3): Vec3[][] {
  const polys: Vec3[][] = [];
  for (let axis = 0; axis < 3; axis += 1) {
    const j = (axis + 1) % 3;
    const k = (axis + 2) % 3;
    for (const sign of [-1, 1]) {
      polys.push(
        ([
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ] as const).map(([sj, sk]) => {
          const point: Vec3 = [0, 0, 0];
          point[axis] = sign * half[axis];
          point[j] = sj * half[j];
          point[k] = sk * half[k];
          return point;
        }),
      );
    }
  }
  return polys;
}

/**
 * A box with its twelve edges and eight corners chamfered.
 *
 * A chamfer is what turns a box into something with a silhouette: the narrow
 * strip along every edge catches the light at its own angle, so a car or a
 * kaiju reads as an object with thickness instead of a flat cut-out. It is the
 * cheapest version of that — one extra triangle per edge and one per corner,
 * 44 triangles a part against 12 — and it is built FLAT at each face and each
 * chamfer, because a smooth normal would smear the highlight away and the sharp
 * step between two tones is exactly what the eye reads as an edge.
 *
 * The outer dimensions are untouched (the face planes stay at ±half), so a
 * beveled boss is still the 24 m wide bird and the 30 m tall kaiju the room's
 * hit box promises.
 */
function chamferPolys(half: Vec3, radius: number): Vec3[][] {
  if (!(radius > 1e-6)) {
    return boxPolys(half);
  }
  const r = Math.max(0, Math.min(radius, 0.45 * Math.min(half[0], half[1], half[2])));
  const inner: Vec3 = [half[0] - r, half[1] - r, half[2] - r];
  const polys: Vec3[][] = [];
  // The six faces: each plane moved in by the chamfer on its two other axes.
  for (let axis = 0; axis < 3; axis += 1) {
    const j = (axis + 1) % 3;
    const k = (axis + 2) % 3;
    for (const sign of [-1, 1]) {
      polys.push(
        ([
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ] as const).map(([sj, sk]) => {
          const point: Vec3 = [0, 0, 0];
          point[axis] = sign * half[axis];
          point[j] = sj * inner[j];
          point[k] = sk * inner[k];
          return point;
        }),
      );
    }
  }
  // The twelve edges: a quad from one face's edge to the neighbouring face's.
  // Ordered I(-k), J(-k), J(+k), I(+k), which walks around the strip rather
  // than across it (a fan of a crossed quad would fold it in half).
  for (let i = 0; i < 3; i += 1) {
    for (let j = i + 1; j < 3; j += 1) {
      const k = 3 - i - j;
      for (const si of [-1, 1]) {
        for (const sj of [-1, 1]) {
          const onFace = (sk: number): Vec3[] => {
            const onFaceI: Vec3 = [0, 0, 0];
            onFaceI[i] = si * half[i];
            onFaceI[j] = sj * inner[j];
            onFaceI[k] = sk * inner[k];
            const onFaceJ: Vec3 = [0, 0, 0];
            onFaceJ[i] = si * inner[i];
            onFaceJ[j] = sj * half[j];
            onFaceJ[k] = sk * inner[k];
            return [onFaceI, onFaceJ];
          };
          const [a0, b0] = onFace(-1);
          const [a1, b1] = onFace(1);
          polys.push([a0, b0, b1, a1]);
        }
      }
    }
  }
  // The eight corners: one triangle each, joining the three chamfers there.
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        polys.push([
          [sx * half[0], sy * inner[1], sz * inner[2]],
          [sx * inner[0], sy * half[1], sz * inner[2]],
          [sx * inner[0], sy * inner[1], sz * half[2]],
        ]);
      }
    }
  }
  return polys;
}

/** How far a vertex may reach into another part's box and still be shaded dark. */
const AO_REACH = 0.02;

/**
 * The beveled version of `aircraftMesh`, with baked ambient occlusion.
 *
 * `bevel` is in the model's own units (a car is 1.0 long, a boss 1.0 tall), so
 * the same number gives a 4.6 cm car edge and a 30 cm monster edge. A part too
 * thin for that gets the largest chamfer it can hold instead of an inverted one.
 *
 * Occlusion is baked per vertex and costs nothing at draw time: a vertex inside
 * (or touching) another part's box is darkened, and so is any downward face.
 * That is what hides the seams where one box is pushed into another — the tell
 * of a low-poly model is not the polygon count, it is a bright crease at every
 * joint.
 */
export function beveledAircraftMesh(
  parts: readonly BoxPart[],
  bevel = 0.02,
): AircraftMesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const shade: number[] = [];
  const ranges: MeshRange[] = [];
  parts.forEach((part, partIndex) => {
    const half: Vec3 = [part.size[0] / 2, part.size[1] / 2, part.size[2] / 2];
    const start = positions.length / 3;
    for (const poly of chamferPolys(half, bevel)) {
      // Into the part's own place, then wound outward (a chamfer's quad can be
      // built either way round; the centroid is what says which is out).
      const points: Vec3[] = poly.map(([x, y, z]) => [
        x + part.center[0],
        y + part.center[1],
        z + part.center[2],
      ]);
      let normal = normal3(cross3(
        [points[1][0] - points[0][0], points[1][1] - points[0][1], points[1][2] - points[0][2]],
        [points[2][0] - points[0][0], points[2][1] - points[0][1], points[2][2] - points[0][2]],
      ));
      const centroid: Vec3 = [0, 0, 0];
      for (const point of points) {
        centroid[0] += point[0] / points.length;
        centroid[1] += point[1] / points.length;
        centroid[2] += point[2] / points.length;
      }
      const outward: Vec3 = [
        centroid[0] - part.center[0],
        centroid[1] - part.center[1],
        centroid[2] - part.center[2],
      ];
      if (dot3(normal, outward) < 0) {
        points.reverse();
        normal = [-normal[0], -normal[1], -normal[2]];
      }
      const base = positions.length / 3;
      for (const point of points) {
        positions.push(point[0], point[1], point[2]);
        normals.push(normal[0], normal[1], normal[2]);
        let buried = 0;
        parts.forEach((other, otherIndex) => {
          if (otherIndex === partIndex) {
            return;
          }
          if (
            Math.abs(point[0] - other.center[0]) <= other.size[0] / 2 + AO_REACH &&
            Math.abs(point[1] - other.center[1]) <= other.size[1] / 2 + AO_REACH &&
            Math.abs(point[2] - other.center[2]) <= other.size[2] / 2 + AO_REACH
          ) {
            buried += 1;
          }
        });
        let occlusion = 1 - Math.min(0.5, buried * 0.22);
        if (normal[2] < -0.45) {
          occlusion *= 0.8;
        }
        shade.push(Math.max(0.35, Math.min(1, occlusion)));
      }
      for (let corner = 1; corner < points.length - 1; corner += 1) {
        indices.push(base, base + corner, base + corner + 1);
      }
    }
    ranges.push({ start, count: positions.length / 3 - start });
  });
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint16Array(indices),
    shade: new Float32Array(shade),
    ranges,
  };
}

/** A palette entry in the units the shader's NORMALISED byte attribute takes. */
export type Rgb255 = readonly [number, number, number];

const PALETTE_WHITE: Rgb255 = [255, 255, 255];

/**
 * One cross-section of a loft, in the part's own local frame.
 *
 * The loft runs along local +z and every ring is an ellipse in local x/y: `rx`
 * and `ry` are its half-widths, `cx` and `cy` its centre. Sliding those four
 * numbers along z is how a fuselage tapers, a hydrant barrel swells, a tail
 * comes to a point and a monster's chest is rounder than its hips — the shapes
 * a stack of boxes cannot make without a visible step at every joint.
 */
export interface LoftRing {
  z: number;
  rx: number;
  ry: number;
  cx?: number;
  cy?: number;
}

/**
 * A part of a model: a chamfered box, or a loft between rings.
 *
 * The box is the shape this repository already had and is still the right one
 * for a panel, a plate or a strut. A loft is for anything that is ROUND in the
 * world — a fuselage, a barrel, a limb, a torso — because a box's silhouette is
 * a rectangle at every angle and the eye reads that as a crate, which is what
 * the first version of every model on this page was.
 */
export type MeshShape =
  | {
      shape: 'box';
      center: readonly [number, number, number];
      size: readonly [number, number, number];
      bevel?: number;
      rgb?: Rgb255;
    }
  | {
      shape: 'loft';
      rings: readonly LoftRing[];
      /** Radial segments around the ring: 12 is round at a hundred pixels. */
      segments?: number;
      /**
       * Which world axis the loft's local +z becomes.
       *
       * The three choices are CYCLIC permutations of (x, y, z), so each is a
       * rotation and the triangle winding survives: a wing lofted along x, an
       * aeroplane body along y (its nose is -y) and a hydrant barrel along z are
       * the same builder with one word changed.
       */
      axis?: 'x' | 'y' | 'z';
      /** Build the mirror image in x, for a left wing from one written right one. */
      mirrorX?: boolean;
      rgb?: Rgb255;
    };

/** A triangle soup being built for one part, in the model's own coordinates. */
interface PartSoup {
  positions: number[];
  normals: number[];
}

function pushTriangle(soup: PartSoup, points: Vec3[], normals: Vec3[]): void {
  for (let corner = 0; corner < 3; corner += 1) {
    soup.positions.push(points[corner][0], points[corner][1], points[corner][2]);
    soup.normals.push(normals[corner][0], normals[corner][1], normals[corner][2]);
  }
}

/** The faces of a chamfered box, wound outward and flat-shaded. */
function boxSoup(
  center: readonly [number, number, number],
  size: readonly [number, number, number],
  bevel: number,
): PartSoup {
  const soup: PartSoup = { positions: [], normals: [] };
  const half: Vec3 = [size[0] / 2, size[1] / 2, size[2] / 2];
  for (const poly of chamferPolys(half, bevel)) {
    const points: Vec3[] = poly.map(([x, y, z]) => [
      x + center[0],
      y + center[1],
      z + center[2],
    ]);
    let normal = normal3(
      cross3(
        [points[1][0] - points[0][0], points[1][1] - points[0][1], points[1][2] - points[0][2]],
        [points[2][0] - points[0][0], points[2][1] - points[0][1], points[2][2] - points[0][2]],
      ),
    );
    const centroid: Vec3 = [0, 0, 0];
    for (const point of points) {
      centroid[0] += point[0] / points.length;
      centroid[1] += point[1] / points.length;
      centroid[2] += point[2] / points.length;
    }
    const outward: Vec3 = [
      centroid[0] - center[0],
      centroid[1] - center[1],
      centroid[2] - center[2],
    ];
    if (dot3(normal, outward) < 0) {
      points.reverse();
      normal = [-normal[0], -normal[1], -normal[2]];
    }
    const flat: Vec3[] = points.map(() => normal);
    for (let corner = 1; corner < points.length - 1; corner += 1) {
      pushTriangle(soup, [points[0], points[corner], points[corner + 1]], [flat[0], flat[corner], flat[corner + 1]]);
    }
  }
  return soup;
}

/**
 * The surface of a lofted body, wound outward, with a SMOOTH normal per ring
 * vertex.
 *
 * The normal is the cross product of the two surface tangents at the vertex:
 * one around the ring, one along the loft (which is where the radius and centre
 * slopes enter). That is what makes a twelve-segment barrel read as round rather
 * than as a dodecagon, and it is the difference between a monster's arm and a
 * length of guttering.
 */
function loftsSoup(
  rings: readonly LoftRing[],
  segments: number,
  axis: 'x' | 'y' | 'z',
  mirrorX: boolean,
): PartSoup {
  const soup: PartSoup = { positions: [], normals: [] };
  const ordered = [...rings].sort((a, b) => a.z - b.z);
  if (ordered.length < 2) {
    return soup;
  }
  const count = Math.max(3, Math.round(segments));
  // A cyclic permutation is a rotation, so the winding stays outward-facing.
  const toWorld = (x: number, y: number, z: number): Vec3 =>
    axis === 'x' ? [z, x, y] : axis === 'y' ? [y, z, x] : [x, y, z];
  const ringPoints: Vec3[][] = [];
  const ringNormals: Vec3[][] = [];
  ordered.forEach((ring, index) => {
    const prev = ordered[Math.max(0, index - 1)];
    const next = ordered[Math.min(ordered.length - 1, index + 1)];
    const span = Math.max(1e-5, next.z - prev.z);
    const drx = (next.rx - prev.rx) / span;
    const dry = (next.ry - prev.ry) / span;
    const dcx = ((next.cx ?? 0) - (prev.cx ?? 0)) / span;
    const dcy = ((next.cy ?? 0) - (prev.cy ?? 0)) / span;
    const points: Vec3[] = [];
    const normals: Vec3[] = [];
    for (let step = 0; step <= count; step += 1) {
      const angle = (step / count) * Math.PI * 2;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const around: Vec3 = [-ring.rx * sin, ring.ry * cos, 0];
      const along: Vec3 = [dcx + drx * cos, dcy + dry * sin, 1];
      points.push([
        (ring.cx ?? 0) + ring.rx * cos,
        (ring.cy ?? 0) + ring.ry * sin,
        ring.z,
      ]);
      normals.push(normal3(cross3(around, along)));
    }
    ringPoints.push(points);
    ringNormals.push(normals);
  });
  for (let band = 0; band < ordered.length - 1; band += 1) {
    for (let step = 0; step < count; step += 1) {
      const a = ringPoints[band][step];
      const b = ringPoints[band][step + 1];
      const c = ringPoints[band + 1][step + 1];
      const d = ringPoints[band + 1][step];
      const na = ringNormals[band][step];
      const nb = ringNormals[band][step + 1];
      const nc = ringNormals[band + 1][step + 1];
      const nd = ringNormals[band + 1][step];
      pushTriangle(
        soup,
        [a, b, c].map(([x, y, z]) => toWorld(x, y, z)),
        [na, nb, nc].map(([x, y, z]) => toWorld(x, y, z)),
      );
      pushTriangle(
        soup,
        [a, c, d].map(([x, y, z]) => toWorld(x, y, z)),
        [na, nc, nd].map(([x, y, z]) => toWorld(x, y, z)),
      );
    }
  }
  // The ends, fanned to the ring's own centre: an open tube reads as a pipe cut
  // off rather than as a body, and the flat cap catches the light like a face.
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  const bottom = toWorld(first.cx ?? 0, first.cy ?? 0, first.z);
  const bottomNormal = toWorld(0, 0, -1);
  const top = toWorld(last.cx ?? 0, last.cy ?? 0, last.z);
  const topNormal = toWorld(0, 0, 1);
  const bottomRing = ringPoints[0].map(([x, y, z]) => toWorld(x, y, z));
  const topRing = ringPoints[ordered.length - 1].map(([x, y, z]) => toWorld(x, y, z));
  for (let step = 0; step < count; step += 1) {
    pushTriangle(
      soup,
      [bottom, bottomRing[step + 1], bottomRing[step]],
      [bottomNormal, bottomNormal, bottomNormal],
    );
    pushTriangle(
      soup,
      [top, topRing[step], topRing[step + 1]],
      [topNormal, topNormal, topNormal],
    );
  }
  if (mirrorX) {
    for (let index = 0; index < soup.positions.length; index += 3) {
      soup.positions[index] = -soup.positions[index];
      soup.normals[index] = -soup.normals[index];
    }
    // Mirroring reverses the winding, so each triangle is reordered to keep its
    // front face on the outside.
    for (let index = 0; index < soup.positions.length; index += 9) {
      for (let channel = 0; channel < 3; channel += 1) {
        const second = soup.positions[index + 3 + channel];
        soup.positions[index + 3 + channel] = soup.positions[index + 6 + channel];
        soup.positions[index + 6 + channel] = second;
        const normal = soup.normals[index + 3 + channel];
        soup.normals[index + 3 + channel] = soup.normals[index + 6 + channel];
        soup.normals[index + 6 + channel] = normal;
      }
    }
  }
  return soup;
}

/**
 * A model made of lofts and chamfered boxes, with baked occlusion and a palette.
 *
 * This is the builder the drive page's props, fliers and monsters use, and it is
 * the same idea the baked saloon follows: a shape with a real silhouette, a
 * colour per part and a crease that is dark instead of bright. The boxes are
 * still here because a plate, a strut or a roof bar genuinely is a box; what is
 * new is that nothing that is round in life has to be built out of them.
 *
 * Occlusion is baked once per mesh: a vertex inside another part's bounds is
 * darkened (a shoulder, a wheel against its strut), and a downward face is cut a
 * little further. It is what hides the seams between the parts of one animal.
 */
export function detailedMesh(parts: readonly MeshShape[], bevel = 0.01): AircraftMesh {
  const soups = parts.map((part) =>
    part.shape === 'box'
      ? boxSoup(part.center, part.size, part.bevel ?? bevel)
      : loftsSoup(part.rings, part.segments ?? 12, part.axis ?? 'z', part.mirrorX ?? false),
  );
  const bounds = soups.map((soup) => {
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let index = 0; index < soup.positions.length; index += 3) {
      for (let channel = 0; channel < 3; channel += 1) {
        min[channel] = Math.min(min[channel], soup.positions[index + channel]);
        max[channel] = Math.max(max[channel], soup.positions[index + channel]);
      }
    }
    return { min, max };
  });
  const positions: number[] = [];
  const normals: number[] = [];
  const shade: number[] = [];
  const colours: number[] = [];
  const ranges: MeshRange[] = [];
  soups.forEach((soup, partIndex) => {
    const start = positions.length / 3;
    for (let index = 0; index < soup.positions.length; index += 3) {
      const x = soup.positions[index];
      const y = soup.positions[index + 1];
      const z = soup.positions[index + 2];
      positions.push(x, y, z);
      const nx = soup.normals[index];
      const ny = soup.normals[index + 1];
      const nz = soup.normals[index + 2];
      normals.push(nx, ny, nz);
      let buried = 0;
      bounds.forEach((box, other) => {
        if (other === partIndex) {
          return;
        }
        if (
          x >= box.min[0] - AO_REACH &&
          x <= box.max[0] + AO_REACH &&
          y >= box.min[1] - AO_REACH &&
          y <= box.max[1] + AO_REACH &&
          z >= box.min[2] - AO_REACH &&
          z <= box.max[2] + AO_REACH
        ) {
          buried += 1;
        }
      });
      let occlusion = 1 - Math.min(0.5, buried * 0.22);
      if (nz < -0.45) {
        occlusion *= 0.8;
      }
      shade.push(Math.max(0.35, Math.min(1, occlusion)));
    }
    const count = positions.length / 3 - start;
    const rgb = parts[partIndex].rgb ?? PALETTE_WHITE;
    for (let vertex = 0; vertex < count; vertex += 1) {
      colours.push(Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2]));
    }
    ranges.push({ start, count });
  });
  const vertices = positions.length / 3;
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    // Unwelded, so the index buffer is just the vertices in order: the builder
    // emits no shared corner, which is what lets one draw call carry every face
    // normal a loft gave it.
    indices: Uint16Array.from({ length: vertices }, (_, index) => index),
    shade: new Float32Array(shade),
    colours: Uint8Array.from(colours),
    ranges,
  };
}

/**
 * A detailed aeroplane, kept for pages that want a fixed-wing model. The drive
 * page's flier is now the Apache in `drive/vehicle-model.ts`, so nothing in this
 * repository draws this mesh; it remains as the airframe the bake was built for.
 *
 * `AIRPLANE_PARTS` above is the world page's aeroplane and it stays cheap on
 * purpose — an ADS-B dot is priced at ~26 px and there are dozens of them, so
 * four boxes is the right answer there. A flier in a street room is one model,
 * eleven metres across, close enough that a box reads as a crate with a wing
 * glued on: this is the same trade the traffic car made when it was given the
 * baked saloon, and the silhouette is what buys it — a tapering fuselage, wings
 * with dihedral and sweep, a fin that steps back, a canopy, a spinner and a prop.
 *
 * Units are the wingspan again (x from -0.5 to 0.5), the nose is at -y and up is
 * +z, so `planeModelMatrix` sizes it exactly as it sized the boxes and nothing
 * about altitude, heading, pitch or bank had to move.
 *
 * The palette is a CONTRACT, not decoration: the airframe is white so the
 * player's paint tints it (sky blue for you, orange for another driver), while
 * glass, tyres and the prop keep their own dark shades under that same tint —
 * which is why a plane can be any colour and still have a windscreen.
 */
const AIRFRAME: Rgb255 = [246, 246, 242];
const GLASS: Rgb255 = [58, 74, 94];
const METAL: Rgb255 = [196, 202, 210];
const TYRE: Rgb255 = [34, 36, 42];
const PROP: Rgb255 = [46, 48, 54];

export const AEROPLANE_PARTS: readonly MeshShape[] = [
  // The body: a loft along its own length, nose at -y. `rx` is the half height
  // and `ry` the half width, because the cyclic `axis: 'y'` mapping turns the
  // ring's local x into world z and local y into world x.
  {
    shape: 'loft',
    axis: 'y',
    segments: 14,
    rgb: AIRFRAME,
    rings: [
      { z: -0.4, rx: 0.012, ry: 0.012 },
      { z: -0.36, rx: 0.042, ry: 0.044, cx: 0.004 },
      { z: -0.24, rx: 0.058, ry: 0.066, cx: 0.01 },
      { z: -0.06, rx: 0.064, ry: 0.072, cx: 0.012 },
      { z: 0.12, rx: 0.06, ry: 0.068, cx: 0.01 },
      { z: 0.3, rx: 0.044, ry: 0.05, cx: 0.02 },
      { z: 0.42, rx: 0.028, ry: 0.032, cx: 0.038 },
      { z: 0.46, rx: 0.012, ry: 0.014, cx: 0.05 },
    ],
  },
  // The spinner, a cone in front of the body.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: METAL,
    rings: [
      { z: -0.46, rx: 0.004, ry: 0.004, cx: 0.006 },
      { z: -0.43, rx: 0.02, ry: 0.02, cx: 0.006 },
      { z: -0.4, rx: 0.03, ry: 0.03, cx: 0.006 },
    ],
  },
  // Two blades, along z, because that is the axis a prop turns about here.
  {
    shape: 'loft',
    segments: 8,
    rgb: PROP,
    rings: [
      { z: -0.19, rx: 0.003, ry: 0.006, cy: -0.45 },
      { z: -0.14, rx: 0.006, ry: 0.018, cy: -0.45 },
      { z: 0.0, rx: 0.007, ry: 0.022, cy: -0.45 },
      { z: 0.14, rx: 0.006, ry: 0.018, cy: -0.45 },
      { z: 0.19, rx: 0.003, ry: 0.006, cy: -0.45 },
    ],
  },
  // The canopy, on top of the body and tinted: the one part that says "cockpit"
  // rather than "aeroplane shape".
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: GLASS,
    rings: [
      { z: -0.22, rx: 0.008, ry: 0.01, cx: 0.06 },
      { z: -0.16, rx: 0.03, ry: 0.034, cx: 0.072 },
      { z: -0.04, rx: 0.038, ry: 0.044, cx: 0.078 },
      { z: 0.04, rx: 0.03, ry: 0.038, cx: 0.074 },
      { z: 0.08, rx: 0.012, ry: 0.018, cx: 0.066 },
    ],
  },
  // The wings: chord, thickness, sweep and dihedral are all in the rings, and
  // the left panel is this one mirrored rather than written twice.
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: AIRFRAME,
    rings: [
      { z: 0.03, rx: 0.115, ry: 0.024, cx: -0.02, cy: -0.004 },
      { z: 0.18, rx: 0.108, ry: 0.02, cx: -0.012, cy: 0.006 },
      { z: 0.32, rx: 0.092, ry: 0.016, cx: 0.0, cy: 0.018 },
      { z: 0.43, rx: 0.07, ry: 0.011, cx: 0.016, cy: 0.03 },
      { z: 0.49, rx: 0.04, ry: 0.007, cx: 0.03, cy: 0.04 },
      { z: 0.5, rx: 0.012, ry: 0.003, cx: 0.036, cy: 0.043 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: AIRFRAME,
    mirrorX: true,
    rings: [
      { z: 0.03, rx: 0.115, ry: 0.024, cx: -0.02, cy: -0.004 },
      { z: 0.18, rx: 0.108, ry: 0.02, cx: -0.012, cy: 0.006 },
      { z: 0.32, rx: 0.092, ry: 0.016, cx: 0.0, cy: 0.018 },
      { z: 0.43, rx: 0.07, ry: 0.011, cx: 0.016, cy: 0.03 },
      { z: 0.49, rx: 0.04, ry: 0.007, cx: 0.03, cy: 0.04 },
      { z: 0.5, rx: 0.012, ry: 0.003, cx: 0.036, cy: 0.043 },
    ],
  },
  // The tailplane, and its mirror.
  {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    rgb: AIRFRAME,
    rings: [
      { z: 0.02, rx: 0.052, ry: 0.01, cx: 0.415, cy: 0.052 },
      { z: 0.11, rx: 0.046, ry: 0.008, cx: 0.428, cy: 0.06 },
      { z: 0.18, rx: 0.03, ry: 0.006, cx: 0.442, cy: 0.066 },
      { z: 0.2, rx: 0.01, ry: 0.003, cx: 0.45, cy: 0.069 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    rgb: AIRFRAME,
    mirrorX: true,
    rings: [
      { z: 0.02, rx: 0.052, ry: 0.01, cx: 0.415, cy: 0.052 },
      { z: 0.11, rx: 0.046, ry: 0.008, cx: 0.428, cy: 0.06 },
      { z: 0.18, rx: 0.03, ry: 0.006, cx: 0.442, cy: 0.066 },
      { z: 0.2, rx: 0.01, ry: 0.003, cx: 0.45, cy: 0.069 },
    ],
  },
  // The fin: a lofted plate, sweeping back as it rises.
  {
    shape: 'loft',
    segments: 8,
    rgb: AIRFRAME,
    rings: [
      { z: 0.05, rx: 0.013, ry: 0.07, cy: 0.4 },
      { z: 0.15, rx: 0.011, ry: 0.062, cy: 0.418 },
      { z: 0.24, rx: 0.008, ry: 0.045, cy: 0.438 },
      { z: 0.3, rx: 0.004, ry: 0.024, cy: 0.452 },
    ],
  },
  // Wheels and struts: a flier that comes down looks like a plane on its gear
  // rather than a hull resting on nothing.
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: TYRE,
    rings: [
      { z: -0.012, rx: 0.026, ry: 0.026, cx: -0.24, cy: -0.075 },
      { z: 0.012, rx: 0.026, ry: 0.026, cx: -0.24, cy: -0.075 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: TYRE,
    rings: [
      { z: 0.132, rx: 0.03, ry: 0.03, cx: 0.02, cy: -0.08 },
      { z: 0.158, rx: 0.03, ry: 0.03, cx: 0.02, cy: -0.08 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: TYRE,
    mirrorX: true,
    rings: [
      { z: 0.132, rx: 0.03, ry: 0.03, cx: 0.02, cy: -0.08 },
      { z: 0.158, rx: 0.03, ry: 0.03, cx: 0.02, cy: -0.08 },
    ],
  },
  { shape: 'box', center: [0, -0.26, -0.045], size: [0.018, 0.02, 0.075], rgb: METAL },
  { shape: 'box', center: [0.145, 0.02, -0.055], size: [0.02, 0.024, 0.07], rgb: METAL },
  { shape: 'box', center: [-0.145, 0.02, -0.055], size: [0.02, 0.024, 0.07], rgb: METAL },
];

/** The detailed aeroplane above, beveled and palette-shaded. */
export function detailedAirplaneMesh(): AircraftMesh {
  return detailedMesh(AEROPLANE_PARTS, 0.008);
}

/**
 * The families of airliner the world view draws.
 *
 * One shape cannot be a 737 and a 747: a jumbo has four engines and a much
 * longer body, a regional jet is small and straight-winged, and a turboprop
 * carries propellers on its wings. These are the five families the callsign
 * lookup can tell apart with only the manufacturer and type string.
 */
export type AircraftKind =
  | 'narrowbody'
  | 'widebody'
  | 'jumbo'
  | 'regional'
  | 'prop'
  | 'light'
  | 'bizjet';

export const AIRCRAFT_KINDS: readonly AircraftKind[] = [
  'narrowbody',
  'widebody',
  'jumbo',
  'regional',
  'prop',
  'light',
  'bizjet',
];

/**
 * Relative size of each family on screen.
 *
 * The wingspan is held near 26 px so a plane is visible at every zoom, but a
 * 747 must still read as bigger than a CRJ beside it: these multiply the
 * on-screen span and the actual wingspan ratios (about 68 m against 26 m) are
 * compressed into a factor the eye can still see.
 */
export const AIRCRAFT_KIND_SCALE: Record<AircraftKind, number> = {
  narrowbody: 1,
  widebody: 1.22,
  jumbo: 1.35,
  regional: 0.78,
  prop: 0.8,
  light: 0.58,
  bizjet: 0.86,
};

export function aircraftKindScale(kind: AircraftKind): number {
  return AIRCRAFT_KIND_SCALE[kind];
}

/**
 * Which family a directory answer names, from the manufacturer and type.
 *
 * An unknown or missing type is a narrowbody, the most common airliner, so the
 * model is always a complete aircraft rather than a default box.
 */
export function aircraftKind(
  manufacturer: string | null | undefined,
  type: string | null | undefined,
): AircraftKind {
  const text = `${manufacturer ?? ''} ${type ?? ''}`.toUpperCase();
  if (!text.trim()) return 'narrowbody';
  if (
    /(^|[^0-9])(747|A380|A340|B74[0-9]|A38[0-9]|A34[0-9])([^0-9]|$)/.test(text)
  ) {
    return 'jumbo';
  }
  if (
    /(^|[^0-9])(777|787|767|A330|A350|A332|A333|A359|B77[0-9]|B78[0-9]|MD11|DC10|L1011|IL96)([^0-9]|$)/.test(
      text,
    )
  ) {
    return 'widebody';
  }
  if (
    /(GULFSTREAM|GLOBAL|CHALLENGER|LEARJET|CITATION|PHENOM|LEGACY|PRAETOR|FALCON|HAWKER|BEECHJET|HONDAJET|PREMIER| INSPIRATION)/.test(
      text,
    )
  ) {
    return 'bizjet';
  }
  if (
    /(CRJ|ERJ|EMB|EMBRAER|E170|E175|E190|E195|E75[0-9]|RJ85|BAE146|MD8[0-9]|SU95)/.test(text)
  ) {
    return 'regional';
  }
  if (
    /(CESSNA|CIRRUS|PIPER|MOONEY|BONANZA|ROBINSON|TECNAM|SKYHAWK|SKYLARK|ARCHER|SR20|SR22|DA40|DA42|PA-?2[68]|PA-?3[24]|PA-?46|172|182)/.test(
      text,
    )
  ) {
    return 'light';
  }
  if (
    /(ATR|DH8|DASH|DE HAVILLAND|Q400|SF34|SAAB|C130|PC12|KING AIR|BE20|B190)/.test(
      text,
    )
  ) {
    return 'prop';
  }
  return 'narrowbody';
}

/**
 * Which paint colour a part of an airliner takes from its airline's livery.
 *
 * Real airliners follow the same plan: the fuselage and engine cowlings carry
 * the main airline colour (often white), the vertical fin carries the second
 * colour, the wings and tailplane are light grey, and the cockpit glass and
 * propeller blades stay dark whatever the airline.
 */
export type LiveryRole =
  | 'fuselage'
  | 'wing'
  | 'tail'
  | 'engine'
  | 'glass'
  | 'prop'
  | 'gear';

const WING_GREY: Rgb255 = [208, 212, 218];
const GLASS_DARK: Rgb255 = [36, 48, 64];
const PROP_DARK: Rgb255 = [40, 42, 48];
const GEAR_DARK: Rgb255 = [34, 36, 42];

/**
 * The detailed airliner mesh for one family, with the role of every part.
 *
 * Built in the same units as the old four-box model: wingspan 1.0 across x,
 * nose at -y, up +z. The parts are lofts, so the body is round, the wings sweep
 * back and taper, the fin rises and sweeps, and the engines hang under the
 * wings. The roles line up with `mesh.ranges`, which is how the renderer gives
 * each part its livery colour in one draw per part.
 */
function airlinerParts(kind: AircraftKind): {
  parts: MeshShape[];
  roles: LiveryRole[];
} {
  const parts: MeshShape[] = [];
  const roles: LiveryRole[] = [];
  const add = (role: LiveryRole, shape: MeshShape): void => {
    parts.push(shape);
    roles.push(role);
  };
  const prop = kind === 'prop';
  const sweep =
    kind === 'prop'
      ? 0.02
      : kind === 'regional'
        ? 0.055
        : kind === 'widebody'
          ? 0.105
          : kind === 'jumbo'
            ? 0.115
            : 0.085;

  // Fuselage: a rounded body tapering to a nose and an upswept tail cone.
  add('fuselage', {
    shape: 'loft',
    axis: 'y',
    segments: 16,
    rings: [
      { z: -0.53, rx: 0.008, ry: 0.008 },
      { z: -0.5, rx: 0.035, ry: 0.035 },
      { z: -0.42, rx: 0.054, ry: 0.054 },
      { z: -0.2, rx: 0.062, ry: 0.062 },
      { z: 0.1, rx: 0.062, ry: 0.062 },
      { z: 0.34, rx: 0.052, ry: 0.05, cx: 0.01 },
      { z: 0.48, rx: 0.03, ry: 0.028, cx: 0.03 },
      { z: 0.54, rx: 0.01, ry: 0.012, cx: 0.048 },
    ],
  });

  // Cockpit glazing: a dark panel on top of the nose.
  add('glass', {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rings: [
      { z: -0.47, rx: 0.008, ry: 0.012, cx: 0.026 },
      { z: -0.43, rx: 0.018, ry: 0.026, cx: 0.036 },
      { z: -0.39, rx: 0.02, ry: 0.03, cx: 0.038 },
      { z: -0.35, rx: 0.012, ry: 0.022, cx: 0.036 },
    ],
  });

  // Cabin windows: a dark glass strip along each side of the body. At 26 px
  // this is the one line that reads as an airliner rather than a plain tube.
  for (const side of [1, -1]) {
    add('glass', {
      shape: 'loft',
      axis: 'y',
      segments: 6,
      rings: [
        { z: -0.34, rx: 0.007, ry: 0.004, cx: 0.012, cy: side * 0.05 },
        { z: -0.1, rx: 0.009, ry: 0.004, cx: 0.016, cy: side * 0.061 },
        { z: 0.16, rx: 0.009, ry: 0.004, cx: 0.016, cy: side * 0.061 },
        { z: 0.32, rx: 0.007, ry: 0.004, cx: 0.022, cy: side * 0.048 },
      ],
    });
  }

  // Cheatline: a thin accent stripe below the windows, in the airline's second
  // colour, so even an unknown airline keeps the shape of a livery.
  for (const side of [1, -1]) {
    add('tail', {
      shape: 'loft',
      axis: 'y',
      segments: 6,
      rings: [
        { z: -0.32, rx: 0.005, ry: 0.004, cx: -0.02, cy: side * 0.048 },
        { z: -0.05, rx: 0.006, ry: 0.004, cx: -0.026, cy: side * 0.06 },
        { z: 0.2, rx: 0.006, ry: 0.004, cx: -0.02, cy: side * 0.056 },
        { z: 0.34, rx: 0.005, ry: 0.004, cx: -0.008, cy: side * 0.042 },
      ],
    });
  }

  // Wings: swept back, tapering and rising slightly at the tip.
  const wingRings: LoftRing[] = [
    { z: 0.045, rx: 0.105, ry: 0.018, cx: -0.005, cy: -0.018 },
    { z: 0.16, rx: 0.095, ry: 0.016, cx: 0.02 + sweep * 0.3, cy: -0.012 },
    { z: 0.3, rx: 0.078, ry: 0.013, cx: 0.05 + sweep * 0.6, cy: -0.002 },
    { z: 0.42, rx: 0.055, ry: 0.01, cx: 0.075 + sweep * 0.85, cy: 0.008 },
    { z: 0.5, rx: 0.03, ry: 0.006, cx: 0.09 + sweep, cy: 0.014 },
  ];
  add('wing', { shape: 'loft', axis: 'x', segments: 10, rings: wingRings });
  add('wing', {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    mirrorX: true,
    rings: wingRings,
  });

  // Winglets standing up from each wing tip.
  const wingletRings: LoftRing[] = [
    { z: 0.015, rx: 0.005, ry: 0.03, cx: 0.5, cy: 0.09 + sweep + 0.05 },
    { z: 0.05, rx: 0.004, ry: 0.02, cx: 0.505, cy: 0.09 + sweep + 0.06 },
    { z: 0.09, rx: 0.002, ry: 0.008, cx: 0.51, cy: 0.09 + sweep + 0.07 },
  ];
  add('wing', { shape: 'loft', segments: 6, rings: wingletRings });
  add('wing', { shape: 'loft', segments: 6, mirrorX: true, rings: wingletRings });

  // Tailplane: the small horizontal stabiliser each side of the tail.
  const tailRings: LoftRing[] = [
    { z: 0.03, rx: 0.07, ry: 0.01, cx: 0.4, cy: 0.02 },
    { z: 0.12, rx: 0.055, ry: 0.008, cx: 0.425, cy: 0.026 },
    { z: 0.2, rx: 0.03, ry: 0.005, cx: 0.45, cy: 0.034 },
  ];
  add('wing', { shape: 'loft', axis: 'x', segments: 8, rings: tailRings });
  add('wing', {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    mirrorX: true,
    rings: tailRings,
  });

  // Fin: the vertical tail, the part that carries the airline's second colour.
  add('tail', {
    shape: 'loft',
    segments: 8,
    rings: [
      { z: 0.02, rx: 0.012, ry: 0.1, cy: 0.38 },
      { z: 0.1, rx: 0.011, ry: 0.085, cy: 0.42 },
      { z: 0.19, rx: 0.008, ry: 0.055, cy: 0.47 },
      { z: 0.25, rx: 0.004, ry: 0.03, cy: 0.51 },
    ],
  });

  // Landing gear: three struts and wheels, so a model on the ground sits on
  // its gear instead of floating inside the terrain.
  add('gear', { shape: 'box', center: [0, -0.33, -0.09], size: [0.012, 0.018, 0.06] });
  add('gear', {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    rings: [
      { z: -0.009, rx: 0.016, ry: 0.016, cx: -0.33, cy: -0.112 },
      { z: 0.009, rx: 0.016, ry: 0.016, cx: -0.33, cy: -0.112 },
    ],
  });
  for (const side of [1, -1]) {
    add('gear', {
      shape: 'box',
      center: [side * 0.12, 0.03, -0.09],
      size: [0.014, 0.02, 0.06],
    });
    add('gear', {
      shape: 'loft',
      axis: 'x',
      segments: 8,
      rings: [
        { z: side * 0.12 - 0.011, rx: 0.02, ry: 0.02, cx: 0.03, cy: -0.116 },
        { z: side * 0.12 + 0.011, rx: 0.02, ry: 0.02, cx: 0.03, cy: -0.116 },
      ],
    });
  }

  // Engines: two under the wings, or four for a jumbo. A turboprop gets a
  // smaller nacelle and a cross of propeller blades instead of a jet pod.
  const engineScale = prop ? 0.75 : kind === 'jumbo' ? 0.9 : 1;
  const engineX = kind === 'jumbo' ? [0.23, 0.38] : [0.26];
  for (const side of [1, -1]) {
    for (const engine of engineX) {
      const x = engine * side;
      add('engine', {
        shape: 'loft',
        axis: 'y',
        segments: 12,
        rings: [
          { z: -0.12, rx: 0.03 * engineScale, ry: 0.03 * engineScale, cx: -0.085, cy: x },
          { z: -0.08, rx: 0.038 * engineScale, ry: 0.038 * engineScale, cx: -0.085, cy: x },
          { z: 0.05, rx: 0.036 * engineScale, ry: 0.036 * engineScale, cx: -0.082, cy: x },
          { z: 0.12, rx: 0.026 * engineScale, ry: 0.026 * engineScale, cx: -0.08, cy: x },
        ],
      });
      if (!prop) {
        // Pylon: the grey blade that joins the pod to the wing.
        add('wing', {
          shape: 'box',
          center: [x, -0.02, -0.042],
          size: [0.02, 0.07, 0.04],
        });
        continue;
      }
      add('prop', {
        shape: 'loft',
        axis: 'y',
        segments: 8,
        rings: [
          { z: -0.17, rx: 0.006, ry: 0.006, cx: -0.085, cy: x },
          { z: -0.14, rx: 0.022, ry: 0.022, cx: -0.085, cy: x },
          { z: -0.12, rx: 0.028, ry: 0.028, cx: -0.085, cy: x },
        ],
      });
      add('prop', {
        shape: 'loft',
        segments: 6,
        rings: [
          { z: -0.085 - 0.075, rx: 0.004, ry: 0.008, cx: x, cy: -0.15 },
          { z: -0.085, rx: 0.006, ry: 0.016, cx: x, cy: -0.15 },
          { z: -0.085 + 0.075, rx: 0.004, ry: 0.008, cx: x, cy: -0.15 },
        ],
      });
      add('prop', {
        shape: 'loft',
        axis: 'x',
        segments: 6,
        rings: [
          { z: x - 0.075, rx: 0.008, ry: 0.004, cx: -0.15, cy: -0.085 },
          { z: x, rx: 0.016, ry: 0.006, cx: -0.15, cy: -0.085 },
          { z: x + 0.075, rx: 0.008, ry: 0.004, cx: -0.15, cy: -0.085 },
        ],
      });
    }
  }
  return { parts, roles };
}

/** A small single-engine light aircraft: straight wing, fixed gear, nose prop. */
function lightParts(): { parts: MeshShape[]; roles: LiveryRole[] } {
  const parts: MeshShape[] = [];
  const roles: LiveryRole[] = [];
  const add = (role: LiveryRole, shape: MeshShape): void => {
    parts.push(shape);
    roles.push(role);
  };

  add('fuselage', {
    shape: 'loft',
    axis: 'y',
    segments: 12,
    rings: [
      { z: -0.44, rx: 0.018, ry: 0.018 },
      { z: -0.38, rx: 0.042, ry: 0.04 },
      { z: -0.2, rx: 0.052, ry: 0.05 },
      { z: 0.05, rx: 0.054, ry: 0.05 },
      { z: 0.3, rx: 0.04, ry: 0.036, cx: 0.01 },
      { z: 0.46, rx: 0.016, ry: 0.014, cx: 0.035 },
    ],
  });

  add('glass', {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rings: [
      { z: -0.32, rx: 0.008, ry: 0.012, cx: 0.038 },
      { z: -0.22, rx: 0.028, ry: 0.03, cx: 0.055 },
      { z: -0.06, rx: 0.032, ry: 0.034, cx: 0.058 },
      { z: 0.04, rx: 0.018, ry: 0.022, cx: 0.052 },
    ],
  });

  for (const side of [1, -1]) {
    add('tail', {
      shape: 'loft',
      axis: 'y',
      segments: 6,
      rings: [
        { z: -0.3, rx: 0.005, ry: 0.004, cx: -0.012, cy: side * 0.042 },
        { z: -0.05, rx: 0.006, ry: 0.004, cx: -0.014, cy: side * 0.049 },
        { z: 0.26, rx: 0.005, ry: 0.004, cx: 0.004, cy: side * 0.038 },
      ],
    });
  }

  const wingRings: LoftRing[] = [
    { z: 0.02, rx: 0.1, ry: 0.011, cx: -0.06, cy: 0.03 },
    { z: 0.2, rx: 0.094, ry: 0.01, cx: -0.054, cy: 0.034 },
    { z: 0.4, rx: 0.072, ry: 0.008, cx: -0.042, cy: 0.038 },
    { z: 0.5, rx: 0.042, ry: 0.006, cx: -0.03, cy: 0.04 },
  ];
  add('wing', { shape: 'loft', axis: 'x', segments: 10, rings: wingRings });
  add('wing', { shape: 'loft', axis: 'x', segments: 10, mirrorX: true, rings: wingRings });

  const tailRings: LoftRing[] = [
    { z: 0.02, rx: 0.05, ry: 0.007, cx: 0.4, cy: 0.03 },
    { z: 0.1, rx: 0.038, ry: 0.005, cx: 0.43, cy: 0.034 },
    { z: 0.16, rx: 0.02, ry: 0.003, cx: 0.45, cy: 0.038 },
  ];
  add('wing', { shape: 'loft', axis: 'x', segments: 8, rings: tailRings });
  add('wing', {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    mirrorX: true,
    rings: tailRings,
  });

  add('tail', {
    shape: 'loft',
    segments: 8,
    rings: [
      { z: 0.04, rx: 0.009, ry: 0.085, cy: 0.42 },
      { z: 0.12, rx: 0.008, ry: 0.065, cy: 0.445 },
      { z: 0.2, rx: 0.005, ry: 0.038, cy: 0.47 },
      { z: 0.24, rx: 0.003, ry: 0.018, cy: 0.485 },
    ],
  });

  // Nose spinner and a cross of two propeller blades.
  add('prop', {
    shape: 'loft',
    axis: 'y',
    segments: 8,
    rings: [
      { z: -0.5, rx: 0.008, ry: 0.008 },
      { z: -0.47, rx: 0.022, ry: 0.022 },
      { z: -0.44, rx: 0.03, ry: 0.03 },
    ],
  });
  add('prop', {
    shape: 'loft',
    segments: 6,
    rings: [
      { z: -0.12, rx: 0.004, ry: 0.008, cy: -0.49 },
      { z: 0, rx: 0.007, ry: 0.014, cy: -0.49 },
      { z: 0.12, rx: 0.004, ry: 0.008, cy: -0.49 },
    ],
  });
  add('prop', {
    shape: 'loft',
    axis: 'x',
    segments: 6,
    rings: [
      { z: -0.12, rx: 0.008, ry: 0.004, cx: -0.49, cy: 0 },
      { z: 0, rx: 0.014, ry: 0.007, cx: -0.49, cy: 0 },
      { z: 0.12, rx: 0.008, ry: 0.004, cx: -0.49, cy: 0 },
    ],
  });

  add('gear', { shape: 'box', center: [0, -0.24, -0.04], size: [0.01, 0.014, 0.05] });
  add('gear', {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    rings: [
      { z: -0.008, rx: 0.018, ry: 0.018, cx: -0.24, cy: -0.075 },
      { z: 0.008, rx: 0.018, ry: 0.018, cx: -0.24, cy: -0.075 },
    ],
  });
  for (const side of [1, -1]) {
    add('gear', {
      shape: 'box',
      center: [side * 0.14, 0.02, -0.05],
      size: [0.012, 0.016, 0.05],
    });
    add('gear', {
      shape: 'loft',
      axis: 'x',
      segments: 8,
      rings: [
        { z: side * 0.14 - 0.008, rx: 0.02, ry: 0.02, cx: 0.02, cy: -0.088 },
        { z: side * 0.14 + 0.008, rx: 0.02, ry: 0.02, cx: 0.02, cy: -0.088 },
      ],
    });
  }

  return { parts, roles };
}

/** A business jet: slim body, swept wings, T-tail and two rear-fuselage engines. */
function bizjetParts(): { parts: MeshShape[]; roles: LiveryRole[] } {
  const parts: MeshShape[] = [];
  const roles: LiveryRole[] = [];
  const add = (role: LiveryRole, shape: MeshShape): void => {
    parts.push(shape);
    roles.push(role);
  };

  add('fuselage', {
    shape: 'loft',
    axis: 'y',
    segments: 14,
    rings: [
      { z: -0.53, rx: 0.008, ry: 0.008 },
      { z: -0.49, rx: 0.03, ry: 0.03 },
      { z: -0.4, rx: 0.046, ry: 0.046 },
      { z: -0.15, rx: 0.052, ry: 0.052 },
      { z: 0.15, rx: 0.052, ry: 0.052 },
      { z: 0.36, rx: 0.038, ry: 0.038, cx: 0.015 },
      { z: 0.5, rx: 0.016, ry: 0.018, cx: 0.04 },
    ],
  });

  add('glass', {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rings: [
      { z: -0.47, rx: 0.008, ry: 0.012, cx: 0.024 },
      { z: -0.43, rx: 0.018, ry: 0.024, cx: 0.032 },
      { z: -0.38, rx: 0.018, ry: 0.026, cx: 0.034 },
      { z: -0.34, rx: 0.01, ry: 0.018, cx: 0.032 },
    ],
  });

  for (const side of [1, -1]) {
    add('glass', {
      shape: 'loft',
      axis: 'y',
      segments: 6,
      rings: [
        { z: -0.3, rx: 0.007, ry: 0.004, cx: 0.01, cy: side * 0.045 },
        { z: 0.1, rx: 0.008, ry: 0.004, cx: 0.012, cy: side * 0.051 },
        { z: 0.28, rx: 0.006, ry: 0.004, cx: 0.018, cy: side * 0.041 },
      ],
    });
    add('tail', {
      shape: 'loft',
      axis: 'y',
      segments: 6,
      rings: [
        { z: -0.3, rx: 0.005, ry: 0.004, cx: -0.02, cy: side * 0.04 },
        { z: 0.05, rx: 0.005, ry: 0.004, cx: -0.024, cy: side * 0.05 },
        { z: 0.3, rx: 0.004, ry: 0.004, cx: -0.006, cy: side * 0.037 },
      ],
    });
  }

  const wingRings: LoftRing[] = [
    { z: 0.04, rx: 0.1, ry: 0.016, cx: -0.005, cy: -0.015 },
    { z: 0.16, rx: 0.088, ry: 0.014, cx: 0.03, cy: -0.008 },
    { z: 0.3, rx: 0.07, ry: 0.011, cx: 0.065, cy: 0.002 },
    { z: 0.42, rx: 0.048, ry: 0.008, cx: 0.092, cy: 0.01 },
    { z: 0.5, rx: 0.024, ry: 0.005, cx: 0.108, cy: 0.016 },
  ];
  add('wing', { shape: 'loft', axis: 'x', segments: 10, rings: wingRings });
  add('wing', { shape: 'loft', axis: 'x', segments: 10, mirrorX: true, rings: wingRings });

  const wingletRings: LoftRing[] = [
    { z: 0.012, rx: 0.004, ry: 0.024, cx: 0.505, cy: 0.112 },
    { z: 0.045, rx: 0.003, ry: 0.016, cx: 0.512, cy: 0.122 },
    { z: 0.08, rx: 0.002, ry: 0.006, cx: 0.518, cy: 0.13 },
  ];
  add('wing', { shape: 'loft', segments: 6, rings: wingletRings });
  add('wing', { shape: 'loft', segments: 6, mirrorX: true, rings: wingletRings });

  // T-tail: the tailplane sits on top of the fin.
  const tailRings: LoftRing[] = [
    { z: 0.02, rx: 0.055, ry: 0.008, cx: 0.42, cy: 0.1 },
    { z: 0.12, rx: 0.04, ry: 0.006, cx: 0.45, cy: 0.11 },
    { z: 0.19, rx: 0.02, ry: 0.004, cx: 0.47, cy: 0.118 },
  ];
  add('wing', { shape: 'loft', axis: 'x', segments: 8, rings: tailRings });
  add('wing', {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    mirrorX: true,
    rings: tailRings,
  });

  add('tail', {
    shape: 'loft',
    segments: 8,
    rings: [
      { z: 0.02, rx: 0.011, ry: 0.095, cy: 0.37 },
      { z: 0.1, rx: 0.01, ry: 0.078, cy: 0.42 },
      { z: 0.18, rx: 0.007, ry: 0.05, cy: 0.47 },
      { z: 0.24, rx: 0.004, ry: 0.026, cy: 0.5 },
    ],
  });

  // Two engines on the rear sides of the fuselage.
  for (const side of [1, -1]) {
    add('engine', {
      shape: 'loft',
      axis: 'y',
      segments: 12,
      rings: [
        { z: 0.24, rx: 0.028, ry: 0.026, cx: 0.018, cy: side * 0.07 },
        { z: 0.3, rx: 0.036, ry: 0.032, cx: 0.02, cy: side * 0.085 },
        { z: 0.42, rx: 0.034, ry: 0.03, cx: 0.024, cy: side * 0.085 },
        { z: 0.48, rx: 0.022, ry: 0.02, cx: 0.03, cy: side * 0.08 },
      ],
    });
  }

  add('gear', { shape: 'box', center: [0, -0.32, -0.075], size: [0.012, 0.016, 0.05] });
  add('gear', {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    rings: [
      { z: -0.008, rx: 0.014, ry: 0.014, cx: -0.32, cy: -0.092 },
      { z: 0.008, rx: 0.014, ry: 0.014, cx: -0.32, cy: -0.092 },
    ],
  });
  for (const side of [1, -1]) {
    add('gear', {
      shape: 'box',
      center: [side * 0.1, 0.02, -0.075],
      size: [0.012, 0.018, 0.05],
    });
    add('gear', {
      shape: 'loft',
      axis: 'x',
      segments: 8,
      rings: [
        { z: side * 0.1 - 0.01, rx: 0.018, ry: 0.018, cx: 0.02, cy: -0.096 },
        { z: side * 0.1 + 0.01, rx: 0.018, ry: 0.018, cx: 0.02, cy: -0.096 },
      ],
    });
  }

  return { parts, roles };
}

export interface AircraftModel {
  mesh: AircraftMesh;
  roles: readonly LiveryRole[];
  scale: number;
}

const AIRCRAFT_MODEL_CACHE = new Map<AircraftKind, AircraftModel>();

/** The detailed model for one family, built once and kept. */
export function aircraftModel(kind: AircraftKind): AircraftModel {
  const cached = AIRCRAFT_MODEL_CACHE.get(kind);
  if (cached) return cached;
  const { parts, roles } =
    kind === 'light' ? lightParts() : kind === 'bizjet' ? bizjetParts() : airlinerParts(kind);
  const model: AircraftModel = {
    mesh: detailedMesh(parts, 0.006),
    roles,
    scale: AIRCRAFT_KIND_SCALE[kind],
  };
  AIRCRAFT_MODEL_CACHE.set(kind, model);
  return model;
}

/** A column-major 4x4, which is what WebGL's `uniformMatrix4fv` reads. */
export type Mat4 = Float32Array;

export function mat4Identity(): Mat4 {
  const out = new Float32Array(16);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

/** `a * b`, in column-major order: element (row, col) is `m[col * 4 + row]`. */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let step = 0; step < 4; step += 1) {
        sum += a[step * 4 + row] * b[col * 4 + step];
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

export function mat4Translation(x: number, y: number, z: number): Mat4 {
  const out = mat4Identity();
  out[12] = x;
  out[13] = y;
  out[14] = z;
  return out;
}

/** One scale for all three axes: a squashed aircraft is a wrong aircraft. */
export function mat4Scale(scale: number): Mat4 {
  const out = mat4Identity();
  out[0] = scale;
  out[5] = scale;
  out[10] = scale;
  return out;
}

/**
 * Roll about the forward axis, for a model whose nose is at -y.
 *
 * The car model's own long axis is y, so this is what lays a wreck over: 90°
 * puts its roof where its flank was. Applied in the model's own space, on the
 * right of the placement, so a wrecked car rolls relative to itself.
 */
export function mat4RotationY(radians: number): Mat4 {
  const out = mat4Identity();
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  out[0] = cos;
  out[2] = -sin;
  out[8] = sin;
  out[10] = cos;
  return out;
}

/**
 * Pitch about the model's lateral axis: positive lifts the nose.
 *
 * For a model whose forward axis is +y and whose up is +z, a positive rotation
 * about x takes +y toward +z, which is a nose-up attitude.
 */
export function mat4RotationX(radians: number): Mat4 {
  const out = mat4Identity();
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  out[5] = cos;
  out[6] = sin;
  out[9] = -sin;
  out[10] = cos;
  return out;
}

/**
 * Heading about the up axis. Positive is clockwise from above, which is how a
 * track is reported: 0° keeps the nose at -y (north) and 90° points it at +x
 * (east).
 */
export function mat4RotationZ(radians: number): Mat4 {
  const out = mat4Identity();
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  out[0] = cos;
  out[1] = sin;
  out[4] = -sin;
  out[5] = cos;
  return out;
}

/** Longitude to mercator x, in [0, 1]. */
export function mercatorX(lon: number): number {
  return (lon + 180) / 360;
}

/** Latitude to mercator y, in [0, 1] and growing SOUTH (MapLibre's own order). */
export function mercatorY(lat: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const radians = (clamped * Math.PI) / 180;
  return (
    (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + radians / 2))) / 360
  );
}

/**
 * Mercator units per metre at a latitude, i.e. `MercatorCoordinate`'s
 * `meterInMercatorCoordinateUnits()` written out: mercator stretches by
 * `1 / cos(lat)`, so a metre is FEWER units the further from the equator.
 */
export function mercatorUnitsPerMetre(lat: number): number {
  const cos = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  return 1 / (EARTH_CIRCUMFERENCE_M * cos);
}

export interface AircraftPlacement {
  lat: number;
  lon: number;
  /** Metres above the ground; 0 for an aircraft on the ground. */
  altitudeMetres: number;
  /** Degrees clockwise from north. */
  headingDeg: number;
  /** The model's own wingspan in metres, which is what `aircraftSpanMetres` prices. */
  spanMetres: number;
  /**
   * Nose attitude in degrees: positive lifts the nose.
   *
   * A flier's altitude used to be the only thing that changed, so a plane
   * climbed like a lift — level deck, rising. This is the attitude that makes a
   * climb read as a climb even when the model is a rectangle on a blue sky.
   */
  pitchDeg?: number;
  /** Bank in degrees: positive is a right bank (the right wing goes down). */
  rollDeg?: number;
}

/**
 * Where one aircraft's model goes: translate to its mercator position (z
 * included), turn it to its track, then size it.
 *
 * `T * R * S`, in that order, because the scale is about the model's own origin
 * — scaling before the translation would also scale the position.
 */
export function aircraftModelMatrix(placement: AircraftPlacement): Mat4 {
  const units = mercatorUnitsPerMetre(placement.lat);
  const scale = Math.max(0.01, placement.spanMetres) * units;
  const pitch = ((placement.pitchDeg ?? 0) * Math.PI) / 180;
  // Bank is NEGATED: a positive roll about the model's forward axis lifts the
  // right wing, and a right bank is the other one down.
  const bank = (-(placement.rollDeg ?? 0) * Math.PI) / 180;
  let body = mat4Multiply(mat4RotationY(bank), mat4RotationX(pitch));
  return mat4Multiply(
    mat4Multiply(
      mat4Multiply(
        mat4Translation(
          mercatorX(placement.lon),
          mercatorY(placement.lat),
          Math.max(0, placement.altitudeMetres) * units,
        ),
        mat4RotationZ((placement.headingDeg * Math.PI) / 180),
      ),
      body,
    ),
    mat4Scale(scale),
  );
}

/** How wide a model is drawn, in metres: a roughly constant size on screen. */
export const AIRPLANE_PIXELS = 26;const MIN_SPAN_METRES = 90;
const MAX_SPAN_METRES = 60000;

/**
 * A wingspan that reads at a glance at every zoom: ~26 px, so a plane is a plane
 * whether the map is a continent wide or a runway. Bounded in metres so a
 * zoomed-out model is not half a state and a zoomed-in one is not a speck — at
 * zoom 16 the honest 62 m would be below the floor, so 90 m is what is drawn.
 */
export function aircraftSpanMetres(zoom: number): number {
  const safe = Number.isFinite(zoom) ? Math.max(2, Math.min(16, zoom)) : 12;
  const metresPerPixel = 156543.03392 / 2 ** safe;
  return Math.max(
    MIN_SPAN_METRES,
    Math.min(MAX_SPAN_METRES, AIRPLANE_PIXELS * metresPerPixel),
  );
}

/**
 * One thin unit column: a 1×1 footprint standing from z = 0 to z = 1.
 *
 * Drawn scaled to the aircraft's altitude so a plane in a tilted view has a
 * visible line down to the ground under it, and its height can be read off the
 * map instead of guessed from the model's screen position.
 */
export const ALTITUDE_STEM_PARTS: readonly BoxPart[] = [
  { center: [0, 0, 0.5], size: [1, 1, 1] },
];

/** A flat unit pad at ground level, marking where an aircraft is over the ground. */
export const GROUND_MARK_PARTS: readonly BoxPart[] = [
  { center: [0, 0, 0.02], size: [1, 1, 0.04] },
];

export function altitudeStemMesh(): AircraftMesh {
  return aircraftMesh(ALTITUDE_STEM_PARTS);
}

export function groundMarkMesh(): AircraftMesh {
  return aircraftMesh(GROUND_MARK_PARTS);
}

/** What `altitudeStemMatrix` needs to stand one altitude line on the map. */
export interface AltitudeStem {
  lat: number;
  lon: number;
  /** Terrain elevation under the aircraft, in metres above sea level. */
  groundMetres: number;
  /** Aircraft altitude, in metres above sea level. */
  altitudeMetres: number;
  /** Width of the column in metres. */
  widthMetres: number;
}

/**
 * Matrix for the vertical line from the ground to an aircraft.
 *
 * The unit column's z spans 0…1, so scaling z by the height above the ground
 * and translating z by the terrain elevation makes the line start on the
 * ground and end at the aircraft. Mercator z uses the same world units as x
 * and y, which is why the same `mercatorUnitsPerMetre` converts the height.
 */
export function altitudeStemMatrix(stem: AltitudeStem): Mat4 {
  const units = mercatorUnitsPerMetre(stem.lat);
  const ground = Math.max(0, Number.isFinite(stem.groundMetres) ? stem.groundMetres : 0);
  const top = Math.max(
    ground,
    Number.isFinite(stem.altitudeMetres) ? stem.altitudeMetres : ground,
  );
  const width = Math.max(0.01, stem.widthMetres) * units;
  const out = mat4Identity();
  out[0] = width;
  out[5] = width;
  out[10] = Math.max(0.01, top - ground) * units;
  out[12] = mercatorX(stem.lon);
  out[13] = mercatorY(stem.lat);
  out[14] = ground * units;
  return out;
}

/** What `aircraftShadowMatrix` needs to lay one aircraft's shadow on the ground. */
export interface AircraftShadow {
  lat: number;
  lon: number;
  /** Terrain elevation under the aircraft, in metres above sea level. */
  groundMetres: number;
  /** Aircraft altitude, in metres above sea level. */
  altitudeMetres: number;
  /** Degrees clockwise from north. */
  headingDeg: number;
  /** The model's own wingspan in metres, the same span the model is drawn at. */
  spanMetres: number;
  /** Compass degrees: where the sun is. */
  sunAzimuthDeg: number;
  /** Degrees above the horizon. */
  sunElevationDeg: number;
}

/** Dark navy for a shadow, as 0..1 floats for the shader's colour uniform. */
export const AIRCRAFT_SHADOW_RGB: readonly [number, number, number] = [0.03, 0.06, 0.12];
/** How opaque a shadow is: a shade, not a paint. */
export const AIRCRAFT_SHADOW_ALPHA = 0.42;

/**
 * Matrix for the shadow an aircraft lays on the ground under a given sun.
 *
 * The shadow is the model itself projected down the sun's ray: a point at
 * height h above the ground lands h / tan(elevation) metres away from the sun.
 * That projection is a shear (x and y gain a multiple of z) followed by a
 * flatten (z becomes 0), so the same vertices, normals and indices of the
 * model draw its shadow with no second mesh — knocked over by the sun's low
 * angle, stretched when it is near the horizon, and turned with the heading.
 *
 * `null` when the sun is at or under the horizon, or too near it for the
 * shear to have a finite, readable length.
 */
export function aircraftShadowMatrix(shadow: AircraftShadow): Mat4 | null {
  if (!Number.isFinite(shadow.sunElevationDeg) || shadow.sunElevationDeg <= 0.5) return null;
  const tanEl = Math.tan((shadow.sunElevationDeg * Math.PI) / 180);
  if (!(tanEl > 0.001)) return null;
  const az = (shadow.sunAzimuthDeg * Math.PI) / 180;
  // Ground shift per metre of height, in metres and in mercator's axes:
  // away from the sun, so east is -sin(az) and mercator y (south) is +cos(az).
  const a = -Math.sin(az) / tanEl;
  const b = Math.cos(az) / tanEl;
  const units = mercatorUnitsPerMetre(shadow.lat);
  const span = Math.max(0.01, shadow.spanMetres) * units;
  const ground = Math.max(0, Number.isFinite(shadow.groundMetres) ? shadow.groundMetres : 0);
  const top = Number.isFinite(shadow.altitudeMetres) ? shadow.altitudeMetres : ground;
  const height = Math.max(0, top - ground);
  const flatten = mat4Identity();
  flatten[8] = a;
  flatten[9] = b;
  flatten[10] = 0;
  const oriented = mat4Multiply(
    mat4RotationZ((shadow.headingDeg * Math.PI) / 180),
    mat4Scale(span),
  );
  return mat4Multiply(
    mat4Translation(
      mercatorX(shadow.lon) + a * height * units,
      mercatorY(shadow.lat) + b * height * units,
      ground * units,
    ),
    mat4Multiply(flatten, oriented),
  );
}

/** One point of an aircraft's path: where it was, and how high it was then. */
export interface TrailPoint {
  lon: number;
  lat: number;
  /** Altitude in feet above sea level; 0 when it was on the ground. */
  altFt: number;
  /** Ground elevation in metres below it, so the ribbon meets the terrain. */
  groundMetres?: number;
}

/**
 * A 3D ribbon along an aircraft's path, at each point's own altitude.
 *
 * The old trail was a flat GeoJSON line on the ground: a plane at 35,000 ft
 * dragged a shadow across the map instead of a tail in the sky. Every point here
 * has its own mercator z, and each segment is a thin horizontal ribbon wide
 * enough to read (in world units, so it keeps a roughly constant pixel width as
 * the map zooms). Vertices are in mercator space, so the model matrix is the
 * identity and the caller only supplies the view-projection matrix and colour.
 */
export function trailRibbonMesh(
  points: readonly TrailPoint[],
  widthMetres: number,
): AircraftMesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const width = Math.max(0.01, widthMetres);
  const place = (point: TrailPoint): [number, number, number] => {
    const units = mercatorUnitsPerMetre(point.lat);
    const altitude = Math.max(0, Number.isFinite(point.altFt) ? point.altFt : 0) * 0.3048;
    const ground = Math.max(0, point.groundMetres ?? 0);
    return [
      mercatorX(point.lon),
      mercatorY(point.lat),
      (ground + altitude) * units,
    ];
  };
  for (let step = 1; step < points.length; step += 1) {
    const a = place(points[step - 1]);
    const b = place(points[step]);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const horizontal = Math.hypot(dx, dy);
    if (horizontal < 1e-12) continue;
    // A horizontal side vector, perpendicular to the segment's ground track.
    const side: [number, number, number] = [dy / horizontal, -dx / horizontal, 0];
    const units = mercatorUnitsPerMetre(points[step].lat);
    const half = width * units;
    const base = positions.length / 3;
    const corner = (
      point: [number, number, number],
      sign: number,
    ): void => {
      positions.push(
        point[0] + side[0] * half * sign,
        point[1] + side[1] * half * sign,
        point[2],
      );
      normals.push(0, 0, 1);
    };
    corner(a, -1);
    corner(a, 1);
    corner(b, 1);
    corner(b, -1);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    void dz;
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint16Array(indices),
  };
}

type Rgb = [number, number, number];

/** The same palette the flat dot uses, so a model's colour means one thing. */
const ALTITUDE_STOPS: readonly { feet: number; rgb: Rgb }[] = [
  { feet: 0, rgb: [56, 189, 248] },
  { feet: 10000, rgb: [34, 211, 238] },
  { feet: 25000, rgb: [163, 230, 53] },
  { feet: 40000, rgb: [249, 115, 22] },
];

const GROUND_RGB: Rgb = [148, 163, 184];

/** Altitude colour as 0…1 floats, which is what `uniform3f` takes. */
export function aircraftColor(craft: {
  altitudeFt: number | null;
  ground: boolean;
}): Rgb {
  if (craft.ground) {
    return GROUND_RGB.map((channel) => channel / 255) as Rgb;
  }
  const feet = Math.max(0, craft.altitudeFt ?? 0);
  let lower = ALTITUDE_STOPS[0];
  let upper = ALTITUDE_STOPS[ALTITUDE_STOPS.length - 1];
  for (let index = 1; index < ALTITUDE_STOPS.length; index += 1) {
    if (feet <= ALTITUDE_STOPS[index].feet) {
      lower = ALTITUDE_STOPS[index - 1];
      upper = ALTITUDE_STOPS[index];
      break;
    }
  }
  const span = upper.feet - lower.feet;
  const t = span > 0 ? Math.min(1, Math.max(0, (feet - lower.feet) / span)) : 0;
  return [0, 1, 2].map(
    (channel) => (lower.rgb[channel] + (upper.rgb[channel] - lower.rgb[channel]) * t) / 255,
  ) as Rgb;
}

/**
 * An airline's colours, as painted on the 3D model.
 *
 * The goal is the airline's logo on the aeroplane, not a uniform: the fuselage
 * and the wings take `primary`, the tailplane and the fin take `accent`. That
 * is enough for the tail and the body to read as a livery at 26 px, which is
 * the size an ADS-B model is drawn at.
 *
 * The colours were sampled from each airline's logo image (Kiwi.com's 64x64
 * PNG, the same file the flight card shows) by taking the two largest distinct
 * colour clusters, ignoring white and near-black background. A few logos that
 * are a single dark colour by design (Southwest, FedEx, UPS, Lufthansa) carry
 * the airline's known second colour instead. The browser cannot read the logo
 * pixels itself: the CDN sends no `Access-Control-Allow-Origin`, so a canvas
 * draw of it is tainted.
 */
export interface AirlineLivery {
  /** The airline's name, so a reader can see what the colours mean. */
  airline: string;
  /** The ICAO designator at the front of the callsign (`UAL123` → `UAL`). */
  icao: string;
  /** The IATA code the logo file is named by (`UAL` → `UA`). */
  iata: string;
  /** The main colour, 0…255 a channel: fuselage and wings. */
  primary: Rgb255;
  /** The second colour, 0…255 a channel: tailplane and fin. */
  accent: Rgb255;
}

export const AIRLINE_LIVERIES: readonly AirlineLivery[] = [
  { icao: 'AAL', iata: 'AA', airline: 'American Airlines', primary: [196, 200, 205], accent: [0, 45, 91] },
  { icao: 'UAL', iata: 'UA', airline: 'United Airlines', primary: [242, 244, 247], accent: [1, 85, 167] },
  { icao: 'SWA', iata: 'WN', airline: 'Southwest Airlines', primary: [48, 76, 178], accent: [255, 191, 39] },
  { icao: 'DAL', iata: 'DL', airline: 'Delta Air Lines', primary: [242, 244, 247], accent: [0, 45, 91] },
  { icao: 'ASA', iata: 'AS', airline: 'Alaska Airlines', primary: [242, 244, 247], accent: [15, 43, 81] },
  { icao: 'JBU', iata: 'B6', airline: 'JetBlue', primary: [242, 244, 247], accent: [0, 56, 120] },
  { icao: 'NKS', iata: 'NK', airline: 'Spirit Airlines', primary: [236, 189, 27], accent: [30, 30, 30] },
  { icao: 'FFT', iata: 'F9', airline: 'Frontier Airlines', primary: [242, 244, 247], accent: [42, 116, 91] },
  { icao: 'HAL', iata: 'HA', airline: 'Hawaiian Airlines', primary: [242, 244, 247], accent: [87, 44, 122] },
  { icao: 'SCX', iata: 'SY', airline: 'Sun Country Airlines', primary: [242, 244, 247], accent: [2, 70, 134] },
  { icao: 'FDX', iata: 'FX', airline: 'FedEx Express', primary: [242, 244, 247], accent: [77, 20, 140] },
  { icao: 'UPS', iata: '5X', airline: 'UPS Airlines', primary: [53, 25, 20], accent: [255, 178, 0] },
  { icao: 'AAY', iata: 'G4', airline: 'Allegiant Air', primary: [242, 244, 247], accent: [8, 76, 140] },
  { icao: 'ACA', iata: 'AC', airline: 'Air Canada', primary: [242, 244, 247], accent: [240, 19, 40] },
  { icao: 'VOI', iata: 'Y4', airline: 'Volaris', primary: [242, 244, 247], accent: [13, 54, 168] },
  { icao: 'VIV', iata: 'VB', airline: 'VivaAerobús', primary: [242, 244, 247], accent: [112, 189, 85] },
  { icao: 'BAW', iata: 'BA', airline: 'British Airways', primary: [242, 244, 247], accent: [10, 50, 90] },
  { icao: 'DLH', iata: 'LH', airline: 'Lufthansa', primary: [242, 244, 247], accent: [6, 24, 57] },
  { icao: 'AFR', iata: 'AF', airline: 'Air France', primary: [242, 244, 247], accent: [48, 54, 105] },
  { icao: 'KLM', iata: 'KL', airline: 'KLM', primary: [242, 244, 247], accent: [0, 156, 221] },
  { icao: 'UAE', iata: 'EK', airline: 'Emirates', primary: [242, 244, 247], accent: [204, 55, 62] },
  { icao: 'QFA', iata: 'QF', airline: 'Qantas', primary: [242, 244, 247], accent: [237, 39, 37] },
  { icao: 'ANA', iata: 'NH', airline: 'All Nippon Airways', primary: [242, 244, 247], accent: [26, 56, 150] },
  { icao: 'JAL', iata: 'JL', airline: 'Japan Airlines', primary: [242, 244, 247], accent: [230, 1, 19] },
  { icao: 'KAL', iata: 'KE', airline: 'Korean Air', primary: [242, 244, 247], accent: [87, 187, 236] },
  { icao: 'CCA', iata: 'CA', airline: 'Air China', primary: [242, 244, 247], accent: [228, 50, 43] },
  { icao: 'CPA', iata: 'CX', airline: 'Cathay Pacific', primary: [242, 244, 247], accent: [0, 98, 83] },
  { icao: 'SIA', iata: 'SQ', airline: 'Singapore Airlines', primary: [242, 244, 247], accent: [251, 173, 38] },
  { icao: 'THY', iata: 'TK', airline: 'Turkish Airlines', primary: [242, 244, 247], accent: [206, 33, 39] },
  { icao: 'ASH', iata: 'YV', airline: 'Mesa Airlines', primary: [242, 244, 247], accent: [104, 40, 120] },
  { icao: 'SKW', iata: 'OO', airline: 'SkyWest Airlines', primary: [242, 244, 247], accent: [40, 118, 184] },
  { icao: 'WJA', iata: 'WS', airline: 'WestJet', primary: [242, 244, 247], accent: [0, 145, 138] },
  { icao: 'VIR', iata: 'VS', airline: 'Virgin Atlantic', primary: [242, 244, 247], accent: [218, 41, 28] },
  { icao: 'EZY', iata: 'U2', airline: 'easyJet', primary: [242, 244, 247], accent: [255, 102, 0] },
  { icao: 'RYR', iata: 'FR', airline: 'Ryanair', primary: [242, 244, 247], accent: [0, 70, 145] },
  { icao: 'RPA', iata: 'YX', airline: 'Republic Airways', primary: [242, 244, 247], accent: [0, 87, 168] },
  { icao: 'ENY', iata: 'MQ', airline: 'Envoy Air', primary: [242, 244, 247], accent: [0, 45, 91] },
  { icao: 'JIA', iata: 'OH', airline: 'PSA Airlines', primary: [242, 244, 247], accent: [28, 78, 128] },
  { icao: 'QXE', iata: 'QX', airline: 'Horizon Air', primary: [242, 244, 247], accent: [0, 100, 145] },
  { icao: 'AIR', iata: 'ZW', airline: 'Air Wisconsin', primary: [242, 244, 247], accent: [0, 76, 140] },
  { icao: 'JZA', iata: 'QK', airline: 'Jazz Aviation', primary: [242, 244, 247], accent: [219, 29, 44] },
  { icao: 'EDV', iata: '9E', airline: 'Endeavor Air', primary: [242, 244, 247], accent: [0, 45, 91] },
  { icao: 'VXP', iata: 'XP', airline: 'Avelo Airlines', primary: [242, 244, 247], accent: [0, 74, 153] },
  { icao: 'KAP', iata: '9K', airline: 'Cape Air', primary: [242, 244, 247], accent: [0, 97, 163] },
  { icao: 'ABX', iata: 'GB', airline: 'ABX Air', primary: [242, 244, 247], accent: [0, 132, 61] },
  { icao: 'GTI', iata: '5Y', airline: 'Atlas Air', primary: [242, 244, 247], accent: [0, 102, 153] },
  { icao: 'CLX', iata: 'CV', airline: 'Cargolux', primary: [242, 244, 247], accent: [0, 60, 150] },
  { icao: 'MAS', iata: 'MH', airline: 'Malaysia Airlines', primary: [242, 244, 247], accent: [0, 51, 102] },
  { icao: 'EVA', iata: 'BR', airline: 'EVA Air', primary: [242, 244, 247], accent: [0, 111, 66] },
  { icao: 'CAL', iata: 'CI', airline: 'China Airlines', primary: [242, 244, 247], accent: [0, 65, 145] },
  { icao: 'CSN', iata: 'CZ', airline: 'China Southern', primary: [242, 244, 247], accent: [0, 86, 167] },
  { icao: 'CES', iata: 'MU', airline: 'China Eastern', primary: [242, 244, 247], accent: [0, 46, 100] },
  { icao: 'AAR', iata: 'OZ', airline: 'Asiana Airlines', primary: [242, 244, 247], accent: [221, 43, 56] },
  { icao: 'APJ', iata: 'MM', airline: 'Peach Aviation', primary: [242, 244, 247], accent: [230, 0, 80] },
  { icao: 'JJP', iata: 'GK', airline: 'Jetstar', primary: [242, 244, 247], accent: [255, 102, 0] },
  { icao: 'VOZ', iata: 'VA', airline: 'Virgin Australia', primary: [242, 244, 247], accent: [220, 0, 40] },
  { icao: 'ANZ', iata: 'NZ', airline: 'Air New Zealand', primary: [242, 244, 247], accent: [20, 20, 24] },
  { icao: 'ETD', iata: 'EY', airline: 'Etihad Airways', primary: [242, 244, 247], accent: [189, 141, 66] },
  { icao: 'QTR', iata: 'QR', airline: 'Qatar Airways', primary: [242, 244, 247], accent: [128, 0, 54] },
  { icao: 'SVA', iata: 'SV', airline: 'Saudia', primary: [242, 244, 247], accent: [0, 104, 80] },
  { icao: 'MSR', iata: 'MS', airline: 'EgyptAir', primary: [242, 244, 247], accent: [0, 77, 152] },
  { icao: 'ETH', iata: 'ET', airline: 'Ethiopian Airlines', primary: [242, 244, 247], accent: [0, 115, 62] },
  { icao: 'IBE', iata: 'IB', airline: 'Iberia', primary: [242, 244, 247], accent: [208, 0, 30] },
  { icao: 'TAP', iata: 'TP', airline: 'TAP Air Portugal', primary: [242, 244, 247], accent: [3, 99, 58] },
  { icao: 'SAS', iata: 'SK', airline: 'Scandinavian Airlines', primary: [242, 244, 247], accent: [0, 59, 120] },
  { icao: 'FIN', iata: 'AY', airline: 'Finnair', primary: [242, 244, 247], accent: [0, 88, 163] },
  { icao: 'NAX', iata: 'DY', airline: 'Norwegian', primary: [242, 244, 247], accent: [215, 0, 30] },
  { icao: 'VLG', iata: 'VY', airline: 'Vueling', primary: [242, 244, 247], accent: [255, 204, 0] },
  { icao: 'WZZ', iata: 'W6', airline: 'Wizz Air', primary: [242, 244, 247], accent: [198, 0, 108] },
  { icao: 'LOT', iata: 'LO', airline: 'LOT Polish Airlines', primary: [242, 244, 247], accent: [0, 64, 128] },
  { icao: 'SWR', iata: 'LX', airline: 'Swiss', primary: [242, 244, 247], accent: [227, 0, 27] },
  { icao: 'AUA', iata: 'OS', airline: 'Austrian Airlines', primary: [242, 244, 247], accent: [196, 22, 28] },
  { icao: 'BEL', iata: 'SN', airline: 'Brussels Airlines', primary: [242, 244, 247], accent: [0, 51, 153] },
  { icao: 'TOM', iata: 'BY', airline: 'TUI Airways', primary: [242, 244, 247], accent: [0, 102, 170] },
  { icao: 'CFG', iata: 'DE', airline: 'Condor', primary: [242, 244, 247], accent: [0, 51, 102] },
  { icao: 'EWG', iata: 'EW', airline: 'Eurowings', primary: [242, 244, 247], accent: [102, 0, 102] },
  { icao: 'ALK', iata: 'UL', airline: 'SriLankan Airlines', primary: [242, 244, 247], accent: [0, 90, 148] },
  { icao: 'AIC', iata: 'AI', airline: 'Air India', primary: [242, 244, 247], accent: [227, 33, 24] },
  { icao: 'IGO', iata: '6E', airline: 'IndiGo', primary: [242, 244, 247], accent: [0, 48, 135] },
  { icao: 'SEJ', iata: 'SG', airline: 'SpiceJet', primary: [242, 244, 247], accent: [229, 0, 0] },
  { icao: 'THA', iata: 'TG', airline: 'Thai Airways', primary: [242, 244, 247], accent: [93, 44, 98] },
  { icao: 'AMX', iata: 'AM', airline: 'Aeroméxico', primary: [242, 244, 247], accent: [0, 20, 137] },
  { icao: 'CMP', iata: 'CM', airline: 'Copa Airlines', primary: [242, 244, 247], accent: [0, 62, 126] },
  { icao: 'LAN', iata: 'LA', airline: 'LATAM Airlines', primary: [242, 244, 247], accent: [0, 45, 112] },
  { icao: 'AVA', iata: 'AV', airline: 'Avianca', primary: [242, 244, 247], accent: [218, 0, 0] },
  { icao: 'GLO', iata: 'G3', airline: 'Gol', primary: [242, 244, 247], accent: [255, 119, 0] },
  { icao: 'AZU', iata: 'AD', airline: 'Azul', primary: [242, 244, 247], accent: [0, 44, 156] },
];

const LIVERY_BY_ICAO = new Map(AIRLINE_LIVERIES.map((entry) => [entry.icao, entry]));
const LIVERY_BY_IATA = new Map(AIRLINE_LIVERIES.map((entry) => [entry.iata, entry]));

/**
 * The livery for a flight, or null when the airline is unknown.
 *
 * The callsign's first three letters are the ICAO designator, so the answer is
 * instant for most aircraft and needs no network. `iata` is the directory's
 * answer, used only when the callsign's designator is not in the table (a
 * codeshare, or an operator the table lists under another code).
 */
export function airlineLivery(
  flight: string | null | undefined,
  iata?: string | null,
): AirlineLivery | null {
  const callsign = (flight ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (/^[A-Z]{3}\d/.test(callsign)) {
    const match = LIVERY_BY_ICAO.get(callsign.slice(0, 3));
    if (match) return match;
  }
  const code = (iata ?? '').trim().toUpperCase();
  return code ? LIVERY_BY_IATA.get(code) ?? null : null;
}

/** Tail colours for an operator the livery table does not name. */
const DEFAULT_TAIL_COLOURS: readonly Rgb255[] = [
  [0, 45, 91],
  [170, 30, 40],
  [196, 120, 20],
  [55, 55, 70],
  [90, 40, 120],
  [0, 110, 120],
  [120, 30, 30],
  [30, 70, 150],
  [180, 80, 20],
];

/**
 * The house livery for an aircraft whose airline is not in the table.
 *
 * Before this, an unknown airline or a private aircraft was drawn in one flat
 * altitude colour — a blue or green solid shape. A white airframe with grey
 * wings, dark glass and a tail colour seeded by the operator keeps the model
 * readable as an aircraft, and the same operator always gets the same tail.
 */
export function defaultLivery(seed: string): AirlineLivery {
  const text = (seed ?? '').trim().toUpperCase();
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const accent = DEFAULT_TAIL_COLOURS[(hash >>> 0) % DEFAULT_TAIL_COLOURS.length];
  return {
    airline: 'Unknown operator',
    icao: '',
    iata: '',
    primary: [242, 244, 247],
    accent,
  };
}

/**
 * The colour of one part of the aeroplane under a livery, as 0…1 floats for
 * `uniform3f`. Parts 0 and 1 are the fuselage and the wings (the main colour);
 * parts 2 and 3 are the tailplane and the fin (the second colour).
 */
export function liveryTint(part: number, livery: AirlineLivery): [number, number, number] {
  const rgb = part < 2 ? livery.primary : livery.accent;
  return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
}

/**
 * The colour of one part of the detailed airliner under an airline's livery.
 *
 * Fuselage and engines take the main colour, the vertical fin takes the second
 * colour, and the wings, glass and propellers keep the neutral shades every
 * airliner has whatever the airline paints on its body.
 */
export function liveryRoleTint(
  role: LiveryRole,
  livery: AirlineLivery,
): [number, number, number] {
  const rgb =
    role === 'fuselage' || role === 'engine'
      ? livery.primary
      : role === 'tail'
        ? livery.accent
        : role === 'wing'
          ? WING_GREY
          : role === 'glass'
            ? GLASS_DARK
            : role === 'gear'
              ? GEAR_DARK
              : PROP_DARK;
  return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
}

/**
 * Lambert shading with a fixed overhead light. A model whose faces all read the
 * same tone is a silhouette; this is what gives the wing a top and a bottom.
 */
export const AIRCRAFT_VERTEX_SHADER = `
precision highp float;
attribute vec3 aPos;
attribute vec3 aNormal;
uniform mat4 uMatrix;
uniform mat4 uModel;
varying vec3 vNormal;
void main() {
  vNormal = mat3(uModel) * aNormal;
  gl_Position = uMatrix * uModel * vec4(aPos, 1.0);
}
`;

export const AIRCRAFT_FRAGMENT_SHADER = `
precision mediump float;
varying vec3 vNormal;
uniform vec3 uColor;
uniform vec3 uLight;
uniform float uAmbient;
uniform float uAlpha;
void main() {
  float lambert = max(dot(normalize(vNormal), normalize(uLight)), 0.0);
  gl_FragColor = vec4(uColor * (uAmbient + (1.0 - uAmbient) * lambert), uAlpha);
}
`;

/**
 * The renderer's own name, when the driver will say it.
 *
 * `RENDERER` on its own is "WebKit WebGL" or "Mozilla" on every box; the
 * debug extension's unmasked string is the one that names the GPU. A driver
 * that refuses both is `null`, which is "cannot say", never "software".
 */
export function rendererName(
  gl: WebGLRenderingContext | WebGL2RenderingContext | null,
): string | null {
  if (!gl) return null;
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const raw = info
      ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Whether this name is a CPU rasteriser rather than a GPU.
 *
 * Measured on the bench (2026-12-01, Chromium under xvfb, SwiftShader): the
 * world page renders 50 fps idle with the stills up and **1 fps** once the
 * eleven 3D models are in the scene — ~1 s of CPU work per frame, because every
 * plane is a shaded, depth-tested surface in software. The dots and labels are
 * cheap on the same renderer, so a box with no GPU keeps the flat sky and a GPU
 * gets the models; nothing is lost but the third dimension.
 */
export function isSoftwareRenderer(name: string | null): boolean {
  const text = (name ?? '').toLowerCase();
  if (!text) return false;
  return [
    'swiftshader',
    'llvmpipe',
    'softpipe',
    'software rasterizer',
    'software rendering',
    'microsoft basic render',
  ].some((needle) => text.includes(needle));
}
