/**
 * Matching rules between tuner scan rows and Schedules Direct capture
 * stations. Pure so the ranking and repair rules can be tested directly.
 */
import type { SdStationInfo } from './native-media.service';
import { isSdMappedStationId } from '../components/iptv-viewer/sd-broadcast-channels';

/** One tuner scan row as the mapping table sees it. */
export interface SdScanRow {
  id: string;
  rf_channel: number;
  service_id: number;
  vchannel: string | null;
  service_name: string | null;
}

/** One auto-map suggestion: the SD station, the matched scan row and why. */
export interface SdAutoMapSuggestion {
  rowId: string;
  station: SdStationInfo;
  why: 'broadcaster facts' | 'virtual channel' | 'callsign' | 'name';
}

/** One stored SD mapping that points at the wrong station, and its fix. */
export interface SdMappingRepair {
  rowId: string;
  /** Station id the row is stored against now (wrong). */
  fromId: string;
  /** That station's record (for the channum shown in the button). */
  from: SdStationInfo;
  /** Station on the row's own virtual channel (the fix). */
  to: SdStationInfo;
}

/** Alnum-uppercase squeeze for fuzzy identity joins ("KAZT-CD" → "KAZTCD"). */
export function normId(value: string): string {
  return value.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

function rank(why: SdAutoMapSuggestion['why']): number {
  switch (why) {
    case 'broadcaster facts': return 0;
    case 'virtual channel': return 1;
    case 'callsign': return 2;
    default: return 3;
  }
}

/**
 * Auto-map suggestions for every unmapped scan row, ranked. Joins, in order
 * of trust:
 *  1. Broadcaster facts — SD's lineup entry carries the physical RF (uhfVhf)
 *     and minor virtual number (atscMinor): scan row (rf, service_id) ==
 *     (uhfVhf, atscMinor) is the tuner's own identity and survives every
 *     remap (virtual 22.7 on physical 18).
 *  2. Virtual channel — scan vchannel == SD channum ("33.4").
 *  3. Callsign — squeezed scan name == squeezed SD callsign.
 *  4. Name — squeezed scan name (≥4 chars) inside SD name/affiliate.
 * Each scan row takes at most ONE suggestion (its best); rows with a short
 * squeezed name only match by facts or vchannel — "3" matches dozens of names.
 */
export function sdAutoMapSuggestions(
  stations: readonly SdStationInfo[],
  scannedChannels: readonly SdScanRow[],
  stationMappings: Readonly<Record<string, string>>,
): SdAutoMapSuggestion[] {
  if (stations.length === 0) {
    return [];
  }
  const out: SdAutoMapSuggestion[] = [];
  for (const row of scannedChannels) {
    if (stationMappings[row.id]) {
      continue; // mapped rows stay untouched
    }
    let pick: SdAutoMapSuggestion | null = null;
    for (const station of stations) {
      let why: SdAutoMapSuggestion['why'] | null = null;
      if (
        station.uhfVhf != null && station.atscMinor != null &&
        station.uhfVhf === row.rf_channel && station.atscMinor === row.service_id
      ) {
        why = 'broadcaster facts';
      } else if (row.vchannel && station.channum === row.vchannel) {
        why = 'virtual channel';
      }
      const name = normId(row.service_name ?? '');
      if (!why && name.length >= 4) {
        if (name === normId(station.callsign)) {
          why = 'callsign';
        } else if (
          [station.displayName ?? '', station.affiliate ?? '']
            .map(normId)
            .some((haystack) => haystack.includes(name))
        ) {
          why = 'name';
        }
      }
      if (why && (!pick || rank(why) < rank(pick.why))) {
        pick = { rowId: row.id, station, why };
      }
    }
    if (pick) {
      out.push(pick);
    }
  }
  return out;
}

/** True when a stored mapping points at a Schedules Direct station. */
export function isSdMapping(stationId: string | undefined | null): boolean {
  return !!stationId && isSdMappedStationId(stationId);
}

/**
 * Pick the auto-map assignments that do not claim a station twice and do
 * not overwrite a saved or typed mapping.
 */
export function autoMapAssignments(
  suggestions: readonly SdAutoMapSuggestion[],
  stationMappings: Readonly<Record<string, string>>,
  mappingInputs: Readonly<Record<string, string>>,
): Array<{ rowId: string; stationId: string }> {
  const claimed = new Set<string>(
    [...Object.values(stationMappings), ...Object.values(mappingInputs)].filter(isSdMapping),
  );
  const assignments: Array<{ rowId: string; stationId: string }> = [];
  for (const suggestion of suggestions) {
    if (
      claimed.has(suggestion.station.stationId) ||
      mappingInputs[suggestion.rowId] ||
      stationMappings[suggestion.rowId]
    ) {
      continue;
    }
    assignments.push({ rowId: suggestion.rowId, stationId: suggestion.station.stationId });
    claimed.add(suggestion.station.stationId);
  }
  return assignments;
}

/**
 * Stored SD mappings whose station disagrees with the scan row's own virtual
 * channel. Only an unambiguous fix is returned: one broadcaster-fact match,
 * or a single candidate. Twins are left alone.
 */
export function sdMappingRepairs(
  stations: readonly SdStationInfo[],
  scannedChannels: readonly SdScanRow[],
  stationMappings: Readonly<Record<string, string>>,
): SdMappingRepair[] {
  if (stations.length === 0) {
    return [];
  }
  const byId = new Map<string, SdStationInfo>();
  const byChannel = new Map<string, SdStationInfo[]>();
  for (const station of stations) {
    byId.set(station.stationId.trim().toLowerCase(), station);
    const vch = (station.channum ?? '').trim();
    if (!vch) {
      continue;
    }
    const bucket = byChannel.get(vch);
    if (bucket) {
      bucket.push(station);
    } else {
      byChannel.set(vch, [station]);
    }
  }
  const out: SdMappingRepair[] = [];
  for (const row of scannedChannels) {
    const mappedId = (stationMappings[row.id] ?? '').trim();
    if (!isSdMapping(mappedId)) {
      continue;
    }
    const current = byId.get(mappedId.toLowerCase());
    const vch = (row.vchannel ?? '').trim();
    if (!current || !vch || !current.channum || current.channum === vch) {
      continue;
    }
    const candidates = (byChannel.get(vch) ?? []).filter(
      (station) => station.stationId.trim().toLowerCase() !== mappedId.toLowerCase(),
    );
    const facts = candidates.filter(
      (station) =>
        station.uhfVhf != null &&
        station.atscMinor != null &&
        station.uhfVhf === row.rf_channel &&
        station.atscMinor === row.service_id,
    );
    const to = facts.length === 1 ? facts[0] : candidates.length === 1 ? candidates[0] : null;
    if (to) {
      out.push({ rowId: row.id, fromId: mappedId, from: current, to });
    }
  }
  return out;
}
