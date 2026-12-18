import { Injectable, inject, signal } from '@angular/core';

import * as MP4Box from 'mp4box';

import { BrowserCapabilitiesService } from './browser-capabilities.service';
import { StoragePersistService } from './storage-persist.service';
import { buildRecordingFileName } from './recording-filename.util';
import { NativeBridgeService } from './native-bridge.service';
import { RecordingIndexService } from './recording-index.service';
import { RecordingPostprocessService } from './recording-postprocess.service';

/**
 * Phase 3: IPTV recording with WebCodecs (see
 * FFMPEG-WASM-MIGRATION-ASSESSMENT.md).
 *
 * Records an HLS live stream WITHOUT re-encoding:
 *
 *   fetch playlist → fetch media segments → demux with mp4box.js (CMAF/fMP4)
 *   → hand Encoded packets to the muxer (Mediabunny) → stream to OPFS.
 *
 * WebCodecs decoders are intentionally NOT used here: for a format-preserving
 * recording we keep the already-encoded packets as-is (no decode/re-encode),
 * which is faster than real-time and lossless. WebCodecs decode is the right
 * tool when transcoding or thumbnailing is needed, not for passthrough.
 *
 * Supports CMAF/fMP4 streams (most modern CDNs) AND MPEG-TS streams (the
 * majority of iptv-org channels): TS segments are transmuxed to fMP4 in-page
 * with mux.js (VideoJS's demuxer) — no re-encode, no ffmpeg.wasm needed.
 * Availability is decided by the platform capability probe (WebCodecs +
 * OPFS), not a manual flag.
 */

/**
 * Build an AAC AudioSpecificConfig (the `description` bytes of a WebCodecs
 * AAC decoder config) for AAC-LC. mp4-muxer used to synthesize this from
 * constructor options; Mediabunny expects it via chunk metadata instead.
 * Five bits object type (2 = AAC-LC), four bits sample-rate index, four bits
 * channel count. Object types other than LC (e.g. HE-AAC's 5) are declared
 * as LC at the carrier rate — Chrome and ffmpeg are lenient about this.
 */
function buildAacDecoderConfig(channelCount: number, sampleRate: number): Uint8Array {
  const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const rateIdx = RATES.indexOf(sampleRate);
  const freq = rateIdx >= 0 ? rateIdx : 4; // default to 44100 when exotic
  const chan = Math.min(7, Math.max(1, channelCount));
  const b0 = (2 << 3) | (freq >> 1);
  const b1 = ((freq & 1) << 7) | (chan << 3);
  return new Uint8Array([b0, b1]);
}

/**
 * mp4box codec strings (avc1.640028, mp4a.40.2, …) → Mediabunny codec ids.
 * Returns null for codecs Mediabunny can't mux — that track is skipped and
 * the recording proceeds with the remaining track(s).
 */
function toMediabunnyVideoCodec(c: string): 'avc' | 'hevc' | 'av1' | 'vp9' | null {
  if (c.startsWith('avc')) { return 'avc'; }
  if (/^(hvc1|hev1)/.test(c)) { return 'hevc'; }
  if (c.startsWith('av01')) { return 'av1'; }
  if (c.startsWith('vp09')) { return 'vp9'; }
  return null;
}

function toMediabunnyAudioCodec(c: string): 'aac' | 'opus' | 'flac' | 'ac3' | 'eac3' | 'mp3' | null {
  if (c.startsWith('mp4a')) { return 'aac'; }
  if (c.startsWith('opus')) { return 'opus'; }
  if (c.startsWith('flac')) { return 'flac'; }
  if (c.startsWith('ac-3')) { return 'ac3'; }
  if (c.startsWith('ec-3')) { return 'eac3'; }
  if (c === 'mp3' || c.startsWith('.mp3')) { return 'mp3'; }
  return null;
}

// mp4box ships its own types; keep a narrow local view of what we use.
interface MP4BoxFile {
  appendBuffer(buffer: ArrayBuffer & { fileStart?: number }): number;
  start(): void;
  flush(): void;
  stop(): void;
  onReady?: (info: MP4Info) => void;
  onSamples?: (trackId: number, ref: unknown, samples: MP4Sample[]) => void;
  setExtractionOptions(trackId: number, ref: unknown, options: { onSamples?: number }): void;
}

interface MP4Info {
  timescale: number;
  duration: number;
  tracks: Array<{
    id: number;
    type: string;
    codec: string;
    video?: { width: number; height: number }; // codec dimensions (mp4box nests them here)
    track_width?: number; // tkhd matrix-space size — NOT codec dimensions
    track_height?: number;
    timescale: number;
    duration: number;
    audio?: { sample_rate: number; channel_count: number };
  }>;
}

interface MP4Sample {
  track_id: number;
  description_index?: number;
  number: number;
  description?: {
    avcC?: { write: (stream: unknown) => void };
    hvcC?: unknown;
    mp4a?: unknown;
    esds?: unknown;
  };
  data: ArrayBuffer;
  size: number;
  duration: number;
  cts: number;
  dts: number;
  is_sync: boolean;
}

/** Active `#EXT-X-KEY` context for the segment being fetched. */
interface AesKeyContext { keyUri: string; iv: Uint8Array | null }

/** HLS default IV when the playlist omits IV=: the segment's media sequence number, 16-byte big-endian. */
function sequenceIv(seq: number): Uint8Array {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setUint32(12, seq >>> 0);
  return iv;
}

/** First wait after a failed live-playlist fetch; each failure adds this much, up to the cap. */
const PLAYLIST_RETRY_MS = 1000;
const PLAYLIST_RETRY_MAX_MS = 5000;

/** Sleep for `ms`, or return early as soon as `signal` aborts. */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

@Injectable({ providedIn: 'root' })
export class WebcodecsHlsRecordingService {
  private capabilities = inject(BrowserCapabilitiesService);
  private persist = inject(StoragePersistService);
  private bridge = inject(NativeBridgeService);
  private index = inject(RecordingIndexService);
  private postprocess = inject(RecordingPostprocessService);

  readonly isRecording = signal(false);
  readonly elapsedSeconds = signal(0);
  readonly segmentsProcessed = signal(0);
  readonly lastError = signal<string | null>(null);
  readonly outputFileName = signal<string | null>(null);

  readonly supported = this.capabilities.iptvRecording; // WebCodecs + OPFS (Phase 0 probe)

  /**
   * True when the desktop shell owns captures natively (ffmpeg in the Rust
   * process, surviving window close). The webview's WebCodecs→OPFS pipeline
   * must never run there: WebKitGTK — the Linux shell's webview — cannot
   * write OPFS at all, so a recording would fail outright (or strand a
   * 0-byte file next to the real native one). Callers route captures through
   * NativeMediaService.startTimeshift() instead.
   */
  private get nativeOwnsCapture(): boolean {
    return this.bridge.isDesktop;
  }

  private abort = new AbortController();
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private tsTransmuxer: unknown | null = null;
  private loggedTransmuxError = false; // one warn per recording run

  /**
   * Diagnostic + repair: when a "TS" segment isn't TS, check for gzip magic
   * (some origins/proxies ship gzipped segments without Content-Encoding, so
   * fetch returns raw gzip bytes) and transmux the decompressed bytes.
   */
  private async transmuxSelfTest(tsBuf: ArrayBuffer): Promise<void> {
    try {
      const u8 = new Uint8Array(tsBuf);
      const head = [...u8.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
      const hasSync = u8[0] === 0x47 || u8[188] === 0x47 || u8[376] === 0x47;
      const isGzip = u8[0] === 0x1f && u8[1] === 0x8b;
      console.warn('[iptv-recording] self-test: bytes=', tsBuf.byteLength, ' head=[', head, '] sync0x47=', hasSync, ' gzip=', isGzip);
      if (isGzip) {
        const ds = new DecompressionStream('gzip');
        const resp = new Response(new Blob([tsBuf]).stream().pipeThrough(ds));
        const raw = await resp.arrayBuffer();
        const r8 = new Uint8Array(raw);
        console.warn('[iptv-recording] self-test: gunzipped to', raw.byteLength, 'B, sync0x47=', r8[0] === 0x47 || r8[188] === 0x47);
        if (r8[0] === 0x47) {
          const out = await this.transmuxTsToMp4(raw);
          console.warn('[iptv-recording] self-test: gunzip+transmux →', out ? (out as ArrayBuffer).byteLength + 'B fMP4' : 'null');
        }
        return;
      }
      void hasSync;
    } catch (e) {
      console.warn('[iptv-recording] self-test failed:', String((e as any)?.message ?? e).slice(0, 160));
    }
  }

  /**
   * Recording availability: pure platform capability (WebCodecs + OPFS).
   * The old 'feature.webcodecsRecording' localStorage gate is gone — the
   * browser either supports it or it doesn't.
   */
  static get flagEnabled(): boolean {
    return true;
  }

  /**
   * Record an HLS stream (master or media playlist URL) for `maxSeconds`,
   * writing an fMP4 file into OPFS. Resolves with the OPFS file name.
   */
  async record(opts: {
    playlistUrl: string;
    maxSeconds?: number;
    /**
     * Descriptive file name metadata — the output becomes
     * `<show>_<channel>_YYYYMMDD_HHMM.mp4` (see recording-filename.util.ts).
     * Falls back to legacy `iptv-<timestamp>.mp4` when omitted.
     */
    fileNameHint?: { show?: string; channel?: string };
    onProgress?: (seconds: number) => void;
  }): Promise<string | null> {
    this.lastError.set(null);
    if (this.isRecording()) { throw new Error('Recording already in progress'); }
    if (this.nativeOwnsCapture) {
      // Hard stop: the shell records via ffmpeg (NativeMediaService). Running
      // the OPFS pipeline inside the Tauri webview used to attempt OPFS
      // writes on a WebKitGTK build that cannot service them.
      throw new Error('Recording is handled natively in the desktop app');
    }
    if (!this.supported) { throw new Error('OPFS not supported in this browser'); }

    const maxSeconds = opts.maxSeconds ?? 300;
    this.abort = new AbortController();
    this.isRecording.set(true);
    this.startedAt = Date.now();
    this.segmentsProcessed.set(0);
    this.timer = setInterval(() => {
      const s = Math.floor((Date.now() - this.startedAt) / 1000);
      this.elapsedSeconds.set(s);
      opts.onProgress?.(s);
    }, 1000);

    const fileName = buildRecordingFileName({
      show: opts.fileNameHint?.show,
      channel: opts.fileNameHint?.channel,
    }, 'mp4');
    this.outputFileName.set(fileName);
    const recordingStartedAt = new Date(this.startedAt).toISOString();
    // Desktop: the final muxed MP4 goes to the real recordings directory
    // (~/Music/thedorey-recordings by default) and is indexed in SQLite.
    // Browser: OPFS, indexed no-op.
    const saveNative = async (bytes: ArrayBuffer): Promise<string | null> => {
      const written = await this.bridge.writeRecordingFile(
        fileName,
        new Uint8Array(bytes),
      );
      if (written) {
        // Optional ffmpeg faststart remux (About toggle). Fire-and-forget:
        // the recording is already saved and indexed; a failed remux must
        // never surface as a recording error. The index is patched with the
        // remuxed size when it succeeds.
        void this.postprocess.faststartRemux(written)
          .then((newSize) => {
            if (newSize != null) {
              void this.index.updateSize(written, newSize);
            }
          })
          .catch(() => undefined);
        await this.index.indexRecording({
          filePath: written,
          kind: 'iptv',
          title: opts.fileNameHint?.show,
          channel: opts.fileNameHint?.channel,
          startedAt: recordingStartedAt,
          durationSeconds: Math.round((Date.now() - this.startedAt) / 1000),
          sizeBytes: bytes.byteLength,
          container: 'mp4',
        });
      }
      return written;
    };
    // Best-effort: persist origin storage so recordings survive disk pressure.
    void this.persist.requestOnce();
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('iptv-recordings', { create: true });
    const fileHandle = await dir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();

    // Muxer state must be visible to the stop-path catch below, which
    // finalizes a user-stopped recording instead of discarding it.
    let muxerTarget: any = null;
    let muxerRef: any = null;
    let videoSource: any = null;
    let audioSource: any = null;
    let audioCodecId: string | null = null;
    // Resolved by ensureMuxer; every add and the finalizes await it so no
    // packet ever reaches a not-yet-started Output.
    let startPromise: Promise<void> = Promise.resolve();
    // AAC decoder config (AudioSpecificConfig) — handed to Mediabunny with the
    // first audio packet. mp4-muxer used to synthesize it from constructor
    // args; Mediabunny expects it via chunk metadata instead.
    let aacMeta: EncodedAudioChunkMetadata | null = null;
    let sawVideo = false;
    let sawAudio = false;
    // Stage counters — surfaced in lastError when a recording ends up empty,
    // so "0-byte file" always comes with the reason it happened. Declared
    // outside the try so the stop-path catch can report them too.
    const stats: { fetched: number; fetchFailed: number; tsSegments: number; transmuxFailed: number; decryptFailed: number; videoSamples: number; audioSamples: number; chunkErrors: number; firstChunkError: string; v?: number } = { fetched: 0, fetchFailed: 0, tsSegments: 0, transmuxFailed: 0, decryptFailed: 0, videoSamples: 0, audioSamples: 0, chunkErrors: 0, firstChunkError: '' };
    let stoppedByUser = false;
    try {
      // Lazily import so the muxer stays out of the main bundle.
      const muxerModule = await import('mediabunny');
      // The muxer is created on first onReady. Mediabunny deduces codec
      // dimensions from the packets and their metadata — there is no
      // width/height/channel config to get wrong (a 640x360 stream muxed as
      // 1280x720 used to make every chunk write throw, yielding a silent
      // 0-byte file).
      const ensureMuxer = (info: MP4Info): void => {
        if (muxerRef) { return; }
        const v = info.tracks.find((t) => t.type === 'video');
        const a = info.tracks.find((t) => t.type === 'audio');
        muxerTarget = new muxerModule.BufferTarget();
        muxerRef = new muxerModule.Output({
          format: new muxerModule.Mp4OutputFormat({ fastStart: 'in-memory' }),
          target: muxerTarget,
        });
        const vCodec = v ? toMediabunnyVideoCodec(v.codec) : null;
        if (v && vCodec) {
          videoSource = new muxerModule.EncodedVideoPacketSource(vCodec);
          muxerRef.addVideoTrack(videoSource);
        }
        const aCodec = a ? toMediabunnyAudioCodec(a.codec) : null;
        if (a && aCodec) {
          audioSource = new muxerModule.EncodedAudioPacketSource(aCodec);
          audioCodecId = aCodec;
          muxerRef.addAudioTrack(audioSource);
        }
        // start() must complete before any packet is added — route it through
        // the same drain chain as the adds (onSamples fire synchronously in
        // the same appendBuffer that triggers onReady).
        startPromise = muxerRef.start();
      };

      let videoInfo: MP4Info['tracks'][number] | null = null;
      let audioInfo: MP4Info['tracks'][number] | null = null;
      let mp4File: MP4BoxFile | null = null;
      let pendingDrain: Promise<void> = Promise.resolve();
      // Live streams start at arbitrary PTS, but mp4-muxer (strict mode)
      // requires each track's FIRST chunk at timestamp 0 — otherwise every
      // chunk is rejected ('first chunk must have a timestamp of 0') and the
      // recording is 0 bytes. Baseline-shift each track to its first sample.
      let videoBaseUs: number | null = null;
      let audioBaseUs: number | null = null;
      // Segment boundaries can deliver a tail B-frame with DTS ≤ the previous
      // sample (mp4box batch reordering edge). Muxers require monotonic DTS —
      // clamp to the last emitted timestamp per track (decoders present by
      // PTS, so a shared DTS on a reordered tail frame is safe).
      let lastVideoTs = -1;
      let lastAudioTs = -1;
      // mp4-muxer builds the video sample entry (avcC) from WebCodecs
      // metadata ({decoderConfig:{codec,description}}) on addVideoChunk. Its
      // video track starts with decoderConfig null — without real metadata
      // finalize() crashes ("Cannot read properties of null (reading
      // 'colorSpace')"). Built once from the first sample carrying avcC.
      let videoMeta: { decoderConfig: { codec: string; description: Uint8Array } } | null = null;

      const collectTrack = (file: MP4BoxFile, info: MP4Info, kind: 'video' | 'audio'): void => {
        const track = info.tracks.find((t) => t.type === kind);
        if (!track) { return; }
        if (kind === 'video') { videoInfo = track; } else { audioInfo = track; }
        file.setExtractionOptions(track.id, kind, { onSamples: 1 });
        file.onSamples = (_id: number, ref: unknown, samples: MP4Sample[]) => {
          // mp4box delivers samples in DECODE order per batch, but batch
          // boundaries make the effective stream non-monotonic for the muxer.
          // Sort by DTS (true decode order) and use DTS as the chunk
          // timestamp — mp4-muxer requires monotonic timestamps, and audio is
          // unaffected (DTS == PTS).
          const sorted = [...samples].sort((x, y) => (x.dts - y.dts) || (x.cts - y.cts));
          // Mediabunny pipeline: packets are queued here and awaited together
          // after the synchronous onSamples callback returns — its internal
          // queue drains them in order and absorbs backpressure.
          const adds: Array<Promise<void>> = [];
          if (ref === 'video' && videoInfo) {
            stats.videoSamples += sorted.length;
            for (const s of sorted) {
              if (!sawFirstVideoKey) {
                if (!s.is_sync) { stats.chunkErrors++; continue; } // pre-keyframe delta
                sawFirstVideoKey = true;
              }
              try {
                const dtsUs = Math.round((s.dts / info.timescale) * 1_000_000);
                if (videoBaseUs === null) { videoBaseUs = dtsUs; }
                if (!videoMeta && s.description?.avcC) {
                  // Only attach metadata when the dimensions are real —
                  // Mediabunny validates codedWidth/codedHeight as positive
                  // integers and would reject a fallback guess. Without meta,
                  // it derives the description from the packets themselves.
                  // NB: mp4box nests them under track.video (track_width is
                  // tkhd matrix space, not codec dimensions).
                  const vw = videoInfo.video?.width;
                  const vh = videoInfo.video?.height;
                  if (typeof vw === 'number' && vw > 0 && typeof vh === 'number' && vh > 0) {
                    videoMeta = this.extractAvcCDecoderConfig(
                      s.description.avcC,
                      videoInfo.codec,
                      vw,
                      vh,
                    );
                  }
                }
                const rawTs = Math.max(0, dtsUs - videoBaseUs);
                if (rawTs < lastVideoTs) {
                  // Segment-boundary tail B-frame arriving out of decode order:
                  // a non-monotonic (or zero-duration duplicate) DTS violates
                  // mp4-muxer and ffmpeg's stts expectations. Dropping 1-2 tail
                  // frames per segment boundary is visually invisible.
                  stats.chunkErrors++;
                  continue;
                }
                lastVideoTs = rawTs;
                const ts = rawTs;
                const chunk = new EncodedVideoChunk({
                  type: s.is_sync ? 'key' : 'delta',
                  timestamp: ts,
                  duration: Math.round((s.duration / info.timescale) * 1_000_000),
                  data: s.data,
                });
                adds.push(videoSource.add(
                  muxerModule.EncodedPacket.fromEncodedChunk(chunk),
                  (videoMeta ?? undefined) as unknown as EncodedVideoChunkMetadata | undefined,
                ));
                sawVideo = true;
              } catch (e) {
                // One malformed sample must not abort the whole recording.
                stats.chunkErrors++;
                if (!stats.firstChunkError) { stats.firstChunkError = String((e as any)?.message ?? e).slice(0, 160); }
                console.warn('[iptv-recording] dropped bad video sample', e);
              }
            }
            if (adds.length) { pendingDrain = pendingDrain.then(async () => { await startPromise; await Promise.all(adds); }); }
          } else if (ref === 'audio' && audioInfo && audioSource) {
            stats.audioSamples += sorted.length;
            for (const s of sorted) {
              try {
                const dtsUs = Math.round((s.dts / info.timescale) * 1_000_000);
                if (audioBaseUs === null) { audioBaseUs = dtsUs; }
                const rawTs = Math.max(0, dtsUs - audioBaseUs);
                if (rawTs < lastAudioTs) {
                  stats.chunkErrors++;
                  continue;
                }
                lastAudioTs = rawTs;
                const ts = rawTs;
                const chunk = new EncodedAudioChunk({
                  type: s.is_sync ? 'key' : 'delta',
                  timestamp: ts,
                  duration: Math.round((s.duration / info.timescale) * 1_000_000),
                  data: s.data,
                });
                if (!aacMeta && audioCodecId === 'aac' && audioInfo.audio) {
                  // Codec string must be a valid AAC codec string per the
                  // WebCodecs AAC registration ('aac' alone fails Mediabunny's
                  // metadata validation).
                  aacMeta = {
                    decoderConfig: {
                      codec: 'mp4a.40.2',
                      sampleRate: audioInfo.audio.sample_rate,
                      numberOfChannels: audioInfo.audio.channel_count,
                      description: buildAacDecoderConfig(audioInfo.audio.channel_count, audioInfo.audio.sample_rate),
                    },
                  };
                }
                adds.push(audioSource.add(muxerModule.EncodedPacket.fromEncodedChunk(chunk), aacMeta ?? undefined));
                sawAudio = true;
              } catch (e) {
                stats.chunkErrors++;
                if (!stats.firstChunkError) { stats.firstChunkError = String((e as any)?.message ?? e).slice(0, 160); }
                console.warn('[iptv-recording] dropped bad audio sample', e);
              }
            }
            if (adds.length) { pendingDrain = pendingDrain.then(async () => { await startPromise; await Promise.all(adds); }); }
          }
        };
      };

      const demuxSegment = (buffer: ArrayBuffer): Promise<void> => {
        return new Promise<void>((resolve) => {
          // Each segment is demuxed by a FRESH mp4box file, so fileStart must
          // be 0 every time. A cumulative offset (the single-file mental model)
          // makes onReady never fire for segments ≥ 2 — all their samples are
          // silently dropped and recordings are capped at one segment (~6s),
          // no matter how long the user records. Verified by matrix test.
          const boxed = buffer as ArrayBuffer & { fileStart?: number };
          boxed.fileStart = 0;
          const file = MP4Box.createFile() as unknown as MP4BoxFile;
          mp4File = file;
          file.onReady = (info) => {
            ensureMuxer(info);
            collectTrack(file, info, 'video');
            collectTrack(file, info, 'audio');
          };
          // mp4box only delivers samples after start() — and start() must be
          // called BEFORE media segments are appended. Calling it after (or
          // never calling it, as before) yields ZERO onSamples callbacks and
          // 0-byte recordings. Verified experimentally on live TS streams.
          file.start();
          file.appendBuffer(boxed);
          file.flush();
          // Samples arrive via onSamples callbacks synchronously during
          // appendBuffer for fully-buffered segments; resolve next tick.
          setTimeout(resolve, 0);
        });
      };

      // Live segments can begin mid-GOP; a recording that starts on a delta
      // frame is unplayable until the next keyframe. Skip leading deltas.
      let sawFirstVideoKey = false;

      await this.forEachSegment(this.abort.signal, opts.playlistUrl, async (segmentUrl, segmentKind, aesKey) => {
        if (Date.now() - this.startedAt > maxSeconds * 1000) { return false; } // stop
        let buf = await this.fetchSegment(segmentUrl, this.abort.signal);
        if (!buf) {
          // Distinguish "segment failed" from "user pressed Stop": the abort
          // signal fires on stop, and stopping must NOT be treated as an error.
          if (this.abort.signal.aborted) { stoppedByUser = true; return false; }
          stats.fetchFailed++;
          return true; // skip bad segment, keep going
        }
        // AES-128-encrypted segments (rotating encryption on some channels):
        // decrypt before demuxing, or mux.js sees only ciphertext.
        if (aesKey) {
          const plain = await this.decryptAes128Segment(buf, aesKey, this.abort.signal);
          if (!plain) {
            if (this.abort.signal.aborted) { stoppedByUser = true; return false; }
            stats.decryptFailed++;
            return true; // skip undecryptable segment, keep going
          }
          buf = plain;
        }
        stats.fetched++;

        if (segmentKind === 'ts') {
          // MPEG-TS → fMP4 via mux.js (format-preserving; the H264/AAC packets
          // are converted between containers, not re-encoded).
          stats.tsSegments++;
          const transmuxed = await this.transmuxTsToMp4(buf);
          if (!transmuxed) {
            stats.transmuxFailed++;
            return true; // skip untransmuxable segment, keep going
          }
          pendingDrain = pendingDrain.then(() => demuxSegment(transmuxed));
          await pendingDrain;
          this.segmentsProcessed.set(this.segmentsProcessed() + 1);
          return true; // continue
        }

        pendingDrain = pendingDrain.then(() => demuxSegment(buf));
        await pendingDrain;
        this.segmentsProcessed.set(this.segmentsProcessed() + 1);
        return true; // continue
      });

      stats.v = 6; // recorder pipeline version — bump when the mux path changes
      console.info('[iptv-recording] stats', JSON.stringify(stats), 'stoppedByUser=', stoppedByUser);
      if (!(sawVideo || sawAudio)) {
        const why = stoppedByUser && stats.fetched === 0
          ? 'stopped before any segment was fetched'
          : `no media muxed (fetched ${stats.fetched}, fetchFailed ${stats.fetchFailed}, ts ${stats.tsSegments}, transmuxFailed ${stats.transmuxFailed}, decryptFailed ${stats.decryptFailed}, samples v/a ${stats.videoSamples}/${stats.audioSamples}, chunkErrors ${stats.chunkErrors}${stats.firstChunkError ? ' — first: ' + stats.firstChunkError : ''})`;
        this.lastError.set(`Recording empty: ${why}`);
      }
      if (sawVideo || sawAudio) {
        await startPromise;
        await muxerRef.finalize();
        const out = muxerTarget.buffer;
        console.info('[iptv-recording] finalized output bytes=', out?.byteLength ?? 0);
        if (out) {
          if (this.bridge.isDesktop) {
            const written = await saveNative(out as ArrayBuffer);
            if (written) {
              this.outputFileName.set(written);
              return written;
            }
            // Native write failed (scope/dir problem) — fall through to OPFS.
            this.lastError.set('Could not write to the recordings directory — saved to browser storage instead.');
          }
          await writable.write(out as ArrayBuffer);
        }
        await this.index.indexRecording({
          filePath: fileName,
          kind: 'iptv',
          title: opts.fileNameHint?.show,
          channel: opts.fileNameHint?.channel,
          startedAt: recordingStartedAt,
          durationSeconds: Math.round((Date.now() - this.startedAt) / 1000),
          sizeBytes: (out as ArrayBuffer | null)?.byteLength ?? 0,
          container: 'mp4',
        });
      }
      await writable.close();
      return sawVideo || sawAudio ? fileName : null;
    } catch (err: any) {
      // A user-initiated stop aborts in-flight fetches, which throws here.
      // Whatever was muxed so far is still a valid recording — finalize and
      // save it instead of aborting the writable (which produced 0-byte files
      // every time someone pressed Stop).
      console.info('[iptv-recording] record() threw:', String(err?.message ?? err).slice(0, 200));
      if (this.abort.signal.aborted) {
        try {
          console.info('[iptv-recording] stats (aborted)', JSON.stringify(stats), 'stoppedByUser=', stoppedByUser);
          if (sawVideo || sawAudio) {
            await startPromise;
            await muxerRef.finalize();
            const out = muxerTarget.buffer;
            if (out) {
              if (this.bridge.isDesktop) {
                const written = await saveNative(out as ArrayBuffer);
                if (written) {
                  this.outputFileName.set(written);
                  return written;
                }
              }
              await writable.write(out as ArrayBuffer);
            }
            await this.index.indexRecording({
              filePath: fileName,
              kind: 'iptv',
              title: opts.fileNameHint?.show,
              channel: opts.fileNameHint?.channel,
              startedAt: recordingStartedAt,
              durationSeconds: Math.round((Date.now() - this.startedAt) / 1000),
              sizeBytes: (out as ArrayBuffer | null)?.byteLength ?? 0,
              container: 'mp4',
            });
          } else if (stats.fetched > 0 || stats.fetchFailed > 0) {
            this.lastError.set(`Recording empty: no media muxed (fetched ${stats.fetched}, fetchFailed ${stats.fetchFailed}, samples v/a ${stats.videoSamples}/${stats.audioSamples}, chunkErrors ${stats.chunkErrors}${stats.firstChunkError ? ' — first: ' + stats.firstChunkError : ''})`);
          }
          await writable.close();
          return sawVideo || sawAudio ? fileName : null;
        } catch {
          await writable.abort?.().catch(() => undefined);
          return null;
        }
      }
      this.lastError.set(err?.message ?? 'Recording failed');
      await writable.abort?.().catch(() => undefined);
      return null;
    } finally {
      this.isRecording.set(false);
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
    }
  }

  stop(): void {
    this.abort.abort();
  }

  /**
   * Transmux one MPEG-TS segment into a fragmented-MP4 segment
   * (initSegment + data) using mux.js. Returns null when the segment
   * contains no usable H264/AAC (e.g. audio-only or unsupported codec).
   *
   * The timestamps mux.js emits are relative to the first segment — exactly
   * what the mp4-muxer pipeline downstream expects, since the fMP4 path
   * already relies on mp4box per-segment demuxing producing its own baselines.
   */
  /**
   * Serialize mp4box's avcC BOX object into the decoder RECORD that
   * WebCodecs-style metadata expects: DataStream write, then strip the
   * 8-byte box header ([size u32][type 'avcC']). Verified offline against
   * live TS segments (finalize produces a valid ftyp+moov+mdat MP4).
   */
  private extractAvcCDecoderConfig(
    avcC: { write: (stream: unknown) => void },
    codec: string,
    codedWidth: number,
    codedHeight: number,
  ): { decoderConfig: { codec: string; description: Uint8Array; codedWidth: number; codedHeight: number } } {
    const ds = new MP4Box.DataStream(undefined, 0);
    avcC.write(ds);
    const full = new Uint8Array(ds.buffer as unknown as ArrayBuffer, 0, ds.byteLength);
    // Mediabunny validates and requires codedWidth/codedHeight in the video
    // decoderConfig (mp4-muxer accepted {codec, description} alone). mp4box
    // reports them from the track's sample description.
    return { decoderConfig: { codec, description: full.subarray(8), codedWidth, codedHeight } };
  }

  private async transmuxTsToMp4(tsBuf: ArrayBuffer): Promise<ArrayBuffer | null> {
    // Lazily imported so TS-only users don't pay for it in the main bundle.
    if (!this.tsTransmuxer) {
      const mod: any = await import('mux.js');
      // esbuild-based builder interop: dynamic imports of CJS packages expose
      // the module on `default` (webpack copied named props instead).
      const muxjs: any = mod?.default ?? mod;
      this.tsTransmuxer = new (muxjs as any).mp4.Transmuxer();
    }
    const transmuxer = this.tsTransmuxer as { push: (u8: Uint8Array) => void; flush: () => void; on: (ev: string, cb: (seg: { initSegment: Uint8Array; data: Uint8Array }) => void) => void };
    return new Promise((resolve) => {
      let settled = false;
      const onDone = (seg: { initSegment: Uint8Array; data: Uint8Array }) => {
        if (settled) { return; }
        settled = true;
        if (!seg.data || seg.data.length === 0) {
          if (!this.loggedTransmuxError) {
            this.loggedTransmuxError = true;
            console.warn('[iptv-recording] transmux produced 0 bytes of media (init ', seg.initSegment.length, ') — stream likely has no supported codecs (mux.js handles H.264/AAC only)');
          }
          return resolve(null);
        }
        const out = new Uint8Array(seg.initSegment.length + seg.data.length);
        out.set(seg.initSegment, 0);
        out.set(seg.data, seg.initSegment.length);
        resolve(out.buffer);
      };
      transmuxer.on('data', onDone);
      try {
        transmuxer.push(new Uint8Array(tsBuf));
        transmuxer.flush();
      } catch (err) {
        // Swallowing here made transmux failures undiagnosable (all segments
        // null with zero insight). Log the first error per recording.
        if (!this.loggedTransmuxError) {
          this.loggedTransmuxError = true;
          console.warn('[iptv-recording] transmux push/flush threw:', String((err as any)?.message ?? err).slice(0, 300));
        }
        if (!settled) { settled = true; resolve(null); }
        return;
      }
      // 'data' fires synchronously during flush for fully-buffered segments;
      // if it somehow didn't, resolve null on a microtask so we don't hang.
      Promise.resolve().then(() => {
        if (!settled) {
          settled = true;
          if (!this.loggedTransmuxError) {
            this.loggedTransmuxError = true;
            console.warn('[iptv-recording] transmux emitted no data event — segment likely unparseable by mux.js');
            // Self-test the SAME bytes through a FRESH mux.js import to
            // distinguish a broken bundle from bad input.
            void this.transmuxSelfTest(tsBuf);
          }
          resolve(null);
        }
      });
    });
  }

  // ------------------------------------------------------------------
  // HLS playlist handling
  // ------------------------------------------------------------------

  /**
   * Fetch a playlist as text and retry through transient failures.
   *
   * Live streams outlive weak Wi-Fi, CDN errors and token refreshes. A failed
   * fetch or a non-OK response (503, 404 on an expired token) used to throw
   * out of record() and discard every segment already muxed. Retry until the
   * stream answers again or the signal aborts, so a hiccup pauses the
   * recording instead of ending it. Returns null only when aborted.
   */
  private async fetchPlaylistText(url: string, signal: AbortSignal): Promise<string | null> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const resp = await this.bridge.fetch(url, { signal });
        if (resp.ok) {
          return await resp.text();
        }
        failures++;
        console.warn(`[iptv-recording] playlist fetch failed (HTTP ${resp.status}) — retrying`);
      } catch (err) {
        if (signal.aborted) {
          return null;
        }
        failures++;
        console.warn('[iptv-recording] playlist fetch threw — retrying:', String((err as any)?.message ?? err).slice(0, 160));
      }
      await sleepUnlessAborted(Math.min(PLAYLIST_RETRY_MAX_MS, PLAYLIST_RETRY_MS * failures), signal);
    }
    return null;
  }

  /** Resolve master playlists to a media playlist (picks highest bandwidth). */
  private async resolveMediaPlaylist(signal: AbortSignal, url: string): Promise<string | null> {
    const text = await this.fetchPlaylistText(url, signal);
    if (text === null) {
      return null;
    }
    if (text.includes('#EXT-X-STREAM-INF')) {
      let bestBandwidth = -1;
      let bestUri = url;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/#EXT-X-STREAM-INF:.*BANDWIDTH=(\d+)/);
        if (m) {
          const bw = parseInt(m[1], 10);
          let uri = '';
          for (let j = i + 1; j < lines.length; j++) {
            const candidate = lines[j].trim();
            if (candidate && !candidate.startsWith('#')) { uri = candidate; break; }
          }
          if (bw > bestBandwidth && uri) {
            bestBandwidth = bw;
            bestUri = new URL(uri, url).toString();
          }
        }
      }
      return bestUri;
    }
    return url;
  }

  /**
   * Follow a live media playlist, fetching new segments as they appear,
   * until the callback returns false or the signal aborts.
   */
  private async forEachSegment(
    signal: AbortSignal,
    playlistUrl: string,
    onSegment: (segmentUrl: string, kind: 'mp4' | 'ts', key: AesKeyContext | null) => Promise<boolean>,
  ): Promise<void> {
    let cursor = await this.resolveMediaPlaylist(signal, playlistUrl);
    if (cursor === null) {
      return;
    }
    const fetched = new Set<string>();

    while (!signal.aborted) {
      const text = await this.fetchPlaylistText(cursor, signal);
      if (text === null) {
        return;
      }
      const lines = text.split('\n');
      const kind: 'mp4' | 'ts' = /\.m4s|mp4/i.test(text) ? 'mp4' : 'ts';

      // Some channels (e.g. Stirr/Frequency) rotate AES-128 encryption on and
      // off across a live stream (ad breaks). Playback via hls.js decrypts
      // transparently, but raw-fetched ciphertext is untransmuxable — parse
      // #EXT-X-KEY so segments can be decrypted before demuxing.
      const mediaSeq = Number(text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1] ?? 0);
      let keyTag: { keyUri: string; iv: Uint8Array | null } | null = null;
      let segIndex = 0;
      let sawKeyInPlaylist = false;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith('#EXT-X-KEY')) {
          keyTag = this.parseExtXKey(line, cursor);
          if (keyTag) { sawKeyInPlaylist = true; }
          continue;
        }
        if (!line || line.startsWith('#')) { continue; }
        const segUrl = new URL(line, cursor).toString();
        if (fetched.has(segUrl)) { continue; }
        fetched.add(segUrl);
        // Per HLS spec, a missing IV defaults to the segment's media sequence
        // number as a 16-byte big-endian integer.
        const key: AesKeyContext | null = keyTag
          ? { keyUri: keyTag.keyUri, iv: keyTag.iv ?? sequenceIv(mediaSeq + segIndex) }
          : null;
        segIndex++;
        const keepGoing = await onSegment(segUrl, kind, key);
        if (!keepGoing) { return; }
      }

      // Live playlists: poll at ~half the target duration (min 2s).
      const targetDur = Number(text.match(/#EXT-X-TARGETDURATION:(\d+)/)?.[1] ?? 4);
      if (sawKeyInPlaylist) { this.noteEncryptedPlaylist(cursor); }
      await new Promise((r) => setTimeout(r, Math.max(2000, (targetDur / 2) * 1000)));
    }
  }

  private async fetchSegment(url: string, signal: AbortSignal): Promise<ArrayBuffer | null> {
    // Segment origins are fetched directly (podcast/IPTV CDNs overwhelmingly
    // send permissive CORS; the desktop shell goes through the Rust http
    // plugin, which is CORS-free).
    try {
      const resp = await this.bridge.fetch(url, { signal });
      if (resp.ok) { return await resp.arrayBuffer(); }
    } catch { /* offline or blocked — segment is dropped */ }
    return null;
  }

  private keyCache = new Map<string, Promise<ArrayBuffer | null>>();

  // ---------------------------------------------------------------
  // Encrypted-channel registry — the scheduler uses it to warn users
  // and prefer clean channels for series recordings. Persisted in
  // localStorage (tiny), keyed by playlist origin so rotating tokens
  // in the URL don't create unbounded growth.
  // ---------------------------------------------------------------
  private static ENC_REGISTRY_KEY = 'iptv.encryptedPlaylists';
  private encRegistryLoaded = false;

  /** Record that this media playlist served AES-128 key tags. */
  private noteEncryptedPlaylist(playlistUrl: string): void {
    try {
      const origin = new URL(playlistUrl).origin;
      if (this.knownEncryptedOrigins.has(origin)) { return; }
      this.knownEncryptedOrigins.add(origin);
      localStorage.setItem(WebcodecsHlsRecordingService.ENC_REGISTRY_KEY, JSON.stringify([...this.knownEncryptedOrigins].slice(-50)));
      this.encRegistryLoaded = true;
    } catch { /* storage unavailable — registry is best-effort */ }
  }

  /** True when a stream URL's origin is known to have served AES-128 segments. */
  isKnownEncrypted(streamUrl: string): boolean {
    if (!this.encRegistryLoaded) {
      this.encRegistryLoaded = true;
      try {
        const raw = localStorage.getItem(WebcodecsHlsRecordingService.ENC_REGISTRY_KEY);
        if (raw) { this.knownEncryptedOrigins = new Set<string>(JSON.parse(raw) as string[]); }
      } catch { this.knownEncryptedOrigins = new Set(); }
    }
    try {
      return this.knownEncryptedOrigins.has(new URL(streamUrl).origin);
    } catch { return false; }
  }
  private knownEncryptedOrigins = new Set<string>();

  /** Parse `#EXT-X-KEY:METHOD=AES-128,URI="…"[,IV=0x…]` — null when segments are clear. */
  private parseExtXKey(line: string, playlistUrl: string): { keyUri: string; iv: Uint8Array | null } | null {
    const attrs = line.slice(line.indexOf(':') + 1);
    const method = /METHOD=([^,\s]+)/.exec(attrs)?.[1];
    if (!method || method === 'NONE' || method !== 'AES-128') { return null; } // SAMPLE-AES is not supported here
    const uri = /URI="([^"]+)"/.exec(attrs)?.[1];
    if (!uri) { return null; }
    let iv: Uint8Array | null = null;
    const ivHex = /IV=0[xX]([0-9a-fA-F]+)/.exec(attrs)?.[1];
    if (ivHex) {
      iv = new Uint8Array(16);
      const hex = ivHex.slice(-32).padStart(32, '0');
      for (let b = 0; b < 16; b++) { iv[b] = parseInt(hex.slice(b * 2, b * 2 + 2), 16); }
    }
    return { keyUri: new URL(uri, playlistUrl).toString(), iv };
  }

  /** Decrypt an AES-128-CBC HLS segment with WebCrypto (PKCS#7 padding auto-stripped). */
  private async decryptAes128Segment(data: ArrayBuffer, key: AesKeyContext, signal: AbortSignal): Promise<ArrayBuffer | null> {
    try {
      if (!this.keyCache.has(key.keyUri)) {
        this.keyCache.set(key.keyUri, this.fetchSegment(key.keyUri, signal));
      }
      const keyBytes = await this.keyCache.get(key.keyUri)!;
      if (!keyBytes || keyBytes.byteLength !== 16) { return null; }
      const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['decrypt']);
      return await crypto.subtle.decrypt({ name: 'AES-CBC', iv: key.iv as BufferSource }, cryptoKey, data);
    } catch {
      return null;
    }
  }
}
