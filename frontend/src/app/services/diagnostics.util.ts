import type { OllamaStatus } from './native-bridge.service';
import type { SystemStatus } from '../models/system-status.model';

/**
 * The diagnostics page's facts, kept pure so they can be pinned without a
 * shell. The component gathers each answer (any of which may be absent in a
 * browser or an older build) and this turns them into the rows a person reads.
 */
export interface DiagnosticsMediaHealth {
  dongle?: 'present' | 'busy' | 'absent' | 'unknown';
  storeOk?: boolean;
  gpu?: string;
  tuners?: number;
  otaCapacity?: number;
  sessions?: Array<unknown>;
}

export interface DiagnosticsInput {
  native: boolean;
  lanClient: boolean;
  version: string | null;
  system: SystemStatus | null;
  health: DiagnosticsMediaHealth | null;
  ollama: OllamaStatus | null;
  updatesSupported: boolean;
  updateAutoCheck: boolean;
  updatePhase: string;
}

export type DiagState = 'ok' | 'warn' | 'unknown';

export interface DiagRow {
  label: string;
  value: string;
  state: DiagState;
  /** What to do about a red (warn) row. Never set on an ok or unknown row. */
  hint?: string;
}

/** A size as a person reads it: `46 GB`, `1.2 TB`. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} ${units[unit]}`;
}

/** Uptime as days, hours and minutes; the largest two units are enough. */
export function formatUptime(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) {
    return '0 min';
  }
  const totalMin = Math.floor(secs / 60);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const minutes = totalMin % 60;
  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes} min`;
}

/** One row per check. A fact the shell could not answer is unknown, never zero. */
export function diagnosticsRows(input: DiagnosticsInput): DiagRow[] {
  const rows: DiagRow[] = [];

  rows.push({
    label: 'This screen',
    value: input.native
      ? 'Desktop app shell'
      : input.lanClient
        ? 'Browser over the LAN gateway'
        : 'Browser with no shell connected',
    state: 'ok',
  });

  rows.push({
    label: 'App version',
    value: input.version ?? 'Unavailable — no shell answered',
    state: input.version ? 'ok' : 'unknown',
  });

  const status = input.system;
  if (!status) {
    rows.push({ label: 'Host status', value: 'Unavailable — no shell answered', state: 'unknown' });
  } else {
    if (status.diskFreeBytes != null && status.diskTotalBytes != null && status.diskTotalBytes > 0) {
      const share = status.diskFreeBytes / status.diskTotalBytes;
      const diskWarn = share < 0.05;
      rows.push({
        label: 'Library disk',
        value:
          `${formatSize(status.diskFreeBytes)} free of ${formatSize(status.diskTotalBytes)}` +
          (status.diskPath ? ` at ${status.diskPath}` : ''),
        state: diskWarn ? 'warn' : 'ok',
        ...(diskWarn
          ? { hint: 'Delete old recordings in Library, or lower the keep policy in About.' }
          : {}),
      });
    } else {
      rows.push({
        label: 'Library disk',
        value: 'Unavailable — the shell did not report the volume',
        state: 'unknown',
      });
    }

    if (status.load1 != null) {
      let value = `Load ${status.load1.toFixed(2)} on ${status.cores} ${status.cores === 1 ? 'core' : 'cores'}`;
      if (status.cpuTempC != null) {
        value += ` · CPU ${Math.round(status.cpuTempC)}°C`;
      }
      const hot = status.cpuTempC != null && status.cpuTempC >= 85;
      rows.push({
        label: 'Host load',
        value,
        state: hot ? 'warn' : 'ok',
        ...(hot
          ? { hint: 'Check that the box has clear airflow and find what is using the CPU.' }
          : {}),
      });
    } else {
      rows.push({
        label: 'Host load',
        value: 'Unavailable — the shell did not report a load average',
        state: 'unknown',
      });
    }

    if (status.uptimeSecs != null) {
      rows.push({ label: 'Host uptime', value: formatUptime(status.uptimeSecs), state: 'ok' });
    }
  }

  const health = input.health;
  if (!health) {
    rows.push({
      label: 'Media subsystem',
      value: 'Unavailable — no shell answered',
      state: 'unknown',
    });
  } else {
    const tuners = health.tuners ?? 0;
    const capacity = health.otaCapacity && health.otaCapacity > 0 ? health.otaCapacity : tuners;
    const tunersOk = tuners > 0 && health.dongle !== 'absent';
    rows.push({
      label: 'TV tuners',
      value:
        `${tuners} ${tuners === 1 ? 'tuner' : 'tuners'} on the box · ` +
        `${capacity} OTA ${capacity === 1 ? 'capture' : 'captures'} at once · ` +
        `dongle ${health.dongle ?? 'unknown'}`,
      state: tunersOk ? 'ok' : 'warn',
      ...(tunersOk
        ? {}
        : {
            hint:
              tuners === 0
                ? 'Connect a tuner and check its drivers.'
                : 'Reconnect the TV dongle, then press Refresh.',
          }),
    });
    rows.push({
      label: 'Media store',
      value: health.storeOk ? 'Reachable' : 'Not reachable',
      state: health.storeOk ? 'ok' : 'warn',
      ...(health.storeOk
        ? {}
        : { hint: 'Check that the media folder exists and the app can write to it.' }),
    });
    rows.push({
      label: 'Active media sessions',
      value: `${health.sessions?.length ?? 0}${health.gpu ? ` · GPU ${health.gpu}` : ''}`,
      state: 'ok',
    });
  }

  const ollama = input.ollama;
  if (!ollama) {
    rows.push({
      label: 'Local AI (Ollama)',
      value: 'Unavailable — no shell answered',
      state: 'unknown',
    });
  } else if (ollama.reachable) {
    rows.push({
      label: 'Local AI (Ollama)',
      value:
        `Reachable at ${ollama.url} · model ${ollama.model} ` +
        `${ollama.modelInstalled ? 'installed' : 'not installed'}`,
      state: ollama.modelInstalled ? 'ok' : 'warn',
      ...(ollama.modelInstalled
        ? {}
        : { hint: 'Install the model or pick another in About.' }),
    });
  } else {
    rows.push({
      label: 'Local AI (Ollama)',
      value: `Not reachable at ${ollama.url}${ollama.error ? ` — ${ollama.error}` : ''}`,
      state: 'warn',
      hint: 'Start Ollama on the box, or check its address in About.',
    });
  }

  rows.push({
    label: 'Updates',
    value: input.updatesSupported
      ? `Automatic checks ${input.updateAutoCheck ? 'on' : 'off'} · ${input.updatePhase}`
      : 'Not available in a browser — see About for release downloads',
    state: input.updatesSupported ? 'ok' : 'unknown',
  });

  return rows;
}

/** The plain-text report the Copy button puts on the clipboard. */
export function diagnosticsReport(rows: DiagRow[], errors: string[], atMs: number): string {
  const lines = ['TheDorey diagnostics', `Checked: ${new Date(atMs).toISOString()}`, ''];
  for (const row of rows) {
    lines.push(`${row.label}: [${row.state}] ${row.value}${row.hint ? ` — ${row.hint}` : ''}`);
  }
  lines.push('', 'Last errors:');
  if (errors.length) {
    for (const error of errors) {
      lines.push(`- ${error}`);
    }
  } else {
    lines.push('- none');
  }
  return lines.join('\n');
}
