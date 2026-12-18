import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * OTA radio (RTL-SDR) UI coverage — the radio twin of iptv-viewer-ota.spec:
 *
 * The Radio page's "Over-the-air FM" section must drive the shell's native
 * tuner pipeline (radio_ota_live_start → radio_ota_live_playlist_url over
 * rtl_fm/ffmpeg HLS), NOT stream an internet URL. In the Tauri shell every
 * Angular HTTP call routes through plugin-http, so the stub answers those
 * (body chunks carry a trailing 0; a lone trailing 1 closes the stream) —
 * the same protocol iptv-viewer-ota.spec proved out.
 *
 * The spec pins three behaviors:
 *   1. Scan start → completion surfaces saved stations from the store.
 *   2. Tune attaches an <audio> source and calls radio_ota_live_start with
 *      the station's frequency, then fetches the playlist URL.
 *   3. The section renders only in the desktop shell (browser stub: the
 *      component must not appear at all).
 */

const STATIONS = [
  {
    frequencyKhz: 101100,
    name: 'KUPD 101.1',
    rdsPs: 'KUPDFM',
    signalScore: 82,
    hd: true,
    band: 'fm',
    createdAtMs: 1,
    lastSeenAtMs: 1,
  },
  {
    frequencyKhz: 89500,
    name: null,
    rdsPs: null,
    signalScore: 41,
    hd: false,
    band: 'fm',
    createdAtMs: 1,
    lastSeenAtMs: 1,
  },
];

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
      if (/favorites|feeds|podcasts|radio|weather|missing|alerts|stations/.test(url)) return json([]);
      return json({});
    };
    let rid = 1;
    const pending = new Map();
    const bodyReads = new Map();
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
        case 'plugin:event|listen':
          return Promise.resolve(1);
        case 'radio_ota_stations_list':
          return Promise.resolve(${JSON.stringify(STATIONS)});
        case 'tuner_available':
          // The stub shell "has" the rtl-sdr tools: scan/tune guards pass.
          return Promise.resolve(true);
        case 'favorites_list':
          // One starred OTA station (KUPD) so the Radio page's ★ My Lineup
          // card lists it without any user interaction.
          return Promise.resolve([
            { kind: 'radio_ota', station_id: '101100', name: 'KUPD 101.1', added_at_ms: 1 },
          ]);
        case 'favorite_set':
          return Promise.resolve(null);
        case 'radio_ota_scan_run':
          return Promise.resolve({ started: true });
        case 'radio_ota_scan_status':
          return Promise.resolve({
            phase: 'done',
            currentKhz: 0,
            total: ${STATIONS.length},
            done: ${STATIONS.length},
            found: ${STATIONS.length},
            error: null,
          });
        case 'radio_ota_live_start':
          return Promise.resolve('radio-session-1');
        case 'radio_ota_hd_live_start':
          return Promise.resolve('radio-hd-session-1');
        case 'media_session_alive':
          // Keep the stubbed session alive: otherwise the first fatal hls.js
          // error (asset:// playlists don't load outside the shell) tears the
          // live state down before the now-playing dial can be asserted.
          return Promise.resolve(true);
        case 'radio_ota_live_playlist_url':
          return Promise.resolve('asset://localhost/%2Frecordings%2Fradio-live-radio-session-1%2Flive.m3u8');
        default:
          return Promise.resolve(null);
      }
    };
    const w = window;
    w.__TAURI_INTERNALS__ = { invoke, transformCallback: (cb) => cb };
    // Desktop shell platform: OTA radio is desktop-gated (the dongle
    // commands only exist in the desktop Rust lib). Without this the v2
    // runtime's UA fallback reads mobile projects as android/ios and the
    // section correctly hides — which these tests must not exercise.
    // Init scripts run in order, so a mobile-shell test that already
    // declared android before this stub keeps its value here.
    w.__TAURI_PLATFORM__ = w.__TAURI_PLATFORM__ ?? { type: 'linux' };
    w.__shellStub = { calls, fetchedUrls };
  })();
`;

function stubCalls(page: import('@playwright/test').Page): { cmd: string; args: Record<string, unknown> }[] {
  return page.evaluate(
    () => (window as unknown as { __shellStub?: { calls: { cmd: string; args: Record<string, unknown> }[] } })
      .__shellStub?.calls ?? [],
  );
}

test.describe('OTA radio (RTL-SDR) in Tuner Admin + Radio lineup', () => {
  test.beforeEach(async ({ page }) => {
    // The SDR tuner UI is a desktop-shell feature; the mobile shell hides it.
    test.skip((page.viewportSize()?.width ?? 0) <= 1024, 'Desktop OTA radio UI only');
    await mockApiDefaults(page);
    await page.addInitScript(INIT_SHELL_STUB);
  });

  test('scan completes and lists saved stations from the store', async ({ page }) => {
    await page.goto('/about?tab=tuners');

    const section = page.locator('app-ota-radio');
    await expect(section).toBeVisible();
    // Saved stations render (strongest first) with frequency + resolved name.
    await expect(section.getByRole('button', { name: 'Listen to KUPD 101.1' })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Listen to 89.5' })).toBeVisible();

    await section.getByRole('button', { name: 'Scan FM band' }).click();
    await expect
      .poll(async () => (await stubCalls(page)).some((c) => c.cmd === 'radio_ota_scan_run'))
      .toBe(true);
    // Status poll runs; completion doesn't duplicate the list.
    await expect
      .poll(async () => (await stubCalls(page)).filter((c) => c.cmd === 'radio_ota_scan_status').length)
      .toBeGreaterThan(0);
    await expect(section.getByRole('button', { name: 'Listen to KUPD 101.1' })).toHaveCount(1);
    const calls = await stubCalls(page);
    expect(calls.some((c) => c.cmd === 'radio_ota_stations_list')).toBe(true);
  });

  test('tuning a station drives the native tuner pipeline, not internet streaming', async ({ page }) => {
    await page.goto('/about?tab=tuners');
    const section = page.locator('app-ota-radio');
    await expect(section.getByRole('button', { name: 'Listen to KUPD 101.1' })).toBeVisible();

    await section.getByRole('button', { name: 'Listen to KUPD 101.1' }).click();

    // HD-capable station → the nrsc5 digital pipeline, carrying frequency
    // and the HD1 program…
    await expect
      .poll(async () => (await stubCalls(page)).find((c) => c.cmd === 'radio_ota_hd_live_start') ?? null)
      .toBeTruthy();
    const started = (await stubCalls(page)).find((c) => c.cmd === 'radio_ota_hd_live_start');
    expect(started?.args['frequencyKhz']).toBe(101100);
    expect(started?.args['program']).toBe(0);
    // …and the SHARED now-playing bar announces HD1 (the dial moved out of
    // the tuner card — internet + OTA both render through one bar).
    const bar = page.locator('.rb-now-playing');
    await expect(bar.locator('.rb-np-song--muted')).toContainText('HD1');
    await expect(bar.locator('.rb-np-hd-row')).toBeVisible();
    // …and the playlist URL is fetched for playback.
    await expect
      .poll(async () => (await stubCalls(page)).some((c) => c.cmd === 'radio_ota_live_playlist_url'))
      .toBe(true);

    // Shared bar: name (saved name over RDS PS) + tuned frequency + HD1,
    // shown for as long as the live session runs.
    await expect(bar.locator('.rb-np-name')).toHaveText('KUPD 101.1');
    await expect(bar.locator('.rb-np-song--muted')).toContainText('FM 101.1 MHz · HD1 · live');

    // No internet-radio stream URL may be touched for an OTA station. The
    // directory listing itself is expected; only an audio stream URL is not.
    const streamedInternet = await page.evaluate(() => {
      const stub = (window as unknown as { __shellStub?: { fetchedUrls: string[] } }).__shellStub;
      return (stub?.fetchedUrls ?? []).some((u) => /icecast|\.mp3(\?|$)|\.m3u8|\/stream(\.|\/)/i.test(u));
    });
    expect(streamedInternet).toBe(false);
  });

  test('analog-only stations keep the rtl_fm pipeline', async ({ page }) => {
    await page.goto('/about?tab=tuners');
    const section = page.locator('app-ota-radio');
    await expect(section.getByRole('button', { name: 'Listen to 89.5' })).toBeVisible();

    await section.getByRole('button', { name: 'Listen to 89.5' }).click();
    await expect
      .poll(async () => (await stubCalls(page)).find((c) => c.cmd === 'radio_ota_live_start') ?? null)
      .toBeTruthy();
    const started = (await stubCalls(page)).find((c) => c.cmd === 'radio_ota_live_start');
    expect(started?.args['frequencyKhz']).toBe(89500);
    // No HD command, no HD badge in the dial.
    expect((await stubCalls(page)).some((c) => c.cmd === 'radio_ota_hd_live_start')).toBe(false);
    await expect(section.locator('.ota-radio__hd-row')).toHaveCount(0);
  });

  test('rename and remove calls carry the station identity', async ({ page }) => {
    await page.goto('/about?tab=tuners');
    const section = page.locator('app-ota-radio');
    await expect(section.getByRole('button', { name: 'Listen to KUPD 101.1' })).toBeVisible();

    await section.getByRole('button', { name: 'Rename station' }).first().click();
    await section.getByLabel('New station name').fill('KUPD HD Radio');
    await section.getByRole('button', { name: 'Save', exact: true }).click();
    await expect
      .poll(async () => (await stubCalls(page)).some((c) => c.cmd === 'radio_ota_station_rename'))
      .toBe(true);
    const renamed = (await stubCalls(page)).find((c) => c.cmd === 'radio_ota_station_rename');
    expect(renamed?.args['frequencyKhz']).toBe(101100);
    expect(renamed?.args['name']).toBe('KUPD HD Radio');

    await section.getByRole('button', { name: 'Remove station' }).first().click();
    await expect
      .poll(async () => (await stubCalls(page)).some((c) => c.cmd === 'radio_ota_station_delete'))
      .toBe(true);
    const removed = (await stubCalls(page)).find((c) => c.cmd === 'radio_ota_station_delete');
    expect(removed?.args['frequencyKhz']).toBe(101100);
  });

  test('radio page My Lineup lists starred OTA stations, scan stays in admin', async ({ page }) => {
    await page.goto('/radio');

    // Stations view: no tuner card at all (scanning lives in Tuner Admin).
    await expect(page.locator('app-ota-radio')).toHaveCount(0);

    await page.getByRole('button', { name: '★ My Lineup' }).click();
    const section = page.locator('app-ota-radio');
    await expect(section).toBeVisible();
    await expect(section.locator('.ota-radio__title')).toContainText('Over-the-air favorites');
    // Only the starred station (KUPD via favorites_list) is listed.
    await expect(section.getByRole('button', { name: 'Listen to KUPD 101.1' })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Listen to 89.5' })).toHaveCount(0);
    // Scan controls stay in Tuner Admin.
    await expect(section.getByRole('button', { name: 'Scan FM band' })).toHaveCount(0);
  });
});

test.describe('OTA radio section hidden in plain browsers', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    // No __TAURI_INTERNALS__ injection — a plain browser shell.
  });

  test('no OTA section without the native bridge', async ({ page }) => {
    await page.goto('/radio');
    await expect(page.locator('app-ota-radio')).toHaveCount(0);
  });

  test('no OTA section in a mobile shell (dongle commands are desktop-only)', async ({ page }) => {
    // Same bridge stub, but the shell reports android: the section must
    // still hide — the Rust radio commands don't exist in mobile shells.
    await page.addInitScript(() => {
      (window as unknown as { __TAURI_PLATFORM__: { type: string } }).__TAURI_PLATFORM__ = {
        type: 'android',
      };
    });
    await page.addInitScript(INIT_SHELL_STUB);
    await page.goto('/radio');
    await expect(page.locator('app-ota-radio')).toHaveCount(0);
  });
});
