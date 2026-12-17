#!/usr/bin/env node
/**
 * Build a tiny PMTiles file of extruded buildings around one point.
 *
 * WHY THIS EXISTS
 * ---------------
 * The /drive page can draw its city from a PMTiles extract instead of the
 * basemap's footprints, and nothing else on a bench box can produce one:
 * Overture publishes Parquet only (reading it needs duckdb + spatial), and
 * tippecanoe / ogr2ogr / pmtiles-cli are not installed anywhere in this repo's
 * toolchain. So this writes the container BY HAND — one `building` layer of MVT
 * polygons with a `height` attribute, in the exact shape the page reads — over
 * a small synthetic street grid.
 *
 * It is a FIXTURE, not Overture data: the point is to prove the renderer path
 * (pmtiles protocol -> vector source -> extrusion + roof cap) end to end, on a
 * box that cannot build the real thing. For real footprints, use Overture's
 * release with duckdb + tippecanoe (see docs/WORLD-VIEW.md).
 *
 * PMTiles v3, no internal compression, no tile compression, tile type 1 (MVT),
 * one root directory and no leaf directories, tiles 13..18 in a single
 * pyramid chain. Everything little-endian, as the spec requires.
 *
 *   node scripts/make-pmtiles-fixture.mjs --out /tmp/city.pmtiles \
 *        --lat 33.4484 --lon -112.0740
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, statSync } from 'node:fs';

const requireFromFrontend = createRequire(new URL('../frontend/package.json', import.meta.url));
// pbf 4 exports a writer class rather than the older default constructor.
const { PbfWriter } = requireFromFrontend('pbf');
const { zxyToTileId, PMTiles, FileSource } = requireFromFrontend('pmtiles');

const EXTENT = 4096;
const LAYER = 'building';
/** A storey, in metres — the same fallback the page's own expressions use. */
const STOREY_M = 3.2;

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const out = arg('out', '/tmp/drive-city-fixture.pmtiles');
const lat = Number(arg('lat', '33.4484'));
const lon = Number(arg('lon', '-112.0740'));
const minZoom = Number(arg('minzoom', '13'));
const maxZoom = Number(arg('maxzoom', '18'));

if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
  console.error('give --lat and --lon');
  process.exit(2);
}

// --- the street: a grid of blocks, so a drive has buildings either side ------

const METRES_PER_DEG_LAT = 111_320;
const metresPerDegLon = METRES_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);

/** Deterministic heights: the fixture is the same file every run. */
function heightFor(ix, iy) {
  const seed = (ix * 73856093) ^ (iy * 19349663);
  const n = Math.abs(seed) % 100;
  // A few towers, mostly three-to-six storey blocks.
  if (n > 94) return 48 + (n % 5) * 6;
  return (3 + (n % 5)) * STOREY_M;
}

const footprints = [];
const BLOCK_M = 84; // block + street
const BUILDING_M = 26;
for (let ix = -4; ix <= 4; ix += 1) {
  for (let iy = -4; iy <= 4; iy += 1) {
    const cx = ix * BLOCK_M;
    const cy = iy * BLOCK_M;
    const half = BUILDING_M / 2;
    footprints.push({
      // [east, north] in metres from the point.
      ring: [
        [cx - half, cy - half],
        [cx + half, cy - half],
        [cx + half, cy + half],
        [cx - half, cy + half],
      ],
      height: heightFor(ix, iy),
    });
  }
}

/** metres -> [lng, lat] */
function toLngLat(east, north) {
  return [lon + east / metresPerDegLon, lat + north / METRES_PER_DEG_LAT];
}

/** lng/lat -> tile-local integer coordinates in [0, extent] */
function project(lng, pointLat, z, x, y) {
  const n = 2 ** z;
  const fx = ((lng + 180) / 360) * n;
  const rad = (pointLat * Math.PI) / 180;
  const fy =
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return [
    Math.round((fx - x) * EXTENT),
    Math.round((fy - y) * EXTENT),
  ];
}

// --- MVT ---------------------------------------------------------------------

// `writeMessage(tag, fn, value)` calls `fn(value, writer)`, so every message
// writer takes the object first and the writer second.
function writeValue(value, pbf) {
  // Value.double_value = 3
  pbf.writeDoubleField(3, value);
}

function writeFeature(feature, pbf) {
  pbf.writeVarintField(1, feature.id);
  pbf.writePackedVarint(2, feature.tags);
  pbf.writeVarintField(3, 3); // GeomType POLYGON
  pbf.writePackedVarint(4, feature.geometry);
}

function writeLayer(layer, pbf) {
  pbf.writeStringField(1, LAYER);
  for (const feature of layer.features) pbf.writeMessage(2, writeFeature, feature);
  pbf.writeStringField(3, 'height');
  for (const value of layer.values) pbf.writeMessage(4, writeValue, value);
  pbf.writeVarintField(5, EXTENT);
  pbf.writeVarintField(15, 2); // version
}

/** One ring, as MoveTo / LineTo / ClosePath in tile coordinates. */
function ringGeometry(points) {
  const geometry = [];
  const command = (id, count) => (id & 0x7) | (count << 3);
  const zig = (n) => (n << 1) ^ (n >> 31);
  geometry.push(command(1, 1), zig(points[0][0]), zig(points[0][1]));
  geometry.push(command(2, points.length - 1));
  let px = points[0][0];
  let py = points[0][1];
  for (let i = 1; i < points.length; i += 1) {
    geometry.push(zig(points[i][0] - px), zig(points[i][1] - py));
    px = points[i][0];
    py = points[i][1];
  }
  geometry.push(command(7, 1));
  return geometry;
}

/**
 * One tile's worth of the grid, clipped to the tile.
 *
 * A footprint belongs in the tiles it OVERLAPS, and only those: putting all of
 * them in every tile is what made the first version of this fixture invisible —
 * the geometry around the centre landed at negative tile coordinates, i.e.
 * outside the tile it was filed under, so MapLibre drew nothing. A footprint
 * that straddles an edge is emitted as its clipped rectangle in both tiles, or
 * the street would have a seam at every tile boundary.
 *
 * Every ring here is an axis-aligned box, so clipping is four comparisons.
 */
function buildTile(z, x, y) {
  const heights = [];
  const features = [];
  footprints.forEach((footprint, index) => {
    const projected = footprint.ring.map(([east, north]) => {
      const [lng, pointLat] = toLngLat(east, north);
      return project(lng, pointLat, z, x, y);
    });
    const xs = projected.map((point) => point[0]);
    const ys = projected.map((point) => point[1]);
    const x0 = Math.max(0, Math.min(...xs));
    const x1 = Math.min(EXTENT, Math.max(...xs));
    const y0 = Math.max(0, Math.min(...ys));
    const y1 = Math.min(EXTENT, Math.max(...ys));
    // Under a few units is a sliver of a neighbour, not a building here.
    if (x1 - x0 < 3 || y1 - y0 < 3) {
      return;
    }
    let valueIndex = heights.indexOf(footprint.height);
    if (valueIndex === -1) {
      heights.push(footprint.height);
      valueIndex = heights.length - 1;
    }
    features.push({
      id: index + 1,
      tags: [0, valueIndex],
      geometry: ringGeometry([
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ]),
    });
  });
  if (!features.length) {
    return null;
  }
  const pbf = new PbfWriter();
  pbf.writeMessage(3, writeLayer, { features, values: heights });
  return Buffer.from(pbf.finish());
}

// --- PMTiles -----------------------------------------------------------------

/**
 * A directory with no internal compression: count, then per entry the id DELTA,
 * the run length, the tile length and its offset into the tile-data section.
 */
function directory(entries) {
  const pbf = new PbfWriter();
  pbf.writeVarint(entries.length);
  // The entries are a COLUMNAR layout, not one record after another: every id
  // delta, then every run length, then every length, then every offset.
  let previous = 0;
  for (const entry of entries) {
    pbf.writeVarint(entry.id - previous);
    previous = entry.id;
  }
  for (const entry of entries) pbf.writeVarint(1); // run lengths
  for (const entry of entries) pbf.writeVarint(entry.length);
  // An offset is stored as offset + 1, because 0 means "continues the previous
  // tile" to every reader of this format.
  for (const entry of entries) pbf.writeVarint(entry.offset + 1);
  return Buffer.from(pbf.finish());
}

function header({ rootOffset, rootLength, metaOffset, metaLength, dataOffset, dataLength }) {
  const buffer = Buffer.alloc(127);
  buffer.write('PMTiles', 0, 'ascii');
  buffer.writeUInt8(3, 7);
  let at = 8;
  const u64 = (value) => {
    buffer.writeBigUInt64LE(BigInt(value), at);
    at += 8;
  };
  u64(rootOffset);
  u64(rootLength);
  u64(metaOffset);
  u64(metaLength);
  u64(0); // leaf directories offset
  u64(0); // leaf directories length
  u64(dataOffset);
  u64(dataLength);
  u64(tiles.length); // addressed tiles
  u64(tiles.length); // tile entries
  u64(tiles.length); // tile contents
  buffer.writeUInt8(1, at); // clustered
  buffer.writeUInt8(0, at + 1); // internal compression: none
  buffer.writeUInt8(0, at + 2); // tile compression: none
  buffer.writeUInt8(1, at + 3); // tile type: mvt
  buffer.writeUInt8(minZoom, at + 4);
  buffer.writeUInt8(maxZoom, at + 5);
  at += 6;
  const e7 = (value) => Math.round(value * 1e7);
  buffer.writeInt32LE(e7(west), at);
  buffer.writeInt32LE(e7(south), at + 4);
  buffer.writeInt32LE(e7(east), at + 8);
  buffer.writeInt32LE(e7(north), at + 12);
  at += 16;
  buffer.writeUInt8(minZoom, at); // center zoom
  buffer.writeInt32LE(e7(lon), at + 1);
  buffer.writeInt32LE(e7(lat), at + 5);
  return buffer;
}

// EVERY tile the grid touches, at every zoom: a vector source is requested at
// the zoom being drawn, so a file holding only the centre tile of each zoom
// draws a mostly empty street one zoom in from where it was built.
const corners = footprints.flatMap((footprint) =>
  footprint.ring.map(([east, north]) => toLngLat(east, north)),
);
const west = Math.min(...corners.map((point) => point[0]));
const east = Math.max(...corners.map((point) => point[0]));
const south = Math.min(...corners.map((point) => point[1]));
const north = Math.max(...corners.map((point) => point[1]));

/** Fractional tile coordinates of a point, which is what a tile RANGE needs. */
function fractional(lng, pointLat, z) {
  const n = 2 ** z;
  const rad = (pointLat * Math.PI) / 180;
  return [
    ((lng + 180) / 360) * n,
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n,
  ];
}

const tiles = [];
for (let z = minZoom; z <= maxZoom; z += 1) {
  const [fx0, fy0] = fractional(west, north, z);
  const [fx1, fy1] = fractional(east, south, z);
  for (let x = Math.floor(fx0); x <= Math.floor(fx1); x += 1) {
    for (let y = Math.floor(fy0); y <= Math.floor(fy1); y += 1) {
      const data = buildTile(z, x, y);
      if (data) {
        tiles.push({ z, x, y, id: zxyToTileId(z, x, y), data });
      }
    }
  }
}
tiles.sort((a, b) => a.id - b.id);

let offset = 0;
const entries = tiles.map((tile) => {
  const entry = { id: tile.id, length: tile.data.length, offset };
  offset += tile.data.length;
  return entry;
});
const tileData = Buffer.concat(tiles.map((tile) => tile.data));
const root = directory(entries);
const metadata = Buffer.from(JSON.stringify({ name: 'drive city fixture' }), 'utf8');

const rootOffset = 127;
const metaOffset = rootOffset + root.length;
const dataOffset = metaOffset + metadata.length;
const file = Buffer.concat([
  header({
    rootOffset,
    rootLength: root.length,
    metaOffset,
    metaLength: metadata.length,
    dataOffset,
    dataLength: tileData.length,
  }),
  root,
  metadata,
  tileData,
]);
writeFileSync(out, file);

// --- prove the same library the page uses can read it ------------------------

// `FileSource` slices a Blob, so the file is handed over as one rather than as
// a path — that is the shape the browser gives this same reader.
const reader = new PMTiles(new FileSource(new File([readFileSync(out)], 'fixture.pmtiles')));
const read = await reader.getHeader();
const sample = tiles[0];
let tileBytes = 0;
try {
  const answered = await reader.getZxy(sample.z, sample.x, sample.y);
  tileBytes = answered?.data?.byteLength ?? 0;
} catch (error) {
  console.error(`the fixture was written but could not be read back: ${error.message}`);
  process.exit(1);
}
console.log(
  `wrote ${out} (${statSync(out).size} B, ${tiles.length} tiles z${read.minZoom}-${read.maxZoom}, ` +
    `${footprints.length} footprints) — first tile ${sample.z}/${sample.x}/${sample.y} reads ` +
    `${tileBytes} B`,
);
