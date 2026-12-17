import { describe, expect, it } from 'vitest';

import { artistSearchUrl, parseStreamTitle, songSearchUrl } from './song-links.util';

describe('parseStreamTitle', () => {
  it('splits "Artist - Song" on the first separator', () => {
    expect(parseStreamTitle('Nirvana - Smells Like Teen Spirit')).toEqual({
      artist: 'Nirvana',
      song: 'Smells Like Teen Spirit',
    });
  });

  it('keeps later separators inside the song title', () => {
    expect(parseStreamTitle('Bach - Toccata - Fugue in D minor')).toEqual({
      artist: 'Bach',
      song: 'Toccata - Fugue in D minor',
    });
  });

  it('treats a bare title as song-only (no artist for the link shelf)', () => {
    expect(parseStreamTitle('News Talk 92.5')).toEqual({ artist: null, song: 'News Talk 92.5' });
  });

  it('never yields empty halves (a leading separator is part of the title)', () => {
    expect(parseStreamTitle('- weird title')).toEqual({ artist: null, song: '- weird title' });
    expect(parseStreamTitle('  ')).toEqual({ artist: null, song: '' });
    expect(parseStreamTitle('a - ')).toEqual({ artist: null, song: 'a -' }); // trimmed first
  });
});

describe('link-out URLs', () => {
  it('builds artist bio and song review searches with the query encoded', () => {
    expect(artistSearchUrl('Blue Öyster Cult')).toBe(
      'https://duckduckgo.com/?q=' + encodeURIComponent('Blue Öyster Cult musician biography'),
    );
    expect(songSearchUrl('Godzilla', 'Blue Öyster Cult')).toBe(
      'https://duckduckgo.com/?q=' + encodeURIComponent('Godzilla Blue Öyster Cult song release reviews'),
    );
  });

  it('returns empty for unknown names (shelf renders no dead links)', () => {
    expect(artistSearchUrl('')).toBe('');
    expect(artistSearchUrl('   ')).toBe('');
    expect(songSearchUrl('')).toBe('');
    expect(songSearchUrl('', 'someone')).toBe('');
  });

  it('builds a song search without an artist', () => {
    expect(songSearchUrl('Unknown Track', null)).toBe(
      'https://duckduckgo.com/?q=' + encodeURIComponent('Unknown Track  song release reviews'),
    );
  });
});
