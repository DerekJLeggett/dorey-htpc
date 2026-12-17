import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  NATIVE_FALLBACK_SERVER_URL,
  SERVER_URL_STORAGE_KEY,
  configuredServerUrl,
  isAbsoluteHttpUrl,
  isNativeShell,
  isPseudoOriginUrl,
  isRelativeUrl,
  normalizeServerUrl,
  resolveNativeRequestUrl,
  serverUrlFromStoredClientUrl,
} from './native-http.util';

/**
 * Pure URL-resolution matrix for the native shell. No Angular: everything
 * under test takes its inputs explicitly (or a readValue callback), which
 * is why these can be exercised without TestBed.
 */
describe('native-http.util URL resolution', () => {
  describe('isNativeShell', () => {
    const KEY = '__TAURI_INTERNALS__' as never;

    beforeEach(() => {
      delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
    });
    afterEach(() => {
      delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
    });

    it('is false in a plain browser', () => {
      expect(isNativeShell()).toBe(false);
    });

    it('is true when the Tauri internals marker exists on window', () => {
      (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
      expect(isNativeShell()).toBe(true);
    });
  });

  describe('isRelativeUrl', () => {
    it('accepts empty, root-relative and path-relative shapes', () => {
      expect(isRelativeUrl('')).toBe(true);
      expect(isRelativeUrl('   ')).toBe(true);
      expect(isRelativeUrl('/api/key/read')).toBe(true);
      expect(isRelativeUrl('api/x')).toBe(true);
      expect(isRelativeUrl('./x')).toBe(true);
      expect(isRelativeUrl('../x')).toBe(true);
    });

    it('rejects absolute http(s), other schemes and protocol-relative URLs', () => {
      expect(isRelativeUrl('http://media-box/api')).toBe(false);
      expect(isRelativeUrl('https://media-box/api')).toBe(false);
      expect(isRelativeUrl('asset://localhost/%2Fhome')).toBe(false);
      expect(isRelativeUrl('mailto:someone@example.com')).toBe(false);
      expect(isRelativeUrl('//media-box/api')).toBe(false);
    });
  });

  describe('isPseudoOriginUrl', () => {
    it('matches the tauri pseudo-origins only', () => {
      expect(isPseudoOriginUrl('tauri://localhost/api')).toBe(true);
      expect(isPseudoOriginUrl('https://tauri.localhost/api')).toBe(true);
      expect(isPseudoOriginUrl('http://tauri.localhost/api')).toBe(true);
      expect(isPseudoOriginUrl('http://tauri.localhost.evil.dev/api')).toBe(false);
      expect(isPseudoOriginUrl('http://media-box/api')).toBe(false);
    });

    it('is case-insensitive', () => {
      expect(isPseudoOriginUrl('TAURI://LOCALHOST/api')).toBe(true);
    });
  });

  describe('isAbsoluteHttpUrl', () => {
    it('accepts only http/https shapes', () => {
      expect(isAbsoluteHttpUrl(' http://media-box ')).toBe(true);
      expect(isAbsoluteHttpUrl('https://thedorey.com/api')).toBe(true);
      expect(isAbsoluteHttpUrl('ftp://host')).toBe(false);
      expect(isAbsoluteHttpUrl('/api')).toBe(false);
      expect(isAbsoluteHttpUrl('')).toBe(false);
    });
  });

  describe('normalizeServerUrl', () => {
    it('trims to a bare origin and lowercases the host (userinfo is dropped, as URL.host does)', () => {
      expect(normalizeServerUrl('  HTTP://Minime/client-api/  ')).toBe('http://media-box');
      expect(normalizeServerUrl('http://box.lan/api')).toBe('http://box.lan');
      // URL.host deliberately strips userinfo; credentials in a server URL
      // are not supported and must not silently become the anchor.
      expect(normalizeServerUrl('https://user:pw@Host.lan:8443/x')).toBe(
        'https://host.lan:8443',
      );
    });

    it('returns empty for garbage, non-http schemes and empty input', () => {
      expect(normalizeServerUrl('')).toBe('');
      expect(normalizeServerUrl('   ')).toBe('');
      expect(normalizeServerUrl('not a url')).toBe('');
      expect(normalizeServerUrl('ftp://media-box')).toBe('');
      expect(normalizeServerUrl('asset://localhost')).toBe('');
    });
  });

  describe('serverUrlFromStoredClientUrl', () => {
    it('maps a gateway-style client URL to its origin', () => {
      expect(serverUrlFromStoredClientUrl('http://media-box/client-api/')).toBe('http://media-box');
      expect(serverUrlFromStoredClientUrl('http://media-box/api')).toBe('http://media-box');
      expect(serverUrlFromStoredClientUrl('http://media-box')).toBe('http://media-box');
    });

    it('strips the api suffix case-insensitively and keeps ports other than 8080', () => {
      expect(serverUrlFromStoredClientUrl('http://Minime:8443/CLIENT-API')).toBe(
        'http://media-box:8443',
      );
    });

    it('refuses a direct jar URL on :8080 (it fronts neither /client-api nor the EPG proxy)', () => {
      expect(serverUrlFromStoredClientUrl('http://media-box:8080/api')).toBe('');
      expect(serverUrlFromStoredClientUrl('http://media-box:8080/client-api')).toBe('');
      expect(serverUrlFromStoredClientUrl('http://media-box:8080')).toBe('');
    });

    it('returns empty for non-http input', () => {
      expect(serverUrlFromStoredClientUrl('tauri://localhost/api')).toBe('');
      expect(serverUrlFromStoredClientUrl('')).toBe('');
    });
  });

  describe('configuredServerUrl', () => {
    function reader(values: Record<string, string | null>) {
      return (key: string) => (key in values ? values[key] : null);
    }

    it('prefers the explicit Server URL setting', () => {
      expect(
        configuredServerUrl(
          reader({
            [SERVER_URL_STORAGE_KEY]: 'http://explicit.lan',
            thedoreyclientUrl: 'http://gateway.lan/client-api',
          }),
        ),
      ).toBe('http://explicit.lan');
    });

    it('falls back to a gateway-style Client Host/IP', () => {
      expect(
        configuredServerUrl(
          reader({ [SERVER_URL_STORAGE_KEY]: null, thedoreyclientUrl: 'http://gateway.lan/api' }),
        ),
      ).toBe('http://gateway.lan');
    });

    it('ignores a jar-style Client Host/IP (:8080) even as fallback', () => {
      expect(
        configuredServerUrl(reader({ thedoreyclientUrl: 'http://127.0.0.1:8080/client-api' })),
      ).toBe('');
    });

    it('returns empty when nothing is configured (caller may use the public fallback)', () => {
      expect(configuredServerUrl(reader({}))).toBe('');
      expect(NATIVE_FALLBACK_SERVER_URL.startsWith('https://')).toBe(true);
    });
  });

  describe('resolveNativeRequestUrl', () => {
    it('passes absolute, real-host URLs through untouched', () => {
      expect(resolveNativeRequestUrl('https://thedorey.com/api/x', 'http://media-box')).toBe(
        'https://thedorey.com/api/x',
      );
    });

    it('anchors root-relative URLs at the server URL', () => {
      expect(resolveNativeRequestUrl('/api/key/read', 'http://media-box')).toBe(
        'http://media-box/api/key/read',
      );
      expect(resolveNativeRequestUrl('api/x', 'http://media-box')).toBe('http://media-box/api/x');
    });

    it('strips the tauri pseudo-origin and re-anchors at the server URL', () => {
      expect(resolveNativeRequestUrl('tauri://localhost/api', 'http://media-box')).toBe(
        'http://media-box/api',
      );
      expect(resolveNativeRequestUrl('https://tauri.localhost/api/x/', 'http://media-box')).toBe(
        'http://media-box/api/x/',
      );
    });

    it('falls back to the webview origin when no server URL is configured', () => {
      expect(resolveNativeRequestUrl('/api/x', '', 'http://gateway.lan')).toBe(
        'http://gateway.lan/api/x',
      );
    });

    it('never uses the webview origin when it is the tauri pseudo-origin (Windows shell)', () => {
      expect(resolveNativeRequestUrl('/api/x', '', 'http://tauri.localhost')).toBeNull();
      expect(resolveNativeRequestUrl('/api/x', '', '')).toBeNull();
    });

    it('prefers the server URL over the webview fallback origin', () => {
      expect(
        resolveNativeRequestUrl('/api/x', 'http://media-box', 'http://gateway.lan'),
      ).toBe('http://media-box/api/x');
    });

    it('resolves an absolute real-host URL even without any server configured', () => {
      expect(resolveNativeRequestUrl('https://cdn.example/x', '')).toBe('https://cdn.example/x');
    });
  });
});
