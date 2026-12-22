import { describe, expect, it } from 'vitest';

import {
  AIRLINE_LIVERIES,
  AIRCRAFT_FRAGMENT_SHADER,
  AIRCRAFT_VERTEX_SHADER,
  airlineLivery,
  aircraftColor,
  aircraftMesh,
  liveryTint,
  aircraftModelMatrix,
  aircraftSpanMetres,
  detailedMesh,
  isSoftwareRenderer,
  mat4Identity,
  rendererName,
  mat4Multiply,
  mat4RotationZ,
  mat4Translation,
  mercatorX,
  mercatorY,
} from './aircraft-model';

describe('3D aircraft', () => {
  it('builds one closed, centred box set with a normal per face', () => {
    const mesh = aircraftMesh();
    // Six faces, four vertices each, per part: unwelded so every face owns its
    // normal (that is what gives the model hard edges).
    expect(mesh.positions.length).toBe(mesh.normals.length);
    expect(mesh.positions.length % 12).toBe(0);
    expect(mesh.indices.length).toBe((mesh.positions.length / 12) * 6);
    for (let index = 0; index < mesh.positions.length; index += 1) {
      expect(Number.isFinite(mesh.positions[index])).toBe(true);
    }
    for (const index of mesh.indices) {
      expect(index).toBeLessThan(mesh.positions.length / 3);
    }
    // A unit wingspan: x reaches ±0.5 and nothing runs away in y or z.
    let maxX = 0;
    let maxY = 0;
    let maxZ = 0;
    for (let index = 0; index < mesh.positions.length; index += 3) {
      maxX = Math.max(maxX, Math.abs(mesh.positions[index]));
      maxY = Math.max(maxY, Math.abs(mesh.positions[index + 1]));
      maxZ = Math.max(maxZ, Math.abs(mesh.positions[index + 2]));
    }
    expect(maxX).toBeCloseTo(0.5, 6);
    expect(maxY).toBeLessThanOrEqual(0.55);
    expect(maxZ).toBeLessThanOrEqual(0.3);
    // Normals are unit vectors, one per face.
    for (let index = 0; index < mesh.normals.length; index += 3) {
      const length = Math.hypot(
        mesh.normals[index],
        mesh.normals[index + 1],
        mesh.normals[index + 2],
      );
      expect(length).toBeCloseTo(1, 6);
    }
  });

  it('places a model at its own mercator position and turns its nose east at 90°', () => {
    expect(mercatorX(0)).toBe(0.5);
    expect(mercatorY(0)).toBe(0.5);
    // South of the equator is a LARGER y, because mercator y grows south.
    expect(mercatorY(-33)).toBeGreaterThan(0.5);

    const matrix = aircraftModelMatrix({
      lat: 0,
      lon: 0,
      altitudeMetres: 0,
      headingDeg: 0,
      spanMetres: 100,
    });
    expect(matrix[12]).toBeCloseTo(0.5, 9);
    expect(matrix[13]).toBeCloseTo(0.5, 9);
    expect(matrix[14]).toBeCloseTo(0, 9);

    // The model's nose is -y; a 90° heading must put it at +x (east).
    const turned = mat4Multiply(mat4RotationZ(Math.PI / 2), mat4Translation(0, -1, 0));
    expect(turned[12]).toBeCloseTo(1, 6);
    expect(turned[13]).toBeCloseTo(0, 6);

    // Higher is higher, and the altitude is in the SAME units as the position.
    const high = aircraftModelMatrix({
      lat: 0,
      lon: 0,
      altitudeMetres: 10000,
      headingDeg: 0,
      spanMetres: 100,
    });
    expect(high[14]).toBeGreaterThan(0);
    // 9 places, not 12: the matrix is a Float32Array (that is what
    // `uniformMatrix4fv` takes), so a 2.5e-4 value is stored to ~1e-11.
    expect(high[14]).toBeCloseTo(10000 / 40075016.686, 9);

    // Identity is the multiplicative identity, so the helper cannot silently
    // transpose (column-major is the one thing a hand-written mat4 gets wrong).
    const identity = mat4Identity();
    const scaled = mat4Multiply(identity, mat4ScaleLike(3));
    expect(scaled[0]).toBe(3);
    expect(scaled[5]).toBe(3);
    expect(scaled[10]).toBe(3);
  });

  it('draws a roughly constant on-screen span, with honest metres at high zoom', () => {
    // Zoomed out, a plane is not half a continent and not a speck.
    expect(aircraftSpanMetres(3)).toBeLessThanOrEqual(60000);
    expect(aircraftSpanMetres(3)).toBeGreaterThan(aircraftSpanMetres(9));
    expect(aircraftSpanMetres(9)).toBeGreaterThan(aircraftSpanMetres(13));
    // At street zoom the floor is what is drawn, not a 20 m speck.
    expect(aircraftSpanMetres(18)).toBe(90);
    expect(aircraftSpanMetres(Number.NaN)).toBeGreaterThan(0);
  });

  it('colours a ground aircraft grey and a high one warm, never a shade of text', () => {
    const ground = aircraftColor({ altitudeFt: null, ground: true });
    expect(ground[0]).toBeGreaterThan(0.5);
    expect(ground[2]).toBeGreaterThan(0.5);
    const low = aircraftColor({ altitudeFt: 0, ground: false });
    const mid = aircraftColor({ altitudeFt: 25000, ground: false });
    const high = aircraftColor({ altitudeFt: 45000, ground: false });
    // Low is the blue end, high the orange end: red rises as altitude does.
    expect(low[0]).toBeLessThan(mid[0]);
    expect(mid[0]).toBeLessThan(high[0]);
    expect(high[2]).toBeLessThan(low[2]);
    for (const channel of [...ground, ...low, ...mid, ...high]) {
      expect(channel).toBeGreaterThanOrEqual(0);
      expect(channel).toBeLessThanOrEqual(1);
    }
  });

  it('shades with a real light, so the wing has a top and a bottom', () => {
    expect(AIRCRAFT_VERTEX_SHADER).toContain('uModel');
    expect(AIRCRAFT_VERTEX_SHADER).toContain('uMatrix');
    expect(AIRCRAFT_FRAGMENT_SHADER).toContain('uLight');
    expect(AIRCRAFT_FRAGMENT_SHADER).toContain('dot(');
  });

  it('keeps the 3D models for a GPU, and reads a CPU rasteriser as one', () => {
    // The names real drivers answer with, on both sides of the line.
    expect(isSoftwareRenderer('Google SwiftShader')).toBe(true);
    expect(isSoftwareRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))')).toBe(
      true,
    );
    expect(isSoftwareRenderer('llvmpipe (LLVM 15.0.7, 256 bits)')).toBe(true);
    expect(isSoftwareRenderer('Mesa/X.org, softpipe')).toBe(true);
    expect(isSoftwareRenderer('ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)')).toBe(
      false,
    );
    expect(isSoftwareRenderer('Apple M2')).toBe(false);
    // A driver that refuses to say is not evidence of software: the models
    // stay, because hiding them would be a guess.
    expect(isSoftwareRenderer(null)).toBe(false);
    expect(isSoftwareRenderer('')).toBe(false);
  });

  it('gives each part its own index slice, so a livery can colour the tail apart', () => {
    const mesh = aircraftMesh();
    const ranges = mesh.ranges ?? [];
    const indexRanges = mesh.indexRanges ?? [];
    // Four boxes: fuselage, wings, tailplane, fin.
    expect(ranges.length).toBe(4);
    expect(indexRanges.length).toBe(4);
    // The slices are contiguous and cover every vertex and every index once.
    let nextVertex = 0;
    for (const range of ranges) {
      expect(range.start).toBe(nextVertex);
      nextVertex += range.count;
    }
    expect(nextVertex).toBe(mesh.positions.length / 3);
    let nextIndex = 0;
    for (const range of indexRanges) {
      expect(range.start).toBe(nextIndex);
      expect(range.count % 3).toBe(0);
      nextIndex += range.count;
    }
    expect(nextIndex).toBe(mesh.indices.length);
    // 36 indices (12 triangles) a box.
    expect(indexRanges.map((range) => range.count)).toEqual([36, 36, 36, 36]);
  });

  it('paints an airline livery on the model and keeps unknown callsigns plain', () => {
    const united = airlineLivery('UAL123');
    expect(united?.airline).toBe('United Airlines');
    // The radio pads callsigns with spaces; that must not hide the airline.
    expect(airlineLivery(' swa 42 ')?.airline).toBe('Southwest Airlines');
    // A private callsign has no airline, even when it starts with letters.
    expect(airlineLivery('N12345')).toBeNull();
    expect(airlineLivery('')).toBeNull();
    expect(airlineLivery(null)).toBeNull();
    // An unknown designator falls back to the directory's IATA code.
    expect(airlineLivery('ZZZ1')).toBeNull();
    expect(airlineLivery('ZZZ1', 'oo')?.airline).toBe('SkyWest Airlines');
    expect(airlineLivery('ZZZ1', 'XX')).toBeNull();

    // Body and wings take the main colour; tailplane and fin take the second.
    const livery = airlineLivery('DAL1')!;
    expect(liveryTint(0, livery)).toEqual(liveryTint(1, livery));
    expect(liveryTint(2, livery)).toEqual(liveryTint(3, livery));
    expect(liveryTint(0, livery)).not.toEqual(liveryTint(3, livery));
    expect(liveryTint(0, livery)).toEqual([0, 45 / 255, 91 / 255]);

    // Every table entry is usable: valid codes, real colours, two distinct ones.
    const icaos = new Set<string>();
    for (const entry of AIRLINE_LIVERIES) {
      expect(entry.icao).toMatch(/^[A-Z]{3}$/);
      expect(entry.iata).toMatch(/^[A-Z0-9]{2}$/);
      expect(icaos.has(entry.icao)).toBe(false);
      icaos.add(entry.icao);
      expect(entry.primary).not.toEqual(entry.accent);
      for (const channel of [...entry.primary, ...entry.accent]) {
        expect(channel).toBeGreaterThanOrEqual(0);
        expect(channel).toBeLessThanOrEqual(255);
      }
      // The callsign prefix in the table is the one that finds the entry.
      expect(airlineLivery(`${entry.icao}12`)?.icao).toBe(entry.icao);
    }
  });

  it('asks the driver for the unmasked renderer name, and never throws', () => {
    const unmasked = { UNMASKED_RENDERER_WEBGL: 0x9246 };
    const gl = {
      getExtension: (name: string) => (name === 'WEBGL_debug_renderer_info' ? unmasked : null),
      getParameter: (key: number) => (key === 0x9246 ? 'ANGLE (NVIDIA GeForce RTX 5050)' : 'WebKit'),
    } as unknown as WebGLRenderingContext;
    expect(rendererName(gl)).toBe('ANGLE (NVIDIA GeForce RTX 5050)');
    // No extension: the plain RENDERER, which still rules a GPU in or nothing out.
    const plain = {
      getExtension: () => null,
      getParameter: () => 'WebKit WebGL',
    } as unknown as WebGLRenderingContext;
    expect(rendererName(plain)).toBe('WebKit WebGL');
    const broken = {
      getExtension: () => {
        throw new Error('context lost');
      },
    } as unknown as WebGLRenderingContext;
    expect(rendererName(broken)).toBeNull();
    expect(rendererName(null)).toBeNull();
  });
});

/**
 * The lofted builder is what the drive page's props, fliers and monsters are
 * made of, so its two failure modes are worth pinning: a body that is not
 * closed, and a mirrored part that is inside out (which a driver reads as a
 * hole in the model).
 */
describe('the lofted mesh builder', () => {
  it('closes a loft and points every side normal away from its own axis', () => {
    const mesh = detailedMesh([
      {
        shape: 'loft',
        segments: 10,
        rgb: [255, 0, 0],
        rings: [
          { z: 0, rx: 0.5, ry: 0.4 },
          { z: 1, rx: 0.25, ry: 0.2 },
        ],
      },
    ]);
    // Ten quads down the side (two triangles each) and two ten-triangle fans:
    // a tube with both ends capped, so it is a solid rather than a pipe.
    expect(mesh.indices.length).toBe((10 * 2 + 20) * 3);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    for (let index = 0; index < mesh.positions.length; index += 3) {
      const nx = mesh.normals[index];
      const ny = mesh.normals[index + 1];
      const nz = mesh.normals[index + 2];
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 4);
      // A side face's normal leans the same way as its own vertex does; a cap's
      // is the axis itself and is skipped (it has no radial part to agree with).
      if (Math.abs(nz) < 0.9) {
        expect(nx * mesh.positions[index] + ny * mesh.positions[index + 1]).toBeGreaterThan(0);
      }
    }
    // One palette entry per part, in 0…255, on every vertex of that part.
    expect(mesh.colours?.length).toBe(mesh.positions.length);
    expect(mesh.colours?.[0]).toBe(255);
    expect(mesh.colours?.[1]).toBe(0);
    // Baked occlusion arrives with it, which is what darkens a joint.
    expect(mesh.shade?.length).toBe(mesh.positions.length / 3);
  });

  it('mirrors a part in x without turning it inside out', () => {
    const rings = [
      { z: 0.2, rx: 0.1, ry: 0.1 },
      { z: 0.5, rx: 0.04, ry: 0.04 },
    ];
    const right = detailedMesh([{ shape: 'loft', axis: 'x', rings }]);
    const left = detailedMesh([{ shape: 'loft', axis: 'x', mirrorX: true, rings }]);
    const extent = (mesh: { positions: Float32Array }, sign: number) => {
      let reach = 0;
      for (let index = 0; index < mesh.positions.length; index += 3) {
        reach = sign > 0
          ? Math.max(reach, mesh.positions[index])
          : Math.min(reach, mesh.positions[index]);
      }
      return reach;
    };
    // The same part on the other side of the model.
    expect(extent(left, -1)).toBeCloseTo(-extent(right, 1), 5);
    // And every triangle still faces the way its own vertices say it does: a
    // mirrored index order that was not reversed would cull the front faces and
    // leave a hole where a wing should be.
    for (const mesh of [right, left]) {
      for (let index = 0; index < mesh.indices.length; index += 3) {
        const [ia, ib, ic] = [
          mesh.indices[index],
          mesh.indices[index + 1],
          mesh.indices[index + 2],
        ];
        const at = (vertex: number): [number, number, number] => [
          mesh.positions[vertex * 3],
          mesh.positions[vertex * 3 + 1],
          mesh.positions[vertex * 3 + 2],
        ];
        const [a, b, c] = [at(ia), at(ib), at(ic)];
        const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const facing = [
          e1[1] * e2[2] - e1[2] * e2[1],
          e1[2] * e2[0] - e1[0] * e2[2],
          e1[0] * e2[1] - e1[1] * e2[0],
        ];
        const normal = [
          mesh.normals[ia * 3],
          mesh.normals[ia * 3 + 1],
          mesh.normals[ia * 3 + 2],
        ];
        const agreement = facing[0] * normal[0] + facing[1] * normal[1] + facing[2] * normal[2];
        expect(agreement).toBeGreaterThanOrEqual(-1e-6);
      }
    }
  });
});

/** A tiny local helper so the identity assertion reads as arithmetic. */
function mat4ScaleLike(scale: number): Float32Array {
  const out = mat4Identity();
  out[0] = scale;
  out[5] = scale;
  out[10] = scale;
  return out;
}
