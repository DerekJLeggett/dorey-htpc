import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  leaderboardBody,
  leaderboardHtml,
  ownRowBody,
  formatDuration,
  escapeHtml,
  sortOf,
} from '../leaderboard.mjs';
import { COOKIE_NAME, readCookie } from '../identity.mjs';
import { RoomHub, offset } from '../room.mjs';
import { StatsStore } from '../stats.mjs';

const KEY = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/**
 * A hub on a clock a test moves by hand, with an in-memory store.
 *
 * The tick is what accrues time, so these tests step the room rather than sleep:
 * a session that took an hour in the room takes a millisecond here, and the
 * clock is the same one the room uses for its grace window.
 */
function rig() {
  let clock = 1_000;
  const stats = new StatsStore({ now: () => clock });
  const hub = new RoomHub({ now: () => clock, stats });
  return {
    hub,
    stats,
    get clock() {
      return clock;
    },
    advance(ms) {
      clock += ms;
    },
    rowOf(key = KEY) {
      return stats.rowOf(key);
    },
  };
}

test('a session is credited from the room’s clock, not from a message', () => {
  const { hub, advance, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ada', route: routeOf(3) }, KEY);
  assert.ok(entered);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);

  advance(1_000);
  hub.input(entered.id, { kind: 'input', seq: 2 }, clock);
  hub.tick();
  hub.leave(entered.id);

  const row = rowOf();
  assert.ok(row, 'a key with a session gets a row');
  assert.equal(row.name, 'Ada');
  assert.equal(row.playedMs, 1_000);
  assert.equal(row.sessions, 1);
});

test('a leave that arrives twice, or after a resume, adds up once', () => {
  const { hub, advance, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ada' }, KEY);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);
  advance(1_000);
  hub.input(entered.id, { kind: 'input', seq: 2 }, clock);
  hub.tick();

  hub.leave(entered.id);
  hub.leave(entered.id); // the socket closing after a `leave` message
  assert.equal(rowOf().playedMs, 1_000);

  // A reload inside the grace window is the same session, and the time it was
  // gone is not time it was playing.
  advance(5_000);
  const again = hub.enter({ name: 'Ada', resumeToken: entered.resumeToken }, KEY);
  assert.equal(again.id, entered.id);
  advance(2_000);
  // The page resumes its input loop on open, which is what puts the car back on
  // the clock (time is credited to contact, not to a socket that says nothing).
  hub.input(again.id, { kind: 'input', seq: 3 }, clock);
  hub.tick();
  hub.leave(entered.id);

  const row = rowOf();
  assert.equal(row.playedMs, 3_000, 'the gap between the two segments is not play');
  assert.equal(row.sessions, 1, 'a resume is not a second session');
});

test('a player who vanishes is credited only to their last contact', () => {
  const { hub, advance, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ghost' }, KEY);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);
  advance(1_000);
  hub.input(entered.id, { kind: 'input', seq: 2 }, clock);

  // The socket dies. Nothing is heard again, and the grace window runs out.
  advance(20_000);
  hub.tick();
  assert.equal(hub.room.players.size, 0, 'the room evicted the player');

  const row = rowOf();
  assert.ok(row, 'an eviction still writes the session down');
  assert.equal(row.playedMs, 1_000, 'the 15 s of silence is not play time');
  assert.equal(row.sessions, 1);
});

test('hits, wrecks, laps and the best room are the room’s own numbers', () => {
  const { hub, advance, rowOf, clock } = rig();
  const shooter = hub.enter({ name: 'Shooter', route: routeOf(3) }, KEY);
  const [lat, lon] = offset(33.45, -112.07, 15, 90);
  const target = hub.enter({ name: 'Target', route: routeOf(3) }, OTHER);
  assert.ok(shooter && target);
  const targetLive = hub.room.players.get(target.id);
  targetLive.player.lat = lat;
  targetLive.player.lon = lon;

  const shooterLive = hub.room.players.get(shooter.id);
  shooterLive.player.bearing = 90;
  hub.input(shooter.id, { kind: 'input', fire: true, seq: 1 }, clock);
  hub.tick();
  hub.input(shooter.id, { kind: 'input', fire: false, seq: 2 }, clock);
  for (let step = 1; step < 12; step += 1) {
    advance(50);
    hub.tick();
  }
  hub.leave(shooter.id);

  const row = rowOf();
  assert.equal(row.hits, 1);
  assert.equal(row.wrecks, 0);
  assert.equal(row.shots, 1, 'one trigger pull is one ball');
  assert.equal(row.points, 1);
  assert.equal(row.bestScore, 1);
  // The other player was hit, not the shooter: a victim's row records nothing.
  assert.equal(rowOf(OTHER), null, 'a row exists when the session is reported');
});

test('the leaderboard orders by time by default, and limits what it answers', () => {
  const stats = new StatsStore({ now: () => 5_000 });
  stats.record({
    key: KEY,
    name: 'Ada',
    playedMs: 60_000,
    sessions: 1,
    points: 3,
    score: 3,
    foeWrecks: 2,
  });
  stats.record({ key: OTHER, name: 'Bob', playedMs: 10_000, sessions: 1, points: 40, score: 40 });
  stats.record({ key: KEY, name: 'Ada', playedMs: 30_000, sessions: 0, points: 2, score: 5 });

  const byTime = stats.leaderboard({ by: 'time' });
  assert.deepEqual(byTime.map((row) => row.name), ['Ada', 'Bob']);
  assert.equal(byTime[0].playedMs, 90_000, 'two reports of one player are one row');
  assert.equal(byTime[0].sessions, 1);
  assert.equal(byTime[0].points, 5);
  assert.equal(byTime[0].bestScore, 5);
  assert.equal(byTime[0].foeWrecks, 2, 'phoenix kills live on the row');

  assert.deepEqual(
    stats.leaderboard({ by: 'points' }).map((row) => row.name),
    ['Bob', 'Ada'],
  );
  assert.equal(stats.leaderboard({ limit: 1 }).length, 1);
  assert.ok(sortOf('nonsense') === 'time');

  const body = leaderboardBody(stats, { by: 'time', limit: '1', key: OTHER });
  assert.equal(body.by, 'time');
  assert.equal(body.players.length, 1);
  assert.equal(body.you.name, 'Bob');
  assert.equal(body.you.rank, 2);
  assert.equal(JSON.stringify(body).includes(KEY), false, 'a leaderboard never carries a key');
});

test('the record survives a restart, and a broken file is set aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-stats-'));
  try {
    const file = join(dir, 'nested', 'stats.json');
    const first = new StatsStore({ file, now: () => 10_000 });
    first.record({ key: KEY, name: 'Ada', playedMs: 500, sessions: 1, points: 4, score: 4 });
    assert.equal(first.close(), true, 'closing writes the record out');

    const second = new StatsStore({ file, now: () => 20_000 });
    assert.equal(second.size, 1);
    const row = second.rowOf(KEY);
    assert.equal(row.name, 'Ada');
    assert.equal(row.playedMs, 500);
    assert.equal(row.id.length, 16, 'a row is keyed by a hash of the key');

    writeFileSync(file, 'this is not json');
    const third = new StatsStore({ file, now: () => 30_000 });
    assert.equal(third.size, 0);
    assert.ok(third.lastError, 'the failure is reported, not swallowed');
    const kept = readdirSync(join(dir, 'nested')).find((name) => name.includes('.corrupt-'));
    assert.ok(kept, 'the unreadable file is kept as evidence');
    assert.equal(readFileSync(join(dir, 'nested', kept), 'utf8'), 'this is not json');
    assert.equal(existsSync(file), false, 'the bad document is moved aside, never overwritten in place');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a row needs a key, and an unnamed player is still a driver', () => {
  const stats = new StatsStore({ now: () => 1_000 });
  assert.equal(stats.record({ name: 'no key', playedMs: 10 }), null);
  assert.equal(stats.size, 0);
  stats.record({ key: KEY, name: '   ', playedMs: 10 });
  assert.equal(stats.rowOf(KEY).name, 'Driver');
  assert.equal(stats.rowOf('nonsense'), null);
});

test('durations and names are rendered for a person, not as markup', () => {
  assert.equal(formatDuration(0), '0 s');
  assert.equal(formatDuration(12_400), '12 s');
  assert.equal(formatDuration(90_000), '1 m 30 s');
  assert.equal(formatDuration(3_600_000), '1 h');
  assert.equal(formatDuration(5_400_000), '1 h 30 m');
  assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
});

test('a session report carries the round’s map size and fixer', () => {
  const { hub, advance, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ada', route: routeOf(3) }, KEY);
  assert.ok(entered);
  hub.setMapRadius(entered.id, 2);
  hub.undoMapRadius(entered.id);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);
  advance(500);
  hub.tick();
  hub.leave(entered.id);

  const row = rowOf();
  assert.ok(row);
  assert.ok(Math.abs(row.lastMapRadiusM - 5 * 1609.344) < 1e-6, 'the bell size is kept');
  assert.equal(row.lastMapFix.name, 'Ada', 'and who corrected it');
  assert.ok(Math.abs(row.lastMapFix.radiusM - 5 * 1609.344) < 1e-6);
});

test('the leaderboard row shows the last round’s map and fixer', () => {
  const { hub, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ada', route: routeOf(3) }, KEY);
  assert.ok(entered);
  hub.setMapRadius(entered.id, 2);
  hub.undoMapRadius(entered.id);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);
  hub.leave(entered.id);

  const board = hub.stats.leaderboard({});
  assert.ok(Math.abs(board[0].mapRadiusM - 5 * 1609.344) < 1e-6);
  assert.equal(board[0].mapFix.name, 'Ada');
  assert.ok(rowOf());
  const html = leaderboardHtml({ by: 'time', limit: 25, players: board, you: null });
  assert.ok(html.includes('5.0 mi · fixed by Ada'), 'the row says what the round was set to');
});

test('the map line only appears when the round was resized', () => {
  const stats = new StatsStore({ now: () => 5_000 });
  stats.record({ key: KEY, name: 'Ada', sessions: 1, mapRadiusM: 5 * 1609.344, mapFix: null });
  const plain = leaderboardHtml({ by: 'time', players: stats.leaderboard({}), you: null });
  assert.equal(plain.includes('5.0 mi'), false, 'the default map is not a story');
  stats.record({ key: OTHER, name: 'Bob', sessions: 1, mapRadiusM: 2 * 1609.344 });
  const resized = leaderboardHtml({ by: 'time', players: stats.leaderboard({}), you: null });
  assert.ok(resized.includes('2.0 mi'));
  stats.record({ key: OTHER, name: 'Bob', sessions: 0, mapRadiusM: 10 * 1609.344 });
  stats.record({ key: OTHER, name: 'Bob', sessions: 0, mapRadiusM: 2 * 1609.344 });
  const both = leaderboardHtml({ by: 'time', players: stats.leaderboard({}), you: null });
  assert.ok(both.includes('last 2.0 mi · best 10.0 mi'), 'last and best are labelled apart');
  stats.record({ key: OTHER, name: 'Bob', sessions: 0, mapRadiusM: 5 * 1609.344 });
  const bestOnly = leaderboardHtml({ by: 'time', players: stats.leaderboard({}), you: null });
  assert.ok(bestOnly.includes('10.0 mi (best)'), 'a default last round falls back to the best');
});

test('the board can order by map size', () => {
  const stats = new StatsStore({ now: () => 5_000 });
  stats.record({ key: KEY, name: 'Ada', sessions: 1, mapRadiusM: 2 * 1609.344, playedMs: 10_000 });
  stats.record({ key: OTHER, name: 'Bob', sessions: 1, mapRadiusM: 5 * 1609.344, playedMs: 1_000 });
  assert.deepEqual(
    stats.leaderboard({ by: 'map' }).map((row) => row.name),
    ['Bob', 'Ada'],
  );
  assert.equal(leaderboardBody(stats, { by: 'map' }).by, 'map');
});

test('the board body carries the host ring delay, and only a real one', () => {
  const stats = new StatsStore({ now: () => 5_000 });
  assert.equal(leaderboardBody(stats, { hoverMs: 500 }).hoverMs, 500);
  assert.equal(leaderboardBody(stats, { hoverMs: 0 }).hoverMs, 0, '0 ms is a setting, not a missing one');
  assert.equal(leaderboardBody(stats, { hoverMs: 150.7 }).hoverMs, 151, 'a fractional delay rounds');
  assert.ok(!('hoverMs' in leaderboardBody(stats)), 'no delay, no key');
  assert.ok(!('hoverMs' in leaderboardBody(stats, { hoverMs: -1 })), 'a negative delay is not a setting');
  assert.ok(!('hoverMs' in leaderboardBody(stats, { hoverMs: Number.NaN })), 'a non-number is not a setting');
});

test('the largest map a player played is kept apart from the last', () => {
  const stats = new StatsStore({ now: () => 5_000 });
  stats.record({ key: KEY, name: 'Ada', sessions: 1, mapRadiusM: 2 * 1609.344 });
  stats.record({ key: KEY, name: 'Ada', sessions: 0, mapRadiusM: 10 * 1609.344 });
  stats.record({ key: KEY, name: 'Ada', sessions: 0, mapRadiusM: 3 * 1609.344 });
  const row = stats.rowOf(KEY);
  assert.ok(Math.abs(row.lastMapRadiusM - 3 * 1609.344) < 1e-6, 'the last round is the last');
  assert.ok(Math.abs(row.bestMapRadiusM - 10 * 1609.344) < 1e-6, 'the largest is kept');
  assert.ok(Math.abs(stats.leaderboard({})[0].bestMapRadiusM - 10 * 1609.344) < 1e-6);
});

test('the map tab renders with its selected state', () => {
  const html = leaderboardHtml({ by: 'map', limit: 25, players: [], you: null });
  assert.ok(html.includes('href="/leaderboard?by=map" class="on">Map size (best)</a>'));
  assert.equal(html.includes('href="/leaderboard?by=time" class="on"'), false);
});

test('the /stats body answers by cookie and carries the map fields', () => {
  const stats = new StatsStore({ now: () => 5_000 });
  stats.record({
    key: KEY,
    name: 'Ada',
    sessions: 1,
    mapRadiusM: 2 * 1609.344,
    mapFix: { id: 'p1', name: 'Ada', radiusM: 2 * 1609.344 },
  });
  const key = readCookie(`other=1; ${COOKIE_NAME}=${KEY}`, COOKIE_NAME);
  const body = ownRowBody(stats, key);
  assert.equal(body.known, true);
  assert.equal(body.you.name, 'Ada');
  assert.ok(Math.abs(body.you.mapRadiusM - 2 * 1609.344) < 1e-6);
  assert.ok(Math.abs(body.you.bestMapRadiusM - 2 * 1609.344) < 1e-6);
  assert.equal(body.you.mapFix.name, 'Ada');
  assert.deepEqual(ownRowBody(stats, readCookie(null)), { known: false, you: null });
});

test('the board explains last versus best on the map tab', () => {
  const onMap = leaderboardHtml({ by: 'map', limit: 25, players: [], you: null });
  assert.ok(onMap.includes('is the largest you have played'));
  assert.ok(onMap.includes('the host who took a resize back'));
  const onTime = leaderboardHtml({ by: 'time', limit: 25, players: [], you: null });
  assert.equal(onTime.includes('is the largest you have played'), false, 'other tabs stay lean');
});

test('old corrupt sidecars are pruned, the newest kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-corrupt-'));
  try {
    const file = join(dir, 'stats.json');
    for (const stamp of [1, 2, 3, 4, 5]) {
      writeFileSync(`${file}.corrupt-${String(stamp).padStart(16, '0')}`, '{}');
    }
    writeFileSync(file, 'not json');
    const store = new StatsStore({ file, now: () => 6 });
    assert.equal(store.size, 0, 'a broken file is not a crash');
    const sides = readdirSync(dir).filter((name) => name.includes('.corrupt-'));
    assert.equal(sides.length, 3, 'the newest three survive');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two corrupt loads in one millisecond get different sidecars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-corrupt-serial-'));
  try {
    const file = join(dir, 'stats.json');
    writeFileSync(file, 'not json');
    const first = new StatsStore({ file, now: () => 7 });
    first.close();
    writeFileSync(file, 'still not json');
    const second = new StatsStore({ file, now: () => 7 });
    second.close();
    const sides = readdirSync(dir).filter((name) => name.includes('.corrupt-'));
    assert.equal(sides.length, 2);
    assert.notEqual(sides[0], sides[1], 'the same millisecond is not the same name');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('closing a room with a lazy store does not open it', () => {
  let opened = 0;
  const hub = new RoomHub({
    stats: () => {
      opened += 1;
      return null;
    },
  });
  hub.stop();
  assert.equal(opened, 0, 'nothing was played, so nothing was opened');
});

test('corrupt sidecars are ordered by their timestamp, not their name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-corrupt-order-'));
  try {
    const file = join(dir, 'stats.json');
    for (const stamp of [5, 40, 9, 2]) {
      writeFileSync(`${file}.corrupt-${stamp}-1-1`, '{}');
    }
    writeFileSync(file, 'not json');
    const store = new StatsStore({ file, now: () => 6 });
    assert.equal(store.size, 0);
    const sides = readdirSync(dir).filter((name) => name.includes('.corrupt-'));
    assert.equal(sides.length, 3);
    assert.ok(sides.some((name) => name.includes('.corrupt-40-')));
    assert.ok(sides.some((name) => name.includes('.corrupt-9-')));
    assert.ok(sides.some((name) => name.includes('.corrupt-6-')));
    assert.equal(sides.some((name) => name.includes('.corrupt-5-')), false);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stopping a room with a player flushes the lazy store and closes it', () => {
  let opened = 0;
  let closed = 0;
  const stats = new StatsStore({ now: () => 5_000 });
  const provider = () => {
    opened += 1;
    return stats;
  };
  provider.closeIfOpen = () => {
    closed += 1;
  };
  const hub = new RoomHub({ now: () => 5_000, stats: provider });
  const entered = hub.enter({ name: 'Ada', route: routeOf(3) }, KEY);
  assert.ok(entered);
  hub.input(entered.id, { kind: 'input', seq: 1 }, 1_000);
  hub.stop();
  assert.equal(opened, 1, 'the flush opened it once');
  assert.equal(closed, 1, 'and the owner path closed it');
  assert.equal(stats.rowOf(KEY)?.name, 'Ada', 'the session was written first');
  stats.close();
});
