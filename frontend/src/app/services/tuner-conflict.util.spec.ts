import {
  describeConflictHeadline,
  describeTunerConflict,
  findTunerConflicts,
  TunerCandidate,
} from './tuner-conflict.util';

const MIN = 60_000;
const AT = 1_790_000_000_000; // arbitrary epoch anchor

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

function iptv(id: string, fromMin: number, toMin: number): TunerCandidate {
  return {
    id,
    showTitle: `CDN ${id}`,
    channelName: `Stream ${id}`,
    streamUrl: `https://cdn.test/${id}.m3u8`,
    startMs: AT + fromMin * MIN,
    endMs: AT + toMin * MIN,
  };
}

describe('findTunerConflicts', () => {
  it('flags the overlapping shows when they outnumber the tuners', () => {
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 30, 90), ota('c', 40, 80)], 2);

    expect(report.groups.length).toBe(1);
    expect(report.groups[0].recordings.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(report.groups[0].tuners).toBe(2);
    // Every candidate is offered as the one to cancel — the app cannot know
    // which show the user cares about.
    expect([...report.byId.keys()].sort()).toEqual(['a', 'b', 'c']);
    expect(report.byId.get('a')).toContain('3 OTA recordings overlap');
    expect(report.byId.get('a')).toContain('only 2 tuners are available');
  });

  it('stays quiet when the tuners are sufficient', () => {
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 30, 90)], 2);

    expect(report.groups).toEqual([]);
    expect(report.byId.size).toBe(0);
  });

  it('splits separate oversubscribed stretches into separate groups', () => {
    const report = findTunerConflicts(
      [ota('a', 0, 60), ota('b', 30, 90), ota('c', 240, 300), ota('d', 250, 310)],
      1,
    );

    expect(report.groups.map((g) => g.recordings.map((r) => r.id))).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('merges a stretch into one group when a third show joins midway', () => {
    const report = findTunerConflicts([ota('a', 0, 120), ota('b', 0, 120), ota('c', 60, 90)], 2);

    // a+b alone are fine for 2 tuners; only the a+b+c stretch is oversubscribed.
    expect(report.groups.length).toBe(1);
    expect(report.groups[0].recordings.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('ignores IPTV streams for the TUNER bound, and counts them against their own', () => {
    // A host that reports no stream bound (older shell, plain browser) claims
    // nothing for them — the OTA rules stay exactly as they were.
    const report = findTunerConflicts([ota('a', 0, 60), iptv('b', 10, 50), iptv('c', 20, 40)], 1);

    expect(report.groups).toEqual([]);
    expect(report.byId.size).toBe(0);

    // …with the recorder's stream slots reported, the same rows are a real
    // conflict: this is the schedule that stacked a dozen IPTV captures on one
    // box (bench 2026-10-27). The IPTV rows are counted, the OTA row is not.
    const streams = findTunerConflicts(
      [ota('a', 0, 60), iptv('b', 10, 50), iptv('c', 20, 40)],
      1,
      1,
      undefined,
      1,
    );
    expect(streams.groups.length).toBe(1);
    expect(streams.groups[0].limitedBy).toBe('streams');
    expect(streams.groups[0].capacity).toBe(1);
    expect(streams.groups[0].recordings.map((r) => r.id)).toEqual(['b', 'c']);
    expect(streams.byId.get('b')).toContain('2 IPTV recordings overlap');
    expect(streams.byId.get('b')).toContain('at most 1 stream at a time');
    expect(streams.byId.has('a')).toBe(false);

    // Room to spare is room to spare: same rows, two slots.
    const roomy = findTunerConflicts([iptv('b', 10, 50), iptv('c', 20, 40)], 0, 0, undefined, 2);
    expect(roomy.groups).toEqual([]);
  });

  it('reports both bounds in one list, each with its own headline', () => {
    const report = findTunerConflicts(
      [ota('a', 0, 60), ota('b', 10, 50), iptv('c', 0, 60), iptv('d', 10, 50), iptv('e', 20, 40)],
      1,
      1,
      undefined,
      2,
    );

    expect(report.groups.map((g) => g.limitedBy)).toEqual(['tuners', 'streams']);
    expect(describeConflictHeadline(report.groups[0])).toBe('Not enough tuners: 1 available.');
    expect(describeConflictHeadline(report.groups[1])).toBe(
      'This machine records 2 streams at a time.',
    );
    // The library panel must not explain a stream group with tuners.
    expect(report.groups[1].recordings.map((r) => r.id)).toEqual(['c', 'd', 'e']);
  });

  it('never claims a conflict without a tuner count', () => {
    expect(findTunerConflicts([ota('a', 0, 60), ota('b', 10, 50)], 0).groups).toEqual([]);
  });

  it('ignores rows with a broken window', () => {
    const broken: TunerCandidate = { ...ota('broken', 0, 60), endMs: AT };
    const report = findTunerConflicts([broken, ota('a', 0, 60), ota('b', 10, 50)], 1);

    expect(report.byId.has('broken')).toBe(false);
    expect([...report.byId.keys()].sort()).toEqual(['a', 'b']);
  });

  it('measures against the encode capacity, not the dongle count', () => {
    // A Pi 4B: two tuners, ONE safe concurrent OTA capture. Two overlapping
    // shows are a conflict even though a dongle is free.
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 10, 50)], 1, 2);

    expect(report.groups.length).toBe(1);
    expect(report.capacity).toBe(1);
    expect(report.tuners).toBe(2);
    expect(report.limitedBy).toBe('encoder');
    expect(report.byId.get('a')).toContain('this machine can record only 1 at a time');
    // The physical count is still reported: the panel names what is in use.
    expect(report.groups[0].tuners).toBe(2);
  });

  it('is not a conflict when the encoder can carry both', () => {
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 10, 50)], 2, 2);

    expect(report.groups).toEqual([]);
    expect(report.capacity).toBe(2);
    expect(report.limitedBy).toBe('tuners');
  });
});

describe('describeTunerConflict', () => {
  it('names the window and the tuner shortage in plain words', () => {
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 10, 50)], 1);
    const message = describeTunerConflict(report.groups[0]);

    expect(message).toContain('2 OTA recordings overlap');
    expect(message).toContain('only 1 tuner is available');
    expect(message).toMatch(/\d{1,2}:\d{2}/);
  });

  it('blames the encoder when the dongles are not the bottleneck', () => {
    // "only 2 tuners are available" would be a lie here: a tuner IS free.
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 10, 50)], 1, 2);
    const message = describeTunerConflict(report.groups[0]);

    expect(message).toContain('this machine can record only 1 at a time');
    expect(message).toContain('(2 tuners)');
    expect(message).not.toContain('only 2 tuners are available');
  });
});

describe('findTunerConflicts with the host budget in units', () => {
  /** A Pi 4B: one HD slot (3 units), two dongles. */
  const hd = 3;
  const budget = (units: number, programUnits: Record<string, number> = {}) => ({
    units,
    hdUnits: hd,
    programUnits,
  });

  it('pairs two measured SD subchannels that a slot count would refuse', () => {
    // Both 480i (1 unit each): the box carries them at once, so a warning here
    // would send the user cancelling an airing that records fine.
    const report = findTunerConflicts(
      [ota('a', 0, 60), ota('b', 10, 50)],
      1,
      2,
      budget(3, { 'rf=24;program=a': 1, 'rf=24;program=b': 1 }),
    );

    expect(report.groups).toEqual([]);
    expect(report.byId.size).toBe(0);
  });

  it('still flags two HD shows on a one-HD-slot box with a free dongle', () => {
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 10, 50)], 1, 2, budget(3));

    expect(report.groups.length).toBe(1);
    expect(report.groups[0].recordings.map((r) => r.id)).toEqual(['a', 'b']);
    expect(report.capacity).toBe(1);
    expect(report.limitedBy).toBe('encoder');
  });

  it('treats an unmeasured airing as HD, so SD + unknown still conflict', () => {
    const report = findTunerConflicts(
      [ota('a', 0, 60), ota('b', 10, 50)],
      1,
      2,
      budget(3, { 'rf=24;program=a': 1 }),
    );

    expect(report.groups.length).toBe(1);
    expect(report.byId.get('a')).toContain('this machine can record only 1 at a time');
  });

  it('lets three SD subchannels share the same one-HD budget', () => {
    const report = findTunerConflicts(
      [ota('a', 0, 60), ota('b', 10, 50), ota('c', 20, 40)],
      1,
      4,
      budget(3, { 'rf=24;program=a': 1, 'rf=24;program=b': 1, 'rf=24;program=c': 1 }),
    );

    expect(report.groups).toEqual([]);
  });

  it('falls back to counting airings when the host reports no budget', () => {
    const report = findTunerConflicts([ota('a', 0, 60), ota('b', 10, 50)], 1, 2);

    expect(report.groups.length).toBe(1);
    expect(report.byId.get('a')).toContain('this machine can record only 1 at a time');
  });
});
