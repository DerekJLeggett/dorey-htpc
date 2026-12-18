import { Injectable, computed, inject, signal } from '@angular/core';

import { isDesktopShell, isLanClient } from './platform-info';
import { CaptureToastService } from './capture-toast.service';

/** Lifecycle of an in-app update check (desktop shell only). */
export type AppUpdateState =
  | { phase: 'unsupported' }
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'available'; version: string; notes?: string }
  | { phase: 'downloading'; downloaded: number; total: number | null }
  | { phase: 'ready'; version: string }
  | { phase: 'error'; message: string };

/** Shape of the updater's check() result we keep across phases. */
type PendingUpdate = NonNullable<Awaited<ReturnType<typeof import('@tauri-apps/plugin-updater').check>>>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Auto-update for the Tauri desktop shell, backed by tauri-plugin-updater and
 * the manifest at https://github.com/DerekJLeggett/dorey-htpc/releases/latest/download/latest.json.
 *
 * Windows: the update is a signed NSIS installer swap — `install()` downloads
 * it and the installer applies itself (passive progress UI; the app exits
 * automatically when the install step runs).
 * Linux: tauri-plugin-updater ≥2.10 installs signed .deb updates directly
 * (same manifest, same plugin flow; the system prompts for the sudo/polkit
 * password when the deb is unpacked).
 */
@Injectable({ providedIn: 'root' })
export class AppUpdateService {
  /** About's "check automatically" switch; on unless the user turns it off. */
  static readonly AUTO_CHECK_KEY = 'thedorey.updates.autoCheck';

  private static readAutoCheck(): boolean {
    try {
      return localStorage.getItem(AppUpdateService.AUTO_CHECK_KEY) !== '0';
    } catch {
      return true;
    }
  }

  private readonly toasts = inject(CaptureToastService);
  private pending: PendingUpdate | null = null;
  private startupCheckArmed = false;

  /** Updater commands are refused over the LAN gateway (403 by design) —
   *  the DESKTOP shell updates itself; a LAN tab must not even ask. */
  private readonly updatesSupported = isDesktopShell() && !isLanClient();

  readonly state = signal<AppUpdateState>(
    this.updatesSupported ? { phase: 'idle' } : { phase: 'unsupported' },
  );

  /** True when the delayed startup check is allowed (About toggle). */
  readonly autoCheck = signal<boolean>(AppUpdateService.readAutoCheck());

  /** Save the About toggle; turning it on runs a silent check now. */
  setAutoCheck(on: boolean): void {
    this.autoCheck.set(on);
    try {
      localStorage.setItem(AppUpdateService.AUTO_CHECK_KEY, on ? '1' : '0');
    } catch {
      // Private mode — the choice still holds for this session.
    }
    if (on && this.updatesSupported && !this.startupCheckArmed) {
      this.startupCheckArmed = true;
      void this.checkNow(true);
    }
  }

  /** True while a check or download is in flight (buttons disabled). */
  readonly busy = computed(() => {
    const phase = this.state().phase;
    return phase === 'checking' || phase === 'downloading';
  });

  /** Version string while an update is available (header chip). */
  readonly availableVersion = computed(() => {
    const state = this.state();
    return state.phase === 'available' ? state.version : null;
  });

  /** One delayed, silent check after startup so launch stays untouched. */
  checkAtStartup(): void {
    if (this.startupCheckArmed || !this.updatesSupported || !this.autoCheck()) return;
    this.startupCheckArmed = true;
    setTimeout(() => void this.checkNow(true), 12_000);
  }

  /** Check the manifest; surfaces a toast with an Install action when one exists. */
  async checkNow(silent = false): Promise<void> {
    if (!this.updatesSupported || this.busy()) return;
    this.state.set({ phase: 'checking' });
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check();
      this.pending = update;
      if (!update) {
        this.state.set({ phase: 'idle' });
        if (!silent) {
          this.toasts.push({
            tone: 'success',
            title: 'TheDorey is up to date',
            detail: await this.currentVersionLabel(),
          });
        }
        return;
      }
      this.state.set({ phase: 'available', version: update.version, notes: update.body ?? undefined });
      this.toasts.push({
        tone: 'success',
        title: `Update ${update.version} available`,
        detail: 'Install it from the About tab, or start now.',
        action: { kind: 'install-update', label: 'Install update' },
      });
    } catch (error) {
      this.pending = null;
      this.state.set({ phase: 'error', message: messageOf(error) });
      if (!silent) {
        this.toasts.push({ tone: 'error', title: 'Update check failed', detail: messageOf(error) });
      }
    }
  }

  /** Download + apply the pending update (Windows NSIS swap; see class doc). */
  async install(): Promise<void> {
    const update = this.pending;
    if (!update || this.busy()) return;
    this.state.set({ phase: 'downloading', downloaded: 0, total: null });
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === 'Started') {
          this.state.set({ phase: 'downloading', downloaded: 0, total: event.data.contentLength ?? null });
        } else if (event.event === 'Progress') {
          this.state.update((current) =>
            current.phase === 'downloading'
              ? { ...current, downloaded: current.downloaded + event.data.chunkLength }
              : current,
          );
        }
      });
      // On Windows the installer exits the app before this line is reached;
      // on Linux this confirms the staged .deb guidance was shown.
      this.state.set({ phase: 'ready', version: update.version });
    } catch (error) {
      this.state.set({ phase: 'error', message: messageOf(error) });
      this.toasts.push({ tone: 'error', title: 'Update failed', detail: messageOf(error) });
    }
  }

  /** Restart the shell to finish an applied update. */
  async relaunch(): Promise<void> {
    try {
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    } catch {
      // Best effort — the user can always restart manually.
    }
  }

  /** Linux version check against the static manifest (no self-swap). */
  private async currentVersionLabel(): Promise<string> {
    try {
      const { getVersion } = await import('@tauri-apps/api/app');
      return `Version ${await getVersion()}`;
    } catch {
      return '';
    }
  }
}
