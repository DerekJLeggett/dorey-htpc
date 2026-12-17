/**
 * The room's police: cruisers that post behind the grid, wake for a sustained
 * speeder, fire from behind and cost a point. Paint on them is absorbed, which
 * is what stops a police car from becoming a score farm.
 *
 * The failures worth testing are the score ones: a hit that pays the speeder
 * instead of charging them, a police car that can be painted for points, and a
 * cruiser that never appears in the snapshot the page draws.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  POLICE_COUNT,
  POLICE_POINT_PENALTY,
  POLICE_SHOOTER,
  createRoom,
  enter,
  offset,
  provideRoute,
  snapshot,
  stepPolice,
  stepShots,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

function roomWithDriver() {
  const room = createRoom();
  provideRoute(room, routeOf(30));
  const joined = enter(room, { name: 'Speeder' }, 1_000);
  const live = room.players.get(joined.id);
  live.player.score = 5;
  return { room, live };
}

test('a street posts its cruisers, and the snapshot carries them', () => {
  const { room } = roomWithDriver();
  assert.equal(room.police.length, POLICE_COUNT);
  const wire = snapshot(room);
  assert.equal(wire.police.length, POLICE_COUNT);
  assert.ok(wire.police.every((unit) => typeof unit.id === 'string'));
});

test('a cruiser fires on a sustained speeder and the hit costs a point', () => {
  const { room, live } = roomWithDriver();
  const [lat, lon] = offset(
    live.player.lat,
    live.player.lon,
    22,
    live.player.bearing + 180,
  );
  room.police = [
    {
      id: 'police-1',
      lat,
      lon,
      bearing: live.player.bearing,
      speedMph: 0,
      targetId: null,
      lastShotTick: room.tick - 80 + 20,
    },
  ];
  let fired = false;
  for (let tick = 0; tick < 90; tick += 1) {
    room.tick += 1;
    // A speeder holding 70 mph while the cruiser closes: the room's own step
    // would move the car, but this test is about the police's clock and aim.
    live.player.speedMph = 70;
    stepPolice(room, 0.05);
    stepShots(room, 0.05, 1_000 + tick * 50);
    if (room.shots.some((ball) => ball.shooter === POLICE_SHOOTER)) {
      fired = true;
      break;
    }
  }
  assert.ok(fired, 'a 70 mph car in range should be shot at');
  // Let the round land.
  for (let tick = 0; tick < 20; tick += 1) {
    room.tick += 1;
    stepShots(room, 0.05, 2_000 + tick * 50);
  }
  assert.equal(live.player.score, 5 - POLICE_POINT_PENALTY);
  assert.ok(live.player.health < 100, 'the round still hurts the car');
  assert.ok(
    room.splats.some((splat) => splat.shooter === POLICE_SHOOTER),
    'the page should see who fired',
  );
});

test('paint on a police car is absorbed and pays nothing', () => {
  const { room, live } = roomWithDriver();
  live.player.score = 7;
  const [lat, lon] = offset(
    live.player.lat,
    live.player.lon,
    1,
    live.player.bearing,
  );
  room.police = [
    {
      id: 'police-1',
      lat,
      lon,
      bearing: live.player.bearing,
      speedMph: 0,
      targetId: null,
      lastShotTick: 0,
    },
  ];
  room.shots.push({
    id: 4_001,
    shooter: live.player.id,
    lat,
    lon,
    altitude: 1.2,
    east: 0,
    north: 0,
    up: 0,
    bornTick: room.tick,
  });
  stepShots(room, 0.05, 1_000);
  assert.equal(room.shots.length, 0, 'the cruiser absorbs the ball');
  assert.equal(room.splats.length, 0, 'there is no splat to pay for');
  assert.equal(live.player.score, 7, 'shooting a cruiser changes no score');
});
