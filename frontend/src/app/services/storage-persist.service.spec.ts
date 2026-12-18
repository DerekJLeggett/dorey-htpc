import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoragePersistService } from './storage-persist.service';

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

describe('StoragePersistService', () => {
  it('returns true without requesting when storage is already persisted', async () => {
    const persisted = vi.fn().mockResolvedValue(true);
    const persist = vi.fn();
    setStorage({ persisted, persist });
    const service = new StoragePersistService();
    expect(await service.requestOnce()).toBe(true);
    expect(persist).not.toHaveBeenCalled();
    expect(await service.requestOnce()).toBe(true);
    expect(persisted).toHaveBeenCalledTimes(1);
  });

  it('asks for persistence once and remembers a grant', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    setStorage({
      persisted: vi.fn().mockResolvedValue(false),
      persist,
    });
    const service = new StoragePersistService();
    expect(await service.requestOnce()).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(await service.requestOnce()).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('retries after a denial and survives a missing or failing API', async () => {
    const persist = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    setStorage({
      persisted: vi.fn().mockResolvedValue(false),
      persist,
    });
    const service = new StoragePersistService();
    expect(await service.requestOnce()).toBe(false);
    expect(await service.requestOnce()).toBe(true);
    expect(persist).toHaveBeenCalledTimes(2);

    setStorage({});
    expect(await new StoragePersistService().requestOnce()).toBe(false);

    setStorage({
      persisted: vi.fn().mockRejectedValue(new Error('nope')),
      persist: vi.fn(),
    });
    expect(await new StoragePersistService().requestOnce()).toBe(false);
  });
});
