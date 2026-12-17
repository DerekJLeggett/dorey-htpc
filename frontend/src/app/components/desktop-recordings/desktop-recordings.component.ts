import { Component, ChangeDetectionStrategy, ElementRef, computed, inject, signal, viewChild } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { VideoControlsComponent } from '../video-controls/video-controls.component';

import { RecordingIndexService, RecordingIndexEntry } from '../../services/recording-index.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';

/**
 * Desktop-only library of native recordings, backed by the local SQLite
 * index (tauri-plugin-sql). Files live in the recordings directory
 * (~/Music/thedorey-recordings by default) and stream through Tauri's asset
 * protocol (`bridge.recordingFileUrl` — the fs scope cannot reach these
 * files from a media element).
 *
 * Rendered in the desktop shell AND on LAN clients (the gateway shim
 * bridges plugin-sql + the asset protocol, so a LAN browser lists and
 * plays the HOST's recordings). Hidden in plain browsers: no native
 * fs/sql there (the OPFS list renders instead, see
 * local-iptv-recordings.component.ts).
 */
@Component({
  selector: 'app-desktop-recordings',
  standalone: true,
  imports: [DatePipe, DecimalPipe, VideoControlsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
  @if (bridge.isNative) {
  <section class="drec-section" aria-label="Desktop recordings">
    <div class="drec-head">
      <h2>🖥️ Desktop recordings</h2>
      <span class="drec-usage">{{ usageText() }}</span>
      <button class="drec-refresh" type="button" (click)="refresh()" [disabled]="loading()">
        {{ loading() ? '…' : '⟳ Refresh' }}
      </button>
    </div>

    @if (error(); as err) {
    <p class="drec-empty" style="color:#e57373;">{{ err }}</p>
    } @else if (loading()) {
    <p class="drec-empty">Loading…</p>
    } @else if (entries().length === 0) {
    <p class="drec-empty">
      No desktop recordings yet. Use the ⏺ button in the IPTV player — on the
      desktop app finished recordings are saved to the recordings folder and
      indexed here.
    </p>
    } @else {
    <ul class="drec-list">
      @for (rec of entries(); track rec.filePath) {
      <li class="drec-item">
        <button class="drec-play" (click)="play(rec)" [attr.aria-label]="'Play ' + displayTitle(rec)">
          {{ playingPath() === rec.filePath ? '⏹' : '▶' }}
        </button>
        <div class="drec-text">
          <span class="drec-title">{{ displayTitle(rec) }}</span>
          <span class="drec-meta">
            {{ rec.startedAt | date: 'medium' }}
            @if (rec.durationSeconds) { · {{ rec.durationSeconds | number }}s } @if (rec.sizeBytes) { · {{ fmtSize(rec.sizeBytes) }} }
            @if (rec.channel) { · {{ rec.channel }} }
          </span>
        </div>
        <button class="drec-del" (click)="remove(rec)" aria-label="Delete recording">🗑</button>
      </li>
      }
    </ul>
    }
  </section>
  }

  @if (playingUrl()) {
  <div class="drec-overlay" (click)="stop()">
    <div class="drec-stage" style="position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;">
      <video #player class="drec-video" [src]="playingUrl()" autoplay
        (ended)="stop()" (click)="$event.stopPropagation()" aria-label="Desktop recording playback"></video>
      <!-- Same transport as every other video: click = pause/play, tap
           Left/Right = 30 s, hold = scan, ← Back leaves the player. -->
      <app-video-controls [video]="videoEl()" label="Recording playback controls"
        (close)="stop()"></app-video-controls>
    </div>
    <button class="drec-close" (click)="stop()" aria-label="Close playback">✕</button>
  </div>
  }
  `,
  styles: [`
    .drec-section { margin: 0 0 1.5rem; padding: 1rem 1.25rem; border: 1px solid rgba(128,128,128,0.3);
      border-radius: 12px; background: rgba(15,17,23,0.5); color: inherit; }
    .drec-head { display: flex; align-items: baseline; gap: 1rem; margin-bottom: .6rem; flex-wrap: wrap; }
    .drec-head h2 { font-size: 1.05rem; margin: 0; }
    .drec-usage { font-size: .78rem; opacity: .65; font-variant-numeric: tabular-nums; }
    .drec-refresh { font-size: .75rem; padding: .15rem .6rem; border-radius: 8px; cursor: pointer; }
    .drec-empty { font-size: .85rem; opacity: .7; margin: .4rem 0; }
    .drec-list { list-style: none; margin: 0; padding: 0; }
    .drec-item { display: flex; align-items: center; gap: .75rem; padding: .5rem 0;
      border-bottom: 1px solid rgba(128,128,128,0.18); }
    .drec-item:last-child { border-bottom: none; }
    .drec-play, .drec-del { flex: 0 0 auto; width: 2.1rem; height: 2.1rem; border-radius: 50%;
      border: none; cursor: pointer; font-size: .85rem; }
    .drec-play { background: #4f46e5; color: #fff; }
    .drec-del { background: rgba(128,128,128,0.2); }
    .drec-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .drec-title { font-size: .88rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .drec-meta { font-size: .75rem; opacity: .65; font-variant-numeric: tabular-nums; }
    .drec-overlay { position: fixed; inset: 0; z-index: 10000; background: rgba(0,0,0,0.85);
      display: flex; align-items: center; justify-content: center; }
    .drec-video { width: 100vw; height: 100vh; object-fit: contain; background: #000; }
    .drec-close { position: absolute; top: 1rem; right: 1rem; font-size: 1.6rem; background: none;
      border: none; color: #fff; cursor: pointer; }
  `],
})
export class DesktopRecordingsComponent {
  readonly bridge = inject(NativeBridgeService);
  private index = inject(RecordingIndexService);
  private nativeMedia = inject(NativeMediaService);

  readonly entries = signal<RecordingIndexEntry[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly playingPath = signal<string | null>(null);
  readonly playingUrl = signal<string | null>(null);
  /** The playing element, for the shared transport overlay. */
  readonly videoElQuery = viewChild<ElementRef<HTMLVideoElement>>('player');
  readonly videoEl = computed(() => this.videoElQuery()?.nativeElement ?? null);

  /** Computed so the header count stays live after refresh/delete. */
  readonly usageText = computed(() => {
    const n = this.entries().length;
    const total = this.entries().reduce((s, r) => s + (r.sizeBytes ?? 0), 0);
    return `${n} recording${n === 1 ? '' : 's'} · ${this.fmtSize(total)} on this computer`;
  });

  constructor() {
    if (this.bridge.isNative) {
      void this.refresh();
    }
  }

  async refresh(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      // Heal the index first: files whose capture session ended ungracefully
      // (process killed, crash) exist on disk but were never indexed. The
      // startup reconcile covers the common case; this covers a refresh
      // while the app is running (e.g. after cleaning up crashed sessions).
      const added = await this.nativeMedia.recordingsReconcile();
      if (added && added > 0) {
        console.info(`[desktop-recordings] reconciled ${added} unindexed recording(s) from disk`);
      }
      this.entries.set(await this.index.listRecent(200));
    } finally {
      this.loading.set(false);
    }
  }

  /** `Title — Channel` from the indexed metadata; falls back to file name. */
  displayTitle(rec: RecordingIndexEntry): string {
    const label = [rec.title?.replace(/_/g, ' '), rec.channel?.replace(/_/g, ' ')]
      .filter(Boolean).join(' — ');
    return label || rec.filePath.split(/[\\/]/).pop() || 'Recording';
  }

  async play(rec: RecordingIndexEntry): Promise<void> {
    if (this.playingPath() === rec.filePath) {
      this.stop();
      return;
    }
    this.stop();
    // The row's absolute path, not its basename: an organized capture lives in
    // `<recordings>/<Show>/` (see `recordingRowUrl`).
    const url = await this.bridge.recordingRowUrl({ filePath: rec.filePath });
    if (!url) {
      this.error.set('Could not resolve a playback URL for this recording.');
      return;
    }
    this.playingUrl.set(url);
    this.playingPath.set(rec.filePath);
  }

  /** Delete the file (native fs) and forget the index row. */
  async remove(rec: RecordingIndexEntry): Promise<void> {
    if (this.playingPath() === rec.filePath) {
      this.stop();
    }
    if (!confirm(`Delete "${this.displayTitle(rec)}" from this computer?`)) {
      return;
    }
    const fsMod = await import('@tauri-apps/plugin-fs');
    await fsMod.remove(rec.filePath).catch(() => undefined);
    await this.index.forget(rec.filePath);
    await this.refresh();
  }

  stop(): void {
    this.playingUrl.set(null);
    this.playingPath.set(null);
  }

  fmtSize(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) { return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'; }
    if (bytes >= 1024 * 1024) { return (bytes / 1024 / 1024).toFixed(1) + ' MB'; }
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }
}
