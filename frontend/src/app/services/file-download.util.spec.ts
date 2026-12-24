import { afterEach, describe, expect, it, vi } from 'vitest';

import { downloadBlob, downloadJson, downloadText, fileNameStamp } from './file-download.util';

describe('file-download.util', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('builds a file-safe UTC stamp', () => {
    expect(fileNameStamp(new Date('2026-12-24T08:15:59Z'))).toBe('2026-12-24-08-15');
  });

  it('clicks a hidden anchor and revokes the URL after the save starts', () => {
    vi.useFakeTimers();
    const anchor = {
      href: '',
      download: '',
      rel: '',
      style: {} as Record<string, string>,
      click: vi.fn(),
      remove: vi.fn(),
    };
    const appendChild = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:test');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('document', {
      createElement: vi.fn(() => anchor),
      body: { appendChild },
    });
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });

    expect(downloadBlob(new Blob(['x']), 'report.txt')).toBe(true);

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(anchor.href).toBe('blob:test');
    expect(anchor.download).toBe('report.txt');
    expect(anchor.rel).toBe('noopener');
    expect(anchor.style['display']).toBe('none');
    expect(appendChild).toHaveBeenCalledWith(anchor);
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(anchor.remove).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test');
  });

  it('returns false when downloads are not available', () => {
    vi.stubGlobal('document', undefined);
    expect(downloadText('hello', 'a.txt')).toBe(false);
  });

  it('wraps JSON with the application/json type', () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:json');
    const anchor = {
      href: '',
      download: '',
      rel: '',
      style: {} as Record<string, string>,
      click: vi.fn(),
      remove: vi.fn(),
    };
    vi.stubGlobal('document', {
      createElement: vi.fn(() => anchor),
      body: { appendChild: vi.fn() },
    });
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });

    expect(downloadJson({ a: 1 }, 'backup.json')).toBe(true);
    const blob = createObjectURL.mock.calls[0][0];
    expect(blob.type).toBe('application/json');
    expect(anchor.download).toBe('backup.json');
  });
});
