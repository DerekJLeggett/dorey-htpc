// Run after cargo build --bin room. Only connects to the loopback child it starts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { wallNormalAt } from '../src/app/services/wall-response.ts';

const binary = fileURLToPath(new URL('../src-tauri/target/debug/room' +
  (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
const port = 32000 + process.pid % 10000;
const server = spawn(binary, [], {
  windowsHide: true,
  env: { ...process.env, THEDOREY_MULTIPLAYER_BIND: '127.0.0.1', THEDOREY_MULTIPLAYER_PORT: String(port) },
});
const clients = [];
async function until(read, label) {
  for (let i = 0; i < 500; i++) {
    const result = read();
    if (result) return result;
    await delay(10);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function join(name) {
  const socket = new WebSocket('ws://127.0.0.1:' + port);
  clients.push(socket);
  const frames = new Map();
  let seq = 0;
  let id;
  socket.onopen = () => socket.send(JSON.stringify({
    kind: 'join', name, route: [{ lat: 33, lon: -112 }, { lat: 33.02, lon: -112 }],
  }));
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.kind === 'hello') id = msg.playerId;
    if (msg.kind === 'snapshot') frames.set(msg.tick, msg.players);
  };
  await until(() => id && frames.size, name);
  return {
    id, frames,
    input: fields => socket.send(JSON.stringify({ kind: 'input', seq: ++seq, ...fields })),
    car: () => [...frames.values()].at(-1).find(row => row.id === id),
  };
}

try {
  let log = '';
  server.stderr.on('data', chunk => { log += chunk; });
  await until(() => log.includes('LAN room on'), 'local room');
  const lead = await join('Contact A');
  const rear = await join('Contact B');
  lead.input({ throttle: true });
  await until(() => lead.car().speedMph >= 40, 'lead acceleration');
  lead.input({ wall: true });
  await until(() => lead.car().speedMph === 0, 'legacy wall hold');
  lead.input({});
  rear.input({ throttle: true });
  const [tick, cars] = await until(() => [...rear.frames].find(([, rows]) =>
    rows.some(row => row.impactMps > 5)), 'rear-end impact');
  assert.deepEqual(await until(() => lead.frames.get(tick), 'matching snapshot'), cars);
  const front = cars.find(row => row.id === lead.id);
  const back = cars.find(row => row.id === rear.id);
  assert.ok(front.speedMph > back.speedMph && back.speedMph > 0);
  assert.ok((front.lat - back.lat) * 111320 >= 4.29);
  console.log('Both clients saw rear impact at tick', tick, 'mph', front.speedMph, back.speedMph);
  rear.input({ wall: true });
  lead.input({ throttle: true });
  await until(() => lead.car().speedMph >= 45, 'run-up');
  const start = lead.car();
  // A rectangular building 3 m beyond the front bumper. Use the page's
  // normal finder on a probe slightly inside the south facade.
  const y = start.lat + (3 + 2.15) / 111320;
  const x = start.lon;
  const geometry = { type: 'Polygon', coordinates: [[
    [x - 0.001, y], [x + 0.001, y], [x + 0.001, y + 0.001], [x - 0.001, y + 0.001],
  ]] };
  const probe = y + 0.2 / 111320;
  const normal = wallNormalAt(geometry, x, probe, (_, lat) => lat >= y);
  assert.ok(normal && normal.ny < -0.99);
  const wallContact = {
    nx: normal.nx, ny: normal.ny, lat: probe - (2.15 + normal.distanceM) / 111320, lon: x,
  };
  lead.input({ wall: true, wallContact });
  const bounce = await until(() => lead.car().speedMph < -1 && lead.car(), 'rebound');
  assert.ok(bounce.lat <= wallContact.lat + 1e-9);
  console.log('Head-on rebound mph', bounce.speedMph);
  lead.input({ throttle: true });
  await until(() => lead.car().speedMph >= 35, 'second run-up');
  const car = lead.car();
  const rad = car.bearing * Math.PI / 180;
  const nx = Math.cos(rad + 0.3);
  const ny = -Math.sin(rad + 0.3);
  lead.input({ wall: true, wallContact: { nx, ny, lat: car.lat, lon: car.lon } });
  const slide = await until(() => {
    const row = lead.car();
    const angle = row.bearing * Math.PI / 180;
    const east = row.speedMph * 0.44704 * Math.sin(angle) + row.lateralMps * Math.cos(angle);
    const north = row.speedMph * 0.44704 * Math.cos(angle) - row.lateralMps * Math.sin(angle);
    return east * nx + north * ny > 0 && Math.abs(east * ny - north * nx);
  }, 'glancing impact');
  assert.ok(slide > car.speedMph * 0.44704 * 0.7);
  console.log('Glancing contact retained tangential m/s', slide);
} finally {
  for (const socket of clients) socket.close();
  server.kill();
}
