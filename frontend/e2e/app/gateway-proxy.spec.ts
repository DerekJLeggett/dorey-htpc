import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect } from '@playwright/test';

/**
 * `/__lan/proxy` is the privacy boundary for LAN viewers: the gateway fetches
 * third-party media on the host machine and must never forward the browser's
 * identity (UA, cookies, referer, accept-language). It also rewrites HLS
 * playlists so every child stays inside the gateway (native-HLS clients fetch
 * children themselves). Each test stands up its own upstream on loopback and
 * inspects what actually arrived.
 */

interface Upstream {
  origin: string;
  requests: http.IncomingMessage[];
  close: () => Promise<void>;
}

async function startUpstream(handler: http.RequestListener): Promise<Upstream> {
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const proxyPath = (target: string) =>
  `/__lan/proxy?url=${encodeURIComponent(target)}`;

// Each upstream below listens on THIS runner's loopback, so the gateway can
// only reach it when it runs on the same machine — the `npm run e2e:app`
// default. Aimed at a LAN host (THEDOREY_APP_URL=http://media-box:8780) those
// fetches hit the gateway's OWN loopback and every case 502s, which is not a
// proxy regression. Tests that need an upstream skip there; the validation
// tests, which never touch an upstream, still run.
const NEEDS_LOCAL_UPSTREAM = 'proxy upstreams live on the test runner — run this spec on the app host';
const localGateway = (baseURL: string | undefined) =>
  ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(
    new URL(baseURL ?? 'http://127.0.0.1:8780').hostname,
  );

test.describe('LAN gateway proxy', () => {
  test('rejects missing and non-http targets', async ({ request }) => {
    const missing = await request.get('/__lan/proxy');
    expect(missing.status()).toBe(400);
    expect(await missing.text()).toContain('?url=');

    const ftp = await request.get(proxyPath('ftp://example.test/file.ts'));
    expect(ftp.status()).toBe(400);
    expect(await ftp.text()).toContain('http/https only');
  });

  test('forwards a static identity and strips the client fingerprint', async ({
    request,
    baseURL,
  }) => {
    test.skip(!localGateway(baseURL), NEEDS_LOCAL_UPSTREAM);
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    try {
      const res = await request.get(proxyPath(`${upstream.origin}/seg.ts`), {
        headers: {
          'user-agent': 'Edge/140.0.0.0 Tracking-UA',
          cookie: 'stitcherDeviceId=LEAKED',
          referer: 'http://media-box:8780/guide',
          'accept-language': 'en-US,en;q=0.9',
          accept: 'video/mp2t',
        },
      });
      expect(res.status()).toBe(200);
      expect(await res.text()).toBe('ok');

      expect(upstream.requests).toHaveLength(1);
      const head = upstream.requests[0].headers;
      expect(head['user-agent']).toMatch(
        /^Mozilla\/5\.0 \(X11; Linux\) thedorey\/\d+\.\d+\.\d+/,
      );
      expect(head['user-agent']).not.toContain('Edge');
      expect(head['cookie']).toBeUndefined();
      expect(head['referer']).toBeUndefined();
      expect(head['accept-language']).toBeUndefined();
      // Non-identifying negotiation headers still pass through.
      expect(head['accept']).toBe('video/mp2t');
    } finally {
      await upstream.close();
    }
  });

  test('rewrites HLS children as absolute same-origin proxy URLs', async ({ request, baseURL }) => {
    test.skip(!localGateway(baseURL), NEEDS_LOCAL_UPSTREAM);
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nseg000.ts\n#EXTINF:4.0,\n/abs/seg001.ts\nhttps://cdn.example/seg002.ts\n',
      );
    });
    try {
      const res = await request.get(proxyPath(`${upstream.origin}/dir/playlist.m3u8`));
      expect(res.status()).toBe(200);
      expect(res.headers()['content-type']).toContain('mpegurl');

      const body = await res.text();
      const children = body
        .split('\n')
        .filter((line) => line.startsWith('/__lan/proxy?url='))
        .map((line) => decodeURIComponent(line.slice('/__lan/proxy?url='.length)));
      expect(children).toEqual([
        `${upstream.origin}/dir/seg000.ts`,
        `${upstream.origin}/abs/seg001.ts`,
        'https://cdn.example/seg002.ts',
      ]);
    } finally {
      await upstream.close();
    }
  });

  test('passes byte ranges through for seeking', async ({ request, baseURL }) => {
    test.skip(!localGateway(baseURL), NEEDS_LOCAL_UPSTREAM);
    const upstream = await startUpstream((req, res) => {
      const range = req.headers.range;
      if (range === 'bytes=0-3') {
        res.writeHead(206, {
          'content-type': 'video/mp2t',
          'content-range': 'bytes 0-3/100',
          'accept-ranges': 'bytes',
        });
        res.end('ABCD');
        return;
      }
      res.writeHead(200, { 'content-type': 'video/mp2t' });
      res.end('FULL');
    });
    try {
      const res = await request.get(proxyPath(`${upstream.origin}/seg000.ts`), {
        headers: { range: 'bytes=0-3' },
      });
      expect(upstream.requests[0].headers['range']).toBe('bytes=0-3');
      expect(res.status()).toBe(206);
      expect(res.headers()['content-range']).toBe('bytes 0-3/100');
      expect(res.headers()['accept-ranges']).toBe('bytes');
      expect(await res.text()).toBe('ABCD');
    } finally {
      await upstream.close();
    }
  });
});
