import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { CaptureToastService } from '../../services/capture-toast.service';

/**
 * Fixed-position toast stack (bottom-right) for capture lifecycle events
 * from every recording engine. Rendered once by the app shell; failures
 * stay until dismissed, successes auto-expire (service-owned timers).
 */
@Component({
  selector: 'app-capture-toasts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="capture-toasts" aria-live="polite">
      @for (toast of captureToasts.toasts(); track toast.id) {
        <div class="capture-toast" [class.capture-toast--error]="toast.tone === 'error'" role="status">
          <span class="capture-toast__icon" aria-hidden="true">
            {{ toast.tone === 'error' ? '⚠' : '✓' }}
          </span>
          <span class="capture-toast__text">
            <span class="capture-toast__title">{{ toast.title }}</span>
            <span class="capture-toast__detail">{{ toast.detail }}</span>
          </span>
          <span class="capture-toast__buttons">
            @if (toast.action) {
              <button type="button" class="capture-toast__action"
                (click)="captureToasts.activate(toast.id)">{{ toast.action.label }}</button>
            }
            <button type="button" class="capture-toast__close" (click)="captureToasts.dismiss(toast.id)"
              aria-label="Dismiss notification">✕</button>
          </span>
        </div>
      }
    </div>
  `,
  styles: [`
    .capture-toasts {
      position: fixed;
      right: 1rem;
      bottom: 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      z-index: 3000;
      max-width: min(24rem, calc(100vw - 2rem));
      pointer-events: none;
    }
    .capture-toast {
      pointer-events: auto;
      display: flex;
      align-items: flex-start;
      gap: 0.6rem;
      background: #10341c;
      color: #e7f6ec;
      border: 1px solid #2f7d4f;
      border-radius: 10px;
      padding: 0.6rem 0.75rem;
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    }
    .capture-toast--error {
      background: #341010;
      color: #fdeaea;
      border-color: #a33;
    }
    .capture-toast__icon { line-height: 1.4; }
    .capture-toast__text { display: flex; flex-direction: column; gap: 0.1rem; min-width: 0; }
    .capture-toast__title { font-weight: 600; font-size: 0.9rem; }
    .capture-toast__detail { font-size: 0.8rem; opacity: 0.85; }
    .capture-toast__buttons { display: flex; align-items: center; gap: 0.25rem; margin-left: auto; }
    .capture-toast__action {
      background: rgba(255, 255, 255, 0.14);
      color: inherit;
      border: 1px solid currentColor;
      border-radius: 6px;
      padding: 0.15rem 0.55rem;
      font-size: 0.78rem;
      font-weight: 600;
      cursor: pointer;
    }
    .capture-toast__action:hover { background: rgba(255, 255, 255, 0.24); }
    .capture-toast__action:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
    .capture-toast__close {
      margin-left: auto;
      background: none;
      border: none;
      color: inherit;
      cursor: pointer;
      font-size: 0.85rem;
      padding: 0.1rem 0.3rem;
      border-radius: 6px;
    }
    .capture-toast__close:hover { background: rgba(255, 255, 255, 0.12); }
    .capture-toast__close:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
    @media (prefers-reduced-motion: reduce) {
      .capture-toast { transition: none; }
    }
  `],
})
export class CaptureToastsComponent {
  readonly captureToasts = inject(CaptureToastService);
}
