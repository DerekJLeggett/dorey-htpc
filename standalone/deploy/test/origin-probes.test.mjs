import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';

import { ORIGIN_PROBES } from '../origin-probes.mjs';

/** A server whose /app/ paths come from `files` and whose fallback is `fallback`. */
function serving(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const INDEX = '<!doctype html><base href="/app/"><title>pwa</title>';
const WORKER = 'self.addEventListener("install", () => {});';

/**
 * The same shell the box runs, with `--resolve` left out because it is local.
 * Spawned asynchronously: a blocking spawn would freeze the server below and
 * the probe would deadlock against its own process.
 */
function run(base) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-s']);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(`set -uo pipefail\nBASE=${JSON.stringify(base)}\nCURL_OPTS=""\n${ORIGIN_PROBES}\n`);
  });
}

test('a deployed /app and /downloads pass', async () => {
  const site = await serving((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/app/') return res.writeHead(200, { 'content-type': 'text/html' }).end(INDEX);
    if (path === '/app/ngsw-worker.js')
      return res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(WORKER);
    if (path === '/app/ngsw.json')
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{"hashTable":{}}');
    if (path === '/downloads/latest.json')
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{"version":"1"}');
    if (path === '/downloads/thedorey-desktop-amd64.deb' || path === '/downloads/thedorey-desktop-aarch64.deb')
      return res.writeHead(200, { 'content-type': 'application/vnd.debian.binary-package' }).end('deb');
    res.writeHead(404).end();
  });
  const result = await run(site.base);
  await site.close();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the PWA's service worker is servable under \/app\//);
  assert.match(result.stdout, /\/downloads\/latest\.json → 200/);
  assert.match(result.stdout, /\/downloads\/thedorey-desktop-amd64\.deb → 200/);
  assert.doesNotMatch(result.stdout, /WARNING \/downloads/);
});

test('a missing Linux installer is a warning, not a failed deploy', async () => {
  // The drive deploy cannot build a .deb; the frontend deploy publishes it.
  // This is the state the origin was left in when the deploy replaced the
  // whole directory: the Linux link 404'd and nothing here said so.
  const site = await serving((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/app/') return res.writeHead(200, { 'content-type': 'text/html' }).end(INDEX);
    if (path === '/app/ngsw-worker.js')
      return res.writeHead(200, { 'content-type': 'text/javascript' }).end(WORKER);
    if (path === '/app/ngsw.json') return res.writeHead(200).end('{}');
    if (path === '/downloads/latest.json') return res.writeHead(200).end('{"version":"1"}');
    res.writeHead(404).end();
  });
  const result = await run(site.base);
  await site.close();

  assert.equal(result.status, 0, 'a file this deploy does not publish cannot fail it');
  assert.match(result.stdout, /WARNING \/downloads\/thedorey-desktop-amd64\.deb → 404/);
  assert.match(result.stdout, /WARNING \/downloads\/thedorey-desktop-aarch64\.deb → 404/);
});

test('an empty origin is not a failure', async () => {
  const site = await serving((_req, res) => res.writeHead(404).end());
  const result = await run(site.base);
  await site.close();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\/app\/ → 404 \(not deployed yet\)/);
});

test('an /app that is really the drive catch-all is a failure', async () => {
  const site = await serving((req, res) => {
    // The drive answers every path with its own shell, which has no /app base.
    const drive = '<!doctype html><title>drive</title>';
    if (req.url === '/downloads/latest.json') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(drive);
  });
  const result = await run(site.base);
  await site.close();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /proxying it into the drive/);
});

test('a deployed /app without its worker is a failure', async () => {
  const site = await serving((req, res) => {
    if (req.url === '/app/') return res.writeHead(200, { 'content-type': 'text/html' }).end(INDEX);
    res.writeHead(404).end();
  });
  const result = await run(site.base);
  await site.close();

  assert.equal(result.status, 1, 'a build with no worker must not pass');
  assert.match(result.stderr, /\/app\/ngsw\.json is not served/);
});

test('a worker served as the wrong type is a failure', async () => {
  const site = await serving((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/app/') return res.writeHead(200, { 'content-type': 'text/html' }).end(INDEX);
    if (path === '/app/ngsw.json') return res.writeHead(200).end('{}');
    if (path === '/app/ngsw-worker.js') return res.writeHead(200, { 'content-type': 'text/plain' }).end(WORKER);
    res.writeHead(404).end();
  });
  const result = await run(site.base);
  await site.close();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /a browser will refuse to register it/);
});

test('a prefix Caddy is not routing at all is a failure', async () => {
  const site = await serving((req, res) => {
    if (req.url === '/app/') return res.writeHead(502).end();
    res.writeHead(404).end();
  });
  const result = await run(site.base);
  await site.close();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Caddy is not routing that prefix/);
});
