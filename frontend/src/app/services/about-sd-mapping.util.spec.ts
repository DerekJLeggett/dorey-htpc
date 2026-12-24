import { describe, expect, it } from 'vitest';

import {
  autoMapAssignments,
  normId,
  sdAutoMapSuggestions,
  sdMappingRepairs,
} from './about-sd-mapping.util';
import type { SdStationInfo } from './native-media.service';

const station = (over: Partial<SdStationInfo>): SdStationInfo =>
  ({
    stationId: 'KAETDT.us@SD',
    callsign: 'KAETDT',
    displayName: 'Arizona PBS',
    affiliate: 'PBS',
    logoUrl: null,
    channum: '8.1',
    atscMajor: 8,
    atscMinor: 1,
    uhfVhf: 18,
    ota: true,
    scheduleRows: 10,
    ...over,
  }) as SdStationInfo;

describe('about-sd-mapping.util', () => {
  it('squeezes ids to upper-case letters and digits', () => {
    expect(normId('KAZT-CD')).toBe('KAZTCD');
    expect(normId(' kaet-dt 8.1 ')).toBe('KAETDT81');
  });

  it('ranks broadcaster facts above virtual channel, callsign and name', () => {
    const stations = [
      station({ stationId: 'KNEEDT.us@SD', callsign: 'KNEEDT', displayName: 'KNEEDT', channum: '8.1', uhfVhf: 40, atscMinor: 1 }),
      station({ stationId: 'KAETDT.us@SD', callsign: 'KAETDT', displayName: 'Arizona PBS', channum: '8.1', uhfVhf: 18, atscMinor: 1 }),
    ];
    const suggestions = sdAutoMapSuggestions(
      stations,
      [{ id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.2', service_name: 'PBS' }],
      {},
    );
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].station.stationId).toBe('KAETDT.us@SD');
    expect(suggestions[0].why).toBe('broadcaster facts');
  });

  it('never matches a short scan name by fuzzy name', () => {
    const stations = [station({ callsign: 'KABC', displayName: 'KABC Three', channum: null })];
    const suggestions = sdAutoMapSuggestions(
      stations,
      [{ id: 'r1', rf_channel: 7, service_id: 1, vchannel: null, service_name: '3' }],
      {},
    );
    expect(suggestions).toEqual([]);
  });

  it('skips mapped rows and stations claimed by another assignment', () => {
    const stations = [station({ stationId: 'KAETDT.us@SD' })];
    const rows = [
      { id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: null },
      { id: 'r2', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: null },
    ];
    const suggestions = sdAutoMapSuggestions(stations, rows, { r1: 'KEEP.us@SD' });
    expect(suggestions.map((s) => s.rowId)).toEqual(['r2']);
    expect(autoMapAssignments(suggestions, { r1: 'KEEP.us@SD' }, {})).toEqual([
      { rowId: 'r2', stationId: 'KAETDT.us@SD' },
    ]);
    expect(autoMapAssignments(suggestions, { r1: 'KEEP.us@SD' }, { r2: 'OTHER.us@SD' })).toEqual([]);
  });

  it('repairs an unambiguous wrong mapping but leaves twins alone', () => {
    const kaet = station({ stationId: 'KAETDT.us@SD', channum: '8.1', uhfVhf: 18, atscMinor: 1 });
    const kdec = station({ stationId: 'KDECDT.us@SD', callsign: 'KDECDT', channum: '33.3', uhfVhf: 33, atscMinor: 3 });
    const twin1 = station({ stationId: 'KTWIN1.us@SD', callsign: 'KTWIN1', channum: '40.9', uhfVhf: 12, atscMinor: 9 });
    const twin2 = station({ stationId: 'KTWIN2.us@SD', callsign: 'KTWIN2', channum: '40.9', uhfVhf: 44, atscMinor: 9 });
    const rows = [
      { id: 'r1', rf_channel: 18, service_id: 1, vchannel: '8.1', service_name: 'PBS' },
      { id: 'r3', rf_channel: 40, service_id: 9, vchannel: '40.9', service_name: null },
    ];
    const repairs = sdMappingRepairs([kaet, kdec, twin1, twin2], rows, {
      r1: 'KDECDT.us@SD',
      r3: 'KDECDT.us@SD',
    });
    expect(repairs.map((r) => [r.rowId, r.fromId, r.to.stationId])).toEqual([
      ['r1', 'KDECDT.us@SD', 'KAETDT.us@SD'],
    ]);
    expect(sdMappingRepairs([kaet, kdec], rows, { r1: 'KAETDT.us@SD' })).toEqual([]);
  });
});
