import { Injectable, inject, signal } from '@angular/core';

import { NativeMediaService } from './native-media.service';
import { NativeBridgeService } from './native-bridge.service';
import { ProfileService } from './profile.service';
import { LocaleService } from './locale.service';
import type { BriefingSpeech, FeedBriefingStatus } from '../models/feed-briefing.model';

/** The OS voice the assistant already speaks with (same preference). */
function readVoice(): string | null {
  try {
    const raw = localStorage.getItem('thedorey.voice.voice');
    return raw && raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Human name for a language/region code ("en" → "English", "us" → "United
 * States"). The model is told the name, not the code, so it writes in the
 * right language without the shell carrying a translation table.
 */
function displayName(code: string, type: 'language' | 'region'): string {
  const value = (code ?? '').trim();
  if (!value) {
    return '';
  }
  const key = type === 'region' ? value.toUpperCase() : value.toLowerCase();
  try {
    return new Intl.DisplayNames([key], { type }).of(key) ?? value;
  } catch {
    return value;
  }
}

/**
 * The locale handshake for what the shell writes by itself, plus the RETIRED
 * home-page topic briefings.
 *
 * The home page shows detected entities now (`entity_briefing`), so nothing
 * renders the topic cards, and the shell's scheduler no longer writes them.
 * What is still live here is `syncLocale`: the shell writes the RSS reader's
 * per-feed summaries on its own schedule (`feed_briefing.rs`), in the user's
 * language and with the country that tells International from National from
 * Local, and only the web layer knows either. `SubscriptionsComponent` calls
 * it on entry.
 *
 * The load/narration methods are kept for the shell commands that still
 * answer them; nothing in the app calls them, so injecting this service does
 * no work on its own.
 */
@Injectable({ providedIn: 'root' })
export class FeedBriefingService {
  private readonly native = inject(NativeMediaService);
  private readonly bridge = inject(NativeBridgeService);
  private readonly profiles = inject(ProfileService);
  private readonly locale = inject(LocaleService);

  readonly status = signal<FeedBriefingStatus | null>(null);
  readonly loading = signal(false);
  readonly refreshing = signal(false);
  /** Load/refresh failure the user should see (null when fine). */
  readonly error = signal<string | null>(null);

  /** Briefing whose audio is being synthesized right now (key, see `narrationKey`). */
  readonly narrating = signal<string | null>(null);
  /** Briefing whose audio is playing (key). */
  readonly playing = signal<string | null>(null);
  /** Why a briefing could not be read aloud, keyed by the briefing. */
  readonly narrationError = signal<{ key: string; message: string } | null>(null);
  /** The sentence being spoken right now (null unless a reading plays). */
  readonly spoken = signal<{ key: string; index: number } | null>(null);

  /** Sentence split of a spoken script, memoized (every card renders it). */
  private readonly sentenceCache = new Map<string, string[]>();

  /** The one reading that can be playing at a time. */
  private audio: HTMLAudioElement | null = null;
  /** Bumped by every stop/start, so a slow synthesis cannot start playing
   *  over the reading the user asked for afterwards. */
  private narrateSeq = 0;

  /** Guards against an older load (profile switch) overwriting a newer one. */
  private loadSeq = 0;

  /** True when the shell can store articles and summarize them. */
  get available(): boolean {
    return this.native.available;
  }

  /**
   * Tell the shell the UI language and the user's country before it writes
   * anything. Everything the shell writes on its own schedule — the per-feed
   * summaries the RSS reader shows, and the retired topic briefings — must be
   * in the user's language, and the country is what tells International from
   * National from Local. Names are resolved here with `Intl.DisplayNames` so
   * the shell needs no country table of its own.
   */
  async syncLocale(): Promise<void> {
    if (!this.available) {
      return;
    }
    const language = this.locale.languageCode();
    const country = this.locale.countryCode();
    await this.native.feedBriefingLocaleSet(
      language,
      displayName(language, 'language'),
      displayName(country, 'region'),
      this.profiles.activeProfileId(),
    );
  }

  /** Read the stored briefings (cheap; no network, no model). */
  async load(): Promise<void> {
    if (!this.available) {
      this.status.set(null);
      return;
    }
    // Best-effort and idempotent: the shell keeps this in prefs for its own
    // scheduler, so a closed home page still briefs in the right language.
    void this.syncLocale();
    // Overlapping loads (a button press mid-read) collapse into one.
    if (this.loading()) {
      return;
    }
    const seq = ++this.loadSeq;
    this.loading.set(true);
    try {
      const result = await this.native.feedBriefingStatus(this.profiles.activeProfileId());
      if (seq !== this.loadSeq) {
        return; // superseded by a newer load (profile switch)
      }
      if (result) {
        this.status.set(result);
        this.error.set(result.lastError ?? null);
      } else if (!this.status()) {
        this.error.set(this.native.lastInvokeError() ?? 'Could not read the briefings from the shell.');
      }
    } finally {
      this.loading.set(false);
    }
  }

  /** Refresh articles + stale summaries now (home page button). */
  async refresh(): Promise<void> {
    if (!this.available || this.refreshing()) {
      return;
    }
    this.refreshing.set(true);
    try {
      const result = await this.native.feedBriefingRefresh(this.profiles.activeProfileId());
      if (result) {
        this.status.set(result);
        this.error.set(result.lastError ?? null);
      } else {
        this.error.set(this.native.lastInvokeError() ?? 'Could not refresh the briefings.');
      }
    } finally {
      this.refreshing.set(false);
    }
  }

  /**
   * Identity of one reading: a new summary (new `generatedMs`) is a different
   * reading, so the old file is never replayed for it. One card per category,
   * so the category itself identifies it.
   */
  narrationKey(briefing: BriefingSpeech): string {
    return `${briefing.category}@${briefing.generatedMs}`;
  }

  /**
   * Play/pause the newscaster reading of one briefing. Every press asks the
   * shell for the file: it synthesizes on first use and returns the SAME path
   * afterwards, so a regenerated summary (same `generatedMs`, new words) can
   * never replay yesterday's audio out of a web-side cache.
   */
  async toggleNarration(briefing: BriefingSpeech): Promise<void> {
    const key = this.narrationKey(briefing);
    if (this.playing() === key) {
      this.stopNarration();
      return;
    }
    // One reading at a time: a second card's press waits for this one instead
    // of failing on the shell's single-synthesiser lock.
    if (!this.available || this.narrating()) {
      return;
    }
    this.stopNarration();
    this.narrationError.set(null);
    const fail = (message: string) => this.narrationError.set({ key, message });
    const attempt = ++this.narrateSeq;

    let url: string;
    this.narrating.set(key);
    try {
      const result = await this.native.feedBriefingNarrate(
        briefing.category,
        readVoice(),
        this.profiles.activeProfileId(),
      );
      if (!result) {
        fail(this.native.lastInvokeError() ?? 'Could not prepare the audio for this briefing.');
        return;
      }
      // A reading is AUDIO, so it needs the media URL (the loopback gateway in
      // the desktop shell): an `<audio>` cannot play `asset://` on WebKitGTK.
      const resolved = await this.bridge.absoluteFileUrl(result.path);
      if (!resolved) {
        fail('Could not open the narration file.');
        return;
      }
      url = resolved;
    } finally {
      if (this.narrating() === key) {
        this.narrating.set(null);
      }
    }
    if (attempt !== this.narrateSeq) {
      return; // stopped or superseded while the file was being prepared
    }

    const audio = new Audio(url);
    this.audio = audio;
    // Read-along highlight: the synthesiser reads at a roughly even pace and
    // the file has no per-sentence timing, so each sentence owns the share of
    // the duration its characters represent. Close enough to follow, and it
    // never drifts: the last sentence always ends with the audio.
    const sentences = this.sentences(briefing.narration || briefing.summary);
    const totalChars = sentences.reduce((sum, sentence) => sum + sentence.length, 0) || 1;
    audio.ontimeupdate = () => {
      const duration = audio.duration;
      if (!Number.isFinite(duration) || duration <= 0) {
        return;
      }
      const at = (audio.currentTime / duration) * totalChars;
      let index = sentences.length - 1;
      let acc = 0;
      for (let i = 0; i < sentences.length; i++) {
        acc += sentences[i].length;
        if (at <= acc) {
          index = i;
          break;
        }
      }
      const current = this.spoken();
      if (current?.key !== key || current.index !== index) {
        this.spoken.set({ key, index });
      }
    };
    audio.onended = () => {
      if (this.audio === audio) {
        this.audio = null;
        this.playing.set(null);
        this.spoken.set(null);
      }
    };
    audio.onerror = () => {
      if (this.audio === audio) {
        this.audio = null;
        this.playing.set(null);
        this.spoken.set(null);
        fail('This system could not play the narration audio.');
      }
    };
    this.playing.set(key);
    try {
      await audio.play();
    } catch {
      if (this.audio === audio) {
        this.audio = null;
        this.playing.set(null);
        fail('This system could not play the narration audio.');
      }
    }
  }

  /** Stop (and rewind) whatever briefing is speaking. */
  stopNarration(): void {
    this.narrateSeq += 1;
    this.spoken.set(null);
    const audio = this.audio;
    this.audio = null;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.ontimeupdate = null;
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {
        // A detached element cannot seek; nothing left to stop.
      }
    }
    this.playing.set(null);
  }

  /**
   * The read-along sentences of a script: one per `.`/`!`/`?`, punctuation
   * kept with its sentence. Memoized because the cards ask on every render.
   */
  sentences(text: string): string[] {
    if (!text) {
      return [];
    }
    const cached = this.sentenceCache.get(text);
    if (cached) {
      return cached;
    }
    const parts = text
      .split(/(?<=[.!?])\s+/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence.length > 0);
    const list = parts.length ? parts : [text];
    this.sentenceCache.set(text, list);
    return list;
  }

  /** Is this sentence of this reading the one being spoken? */
  isSpoken(key: string, index: number): boolean {
    const spoken = this.spoken();
    return !!spoken && spoken.key === key && spoken.index === index;
  }

  /** Compact "3h ago" label for a briefing timestamp. */
  relativeTime(ms: number): string {
    if (!ms) {
      return '';
    }
    const mins = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
    if (mins < 1) {
      return 'just now';
    }
    if (mins < 60) {
      return `${mins}m ago`;
    }
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) {
      return `${hrs}h ago`;
    }
    return `${Math.floor(hrs / 24)}d ago`;
  }
}
