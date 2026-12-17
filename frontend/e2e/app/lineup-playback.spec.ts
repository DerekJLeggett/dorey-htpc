import { test, expect, type Page, type Request } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * My Lineup playback sweep — every starred channel, played, measured.
 *
 * Run by hand against the LIVE app (`npm run e2e:lineup`, or a gateway on
 * THEDOREY_APP_URL). It walks the lineup grid the user sees, opens each station
 * through the app's own player (so hls.js's decisions and the shell's
 * audio/video conversion are the code under test), and answers one question per
 * channel: is there a PICTURE and is there SOUND?
 *
 * How it knows, and why it does not just read `error`:
 *
 * - MSE is instrumented before any app code runs. Every `addSourceBuffer(mime)`
 *   is recorded and every appended byte is counted, so the report says which
 *   codecs the real player actually fed the element ("video/mp4;codecs=
 *   avc1.4d401f,mp4a.40.2" = both tracks, "audio/mp4;codecs=mp4a.40.34" = the
 *   video PID was dropped). That is the same evidence AGENTS.md uses to
 *   explain a black screen or a silent channel, measured instead of inferred.
 * - The `<video>` element supplies the rest: `videoWidth/videoHeight` (a picture
 *   was decoded, not just buffered), `currentTime` advancing (it is playing, not
 *   a frozen first frame) and Chromium's `webkitAudioDecodedByteCount` (sound was
 *   actually decoded, which `buffered` cannot tell you).
 *
 * A channel that fails collects the debug bundle needed to explain WHY: the MSE
 * mime list with byte counts, the player's own error sentence, the conversion
 * spinner's label, which shell commands ran (`iptv_ts_start` with its
 * transcode flag and answer, `media_stop`), the row's own probe badges
 * ("AC-3 → AAC"), console errors, failed requests and page errors.
 *
 * Knobs (all optional):
 *   LINEUP_PLAY_LIMIT=20   stop after 20 stations
 *   LINEUP_PLAY_ONLY=cnn   only stations whose name contains "cnn"
 *   LINEUP_PLAY_SECS=20    per-station budget (default 15)
 *   LINEUP_STRICT=1        fail the run when any attempted station is not `ok`
 *   LINEUP_INCLUDE_BROADCAST=1  also play OTA stars through the tuner
 *   LINEUP_REPORT=/tmp/x.json   where the JSON report goes
 *
 * Over-the-air stars are SKIPPED by default: playing one tunes a dongle and can
 * cut a scheduled recording, which is not something a sweep should do to a box
 * on its own. `LINEUP_INCLUDE_BROADCAST=1` includes them, and it also refuses
 * them while any shell media session is live.
 */

const PLAY_SECS = Math.max(3, Number(process.env['LINEUP_PLAY_SECS'] ?? 15) || 15);
const LIMIT = Number(process.env['LINEUP_PLAY_LIMIT'] ?? 0) || Number.POSITIVE_INFINITY;
const ONLY = (process.env['LINEUP_PLAY_ONLY'] ?? '').trim().toLowerCase();
const STRICT = process.env['LINEUP_STRICT'] === '1';
const INCLUDE_OTA = process.env['LINEUP_INCLUDE_BROADCAST'] === '1';
const REPORT_PATH =
  process.env['LINEUP_REPORT'] ??
  join(process.cwd(), 'test-results', 'lineup-playback', 'report.json');

/** Audio codecs a browser's MSE can be fed (AC-3 is listed on purpose: it is
 *  named in the mime even when the engine then refuses to decode it, which is
 *  a different failure from hls.js dropping the PID outright). */
const AUDIO_CODEC = /(mp4a|ac-3|ec-3|ac3|eac3|mp3|opus|flac|vorbis|dts|truehd)/i;
/** Video codecs, including the legacy ones no MSE decodes (mp4v = MPEG-4 Part 2,
 *  mpeg2video is never in a mime because hls.js cannot even remux it). */
const VIDEO_CODEC = /(avc1|avc3|hvc1|hev1|dvh|mp4v|av01|vp0?9|vp8|theora)/i;

interface MseBuffer {
  mime: string;
  bytes: number;
  appends: number;
}

interface Sample {
  atMs: number;
  buffers: MseBuffer[];
  readyState: number;
  networkState: number;
  paused: boolean;
  currentTime: number;
  duration: number;
  videoWidth: number;
  videoHeight: number;
  decodedAudioBytes: number | null;
  audioTracks: number | null;
  frames: number;
  dropped: number;
  bufferedEnd: number;
  /** The player's own error banner, verbatim. */
  error: string | null;
  /** 'audio' | 'video' | 'starting' while the shell converts the stream. */
  converting: string | null;
  muted: boolean;
  volume: number;
}

type Verdict =
  | 'ok'
  | 'silent'
  | 'black'
  | 'dead'
  | 'not-opened'
  | 'no-stream'
  | 'skipped';

interface IpcCall {
  cmd: string;
  args: unknown;
  result: string;
  atMs: number;
}

interface StationResult {
  index: number;
  name: string;
  ota: boolean;
  attempted: boolean;
  verdict: Verdict;
  seconds: number;
  /** Why it was skipped, or the sentence that explains a failure. */
  reason: string | null;
  picture: boolean;
  sound: boolean;
  mse: MseBuffer[];
  detail: {
    width: number;
    height: number;
    frames: number;
    dropped: number;
    currentTime: number;
    playedFor: number;
    readyState: number;
    decodedAudioBytes: number | null;
    audioTracks: number | null;
    muted: boolean;
    volume: number;
    bufferedEnd: number;
    converting: string | null;
  };
  /** The row's own tooltips: probe/conversion badges the app already computed. */
  notes: string[];
  ipc: IpcCall[];
  network: string[];
  console: string[];
  pageErrors: string[];
  sessionId: string | null;
}

test.describe('My Lineup playback', () => {
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'audio presence is measured with Chromium counters (webkitAudioDecodedByteCount)',
  );

  test('plays every station in My Lineup and reports picture and sound', async ({
    page,
    request,
  }) => {
    // ── Instrument MSE before the app boots ────────────────────────────────
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      const probe = {
        buffers: [] as MseBuffer[],
        reset(): void {
          probe.buffers.length = 0;
        },
      };
      const MSE = w['MediaSource'] as
        | { prototype: { addSourceBuffer?: (mime: string) => SourceBuffer } }
        | undefined;
      const add = MSE?.prototype?.addSourceBuffer;
      if (typeof add === 'function') {
        MSE.prototype.addSourceBuffer = function (this: MediaSource, mime: string): SourceBuffer {
          const sb = add.call(this, mime);
          const rec: MseBuffer = { mime: String(mime), bytes: 0, appends: 0 };
          probe.buffers.push(rec);
          try {
            const append = sb.appendBuffer.bind(sb);
            (sb as unknown as { appendBuffer: (b: BufferSource) => void }).appendBuffer = (
              buf: BufferSource,
            ) => {
              const size =
                (buf as ArrayBuffer)?.byteLength ?? (buf as ArrayBufferView)?.byteLength ?? 0;
              rec.bytes += size;
              rec.appends += 1;
              append(buf);
            };
          } catch {
            // A SourceBuffer that refuses patching still tells us its mime.
          }
          return sb;
        };
      }
      w['__lineupProbe'] = probe;
    });

    // ── Capture what the shell was asked to do, and what went wrong ─────────
    const ipc: IpcCall[] = [];
    const consoleLines: { atMs: number; type: string; text: string }[] = [];
    const pageErrors: { atMs: number; text: string }[] = [];
    const netFailures: { atMs: number; text: string }[] = [];

    const cmdOf = (url: string): string | null => {
      const m = /\/__lan\/ipc\/([^/?#]+)/.exec(url);
      return m ? decodeURIComponent(m[1]) : null;
    };

    page.on('request', (r: Request) => {
      const cmd = cmdOf(r.url());
      if (!cmd) {
        return;
      }
      let args: unknown = null;
      try {
        args = r.postDataJSON();
      } catch {
        args = r.postData();
      }
      ipc.push({ cmd, args, result: '(pending)', atMs: Date.now() });
    });

    page.on('response', (r) => {
      const cmd = cmdOf(r.url());
      if (!cmd) {
        if (/\/__lan\/proxy\b/.test(r.url()) && r.status() >= 400) {
          netFailures.push({ atMs: Date.now(), text: `proxy ${r.status()} ${r.url().slice(0, 180)}` });
        }
        return;
      }
      void r
        .text()
        .then((body) => {
          const entry = [...ipc].reverse().find((e) => e.cmd === cmd && e.result === '(pending)');
          const text = body.length > 400 ? `${body.slice(0, 400)}…` : body;
          if (entry) {
            entry.result = text;
          } else {
            ipc.push({ cmd, args: null, result: text, atMs: Date.now() });
          }
        })
        .catch(() => undefined);
    });

    page.on('requestfailed', (r) => {
      netFailures.push({ atMs: Date.now(), text: `failed ${r.failure()?.errorText ?? ''} ${r.url().slice(0, 180)}` });
    });

    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') {
        consoleLines.push({ atMs: Date.now(), type: m.type(), text: m.text().slice(0, 300) });
      }
    });

    page.on('pageerror', (e) => {
      pageErrors.push({ atMs: Date.now(), text: String(e?.message ?? e).slice(0, 300) });
    });

    // ── Open My Lineup ─────────────────────────────────────────────────────
    const rows = page.locator('tr.epg-channel-row');
    // In the lineup the channel cell carries its delivery path ("OTA — …" /
    // "IPTV — …"), which no other tab renders. That is the mode test, so a
    // build that opens on My Lineup needs no click at all.
    const inLineup = async (): Promise<boolean> => {
      const icon = rows.first().locator('[role="img"]');
      if ((await icon.count()) === 0) {
        return false;
      }
      return /^(OTA|IPTV)\b/.test(((await icon.first().getAttribute('aria-label')) ?? '').trim());
    };

    // ── Measure a profile that HAS a lineup ────────────────────────────────
    // My Lineup is one PROFILE's stars, and a fresh browser context lands on the
    // app's default profile — which on this box stars nothing, so the sweep
    // reported "0 rows" against a box whose viewing profile holds 44 (bench
    // 2026-12-01: profile 1 0 iptv + 0 broadcast, profile 2 7 + 37). Ask the
    // shell which profile has a lineup and open the page as that one; a box
    // where every profile is empty is still 0 rows, and that is a real answer.
    const profiles =
      (await ipcCall<{ id: number; name: string }[]>(request, 'profiles_list', {})) ?? [];
    let lineupProfile: number | null = null;
    for (const profile of profiles) {
      const stars =
        (await ipcCall<string[]>(request, 'favorites_list', {
          profileId: profile.id,
          kind: 'iptv',
        })) ?? [];
      const broadcast =
        (await ipcCall<string[]>(request, 'favorites_list', {
          profileId: profile.id,
          kind: 'broadcast',
        })) ?? [];
      if (stars.length + broadcast.length > 0) {
        lineupProfile = profile.id;
        break;
      }
    }
    if (lineupProfile !== null) {
      await page.addInitScript((id: number) => {
        localStorage.setItem('active_profile_id', String(id));
      }, lineupProfile);
    }

    await page.goto('/iptv');
    await expect.poll(() => rows.count(), { timeout: 45_000 }).toBeGreaterThan(0);
    if (!(await inLineup())) {
      // The mode tabs live in the filters panel, which starts collapsed.
      await page.getByRole('button', { name: 'Show or hide filters' }).click({ timeout: 15_000 });
      await page.getByRole('button', { name: /My Lineup/ }).click({ timeout: 15_000 });
      await expect.poll(inLineup, { timeout: 30_000 }).toBe(true);
    }

    const total = await rows.count();
    // The sweep is length-proportional, so its budget is too — but it stays
    // BOUNDED: a station that never answers costs its own budget, and a broken
    // selector fails this run instead of hanging it.
    test.setTimeout(
      Math.max(120_000, Math.min(total, LIMIT) * (PLAY_SECS + 10) * 1000 + 60_000),
    );
    const title = await page.title();
    const health = await ipcCall<{ sessions?: { id: string; kind?: string }[] }>(
      request,
      'media_health',
      {},
    );
    const liveSessions = health?.sessions?.length ?? 0;

    const results: StationResult[] = [];
    /** Rows this run was asked to consider (a filter may drop the rest). */
    let offered = 0;
    let attempted = 0;

    for (let i = 0; i < total; i++) {
      if (attempted >= LIMIT) {
        break;
      }
      const row = rows.nth(i);
      const cell = row.locator('td.epg-sticky-channel').first();
      const aria = (await cell.getAttribute('aria-label')) ?? '';
      const name = aria.replace(/^Channel\s+/, '').trim() || `station ${i + 1}`;
      // The lineup row carries its delivery path, which is how an OTA star is
      // told apart from an internet one without guessing from the name.
      const sourceLabel =
        (await cell.locator('[role="img"]').first().getAttribute('aria-label')) ?? '';
      const ota = /^OTA\b/.test(sourceLabel.trim());

      if (ONLY && !name.toLowerCase().includes(ONLY)) {
        continue;
      }
      offered += 1;
      if (ota && !INCLUDE_OTA) {
        results.push(skippedStation(i, name, ota, 'over-the-air — set LINEUP_INCLUDE_BROADCAST=1 to tune it'));
        continue;
      }
      if (ota && liveSessions > 0) {
        results.push(
          skippedStation(
            i,
            name,
            ota,
            `${liveSessions} live session(s) running — not spending the tuner mid-capture`,
          ),
        );
        continue;
      }

      const notes = await cell
        .locator('span[title]')
        .evaluateAll((els) =>
          els
            .map((el) => (el.getAttribute('title') ?? '').trim())
            .filter((t) => t.length > 0)
            .slice(0, 6),
        );

      attempted += 1;
      const t0 = Date.now();
      const ipcMark = ipc.length;
      const conMark = consoleLines.length;
      const netMark = netFailures.length;
      const errMark = pageErrors.length;

      await page.evaluate(() => (window as unknown as { __lineupProbe?: { reset(): void } }).__lineupProbe?.reset());
      // The cell's CENTRE is the ⓘ button ("About this channel" opens the
      // Wikipedia card), so a default click tunes nothing and the sweep reads
      // every station as never-opened with zero IPC. Press the badge end
      // instead: it bubbles to the cell's own `onChannelLogoClick`.
      await cell.click({ position: { x: 8, y: 8 } });

      // Wait for the player, then sample until the budget is spent or the
      // question is answered (both tracks buffered AND a second has played).
      // A station the app refuses (no stream URL, no mapping) never opens the
      // player at all, so waiting out the whole budget would teach nothing.
      const opened = await page
        .locator('#iptvPlayerShell video')
        .waitFor({ state: 'attached', timeout: 5_000 })
        .then(() => true)
        .catch(() => false);

      const samples: Sample[] = [];
      const deadline = t0 + PLAY_SECS * 1000;
      if (!opened) {
        const refused = await readSample(page).catch(() => null);
        if (refused) {
          samples.push(refused);
        }
      }
      while (opened && Date.now() < deadline) {
        const s = await readSample(page).catch(() => null);
        if (s) {
          samples.push(s);
          const presence = presenceOf(s);
          const playedFor = playedSeconds(samples);
          if (presence.picture && presence.sound && playedFor > 1) {
            break;
          }
          if (s.error && !s.converting) {
            break; // the app has given up; more waiting teaches nothing
          }
        }
        await page.waitForTimeout(400);
      }

      const playedSecondsTotal = (Date.now() - t0) / 1000;
      const last = samples[samples.length - 1] ?? null;

      // Close the player the way a viewer does, then let the shell's teardown
      // (and its stop command) land before the next station starts.
      await page
        .getByRole('button', { name: 'Exit the player' })
        .click({ timeout: 3_000 })
        .catch(() => page.keyboard.press('Escape').catch(() => undefined));
      await page
        .locator('#iptvPlayerShell')
        .waitFor({ state: 'detached', timeout: 8_000 })
        .catch(() => undefined);
      await page.waitForTimeout(200);

      const ipcSlice = ipc.slice(ipcMark);
      const sessionId =
        ipcSlice
          .filter((c) => c.cmd === 'iptv_ts_start' || c.cmd === 'iptv_live_start')
          .map((c) => extractSessionId(c.result))
          .find((id): id is string => !!id) ?? null;

      const presence = last ? presenceOf(last) : { picture: false, sound: false };
      const maxWidth = Math.max(0, ...samples.map((s) => s.videoWidth));
      const maxHeight = Math.max(0, ...samples.map((s) => s.videoHeight));

      const errorText = (last?.error ?? '').trim();
      let verdict: Verdict;
      if (!opened) {
        verdict = /no stream url/i.test(errorText) ? 'no-stream' : 'not-opened';
      } else if (presence.picture && presence.sound) {
        verdict = 'ok';
      } else if (presence.picture) {
        verdict = 'silent';
      } else if (presence.sound) {
        verdict = 'black';
      } else {
        verdict = 'dead';
      }

      results.push({
        index: i,
        name,
        ota,
        attempted: true,
        verdict,
        seconds: Number(playedSecondsTotal.toFixed(1)),
        reason: verdict === 'ok' ? null : failureReason(verdict, last, presence),
        picture: presence.picture,
        sound: presence.sound,
        mse: last?.buffers ?? [],
        detail: {
          width: maxWidth,
          height: maxHeight,
          frames: Math.max(0, ...samples.map((s) => s.frames)),
          dropped: Math.max(0, ...samples.map((s) => s.dropped)),
          currentTime: Number((last?.currentTime ?? 0).toFixed(1)),
          playedFor: Number(playedSeconds(samples).toFixed(1)),
          readyState: last?.readyState ?? -1,
          decodedAudioBytes: last?.decodedAudioBytes ?? null,
          audioTracks: last?.audioTracks ?? null,
          muted: last?.muted ?? false,
          volume: last?.volume ?? 0,
          bufferedEnd: Number((last?.bufferedEnd ?? 0).toFixed(1)),
          converting: samples.find((s) => !!s.converting)?.converting ?? null,
        },
        notes,
        ipc: ipcSlice.filter((c) => /(iptv_ts_start|iptv_live_start|media_stop|media_health|iptv_stream_codecs|tuner_playlist)/.test(c.cmd)),
        network: netFailures.slice(netMark).map((n) => n.text).slice(0, 8),
        console: consoleLines.slice(conMark).map((c) => `${c.type}: ${c.text}`).slice(0, 12),
        pageErrors: pageErrors.slice(errMark).map((e) => e.text).slice(0, 8),
        sessionId,
      });

      console.log(`[lineup] ${verdict.padEnd(10)} ${summarize(results[results.length - 1])}`);
    }

    // ── No strand: every transcode this sweep started must be gone ─────────
    const after = await ipcCall<{ sessions?: { id: string; kind?: string }[] }>(
      request,
      'media_health',
      {},
    );
    const alive = new Set((after?.sessions ?? []).map((s) => s.id));
    const leaked = results
      .filter((r) => r.sessionId && alive.has(r.sessionId))
      .map((r) => `${r.name} (${r.sessionId})`);

    // ── The report ─────────────────────────────────────────────────────────
    const summary = {
      stations: total,
      filteredOut: Math.max(0, total - offered),
      attempted,
      ok: results.filter((r) => r.verdict === 'ok').length,
      silent: results.filter((r) => r.verdict === 'silent').length,
      black: results.filter((r) => r.verdict === 'black').length,
      dead: results.filter((r) => r.verdict === 'dead').length,
      notOpened: results.filter((r) => r.verdict === 'not-opened').length,
      noStream: results.filter((r) => r.verdict === 'no-stream').length,
      skipped: results.filter((r) => r.verdict === 'skipped').length,
      leakedSessions: leaked.length,
    };

    const doc = {
      atMs: Date.now(),
      at: new Date().toISOString(),
      pageTitle: title,
      baseURL: page.url().replace(/\/iptv.*$/, ''),
      playSeconds: PLAY_SECS,
      strict: STRICT,
      includeBroadcast: INCLUDE_OTA,
      summary,
      stations: results,
      leakedSessions: leaked,
    };
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, `${JSON.stringify(doc, null, 2)}\n`);

    console.log('');
    for (const r of results) {
      console.log(`[lineup] ${r.verdict.padEnd(10)} ${summarize(r)}`);
    }
    console.log(
      `\n[lineup] ${summary.attempted} played · ${summary.ok} picture+sound · ` +
        `${summary.silent} picture-only · ${summary.black} sound-only · ${summary.dead} dead · ` +
        `${summary.notOpened} never opened · ${summary.noStream} no stream · ${summary.skipped} skipped`,
    );
    console.log(`[lineup] report: ${REPORT_PATH}`);

    // Structural invariants: the sweep looked at the whole lineup it was asked
    // to, and it left no transcode running behind it.
    expect(attempted, 'stations attempted').toBe(Math.min(offered, LIMIT));
    expect(leaked, 'transcode sessions the sweep left running').toEqual([]);
    if (STRICT) {
      const bad = results.filter((r) => r.attempted && r.verdict !== 'ok');
      expect(
        bad.map((r) => `${r.name}: ${r.verdict} — ${r.reason ?? ''}`),
        'stations that did not show a picture with sound',
      ).toEqual([]);
    }
  });
});

/** A station the sweep deliberately did not play (kept in the report so the
 *  totals add up to the lineup the user has). */
function skippedStation(index: number, name: string, ota: boolean, reason: string): StationResult {
  return {
    index,
    name,
    ota,
    attempted: false,
    verdict: 'skipped',
    seconds: 0,
    reason,
    picture: false,
    sound: false,
    mse: [],
    detail: {
      width: 0,
      height: 0,
      frames: 0,
      dropped: 0,
      currentTime: 0,
      playedFor: 0,
      readyState: -1,
      decodedAudioBytes: null,
      audioTracks: null,
      muted: false,
      volume: 0,
      bufferedEnd: 0,
      converting: null,
    },
    notes: [],
    ipc: [],
    network: [],
    console: [],
    pageErrors: [],
    sessionId: null,
  };
}

/** One sample of the player: what MSE was fed, and what the element did with it. */
function readSample(page: Page): Promise<Sample> {
  return page.evaluate(() => {
    const probe = (window as unknown as { __lineupProbe?: { buffers: MseBuffer[] } }).__lineupProbe;
    const v = document.querySelector('video') as HTMLVideoElement | null;
    const alerts = Array.from(document.querySelectorAll('[role="alert"]')) as HTMLElement[];
    const banner =
      alerts
        // The banner carries its own dismiss button; its ✕ is not the message.
        .map((el) => {
          const copy = el.cloneNode(true) as HTMLElement;
          copy.querySelectorAll('button').forEach((b) => b.remove());
          return (copy.textContent ?? '').trim();
        })
        .find((t) => t.length > 0) ?? null;
    const spinner = document.querySelector(
      '[aria-live="polite"][aria-label^="Converting"], [aria-live="polite"][aria-label="Starting live stream…"]',
    ) as HTMLElement | null;
    const spinnerLabel = (spinner?.getAttribute('aria-label') ?? '').toLowerCase();
    const quality = (
      v as unknown as { getVideoPlaybackQuality?: () => { totalVideoFrames: number; droppedVideoFrames: number } }
    )?.getVideoPlaybackQuality?.();
    let bufferedEnd = 0;
    if (v && v.buffered && v.buffered.length) {
      bufferedEnd = v.buffered.end(v.buffered.length - 1);
    }
    return {
      atMs: Date.now(),
      buffers: (probe?.buffers ?? []).map((b) => ({ mime: b.mime, bytes: b.bytes, appends: b.appends })),
      readyState: v?.readyState ?? -1,
      networkState: v?.networkState ?? -1,
      paused: v?.paused ?? true,
      currentTime: v?.currentTime ?? 0,
      duration: v && Number.isFinite(v.duration) ? v.duration : -1,
      videoWidth: v?.videoWidth ?? 0,
      videoHeight: v?.videoHeight ?? 0,
      decodedAudioBytes:
        typeof (v as unknown as { webkitAudioDecodedByteCount?: number })?.webkitAudioDecodedByteCount === 'number'
          ? ((v as unknown as { webkitAudioDecodedByteCount: number }).webkitAudioDecodedByteCount)
          : null,
      audioTracks: v?.audioTracks ? v.audioTracks.length : null,
      frames: quality?.totalVideoFrames ?? 0,
      dropped: quality?.droppedVideoFrames ?? 0,
      bufferedEnd,
      error: banner,
      converting: spinnerLabel.includes('video')
        ? 'video'
        : spinnerLabel.includes('audio')
          ? 'audio'
          : spinner
            ? 'starting'
            : null,
      muted: v?.muted ?? false,
      volume: v?.volume ?? 0,
    };
  });
}

/**
 * Picture and sound, from measured bytes.
 *
 * Picture needs a VIDEO-coded buffer with bytes AND a decoded frame size: a
 * buffered fragment alone can sit behind a black element, which is exactly the
 * MPEG-2 case this app converts.
 *
 * Sound is an AUDIO-coded buffer with bytes, or Chromium's decoded-audio
 * counter. Counting only the mime would call an AC-3 mux "sound" when hls.js
 * handed the element a track the engine then refuses to decode.
 */
function presenceOf(s: Sample): { picture: boolean; sound: boolean } {
  let audioBytes = 0;
  let videoBytes = 0;
  for (const b of s.buffers) {
    if (AUDIO_CODEC.test(b.mime)) {
      audioBytes += b.bytes;
    }
    if (VIDEO_CODEC.test(b.mime)) {
      videoBytes += b.bytes;
    }
  }
  const picture = videoBytes > 0 && s.videoWidth > 0 && s.videoHeight > 0;
  const sound = audioBytes > 0 || (s.decodedAudioBytes ?? 0) > 0;
  return { picture, sound };
}

/** How long the element has actually been playing across the samples. */
function playedSeconds(samples: Sample[]): number {
  const first = samples.find((s) => s.currentTime > 0);
  const last = samples[samples.length - 1];
  if (!first || !last) {
    return 0;
  }
  return Math.max(0, last.currentTime - first.currentTime);
}

/** The cause, in the app's own terms, for a channel that did not play. */
function failureReason(
  verdict: Verdict,
  last: Sample | null,
  presence: { picture: boolean; sound: boolean },
): string {
  const mimes = (last?.buffers ?? []).map((b) => b.mime).join(' ');
  if (last?.error) {
    return last.error;
  }
  if (verdict === 'silent') {
    return mimes
      ? `MSE was fed ${mimes} — no audio track survived`
      : 'the picture played but no audio bytes were decoded';
  }
  if (verdict === 'black') {
    return mimes
      ? `MSE was fed ${mimes} — no video track survived (the engine cannot decode this codec)`
      : 'sound played with no picture';
  }
  if (!presence.picture && !presence.sound) {
    return mimes
      ? `nothing decoded from ${mimes}`
      : 'no media was appended — the stream never delivered a parseable segment';
  }
  return 'did not start';
}

/** A shell session id comes back as the IPC body; a JSON string is unwrapped. */
function extractSessionId(body: string): string | null {
  const text = body.trim();
  if (!text) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'string') {
      return parsed.length > 0 ? parsed : null;
    }
    if (parsed && typeof parsed === 'object') {
      const id = (parsed as { id?: unknown }).id;
      return typeof id === 'string' && id.length > 0 ? id : null;
    }
  } catch {
    // Not JSON: the body is the raw id text.
    if (!/[{}[\]]/.test(text) && text.length < 120) {
      return text;
    }
  }
  return null;
}

async function ipcCall<T>(
  request: import('@playwright/test').APIRequestContext,
  cmd: string,
  data: Record<string, unknown>,
): Promise<T | null> {
  try {
    const res = await request.post(`/__lan/ipc/${cmd}`, { data });
    if (!res.ok()) {
      return null;
    }
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** One line per station: what played, in numbers, with the evidence behind it. */
function summarize(r: StationResult): string {
  if (r.verdict === 'skipped') {
    return `${r.name} — skipped: ${r.reason}`;
  }
  const mse = r.mse.length
    ? r.mse.map((b) => `${b.mime} ${Math.round(b.bytes / 1024)} KiB`).join(' + ')
    : 'no MSE buffer';
  const played = `t=${r.detail.currentTime}s (+${r.detail.playedFor}s) rs=${r.detail.readyState}`;
  const size = r.detail.width ? `${r.detail.width}x${r.detail.height}` : 'no picture';
  const audio = r.detail.decodedAudioBytes === null ? 'audio ?' : `audio ${r.detail.decodedAudioBytes} B`;
  const head = `${r.name.padEnd(26)} ${size} ${played} ${audio} · ${r.seconds}s`;
  return r.verdict === 'ok' ? `${head} · ${mse}` : `${head} · ${mse} · ${r.reason ?? ''}`;
}
