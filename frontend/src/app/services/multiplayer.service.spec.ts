// The service injects a bridge that itself pulls in `@angular/common`, whose
// partially-compiled injectables need the JIT compiler under vitest — there is
// no Angular linker in the test transform, so the spec loads it by hand. Without
// this line the file fails at IMPORT time and none of its tests run.
import '@angular/compiler';

import { describe, expect, it } from 'vitest';

import {
  cleanDisplayName,
  matchPreviewLine,
  nextRoomStreet,
  nextRoomStreetChoice,
  parseMatch,
  parseRoomPreview,
  playerMode,
  roomPreviewLine,
  routeSignature,
  sameRoute,
  validRoute,
} from './multiplayer.service';

describe('multiplayer service helpers', () => {
  it('keeps repeated snapshots stable while detecting an edited bend', () => {
    const points = [{lat: 1, lon: 2}, {lat: 2, lon: 3}, {lat: 4, lon: 4}];
    const copy = points.map(p => ({...p}));
    expect(sameRoute(points, copy)).toBe(true);
    copy[1].lon += .00001;
    expect(sameRoute(points, copy)).toBe(false);
    expect(sameRoute(points, points.slice(1))).toBe(false);
  });
  it('reads a room mode, and puts anything else on the road', () => {
    expect(playerMode('fly')).toBe('fly');
    expect(playerMode(' FLY ')).toBe('fly');
    // A shell built before the choice existed sends nothing, and a value nobody
    // wrote is a car: the default must put a page on the road, not in the air.
    expect(playerMode(undefined)).toBe('drive');
    expect(playerMode(null)).toBe('drive');
    expect(playerMode('drive')).toBe('drive');
    expect(playerMode('plane')).toBe('drive');
    expect(playerMode(3)).toBe('drive');
  });

  it('bounds a display name without allowing an empty player', () => {
    expect(cleanDisplayName('   ')).toBe('Driver');
    expect(cleanDisplayName('  Fast   Racer  ')).toBe('Fast Racer');
    expect(cleanDisplayName('abcdefghijklmnopqrstuvwxyz')).toHaveLength(18);
  });

  it('keeps only bounded coordinates and caps a room route', () => {
    const route = [
      { lat: 33.4, lon: -112.0 },
      { lat: Number.NaN, lon: 0 },
      { lat: 100, lon: 0 },
      ...Array.from({ length: 410 }, (_, index) => ({ lat: 10, lon: index / 1000 })),
    ];
    const valid = validRoute(route);
    expect(valid).toHaveLength(400);
    expect(valid[0]).toEqual({ lat: 33.4, lon: -112.0 });
    expect(valid.every((point) => Number.isFinite(point.lat) && Number.isFinite(point.lon))).toBe(true);
  });
});

/**
 * The lobby's preview, which is how a spectator sees who is FLYING before
 * choosing a mode. The body is the room's own `/status` answer, so the parser
 * and the line are what can be pinned without a live server.
 */
describe('the room preview', () => {
  it('reads each player’s name, mode and height, and says nothing about junk', () => {
    const preview = parseRoomPreview({
      room: 'free-for-all',
      route: 2,
      players: [
        { name: 'Dana', mode: 'drive', altitude: 0 },
        { name: 'Sam', mode: 'fly', altitude: 96.4 },
        { name: '  ', mode: 'fly', altitude: 70 },
        { name: 'Old', altitude: 'high' },
        'nonsense',
      ],
    });
    expect(preview).not.toBeNull();
    expect(preview?.route).toBe(2);
    expect(preview?.players).toEqual([
      { name: 'Dana', mode: 'drive', altitude: 0 },
      { name: 'Sam', mode: 'fly', altitude: 96.4 },
      { name: 'Old', mode: 'drive', altitude: 0 },
    ]);
    // A body that is not a room is not an empty room.
    expect(parseRoomPreview(null)).toBeNull();
    expect(parseRoomPreview('busy')).toBeNull();
    expect(parseRoomPreview({ players: 'none' })).toBeNull();
  });

  it('counts who is driving and who is flying, at what height', () => {
    expect(
      roomPreviewLine({
        route: 2,
        match: null,
        map: null,
        hostName: null,
        players: [
          { name: 'Dana', mode: 'drive', altitude: 0 },
          { name: 'Sam', mode: 'fly', altitude: 96.4 },
          { name: 'Alex', mode: 'fly', altitude: 70 },
        ],
      }),
      // COUNTS, not names: the lobby is not a directory, and who is in a room
      // is exactly the identity this game does not collect or share. The height
      // is the highest flier's, rounded for a sentence.
    ).toBe('In the room now: 🚗 1 driving · ✈ 2 flying at 96 m');
    // An empty room is an answer; a failed read is silence. A room that kept
    // its street is still joinable without building one, and says so.
    expect(roomPreviewLine({ route: 0, match: null, map: null, hostName: null, players: [] })).toBe(
      'The room is empty — you would be the first in. Bots fill the grid.',
    );
    expect(roomPreviewLine({ route: 3, match: null, map: null, hostName: null, players: [] })).toBe(
      'The room is empty, but its street is already built — joining drives it. Bots fill the grid.',
    );
    expect(roomPreviewLine(null)).toBe('');
  });
});

/**
 * The rotation's other half: what a page offers the room between maps. The
 * street on screen is the same one for every page in the room, so offering it
 * back would play that road all evening — a saved street is the variety.
 */
describe('the next street a page offers', () => {
  const street = (lat: number, lon: number, length = 3) =>
    Array.from({ length }, (_, index) => ({ lat: lat + index * 0.0001, lon }));

  it('offers a street from the shelf, never the one already on screen', () => {
    const played = street(33.45, -112.07);
    const shelf = [street(33.45, -112.07), street(40.7, -74.0)];
    expect(nextRoomStreet(played, shelf)).toEqual(street(40.7, -74.0));
    // Newest first: the order the saved list draws is the order offered.
    expect(nextRoomStreet(played, [street(40.7, -74.0), street(51.5, -0.12)])).toEqual(
      street(40.7, -74.0),
    );
  });

  it('falls back to the street on screen rather than stalling a room', () => {
    const played = street(33.45, -112.07);
    expect(nextRoomStreet(played, [])).toEqual(played);
    // One saved street, and it is the one being driven.
    expect(nextRoomStreet(played, [street(33.45, -112.07)])).toEqual(played);
    // A shelf row with a single point is not a street.
    expect(nextRoomStreet(played, [[{ lat: 1, lon: 1 }]])).toEqual(played);
    // Nothing on screen and nothing worth offering: nothing to say.
    expect(nextRoomStreet([], [])).toBeNull();
  });

  it('says which saved row the next map came from, so the board can name it', () => {
    const played = street(33.45, -112.07);
    const shelf = [street(33.45, -112.07), street(40.7, -74.0), street(51.5, -0.12)];
    // The street on screen is row 0 and is skipped, so row 1 is the one that is
    // coming — and the scoreboard can say its name instead of "the next one in".
    expect(nextRoomStreetChoice(played, shelf)).toEqual({
      route: street(40.7, -74.0),
      shelfIndex: 1,
    });
    // The fallback is the street being driven, and -1 is how a page knows it
    // was not on the shelf (it names that street from its own HUD).
    expect(nextRoomStreetChoice(played, [])).toEqual({ route: played, shelfIndex: -1 });
    expect(nextRoomStreetChoice([], [])).toBeNull();
  });

  it('reads a race only when the room says it is one, and words it as a race', () => {
    const grid = { race: true, state: 'live', round: 1, countdownMs: 2500 };
    expect(parseMatch(grid)?.countdownMs).toBe(2500);
    expect(parseMatch({ ...grid, state: 'ended' })?.countdownMs).toBeUndefined();
    expect(parseMatch({ ...grid, countdownMs: -5 })?.countdownMs).toBeUndefined();
    const race = parseMatch({
      race: true,
      round: 2,
      state: 'live',
      remainingMs: 120_000,
      matchMs: 300_000,
      winner: null,
    });
    expect(race).toEqual({
      race: true,
      round: 2,
      state: 'live',
      remainingMs: 120_000,
      matchMs: 300_000,
      winner: null,
    });
    expect(matchPreviewLine(race)).toBe('Race 2 · 2:00 left.');
    // A free-for-all round is the same shape without the flag, and must not be
    // called a race: the flag is the room's own word, never a guess.
    const melee = parseMatch({ round: 1, state: 'live', remainingMs: 60_000, matchMs: 300_000 });
    expect(melee?.race).toBeUndefined();
    expect(matchPreviewLine(melee)).toBe('Round 1 · 1:00 left.');
    expect(matchPreviewLine(null)).toBe('');
  });

  it('counts racers as racing only when the room says so', () => {
    const players = [{ name: 'Dana', mode: 'drive' as const, altitude: 0 }];
    const race = {
      race: true,
      round: 1,
      state: 'live' as const,
      remainingMs: 240_000,
      matchMs: 300_000,
      winner: null,
    };
    expect(
      roomPreviewLine({ route: 2, match: race, map: null, hostName: null, players }),
    ).toBe('In the room now: 🚗 1 racing Race 1 · 4:00 left.');
    expect(
      roomPreviewLine({ route: 2, match: null, map: null, hostName: null, players }),
    ).toBe('In the room now: 🚗 1 driving');
  });

  it('tells two streets on one corner apart by how far they run', () => {
    const played = street(33.45, -112.07, 3);
    const longer = street(33.45, -112.07, 6);
    expect(routeSignature(played)).not.toBe(routeSignature(longer));
    expect(nextRoomStreet(played, [longer])).toEqual(longer);
    // A road a block away starts somewhere else, and is its own map.
    expect(routeSignature(played)).not.toBe(routeSignature(street(33.451, -112.07)));
    expect(routeSignature([])).toBe('');
  });
});
