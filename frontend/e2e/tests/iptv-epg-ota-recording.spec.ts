import { test, expect } from '../fixtures/test';
import { mockApiDefaults, mockJson, PUBLIC_API } from '../fixtures/mock-api';

/**
 * EPG-scheduled OTA recording — the full DVR contract, hermetic:
 *
 *   guide "Record This Show" → scheduler wake → native engine
 *   → iptv_timeshift_start MUST carry the atsc:// URL resolved through the
 *   station mapping (broadcast rows carry no streamUrl of their own) → the
 *   scheduled-recordings library row flips scheduled → recording → completed
 *   on media://finished, with the saved file name attached.
 *
 * This pins the two real-device regressions behind one contract:
 *   1. "This channel has no stream URL to record" — the record path must use
 *      the same mapping fallback as playback, not the raw streamUrl field.
 *   2. The recording must ride the OTA DVR pipeline (iptv_timeshift_start,
 *      which routes atsc:// URLs through the tuner in Rust), never a browser
 *      WebCodecs capture of an unreachable URL.
 *
 * The Tauri bridge is simulated by injecting a `__TAURI_INTERNALS__` stub via
 * addInitScript; in the shell every Angular HTTP call routes through
 * `plugin:http|fetch*` invokes, so the stub answers those too (the chunking
 * protocol is the one iptv-viewer-ota.spec proved out: each read carries a
 * trailing 0 byte, a lone trailing 1 closes the stream).
 */

const now = Date.now();
// Full ISO with Z — parseUtc() is a bare new Date(str), so a Z-less string
// would be read as LOCAL wall time and land outside the guide's 4-hour
// window (and poison the scheduler's epoch math on non-UTC machines).
const utcIso = (t: number) => new Date(t).toISOString();

const BROADCAST_CHANNEL = {
  stationId: 'KAET83.us@SD',
  channelName: 'Arizona PBS (KAET-DT3)',
  channelNumber: '8.3',
  logoUrl: '',
  // Broadcast rows built from the SD guide/mappings carry NO CDN URL — the
  // play/record URL comes from the station mapping.
  streamUrl: '',
  epg: [
    {
      id: 42,
      stationId: 'KAET83.us@SD',
      // Already on air: the scheduler must start the capture immediately.
      start_time: utcIso(now - 60 * 1000),
      end_time: utcIso(now + 30 * 60 * 1000),
      title: 'Desert Skies',
      episodeTitle: 'The Monsoon',
      description: 'Airing now.',
      category: 'Documentary',
    },
  ],
};

/** Legacy jar URL — the exact shape found in real thedorey.db station_mappings. */
const LEGACY_JAR_URL = 'http://127.0.0.1:8081/client-api/iptv/atsc/15/1';
/** What iptv_timeshift_start must receive after normalization. */
const CANONICAL_ATSC_URL = 'atsc://rf=15;program=1';

const SESSION_ID = 'native-session-1';

const INIT_SHELL_STUB = `
  (() => {
    const calls = [];
    const fetchedUrls = [];
    const finishedHandlers = [];
    const json = (obj, status = 200) => ({
      status,
      statusText: 'OK',
      url: 'stub://local',
      headers: [['content-type', 'application/json']],
      bodyText: JSON.stringify(obj),
    });
    const respondHttp = (clientConfig) => {
      const url = String(clientConfig.url || '');
      fetchedUrls.push(url);
      if (url.includes('/api/config')) return json({});
      if (url.includes('/health')) return json({ status: 'ok' });
      if (url.includes('/broadcast-channels/mapped-epg')) return json([${JSON.stringify(BROADCAST_CHANNEL)}]);
      if (url.includes('/iptv/channels/epg-timeline')) return json([]);
      if (url.includes('/epg/artwork')) return json([]);
      if (/favorites|feeds|podcasts|radio|weather|missing|alerts/.test(url)) return json([]);
      return json({});
    };
    let rid = 1;
    const pending = new Map();
    const bodyReads = new Map();
    let dvrSchedules = [];
    let dvrSeries = [];
    const invoke = (cmd, args = {}) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'plugin:http|fetch': {
          const id = rid++;
          pending.set(id, respondHttp(args.clientConfig || {}));
          return Promise.resolve(id);
        }
        case 'plugin:http|fetch_send': {
          const rec = pending.get(args.rid) || json({}, 500);
          const bodyRid = rid++;
          pending.set(bodyRid, rec);
          return Promise.resolve({
            status: rec.status,
            statusText: rec.statusText,
            url: rec.url,
            headers: rec.headers,
            rid: bodyRid,
          });
        }
        case 'plugin:http|fetch_read_body': {
          const reads = (bodyReads.get(args.rid) ?? 0) + 1;
          bodyReads.set(args.rid, reads);
          if (reads === 1) {
            const rec = pending.get(args.rid) || { bodyText: '' };
            const bytes = new TextEncoder().encode(rec.bodyText);
            const out = new Uint8Array(bytes.length + 1);
            out.set(bytes, 0);
            out[bytes.length] = 0;
            return Promise.resolve(out);
          }
          return Promise.resolve(new Uint8Array([1]));
        }
        case 'plugin:http|fetch_cancel':
        case 'plugin:http|fetch_cancel_body':
          return Promise.resolve();
        case 'plugin:event|listen': {
          if (String(args.event || '') === 'media://finished') {
            finishedHandlers.push(args.handler);
          }
          return Promise.resolve(1);
        }
        case 'station_mappings_list':
          return Promise.resolve([
            {
              scanned_channel_id: 'rf15-program1',
              station_id: ${JSON.stringify(BROADCAST_CHANNEL.stationId)},
              channel_url: ${JSON.stringify(LEGACY_JAR_URL)},
              channel_name: ${JSON.stringify(BROADCAST_CHANNEL.channelName)},
              confidence: 'manual',
              created_at_ms: 1_700_000_000_000,
            },
          ]);
        case 'favorites_list':
          return Promise.resolve(args.kind === 'broadcast'
            ? [{
                kind: 'broadcast',
                station_id: ${JSON.stringify(BROADCAST_CHANNEL.stationId)},
                name: ${JSON.stringify(BROADCAST_CHANNEL.channelName)},
                added_at_ms: 1_700_000_000_000,
              }]
            : []);
        case 'sd_epg_status':
          return Promise.resolve({
            available: true,
            dbPath: '/tmp/SchedulesDirect.DB',
            lineups: [{ lineup: 'USA-OTA-85345', name: 'Local OTA', transport: 'Antenna', channelCount: 1 }],
            stations: 1,
            lastDay: new Date().toISOString().slice(0, 10),
            lastDownloaded: new Date().toISOString(),
            ageDays: 0,
            error: null,
          });
        case 'sd_epg_stations':
          return Promise.resolve([{
            stationId: ${JSON.stringify(BROADCAST_CHANNEL.stationId)},
            callsign: 'KAET',
            displayName: 'KAET (KAET-DT3)',
            affiliate: ${JSON.stringify(BROADCAST_CHANNEL.channelName)},
            logoUrl: null,
            channum: '8.3',
            atscMajor: 8,
            atscMinor: 3,
            uhfVhf: 8,
            ota: true,
            scheduleRows: 1,
          }]);
        case 'sd_epg_fetch':
          return Promise.resolve({
            lineup: 'USA-OTA-85345',
            nowUtcSeconds: Math.floor(Date.now() / 1000),
            channels: [{
              vchannel: '8.3',
              shortName: 'KAET',
              stationId: ${JSON.stringify(BROADCAST_CHANNEL.stationId)},
              displayName: 'KAET (KAET-DT3)',
              events: [{
                title: ${JSON.stringify(BROADCAST_CHANNEL.epg[0].title)},
                description: 'Airing now.',
                rating: null,
                startOffsetSeconds: -60,
                endOffsetSeconds: 1800,
                programId: 'EP42',
              }],
            }],
          });
        // Stateful in-memory dvr store: pins the schedule-through-the-Tauri-
        // app contract (schedule → list reflects the row, status flips are
        // visible). Same shapes as the Rust commands.
        case 'dvr_schedules_list':
          return Promise.resolve(dvrSchedules.map((s) => s));
        case 'dvr_schedule_create': {
          const s = args.schedule || {};
          const existing = dvrSchedules.find((r) => r.id === s.id);
          if (existing) {
            // Mirror the Rust UPSERT: ON CONFLICT(id) DO UPDATE all fields,
            // so status flips (scheduled → recording → completed) stick.
            Object.assign(existing, s);
            return Promise.resolve(true);
          }
          if (dvrSchedules.some((r) => r.station_id === s.station_id && r.program_id === s.program_id
            && r.start_time_ms === s.start_time_ms && r.status !== 'cancelled')) {
            return Promise.resolve(false); // duplicate airing, different id
          }
          dvrSchedules.push(s);
          return Promise.resolve(true);
        }
        case 'dvr_schedule_set_status': {
          const row = dvrSchedules.find((r) => r.id === args.id);
          if (row) { row.status = args.status; row.error = args.error ?? null; }
          return Promise.resolve();
        }
        case 'dvr_schedule_delete':
          dvrSchedules = dvrSchedules.filter((r) => r.id !== args.id);
          return Promise.resolve();
        case 'dvr_series_list':
          return Promise.resolve(dvrSeries);
        case 'dvr_series_enable': {
          if (!dvrSeries.some((r) => r.key === args.key)) {
            dvrSeries.push({ key: args.key, station_id: args.stationId, show_title: args.showTitle, enabled: true, created_at_ms: Date.now() });
          }
          return Promise.resolve();
        }
        case 'dvr_series_set_enabled': {
          const rule = dvrSeries.find((r) => r.key === args.key);
          if (rule) { rule.enabled = !!args.enabled; }
          return Promise.resolve();
        }
        case 'dvr_series_delete':
          dvrSeries = dvrSeries.filter((r) => r.key !== args.key);
          return Promise.resolve();
        case 'media_health':
          return Promise.resolve({ sessions: [], dongle: 'absent', tuners: 1, storeOk: true });
        case 'dvr_schedule_stop_capture': {
          // Mirror the Rust command: stop the engine capture for this row;
          // the watcher finalizes the row (completed with the partial file).
          const sessionId = engineSessionBySchedule.get(args.id);
          if (!sessionId) { return Promise.resolve(false); }
          engineSessionBySchedule.delete(args.id);
          const row = dvrSchedules.find((r) => r.id === args.id);
          if (row) {
            row.status = 'completed';
            row.error = null;
          }
          const finPayload = {
            session_id: sessionId,
            kind: 'iptv',
            title: row ? [row.show_title, row.channel_name].filter(Boolean).join('__') : '',
            channel: row ? row.channel_name : '',
            file_path: row ? 'partial-' + args.id + '.mp4' : '',
            file_name: row ? 'partial-' + args.id + '.mp4' : null,
            size_bytes: 0,
            duration_seconds: 0,
            success: true,
            error: null,
          };
          for (const h of finishedHandlers) {
            h({ event: 'media://finished', id: 1, payload: finPayload });
          }
          return Promise.resolve(true);
        }
        case 'iptv_timeshift_start':
          return Promise.resolve(${JSON.stringify(SESSION_ID)});
        case 'media_session_alive':
          return Promise.resolve(true);
        case 'recordings_list':
          return Promise.resolve([]);
        default:
          return Promise.resolve(null);
      }
    };
    const w = window;
    // Same stub shape as iptv-viewer-ota.spec: __TAURI_INTERNALS__ only —
    // platform detection falls back to the (Linux) webview UA, which marks
    // the shell desktop. Injecting __TAURI_PLATFORM__ here wedged the page
    // after the first media event (exact mechanism unknown; the UA path is
    // what every other shell spec runs, so match it).
    w.__TAURI_INTERNALS__ = { invoke, transformCallback: (cb) => cb };

    // ---- DVR engine emulation (the Rust DvrEngine role) ----
    // Store-first: the webview only writes schedule rows; the shell's
    // engine polls the store and starts native captures at window start,
    // finalizing rows from its capture watcher (media.rs). Under the stub
    // there is no Rust, so the engine contract is emulated here: due rows
    // (on-air, one capture at a time) are marked 'recording' and start a
    // capture with the exact args the engine passes — the
    // iptv_timeshift_start call the tests assert on. Captures end via
    // emitFinished (injected media://finished), which also finalizes the
    // row the way the real watcher does (status + file_path in the store).
    const engineSessionBySchedule = new Map();
    let engineSessionSeq = 0;
    const engineTick = () => {
      if (engineSessionBySchedule.size > 0) { return; } // serial, like the real engine
      const nowMs = Date.now();
      const due = dvrSchedules.find((r) => r.status === 'scheduled'
        && r.start_time_ms <= nowMs && r.end_time_ms > nowMs + 5000);
      if (!due) { return; }
      due.status = 'recording';
      due.error = null;
      engineSessionBySchedule.set(due.id, 'native-session-' + (++engineSessionSeq));
      // Same call the engine's start_due makes (sessions().start_timeshift
      // with show__channel title hint) — recorded so the tests can assert it.
      calls.push({
        cmd: 'iptv_timeshift_start',
        args: {
          streamUrl: due.stream_url,
          channelName: due.channel_name,
          title: [due.show_title, due.channel_name].filter(Boolean).join('__'),
        },
      });
    };
    setInterval(engineTick, 500);

    w.__shellStub = {
      calls,
      fetchedUrls,
      listSchedules: () => dvrSchedules.map((s) => ({ ...s })),
      // Another device's / a series rule's row, written straight to the store
      // (the scheduler only ever reads it back through dvr_schedules_list).
      addSchedule: (row) => { dvrSchedules.push(row); },
      emitFinished: (payload) => {
        // The shell's capture watcher finalizes the schedule row in the
        // store when its capture ends — mirror that (dvr_complete shape:
        // status, full file_path, error) BEFORE the webview effect runs.
        let finishedId = null;
        for (const [scheduleId, sessionId] of engineSessionBySchedule) {
          if (sessionId === payload.session_id) { finishedId = scheduleId; }
        }
        if (finishedId) {
          engineSessionBySchedule.delete(finishedId);
          const row = dvrSchedules.find((r) => r.id === finishedId);
          if (row) {
            row.status = payload.success ? 'completed' : 'failed';
            row.file_path = payload.file_path ?? payload.file_name ?? null;
            row.error = payload.error ?? null;
          }
        }
        for (const h of finishedHandlers) {
          h({ event: 'media://finished', id: 1, payload });
        }
      },
    };
    window.localStorage.setItem(
      'iptv_favorites',
      JSON.stringify([${JSON.stringify(BROADCAST_CHANNEL.stationId)}]),
    );
  })();
`;

async function shellCalls(page: import('@playwright/test').Page): Promise<Array<{ cmd: string; args: Record<string, unknown> }>> {
  return page.evaluate(() => (window as unknown as { __shellStub: { calls: unknown[] } }).__shellStub.calls as Array<{ cmd: string; args: Record<string, unknown> }>);
}

/** Wait until the scheduler has invoked the native capture, then return it. */
async function waitForTimeshiftStart(page: import('@playwright/test').Page): Promise<{ cmd: string; args: Record<string, unknown> }> {
  await expect
    .poll(async () => {
      const calls = await shellCalls(page);
      return calls.some((c) => c.cmd === 'iptv_timeshift_start');
    }, { timeout: 20_000, intervals: [250, 500, 1000] })
    .toBe(true);
  const calls = await shellCalls(page);
  return calls.find((c) => c.cmd === 'iptv_timeshift_start')!;
}

/** The show-details modal auto-closes 1.2s after scheduling; the header
 *  buttons are unusable until its full-screen overlay is gone. */
async function waitModalsClosed(page: import('@playwright/test').Page): Promise<void> {
  await expect(page.locator('.iptv-modal-overlay')).toHaveCount(0, { timeout: 10_000 });
}

/** Open the scheduled-recordings modal and return the row <li> for the show. */
async function openRecordingsRow(page: import('@playwright/test').Page, title: string) {
  // The header's panel toggle is labelled "Show or hide filters" (the old
  // "Toggle filters panel" name made every test in this file hang on it).
  await page.getByRole('button', { name: 'Show or hide filters' }).click();
  await page.getByRole('button', { name: 'Scheduled Recordings' }).click();
  const overlay = page.locator('.iptv-modal-overlay');
  await expect(overlay).toBeVisible();
  // Rows carry "Station: <id>" — the Recent-activity notification <li>s also
  // contain the title and must not match.
  return overlay.locator('li').filter({ hasText: 'Station:' }).filter({ hasText: title });
}

async function openGuideWithShow(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/iptv');
  // The show block carries role=button with aria-label "Show details for <title>".
  const showBlock = page.getByRole('button', {
    name: `Show details for ${BROADCAST_CHANNEL.epg[0].title}`,
  });
  await expect(showBlock).toBeVisible({ timeout: 20_000 });
  await showBlock.click();
  await expect(page.getByRole('button', { name: 'Record This Show' })).toBeVisible();
}

test.describe('EPG-scheduled OTA recording (native DVR path)', () => {
  test.beforeEach(async ({ page }) => {
    // The DVR guide flow drives the desktop grid's show-details button.
    test.skip((page.viewportSize()?.width ?? 0) <= 1024, 'Desktop guide grid only');
    await mockApiDefaults(page);
    // Broadcast rows come ONLY from /broadcast-channels/mapped-epg (answered
    // by the shell stub above). Mocking the plain epg-timeline endpoint too
    // lists the same station twice in the combined lineup view.
    await mockJson(page, `${PUBLIC_API}/epg/artwork/**`, []);
    await page.addInitScript(INIT_SHELL_STUB);
  });

  test('scheduling an on-air OTA show starts a native capture with the mapped atsc:// URL', async ({ page }) => {
    test.setTimeout(60_000);
    await openGuideWithShow(page);

    await page.getByRole('button', { name: 'Record This Show' }).click();
    await expect(page.getByText('Scheduled!')).toBeVisible({ timeout: 15_000 });

    // The native engine must have been invoked with the RESOLVED URL — the
    // mapping's legacy jar URL normalized to atsc:// — plus the title hint
    // that names the capture file like an EPG recording.
    const start = await waitForTimeshiftStart(page);
    expect(start.args).toEqual({
      streamUrl: CANONICAL_ATSC_URL,
      channelName: BROADCAST_CHANNEL.channelName,
      title: `${BROADCAST_CHANNEL.epg[0].title}__${BROADCAST_CHANNEL.channelName}`,
    });

    // No browser WebCodecs capture may ride along in the shell — the native
    // path owns the recording.
    const calls = await shellCalls(page);
    expect(calls.some((c) => c.cmd === 'tuner_live_start')).toBe(false);

    // The schedule itself went through the Tauri app: a dvr_schedule_create
    // invoke must precede the capture, and the row it wrote (status
    // 'recording') must come back from dvr_schedules_list — the store is
    // the source the schedule list renders from.
    const create = calls.find((c) => c.cmd === 'dvr_schedule_create');
    expect(create).toBeTruthy();
    expect(create.args.schedule.stream_url).toBe(CANONICAL_ATSC_URL);
    expect(create.args.schedule.show_title).toBe(BROADCAST_CHANNEL.epg[0].title);
    // The scheduler upserts the same store row as its status advances
    // (scheduled → recording), so the FINAL stored state — not the first
    // create call — is the contract the recordings list renders from.
    await expect
      .poll(async () => {
        const rows = await page.evaluate(() =>
          (window as unknown as { __shellStub: { listSchedules: () => Array<Record<string, unknown>> } }).__shellStub.listSchedules(),
        );
        return rows.find((r) => r.show_title === BROADCAST_CHANNEL.epg[0].title)?.status;
      }, { timeout: 15_000 })
      .toBe('recording');

    // Library row: the scheduled-recordings modal must list the show as
    // actively recording.
    await waitModalsClosed(page);
    const row = await openRecordingsRow(page, BROADCAST_CHANNEL.epg[0].title);
    await expect(row).toBeVisible();
    await expect(row.getByText('recording', { exact: true })).toBeVisible();
  });

  test('media://finished completes the library row with the saved file name', async ({ page }) => {
    test.setTimeout(60_000);
    page.on('crash', () => console.log('PAGE CRASHED'));
    await openGuideWithShow(page);

    await page.getByRole('button', { name: 'Record This Show' }).click();
    const start = await waitForTimeshiftStart(page);
    expect(start.args.streamUrl).toBe(CANONICAL_ATSC_URL);

    // The shell's capture ends (real flow: user stop or session teardown) and
    // Rust emits media://finished for the session the scheduler tracks.
    const fileName = `${BROADCAST_CHANNEL.epg[0].title}__${BROADCAST_CHANNEL.channelName}_20261007_1200.mp4`;
    await page.evaluate((payload) => {
      (window as unknown as { __shellStub: { emitFinished: (p: unknown) => void } }).__shellStub.emitFinished(payload);
    }, {
      session_id: SESSION_ID,
      kind: 'iptv',
      title: `${BROADCAST_CHANNEL.epg[0].title}__${BROADCAST_CHANNEL.channelName}`,
      channel: BROADCAST_CHANNEL.channelName,
      file_path: `/home/user/Recordings/${fileName}`,
      file_name: fileName,
      size_bytes: 24_600_000,
      duration_seconds: 1_800,
      success: true,
      error: null,
    });
    console.log('STEP: emitted');

    await waitModalsClosed(page);
    const row = await openRecordingsRow(page, BROADCAST_CHANNEL.epg[0].title);
    await expect(row).toBeVisible();
    // The row must read completed — not failed — with the capture attached.
    await expect(row.getByText('completed', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(row.getByText(`Saved: ${fileName}`)).toBeVisible();
  });

  test('stop & keep partial stops the engine capture and finalizes the row', async ({ page }) => {
    test.setTimeout(60_000);
    await openGuideWithShow(page);

    await page.getByRole('button', { name: 'Record This Show' }).click();
    await waitForTimeshiftStart(page);

    // The user stops the in-flight recording: the store row flips and the
    // STOP must ride the dvr_schedule_stop_capture command (engine-owned
    // captures hold their session id natively — media_stop with an id the
    // webview never learned is impossible).
    await waitModalsClosed(page);
    const row = await openRecordingsRow(page, BROADCAST_CHANNEL.epg[0].title);
    await expect(row.getByRole('button', { name: 'Stop & Keep Partial' })).toBeVisible();
    // cancelScheduledRecording asks for confirmation — accept it (Playwright
    // auto-DISMISSES dialogs by default, which would silently cancel nothing).
    page.once('dialog', (d) => void d.accept());
    await row.getByRole('button', { name: 'Stop & Keep Partial' }).click();

    // The cancel path is async (confirm → scheduler.cancel → invoke), so the
    // command lands a beat after the click resolves — poll for it instead of
    // reading the log once. (Reading immediately recorded NO stop command at
    // all while the flow itself was fine: bench 2026-10-16.)
    await expect
      .poll(
        async () => (await shellCalls(page)).some((c) => c.cmd === 'dvr_schedule_stop_capture'),
        { timeout: 10_000 },
      )
      .toBe(true);
    const calls = await shellCalls(page);
    const stop = calls.find((c) => c.cmd === 'dvr_schedule_stop_capture');
    expect(stop).toBeTruthy();
    // SD guide rows carry no numeric program id, so the row id is built from
    // the synthetic airing (program 0) and its start stamp; compare it with
    // the stored row rather than a fixed fixture timestamp.
    const rows = await page.evaluate(() =>
      (window as unknown as { __shellStub: { listSchedules: () => Array<Record<string, unknown>> } })
        .__shellStub.listSchedules(),
    );
    const scheduled = rows.find((r) => r.show_title === BROADCAST_CHANNEL.epg[0].title);
    expect(scheduled).toBeTruthy();
    expect(stop.args.id).toBe(scheduled!.id);

    // The capture watcher finalizes the row (completed with the partial
    // file) — the stub's stop handler mirrors media.rs; the modal must
    // reflect it rather than a 'failed'/'missed' guess.
    await expect(row.getByText('completed', { exact: true })).toBeVisible({ timeout: 10_000 });
  });

  test('an over-subscribed OTA window warns and offers a cancel per show', async ({ page }) => {
    test.setTimeout(90_000);
    await openGuideWithShow(page);
    await page.getByRole('button', { name: 'Record This Show' }).click();
    await expect(page.getByText('Scheduled!')).toBeVisible({ timeout: 15_000 });
    await waitModalsClosed(page);

    // A second OTA airing on the same evening, overlapping the first. The
    // host reports ONE tuner (the stub's media_health), so exactly one of the
    // two can record — the modal owes the user a choice, not a silent loss.
    const start = Date.now() - 60_000;
    await page.evaluate(
      (row) => (window as unknown as { __shellStub: { addSchedule: (r: unknown) => void } })
        .__shellStub.addSchedule(row),
      {
        id: `KPHO.us@SD:7:${start}`,
        station_id: 'KPHO.us@SD',
        program_id: 7,
        show_title: 'News at Noon',
        episode_title: null,
        description: null,
        channel_name: 'CBS 5',
        stream_url: 'atsc://rf=17;program=1',
        start_time_ms: start,
        end_time_ms: start + 30 * 60 * 1000,
        created_at_ms: start,
        status: 'scheduled',
        series_key: null,
        file_path: null,
        size_bytes: null,
        error: null,
      },
    );

    const row = await openRecordingsRow(page, BROADCAST_CHANNEL.epg[0].title);
    await expect(row).toBeVisible();
    const panel = page.locator('.tuner-conflict-panel');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel).toContainText('only 1 tuner is available');
    // Both overlapping shows sit in the warning, each with its own cancel.
    await expect(panel).toContainText(BROADCAST_CHANNEL.epg[0].title);
    await expect(panel).toContainText('News at Noon');
    await expect(panel.getByRole('button', { name: /^Cancel / })).toHaveCount(2);
    // The rows themselves say why they are in conflict.
    await expect(row).toContainText('OTA recordings overlap');

    // Cancelling one resolves the conflict; nothing is cancelled on the
    // user's behalf without that click.
    page.once('dialog', (d) => void d.accept());
    await panel.getByRole('button', { name: 'Cancel News at Noon' }).click();
    await expect(panel).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('.tuner-conflict-row')).toHaveCount(0);
  });
});
