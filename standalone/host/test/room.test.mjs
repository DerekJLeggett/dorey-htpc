import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AIM_CONE_DEG,
  CAR_CLEAR_M,
  FLY_BANK_DEG,
  JUMP_HEIGHT_M,
  JUMP_MIN_MPH,
  FLY_MAX_ALT_M,
  FLY_MIN_ALT_M,
  FLY_PITCH_DEG,
  FLY_START_ALT_M,
  MATCH_BREAK_TICKS,
  MATCH_MS,
  MATCH_TICKS,
  MAX_PLAYERS,
  MAX_SPEED_MPH,
  MUZZLE_HEIGHT_M,
  RoomHub,
  SHOT_GRAVITY_MPS2,
  SHOT_SPEED_MPS,
  TICK_MS,
  applyInput,
  bankOf,
  bearingTo,
  checkpointIndices,
  cleanName,
  climbFromPitch,
  createRoom,
  enter,
  interceptSeconds,
  integrateTo,
  launchPitchDeg,
  matchRow,
  metresBetween,
  modeOf,
  offset,
  provideRoute,
  snapshot,
  statusBody,
  stepMatch,
  stepRoom,
  steerToward,
  trimPitch,
  validRoute,
  yawShare,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/** A player seated at a chosen point and heading, whatever its join route. */
function seat(room, name, lat, lon, bearing, mode = 'drive', now = 1_000) {
  const entered = enter(room, { name, mode, route: routeOf(3) }, now);
  assert.ok(entered, 'the room should seat a player');
  const live = room.players.get(entered.id);
  live.player.lat = lat;
  live.player.lon = lon;
  live.player.bearing = bearing;
  return { id: entered.id, live, resumeToken: entered.resumeToken };
}

test('the speed integration is the page’s own numbers', () => {
  assert.equal(integrateTo(0, true, false, 1, MAX_SPEED_MPH), 20);
  assert.equal(integrateTo(110, true, false, 1, MAX_SPEED_MPH), MAX_SPEED_MPH);
  assert.equal(integrateTo(MAX_SPEED_MPH, false, false, 1, MAX_SPEED_MPH), 113);
  assert.equal(integrateTo(MAX_SPEED_MPH, false, true, 1, MAX_SPEED_MPH), 78);
  assert.equal(integrateTo(1, false, false, 1, MAX_SPEED_MPH), 0);
  assert.equal(integrateTo(0, true, false, 60, MAX_SPEED_MPH), MAX_SPEED_MPH);
});

test('the wheel winds on slower than it centres, and nothing turns standing still', () => {
  assert.equal(steerToward(0, 1, 1), 1);
  assert.equal(steerToward(1, 0, 1), 0);
  assert.ok(Math.abs(steerToward(0, 0.5, 0.05) - 0.16) < 1e-12); // 3.2/s for 50 ms
  assert.equal(steerToward(0.5, -1, 1), -1); // a sign change self-centres
  assert.equal(yawShare(0), 0);
  assert.ok(yawShare(50) > 0);
});

test('a flier trims its nose, and the nose is what climbs', () => {
  // A held Up trims to the full 18° inside a second, and a release HOLDS it.
  assert.equal(trimPitch(0, true, false, 1), FLY_PITCH_DEG);
  assert.equal(trimPitch(0, false, true, 1), -FLY_PITCH_DEG);
  assert.equal(trimPitch(5, false, false, 1), 5, 'a released trim stays where it is put');

  // sin(18°) × 80 m/s ≈ 24.7 m/s: the old flat climb rate, earned by attitude.
  const climbed = climbFromPitch(FLY_START_ALT_M, FLY_PITCH_DEG, 80, 1);
  assert.ok(Math.abs(climbed - (FLY_START_ALT_M + 24.72)) < 0.1, `climbed to ${climbed}`);
  assert.equal(climbFromPitch(FLY_START_ALT_M, 0, 80, 1), FLY_START_ALT_M, 'level holds');
  assert.equal(climbFromPitch(FLY_MAX_ALT_M, FLY_PITCH_DEG, 80, 1), FLY_MAX_ALT_M);
  assert.equal(climbFromPitch(FLY_MIN_ALT_M, -FLY_PITCH_DEG, 80, 1), FLY_MIN_ALT_M);
  // A stalled plane still answers its nose, slowly: the floor is 12 m/s.
  const stalled = climbFromPitch(FLY_START_ALT_M, FLY_PITCH_DEG, 0, 1);
  assert.ok(Math.abs(stalled - (FLY_START_ALT_M + 3.71)) < 0.1, `stalled climb ${stalled}`);
});

test('a car cannot be driven through another car, but can leave the grid', () => {
  const room = createRoom();
  // The blocker sits ~28 m EAST of the driver, i.e. straight down its bearing.
  const blocker = seat(room, 'Blocker', 33.45, -112.0697, 90);
  const driver = seat(room, 'Driver', 33.45, -112.07, 90);
  applyInput(room, driver.id, { kind: 'input', throttle: true, seq: 1 }, 1_000);
  for (let step = 0; step < 80; step += 1) {
    stepRoom(room, 1_000);
  }
  const a = room.players.get(driver.id).player;
  const b = room.players.get(blocker.id).player;
  const gap = metresBetween(a.lat, a.lon, b.lat, b.lon);
  assert.ok(gap >= CAR_CLEAR_M - 0.5, `drove to ${gap.toFixed(2)} m of the other car`);
  assert.ok(gap < 60, 'and it actually drove at it rather than sitting still');

  // Two cars on the same seat must still be able to separate.
  const grid = createRoom();
  const one = seat(grid, 'One', 33.45, -112.07, 90);
  const two = seat(grid, 'Two', 33.45, -112.07, 90);
  applyInput(grid, one.id, { kind: 'input', throttle: true, seq: 1 }, 1_000);
  for (let step = 0; step < 20; step += 1) {
    stepRoom(grid, 1_000);
  }
  const moved = metresBetween(
    grid.players.get(one.id).player.lat,
    grid.players.get(one.id).player.lon,
    grid.players.get(two.id).player.lat,
    grid.players.get(two.id).player.lon,
  );
  assert.ok(moved > 1, `the parked pair stayed ${moved.toFixed(2)} m apart`);
});

test('a flier banks with its turn, and the room publishes it', () => {
  // The coordinated turn: tan(bank) = v·ω/g. Below the ceiling that is the
  // number itself; at any real speed the turn needs more than the ceiling, and
  // the roll stops there rather than reading as a roll.
  assert.equal(bankOf(0, 80), 0);
  assert.equal(bankOf(45, 2), 9.1, 'a slow plane barely banks');
  assert.equal(bankOf(30, 80), FLY_BANK_DEG);
  assert.equal(bankOf(-30, 80), -FLY_BANK_DEG);
  assert.ok(Math.abs(bankOf(45, 2)) < FLY_BANK_DEG);

  // Held full right, the roll reaches the SNAPSHOT: this row is what lets every
  // other page draw the bank instead of a level plane turning sideways.
  const room = createRoom();
  const flier = seat(room, 'Flier', 33.45, -112.07, 90, 'fly');
  applyInput(room, flier.id, { kind: 'input', throttle: true, steering: 1, seq: 1 }, 1_000);
  for (let step = 0; step < 40; step += 1) {
    stepRoom(room, 1_000);
  }
  const row = snapshot(room).players.find((player) => player.id === flier.id);
  assert.ok(row.roll > 5, `rolled ${row.roll}`);
  assert.ok(Math.abs(row.roll) <= FLY_BANK_DEG, `rolled ${row.roll}`);
});

test('a car hops off its own kicker and lands again', () => {
  const room = createRoom();
  const car = seat(room, 'Ace', 33.45, -112.07, 0);
  applyInput(room, car.id, { kind: 'input', throttle: true, seq: 1 }, 1_000);
  for (let step = 0; step < 60; step += 1) {
    stepRoom(room, 1_000);
  }
  assert.ok(
    room.players.get(car.id).player.speedMph >= JUMP_MIN_MPH,
    'the car is rolling before it is asked to hop',
  );

  applyInput(room, car.id, { kind: 'input', throttle: true, jump: true, seq: 2 }, 1_100);
  stepRoom(room, 1_100);
  assert.ok(room.players.get(car.id).player.altitude > 0.5, 'the kicker leaves the road');

  // It comes back down to the height/apex-time arc, and the button still held
  // does not relaunch it on landing.
  let peak = 0;
  for (let step = 0; step < 80; step += 1) {
    stepRoom(room, 1_100);
    peak = Math.max(peak, room.players.get(car.id).player.altitude);
  }
  assert.ok(
    peak >= JUMP_HEIGHT_M - 0.6 && peak <= JUMP_HEIGHT_M + 0.2,
    `the hop peaked at ${peak.toFixed(2)} m`,
  );
  assert.equal(room.players.get(car.id).player.altitude, 0);
});

test('metres and bearings use the same local frame as the room', () => {
  const [northLat] = offset(0, 0, 111.32, 0);
  assert.ok(Math.abs(northLat - 0.001) < 1e-9);
  assert.ok(Math.abs(bearingTo(0, 0, 0, 0.001) - 90) < 0.001);
});

test('the mode and the name follow the page’s rules', () => {
  assert.equal(modeOf('fly'), 'fly');
  assert.equal(modeOf('Flying'), 'fly');
  assert.equal(modeOf('drive'), 'drive');
  assert.equal(modeOf(undefined), 'drive');
  assert.equal(cleanName('  Alice   Smith '), 'Alice Smith');
  assert.equal(cleanName(''), 'Driver');
  assert.equal(cleanName('a'.repeat(40)).length, 18);
});

test('a route is filtered to the earth and capped at 400 points', () => {
  const kept = validRoute([
    { lat: 33, lon: -112 },
    { lat: 100, lon: 0 },
    { lat: 0, lon: 200 },
    { lat: Number.NaN, lon: 0 },
    null,
  ]);
  assert.deepEqual(kept, [{ lat: 33, lon: -112 }]);
  assert.equal(validRoute(routeOf(500)).length, 400);
  assert.deepEqual(validRoute(undefined), []);
});

test('five checkpoints end at the last point, without duplicates', () => {
  assert.deepEqual(checkpointIndices(routeOf(10)), [2, 4, 6, 8, 9]);
  assert.deepEqual(checkpointIndices(routeOf(4)), [1, 2, 3]);
  assert.deepEqual(checkpointIndices(routeOf(2)), [1]);
});

test('the first joiner’s route is the room’s, and the room fills to 24', () => {
  const room = createRoom();
  const first = routeOf(3);
  assert.ok(enter(room, { name: 'A', route: first }, 1_000));
  assert.equal(room.route.length, 3);
  const replacement = [{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }];
  assert.ok(enter(room, { name: 'B', route: replacement }, 1_000));
  assert.equal(room.route[0].lat, first[0].lat, 'a later route cannot move the room');
  for (let index = room.players.size; index < MAX_PLAYERS; index += 1) {
    assert.ok(enter(room, { name: `P${index}` }, 1_000));
  }
  assert.equal(room.players.size, MAX_PLAYERS);
  assert.equal(enter(room, { name: 'late' }, 1_000), null);
});

test('a resume token keeps the same car, score and all', () => {
  const room = createRoom();
  const first = enter(room, { name: 'A', route: routeOf(3) }, 1_000);
  room.players.get(first.id).player.score = 7;
  const again = enter(room, { name: 'Somebody else', resumeToken: first.resumeToken }, 2_000);
  assert.equal(again.id, first.id);
  assert.equal(room.players.size, 1);
  assert.equal(room.players.get(first.id).player.score, 7);
  assert.equal(room.players.get(first.id).player.connected, true);
});

test('throttle moves a car along its bearing, and ten steps is half a second', () => {
  const room = createRoom();
  const { id } = seat(room, 'A', 33.45, -112.07, 90);
  applyInput(room, id, { kind: 'input', throttle: true, seq: 1 }, 1_000);
  for (let step = 0; step < 10; step += 1) {
    stepRoom(room, 1_000);
  }
  const player = room.players.get(id).player;
  assert.equal(player.speedMph, 10); // 20 mph/s for 0.5 s
  assert.ok(player.lon > -112.07, 'bearing 90 travels east');
  assert.equal(player.lat, 33.45);
});

test('a plane climbs with rise, and a car stays on the road', () => {
  const room = createRoom();
  const plane = seat(room, 'Plane', 33.45, -112.07, 0, 'fly');
  applyInput(room, plane.id, { kind: 'input', rise: true, seq: 1 }, 1_000);
  for (let step = 0; step < 10; step += 1) {
    stepRoom(room, 1_000);
  }
  assert.ok(room.players.get(plane.id).player.altitude > FLY_START_ALT_M);
  const car = seat(room, 'Car', 33.45, -112.06, 0, 'drive');
  room.players.get(car.id).player.altitude = 50;
  stepRoom(room, 1_000);
  assert.equal(room.players.get(car.id).player.altitude, 0);
});

test('a paintball breaks on the car in the cone and scores the hit', () => {
  const room = createRoom();
  const shooter = seat(room, 'Shooter', 33.45, -112.07, 90);
  const [targetLat, targetLon] = offset(33.45, -112.07, 15, 90);
  const target = seat(room, 'Target', targetLat, targetLon, 270);
  applyInput(room, shooter.id, { kind: 'input', fire: true, seq: 1 }, 1_000);
  stepRoom(room, 1_000);
  // One trigger pull: a held trigger would fire again after 450 ms and the
  // second ball would land inside the same assertion window.
  applyInput(room, shooter.id, { kind: 'input', fire: false, seq: 2 }, 1_000);
  for (let step = 1; step < 12; step += 1) {
    stepRoom(room, 1_000 + step * 50);
  }
  assert.equal(room.players.get(target.id).player.health, 66);
  assert.equal(room.players.get(shooter.id).player.score, 1);
  assert.equal(room.splats.length, 1);
  assert.equal(room.splats[0].victim, target.id);
  assert.equal(room.players.get(target.id).player.connected, true);
});

test('a ball fired at nothing lands without a splat', () => {
  const room = createRoom();
  const shooter = seat(room, 'Shooter', 33.45, -112.07, 90);
  applyInput(room, shooter.id, { kind: 'input', fire: true, seq: 1 }, 1_000);
  stepRoom(room, 1_000);
  applyInput(room, shooter.id, { kind: 'input', fire: false, seq: 2 }, 1_000);
  for (let step = 1; step < 40; step += 1) {
    stepRoom(room, 1_000 + step * 50);
  }
  assert.equal(room.splats.length, 0);
  assert.equal(room.shots.length, 0);
});

test('an intercept is the smaller positive root, or none for a pulling-away target', () => {
  assert.ok(Math.abs(interceptSeconds(10, 0, 0, 0, 60) - 1 / 6) < 1e-9);
  assert.equal(interceptSeconds(0, 0, 100, 0, 60), null);
});

test('a shot’s elevation is solved for the point it is aimed at', () => {
  // A bird 25 m down the road, 5.85 m above the muzzle: the arc has to pass
  // THROUGH that point, which is the whole difference from the fixed 3° lob.
  const rise = 5.85;
  const pitch = launchPitchDeg(25, rise);
  assert.ok(pitch !== null && pitch > 0, 'a target above the muzzle is a climb');
  const radians = (pitch * Math.PI) / 180;
  const flight = 25 / (SHOT_SPEED_MPS * Math.cos(radians));
  const height =
    MUZZLE_HEIGHT_M +
    SHOT_SPEED_MPS * Math.sin(radians) * flight -
    0.5 * SHOT_GRAVITY_MPS2 * flight * flight;
  assert.ok(
    Math.abs(height - (MUZZLE_HEIGHT_M + rise)) < 0.05,
    `the ball flies through the aim point (${height.toFixed(2)} m)`,
  );
  // A car's flank is a flat shot, not a lob, which is what makes it reach.
  const flat = launchPitchDeg(20, -0.15);
  assert.ok(flat !== null && Math.abs(flat) < 3);
  assert.equal(launchPitchDeg(0, 1), null, 'there is no arc to nowhere');
});

test('crossing the last checkpoint pays a lap and puts the car on the grid', () => {
  const room = createRoom();
  const route = routeOf(6);
  const entered = enter(room, { name: 'A', route }, 1_000);
  const live = room.players.get(entered.id);
  live.player.lat = route[5].lat;
  live.player.lon = route[5].lon;
  live.player.bearing = 0;
  live.player.checkpoint = checkpointIndices(route).length - 1;
  stepRoom(room, 1_000);
  const after = room.players.get(entered.id).player;
  assert.equal(after.lap, 1);
  assert.equal(after.score, 3);
  assert.equal(after.checkpoint, 0);
  assert.equal(after.lat, route[0].lat);
  assert.equal(after.lon, route[0].lon);
});

test('a disconnected player is kept for the grace window, then dropped', () => {
  const room = createRoom();
  const { id } = seat(room, 'A', 33.45, -112.07, 90);
  room.players.get(id).player.connected = false;
  room.players.get(id).lastSeenMs = 1_000;
  stepRoom(room, 1_000 + 14_000);
  assert.equal(room.players.size, 1, 'inside the 15 s grace');
  stepRoom(room, 1_000 + 16_000);
  assert.equal(room.players.size, 0);
});

test('the lobby’s read is sorted by name and carries no token', () => {
  const room = createRoom();
  enter(room, { name: 'Zoe', route: routeOf(3) }, 1_000);
  enter(room, { name: 'Amy' }, 1_000);
  const body = statusBody(room);
  assert.equal(body.room, 'free-for-all');
  assert.deepEqual(body.players.map((row) => row.name), ['Amy', 'Zoe']);
  assert.equal(body.route, 3);
  assert.equal(JSON.stringify(body).includes('resumeToken'), false);
  assert.equal(JSON.stringify(snapshot(room)).includes('resumeToken'), false);
  assert.ok(AIM_CONE_DEG > 0);
});

test('the hub ticks on its own and tells its subscribers once per tick', () => {
  let clock = 1_000;
  const hub = new RoomHub({ tickMs: 60_000, now: () => clock });
  const seen = [];
  const stop = hub.subscribe((body) => seen.push(JSON.parse(body)));
  const entered = hub.enter({ name: 'A', route: routeOf(3) });
  hub.input(entered.id, { kind: 'input', throttle: true, seq: 1 });
  clock += 50;
  hub.tick();
  clock += 50;
  hub.tick();
  stop();
  hub.tick();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].tick, 2);
  assert.ok(Math.abs(seen[1].players[0].speedMph - 2) < 1e-9);
  assert.equal(hub.statusJson().includes('A'), true);
  hub.stop();
});

test('a match is five minutes, and it ends with the room’s best score named', () => {
  const room = createRoom();
  const fast = seat(room, 'Fast', 33.45, -112.07, 90);
  const slow = seat(room, 'Slow', 33.45, -112.068, 90);
  assert.equal(room.match.state, 'live');
  assert.equal(room.match.endsAtTick, MATCH_TICKS, 'five minutes of 50 ms ticks');
  assert.ok(matchRow(room).remainingMs <= MATCH_MS);
  // No foe in this test: the phoenix takes a point off whoever it hits, and
  // this one is about the clock and who the room names, not about the bird.
  room.route = room.route.slice(0, 2);
  room.players.get(fast.id).player.score = 7;
  room.players.get(slow.id).player.score = 2;

  let clock = 1_000;
  for (let tick = 1; tick < MATCH_TICKS; tick += 1) {
    clock += TICK_MS;
    // A real page sends an input every 33 ms; without that a car is evicted
    // after the 15 s grace and the round ends for want of a player.
    for (const live of room.players.values()) {
      live.lastSeenMs = clock;
    }
    stepRoom(room, clock);
  }
  assert.equal(room.match.state, 'live', 'a tick under five minutes is still the match');
  assert.ok(matchRow(room).remainingMs > 0);

  clock += TICK_MS;
  stepRoom(room, clock);
  assert.equal(room.match.state, 'ended');
  assert.deepEqual(room.match.winner, { name: 'Fast', score: 7, lap: 0 });
  assert.equal(matchRow(room).remainingMs, 0);
});

test('the winner holds the board for the break, then the street is cleared', () => {
  const room = createRoom();
  const one = seat(room, 'One', 33.45, -112.07, 90);
  room.players.get(one.id).player.score = 4;
  room.tick = MATCH_TICKS;
  stepMatch(room);
  assert.equal(room.match.state, 'ended');

  room.tick += MATCH_BREAK_TICKS - 1;
  stepMatch(room);
  assert.equal(room.route.length, 3, 'the street is still up during the break');
  room.tick += 1;
  stepMatch(room);
  assert.equal(room.match.state, 'awaiting-map');
  assert.deepEqual(room.route, []);
  assert.equal(matchRow(room).winner.name, 'One', 'the winner is still readable between maps');
});

test('the next street offered starts the next round, and a live street refuses one', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(3) }, 1_000);
  assert.equal(provideRoute(room, routeOf(3, 40, -74)), false, 'one street at a time');
  assert.equal(room.route[0].lat, 33.45);

  room.route = [];
  room.match.state = 'awaiting-map';
  assert.equal(provideRoute(room, routeOf(4, 40, -74)), true);
  assert.equal(room.match.state, 'live');
  assert.equal(room.match.round, 2);
  assert.equal(room.route.length, 4);
  assert.equal(room.route[0].lat, 40);

  const empty = createRoom();
  assert.equal(provideRoute(empty, [{ lat: 1, lon: 1 }]), false, 'one point is no street');
  assert.equal(empty.match.state, 'idle');
});

test('a new round zeroes the board and seats every car on the grid', () => {
  const room = createRoom();
  const racer = seat(room, 'Racer', 33.45, -112.05, 270);
  const live = room.players.get(racer.id);
  live.player.score = 9;
  live.player.lap = 2;
  live.player.health = 34;
  live.player.speedMph = 80;
  room.tick = MATCH_TICKS;
  stepMatch(room);
  room.tick += MATCH_BREAK_TICKS;
  stepMatch(room);
  provideRoute(room, routeOf(3, 40, -74));

  const row = room.players.get(racer.id).player;
  assert.equal(row.score, 0);
  assert.equal(row.lap, 0);
  assert.equal(row.health, 100);
  assert.equal(row.speedMph, 0);
  assert.equal(row.lat, 40);
  assert.equal(row.lon, -74);
});

test('an empty room stops its clock and keeps its street for the next joiner', () => {
  const room = createRoom();
  const a = seat(room, 'A', 33.45, -112.07, 90);
  assert.equal(room.match.state, 'live');
  room.players.delete(a.id);
  stepMatch(room);
  assert.equal(room.match.state, 'idle');
  assert.equal(room.route.length, 3, 'the street is not thrown away');

  assert.ok(enter(room, { name: 'B' }, 2_000));
  assert.equal(room.match.state, 'live');
  assert.equal(room.match.round, 2);
  assert.equal(room.match.endsAtTick, room.tick + MATCH_TICKS);
});

test('a round’s points reach a player’s record before the next round wipes them', () => {
  const rows = [];
  const stats = { record: (row) => rows.push(row), close: () => {} };
  let clock = 1_000;
  const hub = new RoomHub({ tickMs: 60_000, now: () => clock, stats });
  const entered = hub.enter({ name: 'A', route: routeOf(3) });
  hub.room.players.get(entered.id).player.score = 5;
  // Walk the room's own clock to the end of the round without stepping 6 000 ticks.
  hub.room.tick = MATCH_TICKS - 1;
  clock += TICK_MS;
  hub.tick();
  assert.equal(hub.room.match.state, 'ended');
  const paid = rows.reduce((sum, row) => sum + row.points, 0);
  assert.equal(paid, 5, 'the round’s five points are written down once');
  hub.stop();
});

test('a page’s wall veto holds a car, and the wheel still answers', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'A', route: routeOf(40) }, 0);
  const live = room.players.get(entered.id);
  const start = { lat: live.player.lat, lon: live.player.lon };
  const startBearing = live.player.bearing;

  // The page saw a building in the step: the room holds the car where it is.
  applyInput(
    room,
    entered.id,
    { kind: 'input', seq: 1, throttle: true, wall: true, steering: 1 },
    0,
  );
  for (let tick = 0; tick < 40; tick += 1) {
    stepRoom(room, tick * TICK_MS);
  }
  assert.equal(live.player.speedMph, 0, 'a vetoed car does not move');
  assert.equal(live.player.lat, start.lat);
  assert.equal(live.player.lon, start.lon);
  // ...but its wheel answers, or a car stopped nose-on could never steer out.
  assert.ok(live.player.bearing > startBearing, 'the wheel turns a held car');

  // Once the way is clear, the same throttle drives again.
  applyInput(room, entered.id, { kind: 'input', seq: 2, throttle: true, wall: false }, 2_100);
  stepRoom(room, 2_150);
  assert.ok(live.player.speedMph > 0, 'the car drives once the veto is gone');
  assert.notEqual(live.player.lat, start.lat);
});

test('a host may choose a round’s length, clamped to a minute and an hour', () => {
  assert.equal(
    createRoom({ matchTicks: 1 }).matchTicks,
    (60_000) / TICK_MS,
    'a second-long round is a minute',
  );
  assert.equal(
    createRoom({ matchTicks: 99 * 60 * 60_000 }).matchTicks,
    (60 * 60_000) / TICK_MS,
    'an all-day round is an hour',
  );
  const hub = new RoomHub({ tickMs: 60_000, matchTicks: (2 * 60_000) / TICK_MS });
  const entered = hub.enter({ name: 'A', route: routeOf(6) });
  assert.ok(entered);
  assert.equal(
    hub.room.match.endsAtTick,
    (2 * 60_000) / TICK_MS,
    'a two-minute room ends after two minutes',
  );
  assert.equal(
    matchRow(hub.room)?.matchMs,
    2 * 60_000,
    'the row says how long a full round is',
  );
  hub.stop();
});
