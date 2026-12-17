import {
  CHANNEL_CODEC_NOTE_TTL_MS,
  CHANNEL_CODEC_STORE_KEY,
  clearChannelCodecNote,
  clearChannelDirect,
  codecDisplayName,
  conversionBadgeLabel,
  markChannelDirect,
  mergeCodecNotes,
  probedVideoConversion,
  readChannelCodecNote,
  readChannelCodecNotes,
  readDirectMarks,
  readProbedCodecNotes,
  saveChannelCodecNote,
} from './channel-codec-notes';

function fakeStorage(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  } as unknown as Storage & { data: Map<string, string> };
}

const NOW = 1_770_000_000_000;

describe('channel codec notes', () => {
  it('records which half of the stream had to be converted', () => {
    const store = fakeStorage();
    saveChannelCodecNote(store, { stationId: 'IFC.us' }, 'audio', 'AC-3', NOW);
    saveChannelCodecNote(store, { stationId: 'MPEG2.us' }, 'video', 'mpeg2video', NOW);
    expect(readChannelCodecNote(store, { stationId: 'IFC.us' }, NOW)).toEqual({
      kind: 'audio', codec: 'ac-3', atMs: NOW,
    });
    expect(readChannelCodecNote(store, { stationId: 'MPEG2.us' }, NOW)?.kind).toBe('video');
    expect(readChannelCodecNote(store, { stationId: 'Other.us' }, NOW)).toBeNull();
  });

  it('clears the note when the channel plays directly', () => {
    const store = fakeStorage();
    saveChannelCodecNote(store, { stationId: 'IFC.us' }, 'audio', 'ac-3', NOW);
    clearChannelCodecNote(store, { stationId: 'IFC.us' }, NOW);
    expect(readChannelCodecNote(store, { stationId: 'IFC.us' }, NOW)).toBeNull();
    // Clearing a channel with no note must not throw or write junk.
    clearChannelCodecNote(store, { stationId: 'IFC.us' }, NOW);
    expect(store.getItem(CHANNEL_CODEC_STORE_KEY)).toBe(JSON.stringify({}));
  });

  it('expires a note that has not been refreshed', () => {
    const store = fakeStorage();
    saveChannelCodecNote(store, { stationId: 'IFC.us' }, 'audio', 'ac-3', NOW);
    expect(readChannelCodecNote(store, { stationId: 'IFC.us' }, NOW + CHANNEL_CODEC_NOTE_TTL_MS)).not.toBeNull();
    expect(readChannelCodecNote(store, { stationId: 'IFC.us' }, NOW + CHANNEL_CODEC_NOTE_TTL_MS + 1)).toBeNull();
  });

  it('ignores a corrupt document and entries of the wrong shape', () => {
    const store = fakeStorage();
    store.setItem(CHANNEL_CODEC_STORE_KEY, 'nope');
    expect(readChannelCodecNote(store, { stationId: 'IFC.us' }, NOW)).toBeNull();
    store.setItem(CHANNEL_CODEC_STORE_KEY, JSON.stringify({ a: { kind: 'stereo', atMs: NOW }, b: { kind: 'audio' }, c: 7 }));
    expect(readChannelCodecNote(store, { stationId: 'a' }, NOW)).toBeNull();
    expect(readChannelCodecNote(store, { stationId: 'b' }, NOW)).toBeNull();
    expect(readChannelCodecNote(store, { stationId: 'c' }, NOW)).toBeNull();
  });

  it('keeps the store bounded', () => {
    const store = fakeStorage();
    for (let i = 0; i < 305; i++) {
      saveChannelCodecNote(store, { stationId: `S${i}.us` }, 'audio', 'ac-3', NOW);
    }
    expect(readChannelCodecNote(store, { stationId: 'S0.us' }, NOW)).toBeNull();
    expect(readChannelCodecNote(store, { stationId: 'S304.us' }, NOW)).not.toBeNull();
  });

  it('names the codecs the player actually reports', () => {
    expect(codecDisplayName('ac-3')).toBe('AC-3');
    expect(codecDisplayName('ec-3')).toBe('E-AC-3');
    expect(codecDisplayName('mpeg2video')).toBe('MPEG-2');
    expect(codecDisplayName('mp4v.20.9')).toBe('MPEG-4');
    expect(codecDisplayName('')).toBe('');
  });

  it('accepts the shell probe and drops its direct markers', () => {
    const probed = readProbedCodecNotes({
      'Telefe.ar': { kind: 'video', codec: 'MPEG2VIDEO', atMs: NOW },
      'CNN.us': { kind: 'direct', codec: null, atMs: NOW },
      // A probe that could not NAME the codec still knows it needs converting
      // (the free-feed case: the master playlist declares no CODECS).
      'Unnamed.us': { kind: 'audio', atMs: NOW },
      'Junk.us': 'nope',
      'Old.us': { kind: 'video', codec: 'mpeg2video', atMs: NOW - CHANNEL_CODEC_NOTE_TTL_MS - 1 },
    }, NOW);
    expect(Object.keys(probed)).toEqual(['Telefe.ar', 'Unnamed.us']);
    expect(probed['Telefe.ar']).toEqual({ kind: 'video', codec: 'mpeg2video', atMs: NOW });
    expect(probed['Unnamed.us']).toEqual({ kind: 'audio', codec: null, atMs: NOW });
    expect(readProbedCodecNotes(null)).toEqual({});
    expect(readProbedCodecNotes([{ kind: 'video', atMs: NOW }])).toEqual({});
  });

  it('shows a probed note until the channel is seen playing, then hides it', () => {
    const store = fakeStorage();
    const probe = { 'Telefe.ar': { kind: 'video' as const, codec: 'mpeg2video', atMs: NOW } };
    expect(mergeCodecNotes({}, probe, {})['Telefe.ar']?.kind).toBe('video');
    // Played as-is after the probe: no badge until the probe refreshes.
    expect(mergeCodecNotes({}, probe, { 'Telefe.ar': NOW + 1 })).toEqual({});
    // ...but an OBSERVED conversion is newer than any direct play.
    saveChannelCodecNote(store, { stationId: 'Telefe.ar' }, 'video', 'mpeg2video', NOW + 2);
    const merged = mergeCodecNotes(readChannelCodecNotes(store, NOW + 2), probe, { 'Telefe.ar': NOW + 1 });
    expect(merged['Telefe.ar']?.atMs).toBe(NOW + 2);
  });

  it('remembers a direct play and forgets it when a conversion happens', () => {
    const store = fakeStorage();
    markChannelDirect(store, { stationId: 'IFC.us' }, NOW);
    expect(readDirectMarks(store, NOW)).toEqual({ 'IFC.us': NOW });
    clearChannelDirect(store, { stationId: 'IFC.us' }, NOW);
    expect(readDirectMarks(store, NOW)).toEqual({});
    // Expired marks are dropped rather than suppressing a fresh probe for ever.
    markChannelDirect(store, { stationId: 'IFC.us' }, NOW);
    expect(readDirectMarks(store, NOW + CHANNEL_CODEC_NOTE_TTL_MS + 1)).toEqual({});
  });

  it('skips the direct attempt for a channel the probe says needs a video conversion', () => {
    const probed = {
      'BBCAmerica.us': { kind: 'video' as const, codec: 'mpeg2video', atMs: NOW },
      'IFC.us': { kind: 'audio' as const, codec: 'ac-3', atMs: NOW },
      'CNN.us': { kind: 'video' as const, codec: null, atMs: NOW },
    };
    expect(probedVideoConversion(probed, { stationId: 'BBCAmerica.us' })).toEqual({
      needsConversion: true, codec: 'mpeg2video',
    });
    // A probe that knows the picture is dropped without naming the codec still
    // converts — there is nothing left to learn from trying it directly.
    expect(probedVideoConversion(probed, { stationId: 'CNN.us' })).toEqual({
      needsConversion: true, codec: null,
    });
    // Audio-only conversion is the init-segment path's job: the picture there
    // plays fine, so the direct attempt is worth making.
    expect(probedVideoConversion(probed, { stationId: 'IFC.us' }).needsConversion).toBe(false);
    expect(probedVideoConversion(probed, { stationId: 'Unknown.us' }).needsConversion).toBe(false);
    expect(probedVideoConversion({}, { channelName: 'BBC America' }).needsConversion).toBe(false);
  });

  it('words the chip as source → what the viewer gets', () => {
    expect(conversionBadgeLabel({ kind: 'audio', codec: 'ac-3', atMs: NOW })).toBe('AC-3 → AAC');
    expect(conversionBadgeLabel({ kind: 'video', codec: 'mpeg2video', atMs: NOW })).toBe('MPEG-2 → H.264');
    // A drop the manifest never named still says what is happening.
    expect(conversionBadgeLabel({ kind: 'audio', codec: null, atMs: NOW })).toBe('Audio → AAC');
    expect(conversionBadgeLabel({ kind: 'video', codec: '', atMs: NOW })).toBe('Video → H.264');
    expect(conversionBadgeLabel(null)).toBe('');
  });
});
