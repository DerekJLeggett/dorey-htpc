// Browser-side stand-in for the Tauri webview runtime. Served to LAN clients
// by lan_server.rs: every invoke() is POSTed to the desktop app and executed
// by the same IPC handler the local window uses.
(function () {
  // Marker the Angular app reads (platform-info.isLanClient): this page is
  // served by the LAN gateway and the webview runtime is FAKED below — same
  // __TAURI_INTERNALS__ shape as the real shell. Host-machine features (the
  // app updater; the gateway refuses those commands with 403) must stay off
  // here.
  window.__LAN_GATEWAY__ = true;

  // ---- webview-only URLs → same-origin gateway endpoints -----------------
  // Backend commands hand out webview-only media URLs: the tuner/OTA live
  // playlists arrive as `asset://localhost/<fully percent-encoded path>`
  // (Windows shells mint the `http(s)://asset.localhost/...` twin). The
  // local webview resolves those natively; a LAN browser has no handler for
  // the scheme and the request dies. Rewrite them at the consumption layer
  // (fetch, XHR, src/href setters) into /__lan/asset/<path>, which
  // lan_server.rs serves with the same asset-scope + Range semantics as the
  // asset protocol. In-app data keeps the original URLs untouched — state
  // comparisons like playbackUrl() === m3u8Url still hold; only the actual
  // network request is redirected to the Tauri host.
  var ASSET_URL_RE = /^(?:asset:\/\/[^/]+\/|https?:\/\/asset\.localhost\/)(.*)$/i;

  function rewriteTauriUrl(u) {
    if (typeof u !== 'string') { return u; }
    var m = ASSET_URL_RE.exec(u);
    if (m) {
      var rest = m[1];
      var tail = '';
      var hi = rest.indexOf('#');
      if (hi >= 0) { tail = rest.slice(hi); rest = rest.slice(0, hi); }
      var qi = rest.indexOf('?');
      if (qi >= 0) { tail = rest.slice(qi) + tail; rest = rest.slice(0, qi); }
      var path;
      try { path = decodeURIComponent(rest); } catch (e) { path = rest; }
      // POSIX paths start with '/'; a Windows drive path (C:\… or C:/…) is
      // already absolute. Prefixing '/' onto a drive path minted "/C:\…",
      // which lan_server's asset-scope check rejects with 403 — every
      // tuner/OTA/radio-ts playlist (and its segments) was unplayable on a
      // Windows host's LAN page, which also kept the radio equalizer off
      // (it mounts only once the TS buffer joins).
      var windowsAbs = /^[A-Za-z]:[\\/]/.test(path);
      if (path.charAt(0) !== '/' && !windowsAbs) { path = '/' + path; }
      // One encodeURIComponent round-trip: lan_server percent-decodes the
      // /__lan/asset/<segment> exactly once (same shape convertFileSrc mints).
      return '/__lan/asset/' + encodeURIComponent(path) + tail;
    }
    // Any other absolute http(s) URL the browser would fetch itself — IPTV
    // station streams, progressive video/audio src, station logos, feed
    // images — rides the gateway's streaming proxy instead, so 3rd parties
    // see the host machine, never the LAN client (desktop parity: every
    // media fetch there rides the Rust http plugin). Same-origin absolute
    // URLs are already gateway-served and would just loop; relative URLs
    // have no scheme; plugin:http traffic is invoke-based and never seen
    // here.
    if (/^https?:\/\//i.test(u) && typeof location !== 'undefined') {
      try {
        var target = new URL(u, location.href);
        if (target.host !== location.host) {
          return '/__lan/proxy?url=' + encodeURIComponent(target.href);
        }
      } catch (e) { /* keep original */ }
    }
    return u;
  }

  var callbacks = {};
  var listeners = {}; // event name -> [handler ids]
  var es = null;

  function transformCallback(cb, once) {
    var id = Math.floor(Math.random() * 0xffffffff);
    var name = '_' + id;
    Object.defineProperty(window, name, {
      configurable: true,
      value: function () {
        if (once) { delete window[name]; }
        return cb && cb.apply(this, arguments);
      },
    });
    callbacks[id] = name;
    return id;
  }

  function ensureEvents() {
    if (es) { return; }
    es = new EventSource('/__lan/events');
    es.onmessage = function (m) {
      var msg;
      try { msg = JSON.parse(m.data); } catch (e) { return; }
      (listeners[msg.event] || []).slice().forEach(function (h) {
        var fn = window['_' + h.handler];
        if (fn) { fn({ event: msg.event, id: h.id, payload: msg.payload }); }
      });
    };
  }

  var nextEventId = 1;
  function local(cmd, args) {
    if (cmd === 'plugin:event|listen') {
      ensureEvents();
      var id = nextEventId++;
      (listeners[args.event] = listeners[args.event] || []).push({ id: id, handler: args.handler });
      return Promise.resolve(id);
    }
    if (cmd === 'plugin:event|unlisten') {
      var ev = listeners[args.event] || [];
      listeners[args.event] = ev.filter(function (h) { return h.id !== args.eventId; });
      return Promise.resolve();
    }
    if (cmd === 'plugin:event|emit' || cmd === 'plugin:event|emit_to') {
      return Promise.resolve();
    }
    return null;
  }

  function invoke(cmd, args, options) {
    var l = local(cmd, args || {});
    if (l) { return l; }
    var headers = {};
    var body;
    var src = (options && options.headers) || {};
    if (src && typeof src.forEach === 'function' && !Array.isArray(src)) {
      src.forEach(function (v, k) { headers['x-lan-h-' + k] = v; });
    } else {
      Object.keys(src).forEach(function (k) { headers['x-lan-h-' + k] = src[k]; });
    }
    if (args instanceof ArrayBuffer || ArrayBuffer.isView(args)) {
      headers['Content-Type'] = 'application/octet-stream';
      body = args;
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(args === undefined ? {} : args);
    }
    return fetch('/__lan/ipc/' + encodeURIComponent(cmd), {
      method: 'POST',
      headers: headers,
      body: body,
    }).then(function (res) {
      var ct = res.headers.get('Content-Type') || '';
      if (ct.indexOf('application/octet-stream') === 0) {
        return res.arrayBuffer().then(function (b) {
          if (!res.ok) { throw b; }
          return b;
        });
      }
      return res.text().then(function (t) {
        var v;
        try { v = t ? JSON.parse(t) : null; } catch (e) { v = t; }
        if (!res.ok) { throw v; }
        return v;
      });
    });
  }

  window.__TAURI_INTERNALS__ = {
    invoke: invoke,
    transformCallback: transformCallback,
    unregisterCallback: function (id) {
      var n = callbacks[id];
      if (n) { delete window[n]; delete callbacks[id]; }
    },
    runCallback: function (id, data) { var n = callbacks[id]; if (n) { window[n](data); } },
    callbacks: callbacks,
    convertFileSrc: function (path) {
      return '/__lan/asset/' + encodeURIComponent(path);
    },
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { windowLabel: 'main', label: 'main' },
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: function (event, eventId) {
      listeners[event] = (listeners[event] || []).filter(function (h) { return h.id !== eventId; });
    },
  };

  // Apply the rewrite everywhere a media/asset URL can actually be fetched.
  // Guarded so the shim still loads (minus interception) in odd embedders.
  if (typeof window.fetch === 'function') {
    var nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string') {
          input = rewriteTauriUrl(input);
        } else if (typeof Request === 'function' && input instanceof Request) {
          var u = rewriteTauriUrl(input.url);
          if (u !== input.url) { input = new Request(u, input); }
        }
      } catch (e) { /* keep original input */ }
      return nativeFetch.call(this, input, init);
    };
  }

  var XhrProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XhrProto && typeof XhrProto.open === 'function') {
    var origOpen = XhrProto.open;
    XhrProto.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string') { args[1] = rewriteTauriUrl(url); }
      return origOpen.apply(this, args);
    };
  }

  // Property setters cover template/binding assignment (audio.src = url,
  // [src]="...") for audio/video, images (album art, flags) and <source>.
  function patchSrcSetter(proto) {
    if (!proto) { return; }
    var desc = Object.getOwnPropertyDescriptor(proto, 'src');
    if (!desc || !desc.set || !desc.configurable) { return; }
    try {
      Object.defineProperty(proto, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (v) { desc.set.call(this, typeof v === 'string' ? rewriteTauriUrl(v) : v); },
      });
    } catch (e) { /* leave unpatched */ }
  }
  patchSrcSetter(window.HTMLMediaElement && window.HTMLMediaElement.prototype);
  patchSrcSetter(window.HTMLImageElement && window.HTMLImageElement.prototype);
  patchSrcSetter(window.HTMLSourceElement && window.HTMLSourceElement.prototype);

  // attribute-level assignment (el.setAttribute('src', ...), <img src=...>
  // parsed with a URL the app later swaps) goes through the same rewrite.
  if (window.Element && typeof window.Element.prototype.setAttribute === 'function') {
    var origSetAttribute = window.Element.prototype.setAttribute;
    window.Element.prototype.setAttribute = function (name, value) {
      var n = String(name).toLowerCase();
      if ((n === 'src' || n === 'href') && typeof value === 'string') {
        try { value = rewriteTauriUrl(value); } catch (e) { /* keep original */ }
      }
      return origSetAttribute.call(this, name, value);
    };
  }
})();
