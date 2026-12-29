import { describe, expect, it } from 'vitest';

import { ussArizonaMesh } from './battleship-model';

describe('USS Arizona model', () => {
  it('builds one detailed mesh inside the 16-bit vertex limit', () => {
    const mesh = ussArizonaMesh();
    const vertices = mesh.positions.length / 3;
    // The renderer uploads UNSIGNED_SHORT indices, so a mesh over 65,535
    // vertices would wrap and draw the wrong triangles.
    expect(vertices).toBeGreaterThan(2_000);
    expect(vertices).toBeLessThan(65_536);
    expect(mesh.indices.length).toBe(vertices);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.shade?.length).toBe(vertices);
    expect(mesh.colours?.length).toBe(mesh.positions.length);
    const palette = new Set<string>();
    for (let index = 0; index < (mesh.colours?.length ?? 0); index += 3) {
      palette.add(`${mesh.colours![index]},${mesh.colours![index + 1]},${mesh.colours![index + 2]}`);
    }
    // Hull, deck, tower, turret, funnel, cap, boats, mast, hull number, iron,
    // boot-topping and steel: her detail is carried by a real palette.
    expect(palette.size).toBeGreaterThanOrEqual(8);
  });

  it('stays inside her own length and beam, with masts above the deck', () => {
    const mesh = ussArizonaMesh();
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let index = 0; index < mesh.positions.length; index += 3) {
      minX = Math.min(minX, mesh.positions[index]);
      maxX = Math.max(maxX, mesh.positions[index]);
      minY = Math.min(minY, mesh.positions[index + 1]);
      maxY = Math.max(maxY, mesh.positions[index + 1]);
      minZ = Math.min(minZ, mesh.positions[index + 2]);
      maxZ = Math.max(maxZ, mesh.positions[index + 2]);
    }
    // Casemate guns protrude to ±0.083; nothing reaches further abeam.
    expect(minX).toBeGreaterThan(-0.084);
    expect(maxX).toBeLessThan(0.084);
    expect(minY).toBeGreaterThanOrEqual(-0.501);
    expect(maxY).toBeLessThanOrEqual(0.501);
    // Keel below the waterline and topmast well above the deck.
    expect(minZ).toBeCloseTo(-0.044, 3);
    expect(maxZ).toBeGreaterThan(0.27);
  });
});
