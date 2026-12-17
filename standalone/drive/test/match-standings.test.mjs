/**
 * The victory screen's table: points first, then the room's lap tie-break, then
 * seat order — so its top row is the winner the room named.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { matchStandings } from '../src/app/services/match-standings.util.ts';

const player = (id, score, lap = 0, mode = 'drive', name = id) => ({
  id,
  name,
  score,
  lap,
  mode,
});

test('the most points lead, and laps break a tie in the room’s favour', () => {
  const rows = matchStandings(
    [player('a', 4, 1), player('b', 7, 0), player('c', 4, 3)],
    null,
  );
  assert.deepEqual(
    rows.map((row) => row.id),
    ['b', 'c', 'a'],
  );
  assert.deepEqual(
    rows.map((row) => row.rank),
    [1, 2, 3],
  );
});

test('an exact tie stays in the order the room seated it', () => {
  const rows = matchStandings([player('first', 5), player('second', 5)], null);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['first', 'second'],
  );
});

test('a row knows whether it is this page and whether it is a flier', () => {
  const rows = matchStandings(
    [player('me', 2), player('air', 9, 0, 'fly')],
    'me',
    'air',
  );
  assert.equal(rows[0].flying, true);
  assert.equal(rows[0].self, false);
  assert.equal(rows[0].host, true, 'the map owner wears the badge');
  assert.equal(rows[0].mode, undefined);
  assert.equal(rows[1].self, true);
  assert.equal(rows[1].flying, false);
  assert.equal(rows[1].host, false);
});

test('the row that corrected the map wears its own badge', () => {
  const rows = matchStandings([player('a', 1), player('b', 2)], null, 'a', 'a');
  assert.equal(rows.find((row) => row.id === 'a').fixedMap, true);
  assert.equal(rows.find((row) => row.id === 'b').fixedMap, false);
  assert.equal(rows.find((row) => row.id === 'b').host, false);
});
