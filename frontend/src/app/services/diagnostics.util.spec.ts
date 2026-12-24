import { describe, expect, it } from 'vitest';

import {
  diagnosticsReport,
  diagnosticsRows,
  formatSize,
  formatUptime,
  type DiagnosticsInput,
} from './diagnostics.util';

function input(overrides: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  return {
    native: false,
    lanClient: false,
    version: null,
    system: null,
    health: null,
    ollama: null,
    updatesSupported: false,
    updateAutoCheck: true,
    updatePhase: 'unsupported',
    ...overrides,
  };
}

describe('diagnostics util', () => {
  it('formats sizes and uptime the way a person reads them', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(1024 ** 3)).toBe('1 GB');
    expect(formatSize(46.2 * 1024 ** 3)).toBe('46 GB');
    expect(formatSize(1.2 * 1024 ** 4)).toBe('1.2 TB');
    expect(formatUptime(30)).toBe('0 min');
    expect(formatUptime(90 * 60)).toBe('1h 30m');
    expect(formatUptime(2 * 86400 + 5 * 3600)).toBe('2d 5h');
  });

  it('names a browser with no shell as the screen, and every fact as unknown', () => {
    const rows = diagnosticsRows(input());
    expect(rows.find((r) => r.label === 'This screen')?.value).toContain('Browser');
    expect(rows.find((r) => r.label === 'App version')).toMatchObject({ state: 'unknown' });
    expect(rows.find((r) => r.label === 'Host status')).toMatchObject({ state: 'unknown' });
    expect(rows.find((r) => r.label === 'Local AI (Ollama)')).toMatchObject({ state: 'unknown' });
    expect(rows.find((r) => r.label === 'Media subsystem')).toMatchObject({ state: 'unknown' });
  });

  it('warns on a nearly full library disk and on an unreachable model', () => {
    const rows = diagnosticsRows(
      input({
        native: true,
        version: '0.2.1100',
        system: {
          nowMs: 0,
          cores: 4,
          load1: 0.4,
          load5: null,
          load15: null,
          cpuTempC: 52,
          diskFreeBytes: 1024 ** 3,
          diskTotalBytes: 100 * 1024 ** 3,
          diskPath: '/library',
          uptimeSecs: 3600,
        },
        health: { tuners: 2, otaCapacity: 1, dongle: 'present', storeOk: true, sessions: [] },
        ollama: {
          reachable: false,
          url: 'http://127.0.0.1:11434',
          model: 'qwen3.5',
          modelInstalled: false,
          models: [],
          error: 'connection refused',
        },
        updatesSupported: true,
      }),
    );
    expect(rows.find((r) => r.label === 'Library disk')?.state).toBe('warn');
    expect(rows.find((r) => r.label === 'Library disk')?.hint).toContain('Delete old recordings');
    expect(rows.find((r) => r.label === 'TV tuners')?.value).toContain('2 tuners');
    expect(rows.find((r) => r.label === 'TV tuners')?.value).toContain('1 OTA capture');
    expect(rows.find((r) => r.label === 'Local AI (Ollama)')?.value).toContain('connection refused');
    expect(rows.find((r) => r.label === 'Local AI (Ollama)')?.state).toBe('warn');
    expect(rows.find((r) => r.label === 'Local AI (Ollama)')?.hint).toContain('Start Ollama');
    expect(rows.find((r) => r.label === 'Host load')?.hint).toBeUndefined();
    expect(rows.find((r) => r.label === 'Updates')?.value).toContain('Automatic checks on');
  });

  it('gives each red row a short hint and leaves ok and unknown rows without one', () => {
    const warnings = diagnosticsRows(
      input({
        native: true,
        version: '0.2.1100',
        system: {
          nowMs: 0,
          cores: 4,
          load1: 1,
          load5: null,
          load15: null,
          cpuTempC: 91,
          diskFreeBytes: 1024 ** 3,
          diskTotalBytes: 100 * 1024 ** 3,
          diskPath: '/library',
          uptimeSecs: 3600,
        },
        health: { tuners: 0, dongle: 'absent', storeOk: false, sessions: [] },
        ollama: {
          reachable: true,
          url: 'http://127.0.0.1:11434',
          model: 'qwen3.5',
          modelInstalled: false,
          models: [],
          error: null,
        },
        updatesSupported: true,
      }),
    );
    expect(warnings.find((r) => r.label === 'Host load')?.hint).toContain('airflow');
    expect(warnings.find((r) => r.label === 'TV tuners')?.hint).toBe(
      'Connect a tuner and check its drivers.',
    );
    expect(warnings.find((r) => r.label === 'Media store')?.hint).toContain('media folder');
    expect(warnings.find((r) => r.label === 'Local AI (Ollama)')?.hint).toContain('Install');
    for (const row of warnings) {
      expect(Boolean(row.hint), row.label).toBe(row.state === 'warn');
    }

    const tunerOnly = diagnosticsRows(
      input({
        native: true,
        version: '0.2.1100',
        health: { tuners: 2, dongle: 'absent', storeOk: true, sessions: [] },
        ollama: { reachable: true, url: 'http://127.0.0.1:11434', model: 'm', modelInstalled: true, models: [], error: null },
        updatesSupported: true,
      }),
    );
    expect(tunerOnly.find((r) => r.label === 'TV tuners')?.hint).toContain('Reconnect');
  });

  it('builds a report with the rows and the last errors', () => {
    const rows = diagnosticsRows(input({ version: '0.2.1100' }));
    const report = diagnosticsReport(rows, ['Host status: timed out'], 1_700_000_000_000);
    expect(report).toContain('TheDorey diagnostics');
    expect(report).toContain('App version: [ok] 0.2.1100');
    expect(report).toContain('- Host status: timed out');
    expect(diagnosticsReport(rows, [], 0)).toContain('- none');
    const warned = diagnosticsReport(
      diagnosticsRows(
        input({
          native: true,
          version: '0.2.1100',
          ollama: {
            reachable: false,
            url: 'http://127.0.0.1:11434',
            model: 'qwen3.5',
            modelInstalled: false,
            models: [],
            error: 'connection refused',
          },
        }),
      ),
      [],
      0,
    );
    expect(warned).toContain('Start Ollama');
  });
});
