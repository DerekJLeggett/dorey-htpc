import { describe, expect, it } from 'vitest';
import {
  enrichmentHoldDecision,
  enrichmentSettleDecision,
  ENRICHMENT_EMPTY_GRACE_MS,
} from './enrichment-hold.util';

/**
 * Broadcast metadata switches mid-song all the time (HD PSD → an ad, or a
 * station promo whose artist field is blank/station-named). These rules
 * keep the now-playing bar's artist bio/photo/album art on screen through
 * such transitions instead of catalog-blanking them.
 */
describe('enrichmentHoldDecision', () => {
  it('holds when the artist field vanishes mid-song (blank ad artist)', () => {
    expect(enrichmentHoldDecision({
      artistKey: '',
      stationKey: 'krq',
      retainedKey: 'fleetwood mac',
      lastArtistKey: 'fleetwood mac',
    })).toEqual({ hold: true, sameArtist: false });
  });

  it('holds when a promo stamps the STATION name into the artist field', () => {
    expect(enrichmentHoldDecision({
      artistKey: 'krq',
      stationKey: 'krq',
      retainedKey: 'fleetwood mac',
      lastArtistKey: 'fleetwood mac',
    })).toEqual({ hold: true, sameArtist: false });
  });

  it('does not hold on a blank artist when nothing is retained yet', () => {
    // Song-only ICY stations legitimately enrich with artist-less pairs.
    expect(enrichmentHoldDecision({
      artistKey: '',
      stationKey: 'krq',
      retainedKey: null,
      lastArtistKey: '',
    })).toEqual({ hold: false, sameArtist: false });
  });

  it('does not hold when the artist equals the station name only because nothing is retained', () => {
    expect(enrichmentHoldDecision({
      artistKey: 'krq',
      stationKey: 'krq',
      retainedKey: null,
      lastArtistKey: '',
    })).toEqual({ hold: false, sameArtist: false });
  });

  it('recognizes a real artist switch (no hold, no merge)', () => {
    expect(enrichmentHoldDecision({
      artistKey: 'the strokes',
      stationKey: 'krq',
      retainedKey: 'fleetwood mac',
      lastArtistKey: 'fleetwood mac',
    })).toEqual({ hold: false, sameArtist: false });
  });

  it('treats a same-artist track change as the merge path (no hold, no blank flash)', () => {
    expect(enrichmentHoldDecision({
      artistKey: 'fleetwood mac',
      stationKey: 'krq',
      retainedKey: 'fleetwood mac',
      lastArtistKey: 'fleetwood mac',
    })).toEqual({ hold: false, sameArtist: true });
  });
});

describe('enrichmentSettleDecision', () => {
  it('grace-holds the blank when an unknown "artist" catalogs to nothing while a panel is shown', () => {
    // A real-name ad passes the hold rules, then resolves empty: keep the
    // retained enrichment and schedule the time-boxed blank commit.
    expect(enrichmentSettleDecision({ hasField: false, retainedKey: 'fleetwood mac' }))
      .toEqual({ commitNow: false, scheduleGrace: true });
  });

  it('commits immediately when nothing is retained (no held panel to degrade)', () => {
    expect(enrichmentSettleDecision({ hasField: false, retainedKey: null }))
      .toEqual({ commitNow: true, scheduleGrace: false });
  });

  it('commits immediately when the lookup rendered something', () => {
    expect(enrichmentSettleDecision({ hasField: true, retainedKey: 'fleetwood mac' }))
      .toEqual({ commitNow: true, scheduleGrace: false });
  });

  it('defines a grace window an ad break actually fits (short switch)', () => {
    // Radio spot blocks run ~30–60 s; the grace must outcover them.
    expect(ENRICHMENT_EMPTY_GRACE_MS).toBeGreaterThan(60_000);
  });
});
