import { haversineMetres } from './drive.util';

// ---------------------------------------------------------------------------
// Message signs: the roadside boards, and the one nearest the car
// ---------------------------------------------------------------------------

/**
 * How near a sign has to be for the drive to show its board.
 *
 * 1.2 km is about a minute at street speed and the distance at which a board
 * beside THIS street is the one a driver is about to pass; a sign on the next
 * freeway is somebody else's message.
 */
export const SIGN_RADIUS_M = 1200;

/** The least a sign needs to be readable as a board. */
export interface SignBoard {
  lat: number;
  lon: number;
  name: string;
  roadway: string;
  /** One entry per board PAGE; each can hold several lines. */
  messages: readonly string[];
}

/**
 * A sign's displayable lines.
 *
 * The API sends one string per rotating PAGE with `\r\n` between lines and runs
 * of spaces between columns, so a raw value would draw as one padded row. Each
 * page is split on its line breaks, the columns are collapsed to single spaces
 * and blank lines are dropped — spacing on a real board is not content — while
 * every page's lines keep the order the sign shows them in.
 */
export function signLines(sign: { messages: readonly string[] }): string[] {
  const lines: string[] = [];
  for (const page of sign.messages ?? []) {
    for (const line of String(page).split(/\r\n|\r|\n/)) {
      const clean = line.replace(/\s+/g, ' ').trim();
      if (clean) {
        lines.push(clean);
      }
    }
  }
  return lines;
}

/**
 * How many boards the drive stands beside the road at once.
 *
 * A street passes two or three within a kilometre — an on-ramp board, a
 * regulation board, the next one along — and every board is a DOM node painted
 * over a moving map. The whole state's signs are still read; only what is near
 * the car is drawn, nearest first.
 */
export const SIGN_BOARDS_MAX = 3;

/** The signs inside `radiusM`, nearest first, at most `limit` of them. */
export function nearestSigns<T extends SignBoard>(
  signs: readonly T[],
  lat: number,
  lon: number,
  radiusM: number,
  limit: number,
): { sign: T; distanceM: number }[] {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(limit > 0)) {
    return [];
  }
  const found: { sign: T; distanceM: number }[] = [];
  for (const sign of signs ?? []) {
    if (!Number.isFinite(sign.lat) || !Number.isFinite(sign.lon)) {
      continue;
    }
    const distanceM = haversineMetres(lat, lon, sign.lat, sign.lon);
    if (!(distanceM <= radiusM)) {
      continue;
    }
    found.push({ sign, distanceM });
  }
  // Ties keep the order the shell sent, so a board cannot swap places between
  // two ticks and be rebuilt for nothing.
  found.sort((left, right) => left.distanceM - right.distanceM);
  return found.slice(0, Math.floor(limit));
}

/** The nearest sign inside `radiusM`, and how far away it is. */
export function nearestSign<T extends SignBoard>(
  signs: readonly T[],
  lat: number,
  lon: number,
  radiusM: number,
): { sign: T; distanceM: number } | null {
  return nearestSigns(signs, lat, lon, radiusM, 1)[0] ?? null;
}

/** `140 m away` under a kilometre, then `1.4 mi away`. */
export function signDistanceText(metres: number): string {
  const away = Number.isFinite(metres) ? Math.max(0, metres) : 0;
  if (away < 1000) {
    return `${Math.round(away)} m away`;
  }
  return `${(away / 1609.344).toFixed(1)} mi away`;
}
