/**
 * The drive page's own rigid bodies: a street prop the car has just hit.
 *
 * Why a physics engine is HERE and not under the paintballs: a hit that scores
 * has to be decided where the score is, and that is the Rust room — one
 * authoritative simulation per room, which no browser can join. A prop knocked
 * off the pavement scores nothing, affects nobody else's game and is watched by
 * one screen, so it is exactly the thing a page may simulate for itself.
 *
 * cannon-es rather than ammo.js (the engine the first request named), for three
 * measured reasons: it is **773 KB against ammojs-typed's 3.47 MB** (`npm view`),
 * it is plain ESM with no WASM heap to fetch and instantiate before the first
 * frame, and `ammo.js`'s last npm release is 0.0.10 with an unmaintained typed
 * wrapper. The physics this page needs is a handful of boxes, one plane and
 * gravity; if the day comes that a car must ROLL, the room still owns the race
 * and this module grows a body for the car.
 *
 * The world runs in metres on a local tangent plane (x east, y up, z north) and
 * the answer comes back as lat/lon at the prop's own origin, so the map layer
 * never sees a physics coordinate. Kept out of the component because jsdom has
 * no WebGL and this needs none: the bodies, the throw and the settle are data a
 * unit test can check, while the component owns the source that draws them.
 */
import * as CANNON from 'cannon-es';

import type { StreetFurniture, StreetFurnitureKind } from '../../services/city-drive.util';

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
  body: CANNON.Body;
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
/** Below these the body is resting; the engine's own sleep does the rest. */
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
  private readonly world: CANNON.World;
  private readonly ground: CANNON.Body;
  private readonly material: CANNON.Material;
  private readonly flights = new Map<string, Flight>();
  private accumulator = 0;

  constructor() {
    this.world = new CANNON.World({ gravity: new CANNON.Vec3(0, -9.82, 0) });
    this.world.allowSleep = true;
    this.material = new CANNON.Material('street-prop');
    const groundMaterial = new CANNON.Material('street');
    this.world.addContactMaterial(
      new CANNON.ContactMaterial(this.material, groundMaterial, {
        friction: 0.55,
        restitution: 0.18,
      }),
    );
    this.ground = new CANNON.Body({
      mass: 0,
      material: groundMaterial,
      shape: new CANNON.Plane(),
    });
    // A plane faces +z by default, so it is turned to face +y: up.
    this.ground.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
    this.world.addBody(this.ground);
  }

  /**
   * Throw one prop, once.
   *
   * A prop already in the air is left alone: `knockedProp` skips a prop it has
   * already reported, and a second body for one id would be two sprites.
   */
  knock(input: KnockInput): void {
    const { prop, mph, bearingDeg } = input;
    if (this.flights.has(prop.id)) {
      return;
    }
    const shape = PROP_BODY[prop.kind] ?? PROP_BODY.waste_basket;
    const body = new CANNON.Body({
      mass: shape.mass,
      material: this.material,
      shape: new CANNON.Box(new CANNON.Vec3(shape.half[0], shape.half[1], shape.half[2])),
      // The body's centre is its own middle, and the sprite stands on the
      // ground at the prop's base.
      position: new CANNON.Vec3(0, shape.half[1], 0),
    });
    body.allowSleep = true;
    body.sleepSpeedLimit = REST_SPEED;
    body.sleepTimeLimit = 0.4;
    const speed = Math.max(0, Number.isFinite(mph) ? mph : 0) * 0.44704;
    if (!(speed > 0)) {
      // A car that is not moving cannot throw a prop: a body with no momentum
      // but the throw's own lift would hop off the kerb on its own.
      return;
    }
    const heading = ((Number.isFinite(bearingDeg) ? bearingDeg : 0) * Math.PI) / 180;
    const east = Math.sin(heading);
    const north = Math.cos(heading);
    const throwSpeed = speed * 0.55;
    const up = Math.max(0.8, Math.min(6, speed * 0.22));
    body.velocity.set(east * throwSpeed, up, north * throwSpeed);
    // It tips over AWAY from the bonnet: the axis is horizontal and square to
    // the way the car was going, and the spin is capped so a lamp does not
    // become a propeller at 120 mph.
    const spin = Math.min(7, 1.4 + speed * 0.35);
    body.angularVelocity.set(north * spin, 0, -east * spin);
    this.world.addBody(body);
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
    return this.flights.size > 0;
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
    if (!this.flights.size || dt <= 0) {
      return [];
    }
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= FIXED_STEP && steps < 4) {
      this.world.step(FIXED_STEP);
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
      const resting =
        flight.ageSec >= MIN_FLIGHT_SEC &&
        (body.sleepState === CANNON.Body.SLEEPING ||
          (body.velocity.lengthSquared() < REST_SPEED * REST_SPEED &&
            body.angularVelocity.lengthSquared() < REST_SPIN * REST_SPIN));
      const point = localToLatLon(
        flight.originLat,
        flight.originLon,
        body.position.x,
        body.position.z,
      );
      out.push({
        id: flight.id,
        kind: flight.kind,
        lat: point.lat,
        lon: point.lon,
        tiltDeg: tiltDegrees(body.quaternion),
        settled: resting,
      });
      if (resting) {
        this.world.removeBody(body);
        this.flights.delete(flight.id);
      }
    }
    return out;
  }

  /** A new street: every body goes, and the ground stays for the next one. */
  reset(): void {
    for (const flight of this.flights.values()) {
      this.world.removeBody(flight.body);
    }
    this.flights.clear();
    this.accumulator = 0;
  }

  dispose(): void {
    this.reset();
  }
}
