/**
 * The room's gates, read on the page: the same five indices the room counts,
 * and the aim at the one the driver has not reached yet.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { checkpointAim, checkpointIndices } from '../src/app/components/drive/checkpoint-guide.ts';

/** A straight road north from 33.000, -112.000, one point every ~111 m. */
const northRoad = (points) =>
  Array.from({ length: points }, (_, index) => ({ lat: 33 + index * 0.001, lon: -112 }));

test('the indices are the room’s own five', () => {
  assert.deepEqual(checkpointIndices(northRoad(10)), [2, 4, 6, 8, 9]);
  assert.deepEqual(checkpointIndices(northRoad(4)), [1, 2, 3]);
  assert.deepEqual(checkpointIndices(northRoad(2)), [1]);
});

test('a driver at the start is aiming at the first gate, by range and bearing', () => {
  const aim = checkpointAim({
    route: northRoad(10),
    lat: 33,
    lon: -112,
    bearing: 0,
    checkpoint: 0,
    lap: 0,
  });
  assert.equal(aim.gate, 1);
  assert.equal(aim.gates, 5);
  assert.equal(aim.lap, 0);
  // Gate index 2 is two steps up the road: ~222 m, straight ahead.
  assert.ok(Math.abs(aim.metres - 222.6) < 1, `metres read ${aim.metres}`);
  assert.ok(Math.abs(aim.off) < 1, `off read ${aim.off}`);
});

test('the aim follows the room’s checkpoint count, not a page timer', () => {
  const aim = checkpointAim({
    route: northRoad(10),
    lat: 33,
    lon: -112,
    bearing: 0,
    checkpoint: 4,
    lap: 2,
  });
  assert.equal(aim.gate, 5, 'the last gate of the lap');
  assert.equal(aim.lap, 2);
  // Checkpoint 4 is the fifth gate, which is the route's END (index 9).
  assert.ok(Math.abs(aim.metres - 1_002) < 3, `metres read ${aim.metres}`);
});

test('a gate behind the car reads as a turn, never as ahead', () => {
  const aim = checkpointAim({
    route: northRoad(10),
    lat: 33,
    lon: -112,
    bearing: 180,
    checkpoint: 0,
  });
  assert.ok(Math.abs(aim.off) > 179, `off read ${aim.off}`);
});

test('nothing to aim at is null rather than a made-up gate', () => {
  assert.equal(
    checkpointAim({ route: northRoad(2), lat: 33, lon: -112, bearing: 0, checkpoint: 0 }),
    null,
    'the room does not count gates on a street this short',
  );
  assert.equal(checkpointAim({ route: [], lat: 33, lon: -112, bearing: 0, checkpoint: 0 }), null);
});

test('an unreadable checkpoint counts as the first gate', () => {
  const aim = checkpointAim({
    route: northRoad(10),
    lat: 33,
    lon: -112,
    bearing: 0,
    checkpoint: Number.NaN,
    lap: Number.NaN,
  });
  assert.equal(aim.gate, 1);
  assert.equal(aim.lap, 0);
});
