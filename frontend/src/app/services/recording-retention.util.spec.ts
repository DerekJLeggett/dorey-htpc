import {
  BROWSER_HIGH_WATER,
  BROWSER_LOW_WATER,
  browserSpacePressure,
  loadPolicy,
} from './recording-retention.util';

const GiB = 1024 ** 3;

/**
 * The browser-mode low-disk rule used to compare the origin's storage QUOTA
 * against `minFreeGb` (a desktop disk floor, default 10 GB): a profile whose
 * quota is smaller than the floor read as permanently "low on space" and its
 * entire recordings library was deleted on the next sweep — the e2e seed
 * vanished on page load (bench 2026-10-16, 3 GiB Chromium quota).
 */
describe('browserSpacePressure', () => {
  it('stays quiet while the library fits in a small quota', () => {
    // The e2e environment: 3 GiB quota, a few hundred KiB of recordings.
    expect(browserSpacePressure(3 * GiB, 300 * 1024)).toBe(0);
    expect(browserSpacePressure(60 * GiB, 20 * GiB)).toBe(0);
  });

  it('stays quiet right up to the high-water mark', () => {
    expect(browserSpacePressure(GiB, GiB * BROWSER_HIGH_WATER - 1)).toBe(0);
    expect(browserSpacePressure(GiB, GiB * BROWSER_HIGH_WATER)).toBeGreaterThan(0);
  });

  it('frees down to the low-water mark once storage is under pressure', () => {
    const quota = 10 * GiB;
    const usage = 9.5 * GiB;
    const needed = browserSpacePressure(quota, usage);
    expect(needed).toBeCloseTo(usage - quota * BROWSER_LOW_WATER, 0);
    // Freeing exactly `needed` lands on the target, not past it.
    expect(usage - needed).toBeCloseTo(quota * BROWSER_LOW_WATER, 0);
  });

  it('handles an origin already over its quota', () => {
    const quota = 2 * GiB;
    const usage = 3 * GiB;
    expect(browserSpacePressure(quota, usage)).toBeCloseTo(usage - quota * BROWSER_LOW_WATER, 0);
  });

  it('reports nothing when the budget is unknown', () => {
    expect(browserSpacePressure(0, 1024)).toBe(0);
    expect(browserSpacePressure(-1, 1024)).toBe(0);
    expect(browserSpacePressure(Number.NaN, 1024)).toBe(0);
    expect(browserSpacePressure(GiB, Number.NaN)).toBe(0);
  });
});

describe('retention policy defaults', () => {
  it('ships auto-delete on, with the desktop floor as the GB setting', () => {
    localStorage.removeItem('dvr-retention:policy');
    expect(loadPolicy()).toEqual({ autoDeleteLowDisk: true, minFreeGb: 10 });
  });

  it('merges a stored policy over the defaults', () => {
    localStorage.setItem('dvr-retention:policy', JSON.stringify({ minFreeGb: 50 }));
    expect(loadPolicy()).toEqual({ autoDeleteLowDisk: true, minFreeGb: 50 });
    localStorage.removeItem('dvr-retention:policy');
  });
});
