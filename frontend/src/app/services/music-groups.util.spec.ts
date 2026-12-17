import { activeLyricIndex, groupByArtist, parseLyrics } from './music-groups.util';
import type { MusicTrack } from './native-media.service';

const t = (id: string, title: string, artist: string, album: string | null = null) =>
  ({ id, title, artist, album }) as MusicTrack;

describe('music-groups.util', () => {
  it('groups by artist then album, Singles last', () => {
    const g = groupByArtist([
      t('1', 'B', 'Queen', 'Hot Space'),
      t('2', 'A', 'queen'),
      t('3', 'C', 'Queen', 'Hot Space'),
    ]);
    expect(g.length).toBe(1);
    expect(g[0].albums.map((a) => a.name)).toEqual(['Hot Space', 'Singles']);
    expect(g[0].albums[0].tracks.map((x) => x.title)).toEqual(['B', 'C']);
    expect(g[0].trackCount).toBe(3);
  });

  it('parses synced lyrics and finds the active line', () => {
    const lines = parseLyrics('[00:01.50] one\n[00:03.00] two', null);
    expect(lines).toEqual([
      { at: 1.5, text: 'one' },
      { at: 3, text: 'two' },
    ]);
    expect(activeLyricIndex(lines, 0.5)).toBe(-1);
    expect(activeLyricIndex(lines, 3.2)).toBe(1);
  });

  it('falls back to untimed plain lyrics', () => {
    const lines = parseLyrics(null, 'a\nb');
    expect(lines.map((l) => l.at)).toEqual([null, null]);
    expect(activeLyricIndex(lines, 10)).toBe(-1);
  });
});
