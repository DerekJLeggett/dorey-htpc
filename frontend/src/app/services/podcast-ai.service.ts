import { DestroyRef, Injectable, effect, inject, signal } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';
import type {
  PodcastAiChapter,
  PodcastAiEpisode,
  PodcastCaptureProgress,
} from '../models/podcast-ai.model';

/**
 * AI capture state for subscribed podcasts (download → whisper → Ollama).
 *
 * The shell does all the work on its own schedule (see `podcast_ai.rs`); this
 * service reads the rows, maps them onto the episodes the page already parsed
 * from each feed, and lets the user request one episode on demand.
 *
 * Rows are polled while the podcasts page is open: transcription of a long
 * episode takes minutes, so the summary appears without a reload.
 */
@Injectable({ providedIn: 'root' })
export class PodcastAiService {
  private readonly native = inject(NativeMediaService);
  private readonly bridge = inject(NativeBridgeService);
  private readonly profiles = inject(ProfileService);
  private readonly destroyRef = inject(DestroyRef);

  readonly episodes = signal<PodcastAiEpisode[]>([]);
  readonly loading = signal(false);
  readonly refreshing = signal(false);
  readonly error = signal<string | null>(null);
  /** Episode ids with a request in flight (spinner per row). */
  readonly requesting = signal<Record<string, boolean>>({});
  /**
   * Captures running right now, keyed by `feedUrl|episodeId`. Empty when
   * nothing is downloading/extracting — the shell keeps no history here.
   */
  readonly progress = signal<Record<string, PodcastCaptureProgress>>({});
  /**
   * Enclosure URL → its file on disk (as an asset URL), for offline playback.
   * Filled by `hydrateAudio` on load and by `cacheAudio` after a play.
   */
  readonly localAudio = signal<Record<string, string>>({});
  private readonly audioCachedUrls = new Set<string>();

  /**
   * How many of each show's newest episodes the shell keeps (About's setting).
   * The podcasts page lists this many and reveals the rest on request; it is
   * a READ of the shell's choice, never a second copy of it.
   */
  readonly keepCount = signal(3);
  /**
   * Shows that keep their own number instead of the global one, keyed by feed
   * URL. Absent means `keepCount`; the shell is the only writer.
   */
  readonly keepOverrides = signal<Record<string, number>>({});

  private readonly byKey = signal<Map<string, PodcastAiEpisode>>(new Map());
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private loadSeq = 0;

  constructor() {
    effect(() => {
      this.profiles.activeProfileId();
      void this.load();
    });
    this.destroyRef.onDestroy(() => this.stopPolling());
    void this.loadKeepCount();
  }

  /** One cheap read of About's retained-episode count (no feed, no model). */
  async loadKeepCount(): Promise<void> {
    if (!this.available) {
      return;
    }
    // Optional call: an older shell predates the command, and the page must
    // still list something (the built-in default) rather than throw.
    const keep = await (this.native.podcastKeepEpisodes?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    if (keep?.effective) {
      this.keepCount.set(keep.effective);
    }
    if (keep?.overrides) {
      this.keepOverrides.set(keep.overrides);
    }
  }

  /** The window THIS show is kept at: its own number, else About's. */
  keepFor(feedUrl: string): number {
    return this.keepOverrides()[feedUrl] ?? this.keepCount();
  }

  /**
   * Give one show its own window, or clear it (`null`) so the global count
   * applies again. Answers what that show is kept at now, or null when the
   * shell predates the command — a card must not claim a save it did not make.
   */
  async setKeepOverride(feedUrl: string, count: number | null): Promise<number | null> {
    if (!this.available) {
      return null;
    }
    const keep = await (
      this.native.podcastKeepOverrideSet?.(feedUrl, count) ?? Promise.resolve(null)
    ).catch(() => null);
    if (!keep) {
      return null;
    }
    if (keep.effective) {
      this.keepCount.set(keep.effective);
    }
    this.keepOverrides.set(keep.overrides ?? {});
    await this.load();
    return this.keepFor(feedUrl);
  }

  /** Shows whose retained window is being applied right now (button spinner). */
  readonly trimming = signal<Record<string, boolean>>({});

  /**
   * Apply the retained count to ONE show now. Answers how many captures went
   * (0 = it was already inside the window), or null when the shell cannot
   * answer — an older shell predates the command, and the card must not claim
   * it trimmed anything.
   */
  async trimShow(feedUrl: string): Promise<number | null> {
    if (!this.available || this.trimming()[feedUrl]) {
      return null;
    }
    this.trimming.update((current) => ({ ...current, [feedUrl]: true }));
    try {
      const removed = await (this.native.podcastAiTrimFeed?.(
        feedUrl,
        this.profiles.activeProfileId(),
      ) ?? Promise.resolve(null));
      if (removed === null) {
        return null;
      }
      await this.load();
      return removed;
    } finally {
      this.trimming.update((current) => {
        const next = { ...current };
        delete next[feedUrl];
        return next;
      });
    }
  }

  get available(): boolean {
    return this.native.available;
  }

  /** Poll for pipeline progress while the page is on screen. */
  startPolling(intervalMs = 45_000): void {
    if (!this.available) {
      return;
    }
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => void this.load(), intervalMs);
    }
    // Rows move in minutes, a download in seconds: read the in-memory capture
    // progress separately so a 3 GB video extraction visibly advances.
    if (!this.progressTimer) {
      void this.loadProgress();
      this.progressTimer = setInterval(() => void this.loadProgress(), 5_000);
    }
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  /** One read of the captures in flight (in-memory in the shell). */
  async loadProgress(): Promise<void> {
    if (!this.available) {
      this.progress.set({});
      return;
    }
    const rows = await this.native.podcastAiProgress();
    if (!rows) {
      return;
    }
    const map: Record<string, PodcastCaptureProgress> = {};
    for (const row of rows) {
      map[`${row.feedUrl}|${row.episodeId}`] = row;
    }
    this.progress.set(map);
  }

  async load(): Promise<void> {
    if (!this.available) {
      this.episodes.set([]);
      this.byKey.set(new Map());
      return;
    }
    const seq = ++this.loadSeq;
    this.loading.set(true);
    try {
      const rows = await this.native.podcastAiEpisodes(this.profiles.activeProfileId());
      if (rows && seq === this.loadSeq) {
        this.apply(rows);
      }
    } finally {
      this.loading.set(false);
    }
  }

  /** Re-read every subscribed feed and start processing (manual refresh). */
  async refresh(): Promise<void> {
    if (!this.available || this.refreshing()) {
      return;
    }
    this.refreshing.set(true);
    this.error.set(null);
    try {
      const rows = await this.native.podcastAiRefresh(this.profiles.activeProfileId());
      if (rows) {
        this.apply(rows);
      } else {
        this.error.set(this.native.lastInvokeError() ?? 'Could not refresh podcasts.');
      }
    } finally {
      this.refreshing.set(false);
    }
  }

  /**
   * Ask the shell to capture one episode now (download + transcript +
   * summary). `audioUrl` must be the episode's enclosure URL — the shell
   * re-reads the feed and rejects URLs that are not in it.
   */
  async request(resourceKey: string, feedUrl: string, audioUrl: string): Promise<void> {
    if (!this.available || !audioUrl) {
      return;
    }
    this.requesting.update((current) => ({ ...current, [resourceKey]: true }));
    try {
      const rows = await this.native.podcastAiRequest(
        feedUrl,
        audioUrl,
        this.profiles.activeProfileId(),
      );
      if (rows) {
        this.apply(rows);
      } else {
        this.error.set(this.native.lastInvokeError() ?? 'Could not summarize that episode.');
      }
    } finally {
      this.requesting.update((current) => {
        const next = { ...current };
        delete next[resourceKey];
        return next;
      });
    }
  }

  /**
   * The stored row for an episode (matched by enclosure URL, then link, then
   * title — the same identities the feed parser and the shell agree on).
   */
  forEpisode(
    feedUrl: string,
    candidate: { audioUrl?: string; videoUrl?: string; link?: string; title?: string },
  ): PodcastAiEpisode | null {
    const map = this.byKey();
    const feed = (feedUrl ?? '').trim();
    const keys = [
      candidate.videoUrl,
      candidate.audioUrl,
      candidate.link,
      candidate.title,
    ]
      .map((value) => (value ?? '').trim())
      .filter((value) => value.length > 0);
    for (const key of keys) {
      const hit = map.get(`${feed}|${key}`);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  /**
   * Timeline topics for an episode, ordered by time ([] when the shell has not
   * generated them yet).
   */
  chaptersFor(
    feedUrl: string,
    candidate: { audioUrl?: string; videoUrl?: string; link?: string; title?: string },
  ): PodcastAiChapter[] {
    return this.cleanChapters(this.forEpisode(feedUrl, candidate)?.chapters);
  }

  /**
   * Chapters for the player bar, which knows the media URL and title but not
   * the feed it came from. Matches the stored enclosure URL first, then the
   * episode title (the same text both sides parsed from the feed).
   */
  chaptersForMedia(networkUrl?: string | null, title?: string | null): PodcastAiChapter[] {
    const url = (networkUrl ?? '').trim();
    const name = (title ?? '').trim();
    if (!url && !name) {
      return [];
    }
    const rows = this.episodes();
    const row =
      (url &&
        (rows.find((r) => (r.audioUrl ?? '').trim() === url) ||
          rows.find((r) => (r.link ?? '').trim() === url))) ||
      (name && rows.find((r) => (r.title ?? '').trim() === name)) ||
      null;
    return this.cleanChapters(row?.chapters);
  }

  /** Sorted, de-duplicated markers; anything malformed is ignored. */
  private cleanChapters(chapters: PodcastAiChapter[] | null | undefined): PodcastAiChapter[] {
    if (!chapters?.length) {
      return [];
    }
    return chapters
      .filter((c) => Number.isFinite(c?.startSeconds) && !!c?.title?.trim())
      .map((c) => ({ startSeconds: Math.max(0, Math.floor(c.startSeconds)), title: c.title.trim() }))
      .sort((a, b) => a.startSeconds - b.startSeconds);
  }

  /** The on-disk asset URL for an episode's audio, when it has been kept. */
  localAudioFor(url: string | null | undefined): string | null {
    const key = (url ?? '').trim();
    return key ? (this.localAudio()[key] ?? null) : null;
  }

  /**
   * Ask the shell which of these episode URLs are already on disk. One batched
   * read, index-only in the shell.
   */
  async hydrateAudio(urls: string[]): Promise<void> {
    if (!this.available) {
      return;
    }
    const wanted = urls.map((u) => (u ?? '').trim()).filter((u) => u && !this.audioCachedUrls.has(u));
    const unique = [...new Set(wanted)].slice(0, 400);
    if (!unique.length) {
      return;
    }
    const paths = await this.native.podcastAudioCached(unique);
    if (!paths) {
      return;
    }
    const found: Record<string, string> = {};
    for (const [i, url] of unique.entries()) {
      // Remember the miss too: a second page load should not re-ask forever,
      // and a successful cache adds the entry directly. Media URL, not
      // asset://: WebKitGTK refuses custom-scheme media (see mediaFileUrl).
      this.audioCachedUrls.add(url);
      const path = paths[i];
      if (!path) continue;
      const local = await this.bridge.mediaFileUrl(path);
      if (local) found[url] = local;
    }
    if (Object.keys(found).length) {
      this.localAudio.update((current) => ({ ...current, ...found }));
    }
  }

  /**
   * Keep an episode's audio for offline re-listening. Fire-and-forget: the
   * current play streams from the feed, and the NEXT play is local. A failure
   * (dead feed, oversized file) simply leaves playback remote.
   */
  async cacheAudio(url: string | null | undefined): Promise<void> {
    const key = (url ?? '').trim();
    if (!this.available || !key || this.localAudio()[key]) {
      return;
    }
    const path = await this.native.podcastAudioCache(key).catch(() => null);
    if (path) {
      const local = await this.bridge.mediaFileUrl(path);
      if (local) {
        this.localAudio.update((current) => ({ ...current, [key]: local }));
      }
    }
  }

  /** Live capture progress for one row (null when it is not being worked on). */
  progressFor(row: PodcastAiEpisode): PodcastCaptureProgress | null {
    return this.progress()[`${row.feedUrl}|${row.episodeId}`] ?? null;
  }

  /**
   * The row's status line, with live numbers while the shell is capturing:
   * "Extracting audio… 42% · 3:10 of 1:14:20", or "Downloading… 25% · 12 MB".
   * Falls back to the plain stage words when nothing is in flight.
   */
  progressLabel(row: PodcastAiEpisode): string {
    const live = this.progressFor(row);
    if (!live) {
      return this.stageLabel(row);
    }
    const parts = [live.stage === 'extracting' ? 'Extracting audio…' : 'Downloading…'];
    if (live.percent !== null) {
      parts.push(`${Math.round(live.percent)}%`);
    }
    if (live.seconds !== null) {
      parts.push(
        row.durationSeconds
          ? `${this.clock(live.seconds)} of ${this.clock(row.durationSeconds)}`
          : this.clock(live.seconds),
      );
    } else if (live.bytes) {
      parts.push(`${(live.bytes / 1_000_000).toFixed(1)} MB`);
    }
    return parts.join(' · ');
  }

  /** `12:34` / `1:02:03` for progress and durations. */
  private clock(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  /** "Downloading…" / "Transcribing…" / "Summarizing…" for a pending row. */
  stageLabel(row: PodcastAiEpisode): string {
    if (row.summary) {
      return 'Summarized';
    }
    switch (row.downloadState) {
      case 'failed':
        return 'Download failed';
      case 'pending':
      case 'downloading':
        return 'Downloading…';
      default:
        break;
    }
    switch (row.transcriptState) {
      case 'failed':
        return 'Transcription failed';
      case 'pending':
      case 'running':
        // A pending row that already carries a reason is blocked, not busy —
        // "Transcribing…" would sit there forever without whisper installed.
        return row.transcriptError ? 'Waiting for speech-to-text' : 'Transcribing…';
      default:
        break;
    }
    return 'Summarizing…';
  }

  /** The user-facing reason a row is stuck (null when it is progressing). */
  failureFor(row: PodcastAiEpisode): string | null {
    if (row.summary) {
      return null;
    }
    if (row.downloadState === 'failed') {
      return row.downloadError;
    }
    // Covers both the failed state and the "blocked while pending" note the
    // shell writes when faster-whisper is missing.
    return row.transcriptError;
  }

  /** "3h ago" for a summary timestamp. */
  relativeTime(ms: number | null): string {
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

  private apply(rows: PodcastAiEpisode[]): void {
    this.episodes.set(rows);
    const map = new Map<string, PodcastAiEpisode>();
    for (const row of rows) {
      const feed = (row.feedUrl ?? '').trim();
      for (const key of [row.audioUrl, row.link, row.title]) {
        const value = (key ?? '').trim();
        if (value) {
          map.set(`${feed}|${value}`, row);
        }
      }
    }
    this.byKey.set(map);
  }
}
