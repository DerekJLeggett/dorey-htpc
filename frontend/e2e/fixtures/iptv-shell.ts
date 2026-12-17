import type { Page } from '@playwright/test';

/**
 * A shell stub for the IPTV pages.
 *
 * My Lineup resolves favorites through the SHELL — `iptv_catalog_stations_by_ids`
 * for the station identity and `iptv_epg_timeline` for the locally stored guide.
 * The public timeline endpoint these specs used to mock is retired, and a plain
 * browser has no bundled catalog at all, so there is no browser-side path left
 * to seed: the grid only exists behind a shell.
 *
 * Only the commands the guide needs are answered with anything meaningful; the
 * rest resolve to null/empty shapes so a mount cannot trip over a missing one.
 */
export interface IptvShellStation {
  stationId: string;
  channelName: string;
  channelNumber?: string;
  logoUrl?: string;
  streamUrl?: string;
  epg?: unknown[];
  [key: string]: unknown;
}

export async function stubIptvShell(page: Page, stations: IptvShellStation[]): Promise<void> {
  await page.addInitScript((rows: IptvShellStation[]) => {
    const invoke = (cmd: string, args: Record<string, unknown> = {}) => {
      const wanted = Array.isArray(args['stationIds'])
        ? new Set((args['stationIds'] as string[]).map((id) => String(id).trim()))
        : null;
      const mine = (row: IptvShellStation) => !wanted || wanted.has(String(row.stationId).trim());
      switch (cmd) {
        case 'iptv_catalog_stations_by_ids':
          return Promise.resolve(
            rows.filter(mine).map((row) => ({
              id: row.stationId,
              name: row.channelName,
              country: 'US',
              categories: [],
              languages: [],
              logo: row.logoUrl ?? null,
              streamUrl: row.streamUrl ?? null,
              streams: row.streamUrl ? [row.streamUrl] : [],
            })),
          );
        case 'iptv_epg_timeline':
          return Promise.resolve(
            rows.filter(mine).map((row) => ({ ...row, isWorking: true })),
          );
        // A fresh stamp: the viewer only re-collects a guide older than 12 h.
        case 'iptv_epg_last_refresh':
          return Promise.resolve(Date.now());
        case 'iptv_epg_refresh':
          // The guide is a local Schedules Direct capture read: the stub has
          // no capture, so it reports no streaming lineup at all.
          return Promise.resolve({ stations: 0, programs: 0, lineups: [], missing: 0, errors: [] });
        case 'iptv_epg_forget':
          return Promise.resolve(null);
        case 'station_mappings_list':
        case 'tuner_channels_list':
        case 'dvr_schedules_list':
        case 'dvr_series_list':
        case 'recordings_list':
          return Promise.resolve([]);
        case 'media_health':
          return Promise.resolve({
            sessions: [],
            dongle: 'present',
            storeOk: true,
            tuners: 0,
            otaCapacity: 0,
            otaUnits: 0,
            otaUnitsUsed: 0,
            otaHdUnits: 0,
            otaProgramUnits: {},
          });
        case 'dvr_status':
          return Promise.resolve({ active: null, nextStartMs: null, ffmpeg: null });
        default:
          return Promise.resolve(null);
      }
    };
    const w = window as unknown as Record<string, unknown>;
    w['__TAURI_INTERNALS__'] = { invoke, transformCallback: (cb: unknown) => cb };
    w['__TAURI_PLATFORM__'] = w['__TAURI_PLATFORM__'] ?? { type: 'linux' };
  }, stations);
}

/** Seed the favorite ids the lineup joins on. */
export async function seedIptvFavorites(page: Page, ids: string[]): Promise<void> {
  await page.addInitScript((favorites: string[]) => {
    window.localStorage.setItem('iptv_favorites', JSON.stringify(favorites));
  }, ids);
}
