/**
 * The roof turret: an omnidirectional gun with its own radar.
 *
 * The interesting failures are the ones that look fine on screen — a barrel that
 * teleports to a new bearing, a lock that flickers between two cars, a radar
 * that empties the gun at something it cannot reach — so each of those is a
 * test rather than a tuning note.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUTO_FIRE_CONE_DEG,
  AUTO_RANGE_M,
  HIT_DAMAGE,
  PHOENIX_MAX_HEALTH,
  SHOT_RANGE_M,
  TICK_MS,
  angleDelta,
  applyInput,
  bearingTo,
  createRoom,
  distanceM,
  enter,
  offset,
  snapshot,
  stepRoom,
  turnToward,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/** A car seated at a chosen point and heading, whatever its join route. */
function seat(room, name, lat, lon, bearing) {
  const entered = enter(room, { name, route: routeOf(3) }, 1_000);
  assert.ok(entered, 'the room should seat a player');
  const live = room.players.get(entered.id);
  live.player.lat = lat;
  live.player.lon = lon;
  live.player.bearing = bearing;
  return { id: entered.id, live };
}

/** One input frame for a car, with a fresh sequence number. */
function drive(room, id, fields = {}, now = 1_000) {
  const live = room.players.get(id);
  applyInput(room, id, { kind: 'input', seq: live.input.seq + 1, ...fields }, now);
}

/** Step `count` ticks, moving the room's clock as a host would. */
function run(room, count, fromMs = 1_000) {
  for (let step = 0; step < count; step += 1) {
    stepRoom(room, fromMs + step * TICK_MS);
  }
}

/**
 * Step until a ball is on the wire, and hand it back.
 *
 * The trigger is the thing under test, and a ball lives for 1.5 s: a test that
 * steps a fixed number of ticks and then looks reads the UNDER after the ball
 * has already landed and left the wire.
 */
function untilShot(room, fromMs = 1_050, limit = 120) {
  for (let step = 0; step < limit; step += 1) {
    stepRoom(room, fromMs + step * TICK_MS);
    if (room.shots.length) {
      return room.shots[0];
    }
  }
  return null;
}

/** The turret's bearing, as the room publishes it. */
function turretOf(room, id) {
  return room.players.get(id).turret;
}

test('the turret swings on its shortest way round, and never the long way', () => {
  assert.equal(turnToward(0, 90, 10), 10);
  assert.equal(turnToward(90, 0, 1000), 0);
  // 359 → 1 is two degrees, not 358.
  assert.equal(turnToward(359, 1, 10), 1);
  assert.equal(turnToward(1, 359, 10), 359);
  // Exactly opposite is a tie, and `turnToward` resolves it the same way every
  // time rather than by floating point: one degree either side of it is not a
  // tie, and both of those are the short way.
  assert.equal(turnToward(0, 179, 45), 45);
  assert.equal(turnToward(0, 181, 45), 315);
});

test('the turret turns on its own: the car faces north, the ball goes east', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [targetLat, targetLon] = offset(33.45, -112.07, 25, 90);
  const target = seat(room, 'Target', targetLat, targetLon, 270);

  drive(room, shooter.id, { aim: 90 });
  stepRoom(room, 1_000);
  const first = turretOf(room, shooter.id);
  assert.ok(first > 0 && first < 90, `the barrel should be swinging (${first.toFixed(1)}°)`);
  assert.equal(room.players.get(shooter.id).player.bearing, 0, 'the car has not turned');

  run(room, 30, 1_050);
  assert.ok(Math.abs(turretOf(room, shooter.id) - 90) < 1, 'the barrel came onto the mount');
  assert.equal(room.shots.length, 0, 'and it has not fired without a trigger');

  drive(room, shooter.id, { aim: 90, fire: true }, 2_600);
  stepRoom(room, 2_600);
  const ball = room.shots[0];
  assert.ok(ball, 'the trigger fired');
  assert.ok(ball.east > 50, `the ball went east (${ball.east.toFixed(1)} m/s)`);
  assert.ok(Math.abs(ball.north) < 5, `not north, where the car is pointed (${ball.north.toFixed(1)})`);

  run(room, 12, 2_650);
  assert.equal(
    room.players.get(target.id).player.health,
    100 - HIT_DAMAGE,
    'a car beside the shooter is painted',
  );
});

test('auto fire locks, tracks and shoots a car in its view', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [targetLat, targetLon] = offset(33.45, -112.07, 25, 90);
  const target = seat(room, 'Target', targetLat, targetLon, 0);

  drive(room, shooter.id, { auto: true });
  stepRoom(room, 1_000);
  const live = room.players.get(shooter.id);
  assert.equal(live.lock, target.id, 'the radar holds the only contact');
  assert.equal(live.autoFire, false, 'the barrel is still swinging');
  assert.equal(room.shots.length, 0, 'no ball before the gun is on the target');

  const ball = untilShot(room);
  assert.ok(ball, 'the turret fired by itself, with no trigger');
  assert.equal(ball.shooter, shooter.id);
  assert.ok(ball.east > 50 && Math.abs(ball.north) < 6, 'along the barrel');
  // The trigger opens INSIDE the cone, not on a perfect bore sight: the ball is
  // gone a frame or two before the mount finishes its swing.
  assert.ok(
    Math.abs(turretOf(room, shooter.id) - 90) <= AUTO_FIRE_CONE_DEG + 0.5,
    'it fired with the barrel on the contact',
  );
  run(room, 3, 3_000);
  assert.ok(Math.abs(turretOf(room, shooter.id) - 90) < 1, 'and settles onto it');

  const row = snapshot(room).players.find((player) => player.id === shooter.id);
  assert.ok(Math.abs(row.turret - 90) < 2, 'the wire carries the barrel');
  assert.equal(row.lock, target.id, 'and the lock, for the page’s scope');

  for (let step = 0; step < 20 && room.players.get(target.id).player.health === 100; step += 1) {
    stepRoom(room, 6_000 + step * TICK_MS);
  }
  assert.equal(
    room.players.get(target.id).player.health,
    100 - HIT_DAMAGE,
    'the auto-fired ball arrived',
  );
});

test('the radar holds a contact it cannot reach, and never fires at it', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [farLat, farLon] = offset(33.45, -112.07, 90, 0);
  const target = seat(room, 'Target', farLat, farLon, 0);

  drive(room, shooter.id, { auto: true });
  run(room, 60, 1_000);
  const live = room.players.get(shooter.id);
  assert.ok(AUTO_RANGE_M > 90 && SHOT_RANGE_M < 90, 'the test spans both ranges');
  assert.equal(live.lock, target.id, 'it is on the scope');
  assert.equal(live.autoFire, false, 'but a 38 m ball cannot reach 90 m');
  assert.equal(room.shots.length, 0);

  // Drive the target into range and the same lock starts shooting.
  const [nearLat, nearLon] = offset(33.45, -112.07, 20, 0);
  room.players.get(target.id).player.lat = nearLat;
  room.players.get(target.id).player.lon = nearLon;
  assert.ok(untilShot(room, 4_000), 'the trigger opens once the contact is in reach');
});

test('the lock is kept while the contact is still on the scope', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [nearLat, nearLon] = offset(33.45, -112.07, 20, 0);
  const near = seat(room, 'Near', nearLat, nearLon, 0);
  const [farLat, farLon] = offset(33.45, -112.07, 18, 180);
  const far = seat(room, 'Far', farLat, farLon, 0);

  drive(room, shooter.id, { auto: true });
  stepRoom(room, 1_000);
  const first = room.players.get(shooter.id).lock;
  assert.ok(first === near.id || first === far.id, 'it locked one of them');
  // The other car is CLOSER now, but the lock is a decision the room keeps.
  room.players.get(far.id).player.lat = 33.45 + 10 / 111_320;
  room.players.get(far.id).player.lon = -112.07;
  run(room, 5, 1_050);
  assert.equal(room.players.get(shooter.id).lock, first, 'no flicker between contacts');
});

test('a car that never asks for a turret keeps the forward gun', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 270);
  drive(room, shooter.id, { fire: true });
  stepRoom(room, 1_000);
  assert.equal(turretOf(room, shooter.id), 270, 'the barrel is on the nose');
  const ball = room.shots[0];
  assert.ok(ball, 'the trigger fired');
  assert.ok(ball.east < -50, 'a west-facing car shoots west, as it always did');
});

test('auto fire aims UP at the street’s foe, not at its shadow', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  room.phoenix.state = 'aloft';
  room.phoenix.phase = 'climb';
  room.phoenix.altitude = 20;
  room.phoenix.huntAlt = 60;
  room.phoenix.lat = 33.45 + 25 / 111_320;
  room.phoenix.lon = -112.07;

  drive(room, shooter.id, { auto: true });
  const ball = untilShot(room);
  assert.equal(
    room.players.get(shooter.id).lock,
    'phoenix',
    'the bird is a contact too',
  );
  assert.ok(ball, 'the turret engaged the bird');
  assert.ok(ball.up > 10, `the shot climbs to it (${ball.up.toFixed(1)} m/s up)`);
  for (let step = 0; step < 20 && room.phoenix.health === PHOENIX_MAX_HEALTH; step += 1) {
    stepRoom(room, 6_000 + step * TICK_MS);
  }
  assert.ok(room.phoenix.health < PHOENIX_MAX_HEALTH, 'and the paint arrived at its height');
});

test('the radar does not lock a contact at another height', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const entered = enter(room, { name: 'Pilot', mode: 'fly', route: routeOf(3) }, 1_000);
  assert.ok(entered, 'the room should seat the pilot');
  const pilot = room.players.get(entered.id);
  pilot.player.lat = 33.45;
  pilot.player.lon = -112.07 + 30 / 111_320;
  // A plane overhead: on the scope's range, but not a ball's target.
  pilot.player.altitude = 70;

  drive(room, shooter.id, { auto: true });
  run(room, 20, 1_000);
  assert.equal(
    room.players.get(shooter.id).lock,
    null,
    '70 m up is not something a paintball can be solved to',
  );
  assert.equal(room.shots.length, 0);
});

test('the radar can be pointed at the street’s foe, or at the nearest car', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [carLat, carLon] = offset(33.45, -112.07, 20, 0);
  const car = seat(room, 'Traffic', carLat, carLon, 0);
  room.phoenix.state = 'aloft';
  room.phoenix.phase = 'climb';
  room.phoenix.altitude = 20;
  room.phoenix.huntAlt = 60;
  const [foeLat, foeLon] = offset(33.45, -112.07, 80, 90);
  room.phoenix.lat = foeLat;
  room.phoenix.lon = foeLon;

  drive(room, shooter.id, { auto: true });
  stepRoom(room, 1_000);
  assert.equal(room.players.get(shooter.id).lock, car.id, 'nearest by default');

  // Ask for the foe: the bird is farther away and wins anyway.
  drive(room, shooter.id, { auto: true, prefer: 'foe' }, 1_050);
  run(room, 8, 1_050);
  assert.equal(room.players.get(shooter.id).lock, 'phoenix');
  const wanted = bearingTo(33.45, -112.07, foeLat, foeLon);
  assert.ok(
    angleDelta(room.players.get(shooter.id).turret, wanted) < 2,
    'the barrel turned toward the bird',
  );

  // And back: a preference is what the driver asked for, not a permanent one.
  drive(room, shooter.id, { auto: true, prefer: 'near' }, 1_450);
  stepRoom(room, 1_450);
  assert.equal(room.players.get(shooter.id).lock, car.id);
});

test('a car lock gives way to the bird when the mode asks for the foe', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [carLat, carLon] = offset(33.45, -112.07, 20, 0);
  const car = seat(room, 'Traffic', carLat, carLon, 0);
  // Aloft, but 300 m down the road and off the scope.
  room.phoenix.state = 'aloft';
  room.phoenix.phase = 'climb';
  room.phoenix.altitude = 20;
  room.phoenix.huntAlt = 60;
  room.phoenix.lat = 33.45 + 300 / 111_320;
  room.phoenix.lon = -112.07;

  drive(room, shooter.id, { auto: true, prefer: 'foe' });
  stepRoom(room, 1_000);
  assert.equal(room.players.get(shooter.id).lock, car.id, 'the fallback is the traffic');

  // It flies into the ring: the preference takes over without a mode change.
  room.phoenix.lat = 33.45 + 60 / 111_320;
  stepRoom(room, 1_050);
  assert.equal(room.players.get(shooter.id).lock, 'phoenix');
});

test('the radar’s reach is a ring, and the barrel is not fired outside it', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [farLat, farLon] = offset(33.45, -112.07, AUTO_RANGE_M + 40, 0);
  seat(room, 'Ghost', farLat, farLon, 0);
  drive(room, shooter.id, { auto: true });
  run(room, 20, 1_000);
  const live = room.players.get(shooter.id);
  assert.equal(live.lock, null, 'nothing inside the ring');
  assert.equal(live.autoFire, false);
  assert.equal(room.shots.length, 0);
  assert.ok(
    Math.abs(live.turret - live.player.bearing) < 0.001,
    'an empty scope leaves the barrel home',
  );
});

test('the aim and the lock reach the page on the row it already draws', () => {
  const room = createRoom();
  const shooter = seat(room, 'Ace', 33.45, -112.07, 0);
  const [targetLat, targetLon] = offset(33.45, -112.07, 20, 90);
  const target = seat(room, 'Target', targetLat, targetLon, 0);
  drive(room, shooter.id, { auto: true });
  // Enough to come onto the contact and fire once, not enough to wreck it.
  run(room, 10, 1_000);
  const row = snapshot(room).players.find((player) => player.id === shooter.id);
  assert.equal(row.lock, target.id);
  assert.ok(
    Math.abs(row.turret - bearingTo(row.lat, row.lon, targetLat, targetLon)) < 2,
    'the barrel points at the lock',
  );
  assert.ok(distanceM(row.lat, row.lon, targetLat, targetLon) < 30);
});
