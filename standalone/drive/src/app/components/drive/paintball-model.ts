/**
 * The paint half of the drive page's multiplayer layer: the ball, the splat and
 * the roof marker, and the matrix that puts a ball where the room says it is.
 *
 * The room is the authority here and that is deliberate. It already owns every
 * car's position and every player's score, and it is a Rust WebSocket room that
 * a page cannot put a physics engine into. A ball simulated in the browser would
 * be a second answer to "did that hit?" that disagrees with the scoreboard, so
 * what this module draws is the room's own `shots` and `splats` — the same
 * numbers the points were paid on (see AGENTS.md for why ammo.js is not here).
 *
 * Kept out of the component because jsdom has no WebGL: a mesh, a size and a
 * colour are data a unit test can check, while the component owns the program,
 * the buffers and the repaint. It mirrors `world-view/aircraft-model.ts` — the
 * same mercator conventions and the same box builder — because a ball above a
 * street and a plane above a city are the same problem.
 */
import type { AircraftMesh, Mat4, MeshShape } from '../world-view/aircraft-model';
import { aircraftModelMatrix, detailedMesh } from '../world-view/aircraft-model';
import { isBossId } from './boss-model';

/**
 * A ball is ONE sphere: an icosahedron subdivided twice, in units of its own
 * width.
 *
 * It used to be a cube, and at three pixels that is the same dot. It is not the
 * same dot at the size a ball is drawn now (12 px — see `PAINTBALL_PIXELS`): a
 * cube turning in its own lob reads as a tumbling block, and one face catching
 * the light is a bright square in the middle of a street.
 *
 * The second subdivision is what makes the shell paintable. At level 1 every
 * triangle spans a third of the equator, so the shading below would be two broad
 * faces rather than a ball's two shells. Level 2 is 320 triangles and 960
 * vertices: still nothing beside the 3,184 the car costs, a smooth silhouette up
 * close, and enough rings to carry a mould seam and one tight glint.
 */
const BALL_RADIUS = 0.5;
const BALL_SUBDIVISIONS = 2;

/**
 * The ball's shell, as a fraction of the shooter's own paint.
 *
 * Paint is drawn UNLIT (see the paint block in `drive.component.ts`), because a
 * lit ball was measured a third as bright as its splat and some hues came out
 * khaki on a khaki road. An unlit ball has no shading of its own, though, and a
 * single flat colour at twelve pixels is a dot, not something flying: nothing on
 * it says which way the sphere is facing. So the sphere carries its shading
 * BAKED, as vertex colour — a broad falloff away from a high light, one tight
 * glint where the wet shell catches it, and a darker mould seam round its
 * middle. It reads as a lit ball while every pixel still wears the shooter's
 * exact hue, because the palette multiplies the ball's colour rather than
 * replacing it.
 */
const SHELL_LIGHT = normalize3(-0.42, -0.4, 0.82);

function shellTone(x: number, y: number, z: number): number {
  const lambert = Math.max(
    0,
    x * SHELL_LIGHT[0] + y * SHELL_LIGHT[1] + z * SHELL_LIGHT[2],
  );
  let tone = 0.52 + 0.36 * lambert + 0.16 * lambert ** 12;
  // A paintball's seam, thin enough to be one pixel at the size this is drawn.
  if (Math.abs(z) < 0.04) {
    tone *= 0.76;
  }
  return Math.min(1, tone);
}

/** A unit vector, which is both a sphere's vertex and its own normal. */
function normalize3(x: number, y: number, z: number): [number, number, number] {
  const length = Math.hypot(x, y, z) || 1;
  return [x / length, y / length, z / length];
}

/**
 * An icosphere, unwelded, centred on its own origin.
 *
 * Unwelded for the same reason the box builder is: one vertex record per corner
 * per triangle, which is what lets a single `drawElements` take an index range
 * with no setup between faces. The normals are still the sphere's own directions
 * (not per-face), so it shades smoothly.
 */
function icosphere(radius: number, subdivisions: number): AircraftMesh {
  const t = (1 + Math.sqrt(5)) / 2;
  const vertices: [number, number, number][] = (
    [
      [-1, t, 0],
      [1, t, 0],
      [-1, -t, 0],
      [1, -t, 0],
      [0, -1, t],
      [0, 1, t],
      [0, -1, -t],
      [0, 1, -t],
      [t, 0, -1],
      [t, 0, 1],
      [-t, 0, -1],
      [-t, 0, 1],
    ] as [number, number, number][]
  ).map(([x, y, z]) => normalize3(x, y, z));
  let faces: [number, number, number][] = [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1],
  ];
  for (let step = 0; step < Math.max(0, subdivisions); step += 1) {
    // A shared edge gets ONE midpoint: the two triangles that meet on it must
    // not produce two vertices at slightly different places, or the surface
    // cracks along every seam.
    const midpoints = new Map<string, number>();
    const midpoint = (a: number, b: number): number => {
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      const hit = midpoints.get(key);
      if (hit !== undefined) {
        return hit;
      }
      const [ax, ay, az] = vertices[a];
      const [bx, by, bz] = vertices[b];
      vertices.push(normalize3((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2));
      const index = vertices.length - 1;
      midpoints.set(key, index);
      return index;
    };
    const next: [number, number, number][] = [];
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  const positions = new Float32Array(faces.length * 9);
  const normals = new Float32Array(faces.length * 9);
  const colours = new Uint8Array(faces.length * 9);
  const indices = new Uint16Array(faces.length * 3);
  faces.forEach((face, faceIndex) => {
    face.forEach((vertex, corner) => {
      const [x, y, z] = vertices[vertex];
      const slot = (faceIndex * 3 + corner) * 3;
      positions[slot] = x * radius;
      positions[slot + 1] = y * radius;
      positions[slot + 2] = z * radius;
      normals[slot] = x;
      normals[slot + 1] = y;
      normals[slot + 2] = z;
      // The palette is the shell's baked shade, so it follows the ball's own
      // axes: same tone on all three channels, multiplied by the paint.
      const tone = Math.round(255 * shellTone(x, y, z));
      colours[slot] = tone;
      colours[slot + 1] = tone;
      colours[slot + 2] = tone;
      indices[faceIndex * 3 + corner] = faceIndex * 3 + corner;
    });
  });
  return { positions, normals, colours, indices };
}

export function paintballMesh(): AircraftMesh {
  return icosphere(BALL_RADIUS, BALL_SUBDIVISIONS);
}

/**
 * The marker on the roof: a short barrel on a mount, in car-length units.
 *
 * It points forward (nose at -y), because that is where the car faces and a
 * barrel pointing anywhere else would be a lie about where a shot goes.
 *
 * A barrel is a TUBE and a mount is a turntable, so both are lofts: the barrel
 * carries a muzzle ring so its tip is a mouth rather than a cut end, and the
 * mount domes over the roof instead of standing on it as a brick. This is the
 * part a player looks at from inside the car every time they fire, so it is the
 * last thing on the page that should read as a crate.
 */
const TURRET_PARTS: readonly MeshShape[] = [
  // The mount, domed over the cabin roof.
  {
    shape: 'loft',
    segments: 12,
    rings: [
      { z: 0.36, rx: 0.062, ry: 0.078, cy: 0.02 },
      { z: 0.4, rx: 0.076, ry: 0.092, cy: 0.02 },
      { z: 0.44, rx: 0.06, ry: 0.076, cy: 0.02 },
    ],
  },
  // The barrel, out over the bonnet, with the muzzle ring at its tip.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rings: [
      { z: -0.48, rx: 0.019, ry: 0.019, cx: 0.455 },
      { z: -0.45, rx: 0.028, ry: 0.028, cx: 0.455 },
      { z: 0.0, rx: 0.027, ry: 0.027, cx: 0.455 },
    ],
  },
];

export function paintballTurretMesh(): AircraftMesh {
  return detailedMesh(TURRET_PARTS, 0.012);
}

/**
 * How wide a ball is drawn: 12 px, a paintball rather than a beach ball.
 *
 * The old size was 14 px and the halo 1.6x, which read as one big flat circle
 * once the camera slowed and the trail ghosts stacked up. Eight pixels was
 * tried next, with the shell's baked glint and bright rim doing the work a
 * bigger disc had done — but a still of a real flight could not resolve the
 * ball at all, and 12 px is the floor the old flat-colour measurement found
 * (at seven, no frame of a 21 m shot held a visible pixel). Twelve keeps the
 * shell's shading and stays smaller than a lane marking.
 */
export const PAINTBALL_PIXELS = 12;
/** The halo under a ball is this much wider, so a one-pixel rim shows at any zoom. */
export const PAINTBALL_HALO = 1.3;
const MIN_BALL_METRES = 0.8;
const MAX_BALL_METRES = 40;

export function paintballSizeMetres(zoom: number): number {
  const safe = Number.isFinite(zoom) ? Math.max(2, Math.min(20, zoom)) : 16;
  const metresPerPixel = 156543.03392 / 2 ** safe;
  return Math.max(MIN_BALL_METRES, Math.min(MAX_BALL_METRES, PAINTBALL_PIXELS * metresPerPixel));
}

/** The smallest a ball is ever drawn, in metres: smaller than a real paintball. */
const MIN_SIZED_BALL_METRES = 0.05;

/**
 * A ball's world size for a camera scale, which is what keeps it the SAME ball
 * at every distance.
 *
 * The zoom formula above cannot do that here. A chase camera is pitched 60°, so
 * the ground's metres-per-pixel changes enormously from the bottom of the frame
 * to the horizon — and a size priced from the map's centre zoom came out at
 * ~25 m at the car, which covered the whole street with a purple cube and, when
 * the camera drove into it, the whole screen (bench 2026-12-04, a frame of
 * `#drive` after a point-blank shot).
 *
 * The caller measures `metresPerPixel` AT THE BALL'S OWN POSITION with
 * `map.project`, so a shaft 2 m away is a few centimetres across and one 40 m
 * up the road is metres across, and both land at `PAINTBALL_PIXELS` on screen.
 * The floor stays tiny on purpose: a ball is 1.7 cm in life and 5 cm reads fine.
 */
export function sizedBallMetres(pixels: number, metresPerPixel: number): number {
  const px = Number.isFinite(pixels) ? Math.max(1, pixels) : PAINTBALL_PIXELS;
  const scale = Number.isFinite(metresPerPixel) ? metresPerPixel : 0.1;
  if (!(scale > 0)) {
    return MIN_SIZED_BALL_METRES;
  }
  return Math.min(MAX_BALL_METRES, Math.max(MIN_SIZED_BALL_METRES, px * scale));
}

/**
 * A splat is a patch on the car that was hit, and it has a FLOOR in pixels.
 *
 * A third of a car was the patch a ball leaves on a door, and at this page's
 * chase zoom a car is about 2.6 px long, so a third of it was 0.75 of a pixel:
 * a hit painted NOTHING a person could see (bench 2026-12-04, the scoreboard
 * paid the point and the frame held no pink). So the patch is 1.4x the car —
 * wider than the car, spilling onto the road, which is what a splat looks like
 * from ten feet — and never narrower than `PAINT_SPLAT_PIXELS` on screen.
 */
export const PAINT_SPLAT_PIXELS = 12;

export function splatSizeMetres(carLengthMetres: number, zoom = 16.2): number {
  const length = Number.isFinite(carLengthMetres) ? Math.max(1, carLengthMetres) : 10;
  const safe = Number.isFinite(zoom) ? Math.max(2, Math.min(20, zoom)) : 16;
  const metresPerPixel = 156543.03392 / 2 ** safe;
  return Math.max(length * 1.4, PAINT_SPLAT_PIXELS * metresPerPixel);
}

/**
 * The same patch, priced from the camera's own scale at the mark.
 *
 * `splatSizeMetres` reads a zoom, which is the map's centre scale and not the
 * scale at a pitched camera's near field; a 12-pixel floor priced that way came
 * out at ~25 m on the road under the car (bench 2026-12-04). A patch is still
 * never smaller than seven tenths of the car it is on — that is what a splat
 * looks like from across a street — and it is never the whole street.
 */
export function sizedSplatMetres(carLengthMetres: number, metresPerPixel: number): number {
  const length = Number.isFinite(carLengthMetres) ? Math.max(1, carLengthMetres) : 10;
  const scale = Number.isFinite(metresPerPixel) && metresPerPixel > 0 ? metresPerPixel : 0.1;
  const floor = Math.min(PAINT_SPLAT_PIXELS * scale, length * 1.4);
  return Math.max(length * 0.7, floor);
}

/**
 * How high a splat sits on a car, in the same units a car is drawn in.
 *
 * The body tops out near 0.23 of a car's own length and the cabin at 0.36, so
 * 0.22 puts the patch on the flank and the roof line. Half a car's length would
 * float it over the traffic, which is how the first version read.
 */
export const SPLAT_HEIGHT_RATIO = 0.22;

export interface SplatLobe {
  /** Offset from the hit, as a fraction of the splat's own width. */
  east: number;
  north: number;
  /** This lobe's diameter, as a fraction of the splat's own width. */
  size: number;
}

/** Built once per room splat, so the pattern never crawls from frame to frame. */
const splatPatterns = new Map<number, readonly SplatLobe[]>();

/**
 * The paint pattern one hit leaves: a ragged central lobe and thrown droplets.
 *
 * A splat used to be the ball's own sphere, drawn flat: one circle, which read
 * as a giant paintball stuck to the car. Real paint lands as a body with a torn
 * edge and specks around it, so the component draws each lobe below in the
 * shooter's colour. The pattern is seeded from the room's splat id, which means
 * it is irregular between hits but perfectly still for the 2.5 s the splat
 * lives; nothing here is random per frame.
 */
export function splatPattern(id: number): readonly SplatLobe[] {
  const key = Number.isFinite(id) ? Math.trunc(id) : 0;
  const cached = splatPatterns.get(key);
  if (cached) {
    return cached;
  }
  let state = Math.imul(key + 1, 2654435761) >>> 0 || 1;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pattern: SplatLobe[] = [
    { east: 0, north: 0, size: 0.54 },
    { east: -0.13, north: 0.09, size: 0.4 },
    { east: 0.11, north: -0.1, size: 0.36 },
  ];
  for (let drop = 0; drop < 6; drop += 1) {
    const angle = next() * Math.PI * 2;
    const radius = 0.27 + next() * 0.17;
    pattern.push({
      east: Math.sin(angle) * radius,
      north: Math.cos(angle) * radius,
      size: 0.08 + next() * 0.08,
    });
  }
  // One speck thrown clear, so a hit has a direction and not just a rosette.
  const thrown = next() * Math.PI * 2;
  pattern.push({
    east: Math.sin(thrown) * 0.5,
    north: Math.cos(thrown) * 0.5,
    size: 0.06,
  });
  if (splatPatterns.size > 128) {
    splatPatterns.clear();
  }
  splatPatterns.set(key, pattern);
  return pattern;
}

export interface PaintPlacement {
  lat: number;
  lon: number;
  /** Metres above the street, which is what makes a lobbed shot an arc. */
  altitudeMetres: number;
  /** The ball's (or splat's) own width in metres. */
  sizeMetres: number;
}

/**
 * Where a ball or a splat is drawn: the aircraft's own placement, with no
 * heading, because a cube has no nose.
 */
export function paintballMatrix(placement: PaintPlacement): Mat4 {
  return aircraftModelMatrix({
    lat: placement.lat,
    lon: placement.lon,
    altitudeMetres: Math.max(0, placement.altitudeMetres),
    headingDeg: 0,
    spanMetres: placement.sizeMetres,
  });
}

type Rgb = [number, number, number];

/**
 * Paint is pink, and it is the one colour on this page that is not a car.
 *
 * Sky blue and orange already mean SELF and ANOTHER PLAYER, and the traffic's
 * paints are ordinary car colours; a hit that vanished into those would be a
 * shot nobody could see land.
 */
const PAINT_RGB: Rgb = [236, 72, 153];

export function paintRgb(): Rgb {
  return PAINT_RGB.map((channel) => channel / 255) as Rgb;
}

/**
 * A ball's halo: its own paint washed almost to white.
 *
 * A small ball in a car's own paint is legible against the sky and nearly
 * invisible against a road, so every shot is drawn twice — a slightly larger
 * halo sphere in this colour first, then the ball over it. The depth test leaves
 * the halo as a bright rim, which is what makes a ball followable by eye without
 * a translucent material the custom layer has no blending for.
 *
 * The wash is 0.85, not a tint: MEASURED on the box (2026-12-04, a framebuffer
 * patch at the ball's own draw) a shooter at hue 35° got a halo of
 * (0.96, 0.84, 0.66) — sand on a sand-coloured carriageway, i.e. no rim at all.
 * A rim only separates a ball from the road if it is nearly white, whatever
 * paint the golden-angle step handed that shooter.
 */
export function paintGlow(paint: Rgb): Rgb {
  return paint.map((channel) => channel + (1 - channel) * 0.85) as Rgb;
}

/**
 * The paint a given shooter's ball and splat wear.
 *
 * The room names a player `p<n>` (the id is a join counter), so the number is
 * the one stable handle: a golden-angle step spreads consecutive players right
 * round the wheel, which is the cheapest way to make four painters look
 * deliberately different instead of four shades of pink. An id the page cannot
 * number is hashed, and no id at all keeps the pink above — a ball with no known
 * shooter must not borrow somebody else's colour.
 */
export function paintColorFor(shooterId: string | null | undefined): Rgb {
  const id = typeof shooterId === 'string' ? shooterId.trim() : '';
  if (!id) {
    return paintRgb();
  }
  // The room's foe paints in flame, so a ball coming out of the monster is not
  // mistaken for a driver's shot — and so the road it splashes stays legible.
  if (isBossId(id)) {
    return [0.98, 0.45, 0.05];
  }
  const numbered = /(\d+)$/.exec(id);
  const seed = numbered ? Number(numbered[1]) : hashName(id);
  const hue = (seed * 137.508) % 360;
  return hslToRgb(hue, 0.78, 0.58);
}

/** A stable 0…359 for a name with no number in it, so a colour never moves. */
function hashName(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 360;
}

/** HSL to 0…1 floats, kept here so paint needs no colour library. */
function hslToRgb(hueDeg: number, saturation: number, lightness: number): Rgb {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const hue = (((hueDeg % 360) + 360) % 360) / 60;
  const second = chroma * (1 - Math.abs((hue % 2) - 1));
  const match = lightness - chroma / 2;
  const [red, green, blue] =
    hue < 1
      ? [chroma, second, 0]
      : hue < 2
        ? [second, chroma, 0]
        : hue < 3
          ? [0, chroma, second]
          : hue < 4
            ? [0, second, chroma]
            : hue < 5
              ? [second, 0, chroma]
              : [chroma, 0, second];
  return [red + match, green + match, blue + match];
}
