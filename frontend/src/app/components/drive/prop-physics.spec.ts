import { describe, expect, it } from 'vitest';

import type { StreetFurniture } from '../../services/city-drive.util';
import { PropPhysics, localToLatLon, tiltDegrees } from './prop-physics';
import type { PropFlight } from './prop-physics';

/** A hydrant on a Phoenix kerb, which is what the bench's props are. */
const HYDRANT: StreetFurniture = {
  id: 'n1',
  kind: 'fire_hydrant',
  lat: 33.4484,
  lon: -112.074,
};

/** Throw one prop and keep every frame the physics reported. */
async function fly(
  prop: StreetFurniture,
  mph: number,
  bearingDeg: number,
  seconds: number,
): Promise<PropFlight[]> {
  const physics = new PropPhysics();
  await physics.ready();
  physics.knock({ prop, mph, bearingDeg });
  const out: PropFlight[] = [];
  const step = 1 / 60;
  for (let index = 0; index < Math.round(seconds / step); index += 1) {
    out.push(...physics.step(step));
  }
  return out;
}

describe('street prop physics', () => {
  it('throws a prop the way the car was going', async () => {
    const north = await fly(HYDRANT, 40, 0, 0.3);
    expect(north.length).toBeGreaterThan(0);
    const lastNorth = north[north.length - 1];
    expect(lastNorth.lat).toBeGreaterThan(HYDRANT.lat);
    expect(Math.abs(lastNorth.lon - HYDRANT.lon)).toBeLessThan(1e-5);

    const east = await fly(HYDRANT, 40, 90, 0.3);
    const lastEast = east[east.length - 1];
    expect(lastEast.lon).toBeGreaterThan(HYDRANT.lon);
    expect(Math.abs(lastEast.lat - HYDRANT.lat)).toBeLessThan(1e-4);

    // A hard hit throws it further than a gentle one: that is the whole reason
    // the prop has a body rather than a fixed lie-down angle.
    const slow = await fly(HYDRANT, 8, 0, 0.3);
    const gentle = slow[slow.length - 1];
    expect(lastNorth.lat - HYDRANT.lat).toBeGreaterThan(gentle.lat - HYDRANT.lat);
  });

  it('reports a prop once when it comes to rest, and then stops costing anything', async () => {
    const physics = new PropPhysics();
    await physics.ready();
    physics.knock({ prop: HYDRANT, mph: 30, bearingDeg: 20 });
    let settled = 0;
    let posed = 0;
    for (let index = 0; index < 60 * 20; index += 1) {
      for (const flight of physics.step(1 / 60)) {
        posed += 1;
        if (flight.settled) {
          settled += 1;
        }
      }
    }
    // One body, one settle — and the map is left holding its final pose.
    expect(settled).toBe(1);
    expect(physics.anyFlying()).toBe(false);
    expect(posed).toBeGreaterThan(1);
    // A settled street costs nothing: no body is stepped, so no frame reports.
    expect(physics.step(1 / 60)).toEqual([]);
  });

  it('tumbles the prop over rather than sliding it upright', async () => {
    const flights = await fly(HYDRANT, 50, 0, 2);
    const maxTilt = Math.max(...flights.map((flight) => flight.tiltDeg));
    expect(maxTilt).toBeGreaterThan(45);
    // And the tilt is a real angle, never NaN for a body it could not read.
    expect(flights.every((flight) => Number.isFinite(flight.tiltDeg))).toBe(true);
  });

  it('throws one body per prop, however often it is knocked', async () => {
    const physics = new PropPhysics();
    await physics.ready();
    physics.knock({ prop: HYDRANT, mph: 30, bearingDeg: 0 });
    physics.knock({ prop: HYDRANT, mph: 30, bearingDeg: 0 });
    const first = physics.step(1 / 60);
    expect(first).toHaveLength(1);
  });

  it('throws nothing at all for a car that is not moving', async () => {
    expect(await fly(HYDRANT, 0, 0, 0.5)).toEqual([]);
    // A NaN speed is a bug elsewhere, not a reason to send a bench into orbit.
    expect(await fly(HYDRANT, Number.NaN, 0, 0.5)).toEqual([]);
  });

  it('forgets every body on a new street', async () => {
    const physics = new PropPhysics();
    await physics.ready();
    physics.knock({ prop: HYDRANT, mph: 40, bearingDeg: 0 });
    expect(physics.anyFlying()).toBe(true);
    physics.reset();
    expect(physics.anyFlying()).toBe(false);
    expect(physics.step(1 / 60)).toEqual([]);
  });

  it('puts a local metre back on the ground as a coordinate', () => {
    expect(localToLatLon(33.4484, -112.074, 0, 0)).toEqual({
      lat: 33.4484,
      lon: -112.074,
    });
    const north = localToLatLon(0, 0, 0, 111_320);
    expect(north.lat).toBeCloseTo(1, 4);
    const east = localToLatLon(0, 0, 111_320, 0);
    expect(east.lon).toBeCloseTo(1, 4);
    // At 60° a degree of longitude is half as wide, so a metre of easting is
    // twice as many degrees — the scale is the latitude's, not a constant.
    const high = localToLatLon(60, 0, 111_320, 0);
    expect(high.lon).toBeCloseTo(2, 3);
  });

  it('reads a body quaternion as how far over it has gone', () => {
    expect(tiltDegrees({ x: 0, y: 0, z: 0, w: 1 })).toBeCloseTo(0);
    const half = Math.SQRT1_2;
    expect(tiltDegrees({ x: half, y: 0, z: 0, w: half })).toBeCloseTo(90);
    expect(tiltDegrees({ x: 0, y: 0, z: half, w: half })).toBeCloseTo(90);
    // Upside down is 180°, not a wrap back to standing.
    expect(tiltDegrees({ x: 1, y: 0, z: 0, w: 0 })).toBeCloseTo(180);
  });
});
