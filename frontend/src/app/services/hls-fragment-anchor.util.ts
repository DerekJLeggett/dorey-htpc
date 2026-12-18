/**
 * hls.js fragment loader that re-anchors segment requests onto the live
 * playlist's own directory.
 *
 * The shell serves tuner media through Tauri's asset protocol, whose
 * playlist URL must be fully percent-encoded (`asset://localhost/%2Fhome%2F…`;
 * the LAN gateway's `/__lan/asset/<encoded>` twin has the same shape). The
 * handler percent-decodes the path exactly once, so resolving a segment's
 * relative name ("seg000.ts") against that encoded URL drops the directory —
 * every fragment asks for `/seg000.ts` and dies with 403/404 while the tuner
 * demods happily. Anchoring every fragment request onto the playlist
 * directory (`…/live/<id>/seg000.ts`) fixes the shell webview AND the LAN
 * browser with one loader.
 *
 * Implemented as a custom fLoader rather than a LEVEL_LOADED URL rewrite: an
 * infinite live stream keeps appending fragments, and a one-shot rewrite
 * silently stopped covering them (playback died after a few seconds). A
 * loader transforms every request for the session's whole life, and hls.js's
 * retry/level machinery stays untouched.
 *
 * Call right after construction, before loadSource/attachMedia. The anchored
 * loader extends the loader the instance is already configured with
 * (`hls.config.loader`), so Tauri-shell instances keep their plugin routing
 * (TauriHttpLoader) and its asset-protocol → webview-XHR fallback.
 */
import Hls, {
  type FragmentLoaderContext,
  type HlsConfig,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type PlaylistLoaderContext,
} from 'hls.js';

/** Testable seam: constructor of the loader the anchored loader delegates to. */
type FragmentLoaderCtor = new (
  config: HlsConfig,
) => Loader<FragmentLoaderContext>;

/** Same seam for the playlist loader (manifest and variant playlists). */
type PlaylistLoaderCtor = new (
  config: HlsConfig,
) => Loader<PlaylistLoaderContext>;

/**
 * Put a child name back into the encoded playlist directory. `name` may be a
 * bare name, a root-relative path hls.js produced, or an already server-
 * anchored URL (%2E/%2D escaped by the gateway rewrite); it is decoded once
 * before re-encoding so a name is never double-escaped.
 */
function anchorChild(dir: string, url: string): string {
  const encIdx = Math.max(url.lastIndexOf('%2F'), url.lastIndexOf('%5C'));
  const plainCut = url.lastIndexOf('/') + 1;
  const encCut = encIdx >= 0 ? encIdx + 3 : 0;
  let name = url.slice(Math.max(plainCut, encCut));
  if (name.includes('%')) {
    try {
      const decoded = decodeURIComponent(name);
      if (decoded !== name) {
        name = decoded;
      }
    } catch {
      // Malformed escape (literal % in a filename) — encode as-is.
    }
  }
  return dir + encodeURIComponent(name);
}

/** Playlist URLs keep their query/hash suffix (e.g. the cache-buster `?cb=`). */
function anchorPlaylist(dir: string, url: string): string {
  const cut = url.search(/[?#]/);
  if (cut < 0) {
    return anchorChild(dir, url);
  }
  return anchorChild(dir, url.slice(0, cut)) + url.slice(cut);
}

/**
 * True when the URL is the shell's asset protocol, in EITHER platform shape:
 * `asset://localhost/…` (WebKitGTK — Linux/macOS webviews) or
 * `http://asset.localhost/…` (WebView2 on Windows, where no custom scheme
 * exists and wry serves the protocol from this fake http host instead; the
 * Rust commands build the shape the host's webview needs). Callers that key
 * behavior on "is this a shell-local asset URL?" must accept both — a
 * startsWith('asset://') check silently skips every Windows URL.
 */
export function isAssetProtocolUrl(url: string): boolean {
  return /^asset:\/\//i.test(url) || /^https?:\/\/asset\.localhost\//i.test(url);
}

/** True when the playlist URL is the shell's encoded asset shape (either twin). */
export function isEncodedAssetPlaylist(url: string): boolean {
  return isAssetProtocolUrl(url) || /\/__lan\/asset\//.test(url);
}

/**
 * Install anchoring loaders on an hls.js instance: fragments land in the
 * playlist's directory, and variant playlists of an adaptive master
 * (`master.m3u8` → `mid.m3u8`) land there too. The initial (absolute)
 * playlist URL is idempotent: re-anchoring it returns the same URL.
 */
export function anchorHlsFragments(
  hls: Hls,
  playlistUrl: string,
  baseLoader?: FragmentLoaderCtor,
): void {
  // Only encoded-asset playlists need (and survive) this rewrite: their
  // fragments always arrive as bare names because the encoded path has no
  // real directory for hls.js to resolve into. A plain http(s) playlist
  // resolves fragments correctly on its own — anchoring name-only onto its
  // directory would BREAK subdirectory layouts ("chunks/seg.ts").
  if (!isEncodedAssetPlaylist(playlistUrl)) {
    return;
  }
  // The encoded playlist path carries the directory separator as an escape
  // instead of a '/': %2F for Linux/macOS paths, %5C for Windows ones (the
  // Rust side percent-encodes the backslashes too — a Windows playlist ends
  // up as http://asset.localhost/C%3A%5CUsers%5C…%5Clive.m3u8). The base
  // directory therefore ends at whichever escape comes LAST; a plain
  // (future-safe) slashed path falls back to the last real slash.
  const encCut = Math.max(
    playlistUrl.lastIndexOf('%2F'),
    playlistUrl.lastIndexOf('%5C'),
  );
  const plainCut = playlistUrl.lastIndexOf('/');
  if (encCut < 0 && plainCut <= 0) {
    return;
  }
  const dir =
    encCut >= 0 ? playlistUrl.slice(0, encCut + 3) : playlistUrl.slice(0, plainCut + 1);

  const base = (baseLoader ??
    (hls.config.loader as unknown as FragmentLoaderCtor | undefined) ??
    (Hls.DefaultConfig.loader as unknown as FragmentLoaderCtor));
  class AnchoredFragLoader extends base {
    override load(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
    ): void {
      // hls.js hands fragments over as bare names, root-relative paths, or
      // (LAN gateway, server-side rewrite) already-anchored absolute URLs —
      // /__lan/asset/%2Fhome%2F…%2Fseg000.ts. The anchored form must NOT be
      // re-anchored (that would nest the directory), so extract the bare
      // name: everything after the last real slash OR the last encoded
      // separator (%2F, or %5C on Windows paths — 3 chars), whichever ends
      // later. Server-anchored names arrive pre-escaped (%2E/%2D — the
      // gateway's NON_ALPHANUMERIC rewrite); anchorChild decodes once first
      // so re-encoding never double-escapes % → %25 (the gateway decodes
      // once and would look for a literal "seg000%2Ets" on disk).
      context.url = anchorChild(dir, context.url);
      super.load(context, config, callbacks);
    }
  }
  hls.config.fLoader = AnchoredFragLoader as unknown as HlsConfig['fLoader'];

  // Playlist loader: the adaptive master playlist lists bare variant names
  // (live.m3u8, mid.m3u8, lo.m3u8). Resolving those against the encoded
  // master URL loses the directory the same way fragments did, so anchor
  // every playlist request too. Extend whatever playlist loader the instance
  // already has (the cache-buster, the Tauri plugin loader, or stock).
  const basePlaylist = (hls.config.pLoader ??
    hls.config.loader ??
    Hls.DefaultConfig.loader) as unknown as PlaylistLoaderCtor;
  class AnchoredPlaylistLoader extends basePlaylist {
    override load(
      context: PlaylistLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<PlaylistLoaderContext>,
    ): void {
      context.url = anchorPlaylist(dir, context.url);
      super.load(context, config, callbacks);
    }
  }
  hls.config.pLoader = AnchoredPlaylistLoader as unknown as HlsConfig['pLoader'];
}
