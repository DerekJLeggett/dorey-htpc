import { Injectable } from '@angular/core';

/**
 * The live source that was playing when the app stopped, so a kiosk restart
 * (a deploy, a reboot) can pick it back up.
 *
 * The screen alone coming back is half a restoration: a kiosk box that was
 * listening to a station comes back silent, and the user has to walk over to
 * it. This remembers the station WHERE PLAYBACK STARTS and forgets it where
 * playback stops, so a page can never resume something the user already
 * ended.
 *
 * "This run" is an id, not a timestamp: an intent written by the CURRENT
 * webview must never be resumed (the page is already on it), while one left
 * by a previous process — or by the page load before a reload — is exactly
 * what resume means.
 */
const KEY = 'thedorey.resume.live';

/** A station record, structurally — the radio page's own type lives in its
 *  component and importing it here would make a cycle. */
export interface ResumableStation {
  stationUuid: string;
  name: string;
  url: string;
  favicon?: string | null;
  homepage?: string | null;
  [key: string]: unknown;
}

interface LiveIntent {
  kind: 'radio';
  launch: string;
  at: number;
  station: ResumableStation;
}

@Injectable({ providedIn: 'root' })
export class PlaybackResumeService {
  /** Unique per webview load; any intent carrying another id came from an
   *  earlier run and is fair game. */
  private readonly launchId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  /** Remember the station that is playing now. */
  noteRadio(station: ResumableStation): void {
    if (typeof window === 'undefined') {
      return;
    }
    const intent: LiveIntent = {
      kind: 'radio',
      launch: this.launchId,
      at: Date.now(),
      station,
    };
    try {
      window.localStorage.setItem(KEY, JSON.stringify(intent));
    } catch {
      /* private mode / quota — resume is a convenience, never a failure */
    }
  }

  /** Playback stopped (or the user left the player): nothing to resume. */
  clear(): void {
    if (typeof window === 'undefined') {
      return;
    }
    try {
      window.localStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  }

  /**
   * The station a PREVIOUS run was playing, handed out ONCE — the caller takes
   * it, so two pages cannot both resume the same listen.
   */
  takeRadio(): ResumableStation | null {
    if (typeof window === 'undefined') {
      return null;
    }
    let intent: LiveIntent | null = null;
    try {
      const raw = window.localStorage.getItem(KEY);
      intent = raw ? (JSON.parse(raw) as LiveIntent) : null;
    } catch {
      intent = null;
    }
    if (!intent || intent.kind !== 'radio' || !intent.station?.url) {
      return null;
    }
    if (intent.launch === this.launchId) {
      return null;
    }
    this.clear();
    return intent.station;
  }
}
