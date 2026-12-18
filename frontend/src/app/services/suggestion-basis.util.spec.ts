import { describe, expect, it } from 'vitest';

import { suggestionBasisLabel } from './suggestion-basis.util';

describe('suggestionBasisLabel', () => {
  it('names the rule that put an airing on the queue', () => {
    expect(suggestionBasisLabel('series')).toBe('series rule');
    expect(suggestionBasisLabel('genre')).toBe('new — genre you watch');
    expect(suggestionBasisLabel('show')).toBe('in your library');
  });

  it('treats missing, padded and unknown values as the library default', () => {
    expect(suggestionBasisLabel(null)).toBe('in your library');
    expect(suggestionBasisLabel(undefined)).toBe('in your library');
    expect(suggestionBasisLabel('  ')).toBe('in your library');
    expect(suggestionBasisLabel(' series ')).toBe('series rule');
    expect(suggestionBasisLabel('something-else')).toBe('in your library');
  });
});
