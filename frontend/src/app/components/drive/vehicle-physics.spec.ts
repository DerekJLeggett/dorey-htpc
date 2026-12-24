import { describe, expect, it } from 'vitest';

import type { VehicleState, VehicleStep } from '../../services/drive.util';
import { RaycastVehicle } from './vehicle-physics';
import type { VehicleInput } from './vehicle-physics';

/** Run the car for `seconds` at 60 Hz and return its last frame. */
function run(
  car: RaycastVehicle,
  start: VehicleState,
  input: VehicleInput,
  seconds: number,
  grip = 1,
): VehicleStep {
  let state = { ...start };
  let frame: VehicleStep = {
    ...state,
    lateralMps: state.lateralMps ?? 0,
    moveBearing: state.bearing,
    moveMph: state.speedMph,
    slipDeg: 0,
  };
  const dt = 1 / 60;
  for (let index = 0; index < Math.round(seconds / dt); index += 1) {
    const next = car.step(
      state,
      input,
      dt,
      120,
      grip,
    );
    if (!next) {
      throw new Error('RaycastVehicle step returned null after ready()');
    }
    frame = next;
    state = {
      speedMph: frame.speedMph,
      bearing: frame.bearing,
      steer: frame.steer,
      lateralMps: frame.lateralMps,
    };
  }
  return frame;
}

const REST: VehicleState = { speedMph: 0, bearing: 0, steer: 0, lateralMps: 0 };

async function car(): Promise<RaycastVehicle> {
  const vehicle = new RaycastVehicle();
  await vehicle.ready();
  expect(vehicle.isReady()).toBe(true);
  return vehicle;
}

describe('Rapier raycast vehicle', () => {
  it('returns null before Rapier has loaded', () => {
    const vehicle = new RaycastVehicle();
    expect(vehicle.step(REST, { throttle: 1, brake: 0, steering: 0 }, 1 / 60)).toBeNull();
  });

  it('stays still at rest, held up by the wheel rays', async () => {
    const vehicle = await car();
    const parked = run(vehicle, REST, { throttle: 0, brake: 0, steering: 0 }, 1);
    expect(Math.abs(parked.speedMph)).toBeLessThan(0.5);
    expect(Math.abs(parked.bearing)).toBeLessThan(0.5);
  });

  it('accelerates on throttle and reaches a capped top speed', async () => {
    const vehicle = await car();
    const cruise = run(vehicle, REST, { throttle: 1, brake: 0, steering: 0 }, 2);
    expect(cruise.speedMph).toBeGreaterThan(20);

    const flatOut = run(vehicle, REST, { throttle: 1, brake: 0, steering: 0 }, 12);
    expect(flatOut.speedMph).toBeGreaterThan(90);
    expect(flatOut.speedMph).toBeLessThanOrEqual(121);
  });

  it('turns the nose right and left with steering', async () => {
    const right = run(
      await car(),
      { ...REST, speedMph: 30 },
      { throttle: 1, brake: 0, steering: 1 },
      0.6,
    );
    expect(right.bearing).toBeGreaterThan(3);

    const left = run(
      await car(),
      { ...REST, speedMph: 30 },
      { throttle: 1, brake: 0, steering: -1 },
      0.6,
    );
    expect(left.bearing).toBeGreaterThan(340);
  });

  it('brakes to a stop and then reverses', async () => {
    const vehicle = await car();
    const moving = run(vehicle, REST, { throttle: 1, brake: 0, steering: 0 }, 2);
    const braked = run(vehicle, moving, { throttle: 0, brake: 1, steering: 0 }, 1);
    expect(braked.speedMph).toBeLessThan(moving.speedMph - 10);

    const reversed = run(await car(), REST, { throttle: 0, brake: 1, steering: 0 }, 2);
    expect(reversed.speedMph).toBeLessThan(-5);
    expect(reversed.speedMph).toBeGreaterThanOrEqual(-12.5);
  });

  it('holds less grip on a slick road and turns wider for the same steering', async () => {
    const dry = run(
      await car(),
      { ...REST, speedMph: 60 },
      { throttle: 1, brake: 0, steering: 1 },
      0.8,
      1,
    );
    const slick = run(
      await car(),
      { ...REST, speedMph: 60 },
      { throttle: 1, brake: 0, steering: 1 },
      0.8,
      0.2,
    );
    expect(Math.abs(dry.bearing)).toBeGreaterThan(Math.abs(slick.bearing) * 2);

    // A sideways car loses that sideways velocity faster on dry tyres.
    const drySlide = run(
      await car(),
      { ...REST, speedMph: 40, lateralMps: 5 },
      { throttle: 0, brake: 0, steering: 0 },
      0.4,
      1,
    );
    const slickSlide = run(
      await car(),
      { ...REST, speedMph: 40, lateralMps: 5 },
      { throttle: 0, brake: 0, steering: 0 },
      0.4,
      0.2,
    );
    expect(Math.abs(drySlide.lateralMps)).toBeLessThan(Math.abs(slickSlide.lateralMps));
  });

  it('keeps its motion when airborne: the wheels cannot push in the air', async () => {
    const vehicle = await car();
    const air = run(
      vehicle,
      { ...REST, speedMph: 40 },
      { throttle: 1, brake: 0, steering: 1, airborne: true },
      1,
    );
    expect(air.speedMph).toBeCloseTo(40, 0);
    expect(air.bearing).toBeCloseTo(0, 0);
  });

  it('forgets its momentum on reset', async () => {
    const vehicle = await car();
    run(vehicle, REST, { throttle: 1, brake: 0, steering: 0 }, 2);
    vehicle.reset();
    const after = run(vehicle, REST, { throttle: 0, brake: 0, steering: 0 }, 0.2);
    expect(Math.abs(after.speedMph)).toBeLessThan(1);
  });
});
