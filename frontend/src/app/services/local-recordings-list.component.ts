import { ChangeDetectionStrategy, Component, OnInit, signal, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { LocalRadioRecordingService, RadioRecordingMeta } from '../services/local-radio-recording.service';

/**
 * Minimal list UI for locally-recorded radio segments (Phase 1 prototype).
 * Intended to be embedded in the radio recordings view behind the  * platform capability (MediaRecorder + OPFS); kept standalone so it can be dropped into
 * any route or bottom-sheet.
 */
@Component({
  selector: 'app-local-recordings-list',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="local-recordings">
      <div class="hdr">
        <strong>Local recordings</strong>
        <span class="muted" *ngIf="storageQuotaBytes() > 0">
          {{ formatBytes(storageUsageBytes()) }} of {{ formatBytes(storageQuotaBytes()) }} used
        </span>
      </div>

      <p class="muted" *ngIf="items().length === 0 && !loading()">
        No local recordings yet. Press the record button while a station is playing.
      </p>

      <ul>
        <li *ngFor="let item of items()">
          <div class="row">
            <div class="meta">
              <div class="name">{{ item.stationName }}</div>
              <div class="sub muted">
                {{ item.durationSeconds | date: 'HH:mm:ss' : 'UTC' }} · {{ formatBytes(item.sizeBytes) }} ·
                {{ item.createdAt | date: 'short' }}
              </div>
            </div>
            <div class="actions">
              <button type="button" (click)="play(item)" [disabled]="playingId() === item.id">▶ Play</button>
              <button type="button" (click)="stopPlayback()" [disabled]="playingId() !== item.id">■ Stop</button>
              <button type="button" class="danger" (click)="remove(item)">Delete</button>
            </div>
          </div>
          <audio *ngIf="playingId() === item.id" #player controls autoplay
                 (ended)="stopPlayback()"
                 [src]="playbackUrl()"></audio>
        </li>
      </ul>
    </div>
  `,
  styles: [`
    .local-recordings { padding: 0.5rem 0; }
    .hdr { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; }
    .muted { opacity: 0.65; font-size: 0.9em; }
    ul { list-style: none; padding: 0; margin: 0.5rem 0 0; }
    li { padding: 0.5rem 0; border-top: 1px solid rgba(128,128,128,0.25); }
    .row { display: flex; justify-content: space-between; gap: 0.75rem; align-items: center; }
    .name { font-weight: 600; }
    .actions { display: flex; gap: 0.4rem; }
    button.danger { color: #b00020; }
    audio { width: 100%; margin-top: 0.4rem; }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LocalRecordingsListComponent implements OnInit {
  private readonly svc = inject(LocalRadioRecordingService);

  readonly items = signal<RadioRecordingMeta[]>([]);
  readonly loading = signal(false);
  readonly playingId = signal<string | null>(null);
  readonly playbackUrl = signal<string | null>(null);
  readonly storageUsageBytes = signal(0);
  readonly storageQuotaBytes = signal(0);

  async ngOnInit(): Promise<void> {
    await this.refresh();
  }

  async refresh(): Promise<void> {
    this.loading.set(true);
    try {
      this.items.set(await this.svc.list());
      const est = await this.svc.storageEstimate();
      this.storageUsageBytes.set(est.usageBytes);
      this.storageQuotaBytes.set(est.quotaBytes);
    } finally {
      this.loading.set(false);
    }
  }

  async play(item: RadioRecordingMeta): Promise<void> {
    this.stopPlayback();
    const url = await this.svc.getPlaybackUrl(item.id);
    if (url) {
      this.playbackUrl.set(url);
      this.playingId.set(item.id);
    }
  }

  stopPlayback(): void {
    const url = this.playbackUrl();
    if (url) { URL.revokeObjectURL(url); }
    this.playbackUrl.set(null);
    this.playingId.set(null);
  }

  async remove(item: RadioRecordingMeta): Promise<void> {
    if (this.playingId() === item.id) { this.stopPlayback(); }
    await this.svc.delete(item.id);
    await this.refresh();
  }

  formatBytes(bytes: number): string {
    if (!bytes) { return '0 B'; }
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }
}
