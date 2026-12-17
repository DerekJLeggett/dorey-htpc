import { describe, expect, it } from 'vitest';

import type { StreetFurniture } from '../../services/city-drive.util';
import { mercatorUnitsPerMetre, mercatorX, mercatorY } from '../world-view/aircraft-model';
import {
  HYDRANT_HEIGHT_M,
  hydrantColor,
  hydrantHeading,
  hydrantMesh,
  hydrantModelMatrix,
  hydrantsFor,
} from './scenery-model';

function prop(
  id: string,
  kind: StreetFurniture['kind'],
  lat = 33.4484,
  lon = -112.074,
): StreetFurniture {
  return { id, lat, lon, kind };
}

describe('street scenery', () => {
  it('is a cast hydrant, one unit tall and standing on the pavement', () => {
    const mesh = hydrantMesh();
    // A lofted casting, not five boxes: a flared foot, a barrel that swells
    // into its collar, a domed bonnet and three nozzles (see HYDRANT_PARTS).
    expect(mesh.indices.length).toBeGreaterThan(5 * 36 * 2);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.indices.length % 3).toBe(0);
    // And a palette: a red body, a silver bonnet, a brass nut, a dark foot.
    expect(mesh.colours?.length).toBe(mesh.positions.length);
    const palette = new Set<string>();
    for (let index = 0; index < (mesh.colours?.length ?? 0); index += 3) {
      palette.add(`${mesh.colours?.[index]},${mesh.colours?.[index + 1]},${mesh.colours?.[index + 2]}`);
    }
    expect(palette.size).toBeGreaterThanOrEqual(4);
    let top = Number.NEGATIVE_INFINITY;
    let bottom = Number.POSITIVE_INFINITY;
    for (let index = 2; index < mesh.positions.length; index += 3) {
      top = Math.max(top, mesh.positions[index]);
      bottom = Math.min(bottom, mesh.positions[index]);
    }
    // The cap tops out at nine tenths of the mesh's own unit, and nothing sits
    // under z = 0: `HYDRANT_HEIGHT_M` is the whole of "make it 0.9 m tall", so a
    // part that poked below the pavement would sink the hydrant into the street.
    expect(top).toBeCloseTo(0.9, 5);
    expect(bottom).toBeCloseTo(0, 5);
  });

  it('scales a hydrant by its own height, not by a car length', () => {
    const matrix = hydrantModelMatrix({ lat: 47.3, lon: -107.3, headingDeg: 0 });
    const units = mercatorUnitsPerMetre(47.3);
    expect(matrix[12]).toBeCloseTo(mercatorX(-107.3));
    expect(matrix[13]).toBeCloseTo(mercatorY(47.3));
    // A hydrant beside a kerb is at street level; the CALLER adds the ground.
    expect(matrix[14]).toBe(0);
    expect(matrix[0]).toBeCloseTo(units * HYDRANT_HEIGHT_M);
    // It is a quarter of a car, which is what makes it read as street furniture
    // rather than as a bollard the size of a bonnet.
    expect(HYDRANT_HEIGHT_M).toBeLessThan(1.2);
    // Given an altitude it rides the ground it was handed, the same way a car
    // does — a custom layer's z = 0 is sea level, not the terrain surface.
    const lifted = hydrantModelMatrix({
      lat: 47.3,
      lon: -107.3,
      headingDeg: 0,
      altitudeMetres: 397,
    });
    expect(lifted[14]).toBeCloseTo(units * 397);
  });

  it('turns each hydrant its own way, and always the same way', () => {
    const first = hydrantHeading('node/1');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(360);
    // The id is the OSM node, so re-reading the road must not spin a hydrant.
    expect(hydrantHeading('node/1')).toBe(first);
    // A row of them all turned the same way reads as a fence.
    expect(hydrantHeading('node/2')).not.toBe(first);
  });

  it('paints a hydrant the red a hydrant is', () => {
    const [red, green, blue] = hydrantColor();
    expect(red).toBeGreaterThan(0.7);
    expect(green).toBeLessThan(0.2);
    expect(blue).toBeLessThan(0.3);
  });

  it('draws the hydrants still standing and leaves the knocked ones to the sprite', () => {
    const furniture = [
      prop('way/1', 'fire_hydrant'),
      prop('way/2', 'fire_hydrant'),
      prop('way/3', 'street_lamp'),
      prop('way/4', 'fire_hydrant', 33.45, -112.075),
    ];
    expect(hydrantsFor(furniture, new Set(['way/2'])).map((item) => item.id)).toEqual([
      'way/1',
      'way/4',
    ]);
    // Nothing knocked: all of them, and never a lamp.
    expect(hydrantsFor(furniture, new Set()).map((item) => item.id)).toEqual([
      'way/1',
      'way/2',
      'way/4',
    ]);
    expect(hydrantsFor([], new Set())).toEqual([]);
  });
});
