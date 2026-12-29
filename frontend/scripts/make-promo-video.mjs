#!/usr/bin/env node
/**
 * Records a short promotional video of the app and writes
 * `docs/media/thedorey-promo.mp4` plus a poster image.
 *
 * The footage comes from the real UI. It drives a running app through Playwright
 * (default http://127.0.0.1:8780, override with THEDOREY_APP_URL) and records
 * each scene as WebM with Playwright's built-in video capture. If no app is
 * answering, it serves the built `dist/` with `e2e/serve-dist.mjs` and mocks the
 * API so the pages still render. ffmpeg then concatenates the clips into an
 * H.264 MP4 that GitHub and browsers can play.
 *
 *   cd frontend
 *   npm run build        # only needed if no app is running
 *   npm run promo:video
 *
 * Needs ffmpeg on PATH and Playwright's Chromium (`npx playwright install chromium`).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(frontendDir, '..');
const outDir = path.join(repoDir, 'docs', 'media');
const outVideo = path.join(outDir, 'thedorey-promo.mp4');
const outPoster = path.join(outDir, 'thedorey-promo-poster.png');
const WIDTH = 1280;
const HEIGHT = 720;

const appUrl = (process.env.THEDOREY_APP_URL ?? 'http://127.0.0.1:8780').replace(/\/+$/, '');

async function reachable(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startDistServer() {
  const distIndex = path.join(frontendDir, 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) {
    throw new Error('no app is answering at ' + appUrl + ' and frontend/dist is not built. Run `npm run build` first.');
  }
  return freePort().then((port) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(frontendDir, 'e2e', 'serve-dist.mjs')], {
      cwd: frontendDir,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('serve-dist did not start in time:\n' + output));
    }, 10_000);
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('serving')) {
        clearTimeout(timer);
        resolve({ child, baseUrl: `http://127.0.0.1:${port}` });
      }
    });
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`serve-dist exited ${code}:\n${output}`));
    });
  }));
}

/** Permissive API stubs used only when no live app is running. */
async function mockApi(context) {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': '*',
  };
  const handler = async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors, body: '' });
      return;
    }
    const { pathname } = new URL(route.request().url());
    const looksLikeList = /(timeline|tags|categories|stations|feeds|tracks|playlists|recordings|search|top|bytag|bylanguage|my-subscriptions|episodes|feed-content|available)/i.test(pathname);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(looksLikeList ? [] : {}),
    });
  };
  for (const pattern of ['**/api/**', '**/client-api/**', 'http://localhost:8081/api/**', 'http://localhost:8080/api/**']) {
    await context.route(pattern, handler);
  }
}

function titleCard({ eyebrow, title, subtitle }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body {
    display: grid; place-items: center;
    font-family: "DejaVu Sans", "Liberation Sans", system-ui, -apple-system, sans-serif;
    color: #f4f7ff;
    background:
      radial-gradient(1100px 600px at 12% 8%, rgba(64, 122, 255, .38), transparent 62%),
      radial-gradient(900px 520px at 88% 92%, rgba(0, 201, 167, .28), transparent 60%),
      linear-gradient(145deg, #080c18 0%, #111a33 55%, #0a1222 100%);
  }
  .wrap { width: min(1040px, 84vw); }
  .eyebrow {
    display: inline-block; margin-bottom: 26px; padding: 9px 18px;
    border: 1px solid rgba(140, 180, 255, .45); border-radius: 999px;
    color: #9fc2ff; font-size: 22px; letter-spacing: .12em; text-transform: uppercase;
  }
  h1 { margin: 0 0 18px; font-size: 104px; line-height: 1.02; letter-spacing: -.03em; }
  p { margin: 0; font-size: 34px; line-height: 1.35; color: #c6d4f2; }
</style></head>
<body><div class="wrap">
  <div class="eyebrow">${eyebrow}</div>
  <h1>${title}</h1>
  <p>${subtitle}</p>
</div></body></html>`;
}

async function glideScroll(page, distance, durationMs) {
  const steps = Math.max(1, Math.round(durationMs / 40));
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, distance / steps);
    await page.waitForTimeout(40);
  }
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('ffmpeg is required on PATH to build the promo video');
  }

  let server = null;
  let baseUrl = appUrl;
  const live = await reachable(appUrl);
  if (!live) {
    console.log(`[promo] no app at ${appUrl}; serving the built dist with mocked API`);
    server = await startDistServer();
    baseUrl = server.baseUrl;
  } else {
    console.log(`[promo] recording the live app at ${appUrl}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thedorey-promo-'));
  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  const scenes = [];

  async function record(name, durationMs, setup) {
    const context = await browser.newContext({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
      recordVideo: { dir: tmpDir, size: { width: WIDTH, height: HEIGHT } },
      permissions: live ? ['microphone'] : [],
    });
    if (!live) await mockApi(context);
    const page = await context.newPage();
    await setup(page);
    await page.waitForTimeout(durationMs);
    const video = page.video();
    await context.close();
    const videoPath = await video.path();
    scenes.push({ name, path: videoPath });
    console.log(`[promo] recorded ${name}`);
  }

  async function gotoReady(page, route, settleMs = 1200) {
    await page.goto(baseUrl + route, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // Voice status and local weather overlays are artefacts of the capture box,
    // not the UI tour.
    await page.addStyleTag({ content: '.voice-toast,.voice-overlay,app-voice-overlay,.vicinity-alerts,.up-trouble{display:none !important}' });
    await page.waitForTimeout(settleMs);
  }

  await record('intro', 3400, async (page) => {
    await page.setContent(titleCard({
      eyebrow: 'Self-hosted smart TV',
      title: 'TheDorey',
      subtitle: 'Live TV, radio, podcasts, music and recordings. One open app on your own box.',
    }));
  });

  await record('home', 3600, async (page) => {
    await gotoReady(page, '/', 1800);
    await glideScroll(page, 280, 1600);
  });

  await record('card-features', 2400, async (page) => {
    await page.setContent(titleCard({
      eyebrow: 'One living-room screen',
      title: 'Everything in one place',
      subtitle: 'Live TV and DVR. Radio and music. Podcasts, feeds and a remote on your phone.',
    }));
  });

  await record('music', 3600, async (page) => {
    await gotoReady(page, '/music', 1600);
    await glideScroll(page, 300, 1600);
  });

  await record('card-guide', 2400, async (page) => {
    await page.setContent(titleCard({
      eyebrow: 'Guide and recordings',
      title: 'Your library, yours to keep',
      subtitle: 'Antenna, IPTV and radio recordings stay on the host. Every screen on the LAN can watch.',
    }));
  });

  await record('guide', 3600, async (page) => {
    await gotoReady(page, '/iptv', 1800);
    await glideScroll(page, 220, 1600);
  });

  await record('card-local', 2400, async (page) => {
    await page.setContent(titleCard({
      eyebrow: 'Local-first',
      title: 'No account. No ads. No telemetry.',
      subtitle: 'Catalogs ship with the app. Outbound requests carry no cookies or viewer fingerprint.',
    }));
  });

  await record('upcoming', 3600, async (page) => {
    await gotoReady(page, '/upcoming', 1800);
    await glideScroll(page, 920, 1600);
  });

  await record('about', 3200, async (page) => {
    await gotoReady(page, '/about', 1400);
    await glideScroll(page, 420, 1400);

    // Save the last frame from the home page as the poster image.
  });

  // A clean home-page screenshot goes beside the video as the link preview.
  const posterContext = await browser.newContext({
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
    permissions: live ? ['microphone'] : [],
  });
  if (!live) await mockApi(posterContext);
  const posterPage = await posterContext.newPage();
  await posterPage.goto(baseUrl + '/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await posterPage.addStyleTag({ content: '.voice-toast,.voice-overlay,app-voice-overlay,.vicinity-alerts,.up-trouble{display:none !important}' });
  await posterPage.waitForTimeout(1800);
  await posterPage.screenshot({ path: outPoster });
  await posterContext.close();

  await record('outro', 3400, async (page) => {
    await page.setContent(titleCard({
      eyebrow: 'Open source · MIT',
      title: 'TheDorey',
      subtitle: 'Run it on a mini PC, a Raspberry Pi or a laptop. Reach it from any browser on your network.',
    }));
  });

  await browser.close();
  if (server) server.child.kill();

  // Normalise and concatenate the WebM clips into one H.264 MP4.
  const inputs = scenes.flatMap((scene) => ['-i', scene.path]);
  const filters = scenes
    .map((_, i) => `[${i}:v]fps=30,scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${i}]`)
    .join(';');
  const concatInputs = scenes.map((_, i) => `[v${i}]`).join('');
  const filter = `${filters};${concatInputs}concat=n=${scenes.length}:v=1:a=0[out]`;
  const args = [
    '-y', ...inputs,
    '-filter_complex', filter,
    '-map', '[out]',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '27',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an',
    outVideo,
  ];
  const run = spawnSync('ffmpeg', args, { stdio: 'inherit' });
  if (run.status !== 0) {
    throw new Error(`ffmpeg failed with exit code ${run.status}`);
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`[promo] wrote ${path.relative(repoDir, outVideo)} and ${path.relative(repoDir, outPoster)}`);
}

main().catch((error) => {
  console.error('[promo]', error.message || error);
  process.exit(1);
});
