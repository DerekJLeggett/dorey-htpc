import { describe, expect, it } from 'vitest';
import { alternateBookings, tuningFailures, checkSlot, forecast, week } from './dvr-planner';
import type { IptvScheduledRecording as Booking } from './iptv-recording-scheduler.service';
import type { UpcomingTitle } from '../models/upcoming-guide.model';

const original:Booking = {
  id:'A:0:2000', stationId:'A', streamUrl:'https://example.org/a', channelName:'A',
  startTimeMs:2000, endTimeMs:5000, showTitle:'News', createdAtMs:0, status:'scheduled', programId:0
};
const candidate = {...original,id:'B:0:3000',stationId:'B',streamUrl:'https://example.org/b',startTimeMs:3000};
const limits = {ota:1,tuners:1,streams:1,budget:{units:0,hdUnits:0}};

describe('DVR planner',()=>{
  it('clears repeated tuner warnings after a successful capture',()=>{
    const a:Booking = {...original,streamUrl:'atsc://rf=15;program=1',status:'failed',error:'dvbv5-zap failed to start'};
    const rows = [a,{...a,startTimeMs:6000,error:'rf 15: no lock or no decodable services'}];
    expect(tuningFailures(rows,9000).get(a.streamUrl)).toBe(2);
    expect(tuningFailures([...rows,{...a,startTimeMs:8000,status:'completed'}],9000).size).toBe(0);
  });
  it('clips running and future writes and reports the first reserve violation',()=>{
    const active:Booking = {...original,status:'recording',streamUrl:'atsc://rf=5;program=1'};
    const late = {...candidate,startTimeMs:week+2000,endTimeMs:week+8000};
    const result = forecast([late,active,{...original,status:'failed'}],3000,1700000,50000);
    expect(result.total).toBe(2*453500+750000);
    expect(result.risk).toBe(late);
    expect(result.shortfall).toBe(7000);
    expect(forecast([active],3000,null,0).shortfall).toBeNull();
  });
  it('ignores the replaced booking and adjacent slots but blocks overlapping streams',()=>{
    const other = {...original,id:'C',stationId:'C',status:'recording' as const};
    expect(checkSlot(original,candidate,[original,{...other,endTimeMs:3000}],limits,0)).toBe('');
    expect(checkSlot(original,candidate,[other],limits,0)).toBeTruthy();
    expect(checkSlot(original,candidate,[candidate],limits,0)).toBe('Already booked');
    expect(checkSlot(original,candidate,[],{...limits,streams:0},0)).toBe('Capacity unknown');
    expect(checkSlot(original,candidate,[],limits,2000)).toContain('Original');
  });
  it('keeps only distinct, recordable future repeats of the requested title',()=>{
    const a = {stationId:'A',streamUrl:original.streamUrl,recordable:true,startMs:3000,endMs:5000};
    const titles = [{title:'News',airings:[a,a,{...a,startMs:2000},{...a,startMs:NaN},
      {...a,startMs:0},{...a,startMs:4500,recordable:false}]},
      {title:'Other',airings:[{...a,startMs:4000}]}] as unknown as UpcomingTitle[];
    expect(alternateBookings(original,titles,0).map(r=>r.id)).toEqual(['A:0:3000']);
  });
});
