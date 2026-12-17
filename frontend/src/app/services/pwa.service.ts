import { Injectable, ApplicationRef } from '@angular/core';
import { SwUpdate, VersionReadyEvent } from '@angular/service-worker';
import { filter, first, interval } from 'rxjs';
import { inject } from '@angular/core';

@Injectable({
  providedIn: 'root'
})
export class PwaService {
  private swUpdate = inject(SwUpdate);
  private appRef = inject(ApplicationRef);

  // Track online/offline status
  isOnline = navigator.onLine;

  constructor() {
    this.setupOnlineOfflineDetection();
    this.checkForUpdates();
  }

  /**
   * Check for app updates every 6 hours
   */
  private checkForUpdates(): void {
    if (!this.swUpdate.isEnabled) {
      return;
    }

    // Check for updates when app becomes stable
    const appIsStable$ = this.appRef.isStable.pipe(first((isStable) => isStable === true));
    
    // Check every 6 hours
    const everySixHours$ = interval(6 * 60 * 60 * 1000);

    appIsStable$.subscribe(() => {
      everySixHours$.subscribe(() => this.swUpdate.checkForUpdate());
    });

    // Listen for version updates
    this.swUpdate.versionUpdates
      .pipe(filter((evt): evt is VersionReadyEvent => evt.type === 'VERSION_READY'))
      .subscribe((evt) => {
        // Hidden tabs (e.g. a long-lived PWA window in the background) apply
        // the update silently — asking there just leaves the app stale for
        // days, running old code against newer local data schemas.
        // Never interrupt background playback, though; the next periodic
        // check picks the update up once playback has finished.
        if (document.hidden && !this.mediaIsPlaying()) {
          window.location.reload();
          return;
        }
        if (this.promptUserToUpdate()) {
          // Reload to activate the new version
          window.location.reload();
        }
      });
  }

  /** True when any audio/video element is actively playing. */
  private mediaIsPlaying(): boolean {
    const media = Array.from(document.querySelectorAll('audio, video')) as HTMLMediaElement[];
    return media.some((el) => !el.paused && !el.ended);
  }

  /**
   * Prompt user to update the app
   */
  private promptUserToUpdate(): boolean {
    return confirm(
      'A new version of TheDorey is available. Would you like to update now?'
    );
  }

  /**
   * Setup online/offline detection
   */
  private setupOnlineOfflineDetection(): void {
    window.addEventListener('online', () => {
      this.isOnline = true;
      console.log('[PWA] App is online');
    });

    window.addEventListener('offline', () => {
      this.isOnline = false;
      console.log('[PWA] App is offline');
    });
  }

  /**
   * Check if app can be installed
   */
  canInstall(): boolean {
    return 'BeforeInstallPromptEvent' in window;
  }

  /**
   * Get current network status
   */
  getNetworkStatus(): { online: boolean; effectiveType?: string } {
    const connection = (navigator as any).connection;
    return {
      online: this.isOnline,
      effectiveType: connection?.effectiveType
    };
  }
}
