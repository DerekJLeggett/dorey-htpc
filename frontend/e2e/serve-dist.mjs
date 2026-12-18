import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Minimal static server for the Angular production build (dist/), used by the
 * accessibility and security gates so they can run against a built app instead
 * of booting the Angular dev server. Unknown extensionless paths fall back to
 * index.html (SPA routing); missing files with an extension are a real 404.
 *
 * Security headers and method/path guards mirror the LAN gateway's boundaries
 * so the gates check the settings a deploy would expose.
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

/** Headers every response carries, matching the gateway's browser boundaries. */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

const server = http.createServer((req, res) => {
  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD', 'Content-Type': 'text/plain' });
    res.end(method === 'HEAD' ? undefined : 'Method not allowed');
    return;
  }

  let pathname;
  try {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
    res.end('Bad request');
    return;
  }

  if (!pathname.startsWith(base)) {
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }

  let filePath = path.join(distDir, pathname.slice(base.length));
  const relative = path.relative(distDir, filePath);

  // Prevent path traversal outside dist/.
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (!stat || stat.isDirectory()) {
    const last = pathname.slice(base.length).split('/').filter(Boolean).pop() ?? '';
    // A missing file with an extension (a JS chunk, an icon, a map) must not
    // fall back to index.html: a browser then parses HTML as JavaScript and
    // the failure hides behind a 200. Only extensionless routes are SPA paths.
    if (last.includes('.')) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    filePath = path.join(distDir, 'index.html');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
      res.end('Server error');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
    });
    res.end(method === 'HEAD' ? undefined : data);
  });
});

server.listen(port, () => {
  // The bound port, not the requested one: PORT=0 is how a test asks for a free
  // port and learns which it got.
  console.log(`[e2e serve-dist] serving ${distDir} at ${base} on http://localhost:${server.address().port}`);
});
