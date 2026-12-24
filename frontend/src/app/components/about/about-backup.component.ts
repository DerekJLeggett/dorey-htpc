import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import { NativeBridgeService } from '../../services/native-bridge.service';
import {
  backupCounts,
  backupSummaryLine,
  type BackupCounts,
} from '../../services/backup-summary.util';
import { downloadJson, fileNameStamp } from '../../services/file-download.util';

/** A picked backup file waiting for the second press that restores it. */
interface PendingBackup {
  name: string;
  /** The file's text, sent to the shell unchanged so it validates it too. */
  data: string;
  counts: BackupCounts;
}

/**
 * Backup & Restore card on About → Connection & Storage.
 *
 * Kept as its own component so the About page does not own the backup state,
 * and the two-press restore flow can be tested without building the whole
 * settings page. The shell builds and validates the file; this card only picks
 * the file, shows what it holds, and asks for the confirm press.
 */
@Component({
  selector: 'app-about-backup',
  standalone: true,
  templateUrl: './about-backup.component.html',
  styleUrl: './about-backup.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AboutBackupComponent {
  readonly bridge = inject(NativeBridgeService);

  readonly backupBusy = signal(false);
  readonly backupNotice = signal<string | null>(null);
  readonly backupError = signal<string | null>(null);
  /** The picked backup file, waiting for the confirm press that restores it. */
  readonly pendingBackup = signal<PendingBackup | null>(null);

  /** The same helper the dialog uses for a backup's one-line summary. */
  backupLine(counts: BackupCounts): string {
    return backupSummaryLine(counts);
  }

  /**
   * Save the box's user data as one JSON file. The data lives on the box, not
   * in this browser tab, so the shell builds the file and the browser saves it.
   */
  async downloadBackup(): Promise<void> {
    if (this.backupBusy()) return;
    this.backupNotice.set(null);
    this.backupError.set(null);
    this.backupBusy.set(true);
    try {
      const payload = await this.bridge.backupCreate();
      if (!payload) {
        this.backupError.set('This page is not connected to a box, so there is nothing to back up.');
        return;
      }
      const name = `thedorey-backup-${fileNameStamp()}.json`;
      if (!downloadJson(payload, name)) {
        throw new Error('Downloads are not available in this browser.');
      }
      const counts = backupCounts(payload);
      this.backupNotice.set(
        counts ? `Saved ${name} — ${backupSummaryLine(counts)}.` : `Saved ${name}.`,
      );
    } catch (err) {
      this.backupError.set(
        `The backup could not be made: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.backupBusy.set(false);
    }
  }

  /** Read a picked file and show what it holds; restoring needs the next press. */
  async pickBackup(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    this.backupNotice.set(null);
    this.backupError.set(null);
    this.pendingBackup.set(null);
    if (!file) return;
    try {
      const data = await file.text();
      const counts = backupCounts(JSON.parse(data));
      if (!counts) {
        this.backupError.set('That file is not a TheDorey backup.');
        return;
      }
      this.pendingBackup.set({ name: file.name, data, counts });
    } catch {
      this.backupError.set('That file could not be read as JSON.');
    }
  }

  cancelBackupRestore(): void {
    this.pendingBackup.set(null);
    this.backupError.set(null);
  }

  /** Replace the box's user data with the picked backup file. */
  async restoreBackup(): Promise<void> {
    const pending = this.pendingBackup();
    if (!pending || this.backupBusy()) return;
    this.backupBusy.set(true);
    this.backupNotice.set(null);
    this.backupError.set(null);
    try {
      const summary = await this.bridge.backupRestore(pending.data);
      if (!summary) {
        this.backupError.set('This page is not connected to a box, so nothing was restored.');
        return;
      }
      this.pendingBackup.set(null);
      this.backupNotice.set(
        `Restored ${backupSummaryLine(summary)}. A copy of the data from before the restore is kept in the backups folder.`,
      );
    } catch (err) {
      this.backupError.set(
        `The restore failed and nothing was changed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.backupBusy.set(false);
    }
  }

  reloadAfterRestore(): void {
    window.location.reload();
  }
}
