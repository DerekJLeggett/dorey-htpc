import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_PLAYERS, RoomHub, snapshot } from '../room.mjs';

/**
 * What a room costs on the wire and on the clock.
 *
 * The numbers here are budgets, not measurements: a full room was measured at
 * ~5 KB and ~0.05 ms per tick (2026-12-06, Node 26, Windows), and the point of
 * this file is that a change which quietly puts the route back in the tick — or
 * into a second serialisation per listener — fails here instead of on a VM
 * bill.
 */
const ROUTE_POINTS = 400;
/** A 24-player tick with the route omitted; measured ~5 KB, with room to grow. */
const STEADY_TICK_BYTES = 8 * 1024;
/** The one message a joiner gets with the route in it. */
const WORLD_BYTES = 32 * 1024;
/** 50 ms is the tick's real budget: this is a regression guard, not a stopwatch. */
const TICK_CEILING_MS = 5;

function routeOf(count) {
  return Array.from({ length: count }, (_, index) => ({
    lat: 33.45 + index * 0.0001,
    lon: -111.9 + index * 0.0001,
  }));
}

/** A room filled to MAX_PLAYERS, every car on the throttle and firing. */
function fullRoom() {
  const hub = new RoomHub();
  const route = routeOf(ROUTE_POINTS);
  const ids = [];
  for (let index = 0; index < MAX_PLAYERS; index += 1) {
    const entered = hub.enter({ name: `driver${index}`, route, mode: index % 4 === 0 ? 'fly' : 'drive' });
    assert.ok(entered, 'the room should seat every player up to MAX_PLAYERS');
    ids.push(entered.id);
  }
  let sequence = 0;
  const drive = (tick) => {
    for (const id of ids) {
      sequence += 1;
      hub.input(id, {
        kind: 'input',
        throttle: true,
        steering: Math.sin(tick / 20) * 0.8,
        fire: true,
        rise: tick % 7 === 0,
        seq: sequence,
      });
    }
  };
  return { hub, ids, drive };
}

test('a joiner’s world carries the route the ticks will not repeat', () => {
  const { hub } = fullRoom();
  const joinerWorld = JSON.parse(hub.worldJson());
  assert.equal(joinerWorld.route.length, ROUTE_POINTS);
  assert.equal(joinerWorld.kind, 'snapshot');
  assert.ok(joinerWorld.players.length === MAX_PLAYERS);

  // A tick after the world has already been sent says "unchanged" by omission.
  hub.tick();
  const tick = JSON.parse(hub.snapshotJson());
  assert.equal(tick.route, undefined, 'the tick must not carry the route');
  assert.equal(snapshot(hub.room).route, undefined, 'the snapshot body has no route');
});

test('a route that arrives after somebody is seated still reaches them, once', () => {
  const hub = new RoomHub();
  hub.enter({ name: 'early' });
  hub.tick();
  // The first joiner had no street; this one brings the room's route.
  hub.enter({ name: 'bringing a street', route: routeOf(ROUTE_POINTS) });
  const noticed = [];
  hub.subscribe((body) => noticed.push(JSON.parse(body)));
  hub.tick();
  hub.tick();
  assert.ok(noticed[0].route, 'the tick that adopts a route must carry it');
  assert.equal(noticed[1].route, undefined, 'and only that tick');
});

test('a full room’s tick stays inside the wire and time budgets', () => {
  const { hub, drive } = fullRoom();

  // Warm up: the JIT should have seen the physics before anything is timed.
  for (let tick = 0; tick < 200; tick += 1) {
    drive(tick);
    hub.tick();
  }

  const bodies = [];
  const started = performance.now();
  for (let tick = 0; tick < 400; tick += 1) {
    drive(tick);
    hub.tick();
    bodies.push(hub.snapshotJson().length);
  }
  const tickMs = (performance.now() - started) / 400;

  assert.equal(bodies.every((bytes) => bytes <= STEADY_TICK_BYTES), true, `every tick must fit ${STEADY_TICK_BYTES} bytes`);
  // 20 ticks a second of the same body, which is what one watching browser pulls.
  const perClientMbps = (bodies[0] * 20 * 8) / 1e6;
  assert.ok(perClientMbps < 1.2, `one client should stay under 1.2 Mbit/s, got ${perClientMbps.toFixed(2)}`);
  assert.ok(tickMs < TICK_CEILING_MS, `a tick took ${tickMs.toFixed(3)} ms, over the ${TICK_CEILING_MS} ms ceiling`);

  const joiner = hub.worldJson().length;
  assert.ok(joiner <= WORLD_BYTES, `the joiner's world is ${joiner} bytes, over ${WORLD_BYTES}`);
  // The whole point: the route is most of the joiner's world and none of a tick.
  assert.ok(joiner > bodies[0] * 2, 'the route should dominate the joiner’s world but never a tick');
});
