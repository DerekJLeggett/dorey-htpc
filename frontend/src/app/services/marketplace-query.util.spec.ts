import { CarQuery } from '../models/car-shopper.model';
import { marketplaceQueryFor, marketplaceUrlFor } from './marketplace-query.util';

describe('marketplaceQueryFor', () => {
  it('sends the car, not the bargain: a price, a radius and a year are not words a seller typed', () => {
    const query: CarQuery = {
      make: 'Ford',
      model: 'F-250',
      trim: 'Lariat',
      bodyStyle: 'Truck',
      drivetrain: '4WD',
      fuel: 'Diesel',
      priceMax: 30_000,
      yearMin: 2020,
      milesMax: 75_000,
      zip: '85345',
      distance: 200,
    };
    expect(marketplaceQueryFor({ label: 'Big trucks', query })).toBe(
      'Ford F-250 Lariat Truck 4WD Diesel',
    );
  });

  it('never repeats a word, and never ships a blank one', () => {
    const query: CarQuery = {
      make: '  Honda ',
      model: 'Civic',
      trim: 'civic',
      bodyStyle: 'Sedan',
      fuel: '',
    };
    expect(marketplaceQueryFor({ label: 'cars', query })).toBe('Honda Civic Sedan');
  });

  it('falls back to the watch label when the filters name no car, and to nothing at all', () => {
    expect(
      marketplaceQueryFor({ label: 'Anything under $20,000', query: { priceMax: 20_000 } }),
    ).toBe('Anything under $20,000');
    expect(marketplaceQueryFor({ label: '   ', query: null })).toBe('');
    expect(marketplaceQueryFor({})).toBe('');
  });
});

describe('marketplaceUrlFor', () => {
  it('encodes the words for Marketplace’s own search', () => {
    expect(marketplaceUrlFor('crew cab f-250')).toBe(
      'https://www.facebook.com/marketplace/search/?query=crew%20cab%20f-250',
    );
    // A slash and an ampersand have to survive as data, not as URL structure.
    expect(marketplaceUrlFor('F-250/AWD & 4x4')).toBe(
      'https://www.facebook.com/marketplace/search/?query=F-250%2FAWD%20%26%204x4',
    );
  });

  it('opens the front page rather than searching for an empty string', () => {
    expect(marketplaceUrlFor('')).toBe('https://www.facebook.com/marketplace/');
    expect(marketplaceUrlFor('   ')).toBe('https://www.facebook.com/marketplace/');
  });
});
