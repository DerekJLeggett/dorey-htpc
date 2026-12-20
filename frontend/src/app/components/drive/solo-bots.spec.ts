// The solo street's opponents: cars the page drives itself when there is no
// room. These pin what a driver can see — they follow the street, they start
// near the driver, and they do not pass through another car — against the pure
// step, with no map, room or renderer in sight.
import { describe, expect, it } from 'vitest';

import {
  SOLO_BOT_PROFILES,
  hitSoloBot,
  soloBotBlockedAt,
  soloBotRows,
  spawnSoloBots,
  stepSoloBots,
  type SoloBotLevel,
  type SoloBotPhysics,
} from './solo-bots';
import { DRIVE, stepVehicle } from '../../services/drive.util';

const DT = 1 / 60;

/** The page's flat-earth offset, handed in the way the component hands it in. */
function offsetPoint(lat: number, lon: number, metres: number, bearingDeg: number) {
  if (!metres) {
    return { lat, lon };
  }
  const bearing = (bearingDeg * Math.PI) / 180;
  const north = metres * Math.cos(bearing);
  const east = metres * Math.sin(bearing);
  const cos = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  return { lat: lat + north / 111_320, lon: lon + east / (111_320 * cos) };
}

const PHYSICS: SoloBotPhysics = { step: stepVehicle, offset: offsetPoint, maxMph: DRIVE.maxMph };

function straight(count: number, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  return Math.hypot((b.lat - a.lat) * 111_320, (b.lon - a.lon) * 111_320);
}

/** How far a point is from the nearest segment of the street. */
function offRoute(point: { lat: number; lon: number }, route: { lat: number; lon: number }[]) {
  let best = Infinity;
  for (let index = 1; index < route.length; index += 1) {
    const from = route[index - 1];
    const to = route[index];
    const bx = (to.lon - from.lon) * 111_320;
    const by = (to.lat - from.lat) * 111_320;
    const px = (point.lon - from.lon) * 111_320;
    const py = (point.lat - from.lat) * 111_320;
    const length2 = bx * bx + by * by;
    const t = length2 <= 1e-9 ? 0 : Math.min(Math.max((px * bx + py * by) / length2, 0), 1);
    best = Math.min(best, Math.hypot(px - bx * t, py - by * t));
  }
  return best;
}

describe('solo bots', () => {
  it('transfers closing speed to a slower car only once', () => {
    const [bot] = spawnSoloBots(straight(40), { count: 1, level: 'pro' });
    bot.bearing = 0;
    bot.speedMph = 20;
    const driver = { ...bot, ...offsetPoint(bot.lat, bot.lon, -4, 0), speedMph: 60 };
    const next = offsetPoint(driver.lat, driver.lon, 1, 0);
    const hit = hitSoloBot([bot], driver, next)!;
    expect(hit.speedMph + bot.speedMph).toBeCloseTo(80);
    expect(hit.speedMph).toBeLessThan(bot.speedMph);
    expect(hitSoloBot([bot], { ...driver, ...hit }, next)).toBeNull();
  });

  it('seats a field near the driver, ahead of the car', () => {
    const route = straight(200);
    const bots = spawnSoloBots(route, { count: 3, near: route[40] });
    expect(bots.length).toBe(3);
    expect(bots.map((bot) => bot.id)).toEqual(['solo-bot-1', 'solo-bot-2', 'solo-bot-3']);
    expect(bots.every((bot) => bot.waypoint > 40)).toBe(true); // up the street, not behind
    expect(bots.every((bot) => metres(bot, route[40]) > 10)).toBe(true); // not on the driver
  });

  it('drives the street and stays on it through a bend', () => {
    // North for 20 points, then east: a corner a straight-line bot would miss.
    const route = straight(20);
    const last = route[route.length - 1];
    for (let index = 1; index <= 20; index += 1) {
      route.push({ lat: last.lat, lon: last.lon + index * 0.0001 });
    }
    const bots = spawnSoloBots(route, { count: 2, near: route[0] });
    const start = bots.map((bot) => ({ lat: bot.lat, lon: bot.lon }));
    let sawEast = false;
    for (let frame = 0; frame < 60 * 12; frame += 1) {
      stepSoloBots(bots, route, DT, null, PHYSICS);
      sawEast ||= bots.some((bot) => bot.bearing > 20 && bot.bearing < 160);
    }
    for (const [index, bot] of bots.entries()) {
      expect(bot.speedMph).toBeGreaterThan(5); // the field is moving
      expect(metres(start[index], bot)).toBeGreaterThan(40); // and has covered the street
      expect(offRoute(bot, route)).toBeLessThan(30); // a corner is steered, not straight-lined
    }
    expect(sawEast).toBe(true); // the field comes round the corner to the east
  });

  it('does not drive through the driver', () => {
    const route = straight(200);
    const bots = spawnSoloBots(route, { count: 1, near: route[0] });
    // The driver stands still in the middle of the lane, 60 m up the street.
    const player = route[6];
    let closest = Infinity;
    for (let frame = 0; frame < 60 * 20; frame += 1) {
      stepSoloBots(bots, route, DT, player, PHYSICS);
      closest = Math.min(closest, metres(bots[0], player));
    }
    expect(closest).toBeGreaterThanOrEqual(3.5); // the bumper test holds a car off another
  });

  it('is a solid body at its own pose', () => {
    const route = straight(20);
    const bots = spawnSoloBots(route, { count: 1, near: route[0] });
    expect(soloBotBlockedAt(bots, { lat: bots[0].lat, lon: bots[0].lon })).toBe(true);
    expect(soloBotBlockedAt(bots, { lat: 0, lon: 0 })).toBe(false);
  });

  it('becomes a player row the model layer already draws', () => {
    const bots = spawnSoloBots(straight(20), { count: 2, near: null });
    const rows = soloBotRows(bots);
    expect(rows.length).toBe(2);
    expect(
      rows.every(
        (row) =>
          row.id.startsWith('solo-bot-') &&
          row.mode === 'drive' &&
          row.altitude === 0 &&
          row.connected === true &&
          row.bot === true &&
          Number.isFinite(row.lat) &&
          Number.isFinite(row.lon),
      ),
    ).toBe(true);
  });

  it('prices difficulty as a pace, and orders the levels', () => {
    expect(SOLO_BOT_PROFILES.ace.pace).toBeGreaterThan(SOLO_BOT_PROFILES.pro.pace);
    expect(SOLO_BOT_PROFILES.pro.pace).toBeGreaterThan(SOLO_BOT_PROFILES.rookie.pace);

    const route = straight(200);
    const travelled = (level: SoloBotLevel) => {
      const bots = spawnSoloBots(route, { count: 1, level, near: route[0] });
      const start = { lat: bots[0].lat, lon: bots[0].lon };
      for (let frame = 0; frame < 60 * 6; frame += 1) {
        stepSoloBots(bots, route, DT, null, PHYSICS);
      }
      return metres(start, bots[0]);
    };
    expect(travelled('ace')).toBeGreaterThan(travelled('rookie'));
  });
});
