/**
 * The drive page's own physics sandbox: the cones, barrels, crates and barriers
 * along a solo street, simulated as rigid bodies with Rapier.
 *
 * The world runs in metres on a local tangent plane centred on the route's
 * first point (x east, y up, z north), which is the same convention `prop-physics`
 * uses for a knocked street prop. Every sandbox prop is a dynamic body from the
 * start, resting on one shared ground, so a car that clips one cone can send it
 * into the next: the street really is a sandbox rather than a set of unrelated
 * animations. The car itself is not a body in this world — the drive page's car
 * is the map's own pose, and `knock` applies the car's speed to a prop the
 * same way `PropPhysics.knock` throws a knocked hydrant.
 *
 * Rapier is loaded lazily, like the other two physics modules, so the drive page
 * pays for WebAssembly only when a street is actually driven. Until the world is
 * ready `poses()` still answers the resting layout, so the first frames draw the
 * course instead of an empty road.
 *
 * Kept out of the component because jsdom has no WebGL: bodies, impulses and the
 * settle are data a unit test can check, while the component owns the GL
 * buffers and the repaint.
 */
import { loadRapier } from './rapier';
import type { RigidBody, World } from '@dimforge/rapier3d-compat';

import {
  SANDBOX,
  SANDBOX_BODY,
  fromLocal,
  placementPose,
  toLocal,
  type SandboxKind,
  type SandboxPlacement,
  type SandboxPose,
} from './sandbox-model';

/** The dynamic module shape returned by the lazy import. */
type RapierModule = typeof import('@dimforge/rapier3d-compat');

/** Physics is stepped on a fixed clock whatever the frame rate is. */
const FIXED_STEP = 1 / 60;
/** A frame longer than this is a stall, not a step: clamp it rather than tunnel. */
const MAX_STEP_SEC = 0.1;
/** The most physics steps one frame may take, so a stall does not snowball. */
const MAX_STEPS = 4;
/** MPH to metres per second, the same conversion `PropPhysics` uses. */
const MPH_TO_MPS = 0.44704;
/** How high the car's push is applied on a prop, as a share of its half height. */
const TOPPLE_AT = 0.55;

interface BodyRec {
  id: string;
  kind: SandboxKind;
  body: RigidBody;
  /** The prop's own footprint radius in the ground plane, for the car's reach. */
  radiusM: number;
}

export class SandboxPhysics {
  private rapier: RapierModule | null = null;
  private world: World | null = null;
  private readonly bodies: BodyRec[] = [];
  private origin: { lat: number; lon: number } | null = null;
  private placements: readonly SandboxPlacement[] = [];
  private poses: SandboxPose[] = [];
  private accumulator = 0;
  private disposed = false;
  private spawnQueued = false;
  private readonly initPromise: Promise<void>;

  constructor() {
    this.initPromise = this.createWorld();
  }

  /** Resolves once Rapier is loaded and the world exists. */
  ready(): Promise<void> {
    return this.initPromise;
  }

  private async createWorld(): Promise<void> {
    const rapier = await loadRapier();
    if (this.disposed) {
      return;
    }
    const world = new rapier.World({ x: 0, y: -9.82, z: 0 });
    world.timestep = FIXED_STEP;
    const ground = world.createRigidBody(rapier.RigidBodyDesc.fixed());
    world.createCollider(
      rapier.ColliderDesc.cuboid(1000, 0.5, 1000)
        .setTranslation(0, -0.5, 0)
        .setFriction(0.8)
        .setRestitution(0.15),
      ground,
    );
    this.rapier = rapier;
    this.world = world;
    if (this.spawnQueued) {
      this.spawnQueued = false;
      this.spawnBodies();
    }
  }

  /**
   * Build the street's sandbox bodies for these placements.
   *
   * A second call replaces the course: every old body is removed first, so a
   * street's props cannot be left standing on the next one.
   */
  place(origin: { lat: number; lon: number }, placements: readonly SandboxPlacement[]): void {
    this.clearBodies();
    this.origin = origin;
    this.placements = placements;
    this.accumulator = 0;
    this.poses = placements.map((placement) =>
      placementPose(origin.lat, origin.lon, placement),
    );
    if (this.world) {
      this.spawnBodies();
    } else if (!this.disposed) {
      this.spawnQueued = true;
    }
  }

  /** Put every prop back where it started, for a drive that starts over. */
  restart(): void {
    const origin = this.origin;
    if (!origin || !this.placements.length) {
      return;
    }
    this.clearBodies();
    this.accumulator = 0;
    this.poses = this.placements.map((placement) =>
      placementPose(origin.lat, origin.lon, placement),
    );
    if (this.world) {
      this.spawnBodies();
    } else if (!this.disposed) {
      this.spawnQueued = true;
    }
  }

  /** Forget the course entirely: a new street, or a drive that ended. */
  reset(): void {
    this.spawnQueued = false;
    this.clearBodies();
    this.origin = null;
    this.placements = [];
    this.poses = [];
    this.accumulator = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
    this.world?.free();
    this.world = null;
    this.rapier = null;
  }

  /** Every prop's pose, in the order the course was laid out. */
  posesNow(): readonly SandboxPose[] {
    return this.poses;
  }

  /** Whether anything is still moving, so a caller can skip the work. */
  active(): boolean {
    if (!this.world || !this.bodies.length) {
      return false;
    }
    return this.bodies.some((rec) => !rec.body.isSleeping());
  }

  /**
   * Push every prop the car's nose has reached.
   *
   * A prop is pushed along the car's heading to a share of the car's speed
   * (`SANDBOX_BODY.transfer`) and lifted slightly, with the push applied above
   * its centre so it topples forward. A prop already moving with the car is left
   * alone: that is what stops a repeated hit on each frame a heavy barrier stays
   * inside the bumper's reach from turning it into a pinball.
   */
  knock(
    point: { lat: number; lon: number },
    mph: number,
    headingDeg: number,
    onHit?: (kind: SandboxKind) => void,
  ): boolean {
    if (!this.world || !this.origin || !this.bodies.length) {
      return false;
    }
    const speed = Math.max(0, Number.isFinite(mph) ? mph : 0) * MPH_TO_MPS;
    if (!(speed > 0.5)) {
      return false;
    }
    const car = toLocal(this.origin.lat, this.origin.lon, point.lat, point.lon);
    const heading = ((Number.isFinite(headingDeg) ? headingDeg : 0) * Math.PI) / 180;
    const dirEast = Math.sin(heading);
    const dirNorth = Math.cos(heading);
    let strongest = 0;
    let hit: SandboxKind | undefined;
    for (const rec of this.bodies) {
      const shape = SANDBOX_BODY[rec.kind];
      const pos = rec.body.translation();
      const dx = pos.x - car.eastM;
      const dz = pos.z - car.northM;
      if (pos.y > 1.5 + shape.half[1] || Math.hypot(dx, dz) > SANDBOX.hitReachM + rec.radiusM) {
        continue;
      }
      const vel = rec.body.linvel();
      const along = vel.x * dirEast + vel.z * dirNorth;
      const target = speed * shape.transfer;
      if (along >= target) {
        continue;
      }
      const push = shape.mass * (target - along);
      const lift = shape.mass * Math.min(8, speed * shape.hop + 0.5);
      // Off-centre hits spin props away from the bumper.
      const side = Math.max(-1, Math.min(1, dx * dirNorth - dz * dirEast));
      const arm = shape.half[0] * side * 0.45;
      rec.body.wakeUp();
      rec.body.applyImpulseAtPoint(
        { x: dirEast * push, y: lift, z: dirNorth * push },
        { x: pos.x - arm * dirNorth, y: pos.y + shape.half[1] * TOPPLE_AT, z: pos.z + arm * dirEast },
        true,
      );
      if (push > strongest) {
        strongest = push;
        hit = rec.kind;
      }
    }
    if (hit) onHit?.(hit);
    return !!hit;
  }

  /**
   * Advance the shared world and report every body's new pose.
   *
   * Returns `null` when no step ran (nothing awake, or a zero frame), so a
   * caller knows not to repaint. Sleeping bodies are not integrated by Rapier,
   * which is what makes a street of resting props free after the first second.
   */
  step(dtSec: number): readonly SandboxPose[] | null {
    if (!this.world || !this.bodies.length || !this.active()) {
      return null;
    }
    const dt = Number.isFinite(dtSec) ? Math.min(MAX_STEP_SEC, Math.max(0, dtSec)) : 0;
    if (dt <= 0) {
      return null;
    }
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= FIXED_STEP && steps < MAX_STEPS) {
      this.world.step();
      this.accumulator -= FIXED_STEP;
      steps += 1;
    }
    if (!steps) {
      return null;
    }
    this.poses = this.currentPoses();
    return this.poses;
  }

  private currentPoses(): SandboxPose[] {
    const origin = this.origin;
    if (!origin) {
      return [];
    }
    const out: SandboxPose[] = [];
    for (const rec of this.bodies) {
      const pos = rec.body.translation();
      const rot = rec.body.rotation();
      const point = fromLocal(origin.lat, origin.lon, pos.x, pos.z);
      out.push({
        id: rec.id,
        kind: rec.kind,
        lat: point.lat,
        lon: point.lon,
        eastM: pos.x,
        northM: pos.z,
        upM: pos.y,
        rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
      });
    }
    // Keep the course's order even if a body has not spawned yet.
    if (out.length === this.placements.length) {
      return out;
    }
    const byId = new Map(out.map((pose) => [pose.id, pose]));
    return this.placements
      .map((placement) => byId.get(placement.id))
      .filter((pose): pose is SandboxPose => !!pose);
  }

  private spawnBodies(): void {
    const world = this.world;
    const rapier = this.rapier;
    const origin = this.origin;
    if (!world || !rapier || !origin) {
      return;
    }
    for (const placement of this.placements) {
      const local = toLocal(origin.lat, origin.lon, placement.lat, placement.lon);
      const shape = SANDBOX_BODY[placement.kind];
      const lift = Number.isFinite(placement.liftM) ? placement.liftM : 0;
      const halfTurn = (((Number.isFinite(placement.headingDeg) ? placement.headingDeg : 0) * Math.PI) / 180) / 2;
      const body = world.createRigidBody(
        rapier.RigidBodyDesc.dynamic()
          .setTranslation(local.eastM, shape.half[1] + lift, local.northM)
          .setRotation({ x: 0, y: Math.sin(halfTurn), z: 0, w: Math.cos(halfTurn) })
          .setLinearDamping(0.12)
          .setAngularDamping(0.35)
          .setCcdEnabled(true)
          .setCanSleep(true),
      );
      world.createCollider(
        (placement.kind === 'barrel'
          ? rapier.ColliderDesc.cylinder(shape.half[1], shape.half[0])
          : rapier.ColliderDesc.cuboid(shape.half[0], shape.half[1], shape.half[2]))
          .setMass(shape.mass)
          .setFriction(0.65)
          .setRestitution(0.2),
        body,
      );
      this.bodies.push({
        id: placement.id,
        kind: placement.kind,
        body,
        radiusM: Math.hypot(shape.half[0], shape.half[2]),
      });
    }
  }

  private clearBodies(): void {
    if (this.world) {
      for (const rec of this.bodies) {
        try {
          this.world.removeRigidBody(rec.body);
        } catch {
          // A world torn down with its map cannot remove anything.
        }
      }
    }
    this.bodies.length = 0;
  }
}
