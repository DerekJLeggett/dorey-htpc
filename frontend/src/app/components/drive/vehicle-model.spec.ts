import {
  PLANE_SPAN_M,
  POLICE_STROBE_MS,
  VEHICLE_LENGTH_M,
  planeMesh,
  planeModelMatrix,
  policeColor,
  policeLightColor,
  policeLightMesh,
  vehicleLengthMetres,
  vehicleMesh,
  vehicleModelMatrix,
} from './vehicle-model';
import { mercatorUnitsPerMetre } from '../world-view/aircraft-model';

/**
 * The car is the page's scale reference: every comparison a driver makes
 * against a kerb, a lane or a doorway is priced from this number, so it is a
 * measurement of the drawing rather than a styling choice.
 */
describe('the free-for-all car’s scale', () => {
  it('is a 4.6 m saloon, whatever camera is looking at it', () => {
    expect(VEHICLE_LENGTH_M).toBeCloseTo(4.6);
    // The length used to be priced from the zoom, which made the same car a
    // go-kart at one camera and a bus at another.
    expect(vehicleLengthMetres()).toBe(VEHICLE_LENGTH_M);
  });
});

/**
 * The police model is data, not OpenGL — the mesh, the livery and the strobe
 * are what a unit test can hold, while the component owns the program and the
 * buffers (the same split `aircraft-model.spec.ts` follows).
 */
describe('the police car', () => {
  it('wears a roof bar as a mesh of its own', () => {
    const bar = policeLightMesh();
    // A rounded LENS rather than a brick: a loft has more than a box's twelve
    // triangles, so the strobe slides across a dome instead of lighting one
    // flat face at a time.
    expect(bar.indices.length).toBeGreaterThan(36);
    expect(bar.normals.length).toBe(bar.positions.length);
    expect(bar.indices.length % 3).toBe(0);
    // It carries baked occlusion like every generated mesh on this layer.
    expect(bar.shade?.length).toBe(bar.positions.length / 3);
  });

  it('is painted dark, so a cruiser is never the white car beside it', () => {
    const colour = policeColor();
    expect(colour.length).toBe(3);
    for (const channel of colour) {
      // Dark, not literally under 0.2: the livery is navy (64, 80, 112), whose
      // widest channel is 0.44. What has to hold is that no channel reaches
      // mid-grey, so no part of it can read as a white car however it is lit.
      expect(channel).toBeLessThan(0.5);
      expect(channel).toBeGreaterThanOrEqual(0);
    }
    // Navy rather than a flat grey, which is what makes it a livery.
    expect(colour[2]).toBeGreaterThan(colour[0]);
    // Darker as a whole than the white car already on the street, whose every
    // channel is 1: about a third of white, and low enough in luminance that a
    // cruiser stays the darkest thing in its lane.
    expect(colour[0] + colour[1] + colour[2]).toBeLessThan(1.5);
    const luminance = 0.2126 * colour[0] + 0.7152 * colour[1] + 0.0722 * colour[2];
    expect(luminance).toBeLessThan(0.35);
  });

  it('strobes red then blue, with a dark beat between the flashes', () => {
    const red = policeLightColor(0);
    const blue = policeLightColor(POLICE_STROBE_MS * 2);
    // Red leads on red, blue leads on blue.
    expect(red[0]).toBeGreaterThan(red[2]);
    expect(blue[2]).toBeGreaterThan(blue[0]);
    // The dim frames are darker than the bright ones, which is what makes it a
    // flash rather than a painted stripe.
    const dim = policeLightColor(POLICE_STROBE_MS);
    const sum = (rgb: readonly number[]) => rgb[0] + rgb[1] + rgb[2];
    expect(sum(dim)).toBeLessThan(sum(red));
    // An unreadable clock is the first frame, never a crash.
    expect(policeLightColor(Number.NaN)).toEqual(red);
  });

  it('keeps the bar above the cabin roof', () => {
    const bar = policeLightMesh();
    const body = vehicleMesh();
    const top = (mesh: { positions: Float32Array }) => {
      let highest = Number.NEGATIVE_INFINITY;
      for (let index = 2; index < mesh.positions.length; index += 3) {
        highest = Math.max(highest, mesh.positions[index]);
      }
      return highest;
    };
    expect(top(bar)).toBeGreaterThan(0.36);
    expect(top(bar)).toBeGreaterThan(top(body) - 0.2);
  });

  it('rolls a wrecked car over its own long axis, and never past its side', () => {
    const apply = (m: Float32Array, x: number, y: number, z: number) => [
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
    const base = vehicleModelMatrix({ lat: 0, lon: 0, headingDeg: 0, lengthMetres: 100 });
    const onSide = vehicleModelMatrix({
      lat: 0,
      lon: 0,
      headingDeg: 0,
      lengthMetres: 100,
      rollDeg: 90,
    });
    // The model's own up is +z, and standing it stays up…
    expect(apply(base, 0, 0, 1)[2] - base[14]).toBeGreaterThan(0);
    // …while at 90° the roof is where the flank was: it is on its side.
    expect(Math.abs(apply(onSide, 0, 0, 1)[2] - onSide[14])).toBeLessThan(1e-9);
    expect(Math.abs(apply(onSide, 0, 0, 1)[0] - onSide[12])).toBeGreaterThan(0);
    // The nose is the roll axis, so it does not move.
    expect(apply(onSide, 0, -1, 0)[1]).toBeLessThan(onSide[13]);
    // Past 90° is clamped: a wreck cannot roll underground.
    const over = vehicleModelMatrix({
      lat: 0,
      lon: 0,
      headingDeg: 0,
      lengthMetres: 100,
      rollDeg: 400,
    });
    expect(Array.from(over)).toEqual(Array.from(onSide));
    // And a car with no roll is exactly the matrix it always was.
    const none = vehicleModelMatrix({
      lat: 0,
      lon: 0,
      headingDeg: 0,
      lengthMetres: 100,
      rollDeg: 0,
    });
    expect(Array.from(none)).toEqual(Array.from(base));
  });

  /**
   * The map draws terrain, so a custom-layer model is depth-tested against the
   * GROUND rather than the datum: a car at altitude 0 was 330 m under Phoenix
   * and the whole layer was invisible (bench 2026-12-04). The altitude is a
   * translation in mercator units, and nothing else in the matrix may move.
   */
  it('stands a car on the terrain height it is given, and nowhere else', () => {
    const flat = vehicleModelMatrix({ lat: 47.3, lon: -122.3, headingDeg: 25, lengthMetres: 4.6 });
    const raised = vehicleModelMatrix({
      lat: 47.3,
      lon: -122.3,
      headingDeg: 25,
      lengthMetres: 4.6,
      altitudeMetres: 330,
    });
    expect(raised[14] - flat[14]).toBeCloseTo(mercatorUnitsPerMetre(47.3) * 330);
    // The position and the rotation are untouched: only the height moved.
    for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15]) {
      expect(raised[index]).toBeCloseTo(flat[index]);
    }
    // Zero is the same statement as "no altitude", and an unreadable one is 0.
    expect(
      Array.from(
        vehicleModelMatrix({
          lat: 47.3,
          lon: -122.3,
          headingDeg: 25,
          lengthMetres: 4.6,
          altitudeMetres: 0,
        }),
      ),
    ).toEqual(Array.from(flat));
    expect(
      Array.from(
        vehicleModelMatrix({
          lat: 47.3,
          lon: -122.3,
          headingDeg: 25,
          lengthMetres: 4.6,
          altitudeMetres: Number.NaN,
        }),
      ),
    ).toEqual(Array.from(flat));
  });
});

/**
 * A flier is a plane, not a car drawn at height: the same four-box aeroplane the
 * world page uses, at an honest wingspan, with the room's altitude added to the
 * terrain. The mesh and the matrix are data; the component owns the program.
 */
describe('the free-for-all flier’s plane', () => {
  it('is a lofted Apache with a palette, not four boxes', () => {
    const plane = planeMesh();
    // The world page's aeroplane is 4 × 36 indices, and stays that cheap on
    // purpose (an ADS-B dot is ~26 px and there are dozens). A room's flier is
    // ONE model of its own (APACHE_PARTS): a tapering fuselage, stub wings with
    // stores, a tail boom and fin, the canopy, the rotor head and blades, and
    // the chin gun's barrel cluster — an attack helicopter, not the airliner
    // overhead.
    expect(plane.indices.length).toBeGreaterThan(4 * 36 * 5);
    expect(plane.normals.length).toBe(plane.positions.length);
    expect(plane.positions.length % 9).toBe(0);
    // The palette is the contract: a white airframe for the player's paint, and
    // dark glass, tyres and prop that stay theirs under that tint.
    expect(plane.colours?.length).toBe(plane.positions.length);
    expect(Math.min(...(plane.colours ?? [255]))).toBeLessThan(80);
    expect(Math.max(...(plane.colours ?? [0]))).toBeGreaterThan(200);
    // The model is one unit across its widest point — the main rotor — and the
    // nose is still at -y, so `planeModelMatrix` sizes and turns this mesh
    // exactly as it did the boxes. The rotor is 0.67 of that unit wide, because
    // `PLANE_SPAN_M` is the rotor's own diameter.
    let wingtip = 0;
    let nose = 0;
    for (let index = 0; index < plane.positions.length; index += 3) {
      wingtip = Math.max(wingtip, Math.abs(plane.positions[index]));
      nose = Math.min(nose, plane.positions[index + 1]);
    }
    expect(wingtip).toBeCloseTo(0.335, 2);
    expect(nose).toBeLessThan(-0.4);
    // The car is a saloon; a helicopter's rotor is wide, and both are metres.
    expect(PLANE_SPAN_M).toBeCloseTo(14.6);
    expect(PLANE_SPAN_M).toBeGreaterThan(VEHICLE_LENGTH_M);
  });

  it('puts a plane at its height above the ground, turned to its bearing', () => {
    const units = mercatorUnitsPerMetre(47.3);
    const base = planeModelMatrix({
      lat: 47.3,
      lon: -122.3,
      headingDeg: 0,
      spanMetres: PLANE_SPAN_M,
    });
    const high = planeModelMatrix({
      lat: 47.3,
      lon: -122.3,
      headingDeg: 0,
      spanMetres: PLANE_SPAN_M,
      altitudeMetres: 120,
    });
    // The translation is the room's altitude in mercator units, and the scale
    // is the wingspan — about the model's own origin, never the position.
    expect(high[14] - base[14]).toBeCloseTo(units * 120);
    expect(high[0]).toBeCloseTo(units * PLANE_SPAN_M);
    for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15]) {
      expect(high[index]).toBeCloseTo(base[index]);
    }
    // 90° turns the nose (local -y) east, which is the world page's convention.
    const east = planeModelMatrix({
      lat: 47.3,
      lon: -122.3,
      headingDeg: 90,
      spanMetres: PLANE_SPAN_M,
    });
    const noseX = east[0] * 0 + east[4] * -1 + east[8] * 0 + east[12];
    const noseY = east[1] * 0 + east[5] * -1 + east[9] * 0 + east[13];
    expect(noseX - east[12]).toBeGreaterThan(0);
    expect(Math.abs(noseY - east[13])).toBeLessThan(1e-9);
    // An unreadable altitude is the ground, never a NaN matrix.
    expect(
      Array.from(
        planeModelMatrix({
          lat: 47.3,
          lon: -122.3,
          headingDeg: 0,
          spanMetres: PLANE_SPAN_M,
          altitudeMetres: Number.NaN,
        }),
      ),
    ).toEqual(Array.from(base));
  });
});
