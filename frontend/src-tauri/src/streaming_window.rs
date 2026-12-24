//! Streaming services on the TV, in their own browser window.
//!
//! On a browser kiosk the app is ONE Chromium window: `cage` shows one surface
//! and has no window switcher or Alt-Tab. A streaming tile that navigated the
//! app tab would unload the app — the voice listener and the phone remote
//! listener with it. So the site opens in a SECOND Chromium window
//! (`--app=<url>`) in the kiosk's Wayland session, in front of the app; the app
//! page stays loaded behind it and Home closes the streaming window again (the
//! phone remote's Home button, or the app page's own Home handler).
//!
//! The desktop shell keeps its in-app browser window; `close` closes that one
//! too, so one Home button works on both shapes.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::Manager;

/// The window this module opened, if any. Its Chromium process is a child of
/// this shell, so closing it is a kill of that child — the browser's own
/// process group goes with it.
static WINDOW: Mutex<Option<Child>> = Mutex::new(None);

/// Names looked up on PATH first (Linux names; Windows/macOS have no chrome on
/// PATH, so their install paths follow).
///
/// Google Chrome comes before Chromium on purpose: Netflix and Prime Video
/// play only with Widevine (the copy-protection part), and Chrome carries it
/// while Debian's Chromium package does not. The kiosk's own app page keeps
/// using Chromium; only streaming services need the DRM part.
const PATH_NAMES: &[&str] = &[
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
];

/// Absolute install paths, tried when PATH has nothing.
const INSTALL_PATHS: &[&str] = &[
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/lib/chromium/chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

fn browser_binary() -> Option<PathBuf> {
    let path_var = std::env::var("PATH").unwrap_or_default();
    crate::launcher::find_in(&path_var, PATH_NAMES).or_else(|| {
        INSTALL_PATHS
            .iter()
            .map(PathBuf::from)
            .find(|path| crate::launcher::is_executable(path))
    })
}

/// argv for the streaming window: app mode (no tabs, no toolbar), a profile of
/// its own (logins stay between openings; the kiosk browser's profile is never
/// shared), and fullscreen with the kiosk's decode flags when the TV kiosk
/// answered.
fn window_args(url: &str, profile: &Path, wayland: bool) -> Vec<String> {
    let mut args = vec![
        format!("--app={url}"),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        "--noerrdialogs".to_string(),
        "--disable-infobars".to_string(),
        "--disable-session-crashed-bubble".to_string(),
        "--disable-pinch".to_string(),
        "--overscroll-history-navigation=0".to_string(),
        "--autoplay-policy=no-user-gesture-required".to_string(),
        "--password-store=basic".to_string(),
    ];
    if wayland {
        args.extend([
            "--kiosk".to_string(),
            "--ozone-platform=wayland".to_string(),
            "--enable-accelerated-video-decode".to_string(),
            "--enable-features=VaapiVideoDecoder,VaapiVideoDecodeLinuxGL".to_string(),
            "--ignore-gpu-blocklist".to_string(),
        ]);
    } else {
        args.push("--window-size=1280,800".to_string());
    }
    args
}

/// Open `url` (streaming hosts only, see `commands::parse_app_window_url`) in
/// a separate Chromium window. A second tile replaces the first window.
/// Returns the binary that launched.
pub fn open(app: &crate::AppHandle, url: &str) -> Result<String, String> {
    let url = crate::commands::parse_app_window_url(url)?;
    close_window();
    let binary = browser_binary()
        .ok_or_else(|| "no Chrome/Chromium/Edge binary found for a streaming window".to_string())?;
    let profile = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join("streaming-browser"))
        .unwrap_or_else(|_| std::env::temp_dir().join("thedorey-streaming-browser"));
    std::fs::create_dir_all(&profile)
        .map_err(|e| format!("could not make the streaming profile: {e}"))?;
    let mut command = crate::media::no_console(Command::new(&binary));
    let wayland = crate::launcher::use_kiosk_session(&mut command);
    command
        .args(window_args(&url, &profile, wayland))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let child = command
        .spawn()
        .map_err(|e| format!("failed to launch {}: {e}", binary.display()))?;
    if let Ok(mut slot) = WINDOW.lock() {
        *slot = Some(child);
    }
    Ok(binary.display().to_string())
}

/// Kill the streaming window this shell opened, if it is still running.
/// True when one was closed.
pub fn close_window() -> bool {
    let child = WINDOW.lock().ok().and_then(|mut slot| slot.take());
    let Some(mut child) = child else {
        return false;
    };
    if matches!(child.try_wait(), Ok(Some(_))) {
        return false;
    }
    let _ = child.kill();
    let _ = child.wait();
    true
}

/// The Home button: close the streaming window if one is open; otherwise (the
/// desktop shell's browser window) close that. False when neither was open, so
/// pressing Home twice is harmless.
pub fn close(app: &crate::AppHandle) -> bool {
    let stream = close_window();
    let browser = crate::in_app_browser::close(app);
    stream || browser
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_streaming_window_is_an_app_window_with_its_own_profile() {
        let args = window_args(
            "https://www.netflix.com/",
            Path::new("/tmp/streaming-browser"),
            false,
        );
        assert_eq!(args[0], "--app=https://www.netflix.com/");
        assert!(args.iter().any(|a| a == "--user-data-dir=/tmp/streaming-browser"));
        assert!(!args
            .iter()
            .any(|a| a == "--user-data-dir=/home/derek/.cache/thedorey-kiosk-browser"));
        assert!(!args.iter().any(|a| a == "--kiosk" || a == "--ozone-platform=wayland"));
    }

    #[test]
    fn on_the_tv_kiosk_the_window_is_fullscreen_wayland() {
        let args = window_args(
            "https://www.hulu.com/",
            Path::new("/home/derek/.local/share/streaming-browser"),
            true,
        );
        for flag in ["--kiosk", "--ozone-platform=wayland"] {
            assert!(args.iter().any(|a| a == flag), "missing {flag}");
        }
    }

    #[test]
    fn chrome_is_tried_before_chromium_so_widevine_is_available() {
        // Debian's Chromium has no Widevine; Chrome does. A box with Chrome
        // installed must pick it for the streaming window.
        let pos = |list: &[&str], name: &str| list.iter().position(|entry| *entry == name).unwrap();
        assert!(pos(PATH_NAMES, "google-chrome") < pos(PATH_NAMES, "chromium"));
        assert!(pos(INSTALL_PATHS, "/usr/bin/google-chrome") < pos(INSTALL_PATHS, "/usr/bin/chromium"));
    }

    #[test]
    fn closing_with_nothing_open_is_harmless() {
        let _ = close_window();
        assert!(!close_window());
    }
}
