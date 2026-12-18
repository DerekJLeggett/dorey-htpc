import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserCapabilitiesService } from './browser-capabilities.service';

const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');

function setStorage(storage: unknown): void {
  Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  if (originalStorage) {
    Object.defineProperty(navigator, 'storage', originalStorage);
  } else {
    delete (navigator as unknown as { storage?: unknown }).storage;
  }
});

describe('BrowserCapabilitiesService', () => {
  it('formats storage usage and quota in the same unit', () => {
    const service = new BrowserCapabilitiesService();
    service.storageUsage.set({ usageBytes: 512 * 1024 ** 2, quotaBytes: 2 * 1024 ** 3 });
    expect(service.usageText()).toBe('512 MB of 2.0 GB available');

    service.storageUsage.set({ usageBytes: 1.2 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 });
    expect(service.usageText()).toBe('1.2 GB of 10.0 GB available');
  });

  it('says usage is unknown when storage has no quota', () => {
    const service = new BrowserCapabilitiesService();
    expect(service.usageText()).toBe('usage unknown');
    service.storageUsage.set({ usageBytes: 10, quotaBytes: 0 });
    expect(service.usageText()).toBe('usage unknown');
  });

  it('refreshes persistence and storage estimate from navigator.storage', async () => {
    setStorage({
      persisted: vi.fn().mockResolvedValue(true),
      estimate: vi.fn().mockResolvedValue({ usage: 100, quota: 1000 }),
    });
    const service = new BrowserCapabilitiesService();
    await service.refreshStorageStatus();
    expect(service.persisted()).toBe(true);
    expect(service.storageUsage()).toEqual({ usageBytes: 100, quotaBytes: 1000 });
  });

  it('uses a persistence override and survives storage API errors', async () => {
    const service = new BrowserCapabilitiesService();
    await service.refreshStorageStatus(true);
    expect(service.persisted()).toBe(true);

    setStorage({
      persisted: vi.fn().mockRejectedValue(new Error('blocked')),
      estimate: vi.fn().mockRejectedValue(new Error('blocked')),
    });
    const fresh = new BrowserCapabilitiesService();
    await fresh.refreshStorageStatus();
    expect(fresh.persisted()).toBe(false);
  });

  it('only prefers local work when the matching capability is present', () => {
    const service = new BrowserCapabilitiesService();
    expect(service.preferLocal('radioRecording')).toBe(service.radioRecording);
    expect(service.preferLocal('podcastCaching')).toBe(service.podcastCaching);
    expect(service.preferLocal('iptvRecording')).toBe(service.iptvRecording);
  });
});
