import { describe, expect, it } from 'vitest';
import { matchStandings } from './match-standings.util';

describe('final standings', () => {
  const players = [
    { id: 'a', name: 'Leader', score: 3, lap: 1 },
    { id: 'b', name: 'Rival', score: 8, lap: 0 },
  ];

  it('preserves race classification even when a trailing driver has more points', () => {
    const rows = matchStandings(players, 'a', null, null, 'race');
    expect(rows[0]).toMatchObject({ id: 'a', self: true, rank: 1 });
  });

  it('still ranks combat rounds by points', () => {
    expect(matchStandings(players, 'a')[0].id).toBe('b');
  });
});
