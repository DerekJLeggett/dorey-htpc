import { findTunerConflicts, TunerCandidate } from './tuner-conflict.util';
import { recordConflictPanel } from './record-conflict.util';

const MIN = 60_000;
const AT = 1_790_000_000_000;

function ota(id: string, fromMin: number, toMin: number, title = `Show ${id}`): TunerCandidate {
  return {
    id,
    showTitle: title,
    channelName: `Channel ${id}`,
    streamUrl: `atsc://rf=24;program=${id}`,
    startMs: AT + fromMin * MIN,
    endMs: AT + toMin * MIN,
  };
}

/**
 * The panel shown at the moment an airing is scheduled. Its whole reason to
 * exist is that the conflict is already known there, so the press that made it
 * is where it gets resolved — and the airing just scheduled must be VISIBLE in
 * the list (marked), never filtered out as "the others".
 */
describe('recordConflictPanel', () => {
  const rows = [ota('a', 0, 60, 'Bull'), ota('b', 30, 90, 'NCIS')];
  const report = findTunerConflicts(rows, 1);
  const group = report.groups[0];

  it('names the airing just scheduled and offers the rest to cancel', () => {
    const panel = recordConflictPanel(group, 'b');

    expect(panel).not.toBeNull();
    expect(panel!.headline).toContain('tuners');
    expect(panel!.sentence).toContain('2 OTA recordings overlap');
    expect(panel!.mineId).toBe('b');
    expect(panel!.rows.map((r) => r.title)).toEqual(['Bull', 'NCIS']);
    expect(panel!.rows.map((r) => r.mine)).toEqual([false, true]);
    expect(panel!.rows[0].channel).toBe('Channel a');
    // A window per row, so "which one do I lose" is answerable from the panel.
    expect(panel!.rows[0].windowText).toMatch(/–/);
  });

  it('says nothing when the airing fits or is not in the group', () => {
    expect(recordConflictPanel(undefined, 'b')).toBeNull();
    expect(recordConflictPanel(null, 'b')).toBeNull();
    // A group the scheduled row is not part of is somebody else's conflict.
    expect(recordConflictPanel(group, 'zzz')).toBeNull();
  });

  it('is priced the same way the notification is', () => {
    const streams = findTunerConflicts(
      [
        { ...ota('s1', 0, 60), streamUrl: 'https://cdn.test/1.m3u8' },
        { ...ota('s2', 10, 70), streamUrl: 'https://cdn.test/2.m3u8' },
        { ...ota('s3', 20, 80), streamUrl: 'https://cdn.test/3.m3u8' },
      ],
      0,
      0,
      undefined,
      2,
    ).groups[0];
    const panel = recordConflictPanel(streams, 's3');
    // A stream group must never be announced as a tuner shortage.
    expect(panel!.headline).toContain('records 2 streams');
    expect(panel!.sentence).toContain('IPTV recordings');
  });
});
