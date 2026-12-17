import { ChannelEpgTimelineDto } from '../../models/iptv-channel.model';
import type {
  SdEpgChannelGuide,
  SdStationInfo,
} from '../../services/native-media.service';

/**
 * Guide rows for broadcast channels whose mapped station is a Schedules
 * Direct capture station (`<CALLSIGN>.us@SD`).
 *
 * The public EPG API has no idea these ids exist — they only live in the
 * user's local `~/.xmltv/SchedulesDirect.DB` capture — so the mapped-epg
 * request silently returns nothing for them and the Broadcast tab would
 * show an empty guide despite successful mappings. This synthesizes the
 * missing rows from the local capture, same shape as the backend's
 * ChannelEpgTimelineDto.
 *
 * Stream URLs are NOT set here on purpose: playback resolves the tuner
 * channel from the station mapping (`mappedBroadcastChannelUrls`) by
 * station id, so the row only needs the identity + guide data.
 */

/**
 * True when a mapped station id points at the local SD capture.
 *
 * The mint is `<CALLSIGN>.<cc>@SD`, and the country comes from the station's
 * own record (`sd_epg::sd_country_suffix`), so a Canadian capture produces
 * `CITVDT.ca@SD`. Testing for `.us@sd` alone made such a mapping look like a
 * catalog id: its guide rows were dropped from the broadcast grid and its
 * playback fell through to a stream lookup. Match the SHAPE, not one country.
 */
export function isSdMappedStationId(stationId: string): boolean {
  return /\.[a-z]{2}@sd$/i.test(stationId.trim());
}

/**
 * Window of guide rows to render per channel. SdGuide carries the whole
 * lineup's schedule history + future (1M+ rows across all stations), but
 * the Broadcast grid shows a now-based window like the public API's
 * `hours=48` timeline — trim here so a stale capture doesn't paste a
 * week of dead airings into the grid.
 */
const SD_ROW_WINDOW_HOURS = 48;
const SD_WINDOW_MS = SD_ROW_WINDOW_HOURS * 3600 * 1000;

/** ms-per-hour; exported for tests that assert window trimming. */
export const SD_GUIDE_WINDOW_MS = SD_WINDOW_MS;

/**
 * Compact the raw SdGuide channel (offsets relative to the capture's own
 * clock) into the ChannelEpgTimelineDto shape the broadcast grid renders.
 *
 * @param channel one SdGuide channel (guide.stationId already `<CALLSIGN>.us@SD`)
 * @param mapping the user's scan mapping that references that station id
 * @param nowMs client now, milliseconds
 * @param anchorMs the guide's `nowUtcSeconds` anchor, seconds — offsets
 *   are relative to the capture's own clock, so a stale capture shifts the
 *   whole window; anchoring on it shows what the capture held (honest) and
 *   keeps the "needs a re-run" signal instead of blanking the grid.
 */
export function sdChannelToTimeline(
  channel: SdEpgChannelGuide,
  mapping: SdMappedChannelInfo,
  nowMs: number,
  anchorMs: number,
  station?: SdStationInfo | null,
): ChannelEpgTimelineDto | null {
  const entries = channel.events
    .map((ev) => {
      const startMs = anchorMs + ev.startOffsetSeconds * 1000;
      const endMs = anchorMs + ev.endOffsetSeconds * 1000;
      return {
        airingId: 0,
        stationId: mapping.stationId,
        // The synthetic catalog id (xmltv-… hash) does not exist for SD
        // capture rows; empty string keeps the required field satisfied.
        programId: '',
        // SD program id — the artwork/cast sidecar join key
        // (sd_epg_program_detail). Null rows skip the artwork lookup.
        sdProgramId: ev.programId ?? null,
        startTime: new Date(startMs).toISOString(),
        endTime: new Date(endMs).toISOString(),
        durationMinutes: Math.max(0, Math.round((endMs - startMs) / 60000)),
        isLive: startMs <= nowMs && nowMs < endMs,
        title: ev.title,
        description: ev.description ?? '',
        category: ev.category ?? '',
        rating: ev.rating ?? undefined,
      };
    })
    .filter((e) => {
      const t = Date.parse(e.startTime);
      return Number.isFinite(t) && t <= nowMs + SD_WINDOW_MS;
    })
    .filter((e, i, all) => {
      // Keep what's on air or upcoming; drop the capture's history. The
      // far-future bound trims a stale capture's back-catalog too (the
      // public API timeline is window-scoped the same way).
      const end = Date.parse(e.endTime);
      return Number.isFinite(end) && end > nowMs;
    })
    .filter((e) => Date.parse(e.startTime) <= nowMs + SD_WINDOW_MS);

  return {
    stationId: mapping.stationId,
    channelNumber: mapping.channelNumber ?? channel.vchannel ?? undefined,
    // Display name: an explicit user rename wins, then the SD station's
    // brand (affiliate — "Grit", "TrueCrime", the recognizable service
    // name), then the capture's raw labels (displayName is machine-shaped
    // like "KP(KPNX-DT6)").
    channelName:
      mapping.channelName || station?.affiliate || channel.displayName || channel.shortName,
    callsign: channel.shortName || station?.callsign || undefined,
    affiliate: station?.affiliate || undefined,
    logoUrl: mapping.logoUrl ?? station?.logoUrl ?? undefined,
    streamUrl: undefined,
    isWorking: null,
    epg: entries,
  };
}

/** What the mapping store knows about one SD-mapped scan channel. */
export interface SdMappedChannelInfo {
  /** `<CALLSIGN>.us@SD` — the mapped station id. */
  stationId: string;
  /** Scan row display name, if the user renamed it. */
  channelName: string | null;
  /** Virtual channel ("3.1"), if the scan row carries one. */
  channelNumber: string | null;
  /** SD station logo URL, when known from the picker. */
  logoUrl?: string | null;
}

/**
 * Build timeline rows for every SD-mapped scan channel. Rows only come out
 * for stations the local capture actually covers — an SD id absent from the
 * guide (never fetched, or the capture lost the station) is skipped so the
 * public-API rows remain the single source of truth for everything else.
 *
 * @param sdGuide the fetched local capture guide (null → no rows)
 * @param mappings scan rows mapped to `.us@SD` station ids
 * @param nowMs client now, milliseconds
 */
export function sdBroadcastTimelines(
  sdGuide: { nowUtcSeconds: number; channels: SdEpgChannelGuide[] } | null,
  mappings: SdMappedChannelInfo[],
  nowMs: number,
  stations?: Map<string, SdStationInfo> | null,
): ChannelEpgTimelineDto[] {
  if (!sdGuide || mappings.length === 0) {
    return [];
  }
  const byId = new Map<string, SdEpgChannelGuide>();
  for (const ch of sdGuide.channels) {
    byId.set(ch.stationId.trim().toLowerCase(), ch);
  }
  const rows: ChannelEpgTimelineDto[] = [];
  for (const mapping of mappings) {
    const ch = byId.get(mapping.stationId.trim().toLowerCase());
    if (!ch) { continue; }
    const row = sdChannelToTimeline(
      ch,
      mapping,
      nowMs,
      sdGuide.nowUtcSeconds * 1000,
      stations?.get(mapping.stationId.trim().toLowerCase()) ?? null,
    );
    if (row) {
      rows.push(row);
    }
  }
  return rows;
}

/**
 * Merge SD capture rows into a mapped-epg timeline list. Public-API rows
 * always win for a station id (the grid dedupes by stationId downstream
 * via keying); SD rows only fill in ids the API doesn't know.
 */
export function mergeSdBroadcastRows(
  apiRows: ChannelEpgTimelineDto[],
  sdRows: ChannelEpgTimelineDto[],
): ChannelEpgTimelineDto[] {
  const known = new Set(
    apiRows.map((r) => String(r.stationId ?? '').trim().toLowerCase()),
  );
  return [...apiRows, ...sdRows.filter((r) => !known.has(r.stationId.trim().toLowerCase()))];
}

/** Standalone SD info check used by tests; delegates to the id suffix. */
export function sdStationInfoFor(
  stations: SdStationInfo[] | null,
  stationId: string,
): SdStationInfo | null {
  const wanted = stationId.trim().toLowerCase();
  return (stations ?? []).find((s) => s.stationId.trim().toLowerCase() === wanted) ?? null;
}

/**
 * Apply the SD capture's station identities (brand name + logo) onto guide
 * rows — both public-API rows and local SD-capture rows. The brand
 * (affiliate, e.g. "Grit") replaces machine-shaped labels like
 * "KP(KPNX-DT6)", and the SD station logo replaces the generic 2-letter
 * badge. Rows with no SD station info pass through untouched.
 */
export function enrichBroadcastRows(
  rows: ChannelEpgTimelineDto[],
  stations: Map<string, SdStationInfo> | null,
): ChannelEpgTimelineDto[] {
  if (!stations || stations.size === 0) {
    return rows;
  }
  return rows.map((row) => {
    const info = stations.get(String(row.stationId ?? '').trim().toLowerCase());
    if (!info) {
      return row;
    }
    const branded = info.affiliate || row.channelName;
    const logo = row.logoUrl || info.logoUrl || undefined;
    if (branded === row.channelName && logo === row.logoUrl) {
      return row;
    }
    return { ...row, channelName: branded, logoUrl: logo };
  });
}
