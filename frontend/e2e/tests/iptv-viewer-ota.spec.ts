import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * Broadcast (OTA) playback routing for legacy station mappings.
 *
 * The retired thedoreyclient jar stored tuner channels as HTTP URLs of its
 * streaming endpoint (http://127.0.0.1:8081/client-api/iptv/atsc/N/P). Rows
 * like that are still present in real desktop databases. The viewer must
 * normalize them to `atsc://rf=N;program=P` and hand them to the shell's
 * native tuner pipeline (tuner_live_start → tuner_playlist_url) instead of
 * streaming the dead localhost URL like an IPTV CDN stream.
 *
 * The guide side is the SD capture now: the public mapped-epg endpoint is
 * retired (`EpgService` returns an empty timeline), so a broadcast station's
 * row and its name come from `sd_epg_fetch` / `sd_epg_stations` for a
 * `<CALLSIGN>.<cc>@SD` mapping. That is the path this spec stubs.
 *
 * The Tauri bridge is simulated by injecting a `__TAURI_INTERNALS__` stub via
 * addInitScript. In the shell every Angular HTTP call routes through the
 * plugin http fetch (`plugin:http|fetch*` invokes), not the browser network
 * stack — so the stub also answers those, keyed by request path.
 */

const STATION_ID = 'KNXV.us@SD';
// The guide row's label is the SD station's brand (`affiliate`), not the
// mapping's scan label: the grid is built from the capture, and the mapping
// only supplies the tuner URL (see `sd-broadcast-channels.ts`).
const BROADCAST_CHANNEL = {
  stationId: STATION_ID,
  channelName: 'ABC',
  channelNumber: '15.1',
  logoUrl: '',
  // Broadcast rows carry no CDN URL — the play URL comes from the mapping.
  streamUrl: '',
};

/** Legacy jar URL — the exact shape found in thedorey.db station_mappings. */
const LEGACY_JAR_URL = 'http://127.0.0.1:8081/client-api/iptv/atsc/15/1';
/** What tuner_live_start must receive after normalization. */
const CANONICAL_ATSC_URL = 'atsc://rf=15;program=1';

const INIT_SHELL_STUB = `
  (() => {
    const calls = [];
    const fetchedUrls = [];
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
      if (/favorites|feeds|podcasts|radio|weather|missing|alerts|epg-timeline|mapped-epg/.test(url)) return json([]);
      return json({});
    };
    let rid = 1;
    const pending = new Map();
    const bodyReads = new Map();
    const invoke = (cmd, args = {}) => {
      calls.push({ cmd, args });
      const nowSec = Math.floor(Date.now() / 1000);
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
          // Mirror the Rust chunking protocol: each pull delivers the chunk
          // with a trailing 0 byte, and a LONE trailing 1 byte closes the
          // stream. The plugin drops the data chunk entirely when the last
          // byte is 1 (it closes without enqueueing), so the end marker must
          // be its own read or the body would arrive empty.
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
        case 'plugin:event|listen':
          return Promise.resolve(1);
        case 'station_mappings_list':
          return Promise.resolve([
            {
              scanned_channel_id: 'rf15-program1',
              station_id: ${JSON.stringify(STATION_ID)},
              channel_url: ${JSON.stringify(LEGACY_JAR_URL)},
              channel_name: 'ABC15 (KNXV-DT1)',
              confidence: 'manual',
              created_at_ms: 1_700_000_000_000,
            },
          ]);
        case 'favorites_list':
          // Native favorites live in SQLite and REPLACE the localStorage seed
          // in restoreFavorites(). Broadcast stars live in their own namespace.
          return Promise.resolve(args.kind === 'broadcast'
            ? [{
                kind: 'broadcast',
                station_id: ${JSON.stringify(STATION_ID)},
                name: ${JSON.stringify(BROADCAST_CHANNEL.channelName)},
                added_at_ms: 1_700_000_000_000,
              }]
            : []);
        case 'iptv_catalog_stations_by_ids':
          // A broadcast id is not in the bundled catalog.
          return Promise.resolve([]);
        case 'iptv_epg_timeline':
          return Promise.resolve([]);
        case 'iptv_epg_last_refresh':
          return Promise.resolve(Date.now());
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
            stationId: ${JSON.stringify(STATION_ID)},
            callsign: 'KNXV',
            displayName: 'KNXV (KNXV-DT)',
            affiliate: 'ABC',
            logoUrl: null,
            channum: '15.1',
            atscMajor: 15,
            atscMinor: 1,
            uhfVhf: 15,
            ota: true,
            scheduleRows: 1,
          }]);
        case 'sd_epg_fetch':
          return Promise.resolve({
            lineup: 'USA-OTA-85345',
            nowUtcSeconds: nowSec,
            channels: [{
              vchannel: '15.1',
              shortName: 'KNXV',
              stationId: ${JSON.stringify(STATION_ID)},
              displayName: 'KNXV (KNXV-DT)',
              events: [{
                title: 'Local News at Six',
                description: '',
                rating: null,
                startOffsetSeconds: -600,
                endOffsetSeconds: 1800,
                programId: null,
              }],
            }],
          });
        case 'tuner_channels_list':
        case 'dvr_schedules_list':
        case 'dvr_series_list':
        case 'recordings_list':
          return Promise.resolve([]);
        case 'dvr_status':
          return Promise.resolve({ active: null, nextStartMs: null, ffmpeg: null });
        case 'media_health':
          return Promise.resolve({
            sessions: [],
            dongle: 'present',
            storeOk: true,
            tuners: 1,
            otaCapacity: 1,
            otaUnits: 3,
            otaUnitsUsed: 0,
            otaHdUnits: 3,
            otaProgramUnits: {},
          });
        case 'tuner_live_start':
          return Promise.resolve('session-1');
        case 'tuner_playlist_url':
          return Promise.resolve('asset://localhost/%2Frecordings%2Flive-session-1%2Flive.m3u8');
        default:
          return Promise.resolve(null);
      }
    };
    const w = window;
    w.__TAURI_INTERNALS__ = { invoke, transformCallback: (cb) => cb };
    w.__shellStub = { calls, fetchedUrls };
    window.localStorage.setItem('iptv_favorites', JSON.stringify([${JSON.stringify(STATION_ID)}]));
  })();
`;

test.describe('IPTV viewer OTA routing for legacy station mappings', () => {
  test.beforeEach(async ({ page }) => {
    page.on('console', (msg) => {
      if (msg.text().includes('[stub]')) { console.log(msg.text()); }
    });
    // Browser-level API mocks stay registered for any non-plugin fetches.
    await mockApiDefaults(page);
    await page.addInitScript(INIT_SHELL_STUB);
  });

  function channelTrigger(page: import('@playwright/test').Page): import('@playwright/test').Locator {
    const button = page.getByRole('button', { name: `Channel ${BROADCAST_CHANNEL.channelName}` });
    const cell = page.getByRole('cell', { name: `Channel ${BROADCAST_CHANNEL.channelName}` });
    return button.or(cell);
  }

  async function clickChannel(page: import('@playwright/test').Page): Promise<void> {
    const cell = page.getByRole('cell', { name: `Channel ${BROADCAST_CHANNEL.channelName}` });
    // The cell centre holds the channel-info button; click near the edge to
    // hit the channel cell itself (which plays the channel).
    if (await cell.count()) {
      await cell.first().click({ position: { x: 6, y: 6 } });
    } else {
      await channelTrigger(page).first().click();
    }
  }

  test('legacy jar atsc URL plays through the native tuner, not IPTV streaming', async ({ page }) => {
    await page.goto('/iptv');

    // The mapped broadcast station renders in the guide.
    await expect(channelTrigger(page).first()).toBeVisible();
    await clickChannel(page);

    // The player opens and the shell's tuner pipeline was engaged…
    await expect(page.locator('.iptv-modal-overlay')).toBeVisible();
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const calls = (window as unknown as { __shellStub?: { calls: { cmd: string; args: Record<string, unknown> }[] } })
            .__shellStub?.calls ?? [];
          return calls.find((c) => c.cmd === 'tuner_live_start') ?? null;
        }),
      )
      .toBeTruthy();

    // …with the NORMALIZED atsc URL (rf=15;program=1), not the dead jar URL.
    const started = await page.evaluate(() => {
      const calls = (window as unknown as { __shellStub?: { calls: { cmd: string; args: Record<string, unknown> }[] } })
        .__shellStub?.calls ?? [];
      return calls.find((c) => c.cmd === 'tuner_live_start') ?? null;
    });
    expect(String((started?.args as Record<string, unknown>)?.['atscUrl'])).toBe(CANONICAL_ATSC_URL);
    expect(String((started?.args as Record<string, unknown>)?.['atscUrl'])).not.toBe(LEGACY_JAR_URL);

    // The tuner session's playlist is fetched for playback.
    const playlistFetched = await page.evaluate(() => {
      const calls = (window as unknown as { __shellStub?: { calls: { cmd: string }[] } }).__shellStub?.calls ?? [];
      return calls.some((c) => c.cmd === 'tuner_playlist_url');
    });
    expect(playlistFetched).toBe(true);
  });

  test('no request reaches the dead jar streaming endpoint in any path', async ({ page }) => {
    await page.goto('/iptv');
    await expect(channelTrigger(page).first()).toBeVisible();
    await clickChannel(page);

    await expect(page.locator('.iptv-modal-overlay')).toBeVisible();
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const calls = (window as unknown as { __shellStub?: { calls: { cmd: string }[] } }).__shellStub?.calls ?? [];
          return calls.some((c) => c.cmd === 'tuner_live_start');
        }),
      )
      .toBe(true);

    // Neither the plugin-http path nor the browser network path may hit the
    // retired jar endpoint.
    const jarTouched = await page.evaluate(() => {
      const stub = (window as unknown as { __shellStub?: { fetchedUrls: string[] } }).__shellStub;
      return stub.fetchedUrls.some((u) => u.includes('127.0.0.1:8081') || u.includes(':8080/api/iptv/atsc'));
    });
    expect(jarTouched).toBe(false);
  });
});
