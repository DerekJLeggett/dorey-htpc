import { describe, expect, it } from 'vitest';

import {
  CITY,
  CITY_HOOD,
  FLIGHT,
  GAMEPAD,
  LOOK,
  cameraCenter,
  cityCameraView,
  clampLookPitch,
  eyeZoom,
  flightCameraView,
  lookCamera,
  lookLine,
  lookReturnStep,
  lookStep,
  offsetPoint,
  stickAxis,
  wrapLookYaw,
} from './city-drive-camera.util';

describe('city-drive-camera.util', () => {
  it('offsets a point north, east, south and west by the right distance', () => {
    const north = offsetPoint(33, -112, 100, 0);
    expect(north.lat).toBeGreaterThan(33);
    expect(north.lon).toBeCloseTo(-112, 8);
    const east = offsetPoint(33, -112, 100, 90);
    expect(east.lat).toBeCloseTo(33, 8);
    expect(east.lon).toBeGreaterThan(-112);
    const south = offsetPoint(33, -112, 100, 180);
    expect(south.lat).toBeLessThan(33);
    const west = offsetPoint(33, -112, 100, 270);
    expect(west.lon).toBeLessThan(-112);
  });

  it('keeps chase zoom fixed and lifts the hood view from the stage height', () => {
    const chase = cityCameraView('chase', 0, 800);
    expect(chase).toEqual({ zoom: CITY.zoom, pitch: CITY.pitch, lookAheadM: 0 });

    const hood = cityCameraView('hood', 0, 800);
    expect(hood.pitch).toBe(CITY_HOOD.pitch);
    expect(hood.lookAheadM).toBe(CITY_HOOD.lookAheadM);
    expect(hood.zoom).toBeCloseTo(eyeZoom(800, CITY_HOOD.pitch), 8);
  });

  it('climbs by zooming out and lowering the pitch, never past the minimum pitch', () => {
    const low = cityCameraView('chase', 0, 800);
    const high = cityCameraView('chase', 60, 800);
    const top = cityCameraView('chase', 120, 800);
    expect(high.zoom).toBeLessThan(low.zoom);
    expect(high.pitch).toBeLessThan(low.pitch);
    expect(top.pitch).toBeGreaterThanOrEqual(25);
    expect(cityCameraView('chase', 9999, 800)).toEqual(top);
    expect(cityCameraView('chase', Number.NaN, 800)).toEqual(low);
  });

  it('uses a square-root climb for a flier and aims straight ahead by default', () => {
    const ground = flightCameraView(0, 800);
    const ceiling = flightCameraView(FLIGHT.maxM, 800);
    expect(ground.zoom - ceiling.zoom).toBeCloseTo(FLIGHT.zoomOut, 8);
    expect(ground.pitch).toBe(flightCameraView(0, 800, 0).pitch);
    expect(flightCameraView(FLIGHT.maxM + 500, 800).zoom).toBeCloseTo(ceiling.zoom, 8);
    expect(flightCameraView(FLIGHT.maxM, 800, -10).pitch).toBeLessThan(ground.pitch);
  });

  it('centres on the car when there is no look-ahead, else ahead down the bearing', () => {
    const point = { lat: 33, lon: -112, bearing: 90 };
    expect(cameraCenter(point, { zoom: 16, pitch: 60, lookAheadM: 0 })).toEqual({
      lat: 33,
      lon: -112,
    });
    const ahead = cameraCenter(point, { zoom: 16, pitch: 60, lookAheadM: 20 });
    expect(ahead.lat).toBeCloseTo(33, 8);
    expect(ahead.lon).toBeGreaterThan(-112);
  });

  it('clamps look pitch to the map range and treats a bad value as the horizon', () => {
    expect(clampLookPitch(-20)).toBe(0);
    expect(clampLookPitch(120)).toBe(LOOK.maxPitch);
    expect(clampLookPitch(30)).toBe(30);
    expect(clampLookPitch(Number.NaN)).toBe(LOOK.maxPitch);
  });

  it('wraps yaw onto -180..180 and zeroes a bad value', () => {
    expect(wrapLookYaw(0)).toBe(0);
    expect(wrapLookYaw(190)).toBe(-170);
    expect(wrapLookYaw(-190)).toBe(170);
    expect(wrapLookYaw(540)).toBe(-180);
    expect(wrapLookYaw(Number.NaN)).toBe(0);
  });

  it('keeps the eye zoom inside the supported range and ignores a sliver stage', () => {
    const reference = eyeZoom(LOOK.referenceStagePx, CITY_HOOD.pitch);
    expect(eyeZoom(0, CITY_HOOD.pitch)).toBeCloseTo(reference, 8);
    expect(eyeZoom(100, CITY_HOOD.pitch)).toBeCloseTo(reference, 8);
    expect(eyeZoom(Number.NaN, CITY_HOOD.pitch)).toBeCloseTo(reference, 8);
    const tall = eyeZoom(2000, CITY_HOOD.pitch);
    expect(tall).toBeGreaterThanOrEqual(LOOK.minZoom);
    expect(tall).toBeLessThanOrEqual(LOOK.maxZoom);
  });

  it('dead-zones a stick and stretches the remaining travel back to 0..1', () => {
    expect(stickAxis(undefined)).toBe(0);
    expect(stickAxis(Number.NaN)).toBe(0);
    expect(stickAxis(GAMEPAD.deadZone)).toBe(0);
    expect(stickAxis(-GAMEPAD.deadZone)).toBe(0);
    expect(stickAxis(1)).toBe(1);
    expect(stickAxis(-1)).toBe(-1);
    const mid = stickAxis(0.58);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeCloseTo(0.5, 5);
  });

  it('turns right on a right stick and raises pitch on an up stick, limited per frame', () => {
    const step = lookStep(1, -1, 0.1);
    // A long frame is clamped to DRIVE.maxFrameSec (0.08 s), so one step is 8.8 degrees.
    expect(step.yaw).toBeCloseTo(GAMEPAD.lookYawPerSec * 0.08, 8);
    expect(step.pitch).toBeCloseTo(GAMEPAD.lookPitchPerSec * 0.08, 8);
    const idle = lookStep(0, 0, 0.1);
    expect(idle.yaw).toBe(0);
    expect(Math.abs(idle.pitch)).toBe(0);
    expect(lookStep(1, 0, 100).yaw).toBe(lookStep(1, 0, 0.1).yaw);
  });

  it('eases a released look home without overshooting and settles', () => {
    const mid = lookReturnStep(100, 70, 60, 0.1);
    expect(mid.yaw).toBeLessThan(100);
    expect(mid.yaw).toBeGreaterThan(0);
    expect(mid.pitch).toBeLessThan(70);
    expect(mid.done).toBe(false);

    const home = lookReturnStep(0.2, 60.2, 60, 0.1);
    expect(home).toEqual({ yaw: 0, pitch: 60, done: true });

    const wrapped = lookReturnStep(179, 50, 50, 0.05);
    expect(Math.abs(wrapped.yaw)).toBeLessThan(179);
  });

  it('turns the camera about the car and writes its aim as a sentence', () => {
    expect(lookCamera({ lat: 0, lon: 0, bearing: 350 }, 20, 60)).toEqual({
      bearing: 10,
      pitch: 60,
    });
    expect(lookCamera({ lat: 0, lon: 0, bearing: 10 }, -30, 120)).toEqual({
      bearing: 340,
      pitch: LOOK.maxPitch,
    });
    expect(lookLine(0, 60)).toBe('Looking straight down the road, 30° down');
    expect(lookLine(30, 60)).toBe('Looking 30° right of the road, 30° down');
    expect(lookLine(-30, 60)).toBe('Looking 30° left of the road, 30° down');
    expect(lookLine(0, LOOK.maxPitch)).toBe('Looking straight down the road, on the horizon');
    expect(lookLine(0, 1)).toBe('Looking straight down the road, straight down');
  });
});
