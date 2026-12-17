// The battle assistant's arithmetic: contacts in the driver's frame, a lead
// warning for a ball that will pass through them, and traffic closing in front.
//
// The page's HUD and its voice both read these numbers, so they are tested
// without a room: a pose is a lat/lon and a bearing, and a threat is geometry.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assistantContacts,
  assistantShip,
  closestApproach,
  clockDirection,
  collisionCallout,
  contactTypeLabel,
  directionsAnswer,
  directionsQuestion,
  encouragement,
  incomingThreat,
  lockCallout,
  mapEdgeCallout,
  policeWarning,
  trafficAhead,
} from '../src/app/services/battle-assistant.util.ts';
import {
  createRoom,
  enter,
  offset,
  snapshot,
  stepShots,
} from '../../host/room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

const NORTH_M = 1 / 111_320;
const EAST_M = 1 / 111_320;

const self = {
  id: 'me',
  name: 'Me',
  lat: 0,
  lon: 0,
  bearing: 0,
  altitude: 0,
  mode: 'drive',
  health: 100,
  speedMph: 0,
};

test('a contact is typed, ranged and placed on the driver’s clock', () => {
  const car = {
    id: 'ace',
    name: 'Ace',
    lat: 30 * NORTH_M,
    lon: 0,
    bearing: 0,
    altitude: 0,
    mode: 'drive',
    health: 100,
  };
  const plane = {
    id: 'pilot',
    name: 'Pilot',
    lat: 0,
    lon: 30 * EAST_M,
    bearing: 90,
    altitude: 30,
    mode: 'fly',
    health: 100,
  };
  const [byCar, byPlane] = assistantContacts(self, [car, plane], null, 2);
  assert.equal(byCar.typeLabel, 'CAR');
  assert.equal(byCar.clock, '12 o’clock');
  assert.equal(byCar.bearingDeg, 0);
  assert.equal(byCar.elevationText, 'LEVEL');
  assert.equal(byCar.rangeText, '30 m');

  assert.equal(byPlane.typeLabel, 'PLANE');
  assert.equal(byPlane.clock, '3 o’clock');
  assert.ok(Math.abs(byPlane.bearingDeg - 90) < 1e-9);
  assert.ok(Math.abs(byPlane.elevationDeg - 45) < 0.1, `${byPlane.elevationDeg}`);
  assert.equal(byPlane.elevationText, '+45°');
});

test('the street’s foe is a contact of its own, and the locked one leads the list', () => {
  const near = {
    id: 'near',
    name: 'Near',
    lat: 10 * NORTH_M,
    lon: 0,
    bearing: 0,
    altitude: 0,
    mode: 'drive',
    health: 100,
  };
  const foe = {
    id: 'phoenix',
    name: 'Phoenix',
    lat: -50 * NORTH_M,
    lon: 0,
    bearing: 180,
    altitude: 20,
    mode: 'fly',
    health: 80,
  };
  const contacts = assistantContacts(self, [near, foe], 'phoenix', 3);
  assert.equal(contacts[0].id, 'phoenix', 'the room’s lock is what the assistant names first');
  assert.equal(contacts[0].typeLabel, 'MONSTER');
  assert.equal(contacts[0].name, 'Phoenix');
  assert.equal(contacts[0].clock, '6 o’clock');
  assert.ok(Math.abs(contacts[0].elevationDeg - 21.8) < 0.1);
  assert.equal(contacts[0].hot, true);
  assert.equal(contacts[1].id, 'near');
});

test('dead, distant and self rows are not contacts', () => {
  const dead = {
    id: 'dead',
    name: 'Dead',
    lat: 5 * NORTH_M,
    lon: 0,
    bearing: 0,
    altitude: 0,
    mode: 'drive',
    health: 0,
  };
  const distant = {
    id: 'far',
    name: 'Far',
    lat: 300 * NORTH_M,
    lon: 0,
    bearing: 0,
    altitude: 0,
    mode: 'drive',
    health: 100,
  };
  assert.deepEqual(assistantContacts(self, [dead, distant, self], null), []);
  assert.deepEqual(assistantContacts(null, [dead], null), []);
});

test('a clock is a bearing from the nose, and north is twelve', () => {
  assert.equal(clockDirection(0, 0), '12 o’clock');
  assert.equal(clockDirection(0, 90), '3 o’clock');
  assert.equal(clockDirection(0, 180), '6 o’clock');
  assert.equal(clockDirection(355, 5), '12 o’clock');
  assert.equal(clockDirection(90, 0), '9 o’clock');
});

test('the closest approach is the miss distance, not the current range', () => {
  const pass = closestApproach(
    { east: 30, north: 0, up: 0 },
    { east: -40, north: 0, up: 0 },
  );
  assert.ok(pass);
  assert.ok(Math.abs(pass.seconds - 0.75) < 1e-9);
  assert.ok(pass.metres < 1e-9);
  assert.equal(
    closestApproach({ east: 30, north: 0, up: 0 }, { east: 0, north: 0, up: 0 }),
    null,
    'a stationary ball has no approach to price',
  );
  assert.equal(
    closestApproach({ east: 30, north: 0, up: 0 }, { east: 40, north: 0, up: 0 }),
    null,
    'opening is not approaching',
  );
});

test('incoming fire is a ball that will actually pass through the driver', () => {
  const motion = (east, north, up = 0) => ({
    shot: { id: 7, shooter: 'ace', lat: 0, lon: 30 * EAST_M, altitude: 1 },
    east,
    north,
    up,
  });
  const crossing = incomingThreat({ ...self, altitude: 1 }, [motion(-40, 0)]);
  assert.ok(crossing, 'a 40 m/s ball crossing 30 m out is incoming');
  assert.equal(crossing.clock, '3 o’clock');
  assert.ok(Math.abs(crossing.seconds - 0.75) < 1e-9);
  assert.equal(crossing.rangeText, '30 m');

  assert.equal(
    incomingThreat({ ...self, altitude: 1 }, [motion(0, 40)]),
    null,
    'a ball passing 30 m wide is not incoming',
  );
  assert.equal(
    incomingThreat({ ...self, altitude: 1 }, [motion(40, 0)]),
    null,
    'a ball running away is not incoming',
  );
  const overhead = {
    shot: { id: 8, shooter: 'ace', lat: 0, lon: 30 * EAST_M, altitude: 20 },
    east: -40,
    north: 0,
    up: 0,
  };
  assert.equal(
    incomingThreat({ ...self, altitude: 1 }, [overhead]),
    null,
    'a ball 19 m overhead passes over, however close its shadow',
  );
});

test('traffic ahead is close, in the nose cone and actually closing', () => {
  const ahead = {
    id: 'slow',
    name: 'Slow',
    lat: 15 * NORTH_M,
    lon: 0,
    bearing: 0,
    altitude: 0,
    mode: 'drive',
    health: 100,
    speedMph: 4.5,
  };
  const warning = trafficAhead(
    { ...self, speedMph: 22.4 },
    [ahead],
  );
  assert.ok(warning, 'a slower car 15 m ahead is a collision risk');
  assert.equal(warning.id, 'slow');
  assert.equal(warning.clock, '12 o’clock');
  assert.ok(warning.seconds > 1 && warning.seconds < 2);
  assert.match(warning.advice, /Brake/);

  const beside = { ...ahead, lat: 0, lon: 15 * EAST_M, speedMph: 0 };
  assert.equal(
    trafficAhead({ ...self, speedMph: 22.4 }, [beside]),
    null,
    'a car alongside is a contact, not a collision',
  );
  assert.equal(
    trafficAhead({ ...self, speedMph: 22.4 }, [{ ...ahead, speedMph: 22.4 }]),
    null,
    'a convoy at the same speed is not closing',
  );
  assert.equal(
    trafficAhead({ ...self, speedMph: 22.4 }, [{ ...ahead, altitude: 20, mode: 'fly' }]),
    null,
    'a plane over the roof is not traffic on the road',
  );
});

test('encouragement names the target and changes with a streak', () => {
  const first = encouragement('Ace', 1);
  assert.match(first, /Ace/);
  const streak = encouragement('Ace', 3);
  assert.match(streak, /Ace/);
  assert.notEqual(first, streak);
  assert.equal(contactTypeLabel('monster'), 'MONSTER');
  assert.match(collisionCallout('building', 'S'), /S/);
  assert.match(collisionCallout('building', 'S'), /brake/i);
  assert.match(collisionCallout('traffic'), /Traffic/i);
});

test('the map edge speaks the crossing, its last seconds and the return', () => {
  assert.match(mapEdgeCallout('outside'), /turn back/i);
  assert.match(mapEdgeCallout('final'), /three seconds/i);
  assert.equal(mapEdgeCallout('returned'), 'Back on the map.');
});

test('the anchored battleship is a typed contact inside her gun range', () => {
  const berth = { lat: 500 * NORTH_M, lon: 0, headingDeg: 275 };
  const ship = assistantShip(self, berth);
  assert.ok(ship, '500 m is inside her 650 m battery');
  assert.equal(ship.typeLabel, 'SHIP');
  assert.equal(ship.name, 'USS Arizona');
  assert.equal(ship.clock, '12 o’clock');
  assert.equal(ship.rangeText, '500 m');
  assert.match(ship.detail ?? '', /650/);

  const far = { ...berth, lat: 700 * NORTH_M };
  assert.equal(assistantShip(self, far), null, 'beyond 650 m she cannot reach us');
  assert.equal(assistantShip(null, berth), null);
});

test('a live room snapshot feeds the incoming-ball warning', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'Target', route: routeOf(30) }, 1_000);
  const victim = room.players.get(entered.id);
  const [lat, lon] = offset(victim.player.lat, victim.player.lon, 30, 90);
  room.shots.push({
    id: 9_001,
    shooter: 'raider',
    lat,
    lon,
    altitude: 1.2,
    east: -40,
    north: 0,
    up: 0,
    bornTick: room.tick,
  });
  const before = snapshot(room);
  room.tick += 1;
  stepShots(room, 0.05, 2_000);
  const after = snapshot(room);
  const first = before.shots.find((shot) => shot.id === 9_001);
  const second = after.shots.find((shot) => shot.id === 9_001);
  assert.ok(first && second, 'the room still has the ball one tick later');
  const seconds = (after.tick - before.tick) * 0.05;
  const motion = {
    shot: second,
    east:
      ((second.lon - first.lon) *
        111_320 *
        Math.cos((victim.player.lat * Math.PI) / 180)) /
      seconds,
    north: ((second.lat - first.lat) * 111_320) / seconds,
    up: (second.altitude - first.altitude) / seconds,
  };
  const threat = incomingThreat(victim.player, [motion]);
  assert.ok(threat, 'a ball the room is flying at the car is called incoming');
  assert.equal(threat.clock, '3 o’clock');
  assert.ok(threat.seconds > 0 && threat.seconds < 1);
});

test('a police cruiser is a typed contact and a pursuit warning', () => {
  const unit = {
    id: 'police-1',
    name: 'Police',
    lat: 20 * NORTH_M,
    lon: 0,
    bearing: 0,
    altitude: 0,
    mode: 'drive',
    health: 1,
    speedMph: 40,
  };
  const [contact] = assistantContacts(self, [unit], null, 1);
  assert.equal(contact.typeLabel, 'POLICE');
  assert.equal(contact.isFoe, true);
  assert.equal(contact.clock, '12 o’clock');
  const warning = policeWarning(self, [unit], 90);
  assert.ok(warning);
  assert.equal(warning.id, 'police-1');
  assert.equal(warning.rangeText, '20 m');
  assert.equal(warning.speedMph, 40);
});

test('directions pick the nearest matching place and turn from the nose', () => {
  const places = [
    { id: 'h', name: 'Mercy Hospital', kind: 'hospital', lat: 300 * NORTH_M, lon: 0 },
    { id: 'c', name: 'Corner Cafe', kind: 'cafe', lat: 0, lon: 100 * EAST_M },
    { id: 'p', name: '', kind: 'pharmacy', lat: -500 * NORTH_M, lon: 0 },
  ];
  assert.equal(directionsQuestion('directions to the nearest hospital'), true);
  assert.equal(directionsQuestion('how do I get to Mercy'), true);
  assert.equal(directionsQuestion('where is the monster'), false);
  // Battle questions are not place questions: "nearest player" must stay with
  // the contact parser rather than being answered with "which place?".
  assert.equal(directionsQuestion('where is the nearest player'), false);
  assert.equal(directionsQuestion('where is the nearest car'), false);

  const hospital = directionsAnswer('directions to the nearest hospital', self, places);
  assert.match(hospital, /Continue straight/);
  assert.match(hospital, /Mercy Hospital/);
  assert.match(hospital, /300 metres/);
  assert.match(hospital, /12 o’clock/);

  const coffee = directionsAnswer('take me to a coffee shop', self, places);
  assert.match(coffee, /Turn right/);
  assert.match(coffee, /Corner Cafe/);

  const pharmacy = directionsAnswer('where is the nearest pharmacy', self, places);
  assert.match(pharmacy, /Turn around/);
  assert.match(pharmacy, /pharmacy/i);

  const named = directionsAnswer('directions to Mercy', self, places);
  assert.match(named, /Mercy Hospital/);

  assert.match(
    directionsAnswer('directions to a hospital', null, places),
    /position/i,
  );
  assert.match(
    directionsAnswer('directions to a hospital', self, []),
    /places on this street/i,
  );
});

test('a lock callout says what it is, where it is and how high', () => {
  const foe = {
    id: 'phoenix',
    name: 'Phoenix',
    lat: 20 * NORTH_M,
    lon: 20 * EAST_M,
    bearing: 0,
    altitude: 20,
    mode: 'fly',
    health: 100,
  };
  const [contact] = assistantContacts(self, [foe], 'phoenix', 1);
  const line = lockCallout(contact);
  assert.match(line, /Phoenix/);
  assert.match(line, /monster/);
  assert.match(line, /o’clock/);
  assert.match(line, /degrees up|level/);
});
