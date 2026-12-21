// The battle assistant's arithmetic: contacts in the driver's frame, a lead
// warning for a ball that will pass through them, and traffic closing in front.
//
// The page's HUD and its voice both read these numbers, so they are tested
// without a room: a pose is a lat/lon and a bearing, and a threat is geometry.
// The one case that reads a live room snapshot stays in the standalone suite,
// with the host it steps.
import { describe, expect, it } from 'vitest';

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
  lockLabel,
  mapEdgeCallout,
  paintballReach,
  paintballReachText,
  policeWarning,
  trafficAhead,
} from './battle-assistant.util';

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

describe('battle assistant', () => {
  it('types, ranges and places a contact on the driver’s clock', () => {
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
    expect(byCar.typeLabel).toBe('CAR');
    expect(byCar.clock).toBe('12 o’clock');
    expect(byCar.bearingDeg).toBe(0);
    expect(byCar.elevationText).toBe('LEVEL');
    expect(byCar.rangeText).toBe('30 m');

    expect(byPlane.typeLabel).toBe('PLANE');
    expect(byPlane.clock).toBe('3 o’clock');
    expect(Math.abs(byPlane.bearingDeg - 90)).toBeLessThan(1e-9);
    expect(Math.abs(byPlane.elevationDeg - 45)).toBeLessThan(0.1);
    expect(byPlane.elevationText).toBe('+45°');
  });

  it('makes the street’s foe a contact of its own, and puts the locked one first', () => {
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
    expect(contacts[0].id).toBe('phoenix'); // the room’s lock is named first
    expect(contacts[0].typeLabel).toBe('MONSTER');
    expect(contacts[0].name).toBe('Phoenix');
    expect(contacts[0].clock).toBe('6 o’clock');
    expect(Math.abs(contacts[0].elevationDeg - 21.8)).toBeLessThan(0.1);
    expect(contacts[0].hot).toBe(true);
    expect(contacts[1].id).toBe('near');
  });

  it('leaves dead, distant and self rows out of the contacts', () => {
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
    expect(assistantContacts(self, [dead, distant, self], null)).toEqual([]);
    expect(assistantContacts(null, [dead], null)).toEqual([]);
  });

  it('reads a clock as a bearing from the nose, with north at twelve', () => {
    expect(clockDirection(0, 0)).toBe('12 o’clock');
    expect(clockDirection(0, 90)).toBe('3 o’clock');
    expect(clockDirection(0, 180)).toBe('6 o’clock');
    expect(clockDirection(355, 5)).toBe('12 o’clock');
    expect(clockDirection(90, 0)).toBe('9 o’clock');
  });

  it('prices the closest approach rather than the current range', () => {
    const pass = closestApproach(
      { east: 30, north: 0, up: 0 },
      { east: -40, north: 0, up: 0 },
    );
    expect(pass).not.toBeNull();
    expect(Math.abs(pass!.seconds - 0.75)).toBeLessThan(1e-9);
    expect(pass!.metres).toBeLessThan(1e-9);
    expect(
      closestApproach({ east: 30, north: 0, up: 0 }, { east: 0, north: 0, up: 0 }),
    ).toBeNull(); // a stationary ball has no approach to price
    expect(
      closestApproach({ east: 30, north: 0, up: 0 }, { east: 40, north: 0, up: 0 }),
    ).toBeNull(); // opening is not approaching
  });

  it('calls only a ball that will actually pass through the driver incoming', () => {
    const motion = (east: number, north: number, up = 0) => ({
      shot: { id: 7, shooter: 'ace', lat: 0, lon: 30 * EAST_M, altitude: 1 },
      east,
      north,
      up,
    });
    const crossing = incomingThreat({ ...self, altitude: 1 }, [motion(-40, 0)]);
    expect(crossing).not.toBeNull(); // a 40 m/s ball crossing 30 m out
    expect(crossing!.clock).toBe('3 o’clock');
    expect(Math.abs(crossing!.seconds - 0.75)).toBeLessThan(1e-9);
    expect(crossing!.rangeText).toBe('30 m');

    expect(incomingThreat({ ...self, altitude: 1 }, [motion(0, 40)])).toBeNull(); // 30 m wide
    expect(incomingThreat({ ...self, altitude: 1 }, [motion(40, 0)])).toBeNull(); // running away

    const overhead = {
      shot: { id: 8, shooter: 'ace', lat: 0, lon: 30 * EAST_M, altitude: 20 },
      east: -40,
      north: 0,
      up: 0,
    };
    expect(incomingThreat({ ...self, altitude: 1 }, [overhead])).toBeNull(); // passes over
  });

  it('warns about traffic that is close, in the nose cone and actually closing', () => {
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
    const warning = trafficAhead({ ...self, speedMph: 22.4 }, [ahead]);
    expect(warning).not.toBeNull(); // a slower car 15 m ahead is a collision risk
    expect(warning!.id).toBe('slow');
    expect(warning!.clock).toBe('12 o’clock');
    expect(warning!.seconds).toBeGreaterThan(1);
    expect(warning!.seconds).toBeLessThan(2);
    expect(warning!.advice).toMatch(/Brake/);

    const beside = { ...ahead, lat: 0, lon: 15 * EAST_M, speedMph: 0 };
    expect(trafficAhead({ ...self, speedMph: 22.4 }, [beside])).toBeNull(); // a contact, not a hit
    expect(
      trafficAhead({ ...self, speedMph: 22.4 }, [{ ...ahead, speedMph: 22.4 }]),
    ).toBeNull(); // a convoy is not closing
    expect(
      trafficAhead({ ...self, speedMph: 22.4 }, [{ ...ahead, altitude: 20, mode: 'fly' }]),
    ).toBeNull(); // a plane over the roof is not traffic
  });

  it('names the target in its encouragement and changes with a streak', () => {
    const first = encouragement('Ace', 1);
    expect(first).toMatch(/Ace/);
    const streak = encouragement('Ace', 3);
    expect(streak).toMatch(/Ace/);
    expect(first).not.toBe(streak);
    expect(contactTypeLabel('monster')).toBe('MONSTER');
    expect(collisionCallout('building', 'S')).toMatch(/S/);
    expect(collisionCallout('building', 'S')).toMatch(/brake/i);
    expect(collisionCallout('traffic')).toMatch(/Traffic/i);
  });

  it('speaks the map-edge crossing, its last seconds and the return', () => {
    expect(mapEdgeCallout('outside')).toMatch(/turn back/i);
    expect(mapEdgeCallout('final')).toMatch(/three seconds/i);
    expect(mapEdgeCallout('returned')).toBe('Back on the map.');
  });

  it('treats the anchored battleship as a typed contact inside her gun range', () => {
    const berth = { lat: 500 * NORTH_M, lon: 0, headingDeg: 275 };
    const ship = assistantShip(self, berth);
    expect(ship).not.toBeNull(); // 500 m is inside her 650 m battery
    expect(ship!.typeLabel).toBe('SHIP');
    expect(ship!.name).toBe('USS Arizona');
    expect(ship!.clock).toBe('12 o’clock');
    expect(ship!.rangeText).toBe('500 m');
    expect(ship!.detail ?? '').toMatch(/650/);

    const far = { ...berth, lat: 700 * NORTH_M };
    expect(assistantShip(self, far)).toBeNull(); // beyond 650 m she cannot reach us
    expect(assistantShip(null, berth)).toBeNull();
  });

  it('treats a police cruiser as a typed contact and a pursuit warning', () => {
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
    const contact = assistantContacts(self, [unit], null, 1)[0];
    expect(contact.typeLabel).toBe('POLICE');
    expect(contact.isFoe).toBe(true);
    expect(contact.clock).toBe('12 o’clock');
    const warning = policeWarning(self, [unit], 90);
    expect(warning).not.toBeNull();
    expect(warning!.id).toBe('police-1');
    expect(warning!.rangeText).toBe('20 m');
    expect(warning!.speedMph).toBe(40);
  });

  it('picks the nearest matching place and turns from the nose', () => {
    const places = [
      { id: 'h', name: 'Mercy Hospital', kind: 'hospital', lat: 300 * NORTH_M, lon: 0 },
      { id: 'c', name: 'Corner Cafe', kind: 'cafe', lat: 0, lon: 100 * EAST_M },
      { id: 'p', name: '', kind: 'pharmacy', lat: -500 * NORTH_M, lon: 0 },
    ];
    expect(directionsQuestion('directions to the nearest hospital')).toBe(true);
    expect(directionsQuestion('how do I get to Mercy')).toBe(true);
    expect(directionsQuestion('where is the monster')).toBe(false);
    // Battle questions are not place questions: "nearest player" must stay with
    // the contact parser rather than being answered with "which place?".
    expect(directionsQuestion('where is the nearest player')).toBe(false);
    expect(directionsQuestion('where is the nearest car')).toBe(false);

    const hospital = directionsAnswer('directions to the nearest hospital', self, places);
    expect(hospital).toMatch(/Continue straight/);
    expect(hospital).toMatch(/Mercy Hospital/);
    expect(hospital).toMatch(/300 metres/);
    expect(hospital).toMatch(/12 o’clock/);

    const coffee = directionsAnswer('take me to a coffee shop', self, places);
    expect(coffee).toMatch(/Turn right/);
    expect(coffee).toMatch(/Corner Cafe/);

    const pharmacy = directionsAnswer('where is the nearest pharmacy', self, places);
    expect(pharmacy).toMatch(/Turn around/);
    expect(pharmacy).toMatch(/pharmacy/i);

    const named = directionsAnswer('directions to Mercy', self, places);
    expect(named).toMatch(/Mercy Hospital/);

    expect(directionsAnswer('directions to a hospital', null, places)).toMatch(/position/i);
    expect(directionsAnswer('directions to a hospital', self, [])).toMatch(
      /places on this street/i,
    );
  });

  it('says in a lock callout what it is, where it is and how high', () => {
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
    const contact = assistantContacts(self, [foe], 'phoenix', 1)[0];
    const line = lockCallout(contact);
    expect(line).toMatch(/Phoenix/);
    expect(line).toMatch(/monster/);
    expect(line).toMatch(/o’clock/);
    expect(line).toMatch(/degrees up|level/);
  });

  it('calls a lock out of range when no paintball arc can reach it', () => {
    // 40 m away and 12 m up: past the 38 m reach, though the room still locks it.
    const high = {
      id: 'pilot',
      name: 'Pilot',
      lat: 40 * NORTH_M,
      lon: 0,
      bearing: 0,
      altitude: 12,
      mode: 'fly',
      health: 100,
    };
    const far = assistantContacts(self, [high], 'pilot', 1)[0];
    expect(far.hot).toBe(true);
    expect(far.inReach).toBe(false);
    expect(far.reachText).toBe('out of range');
    expect(lockLabel(far)).toBe('OUT OF RANGE');

    // 20 m away at the plane’s start height of 70 m: no lob under 45° reaches it.
    const above = { ...high, lat: 20 * NORTH_M, altitude: 70 };
    const ceiling = assistantContacts(self, [above], 'pilot', 1)[0];
    expect(ceiling.inReach).toBe(false);
    expect(ceiling.reachText).toBe('too steep');
    expect(lockLabel(ceiling)).toBe('TOO STEEP');

    // A plane 12 m up right over a car: the same shot is too steep to hit.
    const selfPlane = { ...self, mode: 'fly', altitude: 12 };
    const below = { ...high, id: 'car', lat: 3 * NORTH_M, altitude: 0, mode: 'drive' };
    const under = assistantContacts(selfPlane, [below], 'car', 1)[0];
    expect(under.hot).toBe(true);
    expect(under.reachText).toBe('too steep');
    expect(lockLabel(under)).toBe('TOO STEEP');

    // 25 m away and 12 m up: the same arc the room solves reaches it.
    const low = { ...high, lat: 25 * NORTH_M };
    const inReach = assistantContacts(self, [low], 'pilot', 1)[0];
    expect(inReach.inReach).toBe(true);
    expect(inReach.reachText).toBe('');
    expect(lockLabel(inReach)).toBe('LOCK');

    expect(paintballReach(38, 0)).toBe(true);
    expect(paintballReach(38.1, 0)).toBe(false);
    expect(paintballReachText(38, 0)).toBe('');
    expect(paintballReachText(38.1, 0)).toBe('out of range');
    expect(paintballReachText(0, 0)).toBe('too steep');
    expect(paintballReachText(10, 100)).toBe('too steep');
    expect(paintballReach(0, 0)).toBe(false);
    expect(paintballReach(10, 100)).toBe(false);
  });
});
