import { describe, expect, it } from 'vitest';

import {
  AIRLINE_LIVERIES,
  AIRCRAFT_FRAGMENT_SHADER,
  AIRCRAFT_KINDS,
  AIRCRAFT_VERTEX_SHADER,
  airlineLivery,
  aircraftColor,
  aircraftKind,
  aircraftKindScale,
  aircraftMesh,
  aircraftModel,
  aircraftShadowMatrix,
  AIRCRAFT_SHADOW_ALPHA,
  AIRCRAFT_SHADOW_RGB,
  liveryRoleTint,
  liveryTint,
  aircraftModelMatrix,
  aircraftSpanMetres,
  defaultLivery,
  detailedMesh,
  isSoftwareRenderer,
  mat4Identity,
  rendererName,
  mat4Multiply,
  mat4RotationZ,
  mat4Translation,
  mercatorUnitsPerMetre,
  mercatorX,
  mercatorY,
  trailRibbonMesh,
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
    // The hour moves the light: the shaded side keeps `uAmbient` of the colour
    // at night, and the shadow pass draws the same model at `uAlpha`.
    expect(AIRCRAFT_FRAGMENT_SHADER).toContain('uAmbient');
    expect(AIRCRAFT_FRAGMENT_SHADER).toContain('uAlpha');
  });

  it('lays an aircraft shadow away from the sun, stretched when the sun is low', () => {
    // A sun due south at 45°: the shadow falls due NORTH (smaller mercator y)
    // by exactly the altitude, 1000 m.
    const units = mercatorUnitsPerMetre(0);
    const south = aircraftShadowMatrix({
      lat: 0,
      lon: 0,
      groundMetres: 0,
      altitudeMetres: 1000,
      headingDeg: 0,
      spanMetres: 100,
      sunAzimuthDeg: 180,
      sunElevationDeg: 45,
    });
    expect(south).not.toBeNull();
    const shadow = south!;
    // 7 places, not 12: the matrix is a Float32Array, as the model's is.
    expect(shadow[12]).toBeCloseTo(0.5, 7);
    expect(shadow[13]).toBeCloseTo(0.5 - 1000 * units, 7);
    expect(shadow[14]).toBeCloseTo(0, 12);
    // Flattened: no height survives, so every vertex of the model is on the ground.
    expect(shadow[10]).toBe(0);
    // A vertex a metre above the model's origin lands a metre further north too.
    expect(shadow[9]).toBeCloseTo(-100 * units, 7);
    expect(shadow[8]).toBeCloseTo(0, 7);

    // A sun in the east throws the shadow WEST (smaller mercator x).
    const east = aircraftShadowMatrix({
      lat: 0,
      lon: 0,
      groundMetres: 0,
      altitudeMetres: 1000,
      headingDeg: 0,
      spanMetres: 100,
      sunAzimuthDeg: 90,
      sunElevationDeg: 45,
    })!;
    expect(east[12]).toBeCloseTo(0.5 - 1000 * units, 7);
    expect(east[13]).toBeCloseTo(0.5, 7);

    // Lower sun, longer shadow: 10° reaches about 5.7× the altitude.
    const low = aircraftShadowMatrix({
      lat: 0,
      lon: 0,
      groundMetres: 0,
      altitudeMetres: 1000,
      headingDeg: 0,
      spanMetres: 100,
      sunAzimuthDeg: 180,
      sunElevationDeg: 10,
    })!;
    const lowReach = (0.5 - low[13]) / units;
    expect(lowReach).toBeGreaterThan(5000);
    expect(lowReach).toBeLessThan(6200);

    // The shadow stands on the terrain, not at sea level, and the height that
    // sets its length is the height ABOVE that terrain.
    const onHill = aircraftShadowMatrix({
      lat: 0,
      lon: 0,
      groundMetres: 500,
      altitudeMetres: 1500,
      headingDeg: 0,
      spanMetres: 100,
      sunAzimuthDeg: 180,
      sunElevationDeg: 45,
    })!;
    expect(onHill[14]).toBeCloseTo(500 * units, 7);
    expect(onHill[13]).toBeCloseTo(0.5 - 1000 * units, 7);

    // A sun at or under the horizon casts no shadow to draw.
    for (const elevation of [0, -3, Number.NaN]) {
      expect(
        aircraftShadowMatrix({
          lat: 0,
          lon: 0,
          groundMetres: 0,
          altitudeMetres: 1000,
          headingDeg: 0,
          spanMetres: 100,
          sunAzimuthDeg: 180,
          sunElevationDeg: elevation,
        }),
      ).toBeNull();
    }
    // A shade, not a paint.
    expect(AIRCRAFT_SHADOW_ALPHA).toBeGreaterThan(0.2);
    expect(AIRCRAFT_SHADOW_ALPHA).toBeLessThan(0.7);
    expect(AIRCRAFT_SHADOW_RGB.every((channel) => channel < 0.2)).toBe(true);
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
    // Delta's fuselage is white; the navy tail is the accent colour.
    expect(liveryTint(0, livery)).toEqual([242 / 255, 244 / 255, 247 / 255]);
    expect(liveryTint(3, livery)).toEqual([0, 45 / 255, 91 / 255]);
    // The role-based paint: body and engines main colour, fin accent, wings
    // grey, glass dark, and all five are distinct.
    expect(liveryRoleTint('fuselage', livery)).toEqual(liveryRoleTint('engine', livery));
    expect(liveryRoleTint('tail', livery)).toEqual(liveryTint(2, livery));
    expect(liveryRoleTint('wing', livery)).not.toEqual(liveryRoleTint('fuselage', livery));
    expect(liveryRoleTint('glass', livery)).not.toEqual(liveryRoleTint('wing', livery));
    expect(liveryRoleTint('prop', livery)).not.toEqual(liveryRoleTint('glass', livery));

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

describe('the detailed airliner models', () => {
  it('classifies aircraft types into the seven model families', () => {
    expect(aircraftKind('Boeing', '777-200')).toBe('widebody');
    expect(aircraftKind('Boeing', '747-400')).toBe('jumbo');
    expect(aircraftKind('Airbus', 'A380-800')).toBe('jumbo');
    expect(aircraftKind('Airbus', 'A340-600')).toBe('jumbo');
    expect(aircraftKind('Airbus', 'A330-300')).toBe('widebody');
    expect(aircraftKind('Airbus', 'A350-900')).toBe('widebody');
    expect(aircraftKind('Boeing', '787-9')).toBe('widebody');
    expect(aircraftKind('Boeing', '737-800')).toBe('narrowbody');
    expect(aircraftKind('Airbus', 'A320-232')).toBe('narrowbody');
    expect(aircraftKind('Bombardier', 'CRJ-900')).toBe('regional');
    expect(aircraftKind('Embraer', '175')).toBe('regional');
    expect(aircraftKind('ATR', 'ATR 72-600')).toBe('prop');
    expect(aircraftKind('De Havilland', 'Dash 8-400')).toBe('prop');
    expect(aircraftKind('Cessna', '172N')).toBe('light');
    expect(aircraftKind('Piper', 'PA-28-181')).toBe('light');
    expect(aircraftKind('Cessna', 'Citation CJ3')).toBe('bizjet');
    expect(aircraftKind('Gulfstream', 'G550')).toBe('bizjet');
    expect(aircraftKind('Bombardier', 'Challenger 350')).toBe('bizjet');
    // Unknown or missing type still gets a complete airliner.
    expect(aircraftKind(null, null)).toBe('narrowbody');
    expect(aircraftKind('', '')).toBe('narrowbody');
  });

  it('gives an unknown operator a house livery instead of one flat colour', () => {
    const first = defaultLivery('ZZZ1');
    const again = defaultLivery(' zzz1 ');
    expect(first).toEqual(again);
    // White body, grey wings and a coloured tail: never the single altitude
    // colour the old fallback gave the whole model.
    expect(first.primary).toEqual([242, 244, 247]);
    expect(first.accent).not.toEqual(first.primary);
    expect(liveryRoleTint('fuselage', first)).not.toEqual(liveryRoleTint('tail', first));
    expect(liveryRoleTint('wing', first)).not.toEqual(liveryRoleTint('fuselage', first));
    // Different operators are not all painted the same tail.
    const tails = new Set(
      ['AAA1', 'BBB2', 'CCC3', 'DDD4', 'EEE5', 'FFF6'].map((seed) =>
        defaultLivery(seed).accent.join(','),
      ),
    );
    expect(tails.size).toBeGreaterThan(1);
  });

  it('builds a multi-part airliner mesh per family, with a role per part', () => {
    for (const kind of AIRCRAFT_KINDS) {
      const model = aircraftModel(kind);
      const mesh = model.mesh;
      // The old model had four boxes; every detailed airliner has far more
      // parts: body, cockpit, wings, winglets, tailplane, fin and engines.
      expect(mesh.ranges?.length ?? 0).toBeGreaterThan(8);
      expect(model.roles.length).toBe(mesh.ranges?.length ?? 0);
      expect(mesh.positions.length).toBe(mesh.normals.length);
      expect(new Set(model.roles).size).toBeGreaterThan(2);
      for (const index of mesh.indices) {
        expect(index).toBeLessThan(mesh.positions.length / 3);
      }
      for (let index = 0; index < mesh.positions.length; index += 1) {
        expect(Number.isFinite(mesh.positions[index])).toBe(true);
      }
      expect(model.scale).toBe(aircraftKindScale(kind));
    }
    // A jumbo is bigger than a widebody, which is bigger than a regional jet.
    expect(aircraftKindScale('jumbo')).toBeGreaterThan(aircraftKindScale('widebody'));
    expect(aircraftKindScale('widebody')).toBeGreaterThan(aircraftKindScale('narrowbody'));
    expect(aircraftKindScale('narrowbody')).toBeGreaterThan(aircraftKindScale('regional'));
    // The jumbo and the turboprop carry extra parts (engines / propellers).
    expect(aircraftModel('jumbo').mesh.ranges?.length ?? 0).toBeGreaterThan(
      aircraftModel('narrowbody').mesh.ranges?.length ?? 0,
    );
    expect(aircraftModel('prop').mesh.ranges?.length ?? 0).toBeGreaterThan(
      aircraftModel('narrowbody').mesh.ranges?.length ?? 0,
    );
  }, 20_000);

  it('builds a 3D trail ribbon at each point altitude', () => {
    const trail = trailRibbonMesh(
      [
        { lon: -112.0, lat: 33.0, altFt: 1000 },
        { lon: -112.01, lat: 33.01, altFt: 3000 },
      ],
      100,
    );
    // One segment is one quad: four vertices and two triangles.
    expect(trail.positions.length).toBe(4 * 3);
    expect(trail.indices.length).toBe(6);
    const zs: number[] = [];
    for (let index = 2; index < trail.positions.length; index += 3) {
      zs.push(trail.positions[index]);
    }
    // The first two corners sit at the first point's altitude, the next two at
    // the second point's, so the ribbon rises with the aircraft's altitude.
    expect(zs[0]).toBeGreaterThan(0);
    expect(zs[2]).toBeGreaterThan(zs[0]);
    expect(zs[0]).toBeCloseTo(zs[1], 12);
    expect(zs[2]).toBeCloseTo(zs[3], 12);
    // A stationary point adds no zero-length segment.
    const repeat = trailRibbonMesh(
      [
        { lon: -112.0, lat: 33.0, altFt: 1000 },
        { lon: -112.0, lat: 33.0, altFt: 2000 },
      ],
      100,
    );
    expect(repeat.indices.length).toBe(0);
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
