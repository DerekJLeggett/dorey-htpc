/**
 * The map's size, as a person picks it.
 *
 * The boundary is a corridor around the street: everything within this many
 * miles of the road is in the map. The default is five, and the same setting is
 * what a page hands a room when it brings a street (`radiusMiles`), so a page's
 * settings sheet and the room's boundary agree without a second number.
 *
 * Kept apart from the geometry (`map-boundary.ts`) because this is a cookie-jar
 * fact, not a maths one: the multiplayer service reads it before the drive
 * component exists.
 */
export const MAP_RADIUS_KEY = 'thedorey.drive.mapRadiusMiles';
/** One mile is a tight street; twenty is a county. */
export const MAP_MIN_RADIUS_MI = 1;
export const MAP_MAX_RADIUS_MI = 20;
export const DEFAULT_MAP_RADIUS_MI = 5;
/** The rows the settings sheet offers, in miles. */
export const MAP_RADIUS_CHOICES = [1, 2, 3, 5, 10, 20] as const;

/** A radius in miles, clamped to a map that exists. Junk reads as the default. */
export function clampMapRadiusMiles(value: unknown): number {
  const miles = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof miles !== 'number' || !Number.isFinite(miles) || miles <= 0) {
    return DEFAULT_MAP_RADIUS_MI;
  }
  return Math.min(MAP_MAX_RADIUS_MI, Math.max(MAP_MIN_RADIUS_MI, miles));
}

/** This browser's map size, in miles. */
export function readMapRadiusMiles(): number {
  try {
    const stored = localStorage.getItem(MAP_RADIUS_KEY);
    return stored === null ? DEFAULT_MAP_RADIUS_MI : clampMapRadiusMiles(stored);
  } catch {
    return DEFAULT_MAP_RADIUS_MI;
  }
}

/** Remember the chosen size, and answer with the value that was actually kept. */
export function rememberMapRadiusMiles(miles: unknown): number {
  const clean = clampMapRadiusMiles(miles);
  try {
    localStorage.setItem(MAP_RADIUS_KEY, String(clean));
  } catch {
    // The setting still applies to this visit; remembering it is the bonus.
  }
  return clean;
}
