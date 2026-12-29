import { noteListen } from './recent-listens.util';
import { Injectable, signal, computed, inject } from '@angular/core';

import { PodcastCacheService } from './podcast-cache.service';
import { BrowserCapabilitiesService } from './browser-capabilities.service';

/**
 * Phase 2 companion to PodcastCacheService: an in-app episode player.
 *
 * - One persistent HTMLVideoElement owned by the service (survives route
 *   changes inside the SPA, unlike a per-component element). It plays audio
 *   episodes too — the element is only attached to the visible host for
 *   video episodes.
 * - Plays cached episodes straight from OPFS blob URLs, network streams
 *   through the podcast proxy otherwise.
 * - Restores and persists playback positions (resume-where-you-left-off).
 */

export interface NowPlayingEpisode {
  /** Stable cache id (podcast id + episode title hash fed by caller). */
  id: string;
  title: string;
  podcastTitle: string;
  /** Raw network media URL (used for cache lookups / fallback). */
  networkUrl: string;
  /** 'video' shows the picture; missing/audio is audio-only. */
  mediaType?: 'audio' | 'video';
  /** Podcast artwork, shown while the video buffers. */
  posterUrl?: string;
}

@Injectable({ providedIn: 'root' })
export class PodcastPlayerService {
  private cache = inject(PodcastCacheService);
  private capabilities = inject(BrowserCapabilitiesService);

  readonly nowPlaying = signal<NowPlayingEpisode | null>(null);
  readonly playing = signal(false);
  readonly currentTime = signal(0);
  readonly duration = signal(0);
  readonly loading = signal(false);
  readonly resumedFrom = signal<number | null>(null);
  /** True while the current episode should render its video picture. */
  readonly isVideo = computed(() => this.nowPlaying()?.mediaType === 'video');

  private media: HTMLVideoElement | null = null;
  private currentId: string | null = null;
  private objectUrl: string | null = null;
  private videoHost: HTMLElement | null = null;

  get element(): HTMLVideoElement | null { return this.media; }

  private get player(): HTMLVideoElement {
    if (!this.media) {
      const el = document.createElement('video');
      el.preload = 'metadata';
      el.playsInline = true;
      el.setAttribute('playsinline', '');
      el.controls = false;
      el.addEventListener('timeupdate', () => {
        this.currentTime.set(el.currentTime ?? 0);
      });
      el.addEventListener('durationchange', () => {
        this.duration.set(el.duration || 0);
      });
      el.addEventListener('play', () => this.playing.set(true));
      el.addEventListener('playing', () => {
        this.loading.set(false);
        this.playing.set(true);
      });
      el.addEventListener('loadeddata', () => this.loading.set(false));
      el.addEventListener('pause', () => {
        this.playing.set(false);
        this.persistPosition();
      });
      el.addEventListener('ended', () => {
        this.playing.set(false);
        this.persistPosition(true);
      });
      el.addEventListener('error', () => {
        this.loading.set(false);
        this.playing.set(false);
      });
      this.media = el;
    }
    return this.media;
  }

  /**
   * Mount the shared media element into the component's visible video panel.
   * Called by the player bar when a video episode starts (and again after the
   * panel is created on first render).
   */
  attachVideoHost(host: HTMLElement | null): void {
    this.videoHost = host;
    this.syncVideoHost();
  }

  /** Detach the picture (audio episodes) without interrupting playback. */
  detachVideoHost(): void {
    this.videoHost = null;
    const el = this.media;
    if (el?.parentElement) {
      el.parentElement.removeChild(el);
    }
  }

  private syncVideoHost(): void {
    const el = this.player;
    if (this.isVideo() && this.videoHost) {
      if (el.parentElement !== this.videoHost) {
        this.videoHost.replaceChildren(el);
      }
    } else if (el.parentElement) {
      el.parentElement.removeChild(el);
    }
  }

  /**
   * Play an episode. Prefers the on-device cache; restores the last
   * playback position either way. Calling again for the same id toggles
   * play/pause instead of restarting.
   */
  async play(episode: NowPlayingEpisode): Promise<void> {
    if (this.currentId === episode.id && this.nowPlaying()) {
      this.toggle();
      return;
    }

    this.stopInternal();
    this.loading.set(true);
    this.resumedFrom.set(null);
    this.nowPlaying.set(episode);
    this.currentId = episode.id;
    // Attach before the source is set so the first frame renders in the
    // player bar rather than off-DOM.
    this.syncVideoHost();

    try {
      // Phase 0 probe: cached episodes resolve to OPFS blob URLs when the
      // platform supports OPFS+IndexedDB; otherwise the proxy URL is used.
      const url = await this.cache.resolvePlaybackUrl(episode.id, episode.networkUrl);
      if (this.currentId !== episode.id) { return; } // user moved on mid-resolve
      this.objectUrl = this.cache.isLocalBlobUrl(url) ? url : null;

      this.player.poster = this.isVideo() ? (episode.posterUrl ?? '') : '';
      this.player.src = url;
      const saved = await this.cache.getPosition(episode.id);
      if (this.currentId !== episode.id) { return; }
      if (saved && saved.positionSeconds > 5) {
        this.resumedFrom.set(Math.floor(saved.positionSeconds));
        this.player.currentTime = saved.positionSeconds;
      }
      await this.player.play();
      noteListen('podcast', episode.id, episode.title, episode.podcastTitle);
    } catch (err) {
      console.error('podcast playback failed', err);
      this.loading.set(false);
      this.playing.set(false);
    }
  }

  toggle(): void {
    if (!this.media || !this.nowPlaying()) { return; }
    if (this.media.paused) {
      void this.media.play();
    } else {
      this.media.pause(); // position persisted on pause event
    }
  }

  seek(seconds: number): void {
    if (!this.media) { return; }
    this.media.currentTime = seconds;
    this.currentTime.set(seconds);
    this.persistPosition();
  }

  seekBy(deltaSeconds: number): void {
    if (!this.media) { return; }
    this.seek(Math.max(0, Math.min(this.duration() || Infinity, this.media.currentTime + deltaSeconds)));
  }

  /** Fullscreen the video picture (no-op for audio episodes). */
  toggleFullscreen(): void {
    if (!this.isVideo()) { return; }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    void this.player.requestFullscreen?.().catch(() => undefined);
  }

  /** Stop playback and clear the now-playing bar (does not clear position). */
  stop(): void {
    this.persistPosition();
    this.stopInternal();
    this.nowPlaying.set(null);
    this.currentId = null;
  }

  private stopInternal(): void {
    if (this.media) {
      this.media.pause();
      this.media.removeAttribute('src');
      this.media.load();
      this.media.poster = '';
      if (this.media.parentElement) {
        this.media.parentElement.removeChild(this.media);
      }
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.playing.set(false);
    this.loading.set(false);
    this.currentTime.set(0);
    this.duration.set(0);
  }

  private persistPosition(ended = false): void {
    const id = this.currentId;
    if (!id || !this.media) { return; }
    const pos = ended ? 0 : this.media.currentTime;
    this.cache.savePosition(id, pos, Number.isFinite(this.media.duration) ? this.media.duration : undefined)
      .catch(() => undefined);
  }
}
