import { isDesktopShell, isKioskScreen, isLanClient } from './platform-info';

/**
 * The LAN browser shim (lan_shim.js) fakes `__TAURI_INTERNALS__`, which makes
 * isDesktopShell() true on a LAN tab — the exact ambiguity that made the app
 * updater fire plugin:updater|check at the gateway (403 by design). The
 * shim also sets an explicit __LAN_GATEWAY__ marker; these tests pin both
 * sides of that distinction.
 */
describe('platform-info LAN detection', () => {
  const w = window as unknown as Record<string, unknown>;
  let originalUa: string | undefined;

  beforeEach(() => {
    originalUa = navigator.userAgent;
    // Spec files may share the jsdom window — start from a clean slate
    // (the shim spec legitimately leaves the marker behind when it runs
    // first).
    delete w['__LAN_GATEWAY__'];
  });

  afterEach(() => {
    delete w['__LAN_GATEWAY__'];
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUa,
      configurable: true,
    });
  });

  it('isLanClient is true only when the gateway marker is set', () => {
    expect(isLanClient()).toBe(false);
    w['__LAN_GATEWAY__'] = true;
    expect(isLanClient()).toBe(true);
    // Truthy-but-wrong shape stays false (the shim sets a real boolean).
    w['__LAN_GATEWAY__'] = 'yes';
    expect(isLanClient()).toBe(false);
    delete w['__LAN_GATEWAY__'];
  });

  it('a LAN client that fakes the shell is still reported as LAN', () => {
    // Shim setup: faked internals + a Linux UA (WebKitGTK) — without the
    // marker this exact combination reads as a Linux desktop shell.
    w['__LAN_GATEWAY__'] = true;
    w['__TAURI_INTERNALS__'] = {};
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/115.0',
      configurable: true,
    });
    expect(isDesktopShell()).toBe(true);
    expect(isLanClient()).toBe(true);
  });

  it('the box\u2019s own screen is the only page that needs the in-app viewer', () => {
    // A phone or a laptop on the LAN has tabs and a real browser, so a link
    // there can open a window. The browser kiosk cannot: `cage` shows one
    // window at a time and cannot cycle them, so a second Chromium window
    // takes the app away for good (bench media-box 2026-11-16).
    expect(isKioskScreen('127.0.0.1', true)).toBe(true);
    expect(isKioskScreen('localhost', true)).toBe(true);
    expect(isKioskScreen('::1', true)).toBe(true);
    expect(isKioskScreen('192.0.2.190', true)).toBe(false);
    // Loopback WITHOUT the gateway marker is the dev server, not a kiosk.
    expect(isKioskScreen('127.0.0.1', false)).toBe(false);
  });

  it('a phone LAN tab is a desktop shell, whatever the phone says it is', () => {
    // The gateway serves the HOST's bundle and runs every command itself, so
    // the client's UA says nothing about the shell. Reading it made an Android
    // phone report the Android APP: isDesktop went false and the data boot
    // stalled (bench 2026-11-13: 3 IPC calls and "0 channels" on an Android UA
    // against 206 calls and 227 channels from the same viewport with a desktop
    // UA). The Android APP shell — no gateway marker — must still say android.
    w['__LAN_GATEWAY__'] = true;
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'android' };
    expect(isDesktopShell()).toBe(true);

    delete w['__LAN_GATEWAY__'];
    expect(isDesktopShell()).toBe(false);
  });
});
