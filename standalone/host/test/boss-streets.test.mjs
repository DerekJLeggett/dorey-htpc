/**
 * Which monster a street raises.
 *
 * A room is handed a ROUTE and no city name, so a bounding box is the whole of
 * a city's identity here (`host/boss-streets.json`). The failure this guards is
 * a quiet one: a box that is off by a degree still runs — it just puts a fire
 * bird over Tokyo, or a kaiju over Phoenix, and nothing throws.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { BOSS_STREETS, DEFAULT_BOSS, bossOfRoute } from '../room.mjs';

const CITY_STREETS = [
  ['Phoenix', 'phoenix', 33.45, -112.07],
  ['Tokyo', 'godzilla', 35.68, 139.76],
  ['New York', 'kong', 40.75, -73.99],
];

test('each city raises the monster it is known for', () => {
  for (const [city, boss, lat, lon] of CITY_STREETS) {
    assert.equal(bossOfRoute([{ lat, lon }]), boss, city);
  }
});

test('anywhere else keeps the fire bird', () => {
  // London is in no box, so the street still gets the room's default foe
  // rather than going without one.
  assert.equal(bossOfRoute([{ lat: 51.5074, lon: -0.1278 }]), DEFAULT_BOSS);
});

test('the box edges are inclusive, because a street can start on one', () => {
  for (const box of BOSS_STREETS) {
    for (const [lat, lon] of [
      [box.minLat, box.minLon],
      [box.maxLat, box.maxLon],
    ]) {
      assert.equal(bossOfRoute([{ lat, lon }]), box.boss);
    }
  }
});

test("the monster is the street's head, not a later point on it", () => {
  const route = [
    { lat: 51.5074, lon: -0.1278 },
    { lat: 33.45, lon: -112.07 },
  ];
  assert.equal(bossOfRoute(route), DEFAULT_BOSS);
});

test('a room without a usable route gets the default foe', () => {
  for (const route of [
    undefined,
    null,
    [],
    [{ lat: Number.NaN, lon: 0 }],
    [{ lat: 33.45 }],
    [{ longitude: -112.07 }],
  ]) {
    assert.equal(bossOfRoute(route), DEFAULT_BOSS);
  }
});

test('the list names only foes the room can raise', () => {
  const known = new Set(CITY_STREETS.map(([, boss]) => boss));
  assert.deepEqual(new Set(BOSS_STREETS.map((box) => box.boss)), known);
});
