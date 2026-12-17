import { Injectable } from '@angular/core';
import { Observable, of } from 'rxjs';
import { ChannelEpgTimelineDto } from '../models/iptv-channel.model';

export interface EpgEntry {
  id: number;
  channel_id: string;
  tvg_id: string;
  title: string;
  description: string;
  start_time: string;
  end_time: string;
  icon_url?: string;
}

/**
 * Guide lookups.
 *
 * The desktop shell owns the guide now: IPTV timelines come from the bundled
 * catalog + `iptv_epg_timeline`, and the OTA/SD guide from the local
 * Schedules Direct capture (`sdBroadcastTimelines`). The central API that used
 * to serve these was retired, so every method here is inert and the callers
 * (the IPTV viewer's browser-only fallback paths) treat it as "no rows".
 *
 * Kept as a thin shim so the viewer's call sites do not have to branch; the
 * shell paths flow through `NativeMediaService` instead.
 */
@Injectable({
  providedIn: 'root',
})
export class EpgService {
  getChannelEpgTimelines(
    _hours: number = 4,
    _options?: { country?: string; language?: string },
  ): Observable<ChannelEpgTimelineDto[]> {
    return of([]);
  }

  /** Batch EPG for several station ids (upcoming-shows search). */
  getEpgBatch(
    _channelIds: string[],
    _hours: number = 24,
  ): Observable<Record<string, EpgEntry[]>> {
    return of({});
  }

  /** Mapped OTA broadcast guide rows for scanned stations. */
  getMappedBroadcastChannelEpgTimelines(
    _stationIds: string[],
    _lineupId: string = '',
    _hours: number = 4,
  ): Observable<ChannelEpgTimelineDto[]> {
    return of([]);
  }

  /** IPTV guide filter facets: { categories, languages }. */
  getIptvFilterOptions(): Observable<{ categories: string[]; languages: string[] }> {
    return of({ categories: [], languages: [] });
  }
}
