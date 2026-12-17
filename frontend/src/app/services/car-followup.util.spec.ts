import { isEmptyCarQuery, numericArg, refineCarQuery } from './car-followup.util';

describe('numericArg', () => {
  // A model writes the same budget four ways; all four are one number.
  it('reads a number, a numeric string and the wrapper a model emits', () => {
    expect(numericArg(20_000)).toBe(20_000);
    expect(numericArg('20000')).toBe(20_000);
    expect(numericArg('$20,000')).toBe(20_000);
    expect(numericArg({ $: '20000' })).toBe(20_000);
    expect(numericArg({ value: 19_995 })).toBe(19_995);
  });

  it('refuses what is not a positive number', () => {
    expect(numericArg(null)).toBeNull();
    expect(numericArg(undefined)).toBeNull();
    expect(numericArg('')).toBeNull();
    expect(numericArg('cheap')).toBeNull();
    expect(numericArg(0)).toBeNull();
    expect(numericArg({})).toBeNull();
  });
});

describe('refineCarQuery', () => {
  it('carries the car from the last search when the turn names none', () => {
    const previous = { make: 'Toyota', model: 'Camry', state: 'AZ', used: true, limit: 6 };
    const { query, inherited } = refineCarQuery(previous, { priceMax: 20_000, limit: 6 });

    expect(query).toEqual({
      make: 'Toyota',
      model: 'Camry',
      state: 'AZ',
      used: true,
      priceMax: 20_000,
      limit: 6,
    });
    expect(inherited).toEqual(['Toyota', 'Camry', 'in AZ']);
  });

  it('carries the year range when the turn states none', () => {
    const previous = { make: 'Toyota', model: 'Camry', yearMin: 2019, yearMax: 2022, limit: 6 };
    const { query, inherited } = refineCarQuery(previous, { priceMax: 20_000, limit: 6 });

    expect(query).toEqual({
      make: 'Toyota',
      model: 'Camry',
      yearMin: 2019,
      yearMax: 2022,
      priceMax: 20_000,
      limit: 6,
    });
    expect(inherited).toContain('2019–2022');
  });

  it('takes a restated year instead of mixing it with the old range', () => {
    const previous = { make: 'Toyota', yearMin: 2019, yearMax: 2022 };
    const { query, inherited } = refineCarQuery(previous, { yearMin: 2023 });

    expect(query.yearMin).toBe(2023);
    expect(query.yearMax).toBeUndefined();
    expect(inherited).not.toContain('2019–2022');
  });

  it('names a one-sided inherited year in words', () => {
    const { inherited } = refineCarQuery({ make: 'Honda', yearMin: 2020 }, { priceMax: 15_000 });

    expect(inherited).toContain('2020 or newer');
  });

  it('does not carry a car the person replaced', () => {
    const previous = { make: 'Toyota', model: 'Camry', limit: 6 };
    const { query, inherited } = refineCarQuery(previous, { make: 'Honda', priceMax: 20_000 });

    expect(query).toEqual({ make: 'Honda', priceMax: 20_000 });
    expect(query.model).toBeUndefined();
    expect(inherited).toEqual([]);
  });

  it('is a plain search when there was no earlier one', () => {
    const { query, inherited } = refineCarQuery(null, { make: 'Honda' });

    expect(query).toEqual({ make: 'Honda' });
    expect(inherited).toEqual([]);
  });

  it('keeps a condition the person just spoke over the earlier one', () => {
    const previous = { make: 'Toyota', used: true };
    const { query } = refineCarQuery(previous, { used: false, priceMax: 40_000 });

    expect(query.used).toBe(false);
    expect(query.make).toBe('Toyota');
  });
});

describe('isEmptyCarQuery', () => {
  // The bench model's answer to "find me a car": every field blank, which is a
  // request to search the whole country at the day's expense.
  it('is empty when a plan names nothing, however the blanks are spelled', () => {
    expect(
      isEmptyCarQuery({
        make: '',
        model: '',
        state: '',
        yearMin: null,
        yearMax: null,
        priceMax: null,
        milesMax: null,
        limit: 6,
      }),
    ).toBe(true);
    expect(isEmptyCarQuery({ limit: 6 })).toBe(true);
  });

  it('is not empty once anything narrows the search', () => {
    expect(isEmptyCarQuery({ make: 'Toyota', limit: 6 })).toBe(false);
    expect(isEmptyCarQuery({ state: 'AZ', limit: 6 })).toBe(false);
    expect(isEmptyCarQuery({ yearMin: 2019, limit: 6 })).toBe(false);
    expect(isEmptyCarQuery({ priceMax: 20_000, limit: 6 })).toBe(false);
    expect(isEmptyCarQuery({ milesMax: 60_000, limit: 6 })).toBe(false);
  });
});
