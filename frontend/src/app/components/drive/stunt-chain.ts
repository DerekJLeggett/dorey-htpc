/**
 * The stunt chain: what a drive earns for being DRIVEN rather than held.
 *
 * A free roam pays one point per 100 m, which is a reward for distance and not
 * for skill — holding the throttle down a straight street earns exactly as much
 * as carrying a drift through a corner, and a crest taken flat out earns
 * nothing at all. This module is the other half: a drift, an air and a pass
 * close enough to read the other car's paint chain together into a multiplier,
 * and the chain lapses when the driving stops being interesting.
 *
 * Everything here is arithmetic over the page's own signals — no clock it does
 * not own, no DOM, no room — so "did that count?" is answered by one function
 * and pinned by `drive/test/stunt-chain.test.mjs` rather than by a screenshot.
 *
 * WHAT THE CHAIN IS NOT: it is not the room's score. A room owns its own points
 * and its own hits, and a page-side chain there would be a second scoreboard
 * disagreeing with the first, so the caller steps this only while driving alone.
 */

/** What last moved the chain: the word the HUD puts beside the multiplier. */
export type StuntKind = 'drift' | 'air' | 'landing' | 'nearmiss';

export const STUNT = {
  /**
   * How long a chain survives with nothing added.
   *
   * Long enough to link one corner's drift to the next straight's crest, short
   * enough that a chain is a run of driving rather than a session's total: at
   * 2.6 s a chain has to be fed, which is the whole point of a chain.
   */
  windowMs: 2_600,
  /**
   * Points per multiplier step.
   *
   * 180 was "about four seconds of a hard drift", and a street never gives four
   * seconds: the most a corner offers is one 90° turn held at full lock, which
   * is 2.7 s and paid 52 points from a 25 mph entry and 97 from a 50 mph one
   * (MEASURED through `stepVehicle` on this bench). So ×2 was unreachable and
   * the multiplier was decoration. A street slide is shorter still — a real
   * drive (2026-12-11) carried 6-8° at 40-50 mph for under two seconds before a
   * wall, paying about 20-26 points a second — so 60 was a step too far even
   * then. 40 puts the first step inside one corner's own slide.
   */
  pointsPerStep: 40,
  /**
   * The ceiling. Above ×8 a drift pays more per second than a lap does, and a
   * number that only ever climbs stops meaning "this run was good".
   */
  maxChain: 8,
  /** A drift is a SLIDE at SPEED: a car creeping round a corner is parking. */
  driftMinMph: 20,
  /**
   * A slide pays from the angle the TYRES call a drift, not a bigger one.
   *
   * The car carries 5.9° at 30 mph of full lock (`slipDeg` in drive.util), and
   * the HUD already says "Drift" from 4° (`slipNoticeDeg`); an 8° floor meant a
   * corner at a street's own speed was announced as a drift and paid nothing.
   */
  driftMinDeg: 4,
  driftRate: 12,
  driftRatePerDeg: 2.4,
  driftMaxRate: 46,
  /** Air is measured over the road, and only counts while the car is moving. */
  airMinM: 1.1,
  airMinMph: 16,
  airRate: 22,
  /** The landing bonus is priced by the height the car actually reached. */
  airLandingPerM: 18,
  airLandingMinM: 0.5,
  /** A pass is worth a burst, and it is the risky one. */
  nearMissPoints: 40,
  nearMissMinMph: 25,
  nearMissMinM: 4,
  nearMissMaxM: 11,
  nearMissWindowMs: 5_000,
} as const;

export interface StuntChainState {
  /** Every stunt point earned this session. Fractional between frames. */
  points: number;
  /** Points in the CURRENT chain — what the multiplier is priced from. */
  chainPoints: number;
  /** The multiplier now, 1…`STUNT.maxChain`. */
  chain: number;
  /** When the chain lapses, on the caller's clock. */
  untilMs: number;
  /** The highest multiplier reached this session. */
  best: number;
  /** The peak height of the air the car is in, in metres. */
  airPeakM: number;
  /** Whether the car was over the road on the last step. */
  airborne: boolean;
}

export const STUNT_CHAIN_START: StuntChainState = {
  points: 0,
  chainPoints: 0,
  chain: 1,
  untilMs: 0,
  best: 1,
  airPeakM: 0,
  airborne: false,
};

/** One frame of driving, as the chain reads it. */
export interface StuntSample {
  dtSec: number;
  speedMph: number;
  slipDeg: number;
  /** Metres over the road: the hop, the crest, or either. */
  airMetres: number;
  /** The frame was stopped or hit: a chain is clean driving, so this ends it. */
  broken: boolean;
}

/** What a step did, for the HUD and for the sentence a new best earns. */
export interface StuntStep {
  state: StuntChainState;
  /** Points this step added, multiplier included. Fractional for rate gains. */
  gained: number;
  kind: StuntKind | null;
  /** The multiplier rose on this step. */
  chainUp: boolean;
  /** The chain lapsed or was broken on this step. */
  ended: boolean;
}

/** The multiplier a number of chained points is worth. */
export function chainFor(chainPoints: number): number {
  const points = Number.isFinite(chainPoints) ? Math.max(0, chainPoints) : 0;
  return Math.min(STUNT.maxChain, 1 + Math.floor(points / STUNT.pointsPerStep));
}

/** How far the chain is through its current step, 0…1, for the HUD's bar. */
export function stuntPower(state: StuntChainState): number {
  if (state.chain >= STUNT.maxChain) {
    return 1;
  }
  const into = state.chainPoints % STUNT.pointsPerStep;
  return Math.max(0, Math.min(1, into / STUNT.pointsPerStep));
}

/** The word beside the multiplier: `Drift`, `Air`, `Near miss`. */
export function stuntLabel(kind: StuntKind | null): string {
  switch (kind) {
    case 'drift':
      return 'Drift';
    case 'air':
      return 'Air';
    case 'landing':
      return 'Landing';
    case 'nearmiss':
      return 'Near miss';
    default:
      return 'Chain';
  }
}

/** A lapsed chain: the multiplier is back to one, the points are kept. */
function lapsed(state: StuntChainState): StuntChainState {
  return {
    ...state,
    chain: 1,
    chainPoints: 0,
    best: Math.max(state.best, state.chain),
  };
}

/**
 * One frame of the chain.
 *
 * The order is deliberate: a lapsed or broken chain is closed FIRST, so a
 * frame that both ends a chain and earns points earns them at ×1 rather than
 * carrying the old multiplier into a new run. `broken` is checked before the
 * clock because a collision is a fact about the frame, while the clock is only
 * the absence of one.
 */
export function stepStuntChain(
  state: StuntChainState,
  sample: StuntSample,
  nowMs: number,
): StuntStep {
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  const dt = Number.isFinite(sample.dtSec) ? Math.max(0, Math.min(sample.dtSec, 0.25)) : 0;
  const speedMph = Number.isFinite(sample.speedMph) ? Math.abs(sample.speedMph) : 0;
  const slipDeg = Number.isFinite(sample.slipDeg) ? Math.abs(sample.slipDeg) : 0;
  const airM = Number.isFinite(sample.airMetres) ? Math.max(0, sample.airMetres) : 0;

  // A wall is not a frame of good driving: the chain closes before this frame
  // earns anything, so a crash that lands mid-drift is worth nothing rather
  // than being paid the slide it interrupted.
  if (sample.broken) {
    return { state: lapsed(state), gained: 0, kind: null, chainUp: false, ended: true };
  }
  const live = state.chain > 1 || state.chainPoints > 0;
  const ended = live && now >= state.untilMs;
  const base = ended ? lapsed(state) : state;
  const chain = base.chain;

  let gained = 0;
  let kind: StuntKind | null = null;
  let airborne = base.airborne;
  let airPeakM = base.airPeakM;

  if (airM >= STUNT.airMinM && speedMph >= STUNT.airMinMph) {
    // Over the road: the chain is fed while it lasts, and the peak is kept for
    // the landing bonus — a crest is only worth what it was high.
    airborne = true;
    airPeakM = Math.max(airPeakM, airM);
    gained += STUNT.airRate * chain * dt;
    kind = 'air';
  } else if (airborne) {
    // The wheels are back down. A hop that never left the road is not a landing.
    airborne = false;
    if (airPeakM >= STUNT.airLandingMinM) {
      gained += Math.round(airPeakM * STUNT.airLandingPerM) * chain;
      kind = 'landing';
    }
    airPeakM = 0;
  }

  if (speedMph >= STUNT.driftMinMph && slipDeg >= STUNT.driftMinDeg) {
    const rate = Math.min(
      STUNT.driftMaxRate,
      STUNT.driftRate + (slipDeg - STUNT.driftMinDeg) * STUNT.driftRatePerDeg,
    );
    gained += rate * chain * dt;
    // Air and a landing are the rarer event; a slide that happens under them is
    // the same moment and must not rename it.
    kind = kind ?? 'drift';
  }

  if (gained <= 0) {
    return {
      state: { ...base, airborne, airPeakM },
      gained: 0,
      kind: null,
      chainUp: false,
      ended,
    };
  }

  const chainPoints = base.chainPoints + gained;
  const next = chainFor(chainPoints);
  return {
    state: {
      points: base.points + gained,
      chainPoints,
      chain: next,
      untilMs: now + STUNT.windowMs,
      best: Math.max(base.best, next),
      airPeakM,
      airborne,
    },
    gained,
    kind,
    chainUp: next > chain,
    ended,
  };
}

/**
 * A pass close enough to count: the burst is worth the multiplier it lands in.
 *
 * Called by the page rather than by `stepStuntChain` because "how close is
 * close" is the same geometry the collision test uses, and two answers to that
 * question would be a hit the page and the chain disagree about.
 *
 * A pass CASHES IN the chain; it does not build it. MEASURED on a real street
 * (bench 2026-12-11, the throttle held down a road with traffic): passes alone
 * took the multiplier to ×8 in fourteen seconds, because each one added
 * `nearMissPoints × chain` to the chain's own total — free traffic fed the cap
 * without a single corner. The multiplier is what the DRIVING built; a pass is
 * worth points at that multiplier and keeps the clock open, which is reward
 * enough for something the traffic did.
 */
export function awardNearMiss(state: StuntChainState, nowMs: number): StuntStep {
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  const live = state.chain > 1 || state.chainPoints > 0;
  if (live && now >= state.untilMs) {
    // A lapsed chain is not resurrected by a pass: it closes first.
    return { state: lapsed(state), gained: 0, kind: null, chainUp: false, ended: true };
  }
  const gained = Math.round(STUNT.nearMissPoints * state.chain);
  // `chainPoints` is deliberately unchanged: the burst is paid, not banked.
  const next = chainFor(state.chainPoints);
  return {
    state: {
      ...state,
      points: state.points + gained,
      chain: next,
      untilMs: now + STUNT.windowMs,
      best: Math.max(state.best, next),
    },
    gained,
    kind: 'nearmiss',
    chainUp: false,
    ended: false,
  };
}
