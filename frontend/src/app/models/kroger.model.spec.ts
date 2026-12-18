import { describe, expect, it } from 'vitest';

import { money, onOffer, shelfLine } from './kroger.model';
import type { KrogerProduct } from './kroger.model';

function product(overrides: Partial<KrogerProduct> = {}): KrogerProduct {
  return {
    upc: '000111',
    description: 'Milk',
    brand: 'Test',
    size: '1 gal',
    categories: ['Dairy'],
    regular: 4.99,
    promo: null,
    stockLevel: 'in stock',
    aisle: 'Aisle 12',
    image: null,
    ...overrides,
  };
}

describe('kroger model helpers', () => {
  it('joins size and aisle in the shelf line and drops blank parts', () => {
    expect(shelfLine(product())).toBe('1 gal · Aisle 12');
    expect(shelfLine(product({ size: null }))).toBe('Aisle 12');
    expect(shelfLine(product({ aisle: '  ' }))).toBe('1 gal');
    expect(shelfLine(product({ size: null, aisle: null }))).toBeNull();
    expect(shelfLine(product({ size: '   ', aisle: '' }))).toBeNull();
  });

  it('flags an offer only on a positive promo below the regular price', () => {
    expect(onOffer(product({ promo: null }))).toBe(false);
    expect(onOffer(product({ promo: 0 }))).toBe(false);
    expect(onOffer(product({ promo: -1 }))).toBe(false);
    expect(onOffer(product({ promo: 3, regular: null }))).toBe(true);
    expect(onOffer(product({ promo: 3, regular: 5 }))).toBe(true);
    expect(onOffer(product({ promo: 5, regular: 5 }))).toBe(false);
    expect(onOffer(product({ promo: 6, regular: 5 }))).toBe(false);
  });

  it('formats money to two decimals and leaves a missing price blank', () => {
    expect(money(null)).toBe('');
    expect(money(0)).toBe('$0.00');
    expect(money(3.5)).toBe('$3.50');
    expect(money(12.345)).toBe('$12.35');
  });
});
