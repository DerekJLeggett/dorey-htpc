/**
 * URL resolution for the Tauri native shell.
 *
 * In the packaged desktop app the webview origin is `tauri://localhost`
 * (Linux) or similar pseudo-origins on other platforms, so the API base URLs
 * that `environment.ts` computes from `window.location` (`/api`,
 * `/client-api`, `tauri://localhost/api`, ...) cannot be fetched as-is.
 *
 * The native HTTP interceptor routes every Angular HttpClient request through
 * the CORS-free `tauri-plugin-http` fetch and resolves relative/pseudo-origin
 * URLs against the configured server URL:
 *
 *   1. localStorage `thedoreyServerUrl` (About → Connection, native only)
 *   2. the stored Client Host/IP when it is a *gateway* root (not a direct
 *      jar URL) — the LAN-discovery flow already stores those
 *
 * Everything here is pure so the matrix can be unit-tested without Angular.
 */

/** Storage key for the stack's gateway origin, e.g. `http://media-box`. */
export const SERVER_URL_STORAGE_KEY = 'thedoreyServerUrl';

/**
 * Last-resort anchor for relative API URLs in the native shell: the public
 * catalog API's host (Apache ingress fronts both /api and /client-api there,
 * so either prefix resolves). The Tauri build bakes absolute URLs, so this
 * only catches relative URLs computed at runtime (e.g. jar-relative playback
 * paths from legacy code paths).
 */
export const NATIVE_FALLBACK_SERVER_URL = 'https://thedorey.com';

/**
 * True when running inside the Tauri shell (desktop or mobile). Shared so
 * every URL-resolution entry point gates on the same condition.
 */
export function isNativeShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const PSEUDO_ORIGINS = ['tauri://localhost', 'https://tauri.localhost', 'http://tauri.localhost'];

/**
 * True when the URL has no origin and needs one resolved for native fetch:
 * root-relative (`/api`), path-relative (`api/x`, `./x`, `../x`) or empty.
 * Anything with a scheme (or protocol-relative `//host`) is not relative.
 */
export function isRelativeUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return true;
  }
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed);
}

/** True when the URL points at the webview's own pseudo-origin. */
export function isPseudoOriginUrl(rawUrl: string): boolean {
  const lower = rawUrl.trim().toLowerCase();
  return PSEUDO_ORIGINS.some((origin) => lower.startsWith(origin + '/'));
}

/** True when native fetch can use this URL unchanged (absolute, real host). */
export function isAbsoluteHttpUrl(rawUrl: string): boolean {
  return /^https?:\/\//i.test(rawUrl.trim());
}

/**
 * Normalize a user-entered server URL to a bare origin:
 *   `  HTTP://Minime/client-api/  ` -> `http://media-box`
 *   `http://box.lan/api`           -> `http://box.lan`
 * Empty input returns '' (caller decides what that means).
 */
export function normalizeServerUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

/**
 * Gateway fallback: when the stored Client Host/IP is a custom *gateway*
 * root (NOT a direct jar URL on :8080), its origin can serve as the server
 * URL — the Apache gateway fronts both /api and /client-api there.
 */
export function serverUrlFromStoredClientUrl(storedClientUrl: string): string {
  const normalized = storedClientUrl.trim().replace(/\/+$/, '').replace(/\/(client-)?api$/i, '');
  if (!normalized || !isAbsoluteHttpUrl(normalized)) {
    return '';
  }
  try {
    const parsed = new URL(normalized);
    // Port 8080 is the jar itself (jar-only /api, no /client-api, no /api
    // EPG proxy) — do not use it as the stack gateway.
    if (parsed.port === '8080') {
      return '';
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

/**
 * Read the configured server URL: explicit setting first, then the gateway
 * fallback derived from the stored Client Host/IP.
 */
export function configuredServerUrl(
  readValue: (key: string) => string | null,
): string {
  const explicit = normalizeServerUrl(readValue(SERVER_URL_STORAGE_KEY) ?? '');
  if (explicit) {
    return explicit;
  }
  return serverUrlFromStoredClientUrl(readValue('thedoreyclientUrl') ?? '');
}

/**
 * True when the shell has an explicit Server URL / gateway-style Client
 * Host/IP configured (i.e. something beyond the built-in public-API
 * fallback). Used by the About page to show the effective anchor.
 */
export function hasExplicitServerUrl(): boolean {
  return configuredServerUrl(readStorageValue) !== '';
}

/**
 * A fallback origin is usable when it is a real http(s) origin — not the
 * webview pseudo-origin (Windows shells serve the app from
 * `http://tauri.localhost`, which must never become an API host).
 */
function isUsableFallbackOrigin(origin: string): boolean {
  if (!isAbsoluteHttpUrl(origin)) {
    return false;
  }
  try {
    return new URL(origin).hostname.toLowerCase() !== 'tauri.localhost';
  } catch {
    return false;
  }
}

function readStorageValue(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * The webview's own origin when it is a real http(s) origin. The VNC tryout
 * container serves the app from the Apache gateway, so same-origin relative
 * URLs resolve against it without any configuration.
 */
function webviewFallbackOrigin(): string {
  try {
    const origin = `${window.location.protocol}//${window.location.host}`;
    return isUsableFallbackOrigin(origin) ? origin : '';
  } catch {
    return '';
  }
}

/**
 * Resolve a request URL for native fetch. Relative/pseudo-origin URLs are
 * anchored at `serverUrl`, falling back to `fallbackOrigin` (the webview's
 * real origin) when no server URL is configured. Returns null when the URL
 * still cannot be resolved — the caller turns that into a clear error
 * instead of a confusing DNS/tauri-scheme failure.
 */
export function resolveNativeRequestUrl(
  rawUrl: string,
  serverUrl: string,
  fallbackOrigin = '',
): string | null {
  if (isAbsoluteHttpUrl(rawUrl) && !isPseudoOriginUrl(rawUrl)) {
    return rawUrl.trim();
  }
  const base = serverUrl || (isUsableFallbackOrigin(fallbackOrigin) ? fallbackOrigin : '');
  if (!base) {
    return null;
  }
  let path: string;
  if (isPseudoOriginUrl(rawUrl)) {
    const lower = rawUrl.trim().toLowerCase();
    const origin = PSEUDO_ORIGINS.find((o) => lower.startsWith(o + '/'))!;
    path = rawUrl.trim().slice(origin.length); // keeps the leading slash
  } else if (isRelativeUrl(rawUrl)) {
    // Relative URL (root- or path-relative): anchor at the base root.
    const trimmed = rawUrl.trim();
    path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  } else {
    // Absolute URL to a real host but no serverUrl involved — pass through.
    return rawUrl.trim();
  }
  return `${base.replace(/\/+$/, '')}${path}`;
}

/**
 * Resolve a URL for a native fetch using everything the app knows, in order:
 * explicit Server URL → gateway-style Client Host/IP → the webview's own
 * origin. Shared by the HttpClient interceptor and NativeBridgeService so
 * every native HTTP path resolves URLs identically.
 */
export function resolveForNative(rawUrl: string): string | null {
  return resolveNativeRequestUrl(
    rawUrl,
    configuredServerUrl(readStorageValue) || NATIVE_FALLBACK_SERVER_URL,
    webviewFallbackOrigin(),
  );
}
