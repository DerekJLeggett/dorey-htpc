import { describe, expect, it } from 'vitest';

import { SandboxPhysics } from './sandbox-physics';
import {
  SANDBOX_BODY,
  fromLocal,
  type SandboxPlacement,
  type SandboxPose,
} from './sandbox-model';

const ORIGIN = { lat: 33.4255, lon: -111.94 };

function coneAt(eastM: number, northM: number, id = 'cone-1'): SandboxPlacement {
  const point = fromLocal(ORIGIN.lat, ORIGIN.lon, eastM, northM);
  return { id, kind: 'cone', lat: point.lat, lon: point.lon, headingDeg: 0, liftM: 0 };
}

function poseOf(poses: readonly SandboxPose[], id: string): SandboxPose | undefined {
  return poses.find((pose) => pose.id === id);
}

describe('sandbox physics', () => {
  it('reports the resting course before Rapier has loaded', () => {
    const physics = new SandboxPhysics();
    physics.place(ORIGIN, [coneAt(0, 5)]);
    const poses = physics.posesNow();
    expect(poses).toHaveLength(1);
    expect(poses[0].kind).toBe('cone');
    expect(poses[0].northM).toBeCloseTo(5, 1);
    expect(poses[0].upM).toBeCloseTo(SANDBOX_BODY.cone.half[1], 6);
    expect(poses[0].rotation.w).toBeCloseTo(1, 6);
    physics.dispose();
  });

  it('leaves props alone when the car is far away', async () => {
    const physics = new SandboxPhysics();
    physics.place(ORIGIN, [coneAt(0, 20)]);
    await physics.ready();
    expect(physics.knock({ lat: ORIGIN.lat, lon: ORIGIN.lon }, 30, 0)).toBe(false);
    physics.dispose();
  });

  it('throws a cone the car hits north and lets it come to rest', async () => {
    const physics = new SandboxPhysics();
    physics.place(ORIGIN, [coneAt(0, 2)]);
    await physics.ready();
    expect(physics.knock({ lat: ORIGIN.lat, lon: ORIGIN.lon }, 35, 0)).toBe(true);
    let pose: SandboxPose | undefined;
    let tumbled = false;
    for (let frame = 0; frame < 700; frame += 1) {
      const poses = physics.step(1 / 60);
      if (!poses) {
        continue;
      }
      pose = poseOf(poses, 'cone-1');
      if (pose && Math.abs(pose.rotation.x) + Math.abs(pose.rotation.z) > 0.05) {
        tumbled = true;
      }
    }
    expect(pose).toBeDefined();
    // It went with the car, not straight up: well past where it stood, inside
    // a cone's flight rather than across the city.
    expect(pose!.northM).toBeGreaterThan(4);
    expect(pose!.northM).toBeLessThan(80);
    // The push above its centre tipped it over on the way.
    expect(tumbled).toBe(true);
    // And the world has gone quiet, so the drive page stops stepping it.
    expect(physics.active()).toBe(false);
    physics.dispose();
  });

  it('reports the strongest impact once and leaves airborne props alone', async () => {
    const physics = new SandboxPhysics();
    physics.place(ORIGIN, [
      coneAt(-0.8, 1),
      { ...coneAt(0.8, 1, 'drum'), kind: 'barrel' },
      { ...coneAt(0, 1, 'high'), kind: 'barrier', liftM: 3 },
    ]);
    await physics.ready();
    const hits: string[] = [];
    expect(physics.knock(ORIGIN, 35, 0, kind => hits.push(kind))).toBe(true);
    expect(hits).toEqual(['barrel']);
    const poses = physics.step(1 / 30)!;
    expect(poseOf(poses, 'high')!.northM).toBeCloseTo(1, 2);
    expect(poseOf(poses, 'drum')!.northM).toBeGreaterThan(1.1);
    physics.dispose();
  });

  it('starts the course over when a drive restarts', async () => {
    const physics = new SandboxPhysics();
    physics.place(ORIGIN, [coneAt(0, 2)]);
    await physics.ready();
    physics.knock({ lat: ORIGIN.lat, lon: ORIGIN.lon }, 35, 0);
    for (let frame = 0; frame < 30; frame += 1) {
      physics.step(1 / 60);
    }
    const moved = poseOf(physics.posesNow(), 'cone-1');
    expect(moved!.northM).toBeGreaterThan(2.5);
    physics.restart();
    const reset = poseOf(physics.posesNow(), 'cone-1');
    expect(reset!.northM).toBeCloseTo(2, 1);
    expect(reset!.rotation.w).toBeCloseTo(1, 6);
    physics.dispose();
  });
});
