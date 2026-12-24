// LAN web gateway: serves the bundled web UI over HTTP and bridges the
// browser's Tauri IPC (`invoke`) back into the running app, so a LAN client
// behaves exactly like the local webview — every command, plugin call
// (http/fs/sql/...) and shell event goes through this process.
//
// Pieces:
//  - GET  /*                      embedded frontend assets (index.html gets
//                                 the IPC shim injected)
//  - GET  /__lan/shim.js          browser-side `__TAURI_INTERNALS__` shim
//  - POST /__lan/ipc/<cmd>        dispatches through the main webview's IPC
//                                 handler (same capability/scope checks)
//  - GET  /__lan/events           SSE stream of the app's events
//  - GET  /__lan/asset/<path>     asset-protocol equivalent (scoped, Range)
//
// Env: THEDOREY_LAN_PORT (default 8780, 0 disables), THEDOREY_LAN_BIND
// (default 0.0.0.0). Only loopback/private-range peers are served, and
// cross-origin browser requests are refused.
//
// `/__lan/asset` has a SECOND caller: the app's own webview. WebKitGTK cannot
// play media from a custom scheme at all — `asset://` yields
// MEDIA_ERR_SRC_NOT_SUPPORTED for `<video>`/`<audio>` (probed 2026-10-28 with
// a standalone WebKit2GTK page: asset:// 4/3/no-src, file:// the same, plain
// http://127.0.0.1 playing at readyState 4) — so the desktop shell streams
// local captures and audio through this gateway (`local_asset_base`).
// `is_shell_origin` is what lets the webview's own Origin through the
// same-origin gate, and only for that path.

use crate::AppHandle;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;

use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{Listener, Manager};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const SHIM_JS: &str = include_str!("lan_shim.js");
const DEFAULT_PORT: u16 = 8780;

/// The https listener's own port, so http keeps serving every existing LAN tab
/// and the shell's media URLs. `THEDOREY_LAN_TLS_PORT` overrides it, 0 disables.
#[cfg(feature = "lan-tls")]
const DEFAULT_TLS_PORT: u16 = 8743;
/// The port the https listener really came up on, so the ONE redirect URI Meta
/// is given can be built from a fact rather than from a guess: a mint failure
/// leaves this unset and the Facebook flow falls back to its own loopback
/// listener.
#[cfg(feature = "lan-tls")]
static TLS_PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();

#[cfg(feature = "lan-tls")]
pub fn https_port() -> Option<u16> {
    TLS_PORT.get().copied()
}
/// The port this process is serving on, once the listener is up — the base
/// the desktop webview plays local media from (see `local_asset_base`).
static LOCAL_PORT: OnceLock<u16> = OnceLock::new();
// Events every connected browser needs: capture lifecycle (the library and the
// REC chip) and radio metadata.
const FORWARDED_EVENTS: &[&str] = &["media://started", "media://finished", "radio://meta"];

/// Events that act on a host SCREEN: `remote://key` is the phone remote's
/// button and `player://recording` is "put this capture on the screen".
///
/// A desktop or native kiosk shell already acts on them in its own window, and
/// forwarding them there would move every LAN tab too when somebody presses the
/// phone. The headless service has no window of its own, and on a browser kiosk
/// (THEDOREY_KIOSK_CLIENT=browser: this process + a Chromium in kiosk mode) the
/// page on the gateway IS the screen — so only there do they ride the stream.
const HOST_SCREEN_EVENTS: &[&str] = &[
    "remote://key",
    "player://recording",
    "app://navigate",
    "player://control",
    "player://music",
];
/// Commands a LAN client must not drive: they act on the host machine's UI
/// or lifecycle rather than on app data. `open_app_window` spawns a window on
/// the HOST desktop and `open_external_url` opens a browser THERE — a LAN tab
/// must never pop either (its own `window.open` reaches the client instead).
const DENIED_PREFIXES: &[&str] = &[
    "plugin:dialog|",
    "plugin:process|",
    "plugin:updater|",
    "plugin:autostart|",
    "plugin:notification|",
    "open_app_window",
    "open_external_url",
    // The in-app browser is a window on the HOST desktop (and its bar drives
    // the page below it), so a LAN tab opens links in its own browser.
    "in_app_browser",
];

/// Fire-and-forget cleanup commands whose Err is an expected no-op:
/// plugin:http|fetch_cancel_body errors when the request body already
/// finished (the app aborts fetches on navigation), which over the LAN used
/// to surface as console 500 noise. The desktop webview never routes these
/// over HTTP, so only LAN clients saw it. Reply 200 null — "cancel
/// acknowledged" — instead of 500.
const LENIENT_IPC_COMMANDS: &[&str] = &["plugin:http|fetch_cancel_body"];

fn is_lenient_ipc_command(cmd: &str) -> bool {
    LENIENT_IPC_COMMANDS.contains(&cmd)
}

type Subscribers = Mutex<Vec<mpsc::Sender<String>>>;

fn subscribers() -> &'static Subscribers {
    static S: OnceLock<Subscribers> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Vec::new()))
}

/// Is any browser listening on /__lan/events right now?
///
/// This is how a process with no window of its own knows whether it still has
/// a screen: a kiosk browser (or a TV tab) IS the screen, and it is connected
/// here the moment the app loads.
pub fn has_clients() -> bool {
    subscribers()
        .lock()
        .map(|mut subs| {
            // Drop the ones whose connection closed and tell the caller whether
            // anything survived.
            subs.retain(|tx| tx.send(pad_sse(": ping\n\n".to_string())).is_ok());
            !subs.is_empty()
        })
        .unwrap_or(false)
}

/// tiny_http writes a chunked response body through an 8 KiB encoder buffer
/// that only sends a chunk when the next write overflows it. A small SSE
/// event (a phone-remote key press is ~60 bytes) would therefore sit in that
/// buffer until 8 KiB of later events arrived — the key never reached the
/// screen. Each SSE message is padded with comment lines (EventSource ignores
/// them) to just past one 8 KiB copy buffer, so tiny_http sends the chunk that
/// carries the event at once.
const SSE_MIN_MESSAGE: usize = 8 * 1024 + 1;

fn pad_sse(mut message: String) -> String {
    while message.len() < SSE_MIN_MESSAGE {
        message.push_str(":\n");
    }
    message
}

fn broadcast(name: &str, payload: &str) {
    let msg = pad_sse(format!(
        "data: {{\"event\":{},\"payload\":{}}}\n\n",
        serde_json::to_string(name).unwrap_or_default(),
        if payload.is_empty() { "null" } else { payload }
    ));
    if let Ok(mut subs) = subscribers().lock() {
        subs.retain(|tx| tx.send(msg.clone()).is_ok());
    }
}

/// Blocking reader over an mpsc channel (SSE body); emits keep-alives.
struct SseReader {
    rx: mpsc::Receiver<String>,
    buf: Cursor<Vec<u8>>,
}

impl Read for SseReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let n = self.buf.read(out)?;
            if n > 0 {
                return Ok(n);
            }
            let next = match self.rx.recv_timeout(std::time::Duration::from_secs(15)) {
                Ok(m) => m,
                Err(mpsc::RecvTimeoutError::Timeout) => pad_sse(": keep-alive\n\n".to_string()),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(0),
            };
            self.buf = Cursor::new(next.into_bytes());
        }
    }
}

pub fn start(app: AppHandle) {
    let port = std::env::var("THEDOREY_LAN_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    if port == 0 {
        return;
    }
    let bind = std::env::var("THEDOREY_LAN_BIND").unwrap_or_else(|_| "0.0.0.0".into());
    let server = match Server::http(format!("{bind}:{port}")) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[lan] cannot listen on {bind}:{port}: {e}");
            return;
        }
    };
    eprintln!("[lan] web interface on http://{bind}:{port}/");
    // A wildcard or loopback bind answers on 127.0.0.1, which is what the
    // shell's media URLs point at. A gateway pinned to one LAN address does
    // not, so it offers no local base (the shell then keeps asset://).
    let loopback = matches!(bind.as_str(), "0.0.0.0" | "::" | "localhost")
        || bind.starts_with("127.")
        || bind == "::1";
    if loopback {
        let _ = LOCAL_PORT.set(port);
    }

    let mut forwarded: Vec<&'static str> = FORWARDED_EVENTS.to_vec();
    if cfg!(feature = "server") {
        forwarded.extend_from_slice(HOST_SCREEN_EVENTS);
    }
    for name in forwarded {
        let n = name.to_string();
        app.listen_any(name, move |ev| broadcast(&n, ev.payload()));
    }

    #[cfg(feature = "lan-tls")]
    {
        let tls_app = app.clone();
        let tls_bind = bind.clone();
        thread::spawn(move || start_tls(tls_app, &tls_bind));
    }

    serve(app, server);
}

/// One request per thread, shared by both listeners: the routes, the origin
/// gate and the ACL do not know which socket a request arrived on.
fn serve(app: AppHandle, server: Server) {
    thread::spawn(move || {
        for req in server.incoming_requests() {
            let app = app.clone();
            thread::spawn(move || handle(app, req));
        }
    });
}

/// Directory holding the gateway's self-signed pair. `THEDOREY_LAN_TLS_DIR`
/// wins so a box can point at a real certificate; otherwise it sits beside the
/// database in the XDG data dir.
#[cfg(feature = "lan-tls")]
fn tls_dir() -> PathBuf {
    if let Ok(p) = std::env::var("THEDOREY_LAN_TLS_DIR") {
        return PathBuf::from(p);
    }
    let base = std::env::var("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()))
                .join(".local/share")
        });
    base.join("com.leggett.thedorey").join("lan-tls")
}

/// This box's routable IPv4, by asking the kernel which interface it would
/// use (nothing is sent). A phone reaches the gateway at this address, so it
/// belongs on the certificate.
#[cfg(feature = "lan-tls")]
fn primary_ipv4() -> Option<std::net::Ipv4Addr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(v) if !v.is_loopback() => Some(v),
        _ => None,
    }
}

/// Mint a 10-year self-signed certificate with `openssl` - a box does this
/// once, and a cryptographic dependency for it would be a compile on all four
/// build legs. SANs are localhost plus the box's own address.
#[cfg(feature = "lan-tls")]
fn mint_cert(dir: &std::path::Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let mut sans = String::from("DNS:localhost,IP:127.0.0.1");
    if let Some(ip) = primary_ipv4() {
        sans.push_str(&format!(",IP:{ip}"));
    }
    let out = std::process::Command::new("openssl")
        .args(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650"])
        .arg("-keyout")
        .arg(dir.join("key.pem"))
        .arg("-out")
        .arg(dir.join("cert.pem"))
        .args(["-subj", "/CN=thedorey"])
        .arg("-addext")
        .arg(format!("subjectAltName={sans}"))
        .output();
    matches!(out, Ok(o) if o.status.success())
}

/// The same gateway over https, so a phone gets a secure origin and can open
/// the microphone. Additive by design: http keeps its port.
#[cfg(feature = "lan-tls")]
fn start_tls(app: AppHandle, bind: &str) {
    let port = std::env::var("THEDOREY_LAN_TLS_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(DEFAULT_TLS_PORT);
    if port == 0 {
        return;
    }
    let dir = tls_dir();
    let (cert, key) = (dir.join("cert.pem"), dir.join("key.pem"));
    if !(cert.exists() && key.exists()) && !mint_cert(&dir) {
        eprintln!(
            "[lan] https needs a certificate and openssl could not mint one (install              openssl, or set THEDOREY_LAN_TLS_DIR to a PEM pair): no https listener"
        );
        return;
    }
    let (Ok(cert_pem), Ok(key_pem)) = (std::fs::read(&cert), std::fs::read(&key)) else {
        eprintln!(
            "[lan] cannot read {} or {}: no https listener",
            cert.display(),
            key.display()
        );
        return;
    };
    let ssl = tiny_http::SslConfig { certificate: cert_pem, private_key: key_pem };
    match Server::https(format!("{bind}:{port}"), ssl) {
        Ok(server) => {
            let _ = TLS_PORT.set(port);
            eprintln!("[lan] https web interface on https://{bind}:{port}/ (self-signed - accept the warning once)");
            serve(app, server);
        }
        Err(e) => eprintln!("[lan] cannot listen on https {bind}:{port}: {e}"),
    }
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).unwrap()
}

fn text(req: Request, code: u16, body: &str) {
    let _ = req.respond(Response::from_string(body).with_status_code(StatusCode(code)));
}

/// Origin of the app's OWN webview, which is not this server's origin.
/// Linux (webkitgtk) serves the shell from `tauri://localhost`; Windows
/// (WebView2) from `http(s)://tauri.localhost`. Only the real shell can send
/// these — a page on the LAN cannot forge its own Origin — which is why the
/// asset route lets them through the same-origin gate.
fn is_shell_origin(origin: &str) -> bool {
    matches!(
        origin.trim().to_ascii_lowercase().as_str(),
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    )
}

/// Base URL for local media playback inside the shell (`local_asset_base`).
/// None when the gateway is disabled or bound to one LAN address.
pub fn local_asset_base() -> Option<String> {
    LOCAL_PORT.get().map(|port| format!("http://127.0.0.1:{port}"))
}

/// The box itself, as opposed to another device on the LAN. Used for the one
/// command that opens a browser on this host (a Facebook sign-in).
fn peer_is_loopback(req: &Request) -> bool {
    req.remote_addr()
        .map(|addr| match addr.ip() {
            IpAddr::V4(v4) => v4.is_loopback(),
            IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
        })
        .unwrap_or(false)
}

fn peer_allowed(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => v.is_loopback() || v.is_private() || v.is_link_local(),
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return peer_allowed(IpAddr::V4(v4));
            }
            v.is_loopback()
                || (v.segments()[0] & 0xfe00) == 0xfc00
                || (v.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

fn get_header(req: &Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn handle(app: AppHandle, req: Request) {
    if !req
        .remote_addr()
        .map(|a| peer_allowed(a.ip()))
        .unwrap_or(false)
    {
        return text(req, 403, "forbidden");
    }
    let url = req.url().to_string();
    let path = url.split('?').next().unwrap_or("/").to_string();
    // Same-origin only (blocks cross-site and DNS-rebinding pages). The app's
    // own webview is the one exception, and only for the asset route: it is
    // the same machine and the same user, and it cannot play local media any
    // other way (see the module note).
    if let (Some(origin), Some(host)) = (get_header(&req, "origin"), get_header(&req, "host")) {
        let o = origin.split("://").nth(1).unwrap_or("");
        if !o.eq_ignore_ascii_case(&host)
            && !(is_shell_origin(&origin) && path.starts_with("/__lan/asset/"))
        {
            return text(req, 403, "cross-origin request refused");
        }
    }
    let method = req.method().clone();

    match (&method, path.as_str()) {
        (Method::Get, "/__lan/shim.js") => {
            let _ = req.respond(
                Response::from_string(SHIM_JS)
                    .with_header(header("Content-Type", "text/javascript; charset=utf-8"))
                    .with_header(header("Cache-Control", "no-store")),
            );
        }
        (Method::Get, "/__lan/events") => {
            let (tx, rx) = mpsc::channel();
            if let Ok(mut s) = subscribers().lock() {
                s.push(tx);
            }
            let reader = SseReader {
                rx,
                buf: Cursor::new(pad_sse(": connected\n\n".to_string()).into_bytes()),
            };
            let resp = Response::new(
                StatusCode(200),
                vec![
                    header("Content-Type", "text/event-stream"),
                    header("Cache-Control", "no-store"),
                ],
                reader,
                None,
                None,
            );
            let _ = req.respond(resp);
        }
        // The browser comes back here after the consent screen. It is the URI
        // registered in the Meta dashboard, so it is served by the gateway the
        // redirect points at — and the sign-in is finished before the page is
        // answered, or a person would land on a page saying nobody is signed in.
        (Method::Get, "/facebook/callback") => {
            use tauri::Manager;
            let state = app.state::<crate::commands::AppState>();
            let query = url.split_once('?').map(|(_, query)| query).unwrap_or("");
            let page = match app.path().app_data_dir() {
                Ok(dir) => crate::facebook::gateway_page(&state.store, &dir, query),
                Err(error) => format!(
                    "<p>this host could not read its own app data, so the sign-in could not be finished: {}</p>",
                    error
                ),
            };
            let _ = req.respond(
                Response::from_string(page)
                    .with_header(header("Content-Type", "text/html; charset=utf-8"))
                    .with_header(header("Cache-Control", "no-store")),
            );
        }
        // The Kroger cart's redirect, finished the same way Facebook's is: the
        // exchange runs BEFORE the page is answered, so a person never lands on
        // a page saying nobody is signed in.
        (Method::Get, "/kroger/callback") => {
            use tauri::Manager;
            let state = app.state::<crate::commands::AppState>();
            let query = url.split_once('?').map(|(_, query)| query).unwrap_or("");
            let page = match app.path().app_data_dir() {
                Ok(dir) => crate::kroger::gateway_page(&state.store, &dir, query),
                Err(error) => format!(
                    "<p>this host could not read its own app data, so the sign-in could not be finished: {}</p>",
                    error
                ),
            };
            let _ = req.respond(
                Response::from_string(page)
                    .with_header(header("Content-Type", "text/html; charset=utf-8"))
                    .with_header(header("Cache-Control", "no-store")),
            );
        }
        (Method::Post, p) if p.starts_with("/__lan/ipc/") => {
            let cmd = percent_encoding::percent_decode_str(&p["/__lan/ipc/".len()..])
                .decode_utf8_lossy()
                .to_string();
            ipc(app, req, cmd);
        }
        (Method::Get, p) | (Method::Head, p) if p.starts_with("/__lan/ipc/") => {
            // GETting an IPC command used to fall through to the SPA fallback
            // and return index.html with 200 — silently doing nothing. Long
            // commands (tuner tunes) also block their response for up to ~2
            // minutes by design, so spell the contract out instead.
            return text(
                req,
                405,
                "IPC commands are POST-only: curl -X POST http://<host>:8780/__lan/ipc/<command> -H 'Content-Type: application/json' --data '{\"arg\":\"value\"}' (args use camelCase; tune commands may take ~2 min to answer)",
            );
        }
        (Method::Get, p) if p.starts_with("/__lan/asset/") => {
            let raw = percent_encoding::percent_decode_str(&p["/__lan/asset/".len()..])
                .decode_utf8_lossy()
                .to_string();
            asset_file(app, req, &raw);
        }
        (Method::Get, "/__lan/proxy") => {
            let query = url.split_once('?').map(|(_, q)| q).unwrap_or("");
            match proxy_target_from_query(query) {
                Some(u) => match proxy_form_from_query(query) {
                    FormBody::TooLarge => text(
                        req,
                        413,
                        "?form= is larger than the 64 KB this gateway will send",
                    ),
                    form => proxy_get(&app, req, &u, form),
                },
                None => text(req, 400, "missing or invalid ?url= (http/https only)"),
            }
        }
        (Method::Get, _) | (Method::Head, _) => static_asset(app, req, &path),
        _ => text(req, 405, "method not allowed"),
    }
}

/// Does this served asset carry the app shell's HTML (and thus the IPC
/// shim)? `served_mime` is the resolver's guess. Extensionless routes fall
/// through the SPA fallback to index.html; named HTML files are the shell
/// itself. Anything else — .webmanifest, .js, images — must stay verbatim.
fn is_html_shell(key: &str, served_mime: &str) -> bool {
    let last = key.rsplit('/').next().unwrap_or("");
    if last.contains('.') {
        last.eq_ignore_ascii_case("index.html")
    } else {
        served_mime.starts_with("text/html")
    }
}

/// Mimes the resolver gets wrong: unknown extensions fall back to
/// text/html, and a JSON manifest served as text/html gets rejected by the
/// browser even before the shim-corruption issue.
fn corrected_mime<'a>(key: &str, served: &'a str) -> &'a str {
    if key.to_ascii_lowercase().ends_with(".webmanifest") {
        "application/manifest+json"
    } else {
        served
    }
}

fn static_asset(app: AppHandle, req: Request, path: &str) {
    let resolver = app.asset_resolver();
    let mut key = path.to_string();
    if key.ends_with('/') || key.is_empty() {
        key = "/index.html".into();
    }
    // SPA fallback: unknown extensionless routes serve index.html.
    let asset = resolver.get(key.clone()).or_else(|| {
        let last = key.rsplit('/').next().unwrap_or("");
        if last.contains('.') {
            None
        } else {
            resolver.get("/index.html".into())
        }
    });
    match asset {
        Some(a) => {
            let mut bytes = a.bytes().to_vec();
            let mime = corrected_mime(&key, a.mime_type());
            let shell = is_html_shell(&key, a.mime_type());
            // Tauri's resolver maps extensions it doesn't know to text/html,
            // so /manifest.webmanifest used to arrive as text/html WITH the
            // shim tag prepended — the browser rejected it ("Manifest:
            // Syntax error", console 2026-10-06). Only the HTML shell carries
            // the shim; every other asset is served verbatim.
            if shell {
                let html = String::from_utf8_lossy(&bytes).to_string();
                let tag = "<script src=\"/__lan/shim.js\"></script>";
                let out = match html.to_lowercase().find("<head>") {
                    Some(i) => format!("{}{}{}", &html[..i + 6], tag, &html[i + 6..]),
                    None => format!("{tag}{html}"),
                };
                bytes = out.into_bytes();
            }
            // Text assets are most of the app bundle (main.js + styles.css
            // alone are ~660 KB). Gzip cuts that to a quarter, and the ETag
            // below turns a repeat load into a 304 instead of a re-download.
            let compressible = is_compressible_mime(mime);
            let mut gzipped = false;
            if compressible
                && bytes.len() >= 512
                && client_accepts_gzip(get_header(&req, "accept-encoding").as_deref())
            {
                if let Some(z) = gzip_bytes(&bytes) {
                    bytes = z;
                    gzipped = true;
                }
            }
            let etag = format!("\"{}\"", asset_etag(&bytes));
            let cache = asset_cache_control(&key, shell);
            let mut headers = vec![
                header("ETag", &etag),
                header("Cache-Control", cache),
            ];
            if compressible {
                headers.push(header("Vary", "Accept-Encoding"));
            }
            if etag_matches(get_header(&req, "if-none-match").as_deref(), &etag) {
                let mut resp = Response::empty(StatusCode(304));
                for h in headers {
                    resp = resp.with_header(h);
                }
                let _ = req.respond(resp);
                return;
            }
            headers.push(header("Content-Type", mime));
            if gzipped {
                headers.push(header("Content-Encoding", "gzip"));
            }
            let mut resp = Response::from_data(bytes);
            for h in headers {
                resp = resp.with_header(h);
            }
            let _ = req.respond(resp);
        }
        None => text(req, 404, "not found"),
    }
}

/// How long the browser may keep a served SPA asset. Content-hashed names
/// (`chunk-OZEDHRGK.js`, `main-ABCD1234.js`, `styles-4F2K9ZQ1.css`) change
/// with every build, so they can be kept for a year; the HTML shell, the
/// unhashed entry files and the icons must revalidate — the ETag on the
/// response makes that one 304, not a re-download.
fn asset_cache_control(key: &str, html_shell: bool) -> &'static str {
    if !html_shell && is_hashed_asset(key) {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

/// Angular's build output carries an 8-character content hash in the file
/// name (`chunk-OZEDHRGK.js`). Plain names (`main.js` with hashing off,
/// `maplibre-gl-worker.mjs`, `icon-192x192.png`) do not match.
fn is_hashed_asset(key: &str) -> bool {
    let last = key.rsplit('/').next().unwrap_or("");
    let Some((stem, _ext)) = last.rsplit_once('.') else {
        return false;
    };
    let Some((name, hash)) = stem.rsplit_once('-') else {
        return false;
    };
    !name.is_empty()
        && hash.len() == 8
        && hash
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}

/// Text formats worth gzipping. Images, fonts and media are already packed.
fn is_compressible_mime(mime: &str) -> bool {
    let m = mime.to_ascii_lowercase();
    m.starts_with("text/")
        || m.contains("javascript")
        || m.contains("json")
        || m.contains("xml")
        || m.contains("svg")
}

/// Does an `Accept-Encoding` header ask for gzip (and not refuse it with
/// `q=0`)? A bare `*` is ignored: every real browser names gzip itself.
fn client_accepts_gzip(accept_encoding: Option<&str>) -> bool {
    let Some(header) = accept_encoding else {
        return false;
    };
    header.split(',').any(|part| {
        let mut fields = part.split(';');
        let coding = fields.next().unwrap_or("").trim();
        if !coding.eq_ignore_ascii_case("gzip") {
            return false;
        }
        fields.all(|field| {
            let field = field.trim();
            match field.to_ascii_lowercase().strip_prefix("q=") {
                Some(q) => q.trim().parse::<f32>().map(|v| v > 0.0).unwrap_or(false),
                None => true,
            }
        })
    })
}

fn gzip_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    use std::io::Write as _;
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    enc.write_all(bytes).ok()?;
    enc.finish().ok()
}

/// Stable, cheap ETag for a response body (FNV-1a 64-bit), so a revalidating
/// browser gets a 304 for an unchanged file.
fn asset_etag(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn etag_matches(if_none_match: Option<&str>, etag: &str) -> bool {
    let Some(value) = if_none_match else {
        return false;
    };
    value.split(',').any(|tag| {
        let tag = tag.trim();
        tag == "*" || tag == etag || tag.strip_prefix("W/") == Some(etag)
    })
}

fn mime_for(path: &str) -> &'static str {
    match path
        .rsplit('.')
        .next()
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp3") => "audio/mpeg",
        Some("m4a") | Some("aac") => "audio/mp4",
        Some("ogg") | Some("opus") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("flac") => "audio/flac",
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("mkv") => "video/x-matroska",
        Some("webm") => "video/webm",
        Some("ts") => "video/mp2t",
        Some("m3u8") => "application/vnd.apple.mpegurl",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("png") => "image/png",
        _ => "application/octet-stream",
    }
}

/// Equivalent of the asset:// protocol: only paths inside the configured
/// asset scope, with Range support for media seeking.
/// Whether `path` sits inside one of `roots` — both RESOLVED, so a symlinked
/// `/home` or a `..` in the request cannot walk out of a served directory.
fn inside_any(path: &std::path::Path, roots: &[PathBuf]) -> bool {
    let Ok(real) = path.canonicalize() else {
        return false;
    };
    roots.iter().any(|root| match root.canonicalize() {
        Ok(root) => real.starts_with(&root),
        Err(_) => false,
    })
}

/// The directories this app SERVES to a page: the recordings library, and the
/// media caches a view draws (artwork, podcast audio, car photos).
///
/// The asset-protocol scope is the first gate and stays the first gate. This is
/// the second, and it exists because that scope answered **false** for the
/// app's own files on the bench (media-box, 0.2.589): a recording in the library
/// and a stored car photo both got `403 path not in asset scope`, so `<video>`
/// and `<img>` were refused for files this app wrote. Serving its own
/// directories is what the gateway is for; anything outside them is still a
/// filesystem, and the first gate plus the peer/origin checks are unchanged.
fn served_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = vec![crate::commands::current_recording_dir(app)];
    if let Ok(dir) = crate::artwork_cache::dir(app) {
        roots.push(dir);
    }
    if let Ok(dir) = crate::podcast_audio_cache::dir(app) {
        roots.push(dir);
    }
    if let Ok(data) = app.path().app_data_dir() {
        roots.push(crate::car_photos::dir(&data));
    }
    roots
}

#[cfg(test)]
mod serving_tests {
    use super::inside_any;

    #[test]
    fn the_gateway_serves_only_inside_the_dirs_it_names() {
        let base = std::env::temp_dir().join(format!("lan-roots-{}", std::process::id()));
        let root = base.join("recordings");
        let other = base.join("elsewhere");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let inside = root.join("show.mp4");
        std::fs::write(&inside, b"x").unwrap();
        let outside = other.join("secret.txt");
        std::fs::write(&outside, b"x").unwrap();

        assert!(inside_any(&inside, &[root.clone()]));
        assert!(!inside_any(&outside, &[root.clone()]));
        // A path that does not exist is not evidence of anything: 404, never a pass.
        assert!(!inside_any(&root.join("gone.mp4"), &[root.clone()]));
        // `..` is resolved, so a crafted request cannot walk out of a root.
        assert!(!inside_any(
            &root.join("..").join("elsewhere").join("secret.txt"),
            &[root.clone()]
        ));
        let _ = std::fs::remove_dir_all(&base);
    }
}

fn asset_file(app: AppHandle, req: Request, raw: &str) {
    // A media element with `crossorigin="anonymous"` (every player in the app
    // sets it) needs the response to allow the shell's own origin, or WebKit
    // refuses to expose the bytes. Only that origin — a LAN page keeps the
    // default no-CORS rule, so this does not open the host's files to a
    // cross-origin page someone loads on the LAN.
    let cors = get_header(&req, "origin")
        .filter(|o| is_shell_origin(o))
        .map(|o| header("Access-Control-Allow-Origin", o.trim()));
    let path = std::path::PathBuf::from(raw);
    if !path.is_absolute() {
        return text(req, 403, "path not in asset scope");
    }
    // Two gates, in this order: the asset-protocol scope the app itself grants,
    // then the directories this app actually serves (see `served_roots`).
    if !app.asset_protocol_scope().is_allowed(&path) && !inside_any(&path, &served_roots(&app)) {
        return text(req, 403, "path not in asset scope");
    }
    let mut file = match std::fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => return text(req, 404, "not found"),
    };
    // Serve tuner/recorded HLS playlists with directory-anchored child URIs
    // (see rewrite_asset_hls_playlist): native-HLS LAN clients resolve bare
    // segment names against the fully-encoded /__lan/asset/<%2F…> playlist
    // URL, which has no real directory, collapsing "seg000.ts" onto the
    // gateway root → /__lan/asset/seg000.ts → 403. hls.js clients get the
    // same fix client-side (anchorHlsFragments); this covers the rest.
    let is_playlist = raw.to_ascii_lowercase().ends_with(".m3u8");
    let mut buffered: Option<Vec<u8>> = None;
    if is_playlist {
        let mut bytes = Vec::new();
        if file.read_to_end(&mut bytes).is_ok() {
            let text = String::from_utf8_lossy(&bytes);
            // ALWAYS serve the buffered body: `file` is at EOF now. Falling
            // through to the ranged reader sent a Content-Length with zero
            // bytes (Windows playlists never matched the '/' rewrite, so
            // this branch used to be skipped and hls.js got an empty 200 —
            // the radio equalizer never mounted).
            buffered = Some(rewrite_asset_hls_playlist(&text, raw).into_bytes());
        }
    }
    if let Some(bytes) = buffered {
        let len = bytes.len();
        let mut headers = vec![
            header("Content-Type", mime_for(raw)),
            header("Cache-Control", "no-store"),
        ];
        headers.extend(cors.clone());
        let _ = req.respond(Response::new(
            StatusCode(200),
            headers,
            Cursor::new(bytes),
            Some(len),
            None,
        ));
        return;
    }
    let total = file.metadata().map(|m| m.len()).unwrap_or(0);
    let range = get_header(&req, "range").and_then(|r| {
        let spec = r.strip_prefix("bytes=")?.split(',').next()?.to_string();
        let (a, b) = spec.split_once('-')?;
        if a.is_empty() {
            let n: u64 = b.parse().ok()?;
            Some((total.saturating_sub(n), total.saturating_sub(1)))
        } else {
            let s: u64 = a.parse().ok()?;
            let e = if b.is_empty() {
                total.saturating_sub(1)
            } else {
                b.parse().ok()?
            };
            Some((s, e.min(total.saturating_sub(1))))
        }
    });
    let mime = mime_for(raw);
    match range {
        Some((s, e)) if s <= e && s < total => {
            let len = e - s + 1;
            if file.seek(SeekFrom::Start(s)).is_err() {
                return text(req, 500, "seek failed");
            }
            let mut headers = vec![
                header("Content-Type", mime),
                header("Accept-Ranges", "bytes"),
                header("Content-Range", &format!("bytes {s}-{e}/{total}")),
            ];
            headers.extend(cors.clone());
            let resp = Response::new(
                StatusCode(206),
                headers,
                file.take(len),
                Some(len as usize),
                None,
            );
            let _ = req.respond(resp);
        }
        Some(_) => {
            let _ = req.respond(
                Response::empty(StatusCode(416))
                    .with_header(header("Content-Range", &format!("bytes */{total}"))),
            );
        }
        None => {
            let mut headers = vec![
                header("Content-Type", mime),
                header("Accept-Ranges", "bytes"),
            ];
            headers.extend(cors);
            let resp = Response::new(StatusCode(200), headers, file, Some(total as usize), None);
            let _ = req.respond(resp);
        }
    }
}

/// The playlist's own directory path ("/home/…/radio-live-x/").
fn asset_playlist_dir(playlist_abs: &str) -> Option<&str> {
    // Windows shells mint asset paths from `Path::to_string_lossy()`, so a
    // playlist arrives with backslashes; POSIX ones use '/'. Both are
    // directories, and missing the separator meant Windows playlists were
    // never anchored (their segment children 403'd on native-HLS clients and
    // the empty fallthrough broke hls.js entirely).
    let idx = playlist_abs.rfind(['/', '\\'])?;
    if idx == 0 {
        None
    } else {
        Some(&playlist_abs[..idx + 1])
    }
}

/// Rewrite an asset-scope HLS playlist so every child URI becomes an
/// absolute gateway asset URL (`/__lan/asset/<encoded abs sibling path>`).
///
/// ffmpeg writes bare names ("seg000.ts"). Native-HLS LAN clients (Safari
/// iOS, Tizen — no MSE, no hls.js) resolve them against the fully-encoded
/// playlist URL `/__lan/asset/%2Fhome%2F…%2Flive.m3u8`, which has no real
/// directory: the child collapses to `/__lan/asset/seg000.ts` → not in the
/// asset scope → 403 (hls.js clients were already fixed client-side by
/// anchorHlsFragments; the anchored loader re-extracts the bare name, so it
/// composes with this rewrite instead of double-anchoring). Absolute and
/// http(s) child URIs pass through untouched.
fn rewrite_asset_hls_playlist(body: &str, playlist_abs: &str) -> String {
    let Some(dir) = asset_playlist_dir(playlist_abs) else {
        return body.to_string();
    };
    let anchored = |name: &str| -> String {
        format!(
            "/__lan/asset/{}",
            percent_encoding::utf8_percent_encode(
                &format!("{dir}{name}"),
                percent_encoding::NON_ALPHANUMERIC,
            )
        )
    };
    let mut out = String::with_capacity(body.len() + 256);
    for line in body.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if !trimmed.starts_with('#') && !trimmed.is_empty() {
            // Segment / variant / init lines. Only bare relative names need
            // the anchor; absolute paths and http(s) URLs resolve fine.
            if !trimmed.contains("://") && !trimmed.starts_with('/') {
                out.push_str(&anchored(trimmed));
                out.push('\n');
                continue;
            }
        } else if trimmed.starts_with("#EXT") {
            // Attribute URIs (EXT-X-MAP, EXT-X-MEDIA, …) — same rule.
            if let Some(k) = trimmed.find("URI=\"") {
                let vstart = k + 5;
                if let Some(rend) = trimmed[vstart..].find('"') {
                    let val = &trimmed[vstart..vstart + rend];
                    if !val.contains("://") && !val.starts_with('/') {
                        out.push_str(&trimmed[..vstart]);
                        out.push_str(&anchored(val));
                        out.push('"');
                        out.push_str(&trimmed[vstart + rend + 1..]);
                        out.push('\n');
                        continue;
                    }
                }
            }
        }
        out.push_str(trimmed);
        out.push('\n');
    }
    out
}

fn proxy_client() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            // Podcast/media enclosures are routinely wrapped in tracker
            // prefixes (pscrb.fm → prfx.byspotify.com → mgln.ai → arttrk.com
            // → traffic.libsyn.com → content.libsyn.com). Five hops ran out
            // mid-chain and turned playable video into 502s for LAN viewers;
            // the cap only exists to stop redirect loops.
            .redirect(reqwest::redirect::Policy::limited(10))
            .build()
            .expect("proxy http client")
    })
}

/// Extract and validate the proxy target from `?url=`: http/https only.
fn proxy_target_from_query(query: &str) -> Option<String> {
    let raw = query.split('&').find_map(|kv| kv.strip_prefix("url="))?;
    let url = percent_encoding::percent_decode_str(raw)
        .decode_utf8_lossy()
        .to_string();
    let trimmed = url.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Largest HTML document the proxy will rewrite. A document is small; anything
/// past this streams through untouched rather than being buffered whole.
const MAX_HTML_BYTES: u64 = 8 * 1024 * 1024;

/// Insert `<base href="…">` into a proxied HTML document.
///
/// The app's viewer (`/external`) frames a page through this proxy, so the
/// document arrives from `/__lan/proxy?url=…` while its own relative URIs
/// (`<img src="/x.jpg">`, `<link href="style.css">`) belong to the upstream
/// site. Without a base the browser resolves them against the gateway, which
/// answers every unknown path with the SPA shell: the page arrives as unstyled
/// text with index.html behind every image. `<base>` makes them resolve against
/// the page's FINAL upstream URL — where they would have gone had the person
/// opened the site directly.
///
/// Byte-level on purpose: a proxied page may be any charset, and nothing but the
/// few dozen bytes inserted may change.
fn inject_base(body: &[u8], base: &reqwest::Url) -> Vec<u8> {
    let href = base.as_str().replace('&', "&amp;").replace('"', "&quot;");
    let tag = format!("<base href=\"{href}\">");
    // Right after the opening `<head …>` tag when there is one; at the very
    // top otherwise (a fragment, a document with no head — a `<base>` outside
    // head is still honoured, the parser moves it in).
    let at = find_ascii_case_insensitive(body, b"<head")
        .and_then(|start| body[start..].iter().position(|b| *b == b'>').map(|o| start + o + 1))
        .unwrap_or(0);
    let mut out = Vec::with_capacity(body.len() + tag.len());
    out.extend_from_slice(&body[..at]);
    out.extend_from_slice(tag.as_bytes());
    out.extend_from_slice(&body[at..]);
    out
}

/// The relay a framed page needs: without it a link pressed inside the page
/// navigates the FRAME to the site, most sites refuse to be framed
/// (`X-Frame-Options`), and the reader gets a blank rectangle in a viewer whose
/// only way on is Back. Every way a page LEAVES itself is handed to the app
/// instead, which routes it like any other link — so reading on keeps the bar,
/// the Back button and the same window:
///
/// - a link click (whatever its `target`), because a `_blank` anchor is a
///   Chromium window with no chrome on this client, which strands the app just
///   as thoroughly as a frame walked onto an unframeable site;
/// - `window.open`, for the same reason (it returns null: there is no window);
/// - a form submit — a GET is serialised into the address the app opens, and a
///   POST is reported with its fields (`thedoreyExternalPost` +
///   `thedoreyExternalForm`), which the app hands back to the gateway's proxy
///   as a `?form=` body — the site receives the POST it expected, and the frame
///   only ever loads a GET;
/// - a nested `<iframe src>`, rewritten through this proxy so a page that
///   frames another page renders it rather than an empty box.
///
/// `postMessage` goes to `window.top` with `'*'`: the frame's origin is opaque
/// (the file is served by this gateway but sandboxed without
/// `allow-same-origin`), and the receiving page walks the sender's ancestors
/// back to its own frame before believing a word of it. `top` rather than
/// `parent` because a nested frame's parent is the proxied page, not the app.
const LINK_RELAY_SCRIPT: &str = r#"<script>(function(){
if(window.__thedoreyRelay)return;
window.__thedoreyRelay=1;
function isHttp(u){return /^https?:/i.test(u)}
function abs(u){try{return new URL(u,document.baseURI)}catch(_){return null}}
function send(m){try{window.top.postMessage(m,'*')}catch(_){if(m.thedoreyExternalLink){window.location.href=m.thedoreyExternalLink}}}
window.open=function(u){var a=u?abs(u):null;if(a&&isHttp(a.href))send({thedoreyExternalLink:a.href});return null};
document.addEventListener('click',function(e){
if(e.defaultPrevented||e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
var t=e.target,a=t&&t.closest?t.closest('a[href]'):null;
if(!a)return;
var u=a.href;
if(!isHttp(u))return;
e.preventDefault();
send({thedoreyExternalLink:u});
},true);
document.addEventListener('submit',function(e){
var f=e.target;
if(!f||f.tagName!=='FORM')return;
var m=(f.getAttribute('method')||'get').toLowerCase();
var a=abs(f.getAttribute('action')||document.baseURI);
if(!a||!isHttp(a.href))return;
e.preventDefault();
var q=[];
try{new FormData(f).forEach(function(v,k){if(typeof v==='string')q.push(encodeURIComponent(k)+'='+encodeURIComponent(v))})}catch(_){}
if(m!=='get'){send({thedoreyExternalPost:a.href,thedoreyExternalForm:q.join('&')});return}
var base=a.href.split('#')[0];
send({thedoreyExternalLink:q.length?base+(base.indexOf('?')>=0?'&':'?')+q.join('&'):base});
},true);
function fix(f){
if(!f)return;
var s=f.getAttribute('src');
if(!s)return;
var a=abs(s);
if(!a||!isHttp(a.href))return;
if(a.pathname.indexOf('/__lan/proxy')===0)return;
f.setAttribute('src','/__lan/proxy?url='+encodeURIComponent(a.href));
}
function sweep(){
var framed=document.querySelectorAll('iframe[src]');
for(var i=0;i<framed.length;i++)fix(framed[i]);
}
sweep();
try{new MutationObserver(sweep).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src']})}catch(_){}
})();</script>"#;

/// Put the relay at the end of a proxied HTML document (before `</body>` when
/// there is one, so a site's own trailing markup still runs first).
fn inject_link_relay(body: &[u8]) -> Vec<u8> {
    let at = find_ascii_case_insensitive(body, b"</body").unwrap_or(body.len());
    let mut out = Vec::with_capacity(body.len() + LINK_RELAY_SCRIPT.len());
    out.extend_from_slice(&body[..at]);
    out.extend_from_slice(LINK_RELAY_SCRIPT.as_bytes());
    out.extend_from_slice(&body[at..]);
    out
}

fn find_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle))
}

/// True when a proxied response is an HLS playlist (by content type or path).
#[cfg(test)]
mod base_tests {
    use super::{find_ascii_case_insensitive, inject_base, inject_link_relay, LINK_RELAY_SCRIPT};

    fn url(raw: &str) -> reqwest::Url {
        reqwest::Url::parse(raw).expect("test url")
    }

    #[test]
    fn the_base_lands_right_after_the_head_tag() {
        let body = b"<!doctype html><html><HEAD data-x=\"1\"><title>t</title></head></html>";
        let out = String::from_utf8(inject_base(body, &url("https://example.test/a/b")))
            .expect("utf8");
        assert_eq!(
            out,
            "<!doctype html><html><HEAD data-x=\"1\"><base href=\"https://example.test/a/b\"><title>t</title></head></html>"
        );
    }

    #[test]
    fn a_document_without_a_head_still_gets_the_base() {
        let out = String::from_utf8(inject_base(b"<p>hi</p>", &url("https://example.test/x")))
            .expect("utf8");
        assert_eq!(out, "<base href=\"https://example.test/x\"><p>hi</p>");
    }

    #[test]
    fn a_base_href_is_escaped_and_unreadable_bytes_are_untouched() {
        // A page in any charset must survive byte for byte apart from the tag:
        // the href's own `&` is the one thing that has to be escaped.
        let body: &[u8] = b"<head></head><p>\xff\xfe</p>";
        let out = inject_base(body, &url("https://example.test/a?x=1&y=2"));
        assert_eq!(
            out,
            b"<head><base href=\"https://example.test/a?x=1&amp;y=2\"></head><p>\xff\xfe</p>"
                .to_vec()
        );
    }

    #[test]
    fn the_relay_goes_in_before_the_body_ends() {
        let out = String::from_utf8(inject_link_relay(b"<p>x</p></BODY></html>")).expect("utf8");
        assert_eq!(out, format!("<p>x</p>{LINK_RELAY_SCRIPT}</BODY></html>"));
    }

    #[test]
    fn a_document_without_a_body_gets_the_relay_appended() {
        let out = String::from_utf8(inject_link_relay(b"<p>x</p>")).expect("utf8");
        assert_eq!(out, format!("<p>x</p>{LINK_RELAY_SCRIPT}"));
    }

    #[test]
    fn the_relay_posts_the_href_the_app_reads() {
        // The keys and the shape are a contract with `external-link.util.ts`.
        assert!(LINK_RELAY_SCRIPT.starts_with("<script>"));
        assert!(LINK_RELAY_SCRIPT.ends_with("</script>"));
        assert!(LINK_RELAY_SCRIPT.contains("window.top.postMessage(m,'*')"));
        assert!(LINK_RELAY_SCRIPT.contains("thedoreyExternalLink:u"));
        assert!(LINK_RELAY_SCRIPT.contains("thedoreyExternalLink:a.href"));
        assert!(LINK_RELAY_SCRIPT.contains("thedoreyExternalPost:a.href,thedoreyExternalForm:q.join('&')"));
        assert_eq!(LINK_RELAY_SCRIPT.matches("<script").count(), 1);
    }

    #[test]
    fn the_relay_hands_over_everything_that_leaves_the_page() {
        // A click, a scripted window, a form and a nested frame are four ways
        // out of a framed page; each one left unattended is a blank rectangle
        // (or, for `window.open` on the kiosk, a window with no way back).
        assert!(LINK_RELAY_SCRIPT.contains("addEventListener('click'"));
        assert!(LINK_RELAY_SCRIPT.contains("addEventListener('submit'"));
        assert!(LINK_RELAY_SCRIPT.contains("window.open=function"));
        assert!(LINK_RELAY_SCRIPT.contains("new FormData(f)"));
        assert!(LINK_RELAY_SCRIPT.contains("document.baseURI"));
        assert!(LINK_RELAY_SCRIPT.contains("querySelectorAll('iframe[src]')"));
        assert!(LINK_RELAY_SCRIPT.contains("MutationObserver"));
        // The guard that stops the sweep re-wrapping its own rewrite (and the
        // observer loop that would follow).
        assert!(LINK_RELAY_SCRIPT.contains("indexOf('/__lan/proxy')===0"));
    }

    #[test]
    fn a_form_body_is_read_from_the_query_or_refused_whole() {
        // The keys are the contract with `external-link.util.ts`: the app sends
        // the pairs it was handed, percent-encoded once, and the gateway decodes
        // them into the body reqwest posts.
        assert_eq!(super::proxy_form_from_query("url=x"), super::FormBody::Absent);
        // The app encodes the WHOLE body once, so its own separators arrive as
        // `%26` and the query's `&` still splits parameters — which is what
        // makes `form=` safe next to `url=` (and next to Reload's `r=`).
        assert_eq!(
            super::proxy_form_from_query("url=x&form=q%3Dtoyota%20camry%26scope%3Dall"),
            super::FormBody::Body("q=toyota camry&scope=all".to_string())
        );
        assert_eq!(
            super::proxy_form_from_query("url=x&form=q%3Dcat&r=2"),
            super::FormBody::Body("q=cat".to_string())
        );
        // A form with no fields is a POST of nothing, not a GET.
        assert_eq!(
            super::proxy_form_from_query("url=x&form="),
            super::FormBody::Body(String::new())
        );
        let huge = format!("url=x&form={}", "a".repeat(super::MAX_FORM_BYTES + 1));
        assert_eq!(super::proxy_form_from_query(&huge), super::FormBody::TooLarge);
    }

    #[test]
    fn the_head_search_ignores_case_and_missing_needles() {
        assert_eq!(find_ascii_case_insensitive(b"xx<HeAd>", b"<head"), Some(2));
        assert_eq!(find_ascii_case_insensitive(b"<body>", b"<head"), None);
        assert_eq!(find_ascii_case_insensitive(b"", b"<head"), None);
    }
}

/// True when a proxied response is an HLS playlist (by content type or path).
fn is_hls_playlist(url: &str, content_type: &str) -> bool {
    if content_type.to_ascii_lowercase().contains("mpegurl") {
        return true;
    }
    let path = url.split(|c| c == '?' || c == '#').next().unwrap_or(url);
    path.to_ascii_lowercase().ends_with(".m3u8")
}

/// Absolute-ize every URI in an HLS playlist against the upstream (final) URL
/// and wrap it in this gateway's own /__lan/proxy.
///
/// hls.js resolves playlist-relative URIs against the URL IT fetched the
/// playlist from — on the LAN that is `/__lan/proxy?url=…`, so relative
/// children (Samsung TV Plus masters carry `1539795/playlist_1.m3u8?sid=…`)
/// collapse to `/__lan/1539795/…`, miss the proxy entirely and land on the
/// SPA catch-all: the "HTML instead of media" failure.
///
/// Children are then wrapped as same-origin /__lan/proxy URLs rather than
/// left as bare upstream URLs: the LAN shim only intercepts JS fetches
/// (fetch/XHR/src-setters), but a browser playing natively (`video.src` on
/// WebKit/Safari — hls.js never runs) fetches playlist children ITSELF with
/// no interception, which would send segments straight to the CDN. A
/// same-origin proxied URI is followed through the gateway by every
/// consumer: hls.js (plain same-origin fetch, no double rewrite) and native
/// HLS alike. Range/Content-Range/Accept-Ranges pass through the proxy
/// untouched, so byte-range segments and DVR seeking keep working.
fn rewrite_hls_playlist(body: &str, base: &reqwest::Url) -> String {
    let proxied = |abs: &reqwest::Url| -> String {
        format!(
            "/__lan/proxy?url={}",
            percent_encoding::utf8_percent_encode(abs.as_str(), percent_encoding::NON_ALPHANUMERIC,)
        )
    };
    let mut out = String::with_capacity(body.len() + 256);
    for line in body.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed.starts_with("#EXT") {
            // URI="..." attributes (EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF,
            // EXT-X-SESSION-KEY, EXT-X-MAP, …): the value may contain commas
            // and colons, so capture up to the closing quote.
            if let Some(k) = trimmed.find("URI=\"") {
                let vstart = k + 5;
                if let Some(rend) = trimmed[vstart..].find('"') {
                    if let Ok(abs) = base.join(&trimmed[vstart..vstart + rend]) {
                        out.push_str(&trimmed[..vstart]);
                        out.push_str(&proxied(&abs));
                        out.push('"');
                        out.push_str(&trimmed[vstart + rend + 1..]);
                        out.push('\n');
                        continue;
                    }
                }
            }
        } else if !trimmed.is_empty() {
            // Variant playlist lines (master) and segment/init lines (media).
            if let Ok(abs) = base.join(trimmed) {
                out.push_str(&proxied(&abs));
                out.push('\n');
                continue;
            }
        }
        out.push_str(trimmed);
        out.push('\n');
    }
    out
}

/// Host-side media proxy: the LAN browser asks the gateway to fetch a 3rd-party
/// URL so providers see the host machine, never the client — the same origin
/// behavior the desktop webview gets from the Rust http plugin. Range and
/// Content-Range pass through for HLS seeking, redirects are followed, and a
/// `?form=` body turns the upstream request into a POST (see `FormBody`).
/// HLS playlist bodies are buffered and rewritten (see rewrite_hls_playlist);
/// everything else streams straight through.
fn proxy_get(app: &AppHandle, req: Request, url: &str, form: FormBody) {
    proxy_get_with(crate::artwork_cache::dir(app).ok(), req, url, form);
}

/// What a `/__lan/proxy` request carries as a form body.
///
/// A framed page cannot POST: an iframe's `src` is a GET, and the app's viewer
/// refuses to walk the frame onto a site that answers a submit (it would leave
/// the blank rectangle the viewer exists to prevent). So the relay reports the
/// submit, the app asks the gateway for `?url=…&form=<urlencoded pairs>`, and
/// THAT is a GET the frame can load while the request the site receives is the
/// POST it expected. DuckDuckGo Lite, most forum searches and every login form
/// are otherwise a dead end inside the viewer.
#[derive(Debug, Clone, PartialEq, Eq)]
enum FormBody {
    /// A plain GET, and the only shape eligible for the artwork cache.
    Absent,
    /// POST these `application/x-www-form-urlencoded` pairs.
    Body(String),
    /// A `form=` too large to forward. Refused rather than downgraded to a GET,
    /// which would look like the site had ignored the press.
    TooLarge,
}

/// Largest form body the proxy forwards. A search box is a few hundred bytes;
/// the cap is what stops a proxied page using this gateway to POST a megabyte
/// anywhere it likes.
const MAX_FORM_BYTES: usize = 64 * 1024;

fn proxy_form_from_query(query: &str) -> FormBody {
    let Some(raw) = query.split('&').find_map(|kv| kv.strip_prefix("form=")) else {
        return FormBody::Absent;
    };
    let body = percent_encoding::percent_decode_str(raw)
        .decode_utf8_lossy()
        .to_string();
    if body.len() > MAX_FORM_BYTES {
        FormBody::TooLarge
    } else {
        // An empty body is still a POST: a form with only a submit button
        // sends nothing, and turning that into a GET asks for a different page.
        FormBody::Body(body)
    }
}

/// The proxy itself, with the artwork cache directory passed in (`None` = no
/// cache: a plain pass-through, which is also how the header test drives it).
fn proxy_get_with(cache: Option<PathBuf>, req: Request, url: &str, form: FormBody) {
    // Artwork (station logos, posters, podcast art) is served from the disk
    // cache the desktop webview fills too: the first client pays for the
    // download, every later page load costs nothing — not even a conditional
    // request to the provider.
    if form == FormBody::Absent {
        if let Some(dir) = cache.as_deref() {
            if let Some((path, mime)) = crate::artwork_cache::cached(dir, url) {
                return serve_cached_image(req, &path, mime);
            }
        }
    }
    let mut call = match &form {
        FormBody::Body(pairs) => proxy_client()
            .post(url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(pairs.clone()),
        _ => proxy_client().get(url),
    };
    if let Some(range) = get_header(&req, "range") {
        call = call.header("Range", range);
    }
    if let Some(accept) = get_header(&req, "accept") {
        call = call.header("Accept", accept);
    }
    // Static UA, never the client's: forwarding the browser UA let every
    // CDN fingerprint the LAN viewer (browser+OS version). A browser-family
    // token keeps UA-gated CDNs happy without identifying the viewer.
    call = call.header(
        "User-Agent",
        format!(
            "Mozilla/5.0 (X11; Linux) thedorey/{}",
            env!("CARGO_PKG_VERSION")
        ),
    );
    let mut resp = match call.send() {
        Ok(r) => r,
        Err(e) => return text(req, 502, &format!("proxy fetch failed: {e}")),
    };
    let status = resp.status().as_u16();
    // Redirects were followed: relative URIs must resolve against the FINAL url.
    let final_url = resp.url().clone();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let playlist =
        (200..300).contains(&status) && is_hls_playlist(final_url.as_str(), &content_type);
    let mut headers = vec![header("Content-Type", &content_type)];
    for name in ["accept-ranges", "content-range"] {
        if let Some(v) = resp.headers().get(name).and_then(|v| v.to_str().ok()) {
            let canon = name
                .split('-')
                .map(|p| {
                    let mut c = p.chars();
                    match c.next() {
                        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                        None => String::new(),
                    }
                })
                .collect::<Vec<_>>()
                .join("-");
            headers.push(header(&canon, v));
        }
    }
    let mut data_len: Option<usize> = None;
    // An HTML document is what the app's own viewer frames (`/external`), and
    // that frame's URL is THIS gateway's, so the page's relative URIs would
    // resolve here and land on the SPA fallback — every image as index.html.
    // A `<base>` for the upstream URL is what keeps them pointing at the site.
    let html = !playlist
        && status == 200
        && get_header(&req, "range").is_none()
        && content_type.to_ascii_lowercase().starts_with("text/html");
    if html {
        let mut bytes = Vec::new();
        if resp
            .by_ref()
            .take(MAX_HTML_BYTES + 1)
            .read_to_end(&mut bytes)
            .is_err()
        {
            return text(req, 502, "proxy fetch failed: read error");
        }
        if (bytes.len() as u64) <= MAX_HTML_BYTES {
            let rewritten = inject_link_relay(&inject_base(&bytes, &final_url));
            data_len = Some(rewritten.len());
            headers.push(header("Content-Length", &rewritten.len().to_string()));
            let _ = req.respond(Response::new(
                StatusCode(status),
                headers,
                Box::new(Cursor::new(rewritten)),
                data_len,
                None,
            ));
            return;
        }
        // Bigger than the rewrite cap: the client still gets the whole page,
        // chunked and without the `<base>` — a buffer that size is not worth it.
        let _ = req.respond(Response::new(
            StatusCode(status),
            headers,
            Box::new(Cursor::new(bytes).chain(resp)),
            None,
            None,
        ));
        return;
    }
    let body: Box<dyn Read + Send>;
    // Images are small and immutable enough to keep: buffer them, store them,
    // and serve the very bytes we already read. A Range request (seeking in a
    // media file that happens to say image/*) is never cached.
    let cacheable_image = !playlist
        && form == FormBody::Absent
        && status == 200
        && content_type.to_ascii_lowercase().starts_with("image/")
        && get_header(&req, "range").is_none();
    if cacheable_image {
        let mut bytes = Vec::new();
        // A lying content-length cannot fill the disk: read one byte past the
        // cap, and stream the remainder through when it is a genuine big image.
        let read = resp
            .by_ref()
            .take(crate::artwork_cache::MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes);
        if let Err(e) = read {
            return text(req, 502, &format!("proxy fetch failed: {e}"));
        }
        let fits = (bytes.len() as u64) <= crate::artwork_cache::MAX_FILE_BYTES;
        if fits {
            if let Some(dir) = cache.as_deref() {
                crate::artwork_cache::store(dir, url, &content_type, &bytes);
            }
            data_len = Some(bytes.len());
            body = Box::new(Cursor::new(bytes));
        } else {
            // Too large to cache: the client still gets the whole image, from
            // the buffered head plus the rest of the upstream stream.
            if let Some(l) = resp.content_length() {
                headers.push(header("Content-Length", &l.to_string()));
            }
            body = Box::new(Cursor::new(bytes).chain(resp));
        }
        if let Some(l) = data_len {
            headers.push(header("Content-Length", &l.to_string()));
        }
        let _ = req.respond(Response::new(
            StatusCode(status),
            headers,
            body,
            data_len,
            None,
        ));
        return;
    }
    if playlist {
        let mut bytes = Vec::new();
        if resp.copy_to(&mut bytes).is_err() {
            return text(req, 502, "proxy fetch failed: read error");
        }
        let rewritten = rewrite_hls_playlist(&String::from_utf8_lossy(&bytes), &final_url);
        data_len = Some(rewritten.len());
        body = Box::new(Cursor::new(rewritten.into_bytes()));
    } else {
        if let Some(l) = resp.content_length() {
            headers.push(header("Content-Length", &l.to_string()));
        }
        body = Box::new(resp);
    }
    if let Some(l) = data_len {
        headers.push(header("Content-Length", &l.to_string()));
    }
    let _ = req.respond(Response::new(
        StatusCode(status),
        headers,
        body,
        data_len,
        None,
    ));
}

/// Respond with a cached image straight off disk (no upstream request at
/// all). Content-Length is the file size; the browser's own HTTP cache is told
/// it can keep it for a day.
fn serve_cached_image(req: Request, path: &std::path::Path, mime: &str) {
    let Ok(file) = std::fs::File::open(path) else {
        return text(req, 404, "cached artwork missing");
    };
    let Ok(meta) = file.metadata() else {
        return text(req, 404, "cached artwork unreadable");
    };
    let size = meta.len();
    let headers = vec![
        header("Content-Type", mime),
        header("Content-Length", &size.to_string()),
        header("Cache-Control", "public, max-age=86400"),
    ];
    let _ = req.respond(Response::new(
        StatusCode(200),
        headers,
        Box::new(file) as Box<dyn Read + Send>,
        Some(size as usize),
        None,
    ));
}

/// Commands a LAN client may call — minus one irreversible argument value.
/// `library_organize` is a real LAN feature (the recordings page's Organize
/// button is a two-press consolidate, dry run first), so it is not denied
/// outright like `open_external_url`. But `delete_failed` and `recover`
/// DELETE media, and
/// the gateway's only access control is private-IP + same-origin with no
/// per-user auth — so that one action stays a desktop decision. Returns the
/// refusal sentence.
/// The aircraft tracker is ONE decoder owned by the box's process: a remote LAN
/// browser may stop showing aircraft, but it may not stop the shared decoder —
/// closing a LAN tab would otherwise leave the box deaf. The box's own page
/// (loopback, e.g. the browser kiosk) can still stop it.
fn lan_adsb_stop_refused(cmd: &str, loopback: bool) -> bool {
    cmd == "adsb_stop" && !loopback
}

fn lan_arg_refused(cmd: &str, body: &InvokeBody) -> Option<&'static str> {
    if cmd == "music_library_organize" {
        // Only a preview may come from the LAN; deleting songs is a desktop action.
        let dry = match body {
            InvokeBody::Json(v) => v.get("dryRun").and_then(|d| d.as_bool()).unwrap_or(true),
            _ => true,
        };
        return if dry {
            None
        } else {
            Some("cleaning the music library is a desktop action — refused over the LAN")
        };
    }
    if cmd != "library_organize" {
        return None;
    }
    let InvokeBody::Json(value) = body else {
        return None;
    };
    // Decide through the SAME parser the command will use: `Action::parse`
    // accepts "delete_failed", "delete-failed", "prune_failed" and any
    // casing, so a literal match here would be bypassable with an alias.
    let raw = value
        .get("action")
        .and_then(|action| action.as_str())
        .unwrap_or("");
    match crate::library_organize::Action::parse(raw) {
        Ok(crate::library_organize::Action::DeleteFailed) => {
            Some("deleting failed captures is a desktop action — refused over the LAN")
        }
        // `recover` deletes a partial capture and rebooks its airing with no
        // preview of its own, so it is the same class of decision.
        Ok(crate::library_organize::Action::Recover) => {
            Some("repairing partial recordings (marking, deleting and rebooking) is a desktop action — refused over the LAN")
        }
        // Joining an airing's segments REPLACES the first file and deletes the
        // others, which is the same class of decision as deleting a failed row
        // — but a PREVIEW joins and deletes nothing, and the recordings page is
        // the surface that would ask "what would join?" from a TV. So the dry
        // run is allowed (the same split `music_library_organize` uses) and only
        // the apply is a desktop action.
        Ok(crate::library_organize::Action::MergeSegments) => {
            let dry = value
                .get("dryRun")
                .and_then(|d| d.as_bool())
                .unwrap_or(true);
            if dry {
                None
            } else {
                Some("joining and deleting capture segments is a desktop action — refused over the LAN")
            }
        }
        _ => None,
    }
}

fn ipc(app: AppHandle, mut req: Request, cmd: String) {
    if DENIED_PREFIXES.iter().any(|p| cmd.starts_with(p)) {
        return text(req, 403, "command not available over LAN");
    }
    // A Facebook sign-in opens a consent page on the box's OWN screen and waits
    // for the code on that host's loopback listener. A page served to THIS host
    // (the kiosk's own `http://127.0.0.1:8780`) is the box talking to itself and
    // may start one; a browser on another device may not, because it could not
    // reach the consent page (nor the listener) and would only block this host
    // for up to four minutes. `facebook_begin` is the same flow, split so the
    // page can show the consent screen itself — same rule, same reason.
    // Read-only status stays reachable from everywhere. `facebook_verify` SPENDS
    // the token the same way (it is the only reader it has), so it follows the
    // same rule for the same reason.
    if (cmd == "facebook_sign_in" || cmd == "facebook_begin" || cmd == "facebook_verify")
        && !peer_is_loopback(&req)
    {
        return text(
            req,
            403,
            "signing in to Facebook opens a browser on the box — a desktop action, refused over the LAN",
        );
    }
    // A Kroger cart is a person's own basket: signing in opens a consent page on
    // the box and the add WRITES to that account, so both are the host's own
    // page. The READ-ONLY status stays reachable from everywhere, which is how a
    // LAN tab can still say whether this machine holds a sign-in.
    if (cmd == "kroger_cart_begin" || cmd == "kroger_cart_add" || cmd == "kroger_cart_sign_out")
        && !peer_is_loopback(&req)
    {
        return text(
            req,
            403,
            "adding to a Kroger cart signs in on the box — a desktop action, refused over the LAN",
        );
    }
    // A YouTube sign-in binds a loopback listener on the HOST and the callback
    // lands there, so a browser on another device could neither show the consent
    // page usefully nor receive the answer — and the two playlist commands WRITE
    // to the person's own account. Read-only status, search and playlist listing
    // stay reachable from everywhere, which is how a LAN tab can still show the
    // channel and search it.
    if matches!(
        cmd.as_str(),
        "youtube_begin" | "youtube_sign_out" | "youtube_playlist_create" | "youtube_playlist_add"
    ) && !peer_is_loopback(&req)
    {
        return text(
            req,
            403,
            "signing in to YouTube opens a browser on the box and writing a playlist changes that account — a desktop action, refused over the LAN",
        );
    }
    // `steam_key_set` is deliberately NOT refused here, even though it writes a
    // credential. The person holding the key is usually at a DESK, with the key
    // in a browser on the other machine, and this box may be a headless server
    // with no page of its own to paste it into — refusing the LAN made the key
    // reachable only by standing at a box that has no keyboard. It is the same
    // shape as Auto.dev's, VinAudit's, Kroger's and the Twitch client id, all
    // of which About already writes over the LAN, and nothing it buys is a
    // privilege: the key only reads public store facts and a public player
    // count, and it is never sent back to any client.
    // A Steam sign-in binds a loopback listener on the HOST and Steam returns to
    // it, so a browser on another device could neither finish the flow nor make
    // the callback reachable; signing out changes this machine's session. The
    // read-only account answer stays reachable from everywhere, so a LAN tab can
    // still name who is signed in.
    if (cmd == "steam_openid_begin" || cmd == "steam_sign_out") && !peer_is_loopback(&req) {
        return text(
            req,
            403,
            "signing in to Steam opens a browser on the box and listens on its loopback address — a desktop action, refused over the LAN",
        );
    }
    // `desktop_app_launch` is reachable from a LAN peer ON PURPOSE: `/remote`
    // is the control surface for the box's OWN screen (a kiosk whose IR
    // receiver the kernel refuses), and starting Steam Link there is a screen
    // action like a D-pad press. What bounds it is the shell's allowlist — the
    // body names an ID from `launcher::APPS`, never a program — so a peer can
    // start nothing the box would not offer on its own page.
    if lan_adsb_stop_refused(&cmd, peer_is_loopback(&req)) {
        return text(
            req,
            403,
            "stopping the aircraft tracker is a desktop action — refused over the LAN; this page only stops its own view",
        );
    }
    let mut body = Vec::new();
    if req.as_reader().read_to_end(&mut body).is_err() {
        return text(req, 400, "bad body");
    }
    // The shim forwards the original IPC headers as `x-lan-h-<name>`.
    let mut headers = tauri::http::HeaderMap::new();
    for h in req.headers() {
        let name = h.field.as_str().as_str().to_ascii_lowercase();
        if let Some(orig) = name.strip_prefix("x-lan-h-") {
            if let (Ok(n), Ok(v)) = (
                tauri::http::HeaderName::from_bytes(orig.as_bytes()),
                tauri::http::HeaderValue::from_str(h.value.as_str()),
            ) {
                headers.insert(n, v);
            }
        }
    }
    let is_raw = get_header(&req, "content-type")
        .map(|c| c.starts_with("application/octet-stream"))
        .unwrap_or(false);
    let body = if is_raw {
        InvokeBody::Raw(body)
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => InvokeBody::Json(v),
            Err(_) => return text(req, 400, "invalid JSON"),
        }
    };

    if let Some(reason) = lan_arg_refused(&cmd, &body) {
        return text(req, 403, reason);
    }

    // cmd is moved into the InvokeRequest below; capture the leniency flag now.
    let lenient = is_lenient_ipc_command(&cmd);
    // Normally every call — app commands AND plugin commands — round-trips
    // through the main webview's IPC handler, which is what gives a LAN client
    // exactly the desktop's behaviour. A process with no webview at all still
    // answers APP commands: the generated direct-call table (commands_dispatch)
    // exists for precisely this case. A plugin command has no such table, so it
    // is refused by name rather than leaving the caller guessing.
    if app.get_webview_window("main").is_none() {
        return match &body {
            InvokeBody::Json(value) => match crate::commands_dispatch::dispatch(&app, &cmd, value) {
                Ok(v) => {
                    let s = serde_json::to_string(&v).unwrap_or_else(|_| "null".into());
                    let _ = req.respond(
                        Response::from_string(s)
                            .with_header(header("Content-Type", "application/json")),
                    );
                }
                Err(e) => {
                    if lenient {
                        let _ = req.respond(
                            Response::from_string("null")
                                .with_header(header("Content-Type", "application/json")),
                        );
                    } else {
                        let s = serde_json::to_string(&e).unwrap_or_else(|_| "\"error\"".into());
                        let _ = req.respond(
                            Response::from_string(s)
                                .with_status_code(StatusCode(500))
                                .with_header(header("Content-Type", "application/json")),
                        );
                    }
                }
            },
            InvokeBody::Raw(_) => text(
                req,
                503,
                "this host runs without a webview: raw IPC bodies need one (plugin commands are not available)",
            ),
        };
    }
    let Some(webview) = app.get_webview_window("main") else {
        return text(req, 503, "main window unavailable");
    };
    let url = webview
        .url()
        .unwrap_or_else(|_| "tauri://localhost".parse().unwrap());
    let request = InvokeRequest {
        cmd,
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url,
        body,
        headers,
        invoke_key: app.invoke_key().to_string(),
    };

    let (tx, rx) = mpsc::sync_channel(1);
    webview.as_ref().clone().on_message(
        request,
        Box::new(move |_w, _cmd, response, _cb, _err| {
            let _ = tx.send(response);
        }),
    );
    match rx.recv() {
        Ok(InvokeResponse::Ok(InvokeResponseBody::Json(s))) => {
            let _ = req.respond(
                Response::from_string(s).with_header(header("Content-Type", "application/json")),
            );
        }
        Ok(InvokeResponse::Ok(InvokeResponseBody::Raw(b))) => {
            let _ = req.respond(
                Response::from_data(b)
                    .with_header(header("Content-Type", "application/octet-stream")),
            );
        }
        Ok(InvokeResponse::Err(e)) => {
            if lenient {
                // Expected cleanup no-op (body already finished) — resolve
                // the caller's promise with null instead of a console-500.
                let _ = req.respond(
                    Response::from_string("null")
                        .with_header(header("Content-Type", "application/json")),
                );
            } else {
                let s = serde_json::to_string(&e.0).unwrap_or_else(|_| "\"error\"".into());
                let _ = req.respond(
                    Response::from_string(s)
                        .with_status_code(StatusCode(500))
                        .with_header(header("Content-Type", "application/json")),
                );
            }
        }
        Err(_) => text(req, 500, "no response"),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        asset_cache_control, asset_etag, client_accepts_gzip, corrected_mime, etag_matches,
        gzip_bytes, is_compressible_mime, is_hashed_asset, is_html_shell,
        is_lenient_ipc_command, is_shell_origin, lan_adsb_stop_refused, lan_arg_refused,
        mime_for, pad_sse, peer_allowed, proxy_get_with, proxy_target_from_query,
        rewrite_asset_hls_playlist, rewrite_hls_playlist, SSE_MIN_MESSAGE,
    };
    use tauri::ipc::InvokeBody;

    /// A small SSE event must fill one 8 KiB copy buffer, or tiny_http keeps it
    /// buffered and the phone remote's key never reaches the screen.
    #[test]
    fn every_sse_message_is_padded_past_tiny_https_buffer() {
        let event = pad_sse("data: {\"event\":\"remote://key\",\"payload\":\"home\"}\n\n".to_string());
        assert!(event.len() >= SSE_MIN_MESSAGE);
        assert!(event.starts_with("data: {\"event\":\"remote://key\""));
        assert!(event.ends_with(":\n"));
        // Padding is comment lines only: EventSource ignores them.
        let padding = &event["data: {\"event\":\"remote://key\",\"payload\":\"home\"}\n\n".len()..];
        assert!(padding.chars().all(|c| c == ':' || c == '\n'));
        // A long message is left as it is.
        let long = "x".repeat(SSE_MIN_MESSAGE + 10);
        assert_eq!(pad_sse(long.clone()), long);
    }

    /// The app's own webview is the ONE cross-origin caller the asset route
    /// accepts (WebKitGTK cannot play `asset://` media, so the shell streams
    /// local captures from this gateway). It must stay exactly the shell's
    /// origins — a LAN page's origin is its own host, never these.
    #[test]
    fn only_the_shell_origin_passes_the_same_origin_gate() {
        assert!(is_shell_origin("tauri://localhost"));
        assert!(is_shell_origin("http://tauri.localhost"));
        assert!(is_shell_origin("https://tauri.localhost"));
        assert!(is_shell_origin(" TAURI://LOCALHOST "));

        assert!(!is_shell_origin("http://192.0.2.237:8780"));
        assert!(!is_shell_origin("http://evil.example"));
        assert!(!is_shell_origin("http://tauri.localhost.evil.example"));
        assert!(!is_shell_origin("https://localhost"));
        assert!(!is_shell_origin(""));
    }
    /// The proxy is the privacy boundary for LAN viewers: it must send ONLY
    /// static identity upstream — never the client's
    /// UA/Cookie/Referer/Accept-Language (2026-10-06: forwarding the browser
    /// UA fingerprinted every viewer to media CDNs). Drives proxy_get
    /// against a local echo server and asserts the exact request head that
    /// would reach the third party.
    #[test]
    fn proxy_sends_static_identity_and_strips_client_headers() {
        use std::io::{Read as _, Write as _};
        use tiny_http::{Header, Method, Request};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let echo = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut head = Vec::new();
            let mut buf = [0u8; 1024];
            // Read until the end of the request head.
            loop {
                let n = sock.read(&mut buf).unwrap();
                head.extend_from_slice(&buf[..n]);
                if n == 0 || head.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let _ = sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
            );
            String::from_utf8_lossy(&head).to_string()
        });

        let target = proxy_target_from_query(&format!("url=http://{addr}/seg000.ts")).unwrap();
        let req: Request = tiny_http::TestRequest::new()
            .with_method(Method::Get)
            .with_path("/__lan/proxy")
            .with_header(Header::from_bytes("User-Agent", "Edge/140.0.0.0 Tracking-UA").unwrap())
            .with_header(Header::from_bytes("Cookie", "stitcherDeviceId=LEAKED").unwrap())
            .with_header(Header::from_bytes("Referer", "http://media-box:8780/guide").unwrap())
            .with_header(Header::from_bytes("Accept-Language", "en-US,en;q=0.9").unwrap())
            .into();
        proxy_get_with(None, req, &target, super::FormBody::Absent);

        let head = echo.join().unwrap();
        let head_lc = head.to_ascii_lowercase();
        // reqwest lower-cases header names on the wire.
        assert!(
            head_lc.contains("user-agent: mozilla/5.0 (x11; linux) thedorey/"),
            "static UA missing: {head}"
        );
        assert!(!head_lc.contains("edge/140"), "client UA leaked: {head}");
        assert!(!head_lc.contains("cookie"), "cookie leaked: {head}");
        assert!(!head_lc.contains("referer"), "referer leaked: {head}");
        assert!(
            !head_lc.contains("accept-language"),
            "accept-language leaked: {head}"
        );
    }

    fn proxied(url: &str) -> String {
        format!(
            "/__lan/proxy?url={}",
            percent_encoding::utf8_percent_encode(url, percent_encoding::NON_ALPHANUMERIC)
        )
    }

    #[test]
    fn wraps_relative_variant_and_segment_lines_into_the_proxy() {
        let base = reqwest::Url::parse("https://tvee.example/playlist.m3u8?sid=1").unwrap();
        let body = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS=\"avc1\"\n1539795/playlist_1.m3u8?sid=1\n";
        let out = rewrite_hls_playlist(body, &base);
        assert!(out.starts_with("#EXTM3U\n"));
        assert!(out.contains("CODECS=\"avc1\"\n"));
        assert!(out.contains(&format!(
            "{}\n",
            proxied("https://tvee.example/1539795/playlist_1.m3u8?sid=1")
        )));
    }

    #[test]
    fn wraps_uri_attributes_absolute_or_relative() {
        let base = reqwest::Url::parse("https://tvee.example/1539795/playlist.m3u8").unwrap();
        let body = "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"en\",URI=\"audio/en/playlist.m3u8\"\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=2,URI=\"https://other.example/iframes.m3u8\"\n";
        let out = rewrite_hls_playlist(body, &base);
        assert!(out.contains(&format!(
            "URI=\"{}\"",
            proxied("https://tvee.example/1539795/audio/en/playlist.m3u8")
        )));
        assert!(out.contains(&format!(
            "URI=\"{}\"",
            proxied("https://other.example/iframes.m3u8")
        )));
    }

    #[test]
    fn media_playlist_segments_land_in_their_directory() {
        let base = reqwest::Url::parse("https://a.example/segdir/playlist.m3u8").unwrap();
        let out = rewrite_hls_playlist("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nseg1.ts\n", &base);
        assert!(out.contains(&format!(
            "\n{}\n",
            proxied("https://a.example/segdir/seg1.ts")
        )));
        assert!(out.contains("#EXTINF:4.0,"));
    }

    /// Native-HLS LAN clients resolve bare segment names against the fully
    /// encoded /__lan/asset playlist URL — which has no real directory — and
    /// collapse them onto the gateway root (the /__lan/asset/seg000.ts 403).
    /// The gateway must anchor children as absolute gateway asset URLs.
    #[test]
    fn asset_playlist_anchors_bare_segment_names_onto_encoded_dir() {
        let out = rewrite_asset_hls_playlist(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg000.ts\n#EXTINF:4.0,\nseg001.ts\n",
            "/home/user/Music/thedorey-recordings/radio-live-radio-session-1/live.m3u8",
        );
        assert!(out.contains(
            "/__lan/asset/%2Fhome%2Fuser%2FMusic%2Fthedorey%2Drecordings%2Fradio%2Dlive%2Dradio%2Dsession%2D1%2Fseg000%2Ets\n",
        ));
        assert!(out.contains("#EXTINF:4.0,\n"));
        assert!(out.contains("#EXTINF:4.0,\n"));
        assert!(out.starts_with("#EXTM3U\n"));
    }

    /// Adaptive live TV: the master playlist lists bare variant playlists
    /// (`live.m3u8`, `mid.m3u8`, `lo.m3u8`) and each variant lists its own
    /// bare segments. BOTH levels must be anchored onto the session dir, or
    /// a native-HLS LAN client (Safari iOS, Tizen) collapses every variant
    /// and segment onto the gateway root and gets 403.
    #[test]
    fn asset_playlist_anchors_adaptive_master_and_variant_children() {
        let dir = "/home/user/Music/thedorey-recordings/live-session-7";
        let master = rewrite_asset_hls_playlist(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080\nlive.m3u8\n\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nmid.m3u8\n\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480\nlo.m3u8\n",
            &format!("{dir}/master.m3u8"),
        );
        let prefix = "/__lan/asset/%2Fhome%2Fuser%2FMusic%2Fthedorey%2Drecordings%2Flive%2Dsession%2D7%2F";
        for variant in ["live", "mid", "lo"] {
            assert!(
                master.contains(&format!("{prefix}{variant}%2Em3u8\n")),
                "variant {variant} not anchored: {master}"
            );
            // The STREAM-INF tag itself is preserved verbatim.
            assert!(master.contains("#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n"));
        }
        assert!(master.starts_with("#EXTM3U\n"));
        let variant = rewrite_asset_hls_playlist(
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nmid_seg000.ts\n#EXTINF:4.0,\nmid_seg001.ts\n",
            &format!("{dir}/mid.m3u8"),
        );
        assert!(
            variant.contains(&format!("{prefix}mid%5Fseg000%2Ets\n")),
            "variant segments not anchored: {variant}"
        );
        assert!(variant.contains(&format!("{prefix}mid%5Fseg001%2Ets\n")), "{variant}");
    }

    /// Windows asset paths carry backslashes (and a drive letter). Their
    /// bare segment children must anchor onto the same directory, percent-
    /// encoded exactly like the POSIX case — the shape the LAN shim's
    /// /__lan/asset URL uses on a Windows host.
    #[test]
    fn asset_playlist_anchors_windows_drive_paths() {
        let out = rewrite_asset_hls_playlist(
            "#EXTM3U\n#EXTINF:2.0,\nseg000.ts\n",
            r"C:\Users\derek\Music\thedorey-recordings\radio-ts-media-1\live.m3u8",
        );
        assert!(
            out.contains(
                "/__lan/asset/C%3A%5CUsers%5Cderek%5CMusic%5Cthedorey%2Drecordings%5Cradio%2Dts%2Dmedia%2D1%5Cseg000%2Ets\n"
            ),
            "windows child not anchored: {out}"
        );
        assert!(out.starts_with("#EXTM3U\n"));
    }

    /// A playlist whose path has no real directory (root file) cannot anchor.
    #[test]
    fn asset_playlist_without_directory_is_untouched() {
        let out = rewrite_asset_hls_playlist("#EXTM3U\nseg000.ts\n", "live.m3u8");
        assert_eq!(out, "#EXTM3U\nseg000.ts\n");
    }

    /// Absolute-path and http(s) children already resolve correctly; the
    /// rewriter must leave them (and tag lines) alone.
    #[test]
    fn asset_playlist_keeps_absolute_children_untouched() {
        let out = rewrite_asset_hls_playlist(
            "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n/chunks/abs.ts\nhttps://cdn.example/remote.ts\n",
            "/media/live/live.m3u8",
        );
        assert!(out.contains("/__lan/asset/%2Fmedia%2Flive%2Finit%2Emp4\""));
        assert!(out.contains("\n/chunks/abs.ts\n"));
        assert!(out.contains("\nhttps://cdn.example/remote.ts\n"));
    }

    #[test]
    fn peer_allows_loopback_private_and_link_local_only() {
        use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

        let v4 = |a: Ipv4Addr| IpAddr::V4(a);
        // Loopback and RFC1918 private space: served.
        assert!(peer_allowed(v4(Ipv4Addr::LOCALHOST)));
        assert!(peer_allowed(v4(Ipv4Addr::new(192, 168, 1, 50))));
        assert!(peer_allowed(v4(Ipv4Addr::new(10, 0, 0, 7))));
        assert!(peer_allowed(v4(Ipv4Addr::new(172, 16, 5, 4))));
        assert!(peer_allowed(v4(Ipv4Addr::new(172, 31, 255, 255))));
        // Link-local (no DHCP yet): served.
        assert!(peer_allowed(v4(Ipv4Addr::new(169, 254, 3, 3))));
        // Public and shared-range: refused.
        assert!(!peer_allowed(v4(Ipv4Addr::new(8, 8, 8, 8))));
        assert!(!peer_allowed(v4(Ipv4Addr::new(172, 32, 0, 1))));
        assert!(!peer_allowed(v4(Ipv4Addr::new(100, 64, 0, 1))));
        // IPv4-mapped IPv6 must be judged by its embedded v4 address.
        let mapped = IpAddr::V6(Ipv6Addr::new(0, 0, 0, 0, 0, 0xffff, 0xc0a8, 0x0102)); // 192.0.2.2
        assert!(peer_allowed(mapped));
        let mapped_public = IpAddr::V6(Ipv6Addr::new(0, 0, 0, 0, 0, 0xffff, 0x0808, 0x0808));
        assert!(!peer_allowed(mapped_public));
        // IPv6 loopback/ULA/link-local: served; global: refused.
        assert!(peer_allowed(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(peer_allowed(IpAddr::V6(Ipv6Addr::new(
            0xfd00, 0, 0, 0, 0, 0, 0, 1
        ))));
        assert!(peer_allowed(IpAddr::V6(Ipv6Addr::new(
            0xfe80, 0, 0, 0, 0, 0, 0, 1
        ))));
        assert!(!peer_allowed(IpAddr::V6(Ipv6Addr::new(
            0x2606, 0x4700, 0, 0, 0, 0, 0, 0x1111
        ))));
    }

    #[test]
    fn mime_covers_the_media_and_playlist_extensions() {
        assert_eq!(mime_for("/home/x/show.ts"), "video/mp2t");
        assert_eq!(mime_for("/live/live.m3u8"), "application/vnd.apple.mpegurl");
        assert_eq!(mime_for("/rec/lib.mp4"), "video/mp4");
        assert_eq!(mime_for("/rec/TOWN.MKV"), "video/x-matroska");
        assert_eq!(mime_for("/rec/ep.webm"), "video/webm");
        assert_eq!(mime_for("/music/song.m4a"), "audio/mp4");
        assert_eq!(mime_for("/music/song.mp3"), "audio/mpeg");
        assert_eq!(mime_for("/music/album.OGG"), "audio/ogg");
        assert_eq!(mime_for("/music/jazz.wav"), "audio/wav");
        assert_eq!(mime_for("/music/flac/one.flac"), "audio/flac");
        assert_eq!(mime_for("/art/logo.PNG"), "image/png");
        assert_eq!(mime_for("/art/cover.jpeg"), "image/jpeg");
        // Unknown extension and extensionless files fall back to octet-stream.
        assert_eq!(mime_for("/rec/blob.xyz"), "application/octet-stream");
        assert_eq!(mime_for("/rec/noext"), "application/octet-stream");
    }

    #[test]
    fn proxy_query_parses_single_url() {
        assert_eq!(
            proxy_target_from_query("url=https%3A%2F%2Fcdn.example%2Flive%2Findex.m3u8%3Ftok%3D1")
                .as_deref(),
            Some("https://cdn.example/live/index.m3u8?tok=1")
        );
    }

    #[test]
    fn proxy_query_ignores_extra_params() {
        assert_eq!(
            proxy_target_from_query("foo=1&url=http%3A%2F%2Fa.example%2Fx.ts&bar=2").as_deref(),
            Some("http://a.example/x.ts")
        );
    }

    #[test]
    fn fetch_cancel_body_is_the_only_lenient_ipc_command() {
        assert!(is_lenient_ipc_command("plugin:http|fetch_cancel_body"));
        assert!(!is_lenient_ipc_command("plugin:http|fetch_read_body"));
        assert!(!is_lenient_ipc_command("tuner_live_start"));
        assert!(!is_lenient_ipc_command(""));
    }

    #[test]
    #[test]
    fn a_remote_lan_tab_cannot_stop_the_boxes_aircraft_tracker() {
        assert!(lan_adsb_stop_refused("adsb_stop", false));
        assert!(!lan_adsb_stop_refused("adsb_stop", true));
        assert!(!lan_adsb_stop_refused("adsb_start", false));
        assert!(!lan_adsb_stop_refused("adsb_aircraft", false));
        assert!(!lan_adsb_stop_refused("adsb_status", false));
    }

    #[test]
    fn the_lan_bridge_keeps_deleting_failed_captures_on_the_host() {
        let json = |value: serde_json::Value| InvokeBody::Json(value);
        // The destructive action a LAN client must not reach — and every
        // spelling `Action::parse` accepts, since an alias is the obvious
        // bypass ("delete-failed", "prune_failed", "DELETE_FAILED").
        for action in [
            "delete_failed",
            "delete-failed",
            "DELETE_FAILED",
            " prune_failed ",
            // `recover` deletes a partial capture and rebooks its airing.
            "recover",
            "recover_partial",
            " REPAIR ",
        ] {
            assert!(
                lan_arg_refused("library_organize", &json(serde_json::json!({ "action": action })))
                    .is_some(),
                "{action} must be refused over the LAN"
            );
        }
        // ...while the library feature itself stays, dry run or not: a LAN
        // recordings page organizes the library exactly like the desktop one.
        assert!(lan_arg_refused(
            "library_organize",
            &json(serde_json::json!({ "action": "consolidate", "dryRun": false }))
        )
        .is_none());
        assert!(lan_arg_refused(
            "library_organize",
            &json(serde_json::json!({ "action": "report" }))
        )
        .is_none());
        // No action at all is the safe default (report), not a refusal.
        assert!(lan_arg_refused("library_organize", &json(serde_json::json!({}))).is_none());
        // Other commands are not this guard's business, and a raw body carries
        // no action to read.
        assert!(lan_arg_refused("delete_failed", &json(serde_json::json!({}))).is_none());
        assert!(lan_arg_refused("library_organize", &InvokeBody::Raw(b"{}".to_vec())).is_none());
    }

    #[test]
    #[test]
    fn hashed_assets_are_cached_and_the_rest_revalidates() {
        assert!(is_hashed_asset("/chunk-OZEDHRGK.js"));
        assert!(is_hashed_asset("/main-ABCD1234.js"));
        assert!(is_hashed_asset("styles-4F2K9ZQ1.css"));
        assert!(!is_hashed_asset("/main.js"));
        assert!(!is_hashed_asset("/styles.css"));
        assert!(!is_hashed_asset("/index.html"));
        assert!(!is_hashed_asset("/maplibre-gl-worker.mjs"));
        assert!(!is_hashed_asset("/icons/icon-192x192.png"));

        assert_eq!(
            asset_cache_control("chunk-OZEDHRGK.js", false),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(asset_cache_control("main.js", false), "no-cache");
        assert_eq!(asset_cache_control("index.html", true), "no-cache");
    }

    #[test]
    fn text_assets_gzip_and_revalidate_by_etag() {
        let body = b"console.log('hello');".repeat(200);
        assert!(client_accepts_gzip(Some("gzip, deflate, br")));
        assert!(client_accepts_gzip(Some("GZIP;q=0.8")));
        assert!(!client_accepts_gzip(Some("gzip;q=0")));
        assert!(!client_accepts_gzip(Some("br, deflate")));
        assert!(!client_accepts_gzip(None));

        assert!(is_compressible_mime("text/javascript"));
        assert!(is_compressible_mime("text/css"));
        assert!(is_compressible_mime("image/svg+xml"));
        assert!(!is_compressible_mime("image/png"));
        assert!(!is_compressible_mime("font/woff2"));

        let z = gzip_bytes(&body).unwrap();
        assert!(z.len() < body.len() / 2);
        let mut back = Vec::new();
        std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(z.as_slice()), &mut back)
            .unwrap();
        assert_eq!(back, body);

        let etag = asset_etag(&body);
        assert_eq!(etag, asset_etag(&body));
        assert_ne!(etag, asset_etag(&z));
        let quoted = format!("\"{etag}\"");
        assert!(etag_matches(Some(&quoted), &quoted));
        assert!(etag_matches(Some(&format!("W/{quoted}")), &quoted));
        assert!(etag_matches(Some("\"other\", \"x\""), "\"x\""));
        assert!(etag_matches(Some("*"), &quoted));
        assert!(!etag_matches(Some("\"other\""), &quoted));
        assert!(!etag_matches(None, &quoted));
    }

    #[test]
    fn html_shell_detection_spares_static_assets() {
        // Shell: direct and via the SPA fallback — both get the shim.
        assert!(is_html_shell("/index.html", "text/html"));
        assert!(is_html_shell("/iptv", "text/html"));
        assert!(is_html_shell("/", "text/html"));
        // Not the shell: a JSON manifest the resolver mislabeled as html,
        // and ordinary static assets.
        assert!(!is_html_shell("/manifest.webmanifest", "text/html"));
        assert!(!is_html_shell("/chunk-ABC.js", "text/javascript"));
        assert!(!is_html_shell("/logo.png", "image/png"));
    }

    #[test]
    fn webmanifest_mime_is_corrected() {
        assert_eq!(
            corrected_mime("/manifest.webmanifest", "text/html"),
            "application/manifest+json"
        );
        assert_eq!(corrected_mime("/index.html", "text/html"), "text/html");
        assert_eq!(
            corrected_mime("/chunk-ABC.js", "text/javascript"),
            "text/javascript"
        );
    }

    #[test]
    fn proxy_query_rejects_non_http_schemes() {
        assert!(proxy_target_from_query("url=file%3A%2F%2F%2Fetc%2Fpasswd").is_none());
        assert!(proxy_target_from_query("url=%2F__lan%2Fshim.js").is_none());
        assert!(proxy_target_from_query("").is_none());
        assert!(proxy_target_from_query("other=1").is_none());
    }
}
