/**
 * The map's edge: a five-mile corridor around the street.
 *
 * The failures worth testing are the two halves of the rule — a car that can
 * drive off the map, and a boundary that leaves the far end of a long street
 * outside its own map.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GRACE_MS,
  MAP_MARGIN_M,
  MAP_MAX_RADIUS_M,
  MAP_MIN_RADIUS_M,
  MAP_RADIUS_M,
  MAP_RETURN_MS,
  RoomHub,
  applyInput,
  clampToRoute,
  createRoom,
  enter,
  mapRadiusFromMiles,
  matchRow,
  offset,
  provideRoute,
  routeAwayM,
  setMapRadius,
  startMatch,
  stepMatch,
  stepRoom,
  undoMapRadius,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/** A point on the street, halfway along it. */
const ROUTE = routeOf(20);
const MID = ROUTE[Math.floor(ROUTE.length / 2)];

test('the map is five miles either side of the street', () => {
  assert.equal(MAP_RADIUS_M, 5 * 1609.344);
  // On the tarmac there is nothing to be away from.
  assert.ok(routeAwayM(ROUTE, MID.lat, MID.lon) < 0.5);

  const [nearLat, nearLon] = offset(MID.lat, MID.lon, MAP_RADIUS_M - 50, 90);
  assert.ok(routeAwayM(ROUTE, nearLat, nearLon) < MAP_RADIUS_M);

  const [farLat, farLon] = offset(MID.lat, MID.lon, MAP_RADIUS_M + 500, 90);
  assert.ok(routeAwayM(ROUTE, farLat, farLon) > MAP_RADIUS_M);

  // The reason for a corridor: the street's own far end is inside its map.
  const end = ROUTE[ROUTE.length - 1];
  assert.ok(routeAwayM(ROUTE, end.lat, end.lon) < 0.5);
});

test('a step past the edge is pulled back to it, and an inside step is not', () => {
  const [outLat, outLon] = offset(MID.lat, MID.lon, MAP_RADIUS_M + 500, 90);
  const clamped = clampToRoute(ROUTE, outLat, outLon);
  const away = routeAwayM(ROUTE, clamped.lat, clamped.lon);
  assert.ok(Math.abs(away - MAP_RADIUS_M) < 2, `expected the edge, got ${away} m`);

  const [inLat, inLon] = offset(MID.lat, MID.lon, 100, 90);
  assert.deepEqual(clampToRoute(ROUTE, inLat, inLon), { lat: inLat, lon: inLon });
});

test('a car driving outward is held at the edge, and still gets there', () => {
  const room = createRoom();
  provideRoute(room, routeOf(20));
  const joined = enter(room, { name: 'Edge' }, 1_000);
  assert.ok(joined);
  const live = room.players.get(joined.id);

  // Start just inside the corridor, pointing straight out of it at the road's
  // side. Seven seconds at speed is more than enough to cross it.
  const [lat, lon] = offset(MID.lat, MID.lon, MAP_RADIUS_M - 15, 90);
  live.player.lat = lat;
  live.player.lon = lon;
  live.player.bearing = 90;
  live.player.speedMph = 110;

  let now = 1_000;
  let furthest = 0;
  let outside = false;
  let cameBack = false;
  for (let tick = 0; tick < 140; tick += 1) {
    now += 50;
    applyInput(room, joined.id, { kind: 'input', seq: tick + 1, throttle: true }, now);
    stepRoom(room, now);
    const away = routeAwayM(room.route, live.player.lat, live.player.lon);
    furthest = Math.max(furthest, away);
    if (away > MAP_RADIUS_M + 1) {
      outside = true;
    } else if (outside) {
      cameBack = true;
    }
  }

  assert.ok(
    furthest <= MAP_RADIUS_M + MAP_MARGIN_M + 2,
    `a car may drift only into the shoulder (${furthest} m)`,
  );
  assert.ok(outside, 'the car did reach the edge');
  assert.ok(cameBack, 'and the countdown brought it back onto the edge');
});

test('a room can play a smaller or larger map, within bounds', () => {
  const hub = new RoomHub({ radiusMiles: 2 });
  hub.enter({ name: 'Tight', route: routeOf(20) });
  const map = JSON.parse(hub.snapshotJson()).map;
  assert.ok(Math.abs(map.radiusM - 2 * 1609.344) < 1e-6);
  assert.equal(JSON.parse(hub.statusJson()).map.radiusM, map.radiusM);

  assert.equal(mapRadiusFromMiles('nonsense'), MAP_RADIUS_M);
  assert.equal(mapRadiusFromMiles(5), MAP_RADIUS_M);
  assert.equal(mapRadiusFromMiles(0.1), MAP_MIN_RADIUS_M);
  assert.equal(mapRadiusFromMiles(999), MAP_MAX_RADIUS_M);
});

test('a street may bring its own radius', () => {
  const room = createRoom({ radiusMiles: 5 });
  provideRoute(room, routeOf(20), { radiusMiles: 1.5 });
  assert.ok(Math.abs(room.mapRadiusM - 1.5 * 1609.344) < 1e-6);

  // A joiner that brings the street can bring the map with it.
  const joined = createRoom({ radiusMiles: 5 });
  enter(joined, { name: 'Bringer', route: routeOf(20), radiusMiles: 2 }, 1_000);
  assert.ok(Math.abs(joined.mapRadiusM - 2 * 1609.344) < 1e-6);
});

test('a drift outside the corridor counts down, then the room returns the car', () => {
  const room = createRoom();
  provideRoute(room, routeOf(20));
  const joined = enter(room, { name: 'Lost' }, 1_000);
  assert.ok(joined);
  const live = room.players.get(joined.id);

  // Twenty metres past the edge: inside the shoulder, so the room lets the car
  // be there and starts its clock instead of snapping it back at once.
  const [lat, lon] = offset(MID.lat, MID.lon, MAP_RADIUS_M + 20, 90);
  live.player.lat = lat;
  live.player.lon = lon;
  live.player.bearing = 90;
  live.player.speedMph = 0;

  let now = 1_000;
  applyInput(room, joined.id, { kind: 'input', seq: 1 }, now);
  stepRoom(room, now);
  assert.ok(
    live.player.edgeMs > 0 && live.player.edgeMs <= MAP_RETURN_MS,
    'the row carries the countdown',
  );

  for (let tick = 0; tick < 120; tick += 1) {
    now += 50;
    applyInput(room, joined.id, { kind: 'input', seq: tick + 2 }, now);
    stepRoom(room, now);
  }
  assert.equal(live.player.edgeMs, undefined, 'the countdown is over');
  const away = routeAwayM(room.route, live.player.lat, live.player.lon);
  assert.ok(away <= MAP_RADIUS_M + 1, `the room returned the car (${away} m)`);
  assert.equal(live.player.speedMph, 0);
});

test('a live room resizes its map, and pulls a car inside it', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const joined = hub.enter({ name: 'Resize', route: routeOf(20) });
  assert.ok(joined);
  const live = hub.room.players.get(joined.id);
  const [lat, lon] = offset(MID.lat, MID.lon, 3 * 1609.344, 90);
  live.player.lat = lat;
  live.player.lon = lon;
  live.player.bearing = 90;
  live.player.speedMph = 0;

  assert.equal(hub.setMapRadius(joined.id, 2), true);
  assert.ok(Math.abs(hub.room.mapRadiusM - 2 * 1609.344) < 1e-6);
  assert.equal(JSON.parse(hub.snapshotJson()).map.radiusM, 2 * 1609.344);
  // Three miles out with a two-mile corridor: the shoulder is as far as it may
  // stay, and the next tick's countdown is the rest of the story.
  const away = routeAwayM(hub.room.route, live.player.lat, live.player.lon);
  assert.ok(away <= 2 * 1609.344 + MAP_MARGIN_M + 1, `car at ${away} m`);

  assert.equal(hub.setMapRadius(joined.id, 'nonsense'), false, 'not a size');
  // The first change is spent for this round; the next round opens another.
  hub.room.match.round += 1;
  assert.equal(hub.setMapRadius(joined.id, 0.1), true);
  assert.ok(Math.abs(hub.room.mapRadiusM - MAP_MIN_RADIUS_M) < 1e-6, 'clamped to one mile');
});

test('only the room’s first human may resize the map', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const host = hub.enter({ name: 'Host', route: routeOf(20) });
  const guest = hub.enter({ name: 'Guest' });
  assert.ok(host && guest);
  assert.equal(JSON.parse(hub.snapshotJson()).host, host.id);
  assert.equal(JSON.parse(hub.statusJson()).host, host.id);

  assert.equal(hub.setMapRadius(guest.id, 2), false, 'a guest cannot resize');
  assert.ok(Math.abs(hub.room.mapRadiusM - 5 * 1609.344) < 1e-6);
  assert.equal(hub.setMapRadius(host.id, 2), true);
  assert.ok(Math.abs(hub.room.mapRadiusM - 2 * 1609.344) < 1e-6);
});

test('a host may resize the map once per round', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const host = hub.enter({ name: 'Host', route: routeOf(20) });
  assert.ok(host);
  assert.equal(hub.setMapRadius(host.id, 2), true);
  assert.equal(hub.setMapRadius(host.id, 3), false, 'one change per round');
  assert.ok(Math.abs(hub.room.mapRadiusM - 2 * 1609.344) < 1e-6);

  hub.room.match.round += 1;
  assert.equal(hub.setMapRadius(host.id, 3), true);
  assert.ok(Math.abs(hub.room.mapRadiusM - 3 * 1609.344) < 1e-6);
});

test('a host can undo a resize within ten seconds', () => {
  const room = createRoom({ radiusMiles: 5 });
  provideRoute(room, routeOf(20));
  const host = enter(room, { name: 'Host' }, 1_000);
  const guest = enter(room, { name: 'Guest' }, 1_000);
  assert.ok(host && guest);
  assert.equal(setMapRadius(room, 2, host.id, 1_000), true);
  assert.equal(setMapRadius(room, 3, host.id, 1_100), false, 'the round is spent');
  assert.equal(undoMapRadius(room, guest.id, 1_200), false, 'not the host');

  assert.equal(undoMapRadius(room, host.id, 11_001), false, 'past ten seconds');
  assert.equal(undoMapRadius(room, host.id, 1_500), true);
  assert.ok(Math.abs(room.mapRadiusM - 5 * 1609.344) < 1e-6, 'the old size is back');

  // The undo takes back the change, but the round stays spent.
  assert.equal(setMapRadius(room, 3, host.id, 2_000), false, 'one answer per round');
  assert.ok(Math.abs(room.mapRadiusM - 5 * 1609.344) < 1e-6);
});

test('undo puts back a car the shrink pushed in', () => {
  const room = createRoom({ radiusMiles: 5 });
  provideRoute(room, routeOf(20));
  const host = enter(room, { name: 'Host' }, 1_000);
  assert.ok(host);
  const live = room.players.get(host.id);
  const [lat, lon] = offset(MID.lat, MID.lon, 4 * 1609.344, 90);
  live.player.lat = lat;
  live.player.lon = lon;
  live.player.speedMph = 0;
  const beforeAway = routeAwayM(room.route, lat, lon);

  assert.equal(setMapRadius(room, 2, host.id, 1_000), true);
  const shrunkAway = routeAwayM(room.route, live.player.lat, live.player.lon);
  assert.ok(shrunkAway < 2 * 1609.344 + MAP_MARGIN_M + 1, 'the shrink pulled it in');

  assert.equal(undoMapRadius(room, host.id, 1_200), true);
  const restoredAway = routeAwayM(room.route, live.player.lat, live.player.lon);
  assert.ok(
    Math.abs(restoredAway - beforeAway) < 1,
    `expected the old spot (${beforeAway} m), got ${restoredAway} m`,
  );
});

test('an undo leaves a car that drove back inside alone', () => {
  const room = createRoom({ radiusMiles: 5 });
  provideRoute(room, routeOf(20));
  const host = enter(room, { name: 'Host' }, 1_000);
  assert.ok(host);
  const live = room.players.get(host.id);
  const [outLat, outLon] = offset(MID.lat, MID.lon, 4 * 1609.344, 90);
  live.player.lat = outLat;
  live.player.lon = outLon;
  setMapRadius(room, 2, host.id, 1_000);

  // The driver answered the shrink by coming back well inside it.
  const [inLat, inLon] = offset(MID.lat, MID.lon, 1 * 1609.344, 90);
  live.player.lat = inLat;
  live.player.lon = inLon;
  assert.equal(undoMapRadius(room, host.id, 1_200), true);
  const away = routeAwayM(room.route, live.player.lat, live.player.lon);
  assert.ok(away < 1.1 * 1609.344, `a car inside stays put (${away} m)`);
});

test('when the host is evicted, the next person owns the map', () => {
  const room = createRoom({ radiusMiles: 5 });
  provideRoute(room, routeOf(20));
  const host = enter(room, { name: 'Host' }, 1_000);
  const guest = enter(room, { name: 'Guest' }, 1_000);
  assert.ok(host && guest);
  assert.equal(room.ownerId, host.id);

  // Keep the guest in contact while the host's grace window runs out.
  const late = 1_000 + GRACE_MS + 1;
  room.players.get(guest.id).lastSeenMs = late;
  stepRoom(room, late);
  assert.equal(room.players.has(host.id), false, 'the host was evicted');
  assert.equal(room.ownerId, guest.id, 'the next human inherits the map');
  assert.equal(setMapRadius(room, 2, guest.id), true);
  assert.equal(setMapRadius(room, 2, host.id), false, 'the old owner is nobody now');
});

test('the lobby read carries a corridor sketch, not the whole street', () => {
  const hub = new RoomHub({ radiusMiles: 2 });
  hub.enter({ name: 'Map', route: routeOf(60) });
  const status = JSON.parse(hub.statusJson());
  assert.equal(status.map.radiusM, 2 * 1609.344);
  assert.ok(Array.isArray(status.map.path));
  assert.ok(status.map.path.length >= 2 && status.map.path.length <= 26);
  const [lat, lon] = status.map.path[0];
  assert.ok(Math.abs(lat - 33.45) < 1e-5, 'the sketch starts on the street');
  assert.ok(Math.abs(lon + 112.07) < 1e-5);
  assert.equal(JSON.parse(hub.snapshotJson()).map.path, undefined, 'the tick stays lean');
});

test('the field is held inside the map as well', () => {
  const hub = new RoomHub({ bots: true });
  const joined = hub.enter({ name: 'Solo', route: routeOf(60) });
  assert.ok(joined);
  let now = 1_000;
  for (let tick = 0; tick < 240; tick += 1) {
    now += 50;
    hub.input(joined.id, { kind: 'input', seq: tick + 1, throttle: true }, now);
    stepRoom(hub.room, now);
  }
  for (const live of hub.room.players.values()) {
    const away = routeAwayM(hub.room.route, live.player.lat, live.player.lon);
    assert.ok(away <= MAP_RADIUS_M + 2, `${live.player.id} left the map at ${away} m`);
  }
});

test('the snapshot names the undo window, and clears it when used', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const host = hub.enter({ name: 'Host', route: routeOf(20) });
  assert.ok(host);
  const first = JSON.parse(hub.snapshotJson());
  assert.equal(first.undo, null, 'no change yet, no window');

  assert.equal(hub.setMapRadius(host.id, 2), true);
  const changed = JSON.parse(hub.snapshotJson());
  assert.ok(changed.undo, 'the tick that resizes names the window');
  assert.ok(Math.abs(changed.undo.radiusM - 5 * 1609.344) < 1e-6);
  assert.ok(changed.undo.untilMs > Date.now());

  assert.equal(hub.undoMapRadius(host.id), true);
  const cleared = JSON.parse(hub.snapshotJson());
  assert.equal(cleared.undo, null, 'using the undo closes the window');
});

test('an undo takes the map back but does not reopen the round', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const host = hub.enter({ name: 'Host', route: routeOf(20) });
  assert.ok(host);
  assert.equal(hub.setMapRadius(host.id, 2), true, 'the first change lands');
  assert.equal(hub.undoMapRadius(host.id), true, 'the undo lands');
  assert.ok(Math.abs(hub.room.mapRadiusM - 5 * 1609.344) < 1e-6, 'the old size is back');
  assert.equal(hub.setMapRadius(host.id, 3), false, 'the round stays spent');
  assert.ok(Math.abs(hub.room.mapRadiusM - 5 * 1609.344) < 1e-6);
});

test('the resize lock resets on the next round after an undo', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const host = hub.enter({ name: 'Host', route: routeOf(20) });
  assert.ok(host);
  assert.equal(hub.setMapRadius(host.id, 2), true);
  assert.ok(hub.undoMapRadius(host.id));
  assert.equal(hub.setMapRadius(host.id, 3), false, 'the undo did not reopen it');
  hub.room.match.round += 1;
  assert.equal(hub.setMapRadius(host.id, 3), true, 'the next round opens the next change');
});

test('the standings remember who corrected the map size', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const host = hub.enter({ name: 'Host', route: routeOf(20) });
  assert.ok(host);
  assert.equal(hub.setMapRadius(host.id, 2), true);
  assert.ok(hub.undoMapRadius(host.id));
  assert.deepEqual(hub.room.match.mapFix, {
    id: host.id,
    name: 'Host',
    radiusM: MAP_RADIUS_M,
    resizedBy: { id: host.id, name: 'Host' },
  });
  assert.equal(JSON.parse(hub.snapshotJson()).match.mapFix.id, host.id);
  hub.room.tick = hub.room.match.endsAtTick;
  stepMatch(hub.room);
  assert.equal(matchRow(hub.room).mapFix.name, 'Host', 'the bell keeps the fix');
  startMatch(hub.room);
  assert.equal(hub.room.match.mapFix, null, 'a new round forgets the fix');
});

test('the ended round freezes the map size at the bell', () => {
  const hub = new RoomHub({ radiusMiles: 5 });
  const host = hub.enter({ name: 'Host', route: routeOf(20) });
  assert.ok(host);
  const match = hub.room.match;
  hub.room.tick = match.endsAtTick;
  stepMatch(hub.room);
  assert.equal(match.state, 'ended');
  assert.ok(Math.abs(matchRow(hub.room).mapRadiusM - MAP_RADIUS_M) < 1e-6);
  assert.equal(hub.setMapRadius(host.id, 2), true, 'a break resize can still land');
  assert.ok(
    Math.abs(matchRow(hub.room).mapRadiusM - MAP_RADIUS_M) < 1e-6,
    'the bell size does not move',
  );
  // There was no fix at the bell, so the break undo is not credited to it.
  assert.equal(matchRow(hub.room).mapFix, undefined, 'the bell had no fix');
  assert.equal(hub.undoMapRadius(host.id), true, 'the break undo still takes the size back');
  assert.equal(matchRow(hub.room).mapFix, undefined, 'but not into the ended round');
  assert.ok(Math.abs(matchRow(hub.room).mapRadiusM - MAP_RADIUS_M) < 1e-6);
});

test('a new host cannot undo a resize the old host made', () => {
  const room = createRoom({ radiusMiles: 5 });
  provideRoute(room, routeOf(20));
  const host = enter(room, { name: 'Host' }, 1_000);
  const guest = enter(room, { name: 'Guest' }, 1_000);
  assert.ok(host && guest);
  assert.equal(setMapRadius(room, 2, host.id, 1_100), true);

  const late = 1_000 + GRACE_MS + 1;
  room.players.get(guest.id).lastSeenMs = late;
  stepRoom(room, late);
  assert.equal(room.ownerId, guest.id, 'the guest inherits the map');
  assert.equal(undoMapRadius(room, guest.id, late), false, 'the undo is the resizer’s alone');
  assert.ok(Math.abs(room.mapRadiusM - 2 * 1609.344) < 1e-6, 'the size is unchanged');
});
