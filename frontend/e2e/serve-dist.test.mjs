import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The server behind `playwright.origin.config.ts` and the accessibility gate.
 * Its mount is what makes a base-href mistake visible, so the mount itself is
 * worth a test: serving the build at the wrong prefix would make the /app gate
 * pass against a page it never actually checked.
 *
 * Needs a build: `npx ng build --base-href /app/`.
 */
const SERVER = path.resolve('e2e/serve-dist.mjs');
if (!existsSync(path.resolve('dist/index.html'))) {
  // One skipped entry rather than a phantom one on every green run.
  test.skip('serve-dist serves the production build', () => {});
}

/** Start the server on a free port and learn which one it took. */
function start(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: '0', ...env } });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const found = output.match(/http:\/\/localhost:(\d+)/);
      if (found) resolve({ port: Number(found[1]), child });
    });
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`serve-dist exited ${code}: ${output}`)));
  });
}

async function withServer(env, body) {
  const { port, child } = await start(env);
  try {
    await body(`http://127.0.0.1:${port}`);
  } finally {
    child.kill();
  }
}

test('mounted at /app it serves the build there', async () => {
  await withServer({ BASE: '/app/' }, async (origin) => {
    const page = await fetch(`${origin}/app/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await page.text(), /base href="\/app\/"/);

    const worker = await fetch(`${origin}/app/ngsw-worker.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-type') ?? '', /javascript/);

    const manifest = await fetch(`${origin}/app/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    assert.match(manifest.headers.get('content-type') ?? '', /manifest\+json/);
  });
});

test('anything outside the mount is a 404, not the app', async () => {
  await withServer({ BASE: '/app/' }, async (origin) => {
    for (const outside of ['/', '/index.html', '/main.js', '/downloads/latest.json']) {
      const response = await fetch(`${origin}${outside}`);
      assert.equal(response.status, 404, `${outside} must not be served from the /app mount`);
    }
  });
});

test('a path that climbs out of the mount is refused', async () => {
  await withServer({ BASE: '/app/' }, async (origin) => {
    const response = await fetch(`${origin}/app/%2e%2e/package.json`);
    assert.ok([403, 404].includes(response.status), `expected 403 or 404, got ${response.status}`);
  });
});

test('with no BASE it still serves dist at the root', async () => {
  await withServer({}, async (origin) => {
    const root = await fetch(`${origin}/`);
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type') ?? '', /text\/html/);

    const deep = await fetch(`${origin}/some/route`);
    assert.equal(deep.status, 200, 'SPA routes fall back to index.html');
    assert.match(await deep.text(), /<app-root/);
  });
});
