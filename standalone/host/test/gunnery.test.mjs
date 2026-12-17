/**
 * Fire control: shoot where the target WILL BE, not where it is.
 *
 * The old room led a car's aim assist a little, but the ball itself ignored the
 * speed of the muzzle it left, and every boss fired at the target's current
 * shadow. These tests pin the two facts that make gunnery right: the solver
 * carries BOTH velocities, and the ball inherits its shooter's motion.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ARIZONA_ID,
  ARIZONA_LAT,
  ARIZONA_LON,
  GODZILLA_ID,
  HIT_DAMAGE,
  PHOENIX_BALLS_PER_VOLLEY,
  SHOT_GRAVITY_MPS2,
  SHOT_SPEED_MPS,
  TICK_MS,
  bearingTo,
  bossVelocity,
  createRoom,
  distanceM,
  enter,
  firingSolution,
  offset,
  playerVelocity,
  stepArizona,
  stepPhoenix,
  stepRoom,
  applyInput,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/** Where a solved ball is after `seconds`, in the solver's local metres. */
function flightEnd(solution, fromAltitude = 0) {
  const steps = 800;
  const dt = solution.seconds / steps;
  let east = 0;
  let north = 0;
  let altitude = fromAltitude;
  let up = solution.up;
  for (let index = 0; index < steps; index += 1) {
    east += solution.east * dt;
    north += solution.north * dt;
    altitude += up * dt - 0.5 * SHOT_GRAVITY_MPS2 * dt * dt;
    up -= SHOT_GRAVITY_MPS2 * dt;
  }
  return { east, north, altitude };
}

test('a stationary shot is the flat arc the old solver named', () => {
  const solution = firingSolution({ dx: 25, dy: 0, dz: 0 });
  assert.ok(solution);
  assert.ok(Math.abs(solution.headingDeg - 90) < 1e-9, `heading ${solution.headingDeg}`);
  assert.ok(Math.abs(solution.pitchDeg) < 12, `pitch ${solution.pitchDeg}`);
  const end = flightEnd(solution);
  assert.ok(Math.abs(end.east - 25) < 0.02, `arrived ${end.east.toFixed(3)} m east`);
  assert.ok(Math.abs(end.north) < 0.02);
  assert.ok(Math.abs(end.altitude) < 0.02);
});

test('a crossing target is led by its own speed', () => {
  // 20 m north, running east at 20 m/s. The barrel must point north-EAST.
  const solution = firingSolution({ dx: 0, dy: 20, targetEast: 20 });
  assert.ok(solution, 'a crossing car is a solvable shot');
  assert.ok(solution.headingDeg > 10, `lead heading ${solution.headingDeg.toFixed(1)}°`);
  const end = flightEnd(solution);
  const targetEast = 20 * solution.seconds;
  const miss = Math.hypot(end.east - targetEast, end.north - 20, end.altitude);
  assert.ok(miss < 0.05, `the ball missed the future car by ${miss.toFixed(3)} m`);
});

test('a moving shooter fires a ball that carries its own velocity', () => {
  // The muzzle is running east at 25 m/s at a target due north. The barrel has
  // to aim WEST of north so the ball's inherited eastward motion cancels.
  const solution = firingSolution({ dx: 0, dy: 20, shooterEast: 25 });
  assert.ok(solution, 'a 60 m/s ball can cancel 25 m/s sideways');
  assert.ok(
    solution.headingDeg > 270 && solution.headingDeg < 360,
    `the barrel aims west of north (${solution.headingDeg.toFixed(1)}°)`,
  );
  // The ground velocity, not the barrel, is what reaches the target: it has
  // almost no eastward component left.
  assert.ok(Math.abs(solution.east) < 0.01, `ground east ${solution.east.toFixed(3)}`);
  const end = flightEnd(solution);
  assert.ok(Math.abs(end.north - 20) < 0.05, `arrived ${end.north.toFixed(3)} m north`);
});

test('both velocities enter one intercept, and the ball still arrives', () => {
  // Shooter running north at 20 m/s; target 30 m north and crossing east at
  // 15 m/s. The relative closing speed is what the solver prices.
  const solution = firingSolution({
    dx: 0,
    dy: 30,
    targetEast: 15,
    shooterNorth: 20,
  });
  assert.ok(solution);
  const end = flightEnd(solution);
  // The target is STATIONARY north of the muzzle's starting point; the shooter
  // is the one running. Its velocity must cancel inside the ball, not move the
  // point the ball has to reach.
  const futureEast = 15 * solution.seconds;
  const futureNorth = 30;
  const miss = Math.hypot(end.east - futureEast, end.north - futureNorth, end.altitude);
  assert.ok(miss < 0.05, `the ball missed the intercept by ${miss.toFixed(3)} m`);
});

test('a target the ball cannot catch has no solution', () => {
  assert.equal(
    firingSolution({ dx: 200, dy: 0, speed: 60, maxSeconds: 1 }),
    null,
    '200 m in a one-second ball',
  );
  assert.equal(
    firingSolution({ dx: 0, dy: 0, speed: SHOT_SPEED_MPS }),
    null,
    'a zero-range shot has no bearing',
  );
  // Running away faster than the ball can close.
  assert.equal(
    firingSolution({ dx: 100, dy: 0, targetEast: 120, speed: 60, maxSeconds: 3 }),
    null,
  );
});

test('a player velocity is the travel the room really takes', () => {
  const east = playerVelocity({
    player: { speedMph: 100, bearing: 90, altitude: 0, mode: 'drive' },
    steer: 0,
    hopMps: 0,
  });
  assert.ok(Math.abs(east.east - 44.704) < 1e-6, `100 mph east ${east.east}`);
  assert.ok(Math.abs(east.north) < 1e-9);

  // A car carrying full slip travels OUTSIDE its nose, not along it.
  const live = {
    player: { speedMph: 90, bearing: 90, altitude: 0, mode: 'drive' },
    steer: 1,
    hopMps: 0,
  };
  const slipped = playerVelocity(live);
  const travel = (Math.atan2(slipped.east, slipped.north) * 180) / Math.PI;
  assert.ok(Math.abs(((travel + 360) % 360) - 70) < 0.5, `travel ${travel.toFixed(1)}°`);
});

test('the bird climbs and the walker walks, as one velocity each', () => {
  const room = createRoom();
  room.boss = 'godzilla';
  room.phoenix.state = 'aloft';
  room.phoenix.phase = 'walk';
  room.phoenix.travel = 90;
  room.phoenix.bearing = 0;
  const walker = bossVelocity(room);
  assert.ok(Math.abs(walker.east - 18) < 1e-6, 'a kaiju walks east when it travels east');
  assert.ok(Math.abs(walker.north) < 1e-6);

  room.boss = 'phoenix';
  room.phoenix.phase = 'dive';
  room.phoenix.travel = 0;
  room.phoenix.climbMps = -14;
  const dive = bossVelocity(room);
  assert.ok(Math.abs(dive.north - 34) < 1e-6, 'the dive is 34 m/s north');
  assert.ok(Math.abs(dive.up + 14) < 1e-6, 'and 14 m/s down');
});

test('the roof turret leads a car crossing its line, and the paint lands', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'Ace', route: routeOf(3) }, 1_000);
  const shooter = room.players.get(entered.id);
  shooter.player.lat = 33.45;
  shooter.player.lon = -112.07;
  shooter.player.bearing = 0;
  shooter.player.altitude = 0;

  const [lat, lon] = offset(33.45, -112.07, 25, 90);
  const crossed = enter(room, { name: 'Cross', route: routeOf(3) }, 1_000);
  const target = room.players.get(crossed.id);
  target.player.lat = lat;
  target.player.lon = lon;
  target.player.bearing = 0;
  target.player.speedMph = 30;
  target.player.altitude = 0;

  applyInput(room, shooter.player.id, { kind: 'input', seq: 1, auto: true }, 1_000);
  applyInput(room, target.player.id, { kind: 'input', seq: 1, throttle: true }, 1_000);

  let shot = null;
  for (let step = 0; step < 60 && !shot; step += 1) {
    stepRoom(room, 1_000 + step * TICK_MS);
    shot = room.shots.find((ball) => ball.shooter === shooter.player.id) ?? null;
  }
  assert.ok(shot, 'the auto turret should fire at the crossing car');
  // The ball is aimed ahead of the car's current bearing: north of it.
  const heading = (Math.atan2(shot.east, shot.north) * 180) / Math.PI;
  assert.ok(
    ((heading % 360) + 360) % 360 > 20,
    `the ball should lead north of due east (heading ${heading.toFixed(1)}°)`,
  );

  for (let step = 0; step < 50 && target.player.health === 100; step += 1) {
    stepRoom(room, 2_000 + step * TICK_MS);
  }
  assert.equal(
    target.player.health,
    100 - HIT_DAMAGE,
    'the led ball reached the moving car',
  );
});

test('a battleship shell is solved for a car crossing 300 m of water', () => {
  const room = createRoom();
  enter(
    room,
    {
      name: 'Boat',
      route: [
        { lat: 33.4332, lon: -111.94 },
        { lat: 33.4332, lon: -111.93 },
      ],
    },
    1_000,
  );
  assert.equal(room.arizona.active, true, 'the lake street arms her guns');

  const entered = room.players.get([...room.players.keys()][0]);
  const [lat, lon] = offset(ARIZONA_LAT, ARIZONA_LON, 300, 100);
  entered.player.lat = lat;
  entered.player.lon = lon;
  entered.player.altitude = 0;
  entered.player.bearing = 0;
  entered.player.speedMph = 30;

  let shell = null;
  for (let step = 0; step < 260 && !shell; step += 1) {
    room.tick += 1;
    stepArizona(room, TICK_MS / 1000);
    shell = room.shots.find((ball) => ball.shooter === ARIZONA_ID) ?? null;
  }
  assert.ok(shell, 'a turret should take the car under fire');
  assert.ok(shell.rangeM > 0 && shell.lifeTicks > 0, 'the shell carries its own budget');

  // Fly the shell exactly as `stepShots` does, against where the car will be.
  const speed = Math.hypot(shell.east, shell.north);
  const heading = (Math.atan2(shell.east, shell.north) * 180) / Math.PI;
  let ballLat = shell.lat;
  let ballLon = shell.lon;
  let altitude = shell.altitude;
  let up = shell.up;
  const dt = TICK_MS / 1000;
  const targetMps = entered.player.speedMph * 0.44704;
  let closest = Infinity;
  for (let step = 1; step <= shell.lifeTicks; step += 1) {
    [ballLat, ballLon] = offset(ballLat, ballLon, speed * dt, heading);
    altitude += up * dt - 0.5 * SHOT_GRAVITY_MPS2 * dt * dt;
    up -= SHOT_GRAVITY_MPS2 * dt;
    const seconds = step * dt;
    const [aimLat, aimLon] = offset(lat, lon, targetMps * seconds, 0);
    const body = distanceM(ballLat, ballLon, aimLat, aimLon);
    closest = Math.min(closest, Math.hypot(body, altitude - 1));
  }
  assert.ok(
    closest < 3.2,
    `the shell should pass through the car's body (closest ${closest.toFixed(2)} m)`,
  );
  // And the muzzle's bearing is AHEAD of the car's current bearing: a shell
  // fired at the shadow would trail a 30 mph crossing by tens of metres.
  const firedAt = bearingTo(shell.lat, shell.lon, lat, lon);
  assert.ok(
    Math.abs(((heading - firedAt + 540) % 360) - 180) > 2,
    `the barrel should lead (shell ${heading.toFixed(1)}°, car ${firedAt.toFixed(1)}°)`,
  );
});

test('a walking boss spits the middle of its fan ahead of a crossing car', () => {
  const room = createRoom();
  enter(
    room,
    { name: 'Target', route: routeOf(30, 35.6595, 139.7005) },
    1_000,
  );
  room.boss = GODZILLA_ID;
  const phoenix = room.phoenix;
  phoenix.state = 'aloft';
  phoenix.phase = 'walk';
  phoenix.altitude = 0;
  phoenix.lat = 35.6595;
  phoenix.lon = 139.7005;
  phoenix.bearing = 0;
  phoenix.travel = 0;
  phoenix.lastVolleyTick = room.tick - 100;

  const target = room.players.get([...room.players.keys()][0]);
  const [lat, lon] = offset(phoenix.lat, phoenix.lon, 30, 0);
  target.player.lat = lat;
  target.player.lon = lon;
  target.player.altitude = 0;
  target.player.bearing = 90;
  target.player.speedMph = 30;

  stepPhoenix(room, TICK_MS / 1000);
  const balls = room.shots.filter((ball) => ball.shooter === GODZILLA_ID);
  assert.equal(balls.length, PHOENIX_BALLS_PER_VOLLEY, 'the walker emptied its throat');
  const centre = balls[(PHOENIX_BALLS_PER_VOLLEY - 1) / 2];
  const heading = (Math.atan2(centre.east, centre.north) * 180) / Math.PI;
  const current = bearingTo(phoenix.lat, phoenix.lon, lat, lon);
  assert.ok(
    ((heading - current + 540) % 360) - 180 > 4,
    `the fan's middle leads east of the car (shot ${heading.toFixed(1)}°, car ${current.toFixed(1)}°)`,
  );
});
