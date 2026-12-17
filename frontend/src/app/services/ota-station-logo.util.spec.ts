import { callsignQuery, faviconCandidates, pickBestLogoMatch } from './ota-station-logo.util';

describe('ota-station-logo.util', () => {
  describe('callsignQuery', () => {
    it('extracts a bare callsign', () => {
      expect(callsignQuery('KJZZ')).toBe('KJZZ');
    });

    it('finds the callsign token inside composite labels', () => {
      expect(callsignQuery('94.1 KJZZ')).toBe('KJZZ');
      expect(callsignQuery('KJZZ HD1')).toBe('KJZZ');
    });

    it('rejects frequency and short tokens', () => {
      expect(callsignQuery('94.1')).toBe('');
      expect(callsignQuery('FM')).toBe('');
      expect(callsignQuery('HD1')).toBe('');
    });

    it('returns empty for empty labels', () => {
      expect(callsignQuery('')).toBe('');
      expect(callsignQuery(null)).toBe('');
      expect(callsignQuery(undefined)).toBe('');
    });
  });

  describe('pickBestLogoMatch', () => {
    const rows = [
      { name: 'Smooth Jazz 93.1', favicon: 'https://d/smooth.jpg', votes: 300 },
      { name: 'KJZZ 91.5', favicon: 'https://d/kjzz.jpg', votes: 120 },
      { name: 'KJZZ HD2 Sports', favicon: 'https://d/kjzz2.jpg', votes: 80 },
      { name: 'No Favicon Radio', favicon: '', votes: 9999 },
    ];

    it('returns null without a callsign', () => {
      expect(pickBestLogoMatch('', rows)).toBeNull();
    });

    it('returns null when nothing matches', () => {
      expect(pickBestLogoMatch('KXYZ', rows)).toBeNull();
    });

    it('prefers the exact-token row over a containment row', () => {
      // "JAZZ" as query: both KJZZ rows lack the token; Smooth Jazz 93.1 only
      // contains it — but a real exact row beats both.
      expect(pickBestLogoMatch('KJZZ', rows)).toBe('https://d/kjzz.jpg');
    });

    it('falls back to containment and breaks ties on votes', () => {
      const jazz = [
        { name: 'Smooth Jazz 93.1', favicon: 'https://d/a.jpg', votes: 10 },
        { name: 'The Jazz Café', favicon: 'https://d/b.jpg', votes: 500 },
      ];
      expect(pickBestLogoMatch('JAZZ', jazz)).toBe('https://d/b.jpg');
    });

    it('skips rows without favicons even when top-voted', () => {
      expect(pickBestLogoMatch('NO', rows)).toBeNull();
    });

    it('matches the HD variant token exactly', () => {
      expect(pickBestLogoMatch('KJZZ2', [{ name: 'KJZZ2 Sports', favicon: 'u1', votes: 5 },
        { name: 'KJZZ 91.5', favicon: 'u2', votes: 900 }])).toBe('u1');
    });
  });

  describe('faviconCandidates', () => {
    it('drops null/blank favicons and null lists', () => {
      expect(faviconCandidates(null)).toEqual([]);
      expect(faviconCandidates([
        { name: 'a', favicon: ' ' },
        { name: 'b', favicon: 'u' },
      ]).map((s) => s.name)).toEqual(['b']);
    });
  });
});
