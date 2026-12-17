// Unit tests for the LAN web gateway's browser shim
// (src-tauri/src/lan_shim.js, embedded into the Rust binary via include_str!).
//
// The shim is plain JS evaluated against the browser globals, so these tests
// install recording stand-ins BEFORE evaluating it and then assert that
// webview-only URLs (asset://localhost/<encoded path> and its Windows twin
// http(s)://asset.localhost/...) are rewritten to the same-origin
// /__lan/asset/ endpoint at every consumption point — fetch, XHR (hls.js
// custom-scheme loader path) and src/href assignment.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The shim lives outside src/ (it is embedded into the Rust binary via
 * include_str!), so it is read straight from disk instead of imported — this
 * tests the exact bytes the packaged app serves.
 */
function loadShimSource(): string {
  for (const rel of ['src-tauri/src/lan_shim.js', '../src-tauri/src/lan_shim.js']) {
    try {
      return readFileSync(resolve(process.cwd(), rel), 'utf-8');
    } catch { /* try next candidate */ }
  }
  throw new Error(`lan_shim.js not found relative to cwd ${process.cwd()}`);
}

const shimSource = loadShimSource();

/** Shape a backend command response URL exactly like commands.rs mints it. */
const assetUrl = (path: string, tail = '') =>
  `asset://localhost/${encodeURIComponent(path)}${tail}`;

const rewritten = (path: string, tail = '') => `/__lan/asset/${encodeURIComponent(path)}${tail}`;

describe('lan_shim (LAN web gateway browser shim)', () => {
  const fetchCalls: string[] = [];
  const xhrOpens: string[] = [];
  let nativeOpen: XMLHttpRequest['open'];
  let nativeFetch: typeof window.fetch;
  let nativeSetAttribute: Element['setAttribute'];
  // The shim patches the .src property descriptors on these prototypes via
  // Object.defineProperty — capture the originals BEFORE it evaluates so
  // afterAll can put them back byte-for-byte.
  const srcProtos = [HTMLMediaElement, HTMLImageElement, HTMLSourceElement].map(
    (c) => c.prototype,
  );
  const savedSrcDescs = new Map(
    srcProtos.map((p) => [
      p,
      Object.getOwnPropertyDescriptor(p, 'src') ?? null,
    ] as const),
  );

  beforeAll(() => {
    // Recorder installed BEFORE the shim evaluates: the shim wraps
    // XMLHttpRequest.prototype.open, so the recorder sees the final URL.
    nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
      xhrOpens.push(String(args[1]));
      return (nativeOpen as (...a: unknown[]) => void).apply(this, args);
    } as XMLHttpRequest['open'];
    nativeFetch = window.fetch;
    nativeSetAttribute = window.Element.prototype.setAttribute;

    // The shim captures window.fetch as its "native" fetch and delegates.
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push(typeof input === 'string' ? input : (input as Request).url);
      return Promise.resolve(new Response('{}'));
    }) as typeof fetch;

    // Evaluate the IIFE against the jsdom globals.
    new Function(shimSource)();
  });

  afterAll(() => {
    XMLHttpRequest.prototype.open = nativeOpen;
    // The shim evaluation sets a global marker (window.__LAN_GATEWAY__) and
    // spec files may share this jsdom window — remove what we added, since
    // platform-info.spec.ts asserts on the marker's absence.
    delete (window as unknown as Record<string, unknown>)['__LAN_GATEWAY__'];
    delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
    delete (window as unknown as Record<string, unknown>)['__TAURI_EVENT_PLUGIN_INTERNALS__'];
    window.fetch = nativeFetch;
    window.Element.prototype.setAttribute = nativeSetAttribute;
    // Regression context (2026-10-15): the shim's src/setAttribute patches
    // persisted in the worker shared across spec files, and the artwork
    // directive test that expects a DIRECT src in a non-native shell always
    // ran with the shim still installed — its assertion failed ~1 run in 3.
    // Restore the exact pre-evaluation descriptors; this re-establishes
    // each file's premise, diluting nothing.
    for (const [proto, desc] of savedSrcDescs) {
      if (desc) {
        Object.defineProperty(proto, 'src', desc);
      }
    }
  });

  it('marks the page as LAN-served for the Angular app (platform-info.isLanClient)', () => {
    expect((window as unknown as Record<string, unknown>)['__LAN_GATEWAY__']).toBe(true);
  });

  it('exposes the Tauri internals the Angular app expects', () => {
    const internals = (window as unknown as Record<string, any>)['__TAURI_INTERNALS__'];
    expect(internals).toBeDefined();
    expect(typeof internals.invoke).toBe('function');
    expect(typeof internals.convertFileSrc).toBe('function');
  });

  it('convertFileSrc mints the same /__lan/asset shape the rewrite produces', () => {
    const internals = (window as unknown as Record<string, any>)['__TAURI_INTERNALS__'];
    const p = '/home/user/.local/share/thedorey/live/f31/index.m3u8';
    expect(internals.convertFileSrc(p)).toBe(rewritten(p));
  });

  it('rewrites fetch() of asset:// URLs, preserving query and hash', () => {
    void window.fetch(assetUrl('/home/user/live/index.m3u8', '?cb=1738#x'));
    expect(fetchCalls).toContain(rewritten('/home/user/live/index.m3u8', '?cb=1738#x'));
  });

  it('rewrites the Windows http://asset.localhost twin', () => {
    void window.fetch(`http://asset.localhost/${encodeURIComponent('/home/user/live/a.m3u8')}`);
    expect(fetchCalls).toContain(rewritten('/home/user/live/a.m3u8'));
  });

  it('proxies plain http(s) URLs and leaves blob/data untouched in fetch()', () => {
    void window.fetch('https://thedorey.com/api/channels');
    void window.fetch('blob:https://example.com/uuid');
    void window.fetch('data:text/plain,hi');
    expect(fetchCalls).toContain(
      '/__lan/proxy?url=' + encodeURIComponent('https://thedorey.com/api/channels'),
    );
    expect(fetchCalls).toContain('blob:https://example.com/uuid');
    expect(fetchCalls).toContain('data:text/plain,hi');
  });

  it('does not rewrite the webview pseudo-origin or relative URLs', () => {
    void window.fetch('tauri://localhost/client-api/x');
    void window.fetch('/relative/path');
    expect(fetchCalls).toContain('tauri://localhost/client-api/x');
    expect(fetchCalls).toContain('/relative/path');
  });

  it('rewrites hls.js-style XHR loads (native-hls-loader custom-scheme path)', () => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', assetUrl('/home/user/live/seg001.ts'), true);
    expect(xhrOpens).toContain(rewritten('/home/user/live/seg001.ts'));
  });

  it('rewrites media .src property assignment and passes plain URLs through', () => {
    const video = document.createElement('video');
    video.src = assetUrl('/home/user/recordings/a.mp4');
    expect(video.getAttribute('src')).toBe(rewritten('/home/user/recordings/a.mp4'));

    const audio = document.createElement('audio');
    audio.src = assetUrl('/home/user/live/fm.m3u8', '?cb=7');
    expect(audio.getAttribute('src')).toBe(rewritten('/home/user/live/fm.m3u8', '?cb=7'));

    const source = document.createElement('source');
    source.src = assetUrl('/home/user/live/v.m3u8');
    expect(source.getAttribute('src')).toBe(rewritten('/home/user/live/v.m3u8'));

    const img = document.createElement('img');
    img.src = 'https://cdn.example.com/art.jpg';
    expect(img.getAttribute('src')).toBe(
      '/__lan/proxy?url=' + encodeURIComponent('https://cdn.example.com/art.jpg'),
    );
  });

  it('rewrites setAttribute("src"/"href") assignment', () => {
    const img = document.createElement('img');
    img.setAttribute('src', assetUrl('/home/user/live/art.jpg'));
    expect(img.getAttribute('src')).toBe(rewritten('/home/user/live/art.jpg'));
  });

  // --- host-side media proxying (all browser http(s) → /__lan/proxy) ------

  it('routes absolute http(s) fetches through the gateway proxy', () => {
    const u = 'https://cdn.example/live/index.m3u8?tok=1';
    void window.fetch(u);
    expect(fetchCalls).toContain('/__lan/proxy?url=' + encodeURIComponent(u));
  });

  it('proxies the hls.js XHR loader path for absolute http(s) URLs too', () => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://cdn.example/live/seg001.ts', true);
    expect(xhrOpens).toContain(
      '/__lan/proxy?url=' + encodeURIComponent('https://cdn.example/live/seg001.ts'),
    );
  });

  it('proxies media element src with absolute http(s) URLs (logos, direct play)', () => {
    const img = document.createElement('img');
    img.src = 'https://logos.example/station.png';
    expect(img.getAttribute('src')).toBe(
      '/__lan/proxy?url=' + encodeURIComponent('https://logos.example/station.png'),
    );
    const video = document.createElement('video');
    video.src = 'http://provider.example/stream.m3u8';
    expect(video.getAttribute('src')).toBe(
      '/__lan/proxy?url=' + encodeURIComponent('http://provider.example/stream.m3u8'),
    );
  });

  it('does not proxy same-origin, relative, or gateway URLs', () => {
    void window.fetch(window.location.origin + '/index.html');
    expect(fetchCalls).toContain(window.location.origin + '/index.html');
    void window.fetch('/__lan/events');
    expect(fetchCalls).toContain('/__lan/events');
    void window.fetch('https://cdn.example/x'); // sanity: proxy still armed
    expect(fetchCalls).toContain('/__lan/proxy?url=' + encodeURIComponent('https://cdn.example/x'));
  });
});
