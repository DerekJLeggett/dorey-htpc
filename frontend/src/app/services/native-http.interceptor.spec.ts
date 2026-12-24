import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpClient, provideHttpClient, withInterceptors, withXhr } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { lastValueFrom } from 'rxjs';

import { nativeHttpInterceptor } from './native-http.interceptor';

const pluginFetch = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: pluginFetch,
}));

/** Minimal Response stand-in: only the members the interceptor consumes. */
function fakeJsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    url: '',
    headers: { forEach: (cb: (v: string, k: string) => void) => cb('application/json', 'content-type') },
    text: async () => JSON.stringify(body),
  };
}

describe('nativeHttpInterceptor', () => {
  let http: HttpClient;

  beforeEach(async () => {
    // Turn the "native shell" on: the interceptor routes to plugin:http only
    // when __TAURI_INTERNALS__ exists (desktop webview AND the LAN shim).
    (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
    await TestBed.configureTestingModule({
      providers: [provideHttpClient(withXhr(), withInterceptors([nativeHttpInterceptor]))],
    }).compileComponents();
    http = TestBed.inject(HttpClient);
    pluginFetch.mockReset();
    pluginFetch.mockResolvedValue(fakeJsonResponse({ ok: true }));
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
  });

  it('forwards HttpParams to the plugin fetch (podcast pagination fix)', async () => {
    // AWAIT the request, do not just subscribe: the interceptor's work is an
    // async chain behind the observable, so a test that ends at `subscribe()`
    // leaves it running into the NEXT test — where `pluginFetch` has been
    // reset and the leak lands in `calls[0]` as somebody else's URL (bench
    // 2026-11-11: the parameter-less test failed intermittently under load
    // with the pagination URL in slot 0).
    await lastValueFrom(
      http.get('/api/podcasts/top', { params: { page: '1', size: '50' } }),
    );

    expect(pluginFetch).toHaveBeenCalledTimes(1);
    const [url] = pluginFetch.mock.calls[0] as [string];
    expect(String(url)).toContain('/api/podcasts/top');
    expect(String(url)).toContain('page=1');
    expect(String(url)).toContain('size=50');
  });

  it('resolves relative URLs against the server URL with the query intact', async () => {
    localStorage.setItem('thedoreyServerUrl', 'http://media-box');
    try {
      await lastValueFrom(http.get('/api/podcasts/recent', { params: { page: '3' } }));

      expect(pluginFetch).toHaveBeenCalledTimes(1);
      const [url] = pluginFetch.mock.calls[0] as [string];
      expect(String(url)).toBe('http://media-box/api/podcasts/recent?page=3');
    } finally {
      localStorage.removeItem('thedoreyServerUrl');
    }
  });

  it('leaves parameter-less requests unchanged', async () => {
    await lastValueFrom(http.get('/api/podcasts/categories'));

    expect(pluginFetch).toHaveBeenCalledTimes(1);
    const [url] = pluginFetch.mock.calls[0] as [string];
    expect(String(url)).toContain('/api/podcasts/categories');
    expect(String(url)).not.toContain('?');
  });
});
