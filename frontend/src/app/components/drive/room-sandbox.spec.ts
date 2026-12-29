import { describe, expect, it } from 'vitest';
import { POSE_RENDER_DELAY_MS } from '../../services/multiplayer-motion.util';
import { RoomSandbox } from './room-sandbox';

const origin = {lat:33.4,lon:-112};
const row = [1,0,455,14000,0,0,0,10000,4,25];

describe('room sandbox', () => {
  it('interpolates across quaternion sign changes and plays only new nearby hits', () => {
    const track = new RoomSandbox();
    const hits: string[] = [];
    const sample = (ms:number)=>track.sample(ms+POSE_RENDER_DELAY_MS,origin,k=>hits.push(k));
    track.push(origin,10,0,[row]);
    track.push(origin,11,50,[[1,0,655,15000,0,0,0,-10000,11,32]]);
    const [mid] = sample(25);
    expect(mid.northM).toBeCloseTo(14.5);
    expect(mid.upM).toBeCloseTo(0.555);
    expect(mid.rotation.w).toBeCloseTo(1);
    expect(hits).toEqual([]);
    sample(50);
    sample(100);
    expect(hits).toEqual(['barrel']);
    track.push(origin,12,150,[[1,0,455,90000,0,0,0,10000,12,60]]);
    sample(150);
    expect(hits).toEqual(['barrel']);
  });

  it('clears stale props for races, older hosts and invalid frames', () => {
    const track = new RoomSandbox();
    for (const rows of [undefined, [], [row,[1]], [row.map(()=>NaN)], Array(73).fill(row)]) {
      track.push(origin,1,0,[row]);
      track.push(origin,2,50,rows);
      expect(track.sample(300,origin,()=>{})).toEqual([]);
    }
  });
});
