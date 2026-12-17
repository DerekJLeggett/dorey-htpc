// The USS Arizona's berth is a real place, and the ship has to fit it.
//
// A landmark placed by hand is one sign error away from a battleship parked on
// Mill Avenue, and no browser probe would call that a failure. These are the two
// arithmetic facts that keep her in the water: every corner of her hull is inside
// Tempe Town Lake's own bounding box, and across the channel she lies in — 250 m
// at that longitude — she has room to swing.
//
// The extents are OpenStreetMap way 28751896 (`natural=water`, Tempe Town Lake),
// read 2026-12-08: bbox 33.43015…33.43671 N, 111.94951…111.91024 W, and a
// north-south line at 111.9355 W crosses 33.43210…33.43436 of water.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  USS_ARIZONA_BEAM_M,
  USS_ARIZONA_BERTH,
  USS_ARIZONA_LENGTH_M,
  USS_ARIZONA_PLAQUE_KM,
  USS_ARIZONA_REACH_KM,
  USS_ARIZONA_ROLL_DEG,
  USS_ARIZONA_ROLL_MS,
  USS_ARIZONA_SWING_DEG,
  USS_ARIZONA_SWING_MS,
  metresBetween,
  shipCorners,
  shipInReach,
  shipSpanMetres,
  ussArizonaMotion,
} from '../src/app/components/drive/battleship.ts';

const LAKE = {
  minLat: 33.43015,
  maxLat: 33.43671,
  minLon: -111.94951,
  maxLon: -111.91024,
};
/** The water's width north to south where she lies, metres. */
const CHANNEL_WIDTH_M = 250;

const inLake = (point) =>
  point.lat >= LAKE.minLat &&
  point.lat <= LAKE.maxLat &&
  point.lon >= LAKE.minLon &&
  point.lon <= LAKE.maxLon;

test('her berth is inside Tempe Town Lake, not on its bank', () => {
  assert.ok(inLake(USS_ARIZONA_BERTH), `${USS_ARIZONA_BERTH.lat}, ${USS_ARIZONA_BERTH.lon}`);
  // Mid-lake, not in the western dam or up against the north beach: a kilometre
  // of clear water to the west and to the east along the channel.
  assert.ok(metresBetween(USS_ARIZONA_BERTH, { lat: 33.4332, lon: -111.9445 }) > 800);
  assert.ok(metresBetween(USS_ARIZONA_BERTH, { lat: 33.4332, lon: -111.9265 }) > 800);
});

test('the whole hull is inside the lake, and she is her own length long', () => {
  const { bow, stern, at } = shipCorners(USS_ARIZONA_BERTH);
  for (const point of at) {
    assert.ok(inLake(point), `a hull corner is on land: ${point.lat}, ${point.lon}`);
  }
  const length = metresBetween(bow, stern);
  assert.ok(
    Math.abs(length - USS_ARIZONA_LENGTH_M) < 0.5,
    `bow to stern measured ${length.toFixed(2)} m, not ${USS_ARIZONA_LENGTH_M}`,
  );
  // The beam is the width across her, at right angles to that.
  const beam = metresBetween(at[4], at[5]);
  assert.ok(
    Math.abs(beam - USS_ARIZONA_BEAM_M) < 0.5,
    `beam measured ${beam.toFixed(2)} m, not ${USS_ARIZONA_BEAM_M}`,
  );
});

test('her bow points west, swung a few degrees off the channel', () => {
  const { bow, stern } = shipCorners(USS_ARIZONA_BERTH);
  // 275° is just north of west: down the lake, not across it.
  assert.ok(bow.lon < stern.lon, 'the bow should be west of the stern');
  assert.ok(bow.lat > stern.lat, 'the bow should be the north end');
  const westMetres = (stern.lon - bow.lon) * 111_320 * Math.cos((USS_ARIZONA_BERTH.lat * Math.PI) / 180);
  assert.ok(westMetres > 180, `the hull only reaches ${westMetres.toFixed(1)} m west`);
});

test('she fits across the channel with room to swing', () => {
  const span = shipSpanMetres(USS_ARIZONA_BERTH);
  assert.ok(
    span.north < CHANNEL_WIDTH_M * 0.5,
    `the hull spans ${span.north.toFixed(1)} m north to south in a ${CHANNEL_WIDTH_M} m channel`,
  );
  // And she is drawn along the channel: her length is the east-west measurement.
  assert.ok(span.east > USS_ARIZONA_LENGTH_M - 5, `east-west span ${span.east.toFixed(1)} m`);
});

test('she is drawn from the lake and not from a street on the other side of the valley', () => {
  assert.ok(shipInReach(USS_ARIZONA_BERTH, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM));
  // Downtown Phoenix is about 13 km away; the default street is there.
  assert.equal(
    shipInReach({ lat: 33.4484, lon: -112.074 }, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM),
    false,
  );
  // Mill Avenue, on the lake's west end, and Scottsdale Road on its east: both in.
  assert.ok(shipInReach({ lat: 33.4285, lon: -111.9431 }, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM));
  assert.ok(shipInReach({ lat: 33.4332, lon: -111.9265 }, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM));
  // A camera whose centre the map cannot answer is not a reason to draw a ship.
  assert.equal(shipInReach(null, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM), false);
});

test('her plaque is for the lake road, not for the whole valley', () => {
  assert.ok(USS_ARIZONA_PLAQUE_KM < USS_ARIZONA_REACH_KM);
  assert.ok(shipInReach({ lat: 33.4285, lon: -111.9431 }, USS_ARIZONA_BERTH, USS_ARIZONA_PLAQUE_KM));
  // North Tempe, three kilometres up Rural Road: in draw reach, out of plaque reach.
  const far = { lat: 33.46, lon: -111.9265 };
  assert.ok(shipInReach(far, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM));
  assert.equal(shipInReach(far, USS_ARIZONA_BERTH, USS_ARIZONA_PLAQUE_KM), false);
});

test('she swings on her cable, and never further than her scope', () => {
  let minHeading = Infinity;
  let maxHeading = -Infinity;
  let minRoll = Infinity;
  let maxRoll = -Infinity;
  for (let ms = 0; ms <= 120_000; ms += 250) {
    const motion = ussArizonaMotion(ms);
    minHeading = Math.min(minHeading, motion.headingDeg);
    maxHeading = Math.max(maxHeading, motion.headingDeg);
    minRoll = Math.min(minRoll, motion.rollDeg);
    maxRoll = Math.max(maxRoll, motion.rollDeg);
  }
  assert.ok(Math.abs(minHeading - (USS_ARIZONA_BERTH.headingDeg - USS_ARIZONA_SWING_DEG)) < 0.02);
  assert.ok(Math.abs(maxHeading - (USS_ARIZONA_BERTH.headingDeg + USS_ARIZONA_SWING_DEG)) < 0.02);
  assert.ok(Math.abs(minRoll + USS_ARIZONA_ROLL_DEG) < 0.02, 'she heels both ways');
  assert.ok(Math.abs(maxRoll - USS_ARIZONA_ROLL_DEG) < 0.02);
  // A ship that never moves is a model on a table.
  assert.ok(maxHeading - minHeading > 1, 'the swing has to be visible');
});

test('the swing has a period, and a broken clock leaves her at her berth', () => {
  assert.ok(
    Math.abs(ussArizonaMotion(0).headingDeg - ussArizonaMotion(USS_ARIZONA_SWING_MS).headingDeg) < 1e-9,
  );
  assert.ok(
    Math.abs(ussArizonaMotion(USS_ARIZONA_ROLL_MS).headingDeg - ussArizonaMotion(0).headingDeg) > 0.5,
    'yaw and roll must not share a period — the two would pulse together',
  );
  for (const broken of [Number.NaN, -5_000, Infinity]) {
    const motion = ussArizonaMotion(broken);
    assert.equal(Number.isFinite(motion.headingDeg), true);
    assert.equal(Number.isFinite(motion.rollDeg), true);
    assert.ok(Math.abs(motion.headingDeg - USS_ARIZONA_BERTH.headingDeg) <= USS_ARIZONA_SWING_DEG);
  }
});
