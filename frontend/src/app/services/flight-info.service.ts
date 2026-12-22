import { Injectable } from '@angular/core';

import type { AircraftDetails, FlightInfo } from '../models/adsb.model';
import {
  isAirlineCallsign,
  normalizeCallsign,
  parseAdsbdbAircraft,
  parseAdsbdbRoute,
  withAircraftDetails,
} from './flight-info.util';

/** A route for a callsign does not change during a session; keep it long. */
const ROUTE_TTL_MS = 6 * 60 * 60 * 1000;
/** A callsign the directory did not know may be added; ask again later. */
const MISS_TTL_MS = 10 * 60 * 1000;
/** Airframe data changes less often than routes. */
const AIRCRAFT_TTL_MS = 6 * 60 * 60 * 1000;
/** Gap between requests: about 8 a second, well under adsbdb's 512 a minute. */
const REQUEST_GAP_MS = 120;
const REQUEST_TIMEOUT_MS = 8000;

interface Cached<T> {
  value: T | null;
  at: number;
}

/**
 * Looks up airline, route and airframe for tracked aircraft on adsbdb.com.
 *
 * The map polls every two seconds; this service is the only place that talks
 * to the directory, caches each callsign and hex, dedupes concurrent asks and
 * spaces the requests out so a sky full of aircraft stays a polite client.
 */
@Injectable({ providedIn: 'root' })
export class FlightInfoService {
  private readonly routes = new Map<string, Cached<FlightInfo>>();
  private readonly airframes = new Map<string, Cached<AircraftDetails>>();
  private readonly routePending = new Map<string, Promise<FlightInfo | null>>();
  private readonly airframePending = new Map<string, Promise<AircraftDetails | null>>();
  private readonly queue: Array<() => Promise<void>> = [];
  private draining = false;

  /**
   * One aircraft's airline, route and airframe. The airframe is looked up for
   * every hex, including private and ground aircraft; a scheduled route is
   * asked for only when the callsign is an airline flight. Null only when the
   * directory has no entry for either half.
   */
  async lookup(hex: string, flight: string | null): Promise<FlightInfo | null> {
    const callsign = normalizeCallsign(flight);
    const airlineFlight = isAirlineCallsign(callsign);
    const modeS = hex.trim().toLowerCase();
    if (!airlineFlight && !modeS) return null;
    const [route, details] = await Promise.all([
      airlineFlight ? this.fetchRoute(callsign) : Promise.resolve(null),
      modeS ? this.fetchAircraft(modeS) : Promise.resolve(null),
    ]);
    if (route) return withAircraftDetails(route, details);
    if (!details) return null;
    return {
      callsign,
      airline: null,
      origin: null,
      destination: null,
      aircraft: details,
      fetchedMs: Date.now(),
    };
  }

  private fetchRoute(callsign: string): Promise<FlightInfo | null> {
    const cached = this.routes.get(callsign);
    if (cached && Date.now() - cached.at < (cached.value ? ROUTE_TTL_MS : MISS_TTL_MS)) {
      return Promise.resolve(cached.value);
    }
    const pending = this.routePending.get(callsign);
    if (pending) return pending;
    const task = this.enqueue(async () => {
      const url = `https://api.adsbdb.com/v0/callsign/${encodeURIComponent(callsign)}`;
      const answer = parseAdsbdbRoute(await this.getJson(url));
      this.routes.set(callsign, { value: answer, at: Date.now() });
      return answer;
    })
      .catch(() => null)
      .finally(() => this.routePending.delete(callsign));
    this.routePending.set(callsign, task);
    return task;
  }

  private fetchAircraft(hex: string): Promise<AircraftDetails | null> {
    const cached = this.airframes.get(hex);
    if (cached && Date.now() - cached.at < (cached.value ? AIRCRAFT_TTL_MS : MISS_TTL_MS)) {
      return Promise.resolve(cached.value);
    }
    const pending = this.airframePending.get(hex);
    if (pending) return pending;
    const task = this.enqueue(async () => {
      const url = `https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(hex)}`;
      const answer = parseAdsbdbAircraft(await this.getJson(url));
      this.airframes.set(hex, { value: answer, at: Date.now() });
      return answer;
    })
      .catch(() => null)
      .finally(() => this.airframePending.delete(hex));
    this.airframePending.set(hex, task);
    return task;
  }

  /** Run one request at a time with a gap, so a busy sky cannot burst. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve) => {
      this.queue.push(async () => {
        resolve(await task());
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    while (this.queue.length) {
      const job = this.queue.shift();
      if (!job) continue;
      await job();
      if (this.queue.length) {
        await new Promise((resolve) => setTimeout(resolve, REQUEST_GAP_MS));
      }
    }
    this.draining = false;
  }

  /** JSON or null: a missing or failed entry is a fact to show, not an error. */
  private async getJson(url: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
