import { describe, expect, it } from 'vitest';

import type { WeatherDay } from './native-media.service';
import type { VicinityAlert } from './native-media.service';
import {
  ageText,
  alertTone,
  dayRange,
  forecastHeadline,
  kioskForecastLine,
  nowLine,
  precipText,
  rainBarHeight,
  shortSummary as shortenSummary,
  temperatureText,
  toneWord,
} from './weather-forecast.util';

const day = (over: Partial<WeatherDay> = {}): WeatherDay => ({
  name: 'Today',
  high: 92,
  low: 71,
  unit: 'F',
  summary: 'Sunny',
  wind: '5 to 10 mph',
  precip: null,
  today: true,
  ...over,
});

describe('the everyday forecast', () => {
  it('writes a temperature the way a forecast does, and marks Celsius', () => {
    expect(temperatureText(92, 'F')).toBe('92\u00b0');
    expect(temperatureText(92.4, 'F')).toBe('92\u00b0');
    expect(temperatureText(25, 'C')).toBe('25\u00b0C');
    // Nothing published is nothing drawn — never `NaN°` or a bare degree sign.
    expect(temperatureText(null, 'F')).toBe('');
    expect(temperatureText(undefined, 'F')).toBe('');
    expect(temperatureText(Number.NaN, 'F')).toBe('');
  });

  it('reads a day as a high and a low, and never as a half-missing range', () => {
    expect(dayRange(day())).toBe('92\u00b0 / 71\u00b0');
    // A day with no night after it has no low, and says only its high.
    expect(dayRange(day({ low: null }))).toBe('92\u00b0');
    // A forecast opened after dark has a low and no high.
    expect(dayRange(day({ name: 'Tonight', high: null, low: 71 }))).toBe('low 71\u00b0');
    expect(dayRange(day({ high: null, low: null }))).toBe('');
    expect(dayRange(null)).toBe('');
  });

  it('says what it is doing before how warm', () => {
    expect(
      nowLine({ temperature: 78, unit: 'F', summary: 'Partly Cloudy', wind: null, precip: null }),
    ).toBe('Partly Cloudy 78\u00b0');
    // A temperature with no phrase still reads; a phrase with no temperature too.
    expect(nowLine({ temperature: 78, unit: 'F', summary: '', wind: null, precip: null })).toBe(
      '78\u00b0',
    );
    expect(nowLine({ temperature: null, unit: 'F', summary: 'Clear', wind: null, precip: null })).toBe(
      'Clear',
    );
    expect(nowLine(null)).toBe('');
  });

  it('leaves a chance it does not have out entirely', () => {
    expect(precipText(30)).toBe('30%');
    expect(precipText(0)).toBe('0%');
    expect(precipText(null)).toBe('');
    expect(precipText(undefined)).toBe('');
  });

  it('falls back to the first day when there is no hourly read', () => {
    const base = { place: 'Phoenix, AZ', source: 'National Weather Service' };
    expect(
      forecastHeadline({
        ...base,
        now: null,
        days: [day({ low: null, summary: 'Sunny' })],
      }),
    ).toBe('92\u00b0 Sunny');
    expect(
      forecastHeadline({
        ...base,
        now: { temperature: 78, unit: 'F', summary: 'Partly Cloudy', wind: null, precip: null },
        days: [day()],
      }),
    ).toBe('Partly Cloudy 78\u00b0');
    expect(forecastHeadline({ ...base, now: null, days: [] })).toBe('');
    expect(forecastHeadline(null)).toBe('');
  });

  it('gives an hour a bar only where the wire published a chance', () => {
    // Nothing published is no bar, and a published 0% is no bar either — but a
    // sliver of rain is visible, because "1% chance" is not "dry".
    expect(rainBarHeight(null)).toBe(0);
    expect(rainBarHeight(undefined)).toBe(0);
    expect(rainBarHeight(0)).toBe(0);
    expect(rainBarHeight(1)).toBe(2);
    expect(rainBarHeight(50)).toBe(9);
    expect(rainBarHeight(100)).toBe(18);
    // The API's own rounding has been seen to send more than 100.
    expect(rainBarHeight(105)).toBe(18);
    // A shorter track scales with it, so the bar never overflows its own box.
    expect(rainBarHeight(50, 10)).toBe(5);
    expect(rainBarHeight(100, 10)).toBe(10);
  });

  it('tones the forecast from the worst severity actually near the visitor', () => {
    const alert = (over: Partial<VicinityAlert> = {}): VicinityAlert => ({
      kind: 'weather',
      title: 'Severe Thunderstorm Warning',
      detail: 'Severe - Maricopa',
      distanceKm: 4,
      link: null,
      imageUrl: null,
      ...over,
    });

    expect(alertTone([])).toBeNull();
    expect(alertTone(null)).toBeNull();
    expect(alertTone([alert({ severity: 'Severe' })])).toBe('severe');
    // The worse of two wins, whatever order they arrive in.
    expect(
      alertTone([alert({ severity: 'Severe' }), alert({ severity: 'Extreme', title: 'Tornado' })]),
    ).toBe('extreme');
    expect(
      alertTone([alert({ severity: 'Extreme', title: 'Tornado' }), alert({ severity: 'Severe' })]),
    ).toBe('extreme');
    // A poster is not weather, and an older shell's alert names no severity —
    // a detail line that happens to read "Severe - …" is not a claim.
    expect(alertTone([alert({ kind: 'missing-kid', title: ': Jane Doe (AZ)' })])).toBeNull();
    expect(alertTone([alert({ severity: undefined })])).toBeNull();
    expect(alertTone([alert({ severity: 'Minor' })])).toBeNull();
    // The API's casing is not the contract.
    expect(alertTone([alert({ severity: ' SEVERE ' })])).toBe('severe');
  });

  it('shortens a summary to one clause for a bar', () => {
    expect(shortenSummary('Chance Showers And Thunderstorms then Mostly Sunny')).toBe(
      'Chance Showers And Thunderstorms',
    );
    expect(shortenSummary('Mostly Sunny then Slight Chance Showers')).toBe('Mostly Sunny');
    expect(shortenSummary('Sunny')).toBe('Sunny');
    expect(shortenSummary('')).toBe('');
    expect(shortenSummary(null)).toBe('');
  });

  it('writes the kiosk bar the same line, from either end of the wire', () => {
    const base = { place: 'Peoria, AZ', source: 'National Weather Service' };
    expect(
      kioskForecastLine({
        ...base,
        now: {
          temperature: 65,
          unit: 'F',
          summary: 'Chance Showers And Thunderstorms then Mostly Sunny',
          wind: null,
          precip: 30,
        },
        days: [day()],
      }),
    ).toBe('Chance Showers And Thunderstorms 65\u00b0 \u00b7 Peoria, AZ');
    // No hourly read (an older shell): the first day answers.
    expect(kioskForecastLine({ ...base, now: null, days: [day({ summary: 'Sunny' })] })).toBe(
      '92\u00b0 / 71\u00b0 Sunny \u00b7 Peoria, AZ',
    );
    // A forecast with no place still reads, and no forecast says nothing.
    expect(kioskForecastLine({ ...base, place: '', now: null, days: [day()] })).toBe(
      '92\u00b0 / 71\u00b0 Sunny',
    );
    expect(kioskForecastLine(null)).toBe('');
  });

  it('says how old a replayed forecast is, and nothing when it is fresh', () => {
    // A fresh read (and an older shell that sends no age) says nothing.
    expect(ageText(null)).toBe('');
    expect(ageText(undefined)).toBe('');
    expect(ageText(0)).toBe('');
    expect(ageText(1)).toBe('as of 1 min ago');
    expect(ageText(45)).toBe('as of 45 min ago');
    expect(ageText(90)).toBe('as of 2 h ago');
    expect(ageText(60 * 30)).toBe('as of 30 h ago');
    expect(ageText(60 * 24 * 3)).toBe('as of 3 d ago');
  });
});

describe('the tone word', () => {
  it('writes a tone as the word a badge can wear', () => {
    expect(toneWord('severe')).toBe('Severe');
    expect(toneWord('extreme')).toBe('Extreme');
    expect(toneWord(null)).toBe('');
  });
});
