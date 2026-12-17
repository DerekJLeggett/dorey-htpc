/**
 * hls.js playlist loader that cache-busts EVERY manifest/level reload.
 *
 * The WebKitGTK webview serves asset:// playlists from its HTTP cache, so
 * a growing live playlist freezes at its first snapshot: hls.js re-polls
 * the same URL and keeps getting seq=0, the buffer fills with the initial
 * segments, starves, and the playback watchdog tears down a perfectly
 * healthy tuner session ~66 s in. Cache-busted fetches always see fresh
 * bytes (bench-verified: plain seq=0 forever vs busted seq 0→5→11 on the
 * same session), and hls.js re-reads the playlist every target duration —
 * so one custom pLoader fixes the whole family (live + recording previews)
 * with no per-request bookkeeping. See AGENTS.md "Media session
 * invariants".
 *
 * `assetSchemesOnly` scopes the buster to the shell's asset-protocol URLs —
 * the custom `asset://` scheme on the WebKitGTK webviews AND its WebView2 twin
 * `http://asset.localhost/…` on Windows (which is http in TEXT but is served
 * by the same in-process handler, so it needs the same busting). Real http(s)
 * playlists — CDN/DVR and the LAN gateway — return proper cache headers and
 * commonly reject unexpected query params (signed URLs), so they are passed
 * through untouched when the flag is set.
 */
import Hls, {
  type HlsConfig,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type PlaylistLoaderContext,
} from 'hls.js';

import { isAssetProtocolUrl } from './hls-fragment-anchor.util';

const HTTP_SCHEME_RE = /^https?:/i;

/** Options for {@link bustPlaylistCache}. */
interface BustOptions {
  /** Bust asset-protocol playlist URLs only (either platform shape); leave real http(s) untouched. */
  assetSchemesOnly?: boolean;
}

/** Testable seam: constructor of the loader the busted loader delegates to. */
type PlaylistLoaderCtor = new (
  config: HlsConfig,
) => Loader<PlaylistLoaderContext>;

/**
 * Install a cache-busting playlist loader on an hls.js instance. Call right
 * after construction, before loadSource/attachMedia.
 *
 * The busted loader extends the loader the instance is already configured
 * with (`hls.config.loader`), so Tauri-shell instances keep their plugin
 * routing (e.g. TauriHttpLoader); browser instances get the stock loader
 * with a query param on top.
 */
export function bustPlaylistCache(
  hls: Hls,
  baseLoader?: PlaylistLoaderCtor,
  opts: BustOptions = {},
): void {
  const base = (baseLoader ??
    hls.config.loader ??
    Hls.DefaultConfig.loader) as unknown as PlaylistLoaderCtor;
  class BustedPlaylistLoader extends base {
    override load(
      context: PlaylistLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<PlaylistLoaderContext>,
    ): void {
      if (context.type === 'manifest' || context.type === 'level') {
        if (
          !opts.assetSchemesOnly
          || isAssetProtocolUrl(context.url)
          || !HTTP_SCHEME_RE.test(context.url)
        ) {
          const sep = context.url.includes('?') ? '&' : '?';
          context.url = `${context.url}${sep}cb=${Date.now()}`;
        }
      }
      super.load(context, config, callbacks);
    }
  }
  hls.config.pLoader = BustedPlaylistLoader;
}
