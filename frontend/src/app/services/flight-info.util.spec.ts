import { describe, expect, it } from 'vitest';

import {
  FLIGHT_LOGO_URL,
  aircraftDetailsText,
  airlineLogoUrl,
  flightRouteCodes,
  flightRouteNames,
  isAirlineCallsign,
  normalizeCallsign,
  parseAdsbdbAircraft,
  parseAdsbdbRoute,
  withAircraftDetails,
} from './flight-info.util';

/** Verbatim shape from `GET https://api.adsbdb.com/v0/callsign/UAL123`. */
const ROUTE = {
  response: {
    flightroute: {
      callsign: 'UAL123',
      callsign_icao: 'UAL123',
      callsign_iata: 'UA123',
      airline: {
        name: 'United Airlines',
        icao: 'UAL',
        iata: 'UA',
        country: 'United States',
        country_iso: 'US',
        callsign: 'UNITED',
      },
      origin: {
        country_iso_name: 'GB',
        country_name: 'United Kingdom',
        elevation: 83,
        iata_code: 'LHR',
        icao_code: 'EGLL',
        latitude: 51.4706,
        longitude: -0.46194,
        municipality: 'London',
        name: 'London Heathrow Airport',
      },
      destination: {
        country_iso_name: 'US',
        country_name: 'United States',
        elevation: 312,
        iata_code: 'IAD',
        icao_code: 'KIAD',
        latitude: 38.9445,
        longitude: -77.4558,
        municipality: 'Washington',
        name: 'Washington Dulles International Airport',
      },
    },
  },
};

const AIRCRAFT = {
  response: {
    aircraft: {
      type: '182P',
      icao_type: 'C182',
      manufacturer: 'Cessna',
      mode_s: 'ABD285',
      registration: 'N86092',
      url_photo: 'https://airport-data.com/images/aircraft/001/695/001695324.jpg',
      url_photo_thumbnail: null,
    },
  },
};

describe('flight info', () => {
  it('normalises padded callsigns and skips private ones', () => {
    expect(normalizeCallsign(' ual123  ')).toBe('UAL123');
    expect(normalizeCallsign(null)).toBe('');
    expect(isAirlineCallsign('UAL123')).toBe(true);
    expect(isAirlineCallsign('RYL4002')).toBe(true);
    expect(isAirlineCallsign('N12345')).toBe(false);
    expect(isAirlineCallsign('')).toBe(false);
  });

  it('builds a logo URL only from a two-character airline code', () => {
    expect(airlineLogoUrl('ua')).toBe(`${FLIGHT_LOGO_URL}UA.png`);
    expect(airlineLogoUrl('V5')).toBe(`${FLIGHT_LOGO_URL}V5.png`);
    expect(airlineLogoUrl('UAL')).toBeNull();
    expect(airlineLogoUrl('<x')).toBeNull();
    expect(airlineLogoUrl(null)).toBeNull();
  });

  it('parses the route answer into airline, origin and destination', () => {
    const info = parseAdsbdbRoute(ROUTE, 1234);
    expect(info).not.toBeNull();
    expect(info!.callsign).toBe('UAL123');
    expect(info!.fetchedMs).toBe(1234);
    expect(info!.airline?.name).toBe('United Airlines');
    expect(info!.airline?.logoUrl).toBe(`${FLIGHT_LOGO_URL}UA.png`);
    expect(info!.origin?.iataCode).toBe('LHR');
    expect(info!.destination?.iataCode).toBe('IAD');
    expect(info!.aircraft).toBeNull();
    expect(flightRouteCodes(info)).toBe('LHR → IAD');
    expect(flightRouteNames(info)).toBe('London → Washington');
  });

  it('treats an unknown callsign answer as no information, not a crash', () => {
    expect(parseAdsbdbRoute({ response: 'unknown callsign' })).toBeNull();
    expect(parseAdsbdbRoute({ response: { flightroute: null } })).toBeNull();
    expect(parseAdsbdbRoute(null)).toBeNull();
    expect(parseAdsbdbRoute('not json shape')).toBeNull();
  });

  it('parses the airframe and refuses a non-http photo or odd shapes', () => {
    const details = parseAdsbdbAircraft(AIRCRAFT);
    expect(details?.registration).toBe('N86092');
    expect(details?.type).toBe('182P');
    expect(details?.manufacturer).toBe('Cessna');
    expect(details?.photoUrl).toContain('airport-data.com');
    expect(aircraftDetailsText(details)).toBe('N86092 · Cessna 182P');

    const unsafe = parseAdsbdbAircraft({
      response: { aircraft: { registration: 'X', url_photo: 'javascript:alert(1)' } },
    });
    expect(unsafe?.photoUrl).toBeNull();
    expect(parseAdsbdbAircraft({ response: 'unknown aircraft' })).toBeNull();

    const merged = withAircraftDetails(parseAdsbdbRoute(ROUTE, 1)!, details);
    expect(merged.aircraft?.registration).toBe('N86092');
    expect(merged.airline?.name).toBe('United Airlines');
  });

  it('words a route with a missing half without inventing an airport', () => {
    const one = parseAdsbdbRoute({
      response: { flightroute: { origin: { iata_code: 'PHX', name: 'Sky Harbor' } } },
    })!;
    expect(flightRouteCodes(one)).toBe('PHX → ?');
    expect(flightRouteNames(one)).toBe('From Sky Harbor');
    expect(flightRouteCodes(null)).toBe('');
  });
});
