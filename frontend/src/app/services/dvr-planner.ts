import type { IptvScheduledRecording as Booking } from './iptv-recording-scheduler.service';
import type { UpcomingTitle } from '../models/upcoming-guide.model';
import { findTunerConflicts, type OtaBudget } from './tuner-conflict.util';
import { isAtscChannelUrl } from './playback-url.util';
import { showKey } from './recording-title.util';

export const GiB = 1024 ** 3;
export const week = 7 * 86400000;
export interface Limits {
  ota: number;
  tuners: number;
  streams: number;
  budget: OtaBudget;
}

// Mirror capture_estimate_bytes in media.rs. Count just the remaining part of
// a running recording and clip both ends to the forecast window.
export function forecast(rows: Booking[], now:number, free:number|null, reserve:number) {
  const planned = rows.filter(r=>r.status==='recording' || r.status==='scheduled')
    .sort((a,b)=>a.startTimeMs-b.startTimeMs);
  let total = 0;
  let risk:Booking|undefined;
  const items = planned.flatMap(row=>{
    const ms = Math.min(now+week,row.endTimeMs) - Math.max(now,row.startTimeMs);
    if (!(ms>0)) return [];
    const bytes = Math.floor(ms/1000)*(isAtscChannelUrl(row.streamUrl) ? 453500 : 750000);
    total += bytes;
    if (free!==null && total + reserve > free) risk ??= row;
    return [{row,bytes}];
  });
  return {total,items,risk,shortfall:free===null ? null : Math.max(0,total+reserve-free)};
}

export function alternateBookings(original:Booking, titles:UpcomingTitle[], now:number):Booking[] {
  const results = new Map<string,Booking>();
  for (const title of titles) {
    if (showKey(title.title)!==showKey(original.showTitle)) continue;
    for (const a of title.airings) {
      if (!a.recordable || !a.streamUrl || !Number.isFinite(a.startMs) || !Number.isFinite(a.endMs) || a.startMs<=now || a.endMs<=a.startMs ||
        (a.stationId===original.stationId && a.startMs===original.startTimeMs)) continue;
      const id = a.stationId+':0:'+a.startMs;
      results.set(id,{id,stationId:a.stationId,channelName:a.channelName,streamUrl:a.streamUrl,
        showTitle:original.showTitle,programId:0,startTimeMs:a.startMs,endTimeMs:a.endMs,
        createdAtMs:now,status:'scheduled',description:title.description ?? undefined});
    }
  }
  return [...results.values()].sort((a,b)=>a.startTimeMs-b.startTimeMs);
}

export function checkSlot(original:Booking, candidate:Booking, queue:Booking[], limits:Limits, now:number):string {
  if (candidate.startTimeMs<=now) return 'Airing has started';
  if (original.status==='scheduled' && (original.startTimeMs<=now || original.fileName)) return 'Original airing has started';
  if (!['scheduled','failed','missed'].includes(original.status)) return 'Queue changed';
  if (queue.some(s=>s.stationId===candidate.stationId && s.startTimeMs===candidate.startTimeMs && s.status!=='cancelled')) return 'Already booked';
  const ota = isAtscChannelUrl(candidate.streamUrl);
  if (ota ? !limits.ota && !limits.budget.units : !limits.streams) return 'Capacity unknown';
  const overlapping = queue.filter(s=>s.id!==original.id &&
    (s.status==='scheduled'||s.status==='recording') && s.startTimeMs<candidate.endTimeMs && candidate.startTimeMs<s.endTimeMs);
  const report = findTunerConflicts([...overlapping,candidate].map(s=>({
    id:s.id,streamUrl:s.streamUrl,showTitle:s.showTitle,channelName:s.channelName,
    startMs:s.startTimeMs,endMs:s.endTimeMs
  })),limits.ota,limits.tuners,limits.budget,limits.streams);
  return report.byId.get(candidate.id) || '';
}

// Count only the most recent consecutive tuner failures for each exact source.
export function tuningFailures(rows: Booking[], now: number): Map<string,number> {
  const counts = new Map<string,number>();
  const done = new Set<string>();
  for (const row of rows.filter(r=>r.startTimeMs >= now-4*week && isAtscChannelUrl(r.streamUrl))
    .sort((a,b)=>b.startTimeMs-a.startTimeMs)) {
    const url = row.streamUrl;
    if (done.has(url)) continue;
    if (row.status==='failed' && /dvbv5-zap failed to start|no lock|no services were found|tuner produced no playable data/i.test(row.error ?? '')) {
      counts.set(url,(counts.get(url) ?? 0)+1);
    } else if (row.status==='completed' || row.status==='failed') done.add(url);
  }
  return counts;
}
