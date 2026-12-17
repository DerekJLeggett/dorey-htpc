import {
  enrichBroadcastRows,
  isSdMappedStationId,
  mergeSdBroadcastRows,
  sdBroadcastTimelines,
  sdChannelToTimeline,
} from './sd-broadcast-channels';
import { SdEpgChannelGuide } from '../../services/native-media.service';

/** Minimal stub of the heavy iptv-viewer component for the slots fallback. */
class SlotsProbe {
  private sdRows: any[] = [];
  private apiRows: any[] = [];
  private iptvMap: Record<string, any[]> = {};
  private mode: 'iptv' | 'broadcast' | 'lineup' = 'broadcast';

  setApiRows(rows: any[]): void { this.apiRows = rows; }
  setSdRows(rows: any[]): void { this.sdRows = rows; }
  setIptvMap(map: Record<string, any[]>): void { this.iptvMap = map; }
  setMode(mode: 'iptv' | 'broadcast' | 'lineup'): void { this.mode = mode; }

  /**
   * Mirrors IptvViewerComponent.getMergedShowSlots' lookup order:
   * broadcast API rows → SD-capture rows → IPTV epgTimelineMap.
   */
  mergedFor(stationId: string): any[] {
    let timeline: any[] = [];
    const stationKey = String(stationId ?? '').trim();
    if (this.mode === 'broadcast' || this.mode === 'lineup') {
      const api = this.apiRows.find((c) => String(c.stationId ?? '').trim() === stationKey);
      if (api && Array.isArray(api.epg)) { timeline = api.epg; }
      if (!timeline.length) {
        const sd = this.sdRows.find((c) => String(c.stationId ?? '').trim() === stationKey);
        if (sd && Array.isArray(sd.epg)) { timeline = sd.epg; }
      }
    }
    if (!timeline.length) {
      timeline = this.iptvMap[stationKey] || [];
    }
    return timeline;
  }
}

describe('sd-broadcast-channels', () => {

  const anchorSec = 1_750_000_000; // capture's own clock (seconds)
  const nowMs = anchorSec * 1000 + 15 * 60 * 1000; // 15 min after the anchor

  function guideChannel(
    stationId: string,
    events: Array<[title: string, startOffsetSec: number, endOffsetSec: number]>,
  ): SdEpgChannelGuide {
    return {
      vchannel: '3.1',
      shortName: 'KTVKDT',
      stationId,
      displayName: '3AZ 3.1',
      events: events.map(([title, s, e], i) => ({
        title,
        description: null,
        rating: null,
        startOffsetSeconds: s,
        endOffsetSeconds: e,
        programId: `EP00000000000${i}`,
      })),
    };
  }

  it('isSdMappedStationId matches the <CALLSIGN>.<cc>@SD shape, not one country', () => {
    expect(isSdMappedStationId('KTVKDT.us@SD')).toBe(true);
    expect(isSdMappedStationId(' ktvkdt.us@sd ')).toBe(true);
    // The country comes from the station record, so a Canadian capture mints
    // .ca@SD — a `.us`-only test dropped those mappings from the grid.
    expect(isSdMappedStationId('CITVDT.ca@SD')).toBe(true);
    expect(isSdMappedStationId('XEW.mx@SD')).toBe(true);
    expect(isSdMappedStationId('20452')).toBe(false);
    expect(isSdMappedStationId('KTVKDT.us')).toBe(false);
    expect(isSdMappedStationId('CNN.us@East')).toBe(false);
    expect(isSdMappedStationId('')).toBe(false);
  });

  it('sdChannelToTimeline prefers the SD brand name and station logo when known', () => {
    const ch = guideChannel('KPNXDT6.us@SD', [['On Now', -60, 3600]]);
    const station = {
      stationId: 'KPNXDT6.us@SD',
      callsign: 'KPNX-DT6',
      displayName: 'KP(KPNX-DT6)',
      affiliate: 'Grit',
      logoUrl: 'https://logos.example/grit.png',
      channum: '6.6',
      atscMajor: 6,
      atscMinor: 6,
      uhfVhf: 23,
      ota: true,
      scheduleRows: 12,
    };
    const row = sdChannelToTimeline(
      ch,
      { stationId: 'KPNXDT6.us@SD', channelName: null, channelNumber: null },
      nowMs,
      anchorSec * 1000,
      station,
    );
    // The machine-shaped displayName ("KP(KPNX-DT6)") yields to the brand.
    expect(row!.channelName).toBe('Grit');
    expect(row!.logoUrl).toBe('https://logos.example/grit.png');
    expect(row!.affiliate).toBe('Grit');

    // An explicit user rename still wins over the brand.
    const renamed = sdChannelToTimeline(
      ch,
      { stationId: 'KPNXDT6.us@SD', channelName: 'My Grit', channelNumber: null },
      nowMs,
      anchorSec * 1000,
      station,
    );
    expect(renamed!.channelName).toBe('My Grit');

    // No station info → the old displayName fallback, no logo.
    const bare = sdChannelToTimeline(
      ch,
      { stationId: 'KPNXDT6.us@SD', channelName: null, channelNumber: null },
      nowMs,
      anchorSec * 1000,
    );
    expect(bare!.channelName).toBe(ch.displayName);
    expect(bare!.logoUrl).toBeUndefined();
  });

  it('enrichBroadcastRows applies brand + logo to rows with SD station info only', () => {
    const stations = new Map([
      ['kpnxdt6.us@sd', {
        stationId: 'KPNXDT6.us@SD',
        callsign: 'KPNX-DT6',
        displayName: 'KP(KPNX-DT6)',
        affiliate: 'Grit',
        logoUrl: 'https://logos.example/grit.png',
        channum: '6.6',
        atscMajor: 6,
        atscMinor: 6,
        uhfVhf: 23,
        ota: true,
        scheduleRows: 12,
      }],
    ]);
    const rows = [
      { stationId: 'KPNXDT6.us@SD', channelName: 'KP(KPNX-DT6)', logoUrl: undefined, epg: [] },
      { stationId: '20452', channelName: 'Some IPTV Channel', logoUrl: 'https://keep.example/x.png', epg: [] },
    ] as any[];
    const out = enrichBroadcastRows(rows, stations);
    // SD station → branded + logo; unknown row → untouched (same reference).
    expect(out[0].channelName).toBe('Grit');
    expect(out[0].logoUrl).toBe('https://logos.example/grit.png');
    expect(out[1]).toBe(rows[1]);
  });

  it('sdChannelToTimeline offsets events from the capture anchor and marks the live one', () => {
    const ch = guideChannel('KTVKDT.us@SD', [
      ['Past Show', -90 * 60, -30 * 60],
      ['On Now', -30 * 60, 30 * 60],
      ['Up Next', 30 * 60, 90 * 60],
      ['Later', 60 * 60 * 30, 60 * 60 * 31], // 30 h out — inside the 48 h window
    ]);
    const row = sdChannelToTimeline(
      ch,
      { stationId: 'KTVKDT.us@SD', channelName: null, channelNumber: null },
      nowMs,
      anchorSec * 1000,
    );
    expect(row).not.toBeNull();
    expect(row!.stationId).toBe('KTVKDT.us@SD');
    expect(row!.channelName).toBe('3AZ 3.1');
    expect(row!.callsign).toBe('KTVKDT');
    const titles = row!.epg.map((e) => e.title);
    // 'Past Show' (ended 30 min ago) is history — trimmed.
    expect(titles).toEqual(['On Now', 'Up Next', 'Later']);
    // The airing spanning now is flagged live.
    expect(row!.epg.map((e) => e.isLive)).toEqual([true, false, false]);
    // startTime anchors to the capture clock, not the client clock.
    expect(Date.parse(row!.epg[0].startTime)).toBe(anchorSec * 1000 - 30 * 60 * 1000);
    expect(Date.parse(row!.epg[0].endTime)).toBe(anchorSec * 1000 + 30 * 60 * 1000);
  });

  it('sdChannelToTimeline trims the far past, keeping the on-air leading row', () => {
    const ch = guideChannel('KTVKDT.us@SD', [
      ['Ancient', -60 * 60 * 100, -60 * 60 * 99],
      ['Old', -60 * 60 * 50, -60 * 60 * 49],
      ['On Now', -30 * 60, 30 * 60],
    ]);
    const row = sdChannelToTimeline(
      ch,
      { stationId: 'KTVKDT.us@SD', channelName: null, channelNumber: null },
      nowMs,
      anchorSec * 1000,
    );
    // 'Old' starts long before now and is over — dropped; 'On Now' is the
    // leading row so it stays even though it starts in the past.
    expect(row!.epg.map((e) => e.title)).toEqual(['On Now']);
  });

  it('sdBroadcastTimelines joins mappings to guide channels by station id', () => {
    const guide = {
      nowUtcSeconds: anchorSec,
      channels: [
        guideChannel('KTVKDT.us@SD', [['On Now', -60, 3600]]),
        guideChannel('KAETDT.us@SD', [['PBS Now', -60, 600]]),
      ],
    };
    const rows = sdBroadcastTimelines(
      guide,
      [
        { stationId: 'KTVKDT.us@SD', channelName: null, channelNumber: null },
        { stationId: 'UNKNOWN.us@SD', channelName: null, channelNumber: null },
      ],
      nowMs,
    );
    expect(rows.length).toBe(1);
    expect(rows[0].stationId).toBe('KTVKDT.us@SD');
    expect(rows[0].epg[0].title).toBe('On Now');
  });

  it('sdBroadcastTimelines returns nothing without a guide or mappings', () => {
    expect(sdBroadcastTimelines(null, [], nowMs)).toEqual([]);
    expect(
      sdBroadcastTimelines({ nowUtcSeconds: anchorSec, channels: [] }, [], nowMs),
    ).toEqual([]);
  });

  it('mergeSdBroadcastRows fills only ids the API list lacks', () => {
    const api = [{ stationId: '20452', channelName: 'API station', epg: [] } as any];
    const sd = [
      { stationId: 'KTVKDT.us@SD', channelName: 'SD station', epg: [] } as any,
      { stationId: '20452', channelName: 'duplicate', epg: [] } as any,
    ];
    const merged = mergeSdBroadcastRows(api, sd);
    expect(merged.map((r) => r.stationId)).toEqual(['20452', 'KTVKDT.us@SD']);
  });

  /**
   * The blank-EPG-cell regression: rows rendered fine but every cell was
   * "—" because the grid-cell renderer never consulted the SD-capture rows.
   * This pins the lookup order that fixed it (API rows → SD rows → IPTV).
   */
  it('slots lookup falls back to SD rows when the API list lacks the station', () => {
    const probe = new SlotsProbe();
    const epg = [{ startTime: '2026-09-27T00:00:00Z', endTime: '2026-09-27T00:30:00Z', title: 'On Now' }];
    probe.setApiRows([{ stationId: '20452', epg: [{ title: 'API show' }] }]);
    probe.setSdRows([{ stationId: 'KTVKDT.us@SD', epg }]);
    probe.setIptvMap({});

    // SD-only station: found via the SD fallback.
    expect(probe.mergedFor('KTVKDT.us@SD').map((e: any) => e.title)).toEqual(['On Now']);
    // API station still wins via the primary lookup.
    expect(probe.mergedFor('20452').map((e: any) => e.title)).toEqual(['API show']);
    // Unknown id: nothing anywhere.
    expect(probe.mergedFor('MISSING.us@SD')).toEqual([]);
  });

  it('slots lookup in iptv mode skips broadcast sources entirely', () => {
    const probe = new SlotsProbe();
    probe.setMode('iptv');
    probe.setSdRows([{ stationId: 'KTVKDT.us@SD', epg: [{ title: 'SD show' }] }]);
    expect(probe.mergedFor('KTVKDT.us@SD')).toEqual([]);
  });
});
