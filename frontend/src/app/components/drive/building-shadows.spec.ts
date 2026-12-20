import { describe, expect, it } from 'vitest';
import { buildingLighting, shadowBuilder } from './building-shadows';

const block = [[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]];

describe('building shadows', () => {
  it('merges fully shaded strips without losing roof area', () => {
    const tower = {ring: block.map(([x,y]) => [x, 2*y-.0005]), height: 95, holes: []};
    const roof = {ring: block.map(([x,y]) => [x+.0012,y]), height: 12, holes: []};
    const {data} = buildingLighting([tower, roof], .001, .0005, 'dusk');
    const shade = data.features.filter(f => f.properties?.['rooftop']);
    // Four projected corners partition this rectangle into three spans.
    expect(shade).toHaveLength(3);
    let area = 0;
    for (const feature of shade) {
      const ring = feature.geometry.coordinates[0];
      for (let i=1; i<ring.length; i++) {
        const [x,y] = ring[i-1], [u,v] = ring[i];
        area += (x*v-y*u)/2;
      }
    }
    expect(Math.abs(area)).toBeCloseTo(.001*.001, 11);
  });

  it('shades vehicles and lower roofs beyond 140 m without shading airborne cars', () => {
    const tower = {ring: block, height: 85, holes: []};
    const ring = block.map(([x,y]) => [x+.001+210/111320,y]);
    const {data,vehicleShade} = buildingLighting([tower,{ring,height: 28,holes: []}], .001,.0005,'dusk');
    const roof = data.features.filter(f => f.properties?.['rooftop']);
    expect(roof.length).toBeGreaterThan(0);
    expect(roof.every(f => f.properties?.['base'] > 28 && f.properties?.['top'] < 29)).toBe(true);
    const car = (gap:number, height = 0) => vehicleShade(.0005, .001+gap/111320, 90, 4.6, height);
    expect(car(200)).toEqual([1,1,1,1]);
    expect(car(200,55)).toEqual([0,0,0,0]);
    // The lower building casts a second shadow at 370 m. Isolate the tower
    // when checking the range limit.
    expect(car(370)).toEqual([1,1,1,1]);
    const isolated = buildingLighting([tower], .001, .0005, 'dusk');
    expect(isolated.vehicleShade(.0005,.001+370/111320,90,4.6,0)).toEqual([0,0,0,0]);
    const edge = vehicleShade(.0005,.001,90,4.6,0);
    expect(edge).toEqual([1,1,0,0]);
  });

  it('projects across a street onto the facing wall and loses height with distance', () => {
    const tower = { ring: block, height: 31, holes: [] };
    const shade = (gap: number) => {
      const ring = block.map(([x,y]) => [x + .001 + gap/111320, y]);
      const {data} = buildingLighting([tower, {ring, height: 40, holes: []}], .001, .0005, 'dusk');
      return data.features.filter(f => f.properties?.['shade']).map(f => f.properties?.['top']);
    };
    expect(shade(20)).toContain(26.5);
    expect(shade(60)).toContain(18);
    expect(shade(160)).toEqual([]);
  });

  it('places equipment above the cap and leaves courtyards clear', () => {
    const roof = { ring: block, height: 50, holes: [] };
    const {data} = buildingLighting([roof], 0, 0, 'day');
    expect(data.features.length).toBeGreaterThan(5);
    expect(data.features.every(f => f.properties?.['base'] >= 50.45)).toBe(true);
    const courtyard = buildingLighting([{...roof, holes: [block]}], 0, 0, 'day').data;
    expect(courtyard.features).toHaveLength(4);
    expect(courtyard.features.every(f => f.properties?.['top'] < 51.2)).toBe(true);
  });
  it('projects only the north and east walls at midday regardless of winding', () => {
    for (const ring of [block, [...block].reverse()]) {
      const shadows = shadowBuilder(0, 'day');
      shadows.add({ type: 'Polygon', coordinates: [ring] }, { render_height: 30 });
      expect(shadows.quads).toHaveLength(2);
      for (const [a, b, c] of shadows.quads) {
        expect(a[0] === 0.001 && b[0] === 0.001 || a[1] === 0.001 && b[1] === 0.001).toBe(true);
        expect(c[0]).toBeGreaterThan(b[0]);
        expect(c[1]).toBeGreaterThan(b[1]);
        expect(Math.hypot(c[0]-b[0], c[1]-b[1]) * 111320).toBeCloseTo(30 / Math.sqrt(3));
      }
    }
  });

  it('lengthens at dusk and counts a duplicated tile only once', () => {
    const shadows = shadowBuilder(0, 'dusk');
    shadows.add({ type: 'MultiPolygon', coordinates: [[block], [block]] }, { 'building:levels': 3 });
    expect(shadows.quads).toHaveLength(2);
    const [, b, c] = shadows.quads[0];
    expect((c[0]-b[0]) * 111320).toBeGreaterThan(45);
  });
});
