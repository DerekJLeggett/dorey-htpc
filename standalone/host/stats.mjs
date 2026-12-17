/**
 * Who played, for how long, and how it went — kept across restarts.
 *
 * The room is authoritative (see `room.mjs`): a page sends buttons, never a
 * position or a score, so what is recorded here is what the room itself decided.
 * This file is the bookkeeping half of that — it never sees a connection, only a
 * session report that `room.mjs` writes when a car leaves or is evicted, and it
 * merges those reports into one row per player.
 *
 * Three rules it exists to enforce:
 *
 * - A player is identified by a key the HOST issues (an unguessable 128-bit
 *   string in a cookie, `identity.mjs`). The bearer key is never stored: the row
 *   is keyed by its SHA-256 prefix, so reading the file does not hand anyone a
 *   working identity.
 * - Reports are DELTAS. A client can leave twice (a `leave` message, then the
 *   socket closing), a resumed reload is the same session, and an eviction can
 *   happen long after a disconnect; adding deltas makes every one of those
 *   idempotent instead of double-counting a person's evening.
 * - Writing is debounced and atomic (a temp file and a rename). A killed process
 *   loses at most one flush window, and a reader never sees half a document.
 *
 * What is NOT here: authentication. A cookie is client-controlled, so a
 * determined visitor can invent keys and write rows under names nobody vouched
 * for. That is sybil resistance, and it needs accounts or an invite, which is a
 * different program. What this does guarantee is that a row can only be moved by
 * someone who already knows its key, and that the numbers in it came from the
 * room's own physics.
 */
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const STATS_VERSION = 1;
/** Most rows kept on disk; the least recently seen player is dropped first. */
export const DEFAULT_CAP = 2_000;
/** How long a report may sit in memory before it is written. */
export const FLUSH_MS = 5_000;
export const MAX_NAME = 18;

/** Makes two sidecars from the same millisecond distinct. */
let corruptSerial = 0;

/**
 * The orderings a leaderboard may ask for, and what breaks each tie.
 *
 * `time` is the one that answers "who played, and for how long"; `points` and
 * `best` are the game's own; `laps` is a racer's. Total points break a time tie
 * because a long patient evening and a long loud one are not the same evening.
 */
/**
 * @type {Map<string, (left: any, right: any) => number>}
 */
export const SORTS = new Map([
  ['time', (left, right) => right.playedMs - left.playedMs || right.points - left.points],
  ['points', (left, right) => right.points - left.points || right.playedMs - left.playedMs],
  ['best', (left, right) => right.bestScore - left.bestScore || right.points - left.points],
  ['laps', (left, right) => right.laps - left.laps || right.points - left.points],
  ['map', (left, right) => right.bestMapRadiusM - left.bestMapRadiusM || right.playedMs - left.playedMs],
]);

/** What a row is keyed by: a hash, never the bearer key itself. */
/** @param {unknown} key */
export function identityId(key) {
  return createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
}

/** A non-negative finite number, or the fallback: a hand-edited file is not trusted. */
/**
 * @param {unknown} value
 * @param {number} [fallback]
 */
function count(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

/** The last round's map correction, kept only if it names a person and size. */
/** @param {any} raw */
function mapFixFrom(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const id = typeof raw.id === 'string' ? raw.id.slice(0, 40) : '';
  const name =
    typeof raw.name === 'string'
      ? raw.name.trim().replace(/\s+/g, ' ').slice(0, MAX_NAME)
      : '';
  const radiusM = count(raw.radiusM);
  return id && name ? { id, name, radiusM } : null;
}

/** Keep the newest few set-aside records; a host that keeps crashing stays tidy. */
/**
 * @param {string} file
 * @param {number} [keep]
 */
function pruneCorruptSides(file, keep = 3) {
  try {
    const dir = dirname(file);
    const prefix = `${basename(file)}.corrupt-`;
    /** @param {string} name */
    const stampOf = (name) => {
      const stamp = Number(name.slice(prefix.length).split('-')[0]);
      return Number.isFinite(stamp) ? stamp : 0;
    };
    const old = readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort((left, right) => stampOf(right) - stampOf(left) || right.localeCompare(left))
      .slice(keep);
    for (const name of old) {
      try {
        unlinkSync(join(dir, name));
      } catch {
        // A file another process is holding is not this load's problem.
      }
    }
  } catch {
    // Housekeeping must never turn a recoverable record into a failed start.
  }
}

/** A stored row, read defensively — a corrupt field is zero, not a crash. */
/**
 * @param {any} raw
 * @param {string} id
 * @param {number} [nowMs]
 */
export function rowFrom(raw, id, nowMs = 0) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ').slice(0, MAX_NAME) : '';
  return {
    id,
    name: name || 'Driver',
    firstSeenMs: count(raw.firstSeenMs, nowMs),
    lastSeenMs: count(raw.lastSeenMs, nowMs),
    playedMs: count(raw.playedMs),
    sessions: count(raw.sessions),
    points: count(raw.points),
    bestScore: count(raw.bestScore),
    laps: count(raw.laps),
    hits: count(raw.hits),
    wrecks: count(raw.wrecks),
    // Kills on the room's foe, kept apart from car wrecks (a co-op score).
    foeWrecks: count(raw.foeWrecks),
    shots: count(raw.shots),
    // The room context, last write wins: the size of the latest round and the
    // host who took its resize back, if anyone did.
    lastMapRadiusM: count(raw.lastMapRadiusM),
    bestMapRadiusM: count(raw.bestMapRadiusM),
    lastMapFix: mapFixFrom(raw.lastMapFix),
  };
}

export class StatsStore {
  /**
   * `file` null keeps everything in memory (a host that was told not to write,
   * and every test). `now` is injectable so a test can spend an hour in a
   * millisecond.
   */
  /**
   * @param {{ file?: string | null, now?: () => number, cap?: number, flushMs?: number }} [options]
   */
  constructor({ file = null, now = Date.now, cap = DEFAULT_CAP, flushMs = FLUSH_MS } = {}) {
    this.file = file;
    this.now = now;
    this.cap = Math.max(1, Number(cap) || DEFAULT_CAP);
    this.flushMs = Math.max(0, Number(flushMs) || 0);
    this.players = new Map();
    this.timer = null;
    this.dirty = false;
    this.lastError = null;
    this.load();
  }

  /** Rows on disk, oldest format first: anything unreadable is skipped. */
  load() {
    if (!this.file) {
      return this;
    }
    let text;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.lastError = String(error?.message ?? error);
      }
      return this;
    }
    try {
      const parsed = JSON.parse(text);
      const rows = Array.isArray(parsed?.players) ? parsed.players : [];
      for (const raw of rows) {
        if (!raw || typeof raw.id !== 'string' || !raw.id) {
          continue;
        }
        const row = rowFrom(raw, raw.id, this.now());
        if (row) {
          this.players.set(row.id, row);
        }
      }
      this.evict();
    } catch (error) {
      // Keep the evidence instead of overwriting it: the next flush would
      // otherwise erase a file somebody might want to look at.
      this.lastError = String(error?.message ?? error);
      try {
        corruptSerial += 1;
        renameSync(
          this.file,
          `${this.file}.corrupt-${this.now()}-${process.pid}-${corruptSerial}`,
        );
        pruneCorruptSides(this.file);
      } catch {
        /* nothing better to do than start empty */
      }
    }
    return this;
  }

  /** Keeps the file bounded without ever dropping the person who just played. */
  evict() {
    while (this.players.size > this.cap) {
      let oldest = null;
      for (const row of this.players.values()) {
        if (!oldest || row.lastSeenMs < oldest.lastSeenMs) {
          oldest = row;
        }
      }
      if (!oldest) {
        return;
      }
      this.players.delete(oldest.id);
      this.dirty = true;
    }
  }

  /**
   * Merge one session report.
   *
   * Every field is a delta except `score`, which is the room's cumulative score
   * at the moment of the report and only ever raises the row's best. A report
   * with no key is dropped: a player the host could not identify has no row,
   * and inventing one would be a leaderboard of nobody.
   */
  /** @param {any} session */
  record(session) {
    if (!session || typeof session.key !== 'string' || !session.key) {
      return null;
    }
    const nowMs = this.now();
    const id = identityId(session.key);
    let row = this.players.get(id);
    if (!row) {
      row = rowFrom({ name: session.name }, id, nowMs);
      this.players.set(id, row);
      this.evict();
    }
    if (typeof session.name === 'string' && session.name.trim()) {
      row.name = session.name.trim().replace(/\s+/g, ' ').slice(0, MAX_NAME);
    }
    row.lastSeenMs = nowMs;
    row.playedMs += count(session.playedMs);
    row.sessions += count(session.sessions);
    row.points += count(session.points);
    row.laps += count(session.laps);
    row.hits += count(session.hits);
    row.wrecks += count(session.wrecks);
    row.foeWrecks += count(session.foeWrecks);
    row.shots += count(session.shots);
    row.bestScore = Math.max(row.bestScore, count(session.score));
    if (count(session.mapRadiusM) > 0) {
      row.lastMapRadiusM = count(session.mapRadiusM);
      row.bestMapRadiusM = Math.max(row.bestMapRadiusM, row.lastMapRadiusM);
    }
    const fix = mapFixFrom(session.mapFix);
    if (fix) {
      row.lastMapFix = fix;
    }
    this.dirty = true;
    this.schedule();
    return row;
  }

  get size() {
    return this.players.size;
  }

  /** One player's own row, by bearer key, or null. */
  /** @param {string | null} key */
  rowOf(key) {
    if (typeof key !== 'string' || !key) {
      return null;
    }
    return this.players.get(identityId(key)) ?? null;
  }

  /**
   * The top rows for one ordering, biggest first.
   *
   * A public read: it carries the hashed id (so a client can tell two people
   * with one name apart) and never the key.
   */
  /**
   * @param {{ by?: string, limit?: number }} [options]
   */
  leaderboard({ by = 'time', limit = 25 } = {}) {
    const compare = SORTS.get(by) ?? SORTS.get('time');
    const rows = [...this.players.values()].sort(compare).slice(0, Math.max(0, Math.min(100, Number(limit) || 25)));
    return rows.map((row, index) => ({
      rank: index + 1,
      id: row.id,
      name: row.name,
      playedMs: row.playedMs,
      sessions: row.sessions,
      points: row.points,
      bestScore: row.bestScore,
      laps: row.laps,
      hits: row.hits,
      wrecks: row.wrecks,
      foeWrecks: row.foeWrecks,
      shots: row.shots,
      lastSeenMs: row.lastSeenMs,
      mapRadiusM: row.lastMapRadiusM,
      bestMapRadiusM: row.bestMapRadiusM,
      mapFix: row.lastMapFix,
    }));
  }

  schedule() {
    if (!this.file || this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.flushMs);
    this.timer.unref?.();
  }

  /** Write now if anything changed. A failed write is reported, never thrown. */
  flush() {
    if (!this.file || !this.dirty) {
      return false;
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const body = JSON.stringify({
        version: STATS_VERSION,
        updatedMs: this.now(),
        players: [...this.players.values()],
      });
      const temp = `${this.file}.tmp`;
      writeFileSync(temp, body);
      // A rename is atomic on every platform this host runs on, so a reader
      // sees the old document or the new one — never a truncated JSON.
      renameSync(temp, this.file);
      this.dirty = false;
      this.lastError = null;
      return true;
    } catch (error) {
      this.lastError = String(error?.message ?? error);
      return false;
    }
  }

  /** Stop the timer and write out whatever is pending. */
  close() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.flush();
  }
}
