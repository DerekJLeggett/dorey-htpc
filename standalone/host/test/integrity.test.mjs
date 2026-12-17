/**
 * The trust boundary: what a page may say, and what only the room may decide.
 *
 * A cheating client is not a bug in the physics — it is a client that lies. The
 * room's answer is that none of the lies are on the wire it reads: a join carries
 * a name, a mode and a street, an input carries six fields, and everything the
 * game depends on (position, speed, health, score, who hit whom) is computed
 * here. These tests exist so a future convenience — accepting a client's
 * position to "reduce jitter", say — fails loudly instead of quietly becoming the
 * way to win.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import {
  COOKIE_NAME,
  isPlayerKey,
  newPlayerKey,
  playerCookie,
  playerKeyOf,
  readCookie,
} from '../identity.mjs';
import { StatsStore } from '../stats.mjs';
import {
  INPUTS_PER_WINDOW,
  MAX_SPEED_MPH,
  RoomHub,
  applyInput,
  attachRoom,
  createRoom,
  enter,
  stepRoom,
} from '../room.mjs';

function routeOf(count) {
  return Array.from({ length: count }, (_, index) => ({
    lat: 33.45 + index * 0.0001,
    lon: -112.07,
  }));
}

test('a join cannot carry points, health, a position or a token', () => {
  const room = createRoom();
  const entered = enter(
    room,
    {
      name: 'Mallory',
      route: routeOf(3),
      // Every one of these is a claim the room must ignore.
      score: 9_999,
      points: 9_999,
      health: 1,
      lap: 99,
      lat: 51.5,
      lon: -0.12,
      bearing: 180,
      speedMph: 300,
      altitude: 290,
      resumeToken: 'not-a-token-this-room-issued',
    },
    1_000,
  );
  assert.ok(entered);
  const { player } = room.players.get(entered.id);
  assert.equal(player.score, 0);
  assert.equal(player.health, 100);
  assert.equal(player.lap, 0);
  assert.equal(player.altitude, 0);
  assert.equal(player.speedMph, 0);
  // On the grid, which is the street the room adopted — not the claimed 51.5.
  assert.equal(player.lat, 33.45);
  assert.equal(player.lon, -112.07);
  assert.notEqual(entered.resumeToken, 'not-a-token-this-room-issued');
  assert.equal(room.players.size, 1, 'an unknown token is a new car, never a takeover');
});

test('an input is six fields; speed, score and another player’s id are not read', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'Mallory', route: routeOf(3) }, 1_000);
  assert.ok(entered);
  const other = enter(room, { name: 'Victim', route: routeOf(3) }, 1_000);
  assert.ok(other);

  applyInput(
    room,
    entered.id,
    {
      kind: 'input',
      throttle: false,
      brake: false,
      steering: 0,
      fire: false,
      rise: false,
      lower: false,
      seq: 1,
      // Ignored: the room integrates from the throttle, it does not accept a speed.
      speedMph: 400,
      score: 500,
      health: 100,
      lat: 0,
      lon: 0,
      // Ignored: the sender is the connection, not a field in the message.
      id: other.id,
      playerId: other.id,
    },
    1_000,
  );
  for (let step = 0; step < 20; step += 1) {
    stepRoom(room, 1_000);
  }
  const mine = room.players.get(entered.id).player;
  assert.equal(mine.speedMph, 0, 'a claimed speed moves nothing');
  assert.equal(mine.score, 0);
  assert.equal(mine.lat, 33.45);
  assert.equal(room.players.get(other.id).player.speedMph, 0, 'an id in a message is not an identity');
  assert.ok(MAX_SPEED_MPH < 400);
});

test('a held trigger pays one ball per cooldown, however fast the messages arrive', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'Mallory', route: routeOf(3) }, 1_000);
  assert.ok(entered);
  const live = room.players.get(entered.id);
  live.player.bearing = 90;
  // Fire pressed 40 times in half a second: the room's cooldown decides, not the
  // page, so this is at most two balls (450 ms apart) and never forty.
  let sequence = 0;
  for (let step = 0; step < 10; step += 1) {
    for (let press = 0; press < 4; press += 1) {
      sequence += 1;
      applyInput(room, entered.id, { kind: 'input', fire: true, seq: sequence }, 1_000);
    }
    stepRoom(room, 1_000 + step * 50);
  }
  const fired = room.shots.filter((ball) => ball.shooter === entered.id).length;
  assert.ok(fired <= 2, `40 messages fired ${fired} balls`);
  assert.equal(room.players.get(entered.id).shots, fired, 'the counter agrees with the room');
});

test('an identity is 128 random bits, a cookie, and nothing the page sends', () => {
  const key = newPlayerKey();
  assert.equal(key.length, 32);
  assert.ok(isPlayerKey(key));
  assert.notEqual(key, newPlayerKey());

  assert.equal(readCookie(`${COOKIE_NAME}=${key}`), key);
  assert.equal(readCookie(`other=1; ${COOKIE_NAME}=${key}; third=2`), key);
  assert.equal(readCookie(`${COOKIE_NAME}=nonsense`), null, 'a junk key is no identity at all');
  assert.equal(readCookie(`${COOKIE_NAME}=${key.toUpperCase()}`), null);
  assert.equal(readCookie(undefined), null);
  assert.equal(playerKeyOf({ headers: { cookie: `${COOKIE_NAME}=${key}` } }), key);
  assert.equal(playerKeyOf({ headers: {} }), null);

  const loose = playerCookie(key);
  assert.match(loose, /HttpOnly/);
  assert.match(loose, /SameSite=Lax/);
  assert.doesNotMatch(loose, /Secure/, 'a local http page must be able to set it');
  assert.match(playerCookie(key, { secure: true }), /Secure/);
});

/** The room's own snapshot must never carry the identity it was given. */
test('a snapshot and the lobby carry no key, no token and no guesses', () => {
  const hub = new RoomHub();
  const key = newPlayerKey();
  hub.enter({ name: 'Ada', route: routeOf(3) }, key);
  const bodies = [hub.snapshotJson(), hub.statusJson(), hub.worldJson()];
  for (const body of bodies) {
    assert.equal(body.includes(key), false, 'a bearer identity is not broadcast');
    assert.equal(body.includes('resumeToken'), false);
    assert.equal(body.includes('key'), false);
  }
});

/**
 * One masked client frame, exactly as a browser sends it.
 *
 * `websocket.mjs` is the server half and refuses an unmasked client frame, so a
 * test that skips the mask is testing a socket no browser would produce.
 */
function clientFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const escaped = payload.length >= 126;
  const head = escaped
    ? Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
    : Buffer.from([0x81, 0x80 | payload.length]);
  const body = Buffer.allocUnsafe(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    body[index] = payload[index] ^ mask[index & 3];
  }
  return Buffer.concat([head, mask, body]);
}

/** The parts of a net.Socket `acceptWebSocket` touches, and nothing else. */
class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writable = true;
    this.written = [];
    this.ended = false;
    this.destroyed = false;
  }

  setNoDelay() {}

  write(chunk) {
    this.written.push(Buffer.from(chunk));
    return true;
  }

  end() {
    this.ended = true;
    this.writable = false;
  }

  destroy() {
    this.destroyed = true;
    this.writable = false;
  }

  /** The room's frames, as text (the handshake is the first write). */
  messages() {
    const out = [];
    for (const chunk of this.written) {
      if (chunk.subarray(0, 5).toString() === 'HTTP/') {
        continue;
      }
      // A server frame is never masked: one length form is enough for a test
      // whose body is a snapshot under 64 KB.
      const length = chunk[1] & 0x7f;
      const at = length === 126 ? 4 : 2;
      out.push(chunk.subarray(at).toString('utf8'));
    }
    return out;
  }
}

/** A socket, and a wait for the frame a room answers a join with. */
function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('the websocket did not open'));
    }, 5_000);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('the websocket errored before opening'));
    });
  });
}

function waitForClose(socket, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the socket was not closed')), timeoutMs);
    socket.addEventListener('close', (event) => {
      clearTimeout(timer);
      resolve(event);
    });
  });
}

function waitForHello(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no hello')), 5_000);
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.kind === 'hello') {
          clearTimeout(timer);
          resolve(message);
        }
      } catch {
        /* not a message this test is waiting for */
      }
    });
  });
}

test('the cookie, not the join message, is who a session belongs to', () => {
  const key = newPlayerKey();
  const stats = new StatsStore({ now: () => 1_000 });
  const hub = new RoomHub({ tickMs: 60_000, stats });
  const server = new EventEmitter();
  attachRoom(server, hub, { keyOf: (request) => playerKeyOf(request) });
  const socket = new FakeSocket();
  server.emit(
    'upgrade',
    {
      url: '/room',
      headers: {
        upgrade: 'websocket',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        cookie: `theme=dark; ${COOKIE_NAME}=${key}`,
      },
    },
    socket,
    Buffer.alloc(0),
  );

  // The join claims a key of its own; the room must take the request's.
  socket.emit('data', clientFrame(JSON.stringify({
    kind: 'join',
    name: 'Ada',
    route: routeOf(3),
    key: 'c'.repeat(32),
  })));
  const live = [...hub.room.players.values()][0];
  assert.ok(live, 'the join seated a car');
  assert.equal(live.key, key, 'identity comes from the cookie, never the message');
  assert.equal(live.player.name, 'Ada');

  socket.emit('data', clientFrame(JSON.stringify({ kind: 'leave' })));
  assert.ok(stats.rowOf(key), 'the session is filed under the cookie’s key');
  assert.equal(stats.rowOf('c'.repeat(32)), null, 'the claimed key gets no row');
  hub.stop();
});

test('a socket that talks faster than the page is closed, a paced one is not', { timeout: 20_000 }, async (t) => {
  if (typeof WebSocket !== 'function') {
    t.skip('this Node has no global WebSocket client');
    return;
  }
  // A tick that never fires: this test is about the socket, not the simulation.
  const hub = new RoomHub({ tickMs: 60_000 }).start();
  const server = createServer((request, response) => response.writeHead(404).end());
  attachRoom(server, hub);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `127.0.0.1:${server.address().port}`;
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) {
      socket.close();
    }
    hub.stop();
    server.close();
  });

  const paced = await openSocket(`ws://${origin}/room`);
  sockets.push(paced);
  paced.send(JSON.stringify({ kind: 'join', name: 'Paced', route: routeOf(3) }));
  await waitForHello(paced);
  // 30 a second is the page's own pace; a paced client is never touched.
  for (let index = 0; index < 10; index += 1) {
    paced.send(JSON.stringify({ kind: 'input', seq: index + 1, throttle: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.equal(paced.readyState, WebSocket.OPEN, 'a paced socket is still in the room');

  const flood = await openSocket(`ws://${origin}/room`);
  sockets.push(flood);
  flood.send(JSON.stringify({ kind: 'join', name: 'Flood', route: routeOf(3) }));
  await waitForHello(flood);
  const closed = waitForClose(flood);
  for (let index = 0; index <= INPUTS_PER_WINDOW + 20; index += 1) {
    flood.send(JSON.stringify({ kind: 'input', seq: index + 1, throttle: true }));
  }
  const event = await closed;
  assert.equal(event.code, 1008);
  // The flood took its own connection out, and nobody else's.
  assert.equal(paced.readyState, WebSocket.OPEN);
});