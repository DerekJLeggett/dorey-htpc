import { initSegmentDroppedAudio, initSegmentDroppedVideo } from './hls-audio.util';

describe('initSegmentDroppedAudio', () => {
  it('flags a video-only init segment, which is a dropped AC-3 PID', () => {
    expect(initSegmentDroppedAudio({ video: { codec: 'avc1.64002a' } })).toBe(true);
  });

  it('accepts an init segment that carries audio', () => {
    expect(initSegmentDroppedAudio({ audio: { codec: 'mp4a.40.2' }, video: { codec: 'avc1' } })).toBe(false);
  });

  it('accepts a muxed audiovideo track', () => {
    expect(initSegmentDroppedAudio({ audiovideo: { codec: 'avc1,mp4a.40.2' } })).toBe(false);
  });

  it('does not flag an audio-only (radio) init segment', () => {
    expect(initSegmentDroppedAudio({ audio: { codec: 'mp4a.40.2' } })).toBe(false);
  });

  it('does not flag a variant whose selected EXT-X-MEDIA rendition carries the audio', () => {
    expect(initSegmentDroppedAudio({ video: { codec: 'avc1' } }, [{ url: 'tracks-a1/mono.m3u8' }])).toBe(false);
  });

  it('flags a video-only variant whose audio group points back at the muxed track', () => {
    // IFC / Paramount Network: EXT-X-MEDIA DEFAULT=YES with no URI. hls.js
    // waits for an audio codec event that never comes and buffers nothing.
    expect(initSegmentDroppedAudio({ video: { codec: 'avc1' } }, [{ url: '' }])).toBe(true);
  });

  it('decides by the SELECTED rendition, not by the first one in the list', () => {
    const tracks = [{ url: 'tracks-a1/mono.m3u8' }, { url: '' }];
    expect(initSegmentDroppedAudio({ video: { codec: 'avc1' } }, tracks, 0)).toBe(false);
    expect(initSegmentDroppedAudio({ video: { codec: 'avc1' } }, tracks, 1)).toBe(true);
  });

  it('does not flag an empty or missing payload', () => {
    expect(initSegmentDroppedAudio({})).toBe(false);
    expect(initSegmentDroppedAudio(null)).toBe(false);
    expect(initSegmentDroppedAudio(undefined)).toBe(false);
  });
});

describe('initSegmentDroppedVideo', () => {
  it('flags an audio-only init segment, which is a dropped MPEG-2 PID', () => {
    // MPEG-2 + mp2 IPTV feed: hls.js has no MPEG-2 REMUXER, so the init
    // segment holds the audio track alone and the picture stays black.
    expect(initSegmentDroppedVideo({ audio: { codec: 'mp4a.40.34' } })).toBe(true);
  });

  it('accepts an init segment that carries video', () => {
    expect(initSegmentDroppedVideo({ audio: { codec: 'mp4a.40.2' }, video: { codec: 'avc1' } })).toBe(false);
  });

  it('accepts a muxed audiovideo track', () => {
    expect(initSegmentDroppedVideo({ audiovideo: { codec: 'avc1,mp4a.40.2' } })).toBe(false);
  });

  it('does not flag an empty or missing payload', () => {
    expect(initSegmentDroppedVideo({})).toBe(false);
    expect(initSegmentDroppedVideo(null)).toBe(false);
    expect(initSegmentDroppedVideo(undefined)).toBe(false);
  });

  it('does not mistake an external audio rendition for a dropped picture', () => {
    // ZDFneo (bench 2026-11-02): H.264 with three EXT-X-MEDIA audio tracks,
    // each with its own uri. hls.js emits a separate audio-only init segment
    // for them, and reading that as "video dropped" re-encoded a perfectly
    // playable channel AND hid its audio picker.
    const tracks = [{ url: 'tracks-a1/mono.ts.m3u8' }, { url: 'tracks-a2/mono.ts.m3u8' }];
    expect(initSegmentDroppedVideo({ audio: { codec: 'mp4a.40.2' } }, tracks, 0)).toBe(false);
    expect(initSegmentDroppedVideo({ audio: { codec: 'mp4a.40.2' } }, tracks, 1)).toBe(false);
    // The muxed case (an EXT-X-MEDIA entry with NO uri) still expects the
    // audio inside the variant, so an audio-only init really is a lost PID.
    expect(initSegmentDroppedVideo({ audio: { codec: 'mp4a.40.34' } }, [{ url: '' }], 0)).toBe(true);
    expect(initSegmentDroppedVideo({ audio: { codec: 'mp4a.40.34' } }, [], 0)).toBe(true);
  });
});
