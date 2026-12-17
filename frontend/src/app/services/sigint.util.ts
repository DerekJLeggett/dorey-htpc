/**
 * The pure half of the `/sigint` plot.
 *
 * A sweep reports a frequency, a bandwidth and a level — no bearing, no
 * position — so this file deliberately plots a SPECTRUM (frequency across,
 * signal over the noise floor up) rather than putting pins on the world map.
 * Anything with a real position (a `df` bearing from heading-tagged sightings,
 * or the geometry between two known points) is a later layer, and it must not
 * be invented here.
 */
import type { SigintEmission, SigintReport } from '../models/sigint.model';

/** The band plan's closed vocabulary, plus the unknown fallback. */
const KINDS = new Set([
  'broadcast_fm',
  'atsc_tv',
  'aviation_voice',
  'aviation_nav',
  'adsb',
  'noaa_weather',
  'weather_satellite',
  'land_mobile',
  'public_safety',
  'cellular_uplink',
  'cellular_downlink',
  'ism',
  'amateur',
  'marine',
  'satellite',
  'radar',
  'hf',
]);

export interface SigintBand {
  loHz: number;
  hiHz: number;
  /** True when the window came from the sensor's own `info`, not the rows. */
  fromInfo: boolean;
}

export interface SigintBar {
  key: string;
  left: number;
  width: number;
  height: number;
  kind: string;
  title: string;
}

export interface SigintRow {
  key: string;
  frequency: string;
  service: string;
  bandwidth: string;
  level: string;
}

export interface SigintChangeGroup {
  key: 'appeared' | 'vanished' | 'changed';
  label: string;
  rows: string[];
}

export interface SigintTick {
  at: number;
  label: string;
}

export function formatHz(hz: number): string {
  if (!Number.isFinite(hz) || hz <= 0) return '—';
  if (hz >= 1e9) return `${(hz / 1e9).toFixed(4)} GHz`;
  if (hz >= 1e6) return `${(hz / 1e6).toFixed(3)} MHz`;
  if (hz >= 1e3) return `${(hz / 1e3).toFixed(1)} kHz`;
  return `${Math.round(hz)} Hz`;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/**
 * The frequency window to draw. The sensor's own window wins (`info.lo_hz` /
 * `hi_hz`), because the bar's position must describe the pass that was swept;
 * a snapshot without one is drawn around the rows it does hold, padded so an
 * edge emission is not half off the chart.
 */
export function bandOf(report: SigintReport | null): SigintBand | null {
  const emissions = report?.emissions ?? [];
  const lo = report?.info?.lo_hz;
  const hi = report?.info?.hi_hz;
  if (typeof lo === 'number' && typeof hi === 'number' && hi > lo) {
    return { loHz: lo, hiHz: hi, fromInfo: true };
  }
  if (!emissions.length) return null;
  const lows = emissions.map((row) => row.freq_hz - (row.bandwidth_hz ?? 0) / 2);
  const highs = emissions.map((row) => row.freq_hz + (row.bandwidth_hz ?? 0) / 2);
  const lowest = Math.min(...lows);
  const highest = Math.max(...highs);
  const pad = Math.max(50_000, (highest - lowest) * 0.04);
  return { loHz: lowest - pad, hiHz: highest + pad, fromInfo: false };
}

/** A kind the stylesheet knows, or `unknown` — never a class built from data. */
export function kindTone(kind: string | undefined): string {
  const token = (kind ?? '').trim();
  return KINDS.has(token) ? token : 'unknown';
}

export function levelText(emission: SigintEmission): string {
  if (typeof emission.snr_db === 'number') {
    return `${emission.snr_db.toFixed(1)} dB SNR`;
  }
  if (typeof emission.signal_dbm === 'number') {
    return `${emission.signal_dbm.toFixed(1)} dBm`;
  }
  return 'no level';
}

/**
 * One bar per emission: where it sits in the window, how wide it is, and how
 * far above the noise floor it stood.
 *
 * Height is scaled within the snapshot, not against an absolute scale: a sweep
 * reports decibels relative to full scale, and drawing an 8-bit receiver's
 * numbers as if they were dBm would be the same lie `distance` refuses to tell.
 */
export function barsFor(report: SigintReport | null): SigintBar[] {
  const band = bandOf(report);
  if (!report || !band || band.hiHz <= band.loHz) return [];
  const span = band.hiHz - band.loHz;
  const snrs = report.emissions
    .map((row) => row.snr_db)
    .filter((value): value is number => typeof value === 'number');
  const dbms = report.emissions
    .map((row) => row.signal_dbm)
    .filter((value): value is number => typeof value === 'number');
  const maxSnr = snrs.length ? Math.max(...snrs) : 0;
  const minDbm = dbms.length ? Math.min(...dbms) : 0;
  const maxDbm = dbms.length ? Math.max(...dbms) : 0;

  return report.emissions
    .map((emission, index) => {
      const bandwidth =
        emission.bandwidth_hz && emission.bandwidth_hz > 0
          ? emission.bandwidth_hz
          : span * 0.003;
      const left = clamp(((emission.freq_hz - bandwidth / 2 - band.loHz) / span) * 100, 0, 99.4);
      const width = clamp((bandwidth / span) * 100, 0.6, 100 - left);
      let height = 32;
      if (snrs.length) {
        height = 12 + 88 * clamp((emission.snr_db ?? 0) / Math.max(maxSnr, 1), 0, 1);
      } else if (dbms.length) {
        height =
          20 +
          80 *
            (((emission.signal_dbm ?? minDbm) - minDbm) / Math.max(maxDbm - minDbm, 1));
      }
      return {
        key: `${emission.freq_hz}-${emission.bandwidth_hz ?? 0}-${index}`,
        left,
        width,
        height,
        kind: kindTone(emission.kind),
        title: `${formatHz(emission.freq_hz)} · ${emission.service || emission.kind || 'unknown'} · ${levelText(emission)}`,
      };
    })
    .sort((a, b) => a.left - b.left);
}

export function ticksFor(report: SigintReport | null): SigintTick[] {
  const band = bandOf(report);
  if (!band) return [];
  const mid = (band.loHz + band.hiHz) / 2;
  return [
    { at: 0, label: formatHz(band.loHz) },
    { at: 50, label: formatHz(mid) },
    { at: 100, label: formatHz(band.hiHz) },
  ];
}

function strongest(report: SigintReport): SigintEmission | null {
  let best: SigintEmission | null = null;
  let bestLevel = Number.NEGATIVE_INFINITY;
  for (const emission of report.emissions) {
    const level = emission.snr_db ?? emission.signal_dbm;
    if (typeof level === 'number' && level > bestLevel) {
      bestLevel = level;
      best = emission;
    }
  }
  return best;
}

export function surveyHeadline(report: SigintReport | null): string {
  if (!report || !report.snapshot) return '';
  if (!report.count) return 'The last survey found nothing on the air.';
  const band = bandOf(report);
  const pieces: string[] = [
    report.count === 1 ? '1 signal' : `${report.count} signals`,
  ];
  if (band) pieces.push(`${formatHz(band.loHz)}–${formatHz(band.hiHz)}`);
  const loudest = strongest(report);
  if (loudest) {
    pieces.push(`strongest ${formatHz(loudest.freq_hz)} (${levelText(loudest)})`);
  }
  return pieces.join(' · ');
}

export function ageLabel(atMs: number | null, now: number = Date.now()): string {
  if (!atMs || !Number.isFinite(atMs)) return 'time not recorded';
  const seconds = Math.max(0, Math.round((now - atMs) / 1000));
  if (seconds < 90) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

export function surveyMeta(report: SigintReport | null, now: number = Date.now()): string {
  if (!report || !report.snapshot) return '';
  const pieces: string[] = [];
  if (report.sensor) pieces.push(report.sensor);
  const band = bandOf(report);
  if (band) pieces.push(`${formatHz(band.loHz)}–${formatHz(band.hiHz)}`);
  if (typeof report.info?.floor_db === 'number') {
    pieces.push(`floor ${report.info.floor_db.toFixed(1)} dB`);
  }
  pieces.push(ageLabel(report.atMs, now));
  return pieces.join(' · ');
}

export function signalRows(report: SigintReport | null): SigintRow[] {
  if (!report) return [];
  return [...report.emissions]
    .sort((a, b) => a.freq_hz - b.freq_hz)
    .map((emission, index) => ({
      key: `${emission.freq_hz}-${index}`,
      frequency: formatHz(emission.freq_hz),
      service: emission.service || emission.kind || 'unknown',
      bandwidth:
        emission.bandwidth_hz && emission.bandwidth_hz > 0
          ? formatHz(emission.bandwidth_hz)
          : '—',
      level: levelText(emission),
    }));
}

export function changedSentence(report: SigintReport | null): string {
  if (!report || !report.snapshot) return '';
  if (!report.changed) return 'First survey in the record — nothing to compare it with.';
  const appeared = report.changed.appeared?.length ?? 0;
  const vanished = report.changed.vanished?.length ?? 0;
  const moved = report.changed.changed?.length ?? 0;
  if (!appeared && !vanished && !moved) {
    return 'Nothing changed since the previous survey.';
  }
  const pieces: string[] = [];
  if (appeared) pieces.push(`${appeared} appeared`);
  if (vanished) pieces.push(`${vanished} vanished`);
  if (moved) pieces.push(`${moved} changed level`);
  return `${pieces.join(' · ')} since the previous survey.`;
}

export function changedGroups(report: SigintReport | null): SigintChangeGroup[] {
  const changed = report?.changed;
  if (!changed) return [];
  const groups: SigintChangeGroup[] = [];
  if (changed.appeared?.length) {
    groups.push({
      key: 'appeared',
      label: 'Appeared',
      rows: changed.appeared.map(
        (row) => `+ ${row.frequency}${row.kind ? ` · ${row.kind}` : ''}`,
      ),
    });
  }
  if (changed.vanished?.length) {
    groups.push({
      key: 'vanished',
      label: 'Vanished',
      rows: changed.vanished.map(
        (row) => `− ${row.frequency}${row.kind ? ` · ${row.kind}` : ''}`,
      ),
    });
  }
  if (changed.changed?.length) {
    groups.push({
      key: 'changed',
      label: 'Changed level',
      rows: changed.changed.map((row) => {
        const delta = typeof row.deltaDb === 'number' ? row.deltaDb : 0;
        return `${row.frequency} ${delta > 0 ? '+' : ''}${delta.toFixed(1)} dB`;
      }),
    });
  }
  return groups;
}

/** One sentence for the chart's `role="img"` label — the drawing's own text. */
export function chartSummary(report: SigintReport | null): string {
  if (!report || !report.snapshot) return 'No survey to plot.';
  if (!report.count) return 'The last survey found nothing on the air, so the spectrum is empty.';
  const band = bandOf(report);
  const window = band ? `${formatHz(band.loHz)} to ${formatHz(band.hiHz)}` : 'the surveyed band';
  return `Spectrum plot of ${report.count} signal(s) across ${window}. The list below names each one.`;
}
