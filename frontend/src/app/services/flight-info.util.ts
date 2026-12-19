/**
 * The pure half of the flight lookup.
 *
 * ADS-B carries a callsign, not an airline or a route. The public adsbdb.com
 * API turns a callsign into an airline, an origin and a destination, and a hex
 * into the airframe. Everything here parses or formats that answer, so the
 * rules can be tested without a network — the component only fetches.
 */
import type {
  AircraftAirline,
  AircraftAirport,
  AircraftDetails,
  FlightInfo,
} from '../models/adsb.model';

/**
 * Airline logos from Kiwi.com's public airline logo CDN. Verified 2026-12-19:
 * `UA.png` answers 200 `image/png` at this size path. Keyed by IATA code.
 */
export const FLIGHT_LOGO_URL = 'https://images.kiwi.com/airlines/64x64/';

/** Callsigns are space-padded on the radio; the lookup wants them tight. */
export function normalizeCallsign(flight: string | null | undefined): string {
  return (flight ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

/**
 * Is this callsign shaped like an airline flight? ICAO airline designators are
 * three letters followed by a flight number (`UAL123`). Private and military
 * callsigns (`N12345`) have no schedule to look up, so they are skipped.
 */
export function isAirlineCallsign(flight: string | null | undefined): boolean {
  return /^[A-Z]{3}\d/.test(normalizeCallsign(flight));
}

/** The logo URL for an airline IATA code, or null when the code is not a code. */
export function airlineLogoUrl(iata: string | null | undefined): string | null {
  const code = (iata ?? '').trim().toUpperCase();
  return /^[A-Z0-9]{2}$/.test(code) ? `${FLIGHT_LOGO_URL}${code}.png` : null;
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function httpUrl(value: unknown): string | null {
  const raw = text(value);
  return raw && /^https?:\/\//i.test(raw) ? raw : null;
}

function parseAirport(value: unknown): AircraftAirport | null {
  const row = record(value);
  if (!row) return null;
  const airport: AircraftAirport = {
    iataCode: text(row['iata_code']),
    icaoCode: text(row['icao_code']),
    name: text(row['name']),
    municipality: text(row['municipality']),
    country: text(row['country_name']),
  };
  return airport.name || airport.iataCode || airport.icaoCode ? airport : null;
}

function parseAirline(value: unknown): AircraftAirline | null {
  const row = record(value);
  if (!row) return null;
  const name = text(row['name']);
  if (!name) return null;
  const iata = text(row['iata']);
  return {
    name,
    icao: text(row['icao']),
    iata,
    country: text(row['country']),
    logoUrl: airlineLogoUrl(iata),
  };
}

/**
 * Parse `GET /v0/callsign/{CALLSIGN}` (or the `flightroute` half of the
 * combined endpoint). An unknown callsign answers a plain string in
 * `response`, not an object, so that shape is "nothing to show", not an error.
 */
export function parseAdsbdbRoute(
  payload: unknown,
  nowMs: number = Date.now(),
): FlightInfo | null {
  const response = record(record(payload)?.['response']);
  const route = record(response?.['flightroute']);
  if (!route) return null;
  const callsign = normalizeCallsign(text(route['callsign']) ?? '');
  const airline = parseAirline(route['airline']);
  const origin = parseAirport(route['origin']);
  const destination = parseAirport(route['destination']);
  if (!airline && !origin && !destination) return null;
  return {
    callsign,
    airline,
    origin,
    destination,
    aircraft: null,
    fetchedMs: nowMs,
  };
}

/** Parse `GET /v0/aircraft/{MODE_S}`: registration, type and photo. */
export function parseAdsbdbAircraft(payload: unknown): AircraftDetails | null {
  const response = record(record(payload)?.['response']);
  const row = record(response?.['aircraft']);
  if (!row) return null;
  const details: AircraftDetails = {
    registration: text(row['registration']),
    type: text(row['type']),
    manufacturer: text(row['manufacturer']),
    photoUrl: httpUrl(row['url_photo']) ?? httpUrl(row['url_photo_thumbnail']),
  };
  return details.registration || details.type || details.manufacturer || details.photoUrl
    ? details
    : null;
}

/** Attach an airframe lookup to a route answer, leaving the route alone. */
export function withAircraftDetails(
  info: FlightInfo,
  details: AircraftDetails | null,
): FlightInfo {
  return details ? { ...info, aircraft: details } : info;
}

/** `LHR → IAD`, or empty when the route has no codes. */
export function flightRouteCodes(info: FlightInfo | null): string {
  if (!info) return '';
  const code = (airport: AircraftAirport | null): string =>
    airport?.iataCode || airport?.icaoCode || '';
  const origin = code(info.origin);
  const destination = code(info.destination);
  if (!origin && !destination) return '';
  return `${origin || '?'} → ${destination || '?'}`;
}

/** Airport names for the route line, e.g. `London Heathrow → Washington Dulles`. */
export function flightRouteNames(info: FlightInfo | null): string {
  if (!info) return '';
  const name = (airport: AircraftAirport | null): string =>
    airport?.municipality || airport?.name || '';
  const origin = name(info.origin);
  const destination = name(info.destination);
  if (!origin && !destination) return '';
  if (origin && destination) return `${origin} → ${destination}`;
  return origin ? `From ${origin}` : `To ${destination}`;
}

/** `N86092 · Cessna 182P` — the airframe as one readable line. */
export function aircraftDetailsText(details: AircraftDetails | null): string {
  if (!details) return '';
  const model = [details.manufacturer, details.type].filter(Boolean).join(' ');
  return [details.registration, model].filter(Boolean).join(' · ');
}
