import {
  AUDIO_RENDITION_STORE_KEY,
  channelRenditionKey,
  readAudioRendition,
  saveAudioRendition,
} from './audio-rendition-preference';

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

describe('audio rendition preference', () => {
  it('keys on the station id, falling back to the channel name', () => {
    expect(channelRenditionKey({ stationId: 'CNN.us', channelName: 'CNN' })).toBe('CNN.us');
    expect(channelRenditionKey({ stationId: null, channelName: 'CNN' })).toBe('CNN');
    expect(channelRenditionKey({})).toBe('');
  });

  it('round-trips a choice per channel', () => {
    const store = fakeStorage();
    saveAudioRendition(store, { stationId: 'CNN.us' }, 1);
    saveAudioRendition(store, { stationId: 'BBCEarth.uk' }, 2);
    expect(readAudioRendition(store, { stationId: 'CNN.us' }, 2)).toBe(1);
    expect(readAudioRendition(store, { stationId: 'BBCEarth.uk' }, 3)).toBe(2);
    expect(readAudioRendition(store, { stationId: 'Other.us' }, 3)).toBeNull();
  });

  it('ignores a stored index the current manifest no longer has', () => {
    const store = fakeStorage();
    saveAudioRendition(store, { stationId: 'CNN.us' }, 2);
    expect(readAudioRendition(store, { stationId: 'CNN.us' }, 2)).toBeNull();
    // A choice is still honoured when the track list is not known yet.
    expect(readAudioRendition(store, { stationId: 'CNN.us' }, 0)).toBe(2);
  });

  it('treats a corrupt or foreign document as empty', () => {
    const store = fakeStorage();
    store.setItem(AUDIO_RENDITION_STORE_KEY, '{not json');
    expect(readAudioRendition(store, { stationId: 'CNN.us' }, 2)).toBeNull();
    store.setItem(AUDIO_RENDITION_STORE_KEY, JSON.stringify([1, 2]));
    expect(readAudioRendition(store, { stationId: 'CNN.us' }, 2)).toBeNull();
    store.setItem(AUDIO_RENDITION_STORE_KEY, JSON.stringify({ 'CNN.us': -1, 'ITV.uk': 'x' }));
    expect(readAudioRendition(store, { stationId: 'CNN.us' }, 2)).toBeNull();
    expect(readAudioRendition(store, { stationId: 'ITV.uk' }, 2)).toBeNull();
  });

  it('keeps the store bounded and drops the oldest channels first', () => {
    const store = fakeStorage();
    for (let i = 0; i < 305; i++) {
      saveAudioRendition(store, { stationId: `Station_${i}.us` }, i % 3);
    }
    const raw = JSON.parse(store.getItem(AUDIO_RENDITION_STORE_KEY) as string);
    expect(Object.keys(raw).length).toBe(300);
    expect(readAudioRendition(store, { stationId: 'Station_0.us' }, 3)).toBeNull();
    expect(readAudioRendition(store, { stationId: 'Station_304.us' }, 3)).toBe(304 % 3);
  });

  it('re-picking a channel keeps it as the newest entry', () => {
    const store = fakeStorage();
    for (let i = 0; i < 300; i++) {
      saveAudioRendition(store, { stationId: `Station_${i}.us` }, 1);
    }
    saveAudioRendition(store, { stationId: 'Station_0.us' }, 0);
    saveAudioRendition(store, { stationId: 'New.us' }, 0);
    expect(readAudioRendition(store, { stationId: 'Station_0.us' }, 3)).toBe(0);
    expect(readAudioRendition(store, { stationId: 'Station_1.us' }, 3)).toBeNull();
  });

  it('does nothing without a key or without storage', () => {
    const store = fakeStorage();
    saveAudioRendition(store, { stationId: '' }, 1);
    expect(store.getItem(AUDIO_RENDITION_STORE_KEY)).toBeNull();
    saveAudioRendition(null, { stationId: 'CNN.us' }, 1);
    expect(readAudioRendition(null, { stationId: 'CNN.us' }, 2)).toBeNull();
  });
});
