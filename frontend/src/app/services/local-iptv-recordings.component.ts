import { Component, ChangeDetectionStrategy, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { VideoControlsComponent } from '../components/video-controls/video-controls.component';

import { LocalIptvRecordingsService, LocalIptvRecording } from './local-iptv-recordings.service';

/**
 * Compact list of in-browser IPTV recordings (OPFS) with play/stop/delete
 * and storage usage. Embedded at the top of the backend recordings page;
 * hidden entirely on unsupported browsers.
 */
@Component({
  selector: 'app-local-iptv-recordings',
  standalone: true,
  imports: [CommonModule, RouterLink, VideoControlsComponent],
  template: `
  @if (local.supported) {
  <section class="lir-section" aria-label="Local browser recordings">
    <div class="lir-head">
      <h2>📺 Local browser recordings</h2>
      <span class="lir-usage">{{ usageText() }}</span>
    </div>
    @if (storageText(); as st) {
    <div class="lir-storage" style="font-size:0.82em;color:#889;margin:-0.4em 0 0.6em;">
      Browser storage: {{ st.used }} used of {{ st.quota }} ({{ st.pct }}%)
    </div>
    }

    @if (local.loading()) {
    <p class="lir-empty">Loading…</p>
    } @else if (local.recordings().length === 0) {
    <p class="lir-empty">
      No local recordings yet. Use the ⏺ button in the IPTV player to record
      the channel you're watching (requires WebCodecs support in this browser).
    </p>
    } @else {
    <ul class="lir-list">
      @for (rec of local.recordings(); track rec.name) {
      <li class="lir-item">
        <button class="lir-play" (click)="play(rec)" aria-label="Play recording">
          {{ playingName() === rec.name ? '⏹' : '▶' }}
        </button>
        <div class="lir-text">
          <span class="lir-title">{{ displayTitle(rec) }} {{ rec.createdAt | date:'medium' }}</span>
          <span class="lir-meta">
            {{ rec.durationSeconds > 0 ? (rec.durationSeconds | number:'1.0-0') + 's · ' : '' }}{{ fmtSize(rec.sizeBytes) }}
          </span>
        </div>
        <button class="lir-del" (click)="remove(rec)" aria-label="Delete recording">🗑</button>
      </li>
      }
    </ul>
    }
  </section>
  }

  @if (playingUrl()) {
  <div class="lir-overlay" (click)="stop()">
    <div style="position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;">
      <video #player class="lir-video" [src]="playingUrl()" autoplay
        (ended)="stop()" (click)="$event.stopPropagation()" aria-label="Local recording playback"></video>
      <!-- Same transport as every other video in the app. -->
      <app-video-controls [video]="videoEl()" label="Recording playback controls"
        (close)="stop()"></app-video-controls>
    </div>
    <button class="lir-close" (click)="stop()" aria-label="Close playback">✕</button>
  </div>
  }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    /* Opaque panel + explicit colors — see local-feed-subscriptions-list:
       translucent bg plus inherited ink failed axe contrast on both the dark
       recordings page and light columns (gray composite). */
    .lir-section { margin: 0 0 1.5rem; padding: 1rem 1.25rem; border: 1px solid rgba(128,128,128,0.3);
      border-radius: 12px; background: #15171c; color: #e5e7eb; }
    .lir-head { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-bottom: .6rem; }
    .lir-head h2 { font-size: 1.05rem; margin: 0; }
    .lir-usage { font-size: .78rem; color: #b6bcc8; font-variant-numeric: tabular-nums; }
    .lir-empty { font-size: .85rem; color: #c3c9d4; margin: .4rem 0; }
    .lir-empty a { color: #6ee7b7; }
    .lir-list { list-style: none; margin: 0; padding: 0; }
    .lir-item { display: flex; align-items: center; gap: .75rem; padding: .5rem 0;
      border-bottom: 1px solid rgba(128,128,128,0.18); }
    .lir-item:last-child { border-bottom: none; }
    .lir-play, .lir-del { flex: 0 0 auto; width: 2.1rem; height: 2.1rem; border-radius: 50%;
      border: none; cursor: pointer; font-size: .85rem; }
    .lir-play { background: #4f46e5; color: #fff; }
    .lir-del { background: rgba(128,128,128,0.2); }
    .lir-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .lir-title { font-size: .88rem; }
    .lir-meta { font-size: .75rem; color: #b6bcc8; font-variant-numeric: tabular-nums; }
    .lir-overlay { position: fixed; inset: 0; z-index: 10000; background: rgba(0,0,0,0.85);
      display: flex; align-items: center; justify-content: center; }
    .lir-video { width: 100vw; height: 100vh; object-fit: contain; background: #000; }
    .lir-close { position: absolute; top: 1rem; right: 1rem; font-size: 1.6rem; background: none;
      border: none; color: #fff; cursor: pointer; }
  `],
})
export class LocalIptvRecordingsComponent {
  readonly local = inject(LocalIptvRecordingsService);

  playingName = signal<string | null>(null);
  playingUrl = signal<string | null>(null);
  /** The playing element, for the shared transport overlay. */
  readonly videoElQuery = viewChild<ElementRef<HTMLVideoElement>>('player');
  readonly videoEl = computed(() => this.videoElQuery()?.nativeElement ?? null);
  private currentUrl: string | null = null;

  /** Origin-wide storage estimate — recordings, caches, everything. */
  storageText = signal<{ used: string; quota: string; pct: string } | null>(null);

  /** `Show — Channel` (underscores → spaces) with the date as fallback. */
  displayTitle(rec: LocalIptvRecording): string {
    const show = rec.showTitle?.replace(/_/g, ' ') ?? '';
    const channel = rec.channelName?.replace(/_/g, ' ') ?? '';
    const label = [show, channel].filter(Boolean).join(' — ');
    return label || 'Recording';
  }

  constructor() {
    void this.local.refresh();
    // Play requests from the notification bell / OS notification clicks:
    // wait for the file list, then start playback of the requested file.
    effect(() => {
      const req = this.local.playRequest();
      if (!req) { return; }
      void (async () => {
        if (this.local.recordings().length === 0) { await this.local.refresh(); }
        const rec = this.local.recordings().find((r) => r.name === req.fileName);
        if (rec) { await this.play(rec); }
      })();
    });
    // Storage meter (best-effort; hidden when the API is unavailable).
    void navigator.storage?.estimate?.().then((est) => {
      const usage = est.usage ?? 0;
      const quota = est.quota ?? 0;
      if (quota <= 0) { return; }
      const pct = Math.min(100, Math.round((usage / quota) * 100));
      const fmt = (b: number) => b > 1 << 30 ? (b / (1 << 30)).toFixed(1) + ' GB' : (b / (1 << 20)).toFixed(0) + ' MB';
      this.storageText.set({ used: fmt(usage), quota: fmt(quota), pct: String(pct) });
    }).catch(() => undefined);
  }

  usageText(): string {
    const n = this.local.recordings().length;
    const total = this.local.recordings().reduce((s, r) => s + r.sizeBytes, 0);
    return `${n} recording${n === 1 ? '' : 's'} · ${this.fmtSize(total)} in this browser`;
  }

  async play(rec: LocalIptvRecording): Promise<void> {
    if (this.playingName() === rec.name) {
      this.stop();
      return;
    }
    this.stop();
    const url = await this.local.getPlaybackUrl(rec.name);
    if (url) {
      this.currentUrl = url;
      this.playingName.set(rec.name);
      this.playingUrl.set(url);
    }
  }

  stop(): void {
    if (this.currentUrl) {
      this.local.revokeUrl(this.currentUrl);
      this.currentUrl = null;
    }
    this.playingUrl.set(null);
    this.playingName.set(null);
  }

  async remove(rec: LocalIptvRecording): Promise<void> {
    if (this.playingName() === rec.name) { this.stop(); }
    await this.local.delete(rec.name);
  }

  fmtSize(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) { return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'; }
    if (bytes >= 1024 * 1024) { return (bytes / 1024 / 1024).toFixed(1) + ' MB'; }
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }
}
