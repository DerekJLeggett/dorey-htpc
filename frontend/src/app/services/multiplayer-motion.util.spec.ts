import { describe, expect, it } from 'vitest';

import {
  POSE_EXTRAPOLATE_MS,
  POSE_RENDER_DELAY_MS,
  PoseTrack,
  drawnPose,
  type PoseSample,
} from './multiplayer-motion.util';

const pose = (atMs: number, over: Partial<PoseSample> = {}): PoseSample => ({
  atMs,
  lat: 33.4484,
  lon: -112.074,
  bearing: 90,
  speedMph: 60,
  ...over,
});

describe('PoseTrack', () => {
  it('snaps across a lap reset and resumes smoothing on the new lap', () => {
    const track = new PoseTrack(70);
    track.push(pose(1000, {lat: 33.4574}));
    track.push(pose(1050));
    expect(track.sample(1050)?.lat).toBe(33.4484);
    track.push(pose(1100, {lat: 33.44842}));
    expect(track.sample(1075, 0)?.lat).toBeCloseTo(33.44841, 8);
  });

  it('projects the signed rebound and sideways speed during a snapshot gap', () => {
    const track = new PoseTrack();
    const start = pose(1000, { speedMph: -8, bearing: 0, lateralMps: 3 });
    track.push(start);
    const projected = track.sample(1050, 0)!;
    expect(projected.lat).toBeLessThan(start.lat);
    expect(projected.lon).toBeGreaterThan(start.lon);
  });

  it('draws a 20 Hz room between its snapshots', () => {
    const track = new PoseTrack();
    // Due north, so the travel is latitude and the numbers read.
    track.push(pose(1_000, { lat: 33.4484, bearing: 0 }));
    track.push(pose(1_050, { lat: 33.4548, bearing: 0 }));
    // 120 ms behind 1_100 is 980 — before the buffer, so the oldest pose.
    expect(track.sample(1_100)?.lat).toBeCloseTo(33.4484, 9);
    // Midway between the two snapshots is a pose neither of them is.
    const mid = track.sample(1_025, 0)!;
    expect(mid.lat).toBeCloseTo(33.4516, 6);
    expect(mid.lat).not.toBe(33.4484);
    expect(mid.lat).not.toBe(33.4548);
    // 120 ms behind 1_220 is 1_100: past the newest, projected at 60 mph from
    // it rather than jumped to it, and bounded by the extrapolation window.
    const ahead = track.sample(1_220)!;
    expect(ahead.lat).toBeGreaterThan(33.4548);
    expect(ahead.lat).toBeLessThan(33.4548 + 0.01);
  });

  it('climbs between two snapshots, so a plane does not step in altitude', () => {
    const track = new PoseTrack();
    track.push(pose(0, { altitude: 70 }));
    track.push(pose(100, { altitude: 130 }));
    const mid = track.sample(50, 0)!;
    expect(mid.altitude ?? -1).toBeCloseTo(100, 6);
    // A room that predates the field answers a number rather than an absent
    // value: a page's arithmetic never reads undefined.
    track.clear();
    track.push(pose(0));
    track.push(pose(100));
    expect(track.sample(50, 0)!.altitude).toBe(0);
  });

  it('turns the short way through north', () => {
    const track = new PoseTrack();
    track.push(pose(0, { bearing: 350 }));
    track.push(pose(100, { bearing: 10 }));
    const mid = track.sample(50, 0)!;
    // 350 → 10 is +20°, not −340: the halfway pose is due north.
    expect(Math.min(mid.bearing, 360 - mid.bearing)).toBeCloseTo(0, 6);
    expect(track.sample(40, 0)!.bearing).toBeGreaterThan(350);
    expect(track.sample(60, 0)!.bearing).toBeLessThan(10);
  });

  it('holds a stalled room instead of flying the car away', () => {
    const track = new PoseTrack();
    track.push(pose(0));
    track.push(pose(50));
    const near = track.sample(50 + POSE_EXTRAPOLATE_MS, 0)!;
    const far = track.sample(50 + 10_000, 0)!;
    // Ten seconds of room silence is the same pose as the projection limit.
    expect(far.lat).toBeCloseTo(near.lat, 9);
    expect(far.lon).toBeCloseTo(near.lon, 9);
  });

  it('answers one pose as itself, and nothing with an empty buffer', () => {
    const track = new PoseTrack();
    expect(track.sample(1_000)).toBeNull();
    track.push(pose(1_000));
    expect(track.size).toBe(1);
    expect(track.sample(9_999)?.lat).toBe(33.4484);
    track.clear();
    expect(track.sample(9_999)).toBeNull();
  });

  it('drops a replayed snapshot and keeps the buffer bounded', () => {
    const track = new PoseTrack();
    track.push(pose(1_000));
    track.push(pose(900));
    expect(track.size).toBe(1);
    for (let i = 0; i < 200; i += 1) track.push(pose(2_000 + i * 50));
    expect(track.size).toBeLessThanOrEqual(40);
    // A pose the decoder could not place is not a pose.
    track.push(pose(99_999, { lat: Number.NaN }));
    expect(track.latest()!.atMs).toBeLessThan(99_000);
  });

  it('draws another vehicle between its snapshots and keeps its other fields', () => {
    const track = new PoseTrack();
    track.push(pose(0, { lat: 33.4484, bearing: 0, altitude: 80 }));
    track.push(pose(100, { lat: 33.4584, bearing: 0, altitude: 120 }));
    const row = {
      id: 'other',
      name: 'Other',
      lat: 33.4584,
      lon: -112.074,
      bearing: 0,
      speedMph: 60,
      health: 85,
      altitude: 40,
    };
    // 170 ms now is 50 ms behind the newest snapshot (the 120 ms delay).
    const mid = drawnPose(row, track, 170);
    expect(mid.lat).toBeCloseTo(33.4534, 6);
    expect(mid.name).toBe('Other');
    expect(mid.health).toBe(85);
    expect(mid.altitude ?? 0).toBeCloseTo(100, 6);
    // A row with no track, or an empty one, is answered unchanged.
    expect(drawnPose(row, undefined, 50)).toBe(row);
    expect(drawnPose(row, new PoseTrack(), 50)).toBe(row);
  });

  it('is a snapshot behind by default, so the buffer is never empty', () => {
    const track = new PoseTrack();
    track.push(pose(1_000));
    track.push(pose(1_050));
    // The newest pose answers with no delay...
    expect(track.sample(1_050, 0)!.lat).toBe(33.4484);
    // ...and the default reads 120 ms earlier, which is a pose in the window
    // as soon as three snapshots exist.
    track.push(pose(1_100, { lat: 33.4600 }));
    const delayed = track.sample(1_200)!;
    expect(delayed.lat).toBeGreaterThan(33.4484);
    expect(delayed.lat).toBeLessThan(33.4600);
    expect(POSE_RENDER_DELAY_MS).toBeGreaterThanOrEqual(2 * 50);
  });
});
