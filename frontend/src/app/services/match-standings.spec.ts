/**
 * The victory screen's table: points first, then the room's lap tie-break, then
 * seat order — so its top row is the winner the room named.
 */
import { describe, expect, it } from 'vitest';

import { matchStandings } from './match-standings.util';

const player = (id: string, score: number, lap = 0, mode = 'drive', name = id) => ({
  id,
  name,
  score,
  lap,
  mode,
});

describe('match standings', () => {
  it('leads with the most points, and breaks a tie in the room’s favour', () => {
    const rows = matchStandings([player('a', 4, 1), player('b', 7, 0), player('c', 4, 3)], null);
    expect(rows.map((row) => row.id)).toEqual(['b', 'c', 'a']);
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 3]);
  });

  it('keeps an exact tie in the order the room seated it', () => {
    const rows = matchStandings([player('first', 5), player('second', 5)], null);
    expect(rows.map((row) => row.id)).toEqual(['first', 'second']);
  });

  it('knows whether a row is this page and whether it is a flier', () => {
    const rows = matchStandings([player('me', 2), player('air', 9, 0, 'fly')], 'me', 'air');
    expect(rows[0].flying).toBe(true);
    expect(rows[0].self).toBe(false);
    expect(rows[0].host).toBe(true); // the map owner wears the badge
    expect('mode' in rows[0]).toBe(false);
    expect(rows[1].self).toBe(true);
    expect(rows[1].flying).toBe(false);
    expect(rows[1].host).toBe(false);
  });

  it('badges the row that corrected the map', () => {
    const rows = matchStandings([player('a', 1), player('b', 2)], null, 'a', 'a');
    expect(rows.find((row) => row.id === 'a')!.fixedMap).toBe(true);
    expect(rows.find((row) => row.id === 'b')!.fixedMap).toBe(false);
    expect(rows.find((row) => row.id === 'b')!.host).toBe(false);
  });
});
