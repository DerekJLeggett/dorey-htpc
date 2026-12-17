import { Injectable, computed, inject, signal } from '@angular/core';
import { catchError, from, of, timer } from 'rxjs';
import { switchMap } from 'rxjs/operators';
import { NativeMediaService, VicinityAlert, WeatherForecast } from './native-media.service';

export type { VicinityAlert };

/** How often the active alerts are re-checked. */
const POLL_INTERVAL_MS = 10 * 60 * 1000;

/** How often the everyday forecast is re-read. NWS republishes a forecast a few
 *  times a day, so half an hour is a freshness no one can outrun. */
const FORECAST_INTERVAL_MS = 30 * 60 * 1000;

/**
 * Surfaces alerts that are physically near the visitor: severe weather (NWS)
 * and missing-child posters (NCMEC). The radius filter, the upstream queries
 * and the geocoding all live in the Tauri shell (`vicinity_alerts` command) —
 * there is no central API any more. The browser asks for geolocation once;
 * without a position nothing is ever shown, and outside the desktop shell (a
 * plain browser tab) the command is unavailable, so the overlay stays silent.
 */
@Injectable({ providedIn: 'root' })
export class VicinityAlertsService {
  private readonly nativeMedia = inject(NativeMediaService);

  /** Current visitor position, once granted. */
  private readonly position = signal<GeolocationPosition | null>(null);

  /** Active alerts within the vicinity radius, nearest first (shell-sorted). */
  readonly alerts = signal<VicinityAlert[]>([]);

  readonly hasAlerts = computed(() => this.alerts().length > 0);

  /**
   * The area's everyday forecast — what it is doing now and the next few days.
   * Separate from `alerts` on purpose: an alert is news and shows itself, while
   * a forecast is something to glance at whenever the visitor wants it.
   */
  readonly forecast = signal<WeatherForecast | null>(null);

  /**
   * Whether the card's day list is open, and whether the visitor closed the
   * card for the session. BOTH live here rather than in the overlay component
   * because two surfaces open the same card: the pill, and the TV bar's line
   * (a kiosk has no pointer to press the pill with). Two copies of "is it
   * open" would let one of them describe a card the other is not drawing.
   */
  readonly forecastOpen = signal(false);
  readonly forecastDismissed = signal(false);

  constructor() {
    this.requestPosition();
    this.startPolling();
    this.startForecastPolling();
  }

  private requestPosition(): void {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => this.position.set(pos),
      () => {
        // Denied or unavailable: stay silent (the poll quietly retries).
      },
      { timeout: 10_000, maximumAge: 15 * 60 * 1000 }
    );
  }

  private startPolling(): void {
    timer(5_000, POLL_INTERVAL_MS)
      .pipe(
        switchMap(() => {
          const pos = this.position();
          if (!pos) {
            // Position not granted (yet): retry geolocation quietly.
            this.requestPosition();
            return of<VicinityAlert[]>([]);
          }
          return this.fetchNearbyAlerts(pos.coords.latitude, pos.coords.longitude);
        }),
        catchError(() => of<VicinityAlert[]>([]))
      )
      .subscribe((alerts) => this.alerts.set(alerts));
  }

  /**
   * Reads the everyday forecast on its own slower clock. With a granted
   * position the shell asks about that point; with none it asks with no
   * coordinates at all and the shell places the box's own postal code, which is
   * the only answer a headless box or a refused prompt can honestly give.
   */
  private startForecastPolling(): void {
    timer(8_000, FORECAST_INTERVAL_MS)
      .pipe(
        switchMap(() => {
          const pos = this.position();
          return from(
            this.nativeMedia.weatherForecast(
              pos?.coords.latitude ?? null,
              pos?.coords.longitude ?? null
            )
          ).pipe(catchError(() => of(null)));
        }),
        catchError(() => of(null))
      )
      .subscribe((forecast) => {
        if (forecast) {
          this.forecast.set(forecast);
        }
      });
  }

  private fetchNearbyAlerts(lat: number, lon: number) {
    return timer(0).pipe(
      switchMap(() => this.nativeMedia.vicinityAlerts(lat, lon)),
      switchMap((alerts) => of(alerts ?? [])),
      catchError(() => of<VicinityAlert[]>([]))
    );
  }
}
