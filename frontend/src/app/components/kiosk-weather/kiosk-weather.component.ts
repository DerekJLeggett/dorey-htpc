import { Component, computed, inject, ChangeDetectionStrategy } from '@angular/core';
import { VicinityAlertsService } from '../../services/vicinity-alerts.service';
import {
  alertTone,
  forecastHeadline,
  kioskForecastLine,
  toneWord,
} from '../../services/weather-forecast.util';

/**
 * The everyday forecast in the TV kiosk bar.
 *
 * The bar is read from a sofa: it has no pointer to open the overlay's card
 * with, so the line is the whole summary — shortened to its first clause, since
 * `Chance Showers And Thunderstorms then Mostly Sunny` is two forecasts and a
 * bar has room for one. A browser tab (no shell to ask) draws nothing at all,
 * so the bar looks exactly as it did before.
 */
@Component({
  selector: 'app-kiosk-weather',
  standalone: true,
  template: `
    @if (line(); as text) {
      <button
        type="button"
        class="tv-kiosk-weather"
        [class.tv-kiosk-weather--severe]="tone() === 'severe'"
        [class.tv-kiosk-weather--extreme]="tone() === 'extreme'"
        [attr.title]="hint()"
        [attr.aria-expanded]="open()"
        (click)="openCard()"
      >
        <span aria-hidden="true">&#9925;&#65039;</span>
        {{ text }}
        @if (toneWord(tone()); as word) {
          <span class="tv-kiosk-weather__warn">&#9888;&#65039; {{ word }}</span>
        }
      </button>
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [
    `
      /* contents, so the line is a child of the bar's own flex row rather than
         a wrapper that shifts its neighbours. */
      :host {
        display: contents;
      }

      /* A remote presses this, so it is a real button with a remote-sized
         target, and it opens the SAME card the pill does. */
      .tv-kiosk-weather {
        display: block;
        align-self: center;
        min-height: 2.75rem;
        min-width: 2.75rem;
        background: rgba(10, 16, 22, 0.6);
        border: 1px solid #355;
        border-radius: 8px;
        cursor: pointer;
        max-width: 34ch;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: #cfe3f5;
        font: inherit;
        font-size: 0.86rem;
        text-align: left;
        padding: 0 0.5rem;
      }

      /* A warning is the one thing a sofa must see WITHOUT opening anything, so
         the line takes the same tone the card and the pill wear. */
      .tv-kiosk-weather--severe {
        border-color: #e5533d;
        color: #ffe3dd;
      }

      .tv-kiosk-weather--extreme {
        border-color: #d32f2f;
        color: #ffd7d2;
      }

      .tv-kiosk-weather__warn {
        color: #ffb4a8;
        font-weight: 600;
        margin-left: 0.35rem;
      }
    `,
  ],
})
export class KioskWeatherComponent {
  private readonly vicinityAlerts = inject(VicinityAlertsService);

  /** `Chance Showers 65° · Peoria, AZ`, or nothing when no forecast has landed. */
  readonly line = computed(() => kioskForecastLine(this.vicinityAlerts.forecast()));

  /** Whether the card is already open (the button reports it as aria-expanded). */
  readonly open = this.vicinityAlerts.forecastOpen;

  /**
   * Open the overlay's day list. A press here is an explicit ask, so it also
   * clears a session dismissal — the pill is gone once dismissed and cannot be
   * pressed again, but a bar a person can still press is not a hidden control.
   */
  openCard(): void {
    this.vicinityAlerts.forecastDismissed.set(false);
    this.vicinityAlerts.forecastOpen.set(true);
  }

  /** What the bar elided: the full summary and the place, on the tooltip. */
  readonly fullLine = computed(() => {
    const forecast = this.vicinityAlerts.forecast();
    if (!forecast) return '';
    return [forecastHeadline(forecast), forecast.place].filter(Boolean).join(' · ');
  });

  /** The worst weather severity near the visitor, and the alert that carries it. */
  readonly tone = computed(() => alertTone(this.vicinityAlerts.alerts()));

  readonly warnedAlert = computed(() => {
    const tone = this.tone();
    if (!tone) return null;
    return (
      this.vicinityAlerts
        .alerts()
        .find(
          (alert) =>
            alert.kind === 'weather' && (alert.severity ?? '').trim().toLowerCase() === tone,
        ) ?? null
    );
  });

  readonly toneWord = toneWord;

  /** The tooltip: what the bar elided, plus the warning it is standing for. */
  readonly hint = computed(() => {
    const alert = this.warnedAlert();
    return [this.fullLine(), alert ? `\u26a0\ufe0f ${alert.title}` : ''].filter(Boolean).join(' · ');
  });
}
