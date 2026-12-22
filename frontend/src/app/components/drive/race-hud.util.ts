/**
 * The race's own numbers: the lap, the place and the gates on the map.
 *
 * The ROOM owns all of them (`multiplayer.rs`): three laps, a five-minute bell,
 * and a place decided by laps, then checkpoints, then points. A page that
 * counted any of it itself would disagree with the room that scores the race,
 * so every number here is read from the snapshot and only WORDED here.
 */

import { checkpointIndices } from './checkpoint-guide';
import type { RoutePoint } from './checkpoint-guide';

/** Laps a race is: `RACE_LAPS` in `multiplayer.rs`. */
export const RACE_LAPS = 3;

/** The fields a place needs, so a room row and a test row are one shape. */
export interface RaceRow {
  id: string;
  lap: number;
  checkpoint?: number;
  score: number;
}

export interface RacePlace {
  /** 1 for the leader. */
  position: number;
  /** How many cars are in the race. */
  field: number;
}

/**
 * Where this car stands, or null when it is not in the field.
 *
 * The order is the room's own winner rule — laps, then checkpoints, then
 * points — so the HUD cannot call a driver second while the room crowns
 * somebody else. A stable sort preserves the room's distance-to-gate tiebreak.
 */
export function racePlace(rows: readonly RaceRow[], selfId: string | null): RacePlace | null {
  if (!selfId) {
    return null;
  }
  const field = rows.filter((row) => !!row && typeof row.id === 'string');
  if (!field.some((row) => row.id === selfId)) {
    return null;
  }
  const ordered = raceOrder(field);
  return {
    position: ordered.findIndex((row) => row.id === selfId) + 1,
    field: ordered.length,
  };
}

/**
 * The field in race order, best first.
 *
 * The scoreboard draws this order while a race is live, because the room's own
 * seat order is not a standing: a car two laps ahead of the points leader is
 * winning the race, and a table that numbered the seats would say otherwise.
 */
export function raceOrder<T extends RaceRow>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (left, right) =>
      lapOf(right) - lapOf(left) ||
      gateOf(right) - gateOf(left) ||
      scoreOf(right) - scoreOf(left),
  );
}

function lapOf(row: RaceRow): number {
  return Number.isFinite(row.lap) ? Math.max(0, Math.round(row.lap)) : 0;
}

function gateOf(row: RaceRow): number {
  const gate = row.checkpoint;
  return Number.isFinite(gate) ? Math.max(0, Math.round(gate as number)) : 0;
}

function scoreOf(row: RaceRow): number {
  return Number.isFinite(row.score) ? Math.max(0, Math.round(row.score)) : 0;
}

/**
 * `Lap 2 of 3`: the lap being DRIVEN, from the laps the room has counted.
 *
 * The room's `lap` is laps completed, so a car that has finished two is on its
 * third; the count is capped at the race's length so a finished driver reads
 * "Lap 3 of 3" rather than "Lap 4 of 3".
 */
export function raceLapText(lap: number, laps: number = RACE_LAPS): string {
  const total = Number.isFinite(laps) && laps > 0 ? Math.round(laps) : RACE_LAPS;
  const done = Number.isFinite(lap) ? Math.max(0, Math.round(lap)) : 0;
  return `Lap ${Math.min(total, done + 1)} of ${total}`;
}

/** `P3 of 5`, or an empty string when there is no field to stand in. */
export function racePositionText(place: RacePlace | null): string {
  return place ? `P${place.position} of ${place.field}` : '';
}

/** One gate marker, as the map draws it. */
export interface RaceGateFeature {
  type: 'Feature';
  properties: { gate: number; gates: number; label: string; start: boolean };
  geometry: { type: 'Point'; coordinates: [number, number] };
}

/**
 * The gates of one lap, as points on the map.
 *
 * The indices are `checkpointIndices` — the room's own five — so a marker sits
 * where the room credits a gate. The last gate is the finish line and is
 * labelled as one: a driver aiming at "5" needs to know that is the lap.
 */
export function raceGateFeatures(route: readonly RoutePoint[]): RaceGateFeature[] {
  if (route.length < 3) {
    return [];
  }
  const gates = checkpointIndices(route);
  const out: RaceGateFeature[] = [];
  gates.forEach((index, at) => {
    const point = route[index];
    if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
      return;
    }
    const last = at === gates.length - 1;
    out.push({
      type: 'Feature',
      properties: {
        gate: at + 1,
        gates: gates.length,
        label: last ? 'FINISH' : String(at + 1),
        start: last,
      },
      geometry: { type: 'Point', coordinates: [point.lon, point.lat] },
    });
  });
  return out;
}
