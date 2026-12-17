/**
 * A prebuilt corner and a browser's own corner are one list.
 *
 * The bug this guards: a host that ships a street for a named city, and a page
 * that keeps only whichever list it read last — so either the prebuilt street
 * is ignored or the browser's fresher copy is thrown away.
 */
import { describe, expect, it } from 'vitest';

import { mergeByKey } from './drive.util';

/** The page's own cap (`FREE_ROAM.savedMax`), repeated because that module is
 * WebGL-heavy and this one is the pure merge. */
const MAX = 6;

function row(key: string, atMs: number, name = `street ${key}`) {
  return {
    key,
    atMs,
    road: {
      name,
      highway: 'residential',
      points: [
        { lat: 33.45, lon: -112.07 },
        { lat: 33.451, lon: -112.07 },
      ],
      distanceM: 110,
      segments: [],
      startDistanceM: 0,
      pois: [],
      green: [],
      intersections: [],
      exits: [],
      furniture: [],
    },
  };
}

describe('saved roads', () => {
  it('answers a corner this browser has never read with a prebuilt street', () => {
    const merged = mergeByKey([row('33.448,-112.074', 1_000)], [], MAX);
    expect(merged.length).toBe(1);
    expect(merged[0].key).toBe('33.448,-112.074');
  });

  it('gives the newer copy of the same corner the seat, whichever store it came from', () => {
    const box = mergeByKey(
      [row('33.448,-112.074', 1_000, 'prebuilt')],
      [row('33.448,-112.074', 2_000, 'today')],
      MAX,
    );
    expect(box.length).toBe(1);
    expect(box[0].road.name).toBe('today');

    const local = mergeByKey(
      [row('33.448,-112.074', 3_000, 'prebuilt')],
      [row('33.448,-112.074', 2_000, 'yesterday')],
      MAX,
    );
    expect(local[0].road.name).toBe('prebuilt');
  });

  it('holds several corners newest first, capped like the store', () => {
    const rows = [];
    for (let index = 0; index < MAX + 2; index += 1) {
      rows.push(row(`33.45${index},-112.07`, 1_000 + index));
    }
    const merged = mergeByKey(rows, [], MAX);
    expect(merged.length).toBe(MAX);
    expect(merged.map((entry) => entry.atMs)).toEqual(
      [...merged.map((entry) => entry.atMs)].sort((a, b) => b - a),
    );
  });

  it('does not let a clock that moved back make an old copy win', () => {
    const merged = mergeByKey(
      [row('33.448,-112.074', 5_000, 'newer')],
      [row('33.448,-112.074', 1_000, 'older')],
      MAX,
    );
    expect(merged[0].road.name).toBe('newer');
  });
});
