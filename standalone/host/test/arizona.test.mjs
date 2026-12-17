/**
 * The lake's antagonist: four turrets on a battleship nobody can sink with paint.
 *
 * The failures worth a test are the ones a player would call broken: guns that
 * shoot a road on the other side of Phoenix, a turret that fires through its own
 * hull, a hull hit that quietly pays the shooter, a shell that expires over the
 * near shore, and a score that goes negative.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ARIZONA_BALL_TICKS,
  ARIZONA_ID,
  ARIZONA_LAT,
  ARIZONA_LENGTH_M,
  ARIZONA_LON,
  ARIZONA_POINT_PENALTY,
  ARIZONA_RANGE_M,
  ARIZONA_SHOT_DAMAGE,
  ARIZONA_STREET_REACH_M,
  ARIZONA_TURRETS,
  TICK_MS,
  arizonaForRoute,
  arizonaHullHit,
  createRoom,
  distanceM,
  enter,
  offset,
  stepRoom,
} from '../room.mjs';

/** The lake's north shore, which is where a Tempe street runs. */
function lakeRoute(count = 30, startLat = 33.4306, startLon = -111.9431) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.00002,
    lon: startLon + index * 0.0002,
  }));
}

/** A Phoenix street: 13 km east of the lake, and not her business. */
function phoenixRoute(count = 30) {
  return Array.from({ length: count }, (_, index) => ({
    lat: 33.45 + index * 0.0001,
    lon: -112.07,
  }));
}

/**
 * One car, parked where the test wants it.
 *
 * A car with no input drifts into checkpoints and is put back on the grid when
 * it completes a lap, which is a real rule and the wrong variable in a test
 * about guns: `stepParked` re-states the spot every tick, the way a page holding
 * a car there would.
 */
function parked(room, lat, lon, name = 'Target') {
  const joined = enter(room, { name, route: lakeRoute() }, 1_000);
  const live = room.players.get(joined.id);
  const spot = { id: joined.id, live, lat, lon };
  hold(spot);
  return spot;
}

function hold(spot) {
  spot.live.player.lat = spot.lat;
  spot.live.player.lon = spot.lon;
}

function stepParked(room, spot, count, startMs = 1_000) {
  hold(spot);
  for (let step = 1; step <= count; step += 1) {
    stepRoom(room, startMs + step * TICK_MS);
    hold(spot);
  }
}

/** A ball in flight, so a hit can be tested without waiting for the guns. */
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

test('she is awake only on a street that comes near the lake', () => {
  assert.equal(arizonaForRoute(phoenixRoute()).active, false);
  assert.equal(arizonaForRoute([]).active, false);
  const near = arizonaForRoute(lakeRoute());
  assert.equal(near.active, true);
  assert.equal(near.turrets.length, 4, 'four triple turrets, four guns in the room');
});

test('her four turrets stand on her own hull, bow to stern', () => {
  const ship = arizonaForRoute(lakeRoute());
  const west = [];
  for (const turret of ship.turrets) {
    const along = distanceM(turret.lat, turret.lon, ARIZONA_LAT, ARIZONA_LON);
    assert.ok(along <= ARIZONA_LENGTH_M / 2 + 0.5, `a turret is ${along.toFixed(1)} m from the centre`);
    assert.ok(arizonaHullHit(turret.lat, turret.lon, 5), 'a turret must be over her hull');
    west.push((turret.lon - ARIZONA_LON) * 111_320 * Math.cos((ARIZONA_LAT * Math.PI) / 180));
  }
  // Heading 275° puts her bow west: the two forward stations are west of the
  // berth and the two aft ones east, which is the order `ARIZONA_TURRETS` lists.
  assert.ok(west[0] < 0 && west[1] < 0, 'the forward pair should be toward the bow');
  assert.ok(west[2] > 0 && west[3] > 0, 'the aft pair should be toward the stern');
  assert.ok(
    ARIZONA_TURRETS.every((turret) => Number.isFinite(turret.heightM) && turret.heightM > 0),
  );
});

test('her upper works are hull: on the deck yes, in the lake no, over the masthead no', () => {
  assert.equal(arizonaHullHit(ARIZONA_LAT, ARIZONA_LON, 5), true);
  assert.equal(arizonaHullHit(ARIZONA_LAT, ARIZONA_LON, 40), false, 'above her guns');
  const [abeamLat, abeamLon] = offset(ARIZONA_LAT, ARIZONA_LON, 25, 185);
  assert.equal(arizonaHullHit(abeamLat, abeamLon, 5), false, '25 m abeam is open water');
  const [bowLat, bowLon] = offset(ARIZONA_LAT, ARIZONA_LON, 100, 275);
  assert.equal(arizonaHullHit(bowLat, bowLon, 5), false, 'past the bow is open water');
});

test('a car in her water is fired on by a turret that had to swing to it', () => {
  const room = createRoom();
  const [lat, lon] = offset(ARIZONA_LAT, ARIZONA_LON, 300, 95);
  const spot = parked(room, lat, lon);
  spot.live.player.score = 5;

  stepParked(room, spot, 260);
  const shells = room.shots.filter((ball) => ball.shooter === ARIZONA_ID);
  assert.ok(shells.length > 0, 'the lake never fired a shot');
  assert.ok(
    room.arizona.turrets.some((item) => item.targetId === spot.id || item.reloadAtTick > 0),
    'a turret should have taken the car under fire',
  );
  assert.ok(
    room.arizona.turrets.some((item) => item.reloadAtTick > 0),
    'a turret that fired must reload',
  );
});

test('a car across the valley is left alone', () => {
  const room = createRoom();
  const [lat, lon] = offset(ARIZONA_LAT, ARIZONA_LON, ARIZONA_RANGE_M + 200, 275);
  const spot = parked(room, lat, lon);
  stepParked(room, spot, 200);
  assert.equal(room.shots.filter((ball) => ball.shooter === ARIZONA_ID).length, 0);
});

test('a shell from the lake costs a point and hits harder than the bird', () => {
  const room = createRoom();
  const spot = parked(room, ...offset(ARIZONA_LAT, ARIZONA_LON, 300, 275));
  spot.live.player.score = 4;
  ballOf(room, ARIZONA_ID, spot.live.player.lat, spot.live.player.lon, 1.5);

  stepRoom(room, 1_000);
  assert.equal(spot.live.player.score, 4 - ARIZONA_POINT_PENALTY);
  assert.equal(spot.live.player.health, 100 - ARIZONA_SHOT_DAMAGE);
  assert.equal(room.splats.at(-1)?.shooter, ARIZONA_ID, 'the page can name the ship in its feed');
});

test('a shell from the lake cannot take a point from a driver who has none', () => {
  const room = createRoom();
  const spot = parked(room, ...offset(ARIZONA_LAT, ARIZONA_LON, 300, 275));
  ballOf(room, ARIZONA_ID, spot.live.player.lat, spot.live.player.lon, 1.5);
  stepRoom(room, 1_000);
  assert.equal(spot.live.player.score, 0);
});

test('paint on her hull is absorbed: no splat, no point, no kill', () => {
  const room = createRoom();
  const shooter = enter(room, { name: 'Ace', route: lakeRoute() }, 1_000);
  const live = room.players.get(shooter.id);
  // A car's ball, on her deck, 60 m down the hull from the berth.
  const [lat, lon] = offset(ARIZONA_LAT, ARIZONA_LON, 60, 275);
  ballOf(room, shooter.id, lat, lon, 4);

  stepRoom(room, 1_000);
  assert.equal(room.shots.length, 0, 'the ball broke on her');
  assert.equal(room.splats.length, 0, 'there is nothing to splash on 30 m of steel');
  assert.equal(live.player.score, 0, 'shooting an antagonist must not pay');
});

test('her own shells fly past her hull instead of breaking on it', () => {
  const room = createRoom();
  parked(room, ...offset(ARIZONA_LAT, ARIZONA_LON, 300, 275), 'A');
  // A shell fired from a forward turret: inside her footprint, above the deck,
  // and it must not be absorbed by the ship that fired it.
  const [lat, lon] = offset(ARIZONA_LAT, ARIZONA_LON, 20, 275);
  assert.equal(arizonaHullHit(lat, lon, 10), true);
  ballOf(room, ARIZONA_ID, ARIZONA_LAT, ARIZONA_LON, 10);
  stepRoom(room, 1_000);
  assert.ok(
    room.shots.some((ball) => ball.shooter === ARIZONA_ID),
    'her shell was absorbed by her own hull',
  );
});

test('her shells live long enough to cross the lake', () => {
  const room = createRoom();
  const [lat, lon] = offset(ARIZONA_LAT, ARIZONA_LON, 300, 275);
  const spot = parked(room, lat, lon);
  spot.live.player.score = 5;
  stepParked(room, spot, 320);
  // Something reached the car, or at least survived past a car's 38 m reach.
  const reached = spot.live.player.health < 100 || spot.live.player.score < 5;
  assert.ok(reached, 'nothing from the lake ever landed');
  assert.ok(ARIZONA_BALL_TICKS > 60, 'a 650 m shell needs more than a car ball’s clock');
  assert.ok(ARIZONA_STREET_REACH_M > ARIZONA_RANGE_M, 'her street reach must cover her guns');
});
