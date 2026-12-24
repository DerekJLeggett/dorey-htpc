import { describe, expect, it } from 'vitest';

import { tvAiringCategory, tvCategoryColor, tvCategoryTextColor } from './tv-category.util';

describe('tvAiringCategory', () => {
  it('uses explicit movie type even when the guide genre is only drama or action', () => {
    expect(tvAiringCategory({ category: 'Drama', entityType: 'movie' })).toBe('Movies');
    expect(tvAiringCategory({ category: 'Action', showType: 'movie' })).toBe('Movies');
    expect(tvAiringCategory({ genres: ['Comedy', 'Action'], entity_type: 'film' })).toBe('Movies');
    expect(tvAiringCategory({ category: 'no info available', showType: 'movie' })).toBe('Movies');
    expect(tvAiringCategory({ genres: ['Drama', 'Movie'] })).toBe('Movies');
  });

  it('recognizes Schedules Direct movie ids when type metadata is absent', () => {
    expect(tvAiringCategory({ category: 'Drama', sdProgramId: 'MV123456' })).toBe('Movies');
    expect(tvAiringCategory({ category: 'Drama, Action, Movie' })).toBe('Movies');
  });

  it('uses the first recognized genre when media type is not supplied', () => {
    expect(tvAiringCategory({ category: 'News, Politics' })).toBe('News');
    expect(tvAiringCategory({ categories: ['Sports', 'Football'] })).toBe('Sports');
    expect(tvAiringCategory({ category: 'Comedy film' })).toBe('Movies');
    expect(tvAiringCategory({ category: 'Documentary, History' })).toBe('Documentary');
    expect(tvAiringCategory({ category: 'Cooking' })).toBe('Lifestyle');
    expect(tvAiringCategory({ category: 'Unknown category' })).toBeNull();
  });

  it('covers every other supported top-level TV category', () => {
    const cases: Array<[string, string]> = [
      ['Weather forecast', 'Weather'],
      ['American football', 'Sports'],
      ['Sitcom', 'Comedy'],
      ['Soap opera', 'Drama'],
      ['Cartoon', 'Kids'],
      ['Jazz concert', 'Music'],
      ['Wildlife', 'Documentary'],
      ['How-to', 'Education'],
      ['Gospel', 'Religious'],
      ['Teleshopping', 'Shopping'],
      ['Travel', 'Travel'],
      ['Home and Garden', 'Lifestyle'],
      ['Vintage classics', 'Classic'],
    ];
    for (const [category, expected] of cases) {
      expect(tvAiringCategory({ category })).toBe(expected);
    }
  });
});

describe('tvCategoryColor', () => {
  it('uses bucket and exact genre colours', () => {
    expect(tvCategoryColor('News')).toBe('#e53935');
    expect(tvCategoryColor({ category: 'American football' })).toBe('#43a047');
    expect(tvCategoryColor({ category: 'Drama' })).toBe('#5e35b1');
    expect(tvCategoryColor({ category: 'drama' })).toBe('#5e35b1');
  });

  it('falls back to a neutral tint for unknown input', () => {
    expect(tvCategoryColor(null)).toBe('#e3eaf7');
    expect(tvCategoryColor({ category: 'Unknown category' })).toBe('#e3eaf7');
  });

  it('picks readable text for light and dark chips', () => {
    expect(tvCategoryTextColor('News')).toBe('#ffffff');
    expect(tvCategoryTextColor('Kids')).toBe('#111827');
  });
});
