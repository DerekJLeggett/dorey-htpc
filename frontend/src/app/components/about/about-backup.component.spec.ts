import '@angular/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { AboutBackupComponent } from './about-backup.component';
import { NativeBridgeService } from '../../services/native-bridge.service';

const backupFile = (tables: Record<string, unknown[]>) => ({
  format: 'thedorey-backup',
  version: 1,
  tables,
});

const picked = (name: string, text: string) => {
  const input = document.createElement('input');
  input.type = 'file';
  const file = new File([text], name, { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: async () => text });
  Object.defineProperty(input, 'files', { value: [file] });
  return { target: input } as unknown as Event;
};

describe('AboutBackupComponent', () => {
  let bridge: {
    isNative: boolean;
    backupCreate: ReturnType<typeof vi.fn>;
    backupRestore: ReturnType<typeof vi.fn>;
  };
  let anchor: HTMLAnchorElement;
  let createObjectURL: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    createObjectURL = vi.fn(() => 'blob:backup');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string, options?: ElementCreationOptions) => {
      const element = createElement(tag, options);
      if (tag === 'a') {
        anchor = element as HTMLAnchorElement;
        vi.spyOn(element, 'click').mockImplementation(() => undefined);
      }
      return element;
    });
    bridge = {
      isNative: true,
      backupCreate: vi.fn().mockResolvedValue(
        backupFile({ profiles: [{}, {}], favorites: [{}] }),
      ),
      backupRestore: vi.fn().mockResolvedValue({
        profiles: 2,
        favorites: 1,
        subscriptions: 0,
        schedules: 0,
        seriesRules: 0,
        recordings: 0,
        settings: 0,
      }),
    };
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function makeComponent() {
    await TestBed.configureTestingModule({
      imports: [AboutBackupComponent],
      providers: [{ provide: NativeBridgeService, useValue: bridge }],
    }).compileComponents();
    return TestBed.createComponent(AboutBackupComponent).componentInstance;
  }

  it('downloads a backup with a stamp, counts and notice', async () => {
    const component = await makeComponent();
    await component.downloadBackup();
    expect(bridge.backupCreate).toHaveBeenCalledTimes(1);
    expect(anchor.download).toMatch(/^thedorey-backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.json$/);
    expect(component.backupNotice()).toContain('2 profiles, 1 favorite');
    expect(component.backupError()).toBeNull();
  });

  it('does not download when no box answers', async () => {
    bridge.backupCreate.mockResolvedValue(null);
    const component = await makeComponent();
    await component.downloadBackup();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(component.backupError()).toContain('not connected to a box');
  });

  it('reads a picked backup, confirms once, then restores', async () => {
    const component = await makeComponent();
    const data = JSON.stringify(backupFile({ profiles: [{}, {}], favorites: [{}] }));
    await component.pickBackup(picked('box.json', data));
    expect(component.pendingBackup()).toMatchObject({ name: 'box.json', data });
    expect(component.backupError()).toBeNull();

    await component.restoreBackup();
    expect(bridge.backupRestore).toHaveBeenCalledWith(data);
    expect(component.pendingBackup()).toBeNull();
    expect(component.backupNotice()).toContain('Restored 2 profiles, 1 favorite');
  });

  it('rejects a file that is not a TheDorey backup or not JSON', async () => {
    const component = await makeComponent();
    await component.pickBackup(picked('other.json', JSON.stringify({ format: 'other' })));
    expect(component.pendingBackup()).toBeNull();
    expect(component.backupError()).toBe('That file is not a TheDorey backup.');

    await component.pickBackup(picked('broken.json', '{not json'));
    expect(component.pendingBackup()).toBeNull();
    expect(component.backupError()).toBe('That file could not be read as JSON.');
  });

  it('cancels a picked restore and reports a failed restore', async () => {
    const component = await makeComponent();
    await component.pickBackup(picked('box.json', JSON.stringify(backupFile({ favorites: [{}] }))));
    component.cancelBackupRestore();
    expect(component.pendingBackup()).toBeNull();

    bridge.backupRestore.mockRejectedValue(new Error('bad row'));
    await component.pickBackup(picked('box.json', JSON.stringify(backupFile({ favorites: [{}] }))));
    await component.restoreBackup();
    expect(component.backupError()).toContain('restore failed and nothing was changed');
    expect(component.pendingBackup()).not.toBeNull();
  });
});
