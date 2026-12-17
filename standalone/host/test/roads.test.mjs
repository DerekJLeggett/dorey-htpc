/**
 * The prebuilt streets this host serves.
 *
 * The failure this guards is quiet: a store that loads with one malformed row
 * takes the route away from EVERY corner behind it, and a row served with the
 * store's old stamp would make the page re-read the map in front of a press.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { cornerKey, parseRoadStore, prebuiltAt, refreshRoadStore } from '../roads.mjs';

function row(key, atMs) {
  return {
    key,
    atMs,
    road: {
      name: 'Prebuilt street',
      highway: 'residential',
      points: [
        { lat: 33.45, lon: -112.07 },
        { lat: 33.451, lon: -112.07 },
      ],
      distanceM: 110,
      segments: [],
    },
  };
}

test('the corner key is the page’s own three decimals', () => {
  assert.equal(cornerKey(33.4484, -112.074), '33.448,-112.074');
  assert.equal(cornerKey(33.4486, -112.074), '33.449,-112.074');
});

test('a stored document is read as rows, junk dropped and nothing thrown', () => {
  assert.deepEqual(parseRoadStore(null), []);
  assert.deepEqual(parseRoadStore('not json'), []);
  assert.deepEqual(parseRoadStore('{}'), []);
  const rows = parseRoadStore(
    JSON.stringify({
      roads: [
        row('33.448,-112.074', 1_000),
        { key: 'nope', atMs: 1 },
        { key: '33.1,-112', atMs: 'today', road: { points: [] } },
        { key: '33.2,-112', atMs: 2, road: { points: [{ lat: 0, lon: 0 }] } },
      ],
    }),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, '33.448,-112.074');
});

test('a bare array is the same store', () => {
  const rows = parseRoadStore(JSON.stringify([row('33.448,-112.074', 1_000)]));
  assert.equal(rows.length, 1);
});

test('only the asked-for corner comes back, stamped now so the press drives it', () => {
  const rows = [
    row('33.448,-112.074', 5_000),
    row('40.758,-73.985', 5_000),
  ];
  const now = 100 * 24 * 60 * 60 * 1000;
  const answer = prebuiltAt(rows, 33.4484, -112.074, now);
  assert.equal(answer.length, 1);
  assert.equal(answer[0].key, '33.448,-112.074');
  // Now, not the store's own age: a press reuses it instead of asking Overpass.
  assert.equal(answer[0].atMs, now);
  assert.deepEqual(prebuiltAt(rows, 51.5074, -0.1278, now), []);
  assert.deepEqual(prebuiltAt(rows, NaN, -112.074, now), []);
});

test('a refreshed store replaces the deployed one, a bad answer does not', async () => {
  const newer = row('33.448,-112.074', 9_000);
  const base = [row('40.758,-73.985', 1_000)];
  const answer = (text, ok = true) => async () => ({ ok, text: async () => text });

  const refreshed = await refreshRoadStore({
    url: 'https://example.test/roads.json',
    base,
    fetchImpl: answer(JSON.stringify({ roads: [newer] })),
  });
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].key, '33.448,-112.074');

  for (const fetchImpl of [
    answer('not json'),
    answer('{"roads":[]}'),
    answer('{}', false),
    async () => {
      throw new Error('offline');
    },
  ]) {
    const kept = await refreshRoadStore({ url: 'https://example.test/roads.json', base, fetchImpl });
    assert.equal(kept, base, 'a failed refresh must keep the working store');
  }

  assert.equal(await refreshRoadStore({ base, url: '' }), base);
});

test('the newest prebuilt copy of a corner comes first', () => {
  const now = 1_000_000_000;
  const answer = prebuiltAt(
    [row('33.448,-112.074', 1_000), row('33.448,-112.074', 2_000)],
    33.4484,
    -112.074,
    now,
  );
  assert.equal(answer.length, 2);
  assert.equal(answer[0].atMs, now);
  assert.equal(answer[1].atMs, now);
});
