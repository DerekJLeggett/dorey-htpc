import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';

import { PodcastPlayerService } from '../services/podcast-player.service';
import { PodcastCacheService } from '../services/podcast-cache.service';
import { PodcastAiService } from '../services/podcast-ai.service';
import { PodcastChapterRailComponent } from '../components/podcast-chapter-rail/podcast-chapter-rail.component';

/**
 * Phase 2: persistent in-app podcast player bar.
 * Rendered by the podcast browser when an episode is loaded; shows
 * play/pause, scrub, resume point, and cache controls. Video episodes get a
 * visible picture panel above the bar (the shared media element is mounted
 * there by PodcastPlayerService).
 *
 * When the shell has captured the episode, its AI topic markers render as a
 * chapter rail above the bar: the timeline shows WHERE each subject is
 * discussed and a click jumps there.
 */
@Component({
  selector: 'app-podcast-now-playing',
  standalone: true,
  imports: [CommonModule, PodcastChapterRailComponent],
  template: `
  @if (player.nowPlaying(); as np) {
  <div class="pnp-shell" [class.pnp-shell--video]="player.isVideo()">
    <div #videoHost class="pnp-video" [class.pnp-video--active]="player.isVideo()"
      (click)="player.toggle()" [attr.aria-label]="'Video: ' + np.title"></div>
    @if (chapters().length) {
    <div class="pnp-topics">
      <app-podcast-chapter-rail
        [chapters]="chapters()"
        [duration]="player.duration()"
        [currentTime]="player.currentTime()"
        ariaLabel="Topics in this episode"
        (seek)="player.seek($event)" />
    </div>
    }
    <div class="pnp-bar" role="region" aria-label="Podcast player">
      <div class="pnp-info">
        <span class="pnp-icon">{{ player.isVideo() ? '📹' : '🎙️' }}</span>
        <div class="pnp-text">
          <span class="pnp-title">{{ np.title }}</span>
          <span class="pnp-sub">{{ np.podcastTitle }}@if (player.resumedFrom(); as r) {<span class="pnp-resume"> · resumed {{ r | number:'1.0-0' }}s</span>}</span>
        </div>
      </div>

      <div class="pnp-controls">
        <button class="pnp-btn" (click)="player.seekBy(-15)" aria-label="Back 15 seconds" title="Back 15s">↺15</button>
        <button class="pnp-btn pnp-btn--main" (click)="player.toggle()"
          [attr.aria-label]="player.playing() ? 'Pause' : 'Play'">
          {{ player.playing() ? '⏸' : '▶' }}
        </button>
        <button class="pnp-btn" (click)="player.seekBy(30)" aria-label="Forward 30 seconds" title="Forward 30s">30↻</button>
        @if (player.isVideo()) {
        <button class="pnp-btn" (click)="player.toggleFullscreen()" aria-label="Toggle fullscreen" title="Fullscreen">⛶</button>
        }
      </div>

      <div class="pnp-scrub">
        <span class="pnp-time">{{ fmt(player.currentTime()) }}</span>
        <input class="pnp-range" type="range" min="0" [max]="player.duration() || 0" step="1"
          [value]="player.currentTime()" (input)="onSeek($event)"
          [disabled]="!player.duration()" aria-label="Seek" />
        <span class="pnp-time">{{ fmt(player.duration()) }}</span>
      </div>

      @if (cache.enabled() && !player.isVideo()) {
      <div class="pnp-cache">
        @if (cacheProgressPercent(); as pct) {
        <span class="pnp-cache-pct">↓ {{ pct }}%</span>
        } @else {
        <button class="pnp-btn pnp-btn--small" (click)="downloadOffline()"
          [disabled]="caching() || cached()">
          {{ cached() ? '✓ Offline' : caching() ? 'Caching…' : '⤓ Offline' }}
        </button>
        }
      </div>
      }

      <button class="pnp-close" (click)="player.stop()" aria-label="Close player">✕</button>
    </div>
  </div>
  }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    .pnp-shell { position: sticky; bottom: 0; z-index: 50; }
    .pnp-video { display: none; background: #000; }
    .pnp-shell--video .pnp-video {
      display: flex; align-items: center; justify-content: center;
      height: min(42vh, 420px);
    }
    .pnp-video video {
      width: 100%; height: 100%; object-fit: contain; background: #000; cursor: pointer;
    }
    .pnp-topics {
      padding: 8px 16px 6px;
      background: rgba(15, 17, 23, 0.97);
      border-top: 1px solid rgba(255,255,255,0.08);
      color: #fff;
    }
    .pnp-bar { display: flex; align-items: center;
      gap: 14px; padding: 10px 16px; background: rgba(15, 17, 23, 0.97);
      border-top: 1px solid rgba(255,255,255,0.08); color: #fff; }
    .pnp-info { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 220px; }
    .pnp-icon { font-size: 1.4rem; }
    .pnp-text { display: flex; flex-direction: column; min-width: 0; }
    .pnp-title { font-weight: 600; font-size: 0.9rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pnp-sub { font-size: 0.75rem; color: rgba(255,255,255,0.55); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pnp-resume { color: #6ee7b7; }
    .pnp-controls { display: flex; align-items: center; gap: 8px; }
    .pnp-btn { background: rgba(255,255,255,0.08); color: #fff; border: 1px solid rgba(255,255,255,0.12);
      border-radius: 8px; padding: 6px 10px; cursor: pointer; font-size: 0.85rem; }
    .pnp-btn:hover { background: rgba(255,255,255,0.16); }
    .pnp-btn--main { font-size: 1.05rem; padding: 6px 14px; }
    .pnp-btn--small { font-size: 0.75rem; white-space: nowrap; }
    .pnp-btn:disabled { opacity: 0.5; cursor: default; }
    .pnp-scrub { display: flex; align-items: center; gap: 8px; flex: 2 1 320px; }
    .pnp-time { font-size: 0.75rem; color: rgba(255,255,255,0.7); font-variant-numeric: tabular-nums; min-width: 44px; text-align: center; }
    .pnp-range { flex: 1; accent-color: #6366f1; }
    .pnp-cache { display: flex; align-items: center; }
    .pnp-cache-pct { font-size: 0.8rem; color: #6ee7b7; font-variant-numeric: tabular-nums; }
    .pnp-close { background: transparent; border: none; color: rgba(255,255,255,0.5); font-size: 1rem; cursor: pointer; }
    .pnp-close:hover { color: #fff; }
    @media (max-width: 720px) {
      .pnp-bar { flex-wrap: wrap; }
      .pnp-scrub { flex-basis: 100%; order: 5; }
      .pnp-shell--video .pnp-video { height: min(38vh, 300px); }
    }
  `],
})
export class PodcastNowPlayingComponent implements AfterViewInit {
  readonly player = inject(PodcastPlayerService);
  readonly cache = inject(PodcastCacheService);
  private readonly podcastAi = inject(PodcastAiService);

  /** Timeline topics for the episode in the bar ([] until the shell has them). */
  readonly chapters = computed(() => {
    const np = this.player.nowPlaying();
    return np ? this.podcastAi.chaptersForMedia(np.networkUrl, np.title) : [];
  });

  @ViewChild('videoHost') videoHost?: ElementRef<HTMLDivElement>;

  caching = signal(false);
  cached = signal(false);

  constructor() {
    // Chapters are captured minutes after an episode is published; poll while
    // the bar is alive so a long episode gains its rail without a reload.
    this.podcastAi.startPolling(60_000);
    // Mount/unmount the shared media element as episodes switch between
    // audio and video. queueMicrotask waits for the host to be rendered.
    effect(() => {
      const isVideo = this.player.isVideo();
      queueMicrotask(() => {
        if (isVideo) {
          this.player.attachVideoHost(this.videoHost?.nativeElement ?? null);
        } else {
          this.player.detachVideoHost();
        }
      });
    });

    // Re-check on-device state whenever the played episode changes.
    effect(() => {
      const id = this.player.nowPlaying()?.id;
      if (!id) { this.cached.set(false); return; }
      this.cache.isCached(id).then((isCached) => {
        if (this.player.nowPlaying()?.id === id) { this.cached.set(isCached); }
      }).catch(() => this.cached.set(false));
    });
  }

  ngAfterViewInit(): void {
    if (this.player.isVideo()) {
      this.player.attachVideoHost(this.videoHost?.nativeElement ?? null);
    }
  }

  onSeek(event: Event): void {
    const target = event.target as HTMLInputElement;
    this.player.seek(Number(target.value));
  }

  cacheProgressPercent(): number | null {
    const prog = this.cache.cacheProgress();
    if (!prog) { return null; }
    return prog.id === this.player.nowPlaying()?.id ? prog.percent : null;
  }

  async downloadOffline(): Promise<void> {
    const np = this.player.nowPlaying();
    if (!np || this.caching()) { return; }
    this.caching.set(true);
    try {
      await this.cache.cacheEpisode({
        id: np.id,
        podcastTitle: np.podcastTitle,
        episodeTitle: np.title,
        enclosureUrl: np.networkUrl,
        durationSeconds: this.player.duration() || null,
      });
      this.cached.set(true);
    } catch (err) {
      console.error('offline caching failed', err);
    } finally {
      this.caching.set(false);
    }
  }

  fmt(seconds: number | null | undefined): string {
    const s = Math.max(0, Math.floor(seconds ?? 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
    return h > 0
      ? `${h}:${mm}:${String(sec).padStart(2, '0')}`
      : `${mm}:${String(sec).padStart(2, '0')}`;
  }
}
