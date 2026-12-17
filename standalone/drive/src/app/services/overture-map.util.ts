/**
 * Which Overture extract each street was last drawn from.
 *
 * The PMTiles address is a fact about a STREET, not about a browser: a Phoenix
 * extract says nothing about a drive in Zürich, and a person who turned Overture
 * on for one street must not find it drawing another street's buildings — or
 * have to retype the address every time they come back to it. So the browser
 * keeps a small map from street identity to address, and a street with no entry
 * keeps the basemap's own OpenStreetMap footprints.
 *
 * This is the pure half: what a street's identity IS, and how the map is read,
 * written and capped. The component wires it to `localStorage`.
 */

/** The per-street map, as the browser stores it. */
export const OVERTURE_STREETS_KEY = 'thedorey.drive.overture.streets';
/**
 * The single address an older build remembered for the whole browser.
 *
 * Kept only so the upgrade loses nothing: it is handed to the FIRST street
 * loaded afterwards and then removed (see `legacyOvertureUrl`).
 */
export const OVERTURE_LEGACY_KEY = 'thedorey.drive.overture';
/** Enough for a long tour and small enough to stay a browser preference. */
export const OVERTURE_STREETS_MAX = 40;

export interface OvertureStreet {
  /** `streetKey` of the drive this address was drawn for. */
  key: string;
  /** The PMTiles address, exactly as it was applied. */
  url: string;
  /** When it was last drawn, so the newest entries are the ones kept. */
  atMs: number;
}

/**
 * Four decimals is about eleven metres — finer than the difference between one
 * street and the next, and coarse enough that a roam re-read on another day (a
 * road stitched from slightly different nodes) is still the same street.
 */
const KEY_DECIMALS = 4;

function round(value: number): string {
  return value.toFixed(KEY_DECIMALS);
}

/**
 * A street's identity: where its drive starts and where it ends.
 *
 * A roam is re-read from OpenStreetMap, so its rows are not stable — the
 * geometry is. Both ends together are what separates one street from the next:
 * a corner shared by two streets is only half a key, and a straight-line
 * stand-in at the same start ends somewhere else. One point, every picture on
 * one spot (a panorama), or anything unplaceable names no street at all, and a
 * drive with no key simply keeps the address for the session.
 */
export function streetKey(rows: Array<{ lat: number; lon: number }>): string | null {
  const usable = (rows ?? []).filter(
    (row) => row && Number.isFinite(row.lat) && Number.isFinite(row.lon),
  );
  const first = usable[0];
  const last = usable[usable.length - 1];
  if (!first || !last) {
    return null;
  }
  const from = `${round(first.lat)},${round(first.lon)}`;
  const to = `${round(last.lat)},${round(last.lon)}`;
  return from === to ? null : `${from}>${to}`;
}

/**
 * The stored map, read the way a page must read its own storage.
 *
 * A missing, truncated or older value reads as an EMPTY map: this is a
 * convenience, and a page that will not open its drive over one is worse than a
 * page that forgets an address. A row missing its key or its address is not an
 * entry, and one street listed twice keeps the first (the list is newest
 * first, so that is the one that was drawn last).
 */
export function parseOvertureStreets(raw: string | null | undefined): OvertureStreet[] {
  if (!raw) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const out: OvertureStreet[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const row = entry as Partial<OvertureStreet>;
    const key = typeof row.key === 'string' ? row.key.trim() : '';
    const url = typeof row.url === 'string' ? row.url.trim() : '';
    if (!key || !url || out.some((seen) => seen.key === key)) {
      continue;
    }
    const atMs =
      typeof row.atMs === 'number' && Number.isFinite(row.atMs) ? row.atMs : 0;
    out.push({ key, url, atMs });
    if (out.length >= OVERTURE_STREETS_MAX) {
      break;
    }
  }
  return out;
}

export function serializeOvertureStreets(list: OvertureStreet[]): string {
  return JSON.stringify((list ?? []).slice(0, OVERTURE_STREETS_MAX));
}

/** The address this street was drawn from, or nothing. */
export function overtureUrlFor(
  list: OvertureStreet[],
  key: string | null | undefined,
): string {
  const wanted = (key ?? '').trim();
  if (!wanted) {
    return '';
  }
  return (list ?? []).find((row) => row.key === wanted)?.url ?? '';
}

/**
 * Remember one street's address, newest first.
 *
 * An EMPTY address is the same press as "turn Overture off for this street", so
 * it forgets the entry rather than storing a blank one — the map is a list of
 * extracts to draw, and a blank row would shadow the basemap for ever. A street
 * with no key cannot be remembered (there is nothing to look it up by), and the
 * caller keeps its address for the session instead.
 */
export function rememberOvertureStreet(
  list: OvertureStreet[],
  key: string | null | undefined,
  url: string,
  atMs: number,
): OvertureStreet[] {
  const wanted = (key ?? '').trim();
  const address = (url ?? '').trim();
  const kept = (list ?? []).filter((row) => row.key !== wanted);
  if (!wanted || !address) {
    return kept.slice(0, OVERTURE_STREETS_MAX);
  }
  const stamp =
    typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
  return [{ key: wanted, url: address, atMs: stamp }, ...kept].slice(
    0,
    OVERTURE_STREETS_MAX,
  );
}

export function forgetOvertureStreet(
  list: OvertureStreet[],
  key: string | null | undefined,
): OvertureStreet[] {
  const wanted = (key ?? '').trim();
  if (!wanted) {
    return list ?? [];
  }
  return (list ?? []).filter((row) => row.key !== wanted);
}

/**
 * The address an older build remembered for the whole browser.
 *
 * Only an http(s) address is adopted: the field takes a PMTiles URL, and
 * handing a street a value that cannot be drawn would replace the basemap with
 * a sentence. The caller clears the old key once it has handed this on.
 */
export function legacyOvertureUrl(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return /^https?:\/\/\S+$/i.test(text) ? text : '';
}
