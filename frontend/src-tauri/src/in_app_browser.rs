//! The in-app web browser: a second window that shows a third-party page
//! INSIDE the app, with its own back/forward/reload/close bar.
//!
//! Why a window and not the app's own webview: navigating the main webview to
//! a remote site destroys the Angular app (no back, no state) — that is the bug
//! `open_external_url` exists to avoid. And an `<iframe>` is refused by most
//! real sites (`X-Frame-Options` / CSP `frame-ancestors`). So this is a real
//! browser window: one window, TWO webviews.
//!
//!     window "browser"
//!       ├─ webview "browser-chrome"   our own `in-app-browser.html` bar
//!       └─ webview "browser-content"  the third-party page, below the bar
//!
//! **The sandbox is the capability files, not this code.** Tauri's ACL grants
//! IPC per webview, and "if a webview or its window is not matching any
//! capability then it has no access to the IPC layer at all". So no capability
//! may name the `browser` window or `browser-content` — a remote page in there
//! cannot call one app command, not even to read a file — while
//! `browser-chrome.json` grants IPC to `browser-chrome` alone, because our own
//! bar needs it to drive the content webview. The unit test
//! `the_third_party_webview_matches_no_capability` parses the shipped
//! capability files and fails if that ever stops being true (a `"*"` window
//! glob there would hand a hostile page the whole app).
//!
//! **The BAR keeps the keyboard, and that is a TV-remote decision.** A remote
//! (or a kiosk with no title bar) must always have a way out, and a third-party
//! page cannot be given a key handler without injecting into it. So the bar
//! holds focus and proxies the remote's keys into the page: Up/Down scroll,
//! Left/Right are back/forward, OK/Enter activates (the page's own focused
//! element, else the first visible control — the page is never focused, so its
//! `activeElement` is `body`), Back/Escape goes back one page and closes only
//! when there is nothing behind, and play/pause/stop drive the page's media. A
//! mouse user simply clicks the page when they want to interact with it
//! directly.
//!
//! Multi-webview is a Tauri `unstable` feature, and on Windows adding one
//! deadlocks a SYNCHRONOUS command or event handler (the WebView2 issue), so
//! `in_app_browser_open` is an async command — do not make it sync.

use crate::AppHandle;
use std::sync::{Mutex, OnceLock};

use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl, WindowEvent};

/// The browser window (never given to a capability: see the module note).
pub const WINDOW: &str = "browser";
/// Our own bar, the only webview here with IPC.
pub const CHROME: &str = "browser-chrome";
/// The third-party page. No capability, no IPC.
pub const CONTENT: &str = "browser-content";
/// Bar height in CSS px — `public/in-app-browser.html` styles the row to the
/// same number, and the content webview is positioned at exactly this offset.
pub const BAR_H: f64 = 44.0;

// ---------------------------------------------------------------------------
// history (what the bar's back/forward buttons can honestly offer)
// ---------------------------------------------------------------------------

/// Neither WebKitGTK nor WebView2 exposes can-go-back through Tauri, so this
/// counts the navigations we caused and the ones the page reported. It is an
/// APPROXIMATION: a site's own redirect chain counts as several steps (which
/// only ever leaves Back enabled one step too long — the button then does
/// nothing, never the reverse), while `ours` keeps our own back/forward/
/// reload from counting as new history.
#[derive(Default)]
struct History {
    back: usize,
    forward: usize,
    /// We drove the page; the navigation it causes is not new history.
    ours: bool,
    /// The first load of the window is where you already are.
    started: bool,
}

fn history() -> &'static Mutex<History> {
    static HISTORY: OnceLock<Mutex<History>> = OnceLock::new();
    HISTORY.get_or_init(|| Mutex::new(History::default()))
}

fn reset_history() {
    *history().lock().unwrap() = History::default();
}

fn can_go(back: bool) -> bool {
    let h = history().lock().unwrap();
    if back {
        h.back > 0
    } else {
        h.forward > 0
    }
}

/// Tell the bar which of its arrows lead somewhere.
fn publish_state(app: &AppHandle) {
    let Some(chrome) = app.get_webview(CHROME) else {
        return;
    };
    let (can_back, can_forward) = (can_go(true), can_go(false));
    let state = serde_json::json!({ "canBack": can_back, "canForward": can_forward });
    let _ = chrome.eval(format!(
        "window.__browserState && window.__browserState({state})"
    ));
}

// ---------------------------------------------------------------------------
// open / layout / label
// ---------------------------------------------------------------------------

/// A URL this window may show: web pages only. `mailto:`, `file:` and
/// `javascript:` belong to the OS opener or nowhere at all.
pub fn web_url(raw: &str) -> Result<String, String> {
    let parsed = tauri::Url::parse(raw.trim()).map_err(|e| format!("not a URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed.to_string()),
        other => Err(format!(
            "the in-app browser opens web pages only (got a {other}: link)"
        )),
    }
}

/// `example.com` for the title/label; the full URL is in the bar itself.
fn host_label(url: &str) -> String {
    tauri::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or_else(|| url.to_string())
}

fn size_in_css_px(win: &crate::Window) -> (f64, f64) {
    let size = win.inner_size().unwrap_or_default();
    let scale = win.scale_factor().unwrap_or(1.0).max(0.1);
    (size.width as f64 / scale, size.height as f64 / scale)
}

/// Keep the two children filling the window: the bar stays `BAR_H` tall and
/// the page takes the rest. Called on open and on every resize/scale change —
/// child webviews do not resize themselves with their parent.
fn layout(app: &AppHandle) {
    let Some(win) = app.get_window(WINDOW) else {
        return;
    };
    let (w, h) = size_in_css_px(&win);
    if let Some(chrome) = app.get_webview(CHROME) {
        let _ = chrome.set_position(LogicalPosition::new(0.0, 0.0));
        let _ = chrome.set_size(LogicalSize::new(w, BAR_H));
    }
    if let Some(content) = app.get_webview(CONTENT) {
        let _ = content.set_position(LogicalPosition::new(0.0, BAR_H));
        let _ = content.set_size(LogicalSize::new(w, (h - BAR_H).max(1.0)));
    }
}

/// Tell our bar which page it is showing (the third-party page cannot, and the
/// window title is not visible on every desktop).
fn note_location(app: &AppHandle, url: &str) {
    if let Some(win) = app.get_window(WINDOW) {
        let _ = win.set_title(&format!("{} — TheDorey", host_label(url)));
    }
    if let Some(chrome) = app.get_webview(CHROME) {
        if let Ok(arg) = serde_json::to_string(url) {
            let _ = chrome.eval(format!(
                "window.__browserLocation && window.__browserLocation({arg})"
            ));
        }
    }
}

/// One page load (or a history move, which we do not count as new history).
fn note_navigation(app: &AppHandle, url: &str) {
    {
        let mut h = history().lock().unwrap();
        if h.ours {
            h.ours = false;
        } else if !h.started {
            h.started = true;
        } else {
            h.back += 1;
            h.forward = 0;
        }
    }
    note_location(app, url);
    publish_state(app);
}

/// Show `raw` in the in-app browser, reusing the window when it is already up
/// (a second link navigates the page instead of opening another window).
pub async fn open(app: AppHandle, raw: String) -> Result<(), String> {
    let url = web_url(&raw)?;
    let parsed = tauri::Url::parse(&url).map_err(|e| format!("not a URL: {e}"))?;

    if let Some(win) = app.get_window(WINDOW) {
        if let Some(content) = app.get_webview(CONTENT) {
            let _ = win.set_focus();
            note_location(&app, &url);
            return content.navigate(parsed).map_err(|e| e.to_string());
        }
        // A half-built browser (the bar landed, the page did not): rebuild.
        let _ = win.close();
    }

    reset_history();
    let win = tauri::window::WindowBuilder::new(&app, WINDOW)
        .title(format!("{} — TheDorey", host_label(&url)))
        .inner_size(1100.0, 800.0)
        .min_inner_size(480.0, 360.0)
        .build()
        .map_err(|e| format!("could not open the browser window: {e}"))?;

    let (w, h) = size_in_css_px(&win);

    // The bar first: it is our page, it is the one that may talk to us, and it
    // is the one that keeps the keyboard (see the module note).
    let chrome = win
        .add_child(
            tauri::webview::WebviewBuilder::new(
                CHROME,
                WebviewUrl::App("in-app-browser.html".into()),
            ),
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(w, BAR_H),
        )
        .map_err(|e| format!("could not open the browser bar: {e}"))?;

    let new_window_app = app.clone();
    let nav_app = app.clone();
    win.add_child(
        tauri::webview::WebviewBuilder::new(CONTENT, WebviewUrl::External(parsed))
            // `window.open` / `target="_blank"` inside the page comes back here
            // instead of spawning a chrome-less window: the bar can still take
            // the viewer back.
            .on_new_window(move |url, _features| {
                if let Some(view) = new_window_app.get_webview(CONTENT) {
                    let _ = view.navigate(url);
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .on_navigation(move |url| {
                note_navigation(&nav_app, url.as_str());
                true
            }),
        LogicalPosition::new(0.0, BAR_H),
        LogicalSize::new(w, (h - BAR_H).max(1.0)),
    )
    .map_err(|e| format!("could not open the page: {e}"))?;

    note_location(&app, &url);
    publish_state(&app);

    // A window resize must move the boundary too (children never grow with
    // their parent).
    let resize_app = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => layout(&resize_app),
        _ => {}
    });

    // Keyboard focus stays on the bar: a remote must be able to leave, and the
    // bar is the only webview that can hear it.
    let _ = chrome.set_focus();
    Ok(())
}

// ---------------------------------------------------------------------------
// the bar's controls
// ---------------------------------------------------------------------------

/// Is the app's own browser window open? (Desktop shell only; false on a
/// kiosk.) The phone remote asks this to route a press to the site while the
/// browser window is in front of the app.
pub fn is_open(app: &AppHandle) -> bool {
    app.get_window(WINDOW).is_some() && app.get_webview(CONTENT).is_some()
}

/// Close the browser window. True when it was open — the phone remote's Home
/// and the streaming close both land here on the desktop shell.
pub fn close(app: &AppHandle) -> bool {
    match app.get_window(WINDOW) {
        Some(win) => {
            let _ = win.close();
            true
        }
        None => false,
    }
}

/// The bar's controls. Only the chrome webview has IPC, so only it can call
/// this; the actions are evals into the content webview, which is where the
/// site's own history and scroll position live.
pub fn nav(app: &AppHandle, action: &str) -> Result<(), String> {
    let Some(content) = app.get_webview(CONTENT) else {
        return Err("no page is open".into());
    };
    match action {
        "back" | "forward" => {
            // Nothing behind/ahead: the button is disabled, and pressing it
            // anyway must not pretend something happened.
            if !can_go(action == "back") {
                return Ok(());
            }
            {
                let mut h = history().lock().unwrap();
                if action == "back" {
                    h.back -= 1;
                    h.forward += 1;
                } else {
                    h.forward -= 1;
                    h.back += 1;
                }
                h.ours = true;
            }
            publish_state(app);
            content
                .eval(if action == "back" {
                    "history.back()"
                } else {
                    "history.forward()"
                })
                .map_err(|e| e.to_string())
        }
        "reload" => {
            history().lock().unwrap().ours = true;
            content.eval("location.reload()").map_err(|e| e.to_string())
        }
        // Remote keys proxied into the page (the content webview cannot hear
        // them itself — no IPC, and injecting handlers into a third-party page
        // is not an option).
        "scroll-up" | "scroll-down" => {
            let step = if action == "scroll-up" { "-1" } else { "1" };
            content
                .eval(format!(
                    "window.scrollBy({{ top: innerHeight * 0.6 * {step}, behavior: 'smooth' }})"
                ))
                .map_err(|e| e.to_string())
        }
        // The site's own focused element is usually absent: the BAR holds the
        // keyboard (the page matches no capability and is never focused), so
        // `document.activeElement` in there is `body` and a plain `el.click()`
        // was a no-op on every fresh page — a remote's OK did nothing at all.
        // Fall back to the first VISIBLE control, which is the honest best a
        // proxy can do: the viewer cannot see a focus ring we invented, so the
        // button acts on what is on screen instead of on a hidden skip link.
        "activate" => content
            .eval(
                r#"(function(){
                    var pick = 'a[href],button,input,select,textarea,summary,[role="button"],[tabindex]:not([tabindex="-1"])';
                    function visible(el){
                        var r = el.getBoundingClientRect();
                        return r.width > 2 && r.height > 2 && r.bottom > 0 && r.top < (innerHeight || 800);
                    }
                    var el = document.activeElement;
                    if (!el || el === document.body || !visible(el)) {
                        var all = document.querySelectorAll(pick);
                        el = null;
                        for (var i = 0; i < all.length; i++) { if (visible(all[i])) { el = all[i]; break; } }
                    }
                    if (!el) return false;
                    try { el.focus(); } catch (e) {}
                    el.click();
                    return true;
                })()"#,
            )
            .map_err(|e| e.to_string()),
        // A remote's transport keys, aimed at whatever media the page has.
        // The bar cannot hand these to the page any other way (it has no IPC),
        // and without them play/pause does nothing in a browser window — the
        // app's own player handles them, so a viewer expects them to work here
        // too.
        "play-pause" => content
            .eval(
                "(function(){var m=document.querySelector('video,audio'); \
                 if(!m) return; if (m.paused) { m.play(); } else { m.pause(); }})()",
            )
            .map_err(|e| e.to_string()),
        "stop" => content
            .eval(
                "(function(){var m=document.querySelector('video,audio'); \
                 if(m) { m.pause(); try { m.currentTime = 0; } catch (e) {} }})()",
            )
            .map_err(|e| e.to_string()),
        "external" => {
            // Hand the CURRENT page (after the site's own redirects) to the
            // user's real browser, validated by the same rule as any link.
            let url = content.url().map_err(|e| e.to_string())?;
            crate::commands::open_external_url(url.to_string())
        }
        // The phone remote's Back: back if the site has a page behind it, else
        // close the window and return to the app (the bar's Escape does too).
        "back-or-close" => {
            if can_go(true) {
                nav(app, "back")
            } else {
                close(app);
                Ok(())
            }
        }
        "close" => {
            close(app);
            Ok(())
        }
        other => Err(format!("unknown browser action: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_pages_open_here() {
        assert_eq!(
            web_url("  https://example.com/story?x=1  ").unwrap(),
            "https://example.com/story?x=1"
        );
        assert!(web_url("http://media-box:8780/about").is_ok());
        // Everything else belongs to the OS opener (or nowhere).
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<h1>x</h1>",
            "mailto:news@example.com",
            "not a url",
        ] {
            assert!(web_url(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn the_title_names_the_host_not_the_whole_url() {
        assert_eq!(
            host_label("https://feeds.example.test/tech/chip?v=2"),
            "feeds.example.test"
        );
        assert_eq!(host_label("http://media-box:8780/about"), "media-box");
        // A URL we could not parse still yields a usable title.
        assert_eq!(host_label(":::"), ":::");
    }

    /// The history the bar shows, driven the way the callbacks drive it: the
    /// first load is where you are, a page's own navigation leaves one step
    /// behind, our back/forward does not add a step, and a new page clears the
    /// forward run. (Kept next to the counter it pins so the two cannot drift.)
    #[test]
    fn history_counts_what_the_buttons_can_honestly_offer() {
        reset_history();
        assert!(!can_go(true) && !can_go(false), "nothing open yet");

        loaded();
        assert!(!can_go(true), "the opening page has nothing behind it");
        assert!(!can_go(false));

        loaded();
        assert!(can_go(true), "one step behind now");
        assert!(!can_go(false));

        // Pressing Back: the navigation it causes is OUR move, not history.
        step(true);
        assert!(!can_go(true) && can_go(false));
        loaded();
        assert!(!can_go(true) && can_go(false), "our own move added nothing");

        // Forward, then a fresh page from the site: the forward run is gone.
        step(false);
        loaded();
        loaded();
        assert!(!can_go(false), "a new page has no forward history");
        assert!(can_go(true));
        reset_history();
    }

    /// `note_navigation`'s counting half (no AppHandle to label/eval).
    fn loaded() {
        let mut h = history().lock().unwrap();
        if h.ours {
            h.ours = false;
        } else if !h.started {
            h.started = true;
        } else {
            h.back += 1;
            h.forward = 0;
        }
    }

    /// `nav`'s counting half: `back=true` is Back, `false` is Forward.
    fn step(back: bool) {
        let mut h = history().lock().unwrap();
        if back {
            h.back -= 1;
            h.forward += 1;
        } else {
            h.forward -= 1;
            h.back += 1;
        }
        h.ours = true;
    }

    /// The sandbox claim in the module note, pinned: the third-party webview
    /// and its window must match NO capability (that is what removes IPC from
    /// a remote page), while the bar matches exactly the one file that grants
    /// it. A `"*"` window glob added to any capability file fails this.
    #[test]
    fn the_third_party_webview_matches_no_capability() {
        fn matches(pattern: &str, label: &str) -> bool {
            // Tauri capability lists take glob patterns (`*`, `admin-*`).
            let (mut p, mut l) = (pattern.chars(), label.chars());
            loop {
                match p.next() {
                    Some('*') => return true,
                    Some(pc) => match l.next() {
                        Some(lc) if pc == lc => continue,
                        _ => return false,
                    },
                    None => return l.next().is_none(),
                }
            }
        }

        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut files = 0;
        let mut chrome_granted = false;
        for entry in std::fs::read_dir(&dir).expect("capabilities dir").flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let raw = std::fs::read_to_string(&path).expect("capability file");
            let parsed: serde_json::Value = serde_json::from_str(&raw).expect("capability json");
            files += 1;
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let list = |key: &str| -> Vec<String> {
                parsed
                    .get(key)
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default()
            };
            // A capability that names the window applies to ALL its webviews,
            // which would hand the remote page the app's commands.
            for w in list("windows") {
                assert!(
                    !matches(&w, WINDOW),
                    "{name} grants a capability to the `{WINDOW}` window — the third-party page would get IPC"
                );
            }
            for v in list("webviews") {
                assert!(
                    !matches(&v, CONTENT),
                    "{name} grants a capability to `{CONTENT}` — the remote page would get IPC"
                );
                if matches(&v, CHROME) {
                    chrome_granted = true;
                }
            }
        }
        assert!(files > 0, "no capability files found at {}", dir.display());
        assert!(
            chrome_granted,
            "nothing grants IPC to `{CHROME}`, so the browser bar's buttons cannot drive the page"
        );
    }
}
