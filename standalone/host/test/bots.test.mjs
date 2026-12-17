/**
 * The room's bots: opponents the street seats when nobody else is around.
 *
 * Bots are ordinary player rows with `live.bot` set, so the failures worth
 * testing are the ones about people: a bot that is evicted like a socket, a bot
 * that writes a leaderboard row, a bot that keeps an empty room's clock running,
 * and a field that does not make room for a second human.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BOT_LEVELS,
  BOT_PREFIX,
  BOT_ROOM_CARS,
  HIT_DAMAGE,
  RoomHub,
  SPAWN_SHIELD_TICKS,
  applyInput,
  createRoom,
  enter,
  humanCount,
  provideRoute,
  setBotLevel,
  snapshot,
  stepRoom,
  stepShots,
  syncBots,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

function hubWithDriver({ bots = true, level } = {}) {
  const hub = new RoomHub({ bots, ...(level ? { botLevel: level } : {}) });
  const entered = hub.enter({ name: 'Solo', route: routeOf(30) });
  return { hub, entered };
}

function botIds(room) {
  return [...room.players.keys()].filter((id) => id.startsWith(BOT_PREFIX));
}

function isBotRow(row) {
  return row.id.startsWith(BOT_PREFIX);
}

/** Hold the human's input open so the grace window never expires it. */
function keepAlive(room, id, nowMs, seq) {
  applyInput(room, id, { kind: 'input', seq, throttle: true, steering: 0 }, nowMs);
}

test('a street seats opponents, and the snapshot draws them as drivers', () => {
  const { hub, entered } = hubWithDriver();
  assert.ok(entered);
  assert.equal(humanCount(hub.room), 1);
  assert.equal(botIds(hub.room).length, BOT_ROOM_CARS - 1);

  const wire = snapshot(hub.room);
  const bots = wire.players.filter(isBotRow);
  assert.equal(bots.length, BOT_ROOM_CARS - 1);
  assert.ok(bots.every((bot) => bot.mode === 'drive' && bot.health === 100));

  const status = JSON.parse(hub.statusJson());
  assert.deepEqual(status.bots, { level: 'pro', count: BOT_ROOM_CARS - 1 });
});

test('a bot row says it is a bot, and a person’s row does not', () => {
  const { hub, entered } = hubWithDriver();
  const wire = snapshot(hub.room);
  const bots = wire.players.filter(isBotRow);
  assert.ok(bots.length > 0);
  assert.ok(
    bots.every((row) => row.bot === true),
    'every opponent is labelled, so a scoreboard cannot present one as a person',
  );
  const human = wire.players.find((row) => row.id === entered.id);
  assert.equal(human.bot, undefined, 'a person’s row is unchanged');
});

/**
 * A ball parked on the victim, so the hit is the room's own test and not a
 * simulation that might miss. The shield is about who fired it, so the shooter
 * is the bot and the ball is a normal room ball in every other way.
 */
function ballOn(room, shooterId, victim) {
  room.nextShot = (room.nextShot ?? 0) + 1;
  return {
    id: room.nextShot,
    shooter: shooterId,
    lat: victim.player.lat,
    lon: victim.player.lon,
    altitude: 1,
    east: 0,
    north: 0,
    up: 0,
    bornTick: room.tick,
  };
}

test('a bot’s paint does not land on a car that has just been seated', () => {
  const { hub, entered } = hubWithDriver();
  const room = hub.room;
  const bot = room.players.get(`${BOT_PREFIX}1`);
  const human = room.players.get(entered.id);

  room.shots.push(ballOn(room, bot.player.id, human));
  stepShots(room, 0.05, 1_000);
  assert.equal(human.player.health, 100, 'the spawn shield holds the first paint');
  assert.equal(room.splats.length, 0, 'and a shielded car is not painted');

  // The same ball, once the shield has run out, lands like any other.
  room.tick += SPAWN_SHIELD_TICKS;
  room.shots.push(ballOn(room, bot.player.id, human));
  stepShots(room, 0.05, 1_000);
  assert.equal(human.player.health, 100 - HIT_DAMAGE, 'after the shield, paint lands');
});

test('the shield is a bot’s only: a person’s paint still lands at once', () => {
  const { hub, entered } = hubWithDriver();
  const room = hub.room;
  const human = room.players.get(entered.id);
  const other = hub.enter({ name: 'Other' });
  const shooter = room.players.get(other.id);

  room.shots.push(ballOn(room, shooter.player.id, human));
  stepShots(room, 0.05, 1_000);
  assert.equal(human.player.health, 100 - HIT_DAMAGE);
});

test('a bare room seats nobody: the opponents are asked for', () => {
  const hub = new RoomHub();
  hub.enter({ name: 'Solo', route: routeOf(12) });
  assert.equal(botIds(hub.room).length, 0);
  assert.equal(humanCount(hub.room), 1);
});

test('the field shrinks as people arrive and comes back when they leave', () => {
  const hub = new RoomHub({ bots: true });
  const route = routeOf(30);
  hub.enter({ name: 'one', route });
  assert.equal(botIds(hub.room).length, BOT_ROOM_CARS - 1);

  hub.enter({ name: 'two' });
  assert.equal(botIds(hub.room).length, BOT_ROOM_CARS - 2);

  const three = hub.enter({ name: 'three' });
  assert.equal(botIds(hub.room).length, BOT_ROOM_CARS - 3);

  hub.enter({ name: 'four' });
  assert.equal(botIds(hub.room).length, 0, 'four humans is a field of humans');

  // A human leaving frees a seat for an opponent again, on the room's own tick.
  hub.room.players.delete(three.id);
  syncBots(hub.room, 2_000);
  assert.equal(botIds(hub.room).length, 1);
});

test('bots drive their street: waypoints, checkpoints and laps', () => {
  const { hub, entered } = hubWithDriver();
  const room = hub.room;
  let now = 1_000;
  for (let tick = 0; tick < 600; tick += 1) {
    now += 50;
    keepAlive(room, entered.id, now, tick + 1);
    stepRoom(room, now);
  }
  const bots = botIds(room).map((id) => room.players.get(id));
  assert.equal(bots.length, BOT_ROOM_CARS - 1);
  assert.ok(
    bots.some((bot) => bot.player.lap > 0),
    'a bot should have completed the short street at least once',
  );
  assert.ok(
    bots.some((bot) => bot.shots > 0),
    'opponents fight each other as well as the driver',
  );
});

test('the grace window does not evict an opponent', () => {
  const { hub, entered } = hubWithDriver();
  const room = hub.room;
  const bot = room.players.get(`${BOT_PREFIX}1`);
  bot.lastSeenMs = 0;
  keepAlive(room, entered.id, 60_000, 1);
  stepRoom(room, 60_000);
  assert.ok(room.players.has(bot.player.id), 'a bot has no socket to lose');
  assert.equal(bot.connectedSinceMs, null, 'and no session to accrue');
});

test('a bot never reaches the stats store', () => {
  const rows = [];
  const hub = new RoomHub({ bots: true, stats: { record: (row) => rows.push(row), close: () => {} } });
  hub.enter({ name: 'Solo', route: routeOf(12) });
  hub.flushPlayer(hub.room.players.get(`${BOT_PREFIX}1`));
  assert.equal(rows.length, 0);
});

test('an empty room is idle however many opponents are circling', () => {
  const { hub, entered } = hubWithDriver();
  const room = hub.room;
  room.players.delete(entered.id);
  stepRoom(room, 2_000);
  assert.equal(room.match.state, 'idle', 'the clock belongs to people');
  assert.equal(botIds(room).length, 0, 'and the opponents leave with them');
});

test('difficulty is a level, and the pace follows it', () => {
  const room = createRoom({ bots: true });
  provideRoute(room, routeOf(200));
  enter(room, { name: 'Solo' }, 1_000);
  room.botsEnabled = false; // Hold the field at one bot so the pace is the only variable.
  room.players.delete(`${BOT_PREFIX}2`);
  room.players.delete(`${BOT_PREFIX}3`);

  const travelled = (level) => {
    const solo = createRoom({ bots: true, botLevel: level });
    provideRoute(solo, routeOf(200));
    enter(solo, { name: 'Solo' }, 1_000);
    solo.botsEnabled = false;
    solo.players.delete(`${BOT_PREFIX}2`);
    solo.players.delete(`${BOT_PREFIX}3`);
    const driver = [...solo.players.values()].find((live) => !live.bot);
    const bot = solo.players.get(`${BOT_PREFIX}1`);
    const start = { lat: bot.player.lat, lon: bot.player.lon };
    let now = 1_000;
    for (let tick = 0; tick < 200; tick += 1) {
      now += 50;
      applyInput(solo, driver.player.id, { kind: 'input', seq: tick + 1 }, now);
      stepRoom(solo, now);
    }
    return Math.hypot(
      (bot.player.lat - start.lat) * 111_320,
      (bot.player.lon - start.lon) * 111_320,
    );
  };

  assert.ok(BOT_LEVELS.ace.pace > BOT_LEVELS.pro.pace);
  assert.ok(BOT_LEVELS.pro.pace > BOT_LEVELS.rookie.pace);
  assert.ok(travelled('ace') > travelled('rookie'), 'an ace covers more street than a rookie');
});

test('an unknown difficulty falls back to pro, and a change is published', () => {
  const room = createRoom({ bots: true });
  assert.equal(setBotLevel(room, 'nonsense'), 'pro');
  assert.equal(setBotLevel(room, 'ace'), 'ace');
  provideRoute(room, routeOf(12));
  const hub = new RoomHub({ bots: true, room });
  hub.enter({ name: 'Solo' });
  assert.equal(JSON.parse(hub.statusJson()).bots.level, 'ace');
});
