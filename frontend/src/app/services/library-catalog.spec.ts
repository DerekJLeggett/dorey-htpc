import { classifyRecordings, consolidate, playableRecording, recordingEntry, songEntry } from './library-catalog';
import type { LibraryRecordingRow, MusicTrack } from './native-media.types';

const row:LibraryRecordingRow = {
  file_path:'a.mp4',title:'City_Lights__TV_1',channel:'TV 1',kind:'iptv',
  started_at:'2026-02-24T00:00:00Z',genre:'Comedy',duration_seconds:3600,
  size_bytes:100,container:'mp4',status:'completed',error:null
};

describe('Unified library',()=>{
  it('keeps each recording address and prefers guide types to title keywords',()=>{
    const first = recordingEntry(row,{entityType:'Episode',episodeTitle:'Pilot'});
    const second = recordingEntry({...row,file_path:'b.mp4',started_at:'2026-02-25T00:00:00Z'},
      {entityType:'Series',genres:['Comedy','Drama'],images:['data:image/jpeg;base64,AA']});
    const groups = consolidate([first,second,second]);
    expect(groups.length).toBe(1);
    expect(groups[0].title).toBe('City Lights');
    expect(groups[0].genres).toEqual(['Comedy','Drama']);
    expect(groups[0].art).toBe(second.art);
    expect(groups[0].items.map(t=>t.params['at'])).toEqual([second.date,first.date]);
    expect(first.episode).toBe('Pilot');
    expect(recordingEntry({...row,title:'Movie night'}).shelf).toBe('Recordings');
  });
  it('distinguishes ambiguous guide rows from a series with known episodes',()=>{
    const item = recordingEntry(row,{entityType:'Series'});
    expect(classifyRecordings([item])[0].shelf).toBe('Recordings');
    const episode = recordingEntry({...row,file_path:'next'},{entityType:'Series',episodeTitle:'Pilot'});
    expect(classifyRecordings([item,episode])[0].shelf).toBe('TV shows');
  });
  it('separates remakes and artist or album names while keeping track IDs',()=>{
    const movie = (year:number)=>recordingEntry({...row,file_path:String(year)},{entityType:'Movie',releaseYear:year});
    const song = (artist:string,album:string)=>songEntry({artist,album,title:'City Lights',id:artist+album} as MusicTrack);
    expect(consolidate([movie(1931),movie(1990),song('X','A'),song('Y','A'),song('X','B')]).length).toBe(5);
    expect(song('X','A').params['play']).toBe('XA');
  });
  it('excludes incomplete captures, audio captures and empty legacy files',()=>{
    expect(playableRecording(row)).toBe(true);
    expect(playableRecording({...row,status:'failed'})).toBe(false);
    expect(playableRecording({...row,status:null,duration_seconds:0})).toBe(false);
    expect(playableRecording({...row,kind:'radio'})).toBe(false);
  });
});
