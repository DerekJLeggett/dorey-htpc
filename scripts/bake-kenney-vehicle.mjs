#!/usr/bin/env node
/**
 * Bake a Kenney car (CC0) into the typed arrays the drive page's custom layer
 * draws.
 *
 * The page has no glTF loader and no three.js: `drive.component.ts` owns one
 * WebGL program whose meshes are `positions / normals / colours / indices`
 * (see `world-view/aircraft-model.ts`). So a model is not something the app
 * loads at runtime — it is something this script bakes once, into a TypeScript
 * module, and the app imports.
 *
 * Why a bake and not a loader:
 *   - the shader is untextured, so the palette has to become per-vertex colour;
 *   - the mesh has to land in the page's own space (x east, y SOUTH, z up, the
 *     nose at -y) and in units of the car's own LENGTH, which is what
 *     `vehicleModelMatrix` scales;
 *   - and a 4.8 MB kit must not ride into a bundle that is embedded in a
 *     binary.
 *
 * No dependencies. GLB is JSON + one BIN chunk, and the palette is an 8-bit
 * PNG, both of which Node can read with `zlib` alone.
 *
 * Usage:
 *   curl (with a browser User-Agent) https://kenney.nl/assets/car-kit, take the
 *   `data-download-id`, ask https://kenney.nl/download-link/<id> for the signed
 *   URL, unzip it, then:
 *
 *     node scripts/bake-kenney-vehicle.mjs \
 *       --glb "/tmp/kenney/kit/Models/GLB format/sedan.glb" \
 *       --out frontend/src/app/components/drive/sedan-mesh.generated.ts
 *
 * `--flip` turns the car 180° about up; the default decides from the model's own
 * shape (a saloon's roof sits behind its nose) and prints what it decided.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG: just enough to sample Kenney's colormap.png

const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) {
      throw new Error('not a PNG');
    }
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colourType = 0;
  let palette = null;
  const idat = [];
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('ascii', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      colourType = body[9];
      if (body[12] !== 0) {
        throw new Error('interlaced PNGs are not read here');
      }
    } else if (type === 'PLTE') {
      palette = body;
    } else if (type === 'IDAT') {
      idat.push(body);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (depth !== 8) {
    throw new Error(`colormap is ${depth}-bit; this reads 8-bit PNGs`);
  }
  const channels = PNG_CHANNELS[colourType];
  if (!channels) {
    throw new Error(`colormap colour type ${colourType} is not read here`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let previous = Buffer.alloc(stride);
  let pointer = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pointer];
    pointer += 1;
    const line = Buffer.from(raw.subarray(pointer, pointer + stride));
    pointer += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const a = Math.abs(estimate - left);
        const b = Math.abs(estimate - up);
        const c = Math.abs(estimate - upLeft);
        value += a <= b && a <= c ? left : b <= c ? up : upLeft;
      }
      line[x] = value & 0xff;
    }
    line.copy(out, y * stride);
    previous = line;
  }
  const pixel = (u, v) => {
    const x = Math.min(width - 1, Math.max(0, Math.round(u * (width - 1))));
    const y = Math.min(height - 1, Math.max(0, Math.round(v * (height - 1))));
    const offset = y * stride + x * channels;
    if (colourType === 3) {
      const index = out[offset] * 3;
      return [palette[index], palette[index + 1], palette[index + 2]];
    }
    return [out[offset], out[offset + 1], out[offset + 2]];
  };
  return { width, height, pixel };
}

// ---------------------------------------------------------------------------
// GLB: JSON chunk + BIN chunk, and the handful of accessor types Kenney uses

const COMPONENTS = {
  5120: [Int8Array, 1],
  5121: [Uint8Array, 1],
  5122: [Int16Array, 2],
  5123: [Uint16Array, 2],
  5125: [Uint32Array, 4],
  5126: [Float32Array, 4],
};
const WIDTHS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function readGlb(bytes) {
  if (bytes.toString('ascii', 0, 4) !== 'glTF') {
    throw new Error('not a GLB');
  }
  let at = 12;
  let json = null;
  let bin = null;
  while (at < bytes.length) {
    const length = bytes.readUInt32LE(at);
    const type = bytes.readUInt32LE(at + 4);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === 0x4e4f534a) json = JSON.parse(body.toString('utf8'));
    else if (type === 0x004e4942) bin = body;
    at += 8 + length;
  }
  if (!json || !bin) {
    throw new Error('GLB without a JSON or BIN chunk');
  }
  return { json, bin };
}

function readAccessor(gltf, bin, index) {
  const accessor = gltf.accessors[index];
  const [ArrayType, size] = COMPONENTS[accessor.componentType];
  const width = WIDTHS[accessor.type];
  const view = gltf.bufferViews[accessor.bufferView];
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const stride = view.byteStride ?? width * size;
  const out = new ArrayType(accessor.count * width);
  for (let row = 0; row < accessor.count; row += 1) {
    const offset = start + row * stride;
    for (let column = 0; column < width; column += 1) {
      const at = offset + column * size;
      switch (accessor.componentType) {
        case 5120:
          out[row * width + column] = bin.readInt8(at);
          break;
        case 5121:
          out[row * width + column] = bin.readUInt8(at);
          break;
        case 5122:
          out[row * width + column] = bin.readInt16LE(at);
          break;
        case 5123:
          out[row * width + column] = bin.readUInt16LE(at);
          break;
        case 5125:
          out[row * width + column] = bin.readUInt32LE(at);
          break;
        default:
          out[row * width + column] = bin.readFloatLE(at);
      }
    }
  }
  return { data: out, width };
}

// ---------------------------------------------------------------------------
// Matrices: the four helpers this needs, column-major like WebGL's

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let step = 0; step < 4; step += 1) {
        sum += a[step * 4 + row] * b[column * 4 + step];
      }
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

function fromTrs(node) {
  if (node.matrix) {
    return node.matrix.slice();
  }
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const rotation = [
    1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qz * qw), 2 * (qx * qz - qy * qw), 0,
    2 * (qx * qy - qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qx * qw), 0,
    2 * (qx * qz + qy * qw), 2 * (qy * qz - qx * qw), 1 - 2 * (qx * qx + qy * qy), 0,
    0, 0, 0, 1,
  ];
  const scale = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
  const translate = identity();
  translate[12] = tx;
  translate[13] = ty;
  translate[14] = tz;
  return multiply(multiply(translate, rotation), scale);
}

const applyPoint = (m, x, y, z) => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
];

/** Normals take the upper 3x3 (Kenney's node scales are uniform and positive). */
const applyNormal = (m, x, y, z) => {
  const out = [
    m[0] * x + m[4] * y + m[8] * z,
    m[1] * x + m[5] * y + m[9] * z,
    m[2] * x + m[6] * y + m[10] * z,
  ];
  const length = Math.hypot(out[0], out[1], out[2]) || 1;
  return [out[0] / length, out[1] / length, out[2] / length];
};

// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback = null) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
  };
  const glbPath = option('glb');
  const outPath = option('out');
  if (!glbPath || !outPath) {
    throw new Error('usage: bake-kenney-vehicle.mjs --glb <file.glb> --out <file.ts>');
  }
  const bytes = readFileSync(glbPath);
  const { json: gltf, bin } = readGlb(bytes);
  const textures = gltf.textures ?? [];
  const material = (gltf.materials ?? [])[0] ?? {};
  const textureIndex = material.pbrMetallicRoughness?.baseColorTexture?.index;
  if (textureIndex === undefined) {
    throw new Error('this model has no base-colour texture to take its colours from');
  }
  const image = gltf.images[textures[textureIndex].source];
  if (!image.uri) {
    throw new Error('the palette is embedded in the GLB; this reads the kit folder');
  }
  const pngPath = resolve(dirname(glbPath), image.uri);
  const png = decodePng(readFileSync(pngPath));

  // World matrices, scene order.
  const world = new Map();
  const visit = (index, parent) => {
    const node = gltf.nodes[index];
    const matrix = multiply(parent, fromTrs(node));
    world.set(index, matrix);
    for (const child of node.children ?? []) visit(child, matrix);
  };
  for (const root of gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? []) visit(root, identity());

  const positions = [];
  const normals = [];
  const colours = [];
  const indices = [];
  for (const [index, matrix] of world) {
    const node = gltf.nodes[index];
    if (node.mesh === undefined) continue;
    for (const primitive of gltf.meshes[node.mesh].primitives) {
      if (primitive.mode !== undefined && primitive.mode !== 4) continue;
      const position = readAccessor(gltf, bin, primitive.attributes.POSITION);
      const normal = primitive.attributes.NORMAL !== undefined
        ? readAccessor(gltf, bin, primitive.attributes.NORMAL)
        : null;
      const uv = primitive.attributes.TEXCOORD_0 !== undefined
        ? readAccessor(gltf, bin, primitive.attributes.TEXCOORD_0)
        : null;
      const indexAccessor = readAccessor(gltf, bin, primitive.indices);
      const base = positions.length / 3;
      for (let vertex = 0; vertex < position.data.length / 3; vertex += 1) {
        const [x, y, z] = applyPoint(
          matrix,
          position.data[vertex * 3],
          position.data[vertex * 3 + 1],
          position.data[vertex * 3 + 2],
        );
        // glTF is right-handed with +Y up and +Z toward the viewer; this page is
        // x east, y SOUTH, z up. (x, -z, y) is a right-handed relabelling, so
        // the winding survives; +z in the kit then faces -y, i.e. north.
        positions.push(x, -z, y);
        if (normal) {
          const turned = applyNormal(
            matrix,
            normal.data[vertex * 3],
            normal.data[vertex * 3 + 1],
            normal.data[vertex * 3 + 2],
          );
          normals.push(turned[0], -turned[2], turned[1]);
        } else {
          normals.push(0, 0, 1);
        }
        const rgb = uv
          ? png.pixel(uv.data[vertex * 2], uv.data[vertex * 2 + 1])
          : [255, 255, 255];
        colours.push(...paintChannel(rgb));
      }
      for (const value of indexAccessor.data) indices.push(base + value);
    }
  }

  // The page's car is ONE unit long along y with its nose at -y, and its wheels
  // at z = 0: `vehicleModelMatrix` multiplies by the car's metres, and the
  // splat height is a ratio of that same length.
  let minY = Infinity;
  let maxY = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let vertex = 0; vertex < positions.length; vertex += 3) {
    minX = Math.min(minX, positions[vertex]);
    maxX = Math.max(maxX, positions[vertex]);
    minY = Math.min(minY, positions[vertex + 1]);
    maxY = Math.max(maxY, positions[vertex + 1]);
    minZ = Math.min(minZ, positions[vertex + 2]);
    maxZ = Math.max(maxZ, positions[vertex + 2]);
  }
  // The nose is where the ROOF is not: a saloon's cabin sits behind its bonnet,
  // so if the roof's centroid is on the +y side the model already faces -y.
  let roofSum = 0;
  let roofCount = 0;
  const roofLine = minZ + (maxZ - minZ) * 0.62;
  for (let vertex = 0; vertex < positions.length; vertex += 3) {
    if (positions[vertex + 2] >= roofLine) {
      roofSum += positions[vertex + 1];
      roofCount += 1;
    }
  }
  const roofY = roofCount ? roofSum / roofCount : 0;
  const flip = args.includes('--flip') || (!args.includes('--no-flip') && roofY < 0);
  const length = maxY - minY || 1;
  const scale = 1 / length;
  const centreX = (minX + maxX) / 2;
  const centreY = (minY + maxY) / 2;
  for (let vertex = 0; vertex < positions.length; vertex += 3) {
    let x = positions[vertex] - centreX;
    let y = positions[vertex + 1] - centreY;
    const z = positions[vertex + 2] - minZ;
    if (flip) {
      x = -x;
      y = -y;
    }
    positions[vertex] = round(x * scale);
    positions[vertex + 1] = round(y * scale);
    positions[vertex + 2] = round(z * scale);
  }
  if (flip) {
    for (let vertex = 0; vertex < normals.length; vertex += 3) {
      normals[vertex] = round(-normals[vertex]);
      normals[vertex + 1] = round(-normals[vertex + 1]);
    }
  }

  const floats = Float32Array.from(positions);
  const normalFloats = Float32Array.from(normals);
  const colourFloats = Float32Array.from(colours);
  const shorts = Uint16Array.from(indices);
  if (positions.length / 3 > 65535) {
    throw new Error('more than 65535 vertices: the page draws UNSIGNED_SHORT');
  }
  const payload = Buffer.concat([
    Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength),
    Buffer.from(normalFloats.buffer, normalFloats.byteOffset, normalFloats.byteLength),
    Buffer.from(colourFloats.buffer, colourFloats.byteOffset, colourFloats.byteLength),
    Buffer.from(shorts.buffer, shorts.byteOffset, shorts.byteLength),
  ]);
  const source = JSON.stringify(glbPath).replace(/^"|"$/g, '');
  const lines = [
    '/**',
    ' * The free-for-all car, baked from Kenney\'s Car Kit (CC0).',
    ' *',
    ` * Source: ${source} — Kenney Car Kit 3.1, Creative Commons Zero`,
    ' * (https://creativecommons.org/publicdomain/zero/1.0/). Attribution is not',
    ' * required; this line is the credit the kit asks for in spirit.',
    ' *',
    ' * Generated by scripts/bake-kenney-vehicle.mjs. Do not hand-edit: re-run the',
    ' * script against the kit instead. The mesh is ONE unit long along y, its nose',
    ' * at -y, its wheels at z = 0, and its palette is per-vertex colour — a',
    ' * saturated face became white so the PLAYER\'s paint tints it, while glass,',
    ' * tyres and chrome kept their own shade.',
    ' *',
    ` * ${positions.length / 3} vertices, ${indices.length / 3} triangles,`,
    ` * ${(payload.length / 1024).toFixed(1)} KB of payload.`,
    ' */',
    '',
    'export interface BakedVehicleMesh {',
    '  positions: Float32Array;',
    '  normals: Float32Array;',
    '  colours: Float32Array;',
    '  indices: Uint16Array;',
    '}',
    '',
    `const VERTEX_COUNT = ${positions.length / 3};`,
    `const INDEX_COUNT = ${indices.length};`,
    `const PAYLOAD = '${payload.toString('base64')}';`,
    '',
    '/**',
    ' * The mesh, decoded once per page.',
    ' *',
    ' * The payload is four arrays back to back, in the order the type documents:',
    ' * positions, normals, colours, then the index buffer. Decoding is a few',
    ' * `subarray` calls, so it costs one allocation and no parsing.',
    ' */',
    'export function kenneySedan(): BakedVehicleMesh {',
    '  const binary = Uint8Array.from(atob(PAYLOAD), (char) => char.charCodeAt(0));',
    '  const floats = (offset: number, count: number): Float32Array =>',
    '    new Float32Array(binary.buffer.slice(offset, offset + count * 4));',
    '  const positionsBytes = VERTEX_COUNT * 3 * 4;',
    '  const normalsBytes = VERTEX_COUNT * 3 * 4;',
    '  const coloursBytes = VERTEX_COUNT * 3 * 4;',
    '  const indicesBytes = INDEX_COUNT * 2;',
    '  return {',
    '    positions: floats(binary.byteOffset, VERTEX_COUNT * 3),',
    '    normals: floats(binary.byteOffset + positionsBytes, VERTEX_COUNT * 3),',
    '    colours: floats(',
    '      binary.byteOffset + positionsBytes + normalsBytes,',
    '      VERTEX_COUNT * 3,',
    '    ),',
    '    indices: new Uint16Array(',
    '      binary.buffer.slice(',
    '        binary.byteOffset + positionsBytes + normalsBytes + coloursBytes,',
    '        binary.byteOffset + positionsBytes + normalsBytes + coloursBytes + indicesBytes,',
    '      ),',
    '    ),',
    '  };',
    '}',
    '',
  ];
  writeFileSync(outPath, lines.join('\n'));
  console.log(
    `baked ${positions.length / 3} vertices / ${indices.length / 3} triangles ` +
      `(${(payload.length / 1024).toFixed(1)} KB) from ${glbPath}`,
  );
  console.log(
    `facing: roof centroid y=${roofY.toFixed(3)} -> ${flip ? 'flipped 180°' : 'already faces -y'}; ` +
      `height ${((maxZ - minZ) / length).toFixed(3)} of a car length`,
  );
}

/**
 * Kenney's palette is one texture for the whole car: paint, glass, tyres and
 * lights. The page has one colour per draw (the player's paint) plus per-vertex
 * colour, so a SATURATED face is the paint and becomes white — the player's
 * colour then arrives through the uniform — while an unsaturated one (glass,
 * rubber, chrome) keeps its own shade and tints darker under that same colour.
 */
function paintChannel(rgb) {
  const [r, g, b] = rgb.map((channel) => channel / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const saturation = max > 0 ? (max - min) / max : 0;
  if (saturation > 0.32 && max > 0.15) {
    return [1, 1, 1];
  }
  return [round(r), round(g), round(b)];
}

const round = (value) => Math.round(value * 1000) / 1000;

main();
