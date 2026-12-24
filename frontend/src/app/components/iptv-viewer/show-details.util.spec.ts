import { describe, expect, it } from 'vitest';
import {
  artworkImgSrc,
  formatCast,
  formatMetadata,
  getShowMetadata,
  hasCast,
  isCastArrayValid,
  parseCast,
} from './show-details.util';

describe('show details helpers', () => {
  it('reads cast from names, objects and a JSON string', () => {
    expect(parseCast(['Ada Lovelace', { name: '  Grace Hopper ', personId: 'p2' }])).toEqual([
      { name: 'Ada Lovelace' },
      { name: 'Grace Hopper', characterName: undefined, personId: 'p2' },
    ]);
    expect(parseCast('[{"name":"Alan Turing"}]')).toEqual([{ name: 'Alan Turing' }]);
    expect(parseCast('not json')).toEqual([]);
    expect(hasCast(['Ada'])).toBe(true);
    expect(hasCast([])).toBe(false);
  });

  it('validates a cast array and pretty-prints cast and metadata', () => {
    expect(isCastArrayValid([{ name: 'Ada' }])).toBe(true);
    expect(isCastArrayValid([])).toBe(false);
    expect(isCastArrayValid([{}])).toBe(false);
    expect(formatCast({ name: 'Ada' })).toBe('{\n  "name": "Ada"\n}');
    expect(formatCast('not json')).toBe('not json');
    expect(formatMetadata('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(formatMetadata('broken')).toBe('broken');
  });

  it('lists only the filled metadata fields of a show', () => {
    expect(getShowMetadata(null)).toEqual([]);
    const rows = getShowMetadata({
      episodeTitle: 'Pilot',
      seasonNum: '1',
      episodeNum: ' ',
      category: 'Drama',
      rating: undefined,
    } as any);
    expect(rows).toEqual([
      { label: 'Episode', value: 'Pilot' },
      { label: 'Season', value: '1' },
      { label: 'Category', value: 'Drama' },
    ]);
  });

  it('keeps absolute artwork sources and drops bare filenames', () => {
    expect(artworkImgSrc('data:image/png;base64,abc')).toBe('data:image/png;base64,abc');
    expect(artworkImgSrc('https://example.test/a.jpg')).toBe('https://example.test/a.jpg');
    expect(artworkImgSrc('/img/a.jpg')).toBe('/img/a.jpg');
    expect(artworkImgSrc('a.jpg')).toBe('');
    expect(artworkImgSrc('')).toBe('');
  });
});
