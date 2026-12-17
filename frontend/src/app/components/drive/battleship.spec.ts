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
import { describe, expect, it } from 'vitest';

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
  type LngLat,
} from './battleship';

const LAKE = {
  minLat: 33.43015,
  maxLat: 33.43671,
  minLon: -111.94951,
  maxLon: -111.91024,
};
/** The water's width north to south where she lies, metres. */
const CHANNEL_WIDTH_M = 250;

const inLake = (point: LngLat) =>
  point.lat >= LAKE.minLat &&
  point.lat <= LAKE.maxLat &&
  point.lon >= LAKE.minLon &&
  point.lon <= LAKE.maxLon;

describe('USS Arizona', () => {
  it('lies inside Tempe Town Lake, not on its bank', () => {
    expect(inLake(USS_ARIZONA_BERTH)).toBe(true);
    // Mid-lake, not in the western dam or up against the north beach: a
    // kilometre of clear water to the west and east along the channel.
    expect(metresBetween(USS_ARIZONA_BERTH, { lat: 33.4332, lon: -111.9445 })).toBeGreaterThan(800);
    expect(metresBetween(USS_ARIZONA_BERTH, { lat: 33.4332, lon: -111.9265 })).toBeGreaterThan(800);
  });

  it('keeps the whole hull inside the lake, and is her own length long', () => {
    const { bow, stern, at } = shipCorners(USS_ARIZONA_BERTH);
    for (const point of at) {
      expect(inLake(point)).toBe(true);
    }
    const length = metresBetween(bow, stern);
    expect(Math.abs(length - USS_ARIZONA_LENGTH_M)).toBeLessThan(0.5);
    // The beam is the width across her, at right angles to that.
    const beam = metresBetween(at[4], at[5]);
    expect(Math.abs(beam - USS_ARIZONA_BEAM_M)).toBeLessThan(0.5);
  });

  it('points her bow west, swung a few degrees off the channel', () => {
    const { bow, stern } = shipCorners(USS_ARIZONA_BERTH);
    // 275° is just north of west: down the lake, not across it.
    expect(bow.lon).toBeLessThan(stern.lon);
    expect(bow.lat).toBeGreaterThan(stern.lat);
    const westMetres =
      (stern.lon - bow.lon) * 111_320 * Math.cos((USS_ARIZONA_BERTH.lat * Math.PI) / 180);
    expect(westMetres).toBeGreaterThan(180);
  });

  it('fits across the channel with room to swing', () => {
    const span = shipSpanMetres(USS_ARIZONA_BERTH);
    expect(span.north).toBeLessThan(CHANNEL_WIDTH_M * 0.5);
    // And she is drawn along the channel: her length is the east-west measure.
    expect(span.east).toBeGreaterThan(USS_ARIZONA_LENGTH_M - 5);
  });

  it('is drawn from the lake, not from a street on the other side of the valley', () => {
    expect(shipInReach(USS_ARIZONA_BERTH, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM)).toBe(true);
    // Downtown Phoenix is about 13 km away; the default street is there.
    expect(
      shipInReach({ lat: 33.4484, lon: -112.074 }, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM),
    ).toBe(false);
    // Mill Avenue, on the lake's west end, and Scottsdale Road on its east: both in.
    expect(
      shipInReach({ lat: 33.4285, lon: -111.9431 }, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM),
    ).toBe(true);
    expect(
      shipInReach({ lat: 33.4332, lon: -111.9265 }, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM),
    ).toBe(true);
    // A camera whose centre the map cannot answer is not a reason to draw a ship.
    expect(shipInReach(null, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM)).toBe(false);
  });

  it('places her plaque for the lake road, not for the whole valley', () => {
    expect(USS_ARIZONA_PLAQUE_KM).toBeLessThan(USS_ARIZONA_REACH_KM);
    expect(
      shipInReach({ lat: 33.4285, lon: -111.9431 }, USS_ARIZONA_BERTH, USS_ARIZONA_PLAQUE_KM),
    ).toBe(true);
    // North Tempe, three kilometres up Rural Road: in draw reach, out of plaque reach.
    const far = { lat: 33.46, lon: -111.9265 };
    expect(shipInReach(far, USS_ARIZONA_BERTH, USS_ARIZONA_REACH_KM)).toBe(true);
    expect(shipInReach(far, USS_ARIZONA_BERTH, USS_ARIZONA_PLAQUE_KM)).toBe(false);
  });

  it('swings on her cable, and never further than her scope', () => {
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
    expect(
      Math.abs(minHeading - (USS_ARIZONA_BERTH.headingDeg - USS_ARIZONA_SWING_DEG)),
    ).toBeLessThan(0.02);
    expect(
      Math.abs(maxHeading - (USS_ARIZONA_BERTH.headingDeg + USS_ARIZONA_SWING_DEG)),
    ).toBeLessThan(0.02);
    expect(Math.abs(minRoll + USS_ARIZONA_ROLL_DEG)).toBeLessThan(0.02); // she heels both ways
    expect(Math.abs(maxRoll - USS_ARIZONA_ROLL_DEG)).toBeLessThan(0.02);
    // A ship that never moves is a model on a table.
    expect(maxHeading - minHeading).toBeGreaterThan(1);
  });

  it('gives the swing a period, and leaves her at her berth on a broken clock', () => {
    expect(
      Math.abs(ussArizonaMotion(0).headingDeg - ussArizonaMotion(USS_ARIZONA_SWING_MS).headingDeg),
    ).toBeLessThan(1e-9);
    expect(
      Math.abs(ussArizonaMotion(USS_ARIZONA_ROLL_MS).headingDeg - ussArizonaMotion(0).headingDeg),
    ).toBeGreaterThan(0.5); // yaw and roll must not share a period
    for (const broken of [Number.NaN, -5_000, Infinity]) {
      const motion = ussArizonaMotion(broken);
      expect(Number.isFinite(motion.headingDeg)).toBe(true);
      expect(Number.isFinite(motion.rollDeg)).toBe(true);
      expect(Math.abs(motion.headingDeg - USS_ARIZONA_BERTH.headingDeg)).toBeLessThanOrEqual(
        USS_ARIZONA_SWING_DEG,
      );
    }
  });
});
