/**
 * A prebuilt corner and a browser's own corner are one list.
 *
 * The bug this guards: a host that ships a street for a named city, and a page
 * that keeps only whichever list it read last — so either the prebuilt street
 * is ignored or the browser's fresher copy is thrown away.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeByKey } from '../src/app/services/drive.util.ts';

/** The page's own cap (`FREE_ROAM.savedMax`), repeated because that module is
 * WebGL-heavy and this one is the pure merge. */
const MAX = 6;

function row(key, atMs, name = `street ${key}`) {
  return {
    key,
    atMs,
    road: {
      name,
      highway: 'residential',
      points: [
        { lat: 33.45, lon: -112.07 },
        { lat: 33.451, lon: -112.07 },
      ],
      distanceM: 110,
      segments: [],
      startDistanceM: 0,
      pois: [],
      green: [],
      intersections: [],
      exits: [],
      furniture: [],
    },
  };
}

test('a prebuilt street answers a corner this browser has never read', () => {
  const merged = mergeByKey([row('33.448,-112.074', 1_000)], [], MAX);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].key, '33.448,-112.074');
});

test('the newer copy of the same corner wins, whichever store it came from', () => {
  const box = mergeByKey(
    [row('33.448,-112.074', 1_000, 'prebuilt')],
    [row('33.448,-112.074', 2_000, 'today')],
    MAX,
  );
  assert.equal(box.length, 1);
  assert.equal(box[0].road.name, 'today');

  const local = mergeByKey(
    [row('33.448,-112.074', 3_000, 'prebuilt')],
    [row('33.448,-112.074', 2_000, 'yesterday')],
    MAX,
  );
  assert.equal(local[0].road.name, 'prebuilt');
});

test('one list holds several corners, newest first and capped like the store', () => {
  const rows = [];
  for (let index = 0; index < MAX + 2; index += 1) {
    rows.push(row(`33.45${index},-112.07`, 1_000 + index));
  }
  const merged = mergeByKey(rows, [], MAX);
  assert.equal(merged.length, MAX);
  assert.deepEqual(
    merged.map((entry) => entry.atMs),
    [...merged.map((entry) => entry.atMs)].sort((a, b) => b - a),
  );
});

test('a clock that moved back does not make an old copy win', () => {
  const merged = mergeByKey(
    [row('33.448,-112.074', 5_000, 'newer')],
    [row('33.448,-112.074', 1_000, 'older')],
    MAX,
  );
  assert.equal(merged[0].road.name, 'newer');
});
