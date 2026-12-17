/** DVR retention settings (localStorage) and the pure deletion-selection logic. */

export interface RetentionPolicy {
  /** Delete oldest recordings when free space drops below `minFreeGb`. */
  autoDeleteLowDisk: boolean;
  minFreeGb: number;
}

export interface RetentionCandidate {
  id: string;
  seriesKey: string | null;
  startMs: number;
  sizeBytes: number;
  watched: boolean;
  protected: boolean;
}

/**
 * Browser-mode pressure thresholds (fractions of the origin storage quota).
 * Cleanup starts above HIGH_WATER and frees down to LOW_WATER.
 */
export const BROWSER_HIGH_WATER = 0.9;
export const BROWSER_LOW_WATER = 0.75;

const POLICY_KEY = 'dvr-retention:policy';
const KEEP_PREFIX = 'dvr-retention:keep:';
const PROTECT_PREFIX = 'recording-protect:';
const WATCHED_PREFIX = 'recording-watched:';

const DEFAULT_POLICY: RetentionPolicy = { autoDeleteLowDisk: true, minFreeGb: 10 };

/**
 * Bytes browser-mode cleanup must free, or 0 when the library is comfortable.
 *
 * The browser's storage budget is a quota, not a disk: `quota - usage` can be
 * read as "free space", but a Chromium profile capped at a few GiB can never
 * satisfy `minFreeGb` (the 10 GB default a desktop disk is measured against),
 * so honouring it would delete the entire library on every sweep — e2e included
 * (bench 2026-10-16: seeded recordings vanished on page load). Clean up on
 * quota PRESSURE instead: start above BROWSER_HIGH_WATER of the quota and free
 * down to BROWSER_LOW_WATER. `minFreeGb` stays a desktop setting.
 */
export function browserSpacePressure(quota: number, usage: number): number {
  if (!Number.isFinite(quota) || quota <= 0 || !Number.isFinite(usage)) return 0;
  if (usage < quota * BROWSER_HIGH_WATER) return 0;
  return usage - quota * BROWSER_LOW_WATER;
}

export function loadPolicy(): RetentionPolicy {
  try {
    const raw = localStorage.getItem(POLICY_KEY);
    return raw ? { ...DEFAULT_POLICY, ...JSON.parse(raw) } : { ...DEFAULT_POLICY };
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

export function savePolicy(p: RetentionPolicy): void {
  try { localStorage.setItem(POLICY_KEY, JSON.stringify(p)); } catch { /* ignore */ }
}

/** Episodes to keep for a series; 0 = keep all. */
export function getKeepCount(seriesKey: string): number {
  const n = Number(localStorage.getItem(KEEP_PREFIX + seriesKey));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function setKeepCount(seriesKey: string, keep: number): void {
  try {
    if (keep > 0) localStorage.setItem(KEEP_PREFIX + seriesKey, String(Math.floor(keep)));
    else localStorage.removeItem(KEEP_PREFIX + seriesKey);
  } catch { /* ignore */ }
}

export function isProtected(id: string): boolean {
  return localStorage.getItem(PROTECT_PREFIX + id) === '1';
}

export function setProtected(id: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(PROTECT_PREFIX + id, '1');
    else localStorage.removeItem(PROTECT_PREFIX + id);
  } catch { /* ignore */ }
}

export function isWatched(id: string): boolean {
  return localStorage.getItem(WATCHED_PREFIX + id) === '1';
}

export function markWatched(id: string): void {
  try { localStorage.setItem(WATCHED_PREFIX + id, '1'); } catch { /* ignore */ }
}

/** Series rule episode-limit: oldest unprotected episodes beyond `keep` (protected ones don't count). */
export function excessForSeries(cands: RetentionCandidate[], keep: number): RetentionCandidate[] {
  if (keep <= 0) return [];
  const sorted = cands.filter((c) => !c.protected).sort((a, b) => b.startMs - a.startMs);
  return sorted.slice(keep);
}

/**
 * Low-disk order: watched before unwatched, then oldest first; protected are
 * never chosen. Stops once `bytesNeeded` is covered.
 */
export function pickForSpace(
  cands: RetentionCandidate[],
  bytesNeeded: number,
): RetentionCandidate[] {
  const order = cands
    .filter((c) => !c.protected)
    .sort((a, b) => Number(b.watched) - Number(a.watched) || a.startMs - b.startMs);
  const picked: RetentionCandidate[] = [];
  let freed = 0;
  for (const c of order) {
    if (freed >= bytesNeeded) break;
    picked.push(c);
    freed += c.sizeBytes;
  }
  return picked;
}
