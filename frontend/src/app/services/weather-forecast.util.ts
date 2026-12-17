import type {
  VicinityAlert,
  WeatherDay,
  WeatherForecast,
  WeatherNow,
} from './native-media.service';

/**
 * Formatting for the everyday forecast (NWS). Pure on purpose: the wire says
 * `92`, `F` and `Partly Cloudy`, and every surface that draws a temperature has
 * to spell it the same way — `92°` in the US, `25°C` where the API answers in
 * Celsius, and never `92F`.
 */

/** `92°` — the unit letter appears only when it is not Fahrenheit, because
 *  `92°` is what a US forecast says and `92°F` reads like a conversion. */
export function temperatureText(value: number | null | undefined, unit?: string | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '';
  const letter = (unit ?? '').trim().toUpperCase();
  return `${Math.round(value)}°${letter === 'C' ? 'C' : ''}`;
}

/** `92° / 71°`, or just the half the forecast carried — never `92° / °`. */
export function dayRange(day: WeatherDay | null | undefined): string {
  if (!day) return '';
  const high = temperatureText(day.high, day.unit);
  const low = temperatureText(day.low, day.unit);
  if (high && low) return `${high} / ${low}`;
  if (high) return high;
  if (low) return `low ${low}`;
  return '';
}

/** `Partly Cloudy 78°` — what it is doing, then how warm. */
export function nowLine(now: WeatherNow | null | undefined): string {
  if (!now) return '';
  return [now.summary, temperatureText(now.temperature, now.unit)].filter(Boolean).join(' ');
}

/** `30%`, or nothing: a chance the wire did not publish is not a chance of 0. */
export function precipText(percent: number | null | undefined): string {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return '';
  return `${Math.round(percent)}%`;
}

/**
 * A pixel height for an hour's chance of rain, so the shape of an afternoon
 * reads without reading twelve numbers.
 *
 * A chance the wire did not publish is NO bar (0), which is a different fact
 * from a published 0% — and a published 1% is a sliver rather than nothing,
 * because "it might" and "it will not" are the two answers this strip exists to
 * separate. `max` is the track's own height, so the bar can never overflow it.
 */
export function rainBarHeight(percent: number | null | undefined, max = 18): number {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return 0;
  if (percent <= 0) return 0;
  return Math.max(2, Math.round((Math.min(percent, 100) / 100) * max));
}

/** `as of 2 h ago` — how old a replayed forecast is. A fresh read says
 *  nothing at all, because "as of 0 min ago" is noise. */
export function ageText(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes < 1) return '';
  const whole = Math.round(minutes);
  if (whole < 60) return `as of ${whole} min ago`;
  const hours = Math.round(whole / 60);
  if (hours < 36) return `as of ${hours} h ago`;
  return `as of ${Math.round(hours / 24)} d ago`;
}

/** The word a tone is written as (`Severe` / `Extreme`), and '' for none. */
export function toneWord(tone: 'extreme' | 'severe' | null): string {
  if (tone === 'extreme') return 'Extreme';
  if (tone === 'severe') return 'Severe';
  return '';
}

/**
 * The worst weather severity near the visitor: `extreme`, `severe`, or nothing.
 *
 * A poster never tones a forecast, and an alert from a shell that predates the
 * field carries no severity at all — then nothing is claimed, because "Severe -
 * Maricopa" in a detail sentence is a caption, not a fact to act on.
 */
export function alertTone(
  alerts: readonly VicinityAlert[] | null | undefined,
): 'extreme' | 'severe' | null {
  let tone: 'extreme' | 'severe' | null = null;
  for (const alert of alerts ?? []) {
    if (alert.kind !== 'weather') continue;
    const word = (alert.severity ?? '').trim().toLowerCase();
    if (word === 'extreme') return 'extreme';
    if (word === 'severe') tone = 'severe';
  }
  return tone;
}

/** The first clause of a NWS summary: `Chance Showers And Thunderstorms then
 *  Mostly Sunny` is two forecasts, and a bar has room for one. */
export function shortSummary(summary: string | null | undefined): string {
  const text = (summary ?? '').trim();
  if (!text) return '';
  const [first] = text.split(/\s+then\s+/i);
  return (first ?? '').trim() || text;
}

/** The kiosk bar's line — what it is doing, how warm, and where — because a TV
 *  has no room for the pill's full summary and no pointer to open one with. */
export function kioskForecastLine(forecast: WeatherForecast | null | undefined): string {
  if (!forecast) return '';
  const now = forecast.now;
  const doing = now
    ? [shortSummary(now.summary), temperatureText(now.temperature, now.unit)]
        .filter(Boolean)
        .join(' ')
    : '';
  const parts: string[] = [];
  if (doing) {
    parts.push(doing);
  } else {
    const first = forecast.days?.[0];
    if (first) parts.push([dayRange(first), shortSummary(first.summary)].filter(Boolean).join(' '));
  }
  if (forecast.place) parts.push(forecast.place);
  return parts.join(' · ').trim();
}

/** The pill's one line, falling back to the first day when there is no hourly
 *  read — the pill never draws an empty temperature. */
export function forecastHeadline(forecast: WeatherForecast | null | undefined): string {
  if (!forecast) return '';
  const now = nowLine(forecast.now);
  if (now) return now;
  const first = forecast.days?.[0];
  if (!first) return '';
  return [dayRange(first), first.summary].filter(Boolean).join(' ').trim();
}
