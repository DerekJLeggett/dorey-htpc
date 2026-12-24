import { Component, signal, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';

import { isBrowserKiosk } from '../../services/platform-info';

@Component({
  selector: 'app-install-prompt',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (showInstallPrompt() && !dismissed() && !onKioskScreen) {
      <div class="install-prompt" role="banner">
        <div class="install-prompt-content">
          <div class="install-prompt-icon">📱</div>
          <div class="install-prompt-text">
            <strong>Install TheDorey</strong>
            <p>Add to your home screen for a better experience</p>
          </div>
          <div class="install-prompt-actions">
            <button 
              type="button" 
              class="btn btn-primary btn-sm" 
              (click)="install()"
              aria-label="Install app">
              Install
            </button>
            <button 
              type="button" 
              class="btn btn-link btn-sm" 
              (click)="dismiss()"
              aria-label="Dismiss install prompt">
              Not now
            </button>
          </div>
        </div>
      </div>
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    .install-prompt {
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      background: linear-gradient(135deg, #1976d2 0%, #1565c0 100%);
      color: white;
      padding: 1rem;
      box-shadow: 0 -2px 10px rgba(0, 0, 0, 0.2);
      z-index: 1000;
      animation: slideUp 0.3s ease-out;
    }

    @keyframes slideUp {
      from {
        transform: translateY(100%);
      }
      to {
        transform: translateY(0);
      }
    }

    .install-prompt-content {
      display: flex;
      align-items: center;
      gap: 1rem;
      max-width: 1200px;
      margin: 0 auto;
    }

    .install-prompt-icon {
      font-size: 2rem;
      flex-shrink: 0;
    }

    .install-prompt-text {
      flex: 1;
    }

    .install-prompt-text strong {
      display: block;
      margin-bottom: 0.25rem;
      font-size: 1.1rem;
    }

    .install-prompt-text p {
      margin: 0;
      font-size: 0.9rem;
      opacity: 0.9;
    }

    .install-prompt-actions {
      display: flex;
      gap: 0.5rem;
      flex-shrink: 0;
    }

    .btn-link {
      color: white;
      text-decoration: none;
    }

    .btn-link:hover {
      color: rgba(255, 255, 255, 0.8);
      text-decoration: underline;
    }

    @media (max-width: 768px) {
      .install-prompt-content {
        flex-wrap: wrap;
      }

      .install-prompt-actions {
        width: 100%;
        justify-content: stretch;
      }

      .install-prompt-actions button {
        flex: 1;
      }
    }
  `]
})
export class InstallPromptComponent {
  showInstallPrompt = signal(false);
  dismissed = signal(false);
  /**
   * The box's OWN screen (cage + Chromium on the gateway), where nobody can
   * "add to your home screen" and the banner is a blue strip across the bottom
   * of the TV. A dismissal only lives in sessionStorage, so it came back on
   * every boot and sat over the kiosk bar (bench 2026-11-30). Decided once: the
   * answer is a property of the page, not of the moment.
   */
  readonly onKioskScreen = isBrowserKiosk();
  private deferredPrompt: any = null;

  constructor() {
    // Check if already dismissed in this session
    const dismissedInSession = sessionStorage.getItem('pwa-install-dismissed');
    if (dismissedInSession) {
      this.dismissed.set(true);
    }

    // Listen for the beforeinstallprompt event
    window.addEventListener('beforeinstallprompt', (e) => {
      // Prevent the default prompt
      e.preventDefault();
      // Store the event for later use
      this.deferredPrompt = e;
      // Chrome re-fires the event on later visits: give people who said
      // "not now" another chance in a future session.
      this.dismissed.set(false);
      // Show our custom install prompt
      this.showInstallPrompt.set(true);
    });

    // Check if app is already installed
    window.addEventListener('appinstalled', () => {
      this.showInstallPrompt.set(false);
      this.deferredPrompt = null;
    });

    // Hide prompt if already in standalone mode (installed)
    if (window.matchMedia('(display-mode: standalone)').matches) {
      this.showInstallPrompt.set(false);
    }
  }

  async install(): Promise<void> {
    if (!this.deferredPrompt) {
      return;
    }

    // Show the install prompt
    this.deferredPrompt.prompt();

    // Wait for the user to respond
    const { outcome } = await this.deferredPrompt.userChoice;

    if (outcome === 'accepted') {
      console.log('[PWA] User accepted the install prompt');
    } else {
      console.log('[PWA] User dismissed the install prompt');
    }

    // Clear the prompt
    this.deferredPrompt = null;
    this.showInstallPrompt.set(false);
  }

  dismiss(): void {
    this.dismissed.set(true);
    sessionStorage.setItem('pwa-install-dismissed', 'true');
  }
}
