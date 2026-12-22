import { describe, expect, it } from 'vitest';
import { DriveMeshOptimizer } from './drive-meshopt';
import { vehicleMesh, monsterTruckMesh, type VehicleMesh } from './vehicle-model';

// Compare oriented triangles after expanding their vertex references.
function triangles(mesh: VehicleMesh) {
  const vertex = (i: number) => [
    ...mesh.positions.subarray(i*3,i*3+3), ...mesh.normals.subarray(i*3,i*3+3),
    ...mesh.colours.subarray(i*3,i*3+3), mesh.shade?.[i],
  ].join(',');
  const result: string[] = [];
  for (let i=0; i<mesh.indices.length; i+=3) {
    result.push(Array.from(mesh.indices.subarray(i,i+3), vertex).join('|'));
  }
  return result.sort();
}

describe('drive meshoptimizer', () => {
  it('preserves triangle winding, normals, paint and baked lighting', async () => {
    const optimizer = new DriveMeshOptimizer();
    expect(await optimizer.ready).toBe(true);
    for (const mesh of [vehicleMesh(), monsterTruckMesh()]) {
      const original = triangles(mesh);
      const result = optimizer.vehicle(mesh);
      expect(result.indices).not.toBe(mesh.indices);
      expect(triangles(result)).toEqual(original);
      expect(triangles(mesh)).toEqual(original);
    }
  });

  it('keeps building references segment-local and skips duplicate tile events', async () => {
    const optimizer = new DriveMeshOptimizer();
    await optimizer.ready;
    const indices = [9,8,7];
    for (let i=0; i<64; i++) {
      const v = (i*17)%64;
      indices.push(v,v+1,v+2);
    }
    const uint16 = Uint16Array.from(indices);
    const bucket = {layers:[{type:'fill-extrusion'}],indexArray:{uint16,length:65},
      segments:{get:()=>[{primitiveOffset:1,primitiveLength:64,vertexLength:66}]}};
    const tile = {buckets:{a:bucket,b:bucket}};
    optimizer.buildings(tile);
    optimizer.buildings(tile);
    expect(optimizer.stats.buildingSegments).toBe(1);
    expect([...uint16.slice(0,3)]).toEqual([9,8,7]);
    const faces = (values: number[]) => Array.from({length:64},(_,i)=>
      values.slice(i*3+3,i*3+6).join(',')).sort();
    expect(faces([...uint16])).toEqual(faces(indices));
    expect([...uint16]).not.toEqual(indices);
  });
});
