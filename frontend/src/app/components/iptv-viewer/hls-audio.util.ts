/**
 * hls.js's `FRAG_PARSING_INIT_SEGMENT` payload, reduced to what the player
 * needs to decide whether the engine dropped the stream's audio.
 */
export interface InitSegmentTracks {
  audio?: unknown;
  video?: unknown;
  audiovideo?: unknown;
}

/**
 * The slice of hls.js's `audioTracks` entry this decision needs. `url` is `''`
 * for an `EXT-X-MEDIA` rendition that declares no `URI` — the muxed case,
 * where the audio is expected inside the video variant itself.
 */
export interface AlternateAudioTrack {
  url?: string | null;
}

/**
 * True when a parsed init segment carries VIDEO and no audio at all.
 *
 * This is not "a stream with no audio": it is how hls.js reports an audio PID
 * it had to DROP. Its TS demuxer only claims an AC-3 elementary stream
 * (stream_type 0x81) when `MediaSource.isTypeSupported('audio/mp4;
 * codecs="ac-3"')` — otherwise it logs "AC-3 audio found, not supported in
 * this browser" and skips the PID. The init segment then holds the video track
 * alone, no error is raised, and the player shows picture with no sound.
 *
 * A master playlist without a `CODECS` attribute leaves `levels[].audioCodec`
 * undefined too, so this is the only place the loss is visible. The same is
 * true of any other codec the demuxer cannot use.
 *
 * `audioTracks` is hls.js's rendition list, and it changes the answer:
 *
 * - No renditions: the variant owns its audio, so video-only means it was
 *   dropped.
 * - The SELECTED rendition has a `url`: it carries the audio itself and hls.js
 *   emits a separate init segment for it, so a video-only variant is normal.
 * - The selected rendition has NO `url` (an `EXT-X-MEDIA` entry without
 *   `URI`): the audio is still expected inside this variant. hls.js counts a
 *   buffer codec event for it, and since the dropped PID never produces one it
 *   waits forever and appends NOTHING — the channel does not play at all (the
 *   bench's IFC and Paramount Network, which list an audio group whose default
 *   entry is the muxed track).
 */
export function initSegmentDroppedAudio(
  tracks: InitSegmentTracks | null | undefined,
  audioTracks: readonly AlternateAudioTrack[] = [],
  selectedAudioTrack = 0,
): boolean {
  if (!tracks) { return false; }
  if (tracks.audio || tracks.audiovideo) { return false; }
  if (!tracks.video) { return false; }
  if (!audioTracks.length) { return true; }
  const selected = audioTracks[selectedAudioTrack] ?? audioTracks[0];
  return !selected?.url;
}

/**
 * True when a parsed init segment carries AUDIO and no video at all.
 *
 * The mirror image of {@link initSegmentDroppedAudio}, and the same hls.js
 * behavior: its TS demuxer only knows the video codecs it can repackage
 * (H.264/HEVC/…), and an MPEG-2 video PID (stream_type 0x02, which IPTV
 * head-ends serving ATSC-style MPEG-2 feeds use) is not parsed at all. The
 * init segment then holds the audio track alone, nothing errors, and the
 * player shows a BLACK SCREEN with sound. Nothing downstream can recover the
 * picture (MSE has no MPEG-2 decoder), so the channel needs the shell's
 * transcode — `transcodeVideo` re-encodes that video to H.264.
 *
 * The rendition list changes the answer here for the same reason it does on
 * the audio side, and getting it wrong is worse than missing the case: a
 * channel whose `EXT-X-MEDIA` audio group gives the selected rendition its own
 * `uri` makes hls.js emit a SEPARATE, genuinely audio-only init segment, and
 * reading that as "video dropped" sent every such channel through a needless
 * VAAPI transcode (bench 2026-11-02: `ZDFneo` is H.264 with three external
 * audio tracks and was re-encoded anyway, which also hid the audio picker — a
 * fallback maps `0:a:0` and deliberately clears the rendition list). A video
 * codec this engine cannot demux is caught by the fragment-parse strikes
 * instead, which only count failures while no video track has EVER parsed.
 */
export function initSegmentDroppedVideo(
  tracks: InitSegmentTracks | null | undefined,
  audioTracks: readonly AlternateAudioTrack[] = [],
  selectedAudioTrack = 0,
): boolean {
  if (!tracks) { return false; }
  if (tracks.video || tracks.audiovideo) { return false; }
  if (!tracks.audio) { return false; }
  if (audioTracks.length) {
    const selected = audioTracks[selectedAudioTrack] ?? audioTracks[0];
    // The rendition carries its own audio: this init segment IS that audio,
    // and the picture arrives in the variant's own fragment.
    if (selected?.url) { return false; }
  }
  return true;
}
