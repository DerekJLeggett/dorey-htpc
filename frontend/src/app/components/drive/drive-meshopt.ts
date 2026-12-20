import { MeshoptEncoder } from 'meshoptimizer/encoder';

interface Mesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
  colours?: Uint8Array;
  shade?: Float32Array;
}

interface Segment {
  primitiveOffset: number;
  primitiveLength: number;
  vertexLength: number;
}

// MapLibre 6 exposes tile buckets on sourcedata before the first GPU upload.
// Only use the packed triangle view when the segment layout matches.
interface Extrusion {
  uploaded?: boolean;
  layers?: {type: string}[];
  segments?: {get?: () => Segment[]};
  indexArray?: {uint16?: Uint16Array; length: number};
}

export class DriveMeshOptimizer {
  private readonly visited = new WeakSet<Extrusion>();
  private enabled = false;
  readonly stats = {vehicleMeshes: 0, vehicleTriangles: 0, buildingSegments: 0, buildingTriangles: 0,
    maxTileMs: 0, totalTileMs: 0};
  readonly ready = MeshoptEncoder.supported
    ? MeshoptEncoder.ready.then(() => this.enabled = true, () => false)
    : Promise.resolve(false);

  /** Reorder both indices and attributes, preserving seams and baked lighting. */
  vehicle<T extends Mesh>(mesh: T): T {
    if (!this.enabled || !mesh.indices.length) return mesh;
    const indices = Uint32Array.from(mesh.indices);
    const [remap, count] = MeshoptEncoder.reorderMesh(indices, true, false);
    const move = <A extends Float32Array | Uint8Array>(src: A, width: number): A => {
      const dst = src.slice(0, count * width) as A;
      for (let i = 0; i < remap.length; i++) {
        const next = remap[i];
        if (next >= count) continue;
        for (let c = 0; c < width; c++) dst[next * width + c] = src[i * width + c];
      }
      return dst;
    };
    this.stats.vehicleMeshes++;
    this.stats.vehicleTriangles += indices.length / 3;
    return {
      ...mesh, indices: Uint16Array.from(indices),
      positions: move(mesh.positions, 3), normals: move(mesh.normals, 3),
      colours: mesh.colours && move(mesh.colours, 3), shade: mesh.shade && move(mesh.shade, 1),
    };
  }

  buildings(tile: unknown): void {
    if (!this.enabled) return;
    const buckets = (tile as {buckets?: Record<string, Extrusion>} | undefined)?.buckets;
    if (!buckets) return;
    const startTime = performance.now();
    for (const bucket of Object.values(buckets)) {
      if (!bucket || bucket.uploaded || this.visited.has(bucket) ||
          bucket.layers?.[0]?.type !== 'fill-extrusion') continue;
      const array = bucket.indexArray;
      const segments = bucket.segments?.get?.();
      if (!(array?.uint16 instanceof Uint16Array) || !segments) continue;
      this.visited.add(bucket);
      for (const {primitiveOffset, primitiveLength, vertexLength} of segments) {
        // Do not let dense overview tiles or repeated uploads monopolize a frame.
        if (primitiveLength < 32 || primitiveLength > 4096 || performance.now() - startTime > .75 ||
            primitiveOffset < 0 ||
            primitiveOffset + primitiveLength > array.length) continue;
        const start = primitiveOffset * 3;
        const view = array.uint16.subarray(start, start + primitiveLength * 3);
        if (view.length !== primitiveLength * 3) continue;
        const indices = Uint32Array.from(view);
        const [remap, count] = MeshoptEncoder.reorderMesh(indices, true, false);
        if (remap.length > vertexLength) continue;
        // Undo the vertex renumbering only. Paint, centroid and position
        // buffers stay aligned with MapLibre's feature-state offsets.
        const original = new Uint16Array(count);
        for (let i = 0; i < remap.length; i++) {
          if (remap[i] < count) original[remap[i]] = i;
        }
        for (let i = 0; i < indices.length; i++) view[i] = original[indices[i]];
        this.stats.buildingSegments++;
        this.stats.buildingTriangles += primitiveLength;
      }
    }
    const elapsed = performance.now() - startTime;
    this.stats.maxTileMs = Math.max(this.stats.maxTileMs, elapsed);
    this.stats.totalTileMs += elapsed;
  }
}
