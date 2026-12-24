import { Component, signal, inject, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { PwaService } from '../../services/pwa.service';

@Component({
  selector: 'app-offline-indicator',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (!isOnline()) {
      <div class="offline-banner" role="alert" aria-live="polite">
        <div class="offline-content">
          <span class="offline-icon">📡</span>
          <span class="offline-text">
            <strong>You're offline</strong>
            <span class="offline-subtitle">Some features may be limited</span>
          </span>
        </div>
      </div>
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    .offline-banner {
      position: fixed;
      top: 56px; /* Below navbar */
      left: 0;
      right: 0;
      background: linear-gradient(135deg, #ff6b6b 0%, #ee5a6f 100%);
      color: white;
      padding: 0.75rem 1rem;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
      z-index: 999;
      animation: slideDown 0.3s ease-out;
    }

    @keyframes slideDown {
      from {
        transform: translateY(-100%);
        opacity: 0;
      }
      to {
        transform: translateY(0);
        opacity: 1;
      }
    }

    .offline-content {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      max-width: 1200px;
      margin: 0 auto;
    }

    .offline-icon {
      font-size: 1.5rem;
      flex-shrink: 0;
    }

    .offline-text {
      display: flex;
      flex-direction: column;
      gap: 0.125rem;
    }

    .offline-text strong {
      font-size: 1rem;
      font-weight: 600;
    }

    .offline-subtitle {
      font-size: 0.875rem;
      opacity: 0.9;
    }

    @media (max-width: 768px) {
      .offline-banner {
        padding: 0.5rem 1rem;
      }

      .offline-icon {
        font-size: 1.25rem;
      }

      .offline-text strong {
        font-size: 0.9rem;
      }

      .offline-subtitle {
        font-size: 0.8rem;
      }
    }
  `]
})
export class OfflineIndicatorComponent {
  private pwaService = inject(PwaService);
  isOnline = signal(true);

  constructor() {
    // Initialize with current status
    this.isOnline.set(this.pwaService.isOnline);

    // Listen for online/offline events
    window.addEventListener('online', () => {
      this.isOnline.set(true);
    });

    window.addEventListener('offline', () => {
      this.isOnline.set(false);
    });
  }
}
