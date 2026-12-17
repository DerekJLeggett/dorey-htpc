import { Injectable, inject } from '@angular/core';
import { isNativeShell } from './native-http.util';
import { NativeBridgeService } from './native-bridge.service';

/**
 * Third-party artwork (station logos, podcast art, feed favicons, HD album
 * art) loaded directly by the webview leaks identity: the request rides
 * WebKitGTK's cookie jar with the webview UA + Accept-Language, and
 * `crossorigin` attributes make CORS-less hosts (Schedules Direct S3
 * station logos) fail outright. This service funnels those loads through
 * the same cookie-free path as media: plugin-http on the desktop shell
 * (CORS-free, no cookie store since the `cookies` feature was dropped) and
 * back as a same-origin blob object URL — which also fixes the CORS
 * failures, because the <img>/<video poster> then loads a blob: URL.
 *
 * On the desktop the shell also keeps the image on disk
 * (`artwork-cache/`), so a logo or poster is downloaded ONCE per install: the
 * next launch reads it over the asset protocol with no network at all, and the
 * LAN gateway serves the same file to browsers. On the LAN the shim rewrites
 * <img> src to /__lan/proxy (same-origin, stripped headers), and plain
 * browsers keep their own behavior — there resolve() passes the URL through.
 */
@Injectable({ providedIn: 'root' })
export class ArtworkProxyService {
  private bridge = inject(NativeBridgeService);

  /** url → resolved src. Object URLs intentionally live for the whole
   *  session so re-rendered grids never refetch or flicker; artwork is
   *  bounded (only viewed items are ever fetched). */
  private readonly cache = new Map<string, Promise<string>>();

  /** True when this URL should be funneled (native shell + remote http). */
  needsProxy(url: string | null | undefined): boolean {
    if (!url) return false;
    return isNativeShell() && /^https?:/i.test(url.trim());
  }

  /** Resolve to a loadable src for the current shell. Never rejects. */
  resolve(url: string | null | undefined): Promise<string> {
    if (!url) return Promise.resolve('');
    if (!this.needsProxy(url)) return Promise.resolve(url);
    let entry = this.cache.get(url);
    if (!entry) {
      entry = this.fetchAsObjectUrl(url);
      this.cache.set(url, entry);
    }
    return entry;
  }

  private async fetchAsObjectUrl(url: string): Promise<string> {
    // Prefer the shell's persistent cache: it survives restarts and LAN page
    // loads, so the same logo is downloaded once for the life of the install.
    // The live fetch below stays as the fallback (cache miss where the shell
    // could not store the image, or a build without the cache command).
    let cached: string | null = null;
    try {
      cached = await this.bridge.artworkCacheGet(url);
    } catch {
      cached = null; // cache unavailable: a live fetch still shows the image
    }
    if (cached) return cached;
    try {
      const resp = await this.bridge.fetch(url, { method: 'GET' });
      if (!resp.ok) throw new Error(`artwork fetch ${resp.status}`);
      const blob = await resp.blob();
      return URL.createObjectURL(blob);
    } catch {
      // Availability over strictness: if the funnel fails (UA-gated CDN,
      // offline), fall back to the direct URL — the pre-hardening behavior.
      return url;
    }
  }
}
