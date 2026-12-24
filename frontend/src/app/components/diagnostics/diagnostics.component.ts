import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AppUpdateService } from '../../services/app-update.service';
import {
  diagnosticsReport,
  diagnosticsRows,
  type DiagRow,
} from '../../services/diagnostics.util';
import { downloadText, fileNameStamp } from '../../services/file-download.util';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { isLanClient } from '../../services/platform-info';

/** How often the page checks again while auto-refresh is on. */
export const AUTO_REFRESH_MS = 30_000;

/**
 * One place to answer "is the box healthy?" without a shell on it.
 *
 * The header chip already draws clock, load and free space; the About page
 * explains them beside the settings. This page is the short list a support call
 * needs: which screen this is, host load and disk, the tuners, the media store,
 * Ollama reachability and the update state. Every answer is read once on open
 * and on Refresh; a missing answer is shown as unavailable, never as a zero.
 *
 * Copy report puts the same rows on the clipboard. When a plain-HTTP gateway
 * refuses the async clipboard, the report falls back to a selectable box so a
 * person can still copy it. Save report to file downloads the same text as a
 * .txt file. Auto-refresh repeats the checks every 30 seconds while it is on.
 */
@Component({
  selector: 'app-diagnostics',
  imports: [RouterLink],
  templateUrl: './diagnostics.component.html',
  styleUrl: './diagnostics.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiagnosticsComponent implements OnInit, OnDestroy {
  private readonly bridge = inject(NativeBridgeService);
  private readonly nativeMedia = inject(NativeMediaService);
  private readonly appUpdates = inject(AppUpdateService);

  readonly loading = signal(false);
  readonly rows = signal<DiagRow[]>([]);
  readonly errors = signal<string[]>([]);
  readonly statusNote = signal('');
  readonly showReport = signal(false);
  readonly reportText = signal('');
  readonly autoRefresh = signal(false);

  private autoTimer: ReturnType<typeof setInterval> | null = null;

  ngOnInit(): void {
    void this.refresh();
  }

  ngOnDestroy(): void {
    this.stopAutoRefresh();
  }

  async refresh(): Promise<void> {
    this.loading.set(true);
    this.statusNote.set('');
    const errors: string[] = [];
    const guard = async <T>(label: string, work: () => Promise<T>): Promise<T | null> => {
      try {
        return await work();
      } catch (err) {
        errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    };

    const [version, system, health, ollama] = await Promise.all([
      guard('App version', () => this.bridge.appVersion()),
      guard('Host status', () => this.bridge.systemStatus()),
      guard('Media health', () => this.nativeMedia.mediaHealth()),
      guard('Local AI (Ollama)', () => this.bridge.ollamaStatus()),
    ]);

    const rows = diagnosticsRows({
      native: this.bridge.isNative,
      lanClient: isLanClient(),
      version,
      system,
      health,
      ollama,
      updatesSupported: this.appUpdates.state().phase !== 'unsupported',
      updateAutoCheck: this.appUpdates.autoCheck(),
      updatePhase: this.appUpdates.state().phase,
    });

    this.rows.set(rows);
    this.errors.set(errors);
    this.reportText.set(diagnosticsReport(rows, errors, Date.now()));
    this.showReport.set(false);
    this.loading.set(false);
  }

  async copyReport(): Promise<void> {
    const report = this.reportText();
    if (!report) {
      return;
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(report);
        this.statusNote.set('Report copied.');
        return;
      }
    } catch {
      // Plain HTTP does not expose the async clipboard; fall through to the fallback.
    }
    try {
      const area = document.createElement('textarea');
      area.value = report;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(area);
      if (copied) {
        this.statusNote.set('Report copied.');
        return;
      }
    } catch {
      // Fall through to showing the report for manual copy.
    }
    this.showReport.set(true);
    this.statusNote.set('Copy failed — the report is shown below; select and copy it.');
  }

  /** Save the copyable report as a plain-text file on this device. */
  saveReport(): void {
    const report = this.reportText();
    if (!report) {
      return;
    }
    const name = `thedorey-diagnostics-${fileNameStamp()}.txt`;
    try {
      if (!downloadText(report, name, 'text/plain')) {
        throw new Error('Downloads are not available in this browser.');
      }
      this.statusNote.set(`Report saved as ${name}.`);
    } catch (err) {
      this.statusNote.set(
        `Could not save the report: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Turn the 30-second repeat checks on or off. */
  setAutoRefresh(event: Event): void {
    const on = (event.target as HTMLInputElement).checked;
    this.autoRefresh.set(on);
    this.stopAutoRefresh();
    if (!on) {
      return;
    }
    this.autoTimer = setInterval(() => {
      if (!this.loading()) {
        void this.refresh();
      }
    }, AUTO_REFRESH_MS);
    void this.refresh();
  }

  private stopAutoRefresh(): void {
    if (this.autoTimer !== null) {
      clearInterval(this.autoTimer);
      this.autoTimer = null;
    }
  }

  stateLabel(state: DiagRow['state']): string {
    return state === 'ok' ? 'OK' : state === 'warn' ? 'Check' : 'Unknown';
  }
}
