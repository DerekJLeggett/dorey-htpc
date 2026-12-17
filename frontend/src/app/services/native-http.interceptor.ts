import {
  HttpErrorResponse,
  HttpEvent,
  HttpHandlerFn,
  HttpInterceptorFn,
  HttpHeaders,
  HttpRequest,
  HttpResponse,
} from '@angular/common/http';
import { HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';

import { isNativeShell, resolveForNative } from './native-http.util';

/**
 * Routes HttpClient traffic through the Tauri http plugin when running in the
 * native shell (`window.__TAURI_INTERNALS__`), and nowhere else:
 *
 *  - Plain browsers are passed straight through to `next(req)`; the plugin
 *    module is a dynamic import, so it is not even present in web bundles.
 *  - In the shell, the webview origin is a pseudo-origin (`tauri://localhost`
 *    on Linux), so same-origin-relative API URLs (`/api`, `/client-api`) and
 *    the pseudo-origin URLs baked into environment.ts are resolved against:
 *    the Server URL setting (About → Connection) → a stored gateway-style
 *    Client Host/IP → the webview's own origin when it is real http(s)
 *    (the VNC container serves the app from the Apache gateway).
 *  - The plugin's fetch is CORS-free (reqwest in the Rust core), which is
 *    what lets the packaged app talk to plain-HTTP LAN services at all.
 *
 * Body serialization and error semantics mirror Angular's XHR backend so the
 * ~120 service call sites keep working unchanged:
 *  - object/array bodies → JSON + application/json (Angular's serializeBody)
 *  - HttpParams/URLSearchParams → form-urlencoded
 *  - non-2xx responses surface as HttpErrorResponse (status preserved)
 */

type PluginFetch = (
  input: URL | Request | string,
  init?: RequestInit & Record<string, unknown>,
) => Promise<Response>;

let pluginFetchPromise: Promise<PluginFetch> | null = null;

function loadPluginFetch(): Promise<PluginFetch> {
  pluginFetchPromise ??= import('@tauri-apps/plugin-http').then(
    (m) => m.fetch as unknown as PluginFetch,
  );
  return pluginFetchPromise;
}

/** Serialize an HttpRequest body the way HttpXhrBackend would. */
function serializeBody(req: HttpRequest<unknown>): {
  body?: BodyInit;
  headers: Headers;
} {
  const headers = new Headers();
  req.headers.keys().forEach((name) => {
    req.headers.getAll(name)!.forEach((value) => headers.append(name, value));
  });

  if (req.body == null) {
    return { headers };
  }

  const body: unknown = req.body;
  if (typeof body === 'string') {
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'text/plain;charset=UTF-8');
    }
    return { body, headers };
  }
  if (body instanceof HttpParams || body instanceof URLSearchParams) {
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    return { body: body.toString(), headers };
  }
  if (
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob
  ) {
    return { body: body as BodyInit, headers };
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    throw new Error('FormData bodies are not supported through the Tauri http plugin');
  }
  // Plain object/array → Angular's JSON serialization.
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return { body: JSON.stringify(body), headers };
}

/** Parse a text body for responseType 'json', tolerating non-JSON payloads. */
function parseJsonBody(text: string): unknown {
  if (text === '') {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    out[name] = out[name] ? `${out[name]}, ${value}` : value;
  });
  return out;
}

export const nativeHttpInterceptor: HttpInterceptorFn = (
  req: HttpRequest<unknown>,
  next: HttpHandlerFn,
): Observable<HttpEvent<unknown>> => {
  if (!isNativeShell()) {
    return next(req);
  }

  // urlWithParams, NOT req.url: HttpParams live outside req.url, so every
  // ?page=/?size=/?q= query built with HttpParams was silently dropped on
  // the native/plugin-http path — podcast pagination always re-fetched the
  // base /top URL and the Next button never advanced past "1 / N".
  const resolvedUrl = resolveForNative(req.urlWithParams);
  if (!resolvedUrl) {
    return new Observable<HttpEvent<unknown>>((subscriber) => {
      subscriber.error(
        new HttpErrorResponse({
          url: req.urlWithParams,
          status: 0,
          statusText: 'No server URL configured — set it under About → Connection',
        }),
      );
    });
  }

  return new Observable<HttpEvent<unknown>>((subscriber) => {
    const controller = new AbortController();
    let active = true;

    void (async () => {
      try {
        const pluginFetch = await loadPluginFetch();
        if (!active) {
          return;
        }
        const { body, headers } = serializeBody(req);
        const response = await pluginFetch(resolvedUrl, {
          method: req.method,
          headers,
          body,
          signal: controller.signal,
        });
        if (!active) {
          return;
        }

        const common = {
          url: response.url || resolvedUrl,
          headers: new HttpHeaders(toResponseHeaders(response.headers)),
          status: response.status,
          statusText: response.statusText,
        };

        if (!response.ok) {
          const errorBody = await response.text().catch(() => '');
          subscriber.error(
            new HttpErrorResponse({
              ...common,
              error: errorBody,
            }),
          );
          return;
        }

        let outBody: unknown = null;
        switch (req.responseType) {
          case 'blob':
            outBody = await response.blob();
            break;
          case 'arraybuffer':
            outBody = await response.arrayBuffer();
            break;
          case 'text':
            outBody = await response.text();
            break;
          default:
            outBody = parseJsonBody(await response.text());
        }
        if (!active) {
          return;
        }
        subscriber.next(new HttpResponse({ ...common, body: outBody }));
        subscriber.complete();
      } catch (err) {
        if (active) {
          subscriber.error(
            new HttpErrorResponse({
              url: req.urlWithParams,
              status: 0,
              statusText: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  });
};
