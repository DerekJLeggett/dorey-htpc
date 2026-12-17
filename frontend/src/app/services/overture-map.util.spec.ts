import {
  OVERTURE_STREETS_MAX,
  forgetOvertureStreet,
  legacyOvertureUrl,
  overtureUrlFor,
  parseOvertureStreets,
  rememberOvertureStreet,
  serializeOvertureStreets,
  streetKey,
} from './overture-map.util';

describe('overture street memory', () => {
  const citizen = { lat: 33.4484, lon: -112.074 };
  const north = [
    citizen,
    { lat: 33.4524, lon: -112.074 },
    { lat: 33.4584, lon: -112.074 },
  ];

  it('keys a street by where it starts and ends, not by its rows', () => {
    const key = streetKey(north);
    expect(key).toBe('33.4484,-112.0740>33.4584,-112.0740');
    // A re-read roam stitches slightly different nodes; the geometry is the
    // street, so both ends are what it is looked up by.
    expect(
      streetKey([
        { lat: 33.44841, lon: -112.07402 },
        { lat: 33.45838, lon: -112.07404 },
      ]),
    ).toBe(key);
    // Two streets sharing a corner differ by where they end.
    expect(streetKey([citizen, { lat: 33.4484, lon: -112.064 }])).not.toBe(key);
  });

  it('names no street from one point, one spot, or an unplaceable row', () => {
    expect(streetKey([])).toBeNull();
    expect(streetKey([citizen])).toBeNull();
    expect(streetKey([citizen, { ...citizen }])).toBeNull();
    // A row nothing can place is not an end point, so what is left is one.
    expect(streetKey([citizen, { lat: Number.NaN, lon: -112.074 }])).toBeNull();
  });

  it('remembers one street without disturbing the others, newest first', () => {
    const a = streetKey(north) as string;
    const b = 'other';
    let list = rememberOvertureStreet([], a, 'https://x/a.pmtiles', 1000);
    list = rememberOvertureStreet(list, b, 'https://x/b.pmtiles', 2000);
    expect(list.map((row) => row.key)).toEqual([b, a]);
    expect(overtureUrlFor(list, a)).toBe('https://x/a.pmtiles');

    // Drawing it again moves the entry to the front with the new stamp, and
    // still leaves one row for that street.
    list = rememberOvertureStreet(list, a, 'https://x/a2.pmtiles', 3000);
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({ key: a, url: 'https://x/a2.pmtiles', atMs: 3000 });
    expect(overtureUrlFor(list, b)).toBe('https://x/b.pmtiles');
  });

  it('turns Overture off for one street, and an empty address is the same press', () => {
    const a = 'a';
    const b = 'b';
    const list = [
      { key: a, url: 'https://x/a.pmtiles', atMs: 2 },
      { key: b, url: 'https://x/b.pmtiles', atMs: 1 },
    ];
    expect(overtureUrlFor(forgetOvertureStreet(list, a), a)).toBe('');
    expect(overtureUrlFor(forgetOvertureStreet(list, a), b)).toBe(
      'https://x/b.pmtiles',
    );
    const cleared = rememberOvertureStreet(list, a, '', 3);
    expect(cleared.map((row) => row.key)).toEqual([b]);
    expect(overtureUrlFor(cleared, a)).toBe('');
  });

  it('keeps a street with no key for the session, never in the map', () => {
    expect(rememberOvertureStreet([], null, 'https://x/a.pmtiles', 1)).toEqual([]);
    expect(rememberOvertureStreet([], '', 'https://x/a.pmtiles', 1)).toEqual([]);
    expect(overtureUrlFor([], null)).toBe('');
    expect(overtureUrlFor([], 'unknown')).toBe('');
  });

  it('reads a missing, truncated or older value as an empty map', () => {
    expect(parseOvertureStreets(null)).toEqual([]);
    expect(parseOvertureStreets('')).toEqual([]);
    expect(parseOvertureStreets('{"key":"a"}')).toEqual([]);
    expect(parseOvertureStreets('not json')).toEqual([]);
    expect(
      parseOvertureStreets('[{"key":"a","url":"https://x/a.pmtiles"}]'),
    ).toEqual([{ key: 'a', url: 'https://x/a.pmtiles', atMs: 0 }]);
  });

  it('drops rows that name no street or no address, and a repeated street', () => {
    const raw = JSON.stringify([
      { key: ' a ', url: ' https://x/a.pmtiles ', atMs: 5 },
      { key: 'a', url: 'https://x/again.pmtiles', atMs: 6 },
      { key: '', url: 'https://x/none.pmtiles' },
      { key: 'b' },
      { key: 'c', url: '' },
      null,
      'street',
    ]);
    expect(parseOvertureStreets(raw)).toEqual([
      { key: 'a', url: 'https://x/a.pmtiles', atMs: 5 },
    ]);
  });

  it('caps the map, keeps the newest, and round-trips through its own writer', () => {
    let list = rememberOvertureStreet([], 'first', 'https://x/first.pmtiles', 1);
    for (let index = 0; index < OVERTURE_STREETS_MAX + 12; index += 1) {
      list = rememberOvertureStreet(
        list,
        `street-${index}`,
        `https://x/${index}.pmtiles`,
        index + 2,
      );
    }
    expect(list).toHaveLength(OVERTURE_STREETS_MAX);
    expect(list[0].key).toBe(`street-${OVERTURE_STREETS_MAX + 11}`);
    expect(overtureUrlFor(list, 'first')).toBe('');

    const back = parseOvertureStreets(serializeOvertureStreets(list));
    expect(back).toEqual(list);
  });

  it('hands the older single address on, and refuses one that cannot be drawn', () => {
    expect(legacyOvertureUrl(' https://example.org/city.pmtiles ')).toBe(
      'https://example.org/city.pmtiles',
    );
    expect(legacyOvertureUrl('ftp://example.org/city.pmtiles')).toBe('');
    expect(legacyOvertureUrl('city.pmtiles')).toBe('');
    expect(legacyOvertureUrl(null)).toBe('');
    expect(legacyOvertureUrl('')).toBe('');
  });
});
