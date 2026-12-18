import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import { AppUpdateService } from './app-update.service';

/**
 * The LAN gateway refuses updater commands with 403 (DENIED_PREFIXES), and
 * the shim fakes __TAURI_INTERNALS__ so the service used to think it was the
 * desktop shell and fire plugin:updater|check anyway — three console 403s
 * per session. These tests pin the LAN gating.
 */
describe('AppUpdateService on the LAN gateway', () => {
  const w = window as unknown as Record<string, unknown>;
  let originalUa: string | undefined;

  beforeEach(() => {
    originalUa = navigator.userAgent;
    // LAN tab setup: gateway marker + faked shell + Linux UA — the exact
    // combination that used to pass isDesktopShell() and reach the gateway.
    w['__LAN_GATEWAY__'] = true;
    w['__TAURI_INTERNALS__'] = {};
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/115.0',
      configurable: true,
    });
  });

  afterEach(() => {
    delete w['__LAN_GATEWAY__'];
    delete w['__TAURI_INTERNALS__'];
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUa,
      configurable: true,
    });
  });

  it('starts unsupported and never asks the gateway for updates', async () => {
    const service = TestBed.inject(AppUpdateService);
    expect(service.state().phase).toBe('unsupported');

    // Must be a no-op: no state change, no busy flag, no plugin:updater
    // invoke (which the gateway would answer 403).
    await service.checkNow();
    expect(service.state().phase).toBe('unsupported');
    expect(service.busy()).toBe(false);
  });

  it('checkAtStartup never arms the delayed check', () => {
    const service = TestBed.inject(AppUpdateService);
    service.checkAtStartup();
    // The delayed check (12 s) would flip the phase away from unsupported;
    // give the gate a chance to prove it did nothing.
    expect(service.state().phase).toBe('unsupported');
  });
});

/**
 * About's optional automatic check: it is on by default, an off choice is
 * remembered across launches, and an off choice stops the startup timer from
 * arming (manual Check for updates still works).
 */
describe('AppUpdateService automatic update check toggle', () => {
  const w = window as unknown as Record<string, unknown>;
  let originalUa: string | undefined;

  beforeEach(() => {
    originalUa = navigator.userAgent;
    localStorage.clear();
    w['__TAURI_INTERNALS__'] = {};
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/115.0',
      configurable: true,
    });
  });

  afterEach(() => {
    localStorage.clear();
    delete w['__TAURI_INTERNALS__'];
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUa,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it('is on by default in the desktop shell', () => {
    const service = TestBed.inject(AppUpdateService);
    expect(service.state().phase).toBe('idle');
    expect(service.autoCheck()).toBe(true);
  });

  it('remembers an off choice across launches', () => {
    const first = TestBed.inject(AppUpdateService);
    first.setAutoCheck(false);
    expect(first.autoCheck()).toBe(false);
    expect(localStorage.getItem(AppUpdateService.AUTO_CHECK_KEY)).toBe('0');

    // A fresh service (next launch) reads the stored choice back.
    TestBed.resetTestingModule();
    const second = TestBed.inject(AppUpdateService);
    expect(second.autoCheck()).toBe(false);
  });

  it('does not arm the startup timer when the check is off', () => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const service = TestBed.inject(AppUpdateService);
    service.setAutoCheck(false);
    timer.mockClear();
    service.checkAtStartup();
    expect(timer).not.toHaveBeenCalled();
  });
});
