/**
 * Lightweight platform probe for gating desktop-only shell features
 * (autostart, ffmpeg via the shell plugin, tuner admin, auto-update).
 *
 * Tauri v1 injected `window.__TAURI_PLATFORM__`; the v2 runtime does not —
 * it only injects `__TAURI_INTERNALS__` (whose metadata carries window/
 * webview labels, not the OS). So when the v1 global is absent we detect
 * the OS from the webview user agent, but ONLY inside a Tauri shell: in a
 * plain browser this returns null so every desktop-gated feature stays off.
 */
export interface PlatformInfo {
  type: 'linux' | 'macos' | 'windows' | 'android' | 'ios' | string;
  [key: string]: unknown;
}

export function getPlatformInfo(): PlatformInfo | null {
  if (typeof window === 'undefined') {
    return null;
  }
  // Explicit injection wins (Tauri v1 runtime, and the unit-test hook).
  const injected = (window as unknown as { __TAURI_PLATFORM__?: PlatformInfo })
    .__TAURI_PLATFORM__;
  if (injected) {
    return injected;
  }
  // No shell → no platform info (plain browser must stay 'unsupported').
  if (!('__TAURI_INTERNALS__' in window)) {
    return null;
  }
  const ua = navigator?.userAgent ?? '';
  // Mobile first: Android UAs contain "Linux", and iPadOS presents as
  // "Macintosh" in desktop-site mode (mobile Tauri shells are Android-only
  // today, so the iOS branch is belt-and-braces).
  if (/Android/i.test(ua)) {
    return { type: 'android' };
  }
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return { type: 'ios' };
  }
  if (/Windows/i.test(ua)) {
    return { type: 'windows' };
  }
  if (/Macintosh|Mac OS X/i.test(ua)) {
    return { type: 'macos' };
  }
  if (/Linux|X11/i.test(ua)) {
    return { type: 'linux' };
  }
  return null;
}

/** True inside a Tauri *desktop* shell (not the Android/iOS shells). */
export function isDesktopShell(): boolean {
  // A LAN client is a BROWSER on another device, and the UA it sends describes
  // that device, not the shell that answers every command. Reading it here
  // made a phone's Android UA (which the gateway serves fine) claim this page
  // was the Android APP: isDesktop went false, and the web app's whole data
  // boot stalled — measured on media-box 2026-11-13, an Android UA got 3 IPC
  // calls and "0 channels" where the same 412px viewport with a desktop UA
  // got 206 calls and 227 channels. Every desktop LAN tab already took this
  // branch (its UA reads Linux/Windows), so a phone now gets the same one.
  if (isLanClient()) {
    return true;
  }
  const p = getPlatformInfo();
  if (!p) {
    return false;
  }
  return p.type === 'linux' || p.type === 'macos' || p.type === 'windows';
}

/**
 * True when this page is served by the LAN gateway: the browser shim fakes
 * `__TAURI_INTERNALS__`, so isDesktopShell() alone cannot tell a LAN tab
 * from the real desktop shell. Features that act on the HOST machine (the
 * app updater — the gateway refuses those commands with 403) must gate on
 * this too. The marker is set by lan_shim.js before any app code runs.
 */
export function isLanClient(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  return (window as unknown as { __LAN_GATEWAY__?: boolean }).__LAN_GATEWAY__ === true;
}

/**
 * Is this page the box's OWN screen, painted by a browser?
 *
 * The browser kiosk (`scripts/thedorey-kiosk-browser`) paints this gateway on
 * `127.0.0.1`, so it carries the LAN marker like any LAN tab and only the
 * HOSTNAME tells them apart (the same rule the voice assistant arms itself
 * with). It is also the one shape where a link must not become a browser
 * window: `cage` displays one window at a time and cannot cycle them, so a
 * second Chromium window takes the app away with no way back (bench media-box
 * 2026-11-16 — an RSS article opened and the app was gone).
 */
export function isKioskScreen(hostname: string, lanClient: boolean): boolean {
  return (
    lanClient && (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1')
  );
}

/** `isKioskScreen` for the page this code is running on. */
export function isBrowserKiosk(): boolean {
  if (typeof window === 'undefined' || !isLanClient()) {
    return false;
  }
  return isKioskScreen(window.location.hostname, true);
}
