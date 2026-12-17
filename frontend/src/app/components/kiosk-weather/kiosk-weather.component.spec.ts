import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import type { WeatherForecast } from '../../services/native-media.service';
import { VicinityAlert, VicinityAlertsService } from '../../services/vicinity-alerts.service';
import { KioskWeatherComponent } from './kiosk-weather.component';

const forecast = (): WeatherForecast => ({
  place: 'Peoria, AZ',
  now: {
    temperature: 65,
    unit: 'F',
    summary: 'Chance Showers And Thunderstorms then Mostly Sunny',
    wind: null,
    precip: 30,
  },
  days: [
    { name: 'Today', high: 65, low: 52, unit: 'F', summary: 'Chance Showers', wind: null, precip: 30, today: true },
  ],
  source: 'National Weather Service',
});

describe('the kiosk bar forecast', () => {
  let openState: ReturnType<typeof signal<boolean>>;
  let dismissed: ReturnType<typeof signal<boolean>>;
  let alertState: ReturnType<typeof signal<VicinityAlert[]>>;

  const create = (value: WeatherForecast | null) => {
    openState = signal(false);
    dismissed = signal(false);
    alertState = signal<VicinityAlert[]>([]);
    TestBed.configureTestingModule({
      imports: [KioskWeatherComponent],
      providers: [
        {
          provide: VicinityAlertsService,
          useValue: {
            forecast: signal(value),
            alerts: alertState,
            forecastOpen: openState,
            forecastDismissed: dismissed,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(KioskWeatherComponent);
    fixture.detectChanges();
    return fixture;
  };

  beforeEach(() => TestBed.resetTestingModule());

  it('puts one short line in the bar, with the full summary on the tooltip', () => {
    const host = create(forecast()).nativeElement as HTMLElement;
    const line = host.querySelector('.tv-kiosk-weather') as HTMLElement;
    expect(line).toBeTruthy();
    // The first clause and the place: the bar is not the overlay's card.
    expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '⛅️ Chance Showers And Thunderstorms 65° · Peoria, AZ'
    );
    expect(line.getAttribute('title')).toBe(
      'Chance Showers And Thunderstorms then Mostly Sunny 65° · Peoria, AZ'
    );
  });

  it('opens the overlay card on a press, and reports whether it is open', () => {
    const fixture = create(forecast());
    const button = (fixture.nativeElement as HTMLElement).querySelector(
      '.tv-kiosk-weather'
    ) as HTMLButtonElement;
    expect(button.tagName).toBe('BUTTON');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    dismissed.set(true);
    button.click();
    fixture.detectChanges();
    // A press is an explicit ask, so it clears a session dismissal too.
    expect(openState()).toBe(true);
    expect(dismissed()).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });

  it('tones the line for an active warning, and names it on the tooltip', () => {
    const fixture = create(forecast());
    const host = fixture.nativeElement as HTMLElement;
    const button = host.querySelector('.tv-kiosk-weather') as HTMLButtonElement;
    expect(button.className).not.toContain('tv-kiosk-weather--severe');

    alertState.set([
      {
        kind: 'missing-kid',
        title: ': Jane Doe (AZ)',
        detail: 'AZ',
        distanceKm: 2,
        link: null,
        imageUrl: null,
      },
    ]);
    fixture.detectChanges();
    // A poster is not weather, and an alert with no severity claims nothing.
    expect(button.className).not.toContain('tv-kiosk-weather--severe');
    expect(button.textContent).not.toContain('Severe');

    alertState.set([
      {
        kind: 'weather',
        title: 'Severe Thunderstorm Warning',
        detail: 'Severe - Maricopa',
        severity: 'Severe',
        distanceKm: 4,
        link: null,
        imageUrl: null,
      },
    ]);
    fixture.detectChanges();
    expect(button.className).toContain('tv-kiosk-weather--severe');
    expect(button.textContent).toContain('Severe');
    expect(button.getAttribute('title')).toContain('Severe Thunderstorm Warning');
  });

  it('draws nothing when no shell has answered, so the bar is unchanged', () => {
    const host = create(null).nativeElement as HTMLElement;
    expect(host.querySelector('.tv-kiosk-weather')).toBeNull();
  });
});
