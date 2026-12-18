import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MAP_RADIUS_MI,
  MAP_RADIUS_KEY,
  readMapRadiusMiles,
  rememberMapRadiusMiles,
} from './map-radius';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('map radius storage', () => {
  it('reads the default when nothing is stored or the value is junk', () => {
    expect(readMapRadiusMiles()).toBe(DEFAULT_MAP_RADIUS_MI);
    localStorage.setItem(MAP_RADIUS_KEY, 'not-a-number');
    expect(readMapRadiusMiles()).toBe(DEFAULT_MAP_RADIUS_MI);
    localStorage.setItem(MAP_RADIUS_KEY, '3');
    expect(readMapRadiusMiles()).toBe(3);
    localStorage.setItem(MAP_RADIUS_KEY, '999');
    expect(readMapRadiusMiles()).toBe(20);
  });

  it('clamps before remembering and answers with the value kept', () => {
    expect(rememberMapRadiusMiles('10')).toBe(10);
    expect(localStorage.getItem(MAP_RADIUS_KEY)).toBe('10');
    expect(rememberMapRadiusMiles(0)).toBe(DEFAULT_MAP_RADIUS_MI);
    expect(localStorage.getItem(MAP_RADIUS_KEY)).toBe(String(DEFAULT_MAP_RADIUS_MI));
    expect(rememberMapRadiusMiles('50')).toBe(20);
  });

  it('still applies a radius when storage cannot be read or written', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readMapRadiusMiles()).toBe(DEFAULT_MAP_RADIUS_MI);
    expect(rememberMapRadiusMiles(7)).toBe(7);
  });
});
