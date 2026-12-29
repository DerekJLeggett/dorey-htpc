/**
 * The drive page's own rigid bodies: a street prop the car has just hit.
 *
 * Why a physics engine is HERE and not under the paintballs: a hit that scores
 * has to be decided where the score is, and that is the Rust room — one
 * authoritative simulation per room, which no browser can join. A prop knocked
 * off the pavement scores nothing, affects nobody else's game and is watched by
 * one screen, so it is exactly the thing a page may simulate for itself.
 *
 * Rapier (`@dimforge/rapier3d-compat`) drives the world. The compat build
 * embeds its WebAssembly module, so the app does not need a separate WASM fetch
 * or special bundler rules, and it is loaded lazily when the drive page first
 * needs physics. The physics this page needs is a handful of boxes, one ground
 * body and gravity; if the day comes that a car must ROLL, the room still owns
 * the race and this module grows a body for the car.
 *
 * The world runs in metres on a local tangent plane (x east, y up, z north) and
 * the answer comes back as lat/lon at the prop's own origin, so the map layer
 * never sees a physics coordinate. Kept out of the component because jsdom has
 * no WebGL and this needs none: the bodies, the throw and the settle are data a
 * unit test can check, while the component owns the source that draws them.
 */
import { loadRapier } from './rapier';
import type { RigidBody, World } from '@dimforge/rapier3d-compat';

import type { StreetFurniture, StreetFurnitureKind } from '../../services/city-drive.util';

/** The dynamic module shape returned by the lazy import. */
type RapierModule = typeof import('@dimforge/rapier3d-compat');

/** Metres in a degree of latitude, which is close to constant everywhere. */
const METRES_PER_DEGREE_LAT = 111_320;

/**
 * One prop's body, in metres and kilos.
 *
 * A lamp is a long thin pole and a bench is a slab: the shape is what makes a
 * knock read as the object it was. Masses are ordered the way a person would
 * guess, so a hydrant flies further than a post box for the same hit.
 */
const PROP_BODY: Record<
  StreetFurnitureKind,
  { half: readonly [number, number, number]; mass: number }
> = {
  traffic_signals: { half: [0.18, 1.6, 0.18], mass: 40 },
  stop: { half: [0.05, 1.15, 0.05], mass: 9 },
  give_way: { half: [0.05, 1.15, 0.05], mass: 9 },
  crossing: { half: [0.06, 1.2, 0.06], mass: 9 },
  street_lamp: { half: [0.12, 3.1, 0.12], mass: 32 },
  tree: { half: [0.22, 2.2, 0.22], mass: 180 },
  bench: { half: [0.9, 0.45, 0.3], mass: 42 },
  bus_stop: { half: [0.65, 1.25, 0.2], mass: 90 },
  fire_hydrant: { half: [0.16, 0.4, 0.16], mass: 24 },
  waste_basket: { half: [0.26, 0.5, 0.26], mass: 8 },
  post_box: { half: [0.28, 0.62, 0.28], mass: 46 },
  // A planted stone box sits low and heavy: a car can shove it, not punt it.
  planter: { half: [0.95, 0.78, 0.95], mass: 260 },
};

/** One prop in the air (or just settled), as the map draws it. */
export interface PropFlight {
  id: string;
  kind: StreetFurnitureKind;
  lat: number;
  lon: number;
  /** 0 standing upright, 90 lying on its side — the sprite layer's rotation. */
  tiltDeg: number;
  /** True on the step it came to rest; it is not drawn again after that. */
  settled: boolean;
}

interface Flight {
  id: string;
  kind: StreetFurnitureKind;
  body: RigidBody;
  originLat: number;
  originLon: number;
  /** Seconds since the throw, so a body cannot "settle" on its first frame. */
  ageSec: number;
}

/** Physics is stepped on a fixed clock whatever the frame rate is. */
const FIXED_STEP = 1 / 60;
/** A frame longer than this is a stall, not a step: clamp it rather than tunnel. */
const MAX_STEP_SEC = 0.1;
/** A body must have been in the air this long before it may be called settled. */
const MIN_FLIGHT_SEC = 0.45;
/** Below these the body is resting; after that the sleep timer may put it to sleep. */
const REST_SPEED = 0.18;
const REST_SPIN = 0.35;

/**
 * A prop's throw, from the car's own momentum.
 *
 * The prop leaves at a little over half the car's speed and upward, so it
 * tumbles ahead of the bonnet instead of dropping at the kerb — and a fast hit
 * throws it further, which is the whole reason to have a body.
 */
export interface KnockInput {
  prop: StreetFurniture;
  /** The car's speed at the knock, in mph — the page's own unit. */
  mph: number;
  /** The car's heading, degrees clockwise from north. */
  bearingDeg: number;
}

export function localToLatLon(
  lat: number,
  lon: number,
  eastM: number,
  northM: number,
): { lat: number; lon: number } {
  const scale = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  return {
    lat: lat + northM / METRES_PER_DEGREE_LAT,
    lon: lon + eastM / (METRES_PER_DEGREE_LAT * scale),
  };
}

/**
 * How far over a body has turned, in degrees, from its own quaternion.
 *
 * The local up axis (0, 1, 0) rotated by the body's rotation has a y component
 * of `1 - 2(x² + z²)`; the angle between that and world up is the tilt. A sprite
 * layer rotates in the screen plane, so one angle is all it can take — and a
 * fallen lamp is what that angle has to say.
 */
export function tiltDegrees(quaternion: {
  x: number;
  y: number;
  z: number;
  w: number;
}): number {
  const upY = 1 - 2 * (quaternion.x * quaternion.x + quaternion.z * quaternion.z);
  const angle = Math.acos(Math.min(1, Math.max(-1, upY)));
  return (angle * 180) / Math.PI;
}

export class PropPhysics {
  private rapier: RapierModule | null = null;
  private world: World | null = null;
  private readonly flights = new Map<string, Flight>();
  private readonly pending: KnockInput[] = [];
  private readonly initPromise: Promise<void>;
  private accumulator = 0;
  private disposed = false;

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
        .setFriction(0.55)
        .setRestitution(0.18),
      ground,
    );
    this.rapier = rapier;
    this.world = world;
    const queued = this.pending.splice(0);
    for (const input of queued) {
      this.spawnBody(input);
    }
  }

  /**
   * Throw one prop, once.
   *
   * A prop already in the air is left alone: `knockedProp` skips a prop it has
   * already reported, and a second body for one id would be two sprites.
   */
  knock(input: KnockInput): void {
    const speed = Math.max(0, Number.isFinite(input.mph) ? input.mph : 0) * 0.44704;
    if (!(speed > 0) || this.flights.has(input.prop.id)) {
      return;
    }
    if (this.pending.some((queued) => queued.prop.id === input.prop.id)) {
      return;
    }
    if (!this.world) {
      if (!this.disposed) {
        this.pending.push(input);
      }
      return;
    }
    this.spawnBody(input);
  }

  private spawnBody(input: KnockInput): void {
    if (!this.rapier || !this.world || this.flights.has(input.prop.id)) {
      return;
    }
    const { prop, bearingDeg } = input;
    const speed = Math.max(0, Number.isFinite(input.mph) ? input.mph : 0) * 0.44704;
    if (!(speed > 0)) {
      return;
    }
    const shape = PROP_BODY[prop.kind] ?? PROP_BODY.waste_basket;
    const heading = ((Number.isFinite(bearingDeg) ? bearingDeg : 0) * Math.PI) / 180;
    const east = Math.sin(heading);
    const north = Math.cos(heading);
    const throwSpeed = speed * 0.55;
    const up = Math.max(0.8, Math.min(6, speed * 0.22));
    // It tips over AWAY from the bonnet: the axis is horizontal and square to
    // the way the car was going, and the spin is capped so a lamp does not
    // become a propeller at 120 mph.
    const spin = Math.min(7, 1.4 + speed * 0.35);

    const body = this.world.createRigidBody(
      this.rapier.RigidBodyDesc.dynamic()
        .setTranslation(0, shape.half[1], 0)
        .setLinvel(east * throwSpeed, up, north * throwSpeed)
        .setAngvel({ x: north * spin, y: 0, z: -east * spin })
        .setLinearDamping(0.08)
        .setAngularDamping(0.18)
        .setCanSleep(true),
    );
    this.world.createCollider(
      this.rapier.ColliderDesc.cuboid(shape.half[0], shape.half[1], shape.half[2])
        .setMass(shape.mass)
        .setFriction(0.55)
        .setRestitution(0.18),
      body,
    );
    this.flights.set(prop.id, {
      id: prop.id,
      kind: prop.kind,
      body,
      originLat: prop.lat,
      originLon: prop.lon,
      ageSec: 0,
    });
  }

  /** Whether anything is still moving, so a caller can skip the work. */
  anyFlying(): boolean {
    return this.flights.size > 0 || this.pending.length > 0;
  }

  /**
   * Advance the world and report every body still in the air.
   *
   * A settled body is reported ONCE with `settled: true` and then dropped: the
   * caller parks its final pose, so a street of knocked props costs nothing
   * after the second it took them to fall.
   */
  step(dtSec: number): PropFlight[] {
    const dt = Number.isFinite(dtSec) ? Math.min(MAX_STEP_SEC, Math.max(0, dtSec)) : 0;
    if (!this.world || !this.rapier || !this.flights.size || dt <= 0) {
      return [];
    }
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= FIXED_STEP && steps < 4) {
      this.world.step();
      this.accumulator -= FIXED_STEP;
      steps += 1;
    }
    if (!steps) {
      return [];
    }
    const out: PropFlight[] = [];
    for (const flight of [...this.flights.values()]) {
      flight.ageSec += steps * FIXED_STEP;
      const { body } = flight;
      const lin = body.linvel();
      const ang = body.angvel();
      const linSq = lin.x * lin.x + lin.y * lin.y + lin.z * lin.z;
      const angSq = ang.x * ang.x + ang.y * ang.y + ang.z * ang.z;
      const resting =
        flight.ageSec >= MIN_FLIGHT_SEC &&
        (body.isSleeping() ||
          (linSq < REST_SPEED * REST_SPEED && angSq < REST_SPIN * REST_SPIN));
      const pos = body.translation();
      const quat = body.rotation();
      const point = localToLatLon(
        flight.originLat,
        flight.originLon,
        pos.x,
        pos.z,
      );
      out.push({
        id: flight.id,
        kind: flight.kind,
        lat: point.lat,
        lon: point.lon,
        tiltDeg: tiltDegrees(quat),
        settled: resting,
      });
      if (resting) {
        this.world.removeRigidBody(body);
        this.flights.delete(flight.id);
      }
    }
    return out;
  }

  /** A new street: every body goes, and the ground stays for the next one. */
  reset(): void {
    this.pending.length = 0;
    if (this.world) {
      for (const flight of this.flights.values()) {
        this.world.removeRigidBody(flight.body);
      }
    }
    this.flights.clear();
    this.accumulator = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}
