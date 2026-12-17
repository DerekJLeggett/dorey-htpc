#!/usr/bin/env node
/**
 * Prove the on-box voice assistant hears its wake word, against a RUNNING app.
 *
 * The assistant's chain is mic -> energy VAD -> resident whisper -> wake-phrase
 * match, and every link fails quietly: a Chromium permission bubble nobody can
 * press, a capture device the browser cannot open, a whisper worker that was
 * never installed. All of them look the same from the sofa ("it stopped
 * hearing me"), and none of them appear in a browser console the user sees.
 * So this speaks a wake phrase at the page and asserts what the page did.
 *
 * HOW the speech arrives is the point: a recorded phrase (`voice-wake-hey-dorey
 * .wav`, espeak-ng through ffmpeg to 48 kHz mono) is replayed through
 * Chromium's fake capture device, so the run is deterministic and needs no
 * microphone, no quiet room, no speech engine and no human. Everything above
 * the device is the app's OWN path (getUserMedia -> AudioContext ->
 * ScriptProcessor -> VAD -> shell whisper -> stripWakePhrase -> awake window),
 * which is what a real speaker would exercise too. It does NOT prove the
 * microphone itself: use `arecord -d 3 /tmp/x.wav` or `pactl list
 * source-outputs` on the box for that.
 *
 * The phrase that is replayed can be changed: THEDOREY_WAKE_WAV replays another
 * 48 kHz mono WAV, and THEDOREY_WAKE_PHRASE synthesises a new phrase (which
 * DOES need espeak-ng and ffmpeg).
 *
 * Usage:  scripts/voice-wake-check.sh [url]
 *         THEDOREY_APP_URL=http://media-box:8780 scripts/voice-wake-check.sh
 *         scripts/voice-wake-check.sh https://media-box:8743      # the phone origin
 *
 * Exits 0 awake, 1 the assistant stayed dormant, 2 this machine could not
 * measure (no capture stack, or the page never loaded), 3 something needed is
 * missing.
 *
 * The trap that costs an hour: Playwright's `headless: true` launches the
 * HEADLESS SHELL, whose getUserMedia throws
 * `NotSupportedError: Not supported` — indistinguishable from a kiosk whose mic
 * is blocked. `channel: 'chromium'` (new headless) has the real capture stack.
 */
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const URL_ARG = process.argv[2];
if (URL_ARG === '-h' || URL_ARG === '--help') {
  const text = fs.readFileSync(__filename, 'utf8');
  const head = text.slice(text.indexOf('/**') + 3, text.indexOf('*/'));
  process.stdout.write(
    head
      .split('\n')
      .map((line) => line.replace(/^\s?\* ?/, ''))
      .join('\n') + '\n',
  );
  process.exit(0);
}

const URL = URL_ARG || process.env.THEDOREY_APP_URL || 'http://127.0.0.1:8780';
const PHRASE = process.env.THEDOREY_WAKE_PHRASE || 'Hey Dorey';
// 1.28 s of espeak-ng at 48 kHz mono, committed so the bench runs on a machine
// with no speech engine — which is every dev box, and the one the deploy gate
// runs on. A missing sample just falls back to synthesising.
const SAMPLE = path.join(__dirname, 'voice-wake-hey-dorey.wav');
const TIMEOUT_MS = Number(process.env.THEDOREY_WAKE_TIMEOUT_SECS || 150) * 1000;
// How many windows to wait before calling the box deaf. One is not enough: the
// phrase needs a whisper turn, and on a box that is recording and transcribing
// captures that turn queues — media-box 2026-11-12 measured 14.5 s and then 29.8 s
// for the SAME clip, and a deploy gate failed at the first window while the next
// run of the same build passed. The sample loops on the fake device, so a second
// window costs nothing but time.
const ATTEMPTS = Math.max(1, Number(process.env.THEDOREY_WAKE_ATTEMPTS || 2));

function fail(code, message) {
  console.error(message);
  process.exit(code);
}

function requirePlaywright() {
  try {
    return require('playwright');
  } catch {
    return fail(
      3,
      'playwright is not resolvable from here — run scripts/voice-wake-check.sh,\n' +
        'which points NODE_PATH at frontend/node_modules (cd frontend && npm install).',
    );
  }
}

/** espeak-ng (or espeak) writes a phrase to a WAV; ffmpeg makes Chromium's rate. */
function synthesize(dir) {
  const raw = path.join(dir, 'raw.wav');
  const wav = path.join(dir, 'wake.wav');
  let spoke = false;
  for (const engine of ['espeak-ng', 'espeak']) {
    const res = spawnSync(engine, ['-w', raw, '-s', '130', PHRASE], { encoding: 'utf8' });
    if (res.error && res.error.code === 'ENOENT') continue;
    if (res.status !== 0) {
      fail(3, `${engine} refused to synthesise "${PHRASE}": ${res.stderr || res.status}`);
    }
    spoke = true;
    break;
  }
  if (!spoke) fail(3, 'neither espeak-ng nor espeak is installed — apt install espeak-ng');
  // 48 kHz mono s16 is what Chromium's fake capture reads without converting.
  const conv = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', raw,
     '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', wav],
    { encoding: 'utf8' },
  );
  if (conv.error || conv.status !== 0) {
    fail(3, `ffmpeg could not convert the phrase: ${conv.error?.message || conv.stderr}`);
  }
  return wav;
}

/** Which WAV to replay, and what to call it in the report. */
function resolveWav(dir) {
  const custom = process.env.THEDOREY_WAKE_WAV;
  if (custom) {
    if (!fs.existsSync(custom)) fail(3, `THEDOREY_WAKE_WAV points at nothing: ${custom}`);
    return { file: custom, label: `custom WAV (${path.basename(custom)})` };
  }
  if (process.env.THEDOREY_WAKE_PHRASE) {
    return { file: synthesize(dir), label: `"${PHRASE}" (espeak-ng)` };
  }
  if (fs.existsSync(SAMPLE)) {
    return { file: SAMPLE, label: `"${PHRASE}" (bundled sample)` };
  }
  return { file: synthesize(dir), label: `"${PHRASE}" (espeak-ng)` };
}

async function launch(chromium, args) {
  try {
    return await chromium.launch({ channel: 'chromium', headless: true, args });
  } catch (error) {
    // A box with Google Chrome and no Playwright Chromium still works.
    const candidate = process.env.CHROME || '/opt/google/chrome/chrome';
    if (fs.existsSync(candidate)) {
      return chromium.launch({ executablePath: candidate, headless: true, args });
    }
    return fail(3, `could not launch a browser: ${error.message}`);
  }
}

async function main() {
  const { chromium } = requirePlaywright();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thedorey-wake-'));
  try {
    const { file: wav, label: phrase } = resolveWav(dir);
    const browser = await launch(chromium, [
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${wav}`,
      '--autoplay-policy=no-user-gesture-required',
    ]);
    try {
      // ignoreHTTPSErrors is for the ADDITIVE https listener (:8743, the
      // `lan-tls` feature), whose certificate is minted on the box and therefore
      // self-signed: a bench pointed at the phone origin would otherwise die in
      // page.goto with ERR_CERT_AUTHORITY_INVALID and report "could not measure".
      // Accepting it is exactly what a phone does once, and it is the only LAN
      // origin where mediaDevices exists at all.
      const context = await browser.newContext({
        permissions: ['microphone'],
        ignoreHTTPSErrors: true,
      });
      // The listening ON state is the user's own pref. Setting it before the app
      // boots is what makes the reload-resume path start the mic, so the bench
      // needs no click — and it exercises that path on the way.
      await context.addInitScript(() => {
        try {
          localStorage.setItem('thedorey.voice.enabled', '1');
        } catch {
          /* private mode: the pref just will not survive */
        }
      });
      const page = await context.newPage();
      page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));

      await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch((error) => {
        // A page that never arrived proves NOTHING about the assistant, and
        // exit 1 would say it stayed dormant. Bench 2026-11-12: a goto timeout
        // from the Windows deploy box failed a deploy whose own box then heard
        // the same clip in 17.6 s — so this is "cannot measure" (2), which the
        // deploy re-runs on the host and otherwise only warns about.
        fail(
          2,
          `this machine could not load ${URL} (${String(error?.message || error).split('\n')[0]}),\n` +
            'so the bench never reached the assistant. Run it on the box\n' +
            '(http://127.0.0.1:<port>) or from a host that can open the gateway.',
        );
      });
      await page.waitForSelector('.global-header', { timeout: 60_000 });

      const gum = await page.evaluate(async () => {
        // A page on a plain-http LAN address is not a SECURE CONTEXT, so the
        // whole mediaDevices API is absent there — no microphone, for any site.
        // That is a fact about the ORIGIN, not about this build.
        if (!navigator.mediaDevices?.getUserMedia) {
          return `NO_API ${location.origin}`;
        }
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const track = stream.getAudioTracks()[0];
          const label = `${track.label}/${track.readyState}`;
          stream.getTracks().forEach((t) => t.stop());
          return label;
        } catch (e) {
          return `THREW ${e.name}: ${e.message}`;
        }
      });
      console.log('capture     :', gum);
      if (String(gum).startsWith('NO_API')) {
        return fail(
          2,
          `navigator.mediaDevices does not exist on ${String(gum).slice(7)}: a plain-http LAN\n` +
            'address is not a SECURE CONTEXT, so no page served there can open a\n' +
            'microphone. Run the bench against http://127.0.0.1:<port> ON the box (the\n' +
            'origin the kiosk itself uses), or serve the gateway over https.',
        );
      }
      if (String(gum).startsWith('THREW')) {
        return fail(
          2,
          'this browser cannot capture audio at all — Playwright\'s default headless\n' +
            'SHELL throws that NotSupportedError. Use `channel: \'chromium\'` (the\n' +
            'wrapper does) or a real Chrome build; it says nothing about the app.',
        );
      }

      let awake = false;
      const started = Date.now();
      for (let attempt = 1; attempt <= ATTEMPTS && !awake; attempt++) {
        try {
          await page.waitForSelector('.voice-overlay', { timeout: TIMEOUT_MS });
          awake = true;
        } catch {
          if (attempt < ATTEMPTS) {
            console.log(
              `still dormant after ${((Date.now() - started) / 1000).toFixed(0)}s — ` +
                'waiting one more window (whisper queues behind a capture on a busy box)',
            );
          }
        }
      }
      // The fake capture device LOOPS the sample, so a slow whisper transcribes
      // the same phrase fifty times while the page waits; clip the report (the
      // overlay itself still holds the whole text).
      const clip = (s) => (s && s.length > 120 ? `${s.slice(0, 117)}…` : s);
      const text = async (sel) =>
        clip(((await page.textContent(sel).catch(() => null)) || '').trim()) || null;
      const heard = awake ? await text('.voice-overlay-heard') : null;
      console.log('phrase      :', phrase);
      console.log('awake       :', awake, `(${((Date.now() - started) / 1000).toFixed(1)}s)`);
      console.log('state       :', await text('.voice-overlay-state'));
      console.log('heard       :', heard);
      console.log('action      :', await text('.voice-overlay-action'));
      console.log('toast       :', await text('.voice-toast'));

      if (!awake) {
        console.error(
          '\nThe assistant stayed dormant. The page reported:\n' +
            `  pref   ${await page.evaluate(() => localStorage.getItem('thedorey.voice.enabled'))}\n` +
            `  status ${await text('.voice-toast')}\n` +
            'Check, in this order: whisper installed (About says "speech-to-text is\n' +
            'not installed"), the mic row in About, and `pactl list source-outputs`\n' +
            'while the page is open (a source output IS the browser holding the mic).',
        );
        return 1;
      }
      // Awake with no transcript is a wake from something other than this phrase.
      return heard ? 0 : 1;
    } finally {
      await browser.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(code),
  // Anything that got this far without a verdict is a bench failure, not a deaf
  // box: the browser would not launch, an element selector threw, the page
  // crashed. Exit 1 is reserved for a page that loaded and stayed dormant.
  (error) => fail(2, `bench could not measure: ${error?.stack || error}`),
);
