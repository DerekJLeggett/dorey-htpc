/**
 * hls.js loader that routes http(s) media requests through the Tauri shell's
 * Rust http plugin (CORS-free) instead of the webview's XHR.
 *
 * IPTV/radio CDNs overwhelmingly skip CORS headers, which makes plain hls.js
 * playback impossible from the `tauri://localhost` webview origin even
 * though the same stream plays fine in a normal browser tab. Swapping in
 * this loader gives the desktop app the "proxy media through Rust"
 * behavior without any server: the Rust http plugin fetches the bytes and
 * hands them to the webview, exactly like NativeBridgeService.fetch does
 * for the recorder/parsers.
 *
 * Asset-protocol URLs are NOT fetchable by plugin-http: `asset://localhost/…`
 * is a custom scheme it does not speak, and the WebView2 twin
 * `http://asset.localhost/…` (Windows) is http only in TEXT — the plugin's
 * Rust client would DNS-resolve the fake host and fail, while the webview's
 * own protocol handler serves the file. Both shapes therefore ride the
 * webview's native XHR (this is how OTA playback worked before the loader
 * existed), as do `blob:`/`data:` sources. In a plain browser
 * `nativeHlsConfig()` returns {} — hls.js's stock XHR loader stays active
 * (direct-to-3rd-party, CORS applies). Wired up inside the Tauri shell only.
 */

import type {
  HlsConfig,
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  LoaderResponse,
  LoaderStats,
  NullableNetworkDetails,
} from 'hls.js';

import { isAssetProtocolUrl } from './hls-fragment-anchor.util';
import { isLanClient } from './platform-info';

/** True inside the Tauri shell (shared predicate with native-http.util). */
function isNativeShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** True when the Tauri http plugin can fetch the URL (http/https only). */
export function pluginHttpCanFetch(url: string): boolean {
  const trimmed = url.trim();
  if (isAssetProtocolUrl(trimmed)) {
    return false; // served by the webview's asset handler, not by the plugin
  }
  return /^https?:/i.test(trimmed);
}

/**
 * The hls.js config fragment to merge into `new Hls(...)`. Empty in a plain
 * browser (stock loaders, direct fetch); populated in the desktop shell.
 *
 * A LAN TAB deliberately gets the empty fragment too, even though the shim
 * fakes `__TAURI_INTERNALS__`. The plugin loader would fetch every playlist
 * and segment over `plugin:http|fetch_read_body` — one IPC round trip per ~4 KB
 * chunk, measured on the bench at ~86 KB/s (a 6.7 MB TS segment: 1,638 reads,
 * 77 s), which no live channel survives. The shim already rewrites a
 * cross-origin fetch/XHR into `/__lan/proxy?url=…`, where the gateway streams
 * the whole body in ONE response (and rewrites playlist children to absolute
 * proxied URIs), so the stock loaders are both faster and the documented
 * host-side identity behaviour on the LAN.
 */
export async function nativeHlsConfig(): Promise<Partial<HlsConfig>> {
  if (!isNativeShell() || isLanClient()) {
    return {};
  }
  try {
    await import('@tauri-apps/plugin-http');
  } catch {
    return {}; // http plugin unavailable — degrade to stock loaders
  }
  return {
    loader: TauriHttpLoader as unknown as HlsConfig['loader'],
  };
}

function freshStats(): LoaderStats {
  const now = 0;
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: now, first: now, end: now },
    parsing: { start: now, end: now },
    buffering: { start: now, first: now, end: now },
  };
}

/** Range header for a loader context, or '' when the context has no range. */
function rangeHeader(context: { rangeStart?: number; rangeEnd?: number }): string {
  return context.rangeEnd
    ? `bytes=${context.rangeStart ?? 0}-${context.rangeEnd - 1}`
    : '';
}

/**
 * Loader implementation. http(s) goes over the plugin's WHATWG fetch
 * (CORS-free); every other scheme goes over webview XHR. hls.js drives:
 * load() → onSuccess/onError, and abort()/destroy() may fire any time.
 */
export class TauriHttpLoader<T extends LoaderContext> implements Loader<T> {
  context: T | null = null;
  stats: LoaderStats = freshStats();
  private controller: AbortController | null = null;
  private xhr: XMLHttpRequest | null = null;

  load(context: T, config: LoaderConfiguration, callbacks: LoaderCallbacks<T>): void {
    this.context = context;
    if (!pluginHttpCanFetch(context.url)) {
      this.loadViaXhr(context, callbacks);
      return;
    }
    void this.loadViaTauriFetch(context, config, callbacks);
  }

  private async loadViaTauriFetch(
    context: T,
    _config: LoaderConfiguration,
    callbacks: LoaderCallbacks<T>,
  ): Promise<void> {
    this.stats = freshStats();
    this.stats.loading.start = performance.now();
    this.controller = new AbortController();
    const controller = this.controller;
    try {
      const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
      const headers: Record<string, string> = {};
      const range = rangeHeader(context);
      if (range) { headers['Range'] = range; }
      const resp = await tauriFetch(context.url, {
        method: 'GET',
        signal: controller.signal,
        headers,
      });
      if (controller.signal.aborted) { return; }
      if (!resp.ok) {
        this.stats.loading.end = performance.now();
        callbacks.onError(
          { code: resp.status, text: resp.statusText || 'HTTP error' },
          context,
          resp as NullableNetworkDetails,
          this.stats,
        );
        return;
      }
      const buf = await resp.arrayBuffer();
      if (controller.signal.aborted) { return; }
      this.stats.loading.first = performance.now();
      this.stats.loading.end = performance.now();
      this.stats.loaded = this.stats.total = buf.byteLength;
      const data: string | ArrayBuffer = context.responseType === 'arraybuffer'
        ? buf
        : new TextDecoder('utf-8').decode(new Uint8Array(buf));
      const response: LoaderResponse = { url: resp.url || context.url, data };
      callbacks.onSuccess(response, this.stats, context, resp as NullableNetworkDetails);
    } catch (err: any) {
      if (controller.signal.aborted || err?.name === 'AbortError') { return; }
      callbacks.onError(
        { code: 0, text: String(err?.message ?? err) },
        context,
        null,
        this.stats,
      );
    }
  }

  /**
   * XHR path for the webview-served URLs (asset-protocol tuner playlists in
   * either platform shape, blob:, data:). The webview resolves these
   * natively; no CORS applies to same-shell custom schemes. Status 0 with a
   * non-empty body counts as success — some custom-scheme handlers report no
   * HTTP status.
   */
  private loadViaXhr(context: T, callbacks: LoaderCallbacks<T>): void {
    this.stats = freshStats();
    this.stats.loading.start = performance.now();
    const xhr = new XMLHttpRequest();
    this.xhr = xhr;
    xhr.open('GET', context.url, true);
    xhr.responseType = context.responseType === 'arraybuffer' ? 'arraybuffer' : 'text';
    const range = rangeHeader(context);
    if (range) {
      try { xhr.setRequestHeader('Range', range); } catch { /* scheme may forbid it */ }
    }
    const finish = (ok: boolean, code: number, text: string) => {
      if (this.stats.aborted) { return; }
      this.stats.loading.end = performance.now();
      const body = context.responseType === 'arraybuffer' ? xhr.response : xhr.responseText;
      const size = body instanceof ArrayBuffer ? body.byteLength : (body?.length ?? 0);
      if (ok || (code === 0 && size > 0)) {
        this.stats.loading.first = this.stats.loading.first || performance.now();
        this.stats.loaded = this.stats.total = size;
        callbacks.onSuccess(
          { url: context.url, data: body as string | ArrayBuffer },
          this.stats,
          context,
          xhr as unknown as NullableNetworkDetails,
        );
      } else {
        callbacks.onError({ code, text }, context, xhr as unknown as NullableNetworkDetails, this.stats);
      }
    };
    xhr.onload = () => finish(xhr.status >= 200 && xhr.status < 300, xhr.status, xhr.statusText || 'HTTP error');
    xhr.onerror = () => finish(false, 0, 'network error');
    xhr.onabort = () => { /* stats.aborted already set by abort() */ };
    xhr.send();
  }

  abort(): void {
    this.stats.aborted = true;
    this.controller?.abort();
    try { this.xhr?.abort(); } catch { /* already done */ }
  }

  destroy(): void {
    this.abort();
    this.controller = null;
    this.xhr = null;
    this.context = null;
  }
}
