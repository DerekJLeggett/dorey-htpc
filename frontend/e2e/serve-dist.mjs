import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Minimal static server for the Angular production build (dist/), used by the
 * accessibility gate so it can run against a built app instead of booting the
 * Angular dev server. Unknown paths fall back to index.html (SPA routing).
 *
 *   PORT=4200 node e2e/serve-dist.mjs
 */
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const port = Number(process.env.PORT || 4200);
/**
 * Where the build is mounted. `/app/` reproduces the deployed origin, where the
 * PWA shares a hostname with the drive; the default keeps the old behaviour of
 * serving `dist/` at the root. Anything outside it is a 404, not a fallback.
 */
const base = `/${(process.env.BASE || '').replace(/^\/+|\/+$/g, '')}/`.replace('//', '/');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${port}`);
  const pathname = decodeURIComponent(url.pathname);
  if (!pathname.startsWith(base)) {
    res.writeHead(404).end('Not found');
    return;
  }
  let filePath = path.join(distDir, pathname.slice(base.length));

  // Prevent path traversal outside dist/.
  if (!filePath.startsWith(distDir)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (!stat || stat.isDirectory()) {
    filePath = path.join(distDir, 'index.html');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500).end('Server error');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
});

server.listen(port, () => {
  // The bound port, not the requested one: PORT=0 is how a test asks for a free
  // port and learns which it got.
  console.log(`[e2e serve-dist] serving ${distDir} at ${base} on http://localhost:${server.address().port}`);
});