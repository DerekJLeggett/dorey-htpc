import { audioRenditionLabel } from './audio-rendition.util';

describe('audioRenditionLabel', () => {
  it('prefers the rendition name the head-end wrote', () => {
    expect(audioRenditionLabel({ name: 'English (US)', lang: 'en' }, 0)).toBe('English (US)');
    expect(audioRenditionLabel({ name: 'Comentario', lang: 'spa' }, 1)).toBe('Comentario');
  });

  it('names a bare language code in words, because "spa" tells nobody anything', () => {
    expect(audioRenditionLabel({ lang: 'spa' }, 0)).toBe('Spanish');
    expect(audioRenditionLabel({ lang: 'en' }, 1)).toBe('English');
  });

  it('treats a name that is only the language code as no name', () => {
    expect(audioRenditionLabel({ name: 'en', lang: 'en' }, 0)).toBe('English');
    expect(audioRenditionLabel({ name: 'EN ', lang: 'en' }, 0)).toBe('English');
  });

  it('passes an unknown language code through, upper-cased', () => {
    expect(audioRenditionLabel({ lang: 'xx' }, 0)).toBe('XX');
  });

  it('numbers a rendition that declares nothing at all', () => {
    expect(audioRenditionLabel({}, 0)).toBe('Track 1');
    expect(audioRenditionLabel({}, 2)).toBe('Track 3');
    expect(audioRenditionLabel(null, 1)).toBe('Track 2');
    expect(audioRenditionLabel(undefined, 0)).toBe('Track 1');
  });
});
