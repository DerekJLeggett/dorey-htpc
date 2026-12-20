import { describe, expect, it } from 'vitest';

import type { StreetImage } from '../models/mapillary.model';
import {
  DRIVE,
  ENGINE,
  PRESETS,
  SLIP_HOLD_MS,
  SLIP_HOLD_START,
  captureYear,
  clamp,
  credentialLine,
  cumulativeMetres,
  driveAt,
  engineTone,
  haversineMetres,
  ALTITUDE,
  altitudeLine,
  flightAltitudeLine,
  holdAmount,
  holdSlip,
  integrateAltitude,
  integrateSpeed,
  placeText,
  progressLine,
  reasonText,
  sequenceMetres,
  slipDeg,
  slipLine,
  slipShare,
  speedLine,
  steerOffset,
  steerToward,
  stepVehicle,
  streetOptions,
  yawShare,
  yearSpan,
} from './drive.util';

function shot(overrides: Partial<StreetImage>): StreetImage {
  return {
    id: 'a',
    lat: 0,
    lon: 0,
    miles: null,
    compass_angle: null,
    captured_at_ms: null,
    sequence: null,
    thumb_url: null,
    large_url: null,
    is_pano: false,
    ...overrides,
  };
}

describe('drive util', () => {
  it('clamps a value, and treats nonsense as the floor', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-5, 0, 3)).toBe(0);
    expect(clamp(Number.NaN, 0, 3)).toBe(0);
  });

  it('measures a degree of latitude in metres', () => {
    // One degree of latitude is ~111.2 km anywhere on the globe.
    const metres = haversineMetres(33.0, -112.0, 34.0, -112.0);
    expect(Math.abs(metres - 111_195)).toBeLessThan(500);
    expect(haversineMetres(33.0, -112.0, 33.0, -112.0)).toBe(0);
  });

  it('adds the pictures up into one distance from the first', () => {
    const rows = [
      shot({ id: '1', lat: 33.0, lon: -112.0 }),
      shot({ id: '2', lat: 33.001, lon: -112.0 }),
      shot({ id: '3', lat: 33.002, lon: -112.0 }),
    ];
    const cumulative = cumulativeMetres(rows);
    expect(cumulative).toHaveLength(3);
    expect(cumulative[0]).toBe(0);
    expect(cumulative[1]).toBeGreaterThan(100);
    expect(cumulative[2]).toBeGreaterThan(cumulative[1]);
    expect(sequenceMetres(cumulative)).toBe(cumulative[2]);
    expect(sequenceMetres([])).toBe(0);
  });

  it('blends between the picture behind and the one ahead, and stops at the end', () => {
    const cumulative = [0, 20, 50];
    expect(driveAt(cumulative, 10)).toEqual({ index: 0, next: 1, blend: 0.5 });
    const later = driveAt(cumulative, 40);
    expect(later.index).toBe(1);
    expect(later.next).toBe(2);
    expect(later.blend).toBeCloseTo(20 / 30, 6);
    // Past the last picture there is nothing to blend towards.
    expect(driveAt(cumulative, 999)).toEqual({ index: 2, next: 2, blend: 0 });
    expect(driveAt([], 10)).toEqual({ index: 0, next: 0, blend: 0 });
  });

  it('accelerates, brakes and coasts without exceeding the limit', () => {
    expect(integrateSpeed(0, true, false, 0.05)).toBeCloseTo(1, 6);
    expect(integrateSpeed(10, false, true, 0.05)).toBeCloseTo(10 - 42 * 0.05, 6);
    expect(integrateSpeed(10, false, false, 0.05)).toBeCloseTo(10 - 7 * 0.05, 6);
    expect(integrateSpeed(DRIVE.maxMph - 1, true, false, 0.5)).toBe(DRIVE.maxMph);
    // A frame longer than the cap is a hidden tab, not a teleport.
    expect(integrateSpeed(0, true, false, 10)).toBeCloseTo(20 * DRIVE.maxFrameSec, 6);
    expect(integrateSpeed(0.1, false, true, 0.08)).toBe(0);
  });

  it('backs the car up on the brake once it has stopped, and says so', () => {
    // From rest the same pedal is reverse, which is what the down pad looked
    // like it did nothing at all while the car was standing still.
    expect(integrateSpeed(0, false, true, 0.08)).toBeCloseTo(-9 * 0.08, 6);
    expect(integrateSpeed(-11.5, false, true, 0.08)).toBe(-DRIVE.reverseMph);
    // Throttle from a reverse slows it before driving on.
    expect(integrateSpeed(-5, true, false, 0.05)).toBeCloseTo(-4, 6);
    // Coasting returns to rest from either side, never through it.
    expect(integrateSpeed(-3, false, false, 0.05)).toBeCloseTo(-3 + 7 * 0.05, 6);
    expect(integrateSpeed(-0.1, false, false, 0.08)).toBe(0);
    // Coasting never accelerates: a value below the cap comes back toward rest.
    expect(integrateSpeed(-40, false, false, 0.08)).toBeCloseTo(-DRIVE.reverseMph + 7 * 0.08, 6);

    expect(speedLine(-6.2)).toBe('6 mph R');
    expect(speedLine(-0.4)).toBe('0 mph');
    expect(speedLine(0)).toBe('0 mph');
  });

  it('accelerates and brakes by how far the trigger is pulled, not just on or off', () => {
    // A reading is a fraction of the travel, and an unreadable one is nothing.
    expect(holdAmount(true)).toBe(1);
    expect(holdAmount(false)).toBe(0);
    expect(holdAmount(0.5)).toBe(0.5);
    expect(holdAmount(4)).toBe(1);
    expect(holdAmount(-2)).toBe(0);
    expect(holdAmount(Number.NaN)).toBe(0);

    // Half a trigger is HALF the acceleration, which is the whole point: a
    // linear response, not the same climb the moment anything is pressed.
    expect(integrateSpeed(0, 0.5, false, 0.05)).toBeCloseTo(20 * 0.5 * 0.05, 6);
    expect(integrateSpeed(0, 0.25, false, 0.05)).toBeCloseTo(20 * 0.25 * 0.05, 6);
    expect(integrateSpeed(0, 1, false, 0.05)).toBeCloseTo(1, 6);
    // The brake is linear the same way.
    expect(integrateSpeed(10, false, 0.5, 0.05)).toBeCloseTo(10 - 42 * 0.5 * 0.05, 6);
    // A trigger held against the stop is a key press, cap and all.
    expect(integrateSpeed(DRIVE.maxMph - 1, 1, false, 0.5)).toBe(DRIVE.maxMph);
  });

  it('lifts and lowers the view linearly, and stops at the road and the ceiling', () => {
    expect(integrateAltitude(0, false, false, 0.05)).toBe(0);
    expect(integrateAltitude(0, true, false, 0.05)).toBeCloseTo(ALTITUDE.metresPerSec * 0.05, 6);
    // Half a press is half a climb, the same linear rule as the pedals.
    expect(integrateAltitude(40, 0.5, false, 0.05)).toBeCloseTo(
      40 + ALTITUDE.metresPerSec * 0.5 * 0.05,
      6,
    );
    expect(integrateAltitude(ALTITUDE.maxM - 0.1, true, false, 0.08)).toBe(ALTITUDE.maxM);
    expect(integrateAltitude(20, false, true, 0.08)).toBeCloseTo(
      20 - ALTITUDE.metresPerSec * 0.08,
      6,
    );
    // Down at the road is the road, not a hole under it.
    expect(integrateAltitude(0.2, false, true, 0.08)).toBe(0);
    // Both at once climbs nowhere.
    expect(integrateAltitude(30, true, true, 0.05)).toBe(30);

    expect(altitudeLine(0)).toBe('street level');
    expect(altitudeLine(18.4)).toBe('18 m up');
    expect(altitudeLine(9999)).toBe(`${ALTITUDE.maxM} m up`);
  });

  it('words a plane’s height against the room’s ceiling, not the camera’s', () => {
    expect(flightAltitudeLine(0)).toBe('on the road');
    expect(flightAltitudeLine(70.4)).toBe('70 m up');
    expect(flightAltitudeLine(299)).toBe('299 m up');
    // A car's camera stops at 120 m; a plane flies to 300, so the default
    // ceiling is the room's and a height past it is the ceiling itself.
    expect(flightAltitudeLine(9_999)).toBe('300 m up');
    expect(flightAltitudeLine(9_999, 120)).toBe('120 m up');
  });

  it('steers to the road edge and drifts back to the centre line', () => {
    expect(steerOffset(0, 1, 0.08)).toBeCloseTo(0.36, 6);
    expect(steerOffset(DRIVE.maxOffsetM, 1, 0.08)).toBe(DRIVE.maxOffsetM);
    expect(steerOffset(1, 0, 0.08)).toBeCloseTo(1 - 4.5 * 0.6 * 0.08, 6);
    expect(steerOffset(0.01, 0, 0.08)).toBe(0);
  });

  it('keeps the shell’s own sentence out of a rejected invoke', () => {
    // Tauri rejects with the Rust error STRING, not an Error: reading only
    // `.message` is how the page lost the token refusal on the bench.
    expect(reasonText('No Mapillary token is saved on this box yet.', 'fallback')).toBe(
      'No Mapillary token is saved on this box yet.',
    );
    expect(reasonText(new Error('Mapillary is rate-limiting this box'), 'fallback')).toBe(
      'Mapillary is rate-limiting this box',
    );
    expect(reasonText({ message: 'refused' }, 'fallback')).toBe('refused');
    expect(reasonText(null, 'fallback')).toBe('fallback');
    expect(reasonText('   ', 'fallback')).toBe('fallback');
    expect(reasonText({}, 'fallback')).toBe('fallback');
  });

  it('prints a place the way the world page does', () => {
    expect(placeText(33.4484, -112.074)).toBe('33.4484° N, 112.0740° W');
    expect(placeText(-33.8688, 151.2093)).toBe('33.8688° S, 151.2093° E');
  });

  it('dates a picture and a whole street', () => {
    const at = Date.UTC(2019, 4, 2);
    expect(captureYear(at)).toBe('2019');
    expect(captureYear(null)).toBe('year unknown');
    expect(yearSpan([shot({ captured_at_ms: at })])).toBe('2019');
    expect(
      yearSpan([
        shot({ captured_at_ms: Date.UTC(2018, 0, 1) }),
        shot({ captured_at_ms: Date.UTC(2020, 0, 1) }),
      ]),
    ).toBe('2018–2020');
    expect(yearSpan([shot({})])).toBe('year unknown');
  });

  it('words the speed and the progress as one claim each', () => {
    expect(speedLine(12.4)).toBe('12 mph');
    expect(speedLine(500)).toBe('120 mph');
    expect(DRIVE.maxMph).toBeGreaterThan(55);
    expect(progressLine(1609.344, 3218.688, 10, { index: 3, next: 4, blend: 0.5 })).toBe(
      '1.00 of 2.00 mi · point 4 of 10',
    );
    // The last point never reads "point 11 of 10".
    expect(progressLine(3218.688, 3218.688, 10, { index: 9, next: 9, blend: 0 })).toContain(
      'point 10 of 10',
    );
  });

  it('groups an area read into streets, nearest first, and skips lone pictures', () => {
    const rows = [
      shot({ id: 'a1', sequence: 'north', miles: 0.02, captured_at_ms: Date.UTC(2021, 0, 1) }),
      shot({ id: 'a2', sequence: 'north', miles: 0.03, captured_at_ms: Date.UTC(2021, 0, 1) }),
      shot({ id: 'solo', sequence: null, miles: 0.01 }),
      shot({ id: 'b1', sequence: 'south', miles: 0.4, is_pano: true }),
      shot({ id: 'b2', sequence: 'south', miles: 0.5 }),
    ];
    const streets = streetOptions(rows);
    expect(streets.map((street) => street.sequence)).toEqual(['north', 'south']);
    expect(streets[0].shots).toBe(2);
    expect(streets[0].label).toBe('2 pictures from 2021');
    expect(streets[0].meta).toBe('0.02 mi away');
    // A panorama is worth saying out loud: it is stretched onto a flat road.
    expect(streets[1].meta).toContain('panorama');
    expect(streets[1].shots).toBe(2);
    // Every row of a sequence counts, not only the first one seen.
    expect(streetOptions([rows[3], rows[4]]).map((street) => street.shots)).toEqual([2]);
    expect(streetOptions([shot({})])).toEqual([]);
  });

  it('names which Mapillary credential answers, and words a saved secret', () => {
    const base = { configured: true, client: false, note: 'x' };
    expect(credentialLine({ ...base, source: 'settings' }).label).toBe('Client token');
    expect(credentialLine({ ...base, source: 'client', client: true }).label).toBe(
      'Client id + secret',
    );
    expect(credentialLine({ ...base, source: 'environment' }).label).toBe('MAPILLARY_TOKEN');
    expect(credentialLine({ ...base, configured: false, source: null }).label).toBe(
      'No credential',
    );
    // A pair is named as the pair, never as a token somebody pasted.
    expect(credentialLine({ ...base, source: 'client', client: true }).detail).toContain(
      'joins them',
    );

    // The state that reads as "configured" everywhere else: a stored secret.
    const secret = credentialLine({ ...base, configured: false, source: null, secretOnly: true });
    expect(secret.label).toBe('Client secret only');
    expect(secret.detail).toContain('client SECRET');
    expect(secret.detail).toContain('client id and the secret');

    expect(credentialLine(null).label).toBe('Unknown');
    expect(credentialLine(null).detail).toContain('cannot say');
  });

  it('offers several continents, each named once', () => {
    expect(PRESETS.length).toBeGreaterThanOrEqual(8);
    expect(new Set(PRESETS.map((place) => place.name)).size).toBe(PRESETS.length);
    // Latitude spread: at least one southern hemisphere and one far north.
    expect(PRESETS.some((place) => place.lat < 0)).toBe(true);
    expect(PRESETS.some((place) => place.lat > 50)).toBe(true);
    expect(PRESETS.every((place) => Math.abs(place.lat) <= 85)).toBe(true);
  });
});

describe('the arcade vehicle', () => {
  it('carries a slide through a jump and applies the preselected steering on landing', () => {
    const launch = { speedMph: 55, bearing: 35, lateralMps: -4, steer: 0 };
    const controls = { steering: 1, brake: true, throttle: false };
    let car = launch;
    for (let i = 0; i < 24; i++) {
      car = stepVehicle(car, { ...controls, airborne: true }, 0.05);
    }
    expect(car.speedMph).toBeCloseTo(launch.speedMph);
    expect(car.bearing).toBe(launch.bearing);
    expect(car.lateralMps).toBe(launch.lateralMps);
    expect(car.steer).toBe(1);
    const landed = stepVehicle(car, controls, 0.05);
    expect(landed.bearing).toBeGreaterThan(car.bearing);
    expect(landed.speedMph).toBeLessThan(car.speedMph);
  });

  it('needs more stopping distance and builds speed more slowly on slick roads', () => {
    const car = { speedMph: 40, bearing: 0, steer: 0 };
    const pedal = (throttle: boolean, grip: number) =>
      stepVehicle(car, { throttle, brake: !throttle, steering: 0 }, 0.05, DRIVE.maxMph, grip);
    expect(pedal(false, 0.55).speedMph).toBeGreaterThan(pedal(false, 1).speedMph);
    expect(pedal(true, 0.55).speedMph).toBeLessThan(pedal(true, 1).speedMph);
  });

  const frame = (
    state: { speedMph: number; bearing?: number; steer?: number },
    input: { throttle?: number | boolean; brake?: number | boolean; steering?: number },
    seconds = 0.05,
  ) =>
    stepVehicle(
      {
        speedMph: state.speedMph,
        bearing: state.bearing ?? 90,
        steer: state.steer ?? 0,
      },
      {
        throttle: input.throttle ?? false,
        brake: input.brake ?? false,
        steering: input.steering ?? 0,
      },
      seconds,
    );

  it('winds the wheel on, and straightens it faster than it turned', () => {
    expect(steerToward(0, 1, 0.05)).toBeCloseTo(0.16, 9);
    // Ten frames at 3.2/s is more than full lock, so it is reached in ~0.31 s
    // (a frame is clamped to 0.08 s, like every other integrator here).
    let wheel = 0;
    for (let frame = 0; frame < 10; frame += 1) {
      wheel = steerToward(wheel, 1, 0.05);
    }
    expect(wheel).toBe(1);
    // Letting go is a rack self-centring, so it is quicker than the press.
    expect(steerToward(1, 0, 0.05)).toBeCloseTo(0.7, 9);
    // Crossing the centre is a straighten: the wheels pass through zero first.
    expect(steerToward(0.4, -1, 0.05)).toBeCloseTo(0.1, 9);
  });

  it('does not turn a car that is standing still', () => {
    // Rolling from rest, the nose moves by degrees of arc rather than at a flat
    // rate: one frame is a hundredth of a degree, not two.
    const rolling = frame({ speedMph: 0 }, { steering: 1, throttle: 0.5 }, 0.05);
    expect(Math.abs(rolling.bearing - 90)).toBeLessThan(0.2);
    // With nothing asking for motion it does not move at all.
    const parked = frame({ speedMph: 0 }, { steering: 1 }, 0.05);
    expect(parked.bearing).toBe(90);
    expect(parked.slipDeg).toBe(0);
  });

  it('eases the yaw off as speed rises, which is what makes a fast corner wide', () => {
    expect(yawShare(0)).toBe(0);
    expect(yawShare(4.5)).toBeGreaterThan(yawShare(13));
    expect(yawShare(13)).toBeGreaterThan(yawShare(27));
    // Full lock already wound on: the same 50 ms turns a slow car further.
    const slow = frame({ speedMph: 10, steer: 1 }, { steering: 1 });
    const fast = frame({ speedMph: 100, steer: 1 }, { steering: 1 });
    expect(slow.bearing - 90).toBeGreaterThan(fast.bearing - 90);
  });

  it('carries a slip angle, so a hard corner travels wide of its nose', () => {
    // Straight there is no slip at any speed, and parked full lock is not one.
    expect(slipDeg(0, 30)).toBe(0);
    expect(slipDeg(1, 0)).toBe(0);
    expect(slipShare(0)).toBe(0);
    // A street corner is not a drift: below ~17 mph there is no slip at all.
    expect(slipDeg(1, 7)).toBe(0);
    expect(slipShare(7)).toBe(0);
    // The angle is the car's TRAVEL, so it builds through the corner rather
    // than appearing in one frame: the first frame is a degree and a half, and
    // half a second of the same lock is a real drift.
    const first = frame({ speedMph: 60, steer: 1 }, { steering: 1 });
    expect(Math.abs(first.slipDeg)).toBeLessThan(3);
    let fast: ReturnType<typeof stepVehicle> = {
      speedMph: 60,
      bearing: 90,
      steer: 1,
      lateralMps: 0,
      moveBearing: 90,
      moveMph: 60,
      slipDeg: 0,
    };
    for (let index = 0; index < 10; index += 1) {
      fast = stepVehicle(
        fast,
        { throttle: false, brake: false, steering: 1 },
        0.05,
        DRIVE.maxMph,
      );
    }
    expect(Math.abs(fast.slipDeg)).toBeGreaterThan(10);
    // The nose is right of the travel in a right-hand corner, so the car is
    // carried BEHIND its heading — that is the drift.
    expect(fast.moveBearing).toBeLessThan(fast.bearing);
    expect(fast.moveBearing).not.toBeCloseTo(fast.bearing, 6);
    // The other way is the mirror, and reverse mirrors it again.
    expect(slipDeg(-1, 30)).toBeLessThan(0);
    expect(slipDeg(1, -8)).toBeLessThan(0);
  });

  it('scrubs speed off in a slide, and keeps the pedal’s own ceiling', () => {
    // The coast to compare with has the wheel CENTRED: a car still winding off
    // lock is already sliding a little, and that difference is not the corner's.
    const straight = frame({ speedMph: 40, steer: 0 }, { steering: 0 });
    const drifting = frame({ speedMph: 40, steer: 1 }, { steering: 1 });
    // One frame is coasting plus the rubber: a corner costs more than a lift.
    // The margin is 0.02 rather than 0.1 because the slip angle is the car's
    // TRAVEL and only a degree and a half of it exists in the first frame — a
    // slide is still never free, which is the claim here (measured: 0.022 mph).
    expect(drifting.speedMph).toBeLessThan(straight.speedMph - 0.02);
    // And the ceiling is still the drive's own, however long the pedal is down.
    expect(
      frame({ speedMph: 119, steer: 0 }, { throttle: 1 }, 1).speedMph,
    ).toBeLessThanOrEqual(DRIVE.maxMph);
  });

  it('slides wider the less grip the road has, and is steered early', () => {
    // A slick road at 0.55 bite, held for a second and a half: the same wheel
    // turns the nose LESS (the car is steered early) and the tyres carry the
    // velocity further round, so the slide is wider. The standalone suite pins
    // the same two numbers (`vehicle-dynamics.test.mjs`); a milder grip over a
    // shorter time is the transient, where the slower nose still dominates.
    const corner = (grip?: number) => {
      let state: ReturnType<typeof stepVehicle> = {
        speedMph: 54,
        bearing: 0,
        steer: 0,
        lateralMps: 0,
        moveBearing: 0,
        moveMph: 54,
        slipDeg: 0,
      };
      for (let elapsed = 0; elapsed < 1.5; elapsed += 0.05) {
        state = stepVehicle(
          state,
          { throttle: false, brake: false, steering: 1 },
          0.05,
          DRIVE.maxMph,
          grip,
        );
      }
      return state;
    };
    const dry = corner(1);
    const wet = corner(0.55);
    expect(Math.abs(wet.slipDeg)).toBeGreaterThan(Math.abs(dry.slipDeg));
    expect(wet.bearing).toBeLessThan(dry.bearing);
    // Grip is a multiplier, never a gate: a value below the floor is clamped, so
    // a road cannot be handed a negative bite and spin the car.
    const icy = corner(0);
    expect(icy).toEqual(corner(0.2));
    expect(Number.isFinite(icy.bearing)).toBe(true);

    // A missing grip is dry tarmac, which is what every other case here drives.
    expect(corner(undefined)).toEqual(corner(1));
  });

  it('names a slide on the HUD only while the car is really drifting', () => {
    // A corner is not a drift, and a figure nobody can see is not a gauge.
    expect(slipLine(0)).toBeNull();
    expect(slipLine(3.9)).toBeNull();
    expect(slipLine(Number.NaN)).toBeNull();
    expect(slipLine(4)).toBe('Drifting 4° right');
    expect(slipLine(12.4)).toBe('Drifting 12° right');
    expect(slipLine(-9.6)).toBe('Drifting 10° left');
  });

  it('holds a slide the driver can read, and never a stopped car', () => {
    const slid = holdSlip(SLIP_HOLD_START, 12, 1_000);
    expect(slipLine(slid.deg)).toBe('Drifting 12° right');
    // The wheel comes back and the angle goes quiet: the words stay up.
    expect(holdSlip(slid, 1, 1_000 + SLIP_HOLD_MS - 1).deg).toBe(12);
    expect(holdSlip(slid, 1, 1_000 + SLIP_HOLD_MS).deg).toBe(1);
    // A stopped car is not drifting, whatever the last frame said.
    expect(slipLine(holdSlip(slid, 90, 1_100, false).deg)).toBeNull();
  });
});

describe('engineTone', () => {
  it('is silent at rest with the pedal up, and revs when it is pressed', () => {
    const idle = engineTone({ speedMph: 0 });
    expect(idle.gain).toBe(0);
    expect(idle.brakeGain).toBe(0);
    expect(idle.freqHz).toBeCloseTo(ENGINE.idleHz, 6);

    const rev = engineTone({ speedMph: 0, throttle: 1 });
    expect(rev.gain).toBeGreaterThan(0);
    expect(rev.freqHz).toBeGreaterThan(idle.freqHz);
  });

  it('rises in pitch and volume with speed, inside the engine’s own band', () => {
    const slow = engineTone({ speedMph: 20 });
    const fast = engineTone({ speedMph: 80 });
    expect(fast.freqHz).toBeGreaterThan(slow.freqHz);
    expect(fast.gain).toBeGreaterThan(slow.gain);
    // A coasting car is audible; only a stationary one with no pedal is not.
    expect(slow.gain).toBeGreaterThan(0);
    // The ceiling is the drive's, so a number past it cannot over-rev the sound.
    expect(engineTone({ speedMph: 999 }).freqHz).toBeCloseTo(ENGINE.maxHz, 6);
    // The throttle adds a little on top at a standstill, and only there.
    expect(engineTone({ speedMph: 0, throttle: 1 }).freqHz).toBeGreaterThan(ENGINE.idleHz);
    expect(engineTone({ speedMph: 999, throttle: 1 }).gain).toBeLessThanOrEqual(0.35);
  });

  it('brakes only while the car is really moving, and a half pedal is half the noise', () => {
    expect(engineTone({ speedMph: 30, brake: 1 }).brakeGain).toBeGreaterThan(0);
    expect(engineTone({ speedMph: 0, brake: 1 }).brakeGain).toBe(0);
    expect(engineTone({ speedMph: 30, brake: 0 }).brakeGain).toBe(0);
    expect(engineTone({ speedMph: 30, brake: 0.5 }).brakeGain).toBeLessThan(
      engineTone({ speedMph: 30, brake: 1 }).brakeGain,
    );
  });

  it('invents nothing from a missing reading', () => {
    const odd = engineTone({ speedMph: Number.NaN, throttle: Number.NaN, brake: Number.NaN });
    expect(Number.isFinite(odd.freqHz)).toBe(true);
    expect(odd.gain).toBe(0);
    expect(odd.brakeGain).toBe(0);
  });
});
