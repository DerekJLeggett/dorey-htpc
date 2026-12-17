/**
 * The room's foe: a phoenix that rises out of the tarmac, climbs over the
 * street, circles to pick a victim, swoops on it and empties a payload on it.
 *
 * The interesting failures are the quiet ones — a bird nobody can hit, a bird
 * that never comes down, a ball that hits its own body, a score that goes
 * negative, ashes that never clear — so each of those is a test rather than a
 * tuning note.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HIT_DAMAGE,
  PHOENIX_ALT_M,
  PHOENIX_ASHES_TICKS,
  PHOENIX_BALLS_PER_VOLLEY,
  PHOENIX_HUNT_ALT_M,
  PHOENIX_HUNT_ALT_SPREAD_M,
  PHOENIX_ID,
  PHOENIX_MAX_HEALTH,
  PHOENIX_POINT_PENALTY,
  PHOENIX_RISE_AHEAD_M,
  PHOENIX_SHOT_DAMAGE,
  PHOENIX_STRIKE_ALT_M,
  PHOENIX_STRIKE_BALLS,
  PHOENIX_VOLLEY_TICKS,
  RoomHub,
  TICK_MS,
  aimPoint,
  angleDelta,
  applyInput,
  bearingTo,
  createRoom,
  distanceM,
  enter,
  offset,
  phoenixRow,
  snapshot,
  stepRoom,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/** Age the ashes past their wait and step once, which is how a bird rises. */
function risen(room) {
  room.phoenix.atTick = room.tick - PHOENIX_ASHES_TICKS;
  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'aloft', 'the bird should have risen');
}

/** A ball in flight, so a hit can be tested without waiting for a volley. */
function ballOf(room, shooter, lat, lon, altitude = 1.2) {
  room.nextShot += 1;
  room.shots.push({
    id: room.nextShot,
    shooter,
    lat,
    lon,
    altitude,
    east: 0,
    north: 0,
    up: 0,
    bornTick: room.tick,
  });
  return room.nextShot;
}

/**
 * Step the room until `done` says so, with the clock moving as a host's does.
 *
 * Every car keeps sending an input, the way a page does: without one the room
 * evicts it after its 15 s grace, and a hunt with no cars left never strikes.
 */
function stepUntil(room, done, limit = 900) {
  for (let step = 0; step < limit; step += 1) {
    const nowMs = 1_000 + room.tick * TICK_MS;
    for (const [id, live] of room.players) {
      applyInput(room, id, { kind: 'input', seq: live.input.seq + 1 }, nowMs);
    }
    stepRoom(room, nowMs);
    if (done(room)) {
      return true;
    }
  }
  return false;
}

/** A ball's heading in degrees clockwise from north. */
function headingOf(ball) {
  return ((Math.atan2(ball.east, ball.north) * 180) / Math.PI + 360) % 360;
}

test('the ashes are cold until the wait is over, then a bird with a health bar', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(30) }, 1_000);
  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'ashes');
  assert.equal(phoenixRow(room), null, 'no bird, no row');
  assert.equal(snapshot(room).players.length, 1, 'and no phantom player');

  risen(room);
  assert.equal(room.phoenix.health, PHOENIX_MAX_HEALTH);
  const row = snapshot(room).players.find((player) => player.id === PHOENIX_ID);
  assert.ok(row, 'the bird travels as a row the page already draws');
  assert.equal(row.name, 'Phoenix');
  assert.equal(row.mode, 'fly');
  assert.equal(row.altitude, PHOENIX_ALT_M);
  assert.equal(row.health, 100);
  assert.equal(row.connected, true);
});

test('it rises down the road, not on the grid everybody is parked on', () => {
  const room = createRoom();
  const route = routeOf(60);
  enter(room, { name: 'A', route }, 1_000);
  risen(room);
  const away = distanceM(route[0].lat, route[0].lon, room.phoenix.lat, room.phoenix.lon);
  assert.ok(
    away >= PHOENIX_RISE_AHEAD_M * 0.9,
    `the bird rose ${away.toFixed(1)} m from the grid`,
  );
  // And it is ON the room's road, not off in a field.
  const nearest = route.reduce(
    (best, point) => Math.min(best, distanceM(point.lat, point.lon, room.phoenix.lat, room.phoenix.lon)),
    Infinity,
  );
  assert.ok(nearest < 20, `the bird rose ${nearest.toFixed(1)} m off the route`);
});

test('a road with no street and no players has nothing to rise from', () => {
  const room = createRoom();
  enter(room, { name: 'A' }, 1_000);
  room.phoenix.atTick = -PHOENIX_ASHES_TICKS * 3;
  for (let step = 0; step < 10; step += 1) {
    stepRoom(room, 1_000);
  }
  assert.equal(room.phoenix.state, 'ashes');
  assert.equal(room.shots.length, 0);
});

test('it climbs out of the road and looks around before it spills any paint', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(80) }, 1_000);
  risen(room);
  assert.equal(room.phoenix.altitude, PHOENIX_ALT_M, 'it comes up out of the tarmac');
  assert.equal(
    room.shots.filter((ball) => ball.shooter === PHOENIX_ID).length,
    0,
    'it does not spit the instant it rises',
  );

  assert.ok(stepUntil(room, (live) => live.phoenix.phase === 'hunt'), 'it should start hunting');
  assert.ok(
    room.phoenix.altitude >= PHOENIX_HUNT_ALT_M - PHOENIX_HUNT_ALT_SPREAD_M - 1,
    `it climbed to ${room.phoenix.altitude.toFixed(1)} m`,
  );
  assert.equal(
    room.shots.filter((ball) => ball.shooter === PHOENIX_ID).length,
    0,
    'it watches the road before it attacks',
  );
});

test('the hunt circles the street, its head sweeping across it', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(80) }, 1_000);
  risen(room);
  assert.ok(stepUntil(room, (live) => live.phoenix.phase === 'hunt'));

  const bearings = [];
  const points = [];
  for (let step = 0; step < 30; step += 1) {
    stepRoom(room, 1_000 + room.tick * TICK_MS);
    bearings.push(room.phoenix.bearing);
    points.push([room.phoenix.lat, room.phoenix.lon]);
  }
  const spread = Math.max(...bearings.map((bearing) => angleDelta(bearings[0], bearing)));
  assert.ok(spread > 20, `the head swept ${spread.toFixed(0)}° while circling`);
  const travelled = distanceM(points[0][0], points[0][1], points.at(-1)[0], points.at(-1)[1]);
  assert.ok(travelled > 20, `it covered ${travelled.toFixed(0)} m of sky`);
  assert.ok(
    Math.abs(room.phoenix.altitude - room.phoenix.huntAlt) < 2.5,
    'it holds its hunting height while it looks',
  );
});

test('the swoop comes down on the road and empties a payload on it', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'A', route: routeOf(80) }, 1_000);
  risen(room);
  assert.ok(stepUntil(room, (live) => live.phoenix.phase === 'strike'), 'it should strike');
  const payload = room.shots.filter((ball) => ball.shooter === PHOENIX_ID);
  assert.equal(payload.length, PHOENIX_STRIKE_BALLS, 'the payload is the whole crop');
  assert.equal(
    new Set(payload.map((ball) => headingOf(ball).toFixed(3))).size,
    PHOENIX_STRIKE_BALLS,
    'the fan covers different headings',
  );
  assert.equal(payload.every((ball) => ball.up < 0), true, 'thrown at the road, not the sky');
  assert.ok(
    payload.every((ball) => ball.altitude <= PHOENIX_STRIKE_ALT_M + 4),
    'it came down to the roofs before it fired',
  );

  // The middle of the fan is a shot at the car under it, not a lob down the road.
  const car = room.players.get(entered.id).player;
  const errors = payload.map((ball) =>
    angleDelta(headingOf(ball), bearingTo(ball.lat, ball.lon, car.lat, car.lon)),
  );
  assert.ok(
    Math.min(...errors) < 3,
    `the payload is aimed at the victim (closest ${Math.min(...errors).toFixed(1)}°)`,
  );
});

test('two passes are two different attacks', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(80) }, 1_000);
  risen(room);
  const passes = [];
  for (let pass = 0; pass < 2; pass += 1) {
    assert.ok(stepUntil(room, (live) => live.phoenix.phase === 'strike'), 'a pass should strike');
    passes.push({
      huntAlt: room.phoenix.huntAlt,
      strikeAlt: room.phoenix.strikeAlt,
      diveOffsetM: room.phoenix.diveOffsetM,
    });
    assert.ok(
      stepUntil(room, (live) => live.phoenix.phase === 'climb' || live.phoenix.phase === 'hunt'),
      'and then climb away for the next one',
    );
  }
  assert.notDeepEqual(passes[0], passes[1], 'the hunt must not be the same loop twice');
});

test('being painted by the bird costs exactly one point and hurts less', () => {
  const room = createRoom();
  const target = enter(room, { name: 'Target', route: routeOf(30) }, 1_000);
  const live = room.players.get(target.id);
  live.player.score = 5;
  room.phoenix.state = 'aloft';
  room.phoenix.lat = live.player.lat;
  room.phoenix.lon = live.player.lon;
  ballOf(room, PHOENIX_ID, live.player.lat, live.player.lon, 1.5);

  stepRoom(room, 1_000);
  assert.equal(live.player.health, 100 - PHOENIX_SHOT_DAMAGE);
  assert.equal(live.player.score, 5 - PHOENIX_POINT_PENALTY);
  const splat = room.splats.at(-1);
  assert.equal(splat.shooter, PHOENIX_ID);
  assert.equal(splat.victim, target.id, 'the page can name the foe in its feed');
});

test('the bird cannot take a point from a player who has none', () => {
  const room = createRoom();
  const target = enter(room, { name: 'Rookie', route: routeOf(30) }, 1_000);
  const live = room.players.get(target.id);
  room.phoenix.state = 'aloft';
  room.phoenix.lat = live.player.lat;
  room.phoenix.lon = live.player.lon;
  ballOf(room, PHOENIX_ID, live.player.lat, live.player.lon, 1.5);

  stepRoom(room, 1_000);
  assert.equal(live.player.score, 0);
  assert.equal(live.player.health, 100 - PHOENIX_SHOT_DAMAGE);
});

test('a car’s paint breaks on the bird, and killing it pays nobody', () => {
  const room = createRoom();
  const shooter = enter(room, { name: 'Ace', route: routeOf(30) }, 1_000);
  const live = room.players.get(shooter.id);
  room.phoenix.state = 'aloft';
  room.phoenix.health = HIT_DAMAGE;
  room.phoenix.lat = live.player.lat;
  room.phoenix.lon = live.player.lon;
  ballOf(room, shooter.id, live.player.lat, live.player.lon);

  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'ashes');
  assert.equal(room.phoenix.atTick, room.tick);
  // An antagonist is not a bag of points: the kill is counted, not paid.
  assert.equal(live.player.score, 0, 'a kill on the foe must not score');
  assert.equal(live.foeWrecks, 1, 'a kill on the foe has its own counter');
  assert.equal(live.wrecks, 0, 'wrecking the bird is not wrecking a driver');
  assert.equal(room.shots.length, 0, 'the ball broke on it');
  assert.equal(snapshot(room).players.some((player) => player.id === PHOENIX_ID), false);

  // Ashes wait their window and then it comes back, which is the story.
  room.phoenix.atTick = room.tick - PHOENIX_ASHES_TICKS;
  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'aloft');
  assert.equal(room.phoenix.health, PHOENIX_MAX_HEALTH);
});

test('the bird’s own balls never hit the bird', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(30) }, 1_000);
  risen(room);
  const phoenix = room.phoenix;
  phoenix.health = 100;
  ballOf(room, PHOENIX_ID, phoenix.lat, phoenix.lon, PHOENIX_ALT_M);
  stepRoom(room, 1_000);
  assert.equal(phoenix.health, 100);
  assert.equal(phoenix.state, 'aloft');
});

test('aim assist points a car down the road at the bird', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'A', route: routeOf(30) }, 1_000);
  room.phoenix.state = 'aloft';
  const [lat, lon] = offset(33.45, -112.07, 20, 0);
  room.phoenix.lat = lat;
  room.phoenix.lon = lon;

  room.phoenix.altitude = 20;
  const [aimLat, aimLon, aimAltitude] = aimPoint(room, entered.id, 0, 33.45, -112.07, 0);
  assert.ok(Math.abs(aimLat - lat) < 1e-9);
  assert.ok(Math.abs(aimLon - lon) < 1e-9);
  assert.equal(aimAltitude, 20, 'the aim carries the bird’s height, not the street’s');

  // Behind the car it is not a target: the cone is still what aims. (Compare
  // METRES — a difference in degrees reads as "no difference" at these scales.)
  const [awayLat, awayLon] = aimPoint(room, entered.id, 0, 33.45, -112.07, 180);
  assert.ok(
    distanceM(awayLat, awayLon, lat, lon) > 30,
    'facing away must not snap to the bird',
  );
  assert.ok(Number.isFinite(awayLon));
});

test('a ball fired at the bird climbs to it instead of passing underneath', () => {
  const room = createRoom();
  const shooter = enter(room, { name: 'Ace', route: routeOf(30) }, 1_000);
  const live = room.players.get(shooter.id);
  risen(room);
  // Hold the bird still and high, climbing: the shot has to find it in the air.
  room.phoenix.phase = 'climb';
  room.phoenix.altitude = 18;
  room.phoenix.huntAlt = 60;
  room.phoenix.lat = live.player.lat + 25 / 111_320;
  room.phoenix.lon = live.player.lon;

  applyInput(room, shooter.id, { kind: 'input', fire: true, seq: 1 }, 1_000);
  stepRoom(room, 1_000);
  applyInput(room, shooter.id, { kind: 'input', fire: false, seq: 2 }, 1_000);
  let peak = 0;
  for (let step = 1; step <= 12; step += 1) {
    stepRoom(room, 1_000 + step * 50);
    for (const ball of room.shots) {
      peak = Math.max(peak, ball.altitude);
    }
  }
  // The old fixed 3° lob never passed ~1.7 m, so the paint that scored flew
  // UNDER the bird. It has to be a climb, and the hit has to be at its height
  // (the ball is removed on the hit, so `peak` is the last height it was seen
  // at, a step before the paint broke).
  assert.ok(peak > 10, `the ball reached the bird, not the road (peak ${peak.toFixed(2)} m)`);
  assert.equal(room.phoenix.health, PHOENIX_MAX_HEALTH - HIT_DAMAGE);
});

test('a ball that flies under the bird does not paint it', () => {
  const room = createRoom();
  const shooter = enter(room, { name: 'A', route: routeOf(30) }, 1_000);
  const live = room.players.get(shooter.id);
  risen(room);
  room.phoenix.phase = 'climb';
  room.phoenix.altitude = 24;
  room.phoenix.huntAlt = 24;
  room.phoenix.lat = live.player.lat + 10 / 111_320;
  room.phoenix.lon = live.player.lon;
  // A flat ball through the space the bird's shadow covers.
  ballOf(room, shooter.id, live.player.lat + 10 / 111_320, live.player.lon, 1.2);
  stepRoom(room, 1_000);
  assert.equal(room.phoenix.health, PHOENIX_MAX_HEALTH, 'paint in the air is not a hit');
});

test('a hit on the bird carries the shooter’s credit to the page', () => {
  const room = createRoom();
  const shooter = enter(room, { name: 'Ace', route: routeOf(30) }, 1_000);
  risen(room);
  room.phoenix.phase = 'climb';
  room.phoenix.altitude = 20;
  room.phoenix.huntAlt = 60;
  const live = room.players.get(shooter.id);
  room.phoenix.lat = live.player.lat;
  room.phoenix.lon = live.player.lon;
  ballOf(room, shooter.id, room.phoenix.lat, room.phoenix.lon, 20);
  stepRoom(room, 2_000);
  assert.equal(room.phoenix.health, PHOENIX_MAX_HEALTH - HIT_DAMAGE);
  assert.equal(
    phoenixRow(room)?.lastHitBy,
    shooter.id,
    'the assistant can credit the hit instead of guessing from the health bar',
  );
});

test('the boss is in the room, not in the lobby’s list of people', () => {
  const hub = new RoomHub();
  hub.enter({ name: 'A', route: routeOf(30) });
  hub.room.phoenix.state = 'aloft';
  hub.room.phoenix.lat = 33.45;
  hub.room.phoenix.lon = -112.07;
  assert.equal(hub.snapshotJson().includes('Phoenix'), true);
  assert.equal(hub.statusJson().includes('Phoenix'), false);
  assert.equal(hub.worldJson().includes('Phoenix'), true);
});

test('the street raises its own city’s monster', () => {
  const streets = [
    { lat: 33.4484, lon: -112.074, id: 'phoenix', name: 'Phoenix', altitude: 7 },
    { lat: 35.6595, lon: 139.7005, id: 'godzilla', name: 'Godzilla', altitude: 0 },
    { lat: 40.7128, lon: -74.006, id: 'kong', name: 'King Kong', altitude: 0 },
    // Anywhere else keeps the fire bird rather than going without a foe.
    { lat: 51.5074, lon: -0.1278, id: 'phoenix', name: 'Phoenix', altitude: 7 },
  ];
  for (const street of streets) {
    const room = createRoom();
    enter(room, { name: 'A', route: routeOf(4, street.lat, street.lon) }, 1_000);
    room.phoenix.atTick = room.tick - PHOENIX_ASHES_TICKS;
    stepRoom(room, 1_000);
    const row = phoenixRow(room);
    assert.equal(row?.id, street.id, `${street.name} street`);
    assert.equal(row?.name, street.name);
    assert.equal(row?.altitude, street.altitude, `${street.name} walks or flies`);
  }
});

test('a Tokyo street spits Godzilla’s balls, not the bird’s', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(30, 35.6595, 139.7005) }, 1_000);
  risen(room);
  room.phoenix.lastVolleyTick = room.tick - PHOENIX_VOLLEY_TICKS;
  stepRoom(room, 2_000);
  assert.equal(room.boss, 'godzilla');
  const balls = room.shots.filter((ball) => ball.shooter === 'godzilla');
  assert.equal(balls.length, PHOENIX_BALLS_PER_VOLLEY);
  assert.equal(phoenixRow(room)?.altitude, 0, 'a kaiju walks the road it was raised on');
});
