import { categoryTone } from './youtube.model';
import {
  YoutubeAddPlan,
  YoutubePlaylist,
  YoutubeSub,
  followBadge,
  followsChip,
  historyWhen,
  itemCountLabel,
  normalizeYoutubeHistory,
  planSentence,
  privacyLabel,
  quotaChip,
  quotaLine,
} from './youtube.model';

const ROAD_TRIPS: YoutubePlaylist = {
  id: 'PL1',
  title: 'Road trips',
  itemCount: 3,
  privacy: 'private',
  thumbnailUrl: null,
};

function plan(over: Partial<YoutubeAddPlan> = {}): YoutubeAddPlan {
  return { videoId: 'abc123', playlist: ROAD_TRIPS, candidates: [], note: null, ...over };
}

describe('YouTube sentences', () => {
  it('prices the day in SEARCHES, because that is the press', () => {
    const line = quotaLine({
      unitsSpent: 200,
      unitsLimit: 10_000,
      unitsLeft: 9_800,
      searchesToday: 2,
      searchesLeft: 98,
      warn: false,
      note: '',
    });
    expect(line).toContain('98 of 100 searches left today');
    expect(line).toContain('200 of 10,000 quota units');
  });

  it('warns with one search as readily as with five', () => {
    const one = quotaLine({
      unitsSpent: 9_900,
      unitsLimit: 10_000,
      unitsLeft: 100,
      searchesToday: 99,
      searchesLeft: 1,
      warn: true,
      note: '',
    });
    expect(one).toContain('Only 1 search left today');
    expect(one).not.toContain('1 searches');
    // A shell that cannot answer at all draws nothing rather than a made-up zero.
    expect(quotaLine(null)).toBe('');
    expect(quotaLine(undefined)).toBe('');
  });

  it('chips the same allowance, and is amber exactly when the shell warns', () => {
    const chip = quotaChip({
      unitsSpent: 9_800,
      unitsLimit: 10_000,
      unitsLeft: 200,
      searchesToday: 98,
      searchesLeft: 2,
      warn: true,
      note: 'Only 2 searches left today — Google resets at midnight Pacific.',
    });
    expect(chip?.text).toBe('2 YouTube searches left');
    expect(chip?.warn).toBe(true);
    // The chip is short; the shell's own sentence is what the tooltip carries.
    expect(chip?.hint).toContain('midnight Pacific');

    const one = quotaChip({
      unitsSpent: 100,
      unitsLimit: 10_000,
      unitsLeft: 9_900,
      searchesToday: 1,
      searchesLeft: 1,
      warn: false,
      note: '',
    });
    expect(one?.text).toBe('1 YouTube search left');
    expect(one?.warn).toBe(false);
    // No note yet, so the hint is the full priced line rather than nothing.
    expect(one?.hint).toContain('1 of 100 searches left today');
    // A card that cannot read the day draws nothing rather than a zero.
    expect(quotaChip(null)).toBeNull();
  });

  it('names the playlist the press would write to, and says nothing is written yet', () => {
    const line = planSentence(plan(), 'A video');
    expect(line).toContain('“A video” goes into Road trips');
    expect(line).toContain('3 videos');
    expect(line).toContain('private');
    expect(line).toContain('nothing is written');
  });

  it('asks which one when two playlists share the name', () => {
    const two = planSentence(
      plan({
        playlist: null,
        candidates: [ROAD_TRIPS, { ...ROAD_TRIPS, id: 'PL2', title: 'Road trips 2026' }],
        note: 'more than one playlist matches “road trips” — which one should the video go into?',
      }),
      'A video',
    );
    expect(two).toContain('which one');
  });

  it('says a playlist is gone rather than offering a write that would fail', () => {
    const missing = planSentence(
      plan({ playlist: null, note: 'no playlist called “jazz”. This account has: Road trips' }),
      'A video',
    );
    expect(missing).toContain('no playlist called “jazz”');
    expect(planSentence(null, 'A video')).toBe('');
  });

  it('reads the local record at a glance', () => {
    const now = 1_700_000_000_000;
    expect(historyWhen(now - 10_000, now)).toBe('just now');
    expect(historyWhen(now - 3 * 60_000, now)).toBe('3 min ago');
    expect(historyWhen(now - 2 * 3_600_000, now)).toBe('2 h ago');
    expect(historyWhen(now - 26 * 3_600_000, now)).toBe('yesterday');
    expect(historyWhen(now - 3 * 86_400_000, now)).toBe('3 days ago');
  });

  it('reads history rows in the flat shape the shell writes, and the nested shape older pages used', () => {
    const flat = normalizeYoutubeHistory({
      searches: [{ query: 'cats', atMs: 5 }],
      watched: [{ videoId: 'vid1', title: 'A video', channel: 'C', description: '', publishedAt: null, thumbnailUrl: null, atMs: 10 }],
      saved: [
        { video: { videoId: 'vid2', title: 'Nested', channel: 'C', description: '', publishedAt: null, thumbnailUrl: null }, atMs: 20 },
        { title: 'No id', atMs: 30 },
      ],
    });
    expect(flat?.searches).toEqual([{ query: 'cats', atMs: 5 }]);
    // The shell's flat row is the one that crashed `entry.video.videoId` before.
    expect(flat?.watched[0].video.videoId).toBe('vid1');
    expect(flat?.watched[0].atMs).toBe(10);
    expect(flat?.saved[0].video.title).toBe('Nested');
    // A row with no video id is dropped rather than drawn as an empty tile.
    expect(flat?.saved.length).toBe(1);
    expect(normalizeYoutubeHistory(null)).toBeNull();
  });

  it('keeps the small labels honest', () => {
    expect(itemCountLabel(0)).toBe('empty');
    expect(itemCountLabel(1)).toBe('1 video');
    expect(itemCountLabel(12)).toBe('12 videos');
    expect(privacyLabel(null)).toBe('visibility unknown');
    expect(privacyLabel('unlisted')).toBe('unlisted');
  });
});

describe('YouTube follows', () => {
  const sub = (over: Partial<YoutubeSub> = {}): YoutubeSub => ({
    channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
    title: 'Duck Dynamics',
    thumbnailUrl: null,
    addedMs: 1_760_000_000_000,
    lastPollMs: 1_760_000_600_000,
    lastError: null,
    newCount: 0,
    videoCount: 15,
    latest: null,
    ...over,
  });

  it('draws nothing until a channel is followed', () => {
    // A box that has never used the feature gets no chip, not a zero.
    expect(followsChip(null)).toBeNull();
    expect(followsChip([])).toBeNull();
  });

  it('counts the uploads nobody has opened, and names the channels', () => {
    const chip = followsChip([
      sub(),
      sub({ channelId: 'UCbbbbbbbbbbbbbbbbbbbbbb', title: 'Shop Notes', newCount: 3 }),
    ]);
    expect(chip?.text).toBe('2 channels followed · 3 new videos');
    expect(chip?.fresh).toBe(3);
    expect(chip?.hint).toContain('Shop Notes');
    // A quiet channel is not named: the chip says who posted, not who exists.
    expect(chip?.hint).not.toContain('Duck Dynamics');
    // The free feed is the point of the feature, so the tooltip says so.
    expect(chip?.hint).toContain('no Google account');
  });

  it('says nothing is new without claiming somebody posted', () => {
    const chip = followsChip([sub()]);
    expect(chip?.text).toBe('1 channel followed · nothing new');
    expect(chip?.fresh).toBe(0);
    expect(chip?.hint).not.toContain('posted something');
  });

  it('keeps the badge and the chip saying the same number', () => {
    const one = sub({ newCount: 1 });
    expect(followBadge(one)).toBe('1 new');
    expect(followsChip([one])?.text).toContain('1 new video');
  });
});


describe('categoryTone', () => {
  it('gives a category the same colour every time, and not all the same one', () => {
    expect(categoryTone('10')).toBe(categoryTone('10'));
    expect(categoryTone(' 10 ')).toBe(categoryTone('10'));
    const tones = ['1','2','10','15','17','20','22','23','24','25'].map(categoryTone);
    expect(tones.every((tone) => tone >= 0 && tone < 6)).toBe(true);
    expect(new Set(tones).size).toBeGreaterThan(1);
  });

  it('does not blow up on an id a shell never sent', () => {
    expect(categoryTone('')).toBe(0);
  });
});
