/**
 * The streets this host already knows, so a first press is a drive.
 *
 * A roam asks Overpass for the nearest road, and a real answer costs 60-140 s
 * (bench 2026-11-24). That is a sensible price once per corner and a bad one
 * for every visitor, so the named corners are prebuilt into
 * `prebuilt-roads.json` — the page's own shape, built by the page itself (see
 * `scripts/prebuild-roads.mjs`) — and served here.
 *
 * The file is READ-ONLY to this process: it is deployed with the host, and an
 * anonymous write would let one visitor hand every other visitor a street.
 * Regenerating it is an operator's script, not a request.
 *
 * A served row is stamped NOW, so a press drives it instead of re-reading the
 * map behind it: the whole point of a prebuilt street is that the public
 * service is not asked. Keeping the store current is the operator's script
 * (`scripts/prebuild-roads.mjs`), and the page's “Read this street again” is
 * still the press that asks the map anyway.
 */
import { existsSync, readFileSync } from 'node:fs';

/** One row per corner, newest first; the page's own cap is six. */
export const ROAD_MAX = 64;

/** The page's key: three decimals, the width of a city block. */
/**
 * @param {number} lat
 * @param {number} lon
 */
export function cornerKey(lat, lon) {
  return `${lat.toFixed(3)},${lon.toFixed(3)}`;
}

/** @param {any} row */
function isRoadRow(row) {
  if (!row || typeof row !== 'object') {
    return false;
  }
  if (typeof row.key !== 'string' || !row.key.trim()) {
    return false;
  }
  const parts = /** @type {string[]} */ (row.key.split(','));
  if (parts.length !== 2 || !parts.every((part) => Number.isFinite(Number(part)))) {
    return false;
  }
  if (typeof row.atMs !== 'number' || !Number.isFinite(row.atMs)) {
    return false;
  }
  const points = row.road?.points;
  return Array.isArray(points) && points.length >= 2;
}

/**
 * The rows in a stored document, junk dropped.
 *
 * A file written by hand, a merge gone wrong or an empty deploy all read as
 * "no prebuilt streets" rather than a host that will not start.
 */
/** @param {unknown} text */
export function parseRoadStore(text) {
  if (typeof text !== 'string' || !text) {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.roads) ? parsed.roads : [];
  return rows.filter(isRoadRow).slice(0, ROAD_MAX);
}

/** Read the store once, at startup: a redeploy is how it changes. */
/** @param {string | null} file */
export function loadRoadStore(file) {
  if (!file || !existsSync(file)) {
    return [];
  }
  try {
    return parseRoadStore(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * A newer store from the published copy, or the one this host already has.
 *
 * The store is a snapshot of the map, so it ages; `DRIVE_ROADS_URL` is the
 * branch a scheduled job refreshes, and this host picks it up without a
 * redeploy. A timeout, a 404 or a junk body keeps the working store: a network
 * that is down is not a reason to start asking Overpass again.
 *
 * @param {{ url?: string, base?: readonly object[], fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function refreshRoadStore({ url, base = [], fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  if (!url) {
    return base;
  }
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return base;
    }
    const rows = parseRoadStore(await response.text());
    // An empty answer is not a newer store; it is a branch with nothing in it.
    return rows.length ? rows : base;
  } catch {
    return base;
  }
}

/**
 * The prebuilt streets for one corner, ready to hand to the page.
 *
 * `nowMs` stamps the rows (see the module note), and the newest row for the
 * corner comes first so a page that already has a newer copy of its own keeps
 * it (`mergeByKey`).
 */
/**
 * @param {Array<Record<string, any>>} rows
 * @param {number} lat
 * @param {number} lon
 * @param {number} [nowMs]
 */
export function prebuiltAt(rows, lat, lon, nowMs = Date.now()) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return [];
  }
  const key = cornerKey(lat, lon);
  return rows
    .filter((row) => row.key === key)
    .sort((a, b) => b.atMs - a.atMs)
    .slice(0, 6)
    .map((row) => ({ ...row, atMs: nowMs }));
}
