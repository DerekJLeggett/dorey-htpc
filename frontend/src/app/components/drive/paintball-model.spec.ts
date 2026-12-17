import { describe, expect, it } from 'vitest';

import {
  PAINT_SPLAT_PIXELS,
  PAINTBALL_HALO,
  PAINTBALL_PIXELS,
  paintGlow,
  SPLAT_HEIGHT_RATIO,
  paintColorFor,
  paintRgb,
  paintballMatrix,
  paintballMesh,
  paintballSizeMetres,
  paintballTurretMesh,
  sizedBallMetres,
  sizedSplatMetres,
  splatSizeMetres,
} from './paintball-model';
import { mercatorUnitsPerMetre, mercatorX, mercatorY } from '../world-view/aircraft-model';

describe('paintball model', () => {
  it('is one sphere for a ball and a lofted barrel for the roof marker', () => {
    // An icosahedron subdivided twice: 320 triangles, unwelded, so 960 vertices.
    // It used to be a single cube (24/36), and at the size a ball is drawn now
    // a shaded cube tumbling through its own lob reads as a bright block. The
    // second subdivision is what gives the shell enough rings to carry its
    // baked shading (a mould seam and one glint) rather than two broad faces.
    expect(paintballMesh().indices.length).toBe(960);
    expect(paintballMesh().positions.length).toBe(960 * 3);
    // The marker is a tube on a domed mount rather than two boxes: a player
    // looks at it every time they fire, so its muzzle is a mouth and its mount
    // curves over the roof (see `TURRET_PARTS`).
    const turret = paintballTurretMesh();
    expect(turret.indices.length).toBeGreaterThan(72);
    expect(turret.normals.length).toBe(turret.positions.length);
    expect(turret.shade?.length).toBe(turret.positions.length / 3);
  });

  it('is a ball of one unit across, and every normal points off its middle', () => {
    const mesh = paintballMesh();
    let farthest = 0;
    for (let index = 0; index < mesh.positions.length; index += 3) {
      const x = mesh.positions[index];
      const y = mesh.positions[index + 1];
      const z = mesh.positions[index + 2];
      farthest = Math.max(farthest, Math.hypot(x, y, z));
      // A sphere's normal IS its direction from the centre: a normal that
      // disagreed would shade one facet of the ball as if it faced elsewhere.
      expect(Math.hypot(mesh.normals[index], mesh.normals[index + 1], mesh.normals[index + 2])).toBeCloseTo(1, 5);
    }
    // Radius 0.5, because `paintballMatrix`'s size is the ball's own WIDTH —
    // the cube it replaces was one unit across in the same units.
    expect(farthest).toBeCloseTo(0.5, 5);
  });

  it('draws a ball a few pixels wide, bounded in metres', () => {
    const metresPerPixel = 156543.03392 / 2 ** 16;
    expect(paintballSizeMetres(16)).toBeCloseTo(PAINTBALL_PIXELS * metresPerPixel);
    // Zoomed out a ball is not a district, and zoomed in it is not a pinprick.
    expect(paintballSizeMetres(2)).toBeGreaterThan(0.4);
    expect(paintballSizeMetres(20)).toBeGreaterThan(0.4);
    expect(paintballSizeMetres(5)).toBeLessThanOrEqual(40);
    expect(paintballSizeMetres(Number.NaN)).toBeCloseTo(paintballSizeMetres(16));
    // Twelve pixels is the size the shell is drawn at. MEASURED, when the ball
    // was a flat colour: at seven pixels a shot at a target 21 m away was over
    // in 0.36 s and no frame of the flight held one visible pixel of it. Eight
    // was tried with the shell's baked shading (see `shellTone`) and a still of
    // a real flight could not resolve the ball, so the measured floor stands.
    expect(PAINTBALL_PIXELS).toBe(12);
  });

  it('puts a ball where the room says it is, altitude included', () => {
    const matrix = paintballMatrix({
      lat: 47.3,
      lon: -107.3,
      altitudeMetres: 1.15,
      sizeMetres: 2,
    });
    // The aircraft matrix's own convention: x east, y south, z up in mercator.
    expect(matrix[12]).toBeCloseTo(mercatorX(-107.3));
    expect(matrix[13]).toBeCloseTo(mercatorY(47.3));
    expect(matrix[14]).toBeCloseTo(mercatorUnitsPerMetre(47.3) * 1.15);
    // And the size is the model's own scale, not a second translation.
    expect(matrix[0]).toBeCloseTo(mercatorUnitsPerMetre(47.3) * 2);
  });

  it('never draws a ball under the street', () => {
    const below = paintballMatrix({ lat: 0, lon: 0, altitudeMetres: -3, sizeMetres: 1 });
    expect(below[14]).toBe(0);
  });

  it('sizes a splat from the car it is on, and never below a dozen pixels', () => {
    // The rule that was WRONG: a third of a 4.6 m car at this page's chase zoom
    // is 0.75 of a pixel, so a paid hit painted nothing at all (bench
    // 2026-12-04). The patch now has a floor in screen space.
    const metresPerPixel = 156543.03392 / 2 ** 16.2;
    expect(splatSizeMetres(4.6, 16.2)).toBeCloseTo(PAINT_SPLAT_PIXELS * metresPerPixel);
    // Up close the car decides, and a splat spills past its own length.
    expect(splatSizeMetres(30, 20)).toBeCloseTo(30 * 1.4);
    // A model whose length never arrived still gets a patch, not NaN.
    expect(splatSizeMetres(Number.NaN)).toBeGreaterThan(0);
  });

  /**
   * A pitched chase camera's metres-per-pixel is not the map's centre zoom, and
   * pricing a ball from the centre made a point-blank shaft a 25 m cube that
   * covered the whole street (and the whole screen once the camera drove into
   * it, bench 2026-12-04). The size is the pixel count at the ball's OWN scale.
   */
  it('sizes a ball and a splat from the camera scale at the mark, not the zoom', () => {
    // 14 px over 2 cm of ground: a real paintball, not a building.
    expect(sizedBallMetres(PAINTBALL_PIXELS, 0.02)).toBeCloseTo(PAINTBALL_PIXELS * 0.02);
    // The same 14 px far up a pitched view is metres of road, which is the
    // point: it still draws 14 px.
    expect(sizedBallMetres(PAINTBALL_PIXELS, 1.5)).toBeCloseTo(PAINTBALL_PIXELS * 1.5);
    // A scale that is nonsense never becomes a giant or a zero.
    expect(sizedBallMetres(PAINTBALL_PIXELS, 0)).toBeGreaterThan(0);
    expect(sizedBallMetres(Number.NaN, Number.NaN)).toBeGreaterThan(0);
    // A patch is at least most of the car it sits on, and never the street.
    const near = sizedSplatMetres(4.6, 0.02);
    expect(near).toBeCloseTo(4.6 * 0.7);
    expect(sizedSplatMetres(4.6, 0.3)).toBeLessThanOrEqual(4.6 * 1.4);
    expect(sizedSplatMetres(Number.NaN, Number.NaN)).toBeGreaterThan(0);
    expect(SPLAT_HEIGHT_RATIO).toBeGreaterThan(0.2);
  });

  it('paints in the one colour no car wears', () => {
    const [red, green, blue] = paintRgb();
    expect(red).toBeCloseTo(236 / 255);
    expect(green).toBeCloseTo(72 / 255);
    expect(blue).toBeCloseTo(153 / 255);
  });

  it('gives each shooter a paint of their own, and never the fallback pink', () => {
    const one = paintColorFor('p1');
    const two = paintColorFor('p2');
    const three = paintColorFor('p3');
    // Two players' marks must be told apart at three pixels across.
    const apart = (a: number[], b: number[]) =>
      Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
    expect(apart(one, two)).toBeGreaterThan(0.35);
    expect(apart(two, three)).toBeGreaterThan(0.35);
    // The same player keeps the same colour on every frame of every race.
    expect(paintColorFor('p2')).toEqual(two);
    // A named id with no number is hashed into the same wheel, and stays put.
    const named = paintColorFor('driver');
    expect(named.every((channel) => channel >= 0 && channel <= 1)).toBe(true);
    expect(paintColorFor('driver')).toEqual(named);
    // A ball whose shooter the page never learned keeps the default: it must
    // not borrow somebody else's colour.
    expect(paintColorFor(null)).toEqual(paintRgb());
    expect(paintColorFor('')).toEqual(paintRgb());
  });

  it('washes a ball a halo so a shot reads in flight', () => {
    const paint = paintColorFor('p1');
    const halo = paintGlow(paint);
    expect(halo.every((channel) => channel >= 0 && channel <= 1)).toBe(true);
    // Every channel moves toward white: the halo is a rim, never a darker copy
    // of the ball that would read as a shadow.
    paint.forEach((channel, index) =>
      expect(halo[index]).toBeGreaterThanOrEqual(channel),
    );
    // Near-white, not a tint: a shooter whose golden-angle hue lands on the
    // road's own sand (measured 2026-12-04 at hue 35°, a rim of (0.96, 0.84,
    // 0.66) on a sand-coloured carriageway) otherwise gets no rim at all.
    expect(halo.every((channel) => channel >= 0.84)).toBe(true);
    expect(PAINTBALL_HALO).toBeGreaterThan(1);
  });
});
