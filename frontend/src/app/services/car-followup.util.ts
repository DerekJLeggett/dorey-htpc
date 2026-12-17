import { CarQuery } from '../models/car-shopper.model';

/**
 * A spoken car request, and what it inherited from the one before it.
 *
 * "What about under twenty grand?" names no car. Searched literally it asks
 * Auto.dev for every car under $20,000 in the country — one of the day's
 * twenty-five lookups spent on an answer the person did not want. A turn that
 * names no make and no model is therefore a REFINEMENT of the last search,
 * which is what the conversation window in the voice service is for.
 *
 * A turn that names a car REPLACES it: "what about a Civic?" must not keep the
 * Camry's model, and an inherited state would silently shrink the results to a
 * corner of the country.
 *
 * A year range nobody restated belongs to the same car, so it is carried too:
 * "under twenty grand?" asked of a 2019-or-newer Camry must not start offering
 * 2004s. A turn that states EITHER bound replaces the pair, because mixing a
 * spoken maximum with an inherited minimum would invent a range nobody asked
 * for.
 */
export interface CarFollowUp {
  query: CarQuery;
  /** What the person did not say again, in words, for the transcript. */
  inherited: string[];
}

function named(value?: string | null): string | null {
  const text = (value ?? '').trim();
  return text ? text : null;
}

/**
 * A numeric tool argument, however the model wrote it. A model that means
 * 20000 writes `20000`, `"20000"`, `"$20,000"`, and — measured on media-box
 * 2026-11-12 — `{"$":"20000"}`. Every one of those is the same budget, and a
 * coercion that only accepts the first two silently drops the number the
 * assistant just asked for. Shared with the live voice spec, so the check
 * reads the plan exactly the way the app does.
 */
export function numericArg(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  }
  if (typeof value === 'string') {
    const digits = value.replace(/[^0-9.]/g, '');
    const parsed = Number(digits);
    return digits !== '' && Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['$', 'value', 'amount', 'number']) {
      if (key in record) return numericArg(record[key]);
    }
  }
  return null;
}

/**
 * The shell's query from a spoken tool call's arguments, however the model
 * spelled them. One reader for both places a plan's car details are used: the
 * executor, and the "hold these while I ask" path (a question must not lose
 * the car it was asking about).
 */
export function carQueryFromArgs(
  args: Record<string, unknown> | undefined,
  limit = 6,
): CarQuery {
  const text = (key: string): string | null => {
    const value = args?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
  return {
    make: text('make'),
    model: text('model'),
    yearMin: numericArg(args?.['yearMin'] ?? args?.['year_min']),
    yearMax: numericArg(args?.['yearMax'] ?? args?.['year_max']),
    priceMax: numericArg(args?.['priceMax'] ?? args?.['price_max']),
    milesMax: numericArg(args?.['milesMax'] ?? args?.['miles_max']),
    state: text('state'),
    // An unnamed condition is "either", never a silent "used only" — the same
    // fail-open rule the MCP tool follows.
    used:
      args?.['used'] === false ? false : args?.['used'] === true ? true : null,
    limit,
  };
}

/**
 * A plan that names NOTHING is not a search.
 *
 * The bench's model answered "find me a car" with a `car_search` whose every
 * field was blank (`""`/`"0"`), and the shell would have sent that to Auto.dev
 * as "any car" — one of the day's lookups spent on a guess (2026-11-12).
 * Nothing named is the question the planner's own `ask` would have been.
 */
export function isEmptyCarQuery(query: CarQuery): boolean {
  return (
    named(query.make) === null &&
    named(query.model) === null &&
    named(query.state) === null &&
    (query.yearMin ?? null) === null &&
    (query.yearMax ?? null) === null &&
    (query.priceMax ?? null) === null &&
    (query.milesMax ?? null) === null
  );
}

/** How a carried year range reads in the transcript. */
function yearWords(min: number | null, max: number | null): string {
  if (min !== null && max !== null) return `${min}–${max}`;
  if (min !== null) return `${min} or newer`;
  return `${max} or older`;
}

export function refineCarQuery(previous: CarQuery | null, next: CarQuery): CarFollowUp {
  const fresh: CarFollowUp = { query: { ...next }, inherited: [] };
  if (!previous) return fresh;

  // Naming a car is a new search, not a narrower one.
  if (named(next.make) !== null || named(next.model) !== null) return fresh;

  const query: CarQuery = { ...next };
  const inherited: string[] = [];
  const carry = (field: 'make' | 'model'): void => {
    const previousValue = named(previous[field]);
    if (named(query[field]) === null && previousValue) {
      query[field] = previousValue;
      inherited.push(previousValue);
    }
  };
  carry('make');
  carry('model');

  const state = named(previous.state);
  if (named(query.state) === null && state) {
    query.state = state;
    inherited.push(`in ${state.toUpperCase()}`);
  }

  const statesYear = (query.yearMin ?? null) !== null || (query.yearMax ?? null) !== null;
  if (!statesYear) {
    const previousMin = previous.yearMin ?? null;
    const previousMax = previous.yearMax ?? null;
    if (previousMin !== null || previousMax !== null) {
      query.yearMin = previousMin;
      query.yearMax = previousMax;
      inherited.push(yearWords(previousMin, previousMax));
    }
  }

  // A condition nobody restated is whatever the last search used; an explicit
  // "new" or "used" in this turn always wins.
  if (query.used === null || query.used === undefined) {
    if (previous.used !== null && previous.used !== undefined) query.used = previous.used;
  }

  return { query, inherited };
}
