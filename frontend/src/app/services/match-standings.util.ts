/**
 * The round's final standings, best first.
 *
 * The room names a winner by points, then laps, then seat order (`winnerOf` in
 * `host/room.mjs`). A victory screen that ordered the table any other way would
 * crown a different first row than the winner the room announced, so the same
 * rule is applied here. The sort is left stable — `Array.prototype.sort` is —
 * which is what keeps an exact tie in the order the room seated it.
 *
 * This module imports nothing, so the rule can be tested without a room, a
 * browser or a snapshot.
 */

/** The fields a standing needs, so a room row and a test row are one shape. */
export interface StandingPlayer {
  id: string;
  name: string;
  score: number;
  lap: number;
  mode?: string;
  /** A room-owned opponent, so the table can say so. */
  bot?: boolean;
}

export interface StandingRow {
  id: string;
  name: string;
  score: number;
  lap: number;
  /** 1 for the top row; exact ties are separated only by seat order. */
  rank: number;
  /** This is the page's own row. */
  self: boolean;
  /** This row owns the room's map size. */
  host: boolean;
  /** This row took back a resize this round. */
  fixedMap: boolean;
  /** A flier has no laps to show. */
  flying: boolean;
  /** A room-owned opponent rather than a person. */
  bot: boolean;
}

export function matchStandings(
  players: readonly StandingPlayer[],
  selfId: string | null,
  hostId: string | null = null,
  fixerId: string | null = null,
  order: 'points' | 'race' = 'points',
): StandingRow[] {
  const rows = players
    .filter((player) => !!player && typeof player.id === 'string')
    .map((player) => ({
      id: player.id,
      name: player.name,
      score: Number.isFinite(player.score) ? Math.max(0, Math.round(player.score)) : 0,
      lap: Number.isFinite(player.lap) ? Math.max(0, Math.round(player.lap)) : 0,
      self: player.id === selfId,
      host: hostId !== null && player.id === hostId,
      fixedMap: fixerId !== null && player.id === fixerId,
      flying: player.mode === 'fly',
      bot: player.bot === true,
    }));
  // In a race the caller supplies the live classification, including the
  // room's distance-to-gate tiebreak. Only combat rounds rank by points.
  if (order === 'points') {
    rows.sort((left, right) => right.score - left.score || right.lap - left.lap);
  }
  return rows.map((row, index) => ({ ...row, rank: index + 1 }));
}
