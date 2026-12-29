import { Component, DestroyRef, computed, effect, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { VicinityAlert, VicinityAlertsService } from '../../services/vicinity-alerts.service';
import {
  ageText,
  alertTone,
  dayRange,
  forecastHeadline as forecastHeadlineText,
  precipText,
  rainBarHeight,
  temperatureText,
  toneWord,
} from '../../services/weather-forecast.util';

/**
 * Subtle, non-blocking overlay. It carries two things, and they behave
 * differently on purpose:
 *
 *   * an ALERT (severe weather near the visitor, or a missing-child poster) is
 *     news: at most the nearest few, auto-hidden after a minute, so it shows
 *     itself once and gets out of the way;
 *   * the everyday FORECAST is a glance: one line — what it is doing now and
 *     the place — that stays put (pressing it opens the next few days, and its
 *     close button hides it for the session). A forecast that auto-hid after a
 *     minute would be a feature nobody could find, but a forecast that took the
 *     screen would be worse than none.
 *
 * Neither ever interrupts playback or navigation, and a plain browser tab (no
 * shell to ask) draws nothing at all.
 */
@Component({
  selector: 'app-vicinity-alerts',
  standalone: true,
  imports: [DecimalPipe],
  template: `
    @if (forecastVisible() || visibleAlerts().length > 0) {
      <div class="vicinity-alerts" role="status" aria-live="polite">
        @if (forecastVisible()) {
          <div
            class="vicinity-forecast"
            [class.vicinity-forecast--extreme]="forecastTone() === 'extreme'"
            [class.vicinity-forecast--severe]="forecastTone() === 'severe'"
          >
            <div class="vicinity-forecast__main">
              <button
                type="button"
                class="vicinity-forecast__pill"
                [attr.aria-expanded]="forecastOpen()"
                [attr.title]="forecastOpen() ? 'Hide the next few days' : 'Show the next few days'"
                (click)="toggleForecast()"
              >
                <span class="vicinity-forecast__now">&#9925;&#65039; {{ forecastHeadline() }}</span>
                @if (forecastPlace()) {
                  <span class="vicinity-forecast__place">{{ forecastPlace() }}</span>
                }
                <!-- The warning is on the PILL, not only inside the card: a
                     person who never opens it still sees that there is one. -->
                @if (toneWord(forecastTone()); as word) {
                  <span class="vicinity-forecast__warn" [attr.title]="warnedAlert()?.title ?? ''"
                    >&#9888;&#65039; {{ word }}</span>
                }
              </button>
              @if (forecastOpen() && forecast()) {
                <ul class="vicinity-forecast__days">
                  @for (day of forecast()!.days; track day.name) {
                    <li
                      class="vicinity-forecast__day"
                      [class.vicinity-forecast__day--warned]="day.today && forecastTone() !== null"
                    >
                      <span class="vicinity-forecast__day-name">
                        @if (day.today && forecastTone()) {
                          <span aria-hidden="true">&#9888;&#65039;</span>
                        }
                        {{ day.name }}
                      </span>
                      <span class="vicinity-forecast__day-range">{{ dayRange(day) }}</span>
                      <span class="vicinity-forecast__day-summary">{{ day.summary }}</span>
                      @if (precipText(day.precip)) {
                        <span class="vicinity-forecast__rain">&#128167; {{ precipText(day.precip) }}</span>
                      }
                    </li>
                  }
                </ul>
                <!-- The hours left of today, the strip a person actually plans an
                     afternoon with. It scrolls sideways rather than wrapping, so the
                     card stays one line tall however many hours arrive. -->
                @if (forecastHours().length > 0) {
                  <ul class="vicinity-forecast__hours" aria-label="Hour by hour">
                    @for (hour of forecastHours(); track hour.time) {
                      <li
                        class="vicinity-forecast__hour"
                        [class.vicinity-forecast__hour--now]="hour.now"
                        [class.vicinity-forecast__hour--warned]="hour.now && forecastTone() !== null"
                        [attr.title]="hourTitle(hour)"
                      >
                        <span class="vicinity-forecast__hour-time">
                          @if (hour.now && forecastTone()) {
                            <span aria-hidden="true">&#9888;&#65039;</span>
                          }
                          {{ hour.time }}
                        </span>
                        <span class="vicinity-forecast__hour-temp">
                          {{ hourTemperature(hour.temperature, hour.unit) }}
                        </span>
                        <!-- The track is always there, so the clock times and
                             temperatures line up and the bars read as a skyline.
                             The fill is the chance of rain. -->
                        <span class="vicinity-forecast__hour-bar" aria-hidden="true">
                          <span
                            class="vicinity-forecast__hour-bar-fill"
                            [style.height.px]="rainBarHeight(hour.precip)"
                          ></span>
                        </span>
                        @if (precipText(hour.precip)) {
                          <span class="vicinity-forecast__hour-rain">{{ precipText(hour.precip) }}</span>
                        }
                      </li>
                    }
                  </ul>
                }
                <div class="vicinity-forecast__source">
                  {{ forecast()!.source }}@if (forecastAge()) { · {{ forecastAge() }} }@if (
                    warnedAlert();
                    as alert
                  ) {
                    · &#9888;&#65039; {{ alert.title }}
                  }
                </div>
              }
            </div>
            <button
              type="button"
              class="vicinity-forecast__close"
              aria-label="Hide the forecast"
              (click)="dismissForecast()"
            >&#10005;</button>
          </div>
        }
        @for (alert of visibleAlerts(); track alert.title) {
          <div class="vicinity-alert" [class.vicinity-alert--weather]="alert.kind === 'weather'">
            @if (alert.imageUrl) {
              <img class="vicinity-alert__img" [src]="alert.imageUrl" alt="" />
            }
            <div class="vicinity-alert__body">
              <div class="vicinity-alert__title">
                @if (alert.kind === 'weather') { &#9729;&#65039; } @else { &#128722; }
                {{ alert.title }}
              </div>
              <div class="vicinity-alert__detail">
                {{ alert.detail }} &#183; {{ alert.distanceKm | number: '1.0-0' }} km away
              </div>
              @if (alert.link) {
                <a class="vicinity-alert__link" [href]="alert.link" target="_blank" rel="noopener">Details</a>
              }
            </div>
            <button
              type="button"
              class="vicinity-alert__close"
              aria-label="Dismiss alert"
              (click)="dismiss(alert)"
            >&#10005;</button>
          </div>
        }
      </div>
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [
    `
      .vicinity-alerts {
        position: fixed;
        right: 14px;
        bottom: var(--alerts-bottom, 64px);
        z-index: 9500;
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-width: min(320px, 86vw);
        pointer-events: none; /* container lets clicks pass through */
      }

      .vicinity-alert {
        pointer-events: auto;
        display: flex;
        gap: 10px;
        align-items: flex-start;
        background: rgba(20, 24, 28, 0.86);
        color: #e8eef4;
        border: 1px solid rgba(255, 255, 255, 0.18);
        border-left: 3px solid #f2b23e;
        border-radius: 10px;
        padding: 8px 10px;
        font-size: 0.82rem;
        line-height: 1.35;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(4px);
        animation: vicinity-alert-in 0.35s ease-out;
      }

      .vicinity-alert--weather {
        border-left-color: #e5533d;
      }

      .vicinity-alert__img {
        width: 44px;
        height: 44px;
        object-fit: cover;
        border-radius: 6px;
        flex: none;
      }

      .vicinity-alert__title {
        font-weight: 600;
        font-size: 0.86rem;
        margin-bottom: 2px;
      }

      .vicinity-alert__detail {
        opacity: 0.85;
      }

      .vicinity-alert__link {
        color: #9ecbff;
        text-decoration: none;
        font-size: 0.78rem;
      }

      .vicinity-alert__close {
        margin-left: auto;
        background: none;
        border: none;
        color: #cfd8e0;
        cursor: pointer;
        font-size: 0.85rem;
        padding: 0 2px;
        opacity: 0.7;
      }

      .vicinity-alert__close:hover,
      .vicinity-alert__close:focus {
        opacity: 1;
      }

      .vicinity-forecast {
        pointer-events: auto;
        display: flex;
        gap: 6px;
        align-items: flex-start;
        background: rgba(20, 24, 28, 0.86);
        color: #e8eef4;
        border: 1px solid rgba(255, 255, 255, 0.18);
        border-left: 3px solid #6fa8dc;
        border-radius: 10px;
        padding: 7px 9px;
        font-size: 0.82rem;
        line-height: 1.3;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(4px);
        animation: vicinity-alert-in 0.35s ease-out;
      }

      /* An active warning near the visitor tones the card, and the day it is
         active on. The tone is the SHELL's severity word, never a guess at one. */
      .vicinity-forecast--severe {
        border-left-color: #e5533d;
      }

      .vicinity-forecast--extreme {
        border-left-color: #d32f2f;
      }

      .vicinity-forecast__day--warned .vicinity-forecast__day-name {
        color: #ffb4a8;
        font-weight: 600;
      }

      .vicinity-forecast__main {
        flex: 1 1 auto;
        min-width: 0;
      }

      .vicinity-forecast__pill {
        display: flex;
        flex-wrap: wrap;
        gap: 2px 8px;
        align-items: baseline;
        width: 100%;
        background: none;
        border: none;
        padding: 0;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
      }

      .vicinity-forecast__now {
        font-weight: 600;
      }

      .vicinity-forecast__place {
        opacity: 0.75;
        font-size: 0.76rem;
      }

      .vicinity-forecast__warn {
        color: #ffb4a8;
        font-weight: 600;
        font-size: 0.76rem;
      }

      .vicinity-forecast--extreme .vicinity-forecast__now,
      .vicinity-forecast--severe .vicinity-forecast__now {
        color: #ffcfc7;
      }

      .vicinity-forecast__days {
        list-style: none;
        margin: 6px 0 0;
        padding: 6px 0 0;
        border-top: 1px solid rgba(255, 255, 255, 0.14);
        display: grid;
        gap: 3px;
      }

      .vicinity-forecast__day {
        display: grid;
        grid-template-columns: auto auto minmax(0, 1fr) auto;
        gap: 6px;
        align-items: baseline;
      }

      .vicinity-forecast__day-name {
        opacity: 0.85;
      }

      .vicinity-forecast__day-range {
        font-variant-numeric: tabular-nums;
      }

      .vicinity-forecast__day-summary {
        opacity: 0.8;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .vicinity-forecast__rain {
        color: #9ecbff;
        font-variant-numeric: tabular-nums;
      }

      .vicinity-forecast__hours {
        list-style: none;
        margin: 6px 0 0;
        padding: 6px 0 0;
        border-top: 1px solid rgba(255, 255, 255, 0.14);
        display: flex;
        gap: 12px;
        overflow-x: auto;
      }

      .vicinity-forecast__hour {
        display: grid;
        gap: 1px;
        justify-items: center;
        min-width: 2.4rem;
        font-size: 0.72rem;
      }

      .vicinity-forecast__hour-time {
        opacity: 0.7;
      }

      .vicinity-forecast__hour--now .vicinity-forecast__hour-time {
        opacity: 1;
        font-weight: 600;
      }

      /* The hour a warning is active in, so the strip's "now" column reads as
         warned and not merely current. */
      .vicinity-forecast__hour--warned .vicinity-forecast__hour-time {
        color: #ffb4a8;
      }

      .vicinity-forecast__hour-temp {
        font-variant-numeric: tabular-nums;
      }

      .vicinity-forecast__hour-bar {
        display: flex;
        align-items: flex-end;
        width: 4px;
        height: 18px;
        border-radius: 2px;
        background: rgba(158, 203, 255, 0.16);
      }

      .vicinity-forecast__hour-bar-fill {
        display: block;
        width: 100%;
        border-radius: 2px;
        background: #9ecbff;
      }

      .vicinity-forecast__hour-rain {
        color: #9ecbff;
        font-variant-numeric: tabular-nums;
      }

      .vicinity-forecast__source {
        margin-top: 5px;
        opacity: 0.55;
        font-size: 0.72rem;
      }

      .vicinity-forecast__close {
        background: none;
        border: none;
        color: #cfd8e0;
        cursor: pointer;
        font-size: 0.85rem;
        padding: 0 2px;
        opacity: 0.7;
      }

      .vicinity-forecast__close:hover,
      .vicinity-forecast__close:focus {
        opacity: 1;
      }

      /* A phone presses the pill and its close control, so both get the 44px
         floor every other phone control here carries. */
      @media (max-width: 480px) {
        .vicinity-forecast__pill,
        .vicinity-forecast__close {
          min-height: 2.75rem;
        }

        .vicinity-forecast__close {
          min-width: 2.75rem;
        }
      }

      @keyframes vicinity-alert-in {
        from {
          opacity: 0;
          transform: translateY(8px);
        }
        to {
          opacity: 1;
          transform: translateY(0);
        }
      }
    `,
  ],
})
export class VicinityAlertsComponent {
  /** How long the overlay stays up before auto-hiding. */
  private static readonly AUTO_HIDE_AFTER_MS = 60_000;
  /** At most this many of the nearest alerts are shown at once. */
  private static readonly MAX_VISIBLE = 3;

  private readonly vicinityAlerts = inject(VicinityAlertsService);
  private readonly destroyRef = inject(DestroyRef);

  /** Alerts the visitor explicitly dismissed this session. */
  private readonly dismissed = signal<Set<string>>(new Set());
  /** Whether the auto-hide timer has currently hidden the overlay. */
  private readonly autoHidden = signal(false);

  private autoHideTimer: ReturnType<typeof setTimeout> | null = null;

  /** The everyday forecast the shell read (null until the first successful read). */
  readonly forecast = this.vicinityAlerts.forecast;
  /** Whether the pill's day list is open (shared: the TV bar opens it too). */
  readonly forecastOpen = this.vicinityAlerts.forecastOpen;
  /** A dismissal lasts the session: a forecast is not news, so a fresh read
   *  must not re-announce something the visitor already closed. */
  readonly forecastDismissed = this.vicinityAlerts.forecastDismissed;
  /** The one line the pill always shows (`Partly Cloudy 78°`). */
  readonly forecastHeadline = computed(() => forecastHeadlineText(this.vicinityAlerts.forecast()));
  readonly forecastPlace = computed(() => this.vicinityAlerts.forecast()?.place ?? '');
  /** The hours left of today (an older shell sends none, which is no strip). */
  readonly forecastHours = computed(() => this.vicinityAlerts.forecast()?.hours ?? []);
  /** `as of 2 h ago` when the card is the last stored read, else nothing. */
  readonly forecastAge = computed(() =>
    ageText(this.vicinityAlerts.forecast()?.ageMinutes ?? null),
  );
  /** The worst weather severity near the visitor (`extreme` / `severe` / null). */
  readonly forecastTone = computed(() => alertTone(this.vicinityAlerts.alerts()));
  /** The alert the tone came from, named in the card's footer. */
  readonly warnedAlert = computed(() =>
    this.forecastTone()
      ? (this.vicinityAlerts.alerts().find((alert) => alert.kind === 'weather') ?? null)
      : null,
  );
  readonly forecastVisible = computed(
    () => !this.forecastDismissed() && this.forecastHeadline().length > 0,
  );
  /** The template's formatters (pure helpers, so a spec can pin the wording). */
  readonly dayRange = dayRange;
  readonly precipText = precipText;
  readonly hourTemperature = temperatureText;
  readonly toneWord = toneWord;
  readonly rainBarHeight = rainBarHeight;

  readonly visibleAlerts = computed(() => {
    if (this.autoHidden()) {
      return [];
    }
    const dismissed = this.dismissed();
    return this.vicinityAlerts
      .alerts()
      .filter((alert) => !dismissed.has(this.alertKey(alert)))
      .slice(0, VicinityAlertsComponent.MAX_VISIBLE);
  });

  constructor() {
    // Whenever a fresh set of nearby alerts arrives, surface it again and
    // restart the auto-hide countdown. It re-hides until the next poll cycle
    // brings updated data, keeping the overlay subtle rather than permanent.
    effect(() => {
      const alerts = this.vicinityAlerts.alerts();
      if (alerts.length === 0) {
        return;
      }
      this.autoHidden.set(false);
      this.scheduleAutoHide();
    });

    this.destroyRef.onDestroy(() => {
      if (this.autoHideTimer) {
        clearTimeout(this.autoHideTimer);
      }
    });
  }

  dismiss(alert: VicinityAlert): void {
    const next = new Set(this.dismissed());
    next.add(this.alertKey(alert));
    this.dismissed.set(next);
  }

  /** An hour's tooltip: the warning covering now, else the hour's own summary. */
  hourTitle(hour: { summary: string; now: boolean }): string {
    const alert = this.warnedAlert();
    return hour.now && alert ? `${hour.summary} · ${alert.title}` : hour.summary;
  }

  toggleForecast(): void {
    this.forecastOpen.update((open) => !open);
  }

  dismissForecast(): void {
    this.forecastDismissed.set(true);
  }

  private alertKey(alert: VicinityAlert): string {
    return `${alert.kind}:${alert.title}`;
  }

  private scheduleAutoHide(): void {
    if (this.autoHideTimer) {
      clearTimeout(this.autoHideTimer);
    }
    this.autoHideTimer = setTimeout(() => {
      this.autoHideTimer = null;
      this.autoHidden.set(true);
    }, VicinityAlertsComponent.AUTO_HIDE_AFTER_MS);
  }
}
