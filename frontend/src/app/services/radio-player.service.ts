import { Injectable, signal, untracked } from '@angular/core';
import type { CaptionCue } from './radio-captions.util';
import type { IdentifiedSong } from './song-identify.service';

/**
 * Single-player seam for the Radio page: the streaming player and the OTA
 * tuner both surface through ONE now-playing bar, so only one source may
 * play at a time and both must present the same metadata shape.
 *
 * A source claims the player with its now-playing snapshot plus a stop
 * handle; claiming stops whichever source currently holds the bar. The bar
 * renders whatever the service holds — it has no per-source knowledge
 * beyond the `source` tag.
 */

/** Where the current playback comes from (drives source-specific controls). */
export type RadioPlayerSource = 'internet' | 'ota';

/** Per-source controls the bar (or the other source) can invoke. */
export interface RadioPlayerControls {
  /** Stop playback AND release the claim (must be idempotent). */
  stop: () => void;
  /** Internet only: pause/resume the live element (live streams: skip-ahead). */
  pause?: () => void;
  play?: () => void;
  /** OTA only: switch the live HD subchannel (respawns the tuner session). */
  selectHd?: (program: number) => void;
  /** OTA only: persist the now-playing artwork as the station's manual logo
   *  (the right-click "Set as station logo" action on the bar's art). */
  setLogo?: () => void;
  /** OTA only: toggle a song-named recording of the live station. Pressing
   *  Record stops the listen first (single dongle) and re-claims the bar
   *  for the capture; pressing it again (or Stop) ends the capture. */
  record?: () => void;
  /** Internet only: toggle the streaming speech-to-text capture of this
   *  station (the bar's ST button shows only when a control is present).
   *  Cue delivery is the service-level `sttCues` feed, not the snapshot. */
  toggleStt?: () => void;
}

/** What the unified bar renders for whichever source holds the player. */
export interface RadioNowPlaying {
  source: RadioPlayerSource;
  /** Station name — for OTA the live SIS name wins over the saved name. */
  name: string;
  /** Short status line: 'Listening live' / 'FM 94.5 MHz · HD1 · live'. */
  subtitle: string;
  /** Internet: station favicon; OTA: album-art fetchable URL. */
  artUrl?: string;
  song?: string;
  artist?: string;
  /** Internet only: station homepage for the 🌐 link-out. */
  homepage?: string;
  /** OTA only: HD subchannel row (available + currently selected program). */
  hd?: { available: boolean; program: number };
  /** OTA only: a song-named capture is running while the bar is claimed. */
  recording?: boolean;
  controls: RadioPlayerControls;
}

@Injectable({ providedIn: 'root' })
export class RadioPlayerService {
  /** The source currently holding the player (null = nothing playing). */
  readonly nowPlaying = signal<RadioNowPlaying | null>(null);

  /**
   * The OTA live <audio> element, published by OtaRadioComponent so the
   * bar can mount an equalizer on it. Refreshed after every element swap
   * (the hls.js recovery path replaces the node with a fresh clone, and a
   * stale ref would wire the EQ to a detached element).
   */
  readonly otaAudioElement = signal<HTMLAudioElement | null>(null);

  /** The internet stream's <audio> element, published by the Radio page —
   *  same equalizer contract as the OTA element above. */
  readonly internetAudioElement = signal<HTMLAudioElement | null>(null);

  /** Shared volume preference (both sources' elements follow the bar slider). */
  readonly volume = signal(1);
  /** Mute state (the bar's 🔊 button; mirrors onto the active element). */
  readonly muted = signal(false);
  toggleMuted(): void {
    this.muted.update((v) => !v);
  }

  // ── Speech-to-text (voice-to-text) feed for the now-playing bar ────────
  // The whisper cue tracks live in the components that run the captures
  // (RadioBrowserComponent: the headless internet-stream ST; OtaRadio
  // component: the live-session ST). Each mirrors its cues here so the
  // SHARED bar can render one rolling transcript — whoever holds the
  // player speaks into it, and only one source holds it at a time.
  /** Latest whisper cues (whole growing track; the bar shows the tail). */
  readonly sttCues = signal<readonly CaptionCue[]>([]);
  /** True while an ST feed is attached to the held source (drives the
   *  bar's LIVE badge and transcript visibility). */
  readonly sttActive = signal(false);
  /** Transcript visibility preference (the bar's show/hide toggle). */
  readonly sttOn = signal(true);

  // ── Timeshift (pause / ±10 s ff/rew with a maintained buffer) ──────────
  /** True while the held source's element rides a timeshift buffer: OTA
   *  sessions always do (rolling on-disk HLS); internet does while its
   *  radio-ts capture is joined (direct streaming has no maintained
   *  buffer — pause there is just an output stop). The bar uses this to
   *  offer skip/LIVE affordances and to re-enable the equalizer for the
   *  re-routed (same-origin MSE) internet element. */
  readonly tsActive = signal(false);
  /** True after the user pauses or rewinds (skip, pause): the player is
   *  intentionally BEHIND live. Cleared by the bar's Go-live action (and
   *  by a station change). Watchdogs and live-edge nudges must not fight
   *  an engaged timeshift. */
  readonly timeShifted = signal(false);

  /**
   * Song identified by the caption-based assist while the held source's
   * own metadata is silent (LRCLIB lyric match over the whisper cues —
   * `song-identify.service`). The bar renders this as the song/artist
   * FALLBACK; the snapshot itself is untouched, so real metadata (which
   * the OTA fan-in effect rewrites every event) always wins and never
   * fights this signal. Cleared on source switch or ST teardown.
   */
  readonly songIdentity = signal<IdentifiedSong | null>(null);

  /**
   * Claim the player for a source. Stops the previous holder first (guard:
   * a stop() that releases the claim must not clear the NEW holder — the
   * release only fires when the claimed source still matches).
   */
  claim(next: RadioNowPlaying): void {
    // untracked: claim/update run from inside reactive effects (OTA metadata
    // arrives via radio://meta and fans in through an effect). Reading
    // `nowPlaying()` tracked here made the effect depend on the signal it
    // WRITES — every write re-dirtied the effect and the CD loop wedged the
    // main thread (same failure mode documented in capture-toast.service).
    const current = untracked(() => this.nowPlaying());
    if (current && current.source !== next.source) {
      current.controls.stop();
    }
    this.nowPlaying.set(next);
  }

  /** Release the claim — no-op unless `source` is the current holder. */
  release(source: RadioPlayerSource): void {
    if (untracked(() => this.nowPlaying()?.source) === source) {
      this.nowPlaying.set(null);
    }
  }

  /** Patch the current holder's snapshot (OTA metadata arriving by event).
   *  Source-scoped: a stale OTA event must never patch an internet holder. */
  update(source: RadioPlayerSource, patch: Partial<RadioNowPlaying>): void {
    const current = untracked(() => this.nowPlaying());
    if (current?.source === source) {
      this.nowPlaying.set({ ...current, ...patch });
    }
  }

  /** Stop the current holder (bar's Stop button). */
  stop(): void {
    untracked(() => this.nowPlaying())?.controls.stop();
  }
}
