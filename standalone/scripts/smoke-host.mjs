#!/usr/bin/env node
/**
 * The host's no-key contract, checked against a real process and a real build.
 *
 * `npm test` in `host/` exercises the modules; this starts the actual server
 * and asks the questions a browser asks — the page, its config, the lobby, a
 * feed with no key, the logo allowlist — including the malformed request line
 * that once took the whole host down. It is the same contract
 * `.github/workflows/ci.yml` smokes, so a push can fail here first.
 *
 *   cd drive && npm run build
 *   node scripts/smoke-host.mjs
 *   PORT=8099 node scripts/smoke-host.mjs
 *
 * The page must be built, because the question is whether THIS build is served.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const hostDir = resolve(root, 'host');
const dist = resolve(root, 'drive', 'dist', 'drive', 'browser');
const port = Number(process.env.PORT ?? 8095);
const base = `http://127.0.0.1:${port}`;

if (!existsSync(dist)) {
  console.error(`smoke: the page is not built at ${dist} — run "npm run build" in drive/ first.`);
  process.exit(1);
}

function get(path) {
  return new Promise((resolveAnswer, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () =>
        resolveAnswer({ status: res.statusCode ?? 0, headers: res.headers, body }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

/** One contract question; returns a reason on failure and nothing on success. */
async function step(label, run) {
  const problem = await run();
  if (problem) {
    throw new Error(`${label}: ${problem}`);
  }
  console.log(`ok — ${label}`);
}

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: hostDir,
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DRIVE_DIST: dist,
    // A smoke run is not a player: do not leave a record behind.
    DRIVE_STATS: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (chunk) => {
  serverLog += chunk;
});
child.stderr.on('data', (chunk) => {
  serverLog += chunk;
});

let stopped = false;
async function stop() {
  if (stopped) {
    return;
  }
  stopped = true;
  if (child.exitCode === null) {
    child.kill();
    await Promise.race([once(child, 'exit'), new Promise((done) => setTimeout(done, 3000))]);
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  }
}

try {
  let up = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) {
      break;
    }
    try {
      const answer = await get('/health');
      if (answer.status === 200) {
        up = true;
        break;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  if (!up) {
    throw new Error(`the host did not answer on ${base}\n${serverLog.trim()}`);
  }

  await step('the prebuilt streets answer by corner', async () => {
    const answer = await get('/api/roads?lat=33.4484&lon=-112.074');
    if (answer.status !== 200) return `answered ${answer.status}`;
    if (!String(answer.headers['content-type'] ?? '').includes('application/json')) {
      return 'not JSON';
    }
    let body;
    try {
      body = JSON.parse(answer.body);
    } catch {
      return 'the body is not JSON';
    }
    if (!Array.isArray(body.roads)) return 'no roads array';
    // The store may legitimately be empty (nothing prebuilt), but the shape is
    // the contract: a corner with no street is an empty list, never a 404.
    if (body.roads.some((row) => typeof row.key !== 'string' || !Array.isArray(row.road?.points))) {
      return 'a row is not a saved street';
    }
    return undefined;
  });
  await step('/health says ok', async () => {
    const answer = await get('/health');
    return answer.status === 200 && answer.body.includes('"ok":true')
      ? undefined
      : `status ${answer.status}, body ${answer.body.slice(0, 120)}`;
  });

  await step('the page learns its API base', async () => {
    const answer = await get('/config.js');
    return answer.body.includes('"/api"') ? undefined : answer.body.slice(0, 200);
  });

  await step('the page learns this host’s own room', async () => {
    const answer = await get('/config.js');
    return answer.body.includes(`ws://127.0.0.1:${port}/room`) ? undefined : answer.body.slice(0, 200);
  });

  await step('with no key, the traffic feed says so', async () => {
    const answer = await get('/api/az511/status');
    return answer.body.includes('"configured":false') ? undefined : answer.body.slice(0, 200);
  });

  await step('with no key, the feed refuses in words', async () => {
    const answer = await get('/api/az511/events');
    if (answer.status !== 503) {
      return `status ${answer.status}, expected 503`;
    }
    return answer.body.includes('"error"') ? undefined : answer.body.slice(0, 200);
  });

  await step('the lobby is an empty hosted room, not a 404', async () => {
    const answer = await get('/room/status');
    if (!answer.body.includes('"room":"free-for-all"')) {
      return answer.body.slice(0, 200);
    }
    return answer.body.includes('"players":[]') ? undefined : answer.body.slice(0, 200);
  });

  await step('the logo proxy refuses a host it does not know', async () => {
    const answer = await get('/api/logo?url=https%3A%2F%2Fexample.com%2F');
    return answer.status === 403 ? undefined : `status ${answer.status}, expected 403`;
  });

  await step('the logo proxy has a per-caller budget', async () => {
    let limited = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const answer = await get('/api/logo?url=https%3A%2F%2Fexample.com%2F');
      if (answer.status === 429) {
        limited = answer;
        break;
      }
      if (answer.status !== 403) {
        return `read ${attempt} answered ${answer.status}, expected 403 or 429`;
      }
    }
    return limited ? undefined : '80 refused logo reads were all accepted';
  });

  await step('the page, its worker and the drive route all serve', async () => {
    for (const path of ['/', '/maplibre/maplibre-gl-worker.mjs', '/drive']) {
      const answer = await get(path);
      if (answer.status !== 200) {
        return `${path} answered ${answer.status}`;
      }
    }
    return undefined;
  });

  await step('a missing file is a 404, not the page', async () => {
    const answer = await get('/nope.txt');
    return answer.status === 404 ? undefined : `status ${answer.status}, expected 404`;
  });

  await step('a leading // is one path', async () => {
    const answer = await get('//');
    return answer.status === 200 ? undefined : `status ${answer.status}, expected 200`;
  });

  await step('a bad escape costs the request, not the process', async () => {
    const answer = await get('/%E0%A4%A');
    return answer.status === 400 ? undefined : `status ${answer.status}, expected 400`;
  });

  await step('every response carries the security headers', async () => {
    for (const path of ['/', '/nope.txt']) {
      const answer = await get(path);
      const headers = answer.headers ?? {};
      const missing = [
        ['x-content-type-options', 'nosniff'],
        ['x-frame-options', 'DENY'],
        ['referrer-policy', 'strict-origin-when-cross-origin'],
      ]
        .filter(([name, value]) => String(headers[name] ?? '').toLowerCase() !== value.toLowerCase())
        .map(([name]) => name);
      if (!String(headers['content-security-policy'] ?? '').includes("frame-ancestors 'none'")) {
        missing.push('content-security-policy');
      }
      if (!String(headers['permissions-policy'] ?? '').includes('camera=()')) {
        missing.push('permissions-policy');
      }
      // Asked over plain http, an HSTS answer is wrong: it would pin the scheme
      // this host does not serve on that origin.
      if (headers['strict-transport-security']) missing.push('hsts-on-http');
      if (missing.length) return `${path} is missing ${missing.join(', ')}`;
    }
    return undefined;
  });

  await step('the access log keeps the query string out', async () => {
    await get('/health?key=SMOKE-SECRET');
    await new Promise((done) => setTimeout(done, 250));
    if (!serverLog.includes('"event":"request"')) return 'no request was logged';
    if (!serverLog.includes('"path":"/health"')) return 'the path was not logged';
    if (serverLog.includes('SMOKE-SECRET')) return 'the query string reached the log';
    return undefined;
  });

  await step('the host is still healthy afterwards', async () => {
    const answer = await get('/health');
    return answer.status === 200 && answer.body.includes('"ok":true')
      ? undefined
      : `status ${answer.status}`;
  });

  console.log('smoke: OK');
} catch (error) {
  console.error(`smoke: FAIL — ${error.message}`);
  if (serverLog.trim()) {
    console.error(serverLog.trim());
  }
  process.exitCode = 1;
} finally {
  await stop();
}
