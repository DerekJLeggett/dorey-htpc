//! Launching a desktop game client from the app.
//!
//! A curated ALLOWLIST, never a command a page supplies: `/gaming` and the
//! phone remote offer "Launch Steam" / "Launch Steam Link", and the id is the
//! only thing that crosses the IPC bridge. Each app names a short list of WAYS
//! to start it — a binary on PATH, or a Flatpak ref — and the first one this
//! machine really has is the one used.
//!
//! A way also names the SESSION it must run inside, and that is not a detail.
//! Steam Link's Flatpak is handed an EMPTY `DISPLAY` by flatpak (its manifest
//! declares `wayland;pulseaudio;fallback-x11` and no plain `x11`), so on a
//! headless box a bare `flatpak run` cannot start it — measured 2026-11-20:
//! with no display, and under `xvfb-run`, Qt answers "could not connect to
//! display" in both, and `--socket=x11`/`--env=DISPLAY=…` do not change it.
//! What it needs is a WAYLAND socket: the TV kiosk's `wayland-0` (so the game
//! appears on the TV), or a `cage` nested on the virtual X desktop (`:1`,
//! watchable over noVNC). The app's own systemd unit has none of that
//! environment, so the launch carries `XDG_RUNTIME_DIR`, the session bus and
//! the display variable itself.
//!
//! Nothing here is a privilege: starting a client a person could start from
//! their own desktop is a convenience for a kiosk with no keyboard.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Where a way has to run. A headless service has none of these sessions.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Session {
    /// Inherit this process's environment (a desktop shell's own).
    Host,
    /// The TV kiosk's Wayland compositor (`cage`, socket `wayland-0`).
    Kiosk,
    /// A nested `cage` on the virtual X desktop (`:1`), seen over noVNC.
    Desktop,
}

/// How one app can be started: argv, the Flatpak ref it needs, and the session
/// that argv must run inside.
struct Launch {
    argv: &'static [&'static str],
    /// The Flatpak app that must really be installed before argv can run.
    /// `argv[0]` is not always `flatpak` (the desktop way wraps it in `cage`),
    /// so the check runs the `flatpak` binary itself.
    flatpak: Option<&'static str>,
    session: Session,
}

struct App {
    id: &'static str,
    label: &'static str,
    /// Said when nothing on this machine can start it, so a press that is
    /// disabled still tells a person what to install.
    hint: &'static str,
    ways: &'static [Launch],
}

const FLATPAK_REF: &str = "com.valvesoftware.SteamLink";

const APPS: &[App] = &[
    App {
        id: "steam",
        label: "Steam",
        hint: "Install Steam and this press starts it.",
        ways: &[
            Launch {
                argv: &["steam"],
                flatpak: None,
                session: Session::Host,
            },
            Launch {
                argv: &["steam.sh"],
                flatpak: None,
                session: Session::Host,
            },
        ],
    },
    App {
        id: "steamlink",
        label: "Steam Link",
        hint: "Install it with `flatpak install com.valvesoftware.SteamLink`, \
               or put `steamlink` on PATH, and this press starts it.",
        ways: &[
            // Steam Link ships as a Flatpak on most Linux desktops; the ref is
            // the published one and the command is the one a person types.
            // It needs the kiosk's Wayland session — a TV has no X display.
            Launch {
                argv: &["flatpak", "run", FLATPAK_REF],
                flatpak: Some(FLATPAK_REF),
                session: Session::Kiosk,
            },
            Launch {
                argv: &["steamlink"],
                flatpak: None,
                session: Session::Host,
            },
        ],
    },
    App {
        // The same client, on the box's virtual desktop instead of the TV —
        // cage is nested inside the Xvfb screen that x11vnc and noVNC mirror,
        // so a browser can watch AND drive it (`:6081`). Useful when the TV is
        // showing something else, or when nobody is in front of it.
        id: "steamlink-desktop",
        label: "Steam Link (desktop)",
        hint: "Needs Steam Link (`flatpak install com.valvesoftware.SteamLink`), \
               cage and the virtual desktop (scripts/setup-xvfb-vnc.sh) — it then \
               opens in a browser at :6081.",
        ways: &[Launch {
            argv: &["cage", "--", "flatpak", "run", FLATPAK_REF],
            flatpak: Some(FLATPAK_REF),
            session: Session::Desktop,
        }],
    },
];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopApp {
    pub id: String,
    pub label: String,
    pub installed: bool,
    pub path: Option<String>,
    pub note: Option<String>,
}

/// Every app this box may start, with whether it really is installed.
///
/// A read, so a LAN tab may ask it: "is Steam on this machine?" is the question
/// a launch row has to answer before it offers a press.
pub fn apps() -> Vec<DesktopApp> {
    let path_var = std::env::var("PATH").unwrap_or_default();
    APPS.iter()
        .map(|app| {
            // ONE resolution: a second one would run `flatpak info` again and
            // could disagree with the first if the app were installed or
            // removed in between.
            let found = resolve(&path_var, app.ways);
            DesktopApp {
                id: app.id.to_string(),
                label: app.label.to_string(),
                installed: found.is_some(),
                path: found
                    .as_ref()
                    .map(|(_, program)| program.display().to_string()),
                note: if found.is_some() {
                    None
                } else {
                    Some(format!(
                        "{} is not installed on this machine — {}",
                        app.label, app.hint
                    ))
                },
            }
        })
        .collect()
}

/// Start one allowlisted app. The id is matched exactly; anything else is a
/// mistake worth saying out loud rather than a command to run.
pub fn launch(id: &str) -> Result<String, String> {
    let Some(app) = APPS.iter().find(|app| app.id == id) else {
        return Err(format!(
            "`{id}` is not one of the apps this box may start (Steam, Steam Link, \
             Steam Link on the desktop)"
        ));
    };
    let path_var = std::env::var("PATH").unwrap_or_default();
    let Some((way, program)) = resolve(&path_var, app.ways) else {
        return Err(format!(
            "{} is not installed on this machine — {}",
            app.label, app.hint
        ));
    };
    let mut command = crate::media::no_console(Command::new(&program));
    command.args(&way.argv[1..]);
    let where_it_runs = prepare(&mut command, way.session)?;
    command
        .spawn()
        .map_err(|e| format!("could not start {}: {e}", app.label))?;
    Ok(format!("Started {}{}.", app.label, where_it_runs))
}

/// Close one allowlisted app this box started.
///
/// A kiosk has no window manager to close a window with: `cage` shows ONE
/// surface and cannot Alt-Tab, so once Steam Link is on the TV the only way out
/// is for something else to end it. That is this press — the phone's Close
/// button, and `/gaming`'s.
///
/// Idempotent on purpose: a press that finds nothing running says so instead of
/// pretending it closed something, so pressing twice is harmless.
pub fn stop(id: &str) -> Result<String, String> {
    let Some(app) = APPS.iter().find(|app| app.id == id) else {
        return Err(format!(
            "`{id}` is not one of the apps this box may start (Steam, Steam Link, \
             Steam Link on the desktop)"
        ));
    };
    let path_var = std::env::var("PATH").unwrap_or_default();
    let mut failure: Option<String> = None;
    // A Flatpak app is closed through flatpak itself: `flatpak kill` runs the
    // app's own teardown, and the ref is the one the launch used. Both Steam
    // Link targets share the ref because they share the app (a second `flatpak
    // run` raises the first instance, so there is only ever one).
    for way in app.ways {
        let Some(reference) = way.flatpak else { continue };
        let Some(flatpak) = find_in(&path_var, &["flatpak"]) else {
            continue;
        };
        match crate::media::no_console(Command::new(&flatpak))
            .args(["kill", reference])
            .output()
        {
            Ok(out) if out.status.success() => {
                return Ok(format!("Closed {}.", app.label));
            }
            // "is not running" is the honest nothing-to-do. Any other refusal
            // is kept and reported if the binary ways find nothing either.
            Ok(out) => {
                let message = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let nothing = message.is_empty()
                    || message.contains("is not running")
                    || message.contains("not installed");
                if !nothing {
                    failure = Some(message);
                }
            }
            Err(e) => failure = Some(format!("could not run flatpak: {e}")),
        }
    }
    // A plain binary way: ask the process it names to quit, which is what its
    // own window's ✕ does. Windows is skipped — the shell has no /proc to
    // walk there, and the Flatpak path above is the Linux one. The gate is
    // Linux, not unix: `libc` is a Linux-only dependency of this crate.
    #[cfg(target_os = "linux")]
    for way in app.ways {
        if way.flatpak.is_some() {
            continue;
        }
        let Some(pid) = find_process(way.argv[0]) else {
            continue;
        };
        let sent = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        if sent == 0 {
            return Ok(format!("Closed {}.", app.label));
        }
    }
    match failure {
        Some(message) => Err(format!("could not close {}: {message}", app.label)),
        None => Ok(format!("{} was not running.", app.label)),
    }
}

/// The pid of a process whose PROGRAM NAME is `name`, if this box runs one.
///
/// Only argv[0] is compared, and only its file name: a `steam` matched from a
/// character's argument list would kill the wrong thing. The scan is the whole
/// point (there is no pid to hold between two IPC calls, and the app may have
/// been started by an earlier build or by hand).
fn find_process(name: &str) -> Option<u32> {
    for entry in std::fs::read_dir("/proc").ok()?.filter_map(|e| e.ok()) {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        let Ok(cmdline) = std::fs::read(entry.path().join("cmdline")) else {
            continue;
        };
        let first = cmdline.split(|byte| *byte == 0).next().unwrap_or(&[]);
        let program = String::from_utf8_lossy(first);
        let base = Path::new(program.as_ref())
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("");
        if base == name {
            return Some(pid);
        }
    }
    None
}

/// Give the child the session it needs, and name that session in the answer.
///
/// The shell runs as a systemd USER unit with no display of its own, so the
/// environment is built here rather than inherited. Discovery, not a hardcoded
/// path: a box whose runtime dir is elsewhere still works.
fn prepare(command: &mut Command, session: Session) -> Result<&'static str, String> {
    if session == Session::Host {
        return Ok("");
    }
    let runtime = runtime_dir();
    command.env("XDG_RUNTIME_DIR", &runtime);
    if let Some(bus) = session_bus(&runtime) {
        command.env("DBUS_SESSION_BUS_ADDRESS", bus);
    }
    match session {
        Session::Kiosk => {
            let Some(display) = wayland_display(&runtime) else {
                return Err(format!(
                    "the TV kiosk is not running — there is no Wayland session in {} \
                     (start thedorey-kiosk, or use \"Steam Link (desktop)\")",
                    runtime.display()
                ));
            };
            command.env("WAYLAND_DISPLAY", display);
            Ok(" on the TV")
        }
        Session::Desktop => {
            let Some(display) = desktop_display() else {
                return Err(
                    "this box has no virtual desktop — run scripts/setup-xvfb-vnc.sh, \
                     then watch it in a browser at :6081"
                        .to_string(),
                );
            };
            command.env("DISPLAY", display);
            // A WAYLAND_DISPLAY inherited from somewhere would send the nested
            // cage to that compositor (the TV) instead of the X desktop.
            command.env_remove("WAYLAND_DISPLAY");
            Ok(" on the box's desktop — watch it in a browser at :6081")
        }
        Session::Host => Ok(""),
    }
}

/// Give a child command the TV kiosk's Wayland session (`wayland-0`).
///
/// No kiosk socket (a desktop shell, Windows) leaves the command's own
/// environment alone and answers false. The streaming window uses this so its
/// Chromium lands on the TV, where the app's kiosk browser already sits.
pub(crate) fn use_kiosk_session(command: &mut Command) -> bool {
    let runtime = runtime_dir();
    if wayland_display(&runtime).is_none() {
        return false;
    }
    prepare(command, Session::Kiosk).is_ok()
}

/// The first way this machine can actually use, with the program to run.
fn resolve(path_var: &str, ways: &'static [Launch]) -> Option<(&'static Launch, PathBuf)> {
    for way in ways {
        let Some(program) =
            find_in(path_var, &[way.argv[0]]).or_else(|| windows_install(&[way.argv[0]]))
        else {
            continue;
        };
        // A `flatpak` binary says nothing about the APP being installed:
        // `flatpak run <ref>` on a machine without it exits with an error, so a
        // row that offered the press would be a button that only fails. The
        // check runs the flatpak binary, which is not always argv[0] (cage).
        if let Some(reference) = way.flatpak {
            let Some(flatpak) =
                find_in(path_var, &["flatpak"]).or_else(|| windows_install(&["flatpak"]))
            else {
                continue;
            };
            if !flatpak_installed(&flatpak, reference) {
                continue;
            }
        }
        return Some((way, program));
    }
    None
}

/// `flatpak info <ref>` exits 0 only when that app is installed.
fn flatpak_installed(program: &Path, reference: &str) -> bool {
    match crate::media::no_console(Command::new(program))
        .args(["info", reference])
        .output()
    {
        Ok(out) => out.status.success(),
        Err(_) => false,
    }
}

/// `/run/user/<uid>` when the environment does not say — a systemd user unit
/// always has the variable, but a shell-driven probe may not.
fn runtime_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    // `libc` is a Linux-only dependency in this crate, so the uid fallback is
    // Linux-only too: the Windows-target gate compiles this file and has no
    // libc to call (which is how this was found).
    #[cfg(target_os = "linux")]
    {
        // getuid is one syscall with no state to violate; this libc declares
        // it unsafe, so the block is the whole cost of asking.
        return PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() }));
    }
    #[cfg(not(target_os = "linux"))]
    {
        std::env::temp_dir()
    }
}

/// The Wayland socket to join. `wayland-0` is the kiosk's; a nested cage makes
/// its own (`wayland-1`…), and preferring 0 keeps the TV target on the TV.
fn wayland_display(runtime: &Path) -> Option<String> {
    let mut names: Vec<String> = std::fs::read_dir(runtime)
        .ok()?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name.starts_with("wayland-") && !name.ends_with(".lock")).then_some(name)
        })
        .collect();
    names.sort();
    names
        .iter()
        .find(|name| name.as_str() == "wayland-0")
        .cloned()
        .or_else(|| names.into_iter().next())
}

/// The virtual X desktop this box's x11vnc/noVNC mirror serves. `:1` is what
/// `scripts/setup-xvfb-vnc.sh` installs; `:0` is the console if nothing else.
fn desktop_display() -> Option<String> {
    if let Ok(display) = std::env::var("THEDOREY_DESKTOP_DISPLAY") {
        if !display.is_empty() {
            return Some(display);
        }
    }
    [":1", ":0"]
        .iter()
        .find(|display| {
            let number = display.trim_start_matches(':');
            Path::new(&format!("/tmp/.X11-unix/X{number}")).exists()
        })
        .map(|display| display.to_string())
}

/// The user bus flatpak needs (it talks to its session helper over D-Bus).
/// An inherited one wins; a headless unit has none, so the runtime dir's
/// socket is used when it exists.
fn session_bus(runtime: &Path) -> Option<String> {
    if let Ok(bus) = std::env::var("DBUS_SESSION_BUS_ADDRESS") {
        if !bus.is_empty() {
            return None;
        }
    }
    let socket = runtime.join("bus");
    socket
        .exists()
        .then(|| format!("unix:path={}", socket.display()))
}

/// The first executable of `names` in the directories of `path_var`.
pub(crate) fn find_in(path_var: &str, names: &[&str]) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_var) {
        for name in names {
            let candidate = dir.join(name);
            if is_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

pub(crate) fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return meta.permissions().mode() & 0o111 != 0;
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Steam installs outside PATH on Windows, and a kiosk box has no shell to
/// call `start steam://` from — so the default directory is looked in too.
fn windows_install(names: &[&str]) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let root = std::env::var("ProgramFiles(x86)")
            .or_else(|_| std::env::var("ProgramFiles"))
            .ok()?;
        let dir = PathBuf::from(root).join("Steam");
        for name in names {
            let stem = name.trim_end_matches(".exe");
            let candidate = dir.join(format!("{stem}.exe"));
            if is_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    let _ = names;
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unknown_app_is_refused() {
        // The allowlist is the whole security model for this module: a page
        // cannot name a program, only one of these ids.
        assert!(launch("firefox").is_err());
        assert!(launch("../bin/sh").is_err());
        assert!(launch("steamlink --malicious").is_err());
    }

    #[test]
    fn closing_an_unknown_app_is_refused() {
        // Same allowlist as launching: a page cannot name a process to signal.
        assert!(stop("firefox").is_err());
        assert!(stop("../../bin/sh").is_err());
    }

    #[test]
    fn a_process_name_nothing_runs_under_finds_nothing() {
        // The scan must not guess: a name nobody runs is None, which stop()
        // answers as "was not running" rather than killing a neighbour.
        assert_eq!(find_process("thedorey-no-such-program"), None);
    }

    #[test]
    fn the_allowlist_is_the_game_clients() {
        let ids: Vec<&str> = APPS.iter().map(|app| app.id).collect();
        assert_eq!(ids, vec!["steam", "steamlink", "steamlink-desktop"]);
    }

    /// Steam Link is a Flatpak on Linux, and the ref is the thing a person
    /// types — so the exact command is pinned rather than left to drift into a
    /// binary this machine does not have.
    #[test]
    fn steam_link_starts_its_flatpak_ref_in_the_kiosk_session() {
        let link = APPS.iter().find(|app| app.id == "steamlink").unwrap();
        let flatpak = link
            .ways
            .iter()
            .find(|way| way.argv[0] == "flatpak")
            .expect("a flatpak way");
        assert_eq!(flatpak.argv, &["flatpak", "run", FLATPAK_REF]);
        assert_eq!(flatpak.flatpak, Some(FLATPAK_REF));
        // The TV has no X display: the bare Flatpak gets an empty DISPLAY from
        // its sandbox, so it has to run in the kiosk's Wayland session.
        assert_eq!(flatpak.session, Session::Kiosk);
        // A plain binary stays as the fallback for a distro package.
        assert!(link.ways.iter().any(|way| way.argv == ["steamlink"]));
    }

    /// The desktop target is the same client inside a nested cage, which is
    /// what makes it watchable (and drivable) in a browser at :6081.
    #[test]
    fn the_desktop_target_nests_cage_around_the_same_flatpak() {
        let app = APPS
            .iter()
            .find(|app| app.id == "steamlink-desktop")
            .unwrap();
        let way = &app.ways[0];
        assert_eq!(
            way.argv,
            &["cage", "--", "flatpak", "run", FLATPAK_REF]
        );
        // The install gate is the FLATPAK app, not `cage`.
        assert_eq!(way.flatpak, Some(FLATPAK_REF));
        assert_eq!(way.session, Session::Desktop);
    }

    #[test]
    fn every_app_says_whether_it_is_installed_and_where() {
        let rows = apps();
        assert_eq!(rows.len(), APPS.len());
        for row in rows {
            assert_eq!(
                row.installed,
                row.path.is_some(),
                "{} disagrees about being installed",
                row.id
            );
            // A missing app carries a sentence, an installed one does not: a
            // row with neither would be a button that only fails.
            assert_eq!(row.installed, row.note.is_none(), "{}", row.id);
        }
    }

    #[test]
    fn the_kiosk_socket_is_preferred_over_a_nested_one() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-launcher-wl-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(wayland_display(&dir), None);
        // A nested cage leaves its own socket; the TV target must not follow it.
        std::fs::write(dir.join("wayland-1"), b"").unwrap();
        std::fs::write(dir.join("wayland-1.lock"), b"").unwrap();
        assert_eq!(wayland_display(&dir).as_deref(), Some("wayland-1"));
        std::fs::write(dir.join("wayland-0"), b"").unwrap();
        std::fs::write(dir.join("wayland-0.lock"), b"").unwrap();
        assert_eq!(wayland_display(&dir).as_deref(), Some("wayland-0"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_binary_on_the_path_is_found_and_a_missing_one_is_not() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-launcher-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("steamlink");
        std::fs::write(&exe, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path_var = dir.display().to_string();
        assert_eq!(find_in(&path_var, &["steamlink"]), Some(exe));
        assert_eq!(find_in(&path_var, &["nothing-here"]), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
