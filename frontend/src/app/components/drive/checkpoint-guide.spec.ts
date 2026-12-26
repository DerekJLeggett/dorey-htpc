import { describe, expect, it } from 'vitest';

import { checkpointAim, checkpointIndices } from './checkpoint-guide';

/** A straight road north from 33.000, -112.000, one point every ~111 m. */
const northRoad = (points: number) =>
  Array.from({ length: points }, (_, index) => ({ lat: 33 + index * 0.001, lon: -112 }));

describe('checkpoint guide', () => {
  it("uses the room's own five indices", () => {
    expect(checkpointIndices(northRoad(10))).toEqual([2, 4, 6, 8, 9]);
    expect(checkpointIndices(northRoad(4))).toEqual([1, 2, 3]);
    expect(checkpointIndices(northRoad(2))).toEqual([1]);
  });

  it('aims a driver at the start at the first gate, by range and bearing', () => {
    const aim = checkpointAim({
      route: northRoad(10),
      lat: 33,
      lon: -112,
      bearing: 0,
      checkpoint: 0,
      lap: 0,
    });
    expect(aim?.gate).toBe(1);
    expect(aim?.gates).toBe(5);
    expect(aim?.lap).toBe(0);
    // Gate index 2 is two steps up the road: ~222 m, straight ahead.
    expect(Math.abs((aim?.metres ?? 0) - 222.6)).toBeLessThan(1);
    expect(Math.abs(aim?.off ?? 0)).toBeLessThan(1);
  });

  it("follows the room's checkpoint count, not a page timer", () => {
    const aim = checkpointAim({
      route: northRoad(10),
      lat: 33,
      lon: -112,
      bearing: 0,
      checkpoint: 4,
      lap: 2,
    });
    expect(aim?.gate).toBe(5);
    expect(aim?.lap).toBe(2);
    // Checkpoint 4 is the fifth gate, which is the route's END (index 9).
    expect(Math.abs((aim?.metres ?? 0) - 1_002)).toBeLessThan(3);
  });

  it('reads a gate behind the car as a turn, never as ahead', () => {
    const aim = checkpointAim({
      route: northRoad(10),
      lat: 33,
      lon: -112,
      bearing: 180,
      checkpoint: 0,
      lap: 0,
    });
    expect(Math.abs(aim?.off ?? 0)).toBeGreaterThan(179);
  });

  it('is null rather than a made-up gate when there is nothing to aim at', () => {
    // The room does not count gates on a street this short.
    expect(
      checkpointAim({ route: northRoad(2), lat: 33, lon: -112, bearing: 0, checkpoint: 0, lap: 0 }),
    ).toBeNull();
    expect(
      checkpointAim({ route: [], lat: 33, lon: -112, bearing: 0, checkpoint: 0, lap: 0 }),
    ).toBeNull();
  });

  it('counts an unreadable checkpoint as the first gate', () => {
    const aim = checkpointAim({
      route: northRoad(10),
      lat: 33,
      lon: -112,
      bearing: 0,
      checkpoint: Number.NaN,
      lap: Number.NaN,
    });
    expect(aim?.gate).toBe(1);
    expect(aim?.lap).toBe(0);
  });
});


it('returns empty array for routes with fewer than 2 points', () => {
  expect(checkpointIndices([])).toEqual([]);
  expect(checkpointIndices([{ lat: 0, lon: 0 }])).toEqual([]);
});
