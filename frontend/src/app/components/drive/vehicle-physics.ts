/**
 * The solo car's wheels, simulated with Rapier raycasts.
 *
 * This is a raycast vehicle in the shape of Bullet's `btRaycastVehicle` and
 * Unity's `WheelCollider`: a chassis rigid body, four wheel mounts, and one
 * downward ray per wheel. Each ray that finds the ground gives a suspension
 * compression and a contact point; the spring/damper pushes the body up there,
 * and the tyres spend that load on engine, brake and sideways grip forces.
 *
 * The map remains the authority for where the car is on the earth: this module
 * runs in a local tangent plane (x east, y up, z north) and turns the body's
 * velocity and yaw back into the same `VehicleStep` the arcade model returned.
 * Walls, traffic, the route corridor and the hill hop are still the component's
 * job. The old `stepVehicle` stays as the fallback for the first frames before
 * the lazy Rapier import has resolved.
 *
 * Rapier is loaded lazily, like `PropPhysics`, so the drive page does not pay
 * for WebAssembly until a solo car actually drives.
 */
import type { Collider, RigidBody, World } from '@dimforge/rapier3d-compat';

import { DRIVE, VEHICLE, holdAmount, steerToward, yawShare } from '../../services/drive.util';
import type { VehicleState, VehicleStep } from '../../services/drive.util';

type RapierModule = typeof import('@dimforge/rapier3d-compat');

const GRAVITY = 9.82;
const MASS = 1280;
const HALF_TRACK = 0.78;
const WHEELBASE = 2.65;
const FRONT_Z = 1.32;
const REAR_Z = -1.33;

/** Ray length at full extension: suspension travel plus the wheel radius. */
const RAY_LENGTH = 0.63;
/** Static sag with the car at rest: four springs hold the weight here. */
const STATIC_SAG = 0.08;
/** Chassis centre height at rest. */
const RIDE_Y = RAY_LENGTH - STATIC_SAG;
const SPRING_K = (MASS * GRAVITY) / (4 * STATIC_SAG);
const DAMPER_C = 2600;
/** Dry-tarmac friction coefficient for the tyre contact patch. */
const MU = 1.15;
/** Hard cap on the front wheel steer angle, radians. */
const MAX_STEER = 0.55;

const MPH_TO_MPS = DRIVE.mphToMetresPerSec;
const ENGINE_FORCE = MASS * DRIVE.accelMphPerSec * MPH_TO_MPS;
const BRAKE_FORCE = MASS * DRIVE.brakeMphPerSec * MPH_TO_MPS;
const REVERSE_FORCE = MASS * DRIVE.reverseMphPerSec * MPH_TO_MPS;
const COAST_FORCE = MASS * DRIVE.coastMphPerSec * MPH_TO_MPS;

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

const normalise360 = (degrees: number): number => ((degrees % 360) + 360) % 360;

interface WheelDef {
  localX: number;
  localZ: number;
  front: boolean;
}

/** Local mounts: x right, z forward, y at the chassis centre. */
const WHEELS: readonly WheelDef[] = [
  { localX: -HALF_TRACK, localZ: FRONT_Z, front: true },
  { localX: HALF_TRACK, localZ: FRONT_Z, front: true },
  { localX: -HALF_TRACK, localZ: REAR_Z, front: false },
  { localX: HALF_TRACK, localZ: REAR_Z, front: false },
];

export interface VehicleInput {
  throttle: number | boolean;
  brake: number | boolean;
  steering: number;
  airborne?: boolean;
}

interface WheelContact {
  load: number;
  point: { x: number; y: number; z: number };
  rightX: number;
  rightZ: number;
  forwardX: number;
  forwardZ: number;
}

export class RaycastVehicle {
  private rapier: RapierModule | null = null;
  private world: World | null = null;
  private chassis: RigidBody | null = null;
  private chassisCollider: Collider | null = null;
  private readonly initPromise: Promise<void>;
  private lastBearing: number | null = null;
  private disposed = false;

  constructor() {
    this.initPromise = this.createWorld();
  }

  /** Resolves once Rapier is loaded and the car's world exists. */
  ready(): Promise<void> {
    return this.initPromise;
  }

  private async createWorld(): Promise<void> {
    const rapier = await import('@dimforge/rapier3d-compat');
    await rapier.init();
    if (this.disposed) {
      return;
    }
    const world = new rapier.World({ x: 0, y: -GRAVITY, z: 0 });
    world.timestep = 1 / 60;

    const ground = world.createRigidBody(rapier.RigidBodyDesc.fixed());
    world.createCollider(
      rapier.ColliderDesc.cuboid(2000, 0.5, 2000)
        .setTranslation(0, -0.5, 0)
        .setFriction(0.9),
      ground,
    );

    const chassis = world.createRigidBody(
      rapier.RigidBodyDesc.dynamic()
        .setTranslation(0, RIDE_Y, 0)
        .setLinearDamping(0)
        .setAngularDamping(0.25)
        .setCanSleep(false)
        .enabledRotations(false, true, false),
    );
    const collider = world.createCollider(
      rapier.ColliderDesc.cuboid(0.9, 0.3, 2.2).setMass(MASS).setFriction(0.0),
      chassis,
    );
    this.rapier = rapier;
    this.world = world;
    this.chassis = chassis;
    this.chassisCollider = collider;
  }

  /** True once the world is built and `step` can return a frame. */
  isReady(): boolean {
    return this.world !== null && this.chassis !== null && this.rapier !== null;
  }

  /** Put the car at rest, upright and level, at the start of a new street. */
  reset(): void {
    this.lastBearing = null;
    if (!this.chassis || !this.rapier) {
      return;
    }
    this.chassis.setTranslation({ x: 0, y: RIDE_Y, z: 0 }, true);
    this.chassis.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
    this.chassis.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.chassis.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }

  dispose(): void {
    this.disposed = true;
    this.world = null;
    this.chassis = null;
    this.chassisCollider = null;
    this.rapier = null;
  }

  /**
   * One frame of the raycast car.
   *
   * Returns `null` before Rapier has loaded, so the caller can use the arcade
   * model as a fallback. `state` is reconciled into the chassis each frame:
   * this is what lets a wall response or traffic hit re-aim or stop the car
   * without the physics body carrying stale momentum.
   */
  step(
    state: VehicleState,
    input: VehicleInput,
    dtSec: number,
    maxMph: number = DRIVE.maxMph,
    grip: number = 1,
  ): VehicleStep | null {
    if (!this.world || !this.rapier || !this.chassis || !this.chassisCollider) {
      return null;
    }
    const dt = clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, DRIVE.maxFrameSec);
    if (dt <= 0) {
      return this.frame(state, steerToward(state.steer, input.steering, 0), maxMph);
    }
    const traction = clamp(Number.isFinite(grip) ? grip : 1, 0.2, 1);
    const steer = steerToward(state.steer, input.steering, dt);
    const bearing = Number.isFinite(state.bearing) ? state.bearing : 0;
    const yaw = (bearing * Math.PI) / 180;
    const chassis = this.chassis;

    // Reconcile the body with the map's pose. Vertical position and speed are
    // the suspension's own; horizontal position is a local origin so the rays
    // always probe the ground around the map car.
    const position = chassis.translation();
    chassis.setTranslation({ x: 0, y: position.y, z: 0 }, true);
    chassis.setRotation(
      { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) },
      true,
    );
    const externalTurn =
      this.lastBearing !== null &&
      Math.abs(((bearing - this.lastBearing + 540) % 360) - 180) > 0.2;
    if (externalTurn || this.lastBearing === null) {
      chassis.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
    const forwardSpeed = clamp(state.speedMph, -DRIVE.reverseMph, maxMph) * MPH_TO_MPS;
    const lateralSpeed = Number.isFinite(state.lateralMps) ? (state.lateralMps as number) : 0;
    const forwardX = Math.sin(yaw);
    const forwardZ = Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);
    const up = chassis.linvel().y;
    chassis.setLinvel(
      {
        x: forwardX * forwardSpeed + rightX * lateralSpeed,
        y: up,
        z: forwardZ * forwardSpeed + rightZ * lateralSpeed,
      },
      true,
    );

    const gas = holdAmount(input.throttle);
    const pedal = holdAmount(input.brake);
    const airborne = Boolean(input.airborne);
    const substeps = clamp(Math.ceil(dt / (1 / 60)), 1, 5);
    const subDt = dt / substeps;
    const dragK = ENGINE_FORCE / Math.max(1, maxMph * MPH_TO_MPS) ** 2;

    for (let sub = 0; sub < substeps; sub += 1) {
      this.substep(subDt, steer, gas, pedal, traction, airborne, dragK);
    }

    const result = this.frame(state, steer, maxMph);
    this.lastBearing = result.bearing;
    return result;
  }

  private substep(
    dt: number,
    steer: number,
    gas: number,
    pedal: number,
    traction: number,
    airborne: boolean,
    dragK: number,
  ): void {
    const world = this.world;
    const rapier = this.rapier;
    const chassis = this.chassis;
    const chassisCollider = this.chassisCollider;
    if (!world || !rapier || !chassis || !chassisCollider) {
      return;
    }
    const position = chassis.translation();
    const rotation = chassis.rotation();
    const yaw = 2 * Math.atan2(rotation.y, rotation.w);
    const forwardX = Math.sin(yaw);
    const forwardZ = Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    // The steer angle is priced to match the arcade car's yaw curve, so the
    // same corner is taken at the same rate, while the tyres decide how much
    // of it becomes grip and how much becomes a slide.
    const forwardVel = chassis.linvel().x * forwardX + chassis.linvel().z * forwardZ;
    const speed = Math.abs(forwardVel);
    const yawShareValue = yawShare(speed);
    const desiredYawRate =
      (steer * VEHICLE.yawDegPerSec * Math.PI * yawShareValue) / 180;
    const steerAngle =
      speed > 0.5
        ? clamp(
            Math.atan((desiredYawRate * WHEELBASE) / speed),
            -MAX_STEER,
            MAX_STEER,
          ) * (forwardVel < 0 ? -1 : 1)
        : 0;

    const contacts: Array<WheelContact | null> = [];
    let grounded = 0;

    // 1. Cast one ray per wheel, find the ground and push up on the suspension.
    for (const wheel of WHEELS) {
      const origin = {
        x: position.x + rightX * wheel.localX + forwardX * wheel.localZ,
        y: position.y,
        z: position.z + rightZ * wheel.localX + forwardZ * wheel.localZ,
      };
      const ray = new rapier.Ray(origin, { x: 0, y: -1, z: 0 });
      const hit = world.castRayAndGetNormal(
        ray,
        RAY_LENGTH,
        true,
        undefined,
        undefined,
        undefined,
        chassis,
      );
      if (!hit || hit.timeOfImpact > RAY_LENGTH) {
        contacts.push(null);
        continue;
      }
      grounded += 1;
      const point = {
        x: origin.x,
        y: origin.y - hit.timeOfImpact,
        z: origin.z,
      };
      const normal = hit.normal;
      const lin = chassis.linvel();
      const ang = chassis.angvel();
      const rx = point.x - position.x;
      const ry = point.y - position.y;
      const rz = point.z - position.z;
      // Velocity of the contact patch (rigid body at the wheel point).
      const vx = lin.x + ang.y * rz;
      const vy = lin.y + (ang.z * rx - ang.x * rz);
      const vz = lin.z - ang.y * rx;
      const normalVel = vx * normal.x + vy * normal.y + vz * normal.z;
      const compression = RAY_LENGTH - hit.timeOfImpact;
      const load = Math.max(0, SPRING_K * compression - DAMPER_C * normalVel);
      if (load > 0) {
        chassis.applyImpulseAtPoint(
          { x: normal.x * load * dt, y: normal.y * load * dt, z: normal.z * load * dt },
          point,
          true,
        );
      }
      const wheelForwardX = wheel.front
        ? forwardX * Math.cos(steerAngle) + rightX * Math.sin(steerAngle)
        : forwardX;
      const wheelForwardZ = wheel.front
        ? forwardZ * Math.cos(steerAngle) + rightZ * Math.sin(steerAngle)
        : forwardZ;
      const wheelRightX = wheel.front
        ? rightX * Math.cos(steerAngle) - forwardX * Math.sin(steerAngle)
        : rightX;
      const wheelRightZ = wheel.front
        ? rightZ * Math.cos(steerAngle) - forwardZ * Math.sin(steerAngle)
        : rightZ;
      contacts.push({ load, point, forwardX: wheelForwardX, forwardZ: wheelForwardZ, rightX: wheelRightX, rightZ: wheelRightZ });
    }

    // 2. Tyres: engine, brakes and lateral grip, each limited by the load the
    //    ray found. In air (or with no wheel on the ground) none of them bite.
    if (grounded > 0 && !airborne) {
      const lin = chassis.linvel();
      const forwardSpeed = lin.x * forwardX + lin.z * forwardZ;
      const braking = pedal > 0.02 && (forwardSpeed > 0.05 || gas > 0);
      const reversing = pedal > 0.02 && forwardSpeed <= 0.05 && gas <= 0.02;
      const coasting = gas <= 0.02 && pedal <= 0.02;
      for (let index = 0; index < WHEELS.length; index += 1) {
        const contact = contacts[index];
        if (!contact || contact.load <= 0) {
          continue;
        }
        const wheel = WHEELS[index];
        const linNow = chassis.linvel();
        const angNow = chassis.angvel();
        const rx = contact.point.x - position.x;
        const ry = contact.point.y - position.y;
        const rz = contact.point.z - position.z;
        const vx = linNow.x + angNow.y * rz;
        const vy = linNow.y + (angNow.z * rx - angNow.x * rz);
        const vz = linNow.z - angNow.y * rx;
        const vLong = vx * contact.forwardX + vz * contact.forwardZ;
        const vLat = vx * contact.rightX + vz * contact.rightZ;
        const maxFriction = MU * traction * contact.load * dt;

        let longForce = 0;
        const cornerMass = MASS / 4;
        if (gas > 0.02) {
          // All four wheels pull: the tyres' own grip still prices each one,
          // so a slick road spins them before the throttle is all delivered.
          longForce += forwardSpeed < -0.05
            ? (BRAKE_FORCE * gas * traction) / 4
            : (ENGINE_FORCE * gas * traction) / 4;
        } else if (braking) {
          longForce += (-Math.sign(vLong || forwardSpeed) * BRAKE_FORCE * pedal * traction) / 4;
        } else if (reversing) {
          if (!wheel.front) {
            longForce += (-REVERSE_FORCE * pedal * traction) / 2;
          }
        } else if (coasting) {
          longForce += -Math.sign(vLong) * (COAST_FORCE / 4);
        }

        let longImpulse = longForce * dt;
        if (braking || coasting || reversing || (gas > 0.02 && forwardSpeed < -0.05)) {
          // Friction may stop the wheel, never spin it backwards this frame.
          const stopImpulse = Math.abs(vLong) * cornerMass;
          if (Math.abs(longImpulse) > stopImpulse && longImpulse * vLong > 0) {
            longImpulse = Math.sign(longImpulse) * stopImpulse;
          }
        }
        longImpulse = clamp(longImpulse, -maxFriction, maxFriction);

        // The rest of the friction circle holds the car sideways. Desired
        // sideways impulse cancels this wheel's lateral velocity.
        const remaining = Math.sqrt(Math.max(0, maxFriction * maxFriction - longImpulse * longImpulse));
        let latImpulse = clamp(-vLat * cornerMass, -remaining, remaining);
        // A stopped car should stay stopped: kill the tiny numerical creep.
        if (coasting && Math.abs(vLong) < 0.05 && Math.abs(vLat) < 0.05) {
          latImpulse = -vLat * cornerMass;
        }

        chassis.applyImpulseAtPoint(
          {
            x: contact.forwardX * longImpulse + contact.rightX * latImpulse,
            y: 0,
            z: contact.forwardZ * longImpulse + contact.rightZ * latImpulse,
          },
          contact.point,
          true,
        );
      }
      // 3. Aerodynamic drag: the speed ceiling the arcade model had by clamp.
      const vel = chassis.linvel();
      const planSpeed = Math.hypot(vel.x, vel.z);
      if (planSpeed > 0.05) {
        const dragImpulse = Math.min(planSpeed * MASS, dragK * planSpeed * planSpeed * dt);
        chassis.applyImpulse(
          {
            x: (-vel.x / planSpeed) * dragImpulse,
            y: 0,
            z: (-vel.z / planSpeed) * dragImpulse,
          },
          true,
        );
      }
    } else {
      // Airborne: keep the nose where it was aimed.
      chassis.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }

    world.timestep = dt;
    world.step();
  }

  private frame(state: VehicleState, steer: number, maxMph: number = DRIVE.maxMph): VehicleStep {
    if (!this.chassis) {
      return {
        speedMph: state.speedMph,
        bearing: state.bearing,
        lateralMps: Number.isFinite(state.lateralMps) ? (state.lateralMps as number) : 0,
        moveBearing: state.bearing,
        moveMph: state.speedMph,
        steer,
        slipDeg: 0,
      };
    }
    const rotation = this.chassis.rotation();
    const lin = this.chassis.linvel();
    const yaw = 2 * Math.atan2(rotation.y, rotation.w);
    const bearing = normalise360((yaw * 180) / Math.PI);
    const rad = (bearing * Math.PI) / 180;
    const forwardX = Math.sin(rad);
    const forwardZ = Math.cos(rad);
    const rightX = Math.cos(rad);
    const rightZ = -Math.sin(rad);
    const forward = lin.x * forwardX + lin.z * forwardZ;
    const lateral = lin.x * rightX + lin.z * rightZ;
    const direction = forward < 0 ? -1 : 1;
    const speedMph =
      Math.abs(forward) < 0.005
        ? 0
        : clamp(forward / MPH_TO_MPS, -DRIVE.reverseMph, maxMph);
    const lateralMps = Math.abs(lateral) < 0.005 ? 0 : lateral;
    const slipTrue =
      (Math.atan2(-lateralMps, Math.abs(forward)) * 180) / Math.PI || 0;
    const slipDeg = slipTrue * direction;
    const moveBearing = normalise360(bearing - slipDeg);
    const moveMph = direction * Math.hypot(speedMph, lateralMps / MPH_TO_MPS);
    return {
      speedMph,
      bearing,
      lateralMps,
      moveBearing,
      moveMph,
      steer,
      slipDeg,
    };
  }
}
