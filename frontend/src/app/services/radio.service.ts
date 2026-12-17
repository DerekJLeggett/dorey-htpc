import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import {
  RadioStation,
  RadioStationResponse,
  RadioTagsResponse,
} from '../models/radio-station.model';

/**
 * Internet-radio directory client.
 *
 * The app queries Radio-Browser (https://api.radio-browser.info) directly —
 * there is no central TheDorey service in this path. The Angular HTTP
 * interceptor routes the calls through the Tauri http plugin inside the
 * desktop shell (CORS-free); a browser talks to the API's `*` CORS policy.
 * Subscriptions themselves are stored locally (see radio_subscription_*).
 */
@Injectable({
  providedIn: 'root',
})
export class RadioService {

  private http = inject(HttpClient);

  /** A specific Radio-Browser mirror; de1 is the one the project has used. */
  private static readonly API = 'https://de1.api.radio-browser.info/json';
  /** Cap the tag facet list — the directory has tens of thousands of tags. */
  private static readonly TAG_FACET_LIMIT = 1000;

  /**
   * Top/trending stations (order by votes). `hidebroken` keeps stations the
   * directory's last check found dead out of the browse list.
   */
  getTopStations(limit: number = 100, offset: number = 0): Observable<RadioStationResponse> {
    return this.search({
      order: 'votes',
      reverse: 'true',
      hidebroken: 'true',
      limit,
      offset,
    });
  }

  /** Stations carrying a tag exactly (tag pills come from the tag facet). */
  getStationsByTag(tag: string, limit: number = 50): Observable<RadioStationResponse> {
    return this.search({
      tagList: tag,
      order: 'votes',
      reverse: 'true',
      hidebroken: 'true',
      limit,
    });
  }

  /** Search the directory by station name (also used to resolve OTA logos). */
  searchStations(name: string, limit: number = 20): Observable<RadioStationResponse> {
    return this.search({
      name,
      order: 'votes',
      reverse: 'true',
      hidebroken: 'true',
      limit,
    });
  }

  /** One station by its stable directory UUID. */
  searchStationsByUuid(uuid: string): Observable<RadioStationResponse> {
    return this.http
      .get<unknown[]>(`${RadioService.API}/stations/byuuid/${encodeURIComponent(uuid)}`)
      .pipe(map((rows) => this.response(rows)));
  }

  /** Stations whose language list contains `language`. */
  getStationsByLanguage(language: string, limit: number = 100, offset: number = 0): Observable<RadioStationResponse> {
    return this.search({
      language,
      order: 'votes',
      reverse: 'true',
      hidebroken: 'true',
      limit,
      offset,
    });
  }

  /** Tag facets for the category pills, most-used first. */
  getAllTags(): Observable<RadioTagsResponse> {
    const params = new HttpParams()
      .set('order', 'stationcount')
      .set('reverse', 'true')
      .set('hidebroken', 'true')
      .set('limit', RadioService.TAG_FACET_LIMIT);
    return this.http
      .get<Array<{ name?: string; stationcount?: number }>>(`${RadioService.API}/tags`, { params })
      .pipe(
        map((rows) => {
          const tags = (rows ?? [])
            .map((row) => ({
              name: String(row?.name ?? '').trim(),
              stationcount: Number(row?.stationcount) || 0,
            }))
            .filter((tag) => tag.name.length > 0);
          return { count: tags.length, tags };
        }),
      );
  }

  private search(params: Record<string, string | number>): Observable<RadioStationResponse> {
    let httpParams = new HttpParams();
    for (const [key, value] of Object.entries(params)) {
      httpParams = httpParams.set(key, String(value));
    }
    return this.http
      .get<unknown[]>(`${RadioService.API}/stations/search`, { params: httpParams })
      .pipe(map((rows) => this.response(rows)));
  }

  private response(rows: unknown[] | null | undefined): RadioStationResponse {
    const stations = (rows ?? [])
      .map((row) => mapRadioBrowserStation(row))
      .filter((station): station is RadioStation => station !== null);
    return { count: stations.length, stations };
  }
}

/** Raw Radio-Browser row → the app's RadioStation shape. */
export function mapRadioBrowserStation(raw: unknown): RadioStation | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const row = raw as Record<string, any>;
  const stationUuid = String(row['stationuuid'] ?? '').trim();
  const url = String(row['url_resolved'] || row['url'] || '').trim();
  if (!stationUuid || !url) {
    return null;
  }
  const name = String(row['name'] ?? '').trim() || stationUuid;
  const bitrate = Number(row['bitrate']);
  const votes = Number(row['votes']);
  return {
    id: 0,
    stationUuid,
    name,
    url,
    homepage: String(row['homepage'] ?? '').trim(),
    favicon: optionalText(row['favicon']),
    country: optionalText(row['country']),
    countryCode: optionalText(row['countrycode']),
    language: normalizeLanguage(row['language']),
    tags: normalizeTags(row['tags']),
    codec: optionalText(row['codec']),
    bitrate: Number.isFinite(bitrate) ? bitrate : undefined,
    votes: Number.isFinite(votes) ? votes : 0,
    active: row['lastcheckok'] === undefined ? undefined : row['lastcheckok'] === 1,
  };
}

function optionalText(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  return text.length > 0 ? text : undefined;
}

/** Directory tags are a comma list; the UI compares them lower-case. */
function normalizeTags(value: unknown): string | undefined {
  const parts = String(value ?? '')
    .split(',')
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag.length > 0);
  const unique = [...new Set(parts)].sort();
  return unique.length > 0 ? unique.join(',') : undefined;
}

/** Directory languages are a comma list; the UI compares them lower-case. */
function normalizeLanguage(value: unknown): string | undefined {
  const text = String(value ?? '').trim().toLowerCase();
  return text.length > 0 ? text : undefined;
}
