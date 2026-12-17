import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach } from 'vitest';

import type { WeatherForecast } from '../../services/native-media.service';
import { VicinityAlert, VicinityAlertsService } from '../../services/vicinity-alerts.service';
import { VicinityAlertsComponent } from './vicinity-alerts.component';

const forecast = (): WeatherForecast => ({
  place: 'Phoenix, AZ',
  now: {
    temperature: 73,
    unit: 'F',
    summary: 'Chance Showers And Thunderstorms then Mostly Sunny',
    wind: '5 to 10 mph',
    precip: 42,
  },
  days: [
    { name: 'Today', high: 73, low: 51, unit: 'F', summary: 'Chance Showers', wind: null, precip: 42, today: true },
    { name: 'Wednesday', high: 73, low: 51, unit: 'F', summary: 'Sunny', wind: null, precip: 0, today: false },
    { name: 'Thursday', high: 75, low: 53, unit: 'F', summary: 'Sunny', wind: null, precip: null, today: false },
  ],
  hours: [
    { time: '3 PM', temperature: 73, unit: 'F', summary: 'Sunny', precip: 5, now: true },
    { time: '4 PM', temperature: 72, unit: 'F', summary: 'Sunny', precip: null, now: false },
  ],
  source: 'National Weather Service',
});

describe('the vicinity overlay', () => {
  let alerts: ReturnType<typeof signal<VicinityAlert[]>>;
  let weather: ReturnType<typeof signal<WeatherForecast | null>>;

  const create = () => {
    alerts = signal<VicinityAlert[]>([]);
    weather = signal<WeatherForecast | null>(null);
    TestBed.configureTestingModule({
      imports: [VicinityAlertsComponent],
      providers: [
        {
          provide: VicinityAlertsService,
          useValue: {
            alerts,
            forecast: weather,
            forecastOpen: signal(false),
            forecastDismissed: signal(false),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(VicinityAlertsComponent);
    fixture.detectChanges();
    return fixture;
  };

  beforeEach(() => TestBed.resetTestingModule());

  it('draws nothing at all when there is neither a forecast nor an alert', () => {
    const fixture = create();
    expect((fixture.nativeElement as HTMLElement).querySelector('.vicinity-alerts')).toBeNull();
  });

  it('draws the everyday forecast as one line, and the days on a press', () => {
    const fixture = create();
    weather.set(forecast());
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const pill = host.querySelector('.vicinity-forecast__pill') as HTMLButtonElement;
    expect(pill).toBeTruthy();
    expect(pill.textContent).toContain('Chance Showers And Thunderstorms then Mostly Sunny 73°');
    expect(host.querySelector('.vicinity-forecast__place')?.textContent).toContain('Phoenix, AZ');
    // The days are not on screen until somebody asks for them.
    expect(host.querySelectorAll('.vicinity-forecast__day')).toHaveLength(0);

    pill.click();
    fixture.detectChanges();
    const rows = Array.from(host.querySelectorAll('.vicinity-forecast__day')).map((row) =>
      row.textContent?.replace(/\s+/g, ' ').trim()
    );
    expect(rows[0]).toContain('Today');
    expect(rows[0]).toContain('73° / 51°');
    expect(rows[1]).toContain('Wednesday');
    // A day with no chance published says nothing about rain; the others say %.
    expect(rows[1]).toContain('0%');
    expect(rows[2]).not.toContain('%');
    expect(host.querySelector('.vicinity-forecast__source')?.textContent).toContain(
      'National Weather Service'
    );
    expect(pill.getAttribute('aria-expanded')).toBe('true');

    // The hours left of today: a time, a temperature, and the rain only where
    // the wire published a chance.
    const hours = Array.from(host.querySelectorAll('.vicinity-forecast__hour')).map((row) =>
      row.textContent?.replace(/\s+/g, ' ').trim()
    );
    expect(hours).toHaveLength(2);
    expect(hours[0]).toContain('3 PM');
    expect(hours[0]).toContain('73°');
    expect(hours[0]).toContain('5%');
    expect(hours[1]).toContain('72°');
    expect(hours[1]).not.toContain('%');
    expect(host.querySelector('.vicinity-forecast__hour--now')).toBeTruthy();
    expect(host.querySelector('.vicinity-forecast__source')?.textContent).not.toContain('as of');

    // The bars are the same chance of rain drawn: a published 5% is a sliver and
    // an unpublished one is an empty track, never a full one.
    const bars = Array.from(host.querySelectorAll('.vicinity-forecast__hour-bar-fill')).map(
      (bar) => (bar as HTMLElement).style.height
    );
    expect(bars).toEqual(['2px', '0px']);
  });

  it('draws the day rows on a shell that predates the hourly read', () => {
    const fixture = create();
    const older: WeatherForecast = { ...forecast() };
    delete older.hours;
    weather.set(older);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    (host.querySelector('.vicinity-forecast__pill') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(host.querySelectorAll('.vicinity-forecast__day')).toHaveLength(3);
    // No strip and no error: a shell with no hourly read still has a forecast.
    expect(host.querySelector('.vicinity-forecast__hours')).toBeNull();
    expect(host.querySelector('.vicinity-forecast__hour')).toBeNull();
    expect(host.querySelector('.vicinity-forecast__source')?.textContent).not.toContain('as of');
  });

  it('says how old the forecast is when it replayed the last stored read', () => {
    const fixture = create();
    weather.set({ ...forecast(), ageMinutes: 95 });
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.vicinity-forecast__source')?.textContent).toBeUndefined();
    (host.querySelector('.vicinity-forecast__pill') as HTMLButtonElement).click();
    fixture.detectChanges();
    // Two hours, not ninety-five minutes: a card is read at a glance.
    expect(host.querySelector('.vicinity-forecast__source')?.textContent).toContain('as of 2 h ago');
  });

  it('tones the day an active warning covers, and only that', () => {
    const fixture = create();
    weather.set(forecast());
    alerts.set([
      { kind: 'missing-kid', title: ': Jane Doe (AZ)', detail: 'AZ', distanceKm: 2, link: null, imageUrl: null },
    ]);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const card = host.querySelector('.vicinity-forecast') as HTMLElement;
    // A poster is not weather.
    expect(card.className).not.toContain('vicinity-forecast--severe');

    alerts.set([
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
    expect(card.className).toContain('vicinity-forecast--severe');
    // The warning rides the PILL, so it reads without opening the card.
    expect(host.querySelector('.vicinity-forecast__warn')?.textContent).toContain('Severe');

    (host.querySelector('.vicinity-forecast__pill') as HTMLButtonElement).click();
    fixture.detectChanges();
    const warned = Array.from(host.querySelectorAll('.vicinity-forecast__day--warned')).map((row) =>
      row.textContent?.replace(/\s+/g, ' ').trim()
    );
    // Today, and no other day: the alert is active now.
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('Today');
    expect(host.querySelector('.vicinity-forecast__source')?.textContent).toContain(
      'Severe Thunderstorm Warning'
    );
    // And the strip's "now" column is the hour the warning is active in.
    const warnedHours = host.querySelectorAll('.vicinity-forecast__hour--warned');
    expect(warnedHours).toHaveLength(1);
    expect(warnedHours[0].textContent).toContain('3 PM');
    expect(warnedHours[0].getAttribute('title')).toContain('Severe Thunderstorm Warning');

    // A worse alert takes the tone; one the shell sent no severity for claims
    // nothing, even though its detail line reads "Severe - Maricopa".
    alerts.set([
      {
        kind: 'weather',
        title: 'Flash Flood Emergency',
        detail: 'Extreme - Maricopa',
        severity: 'Extreme',
        distanceKm: 6,
        link: null,
        imageUrl: null,
      },
    ]);
    fixture.detectChanges();
    expect(card.className).toContain('vicinity-forecast--extreme');
    expect(card.className).not.toContain('vicinity-forecast--severe');
    alerts.set([
      {
        kind: 'weather',
        title: 'Severe Thunderstorm Warning',
        detail: 'Severe - Maricopa',
        distanceKm: 4,
        link: null,
        imageUrl: null,
      },
    ]);
    fixture.detectChanges();
    expect(card.className).not.toContain('vicinity-forecast--severe');
    expect(host.querySelectorAll('.vicinity-forecast__day--warned')).toHaveLength(0);
    expect(host.querySelector('.vicinity-forecast__warn')).toBeNull();
    expect(host.querySelectorAll('.vicinity-forecast__hour--warned')).toHaveLength(0);
  });

  it('hides the forecast for the session when it is dismissed', () => {
    const fixture = create();
    weather.set(forecast());
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    (host.querySelector('.vicinity-forecast__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(host.querySelector('.vicinity-forecast')).toBeNull();

    // A fresh read must not re-announce what the visitor closed.
    weather.set({ ...forecast(), place: 'Peoria, AZ' });
    fixture.detectChanges();
    expect(host.querySelector('.vicinity-forecast')).toBeNull();

    // An ALERT is news, so it still draws after the forecast was dismissed.
    alerts.set([
      { kind: 'weather', title: 'Severe Thunderstorm Warning', detail: 'Severe - Maricopa', distanceKm: 4, link: null, imageUrl: null },
    ]);
    fixture.detectChanges();
    expect(host.querySelectorAll('.vicinity-alert')).toHaveLength(1);
  });
});
