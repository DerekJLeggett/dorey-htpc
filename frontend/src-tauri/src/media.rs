use crate::AppHandle;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{Emitter, Manager};

use crate::commands::current_recording_dir;
use crate::store::Store;

/// Payload for the `media://finished` webview event: a media session's
/// capture ended (user stop, self-stop, or crash). The webview toasts from
/// this; the file is already indexed into the recordings library.
#[derive(Clone, serde::Serialize)]
pub struct SessionFinishedEvent {
    pub session_id: String,
    /// 'radio' | 'iptv' | 'live' — mirrors MediaSession.kind.
    pub kind: String,
    pub title: String,
    pub channel: String,
    pub file_path: String,
    /// Session start in UTC ISO-8601 (dvr_complete's recordings index).
    #[serde(default)]
    pub started_at: String,
    /// File name component only (convenient for playback deep links).
    pub file_name: Option<String>,
    pub size_bytes: i64,
    pub duration_seconds: i64,
    /// false when ffmpeg died on its own with a non-zero status.
    pub success: bool,
    pub error: Option<String>,
}

/// Fire-and-forget notify of a finished session (never panics the watcher).
fn emit_session_finished(app: &AppHandle, event: &SessionFinishedEvent) {
    if let Err(err) = app.emit("media://finished", event) {
        eprintln!("[media] emit media://finished failed: {err}");
    }
    // OS notification only when the window is hidden (close-to-tray) — the
    // user can't see the in-app toast then, and that is exactly the scenario
    // where recordings keep running. Visible-window finishes are covered by
    // the webview toast stack; don't double-notify.
    if event.kind == "live" {
        return;
    }
    let hidden = app
        .get_webview_window("main")
        .map(|w| !w.is_visible().unwrap_or(true))
        .unwrap_or(false);
    if !hidden {
        return;
    }
    use tauri_plugin_notification::NotificationExt;
    let body = if event.success {
        format!(
            "{} — {} saved to your recordings",
            event.channel, event.title
        )
    } else {
        format!("{} — capture failed", event.title)
    };
    let _ = app
        .notification()
        .builder()
        .title(if event.success {
            "Recording saved"
        } else {
            "Recording failed"
        })
        .body(body)
        .show();
}

/// Tell the webview a capture session started (drives the header indicator).
fn emit_session_started(app: &AppHandle, id: &str, kind: &str, title: &str, channel: &str) {
    if let Err(err) = app.emit(
        "media://started",
        serde_json::json!({
            "session_id": id,
            "kind": kind,
            "title": title,
            "channel": channel,
        }),
    ) {
        eprintln!("[media] emit media://started failed: {err}");
    }
}

/// Capture-file title: the webview's "Show__Channel" hint when given, else
/// the channel name (pre-existing behavior). Blank hints fall back too.
fn resolve_capture_title(title: Option<&str>, channel: &str) -> String {
    match title.map(str::trim) {
        Some(t) if !t.is_empty() => t.to_string(),
        _ => channel.to_string(),
    }
}

/// One parsed nrsc5 stderr metadata line: SIS station name or PSD
/// song/artist. `None` for everything else (sync chatter, noise).
pub struct RadioMetaLine {
    pub field: &'static str,
    pub value: String,
}

/// Pure classifier for nrsc5's stderr feed, shared by the live and record
/// HD paths (unit-testable without a process or app handle).
fn parse_radio_meta_line(line: &str) -> Option<RadioMetaLine> {
    let (marker, field) = if let Some(pos) = line.find("Station name: ") {
        (pos + "Station name: ".len(), "name")
    } else if let Some(pos) = line.find("Title: ") {
        (pos + "Title: ".len(), "song")
    } else if let Some(pos) = line.find("Artist: ") {
        (pos + "Artist: ".len(), "artist")
    } else {
        return None;
    };
    Some(RadioMetaLine {
        field,
        value: line[marker..].trim().to_string(),
    })
}

/// Shared HD Radio metadata reader: nrsc5 logs SIS/PSD on stderr; surface
/// the now-playing fields as `radio://meta` events. Consumed by the radio
/// page's dial AND the app-wide now-playing toast fan-in
/// (capture-recording-events.service.ts). The thread owns the stderr handle
/// — teardown kills nrsc5, the pipe EOFs, the thread exits.
fn spawn_radio_meta_reader(app: &AppHandle, session_id: &str, stderr: ChildStderr) {
    let app = app.clone();
    let meta_id = session_id.to_string();
    let _ = std::thread::Builder::new()
        .name("radio-hd-meta".into())
        .spawn(move || {
            use std::io::BufRead;
            let reader = std::io::BufReader::new(stderr);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let Some(meta) = parse_radio_meta_line(&line) else {
                    continue;
                };
                // The music library's timeline: a capture that outlives the
                // radio page still needs its song changes on disk, because
                // the songs are cut AFTER the capture ends (possibly after a
                // restart). Riders (record-while-listening) get the events
                // too, timed against their own start.
                for timeline in now_playing_timelines(&meta_id) {
                    crate::music_library::append_event(
                        &crate::music_library::capture_timeline(&timeline),
                        now_ms(),
                        meta.field,
                        &meta.value,
                    );
                }
                let payload = serde_json::json!({
                    "session_id": meta_id,
                    "field": meta.field,
                    "value": meta.value,
                });
                if let Err(err) = app.emit("radio://meta", payload) {
                    eprintln!("[media] emit radio://meta failed: {err}");
                }
            }
        });
}

/// Native in-process tuner session handle. Real device fds on Linux
/// desktops; a unit placeholder elsewhere so every session-construction
/// site stays cfg-free (dropping () is a no-op).
#[cfg(all(target_os = "linux", not(mobile)))]
type NativeTunerSession = crate::native_tuner::TunerSession;
#[cfg(not(all(target_os = "linux", not(mobile))))]
type NativeTunerSession = ();

/// Schedule binding for a DVR-engine capture: which dvr_schedules row this
/// session executes and when its EPG window ends. Held by the session so the
/// watcher (not a browser) owns the recording's lifecycle.
#[derive(Debug, Clone)]
pub struct DvrBinding {
    /// dvr_schedules.id
    pub schedule_id: String,
    /// Epoch ms; the watcher stops the capture at ≥ this (0 = no deadline).
    pub end_ms: i64,
    /// Epoch ms the airing's window OPENED (0 = unknown). Together with
    /// `end_ms` this is what lets the watcher tell a capture that died with
    /// most of its airing still ahead from one that simply ran its window.
    pub start_ms: i64,
    /// Continuation segments already captured for this airing (0 = the
    /// original capture). Bounded by DVR_RESUME_MAX_PARTS.
    pub resume_attempts: u32,
    /// When this capture CONTINUES an interrupted one, that part's file:
    /// the two are joined into a single recording when this one finishes.
    pub part_of: Option<String>,
}

/// What the CPU budget knows about this session beyond "it is running":
///
/// `resolution` is the video size the session's output is encoded at,
/// measured from its first HLS segment (see `probe_hls_resolution`). The
/// capacity budget prices one capture at 3 units when it is HD and 1 when it
/// is SD (a Pi 4B carries two 480i subchannels but only one HD one), so an
/// unmeasured session stays HD-priced — the conservative default.
///
/// `ota_key` is the `rf=N;program=M` of the tuned OTA program: the resolution
/// memory is keyed by it, so the NEXT airing of the same program is priced
/// from what this one measured.
#[derive(Default, Clone, Debug, PartialEq, Eq)]
struct CaptureFormat {
    resolution: Option<(u32, u32)>,
    ota_key: Option<String>,
}

/// One running media session (its ffmpeg child + bookkeeping).
/// Tuner (`live`) sessions additionally track the dvbv5-zap process or the
/// native in-process tuner (never both).
struct MediaSession {
    child: Child,
    /// The tuning process (dvbv5-zap) for live sessions; killed alongside
    /// ffmpeg on stop. zap feeds ffmpeg through a FIFO.
    secondary: Option<Child>,
    /// Process group covering the whole pipeline (rtl_fm | ffmpeg) when
    /// spawned via the GroupChild supervisor seam. Group-kill reaches
    /// members that ignore SIGTERM — per-child kills are the fallback.
    pgid: Option<i32>,
    /// Native tuner session (kernel-ioctls fast path); closing its fds
    /// stops the demux taps and frees the adapter.
    native_tuner: Option<NativeTunerSession>,
    /// DVB adapter number this session owns (tuner sessions only). The
    /// adapter is single-open: the count of these must never exceed the
    /// physical tuners on the host.
    adapter: Option<u32>,
    /// OTA DVR captures record the HLS of a `live` tuner session; that
    /// session owns the dongle and must die with the capture.
    linked_live: Option<String>,
    /// Second ffmpeg of the two-process live shape: when the encoder is the
    /// VPU (`ota_live_muxes_separately`), `child` writes MPEG-TS to stdout and
    /// this one remuxes it into the HLS. Teardown must take both down — the
    /// encoder's death alone leaves the muxer draining a pipe nobody reads.
    muxer: Option<Child>,
    /// Radio record-while-listening captures NON-owning link: the rider
    /// reads an existing "radio-live" session's on-disk HLS while the
    /// listener keeps the dongle, so stopping the rider keeps the listen
    /// running — and live teardown politely finalizes its riders first.
    ride_live: Option<String>,
    /// EPG-scheduled recording this session executes (dvr_schedules.id).
    /// The native DVR engine sets it so the watcher can (a) auto-stop the
    /// capture at the schedule's end_time_ms — regardless of any webview
    /// being open — and (b) finalize the schedule row from the watcher
    /// thread (needs the store, which follows the store handle below).
    /// None for radio/manual/user-initiated sessions.
    dvr_schedule_id: Option<String>,
    /// End-of-window deadline for dvr-scheduled captures (epoch ms).
    /// 0 = no deadline (user-driven capture).
    dvr_end_ms: i64,
    file_path: PathBuf,
    kind: &'static str,
    title: String,
    channel: String,
    started_at_ms: i64,
    /// Live OTA TV closed captions: path of the WebVTT the session's
    /// caption recorder writes (cc.vtt in the session dir). None = recorder
    /// not started (ccextractor absent, or non-tuner session) — the player
    /// simply offers no captions.
    caption_path: Option<PathBuf>,
    /// See CaptureFormat (measured video size + OTA program key).
    format: CaptureFormat,
}

/// Per-capture stderr log, beside the capture file (`Show_123.mp4` →
/// `Show_123.err.log`). The old shared `<recordings>/ffmpeg.err.log` was
/// truncated by every capture into the recordings dir, so the cause of one
/// failure vanished as soon as the next recording started — and there was
/// nothing for a post-mortem analysis to read. Session dirs (tuner/radio
/// live) get the same per-capture shape.
pub(crate) fn capture_err_log_path(file_path: &Path) -> PathBuf {
    file_path.with_extension("err.log")
}

/// Say in the capture's own log why the app stopped it.
///
/// The stall reaper kills a capture whose provider froze, which leaves ffmpeg no
/// stderr at all: the row then read "SIGKILL — an external kill", and the
/// diagnosis model filled that silence with a guess (bench 2026-11-03, Duck
/// Dynasty — a Pluto playlist that never advanced, reported as a demuxer
/// duration limit). The exit path reads this log's tail as the row's error, so
/// one line here is one real sentence on every surface.
fn note_stall(file_path: &Path, stall_ms: i64) {
    if let Ok(mut log) = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(capture_err_log_path(file_path))
    {
        let _ = writeln!(
            log,
            "[dvr] the provider stopped advancing the stream for {}s — the app took this \
             capture down so the airing could continue",
            stall_ms / 1000
        );
    }
}

/// ffmpeg input options for a network capture (IPTV, fast channels, radio
/// streams). Empty for local paths (OTA captures read the tuner's on-disk
/// HLS) and for anything that is not http(s).
///
/// A live capture gets ONE shot at every segment: ffmpeg's HLS demuxer
/// retries a failed segment `seg_max_retry` times — default **0** — and an
/// http read without `rw_timeout` blocks forever on a half-open connection.
/// Bench 2026-10-20 (`The Housemaid` on HBO Hits): a flaky CDN answered with
/// 13 truncated bodies (`Stream ends prematurely at 277474, should be
/// 1134016`), 28 `Error reading HTTP response: End of file`, and 2 DNS
/// failures — the capture ran 2 h, wrote 10 min, and the library row looked
/// like a normal 10-minute recording. Retries turn each of those into one
/// lost segment instead of a lost recording.
fn network_input_args(stream_url: &str) -> Vec<&'static str> {
    let lower = stream_url.trim().to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Vec::new();
    }
    let mut args = vec![
        // Protocol level: re-establish dropped connections instead of
        // aborting the read; 10 s between attempts, 30 s read budget so a
        // stalled socket costs one segment.
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_on_network_error",
        "1",
        "-reconnect_delay_max",
        "10",
        "-rw_timeout",
        "30000000",
    ];
    // Demuxer level: only the HLS demuxer knows this option, and it is the
    // one that actually re-fetches a truncated/failed segment.
    if lower.contains(".m3u8") || lower.contains(".m3u") {
        args.extend_from_slice(&["-seg_max_retry", "3"]);
        args.extend(hls_extension_args());
    }
    args
}

/// `ffmpeg version 8.1-full_build-…` → (8, 1). Pure so the gate below is
/// testable without spawning anything.
fn parse_ffmpeg_version(text: &str) -> Option<(u32, u32)> {
    let rest = text.split("ffmpeg version ").nth(1)?;
    let number = rest.split(['-', ' ']).next()?;
    let mut parts = number.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    // `8` and `8.1` are both real version spellings; a missing minor is 0.
    let minor: u32 = parts.next().and_then(|m| m.parse().ok()).unwrap_or(0);
    Some((major, minor))
}

fn ffmpeg_version() -> Option<(u32, u32)> {
    static VERSION: OnceLock<Option<(u32, u32)>> = OnceLock::new();
    *VERSION.get_or_init(|| {
        let out = no_console(Command::new("ffmpeg"))
            .args(["-hide_banner", "-version"])
            .output()
            .ok()?;
        parse_ffmpeg_version(&String::from_utf8_lossy(&out.stdout))
    })
}

/// HLS segments are not always named with a media extension. AMAGI-hosted FAST
/// feeds (ION Plus, MovieSphere, Ion Mystery …) point every ad break at
/// `/beacon/<hex>/1920x1080_5058864?…`, and ffmpeg's HLS demuxer rejects an
/// unknown extension BEFORE it fetches the segment:
///
/// ```text
/// URL https://…/1920x1080_5058864?… is not in allowed_segment_extensions
/// [out#0/mp4] Output file does not contain any stream
/// Error opening output file …mp4.
/// ```
///
/// Bench 2026-10-24: 7 of the library's failed IPTV captures were exactly this
/// (Dredd, three Magnum P.I. airings, The Last Witch Hunter …) — the recording
/// died at header init, so no file existed at all. `-allowed_extensions ALL`
/// lifts the demuxer list; `-extension_picky 0` lifts the generic probe veto
/// ffmpeg 7.1 added on top of it. Older builds (Pi OS Bookworm ships 5.1)
/// REJECT the unknown `-extension_picky` option outright — passing it blindly
/// would break every HLS capture there — so the pair is version-gated, and an
/// unparseable version keeps the long-standing `-allowed_extensions` only.
fn hls_extension_args_for(version: Option<(u32, u32)>) -> Vec<&'static str> {
    match version {
        Some((major, minor)) if (major, minor) >= (7, 1) => {
            vec!["-extension_picky", "0", "-allowed_extensions", "ALL"]
        }
        _ => vec!["-allowed_extensions", "ALL"],
    }
}

fn hls_extension_args() -> Vec<&'static str> {
    hls_extension_args_for(ffmpeg_version())
}

/// Tail of a capture's stderr log, collapsed to one bounded line for a
/// library row's "why did this end early" note. Booby-trapped boxes log
/// hundreds of identical lines; the END is what explains the exit.
fn capture_error_excerpt(file_path: &Path) -> Option<String> {
    let log = std::fs::read_to_string(capture_err_log_path(file_path)).ok()?;
    let mut lines: Vec<&str> = log
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    // De-duplicate consecutive repeats so one stuck socket is one sentence.
    lines.dedup();
    if lines.is_empty() {
        return None;
    }
    let tail = lines.split_off(lines.len().saturating_sub(2));
    let joined = tail.join(" | ");
    Some(joined.chars().take(240).collect())
}

/// How a capture process ended, as a phrase for its row and the journal.
///
/// `ffmpeg exited with an error` on its own cannot tell "ffmpeg hit a bad
/// stream" apart from "something killed it" — and a kill leaves NO stderr, so
/// the row, its `.err.log` and the library all stay silent (bench 2026-10-27,
/// media-box: 14 failed IPTV captures whose log was created at spawn and never
/// written, each reading only "ffmpeg exited with an error").
/// `ExitStatus::code()` is `None` exactly when a signal ended the process,
/// which is the half of the answer that was missing.
#[cfg(unix)]
fn exit_summary(status: &std::process::ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    if let Some(code) = status.code() {
        return format!("exit status {code}");
    }
    match status.signal() {
        // 9/15 are how this app's own teardown and a service restart kill a
        // capture (TERM → grace → KILL); the OOM killer looks the same.
        Some(9) => "SIGKILL — no stderr at all: an external kill (an app restart or the OOM \
                    killer), not an ffmpeg error"
            .to_string(),
        Some(15) => "SIGTERM — an orderly stop".to_string(),
        Some(signal) => format!("killed by signal {signal}"),
        None => "killed by an unknown signal".to_string(),
    }
}

#[cfg(not(unix))]
fn exit_summary(status: &std::process::ExitStatus) -> String {
    match status.code() {
        Some(code) => format!("exit status {code}"),
        None => "killed by a signal".to_string(),
    }
}

/// [`exit_summary`] for a watcher's `Option<ExitStatus>`: None is a `try_wait`
/// that failed, i.e. the app could not ask.
fn exit_note(status: Option<&std::process::ExitStatus>) -> String {
    status
        .map(exit_summary)
        .unwrap_or_else(|| "exit status unavailable".to_string())
}

/// One `tasklist /FO CSV /NH` row → (lower-case image stem, pid):
/// `"rtl_fm.exe","12345","Console","1","14,036 K"`. tasklist exposes no
/// command lines, so the image name is the whole match; the stem drops
/// `.exe` and keeps whatever suffix a dev sidecar carries
/// (`rtl_fm-x86_64-pc-windows-msvc`). Pure, so the reaper's matching rule is
/// pinned without spawning anything.
#[cfg(windows)]
fn tasklist_row_stem_pid(line: &str) -> Option<(String, i32)> {
    // The image name keeps its opening quote after this split; the pid does not.
    let mut fields = line.split("\",\"");
    let name = fields.next()?.trim_matches('"').to_ascii_lowercase();
    let stem = name.strip_suffix(".exe").unwrap_or(&name).to_string();
    let pid = fields.next()?.parse::<i32>().ok()?;
    Some((stem, pid))
}

/// Does `stem` name one of the reap targets? Exact image name or the
/// `<tool>-<triple>` dev-sidecar form — never a longer word that merely
/// starts with the tool name (`rtl_fm_probe` is not ours to kill).
#[cfg(windows)]
fn reaper_stem_matches(stem: &str, stems: &[&str]) -> bool {
    stems.iter().any(|s| {
        stem.strip_prefix(s)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))
    })
}

#[derive(Default)]
pub struct MediaRegistry {
    sessions: Mutex<HashMap<String, MediaSession>>,
    next_id: Mutex<u64>,
}

/// How long a live VIEW may go without a client heartbeat before the janitor
/// takes it down. Three missed beats at the player's 30 s cadence: a tab that
/// is merely stunned (a laptop lid, a slow script) comes back inside it, and a
/// tab that is gone releases the transcode within a few minutes instead of
/// keeping it until the next restart.
pub const LIVE_LEASE_TIMEOUT_MS: i64 = 180_000;

/// Client leases for live VIEWS, keyed by session id (epoch ms of the last
/// heartbeat). Deliberately OUTSIDE `MediaSession`: a lease is a fact about a
/// CLIENT, not about the pipeline, and a session nobody ever leased (an older
/// build, a script driving the IPC, a capture) must never be swept — the map
/// is the opt-in.
static VIEW_LEASES: std::sync::LazyLock<Mutex<HashMap<String, i64>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// How long an airing WAITS after the stall reaper stopped its capture before
/// the continuation starts.
///
/// A frozen provider is not fixed by restarting: the same slot is still frozen,
/// so the immediate continuation dies again, and an airing only has
/// `DVR_RESUME_MAX_PARTS` continuations to spend (bench 2026-11-03, Duck
/// Dynasty: three kills in nine minutes, 15 of 26 minutes recorded, and the
/// recovery pass then called the result a partial). Two minutes is longer than
/// the ~40 s a starved Pluto stream took to advance again once a sibling
/// capture stopped, and short enough that most of a half-hour programme is
/// still ahead.
pub const DVR_STALL_BACKOFF_MS: i64 = 120_000;

/// Airings the stall reaper just took down, keyed by schedule id: when the
/// capture's exit path decides to continue, this is what tells it the death was
/// OURS and the continuation should wait.
/// Where an airing's last provider freeze happened, and how many there were.
#[derive(Clone, Copy, Default)]
struct StallMark {
    last_ms: i64,
    kills: u32,
}

/// Provider freezes per airing. The STAMP is what the continuation waits on; the
/// COUNT is what tells a person, while the airing is still on, that the rest of
/// it is being lost - a 30-minute window that recorded 34 s read exactly like a
/// healthy one in the library (bench 2026-11-12).
static STALL_KILLS: std::sync::LazyLock<Mutex<HashMap<String, StallMark>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// After this many freezes in ONE airing its row says the recording is being
/// lost: one freeze is weather, two means the slot is not coming back.
const STARVED_KILLS: u32 = 2;

/// Note that the reaper stopped this airing's capture for a frozen provider.
/// Answers how many times that has happened to this airing.
fn note_stall_kill(schedule_id: &str) -> u32 {
    if let Ok(mut kills) = STALL_KILLS.lock() {
        let mark = kills.entry(schedule_id.to_string()).or_default();
        mark.last_ms = now_ms();
        mark.kills += 1;
        return mark.kills;
    }
    0
}

/// How many provider freezes this airing has had (the stamp is consumed, the
/// count is not).
pub(crate) fn stall_kill_count(schedule_id: &str) -> u32 {
    STALL_KILLS
        .lock()
        .ok()
        .and_then(|k| k.get(schedule_id).map(|m| m.kills))
        .unwrap_or(0)
}

/// The sentence a starved airing carries WHILE it is still recording. Each
/// restart pays the detection and the backoff on top of the provider's own
/// freeze, so those minutes are gone whether or not the row looks healthy.
fn starved_capture_note(kills: u32) -> String {
    let skip = (DVR_STALL_MS + DVR_STALL_BACKOFF_MS) as f64 / 60_000.0;
    format!(
        "the provider keeps freezing - this airing has been restarted {kills} times, and each restart costs about {skip:.1} minutes on top of the freeze itself, so the recording is being lost while the programme is still on air"
    )
}

/// How long the continuation should wait, given when (if ever) the reaper took
/// the capture down. Pure, so the arithmetic is testable without a capture.
pub(crate) fn stall_backoff_ms(stalled_at: Option<i64>, now: i64) -> i64 {
    match stalled_at {
        Some(at) => (at + DVR_STALL_BACKOFF_MS - now).max(0),
        None => 0,
    }
}

/// Take the stall stamp for one airing so a death nobody noted does not make it
/// wait again. The COUNT stays: a continuation starting on a fresh slot has not
/// changed how much of the airing has already been lost.
fn take_stall_kill(schedule_id: &str) -> Option<i64> {
    STALL_KILLS.lock().ok().and_then(|mut k| {
        let mark = k.get_mut(schedule_id)?;
        let stamp = mark.last_ms;
        mark.last_ms = 0;
        Some(stamp)
    })
}

/// Put the starved sentence on an airing's row once it is capturing again: its
/// start clears the row's own error, so this has to come after that.
///
/// And ring the BELL: a row is a row, and the minutes are being lost RIGHT NOW,
/// while the programme is still on - which is what the bell is for. The payload
/// names the show and the file so the notice can point at the library entry the
/// person will want (a starved capture is a library row, not an entity).
fn note_starved_row(app: Option<&AppHandle>, store: &Store, schedule_id: &str) {
    let kills = stall_kill_count(schedule_id);
    if kills < STARVED_KILLS {
        return;
    }
    let note = starved_capture_note(kills);
    eprintln!("[dvr] {note}");
    let _ = store.dvr_set_status(schedule_id, "recording", Some(&note));
    if let Some(app) = app {
        use tauri::Emitter;
        let row = store.dvr_get(schedule_id).ok().flatten();
        let payload = serde_json::json!({
            "scheduleId": schedule_id,
            "title": row.as_ref().map(|r| r.show_title.clone()),
            "kills": kills,
            "minutesPerRestart": (DVR_STALL_MS + DVR_STALL_BACKOFF_MS) as f64 / 60_000.0,
            "filePath": row.as_ref().and_then(|r| r.file_path.clone()),
        });
        if let Err(e) = app.emit("dvr://starved", payload) {
            eprintln!("[dvr] starved emit failed: {e}");
        }
    }
}

/// Kinds a vanished viewer may leave behind: live TV, the OTA radio listen,
/// the streaming-radio buffer and the streaming-radio caption capture. Each is
/// an ephemeral HLS pipeline whose only purpose is being watched — unlike a
/// capture, which is finished by its watcher whether or not anyone is looking.
const VIEW_KINDS: [&str; 4] = ["live", "radio-live", "radio-ts", "radio-stt"];

/// Record that a client is still watching `id`. Returns false for an unknown
/// session, so the caller can drop the lease instead of beating a dead id.
pub fn note_view_lease(id: &str) -> bool {
    let alive = sessions().sessions.lock().unwrap().contains_key(id);
    if !alive {
        VIEW_LEASES.lock().unwrap().remove(id);
        return false;
    }
    VIEW_LEASES
        .lock()
        .unwrap()
        .insert(id.to_string(), now_ms());
    true
}

/// Pure rule behind the janitor, so its guards are pinned without spawning
/// anything: only a VIEW kind is sweepable (a capture finishes on its own),
/// and never one a schedule or another session depends on — `dvr` is the DVR
/// row that owns the capture, `linked` the OTA capture riding this tuner
/// session, `rider` the record-while-listening capture reading this listen.
fn is_idle_view(
    view_kind: bool,
    dvr: bool,
    linked: bool,
    rider: bool,
    lease_at: i64,
    now: i64,
    timeout_ms: i64,
) -> bool {
    view_kind && !dvr && !linked && !rider && now - lease_at > timeout_ms
}

/// One live view the janitor freed. Kept (bounded) so "why did my picture
/// stop?" and "is anything still transcoding?" have a record: the session is
/// gone by the time anybody looks, and the log line alone is not visible from
/// the app.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreedView {
    pub at_ms: i64,
    pub kind: String,
    pub title: String,
    pub channel: String,
}

/// Newest first; `FREED_VIEW_LOG_MAX` keeps a long-lived kiosk from growing it.
const FREED_VIEW_LOG_MAX: usize = 10;

static FREED_VIEW_LOG: std::sync::LazyLock<Mutex<VecDeque<FreedView>>> =
    std::sync::LazyLock::new(|| Mutex::new(VecDeque::new()));

/// `<app-data>/freed-views.json`, set once by `init_freed_view_log`. Unset in a
/// test (and in any process that never initialised it), which leaves the log in
/// memory — nothing here needs a writable directory to work.
static FREED_VIEW_LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

fn freed_views_path(app_data: &Path) -> PathBuf {
    app_data.join("freed-views.json")
}

/// The log on disk, newest first. Missing or corrupt is an EMPTY list: a broken
/// record must never keep the app from starting.
fn read_freed_views(path: &Path) -> VecDeque<FreedView> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return VecDeque::new();
    };
    let mut views: VecDeque<FreedView> = serde_json::from_str(&raw).unwrap_or_default();
    views.truncate(FREED_VIEW_LOG_MAX);
    views
}

/// Write the log through `path`, oldest dropped first by the caller. A `.tmp`
/// and a rename, so a crash mid-write cannot leave half a JSON document for the
/// next read (the same shape `capture_recovery` uses for its repair log).
fn write_freed_views(path: &Path, log: &VecDeque<FreedView>) {
    if let Some(dir) = path.parent() {
        if let Err(error) = std::fs::create_dir_all(dir) {
            eprintln!("[media] could not create {}: {error}", dir.display());
            return;
        }
    }
    let entries: Vec<&FreedView> = log.iter().collect();
    let Ok(bytes) = serde_json::to_vec_pretty(&entries) else {
        eprintln!("[media] could not encode the freed-view log");
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if let Err(error) = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, path)) {
        eprintln!("[media] could not write {}: {error}", path.display());
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Load the freed views the previous process recorded and keep writing to that
/// file. A sweep is most likely to be followed by exactly the restart that
/// would have erased the evidence of it (a kiosk reload frees the view, then
/// the shell comes back with an empty in-memory log), so this is the same
/// question "what did it stop?" answered across launches.
///
/// Called once at startup, before the janitor exists; the deque starts empty, so
/// the file's order (newest first) is preserved as-is.
pub fn init_freed_view_log(app_data: &Path) {
    let path = freed_views_path(app_data);
    let loaded = read_freed_views(&path);
    if !loaded.is_empty() {
        let mut log = FREED_VIEW_LOG.lock().unwrap();
        log.extend(loaded);
        log.truncate(FREED_VIEW_LOG_MAX);
        eprintln!(
            "[media] restored {} freed live view(s) from the previous run",
            log.len()
        );
    }
    let _ = FREED_VIEW_LOG_PATH.set(path);
}

fn note_freed_view(kind: &str, title: &str, channel: &str) {
    let mut log = FREED_VIEW_LOG.lock().unwrap();
    log.push_front(FreedView {
        at_ms: now_ms(),
        kind: kind.to_string(),
        title: title.to_string(),
        channel: channel.to_string(),
    });
    log.truncate(FREED_VIEW_LOG_MAX);
    if let Some(path) = FREED_VIEW_LOG_PATH.get() {
        write_freed_views(path, &log);
    }
}

/// The live views the janitor has freed, newest first — this run and the one
/// before it (`init_freed_view_log`).
pub fn recent_freed_views() -> Vec<FreedView> {
    FREED_VIEW_LOG.lock().unwrap().iter().cloned().collect()
}

/// The log as the FILE holds it, newest first.
///
/// This is the reader for a process that is not the app: the MCP child answers
/// questions from `<app-data>/freed-views.json` and its own memory is always
/// empty (it never runs a sweep). A missing or corrupt file is an empty list.
pub fn read_freed_views_file(app_data: &Path) -> Vec<FreedView> {
    read_freed_views(&freed_views_path(app_data))
        .into_iter()
        .collect()
}

/// Forget every freed view, in memory and in the file it was written to.
///
/// The record is a DIAGNOSTIC, not history: once somebody has read "this is
/// what the shell took down", the next sweep should start on an empty page
/// instead of beside an old one. Returns how many entries were dropped. A write
/// failure is logged and swallowed — clearing must never fail (the memory is
/// correct either way, and a broken file must not keep a page from opening).
pub fn clear_freed_views() -> usize {
    let mut log = FREED_VIEW_LOG.lock().unwrap();
    let cleared = log.len();
    log.clear();
    if let Some(path) = FREED_VIEW_LOG_PATH.get() {
        write_freed_views(path, &log);
    }
    cleared
}

/// Stop the live views whose client stopped checking in.
///
/// A browser tab that is closed (or crashes) never runs its teardown, so the
/// shell keeps transcoding for a screen nobody is looking at — the session's
/// ffmpeg, its tuner and its HLS dir all stay. Only leased sessions are
/// eligible, and a session a capture depends on (`linked_live`, a DVR row, a
/// recording rider) is never touched: those belong to a schedule, not to a
/// viewer. Returns the ids it stopped.
pub fn sweep_idle_views(
    registry: &MediaRegistry,
    store: &Arc<Store>,
    app: &AppHandle,
    timeout_ms: i64,
) -> Vec<String> {
    let now = now_ms();
    // (id, kind, title, channel) — the metadata is read HERE because `stop`
    // removes the session, and "what did it free?" is the whole point of the
    // report.
    let (stale, keep): (Vec<(String, String, String, String)>, Vec<String>) = {
        let sessions = registry.sessions.lock().unwrap();
        let leases = VIEW_LEASES.lock().unwrap();
        let mut stale = Vec::new();
        let mut keep = Vec::new();
        for (id, at) in leases.iter() {
            let live = sessions.get(id);
            match live {
                // The session is gone: the lease is just litter.
                None => keep.push(id.clone()),
                Some(s) => {
                    if is_idle_view(
                        VIEW_KINDS.contains(&s.kind),
                        s.dvr_schedule_id.is_some(),
                        s.linked_live.is_some(),
                        s.ride_live.is_some(),
                        *at,
                        now,
                        timeout_ms,
                    ) {
                        stale.push((
                            id.clone(),
                            s.kind.to_string(),
                            s.title.clone(),
                            s.channel.clone(),
                        ));
                    }
                }
            }
        }
        (stale, keep)
    };
    for id in stale.iter().map(|(id, ..)| id).chain(keep.iter()) {
        VIEW_LEASES.lock().unwrap().remove(id);
    }
    for (id, kind, title, channel) in &stale {
        let _ = registry.stop(store, Some(app), id);
        note_freed_view(kind, title, channel);
        eprintln!(
            "[media] stopped live view {id} ({title}): its client stopped checking in"
        );
    }
    stale.into_iter().map(|(id, ..)| id).collect()
}

/// Start the janitor that frees live views whose client vanished (a closed
/// browser tab, a crashed page, a kiosk reload). Every 60 s; the timeout is
/// `THEDOREY_LIVE_LEASE_SECS` (default 180). `THEDOREY_LIVE_LEASE=0` disables
/// it, which also means a session is never started with a lease.
/// About's lease timeout, `NO_CHOICE` = not chosen. 0 means "never free a view
/// on the lease" — the janitor still runs and sweeps nothing.
const NO_LEASE_CHOICE: i64 = i64::MAX;
pub const LEASE_ENV: &str = "THEDOREY_LIVE_LEASE_SECS";
pub const LEASE_OFF_ENV: &str = "THEDOREY_LIVE_LEASE";
static LEASE_SECS_CHOICE: std::sync::atomic::AtomicI64 =
    std::sync::atomic::AtomicI64::new(NO_LEASE_CHOICE);

pub fn default_lease_secs() -> i64 {
    LIVE_LEASE_TIMEOUT_MS / 1000
}

/// Apply About's timeout (or clear it). Read on every janitor tick, so a
/// change takes effect within a minute and costs no restart.
pub fn set_lease_secs(secs: Option<i64>) {
    LEASE_SECS_CHOICE.store(
        secs.map(|v| v.max(0)).unwrap_or(NO_LEASE_CHOICE),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// Seconds an abandoned view keeps its tuner: About > env > 180; 0 = never.
pub fn lease_secs() -> i64 {
    match LEASE_SECS_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        NO_LEASE_CHOICE => std::env::var(LEASE_ENV)
            .ok()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|s| *s > 0)
            .unwrap_or_else(default_lease_secs),
        value => value,
    }
}

pub fn live_lease_timeout_ms() -> i64 {
    lease_secs() * 1000
}

pub fn spawn_lease_janitor(store: Arc<Store>, app: AppHandle) {
    if matches!(std::env::var(LEASE_OFF_ENV).as_deref(), Ok("0")) {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(60));
        // Read per tick: About's row takes effect without a restart, and 0
        // means no view is ever freed on the lease.
        let timeout_ms = live_lease_timeout_ms();
        if timeout_ms > 0 {
            sweep_idle_views(sessions(), &store, &app, timeout_ms);
        }
    });
}

/// One row of a `media_health` snapshot.
pub struct SessionHealth {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub channel: String,
    pub producing: bool,
}

/// One child process spawned in its own POSIX process group (setsid via
/// pre_exec): killing the group takes down an entire pipeline — rtl_fm |
/// ffmpeg, zap | ffmpeg — including children that survive their parent
/// and ignore SIGTERM (rtl_fm, verified live). This is the single seam
/// every external-media spawn should go through; ad-hoc Command::new
/// spawns are exactly how orphaned demods came to hold the dongle.
struct GroupChild {
    child: Child,
    pgid: i32,
}

impl GroupChild {
    #[cfg(target_os = "linux")]
    fn spawn(mut cmd: Command) -> Result<Self, String> {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                // New session → the child IS its own process group.
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn().map_err(|e| e.to_string())?;
        let pgid = child.id() as i32;
        Ok(Self { child, pgid })
    }

    /// Kill the whole group: SIGTERM first (polite, usually pointless for
    /// rtl_fm), then SIGKILL after a short grace. Group-kill reaches
    /// every pipeline member even when the direct child already exited.
    /// One implementation, platform-gated — see kill_process_group.
    fn kill_group(&mut self) {
        kill_process_group(self.pgid, &mut self.child);
    }
}

/// Process-global registry — the webview commands and the app-quit hook
/// share one instance.
pub fn sessions() -> &'static MediaRegistry {
    static REGISTRY: OnceLock<MediaRegistry> = OnceLock::new();
    REGISTRY.get_or_init(MediaRegistry::default)
}

/// The capture files a now-playing event belongs to: the session's own file
/// when it is a recording, plus every record-while-listening rider of a live
/// session (the rider's file is the one that ends up in the library).
///
/// A live session's `file_path` is its HLS *playlist* inside a work directory
/// that is deleted on teardown, so it is deliberately never a target.
pub fn now_playing_timelines(source_id: &str) -> Vec<PathBuf> {
    let registry = sessions();
    let sessions = registry.sessions.lock().unwrap();
    let mut out = Vec::new();
    if let Some(own) = sessions.get(source_id) {
        if own.kind == "radio" {
            out.push(own.file_path.clone());
        }
    }
    for session in sessions.values() {
        if session.ride_live.as_deref() == Some(source_id) {
            out.push(session.file_path.clone());
        }
    }
    out
}

/// Is `id` still a running session? Used by the ICY metadata poller, which
/// must stop when its capture does.
pub fn session_active(id: &str) -> bool {
    sessions().sessions.lock().unwrap().contains_key(id)
}

/// The file a session writes (capture for a recording, playlist for a live
/// session) — the ICY poller's timeline lives beside the former.
pub fn session_capture_path(id: &str) -> Option<PathBuf> {
    sessions()
        .sessions
        .lock()
        .unwrap()
        .get(id)
        .map(|s| s.file_path.clone())
}

/// The ffmpeg the rest of the app uses (the Windows installer ships one next
/// to the app; Linux takes it from PATH).
pub fn ffmpeg_command() -> Command {
    no_console(Command::new("ffmpeg"))
}

impl MediaRegistry {
    fn fresh_id(&self) -> String {
        let mut n = self.next_id.lock().unwrap();
        *n += 1;
        format!("media-{}-{}", now_ms(), n)
    }

    /// Spawn an ffmpeg capture. Returns the session id the webview can later
    /// pass to `media_stop`. `extra_args` tailors the command per media kind.
    fn start(
        &self,
        store: &Arc<Store>,
        app: &AppHandle,
        kind: &'static str,
        title: &str,
        channel: &str,
        stream_url: &str,
        file_ext: &str,
        ffmpeg_args: Vec<String>,
        dvr: Option<DvrBinding>,
    ) -> Result<String, String> {
        self.spawn_session(
            store,
            current_recording_dir(app),
            Some(app.clone()),
            kind,
            title,
            channel,
            stream_url,
            file_ext,
            ffmpeg_args,
            dvr,
        )
    }

    /// Spawn an ffmpeg capture into an explicit directory, notifying the
    /// optional app handle when the capture finishes. Hermetic seam for
    /// tests: no AppHandle needed (emit skipped) and the output dir is
    /// caller-chosen. Returns the session id for `stop`.
    ///
    /// `dvr` carries the schedule binding for EPG-scheduled captures: when
    /// Some, the watcher auto-stops the capture at the window's end and
    /// finalizes the dvr_schedules row from the watcher thread — the native
    /// DVR engine records with NO webview running (the point of the
    /// "recordings must not be browser-dependent" fix).
    #[allow(clippy::too_many_arguments)]
    fn spawn_session(
        &self,
        store: &Arc<Store>,
        dir: PathBuf,
        emit_app: Option<AppHandle>,
        kind: &'static str,
        title: &str,
        channel: &str,
        stream_url: &str,
        file_ext: &str,
        ffmpeg_args: Vec<String>,
        dvr: Option<DvrBinding>,
    ) -> Result<String, String> {
        let id = self.fresh_id();
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create recording dir: {e}"))?;
        let file_path = dir.join(format!("{}_{}.{}", sanitize(title), now_ms(), file_ext));

        // Supervisor seam: its own process group, so media_stop's
        // group-kill always outguns a stubborn ffmpeg (network reads can
        // ignore TERM while stuck in a stalled TCP receive).
        //
        // DVR captures also carry a HARD duration bound (`-t`): if the app
        // itself dies mid-recording, the orphaned ffmpeg (own process group,
        // surviving shell death) would otherwise run forever — the watcher
        // that stops it dies with the process. `-t` self-terminates it at
        // the window end regardless of anyone watching. (The watcher-enforced
        // end is the real one; this is the crash-seam backstop.)
        let mut builder = no_console(Command::new("ffmpeg"));
        builder.args(["-hide_banner", "-loglevel", "error", "-y"]);
        builder.args(network_input_args(stream_url));
        builder.args(["-i", stream_url]);
        // DVR captures carry a HARD duration bound (`-t`): an orphaned
        // ffmpeg (own process group, surviving app death) would otherwise
        // run forever — its watcher dies with the process. `-t`
        // self-terminates it at the window end regardless of anyone
        // watching. The watcher-enforced stop is the normal path; this is
        // the crash-seam backstop. 5 s slack matches the binding's end_ms.
        if let Some(d) = &dvr {
            if d.end_ms > 0 {
                let remaining_s = ((d.end_ms - now_ms()) / 1000).clamp(1, 24 * 60 * 60);
                builder.arg("-t").arg(remaining_s.to_string());
            }
        }
        builder
            .args(&ffmpeg_args)
            .arg(&file_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        // Capture ffmpeg's stderr next to the output: a nonzero exit is a
        // row that says only "ffmpeg exited with an error" unless the
        // decoder/demuxer messages survive on disk. Per capture, not one
        // shared file — concurrent captures (and the next recording after a
        // failure) would otherwise overwrite the evidence. Never fatal — a
        // file-permission problem must not kill the capture.
        match std::fs::File::create(capture_err_log_path(&file_path)) {
            Ok(err_log) => {
                builder.stderr(Stdio::from(err_log));
            }
            Err(_) => {
                builder.stderr(Stdio::null());
            }
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                builder.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let child = builder
            .spawn()
            .map_err(|e| format!("failed to start ffmpeg: {e}"))?;
        let pgid = child.id() as i32;

        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child,
                secondary: None,
                pgid: Some(pgid),
                native_tuner: None,
                adapter: None,
                linked_live: None,
                muxer: None,
                ride_live: None,
                dvr_schedule_id: dvr.as_ref().map(|d| d.schedule_id.clone()),
                dvr_end_ms: dvr.as_ref().map(|d| d.end_ms).unwrap_or(0),
                file_path,
                kind,
                title: title.to_string(),
                channel: channel.to_string(),
                started_at_ms,
                caption_path: None,
                format: CaptureFormat::default(),
            },
        );

        // A radio capture's now-playing timeline is anchored at its own
        // start, so a song announced 20 minutes in still cuts at the right
        // offset (the music library reads WALL-CLOCK stamps).
        if kind == "radio" {
            if let Some(path) = session_capture_path(&id) {
                crate::music_library::write_anchor(&path, started_at_ms);
            }
        }

        // Watcher thread: on ffmpeg exit, index the file into the recordings
        // library (best-effort — a failed capture simply never gets indexed)
        // and tell the webview (media://finished) so it can toast.
        //
        // Dvr-scheduled captures get two extras here, and both work with the
        // webview closed (the native DVR engine records headlessly):
        //   - auto-stop at dvr_end_ms (the end of the EPG window), and
        //   - finalize the dvr_schedules row from the watcher thread via
        //     store.dvr_complete (also indexes the recordings library row),
        //     so no browser event needs to be involved anymore.
        let dvr_for_watch = dvr.clone();
        let store = Arc::clone(store);
        let kind_for_watch = kind;
        let emit_app_for_watch = emit_app.clone();
        std::thread::Builder::new()
            .name("media-session-watch".into())
            .spawn(move || {
                let emit_app = emit_app_for_watch;
                // Record WHICH file this capture is writing on its schedule
                // row, before anything can go wrong: after a restart that row
                // is the only thing that says which partial to continue. The
                // startup reconcile/finalize rewrites the file in place, so
                // the path stays valid across it.
                if let Some(d) = dvr_for_watch.as_ref() {
                    let started = sessions()
                        .sessions
                        .lock()
                        .unwrap()
                        .get(&watch_id)
                        .map(|s| s.file_path.to_string_lossy().into_owned());
                    if let Some(path) = started {
                        if let Err(e) = store.dvr_note_capture_started(&d.schedule_id, &path) {
                            eprintln!("[dvr] cannot note the capture path: {e}");
                        }
                    }
                }
                loop {
                std::thread::sleep(Duration::from_millis(500));
                // Dvr-scheduled capture past its EPG window end: stop it and
                // wait for the exit status so the finalize path below runs —
                // works with the webview closed (no browser involved).
                // A manual media_stop (user cancel) can land first: the
                // session is then already gone and each step below no-ops.
                let d_end = dvr_for_watch.as_ref().map(|d| d.end_ms).unwrap_or(0);
                if d_end > 0 && now_ms() >= d_end {
                    let still_running = {
                        let mut sessions = sessions().sessions.lock().unwrap();
                        sessions.get_mut(&watch_id).map(|s| s.child.try_wait().is_ok_and(|st| st.is_none())).unwrap_or(false)
                    };
                    if still_running {
                        {
                            let mut sessions = sessions().sessions.lock().unwrap();
                            if let Some(s) = sessions.get_mut(&watch_id) {
                                polite_stop(&mut s.child);
                            }
                        }
                        // Grace window for ffmpeg to write the trailer.
                        for _ in 0..20 {
                            // ≤10 s
                            let exited = {
                                let mut sessions = sessions().sessions.lock().unwrap();
                                sessions
                                    .get_mut(&watch_id)
                                    .map(|s| s.child.try_wait().is_ok_and(|st| st.is_some()))
                                    .unwrap_or(true) // media_stop reaped it
                            };
                            if exited { break; }
                            std::thread::sleep(Duration::from_millis(500));
                        }
                        // Still wedged: hard-kill so finalize runs.
                        {
                            let mut sessions = sessions().sessions.lock().unwrap();
                            if let Some(s) = sessions.get_mut(&watch_id) {
                                if s.child.try_wait().is_ok_and(|st| st.is_none()) {
                                    if let Some(pgid) = s.pgid {
                                        kill_process_group(pgid, &mut s.child);
                                    } else {
                                        let _ = s.child.kill();
                                        let _ = s.child.wait();
                                    }
                                }
                            }
                        }
                    }
                }
                // A capture whose PIPELINE is wedged looks healthy from
                // here: ffmpeg is alive, so no exit ever arrives, the row sits
                // at 'recording' and the rest of the airing is silently lost
                // (bench 2026-10-27: three Pluto captures resumed after a
                // deploy froze 2–5 minutes in, wrote nothing for the remaining
                // hour, and every row still read 'recording' — `media_health`
                // was the only place that said `producing: false`). Liveness
                // is output freshness, never PID existence, so take the
                // pipeline down and let the exit path below do what it
                // already knows how to do: continue the airing onto a fresh
                // join (bounded by DVR_RESUME_MAX_PARTS), or finalize it
                // honestly if this was its last part.
                if dvr_for_watch.is_some() {
                    let mut sessions = sessions().sessions.lock().unwrap();
                    if let Some(s) = sessions.get_mut(&watch_id) {
                        if s.child.try_wait().is_ok_and(|st| st.is_none())
                            && capture_stalled(
                                s.started_at_ms,
                                capture_mtime_ms(&s.file_path),
                                now_ms(),
                            )
                        {
                            eprintln!(
                                "[dvr] “{}” has written nothing for {}s — taking the capture down so the airing can be continued",
                                s.title,
                                DVR_STALL_MS / 1000,
                            );
                            note_stall(&s.file_path, DVR_STALL_MS);
                            if let Some(id) = dvr_for_watch.as_ref().map(|d| d.schedule_id.clone()) {
                                note_stall_kill(&id);
                            }
                            if let Some(pgid) = s.pgid {
                                kill_process_group(pgid, &mut s.child);
                            } else {
                                let _ = s.child.kill();
                                let _ = s.child.wait();
                            }
                        }
                    }
                }
                let (mut outcome, linked_live) = {
                    let mut sessions = sessions().sessions.lock().unwrap();
                    let Some(s) = sessions.get_mut(&watch_id) else {
                        return; // stopped + indexed by media_stop already
                    };
                    // Exit status: a clean watcher-side finish is success;
                    // an unknown status (try_wait error) counts as failure.
                    let status: Option<std::process::ExitStatus> = match s.child.try_wait() {
                        Ok(None) => continue,
                        Ok(Some(code)) => Some(code),
                        Err(_) => None,
                    };
                    let exit = exit_note(status.as_ref());
                    let success = status.map(|st| st.success()).unwrap_or(false);
                    let size = std::fs::metadata(&s.file_path)
                        .map(|m| m.len() as i64)
                        .unwrap_or(0);
                    let duration = (now_ms() - s.started_at_ms) / 1000;
                    let started_iso = iso_from_ms(s.started_at_ms);
                    let _ = store.recordings_upsert(
                        &s.file_path.to_string_lossy(),
                        s.kind,
                        Some(&s.title),
                        Some(&s.channel),
                        &started_iso,
                        duration,
                        size,
                        s.kind,
                    );
                    // A capture that lost its stream still leaves a playable
                    // file, so the verdict has to live on the row: size alone
                    // cannot distinguish "stopped after 10 minutes" from
                    // "10 minutes survived a 2 h outage".
                    let outcome_status = if success && size > 0 {
                        "completed"
                    } else {
                        "failed"
                    };
                    let outcome_reason = if outcome_status == "failed" {
                        let base = capture_error_excerpt(&s.file_path).unwrap_or_else(|| {
                            if size == 0 {
                                "capture produced no data".to_string()
                            } else {
                                "ffmpeg exited with an error".to_string()
                            }
                        });
                        // The exit status/signal rides the row: when the log is
                        // empty it is the only evidence a failure has.
                        Some(format!("{base} ({exit})"))
                    } else {
                        None
                    };
                    // One line per capture end, with the same exit note the row
                    // carries — a truncated recording used to leave the journal
                    // silent except for its start line.
                    eprintln!(
                        "[media] capture “{}” ({}) ended: {exit} — {size} bytes, {duration}s{}",
                        s.title,
                        s.channel,
                        if outcome_status == "failed" {
                            " [failed]"
                        } else {
                            ""
                        }
                    );
                    let _ = store.recordings_mark_status(
                        &s.file_path.to_string_lossy(),
                        outcome_status,
                        outcome_reason.as_deref(),
                    );
                    let event = SessionFinishedEvent {
                        session_id: watch_id.clone(),
                        kind: kind_for_watch.to_string(),
                        title: s.title.clone(),
                        channel: s.channel.clone(),
                        file_path: s.file_path.to_string_lossy().into_owned(),
                        started_at: started_iso.clone(),
                        file_name: s
                            .file_path
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned()),
                        size_bytes: size,
                        duration_seconds: duration,
                        // Watcher sees an exit status; media_stop's
                        // index-only path below overwrites with the
                        // definitive value for user stops.
                        success,
                        error: outcome_reason.clone(),
                    };
                    // Read while the session is still in the map: the resume
                    // path below frees an OTA capture's tuner through it.
                    let linked_live = s.linked_live.clone();
                    sessions.remove(&watch_id);
                    (event, linked_live)
                };
                // Dvr-scheduled capture: finalize the schedule row HERE, in
                // the watcher, so the row completes even when every browser
                // tab is closed (the web service can no longer be involved).
                // dvr_complete also writes the recordings-library row keyed
                // file_path — matching what the watcher already indexed, so
                // no duplicate. size 0 = the stream never delivered data →
                // honestly report failed.
                // Set when this segment was joined back into an earlier part:
                // any failure belonged to the dead segment, and the joined
                // recording is what the user actually sees.
                let mut rejoined = false;
                if let Some(d) = &dvr_for_watch {
                    // Most of the airing still ahead and a playable first
                    // segment: CONTINUE instead of finalizing a stub. Weak
                    // signal and dropped feeds usually come back, and this is
                    // the difference between half a programme and all of it.
                    if dvr_should_continue(
                        d.start_ms,
                        d.end_ms,
                        now_ms(),
                        outcome.size_bytes,
                        d.resume_attempts,
                    ) {
                        if let (Some(app), Ok(Some(sched))) =
                            (emit_app.as_ref(), store.dvr_get(&d.schedule_id))
                        {
                            // The dead segment may still own the dongle (OTA
                            // captures link a live session); free it first or
                            // the continuation fails on a busy tuner.
                            if let Some(live) = &linked_live {
                                let _ = sessions().stop(&store, None, live);
                            }
                            if let Some(family) = capture_family(Path::new(&outcome.file_path)) {
                                MediaRegistry::reap_duplicate_capture_writers(&family);
                            }
                            let next = DvrBinding {
                                start_ms: d.start_ms,
                                resume_attempts: d.resume_attempts + 1,
                                part_of: Some(
                                    d.part_of
                                        .clone()
                                        .unwrap_or_else(|| outcome.file_path.clone()),
                                ),
                                ..d.clone()
                            };
                            eprintln!(
                                "[dvr] “{}” ended {}s into its window — continuing for the remaining {}s",
                                outcome.title,
                                (now_ms() - d.start_ms) / 1000,
                                (d.end_ms - now_ms()) / 1000,
                            );
                            // A death the reaper caused is the PROVIDER's, and
                            // restarting at once feeds the same frozen slot:
                            // wait first (see DVR_STALL_BACKOFF_MS).
                            let backoff = stall_backoff_ms(
                                take_stall_kill(&d.schedule_id),
                                now_ms(),
                            );
                            if backoff > 0 {
                                eprintln!(
                                    "[dvr] “{}” was stopped by the app because its provider froze — waiting {}s before continuing, so the slot can free",
                                    outcome.title,
                                    backoff / 1000
                                );
                                let (store, app, sched, title) = (
                                    store.clone(),
                                    app.clone(),
                                    sched.clone(),
                                    outcome.title.clone(),
                                );
                                // Off the watcher thread: nothing here should
                                // hold an already-finished capture open.
                                std::thread::spawn(move || {
                                    std::thread::sleep(Duration::from_millis(backoff as u64));
                                    match start_continuation(&store, &app, &sched, next, &title) {
                                        Ok(_) => note_starved_row(Some(&app), &store, &sched.id),
                                        Err(e) => {
                                        eprintln!(
                                            "[dvr] could not continue “{title}” after the provider froze ({e}) — leaving it queued for the rest of the window"
                                        );
                                        // Back to 'scheduled' so the engine's
                                        // own due pass still records the rest
                                        // of the airing mid-window.
                                        let _ = store.dvr_set_status(
                                            &sched.id,
                                            "scheduled",
                                            Some(&format!(
                                                "the provider froze — continuing when it recovers ({e})"
                                            )),
                                        );
                                        }
                                    }
                                });
                                return;
                            }
                            match start_continuation(&store, app, &sched, next, &outcome.title) {
                                // The continuation owns the row now; its own
                                // watcher finalizes it (and joins the parts).
                                // A starved airing's row says so ONCE it is
                                // capturing again (the start clears the error).
                                Ok(_) => {
                                    note_starved_row(Some(app), &store, &sched.id);
                                    return;
                                }
                                Err(e) => {
                                    // A continuation that cannot START is
                                    // usually weather (weak signal, dropped
                                    // feed), like the backoff path above: put
                                    // the row back in the queue so the engine
                                    // retries for the rest of the airing
                                    // instead of finalizing a stub on the
                                    // first failed retune. A row the user
                                    // stopped/cancelled must still finalize,
                                    // so only requeue while it is recording.
                                    if requeue_after_continuation_failure(
                                        &store, &sched.id, &e,
                                    ) {
                                        eprintln!(
                                            "[dvr] could not continue “{}” ({e}) — leaving it queued for the rest of the window",
                                            outcome.title
                                        );
                                        return;
                                    }
                                    eprintln!(
                                        "[dvr] could not continue “{}” ({e}) — finalizing what was captured",
                                        outcome.title
                                    );
                                }
                            }
                        }
                    }
                    // An airing too late to continue keeps no backlog here: the
                    // stamp is only useful to the branch above.
                    take_stall_kill(&d.schedule_id);
                    // Every part this airing wrote — this one included, the
                    // watcher noted it at start — joins into the FIRST, so the
                    // schedule row, the library and playback all name ONE
                    // recording. A single part is the normal case and needs no
                    // join; what it exists for is a capture that kept dying:
                    // each restart continued the airing into another file, and
                    // joining only the LAST continuation left the earlier ones
                    // in the library as extra copies of the same programme
                    // (bench 2026-10-28: nine tiles for one airing after nine
                    // restarts of the bench box).
                    if outcome.size_bytes > 0 {
                        if let Some(joined) = finish_airing_parts(&store, &d.schedule_id) {
                            outcome.file_path = joined.path;
                            outcome.file_name = Path::new(&outcome.file_path)
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned());
                            outcome.started_at = iso_from_ms(d.start_ms);
                            outcome.size_bytes = joined.size as i64;
                            if joined.duration_seconds > 0 {
                                outcome.duration_seconds = joined.duration_seconds;
                            }
                            outcome.error = None;
                            // The joined recording is the whole airing, so the
                            // dead segment's "failed" stamp no longer
                            // describes what is on disk.
                            let _ = store.recordings_mark_status(
                                &outcome.file_path,
                                "completed",
                                None,
                            );
                            rejoined = true;
                            eprintln!(
                                "[dvr] joined {} parts of “{}” into one {}s recording",
                                joined.parts, outcome.title, outcome.duration_seconds
                            );
                        }
                    }
                    if outcome.size_bytes > 0 {
                        let _ = store.dvr_complete(
                            &d.schedule_id,
                            if outcome.success || rejoined { "completed" } else { "failed" },
                            // The library row's own verdict, exit note included.
                            if outcome.success || rejoined {
                                None
                            } else {
                                outcome
                                    .error
                                    .as_deref()
                                    .or(Some("ffmpeg exited with an error"))
                            },
                            &outcome.file_path,
                            outcome.size_bytes,
                            "mp4",
                            &outcome.started_at,
                            outcome.duration_seconds,
                            &outcome.title,
                            &outcome.channel,
                        );
                    } else {
                        let _ = store.dvr_set_status(
                            &d.schedule_id,
                            "failed",
                            outcome
                                .error
                                .as_deref()
                                .or(Some("capture produced no data")),
                        );
                    }
                    // The airing is over, so the tuner session this capture
                    // borrowed (OTA) has nothing left to serve: free it HERE.
                    //
                    // Nothing else can. The engine starts the capture itself
                    // and no client ever attached to that live session, so the
                    // manual `stop` cascade (media_stop) never runs for it —
                    // the session stayed in the map with its adapter held and
                    // its ffmpeg transcoding into a session dir nothing reads.
                    // Bench 2026-10-26, two overlapping OTA recordings on a
                    // 2-tuner box: the first one's window closed at -t 235, its
                    // row said `completed`, and the tuner stayed locked with
                    // 429 MB of `cc-capture.ts` still growing — half the box's
                    // tuner capacity gone until the app restarted. The
                    // continuation path below already frees the segment it
                    // replaces; this is the same free for the segment that is
                    // the ending. Manual captures keep their old behaviour:
                    // they have no DvrBinding, and the user's live view may
                    // legitimately outlive a recording they started.
                    if let Some(live) = &linked_live {
                        let _ = sessions().stop(&store, None, live);
                    }
                }
                // Every finished capture carries its transcript: a successful
                // one gets the whisper batch (`.vtt` + `.txt` beside it, which
                // playback and every AI task read), a failed one gets an
                // automatic post-mortem from the local model.
                if (outcome.error.is_some() || !outcome.success) && !rejoined {
                    crate::failure_analysis::spawn_capture_failure(
                        PathBuf::from(&outcome.file_path),
                        "capture",
                        outcome.title.clone(),
                        Some(outcome.channel.clone()),
                        outcome.error.clone(),
                        emit_app.clone(),
                    );
                } else if outcome.size_bytes > 0 && outcome.kind != "live" {
                    spawn_recording_transcribe(Path::new(&outcome.file_path));
                }
                if let Some(app) = &emit_app {
                    emit_session_finished(app, &outcome);
                }
                return;
                }
            })
            .ok();

        if let Some(app) = &emit_app {
            emit_session_started(app, &id, kind, title, channel);
        }

        Ok(id)
    }

    /// ffmpeg args for an IPTV timeshift capture: the video is COPIED (every
    /// feed already delivers H.264/HEVC), the audio is re-encoded to stereo
    /// AAC.
    ///
    /// Audio copy is not an option the way it looks. Two independent traps:
    ///
    ///  - ADTS AAC needs `-bsf:a aac_adtstoasc` to become MP4-legal, but that
    ///    filter REFUSES every other codec at init. Premium feeds (Cinemax,
    ///    Starz, IFC, HBO Hits) carry AC-3, so the forced filter killed the
    ///    whole capture at header time — "Codec 'ac3' is not supported by the
    ///    bitstream filter 'aac_adtstoasc'" → "Output file does not contain
    ///    any stream" → NO file (bench 2026-10-24: 5 failed recordings — both
    ///    Halloweens, Robin Hood, Just Before I Go, The Transporter Refueled,
    ///    reproduced with ffmpeg 8.1).
    ///  - a COPIED AC-3 track would record but play silent in every browser
    ///    (no AC-3 decoder) — the same lesson as the OTA live transcode.
    ///
    /// One audio encode costs a few percent of a core (video stays `copy`) and
    /// makes the file MP4-legal and playable everywhere. `-ac 2` is pinned for
    /// the corrupt-channel-layout reason documented for `ota_live_video_args`.
    fn iptv_capture_args() -> Vec<String> {
        vec![
            "-c:v".into(),
            "copy".into(),
            "-c:a".into(),
            "aac".into(),
            "-ac".into(),
            "2".into(),
            "-b:a".into(),
            "192k".into(),
            "-movflags".into(),
            "+frag_keyframe+empty_moov+default_base_moof".into(),
        ]
    }

    /// ffmpeg args for an internet-radio capture. Same `aac_adtstoasc` trap as
    /// IPTV, one step worse: Radio-Browser is full of MP3 and OGG stations, and
    /// a forced AAC-only bitstream filter fails ALL of them at init ("Codec
    /// 'mp3' is not supported by the bitstream filter 'aac_adtstoasc'",
    /// reproduced on the bench) — a recording that can never start. Encoding
    /// the audio once to stereo AAC keeps the file valid and whisper-friendly.
    fn radio_capture_args() -> Vec<String> {
        vec![
            "-c:v".into(),
            "copy".into(),
            "-c:a".into(),
            "aac".into(),
            "-ac".into(),
            "2".into(),
            "-b:a".into(),
            "192k".into(),
            "-movflags".into(),
            "+frag_keyframe+empty_moov+default_base_moof".into(),
        ]
    }

    /// Radio: record a station stream (video copy, audio → AAC, no time bound
    /// — user stops it). Indexed as kind 'radio' when it ends.
    pub fn start_radio(
        &self,
        store: &Arc<Store>,
        app: &AppHandle,
        stream_url: &str,
        station_name: &str,
        station_uuid: &str,
    ) -> Result<String, String> {
        let id = self.start(
            store,
            app,
            "radio",
            station_name,
            station_uuid,
            stream_url,
            "mp4",
            Self::radio_capture_args(),
            None,
        )?;
        // Internet streams announce what they play in the ICY metadata block,
        // not in the audio: poll it for as long as the capture runs so the
        // music library can cut this recording into songs.
        crate::music_library::spawn_icy_reader(stream_url.to_string(), id.clone());
        Ok(id)
    }

    /// IPTV timeshift: rolling capture of a live stream; the webview plays
    /// the growing file through the asset protocol while it records.
    /// Indexed as kind 'iptv' when it ends. `title` names the capture file
    /// (`<title>_<ts>.mp4`) — the webview passes "Show__Channel" so manual
    /// recordings read like EPG-scheduled ones; omit it and the channel name
    /// is used (the pre-existing behavior).
    pub fn start_timeshift(
        &self,
        store: &Arc<Store>,
        app: &AppHandle,
        stream_url: &str,
        channel_name: &str,
        title: Option<&str>,
        dvr: Option<DvrBinding>,
    ) -> Result<String, String> {
        // OTA/broadcast channels carry `atsc://rf=N;program=P` pseudo-URLs —
        // ffmpeg cannot open those. Route them through the tuner pipeline
        // and capture the resulting HLS into the recordings library (the
        // native DVR path for scheduled AND manual OTA recording).
        if stream_url
            .trim()
            .to_ascii_lowercase()
            .starts_with("atsc://")
        {
            return self.start_ota_record(
                store,
                &current_recording_dir(app),
                Some(app),
                stream_url,
                channel_name,
                title,
                dvr,
            );
        }
        let file_title = resolve_capture_title(title, channel_name);
        self.start(
            store,
            app,
            "iptv",
            &file_title,
            channel_name,
            stream_url,
            "mp4",
            Self::iptv_capture_args(),
            dvr,
        )
    }

    /// OTA/broadcast DVR capture. Tunes with the verified live-tuner
    /// pipeline (`start_tuner_live`: arbitration, native/zap tune, H.264+AAC
    /// HLS remux, 90 s lock loop — it blocks until the playlist exists), then
    /// captures that HLS **from disk** into the recordings library.
    ///
    /// The capture is `-c copy`: the live remux already transcodes to
    /// H.264+AAC, so recording costs no extra CPU and the file plays in
    /// every client (LAN browsers included). The tuner session outlives the
    /// capture — it owns the dongle — and `stop` tears it down with the
    /// recording (`linked_live` cascade).
    fn start_ota_record(
        &self,
        store: &Arc<Store>,
        session_root: &Path,
        emit_app: Option<&AppHandle>,
        atsc_url: &str,
        channel_name: &str,
        title: Option<&str>,
        dvr: Option<DvrBinding>,
    ) -> Result<String, String> {
        let live_id = self.start_tuner_live(store, session_root, atsc_url, channel_name)?;
        // Windows live sessions live in win_tuner's registry, NOT in this
        // struct's map — looking them up here returned None for EVERY OTA
        // recording (scheduled or manual) and failed it with "tuner session
        // vanished right after starting" even on a perfectly tuned session
        // (bench 2026-10-20). Ask the module that actually owns the session.
        let playlist = {
            #[cfg(windows)]
            {
                crate::win_tuner::playlist_path(&live_id)
            }
            #[cfg(not(windows))]
            {
                let sessions = self.sessions.lock().unwrap();
                sessions.get(&live_id).map(|s| s.file_path.clone())
            }
        };
        let Some(playlist) = playlist else {
            // Free the tuner the failed start left running.
            let _ = self.stop(store, None, &live_id);
            return Err("tuner session vanished right after starting".into());
        };
        let file_title = resolve_capture_title(title, channel_name);
        let started = self.spawn_session(
            store,
            session_root.to_path_buf(),
            emit_app.cloned(),
            "iptv",
            &file_title,
            channel_name,
            &playlist.to_string_lossy(),
            "mp4",
            vec![
                "-c".into(),
                "copy".into(),
                // The tuner's own remux already emits ASC AAC, but the
                // filter is harmless there and guards against future arg
                // drift in ota_live_video_args.
                "-bsf:a".into(),
                "aac_adtstoasc".into(),
                "-movflags".into(),
                "+frag_keyframe+empty_moov+default_base_moof".into(),
            ],
            dvr,
        );
        match started {
            Ok(rec_id) => {
                if let Some(s) = self.sessions.lock().unwrap().get_mut(&rec_id) {
                    s.linked_live = Some(live_id.clone());
                }
                eprintln!(
                    "[media] OTA DVR recording '{file_title}' from tuner session {live_id} → {rec_id}"
                );
                Ok(rec_id)
            }
            Err(e) => {
                // Free the dongle — the capture could not start.
                let _ = self.stop(store, None, &live_id);
                Err(e)
            }
        }
    }

    /// Stop a session by id: SIGINT (clean ffmpeg finalize), index the file,
    /// and emit `media://finished` (except for ephemeral live sessions, and
    /// when `app` is None — bare test binaries). Tuner (`live`) sessions skip
    /// indexing — the HLS playlist dir is ephemeral and removed instead.
    pub fn stop(
        &self,
        store: &Arc<Store>,
        app: Option<&AppHandle>,
        id: &str,
    ) -> Result<bool, String> {
        // Windows OTA TV: tsp owns the tuner AND the forked ffmpeg, so the
        // teardown must be win_tuner's tree-kill — a plain child kill would
        // orphan ffmpeg, which keeps writing into (and locking) the session
        // dir the Linux path then tries to remove.
        #[cfg(windows)]
        if crate::win_tuner::stop(id) {
            return Ok(true);
        }
        let mut sessions = self.sessions.lock().unwrap();
        let Some(mut s) = sessions.remove(id) else {
            return Ok(false);
        };
        // A closed session cannot be watched: drop its heartbeat with it, or
        // the janitor would keep chasing an id that is gone.
        VIEW_LEASES.lock().unwrap().remove(id);
        // An OTA DVR capture owns the tuner session that fed it; the
        // cascade runs after the lock is dropped (see the end of stop).
        let linked_live = s.linked_live.take();
        // Radio record-while-listening riders on a "radio-live" session
        // must finalize FIRST, while that session's HLS dir still exists —
        // each polite stop lets its ffmpeg write a playable m4a and index
        // the library row (after the dir removal they would die raw).
        let riders: Vec<String> = if s.kind == "radio-live" {
            sessions
                .iter()
                .filter(|(_, r)| r.ride_live.as_deref() == Some(id))
                .map(|(rid, _)| rid.clone())
                .collect()
        } else {
            Vec::new()
        };
        drop(sessions);
        for rider_id in riders {
            let _ = self.stop(store, app, &rider_id);
        }
        // Both live-session kinds (broadcast TV + OTA radio), the
        // streaming-radio STT capture ("radio-stt", an ffmpeg copy of a
        // station URL — no dongle) and the streaming-radio pause/rewind buffer
        // ("radio-ts") are ephemeral HLS: teardown removes the dir instead of
        // indexing a playlist. Indexing the buffer left a library row pointing
        // at a deleted `live.m3u8` after every listen — the songs are what
        // survives a listen, not a capture (music_library::spawn_listen_songs).
        let is_live = s.kind == "live"
            || s.kind == "radio-live"
            || s.kind == "radio-stt"
            || s.kind == "radio-ts";
        let session_dir = if is_live {
            s.file_path.parent().map(PathBuf::from)
        } else {
            None
        };
        // Polite stop so ffmpeg writes its trailer (playable file).
        polite_stop(&mut s.child);
        // Group-kill every group-managed session: reaches an rtl_fm that
        // ignores SIGTERM, and an ffmpeg stuck in a stalled network read
        // (IPTV/timeshift) that polite_stop can't move. Legacy sessions
        // (pgid: None) still fall through to the per-child kills below.
        if let Some(pgid) = s.pgid {
            kill_process_group(pgid, &mut s.child);
        }
        // Native tuner first (closes demux taps + frees the adapter), then
        // zap: zap dies with the closed FIFO, but kill it for determinism.
        s.native_tuner.take();
        if let Some(zap) = s.secondary.as_mut() {
            let _ = zap.kill();
            let _ = zap.wait();
        }
        // Two-process VPU shape: the encoder went down above, so the muxer's
        // stdin has hit EOF — give it a bounded grace to close the last
        // segment and drop its fds, then take it down for real. Order
        // matters: a muxer killed first would leave the encoder writing into
        // a pipe nobody reads (EPIPE, no trailer).
        if let Some(mut mux) = s.muxer.take() {
            for _ in 0..16 {
                if mux.try_wait().is_ok_and(|st| st.is_some()) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            let _ = mux.kill();
            let _ = mux.wait();
        }
        // A streaming-radio listen keeps the song that was playing when it
        // was stopped. This has to run BEFORE the buffer is removed: the
        // listen's worker only notices `session_active == false` after the
        // session leaves the registry, by which point the dir is going away.
        if s.kind == "radio-ts" {
            if let Some(dir) = s.file_path.parent() {
                crate::music_library::finalize_listen(store, dir, &s.title);
            }
        }
        if is_live {
            // Let go of the dir only after both readers/writers are gone.
            std::thread::sleep(Duration::from_millis(250));
            if let Some(dir) = session_dir {
                let _ = std::fs::remove_dir_all(dir);
            }
            return Ok(true);
        }

        let size = std::fs::metadata(&s.file_path)
            .map(|m| m.len() as i64)
            .unwrap_or(0);
        let duration = (now_ms() - s.started_at_ms) / 1000;
        let started_iso = iso_from_ms(s.started_at_ms);
        store
            .recordings_upsert(
                &s.file_path.to_string_lossy(),
                s.kind,
                Some(&s.title),
                Some(&s.channel),
                &started_iso,
                duration,
                size,
                s.kind,
            )
            .ok();
        // A user stop is a success by definition — unless the stream never
        // delivered a byte, which the library should say out loud instead of
        // listing an empty capture.
        let _ = store.recordings_mark_status(
            &s.file_path.to_string_lossy(),
            if size > 0 { "completed" } else { "failed" },
            if size > 0 {
                None
            } else {
                Some("capture produced no data")
            },
        );
        // A stopped capture keeps its promise too: transcript when bytes were
        // written, an automatic post-mortem when the stream delivered none.
        if size > 0 {
            spawn_recording_transcribe(&s.file_path);
        } else {
            crate::failure_analysis::spawn_capture_failure(
                s.file_path.clone(),
                "capture",
                s.title.clone(),
                Some(s.channel.clone()),
                Some("capture produced no data".to_string()),
                app.cloned(),
            );
        }
        // Tell the webview the capture finished (it toasts from this). A user
        // stop is by definition a success; the file may still be 0 bytes if
        // the stream never delivered data.
        if let Some(app) = app {
            emit_session_finished(
                app,
                &SessionFinishedEvent {
                    session_id: id.to_string(),
                    kind: s.kind.to_string(),
                    title: s.title.clone(),
                    channel: s.channel.clone(),
                    file_path: s.file_path.to_string_lossy().into_owned(),
                    started_at: started_iso,
                    file_name: s
                        .file_path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned()),
                    size_bytes: size,
                    duration_seconds: duration,
                    success: true,
                    error: None,
                },
            );
        }
        // Free the dongle: the capture's tuner session is ephemeral (no
        // index/emit from its own teardown).
        if let Some(live_id) = linked_live {
            let _ = self.stop(store, None, &live_id);
        }
        Ok(true)
    }

    /// Session id of the capture executing a dvr_schedules row (None when no
    /// engine capture is running for it). The webview's cancel path uses this
    /// to stop an engine-owned recording it cannot otherwise reach (no
    /// session id was returned to it).
    pub fn session_for_dvr_schedule(&self, schedule_id: &str) -> Option<String> {
        self.sessions
            .lock()
            .unwrap()
            .iter()
            .find(|(_, s)| s.dvr_schedule_id.as_deref() == Some(schedule_id))
            .map(|(id, _)| id.clone())
    }

    /// Snapshot of active sessions for the tray menu: (id, label, started_ms).
    /// Label is the title, with the channel in parens when it differs.
    pub fn active_snapshots(&self) -> Vec<(String, String, i64)> {
        let sessions = self.sessions.lock().unwrap();
        sessions
            .iter()
            .map(|(id, s)| {
                let label = if s.title == s.channel {
                    s.title.clone()
                } else {
                    format!("{} ({})", s.title, s.channel)
                };
                (id.clone(), label, s.started_at_ms)
            })
            .collect()
    }

    /// Output file paths of still-running captures — retention must never
    /// delete a file ffmpeg is writing.
    pub fn active_output_paths(&self) -> Vec<PathBuf> {
        self.sessions
            .lock()
            .unwrap()
            .values()
            .map(|s| s.file_path.clone())
            .collect()
    }

    /// Stop every session (app quit). Best-effort.
    pub fn stop_all(&self, store: &Arc<Store>, app: &AppHandle) {
        let ids: Vec<String> = self.sessions.lock().unwrap().keys().cloned().collect();
        for id in ids {
            let _ = self.stop(store, Some(app), &id);
        }
    }

    /// The native fast path needs the kernel DVB ioctls (Linux desktop shells).
    /// Device presence is checked per adapter by start_atsc_session itself.
    #[cfg(all(target_os = "linux", not(mobile)))]
    fn native_tuner_available() -> bool {
        true
    }
    #[cfg(not(all(target_os = "linux", not(mobile))))]
    fn native_tuner_available() -> bool {
        false
    }

    /// Broadcast/OTA: tune the channel and serve it to the webview as a live
    /// HLS playlist (ffmpeg remux). This is the native replacement for the
    /// thedoreyclient jar's live-session pipeline, ported step for step:
    ///
    ///   1. resolve the rf token to an ATSC center frequency (Hz)
    ///   2. discover usable DVB adapters (demux0 node present)
    ///   3. dvbv5-scan the frequency → per-service channel file (zap needs
    ///      real PID entries; a bare SERVICE_ID entry filters nothing), and
    ///      read the service NAME the scan assigns — zap matches names
    ///      byte-for-byte, including dvbv5-scan's space padding
    ///   4. dvbv5-zap -p -r -o <fifo> <service> (PAT/PMT included — ffmpeg
    ///      cannot decode the program reliably without them)
    ///   5. ffmpeg reads the FIFO → HLS (AC-3 audio transcoded to AAC —
    ///      browsers cannot play AC-3; -c copy would yield silent video)
    ///
    /// `media_stop` tears the pair down; the session also self-cleans when
    /// ffmpeg exits (zap died / tuner lost) so the UI can restart it.
    pub fn start_tuner_live(
        &self,
        _store: &Arc<Store>,
        session_root: &Path,
        atsc_url: &str,
        channel_name: &str,
    ) -> Result<String, String> {
        let Some((rf_token, program, requested_adapter)) = parse_atsc_url_for_tuning(atsc_url)
        else {
            return Err("atsc:// URL carries no rf= channel and no program=".into());
        };
        let Some(program) = program else {
            return Err("atsc:// URL carries no program= service id".into());
        };
        let Some(frequency_hz) = resolve_atsc_frequency_hz(&rf_token) else {
            return Err(format!(
                "cannot resolve ATSC frequency from '{rf_token}' — use rf=<channel|hz> with program=<service id>"
            ));
        };
        let program: u32 = match program.trim().parse() {
            Ok(p) => p,
            Err(_) => return Err("program must be an integer service id".into()),
        };
        // Windows has no /dev/dvb at all, so the DVB pipeline below cannot
        // tune there and every station click died with "no DVB tuners found"
        // (bench 2026-10-18). TSDuck drives the BDA stack instead, serving the
        // same live HLS shape; the session stays in win_tuner's registry, so
        // media_stop and tuner_playlist_url route to it explicitly.
        #[cfg(windows)]
        {
            let _ = (session_root, requested_adapter);
            return crate::win_tuner::start_live(frequency_hz as u64, Some(program), channel_name)
                .map(|(id, _playlist)| id);
        }
        #[cfg(not(windows))]
        {
            self.start_tuner_live_dvb(
                session_root,
                &rf_token,
                frequency_hz,
                program,
                requested_adapter,
                channel_name,
            )
        }
    }

    /// The Linux/DVB half of `start_tuner_live`: an in-process kernel tune
    /// (native_tuner) where available, else dvbv5-scan + dvbv5-zap over a
    /// FIFO — with ffmpeg rendering the shared HLS shape either way.
    #[cfg(not(windows))]
    fn start_tuner_live_dvb(
        &self,
        session_root: &Path,
        rf_token: &str,
        frequency_hz: i64,
        program: u32,
        requested_adapter: Option<u32>,
        channel_name: &str,
    ) -> Result<String, String> {
        // Same arbitration the radio path does: clear orphaned tuners (an
        // untracked zap or TV ingest holds the adapter), then enforce the
        // hard hardware limit — one open per adapter, so concurrent tuner
        // sessions can never exceed the physical tuners on the host.
        Self::reap_orphaned_media_processes();
        let all_adapters = crate::tuner::list_tuners();
        let tuner_count = all_adapters.len();
        if tuner_count == 0 {
            return Err(
                "no DVB tuners found under /dev/dvb — attach or pass through the tuner".into(),
            );
        }
        let held: Vec<u32> = {
            let sessions = self.sessions.lock().unwrap();
            sessions.values().filter_map(|s| s.adapter).collect()
        };
        let busy_titles: Vec<String> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .values()
                .filter(|s| s.adapter.is_some())
                .map(|s| s.title.clone())
                .collect()
        };
        if held.len() >= tuner_count {
            return Err(format!(
                "all {tuner_count} tuner(s) are in use ({}): concurrent recordings are \n                 limited to the number of available tuners — stop one before starting another",
                if busy_titles.is_empty() {
                    "unknown sessions".to_string()
                } else {
                    busy_titles.join(", ")
                }
            ));
        }
        // A free dongle is not a free CPU. The host's real ceiling is the tuner
        // count capped by the encode path (`dvr_ota_capacity`), and this is the
        // one place every caller claims a tuner session — the desktop viewer,
        // a tab on the LAN, a manual recording and the DVR engine alike — so
        // the LAN/headless path cannot start a second HD transcode on a
        // one-slot host and starve the capture that is already running. The
        // price is the memory's verdict for THIS programme when it has one:
        // a measured 480i subchannel may start where an HD one cannot.
        let cost = expected_units_for_key(&format!("rf={rf_token};program={program}"));
        if let Some(refusal) = ota_capacity_refusal(&dvr_budget_now(), cost, &busy_titles) {
            return Err(refusal);
        }
        // Prefer a free adapter: the requested one first, then any not held.
        let session_adapter: Option<u32> = requested_adapter
            .filter(|a| !held.contains(a))
            .or_else(|| {
                all_adapters.iter().find_map(|name| {
                    name.strip_prefix("adapter")?
                        .parse::<u32>()
                        .ok()
                        .into_iter()
                        .find(|a| !held.contains(a))
                })
            })
            .or(requested_adapter);

        let id = self.fresh_id();
        let dir = session_root.join(format!("live-{id}"));
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("cannot create live session dir: {e}"))?;

        // 3a. Minimal zap config written up front; replaced by the scan
        // output when the scan finds the service. NOTE: libdvbv5 parses VSB
        // modulation as "VSB/8" — "VSB_8" fails config parsing and zap exits
        // instantly (same trap the jar hit).
        let mut zap_config = dir.join("ota-live-zap.conf");
        std::fs::write(
            &zap_config,
            format!(
                "[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = {frequency_hz}\nMODULATION = VSB/8\nSERVICE_ID = {program}\n"
            ),
        )
        .map_err(|e| format!("cannot write zap config: {e}"))?;

        // 2. Adapters to try: the free adapter picked above first, then the
        // requested one, then 0, 1, then discovered.
        let mut adapters = Vec::new();
        if let Some(a) = session_adapter {
            adapters.push(a);
        }
        if let Some(a) = requested_adapter {
            adapters.push(a);
        }
        adapters.push(0);
        adapters.push(1);
        adapters.extend(find_dvb_adapters());
        adapters.dedup();
        let adapters: Vec<u32> = adapters
            .into_iter()
            .filter(|a| has_demux_node(*a))
            .collect();
        if adapters.is_empty() {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(
                "No DVB demux device node found under /dev/dvb/adapter*/demux0 — attach or \
                 pass through the tuner and verify its kernel drivers are loaded."
                    .into(),
            );
        }

        // 3a-native. Fast path: tune + PAT/PMT probe in-process (kernel
        // ioctls) — no dvbv5-scan subprocess, no byte-exact channels.conf
        // matching, a real FE_HAS_LOCK instead of settle sleeps. Any failure
        // falls through to the zap pipeline below, unchanged.
        #[allow(unused_mut)]
        let mut native_session: Option<NativeTunerSession> = None;
        #[cfg(all(target_os = "linux", not(mobile)))]
        if Self::native_tuner_available() {
            match u16::try_from(program) {
                Ok(service_id) => {
                    match crate::native_tuner::start_atsc_session(
                        &adapters,
                        frequency_hz,
                        service_id,
                        Duration::from_secs(3),
                    ) {
                        Ok(s) => native_session = Some(s),
                        Err(err) => eprintln!(
                            "[media] native tune failed, falling back to dvbv5-zap: {err}"
                        ),
                    }
                }
                Err(err) => {
                    eprintln!("[media] service id out of range for native tune: {err}")
                }
            }
        }

        // 3b. Scan the frequency to build a real per-service channel file
        // (zap fallback only — the native path resolves PIDs itself).
        let mut scanned_adapter: Option<u32> = None;
        let mut service_name: Option<String> = None;
        if native_session.is_none() {
            let scan_init = dir.join("ota-scan-init.conf");
            let scan_out = dir.join("ota-live-channels.conf");
            let _ = std::fs::write(
                &scan_init,
                format!(
                    "[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = {frequency_hz}\nMODULATION = VSB/8\nINVERSION = AUTO\n"
                ),
            );
            let scan = Command::new("dvbv5-scan")
                .args([
                    "-a",
                    &adapters[0].to_string(),
                    "-f",
                    "0",
                    "-o",
                    scan_out.to_string_lossy().as_ref(),
                    scan_init.to_string_lossy().as_ref(),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            if let Ok(status) = scan {
                if status.success() {
                    if let Some(name) = service_name_for_program(&scan_out, program) {
                        scanned_adapter = Some(adapters[0]);
                        zap_config = scan_out.clone();
                        service_name = Some(name);
                    } else {
                        // The mux locked and carries services — just not the
                        // mapped program. Fail fast with the actual contents
                        // instead of a 90 s silent wait (a stale mapping is
                        // the realistic cause: the 2019-20 ATSC repack moved
                        // Phoenix stations' rf channels AND program ids).
                        let found = list_services(&scan_out);
                        let _ = std::fs::remove_dir_all(&dir);
                        if found.is_empty() {
                            return Err(format!(
                                "rf {rf_token} locked but no services were found — check the antenna signal"
                            ));
                        }
                        return Err(format!(
                            "rf {rf_token} carries no program {program} (stale mapping after a channel repack?). \
                             Services on this frequency: {}. Re-scan in About → Tuner Admin, or remap the station.",
                            found.join(", ")
                        ));
                    }
                }
            }
        }

        let channel_ref = service_name.as_deref().unwrap_or("LIVE-OTA");

        // 4. ffmpeg's input: the native session's dvr0 TS tap, or (zap
        // fallback) a FIFO that zap writes while ffmpeg reads.
        // Native fast path: only the adapter number — ffmpeg reads the pump
        // from stdin ("-"), NOT dvr0 directly (the default ~64 KB dvr ring
        // overflows on any reader stall and ffmpeg exits cleanly mid-watch;
        // the pump's fd gets zap-style headroom instead).
        #[cfg(all(target_os = "linux", not(mobile)))]
        let native_input: Option<u32> = native_session.as_ref().map(|s| s.adapter);
        #[cfg(not(all(target_os = "linux", not(mobile))))]
        let native_input: Option<u32> = None;

        let input_path: PathBuf;
        let mut zap: Option<Child> = None;
        if native_input.is_some() {
            input_path = PathBuf::from("-");
        } else {
            // FIFO so zap and ffmpeg run concurrently (std cannot compose
            // pipes here without blocking; coreutils mkfifo is always present).
            let fifo = dir.join("tsp.fifo");
            let mkfifo = Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .map_err(|e| format!("mkfifo failed: {e}"));
            if !matches!(mkfifo, Ok(s) if s.success()) {
                let _ = std::fs::remove_dir_all(&dir);
                return Err("cannot create the tuner FIFO".into());
            }

            // Zap adapter order: prefer the one the scan locked on.
            let mut zap_order = Vec::new();
            if let Some(a) = scanned_adapter {
                zap_order.push(a);
            }
            for a in &adapters {
                if !zap_order.contains(a) {
                    zap_order.push(*a);
                }
            }

            // Try each adapter; zap that exits during the 4s probe is dead
            // (channel file mismatch / adapter busy) — move on to the next.
            // Each candidate is its own process group (supervisor seam): a
            // rejected attempt group-dies cleanly, nothing leaks to hold
            // the adapter and fail the next tune.
            for adapter in zap_order {
                let mut builder = Command::new("dvbv5-zap");
                builder
                    .args([
                        "-a",
                        &adapter.to_string(),
                        "-f",
                        "0",
                        "-c",
                        zap_config.to_string_lossy().as_ref(),
                        // -p includes PAT/PMT in the recording; ffmpeg cannot
                        // decode the program reliably without them.
                        "-p",
                        "-r",
                        "-o",
                        fifo.to_string_lossy().as_ref(),
                        channel_ref,
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    // stderr → the session dir: zap's lock/service errors are
                    // the first thing a dead-air diagnosis needs, and the
                    // Stdio::null() this replaces made them unrecoverable.
                    .stderr(
                        std::fs::File::create(dir.join("zap.err.log"))
                            .map_err(|e| format!("cannot open zap stderr log: {e}"))?,
                    );
                #[cfg(target_os = "linux")]
                {
                    use std::os::unix::process::CommandExt;
                    unsafe {
                        builder.pre_exec(|| {
                            if libc::setsid() == -1 {
                                return Err(std::io::Error::last_os_error());
                            }
                            Ok(())
                        });
                    }
                }
                let Ok(mut candidate) = builder.spawn() else {
                    continue;
                };
                std::thread::sleep(Duration::from_millis(4000));
                if candidate
                    .try_wait()
                    .map(|done| done.is_none())
                    .unwrap_or(false)
                {
                    zap = Some(candidate);
                    break;
                }
                // Group-kill the rejected attempt (TERM→KILL); a plain
                // child.kill() leaves zap's own group intact.
                let pgid = candidate.id() as i32;
                let _ = Command::new("kill")
                    .args(["-TERM", &format!("-{pgid}")])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                std::thread::sleep(Duration::from_millis(200));
                let _ = Command::new("kill")
                    .args(["-KILL", &format!("-{pgid}")])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let _ = candidate.wait();
            }
            if zap.is_none() {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!(
                    "dvbv5-zap failed to start on any adapter (tried {adapters:?}) — the channel \
                     file may not contain this frequency"
                ));
            }
            input_path = fifo;
        }

        // 5. ffmpeg: FIFO → HLS. AC-3 → AAC transcode: browsers cannot
        // decode AC-3, so -c copy would produce silent video.
        // Video args come from ota_live_video_args(): default H.264 transcode
        // (ATSC video is MPEG-2, which no LAN browser can decode — the LAN
        // gateway serves this same session dir, and hls.js there plays audio
        // only); THEDOREY_OTA_TRANSCODE=0 restores -c:v copy for desktop-only
        // setups (the webview's GStreamer decodes MPEG-2 at zero CPU cost).
        // respawn_live_ffmpeg shares the helper.
        let playlist = dir.join("live.m3u8");
        // Video-copy mode carries the captions in-band (A53 CC survives -c:v
        // copy); the H.264 transcode strips (optionally converts) them, so a
        // separate video-only copy of the raw TS is muxed alongside for the
        // caption recorder — same strategy as the LAN tuner-serve CLI's
        // whole-mux capture. The copy is I/O-cheap (~zero CPU) but DOES
        // double tuner-TS disk writes; THEDOREY_OTA_CC=0 turns it off.
        let captions_wanted = ota_captions_wanted();
        // ONE builder for the whole command line (ota_live_args): the VAAPI and
        // software encoders mux straight to HLS, while the VPU hands MPEG-TS to
        // a second ffmpeg that muxes it (ota_live_muxes_separately).
        let mux_separately = ota_live_muxes_separately();
        let adaptive = ota_live_adaptive_enabled();
        let built = ota_live_args(
            input_path.as_os_str(),
            &dir,
            &playlist,
            captions_wanted,
            mux_separately,
            adaptive,
        );
        let caption_path: Option<PathBuf> = if captions_wanted {
            Some(dir.join("cc.vtt"))
        } else {
            None
        };
        let err_log = dir.join("ffmpeg.err.log");
        let mut ffmpeg = match no_console(Command::new("ffmpeg"))
            .args(&built.encode)
            .stdin(if input_path.as_os_str() == std::ffi::OsStr::new("-") {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(if mux_separately {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            // stderr → the session dir: "tuner produced no playable data"
            // without the remux's own error is undiagnosable (observed: dvr0
            // delivers perfect TS yet ffmpeg silently produced nothing).
            .stderr(
                std::fs::File::create(&err_log)
                    .map_err(|e| format!("cannot open ffmpeg stderr log: {e}"))?,
            )
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                if let Some(mut z) = zap {
                    let _ = z.kill();
                    let _ = z.wait();
                }
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("failed to start ffmpeg HLS remux: {e}"));
            }
        };
        // The muxing half of the VPU shape: reads the encoder's stdout. Same
        // log file, appended — the encoder created it a moment ago.
        let mut muxer: Option<Child> = match built.mux {
            Some(args) => {
                let Some(encoded) = ffmpeg.stdout.take() else {
                    let _ = ffmpeg.kill();
                    let _ = ffmpeg.wait();
                    let _ = std::fs::remove_dir_all(&dir);
                    return Err("the encoder's stdout is missing — no HLS muxer".to_string());
                };
                match no_console(Command::new("ffmpeg"))
                    .args(&args)
                    .stdin(Stdio::from(encoded))
                    .stdout(Stdio::null())
                    .stderr(
                        std::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(&err_log)
                            .map_err(|e| format!("cannot open ffmpeg stderr log: {e}"))?,
                    )
                    .spawn()
                {
                    Ok(m) => Some(m),
                    Err(e) => {
                        let _ = ffmpeg.kill();
                        let _ = ffmpeg.wait();
                        if let Some(mut z) = zap {
                            let _ = z.kill();
                            let _ = z.wait();
                        }
                        let _ = std::fs::remove_dir_all(&dir);
                        return Err(format!("failed to start the HLS muxer: {e}"));
                    }
                }
            }
            None => None,
        };

        // Native fast path: pump dvr0 → ffmpeg stdin. The pump owns the dvr
        // fd with the ENLARGED ring buffer: ffmpeg reading dvr0 directly gets
        // the ~64 KB default ring, which overflows on any reader stall and
        // makes ffmpeg treat the overflow as end-of-broadcast and exit
        // cleanly mid-watch (EOVERFLOW; bench-observed ~5 s in).
        #[cfg(all(target_os = "linux", not(mobile)))]
        let mut dvr_pump: Option<crate::native_tuner::DvrPumpHandle> =
            match (native_input, ffmpeg.stdin.take()) {
                (Some(adapter), Some(pump_stdin)) => {
                    match crate::native_tuner::spawn_dvr_pump(adapter, pump_stdin) {
                        Ok(pump) => Some(pump),
                        Err(e) => {
                            let _ = ffmpeg.kill();
                            let _ = ffmpeg.wait();
                            let _ = std::fs::remove_dir_all(&dir);
                            return Err(format!("cannot start the tuner data pump: {e}"));
                        }
                    }
                }
                _ => None,
            };

        // Wait for the tuner to actually produce data: a zap that never
        // locks keeps the FIFO empty forever, which would leave the webview
        // stuck "starting" with both processes alive (90s cap, like the jar).
        // Adaptive sessions wait for master.m3u8 (written with the first
        // variant playlists) so tuner_playlist_url hands the player the whole
        // ladder instead of the single-stream live.m3u8 fallback.
        let ready_playlist = if adaptive {
            dir.join("master.m3u8")
        } else {
            playlist.clone()
        };
        let deadline = now_ms() + 90_000;
        let mut locked = false;
        while now_ms() < deadline {
            if ready_playlist.exists()
                && std::fs::metadata(&ready_playlist)
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            {
                locked = true;
                break;
            }
            match ffmpeg.try_wait() {
                Ok(Some(_)) | Err(_) => break, // remux died — tuner surely down
                Ok(None) => std::thread::sleep(Duration::from_millis(500)),
            }
            // Two-process shape: the playlist is the MUXER's output, so its
            // death is the same signal (the encoder then dies on EPIPE).
            if let Some(m) = muxer.as_mut() {
                if matches!(m.try_wait(), Ok(Some(_)) | Err(_)) {
                    break;
                }
            }
        }
        if !locked {
            // Surface the children's own errors: "no playable data" with a
            // silent ffmpeg is undiagnosable in the field (observed: dvr0
            // delivered perfect TS yet ffmpeg produced nothing at all).
            let child_errors = std::fs::read_to_string(dir.join("ffmpeg.err.log"))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let zap_errors = std::fs::read_to_string(dir.join("zap.err.log"))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let _ = ffmpeg.kill();
            let _ = ffmpeg.wait();
            // The encoder's death closes the pipe, but a muxer blocked on
            // it still owns the session dir — take it down before the dir
            // goes away under it.
            if let Some(mut m) = muxer.take() {
                let _ = m.kill();
                let _ = m.wait();
            }
            if let Some(mut z) = zap {
                let _ = z.kill();
                let _ = z.wait();
            }
            #[cfg(all(target_os = "linux", not(mobile)))]
            if let Some(p) = dvr_pump.take() {
                p.stop();
            }
            let _ = std::fs::remove_dir_all(&dir);
            // Include the tails even when empty ("stderr empty" is itself a
            // signal — ffmpeg alive 90 s with no output and no error).
            let tail = |label: &str, s: String| {
                let s = s.chars().rev().take(400).collect::<String>();
                let s = s.chars().rev().collect::<String>();
                if s.is_empty() {
                    format!("{label}: <no stderr output>")
                } else {
                    format!("{label}: {s}")
                }
            };
            let mut detail = String::new();
            if !zap_errors.is_empty() {
                detail.push_str(&format!(" | {}", tail("zap", zap_errors)));
            }
            detail.push_str(&format!(" | {}", tail("ffmpeg", child_errors)));
            return Err(format!(
                "tuner produced no playable data for {channel_ref} (rf {rf_token}, program {program}) — \
                 the antenna signal may be weak, or the mapping is stale (re-scan tuner channels){detail}"
            ));
        }

        // Learn this channel's real video format now that there is a segment to
        // look at: the CPU budget prices an SD subchannel at a third of an HD
        // main, which is what lets a SECOND 480i capture share a box that can
        // only carry one 1080i one. A few ms of ffprobe, once per session.
        let ota_key = format!("rf={rf_token};program={program}");
        let resolution = probe_hls_resolution_when_ready(&dir);
        match resolution {
            Some((w, h)) => {
                eprintln!("[media] {ota_key} video is {w}x{h}");
                remember_ota_resolution(&ota_key, w, h);
            }
            None => eprintln!("[media] {ota_key} video size unknown — priced as HD"),
        }

        // Caption recorder: extract CEA-608/708 captions from the cc-capture
        // TS into cc.vtt (WebVTT). Spawned as a thread + ccextractor child;
        // graceful no-op when the binary is missing.
        if captions_wanted {
            spawn_caption_recorder(&dir, caption_path.clone().unwrap());
        }

        // Track the pair: the file "path" is the HLS playlist; playback URL
        // is served via the asset protocol on that same file.
        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child: ffmpeg,
                secondary: zap,
                pgid: None,
                native_tuner: native_session,
                adapter: session_adapter,
                linked_live: None,
                muxer,
                ride_live: None,
                dvr_schedule_id: None,
                dvr_end_ms: 0,
                file_path: playlist,
                kind: "live",
                title: channel_name.to_string(),
                channel: channel_ref.to_string(),
                started_at_ms,
                caption_path: caption_path,
                format: CaptureFormat {
                    resolution,
                    ota_key: Some(ota_key),
                },
            },
        );

        #[cfg(all(target_os = "linux", not(mobile)))]
        let mut watch_pump = dvr_pump.take();
        #[cfg(all(target_os = "linux", not(mobile)))]
        let mut watch_restarts: u32 = 0;
        #[cfg(all(target_os = "linux", not(mobile)))]
        let mut watch_last_restart: Option<std::time::Instant> = None;
        // NOT Linux-gated: the staleness logic below uses it on every
        // platform (the windows-check gate caught the E0425 when it was).
        let mut stale_ticks: u32 = 0;
        std::thread::Builder::new()
            .name("tuner-session-watch".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(500));
                let mut sessions = sessions().sessions.lock().unwrap();
                let Some(s) = sessions.get_mut(&watch_id) else {
                    // stopped by media_stop already; release the pump fd.
                    #[cfg(all(target_os = "linux", not(mobile)))]
                    if let Some(p) = watch_pump.take() {
                        p.stop();
                    }
                    return;
                };
                // Liveness = output freshness (playlist mtime), never PID
                // existence: a corruption burst can wedge the HLS muxer with
                // the process alive (bench-observed: AC-3 error storm froze
                // the playlist while ffmpeg stayed healthy per ps). Rebuild a
                // frozen session exactly like an exited one — the radio
                // watchdog already works this way.
                let exited = matches!(s.child.try_wait(), Ok(Some(_)) | Err(_));
                let stale = !playlist_fresh(&s.file_path, s.started_at_ms, now_ms());
                if !exited {
                    if !stale {
                        stale_ticks = 0;
                        continue;
                    }
                    stale_ticks += 1;
                    if !watcher_should_reap(false, true, stale_ticks) {
                        continue; // ~6 s grace before rebuilding
                    }
                    stale_ticks = 0;
                }
                {
                    if let Some(zap) = s.secondary.as_mut() {
                        let _ = zap.kill();
                        let _ = zap.wait();
                    }
                    // Rebuild (native sessions only — zap's FIFO died
                    // with its ffmpeg) or tear down. The pump stops with
                    // ffmpeg's stdin either way.
                    #[cfg(all(target_os = "linux", not(mobile)))]
                    let rebuilt = {
                        if let Some(p) = watch_pump.take() {
                            p.stop();
                        }
                        // The VPU shape's muxing half: a surviving muxer
                        // would keep writing segments into the dir the new
                        // encoder is about to reuse (and hold the old pipe).
                        if let Some(mut m) = s.muxer.take() {
                            let _ = m.kill();
                            let _ = m.wait();
                        }
                        if !exited {
                            // Wedged alive: stopping the pump sends stdin
                            // EOF, but a muxer wedged mid-"segment" won't
                            // notice — kill the process before respawning.
                            let _ = s.child.kill();
                            let _ = s.child.wait();
                        }
                        let can_restart = s.kind == "live"
                            && s.native_tuner.is_some()
                            && watch_restarts < 3
                            && watch_last_restart
                                .map_or(true, |t| t.elapsed() >= Duration::from_secs(30));
                        if can_restart {
                            respawn_live_ffmpeg(s).ok()
                        } else {
                            None
                        }
                    };
                    #[cfg(not(all(target_os = "linux", not(mobile))))]
                    let rebuilt: Option<(Child, Option<Child>, ())> = None;
                    match rebuilt {
                        Some((child, mux, pump)) => {
                            s.child = child;
                            s.muxer = mux;
                            #[cfg(all(target_os = "linux", not(mobile)))]
                            {
                                watch_pump = Some(pump);
                                watch_restarts += 1;
                                watch_last_restart = Some(std::time::Instant::now());
                            }
                            #[cfg(not(all(target_os = "linux", not(mobile))))]
                            let _ = pump;
                        }
                        None => {
                            // No process may outlive the session: a dropped
                            // Child is NOT killed, so the second half of the
                            // VPU shape goes explicitly.
                            if let Some(mut m) = s.muxer.take() {
                                let _ = m.kill();
                                let _ = m.wait();
                            }
                            // Release the tuner devices (native session) too.
                            s.native_tuner.take();
                            let dir = s.file_path.parent().map(PathBuf::from);
                            sessions.remove(&watch_id);
                            drop(sessions);
                            if let Some(dir) = dir {
                                let _ = std::fs::remove_dir_all(dir);
                            }
                            return;
                        }
                    }
                }
            })
            .ok();

        Ok(id)
    }

    /// The playlist a player should load for a live session: the adaptive
    /// master when the session produced one (live TV on a VAAPI box), else
    /// the single-variant playlist. DVR captures read `file_path` directly,
    /// so they keep recording the highest rendition.
    fn preferred_playlist(playlist: &Path) -> PathBuf {
        let master = playlist.with_file_name("master.m3u8");
        if std::fs::metadata(&master)
            .map(|m| m.len() > 0)
            .unwrap_or(false)
        {
            master
        } else {
            playlist.to_path_buf()
        }
    }

    /// Asset-protocol URL of a live tuner session's HLS playlist (null for
    /// non-tuner sessions). Covers both broadcast TV (`live`) and RTL-SDR
    /// OTA radio (`radio-live`) — same HLS-live-session contract.
    pub fn tuner_playlist_path(&self, id: &str) -> Option<PathBuf> {
        {
            let sessions = self.sessions.lock().unwrap();
            if let Some(s) = sessions.get(id) {
                if s.kind != "live" && s.kind != "radio-live" && s.kind != "radio-ts" {
                    return None;
                }
                return Some(Self::preferred_playlist(&s.file_path));
            }
        }
        // Windows OTA TV sessions run in win_tuner's own registry (tsp owns
        // the tuner and forks the ffmpeg capture), so they are not in
        // `sessions` — resolve the playlist from there.
        crate::win_tuner::playlist_path(id)
    }

    /// The session's caption WebVTT path, once captions have actually been
    /// produced (the file exists). Live OTA TV only — radio sessions carry
    /// no captions. None until ccextractor's first pass lands a track.
    pub fn tuner_caption_path(&self, id: &str) -> Option<PathBuf> {
        {
            let sessions = self.sessions.lock().unwrap();
            if let Some(s) = sessions.get(id) {
                if s.kind == "live" {
                    if let Some(p) = s.caption_path.as_ref() {
                        if p.exists() && std::fs::metadata(p).map(|m| m.len() > 0).unwrap_or(false)
                        {
                            return Some(p.clone());
                        }
                    }
                }
            }
        }
        // Windows OTA TV sessions live in win_tuner's registry (tsp owns the
        // tuner), so their caption track is resolved from there.
        crate::win_tuner::caption_path(id)
    }

    /// The DVB adapter a live OTA TV session has tuned. Used by readers that
    /// need the FRONTEND rather than its output: live PSIP rides section
    /// filters on the locked mux, because the session's capture copy is an
    /// ffmpeg remux of one program and carries no PSIP at all (bench
    /// 2026-10-24: PIDs 0/17/256/257/258/4096, nothing on 0x1FFB).
    pub fn live_adapter(&self, id: &str) -> Option<u32> {
        let sessions = self.sessions.lock().unwrap();
        let s = sessions.get(id)?;
        if s.kind != "live" {
            return None;
        }
        // The native path may have ended up on a different adapter than the
        // requested one; its session is the truth.
        #[cfg(all(target_os = "linux", not(mobile)))]
        if let Some(native) = s.native_tuner.as_ref() {
            return Some(native.adapter);
        }
        s.adapter
    }

    /// The session's program-filtered MPEG-TS capture (`cc-capture.ts`),
    /// written by the same ffmpeg that produces the HLS. It carries NO PSIP
    /// (an ffmpeg remux never does; Windows reads now/next from TSDuck's
    /// separate `psip-capture.ts`), so it is only a last-ditch fallback for
    /// `tuner_live_psip`. Live OTA TV only; None when the copy is disabled
    /// (THEDOREY_OTA_CC=0) or hasn't been written yet.
    pub fn live_capture_path(&self, id: &str) -> Option<PathBuf> {
        {
            let sessions = self.sessions.lock().unwrap();
            if let Some(s) = sessions.get(id) {
                if s.kind == "live" {
                    if let Some(dir) = s.file_path.parent() {
                        let capture = dir.join("cc-capture.ts");
                        if capture.is_file() {
                            return Some(capture);
                        }
                    }
                }
            }
        }
        crate::win_tuner::capture_path(id)
    }

    /// A live OTA radio session's whisper caption WebVTT path, once the
    /// embedded stt daemon has produced its first track. Live radio only
    /// (kind "radio-live", analog AND HD): None until radio_stt.py lands
    /// its first cues (whisper missing → stays None forever). Mirrors
    /// tuner_caption_path's exists-and-nonempty contract. Streaming-radio
    /// STT sessions ("radio-stt", the internet station's headless capture)
    /// land through the same contract.
    pub fn radio_caption_path(&self, id: &str) -> Option<PathBuf> {
        let sessions = self.sessions.lock().unwrap();
        let s = sessions.get(id)?;
        if s.kind != "radio-live" && s.kind != "radio-stt" {
            return None;
        }
        let p = s.caption_path.as_ref()?;
        if p.exists() && std::fs::metadata(p).map(|m| m.len() > 0).unwrap_or(false) {
            Some(p.clone())
        } else {
            None
        }
    }

    /// The session currently owning the RTL-SDR dongle, if any: `(id,
    /// title)`. The dongle is a single-open device — live listening and
    /// native radio recording both demodulate through rtl_fm — so a second
    /// session would fail its device open and surface as a confusing "no
    /// audio from FM …". Any session with an rtl_fm secondary child counts
    /// (radio-live + OTA captures); internet-radio captures (ffmpeg-only)
    /// and broadcast TV (dvb adapter, a different device) don't.
    pub fn rtl_dongle_session(&self) -> Option<(String, String)> {
        let sessions = self.sessions.lock().unwrap();
        sessions
            .iter()
            .find(|(_, s)| s.secondary.is_some() && (s.kind == "radio-live" || s.kind == "radio"))
            .map(|(id, s)| (id.clone(), s.title.clone()))
    }

    /// Diagnostic snapshot for `media_health`: every tracked session with
    /// its producing state. Locks briefly, computes freshness per session.
    pub fn health_snapshot(&self) -> Vec<SessionHealth> {
        let sessions = self.sessions.lock().unwrap();
        let now = now_ms();
        sessions
            .iter()
            .map(|(id, s)| SessionHealth {
                id: id.clone(),
                kind: s.kind.to_string(),
                title: s.title.clone(),
                channel: s.channel.clone(),
                producing: playlist_fresh(&s.file_path, s.started_at_ms, now),
            })
            .collect()
    }

    /// The session currently owning the DVB tuner (broadcast TV), if any.
    /// The adapter is single-open like the RTL dongle — a second tune
    /// fails its lock probe and surfaces as a cryptic "tuner session
    /// failed to start" unless we arbitrate first.
    pub fn dvb_tuner_session(&self) -> Option<(String, String)> {
        let sessions = self.sessions.lock().unwrap();
        sessions
            .iter()
            .find(|(_, s)| s.kind == "live")
            .map(|(id, s)| (id.clone(), s.title.clone()))
    }

    /// True while the session is actually PRODUCING: still tracked AND
    /// (for file-backed kinds) its output file is being rewritten. The
    /// self-clean watcher removes a session when its ffmpeg exits, but a
    /// wedged demod — rtl_fm alive yet silent after a USB hiccup — keeps
    /// ffmpeg (and the registry entry) alive while the playlist freezes;
    /// every webview rebuild then replays the same stale window (the
    /// reported "loops over the first few seconds"). Freshness closes
    /// that hole: stale output ⇒ not alive ⇒ the UI says retune.
    pub fn is_alive(&self, id: &str) -> bool {
        let sessions = self.sessions.lock().unwrap();
        let Some(s) = sessions.get(id) else {
            return false;
        };
        if s.kind != "radio-live" && s.kind != "live" && s.kind != "radio" {
            return true;
        }
        playlist_fresh(&s.file_path, s.started_at_ms, now_ms())
    }

    /// PIDs this registry still tracks (session children + demod secondaries).
    fn tracked_child_pids(&self) -> Vec<i32> {
        let sessions = self.sessions.lock().unwrap();
        sessions
            .values()
            .flat_map(|s| {
                let mut pids = vec![s.child.id() as i32];
                if let Some(rtl) = s.secondary.as_ref() {
                    pids.push(rtl.id() as i32);
                }
                pids
            })
            .collect()
    }

    /// Kill untracked processes whose image stem is one of `stems` — the
    /// Windows half of the orphans-hold-devices rule, shared by the radio
    /// reaper (`rtl_fm`) and the Windows TV scan (`tsscan`). Stems are
    /// lower-case image names without `.exe`, and a stem also matches the
    /// `<stem>-<triple>` dev-sidecar form. Registry-owned children and this
    /// process are spared. Windows-only: 0 elsewhere (the Linux paths have
    /// their own /proc rule per tool).
    ///
    /// Spared are every media-registry child AND every Windows TV session in
    /// win_tuner's own registry (those never enter `sessions`), so `tsp` is a
    /// safe stem for the before-tune sweep. ffmpeg must still never be a
    /// stem: IPTV/radio sessions track theirs, but the ffmpeg forked by tsp
    /// is a grandchild — it goes down with its tsp via taskkill /T, never on
    /// its own.
    #[cfg(windows)]
    pub fn reap_untracked_processes(stems: &[&str]) -> usize {
        let mut owned = sessions().tracked_child_pids();
        owned.extend(crate::win_tuner::tracked_pids());
        let self_pid = std::process::id() as i32;
        let Ok(out) = no_console(Command::new("tasklist"))
            .args(["/FO", "CSV", "/NH"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        else {
            return 0;
        };
        let mut killed = 0usize;
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let Some((stem, pid)) = tasklist_row_stem_pid(line) else {
                continue;
            };
            if !reaper_stem_matches(&stem, stems) {
                continue;
            }
            if pid == self_pid || owned.contains(&pid) {
                continue;
            }
            // /T: a stale tsp owns a forked ffmpeg writing into a dead
            // session dir — killing only the parent would leave that ffmpeg
            // burning CPU. Harmless for childless demods (rtl_fm).
            let done = no_console(Command::new("taskkill"))
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if done {
                killed += 1;
            }
        }
        killed
    }

    /// Kill media processes this app no longer tracks — rtl_fm demods and
    /// s16le-feeding ffmpegs left over from a crash/restart. They hold the
    /// dongle (every later open fails with usb_claim_interface -6, the
    /// original "scan finds nothing" wedge) or burn CPU writing stale
    /// segments. Registry-owned pids are spared; /proc cmdlines unreadable
    /// for other users' processes are skipped. Scanner-shaped rtl_fm probes
    /// get the same treatment here, so the scan path can just call this.
    /// Public for radio_ota's scan bootstrap. Returns the killed count.
    #[cfg(windows)]
    pub fn reap_orphaned_media_processes() -> usize {
        // Windows counterpart of the /proc scan. tasklist cannot show command
        // lines, but the Linux rule for the dongle holder is a pure IMAGE-NAME
        // match (`rtl_fm`), so enumerating images is enough — and the same
        // names appear here (the dev sidecar keeps its `-x86_64-pc-windows-
        // msvc` suffix, an installed app runs plain `rtl_fm.exe`).
        //
        // Deliberately no rtl_power/rtl_test/nrsc5 here, mirroring Linux: a
        // sweep or a user's own probe is a foreground run, not a leftover.
        // (Linux additionally reaps s16le-feeding ffmpegs; those don't hold
        // the dongle, and Windows has no cheap cmdline without WMI.)
        Self::reap_untracked_processes(&["rtl_fm"])
    }

    /// Non-Windows stub: the image-name reaper is a Windows-only device
    /// story (Linux/others hold devices behind /proc cmdlines instead).
    #[cfg(not(windows))]
    pub fn reap_untracked_processes(_stems: &[&str]) -> usize {
        0
    }

    /// Public for radio_ota's scan bootstrap. Returns the killed count.
    #[cfg(not(windows))]
    pub fn reap_orphaned_media_processes() -> usize {
        let owned = sessions().tracked_child_pids();
        let mut killed = 0usize;
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return 0;
        };
        for entry in entries.flatten() {
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
                continue;
            };
            if owned.contains(&pid) || pid == std::process::id() as i32 {
                continue;
            }
            let Ok(cmdline) = std::fs::read_to_string(format!("/proc/{pid}/cmdline")) else {
                continue;
            };
            let fields: Vec<String> = cmdline
                .split('\0')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            let Some(exe) = fields.first().map(|s| s.rsplit('/').next().unwrap_or(s)) else {
                continue;
            };
            let ours = match exe {
                // The app only spawns rtl_fm with FM demod args; anything
                // untracked with that name is a leftover holding the tuner.
                "rtl_fm" => true,
                // An untracked zap holds the whole DVB adapter — every
                // later tune fails ("tuner session failed to start").
                // Tracked sessions' zaps are in `owned` and skipped above.
                "dvbv5-zap" => true,
                // Our session ffmpegs: radio reads raw s16le from a pipe;
                // TV ingest reads the tuner's dvr0 tap or the zap FIFO.
                // (The live-media-…/tsp.fifo zombie from a crashed app is
                // the canonical case — it held its inputs for days.)
                "ffmpeg" => {
                    let joined = fields.join(" ");
                    fields.windows(2).any(|w| w[0] == "-f" && w[1] == "s16le")
                        || joined.contains("/dev/dvb/")
                        || joined.contains("tsp.fifo")
                }
                _ => false,
            };
            if ours {
                // rtl_fm ignores SIGTERM (verified live: it survived TERM
                // and kept holding the dongle for minutes) — SIGKILL is
                // the only reliable reaper for it.
                let _ = Command::new("kill")
                    .args(["-KILL", &pid.to_string()])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                killed += 1;
            }
        }
        killed
    }

    /// Kill an ffmpeg that is still writing THIS airing's capture files and is
    /// not one of ours.
    ///
    /// A single airing must have a single writer: when a capture is continued
    /// while the old one is somehow still alive, both write the same minutes
    /// and the join has two copies to splice — bench 2026-10-28, a 91-minute
    /// film joined into 237 minutes, 120 of them frame-identical repeats. The
    /// join now trims the overlap, but a duplicate writer also DOUBLES the
    /// disk and the decode work for the rest of the window, so it is killed
    /// here before a continuation starts (and before a resume adopts a part).
    ///
    /// `family` is the capture's own prefix (`<Show__Channel>`, see
    /// `capture_family`); tracked sessions are never touched, so a healthy
    /// capture of the same show cannot be reaped.
    #[cfg(not(windows))]
    pub fn reap_duplicate_capture_writers(family: &str) -> usize {
        if family.trim().is_empty() {
            return 0;
        }
        let owned = sessions().tracked_child_pids();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return 0;
        };
        let mut killed = 0usize;
        for entry in entries.flatten() {
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
                continue;
            };
            if owned.contains(&pid) || pid == std::process::id() as i32 {
                continue;
            }
            let Ok(cmdline) = std::fs::read_to_string(format!("/proc/{pid}/cmdline")) else {
                continue;
            };
            let fields: Vec<String> = cmdline
                .split('\0')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            let Some(exe) = fields.first() else {
                continue;
            };
            if !is_duplicate_capture_writer(exe, &fields, family) {
                continue;
            }
            let _ = Command::new("kill")
                .args(["-KILL", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            eprintln!(
                "[dvr] killed an untracked ffmpeg still writing '{family}' (pid {pid}) — one airing, one writer"
            );
            killed += 1;
        }
        killed
    }

    /// Windows keeps capture children in its own registry and has no /proc to
    /// read command lines from; the join's trim covers the same ground there.
    #[cfg(windows)]
    pub fn reap_duplicate_capture_writers(_family: &str) -> usize {
        0
    }

    /// OTA radio live listening (RTL-SDR): rtl_fm demodulates the FM carrier
    /// into 44.1k stereo PCM and ffmpeg remuxes it into a live HLS playlist
    /// (AAC) — the exact session shape broadcast TV uses, minus the tuner
    /// zap. `media_stop` tears it down; self-cleans when ffmpeg dies.
    pub fn start_radio_ota_live(
        &self,
        session_root: &Path,
        frequency_khz: i64,
        name: &str,
        lang: Option<&str>,
    ) -> Result<String, String> {
        // One dongle, one demod: clear leftovers from earlier crashes first
        // (they hold the device), then refuse — with an actionable message —
        // rather than spawn an rtl_fm that can't open the device and die in
        // the "no audio" guard 10 s later.
        Self::reap_orphaned_media_processes();
        if let Some((_, owner)) = self.rtl_dongle_session() {
            return Err(format!(
                "the tuner is busy with '{owner}' — stop it before listening to another station"
            ));
        }
        let id = self.fresh_id();
        let dir = session_root.join(format!("radio-live-{id}"));
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create radio live dir: {e}"))?;

        let (rtl_cmd, rtl_args) = rtl_fm_command(frequency_khz);
        // Supervisor seam: rtl_fm is spawned as its own process-group
        // leader; ffmpeg inherits the group, so ONE group-kill tears down
        // the whole pipe — including an rtl_fm that ignores SIGTERM.
        let mut rtl_cmd_builder = tool_command(&rtl_cmd);
        rtl_cmd_builder
            .args(&rtl_args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                rtl_cmd_builder.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let mut rtl = match rtl_cmd_builder.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!(
                    "cannot run rtl_fm (install the rtl-sdr package): {e}"
                ));
            }
        };
        let rtl_pgid = rtl.id() as i32;
        let Some(rtl_stdout) = rtl.stdout.take() else {
            let _ = rtl.kill();
            let _ = std::fs::remove_dir_all(&dir);
            return Err("cannot read rtl_fm output".into());
        };

        let playlist = dir.join("live.m3u8");
        let mut ffmpeg = match no_console(Command::new("ffmpeg"))
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "s16le",
                "-ar",
                "32000",
                "-ac",
                "1",
                "-i",
                "pipe:0",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-f",
                "hls",
                "-hls_time",
                "2",
                // The pause/rewind window (radio_buffer_list_size entries):
                // the reader-consumers lagging under UI load must still find
                // segments on disk, AND the webview timeshift must be able
                // to seek back over the whole pause window (10 s skips —
                // full live-TV-like buffer). 24 s was the readers-safety
                // window; the knob grows it to minute-scale by default.
                "-hls_list_size",
                &radio_buffer_list_size().to_string(),
                "-hls_flags",
                "delete_segments+append_list+omit_endlist",
                "-hls_segment_filename",
                dir.join("seg%03d.ts").to_string_lossy().as_ref(),
                playlist.to_string_lossy().as_ref(),
            ])
            .stdin(Stdio::from(rtl_stdout))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = rtl.kill();
                let _ = rtl.wait();
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("failed to start ffmpeg HLS remux: {e}"));
            }
        };

        // Whisper STT captions: the embedded daemon watches this session's
        // closed segments and grows st.vtt (THEDOREY_RADIO_STT=0 off;
        // whisper-less deployments just never get a strip in the UI).
        let caption_path = if radio_stt_wanted() {
            spawn_radio_stt_recorder(&dir, lang);
            Some(dir.join("st.vtt"))
        } else {
            None
        };

        // Wait for first audio data (10s cap — FM lock is fast or it's dead;
        // nothing to catch here on a wrong/empty frequency).
        let deadline = now_ms() + 10_000;
        let mut locked = false;
        while now_ms() < deadline {
            if playlist.exists()
                && std::fs::metadata(&playlist)
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            {
                locked = true;
                break;
            }
            match ffmpeg.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => std::thread::sleep(Duration::from_millis(250)),
            }
        }
        if !locked {
            let _ = ffmpeg.kill();
            let _ = ffmpeg.wait();
            let _ = rtl.kill();
            let _ = rtl.wait();
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!(
                "no audio from FM {freq} — nothing broadcasting there (or the dongle is busy)",
                freq = frequency_khz as f64 / 1000.0
            ));
        }

        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child: ffmpeg,
                secondary: Some(rtl),
                pgid: Some(rtl_pgid),
                native_tuner: None,
                adapter: None,
                linked_live: None,
                muxer: None,
                ride_live: None,
                dvr_schedule_id: None,
                dvr_end_ms: 0,
                file_path: playlist,
                kind: "radio-live",
                title: name.to_string(),
                channel: format!("FM {:.1}", frequency_khz as f64 / 1000.0),
                started_at_ms,
                caption_path,
                format: CaptureFormat::default(),
            },
        );

        // Self-clean when ffmpeg exits (dongle pulled / rtl_fm died) — AND
        // when the output goes stale while both processes still live: a
        // wedged rtl_fm (silent after a USB hiccup) keeps ffmpeg and the
        // registry entry alive while the playlist freezes, and every
        // webview recovery then replays the same stale window (the reported
        // "loops over the first few seconds"). ~6 s without playlist
        // updates means the session is dead in practice: reap it so the
        // liveness check tells the UI to offer a retune.
        std::thread::Builder::new()
            .name("radio-live-watch".into())
            .spawn(move || {
                let mut stale_ticks = 0u32;
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let mut sessions = sessions().sessions.lock().unwrap();
                    let Some(s) = sessions.get_mut(&watch_id) else {
                        return;
                    };
                    let exited = matches!(s.child.try_wait(), Ok(Some(_)) | Err(_));
                    let stale = !playlist_fresh(&s.file_path, s.started_at_ms, now_ms());
                    if !exited && !stale {
                        stale_ticks = 0;
                        continue;
                    }
                    if !exited {
                        stale_ticks += 1;
                        if !watcher_should_reap(exited, stale, stale_ticks) {
                            continue;
                        }
                    }
                    if let Some(pgid) = s.pgid {
                        // Group-kill the whole pipe (rtl_fm ignores SIGTERM;
                        // KILL reaches every member including stragglers).
                        let _ = Command::new("kill")
                            .args(["-KILL", &format!("-{pgid}")])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                    if let Some(rtl) = s.secondary.as_mut() {
                        let _ = rtl.kill();
                        let _ = rtl.wait();
                    }
                    let dir = s.file_path.parent().map(PathBuf::from);
                    sessions.remove(&watch_id);
                    drop(sessions);
                    if let Some(dir) = dir {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                    return;
                }
            })
            .ok();

        Ok(id)
    }

    /// OTA radio LIVE over HD Radio (IBOC): nrsc5 decodes the digital
    /// sidebands into 44.1 kHz stereo PCM → ffmpeg → HLS — the analog
    /// session's shape with a different demod. A reader thread parses
    /// nrsc5's stderr (SIS station name + PSD Title/Artist) and emits
    /// `radio://meta` events so the UI can show the now-playing line.
    pub fn start_radio_ota_hd_live(
        &self,
        session_root: &Path,
        app: Option<&AppHandle>,
        frequency_khz: i64,
        program: i64,
        name: &str,
        lang: Option<&str>,
    ) -> Result<String, String> {
        Self::reap_orphaned_media_processes();
        if let Some((_, owner)) = self.rtl_dongle_session() {
            return Err(format!(
                "the tuner is busy with '{owner}' — stop it before listening to another station"
            ));
        }
        let id = self.fresh_id();
        let dir = session_root.join(format!("radio-hd-{id}"));
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create radio hd dir: {e}"))?;
        // AAS dump dir: nrsc5 writes album-art LOT files (jpeg/png) here while
        // decoding; the art watcher surfaces the newest as radio://meta art.
        let aas_dir = dir.join("aas");
        std::fs::create_dir_all(&aas_dir)
            .map_err(|e| format!("cannot create radio hd aas dir: {e}"))?;

        let mut nr_cmd = no_console(tool_command("nrsc5"));
        nr_cmd
            .args([
                "-g",
                "40",
                "-o",
                "-",
                "-t",
                "raw",
                &format!("{}", frequency_khz as f64 / 1000.0),
                &program.to_string(),
                "--dump-aas-files",
                aas_dir.to_string_lossy().as_ref(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                nr_cmd.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let mut nr = match nr_cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("cannot run nrsc5 (install it for HD Radio): {e}"));
            }
        };
        let nr_pgid = nr.id() as i32;
        let Some(nr_stdout) = nr.stdout.take() else {
            let _ = nr.kill();
            let _ = nr.wait();
            let _ = std::fs::remove_dir_all(&dir);
            return Err("cannot read nrsc5 output".into());
        };
        let Some(nr_stderr) = nr.stderr.take() else {
            let _ = nr.kill();
            let _ = nr.wait();
            let _ = std::fs::remove_dir_all(&dir);
            return Err("cannot read nrsc5 diagnostics".into());
        };

        let playlist = dir.join("live.m3u8");
        let mut ffmpeg = match no_console(Command::new("ffmpeg"))
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "s16le",
                "-ar",
                "44100",
                "-ac",
                "2",
                "-i",
                "pipe:0",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-f",
                "hls",
                "-hls_time",
                "2",
                "-hls_list_size",
                &radio_buffer_list_size().to_string(),
                "-hls_flags",
                "delete_segments+append_list+omit_endlist",
                "-hls_segment_filename",
                dir.join("seg%03d.ts").to_string_lossy().as_ref(),
                playlist.to_string_lossy().as_ref(),
            ])
            .stdin(Stdio::from(nr_stdout))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = nr.kill();
                let _ = nr.wait();
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("failed to start ffmpeg HLS remux: {e}"));
            }
        };

        // Whisper STT captions (same daemon as the analog session).
        let caption_path = if radio_stt_wanted() {
            spawn_radio_stt_recorder(&dir, lang);
            Some(dir.join("st.vtt"))
        } else {
            None
        };

        // HD sync costs ~2–8 s (OFDM lock) — 20 s cap. Without HD signal the
        // error mirrors the analog wording so the UI handles both alike.
        let deadline = now_ms() + 20_000;
        let mut locked = false;
        while now_ms() < deadline {
            if playlist.exists()
                && std::fs::metadata(&playlist)
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            {
                locked = true;
                break;
            }
            match ffmpeg.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => std::thread::sleep(Duration::from_millis(250)),
            }
        }
        if !locked {
            let _ = ffmpeg.kill();
            let _ = ffmpeg.wait();
            let _ = nr.kill();
            let _ = nr.wait();
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!(
                "no HD signal from FM {freq} — the station may be analog-only (or the dongle is busy)",
                freq = frequency_khz as f64 / 1000.0
            ));
        }

        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child: ffmpeg,
                secondary: Some(nr),
                pgid: Some(nr_pgid),
                native_tuner: None,
                adapter: None,
                linked_live: None,
                muxer: None,
                ride_live: None,
                dvr_schedule_id: None,
                dvr_end_ms: 0,
                file_path: playlist,
                kind: "radio-live",
                title: name.to_string(),
                channel: format!("FM {:.1} HD{}", frequency_khz as f64 / 1000.0, program + 1),
                started_at_ms,
                caption_path,
                format: CaptureFormat::default(),
            },
        );

        // Metadata reader (shared with the HD record path): SIS/PSD now-
        // playing fields as radio://meta events for the dial + toasts.
        if let Some(app) = app {
            spawn_radio_meta_reader(app, &id, nr_stderr);
            // Album art watcher: nrsc5 dumps AAS LOT files (jpeg/png) into
            // the session's aas dir; emit the newest as a radio://meta art
            // event (parity with tune-radio-serve.sh's /art.jpg). Exits when
            // the session leaves the registry (teardown removed it).
            let art_app = app.clone();
            let art_id = id.clone();
            let art_dir = aas_dir.clone();
            let _ = std::thread::Builder::new()
                .name("radio-hd-art".into())
                .spawn(move || {
                    let mut last: Option<String> = None;
                    loop {
                        std::thread::sleep(Duration::from_millis(3000));
                        if sessions().sessions.lock().unwrap().get(&art_id).is_none() {
                            return;
                        }
                        let newest = std::fs::read_dir(&art_dir)
                            .ok()
                            .map(|rd| {
                                rd.filter_map(|e| e.ok())
                                    .map(|e| e.path())
                                    .filter(|p| {
                                        matches!(
                                            p.extension().and_then(|x| x.to_str()),
                                            Some("jpg") | Some("jpeg") | Some("png")
                                        )
                                    })
                                    .filter_map(|p| std::fs::metadata(&p).ok().map(|m| (p, m)))
                                    .filter(|(_, m)| m.len() > 200)
                                    .max_by_key(|(_, m)| m.modified().ok())
                            })
                            .and_then(|x| x);
                        let Some((path, _)) = newest else { continue };
                        let name = path
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                            .unwrap_or_default();
                        if last.as_deref() == Some(name.as_str()) {
                            continue;
                        }
                        last = Some(name);
                        let payload = serde_json::json!({
                            "session_id": art_id,
                            "field": "art",
                            "value": path.to_string_lossy(),
                        });
                        if let Err(err) = art_app.emit("radio://meta", payload) {
                            eprintln!("[media] emit radio://meta (art) failed: {err}");
                        }
                    }
                });
        }

        // Self-clean watcher — same contract as the analog session's.
        std::thread::Builder::new()
            .name("radio-hd-watch".into())
            .spawn(move || {
                let mut stale_ticks = 0u32;
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let mut sessions = sessions().sessions.lock().unwrap();
                    let Some(s) = sessions.get_mut(&watch_id) else {
                        return;
                    };
                    let exited = matches!(s.child.try_wait(), Ok(Some(_)) | Err(_));
                    let stale = !playlist_fresh(&s.file_path, s.started_at_ms, now_ms());
                    if !exited && !stale {
                        stale_ticks = 0;
                        continue;
                    }
                    if !exited {
                        stale_ticks += 1;
                        if !watcher_should_reap(exited, stale, stale_ticks) {
                            continue;
                        }
                    }
                    if let Some(pgid) = s.pgid {
                        let _ = Command::new("kill")
                            .args(["-KILL", &format!("-{pgid}")])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                    if let Some(nr) = s.secondary.as_mut() {
                        let _ = nr.kill();
                        let _ = nr.wait();
                    }
                    let dir = s.file_path.parent().map(PathBuf::from);
                    sessions.remove(&watch_id);
                    drop(sessions);
                    if let Some(dir) = dir {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                    return;
                }
            })
            .ok();

        Ok(id)
    }

    /// OTA radio capture (RTL-SDR): rtl_fm → ffmpeg → indexed mp4 in the
    /// recordings library (kind 'radio', same as internet-radio captures).
    /// No time bound — the user stops it via `media_stop`.
    pub fn start_radio_ota_recording(
        &self,
        store: &Arc<Store>,
        app: Option<&AppHandle>,
        frequency_khz: i64,
        name: &str,
    ) -> Result<String, String> {
        let id = self.fresh_id();
        let dir = current_recording_dir(app.ok_or("no app handle for the recording dir")?);
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create recording dir: {e}"))?;
        let file_path = dir.join(format!("{}_{}.mp4", sanitize(name), now_ms()));

        // Same single-dongle rule as live: clear leftovers, then refuse to
        // record over an active listen (or a second recording).
        Self::reap_orphaned_media_processes();
        if let Some((_, owner)) = self.rtl_dongle_session() {
            return Err(format!(
                "the tuner is busy with '{owner}' — stop it before recording"
            ));
        }
        let (rtl_cmd, rtl_args) = rtl_fm_command(frequency_khz);
        let mut rtl = tool_command(&rtl_cmd)
            .args(&rtl_args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("cannot run rtl_fm (install the rtl-sdr package): {e}"))?;
        let Some(rtl_stdout) = rtl.stdout.take() else {
            let _ = rtl.kill();
            return Err("cannot read rtl_fm output".into());
        };
        let mut ffmpeg = match no_console(Command::new("ffmpeg"))
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "s16le",
                "-ar",
                "32000",
                "-ac",
                "1",
                "-i",
                "pipe:0",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
            ])
            .arg(&file_path)
            .stdin(Stdio::from(rtl_stdout))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = rtl.kill();
                let _ = rtl.wait();
                return Err(format!("failed to start ffmpeg capture: {e}"));
            }
        };
        // Bail out fast when the frequency is dead (ffmpeg flushes and exits
        // once rtl_fm produces nothing usable) — never index a 0-byte file.
        std::thread::sleep(Duration::from_millis(4000));
        if let Ok(Some(_)) = ffmpeg.try_wait() {
            let _ = rtl.kill();
            let _ = rtl.wait();
            let _ = std::fs::remove_file(&file_path);
            return Err(format!(
                "no audio from FM {freq} — nothing to record",
                freq = frequency_khz as f64 / 1000.0
            ));
        }

        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child: ffmpeg,
                secondary: Some(rtl),
                pgid: None,
                native_tuner: None,
                adapter: None,
                linked_live: None,
                muxer: None,
                ride_live: None,
                dvr_schedule_id: None,
                dvr_end_ms: 0,
                file_path,
                kind: "radio",
                title: name.to_string(),
                channel: format!("FM {:.1}", frequency_khz as f64 / 1000.0),
                started_at_ms,
                caption_path: None,
                format: CaptureFormat::default(),
            },
        );
        // Anchor this capture's now-playing timeline (see write_anchor).
        if let Some(path) = session_capture_path(&id) {
            crate::music_library::write_anchor(&path, started_at_ms);
        }

        // Standard capture watcher: index into the recordings library and
        // notify the webview when the capture ends (same as internet radio).
        let store = Arc::clone(store);
        let emit_app = app.cloned();
        std::thread::Builder::new()
            .name("radio-ota-record-watch".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(500));
                let mut sessions = sessions().sessions.lock().unwrap();
                let Some(s) = sessions.get_mut(&watch_id) else {
                    return; // stopped + indexed by media_stop already
                };
                match s.child.try_wait() {
                    Ok(None) => continue,
                    outcome => {
                        if let Some(mut rtl) = s.secondary.take() {
                            let _ = rtl.kill();
                            let _ = rtl.wait();
                        }
                        let exit = match &outcome {
                            Ok(Some(st)) => exit_summary(st),
                            _ => "exit status unavailable".to_string(),
                        };
                        let success = matches!(outcome, Ok(Some(st)) if st.success());
                        let size = std::fs::metadata(&s.file_path)
                            .map(|m| m.len() as i64)
                            .unwrap_or(0);
                        let duration = (now_ms() - s.started_at_ms) / 1000;
                        let started_iso = iso_from_ms(s.started_at_ms);
                        let _ = store.recordings_upsert(
                            &s.file_path.to_string_lossy(),
                            "radio",
                            Some(&s.title),
                            Some(&s.channel),
                            &started_iso,
                            duration,
                            size,
                            "radio",
                        );
                        // Same rule as IPTV: a radio capture can end on a
                        // dropped stream, and the row must say so.
                        let radio_reason = if success && size > 0 {
                            None
                        } else {
                            let base = capture_error_excerpt(&s.file_path).unwrap_or_else(|| {
                                if size == 0 {
                                    "capture produced no data".to_string()
                                } else {
                                    "ffmpeg exited with an error".to_string()
                                }
                            });
                            Some(format!("{base} ({exit})"))
                        };
                        eprintln!(
                            "[media] radio capture “{}” ({}) ended: {exit} — {size} bytes, {duration}s{}",
                            s.title,
                            s.channel,
                            if radio_reason.is_some() {
                                " [failed]"
                            } else {
                                ""
                            }
                        );
                        let _ = store.recordings_mark_status(
                            &s.file_path.to_string_lossy(),
                            if radio_reason.is_none() {
                                "completed"
                            } else {
                                "failed"
                            },
                            radio_reason.as_deref(),
                        );
                        let event = SessionFinishedEvent {
                            session_id: watch_id.clone(),
                            kind: "radio".into(),
                            title: s.title.clone(),
                            channel: s.channel.clone(),
                            file_path: s.file_path.to_string_lossy().into_owned(),
                            started_at: started_iso.clone(),
                            file_name: s
                                .file_path
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned()),
                            size_bytes: size,
                            duration_seconds: duration,
                            success,
                            error: radio_reason.clone(),
                        };
                        // Transcript on success, post-mortem on failure —
                        // the same rule as every other capture watcher.
                        if radio_reason.is_some() {
                            crate::failure_analysis::spawn_capture_failure(
                                s.file_path.clone(),
                                "capture",
                                s.title.clone(),
                                Some(s.channel.clone()),
                                radio_reason.clone(),
                                emit_app.clone(),
                            );
                        } else if size > 0 {
                            spawn_recording_transcribe(&s.file_path.clone());
                        }
                        sessions.remove(&watch_id);
                        drop(sessions);
                        if let Some(app) = &emit_app {
                            emit_session_finished(app, &event);
                        }
                        return;
                    }
                }
            })
            .ok();

        Ok(id)
    }
    /// HD Radio capture (RTL-SDR): nrsc5 → ffmpeg → indexed mp4 in the
    /// recordings library. Mirrors start_radio_ota_recording with the
    /// digital demod: 8 s liveness budget (OFDM sync) and the HD label on
    /// the session so the header/library show which subchannel was saved.
    pub fn start_radio_ota_hd_recording(
        &self,
        store: &Arc<Store>,
        app: Option<&AppHandle>,
        frequency_khz: i64,
        program: i64,
        name: &str,
    ) -> Result<String, String> {
        let id = self.fresh_id();
        let dir = current_recording_dir(app.ok_or("no app handle for the recording dir")?);
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create recording dir: {e}"))?;
        let file_path = dir.join(format!("{}_{}.mp4", sanitize(name), now_ms()));

        Self::reap_orphaned_media_processes();
        if let Some((_, owner)) = self.rtl_dongle_session() {
            return Err(format!(
                "the tuner is busy with '{owner}' — stop it before recording"
            ));
        }
        let mut nr_cmd = no_console(tool_command("nrsc5"));
        nr_cmd
            .args([
                "-g",
                "40",
                "-o",
                "-",
                "-t",
                "raw",
                &format!("{}", frequency_khz as f64 / 1000.0),
                &program.to_string(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            // stderr carries the SIS/PSD now-playing feed — piped so the
            // shared meta reader can turn it into radio://meta events.
            .stderr(Stdio::piped());
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                nr_cmd.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let mut nr = match nr_cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_file(&file_path);
                return Err(format!("cannot run nrsc5 (install it for HD Radio): {e}"));
            }
        };
        let Some(nr_stdout) = nr.stdout.take() else {
            let _ = nr.kill();
            let _ = nr.wait();
            let _ = std::fs::remove_file(&file_path);
            return Err("cannot read nrsc5 output".into());
        };
        let Some(nr_stderr) = nr.stderr.take() else {
            let _ = nr.kill();
            let _ = nr.wait();
            let _ = std::fs::remove_file(&file_path);
            return Err("cannot read nrsc5 diagnostics".into());
        };
        let mut ffmpeg = match no_console(Command::new("ffmpeg"))
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "s16le",
                "-ar",
                "44100",
                "-ac",
                "2",
                "-i",
                "pipe:0",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
            ])
            .arg(&file_path)
            .stdin(Stdio::from(nr_stdout))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = nr.kill();
                let _ = nr.wait();
                let _ = std::fs::remove_file(&file_path);
                return Err(format!("failed to start ffmpeg capture: {e}"));
            }
        };
        // HD needs the OFDM sync (~2–8 s); ffmpeg exits on EOF when nrsc5
        // produces nothing decodable — never index a 0-byte file.
        std::thread::sleep(Duration::from_millis(8000));
        if let Ok(Some(_)) = ffmpeg.try_wait() {
            let _ = nr.kill();
            let _ = nr.wait();
            let _ = std::fs::remove_file(&file_path);
            return Err(format!(
                "no HD signal from FM {freq} — the station may be analog-only",
                freq = frequency_khz as f64 / 1000.0
            ));
        }

        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child: ffmpeg,
                secondary: Some(nr),
                pgid: None,
                native_tuner: None,
                adapter: None,
                linked_live: None,
                muxer: None,
                ride_live: None,
                dvr_schedule_id: None,
                dvr_end_ms: 0,
                file_path,
                kind: "radio",
                title: name.to_string(),
                channel: format!("FM {:.1} HD{}", frequency_khz as f64 / 1000.0, program + 1),
                started_at_ms,
                caption_path: None,
                format: CaptureFormat::default(),
            },
        );
        // HD records are cut into songs exactly like the analog path's
        // (whose metadata is empty): anchor the timeline at t=0.
        if let Some(path) = session_capture_path(&id) {
            crate::music_library::write_anchor(&path, started_at_ms);
        }

        // Now-playing metadata for recordings too: a capture that outlives
        // the radio page still updates toasts (and any future OS notify)
        // instead of going metadata-dark the moment the user walks away.
        if let Some(app) = app {
            spawn_radio_meta_reader(app, &id, nr_stderr);
        }

        // Same capture watcher as analog: index into the library + notify.

        let store = Arc::clone(store);
        let emit_app = app.cloned();
        std::thread::Builder::new()
            .name("radio-hd-record-watch".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(500));
                let mut sessions = sessions().sessions.lock().unwrap();
                let Some(s) = sessions.get_mut(&watch_id) else {
                    return;
                };
                match s.child.try_wait() {
                    Ok(None) => continue,
                    outcome => {
                        if let Some(mut nr) = s.secondary.take() {
                            let _ = nr.kill();
                            let _ = nr.wait();
                        }
                        let exit = match &outcome {
                            Ok(Some(st)) => exit_summary(st),
                            _ => "exit status unavailable".to_string(),
                        };
                        let success = matches!(outcome, Ok(Some(st)) if st.success());
                        let size = std::fs::metadata(&s.file_path)
                            .map(|m| m.len() as i64)
                            .unwrap_or(0);
                        let duration = (now_ms() - s.started_at_ms) / 1000;
                        let started_iso = iso_from_ms(s.started_at_ms);
                        let _ = store.recordings_upsert(
                            &s.file_path.to_string_lossy(),
                            "radio",
                            Some(&s.title),
                            Some(&s.channel),
                            &started_iso,
                            duration,
                            size,
                            "radio",
                        );
                        // Same rule as IPTV: a radio capture can end on a
                        // dropped stream, and the row must say so.
                        let radio_reason = if success && size > 0 {
                            None
                        } else {
                            let base = capture_error_excerpt(&s.file_path).unwrap_or_else(|| {
                                if size == 0 {
                                    "capture produced no data".to_string()
                                } else {
                                    "ffmpeg exited with an error".to_string()
                                }
                            });
                            Some(format!("{base} ({exit})"))
                        };
                        eprintln!(
                            "[media] radio capture “{}” ({}) ended: {exit} — {size} bytes, {duration}s{}",
                            s.title,
                            s.channel,
                            if radio_reason.is_some() {
                                " [failed]"
                            } else {
                                ""
                            }
                        );
                        let _ = store.recordings_mark_status(
                            &s.file_path.to_string_lossy(),
                            if radio_reason.is_none() {
                                "completed"
                            } else {
                                "failed"
                            },
                            radio_reason.as_deref(),
                        );
                        let event = SessionFinishedEvent {
                            session_id: watch_id.clone(),
                            kind: "radio".into(),
                            title: s.title.clone(),
                            channel: s.channel.clone(),
                            file_path: s.file_path.to_string_lossy().into_owned(),
                            started_at: started_iso.clone(),
                            file_name: s
                                .file_path
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned()),
                            size_bytes: size,
                            duration_seconds: duration,
                            success,
                            error: radio_reason.clone(),
                        };
                        // Transcript on success, post-mortem on failure —
                        // the same rule as every other capture watcher.
                        if radio_reason.is_some() {
                            crate::failure_analysis::spawn_capture_failure(
                                s.file_path.clone(),
                                "capture",
                                s.title.clone(),
                                Some(s.channel.clone()),
                                radio_reason.clone(),
                                emit_app.clone(),
                            );
                        } else if size > 0 {
                            spawn_recording_transcribe(&s.file_path.clone());
                        }
                        sessions.remove(&watch_id);
                        drop(sessions);
                        if let Some(app) = &emit_app {
                            emit_session_finished(app, &event);
                        }
                        return;
                    }
                }
            })
            .ok();

        Ok(id)
    }

    /// Radio record-while-listening: capture an ALREADY RUNNING "radio-live"
    /// session's on-disk HLS with `-c copy` (zero extra CPU, no dongle)
    /// into the recordings library — the analog twin of start_ota_record.
    ///
    /// Unlike the TV DVR capture this rider does NOT own its session: with
    /// `ride_live` set instead of `linked_live`, stopping the capture keeps
    /// the listen playing, and the live session's teardown politely
    /// finalizes its riders (see stop). `label` names the file and library
    /// row — the now-playing "Artist - Song" from the bar.
    pub fn start_radio_ota_capture(
        &self,
        store: &Arc<Store>,
        app: &AppHandle,
        live_session_id: &str,
        label: &str,
    ) -> Result<String, String> {
        let (playlist_path, channel) = {
            let sessions = self.sessions.lock().unwrap();
            match sessions.get(live_session_id) {
                Some(s) if s.kind == "radio-live" => (s.file_path.clone(), s.channel.clone()),
                Some(_) => {
                    return Err("that session is not a radio live session".into());
                }
                None => {
                    return Err("live session not found — is the listen still running?".into());
                }
            }
        };
        // One rider per live session: a second would produce twin files.
        {
            let sessions = self.sessions.lock().unwrap();
            if sessions
                .iter()
                .any(|(_, r)| r.ride_live.as_deref() == Some(live_session_id))
            {
                // A tile-flow capture holds the dongle and blocks respawns —
                // the live session it would ride cannot exist then, but be
                // explicit. (Internet-radio captures also use kind "radio"
                // with no links — they must NOT trip this check.)
                return Err("this stream already has a recording running".into());
            }
        }
        let rec_id = self.spawn_session(
            store,
            current_recording_dir(app),
            Some(app.clone()),
            "radio",
            label,
            &channel,
            &playlist_path.to_string_lossy(),
            "m4a",
            vec![
                "-c".into(),
                "copy".into(),
                // The HLS segments carry ADTS AAC; the m4a (ipod) muxer needs ASC.
                "-bsf:a".into(),
                "aac_adtstoasc".into(),
                "-movflags".into(),
                "+frag_keyframe+empty_moov+default_base_moof".into(),
            ],
            None,
        )?;
        if let Some(s) = self.sessions.lock().unwrap().get_mut(&rec_id) {
            s.ride_live = Some(live_session_id.to_string());
        }
        eprintln!(
            "[media] radio ride-capture '{label}' from live session {live_session_id} → {rec_id}"
        );
        Ok(rec_id)
    }

    /// Speech-to-text for STREAMING radio (internet stations): a headless
    /// ffmpeg HLS capture of the station URL — no dongle, no playback
    /// piping (the webview's <audio> plays its own fetch) — shaped exactly
    /// like a radio-live session dir so the embedded whisper daemon and the
    /// caption plumbing work unchanged. The webview plays the real audio;
    /// this capture only feeds STT, which is why the ST toggle is opt-in
    /// (a second stream fetch is bandwidth, and the whisper model is a
    /// ~400 MB resident process the OTA sessions already carry).
    ///
    /// One at a time: a new start retargets the captions by stopping the
    /// previous "radio-stt" session. Enabled only when radio_stt_wanted —
    /// otherwise the command errors with the env flip spelled out.
    pub fn start_radio_stream_stt(
        &self,
        store: &Arc<Store>,
        session_root: &Path,
        stream_url: &str,
        station_name: &str,
        lang: Option<&str>,
    ) -> Result<String, String> {
        if !radio_stt_wanted() {
            return Err("radio speech-to-text is off (THEDOREY_RADIO_STT=0)".to_string());
        }
        if stream_url.trim().is_empty() {
            return Err("the station has no stream URL to caption".into());
        }
        // Retarget: the previous ST session (there is at most one) ends.
        let prev: Option<String> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .iter()
                .find(|(_, s)| s.kind == "radio-stt")
                .map(|(pid, _)| pid.clone())
        };
        if let Some(pid) = prev {
            let _ = self.stop(store, None, &pid);
        }

        let id = self.fresh_id();
        let dir = session_root.join(format!("radio-stt-{id}"));
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create radio STT dir: {e}"))?;
        let playlist = dir.join("live.m3u8");
        // Same arg shape as the radio-live remux, reader replaced by the
        // station URL, and always AAC so the .ts segments are whisper-
        // decodable whatever the source codec (MP3, AAC, …). `-vn` drops
        // streams that carry album-art pseudo-video.
        let mut ffmpeg = match no_console(Command::new("ffmpeg"))
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                stream_url,
                "-vn",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-f",
                "hls",
                "-hls_time",
                "2",
                "-hls_list_size",
                "12",
                "-hls_flags",
                "delete_segments+append_list+omit_endlist",
                "-hls_segment_filename",
                dir.join("seg%03d.ts").to_string_lossy().as_ref(),
                playlist.to_string_lossy().as_ref(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("failed to start ffmpeg STT capture: {e}"));
            }
        };

        // Readiness: first audio lands within ~10 s of a healthy stream;
        // a dead URL only shows up as ffmpeg exiting early.
        let deadline = now_ms() + 10_000;
        let mut alive = false;
        while now_ms() < deadline {
            if playlist.exists()
                && std::fs::metadata(&playlist)
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            {
                alive = true;
                break;
            }
            match ffmpeg.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => std::thread::sleep(Duration::from_millis(250)),
            }
        }
        if !alive {
            let _ = ffmpeg.kill();
            let _ = ffmpeg.wait();
            let _ = std::fs::remove_dir_all(&dir);
            return Err("the station stream never delivered audio — check the URL".into());
        }

        // The whisper daemon watches the session's closed segments and
        // grows st.vtt (idempotent with stop()'s teardown: it ends when
        // live.m3u8 disappears).
        let caption_path = if radio_stt_wanted() {
            spawn_radio_stt_recorder(&dir, lang);
            Some(dir.join("st.vtt"))
        } else {
            None
        };

        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child: ffmpeg,
                secondary: None,
                pgid: None,
                native_tuner: None,
                adapter: None,
                linked_live: None,
                muxer: None,
                ride_live: None,
                dvr_schedule_id: None,
                dvr_end_ms: 0,
                file_path: playlist,
                kind: "radio-stt",
                title: station_name.to_string(),
                channel: "STT".to_string(),
                started_at_ms,
                caption_path,
                format: CaptureFormat::default(),
            },
        );

        // Self-clean when the capture dies on its own (station went dark,
        // dead URL) — and when the output stalls while the ffmpeg still
        // lives (a wedged TCP read): same stale contract as radio-live.
        std::thread::Builder::new()
            .name("radio-stt-capture-watch".into())
            .spawn(move || {
                let mut stale_ticks = 0u32;
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let cleaned = {
                        let mut sessions = sessions().sessions.lock().unwrap();
                        let Some(s) = sessions.get_mut(&watch_id) else {
                            return; // user-stop already cleaned up
                        };
                        let exited = matches!(s.child.try_wait(), Ok(Some(_)) | Err(_));
                        let stale = !playlist_fresh(&s.file_path, s.started_at_ms, now_ms());
                        if !exited && !stale {
                            stale_ticks = 0;
                            continue;
                        }
                        if !exited {
                            stale_ticks += 1;
                            if !watcher_should_reap(exited, stale, stale_ticks) {
                                continue;
                            }
                        }
                        let _ = s.child.kill();
                        let dir = s.file_path.parent().map(PathBuf::from);
                        sessions.remove(&watch_id);
                        dir
                    };
                    if let Some(dir) = cleaned {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                    return;
                }
            })
            .ok();

        eprintln!("[media] radio STT capture '{station_name}' ({stream_url}) → {id}");
        Ok(id)
    }

    /// Timeshift for STREAMING radio (internet stations): the same headless
    /// ffmpeg HLS capture shape as radio-stt MINUS the whisper daemon — the
    /// session is purely the pause/rewind buffer. The webview abandons its
    /// direct stream fetch and rides THIS session's live.m3u8 via hls.js
    /// (same mechanics as the OTA tuner's element), so pause stops the
    /// playback clock while the on-disk rolling window (radio_buffer_list_size
    /// entries, default 30 min of pause/rewind) keeps growing on its own.
    /// Seek-back lands inside the hls window; catch-up-to-live is the
    /// buffered-end join. One at a time: a new start retargets the buffer
    /// by stopping the previous "radio-ts" session.
    pub fn start_radio_stream_ts(
        &self,
        store: &Arc<Store>,
        session_root: &Path,
        stream_url: &str,
        station_name: &str,
    ) -> Result<String, String> {
        self.start_stream_ts(store, session_root, stream_url, station_name, false, false)
    }

    /// Live IPTV video through the shell: the audio is re-encoded to
    /// 2-channel AAC, and the video is COPIED unless the caller says the
    /// browser cannot decode the source's video codec.
    ///
    /// Browsers cannot decode AC-3/E-AC-3 through MSE, so a channel like
    /// Cinemax played picture with no sound straight from the CDN; hls.js on
    /// this session's playlist plays it. An MPEG-2/MPEG-4 feed is the mirror
    /// image: hls.js IGNORES the unsupported video PID, so the channel played
    /// audio over a black screen (or nothing at all, when the audio was AC-3
    /// too). `transcode_video` re-encodes that video to H.264 — the web layer
    /// sets it once it has seen video disappear from the parsed stream.
    pub fn start_iptv_stream_ts(
        &self,
        store: &Arc<Store>,
        session_root: &Path,
        stream_url: &str,
        channel_name: &str,
        transcode_video: bool,
    ) -> Result<String, String> {
        self.start_stream_ts(store, session_root, stream_url, channel_name, true, transcode_video)
    }

    fn start_stream_ts(
        &self,
        store: &Arc<Store>,
        session_root: &Path,
        stream_url: &str,
        station_name: &str,
        video: bool,
        transcode_video: bool,
    ) -> Result<String, String> {
        if stream_url.trim().is_empty() {
            return Err("the station has no stream URL to buffer".into());
        }
        let prev: Option<String> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .iter()
                .find(|(_, s)| s.kind == "radio-ts")
                .map(|(pid, _)| pid.clone())
        };
        if let Some(pid) = prev {
            let _ = self.stop(store, None, &pid);
        }

        let id = self.fresh_id();
        let dir = session_root.join(format!("radio-ts-{id}"));
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create radio TS dir: {e}"))?;
        let playlist = dir.join("live.m3u8");
        // Same arg shape as the radio-live remux (same window knob), reader
        // replaced by the station URL, always AAC, `-vn` drops album-art
        // pseudo-video. No whisper: unlike radio-stt this runs UNCONDITIONALLY
        // with the listen (bandwidth: a second stream fetch of the station —
        // the price of a maintained buffer; CPU is ffmpeg copy+reencode at
        // audio rates).
        let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-y"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        if video {
            args.extend(network_input_args(stream_url).into_iter().map(String::from));
        }
        args.push("-i".into());
        args.push(stream_url.to_string());
        let hw = if transcode_video { ota_live_hw_encoder() } else { None };
        args.extend(iptv_stream_codec_args(video, transcode_video, hw.as_ref()));
        args.extend(
            [
                "-f",
                "hls",
                "-hls_time",
                "2",
                "-hls_list_size",
                &radio_buffer_list_size().to_string(),
                "-hls_flags",
                "delete_segments+append_list+omit_endlist",
                "-hls_segment_filename",
                dir.join("seg%03d.ts").to_string_lossy().as_ref(),
                playlist.to_string_lossy().as_ref(),
            ]
            .iter()
            .map(|s| s.to_string()),
        );
        // t=0 of THIS buffer's audio. Readiness below waits a few seconds for
        // the first segment, and the music library maps the station's
        // wall-clock song changes onto these segments — so the anchor has to
        // be the instant ffmpeg started, never the instant it was ready.
        let spawn_ms = now_ms();
        let mut ffmpeg = match no_console(Command::new("ffmpeg"))
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("failed to start ffmpeg timeshift capture: {e}"));
            }
        };

        // Readiness: identical to the STT capture (first audio within ~10 s).
        let deadline = now_ms() + 10_000;
        let mut alive = false;
        while now_ms() < deadline {
            if playlist.exists()
                && std::fs::metadata(&playlist)
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            {
                alive = true;
                break;
            }
            match ffmpeg.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => std::thread::sleep(Duration::from_millis(250)),
            }
        }
        if !alive {
            let _ = ffmpeg.kill();
            let _ = ffmpeg.wait();
            let _ = std::fs::remove_dir_all(&dir);
            return Err("the station stream never delivered audio — check the URL".into());
        }

        let started_at_ms = now_ms();
        let watch_id = id.clone();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            MediaSession {
                child: ffmpeg,
                secondary: None,
                pgid: None,
                native_tuner: None,
                adapter: None,
                linked_live: None,
                muxer: None,
                ride_live: None,
                dvr_schedule_id: None,
                dvr_end_ms: 0,
                file_path: playlist,
                kind: "radio-ts",
                title: station_name.to_string(),
                channel: "TS".to_string(),
                started_at_ms,
                caption_path: None,
                format: CaptureFormat::default(),
            },
        );

        // A streaming-radio listen fills the music library with nothing left
        // behind: the station's ICY metadata is polled beside this buffer and
        // every song that closes is cut out of these segments. The buffer is
        // the pause/rewind window (deleted with the session), so it is never
        // offered as a recording — only the songs survive. IPTV uses the same
        // session shape and has no now-playing metadata to cut by.
        if !video {
            crate::music_library::spawn_listen_songs(
                Arc::clone(store),
                dir.clone(),
                id.clone(),
                stream_url.to_string(),
                station_name.to_string(),
                spawn_ms,
            );
        }

        // Self-clean: same stale contract as radio-stt (station gone dark,
        // wedged TCP read).
        std::thread::Builder::new()
            .name("radio-ts-capture-watch".into())
            .spawn(move || {
                let mut stale_ticks = 0u32;
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let cleaned = {
                        let mut sessions = sessions().sessions.lock().unwrap();
                        let Some(s) = sessions.get_mut(&watch_id) else {
                            return;
                        };
                        let exited = matches!(s.child.try_wait(), Ok(Some(_)) | Err(_));
                        let stale = !playlist_fresh(&s.file_path, s.started_at_ms, now_ms());
                        if !exited && !stale {
                            stale_ticks = 0;
                            continue;
                        }
                        if !exited {
                            stale_ticks += 1;
                            if !watcher_should_reap(exited, stale, stale_ticks) {
                                continue;
                            }
                        }
                        let dir_path = s.file_path.parent().map(|p| p.to_path_buf());
                        let _ = s.child.kill();
                        let _ = s.child.wait();
                        sessions.remove(&watch_id);
                        dir_path
                    };
                    if let Some(dir) = cleaned {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                    return;
                }
            })
            .ok();

        eprintln!("[media] radio timeshift '{station_name}' ({stream_url}) → {id}");
        Ok(id)
    }
}

/// SIGINT so ffmpeg writes its trailer, then escalate.
#[cfg(not(windows))]
fn polite_stop(child: &mut Child) {
    let pid = child.id();
    let _ = Command::new("kill")
        .args(["-INT", &pid.to_string()])
        .status();
    for _ in 0..50 {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// The ffmpeg video args for the OTA live HLS remux — shared by
/// start_tuner_live's step 5 and respawn_live_ffmpeg so a watchdog rebuild
/// uses byte-identical args to the original spawn.
///
/// Default: H.264 transcode. ATSC video is MPEG-2 and no browser can decode
/// MPEG-2 through MSE — the LAN gateway serves this same session dir to
/// browsers on the network, where hls.js plays audio only (bench-observed
/// 2026-10-05: "live OTA TV never plays" via /__lan/asset/…). The desktop
/// webview is the exception (GStreamer decodes MPEG-2), which is why the
/// legacy `-c:v copy` default ever worked locally at zero CPU.
/// THEDOREY_OTA_TRANSCODE=0 restores that copy path for desktop-only setups.
// -------------------------------------------------------------------------
// Whisper speech-to-text for OTA radio — live session captions (the radio
// page's ST strip) and batch recording transcripts. Radio carries no
// broadcast CC, so captions are always machine-made and labeled "ST".
//
// The daemon itself is RADIO_STT_PY, embedded via include_str! and written
// into the session dir at spawn (tauri.conf.json bundles NO external
// resources; the deb stays package-shaped). THEDOREY_WHISPER_VENV points
// at a faster-whisper venv; absent → the first system interpreter that
// actually runs (script then exits quietly when faster_whisper is missing
// — no spin, no spam). No working interpreter at all (Windows without
// real python: the Store/winget alias stub spawns but only flashes a
// console) → the ST daemon skips entirely.
// -------------------------------------------------------------------------

const RADIO_STT_PY: &str = include_str!("radio_stt.py");

/// Budget for one capture through the remote speech-to-text host. Generous on
/// purpose: a 2 h film is ~90 s of upload and ~7 min of GPU on the box that
/// runs the model, but a busy GPU can queue behind something else and the
/// alternative to waiting is transcribing the same capture twice.
const STT_REMOTE_BATCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120 * 60);

/// Windows: the desktop shell is a GUI process, so every console child
/// (python, ffmpeg, ccextractor) flashes a terminal window unless
/// CREATE_NO_WINDOW is set — the same flag tauri-plugin-shell applies to
/// its own spawns for exactly this reason. No-op elsewhere.
#[cfg(windows)]
pub(crate) fn no_console(mut cmd: Command) -> Command {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(not(windows))]
pub(crate) fn no_console(cmd: Command) -> Command {
    cmd
}

/// Lower a child's scheduling priority: `nice 15` on Unix, the IDLE priority
/// class on Windows.
///
/// About's whisper settings. Both reach a child through its environment at
/// every spawn; the DEVICE is also written into this process, because the live
/// caption daemon and the resident push-to-talk worker never pass through
/// `unattended` and read the variable themselves.
pub const STT_THREADS_ENV: &str = "THEDOREY_STT_THREADS";
pub const STT_DEVICE_ENV: &str = "THEDOREY_STT_DEVICE";
/// "Not chosen" for the thread count; 0 is a legal answer (ctranslate2 decides).
static STT_THREADS_CHOICE: std::sync::atomic::AtomicI64 =
    std::sync::atomic::AtomicI64::new(NO_LEASE_CHOICE);
/// 0 = not chosen, 1 = auto, 2 = cpu, 3 = cuda.
static STT_DEVICE_CHOICE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
/// A deployment's own value, restored when About clears the choice: an env var
/// is the operator's, not the app's to delete.
static STT_DEVICE_ENV_ORIG: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

/// Half the machine — the number the old hardcoded spawn applied.
pub fn default_stt_threads() -> i64 {
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    (cores as i64 / 2).max(1)
}

pub const STT_THREADS_MAX: i64 = 64;

/// Threads an unattended whisper may use: About > env > half the machine.
pub fn stt_threads() -> i64 {
    match STT_THREADS_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        NO_LEASE_CHOICE => std::env::var(STT_THREADS_ENV)
            .ok()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|n| *n >= 0)
            .unwrap_or_else(default_stt_threads),
        value => value,
    }
}

/// Whether the DEPLOYMENT pinned the device, as opposed to the app writing the
/// variable itself when About saved a choice. `STT_DEVICE_ENV_ORIG` is captured
/// before that first write, so this stays false for a box nobody configured —
/// otherwise the row would claim a deployment bound it set by hand.
pub fn stt_device_from_deployment() -> bool {
    STT_DEVICE_ENV_ORIG
        .get_or_init(|| std::env::var(STT_DEVICE_ENV).ok())
        .is_some()
}

/// `auto` | `cpu` | `cuda`, in force now: About > env > auto.
pub fn stt_device() -> String {
    match STT_DEVICE_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        1 => "auto".into(),
        2 => "cpu".into(),
        3 => "cuda".into(),
        _ => std::env::var(STT_DEVICE_ENV)
            .ok()
            .map(|v| v.trim().to_ascii_lowercase())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "auto".into()),
    }
}

/// Apply About's whisper settings (None clears each). An unknown device is
/// REFUSED: pinning something this app never tried is a silent CPU-only box.
pub fn set_stt_settings(device: Option<String>, threads: Option<i64>) -> Result<(), String> {
    let device = match device.map(|d| d.trim().to_ascii_lowercase()).filter(|d| !d.is_empty()) {
        Some(d) if !matches!(d.as_str(), "auto" | "cpu" | "cuda") => {
            return Err(format!("pick auto, cpu or cuda — not \"{d}\""))
        }
        other => other,
    };
    if let Some(n) = threads {
        if !(0..=STT_THREADS_MAX).contains(&n) {
            return Err(format!("pick 0 (automatic) to {STT_THREADS_MAX} threads"));
        }
    }
    STT_DEVICE_CHOICE.store(
        match device.as_deref() {
            Some("auto") => 1,
            Some("cpu") => 2,
            Some("cuda") => 3,
            _ => 0,
        },
        std::sync::atomic::Ordering::Relaxed,
    );
    STT_THREADS_CHOICE.store(
        threads.unwrap_or(NO_LEASE_CHOICE),
        std::sync::atomic::Ordering::Relaxed,
    );
    let original = STT_DEVICE_ENV_ORIG.get_or_init(|| std::env::var(STT_DEVICE_ENV).ok());
    match device.as_deref() {
        Some(value) => std::env::set_var(STT_DEVICE_ENV, value),
        None => match original {
            Some(value) => std::env::set_var(STT_DEVICE_ENV, value),
            None => std::env::remove_var(STT_DEVICE_ENV),
        },
    }
    Ok(())
}

/// This wraps the UNATTENDED speech-to-text spawns only (capture-end
/// transcription, the podcast pipeline's batch pass and the backfill queue) —
/// never the live caption daemon, the resident push-to-talk worker or a tuner
/// capture, which all have work they must keep up with. A background backlog
/// is a whole-core job: on a 4-core Pi 4B one faster-whisper batch measured
/// 2.6 cores of `top` while the kiosk's own UI went unresponsive (bench
/// 2026-10-29, "the interface is laggy compared to media-box"). whisper has no
/// deadline — it may take twice as long as long as the screen keeps its CPU.
pub(crate) fn unattended(cmd: Command) -> Command {
    // Cap the thread pool too, not just the priority: `nice` decides who wins a
    // contested core, not how many cores a background batch takes, and one
    // transcript STILL held ~3 of the Pi 4B's 4 cores after the nice change
    // (bench 2026-10-29). Half the machine is the cap — a backlog may take
    // twice as long, but the box keeps a core and a half for the screen, the
    // VPU encode and whatever the user just pressed. radio_stt.py reads it;
    // an explicit THEDOREY_STT_THREADS always wins.
    let mut cmd = cmd;
    cmd.env(STT_THREADS_ENV, stt_threads().to_string());
    cmd.env(STT_DEVICE_ENV, stt_device());
    low_priority(cmd)
}

/// Background CPU work with no deadline and nobody waiting on it: `nice 15` on
/// Unix, the IDLE priority class on Windows.
///
/// The caption decode is the case this exists for (2026-10-29, Pi 4B kiosk):
/// one `movie=…[out0+subcc]` pass over a capture is a full-core ffmpeg, and TWO
/// of them were running at once (`recording_ai` and the caption backfill, each
/// decoding the same film), which put a 4-core box at load 9-13 and left the
/// player nothing. A capture that is actually RECORDING is never wrapped in
/// this — that child has a realtime deadline. A transcript does not: it may
/// take twice as long, as long as the screen and the tuner keep their CPU.
pub(crate) fn low_priority(cmd: Command) -> Command {
    let mut cmd = cmd;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setpriority(2) is async-signal-safe and touches no memory
        // shared with the forked child's pre-exec state.
        unsafe {
            cmd.pre_exec(|| {
                libc::setpriority(libc::PRIO_PROCESS, 0, 15);
                Ok(())
            });
        }
        cmd
    }
    #[cfg(windows)]
    {
        const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(IDLE_PRIORITY_CLASS);
        cmd
    }
    #[cfg(not(any(unix, windows)))]
    {
        cmd
    }
}

/// Tool spawn seam for the BUNDLED tuner tools (win_tuner::BUNDLED_TOOLS:
/// rtl_fm/rtl_test/rtl_power/nrsc5/redsea): the Windows installers ship
/// these next to the app binary (winget has no rtl-sdr/nrsc5/redsea
/// packages — see scripts/stage-windows-sidecars.sh), and dev/bench runs
/// can point THEDOREY_TOOLS_DIR at a staging tree. PATH remains the
/// fallback: apt's rtl-sdr package on Linux, hand-installed exes on
/// Windows. ffmpeg/tsp/dvbv5-* are deliberately NOT routed here — winget
/// and apt stay authoritative for them.
pub(crate) fn tool_command(bin: &str) -> Command {
    // no_console inside the seam, not at the call sites: rtl_fm/nrsc5/redsea
    // are console exes, and every one of them otherwise flashes a terminal
    // window out of the GUI shell on each tune/record/scan.
    no_console(Command::new(
        crate::win_tuner::resolve_tool(bin).unwrap_or_else(|| bin.into()),
    ))
}

/// Default faster-whisper venv. Linux: the bench convention (scripts/
/// captions.py's venv). Windows: an app-local venv under %LOCALAPPDATA%
/// that the About page's "install speech-to-text" action creates ('Scripts\n/// python.exe' shape). Either can be overridden via THEDOREY_WHISPER_VENV
/// without a rebuild.
#[cfg(windows)]
fn radio_stt_venv_default() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(|base| Path::new(&base).join("TheDorey").join(".venv-whisper"))
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData\TheDorey\.venv-whisper"))
}

#[cfg(not(windows))]
fn radio_stt_venv_default() -> PathBuf {
    // The bench convention first, and only when it EXISTS: media-box's venv has
    // lived beside that checkout since the daemon shipped, and relocating it
    // there would re-download several hundred MB of wheels for nothing. Every
    // other Linux box (a Pi kiosk, a server) has no such checkout at all, so
    // the old hardcoded path made the About installer create one in the air
    // and a sysadmin look under /home/user/git for a venv that was never
    // their business. Those boxes get the app's own data dir, beside the DB
    // and the recordings. THEDOREY_WHISPER_VENV overrides either.
    let bench = PathBuf::from("/home/user/git/rss/.venv-whisper");
    if bench.exists() {
        return bench;
    }
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|home| Path::new(&home).join(".local").join("share"))
        })
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.leggett.thedorey")
        .join(".venv-whisper")
}

/// The venv's python when it exists (bin/python on Makefile venvs,
/// Scripts\\python.exe on Windows venvs). Candidates that don't exist fall
/// through, so callers can treat Some as "the daemon will pick this".
fn stt_venv_python() -> Option<PathBuf> {
    let venv = std::env::var("THEDOREY_WHISPER_VENV")
        .unwrap_or_else(|_| radio_stt_venv_default().to_string_lossy().into_owned());
    let venv_dir = Path::new(&venv);
    for candidate in [
        venv_dir.join("bin/python"),
        venv_dir.join("Scripts/python.exe"),
    ] {
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

/// Pure variant of the STT env flip for tests: `setting` is the raw
/// THEDOREY_RADIO_STT value (None = unset). Unset/"1"/"true" → wanted;
/// "0"/"false" → off (zero-CPU deployments keep the whisper economics
/// out entirely).
fn radio_stt_wanted_for(setting: Option<&str>) -> bool {
    !matches!(setting, Some(v) if v == "0" || v.eq_ignore_ascii_case("false"))
}

/// The recorder's site of truth: check the env flip in this fn.
pub(crate) fn radio_stt_wanted() -> bool {
    radio_stt_wanted_for(std::env::var("THEDOREY_RADIO_STT").ok().as_deref())
}

/// Preferred interpreter for the embedded stt daemon: the configured
/// venv's python when it exists, else the system python3 (the script's
/// lazy faster_whisper import degrades the no-whisper case to a quiet
/// exit-0, matching the ccextractor-missing trade for TV captions).
fn radio_stt_python() -> Option<PathBuf> {
    stt_venv_python().or_else(stt_bare_python)
}

/// A BARE interpreter (python3/python/py), PROVEN to run before use — on
/// Windows a missing python still "spawns": the Microsoft Store / winget
/// alias stub in WindowsApps flashes a console window (the "empty winget
/// terminal at launch" bug report) and exits, every single time, ffmpeg
/// installed or not. A hidden throwaway `import sys` makes a no-python
/// machine skip the daemon silently instead (None). Linux/macOS probe
/// python3 first. System pythons are also what `python -m venv` needs
/// (creating a venv FROM a venv is an error).
fn stt_bare_python() -> Option<PathBuf> {
    for name in ["python3", "python", "py"] {
        let mut probe = Command::new(name);
        probe.arg("-c").arg("import sys");
        if no_console(probe)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return Some(PathBuf::from(name));
        }
    }
    None
}

/// Is this interpreter USABLE for transcription? Checks the import AND the
/// decoder's exact call shape: faster-whisper 1.2.x calls
/// `av.open(..., metadata_errors=...)`, which PyAV 19 REMOVED. An
/// import-only probe reported "whisper ok" while every live window died with
/// `unexpected keyword argument` (About said fine, installer no-op'd), so the
/// pinned reinstall never ran. The probe feeds a nonexistent path: TypeError
/// means the kwarg is gone (unusable); any other exception means av/ffmpeg
/// accepted the call shape. NOTE: a cold import costs ~0.5-2 s — this is an
/// About-page/install check, not startup work.
fn stt_whisper_imports(py: &Path) -> bool {
    let check = "import av, faster_whisper, tempfile\ntry:\n    av.open(tempfile.mktemp(), metadata_errors='ignore')\nexcept TypeError:\n    raise SystemExit(1)\nexcept Exception:\n    pass\n";
    let mut probe = Command::new(py);
    probe.arg("-c").arg(check);
    no_console(probe)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// One-shot STT availability shape for the About page (stt_status):
/// (interpreter display, faster_whisper importable, effective venv path).
/// The interpreter string is the exact binary the daemon would use — the
/// venv's python when the venv exists, else the validated system name.
pub fn stt_probe() -> (Option<String>, bool, String) {
    let venv_path = std::env::var("THEDOREY_WHISPER_VENV")
        .unwrap_or_else(|_| radio_stt_venv_default().to_string_lossy().into_owned());
    let Some(py) = radio_stt_python() else {
        return (None, false, venv_path);
    };
    (
        Some(py.to_string_lossy().into_owned()),
        stt_whisper_imports(&py),
        venv_path,
    )
}

// About-page whisper install (shaped for Windows, harmless anywhere):
// `python -m venv <venv>` then `<venv>/python -m pip install
// faster-whisper` — a few hundred MB of wheels from PyPI — logged to a
// temp file, phase pollable via stt_install_state(). When it lands,
// radio_stt_python() picks the venv up on the NEXT session spawn; no
// app restart needed.

#[derive(Clone, Debug, PartialEq)]
enum SttInstallState {
    Idle,
    Running,
    Done,
    Failed(String),
}

static STT_INSTALL: Mutex<SttInstallState> = Mutex::new(SttInstallState::Idle);

/// (phase, error) for the About-page poll: idle | running | done | failed.
pub fn stt_install_state() -> (&'static str, Option<String>) {
    match &*STT_INSTALL.lock().unwrap() {
        SttInstallState::Idle => ("idle", None),
        SttInstallState::Running => ("running", None),
        SttInstallState::Done => ("done", None),
        SttInstallState::Failed(e) => ("failed", Some(e.clone())),
    }
}

/// Kick the faster-whisper venv install (About-page button). Returns
/// immediately; poll stt_install_state() for the phase. Errors when a run
/// is already in flight or no system Python exists; Ok no-op when the
/// interpreter that would serve the daemon already imports faster_whisper.
pub fn stt_whisper_install() -> Result<(), String> {
    {
        let mut state = STT_INSTALL.lock().unwrap();
        match &*state {
            SttInstallState::Running => {
                return Err("whisper install already running".into());
            }
            SttInstallState::Done => return Ok(()),
            _ => {}
        }
        // Already good? (venv exists AND imports faster_whisper, or a
        // system interpreter that answers the import) — nothing to do.
        if let Some(py) = radio_stt_python() {
            if stt_whisper_imports(&py) {
                *state = SttInstallState::Done;
                return Ok(());
            }
        }
    }
    let Some(base) = stt_bare_python() else {
        let msg = "no Python found on this machine — install Python first (Windows: winget install Python.Python.3.12), then retry".to_string();
        *STT_INSTALL.lock().unwrap() = SttInstallState::Failed(msg.clone());
        return Err(msg);
    };
    let venv = std::env::var("THEDOREY_WHISPER_VENV")
        .unwrap_or_else(|_| radio_stt_venv_default().to_string_lossy().into_owned());
    let log_path = std::env::temp_dir().join("thedorey-stt-install.log");
    *STT_INSTALL.lock().unwrap() = SttInstallState::Running;
    let dir = venv.clone();
    std::thread::Builder::new()
        .name("stt-install".into())
        .spawn(move || {
            // Append-only log the About page can point at on failure; each
            // call re-opens the file so child piping below can keep its own
            // borrows without fighting the closure.
            let log = |line: &str| {
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&log_path)
                {
                    use std::io::Write;
                    let _ = writeln!(f, "{line}");
                }
            };
            log(&format!(
                "=== faster-whisper install: venv {dir} (base python: {base:?}) ==="
            ));
            let _ = std::fs::create_dir_all(&dir);
            let sink = |tag: &str, bytes: &[u8]| {
                if !bytes.is_empty() {
                    log(&format!("[{tag}]\n{}", String::from_utf8_lossy(bytes)));
                }
            };
            let fresh = {
                let mut cmd = no_console(Command::new(&base));
                cmd.arg("-m").arg("venv").arg(&dir);
                cmd.output()
            };
            let fresh_ok = matches!(fresh, Ok(ref o) if o.status.success());
            if let Ok(o) = &fresh {
                sink("venv stdout", &o.stdout);
                sink("venv stderr", &o.stderr);
            }
            let venv_py = if cfg!(windows) {
                Path::new(&dir).join("Scripts").join("python.exe")
            } else {
                Path::new(&dir).join("bin").join("python")
            };
            if !fresh_ok || !venv_py.exists() {
                log(&format!("venv creation failed: {fresh:?}"));
                *STT_INSTALL.lock().unwrap() = SttInstallState::Failed(format!(
                    "python -m venv failed — see {}, base interpreter {:?}",
                    log_path.to_string_lossy(),
                    base
                ));
                return;
            }
            log("venv created; installing faster-whisper via pip");
            let pip = {
                let mut cmd = no_console(Command::new(&venv_py));
                cmd.arg("-m")
                    .arg("pip")
                    .arg("install")
                    .arg("--disable-pip-version-check")
                    // PyAV 19 removed `metadata_errors`, which faster-whisper
                    // 1.2.x still passes to av.open: unpinned installs get a
                    // whisper that imports fine yet fails EVERY window
                    // ("unexpected keyword argument"), i.e. no captions at
                    // all. Pin the last PyAV major that has the kwarg.
                    .arg("faster-whisper")
                    .arg("av<19");
                cmd.output()
            };
            let pip_ok = matches!(pip, Ok(ref o) if o.status.success());
            if let Ok(o) = &pip {
                sink("pip stdout", &o.stdout);
                sink("pip stderr", &o.stderr);
            }
            if !pip_ok || !stt_whisper_imports(&venv_py) {
                log(&format!("pip install failed: {pip:?}"));
                *STT_INSTALL.lock().unwrap() = SttInstallState::Failed(format!(
                    "pip install faster-whisper failed — see {} (network/proxy?)",
                    log_path.to_string_lossy()
                ));
                return;
            }
            log("faster-whisper installed and importable");
            *STT_INSTALL.lock().unwrap() = SttInstallState::Done;
        })
        .map_err(|e| format!("could not start the installer thread: {e}"))
        .map(|_| ())
}

/// Write the embedded daemon into the live session dir and run it there:
/// faster-whisper is imported once and stays resident for the whole
/// session (spawning per window would reload a ~400 MB model every tick).
/// A detached thread supervises one bounded respawn (a whisper worker
/// that survives ≥60 s before dying is a crash, not an import failure —
/// an import failure exits within a second); teardown deletes the dir
/// and the daemon's `--dir` liveness check (live.m3u8 gone) ends it.
/// The radio pause/rewind window's deployment override.
pub(crate) const RADIO_BUFFER_ENV: &str = "THEDOREY_RADIO_BUFFER_MIN";
/// Half an hour: a live-TV-like pause/rewind trade at ~28 MB per half hour.
const DEFAULT_RADIO_BUFFER_MIN: i64 = 30;

/// The most anybody would want: 11 h 40 m of rolling HLS, ~19 GB.
pub(crate) const RADIO_BUFFER_MAX_MIN: i64 = 700;

/// About's choice (`0` = not chosen). Beats the env var, like every other
/// About setting, and is process-wide because the buffer's argv is built deep
/// inside the media registry where there is no store handle.
static RADIO_BUFFER_CHOICE: std::sync::atomic::AtomicU32 =
    std::sync::atomic::AtomicU32::new(0);

fn radio_buffer_choice() -> Option<i64> {
    match RADIO_BUFFER_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        0 => None,
        value => Some(i64::from(value).clamp(1, RADIO_BUFFER_MAX_MIN)),
    }
}

pub(crate) fn set_radio_buffer_min(value: Option<i64>) {
    let stored = value
        .map(|v| v.clamp(1, RADIO_BUFFER_MAX_MIN) as u32)
        .unwrap_or(0);
    RADIO_BUFFER_CHOICE.store(stored, std::sync::atomic::Ordering::Relaxed);
}

pub(crate) fn default_radio_buffer_min() -> i64 {
    DEFAULT_RADIO_BUFFER_MIN
}

/// Minutes of internet-radio pause/rewind this box keeps: About's choice >
/// `THEDOREY_RADIO_BUFFER_MIN` > 30.
///
/// It is a machine setting because the buffer is DISK as well as time: about
/// 28 MB for every half hour held, on a box that is also recording. A Pi owner
/// with a small card and a person who wants to rewind an interview want
/// different numbers, and neither should need a shell to say so.
pub(crate) fn radio_buffer_min() -> i64 {
    if let Some(chosen) = radio_buffer_choice() {
        return chosen;
    }
    std::env::var(RADIO_BUFFER_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(DEFAULT_RADIO_BUFFER_MIN)
        .clamp(1, RADIO_BUFFER_MAX_MIN)
}

/// The radio pause/rewind window in HLS entries. hls_time is 2 s, so one
/// minute is 30 entries: `radio_buffer_min()` (default 30) gives a
/// half-hour buffer — live-TV-like pause/rewind trade, ~28 MB steady-state
/// at the 128 kbps AAC bitrate. Readers lagging under load get their
/// protection from the same (larger) window as before.
fn radio_buffer_list_size() -> i64 {
    radio_buffer_min() * 30
}

/// Argv for the live caption daemon. Pure so the options are testable without
/// python: `--lang` is the per-station caption setting (absent = the
/// deployment's THEDOREY_RADIO_STT_LANG), `--remote` is a configured
/// speech-to-text host the daemon tries first (and abandons when a window
/// would miss its tick).
fn radio_stt_args(dir: &Path, lang: Option<&str>, remote: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-u".to_string(),
        dir.join("radio_stt.py").to_string_lossy().into_owned(),
        "--dir".to_string(),
        dir.to_string_lossy().into_owned(),
    ];
    if let Some(caption_lang) = lang {
        args.push("--lang".into());
        args.push(caption_lang.to_string());
    }
    if let Some(url) = remote {
        args.push("--remote".into());
        args.push(url.to_string());
    }
    args
}

fn spawn_radio_stt_recorder(dir: &Path, lang: Option<&str>) {
    // No working interpreter (Windows without real python): captions are a
    // no-op — never flash the Store/winget alias stub console at launch.
    let Some(py) = radio_stt_python() else {
        return;
    };
    let script_path = dir.join("radio_stt.py");
    if std::fs::write(&script_path, RADIO_STT_PY.as_bytes()).is_err() {
        return; // unwritable session dir — captions are already a lost cause
    }
    let dir = dir.to_path_buf();
    // Own the lang setting ('static for the supervisor thread).
    let lang = lang.map(|l| l.to_string());
    // A configured speech-to-text host captions the live strip too: the daemon
    // bounds each window by the tick and falls back to the local model when the
    // round trip would miss it (three misses in a row → local for the rest of
    // the session). Resolved once per session, not per respawn.
    let remote = crate::stt_remote::live_wanted()
        .then(crate::stt_remote::url)
        .flatten();
    let _ = std::thread::Builder::new()
        .name("radio-stt-rec".into())
        .spawn(move || {
            for _ in 0..2 {
                let script = dir.join("radio_stt.py");
                let mut log = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(dir.join("stt.log"))
                    .ok();
                let stt_args = radio_stt_args(&dir, lang.as_deref(), remote.as_deref());
                let mut child = match no_console(Command::new(&py))
                    .args(&stt_args)
                    .stdout(Stdio::null())
                    .stderr(match log.as_mut() {
                        Some(f) => Stdio::from(f.try_clone().expect("stt.log clone")),
                        None => Stdio::null(),
                    })
                    .spawn()
                {
                    Ok(c) => c,
                    Err(_) => return, // no python at all: silent no-op
                };
                let started = std::time::Instant::now();
                let _ = child.wait();
                // Died immediately (import failure / teardown): done.
                if started.elapsed() < std::time::Duration::from_secs(60) || !dir.exists() {
                    return;
                }
            }
        });
}

/// Write the embedded stt daemon for a temp-dir run ATOMICALLY: the watcher
/// job and the startup backfill can both write the same /tmp script path —
/// a python that opens the file mid-write would see a truncated script and
/// die on a syntax error. tmp+rename keeps readers whole.
fn write_radio_stt_script_temp(script: &Path) -> bool {
    let tmp = script.with_extension("py.tmp");
    if std::fs::write(&tmp, RADIO_STT_PY.as_bytes()).is_err() {
        return false;
    }
    std::fs::rename(&tmp, script).is_ok()
}

/// Batch-transcribe a finished capture next to itself:
/// <stem>.vtt (cued, feeds the library's Transcript panel and every Ollama
/// analysis) + <stem>.txt (flat, age-of-the-file reading). Two sources, in
/// order: the programme's OWN broadcast captions (no model, no Python — see
/// `transcript_from_captions`), then faster-whisper on the audio track (which
/// works for VIDEO captures too). Fire-and-forget; failures are silent (no
/// sidecar = UI shows none).
pub fn spawn_recording_transcribe(file_path: &Path) {
    spawn_recording_transcribe_with(file_path, false, false);
}

/// `force` is the explicit "Transcribe now" click: it ignores the automatic
/// transcription switch (a click is a decision). It still takes the cheapest
/// source first — embedded captions before whisper.
///
/// `captions_tried` says a caller ALREADY ran the caption decode on this
/// capture ("Transcribe now" answers synchronously, so the library can render
/// caption transcripts at once). The decode is a full ffmpeg pass over the
/// capture — ~2 min on a 21-minute episode — so re-running it here doubled the
/// wait before the model even started.
fn spawn_recording_transcribe_with(file_path: &Path, force: bool, captions_tried: bool) {
    // Every finished recording carries its transcript now (radio AND video),
    // so the player can show the spoken text. THEDOREY_RADIO_STT=0 keeps
    // zero-CPU deployments quiet; the faster_whisper probe runs inside the
    // worker thread (it imports whisper, ~1 s) so the capture watcher never
    // holds the session lock for a python import.
    if !force && !radio_stt_wanted() {
        return;
    }
    let file_path = file_path.to_path_buf();
    let _ = std::thread::Builder::new()
        .name("radio-stt-batch".into())
        .spawn(move || {
            // The programme's own captions first: no model, no GPU, and its
            // spellings rather than a guess at them. Runs before the Python
            // probe, so a machine with no whisper at all still gets transcripts
            // from broadcast TV. Skipped when the caller already asked (it
            // found none — the synchronous attempt is the same decode).
            if !captions_tried && transcript_from_captions(&file_path) {
                eprintln!(
                    "[media] transcript from embedded captions: {}",
                    file_path.display()
                );
                return;
            }
            // A configured remote host does the batch instead: no Python, no
            // local GPU, and a box with no whisper at all still gets its
            // transcript. A remote failure falls through to the local model
            // when one is installed, and reported as the failure when it is
            // not.
            if crate::stt_remote::ready() {
                match crate::stt_remote::transcribe_to_sidecars(
                    &file_path,
                    STT_REMOTE_BATCH_TIMEOUT,
                ) {
                    Ok(_) => return,
                    Err(err) => {
                        if !local_stt_ready() {
                            crate::failure_analysis::spawn_transcription_failure(
                                file_path.clone(),
                                format!("remote speech-to-text failed: {err}"),
                            );
                            return;
                        }
                        eprintln!("[stt] remote failed ({err}); falling back to local whisper");
                    }
                }
            }
            // No working interpreter (Windows without real python): whisper is
            // a no-op — never flash the Store/winget alias stub console.
            let Some(py) = radio_stt_python() else {
                return;
            };
            let script = std::env::temp_dir().join("thedorey-radio-stt.py");
            if !write_radio_stt_script_temp(&script) {
                return;
            }
            // Python alone is not enough: an interpreter without
            // faster_whisper exits 0 and writes nothing, which would look like
            // a transcription failure on every capture.
            if !local_stt_ready() {
                return;
            }
            let mut log = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(std::env::temp_dir().join("thedorey-radio-stt.log"))
                .ok();
            // One local whisper at a time (BATCH_STT): two captures finishing
            // together used to load two models and decode beside each other.
            let _batch = wait_for_batch_stt(&file_path);
            // Unattended (capture-end / library pipeline): whisper has no
            // deadline, so it runs at low priority and never outranks the UI.
            let mut child = match unattended(no_console(Command::new(&py)))
                .args([
                    "-u",
                    &script.to_string_lossy(),
                    "--transcribe",
                    &file_path.to_string_lossy(),
                ])
                .stdout(Stdio::null())
                .stderr(match log.as_mut() {
                    Some(f) => Stdio::from(f.try_clone().expect("stt log clone")),
                    None => Stdio::null(),
                })
                .spawn()
            {
                Ok(c) => c,
                Err(_) => return,
            };
            let status = child.wait(); // thread ends with the batch
            drop(_batch); // release the slot before the post-mortem below
                                       // The batch is fire-and-forget for the capture row, but a missing
                                       // sidecar after a completed run is a real failure worth explaining
                                       // (corrupt audio track, a wedged decode): hand it to the same
                                       // automatic post-mortem every other failure uses.
            if !file_path.with_extension("vtt").is_file() {
                let reason = match status {
                    Ok(status) if status.success() => {
                        "whisper finished without writing a transcript (no speech decoded?)"
                            .to_string()
                    }
                    Ok(status) => format!("transcription exited with {status}"),
                    Err(e) => format!("transcription could not be waited on: {e}"),
                };
                crate::failure_analysis::spawn_transcription_failure(file_path.clone(), reason);
            }
        });
}

/// User-requested transcription of one finished capture (the library's
/// "Transcribe now" action). Unlike the capture-end hook this one REPORTS
/// why it could not start — the user asked for it, so "nothing happened"
/// is not an acceptable answer.
///
/// Returns false when a transcript already exists (nothing to do), true when
/// a batch was queued. Deliberately ignores THEDOREY_RADIO_STT: that gate
/// keeps automatic captioning off, while an explicit click is a decision.
pub fn spawn_recording_transcribe_now(file_path: &Path) -> Result<bool, String> {
    if !file_path.is_file() {
        return Err(format!("recording missing at {}", file_path.display()));
    }
    if file_path.with_extension("vtt").is_file() {
        return Ok(false);
    }
    // A programme that broadcasts captions is already transcribed. This pass
    // needs no Python and no model, so it answers here and the library renders
    // the sidecars immediately (Ok(false) = "nothing queued, read the vtt").
    if transcript_from_captions(file_path) {
        eprintln!(
            "[media] transcript from embedded captions: {}",
            file_path.display()
        );
        return Ok(false);
    }
    // No captions, so whisper must exist. Python alone is not enough: a system
    // interpreter without faster_whisper runs the batch and exits 0, so a
    // "started" answer would leave the UI polling for a transcript that can
    // never appear (observed 2026-10-20 on the Windows bench: spawn succeeded,
    // no sidecar ever landed).
    if !local_stt_ready() && !crate::stt_remote::ready() {
        return Err(
            "this capture has no embedded captions and no speech-to-text backend is usable — \
             install faster-whisper from the About page, or point Speech-to-text host at a \
             machine that runs it"
                .into(),
        );
    }
    // The caption decode already ran above and found nothing: telling the
    // worker keeps it from paying for the same ffmpeg pass twice.
    spawn_recording_transcribe_with(file_path, true, true);
    Ok(true)
}

/// Wrap 16-bit mono PCM in a WAV container. Pure, so the header layout the
/// push-to-talk path depends on (whisper decodes the WAV directly) is
/// testable without python.
fn wav_pcm16(pcm: &[u8], sample_rate: u32) -> Vec<u8> {
    let data_len = pcm.len() as u32;
    let mut bytes = Vec::with_capacity(44 + pcm.len());
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes()); // fmt chunk size
    bytes.extend_from_slice(&1u16.to_le_bytes()); // PCM
    bytes.extend_from_slice(&1u16.to_le_bytes()); // mono
    bytes.extend_from_slice(&sample_rate.to_le_bytes());
    bytes.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // byte rate
    bytes.extend_from_slice(&2u16.to_le_bytes()); // block align
    bytes.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    bytes.extend_from_slice(pcm);
    bytes
}

/// Is speech-to-text actually usable? Two backends count, in the order the
/// transcription paths try them: a configured remote host that answers
/// (`stt_remote`, About -> Speech-to-text host) and the embedded
/// faster-whisper on THIS machine. Python alone is not enough for the local
/// half (an interpreter without faster_whisper exits 0 and writes nothing),
/// and a URL alone is not enough for the remote half (the server may be down)
/// — so the podcast capture pipeline gates on this before downloading audio it
/// could never transcribe.
pub fn stt_ready() -> bool {
    local_stt_ready() || crate::stt_remote::ready()
}

/// The LOCAL backend only: venv/system Python that really imports
/// faster_whisper. A remote fallback must not make a broken interpreter look
/// usable, or a failed remote run would retry locally and fail with "no
/// Python interpreter" instead of the remote error.
fn local_stt_ready() -> bool {
    stt_probe().1
}

/// Serializes LOCAL batch whisper across the whole process.
///
/// Every capture-end hook, the library pipeline, the podcast pipeline, the
/// song reader and a YouTube episode ask for a batch — and each one spawns its
/// OWN `faster-whisper` child, which loads its own copy of the model. Two
/// finished captures therefore ran two decodes side by side: bench 2026-11-19
/// on the six-core box measured `python` at 162% and 164% beside
/// `llama-server`'s 335%, so the machine was oversubscribed by a second
/// transcription nobody was waiting for and the voice assistant's turns died at
/// their 60 s budget (load 13.8). One batch at a time, like the caption
/// decoder; a caller QUEUES rather than running beside it, because every one of
/// these passes is `nice 15` background work with no deadline.
static BATCH_STT: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Take the batch slot, saying so when it had to wait (a silent queue behind a
/// two-hour film reads as a wedged worker).
fn wait_for_batch_stt(media: &Path) -> std::sync::MutexGuard<'static, ()> {
    match BATCH_STT.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            eprintln!(
                "[stt] another transcription is running — {} queues behind it",
                media.display()
            );
            BATCH_STT
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        }
    }
}

/// Synchronously batch-transcribe a local media file and return the spoken
/// text (cue timestamps stripped). Podcast episodes need the text for the
/// NEXT step (the Ollama summary), so unlike a capture's fire-and-forget
/// sidecars the caller waits for it. `timeout` bounds a wedged decode: the
/// child is killed and the error says so.
pub fn transcribe_media_now(
    path: &std::path::Path,
    timeout: std::time::Duration,
) -> Result<String, String> {
    if !path.is_file() {
        return Err(format!("audio missing at {}", path.display()));
    }
    if !local_stt_ready() && !crate::stt_remote::ready() {
        return Err(
            "speech-to-text needs Python + faster-whisper — install it from the About page".into(),
        );
    }
    // Remote host first: it costs this machine nothing, and it is the only
    // backend a whisper-less box has. A remote failure falls through to the
    // local model when one is installed (the remote error is what the caller
    // sees only when there is no fallback).
    if crate::stt_remote::ready() {
        match crate::stt_remote::transcribe_to_sidecars(path, timeout) {
            Ok(_) => {
                let raw = read_sidecar_with_retry(&path.with_extension("txt"))?;
                let text = cue_text_lines(&raw);
                if text.trim().is_empty() {
                    return Err("no speech found in that episode".into());
                }
                return Ok(text);
            }
            Err(err) => {
                if !local_stt_ready() {
                    return Err(err);
                }
                eprintln!("[stt] remote failed ({err}); trying local whisper");
            }
        }
    }
    // One local whisper at a time (see BATCH_STT): a second batch would load
    // its own model and decode beside this one.
    let _batch = wait_for_batch_stt(path);
    let Some(py) = radio_stt_python() else {
        return Err("no Python interpreter for speech-to-text".into());
    };
    let script = std::env::temp_dir().join("thedorey-radio-stt.py");
    if !write_radio_stt_script_temp(&script) {
        return Err("could not write the speech-to-text script".into());
    }
    // Never read a stale sidecar from an earlier run.
    let txt = path.with_extension("txt");
    let _ = std::fs::remove_file(&txt);
    let _ = std::fs::remove_file(path.with_extension("vtt"));
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("thedorey-radio-stt.log"))
        .ok();
    // The podcast/film pipeline's batch pass is background work too: it must
    // not starve whatever the user is looking at.
    let mut child = unattended(no_console(Command::new(&py)))
        .args([
            "-u",
            &script.to_string_lossy(),
            "--transcribe",
            &path.to_string_lossy(),
        ])
        .stdout(Stdio::null())
        .stderr(match log.as_mut() {
            Some(f) => Stdio::from(f.try_clone().expect("stt log clone")),
            None => Stdio::null(),
        })
        .spawn()
        .map_err(|e| format!("python spawn failed: {e}"))?;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err("transcription failed — check Speech-to-text in About".into());
                }
                break;
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "transcription timed out after {} min",
                    timeout.as_secs() / 60
                ));
            }
        }
    }
    let raw = read_sidecar_with_retry(&txt)?;
    let text = cue_text_lines(&raw);
    if text.trim().is_empty() {
        return Err("no speech found in that episode".into());
    }
    Ok(text)
}

/// The whisper child writes its sidecars immediately before it exits; on
/// Windows the parent can briefly lose the race (the file still has a
/// transient handle from Defender or the writer's close), which used to fail
/// an already-finished two-hour transcription. Retry for ~10 s: a large
/// sidecar landing on a busy disk can take several seconds to become
/// readable, and giving up early threw away the whole transcript.
fn read_sidecar_with_retry(path: &std::path::Path) -> Result<String, String> {
    let mut last = String::new();
    for attempt in 0..40 {
        match std::fs::read_to_string(path) {
            Ok(text) => return Ok(text),
            Err(e) => {
                last = e.to_string();
                if attempt < 39 {
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }
            }
        }
    }
    Err(format!(
        "transcription finished without a readable text sidecar: {last}"
    ))
}

/// Flatten radio_stt.py's `[MM:SS.mmm] line` sidecar into prose.
fn cue_text_lines(raw: &str) -> String {
    raw.lines()
        .map(cue_text)
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Drop the `[MM:SS.mmm] ` cue prefix radio_stt.py's batch writer emits, so
/// the voice parsers see plain speech.
fn cue_text(line: &str) -> &str {
    if let Some(rest) = line.strip_prefix('[') {
        if let Some(end) = rest.find("] ") {
            return &rest[end + 2..];
        }
    }
    line
}

// ---------------------------------------------------------------------------
// Resident whisper worker (voice assistant)
// ---------------------------------------------------------------------------
//
// Press-to-talk used to spawn Python and load the whisper model on EVERY
// utterance. For a deliberate click that is fine; for an always-listening
// assistant it is the whole latency budget (Python start + 0.5-3 s of model
// load before the first word is decoded). `radio_stt.py --serve` loads once
// and answers one JSON line per request, so this keeps that child alive
// between turns. A worker that dies (model swapped, OOM, bad reply) is
// dropped and the batch path takes the next utterance — voice must never go
// permanently mute because one child failed.

const STT_WORKER_TIMEOUT: Duration = Duration::from_secs(60);

struct SttWorker {
    child: Child,
    stdin: std::process::ChildStdin,
    replies: std::sync::mpsc::Receiver<String>,
}

impl Drop for SttWorker {
    fn drop(&mut self) {
        // Closing stdin ends the loop; the kill covers a wedged child.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

static STT_WORKER: Mutex<Option<SttWorker>> = Mutex::new(None);

/// The request line sent to `radio_stt.py --serve`. Pure so the wire shape
/// (base64 16-bit mono + rate) is testable without Python.
fn stt_request_line(pcm: &[u8], sample_rate: u32) -> String {
    use base64::Engine as _;
    let pcm = base64::engine::general_purpose::STANDARD.encode(pcm);
    serde_json::json!({ "pcm": pcm, "rate": sample_rate }).to_string()
}

/// One reply line. `Ok(None)` is the startup handshake (`{"ready":true}`),
/// which the request loop skips. An `error` from the worker means THIS clip
/// failed, not that the worker is gone — it stays up for the next turn.
fn parse_stt_reply(line: &str) -> Result<Option<String>, String> {
    let value: serde_json::Value =
        serde_json::from_str(line).map_err(|e| format!("stt worker sent non-JSON: {e}"))?;
    if value.get("ready").is_some() {
        return Ok(None);
    }
    if let Some(err) = value.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }
    Ok(Some(
        value
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    ))
}

enum WorkerError {
    /// The clip could not be transcribed; the worker is healthy.
    Clip(String),
    /// The child died, wedged or lost its pipe: replace it next turn.
    Dead(String),
}

fn spawn_stt_worker(py: &Path, script: &Path) -> Result<SttWorker, String> {
    let script = script.to_string_lossy().to_string();
    let mut child = no_console(Command::new(py))
        .args(["-u", &script, "--serve"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("python spawn failed: {e}"))?;
    let stdin = child.stdin.take().ok_or("stt worker has no stdin")?;
    let stdout = child.stdout.take().ok_or("stt worker has no stdout")?;
    let (tx, replies) = std::sync::mpsc::channel();
    // A dedicated reader thread is what makes `recv_timeout` possible: a
    // blocking read on the child's stdout could never honour a deadline.
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(line) => {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    Ok(SttWorker {
        child,
        stdin,
        replies,
    })
}

fn worker_request(worker: &mut SttWorker, line: &str) -> Result<String, WorkerError> {
    worker
        .stdin
        .write_all(format!("{line}\n").as_bytes())
        .and_then(|_| worker.stdin.flush())
        .map_err(|e| WorkerError::Dead(format!("stt worker write failed: {e}")))?;
    let deadline = std::time::Instant::now() + STT_WORKER_TIMEOUT;
    loop {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err(WorkerError::Dead("stt worker timed out".into()));
        }
        match worker.replies.recv_timeout(left) {
            Ok(reply) => match parse_stt_reply(&reply) {
                Ok(Some(text)) => return Ok(text),
                Ok(None) => continue, // handshake
                Err(e) => return Err(WorkerError::Clip(e)),
            },
            Err(_) => return Err(WorkerError::Dead("stt worker exited".into())),
        }
    }
}

fn stt_worker_transcribe(pcm: &[u8], sample_rate: u32) -> Result<String, String> {
    let py = radio_stt_python().ok_or("no Python interpreter for speech-to-text")?;
    let script = std::env::temp_dir().join("thedorey-radio-stt.py");
    if !write_radio_stt_script_temp(&script) {
        return Err("could not write the speech-to-text script".into());
    }
    let mut guard = STT_WORKER
        .lock()
        .map_err(|_| "stt worker lock poisoned".to_string())?;
    if guard.is_none() {
        *guard = Some(spawn_stt_worker(&py, &script)?);
    }
    let line = stt_request_line(pcm, sample_rate);
    let outcome = match guard.as_mut() {
        Some(worker) => worker_request(worker, &line),
        None => return Err("stt worker vanished".into()),
    };
    match outcome {
        Ok(text) => Ok(text),
        Err(WorkerError::Clip(e)) => Err(e),
        Err(WorkerError::Dead(e)) => {
            // Drop the child (killing it) so the next turn starts fresh.
            *guard = None;
            Err(e)
        }
    }
}

/// Push-to-talk / hands-free: transcribe a raw 16-bit mono PCM clip. The
/// resident worker answers in ~100 ms once warm; the first call in a session
/// pays the model load, and a failed worker falls back to the embedded batch
/// path recordings use. Blocking either way; callers run it off the UI
/// thread. Returns the spoken text, or an actionable error when whisper is
/// not installed.
pub fn stt_transcribe_pcm(pcm: &[u8], sample_rate: u32) -> Result<String, String> {
    if sample_rate < 8_000 || sample_rate > 96_000 {
        return Err(format!("unsupported sample rate: {sample_rate}"));
    }
    if pcm.len() < (sample_rate as usize / 10) {
        return Err("no audio captured".into());
    }
    if radio_stt_python().is_none() {
        return Err("speech-to-text needs Python + faster-whisper (install it from About)".into());
    }
    match stt_worker_transcribe(pcm, sample_rate) {
        Ok(text) => return Ok(text),
        Err(e) => eprintln!("[stt] resident worker failed ({e}); using a batch run"),
    }
    let Some(py) = radio_stt_python() else {
        return Err("speech-to-text needs Python + faster-whisper (install it from About)".into());
    };
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("thedorey-ptt-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("ptt temp dir: {e}"))?;
    let wav = dir.join("ptt.wav");
    std::fs::write(&wav, wav_pcm16(pcm, sample_rate)).map_err(|e| format!("ptt wav write: {e}"))?;
    let script = dir.join("radio_stt.py");
    std::fs::write(&script, RADIO_STT_PY).map_err(|e| format!("ptt script write: {e}"))?;
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("stt.log"))
        .ok();
    let mut child = match no_console(Command::new(&py))
        .args([
            "-u",
            &script.to_string_lossy(),
            "--transcribe",
            &wav.to_string_lossy(),
        ])
        .stdout(Stdio::null())
        .stderr(match log.as_mut() {
            Some(f) => Stdio::from(f.try_clone().expect("ptt log clone")),
            None => Stdio::null(),
        })
        .spawn()
    {
        Ok(child) => child,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!("python spawn failed: {e}"));
        }
    };
    // A press-to-talk clip is seconds long; 3 min is a generous ceiling for
    // a cold model load on a slow box, and guarantees we never hang a click.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(180);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_dir_all(&dir);
                return Err("transcription timed out".into());
            }
        }
    };
    let result = if status.success() {
        let text = std::fs::read_to_string(dir.join("ptt.txt")).unwrap_or_default();
        let spoken = text.lines().map(cue_text).collect::<Vec<_>>().join(" ");
        if spoken.trim().is_empty() {
            Err("no speech found in that clip".to_string())
        } else {
            Ok(spoken.trim().to_string())
        }
    } else {
        Err("transcription failed — check Speech-to-text in About".to_string())
    };
    let _ = std::fs::remove_dir_all(&dir);
    result
}

/// Startup backfill sweep: batch-transcribe every indexed radio capture
/// that has no whisper transcript yet — captures whose finalizing watcher
/// died before the batch fired, or recordings made before faster-whisper
/// was installed. Candidates must sit inside THIS machine's recordings
/// dir (foreign store rows point at files that aren't local), must exist,
/// must not already have a <stem>.vtt, and must not be written within the
/// last 2 min (a capture could have just started via the DVR engine —
/// its own watcher batches it at the end). The whole queue runs on ONE
/// thread (the capture watcher's fire-and-forget job, serialized) so N
/// backfill candidates can't pile up N concurrent whisper processes.
pub fn backfill_radio_transcripts(store: &Arc<Store>, dir: &Path) {
    if !radio_stt_wanted() {
        return;
    }
    let Ok(rows) = store.recordings_list(500) else {
        return;
    };
    let dir_str = dir.to_string_lossy();
    let mut queue: Vec<PathBuf> = Vec::new();
    for row in rows {
        if row.kind != "radio" || !row.file_path.starts_with(&*dir_str) {
            continue;
        }
        let path = PathBuf::from(&row.file_path);
        if !path.is_file() || path.with_extension("vtt").exists() {
            continue;
        }
        let recently_written = std::fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| m.elapsed().ok())
            .map(|e| e < Duration::from_secs(120))
            .unwrap_or(true);
        if recently_written {
            continue;
        }
        queue.push(path);
        if queue.len() >= 25 {
            break; // startup CPU budget: the rest waits for the next launch
        }
    }
    spawn_radio_transcribe_queue(queue);
}

/// Serialized batch transcriptions for the backfill sweep.
fn spawn_radio_transcribe_queue(files: Vec<PathBuf>) {
    if files.is_empty() {
        return;
    }
    // No working interpreter (Windows without real python): captions are a
    // no-op — never flash the Store/winget alias stub console at launch.
    let Some(py) = radio_stt_python() else {
        return;
    };
    let script = std::env::temp_dir().join("thedorey-radio-stt.py");
    if !write_radio_stt_script_temp(&script) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("radio-stt-backfill".into())
        .spawn(move || {
            let mut log = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(std::env::temp_dir().join("thedorey-radio-stt.log"))
                .ok();
            for file_path in files {
                let mut child = match unattended(no_console(Command::new(&py)))
                    .args([
                        "-u",
                        &script.to_string_lossy(),
                        "--transcribe",
                        &file_path.to_string_lossy(),
                    ])
                    .stdout(Stdio::null())
                    .stderr(match log.as_mut() {
                        Some(f) => Stdio::from(f.try_clone().expect("stt log clone")),
                        None => Stdio::null(),
                    })
                    .spawn()
                {
                    Ok(c) => c,
                    Err(_) => return, // no python at all: give up quietly
                };
                let _ = child.wait();
                // A removed file / deleted row mid-sweep: just carry on.
            }
        });
}

/// Video captures are the only ones that can carry captions; radio rows (and
/// internet-radio `radio-ts` rows) have none.
fn is_video_capture_kind(kind: &str) -> bool {
    matches!(kind, "iptv" | "tv")
}

/// Captures per launch that the caption backfill will decode: an hour of video
/// is ~2 min of one core, so the rest waits for the next startup rather than
/// turning launch into a batch job.
const CAPTION_BACKFILL_LIMIT: usize = 8;
/// Decoding starts this long after launch, behind the library reconcile, the
/// feed sync and the first transcript backfill.
const CAPTION_BACKFILL_DELAY: Duration = Duration::from_secs(90);

/// Fill in transcripts for video captures that predate caption support, or
/// whose whisper run never landed. CAPTIONS ONLY: an old movie through whisper
/// is a CPU-modal decision the user makes with "Transcribe now"; broadcast
/// captions are ~30x realtime and need no model. Runs on ONE thread, bounded
/// per launch, and skips a capture whose `.vtt` already exists.
pub fn backfill_caption_transcripts(store: &Arc<Store>, dir: &Path) {
    // The same switch that silences automatic transcription: a zero-CPU
    // deployment should not wake up to eight video decodes.
    if !radio_stt_wanted() {
        return;
    }
    let Ok(rows) = store.recordings_list(500) else {
        return;
    };
    let dir_str = dir.to_string_lossy();
    let mut queue: Vec<PathBuf> = Vec::new();
    for row in rows {
        if !row.file_path.starts_with(&*dir_str) {
            continue;
        }
        let path = PathBuf::from(&row.file_path);
        if !caption_backfill_wanted(&row.kind, &path) {
            continue;
        }
        // A capture finished in the last 2 min is the capture watcher's job
        // (it runs the same pass), and a file still being written has no
        // trailing captions yet.
        let recently_written = std::fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| m.elapsed().ok())
            .map(|e| e < Duration::from_secs(120))
            .unwrap_or(true);
        if recently_written {
            continue;
        }
        queue.push(path);
        if queue.len() >= CAPTION_BACKFILL_LIMIT {
            break;
        }
    }
    spawn_caption_backfill_queue(queue);
}

/// One row's eligibility for the caption backfill, before the freshness
/// check: a video capture that still exists and has no transcript yet.
fn caption_backfill_wanted(kind: &str, path: &Path) -> bool {
    is_video_capture_kind(kind) && path.is_file() && !path.with_extension("vtt").exists()
}

fn spawn_caption_backfill_queue(files: Vec<PathBuf>) {
    if files.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("caption-backfill".into())
        .spawn(move || {
            std::thread::sleep(CAPTION_BACKFILL_DELAY);
            let total = files.len();
            let mut found = 0usize;
            for (done, path) in files.iter().enumerate() {
                // Waits for the AI pipeline's decode rather than skipping:
                // this thread exists only for the backfill, and a pass per
                // launch is the budget.
                let found_one = {
                    let _guard = wait_for_caption_decode();
                    transcript_from_captions_locked(path)
                };
                if found_one {
                    found += 1;
                    eprintln!(
                        "[media] caption transcript {}/{total}: {}",
                        done + 1,
                        path.display()
                    );
                }
                // A removed file / deleted row mid-sweep: just carry on.
            }
            if found > 0 {
                eprintln!("[media] caption backfill: {found} of {total} capture(s) transcribed");
            }
        });
}

/// Rewrite caption transcripts that still carry CEA-608 control-byte residue
/// (the second field's decode before `strip_cea608_artifacts` existed).
///
/// Pure text: no ffmpeg, no whisper, so a library that predates the fix gets
/// clean transcripts on the next launch instead of waiting for a per-recording
/// "Re-fetch captions". Only files stamped `thedorey-source:
/// broadcast-captions` are touched — a whisper transcript is not ours to
/// rewrite — and the pass is a no-op on an already-clean cue list (the stored
/// bodies are byte-identical after normalization, so the compare below decides
/// with no sidecar write).
///
/// Returns how many transcripts it rewrote.
pub fn clean_caption_transcripts(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut cleaned = 0usize;
    for entry in entries.flatten() {
        let media = entry.path();
        let is_video = matches!(
            media.extension().and_then(|e| e.to_str()),
            Some("mp4") | Some("mkv") | Some("ts")
        );
        if !is_video {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(media.with_extension("vtt")) else {
            continue;
        };
        if !raw.contains(CAPTION_SOURCE_NOTE) {
            continue; // whisper's transcript, or no transcript at all
        }
        let stored = webvtt_cues(&raw);
        let tidied = caption_transcript_cues(&stored);
        if tidied.len() == stored.len() && tidied.iter().zip(&stored).all(|(a, b)| a.2 == b.2) {
            continue; // nothing to strip
        }
        let language = transcript_language_for(&media);
        if write_transcript_sidecars(&media, &tidied, language.as_deref()) {
            cleaned += 1;
        }
    }
    cleaned
}

/// CEA-608/708 closed-caption recorder for a live OTA TV session.
///
/// `cc-capture.ts` (the untouched whole mux, written by the session's ffmpeg)
/// is mined by ccextractor at intervals; the decoded cues become a session-
/// scoped `cc.vtt` (WebVTT) the player loads as a <track kind=captions>.
/// Exact same strategy as the LAN tuner-serve CLI (scripts/captions.py):
/// ccextractor missing → no captions, zero failures (the recorder exits); no
/// durable processes — the thread lives with the session dir. The VTT is
/// rewritten in place (atomic tmp+rename), so the player must cache-bust its
/// <track> URL when polling (WebKitGTK caches asset:// responses).
/// Live TV captions: opt-out via `THEDOREY_OTA_CC=0`. False also skips the
/// whole-mux capture copy (the PSIP now/next source reads it too).
pub(crate) fn ota_captions_wanted() -> bool {
    flag_choice(OTA_CC_ENV, OTA_CC_CHOICE.load(std::sync::atomic::Ordering::Relaxed))
}

// ---------------------------------------------------------------------------
// Live OTA switches (About)
// ---------------------------------------------------------------------------
//
// Two booleans that decide what a live channel costs this box: whether the
// transcode re-encodes to H.264 for LAN browsers (off = `-c:v copy`, one core
// saved, MPEG-2 undecodable in a browser), and whether the CEA-608 captions
// ride along (off also skips the whole-mux copy the PSIP now/next reads).
//
// `-1` is "not chosen", so the env var still answers a box nobody configured.

pub const OTA_TRANSCODE_ENV: &str = "THEDOREY_OTA_TRANSCODE";
pub const OTA_CC_ENV: &str = "THEDOREY_OTA_CC";
static OTA_TRANSCODE_CHOICE: std::sync::atomic::AtomicI8 = std::sync::atomic::AtomicI8::new(-1);
static OTA_CC_CHOICE: std::sync::atomic::AtomicI8 = std::sync::atomic::AtomicI8::new(-1);

/// About's choice beats the env var, which beats the shipped `true`.
fn flag_choice(env: &str, choice: i8) -> bool {
    match choice {
        0 => false,
        1 => true,
        _ => std::env::var(env)
            .map(|v| !matches!(v.trim(), "0" | "false"))
            .unwrap_or(true),
    }
}

pub fn set_ota_switches(transcode: Option<bool>, captions: Option<bool>) {
    OTA_TRANSCODE_CHOICE.store(
        transcode.map(|v| v as i8).unwrap_or(-1),
        std::sync::atomic::Ordering::Relaxed,
    );
    OTA_CC_CHOICE.store(
        captions.map(|v| v as i8).unwrap_or(-1),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// What the session builder is handed: `Some("0")` means `-c:v copy`.
pub(crate) fn ota_transcode_setting() -> Option<String> {
    match OTA_TRANSCODE_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        0 => Some("0".into()),
        1 => Some("1".into()),
        _ => std::env::var(OTA_TRANSCODE_ENV).ok(),
    }
}

/// About's saved pair, for a row that has to render what is stored.
pub fn ota_switches() -> (Option<bool>, Option<bool>) {
    let read = |value: i8| match value {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    };
    (
        read(OTA_TRANSCODE_CHOICE.load(std::sync::atomic::Ordering::Relaxed)),
        read(OTA_CC_CHOICE.load(std::sync::atomic::Ordering::Relaxed)),
    )
}

pub fn ota_env_set() -> bool {
    std::env::var(OTA_TRANSCODE_ENV).is_ok() || std::env::var(OTA_CC_ENV).is_ok()
}

/// Whether the live transcode is on right now (About reports it).
pub fn ota_transcode_on() -> bool {
    !matches!(
        ota_transcode_setting().as_deref(),
        Some(v) if v == "0" || v.eq_ignore_ascii_case("false")
    )
}

/// Is `bin` on PATH and runnable with `-version`/`--version`?
fn tool_available(bin: &str, version_arg: &str) -> bool {
    // no_console matters here as much as on the real run: this probe fires
    // at every session start, and an unflagged child flashes a console
    // window out of the GUI shell.
    no_console(Command::new(bin))
        .arg(version_arg)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub(crate) fn spawn_caption_recorder(dir: &Path, vtt_path: PathBuf) {
    // ccextractor is the fast path; ffmpeg's `movie ... [out0+subcc]` decodes
    // the same CEA-608/708 stream and is already a hard dependency — without
    // this fallback a Windows install (where ccextractor is not bundled and
    // not on PATH) showed no captions at all.
    let has_ccextractor = tool_available("ccextractor", "--version");
    let has_ffmpeg = has_ccextractor || tool_available("ffmpeg", "-version");
    if !has_ffmpeg {
        eprintln!("[media] captions: neither ccextractor nor ffmpeg is available — live TV captions disabled");
        return;
    }
    let capture = dir.join("cc-capture.ts");
    let dir = dir.to_path_buf();
    let rec = std::thread::Builder::new()
        .name("tuner-caption-rec".into())
        .spawn(move || {
            let mut last_len: u64 = 0;
            let mut idle_ticks: u32 = 0;
            // The CEA-608 field this session displays, once the language check
            // has settled on one (see `live_caption_cues`).
            let mut field: Option<&'static str> = None;
            // ccextractor is chunk-fast; the ffmpeg fallback decodes video to
            // recover A53 captions, so it runs less often and only after a
            // meaningful growth (a 30 s window at broadcast bitrates).
            let tick_ms = if has_ccextractor { 5_000 } else { 30_000 };
            loop {
                std::thread::sleep(Duration::from_millis(tick_ms));
                let len = std::fs::metadata(&capture).map(|m| m.len()).unwrap_or(0);
                if len == 0 {
                    // Deleted mid-session = teardown. Never created within
                    // ~4 min = the capture copy is disabled; stop quietly.
                    if last_len > 0 || !dir.exists() {
                        break;
                    }
                    idle_ticks += 1;
                    if idle_ticks > 24 {
                        break;
                    }
                    continue;
                }
                if len == last_len {
                    idle_ticks += 1;
                    if idle_ticks > 24 {
                        break; // no new broadcast data → gone
                    }
                    continue;
                }
                if !has_ccextractor && len < last_len + 8 * 1024 * 1024 {
                    continue; // not enough new broadcast data to pay for a pass
                }
                idle_ticks = 0;
                last_len = len;
                let Some(cues) = live_caption_cues(&dir, &capture, has_ccextractor, &mut field)
                else {
                    continue;
                };
                if cues.is_empty() {
                    continue;
                }
                let mut out = String::from("WEBVTT\n\n");
                for (start, end, text) in &cues {
                    out.push_str(&format!("{} --> {}\n{}\n\n", start, end, text));
                }
                let tmp = dir.join("cc.vtt.tmp");
                if std::fs::write(&tmp, out.as_bytes()).is_ok() {
                    let _ = std::fs::rename(&tmp, &vtt_path);
                }
            }
        });
    drop(rec); // detached: session teardown deletes the capture, thread exits
}

/// Which CEA-608 FIELD a live session displays, plus the cue cleanup.
///
/// Live captions follow the same preference as transcripts
/// (`caption_language`): field 1 (CC1) is decoded first, and only a language
/// mismatch pays for the second decode. The answer is remembered for the rest
/// of the session (`chosen`), because the ffmpeg fallback decodes a growing
/// video every 30 s and a permanent double pass would double that. A tick whose
/// cues are too sparse to classify does NOT lock the choice in — that is the
/// exact state in which a channel's two fields look identical, and locking on
/// field 1 is how the Ocean's Twelve Spanish track got picked.
///
/// Unlike the transcript path, a mismatch still DISPLAYS field 1: live captions
/// are an accessibility surface, and a blank screen because the preferred
/// language is not broadcast is worse than the language the channel sends.
fn live_caption_cues(
    dir: &Path,
    capture: &Path,
    has_ccextractor: bool,
    chosen: &mut Option<&'static str>,
) -> Option<Vec<(String, String, String)>> {
    let decode = |field: &'static str| -> Option<Vec<(String, String, String)>> {
        let raw = if has_ccextractor {
            extract_cues_with_ccextractor(dir, capture, field)
        } else {
            extract_cues_with_ffmpeg(dir, field)
        }?;
        // Same normalization the transcript path uses: tags/`\h` padding off,
        // music-only and roll-up-repeat cues dropped, control-byte residue
        // stripped. Live cue text used to be the raw decode.
        let cues = caption_transcript_cues(&raw);
        (!cues.is_empty()).then_some(cues)
    };
    choose_live_cues(&caption_language(), chosen, decode)
}

/// The field decision behind `live_caption_cues`, split out so it can be
/// exercised without ffmpeg or a capture file.
fn choose_live_cues<F>(
    pref: &str,
    chosen: &mut Option<&'static str>,
    decode: F,
) -> Option<Vec<(String, String, String)>>
where
    F: FnMut(&'static str) -> Option<Vec<(String, String, String)>>,
{
    let mut decode = decode;
    let spoken = |cues: &[(String, String, String)]| {
        cues.iter()
            .map(|c| c.2.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    };
    if let Some(field) = *chosen {
        if let Some(cues) = decode(field) {
            return Some(cues);
        }
        *chosen = None; // that field went quiet: probe again
    }
    let lock = |lang: Option<&str>| lang.is_some() || pref == "any";
    let first = decode("first");
    let first_lang = first.as_ref().and_then(|c| guess_language(&spoken(c)));
    if first.is_some() && caption_language_matches(pref, first_lang) {
        if lock(first_lang) {
            *chosen = Some("first");
        }
        return first;
    }
    if let Some(cues) = decode("second") {
        let lang = guess_language(&spoken(&cues));
        if caption_language_matches(pref, lang) {
            if lock(lang) {
                *chosen = Some("second");
            }
            return Some(cues);
        }
        if first.is_none() {
            *chosen = Some("second");
            return Some(cues);
        }
    }
    *chosen = first.as_ref().map(|_| "first");
    first
}

/// What one ccextractor pass over a capture produced.
///
/// The third outcome is the point: ccextractor only parses the container's
/// caption NALs, so it can answer "does this capture carry captions on this
/// field" in seconds, where the ffmpeg `subcc` bridge below answers the same
/// question by decoding every video frame.
enum CcPass {
    /// Captions, already converted to WebVTT-shaped cues.
    Cues(Vec<(String, String, String)>),
    /// It ran and the capture has none on this field: exit code 10, its
    /// documented "No captions were found in input".
    Empty,
    /// It could not run here at all (not installed, unreadable file), so only
    /// the caller's fallback can tell.
    Unavailable,
}

/// Run one ccextractor pass and classify the result.
///
/// `background` wraps the child in `low_priority`: a transcript has no
/// deadline, while the live recorder answers a 5 s tick and must not be
/// deprioritised under a tuner's own load.
fn ccextractor_pass(dir: &Path, capture: &Path, field: &str, background: bool) -> CcPass {
    let srt_tmp = dir.join("cc.srt.tmp");
    let _ = std::fs::remove_file(&srt_tmp);
    let mut cmd = no_console(Command::new("ccextractor"));
    if background {
        cmd = low_priority(cmd);
    }
    // This pass repeats every 5 s for the life of a TV session — without
    // CREATE_NO_WINDOW a console window pops up on every tick.
    let status = cmd
        .args([
            // -1 / -2 pin the CEA-608 field; without one ccextractor picks for
            // itself, which is the same coin flip as ffmpeg's `data_field=auto`.
            if field == "second" { "-2" } else { "-1" },
            "-out=srt",
            "-quiet",
            "-o",
            srt_tmp.to_string_lossy().as_ref(),
            capture.to_string_lossy().as_ref(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let text = std::fs::read_to_string(&srt_tmp).ok();
    let _ = std::fs::remove_file(&srt_tmp);
    classify_ccextractor(status.ok().and_then(|s| s.code()), text)
}

/// The exit-code contract behind `ccextractor_pass`, split out so it can be
/// exercised without ccextractor installed. 0 = usable output (an empty SRT
/// with 0 means "ran, wrote nothing"); 10 = no captions in the input; anything
/// else — including "could not spawn it" — means this box cannot answer.
fn classify_ccextractor(code: Option<i32>, srt: Option<String>) -> CcPass {
    match (code, srt) {
        (Some(0), Some(text)) => CcPass::Cues(srt_to_webvtt_cues(&text)),
        (Some(0), None) => CcPass::Cues(Vec::new()),
        (Some(10), _) => CcPass::Empty,
        _ => CcPass::Unavailable,
    }
}

/// ccextractor path for the LIVE recorder: the cues this tick, or nothing.
fn extract_cues_with_ccextractor(
    dir: &Path,
    capture: &Path,
    field: &str,
) -> Option<Vec<(String, String, String)>> {
    match ccextractor_pass(dir, capture, field, false) {
        CcPass::Cues(cues) => Some(cues),
        _ => None,
    }
}

/// ffmpeg fallback: the `movie` source exposes CEA-608/708 on `subcc`, so the
/// capture decodes to WebVTT without ccextractor. Runs with the session dir
/// as cwd: a Windows drive colon inside the filtergraph is an option
/// separator (the graph then tries to open "C").
fn extract_cues_with_ffmpeg(dir: &Path, field: &str) -> Option<Vec<(String, String, String)>> {
    let out = dir.join("cc-ffmpeg.vtt");
    let _ = std::fs::remove_file(&out);
    let ok = no_console(Command::new("ffmpeg"))
        .current_dir(dir)
        .args([
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-y",
            // No `auto` ("first field that appears"): a channel can send
            // English on CC1 and Spanish on CC3, and the decode must say which
            // one it wants.
            "-data_field",
            field,
            "-f",
            "lavfi",
            "-i",
            "movie=cc-capture.ts[out0+subcc]",
            "-map",
            "0:s",
            "-f",
            "webvtt",
            "cc-ffmpeg.vtt",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let text = if ok {
        std::fs::read_to_string(&out).ok()
    } else {
        None
    };
    let _ = std::fs::remove_file(&out);
    text.map(|t| webvtt_cues(&t))
}

/// Minimal WebVTT reader for ffmpeg's own output (`HH:MM:SS.mmm --> ...`).
/// `pub(crate)` for live caption translation, which re-times nothing and
/// needs exactly this parse.
pub(crate) fn webvtt_cues(text: &str) -> Vec<(String, String, String)> {
    let mut cues = Vec::new();
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        let Some((start, rest)) = line.split_once(" --> ") else {
            continue;
        };
        let start = start.trim();
        let end = rest.split_whitespace().next().unwrap_or("").trim();
        if !start.contains(':') || !end.contains(':') {
            continue; // cue settings/header noise
        }
        let mut body = String::new();
        while let Some(next) = lines.peek() {
            if next.trim().is_empty() {
                lines.next();
                break;
            }
            if !body.is_empty() {
                body.push('\n');
            }
            body.push_str(next.trim());
            lines.next();
        }
        let body = strip_vtt_tags(&body);
        if !body.is_empty() {
            cues.push((start.to_string(), end.to_string(), body));
        }
    }
    cues
}

/// Strip `<c>`, `<font ...>` and similar inline tags ffmpeg may emit.
fn strip_vtt_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.trim().to_string()
}

/// Convert an SRT text (ccextractor shape: "1\n00:00:01,000 --> ...\n lines")
/// into WebVTT (start, end, text) tuples, formatted MM:SS.mmm. Mirrors
/// scripts/captions.py's srt_to_vtt (ignores numeric cue indices, drops
/// component-timestamp-shaped text lines).
fn srt_to_webvtt_cues(srt: &str) -> Vec<(String, String, String)> {
    let mut cues: Vec<(String, String, String)> = Vec::new();
    let mut cur: Option<(f64, f64, Vec<String>)> = None;
    let ts = |s: &str| -> Option<(f64, f64)> {
        let mut parts = s.split("-->");
        let a = parts.next()?.trim();
        let b = parts.next()?.trim();
        let parse = |t: &str| -> Option<f64> {
            let t = t.trim();
            // SRT milliseconds use a COMMA (00:00:01,000); WebVTT uses a dot.
            let (hms, ms) = t.split_once(',').or_else(|| t.split_once('.'))?;
            let mut it = hms.split(':').flat_map(|p| p.parse::<f64>().ok());
            let h = it.next()?;
            let m = it.next()?;
            let s = it.next()?;
            Some(h * 3600.0 + m * 60.0 + s + ms.parse::<f64>().ok().unwrap_or(0.0) / 1000.0)
        };
        Some((parse(a)?, parse(b)?))
    };
    let fmt = |secs: f64| -> String {
        let h = (secs / 3600.0).floor();
        let m = ((secs - h * 3600.0) / 60.0).floor();
        let s = (secs - h * 3600.0 - m * 60.0).floor();
        let ms = ((secs - secs.floor()) * 1000.0 + 0.5) as u64;
        if h > 0.0 {
            format!("{:02}:{:02}:{:02}.{:03}", h, m, s, ms)
        } else {
            format!("{:02}:{:02}.{:03}", h * 60.0 + m, s, ms)
        }
    };
    for line in srt.lines() {
        let line = line.trim_end();
        if let Some((a, b)) = ts(line) {
            if let Some(c) = cur.take() {
                cues.push((fmt(c.0), fmt(c.1), c.2.join("\n")));
            }
            cur = Some((a, b, Vec::new()));
        } else if let Some(c) = cur.as_mut() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            if t.chars().all(|c| c.is_ascii_digit()) {
                continue;
            } // cue index
              // ccextractor pads with caption-position ASCII art — keep text
              // as-is otherwise.
            c.2.push(t.to_string());
        }
    }
    if let Some(c) = cur.take() {
        cues.push((fmt(c.0), fmt(c.1), c.2.join("\n")));
    }
    cues
}

// ---------------------------------------------------------------------------
// Embedded broadcast captions → transcript sidecars
// ---------------------------------------------------------------------------
//
// A programme that already publishes CEA-608/708 captions has published its
// transcript: no model, no GPU, ~30x realtime, and proper nouns spelled the
// way the show spells them (bench 2026-10-22: a 9-minute IPTV capture yielded
// 212 clean cues in 17 s; whisper on the same audio would have taken minutes
// and mangled the names). The capture advertises NO subtitle stream to
// ffprobe — the captions ride the H.264 bitstream as A53 SEI, which either
// ccextractor parses straight out of the container (preferred: no video
// decode) or the `subcc` bridge in `movie` recovers by decoding every frame.
// Every consumer downstream already reads
// `<stem>.vtt` (player captions, Transcript panel) and `<stem>.txt` (search,
// every Ollama summary/analysis/tag), so residue here needs no UI work.

/// The letters ffmpeg's `eia_608` decoder renders when it meets a control byte
/// it does not act on: the second field (CC3/CC4) carries the network's
/// packets in with the text, so its cues come back with a tail like `MMXE` or
/// `C@` glued to the last word. These are the only characters ever seen in
/// those tails (bench 2026-10-22, a Cinemax film's Spanish track).
const CEA608_ARTIFACT_CHARS: &str = "MXECP@";
/// The same residue also renders the odd `A` / uppercase letter between
/// control pairs (`MMXEC@…PA`), so the "this cue is nothing but residue" test
/// needs the wider set. It never applies to text that has a third character
/// outside it, so real speech is untouched.
const CEA608_NOISE_CHARS: &str = "MXECPA@";

/// Strip CEA-608 control-byte residue from a cue.
///
/// Field 2 decodes were unusable as transcripts without this: 118 of 214 cues
/// ended in a run like `…y medio.MM` / `…las fotos.C@`, and 30 cues were
/// nothing BUT the residue (`MMXEC@MMXEMMXEMMXEC@PA`), which the roll-up
/// dedupe cannot collapse because each repeat has a different length. The same
/// programme's English track (field 1) had zero — this only ever bites the
/// secondary service.
///
/// A run of two or more of these letters at the very end is a tail; a single
/// one is a real word ending (`PAM`, `AXE`). Legitimate text is left alone —
/// the English track's 215 cues come through byte-identical.
fn strip_cea608_artifacts(text: &str) -> String {
    let mut out = text.trim_end().to_string();
    loop {
        let stripped = out.trim_end_matches(|c: char| CEA608_ARTIFACT_CHARS.contains(c));
        if out.len() - stripped.len() < 2 {
            break;
        }
        out = stripped.trim_end().to_string();
    }
    // A cue made ONLY of the residue has no tail to find (`…C@PA` ends on a
    // letter that is not in the artifact pair set): drop it rather than emit
    // noise as dialogue.
    if out.chars().count() >= 3
        && out
            .chars()
            .all(|c| c.is_whitespace() || CEA608_NOISE_CHARS.contains(c))
    {
        return String::new();
    }
    out
}

/// CEA-608 arrives as literal `\h` padding, plus `<...>` styling spans, `♪`
/// markers, a leading speaker-change dash and rolled-up repeats. None of it
/// means anything to a summary or to the transcript search box.
fn caption_cue_text(raw: &str) -> String {
    let text = strip_vtt_tags(raw).replace("\\h", " ");
    // Collapse newlines/indent runs: a caption's line breaks are layout, and
    // whisper's cues are single lines.
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            pending_space = true;
            continue;
        }
        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        out.push(ch);
    }
    out = strip_cea608_artifacts(&out);
    // `♪` / `>>` alone is a music bed or a scene marker, not speech.
    if !out.chars().any(|c| c.is_alphanumeric()) {
        return String::new();
    }
    // A 608 speaker change is a leading dash; without names it is noise.
    if let Some(rest) = out.strip_prefix('-') {
        let trimmed = rest.trim_start();
        if !trimmed.is_empty() {
            out = trimmed.to_string();
        }
    }
    out
}

/// Normalize decoded captions into transcript cues, dropping what is not
/// speech and the roll-up repeats (a roll-up caption re-emits the previous
/// line with each new word).
fn caption_transcript_cues(cues: &[(String, String, String)]) -> Vec<(String, String, String)> {
    let mut out: Vec<(String, String, String)> = Vec::new();
    for (start, end, body) in cues {
        let text = caption_cue_text(body);
        if text.is_empty() || out.last().map(|c| c.2 == text).unwrap_or(false) {
            continue;
        }
        out.push((start.clone(), end.clone(), text));
    }
    out
}

/// Stamped into every caption-derived `<stem>.vtt`.
const CAPTION_SOURCE_NOTE: &str = "NOTE thedorey-source: broadcast-captions";
/// Followed by the transcript's language ("en", "es", ...): a Spanish caption
/// track used to be indistinguishable from an English one once it was text.
const CAPTION_LANGUAGE_NOTE: &str = "NOTE thedorey-language: ";

// ---------------------------------------------------------------------------
// Caption language
// ---------------------------------------------------------------------------

/// The language caption transcripts should be in: `en` by default, `any` to
/// keep whatever service the programme offers. Process-wide because the
/// capture watcher decides whether a caption transcript is usable without
/// holding the store; the About page seeds and updates it.
static CAPTION_LANGUAGE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub fn caption_language() -> String {
    CAPTION_LANGUAGE
        .lock()
        .ok()
        .and_then(|v| v.clone())
        .or_else(|| std::env::var("THEDOREY_CAPTION_LANG").ok())
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "en".to_string())
}

pub fn set_caption_language(lang: &str) {
    let lang = lang.trim().to_ascii_lowercase();
    if lang.is_empty() {
        return;
    }
    if let Ok(mut slot) = CAPTION_LANGUAGE.lock() {
        *slot = Some(lang);
    }
}

/// Does a transcript in `found` satisfy the preference? An UNKNOWN language is
/// accepted: throwing away captions we merely failed to classify would pay for
/// whisper instead (and lose the programme's own spellings).
fn caption_language_matches(pref: &str, found: Option<&str>) -> bool {
    pref == "any" || found.map(|l| l == pref).unwrap_or(true)
}

/// Coarse language of caption dialogue. This only has to separate the CEA-608
/// services a channel broadcasts (say Spanish on CC1 and English on CC3, or the
/// reverse) — never to classify arbitrary prose. Function words decide it, and
/// an unclear answer is `None`, which the caller accepts rather than discards.
fn guess_language(text: &str) -> Option<&'static str> {
    const WORDS: &[(&str, &[&str])] = &[
        (
            "en",
            &[
                "the", "and", "you", "that", "this", "what", "with", "have", "your", "were", "are",
                "was", "for", "not", "but", "they", "there", "just", "know", "we", "of", "to",
                "in", "is", "me", "my", "she", "he", "don't", "i'm",
            ],
        ),
        (
            "es",
            &[
                "que", "el", "la", "los", "las", "una", "de", "en", "es", "por", "para", "con",
                "se", "lo", "su", "al", "del", "como", "más", "pero", "muy", "está", "tengo",
                "qué", "cómo", "sí", "mi", "ya", "hay", "tú", "nos",
            ],
        ),
        (
            "fr",
            &[
                "les", "des", "une", "est", "qui", "pas", "pour", "dans", "avec", "sur", "vous",
                "nous", "je", "tu", "il", "elle", "mais", "plus", "au", "ce", "cette", "mon",
                "ton", "sont", "votre",
            ],
        ),
        (
            "de",
            &[
                "der", "die", "das", "und", "ist", "nicht", "ein", "eine", "mit", "für", "auf",
                "sich", "ich", "du", "wir", "sie", "aber", "auch", "noch", "wie", "dem", "den",
                "haben", "schon",
            ],
        ),
        (
            "pt",
            &[
                "não", "uma", "para", "com", "isso", "você", "ele", "ela", "mas", "muito", "está",
                "são", "do", "da", "os", "as", "é", "em", "um", "tem", "vai", "aqui",
            ],
        ),
        (
            "it",
            &[
                "che", "non", "per", "una", "sono", "questo", "quella", "gli", "della", "delle",
                "anche", "più", "mi", "ti", "si", "è", "ha", "ho", "cosa", "bene",
            ],
        ),
    ];
    let tokens: Vec<String> = text
        .to_lowercase()
        .split(|c: char| !(c.is_alphanumeric() || c == '\''))
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect();
    if tokens.len() < 12 {
        return None; // too little dialogue to tell anything apart
    }
    let mut scored: Vec<(usize, &'static str)> = WORDS
        .iter()
        .map(|(lang, words)| {
            (
                tokens
                    .iter()
                    .filter(|t| words.contains(&t.as_str()))
                    .count(),
                *lang,
            )
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0));
    let (best, best_lang) = scored[0];
    let runner_up = scored.get(1).map(|s| s.0).unwrap_or(0);
    (best >= 4 && best >= runner_up + 2).then_some(best_lang)
}

/// Captions only replace whisper when they actually COVER the programme: a
/// channel that captions a few seconds of a music block would otherwise starve
/// every summary. Below either floor, whisper still decides.
const CAPTION_MIN_CUES: usize = 5;
const CAPTION_MIN_CHARS: usize = 120;

fn caption_text_is_enough(cues: &[(String, String, String)]) -> bool {
    cues.len() >= CAPTION_MIN_CUES
        && cues.iter().map(|c| c.2.chars().count()).sum::<usize>() >= CAPTION_MIN_CHARS
}

/// Escape a file NAME for a `movie=` filtergraph argument (colons separate
/// filter options, so a bare `C:\…` path would be parsed as an option).
/// Callers run ffmpeg with the capture's parent as cwd and pass the basename,
/// so a path never enters the graph — only the characters a capture TITLE can
/// legitimately carry.
fn caption_filter_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        if matches!(ch, '\\' | ':' | '\'' | '[' | ']' | ',' | ';') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Write the transcript pair every consumer already reads: `<stem>.vtt`
/// (player captions + Transcript panel) and `<stem>.txt` (transcript search +
/// every Ollama analysis), in the exact `[MM:SS.mmm] text` shape
/// radio_stt.py's whisper batch emits.
fn write_transcript_sidecars(
    media: &Path,
    cues: &[(String, String, String)],
    language: Option<&str>,
) -> bool {
    write_stt_sidecars(media, cues, Some(CAPTION_SOURCE_NOTE), language)
}

/// The one sidecar writer, shared by every producer of a transcript: the
/// programme's own captions, the embedded whisper batch, and a remote
/// speech-to-text host. `note` is the WebVTT comment that records where the
/// text came from — `transcript_source_for` reads it (a caption NOTE means
/// "the programme's own spellings", anything else is machine transcription),
/// and every parser in the app skips NOTE lines.
pub(crate) fn write_stt_sidecars(
    media: &Path,
    cues: &[(String, String, String)],
    note: Option<&str>,
    language: Option<&str>,
) -> bool {
    if cues.is_empty() {
        return false;
    }
    let vtt = media.with_extension("vtt");
    let txt = media.with_extension("txt");
    let mut vtt_body = String::from("WEBVTT\n\n");
    if let Some(note) = note {
        vtt_body.push_str(note);
        vtt_body.push('\n');
    }
    if let Some(lang) = language {
        vtt_body.push_str(CAPTION_LANGUAGE_NOTE);
        vtt_body.push_str(lang);
        vtt_body.push('\n');
    }
    vtt_body.push('\n');
    let mut txt_body = String::new();
    for (start, end, text) in cues {
        vtt_body.push_str(&format!("{start} --> {end}\n{text}\n\n"));
        txt_body.push_str(&format!("[{start}] {text}\n"));
    }
    // tmp+rename: a half-written sidecar would look like a finished transcript
    // to every poller (and WebKitGTK caches the asset:// read).
    let tmp = vtt.with_extension("vtt.tmp");
    if std::fs::write(&tmp, vtt_body.as_bytes()).is_err() {
        return false;
    }
    if std::fs::rename(&tmp, &vtt).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    if std::fs::write(&txt, txt_body.as_bytes()).is_err() {
        // The .vtt is authoritative (the UI and the player poll it); a failed
        // .txt only costs search and analysis.
        eprintln!(
            "[media] caption transcript: could not write {}",
            txt.display()
        );
    }
    true
}

/// Decode one CEA-608 FIELD of a capture (`first` = CC1/CC2, `second` =
/// CC3/CC4) as WebVTT text.
///
/// ffmpeg's `eia_608` decoder defaults to `data_field=auto` — "the first field
/// that appears" — and that is a trap: a channel broadcasting a film with
/// Spanish captions on CC1 and English on CC3 produced a Spanish transcript on
/// a perfectly English channel (bench 2026-10-22, Ocean's Twelve on Cinemax:
/// the auto decode gave 194 Spanish cues, field 1 gives 187 English ones).
fn decode_caption_field(media: &Path, field: &str) -> Option<Vec<(String, String, String)>> {
    let (Some(parent), Some(name)) = (media.parent(), media.file_name()) else {
        return None;
    };
    // ccextractor FIRST whenever this box has it: it parses the container's
    // caption NALs without decoding a frame. MEASURED (Pi 4B, 2026-10-30,
    // Silent House on SYFY — 79 min of 1080p H.264 in a fragmented mp4):
    // ccextractor 99 s for 1,184 cues, where the `subcc` bridge below was
    // still running after 32 min at 115% of a core. That pass runs for EVERY
    // capture (recording_ai plus the startup backfill), on a box that is also
    // recording, so the difference is a background job that fits beside a live
    // transcode and one that owns the machine.
    //
    // An Empty answer is FINAL and deliberately does not fall through: asking
    // the same question again by decoding two hours of video is how a
    // caption-less capture spent a full core for half an hour. Only a box that
    // cannot run ccextractor at all (Windows: not bundled, not on PATH) pays
    // for the bridge.
    match ccextractor_pass(parent, media, field, true) {
        CcPass::Cues(cues) => {
            let cues = caption_transcript_cues(&cues);
            return (!cues.is_empty()).then_some(cues);
        }
        CcPass::Empty => {
            eprintln!(
                "[media] captions: ccextractor found none in field {} of {} — not decoding the video to confirm",
                if field == "second" { "2" } else { "1" },
                media.display()
            );
            return None;
        }
        CcPass::Unavailable => {}
    }
    let name = name.to_str()?;
    // `-f webvtt -` keeps the cues in memory: no temp file to leak, and the
    // only thing written is the final sidecar pair. Low priority: nothing is
    // waiting on this decode, and the kiosk is usually playing while it runs.
    let mut cmd = low_priority(no_console(Command::new("ffmpeg")));
    let output = cmd
        .current_dir(parent)
        .args([
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-data_field",
            field,
            "-f",
            "lavfi",
            "-i",
            &format!("movie={}[out0+subcc]", caption_filter_name(name)),
            "-map",
            "0:s",
            "-f",
            "webvtt",
            "-",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None; // this field carries no captions
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let cues = caption_transcript_cues(&webvtt_cues(&raw));
    (!cues.is_empty()).then_some(cues)
}

/// Decode a capture's embedded CEA-608/708 captions into transcript sidecars,
/// in the preferred language. False when the capture carries none (an
/// audio-only radio capture, a channel that never captioned), when they are too
/// sparse to summarize, when no available field is in the preferred language,
/// or when the capture is already transcribed.
///
/// Field 1 is tried first: CC1 is the programme's primary service, so a
/// matching pass costs one decode. Only a wrong-language field 1 pays for the
/// second pass, and a transcript in a language nobody asked for is NOT written
/// — whisper on the actual audio then produces the right language instead.
pub(crate) fn transcript_from_captions(media: &Path) -> bool {
    let Some(_guard) = try_caption_decode(media) else {
        return false;
    };
    transcript_from_captions_locked(media)
}

/// Serializes caption decoding across the whole process.
///
/// Two workers want the same capture: the AI pipeline (`recording_ai`, every
/// 3 min) and the startup caption backfill, and each decode is a full-core
/// ffmpeg over the programme. With nothing between them they decoded the SAME
/// film at the same time — two children at 150% and 110% of a core on a
/// 4-core Pi (bench 2026-10-29), which is exactly the window where playback
/// turned to mush. One caption decode at a time, whatever the caller.
static CAPTION_DECODE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Claim the caption decoder without waiting: a caller on a timer must not
/// park a worker behind a two-hour film. It retries on its next pass.
fn try_caption_decode(media: &Path) -> Option<std::sync::MutexGuard<'static, ()>> {
    match CAPTION_DECODE.try_lock() {
        Ok(guard) => Some(guard),
        Err(std::sync::TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => {
            eprintln!(
                "[media] caption decode is busy — {} waits for the next pass",
                media.display()
            );
            None
        }
    }
}

/// Claim the caption decoder, waiting if another pass is decoding. Used by the
/// backfill, which owns a dedicated thread and runs once per launch.
fn wait_for_caption_decode() -> std::sync::MutexGuard<'static, ()> {
    CAPTION_DECODE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn transcript_from_captions_locked(media: &Path) -> bool {
    if media.with_extension("vtt").is_file() {
        return false;
    }
    let pref = caption_language();
    for field in ["first", "second"] {
        let Some(cues) = decode_caption_field(media, field) else {
            continue;
        };
        if !caption_text_is_enough(&cues) {
            continue;
        }
        let spoken = cues
            .iter()
            .map(|c| c.2.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        let lang = guess_language(&spoken);
        if caption_language_matches(&pref, lang) {
            return write_transcript_sidecars(media, &cues, lang);
        }
        eprintln!(
            "[media] {} captions are {} but the caption language is {pref} — trying the other field",
            if field == "first" { "field 1" } else { "field 2" },
            lang.unwrap_or("an unknown language")
        );
    }
    false
}

/// Turn decoded WebVTT captions into the transcript pair, or `false` when they
/// do not cover the programme (see `caption_text_is_enough`).
fn write_caption_transcript(media: &Path, raw_vtt: &str) -> bool {
    let cues = caption_transcript_cues(&webvtt_cues(raw_vtt));
    if !caption_text_is_enough(&cues) {
        return false;
    }
    let spoken = cues
        .iter()
        .map(|c| c.2.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let lang = guess_language(&spoken);
    write_transcript_sidecars(media, &cues, lang)
}

/// Use a subtitle file that already sits next to a media file (a video
/// podcast's caption track, extracted during download) as its transcript.
/// Same sidecar pair, same `[MM:SS.mmm]` shape — the caller only has to skip
/// whisper afterwards.
pub fn transcript_from_subtitle_file(media: &Path, subtitles: &Path) -> bool {
    if media.with_extension("vtt").is_file() || !subtitles.is_file() {
        return false;
    }
    let Ok(raw) = std::fs::read_to_string(subtitles) else {
        return false;
    };
    write_caption_transcript(media, &raw)
}

/// Where a capture's transcript came from: the programme's own broadcast
/// captions (`"captions"`) or machine transcription (`"whisper"`). `None`
/// when there is no transcript at all.
pub fn transcript_source_for(media: &Path) -> Option<&'static str> {
    let vtt = media.with_extension("vtt");
    // Only the header matters; a 2 h transcript should not be read twice.
    let head = std::fs::read(&vtt).ok()?;
    let head = String::from_utf8_lossy(&head[..head.len().min(512)]);
    if !head.trim_start().starts_with("WEBVTT") {
        return None;
    }
    Some(if head.contains(CAPTION_SOURCE_NOTE) {
        "captions"
    } else {
        "whisper"
    })
}

/// The language a caption transcript is in (`en`, `es`, …), read from its NOTE.
/// `None` for whisper transcripts (which carry no note) and for transcripts
/// written before the note existed.
pub fn transcript_language_for(media: &Path) -> Option<String> {
    let vtt = media.with_extension("vtt");
    let head = std::fs::read(&vtt).ok()?;
    let head = String::from_utf8_lossy(&head[..head.len().min(512)]);
    head.lines()
        .find_map(|line| line.strip_prefix(CAPTION_LANGUAGE_NOTE))
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub(crate) fn ota_live_video_args() -> Vec<std::ffi::OsString> {
    ota_live_video_args_for_hw(
        ota_transcode_setting().as_deref(),
        ota_live_hw_encoder().as_ref(),
    )
}

/// A hardware H.264 encoder this box can actually drive for the live OTA
/// transcode.
///
/// VAAPI first (Intel/AMD iGPUs), then V4L2 mem2mem — the encoder built into
/// the VPU of Raspberry Pi-class boards. The two need different ffmpeg command
/// lines, and the VPU needs a second MUXING process on top (see
/// `ota_live_muxes_separately`), which is why the choice travels as a value
/// rather than as a bare device path.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum HwVideoEncoder {
    Vaapi(PathBuf),
    /// `h264_v4l2m2m`. No node is carried: ffmpeg's wrapper scans the
    /// `/dev/video*` devices for an H.264 mem2mem encoder and picks one itself
    /// (`bcm2835-codec-encode`, i.e. /dev/video11, on a Pi — and `-device` is
    /// not an option of this encoder at all).
    V4l2M2m,
}

/// Which hardware encoders exist at all (the probe decides whether one works).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HwVideoKind {
    Vaapi,
    V4l2M2m,
}

/// What `THEDOREY_HW_VIDEO` asked for. `pub(crate)` so About can explain a
/// software fallback by the same rule the probe used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HwChoice {
    /// Unset: the iGPU if it can encode, else the VPU.
    Auto,
    /// Software, whatever the box has.
    Off,
    Only(HwVideoKind),
}

/// Parse `THEDOREY_HW_VIDEO`. Pure, so the precedence is unit-tested without
/// the hardware the probes need.
///
/// `vaapi` / `/dev/dri…` and `v4l2m2m` / `/dev/video…` pin ONE encoder (with
/// the VAAPI node itself coming from `THEDOREY_OTA_VAAPI`, which keeps its
/// older meaning: a path pins the node, `0`/`false` disables VAAPI);
/// `0`/`false`/`software` forces software; an UNKNOWN value means software too
/// — a typo must not silently pick an encoder the user did not ask for.
pub(crate) fn hw_choice(setting: Option<&str>) -> HwChoice {
    match setting.map(str::trim).filter(|v| !v.is_empty()) {
        None => HwChoice::Auto,
        Some(v) if v.eq_ignore_ascii_case("vaapi") || v.starts_with("/dev/dri") => {
            HwChoice::Only(HwVideoKind::Vaapi)
        }
        Some(v) if v.eq_ignore_ascii_case("v4l2m2m") || v.starts_with("/dev/video") => {
            HwChoice::Only(HwVideoKind::V4l2M2m)
        }
        Some(_) => HwChoice::Off,
    }
}

/// The encoder the live OTA transcode should use, probed once per process:
/// a present render node is not a working driver and a present /dev/videoN is
/// not a working encoder, so every candidate gets one throwaway frame.
///
/// Probed lazily (first OTA session, or About's hardware card) — it spawns
/// ffmpeg, so it must never run on a poll.
pub(crate) fn ota_live_hw_encoder() -> Option<HwVideoEncoder> {
    static PROBED: OnceLock<Option<HwVideoEncoder>> = OnceLock::new();
    PROBED
        .get_or_init(|| {
            let choice = hw_choice(std::env::var("THEDOREY_HW_VIDEO").ok().as_deref());
            match choice {
                HwChoice::Off => None,
                HwChoice::Only(HwVideoKind::Vaapi) => {
                    ota_live_vaapi_device().map(HwVideoEncoder::Vaapi)
                }
                HwChoice::Only(HwVideoKind::V4l2M2m) => {
                    v4l2m2m_encode_probe().then_some(HwVideoEncoder::V4l2M2m)
                }
                HwChoice::Auto => ota_live_vaapi_device()
                    .map(HwVideoEncoder::Vaapi)
                    .or_else(|| v4l2m2m_encode_probe().then_some(HwVideoEncoder::V4l2M2m)),
            }
        })
        .clone()
}

/// True when the live HLS must be muxed by a SECOND ffmpeg process.
///
/// The VPU encoder repeats SPS/PPS in its bitstream, yet ffmpeg's hls muxer
/// writes each segment's header from the codec parameters it snapshotted
/// BEFORE the encoder produced its first packet — empty on a Pi — and drops
/// the in-band parameter sets. Every segment then comes out undecodable
/// (bench 2026-10-26, Pi 4B: each segment `ffprobe`d as `profile=unknown
/// width=0 height=0`, and every decode said "non-existing PPS 0 referenced";
/// the FIRST segment of the `segment` muxer was broken the same way, while a
/// plain single .ts kept its parameter sets).
///
/// One hop fixes all of it: encode to MPEG-TS on a pipe, then `-c copy` that
/// into the HLS muxer, which is a remux and therefore writes self-contained
/// segments (verified: every segment probes `High,1280x720`/`High,1920x1080`
/// and decodes clean). It costs one extra `-c copy` process — no re-encode.
pub(crate) fn ota_live_muxes_separately() -> bool {
    matches!(ota_live_hw_encoder(), Some(HwVideoEncoder::V4l2M2m))
}

/// One throwaway frame through the VPU encoder.
///
/// `/dev/video*` presence proves nothing — a Pi exposes ten of those nodes and
/// most are not encoders — and the encoder can be busy, out of firmware slots,
/// or missing entirely from the kernel. A real encode is the only honest
/// answer, exactly like the VAAPI probe.
fn v4l2m2m_encode_probe() -> bool {
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
    #[cfg(target_os = "linux")]
    {
        no_console(Command::new("ffmpeg"))
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:size=320x240:rate=30",
                "-t",
                "0.2",
                "-c:v",
                "h264_v4l2m2m",
                "-f",
                "null",
                "-",
            ])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

/// The `/dev/videoN` behind `h264_v4l2m2m`, for diagnostics only.
///
/// ffmpeg's m2m wrapper scans the nodes and picks the encoder itself (the
/// encoder takes no `-device` option), so this never feeds a command line —
/// About needs a node to report and a group to check. The kernel names each
/// node, which is the only honest way to find one: a Pi exposes ten
/// `/dev/video*` devices and just `/dev/video11` is
/// `bcm2835-codec-encode` (the rest are the ISP, the H.264 decoder, a
/// deinterlacer and friends). The lowest matching node wins, which is the
/// stable choice across boots.
pub(crate) fn v4l2m2m_encoder_node() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        let entries = std::fs::read_dir("/sys/class/video4linux").ok()?;
        let mut best: Option<(u32, PathBuf)> = None;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(index) = name
                .strip_prefix("video")
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            let Ok(label) = std::fs::read_to_string(entry.path().join("name")) else {
                continue;
            };
            if !label.to_ascii_lowercase().contains("encode") {
                continue;
            }
            if best.as_ref().map_or(true, |(n, _)| index < *n) {
                best = Some((index, PathBuf::from(format!("/dev/video{index}"))));
            }
        }
        best.map(|(_, node)| node)
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// The VAAPI render node this box can actually encode with, probed once per
/// process. It is the DEFAULT for the live OTA transcode; the software chain
/// is the fallback.
///
/// The iGPU is genuinely cheaper: 20 s of real 1080i ATSC costs libx264
/// 24.6 s of wall time, and the same frames take 7.1 s through VAAPI — a
/// live channel stops eating 3.5 of a 6-core box, and hardware encode runs
/// faster than realtime where x264 barely keeps up. Decode stays in software
/// on purpose: VAAPI decode measured SLOWER than the CPU here (9.0 s vs
/// 6.8 s), so only the encode moves.
///
/// Captions are NOT a reason to stay on the CPU: the earlier "VAAPI drops A53
/// through the HLS muxer" reading was a measurement error (a broken cue
/// counter, plus `-flags +a53cc`, which fails to open the output at all).
/// Bench 2026-10-23 on a real KPNX capture (MPEG-2 + CEA-608): libx264 and
/// h264_vaapi each yield 10/10 cues through HLS segments AND through the
/// `-c copy` that turns them into a recording — byte-for-byte the same count
/// as the app's caption pipeline sees.
///
/// `THEDOREY_OTA_VAAPI` pins the node: a path forces it, `0`/`false` keeps the
/// software chain. Unset probes `/dev/dri/renderD128`, which also covers the
/// usual failure — the process not being in the `render` group, where the
/// encoder cannot open the node at all.
pub(crate) fn ota_live_vaapi_device() -> Option<PathBuf> {
    static PROBED: OnceLock<Option<PathBuf>> = OnceLock::new();
    PROBED
        .get_or_init(|| {
            let setting = std::env::var("THEDOREY_OTA_VAAPI").ok();
            if matches!(setting.as_deref(), Some(v) if v == "0" || v.eq_ignore_ascii_case("false"))
            {
                return None;
            }
            let device = match setting.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                Some(path) => PathBuf::from(path),
                None if cfg!(target_os = "linux") => PathBuf::from("/dev/dri/renderD128"),
                None => return None,
            };
            if !device.exists() || !vaapi_encode_probe(&device) {
                return None;
            }
            Some(device)
        })
        .clone()
}

/// One throwaway frame through the hardware encoder: a present render node is
/// not a working driver (a half-installed i965/iHD pair fails right here).
fn vaapi_encode_probe(device: &Path) -> bool {
    no_console(Command::new("ffmpeg"))
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:size=320x240:rate=30",
            "-t",
            "0.2",
            "-init_hw_device",
        ])
        .arg(format!("vaapi=va:{}", device.display()))
        .args([
            "-vf",
            "format=nv12,hwupload",
            "-c:v",
            "h264_vaapi",
            "-f",
            "null",
            "-",
        ])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// The shared live-HLS OUTPUT tail every OTA session must end with: the
/// 4 s segment cadence, the 10-segment rolling window, the
/// delete_segments+append_list+omit_endlist flags, and the explicit AAC
/// audio encode. One helper, because the three spawn sites (Linux tuner
/// start, Linux watchdog respawn, Windows TSDuck plan) had already drifted:
/// the Windows plan omitted `-c:a aac` and `-hls_list_size 10` (ffmpeg's
/// default list size is 5, so Windows playlists kept ~20 s instead of the
/// Linux ~40 s every player's seek math assumes).
pub(crate) fn ota_live_hls_args(dir: &Path, playlist: &Path) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = [
        "-c:a",
        "aac",
        "-f",
        "hls",
        "-hls_time",
        "4",
        "-hls_list_size",
        "10",
        "-hls_flags",
        "delete_segments+append_list+omit_endlist",
        "-hls_segment_filename",
    ]
    .iter()
    .map(std::ffi::OsString::from)
    .collect();
    args.push(dir.join("seg%03d.ts").into_os_string());
    args.push(playlist.into());
    args
}

/// The live-HLS command line, assembled in ONE place so the start path and the
/// watchdog's respawn cannot drift apart.
///
/// Single process (iGPU VAAPI / software): the encoder muxes straight to HLS.
/// Two processes (the VPU — see `ota_live_muxes_separately`): `encode` writes
/// MPEG-TS to stdout, `mux` reads that pipe and does the HLS muxing.
pub(crate) struct OtaLiveArgs {
    pub encode: Vec<std::ffi::OsString>,
    pub mux: Option<Vec<std::ffi::OsString>>,
}

/// One rendition of the adaptive live-HLS ladder.
///
/// `live` IS today's single stream: source resolution, CRF 23 / maxrate
/// 4000k (or QP 26 on VAAPI). The two lower rungs cap the WIDTH and the
/// bitrate so a phone or a slow Wi-Fi link picks them instead of the full
/// stream. Widths are CAPPED, never raised (`min(w,iw)`): an SD subchannel
/// has no 1280-wide detail to upscale, it only gets the lower bitrate cap.
pub(crate) struct LiveVariant {
    pub name: &'static str,
    pub max_width: Option<u32>,
    pub crf: u32,
    pub maxrate_kbps: u32,
    pub bufsize_kbps: u32,
    pub qp: u32,
}

pub(crate) const LIVE_VARIANTS: [LiveVariant; 3] = [
    LiveVariant { name: "live", max_width: None, crf: 23, maxrate_kbps: 4000, bufsize_kbps: 8000, qp: 26 },
    LiveVariant { name: "mid", max_width: Some(1280), crf: 25, maxrate_kbps: 2000, bufsize_kbps: 4000, qp: 28 },
    LiveVariant { name: "lo", max_width: Some(854), crf: 27, maxrate_kbps: 1000, bufsize_kbps: 2000, qp: 30 },
];

/// Pure rule for whether a live OTA session should emit the adaptive ladder.
///
/// Only the single-process transcode shapes can do it: `-c:v copy` has no
/// encoder to scale, and the VPU shape (`mux_separately`) has ONE hardware
/// encoder plus a `-c copy` muxer, so it cannot make extra rungs. Default is
/// ON only for VAAPI: 1080i software x264 already runs slower than realtime
/// on the bench (24.6 s per 20 s), so three libx264 encodes would fall
/// further behind; an iGPU has the headroom (7.1 s per 20 s).
/// `THEDOREY_OTA_ADAPTIVE=0/false` turns it off; `1/true` forces it on for
/// software boxes too.
fn ota_live_adaptive_enabled_for(
    transcode: bool,
    hw: Option<&HwVideoEncoder>,
    mux_separately: bool,
    setting: Option<&str>,
) -> bool {
    if !transcode || mux_separately {
        return false;
    }
    match setting.map(str::trim).filter(|v| !v.is_empty()) {
        Some(v) if v == "0" || v.eq_ignore_ascii_case("false") => false,
        Some(_) => true,
        None => matches!(hw, Some(HwVideoEncoder::Vaapi(_))),
    }
}

/// The live session's own reading of the rule above, using the same
/// About/env switch and probed encoder the command builder uses.
pub(crate) fn ota_live_adaptive_enabled() -> bool {
    let hw = ota_live_hw_encoder();
    let mux_separately = matches!(hw, Some(HwVideoEncoder::V4l2M2m));
    let setting = std::env::var(THEDOREY_OTA_ADAPTIVE_ENV).ok();
    ota_live_adaptive_enabled_for(
        ota_transcode_on(),
        hw.as_ref(),
        mux_separately,
        setting.as_deref(),
    )
}

/// Env switch for the adaptive live ladder (same 0/false · 1/true vocabulary
/// as THEDOREY_OTA_TRANSCODE).
pub const THEDOREY_OTA_ADAPTIVE_ENV: &str = "THEDOREY_OTA_ADAPTIVE";

/// The single filtergraph that feeds all three encoders from one decode.
///
/// Split AFTER yadif so the deinterlace runs once; every `hwupload` targets
/// the `-filter_hw_device va` context, and the audio is split with
/// `aresample=async=1` (the same A/V-gap guard the single-stream chain
/// carries). Labels are `[v_<name>]` / `[a_<name>]` so the `-map` pairs
/// cannot drift from the `-var_stream_map` order.
fn live_adaptive_filter_graph(vaapi: bool) -> String {
    let mut g = String::from("[0:v:0]yadif=0:-1:1,split=3[v0][v1][v2];");
    for (i, v) in LIVE_VARIANTS.iter().enumerate() {
        g.push_str(&format!("[v{i}]"));
        if let Some(width) = v.max_width {
            g.push_str(&format!("scale=w='min({width},iw)':h=-2,"));
        }
        if vaapi {
            g.push_str(&format!("format=nv12,hwupload[v_{}]", v.name));
        } else {
            g.push_str(&format!("format=yuv420p[v_{}]", v.name));
        }
        g.push(';');
    }
    g.push_str("[0:a:0]aresample=async=1,asplit=3");
    for v in LIVE_VARIANTS.iter() {
        g.push_str(&format!("[a_{}]", v.name));
    }
    g
}

/// The adaptive live-HLS muxer tail: ONE ffmpeg output with three video
/// streams + three audio streams, the HLS muxer's own master playlist
/// (`master.m3u8`) and per-variant playlists (`%v.m3u8`). The variant named
/// `live` keeps the established `live.m3u8` / `live_seg%03d.ts` names so
/// OTA DVR captures, freshness checks and the resolution probe keep reading
/// the highest rendition. `independent_segments` is accurate because every
/// variant forces a keyframe on the same 4 s grid.
fn ota_live_adaptive_playlist_tail(dir: &Path) -> Vec<std::ffi::OsString> {
    let stream_map = LIVE_VARIANTS
        .iter()
        .enumerate()
        .map(|(i, v)| format!("v:{i},a:{i},name:{}", v.name))
        .collect::<Vec<_>>()
        .join(" ");
    let mut args: Vec<std::ffi::OsString> = Vec::new();
    for a in [
        "-f",
        "hls",
        "-hls_time",
        "4",
        "-hls_list_size",
        "10",
        "-hls_flags",
        "delete_segments+append_list+omit_endlist+independent_segments",
        "-master_pl_name",
        "master.m3u8",
        "-hls_segment_filename",
    ] {
        args.push(a.into());
    }
    args.push(dir.join("%v_seg%03d.ts").into_os_string());
    args.push("-var_stream_map".into());
    args.push(stream_map.into());
    args.push(dir.join("%v.m3u8").into_os_string());
    args
}

/// Pure adaptive command builder: `hw` None = software libx264, Some(Vaapi)
/// = the iGPU chain. VPU is never routed here (see the rule above).
fn ota_live_adaptive_args_for(
    input: &std::ffi::OsStr,
    dir: &Path,
    captions: bool,
    hw: Option<&HwVideoEncoder>,
) -> Vec<std::ffi::OsString> {
    let vaapi = match hw {
        Some(HwVideoEncoder::Vaapi(device)) => Some(device),
        _ => None,
    };
    eprintln!(
        "[media] live TV video: adaptive HLS ({}) with {} renditions",
        if vaapi.is_some() { "h264_vaapi" } else { "libx264" },
        LIVE_VARIANTS.len()
    );
    let mut args: Vec<std::ffi::OsString> = ["-hide_banner", "-loglevel", "error", "-y", "-i"]
        .iter()
        .map(std::ffi::OsString::from)
        .collect();
    args.push(input.into());
    if let Some(device) = vaapi {
        args.push("-init_hw_device".into());
        args.push(format!("vaapi=va:{}", device.display()).into());
        args.push("-filter_hw_device".into());
        args.push("va".into());
    }
    args.push("-filter_complex".into());
    args.push(live_adaptive_filter_graph(vaapi.is_some()).into());
    for v in LIVE_VARIANTS.iter() {
        args.push("-map".into());
        args.push(format!("[v_{}]", v.name).into());
        args.push("-map".into());
        args.push(format!("[a_{}]", v.name).into());
    }
    if vaapi.is_some() {
        // The i965 driver is CQP-only (see ota_live_video_args_for_hw): one
        // quantiser per rung, 26/28/30 matched to the CRF 23/25/27 ladder.
        args.push("-c:v".into());
        args.push("h264_vaapi".into());
        for (i, v) in LIVE_VARIANTS.iter().enumerate() {
            args.push(format!("-qp:v:{i}").into());
            args.push(v.qp.to_string().into());
        }
        // The HLS muxer writes master.m3u8 ONCE, at session start, and reads
        // each rung's BANDWIDTH from its declared stream bit_rate. Under CQP
        // h264_vaapi leaves bit_rate at 0, so all three rungs came out at the
        // audio-only 140800 and hls.js could not rank them. `-b:v` is only
        // metadata here (CQP ignores it: segment sizes are unchanged) and
        // publishes the rung's own cap as BANDWIDTH.
        for (i, v) in LIVE_VARIANTS.iter().enumerate() {
            args.push(format!("-b:v:{i}").into());
            args.push(format!("{}k", v.maxrate_kbps).into());
        }
    } else {
        for a in ["-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-a53cc", "1"] {
            args.push(a.into());
        }
        for (i, v) in LIVE_VARIANTS.iter().enumerate() {
            args.push(format!("-crf:v:{i}").into());
            args.push(v.crf.to_string().into());
            args.push(format!("-maxrate:v:{i}").into());
            args.push(format!("{}k", v.maxrate_kbps).into());
            args.push(format!("-bufsize:v:{i}").into());
            args.push(format!("{}k", v.bufsize_kbps).into());
        }
    }
    for a in ["-c:a", "aac", "-ac", "2", "-b:a", "128k"] {
        args.push(a.into());
    }
    for i in 0..LIVE_VARIANTS.len() {
        args.push(format!("-force_key_frames:v:{i}").into());
        args.push("expr:gte(t,n_forced*4)".into());
    }
    args.extend(ota_live_adaptive_playlist_tail(dir));
    if captions {
        // Same second output as the single-stream shape: only the encoder
        // half sees the raw tuner TS, so the caption recorder's whole-mux
        // copy rides here.
        for a in ["-map", "0", "-c", "copy", "-f", "mpegts"] {
            args.push(a.into());
        }
        args.push(dir.join("cc-capture.ts").into_os_string());
    }
    args
}

/// `input` is the decode source (`-` = the zap FIFO / dvr pump).
///
/// `adaptive` asks for the multi-rendition master playlist (see
/// `ota_live_adaptive_enabled`); it only takes effect on the single-process
/// transcode shapes and falls back to the one-stream command otherwise.
pub(crate) fn ota_live_args(
    input: &std::ffi::OsStr,
    dir: &Path,
    playlist: &Path,
    captions: bool,
    mux_separately: bool,
    adaptive: bool,
) -> OtaLiveArgs {
    let hw = ota_live_hw_encoder();
    if adaptive
        && !mux_separately
        && ota_transcode_on()
        && !matches!(hw, Some(HwVideoEncoder::V4l2M2m))
    {
        return OtaLiveArgs {
            encode: ota_live_adaptive_args_for(input, dir, captions, hw.as_ref()),
            mux: None,
        };
    }
    let mut encode: Vec<std::ffi::OsString> = ["-hide_banner", "-loglevel", "error", "-y", "-i"]
        .iter()
        .map(std::ffi::OsString::from)
        .collect();
    encode.push(input.into());
    encode.extend(ota_live_video_args());
    if mux_separately {
        encode.extend(
            ["-f", "mpegts", "pipe:1"]
                .iter()
                .map(std::ffi::OsString::from),
        );
    } else {
        encode.extend(ota_live_hls_args(dir, playlist));
    }
    if captions {
        // Second output: the untouched mux in MPEG-TS (whole mux — every
        // program's captions, like the CLI's capture). It rides the ENCODE
        // process because only that one sees the raw tuner TS: the transcoded
        // H.264 the muxing process receives has already stripped or converted
        // the A53 captions.
        encode.extend(
            [
                "-map",
                "0",
                "-c",
                "copy",
                "-f",
                "mpegts",
                dir.join("cc-capture.ts").to_string_lossy().as_ref(),
            ]
            .iter()
            .map(std::ffi::OsString::from),
        );
    }
    let mux = mux_separately.then(|| {
        let mut m: Vec<std::ffi::OsString> = [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            "pipe:0",
            "-c",
            "copy",
        ]
        .iter()
        .map(std::ffi::OsString::from)
        .collect();
        m.extend(ota_live_hls_args(dir, playlist));
        m
    });
    OtaLiveArgs { encode, mux }
}

/// ffmpeg stream/codec args for the live IPTV/radio timeshift buffer
/// (`start_stream_ts`).
///
/// `video = false` is the internet-radio buffer: no video at all. For video,
/// the audio always becomes stereo AAC (browsers cannot decode AC-3/E-AC-3
/// through MSE, and the stereo pin fixes the corrupt-5.1 ADTS header). The
/// video is copied unless `transcode_video`, which is the case for a source
/// whose video codec the browser engine does not implement — hls.js drops an
/// unsupported video PID and plays the channel as audio over a black screen
/// (MPEG-2 IPTV feeds, e.g. a 1080i mpeg2video + mp2 service; with AC-3 audio
/// too, nothing at all plays).
fn iptv_stream_codec_args(
    video: bool,
    transcode_video: bool,
    hw: Option<&HwVideoEncoder>,
) -> Vec<String> {
    if !video {
        return ["-vn", "-c:a", "aac", "-b:a", "128k"]
            .iter()
            .map(|s| s.to_string())
            .collect();
    }
    let mut args: Vec<String> = [
        "-map", "0:v:0?", "-map", "0:a:0?", "-c:a", "aac", "-ac", "2", "-b:a", "128k",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if transcode_video {
        args.extend(iptv_video_reencode_args(hw));
    } else {
        args.extend(["-c:v", "copy"].iter().map(|s| s.to_string()));
    }
    args
}

/// H.264 encode args for a source the browser cannot decode.
///
/// VAAPI when the box has a working iGPU encoder (the OTA probe: a present
/// render node is not a working driver), else libx264. V4L2 mem2mem is
/// deliberately NOT used here: its bitstream needs the second muxing process
/// the OTA path owns (`ota_live_muxes_separately`) or every HLS segment comes
/// out without usable SPS/PPS, and this buffer has no second process.
fn iptv_video_reencode_args(hw: Option<&HwVideoEncoder>) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    match hw {
        Some(HwVideoEncoder::Vaapi(device)) => {
            eprintln!(
                "[media] IPTV video: H.264 transcode on the iGPU (VAAPI {})",
                device.display()
            );
            args.push("-init_hw_device".into());
            args.push(format!("vaapi=va:{}", device.display()));
            for a in [
                "-c:v",
                "h264_vaapi",
                "-qp",
                "26",
                "-vf",
                // Software deinterlace (IPTV can be 1080i), then hand the
                // frame to the encoder; QP 26 is the measured match for
                // libx264 CRF 23 on this driver.
                "yadif=0:-1:1,format=nv12,hwupload",
            ] {
                args.push(a.into());
            }
        }
        _ => {
            eprintln!("[media] IPTV video: H.264 transcode (the source codec is not browser-playable)");
            for a in [
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-tune",
                "zerolatency",
                "-vf",
                "yadif=0:-1:1",
                "-pix_fmt",
                "yuv420p",
                "-crf",
                "23",
                "-maxrate",
                "4000k",
                "-bufsize",
                "8000k",
            ] {
                args.push(a.into());
            }
        }
    }
    // 2 s segments: a keyframe at every segment boundary keeps the HLS
    // playlist seekable without inflating the bitrate on a live feed.
    for a in ["-force_key_frames", "expr:gte(t,n_forced*2)"] {
        args.push(a.into());
    }
    args
}

/// Pure variant of the env flip for tests: `setting` is the raw env value
/// (None = unset). Unset/`1`/`true` → transcode; `0`/`false` → legacy copy.
fn ota_live_video_args_for(setting: Option<&str>) -> Vec<std::ffi::OsString> {
    ota_live_video_args_for_hw(setting, None)
}

/// As above with the hardware choice made explicit, so tests can pin either
/// side without touching the machine they run on.
fn ota_live_video_args_for_hw(
    setting: Option<&str>,
    hw: Option<&HwVideoEncoder>,
) -> Vec<std::ffi::OsString> {
    let transcode = !matches!(setting, Some(v) if v == "0" || v.eq_ignore_ascii_case("false"));
    if !transcode {
        eprintln!("[media] live TV video: -c:v copy (THEDOREY_OTA_TRANSCODE=0)");
        return vec!["-c:v".into(), "copy".into()];
    }
    let mut args: Vec<std::ffi::OsString> = Vec::new();
    match hw {
        Some(HwVideoEncoder::V4l2M2m) => {
            eprintln!(
                "[media] live TV video: H.264 transcode on the VPU (h264_v4l2m2m, 3500k)"
            );
            for a in ["-c:v", "h264_v4l2m2m", "-b:v", "3500k"] {
                args.push(a.into());
            }
            // The VPU is a memory-to-memory device: it takes planar YUV
            // straight out of system memory, so the deinterlace stays in
            // software (as it does for VAAPI) but there is no hwupload —
            // and no CQP/`-crf`/`-qp` knob either: its rate control is `-b:v`.
            for a in ["-vf", "yadif=0:-1:1,format=yuv420p"] {
                args.push(a.into());
            }
        }
        Some(HwVideoEncoder::Vaapi(device)) => {
            eprintln!(
                "[media] live TV video: H.264 transcode on the iGPU (VAAPI {})",
                device.display()
            );
            args.push("-init_hw_device".into());
            args.push(format!("vaapi=va:{}", device.display()).into());
            for a in ["-c:v", "h264_vaapi"] {
                args.push(a.into());
            }
            // The i965 driver is CQP-only: `-crf`, `-b:v` and every
            // `-rc_mode` except CQP are refused outright (EINVAL, no output),
            // so a fixed quantiser is the only knob that works here. QP 26 is
            // the measured match for libx264's CRF 23 on real ATSC: 20 s of
            // 1080i comes out 9 MB on both (QP 22 would be 18 MB, and with
            // CQP nothing caps it — `-maxrate` is inert without rate control).
            for a in ["-qp", "26"] {
                args.push(a.into());
            }
            // Deinterlace in software, then hand the frame to the encoder:
            // the hwupload is what keeps this a GPU encode at all.
            for a in ["-vf", "yadif=0:-1:1,format=nv12,hwupload"] {
                args.push(a.into());
            }
        }
        None => {
            eprintln!(
                "[media] live TV video: H.264 transcode (ATSC MPEG-2 is undecodable in browsers; \
                 THEDOREY_OTA_TRANSCODE=0 restores -c:v copy)"
            );
            for a in [
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-tune",
                "zerolatency",
                "-vf",
                "yadif=0:-1:1",
                "-pix_fmt",
                "yuv420p",
                // Constrained CRF (the CLI's 1080 tier): CRF self-adjusts per
                // channel (HD vs SD subchannels) while maxrate caps the
                // ceiling so corrupt RF can't blow up segment sizes.
                "-crf",
                "23",
                // Carry CEA-608/708 into the transcode. An OTA recording is a
                // `-c copy` of THIS HLS, so the encoder's A53 passthrough is
                // what puts the programme's captions (its transcript) in the
                // mp4. libx264 defaults to on; pin it so arg drift cannot
                // silently turn every broadcast recording into a whisper job.
                // (`-a53cc` is a libx264 option — h264_vaapi has no such
                // option and warns "not used for any stream"; it exports the
                // frame's CC side data unconditionally, verified 10/10 cues
                // through HLS and through the recording's `-c copy`.)
                "-a53cc",
                "1",
            ] {
                args.push(a.into());
            }
        }
    }
    // The bitrate ceiling caps a channel whose content suddenly gets busy, so
    // corrupt RF cannot blow up segment sizes. It is only meaningful for
    // libx264's CRF rate control — under VAAPI's CQP it is inert, which is why
    // that path's quantiser (above) is chosen to match CRF 23's bitrate — and
    // the VPU has no ceiling knob at all (`-b:v` is its only rate control),
    // where a stray `-maxrate` would just log "not used".
    if !matches!(hw, Some(HwVideoEncoder::V4l2M2m)) {
        for a in ["-maxrate", "4000k", "-bufsize", "8000k"] {
            args.push(a.into());
        }
    }
    // RF bit errors drop AC-3 frames → 3-4 s holes in the AAC timeline;
    // async=1 time-stretches over the gaps so the player never wedges
    // (bench-learned; async=1 ONLY — no first_pts=0, which desyncs the
    // audio/video timelines in Chrome).
    for a in ["-af", "aresample=async=1"] {
        args.push(a.into());
    }
    // Force a concrete downmix layout. Corrupt 5.1 AC-3 (RF bit errors on HD
    // main programs) makes the decoder emit frames with NO channel layout;
    // the AAC encoder then writes ADTS channel config 0 (undefined,
    // PCE-dependent) — hls.js/MSE (and ffmpeg's own decoder) reject EVERY
    // audio frame ("audio SourceBuffer error. MediaSource readyState: ended",
    // infinite mediaSourceRequiresReset loop; bench 2026-10-06). Stereo
    // downmix pins the ADTS header.
    for a in ["-ac", "2"] {
        args.push(a.into());
    }
    for a in ["-force_key_frames", "expr:gte(t,n_forced*4)"] {
        args.push(a.into());
    }
    args
}

/// Respawn the live HLS remux for a native-tuner session whose ffmpeg died
/// mid-watch. Same command shape as start_tuner_live's step 5 — literally the
/// same builder (`ota_live_args`), so a restart onto a VPU box brings its
/// second muxing process back too; the watchdog re-arms the pump on success.
#[cfg(all(target_os = "linux", not(mobile)))]
fn respawn_live_ffmpeg(
    s: &MediaSession,
) -> Result<(Child, Option<Child>, crate::native_tuner::DvrPumpHandle), String> {
    let dir = s
        .file_path
        .parent()
        .ok_or_else(|| "session dir missing".to_string())?;
    // Same env gates as the start path: captions ride the encoder, and the
    // VPU (two-process) shape is re-decided from the probed encoder.
    let captions_wanted = ota_captions_wanted();
    let mux_separately = ota_live_muxes_separately();
    let built = ota_live_args(
        std::ffi::OsStr::new("-"),
        dir,
        &s.file_path,
        captions_wanted,
        mux_separately,
        ota_live_adaptive_enabled(),
    );
    let err_log = dir.join("ffmpeg.err.log");
    let mut child = no_console(Command::new("ffmpeg"))
        .args(&built.encode)
        .stdin(Stdio::piped())
        .stdout(if mux_separately {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        // Append: a restart's first stderr lines should land after the
        // previous run's, not erase them.
        .stderr(
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&err_log)
                .map_err(|e| format!("cannot open ffmpeg stderr log: {e}"))?,
        )
        .spawn()
        .map_err(|e| format!("failed to restart ffmpeg HLS remux: {e}"))?;
    let muxer = match built.mux {
        Some(args) => {
            let Some(encoded) = child.stdout.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return Err("the encoder's stdout is missing — no HLS muxer".to_string());
            };
            match no_console(Command::new("ffmpeg"))
                .args(&args)
                .stdin(Stdio::from(encoded))
                .stdout(Stdio::null())
                .stderr(
                    std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&err_log)
                        .map_err(|e| format!("cannot open ffmpeg stderr log: {e}"))?,
                )
                .spawn()
            {
                Ok(m) => Some(m),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("failed to restart the HLS muxer: {e}"));
                }
            }
        }
        None => None,
    };
    // Every early return from here on owns both children (a dropped Child is
    // not killed, so leaking one would hold the session dir and the dongle).
    let killed = |child: &mut Child, muxer: &mut Option<Child>| {
        let _ = child.kill();
        let _ = child.wait();
        if let Some(m) = muxer.as_mut() {
            let _ = m.kill();
            let _ = m.wait();
        }
    };
    let Some(stdin) = child.stdin.take() else {
        let mut muxer = muxer;
        killed(&mut child, &mut muxer);
        return Err("ffmpeg stdin missing".to_string());
    };
    let adapter = s
        .native_tuner
        .as_ref()
        .map(|t| t.adapter)
        .ok_or_else(|| "no native tuner session".to_string())?;
    // If the pump can't start, the freshly spawned ffmpeg would block on an
    // empty stdin forever — kill it (and the muxer) before surfacing the error.
    let mut muxer = muxer;
    let pump = match crate::native_tuner::spawn_dvr_pump(adapter, stdin) {
        Ok(p) => p,
        Err(e) => {
            killed(&mut child, &mut muxer);
            return Err(e);
        }
    };
    Ok((child, muxer, pump))
}

/// Freshness probe for session output files: a live HLS playlist (or a
/// recording) counts as "producing" while its mtime is within 10 s of
/// now. A missing/unreadable file is fresh only during the first seconds
/// after the session started (ffmpeg hasn't flushed its first segment
/// yet) — afterwards it means the session is dead in practice.
fn playlist_fresh(path: &std::path::Path, started_at_ms: i64, now_ms: i64) -> bool {
    const FRESH_WINDOW_MS: i64 = 10_000;
    let mtime_ms = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    match mtime_ms {
        Some(mt) => now_ms - mt <= FRESH_WINDOW_MS,
        None => now_ms - started_at_ms <= FRESH_WINDOW_MS,
    }
}

/// How long a DVR capture may write NOTHING before its watcher treats the
/// pipeline as wedged. Long enough to ride out an ad break or a stalling CDN
/// segment (a healthy SD IPTV channel writes every few seconds), short enough
/// that the rest of a 40-minute airing can still be recorded.
const DVR_STALL_MS: i64 = 90_000;

/// Wall-clock mtime of a capture's output in ms. None when the file does not
/// exist yet — ffmpeg has not flushed its header/playlist.
fn capture_mtime_ms(path: &std::path::Path) -> Option<i64> {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

/// Has a still-running capture stopped producing? Liveness is output
/// freshness, never PID existence — the same rule the tuner and radio
/// watchers already apply — so this is deliberately about the FILE, not the
/// process.
///
/// A capture that has not written its first byte yet is judged from its own
/// start (the same startup grace `playlist_fresh` gives a fresh session).
fn capture_stalled(started_at_ms: i64, last_write_ms: Option<i64>, now_ms: i64) -> bool {
    let since = last_write_ms.unwrap_or(started_at_ms);
    now_ms - since >= DVR_STALL_MS
}

/// Kill an entire session pipeline by process group: SIGTERM (polite —
/// usually pointless for rtl_fm), 800 ms grace, then SIGKILL for the
/// whole group, and finally wait the direct child. Group-kill is what
/// makes teardown reliable: per-PID kills are how orphaned demods came
/// to hold the dongle.
#[cfg(not(windows))]
fn kill_process_group(pgid: i32, child: &mut Child) {
    let _ = Command::new("kill")
        .args(["-TERM", &format!("-{pgid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let deadline = std::time::Instant::now() + Duration::from_millis(800);
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => break,
        }
    }
    let _ = Command::new("kill")
        .args(["-KILL", &format!("-{pgid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.wait();
}

/// Windows teardown. There are no POSIX process groups here, and the POSIX
/// `kill` cannot stand in: Git's MSYS kill only addresses MSYS pids, so
/// `kill -TERM -<pgid>` either misses outright or hits an unrelated MSYS
/// process — and the pipeline's members are not even a Windows tree (radio
/// is `rtl_fm | ffmpeg`: the demod is a SIBLING holding the dongle, tracked
/// in `MediaSession::secondary` and killed by the caller). What /T does
/// cover is grandchildren (zap → ffmpeg), which is why the tree-kill rides
/// the tracked child exactly where the Java recording scheduler uses it.
#[cfg(windows)]
fn kill_process_group(_pgid: i32, child: &mut Child) {
    let pid = child.id().to_string();
    let tree_killed = no_console(Command::new("taskkill"))
        .args(["/F", "/T", "/PID", &pid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !tree_killed {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// The polite half of a teardown: SIGINT so ffmpeg writes its trailer, then
/// a hard kill if it doesn't take the hint. Linux only — on Windows there is
/// nothing to send: `kill -INT <pid>` reaches MSYS pids, never a console-less
/// ffmpeg, so the POSIX version burned its whole 5 s poll and then did the
/// same TerminateProcess. Same outcome, 5 s of stall less.
#[cfg(windows)]
fn polite_stop(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// The watcher's reap decision, extracted for a hermetic pin: reap when
/// the child exited, or when the output has been stale for ~6 s
/// (12 × 500 ms ticks) — the wedged-demod case where both processes stay
/// alive while the playlist freezes (rtl_fm ignores SIGTERM and outlives
/// every polite teardown). Public for the unit tests.
fn watcher_should_reap(exited: bool, stale: bool, stale_ticks: u32) -> bool {
    if exited {
        return true;
    }
    stale && stale_ticks >= 12
}

/// rtl_fm invocation for FM broadcast capture: wideband FM demod of the
/// carrier into mono S16LE PCM at 32 kHz (the classic wbfm preset with an
/// explicit tuner gain so weak stations still demodulate). Every consumer
/// (live HLS, recordings, RDS probe feeding ffmpeg) must declare the
/// matching raw format: `-f s16le -ar 32000 -ac 1`.
fn rtl_fm_command(frequency_khz: i64) -> (&'static str, Vec<String>) {
    (
        "rtl_fm",
        vec![
            "-f".into(),
            format!("{frequency_khz}k"),
            "-M".into(),
            "wbfm".into(),
            "-g".into(),
            "40".into(),
            "-".into(),
        ],
    )
}

/// Parse `atsc://rf=<rf>;program=<program>[;adapter=<n>]` into
/// (rf, program, adapter). Keys are case-insensitive, whitespace trimmed,
/// unknown keys ignored. `rf` also accepts the jar's aliases
/// frequency=/channel=/ch=, `adapter` accepts tuner=. A keyless part
/// (`atsc://7.1`) is the rf channel itself. Public so dvr.rs shares the
/// same parsing for scheduled recordings.
pub fn parse_atsc_url_for_tuning(url: &str) -> Option<(String, Option<String>, Option<u32>)> {
    let trimmed = url.trim();
    if !trimmed.starts_with("atsc://") {
        return None;
    }
    let mut rf: Option<String> = None;
    let mut program: Option<String> = None;
    let mut adapter: Option<u32> = None;
    for part in trimmed.trim_start_matches("atsc://").split(';') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        match part.split_once('=') {
            Some((k, v)) => match k.trim().to_ascii_lowercase().as_str() {
                "rf" | "frequency" | "channel" | "ch" => rf = Some(v.trim().to_string()),
                "program" => program = Some(v.trim().to_string()),
                "adapter" | "tuner" => adapter = v.trim().parse().ok(),
                _ => {}
            },
            // Keyless part: `atsc://7.1` style — the rf channel itself.
            None => {
                if rf.is_none() {
                    rf = Some(part.to_string());
                }
            }
        }
    }
    rf.map(|rf| (rf, program, adapter))
}

/// Resolve an rf token to an ATSC center frequency in Hz (jar parity):
/// raw Hz (≥ 1 MHz, snapped to the nearest channel center within 3.5 MHz),
/// a channel number (2-69), or explicit UHF-/VHF- forms. Public so dvr.rs
/// shares the same parsing for scheduled recordings.
pub fn resolve_atsc_frequency_hz(token: &str) -> Option<i64> {
    let mut t = token.trim().to_ascii_uppercase();
    for prefix in ["RF-", "CHANNEL-", "CH-"] {
        if let Some(rest) = t.strip_prefix(prefix) {
            t = rest.to_string();
            break;
        }
    }
    if let Ok(numeric) = t.parse::<i64>() {
        if numeric >= 1_000_000 {
            return normalize_atsc_frequency_hz(numeric);
        }
        return atsc_channel_to_frequency_hz(numeric as i32);
    }
    if let Some(rest) = t.strip_prefix("UHF-") {
        // Jar parity: an explicit UHF- prefix only accepts the UHF band.
        let channel = rest.parse::<i32>().ok()?;
        if !(14..=69).contains(&channel) {
            return None;
        }
        return atsc_channel_to_frequency_hz(channel);
    }
    if let Some(rest) = t.strip_prefix("VHF-") {
        // Jar parity: an explicit VHF- prefix only accepts the VHF band.
        let channel = rest.parse::<i32>().ok()?;
        if !(2..=13).contains(&channel) {
            return None;
        }
        return atsc_channel_to_frequency_hz(channel);
    }
    None
}

/// ATSC terrestrial: 6 MHz slots — VHF 2-6 from 57 MHz, VHF 7-13 from
/// 177 MHz, UHF 14-69 from 473 MHz.
fn atsc_channel_to_frequency_hz(channel: i32) -> Option<i64> {
    crate::tuner::atsc_center_frequency_hz(channel)
}

/// Snap a raw frequency onto the nearest ATSC channel center; reject when
/// it is clearly outside the broadcast bands.
fn normalize_atsc_frequency_hz(input_hz: i64) -> Option<i64> {
    let mut best: Option<(i64, i64)> = None; // (freq, diff)
    for channel in 2..=69 {
        if let Some(center) = atsc_channel_to_frequency_hz(channel) {
            let diff = (center - input_hz).abs();
            if best.map(|(_, d)| diff < d).unwrap_or(true) {
                best = Some((center, diff));
            }
        }
    }
    match best {
        Some((freq, diff)) if diff <= 3_500_000 => Some(freq),
        _ => None,
    }
}

/// Adapters under /dev/dvb (0..=7 tried in order by discovery callers, so
/// this only enumerates what actually exists).
fn find_dvb_adapters() -> Vec<u32> {
    let mut found = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/dev/dvb") {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if let Some(num) = name.strip_prefix("adapter") {
                if let Ok(n) = num.parse::<u32>() {
                    found.push(n);
                }
            }
        }
    }
    found.sort_unstable();
    found.dedup();
    found
}

/// A tuner is usable only when its demux0 character node exists.
fn has_demux_node(adapter: u32) -> bool {
    Path::new(&format!("/dev/dvb/adapter{adapter}/demux0")).exists()
}

/// Find the channel-file section name whose SERVICE_ID matches the program
/// number. dvbv5-scan writes blocks like:
///   [Comet]\n VCHANNEL = 3.2\n SERVICE_ID = 2\n VIDEO_PID = ...
/// Returns the section name EXACTLY as written (dvbv5-scan pads names with
/// trailing spaces to the longest entry's width, and dvbv5-zap matches the
/// name byte-for-byte), or None when not found. Callers must trim() before
/// displaying; the raw value must go to dvbv5-zap.
/// Services found in a dvbv5-scan output file as "NAME(sid)" — the
/// actionable content of a stale-mapping failure (Phoenix repacked its
/// ATSC frequencies in 2019-20: the rf is right, the program ids moved).
fn list_services(channels_conf: &Path) -> Vec<String> {
    let content = std::fs::read_to_string(channels_conf).unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    let mut current_name: Option<String> = None;
    for line in content.lines() {
        let line = line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            current_name = Some(line[1..line.len() - 1].to_string());
            continue;
        }
        if let Some(rest) = line.strip_prefix("SERVICE_ID") {
            let rest = rest.trim_start_matches(|c: char| c == '=' || c.is_whitespace());
            if let (Some(name), Ok(sid)) = (current_name.clone(), rest.trim().parse::<u32>()) {
                out.push(format!("{name}({sid})"));
            }
        }
    }
    out
}

fn service_name_for_program(channels_conf: &Path, program: u32) -> Option<String> {
    let content = std::fs::read_to_string(channels_conf).ok()?;
    let mut current_name: Option<String> = None;
    for line in content.lines() {
        let line = line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            // New section: reset, remember the (raw) name.
            current_name = Some(line[1..line.len() - 1].to_string());
            continue;
        }
        if let Some(rest) = line.strip_prefix("SERVICE_ID") {
            let rest = rest.trim_start_matches(|c: char| c == '=' || c.is_whitespace());
            if rest.trim().parse::<u32>().ok() == Some(program) {
                return current_name;
            }
        }
    }
    None
}

/// Parse a capture file name back into (title, channel, started_ms). Native
/// captures are written as `<Title>_<epochMs>.<ext>` (spawn_session) with
/// Title = `Show__Channel` — or `Show__Channel__Episode` — so the trailing
/// all-digit segment (≥12 digits: an epoch-ms stamp, never a date) splits
/// the stamp off, and the last `__` segment is the channel. Returns None
/// when the name carries no epoch stamp (the caller falls back to mtime).
fn parse_capture_file_name(stem: &str) -> Option<(String, Option<String>, i64)> {
    let (title_part, stamp) = stem.rsplit_once('_')?;
    if stamp.len() < 12 || !stamp.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let started_ms: i64 = stamp.parse().ok()?;
    let segments: Vec<&str> = title_part.split("__").filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return None;
    }
    // Channel is the last `__` segment; the show title is everything before
    // it (itself possibly containing `__` from sanitized punctuation, e.g.
    // "Deadly_60_S7__Ep_8" from "Deadly 60 S7: Ep 8").
    let (show, channel) = if segments.len() > 1 {
        (
            segments[..segments.len() - 1].join("__"),
            Some(segments[segments.len() - 1].to_string()),
        )
    } else {
        (segments[0].to_string(), None)
    };
    Some((show, channel, started_ms))
}

/// Directory-name prefixes of the ephemeral HLS sessions (see `stop`'s
/// `is_live` set): live TV, OTA radio, the streaming-radio STT capture and the
/// streaming-radio pause/rewind buffer. Each dir is `<prefix><session id>`
/// (`live-media-1793651745173-6`) and `stop` removes it — but a session that
/// outlived the PROCESS (a deploy restart, a crash, the OOM killer) leaves its
/// dir behind, and nothing else sweeps it: retention deliberately skips every
/// `-media-` scratch dir, so they accumulated for days on the bench (six dirs,
/// 620 MB, the oldest weeks old).
pub const SESSION_DIR_PREFIXES: [&str; 5] = [
    "live-media-",
    "radio-live-media-",
    "radio-hd-media-",
    "radio-stt-media-",
    "radio-ts-media-",
];

/// The session id inside a scratch dir name, if this is one of ours.
/// `live-media-1793651745173-6` → `media-1793651745173-6`. A name that only
/// LOOKS similar (someone's `live-media-notes` folder) answers None.
fn session_id_from_dir_name(name: &str) -> Option<String> {
    let prefix = SESSION_DIR_PREFIXES
        .iter()
        .find(|p| name.starts_with(**p))?;
    // `<prefix><epochMs>-<seq>`: the prefix already carries the `media-` half
    // of the id, so what is left is exactly the two numeric parts.
    let (at, seq) = name[prefix.len()..].split_once('-')?;
    if at.is_empty() || seq.is_empty() {
        return None;
    }
    if !at.chars().all(|c| c.is_ascii_digit()) || !seq.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(format!("media-{at}-{seq}"))
}

/// Remove ephemeral session directories no live session owns.
///
/// Two rules, both load-bearing: a dir whose session id is still in the
/// registry is never touched (a wedged-but-live session may have stopped
/// writing), and a dir modified within `min_age` is left alone (segments land
/// every 2-4 s, so a real writer is far inside that window, and a session
/// being torn down removes its own dir). Everything else is a leftover from a
/// previous process and is deleted. Returns the removed dir names.
pub fn sweep_session_dirs_at(
    root: &Path,
    live: &std::collections::HashSet<String>,
    min_age: std::time::Duration,
    now: std::time::SystemTime,
) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(id) = session_id_from_dir_name(&name) else {
            continue;
        };
        if live.contains(&id) {
            continue;
        }
        let path = entry.path();
        if !std::fs::metadata(&path).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let age = newest_mtime(&path)
            .and_then(|m| now.duration_since(m).ok())
            .unwrap_or_default();
        if age < min_age {
            continue;
        }
        if std::fs::remove_dir_all(&path).is_ok() {
            removed.push(name);
        }
    }
    removed
}

/// The newest timestamp in a session dir: the dir itself and any file directly
/// inside it. A live writer appends a NEW segment file every 2-4 s, and adding
/// an entry updates the dir's mtime on ext4 — but appending to an existing one
/// (ffmpeg's partial segment) does not, so the children are what the age check
/// must trust.
fn newest_mtime(path: &Path) -> Option<std::time::SystemTime> {
    // The newest CHILD wins when there is one: that is when the session last
    // wrote, and it is what moves when ffmpeg appends to a segment already
    // there (the dir's own mtime only moves when an entry is created or
    // removed). An empty dir has nothing to write into, so its own mtime is
    // the only evidence.
    let mut child_newest: Option<std::time::SystemTime> = None;
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            if let Ok(t) = entry.metadata().and_then(|m| m.modified()) {
                child_newest = Some(match child_newest {
                    Some(n) if n > t => n,
                    _ => t,
                });
            }
        }
    }
    child_newest.or_else(|| std::fs::metadata(path).ok().and_then(|m| m.modified().ok()))
}

/// Sweep the session dirs the CURRENT process cannot own, using the live
/// registry. Called once at startup (the only time a leftover can exist: a
/// running app removes a session's dir when it stops it), so it logs what it
/// took rather than silently reclaiming hundreds of megabytes.
pub fn sweep_abandoned_session_dirs(root: &Path) -> usize {
    let live: std::collections::HashSet<String> = {
        let sessions = sessions().sessions.lock().unwrap();
        sessions.keys().cloned().collect()
    };
    let removed = sweep_session_dirs_at(
        root,
        &live,
        std::time::Duration::from_secs(600),
        std::time::SystemTime::now(),
    );
    if !removed.is_empty() {
        eprintln!(
            "[media] removed {} abandoned session dir(s) from a previous run: {}",
            removed.len(),
            removed.join(", ")
        );
    }
    removed.len()
}

/// Reconcile the recordings library with the recordings directory: index
/// capture files whose session ended without a graceful finalize (process
/// killed, crash, power loss) — the watcher thread that upserts on child
/// exit dies with the process, so those files sit on disk with no library
/// row and never show up in the recordings view. File names carry the
/// metadata (same shape spawn_session writes); unparsable names fall back
/// to the file mtime and bare stem. Returns the number of rows added.
pub fn reconcile_recordings(store: &Store, dir: &Path) -> Result<usize, String> {
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    let known = store.recordings_paths()?;
    let mut added = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "mp4" | "m4a" | "webm" | "ts" | "mkv") {
            continue;
        }
        let file_path = path.to_string_lossy().into_owned();
        if known.contains(&file_path) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let (title, channel, started_ms) =
            parse_capture_file_name(&stem).unwrap_or((stem, None, 0));
        let started_at = match started_ms {
            ms if ms > 0 => iso_from_ms(ms),
            _ => iso_from_ms(
                meta.modified()
                    .ok()
                    .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or_else(now_ms),
            ),
        };
        // .m4a captures are HD-radio; everything else in this dir is a
        // video capture (IPTV/OTA timeshift).
        let kind = if ext == "m4a" { "radio" } else { "iptv" };
        store.recordings_upsert(
            &file_path,
            kind,
            Some(&title),
            channel.as_deref(),
            &started_at,
            0, // duration unknown for orphaned files; size + dates still sort/label them
            meta.len() as i64,
            &ext,
        )?;
        added += 1;
    }
    Ok(added)
}

#[derive(Debug, PartialEq, Eq)]
enum Mp4Shape {
    /// moov present, no fragments — normal seekable file.
    Complete,
    /// Fragmented MP4 (live capture output): playable, but no duration/seek index.
    Fragmented,
    /// No moov: an old `+faststart` capture that was killed before ffmpeg
    /// wrote its index. The samples are raw; nothing can rebuild them.
    Unrecoverable,
}

fn classify_mp4(path: &Path) -> std::io::Result<Mp4Shape> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path)?;
    let len = f.metadata()?.len();
    let (mut pos, mut moov, mut moof) = (0u64, false, false);
    while pos + 8 <= len {
        f.seek(SeekFrom::Start(pos))?;
        let mut h = [0u8; 8];
        f.read_exact(&mut h)?;
        let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
        match &h[4..8] {
            b"moov" => moov = true,
            b"moof" => moof = true,
            _ => {}
        }
        if size == 1 {
            let mut b = [0u8; 8];
            f.read_exact(&mut b)?;
            size = u64::from_be_bytes(b);
        }
        // size 0 = "to end of file" (an unfinished mdat).
        if size < 8 {
            break;
        }
        pos += size;
    }
    Ok(match (moov, moof) {
        (false, _) => Mp4Shape::Unrecoverable,
        (true, true) => Mp4Shape::Fragmented,
        (true, false) => Mp4Shape::Complete,
    })
}

/// Capture start from the file name (`Show_Channel_1792498265818.mp4`) — the
/// recorder stamps spawn time there, so a startup recovery can tell a capture
/// that ended early from one that simply ran short.
fn capture_started_ms_from_name(name: &str) -> Option<i64> {
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name);
    let tail = stem.rsplit('_').next()?;
    tail.parse::<i64>()
        .ok()
        .filter(|ms| *ms > 1_000_000_000_000)
}

/// Recovery-time verdict for a capture nobody watched end: if the file holds
/// far less video than the span between spawn and last write, the capture died
/// mid-stream (source dropped, app killed). Returned as the row's note so the
/// stub is not presented as a complete recording.
fn recovered_capture_note(path: &Path, name: &str, duration_secs: i64) -> Option<String> {
    if duration_secs <= 0 {
        return None;
    }
    let started = capture_started_ms_from_name(name)?;
    let ended = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    let span = (ended - started) / 1000;
    if span <= 120 {
        return None; // too short to judge
    }
    // 20% tolerance: segment boundaries, the DVR's 5 s slack and ffprobe
    // rounding must never make a normal capture look failed.
    if duration_secs * 100 >= span * 80 {
        return None;
    }
    Some(format!(
        "capture ended early — {} min of video for a {} min window (network drop or app exit)",
        (duration_secs / 60).max(1),
        (span / 60).max(1)
    ))
}

fn probe_duration_secs(path: &Path) -> i64 {
    no_console(Command::new("ffprobe"))
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=nw=1:nk=1",
        ])
        .arg(path)
        .output()
        .ok()
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .trim()
                .parse::<f64>()
                .ok()
        })
        .map(|d| d.round() as i64)
        .unwrap_or(0)
}

/// The video size a live session is actually encoding, probed from the FIRST
/// segment in its session dir.
///
/// The live HLS is transcoded but never SCALED, so this is the source's raster:
/// a 480i subchannel measures 704x480 while the 1080i main on the same mux
/// measures 1920x1080 — which is exactly the difference the capacity budget
/// needs (an SD capture is a third of an HD one). The two earliest segments are
/// tried in order (the newest is mid-write, and the first can be too); a missing
/// ffprobe or an unreadable segment just leaves the channel HD-priced.
#[cfg(not(windows))]
fn probe_hls_resolution(dir: &Path) -> Option<(u32, u32)> {
    let mut live_segments: Vec<PathBuf> = Vec::new();
    let mut segments: Vec<PathBuf> = Vec::new();
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name.starts_with("live_seg") && name.ends_with(".ts") {
            // Adaptive ladder: `live_seg*` is the source-resolution rung (the
            // `mid_`/`lo_` siblings are the scaled ones and must NOT be read
            // as the channel's format).
            live_segments.push(entry.path());
        } else if name.starts_with("seg") && name.ends_with(".ts") {
            segments.push(entry.path());
        }
    }
    let mut segments = if live_segments.is_empty() { segments } else { live_segments };
    segments.sort();
    segments.iter().take(2).find_map(|segment| {
        let output = no_console(Command::new("ffprobe"))
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
            ])
            .arg(segment)
            .output()
            .ok()?;
        parse_ffprobe_size(&String::from_utf8_lossy(&output.stdout))
    })
}

/// The first video stream's `width,height` out of ffprobe's csv output.
///
/// An ATSC mux can carry MORE than one video stream, and ffprobe then answers
/// one `w,h` line per match — two lines with a blank between on a Phoenix PBS
/// subchannel (bench 2026-10-26), whose second line made a whole-output parse
/// fail (`"480\n\n720,480"` is not a height). The FIRST non-empty line is the
/// stream the encode maps, and every line of a mux agrees on the raster anyway.
fn parse_ffprobe_size(text: &str) -> Option<(u32, u32)> {
    let first = text.lines().find(|line| !line.trim().is_empty())?;
    let (width, height) = first.trim().split_once(',')?;
    let (width, height) = (width.trim().parse().ok()?, height.trim().parse().ok()?);
    (width > 0 && height > 0).then_some((width, height))
}

/// `probe_hls_resolution` for the moment a session starts producing.
///
/// A session counts as locked/playable as soon as its PLAYLIST is non-empty,
/// and the muxer's first `.ts` segment lands a moment later — so a single
/// immediate probe found no segment at all and priced EVERY programme as HD,
/// including the in-flight session's own format. Measured on a Pi 4B
/// (2026-10-26): "[media] rf=18;program=3 video size unknown — priced as HD"
/// for a 480i subchannel, which refused the second SD capture of the evening a
/// slot the box could carry. The wait is bounded and only paid while the first
/// segment is still missing.
#[cfg(not(windows))]
fn probe_hls_resolution_when_ready(dir: &Path) -> Option<(u32, u32)> {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(resolution) = probe_hls_resolution(dir) {
            return Some(resolution);
        }
        if std::time::Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(400));
    }
}

/// Remux fragmented captures (every live capture, interrupted or cleanly
/// stopped) into a regular faststart MP4 so they get a duration and
/// seeking, and refresh the index row. Run at startup when no capture is
/// writing; never call while sessions are active. Files with no moov are
/// reported and left alone. Returns the number finalized.
pub fn finalize_recordings(store: &Store, dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut done = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        if name.ends_with(".mp4.part") {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        if !path.is_file() || !name.to_ascii_lowercase().ends_with(".mp4") {
            continue;
        }
        // A capture started after launch is still being written.
        let recently_written = std::fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| m.elapsed().ok())
            .map(|e| e < Duration::from_secs(120))
            .unwrap_or(true);
        if recently_written {
            continue;
        }
        match classify_mp4(&path) {
            Ok(Mp4Shape::Fragmented) => {}
            Ok(Mp4Shape::Unrecoverable) => {
                eprintln!(
                    "[recordings] {name}: no moov index (unfinalized legacy capture) — unplayable"
                );
                continue;
            }
            _ => continue,
        }
        let tmp = path.with_file_name(format!("{name}.part"));
        let ok = no_console(Command::new("ffmpeg"))
            .args(["-nostdin", "-y", "-v", "error", "-i"])
            .arg(&path)
            .args(["-c", "copy", "-movflags", "+faststart", "-f", "mp4"])
            .arg(&tmp)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok || std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&tmp);
            eprintln!("[recordings] {name}: finalize remux failed");
            continue;
        }
        let size = std::fs::metadata(&path)
            .map(|m| m.len() as i64)
            .unwrap_or(0);
        let dur = probe_duration_secs(&path);
        let _ = store.recordings_upsert(
            &path.to_string_lossy(),
            "iptv",
            None,
            None,
            &iso_from_ms(now_ms()),
            dur,
            size,
            "mp4",
        );
        // Only when no session recorded a verdict (app died mid-capture):
        // the watcher's own outcome always wins.
        if let Some(note) = recovered_capture_note(&path, &name, dur) {
            let _ = store.recordings_mark_status_if_unset(
                &path.to_string_lossy(),
                "interrupted",
                Some(&note),
            );
        }
        done += 1;
    }
    done
}

fn sanitize(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "media".to_string()
    } else {
        trimmed.chars().take(60).collect()
    }
}

/// UTC ISO-8601 from epoch ms (no chrono dependency; civil-from-days is
/// Howard Hinnant's algorithm).
fn iso_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let (h, m, s) = (tod / 3600, (tod % 3600) / 60, tod % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

#[cfg(test)]
mod dvr_retry_tests {
    use super::*;

    /// Weak signal and network weather are retried while the airing runs.
    #[test]
    fn transient_start_failures_are_retried_inside_the_window() {
        let hour = 3_600_000;
        assert!(retry_delay(
            "tuner produced no playable data for KTVW (rf 33, program 11) — the antenna signal may be weak",
            hour,
            1
        )
        .is_some());
        assert!(retry_delay("adapter1: no lock on 545000000 Hz within 3000 ms", hour, 1).is_some());
        assert!(retry_delay("Server returned 503 Service Unavailable", hour, 1).is_some());
        assert!(retry_delay("Connection reset by peer (os error 104)", hour, 1).is_some());
        assert!(retry_delay("HTTP request timed out after 30s", hour, 1).is_some());
    }

    /// A wrong mapping or an exhausted tuner count is an answer, not weather.
    #[test]
    fn permanent_start_failures_are_not_retried() {
        let hour = 3_600_000;
        assert!(retry_delay("all 2 tuner(s) are in use (Show A)", hour, 1).is_none());
        assert!(retry_delay(
            "rf 33 carries no program 11 (stale mapping after a channel repack?)",
            hour,
            1
        )
        .is_none());
        assert!(retry_delay(
            "failed to start ffmpeg HLS remux: No such file or directory",
            hour,
            1
        )
        .is_none());
    }

    /// The policy is bounded on BOTH axes: attempts and remaining airing.
    #[test]
    fn retries_stop_at_the_attempt_cap_and_near_the_window_end() {
        assert!(retry_delay("no lock", 3_600_000, DVR_RETRY_MAX_ATTEMPTS).is_none());
        assert!(retry_delay("no lock", 3_600_000, DVR_RETRY_MAX_ATTEMPTS - 1).is_some());
        assert!(retry_delay("no lock", 30_000, 1).is_none());
        // Exactly the guard: enough left for the backoff plus a usable slice.
        assert!(
            retry_delay("no lock", DVR_RETRY_MIN_WINDOW_MS + DVR_RETRY_BACKOFF_MS, 1).is_some()
        );
        assert!(retry_delay(
            "no lock",
            DVR_RETRY_MIN_WINDOW_MS + DVR_RETRY_BACKOFF_MS - 1,
            1
        )
        .is_none());
    }

    /// A capture that dies with most of its airing still ahead is CONTINUED,
    /// not finalized as a stub — the case the start-retry loop cannot cover
    /// A stall death is the provider's, so the continuation WAITS: restarting
    /// into the same frozen slot spends an airing's continuations in minutes
    /// (bench 2026-11-03, Duck Dynasty — 4 parts, 15 of 26 minutes recorded).
    #[test]
    fn a_stalled_airing_waits_before_continuing_and_a_dead_feed_does_not() {
        let now = 1_800_000_000_000i64;
        // The reaper just killed it: the whole backoff is still ahead.
        assert_eq!(stall_backoff_ms(Some(now), now), DVR_STALL_BACKOFF_MS);
        assert_eq!(stall_backoff_ms(Some(now - 60_000), now), DVR_STALL_BACKOFF_MS - 60_000);
        // Already waited (a slow exit path): no further delay.
        assert_eq!(stall_backoff_ms(Some(now - DVR_STALL_BACKOFF_MS), now), 0);
        assert_eq!(stall_backoff_ms(Some(now - 10 * 60_000), now), 0);
        // A death nobody noted (a dropped feed, a CDN reset) continues at once.
        assert_eq!(stall_backoff_ms(None, now), 0);
    }

    /// (the tuner locked, data flowed, then the feed went away).
    #[test]
    fn a_capture_that_dies_mid_airing_is_continued_for_the_rest() {
        let hour = 3_600_000;
        let start = 1_000_000_000_000;
        // 10 min into a 2 h airing, a playable file on disk → continue.
        assert!(dvr_should_continue(
            start,
            start + 2 * hour,
            start + 10 * 60_000,
            40_000_000,
            0
        ));
        // The same death on the FIRST segment of a continuation → continue.
        assert!(dvr_should_continue(
            start,
            start + 2 * hour,
            start + 10 * 60_000,
            40_000_000,
            1
        ));
    }

    /// …but only while it is worth it and only a bounded number of times.
    #[test]
    fn continuation_stops_on_a_short_window_a_cap_and_an_empty_capture() {
        let hour = 3_600_000;
        let start = 1_000_000_000_000;
        // Nothing usable to continue from (the engine's start-failure path).
        assert!(!dvr_should_continue(
            start,
            start + 2 * hour,
            start + 60_000,
            0,
            0
        ));
        // The airing is effectively over.
        assert!(!dvr_should_continue(
            start,
            start + 2 * hour,
            start + 2 * hour - 30_000,
            40_000_000,
            0
        ));
        // Third death on one airing: a dead feed, not weather.
        assert!(!dvr_should_continue(
            start,
            start + 2 * hour,
            start + 60_000,
            40_000_000,
            DVR_RESUME_MAX_PARTS
        ));
        // Legacy rows carry no window start — nothing to judge against.
        assert!(!dvr_should_continue(
            0,
            start + 2 * hour,
            start + 60_000,
            40_000_000,
            0
        ));
    }

    /// Joining two captured segments must produce ONE playable file: the
    /// recovery's second part is a recording detail, not a library entry.
    /// Runs ffmpeg for real (a few hundred KB of generated video).
    #[test]
    fn join_continuation_produces_one_playable_file() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-join-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let make = |name: &str, secs: u32| {
            let path = dir.join(name);
            let status = std::process::Command::new("ffmpeg")
                .args([
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc=size=160x120:rate=10",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=44100",
                ])
                .args([
                    "-t",
                    &secs.to_string(),
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                ])
                .args(["-movflags", "+frag_keyframe+empty_moov+default_base_moof"])
                .arg(&path)
                .status();
            if !matches!(status, Ok(s) if s.success()) {
                return None;
            }
            Some(path)
        };
        let Some(first) = make("Show_Channel_1.mp4", 2) else {
            eprintln!("ffmpeg unavailable — skipping the join check");
            return;
        };
        let second = make("Show_Channel_2.mp4", 2).expect("second segment");
        let before = std::fs::metadata(&first).map(|m| m.len()).unwrap_or(0);
        let size = join_identical_streams(&[first.clone(), second.clone()]).expect("join succeeds");
        // The original path now holds the joined file, longer than one part.
        assert_eq!(size, std::fs::metadata(&first).unwrap().len());
        assert!(
            size > before,
            "joined file {size} should exceed one part {before}"
        );
        // The join leaves the continuation alone: deleting it is the
        // watcher's job, and only after the join succeeded.
        assert!(second.exists());
        // Both segments' video is in the joined file (~4 s of 2 s parts).
        let secs = probe_duration_secs(&first);
        assert!(secs >= 3, "joined duration was {secs}s");
        // The temp artefacts are gone.
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.ends_with(".joined.mp4") || n.ends_with(".concat.txt")
            })
            .count();
        assert_eq!(leftovers, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One airing has one writer: the family of a capture's file name is what
    /// the duplicate-writer reaper matches on, and it must not be so broad
    /// that a different show, or the app itself, fits it.
    #[test]
    fn only_an_untracked_ffmpeg_writing_this_capture_family_is_a_duplicate() {
        let family = capture_family(Path::new(
            "/rec/Man_Down__Cinemax_Hits_1793209680010.mp4",
        ))
        .expect("a stamped capture has a family");
        assert_eq!(family, "Man_Down__Cinemax_Hits");
        assert!(capture_family(Path::new("/rec/hand_renamed.mp4")).is_none());

        let args: Vec<String> = [
            "ffmpeg",
            "-i",
            "/rec/live-media-1/live.m3u8",
            "-c",
            "copy",
            "/rec/Man_Down__Cinemax_Hits_1793209680010.mp4",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert!(is_duplicate_capture_writer("ffmpeg", &args, &family));
        // The app's own process, and a capture of ANOTHER show, are not it.
        assert!(!is_duplicate_capture_writer("/usr/bin/thedorey", &args, &family));
        assert!(!is_duplicate_capture_writer(
            "ffmpeg",
            &args,
            "Joker__Cinemax"
        ));
        // A live VIEW of the same channel writes a `live-media-…` playlist,
        // never the capture family, so watching while recording is safe.
        let view: Vec<String> = ["ffmpeg", "-f", "mpegts", "pipe:1", "/rec/live-media-1/live.m3u8"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert!(!is_duplicate_capture_writer("ffmpeg", &view, &family));
    }

    /// A part that starts inside the span its predecessor already covers is
    /// an overlap, not more of the film: the join trims it (and drops a part
    /// that is wholly contained). Bench 2026-10-28 — one 91-minute airing
    /// joined into 237 minutes because every continuation overlapped the
    /// capture it was continuing.
    #[test]
    fn overlapping_parts_are_joined_without_repeating_the_airing() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-overlap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let make = |name: &str, secs: u32| -> Option<PathBuf> {
            let path = dir.join(name);
            let status = std::process::Command::new("ffmpeg")
                .args(["-hide_banner", "-loglevel", "error", "-y"])
                .args(["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10"])
                .args(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100"])
                .args(["-t", &secs.to_string(), "-c:v", "libx264", "-pix_fmt", "yuv420p"])
                .args(["-c:a", "aac", "-movflags", "+frag_keyframe+empty_moov+default_base_moof"])
                .arg(&path)
                .status();
            matches!(status, Ok(s) if s.success()).then_some(path)
        };
        let start = 1_793_209_680_000_i64;
        let Some(first) = make(&format!("Show__Chan_{start}.mp4"), 4) else {
            eprintln!("ffmpeg unavailable — skipping the overlap join check");
            return;
        };
        // Two seconds into the first part (2 s of it are a repeat), a part
        // wholly inside the covered span, then one after it: 4 + 2 + 4 s.
        let overlapping = make(&format!("Show__Chan_{}.mp4", start + 2_000), 4).expect("overlap");
        let contained = make(&format!("Show__Chan_{}.mp4", start + 1_000), 2).expect("contained");
        let later = make(&format!("Show__Chan_{}.mp4", start + 6_000), 4).expect("later part");
        join_identical_streams(&[first.clone(), overlapping, contained, later])
            .expect("join succeeds");
        let secs = probe_duration_secs(&first);
        assert!(
            (9..=11).contains(&secs),
            "the overlap is spliced once (~10 s), not three times — got {secs}s"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn scheduled_row(id: &str, start: i64, end: i64) -> crate::store::DvrSchedule {
        crate::store::DvrSchedule {
            id: id.into(),
            station_id: "st".into(),
            program_id: 1,
            show_title: "Show".into(),
            episode_title: None,
            description: None,
            channel_name: "Chan".into(),
            stream_url: "http://example.invalid/x.m3u8".into(),
            start_time_ms: start,
            end_time_ms: end,
            created_at_ms: start,
            status: "recording".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        }
    }

    /// One airing that kept dying — nine restarts on the bench wrote nine
    /// capture files — must end up as ONE recording: the join walks every part
    /// the row remembers, not just the last continuation, and the extra parts
    /// (media and sidecars) stop being recordings.
    #[test]
    fn an_airing_joined_from_many_parts_is_one_recording() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-parts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.join("parts.db")).unwrap());
        let start = 1_793_209_680_000_i64;
        let id = "st:1:1793209680000";
        assert!(store.dvr_schedule(&scheduled_row(id, start, start + 600_000)).unwrap());
        let make = |stamp: i64| -> Option<PathBuf> {
            let path = dir.join(format!("Show__Chan_{stamp}.mp4"));
            let status = std::process::Command::new("ffmpeg")
                .args(["-hide_banner", "-loglevel", "error", "-y"])
                .args(["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10"])
                .args(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100"])
                .args(["-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"])
                .args(["-movflags", "+frag_keyframe+empty_moov+default_base_moof"])
                .arg(&path)
                .status();
            matches!(status, Ok(s) if s.success()).then_some(path)
        };
        let Some(first) = make(start + 1_000) else {
            eprintln!("ffmpeg unavailable — skipping the parts join check");
            return;
        };
        let second = make(start + 300_000).expect("second part");
        let third = make(start + 480_000).expect("third part");
        // Each capture noted its own file as it started, in order.
        for part in [&first, &second, &third] {
            store
                .dvr_note_capture_started(id, &part.to_string_lossy())
                .unwrap();
        }
        // Every part indexed its own sidecars; the joined file keeps the
        // first part's and the extras' go with them.
        for part in [&first, &second, &third] {
            std::fs::write(part.with_extension("txt"), b"transcript").unwrap();
        }
        let joined = finish_airing_parts(&store, id).expect("the parts join");
        assert_eq!(joined.parts, 3);
        assert_eq!(Path::new(&joined.path), first.as_path());
        assert!(first.exists(), "the first part IS the joined recording");
        assert!(!second.exists(), "the second part is not a recording");
        assert!(!third.exists(), "the third part is not a recording");
        assert!(
            !second.with_extension("txt").exists(),
            "a joined part's sidecars go with it"
        );
        assert!(first.with_extension("txt").exists(), "the joined one keeps its transcript");
        assert!(
            joined.duration_seconds >= 5,
            "the joined file is longer than one part: {}s",
            joined.duration_seconds
        );
        // Nothing left to join — a second pass must not re-concat.
        assert!(finish_airing_parts(&store, id).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A row from a build that predates the parts list still has its parts on
    /// disk. They are adopted by file NAME, and only the ones that belong to
    /// THIS airing: another show, another channel, or a stamp outside the
    /// window must never be spliced into someone else's recording.
    #[test]
    fn legacy_parts_adopt_only_the_files_of_this_airing() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-legacy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let start = 1_000_000_i64;
        let end = start + 100_000; // a 100 s airing
        for name in [
            "Show__Chan_1000000.mp4",  // the row's own first part
            "Show__Chan_1050000.mp4",  // a continuation of the same airing
            "Show__Chan_1400000.mp4",  // a LATER airing of the show
            "Other__Chan_1050000.mp4", // a different show
            "Show__Other_1050000.mp4", // a different channel, same show
            "Show__Chan_1050000.txt",  // a sidecar, not media
        ] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let parts = legacy_parts(&dir.join("Show__Chan_1000000.mp4"), start, end);
        assert_eq!(
            parts,
            vec![
                dir.join("Show__Chan_1000000.mp4").to_string_lossy().into_owned(),
                dir.join("Show__Chan_1050000.mp4").to_string_lossy().into_owned(),
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The row's part list: every capture of the airing, in order, and the
    /// first one stays `file_path` (it is what the join concatenates onto).
    #[test]
    fn a_schedule_row_remembers_every_part_in_order() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-noteparts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("note.db")).unwrap();
        let id = "st:1:1793209680000";
        assert!(store.dvr_schedule(&scheduled_row(id, 1_000, 2_000)).unwrap());
        assert_eq!(store.dvr_parts(id).unwrap(), Vec::<String>::new());
        store
            .dvr_note_capture_started(id, "/captures/Show__C_1.mp4")
            .unwrap();
        store
            .dvr_note_capture_started(id, "/captures/Show__C_2.mp4")
            .unwrap();
        // A watcher retrying the same start must not duplicate the part.
        store
            .dvr_note_capture_started(id, "/captures/Show__C_2.mp4")
            .unwrap();
        assert_eq!(
            store.dvr_parts(id).unwrap(),
            vec![
                "/captures/Show__C_1.mp4".to_string(),
                "/captures/Show__C_2.mp4".to_string(),
            ]
        );
        assert_eq!(
            store.dvr_get(id).unwrap().unwrap().file_path.as_deref(),
            Some("/captures/Show__C_1.mp4"),
            "the first part is the join target"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Public alias for the tray menu's elapsed-minutes math (lib.rs).
pub fn now_ms_public() -> i64 {
    now_ms()
}

// ---------------------------------------------------------------------------
// Native DVR engine — scheduled recordings with NO browser involved.
//
// Rust DVR scheduling was removed in the web-first simplification: the
// webview's timer engine armed a browser timer and recorded while the app was
// open, so closing the page turned the show into "missed" / "interrupted
// (page reloaded or browser closed)". This engine restores the native half:
// a background thread owns the dvr_schedules rows, starts native captures
// (ffmpeg copy of the stream — or the tuner pipeline for atsc:// URLs) at the
// window start, and the capture watcher finalizes the row at the window end.
// The webview keeps its UI: it writes schedules into the shared SQLite store
// and reads status back, but it no longer decides life or death.
// ---------------------------------------------------------------------------

pub struct DvrEngine {
    store: Arc<Store>,
}

/// How often the engine re-checks while captures it started are running —
/// and while due rows wait for a free tuner. Bounded polling (never a real
/// sleep-until event) is what lets an OTA row start the moment a live view
/// releases a tuner mid-airing.
const DVR_RUNNING_POLL_MS: u64 = 5_000;

/// One engine pass's budget: what the host can carry, and what is already
/// spoken for.
///
/// `units` is the encode budget in HD-equivalents (`NO_CLAIM_UNITS` for a host
/// whose tuners are unknown), `tuners` the physical count (0 = no tuner limit
/// claimed), `used_units`/`used_tuners` what the running sessions already cost,
/// `resuming` the continuations being spawned right now (they have freed their
/// dead segment's adapter but have not entered the session map yet).
///
/// `streams`/`streams_running` are the bound on NETWORK captures, which is a
/// different resource: an IPTV capture claims no dongle and no encode units, it
/// holds a live HTTP pull and writes to disk (`network_capture_capacity`). 0 = no
/// bound claimed. Everything but the engine's own pass leaves them at 0 — the
/// per-session OTA claim prices the encode path alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DvrBudget {
    units: usize,
    tuners: usize,
    used_units: usize,
    used_tuners: usize,
    resuming: usize,
    streams: usize,
    streams_running: usize,
}

/// HD-equivalent units this host's encode path can carry right now
/// (`dvr_encode_units` over the same cached probes the pipeline uses).
pub(crate) fn ota_capture_units() -> usize {
    dvr_encode_units(ota_live_hw_encoder().as_ref(), installed_threads())
}

/// The price of an unmeasured capture (see `capture_units`), for platforms
/// outside this module that cannot measure their sessions' video format.
pub(crate) const HD_CAPTURE_UNITS: usize = HD_UNITS;

impl DvrBudget {
    /// A budget built where the platform keeps its tuner sessions OUTSIDE this
    /// module's registry (win_tuner's BDA live sessions): `held` adapters are
    /// already claimed and each is priced as an HD capture, because their video
    /// format is never measured there.
    pub(crate) fn for_held_adapters(tuners: usize, held: usize, units: usize) -> Self {
        DvrBudget {
            units,
            tuners,
            used_units: held * HD_UNITS,
            used_tuners: held,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        }
    }

    /// Can one more NETWORK capture start, `picked` already chosen this pass?
    /// It claims no tuner and no encode units: its bound is the stream slot
    /// count and nothing else.
    fn allows_stream(&self, picked: usize) -> bool {
        self.streams == 0 || self.streams_running + picked < self.streams
    }

    /// Can one more capture costing `cost` units start, given `spent` units
    /// already committed (the running sessions plus this pass's own picks) and
    /// `picked` OTA rows claimed this pass?
    fn allows(&self, spent: usize, cost: usize, picked: usize) -> bool {
        if self.tuners > 0 && self.used_tuners + picked + self.resuming >= self.tuners {
            return false;
        }
        spent + cost <= self.units
    }
}

/// The encode-path refusal for a NEW tuner session, or None when the host can
/// carry it. Split from the adapter-count check so each platform keeps its own
/// hardware wording ("tuner(s)" on DVB, "BDA tuner(s)" on Windows) and both
/// add the same CPU answer on top of it.
///
/// This is the one gate every start goes through — a desktop live view, a LAN
/// tab, a manual recording and a scheduled one all claim a tuner session here,
/// and each costs a whole transcode, so without it a second session can start
/// on a one-slot host (a Pi 4B: two tuners, one safe HD capture) and starve
/// whichever was already running. `budget` is that host's current headroom,
/// `cost` what the new session is expected to take (HD unless its programme has
/// been MEASURED SD — the same pricing the engine picks rows with, or the SD
/// relaxation would be undone right here), and `busy` names the holders, because
/// "stop one before starting another" is only useful next to what is holding it.
pub(crate) fn ota_capacity_refusal(budget: &DvrBudget, cost: usize, busy: &[String]) -> Option<String> {
    // The tuner count is checked by each platform's own adapter message first,
    // so reaching past `allows` here means the CPU budget refused.
    if budget.allows(budget.used_units, cost, 0) {
        return None;
    }
    let slots = (budget.units / HD_UNITS).max(1);
    let who = if busy.is_empty() {
        "another session".to_string()
    } else {
        busy.join(", ")
    };
    let captures = if slots == 1 {
        "OTA capture"
    } else {
        "OTA captures"
    };
    let dongles = match budget.tuners {
        0 => "tuner count unknown".to_string(),
        1 => "1 tuner".to_string(),
        n => format!("{n} tuners"),
    };
    Some(format!(
        "this machine can carry {slots} {captures} at a time ({dongles}, but the CPU is already at \
         its limit for them — a second 480i subchannel fits where another HD capture does not) — in \
         use now: {who}; stop one before starting another"
    ))
}

/// `THEDOREY_IPTV_MAX_CAPTURES` pins how many network captures this host runs at
/// once; `0` removes the bound entirely (see `network_capture_capacity`).
pub(crate) const IPTV_CAPTURE_CAP_ENV: &str = "THEDOREY_IPTV_MAX_CAPTURES";

/// This host's network-capture bound, for `media_health` and every client that
/// warns against it.
pub fn iptv_capture_capacity() -> usize {
    network_capture_capacity(installed_threads())
}

/// Network (IPTV/stream) captures this host should run at once.
///
/// A stream capture is a copy-and-remux: it holds a live HTTP pull, writes to
/// disk, re-encodes its audio for the container. Measured on media-box
/// (i5-9500T, 6 threads, bench 2026-10-27) with three recordings in flight:
/// 1.3%, 2.5% and 5.3% of the box each — cheap, but not free. That morning the
/// same box was carrying TWELVE of them (~2.5 cores of six, twelve live pulls)
/// beside the OTA transcode that measured 56.6% of it and must stay realtime,
/// which is the report this bound answers.
///
/// So the recorder gets one pull per two threads: floor 2 (a 4-thread Pi still
/// records its two shows), ceiling 6 (past that, a bigger box's extra cores
/// belong to transcoding, transcibing and playback, not to background copies).
/// It is deliberately a SLICE of the box and not a measurement of the maximum —
/// `THEDOREY_IPTV_MAX_CAPTURES` is the knob for a host that would rather have
/// the recordings, and `0` claims no bound at all.
pub(crate) fn network_capture_capacity(threads: usize) -> usize {
    if let Some(value) = iptv_capture_cap_override() {
        return value;
    }
    if let Some(value) = std::env::var(IPTV_CAPTURE_CAP_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
    {
        return value;
    }
    (threads / 2).clamp(2, 6)
}

/// About's choice of the network-capture bound (`usize::MAX` = not chosen).
/// Beats `THEDOREY_IPTV_MAX_CAPTURES`, like every other About setting.
static IPTV_CAPTURE_CAP_CHOICE: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(usize::MAX);

pub(crate) fn iptv_capture_cap_override() -> Option<usize> {
    match IPTV_CAPTURE_CAP_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        usize::MAX => None,
        value => Some(value),
    }
}

pub(crate) fn set_iptv_capture_cap_override(value: Option<usize>) {
    IPTV_CAPTURE_CAP_CHOICE.store(value.unwrap_or(usize::MAX), std::sync::atomic::Ordering::Relaxed);
}

/// The bound this build would suggest for `threads`: one pull per thread but
/// one, ceiling 8, and the conservative 2 on a 4-thread box (a Pi) whose cores
/// the OTA transcode needs. A capture costs 1-5% of a core, so the CPU is not
/// the limit on a bigger host; a provider that serves few streams per IP is.
pub(crate) fn recommended_network_capture_capacity(threads: usize) -> usize {
    if threads <= 4 {
        2
    } else {
        (threads - 1).min(8)
    }
}

/// `atsc://…`: a capture that needs a physical tuner (and the OTA pipeline).
pub(crate) fn is_ota_stream_url(url: &str) -> bool {
    url.trim().to_ascii_lowercase().starts_with("atsc://")
}

/// Network captures running right now, for `media_health`: DVR rows the store
/// says are `recording` whose stream is not a tuner channel. Rows, not processes — the
/// row is the app's own record of a capture and what the engine starts, stops
/// and leaves a reason on; a manual recording and a scheduled one are the same
/// row, and a browser-side recording is a row too (it costs this host nothing,
/// but it is holding the airing, so counting it is the conservative answer).
pub(crate) fn stream_captures_running(store: &Store) -> usize {
    store
        .dvr_list()
        .map(|rows| {
            rows.iter()
                .filter(|row| row.status == "recording" && !is_ota_stream_url(&row.stream_url))
                .count()
        })
        .unwrap_or(0)
}

/// Env knob: how many captures this host runs from ONE stream provider.
pub(crate) const IPTV_HOST_CAP_ENV: &str = "THEDOREY_IPTV_HOST_MAX_CAPTURES";
/// Two per provider: what these feeds serve per IP before they starve the rest.
const DEFAULT_HOST_CAP: usize = 2;

/// The bound this build would run with no choice and no env var.
pub(crate) fn default_host_capture_capacity() -> usize {
    DEFAULT_HOST_CAP
}

/// About's choice of the provider bound (`usize::MAX` = not chosen).
static HOST_CAP_CHOICE: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(usize::MAX);

fn host_capture_cap_choice() -> Option<usize> {
    match HOST_CAP_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        usize::MAX => None,
        value => Some(value),
    }
}

pub(crate) fn set_host_capture_cap_override(value: Option<usize>) {
    HOST_CAP_CHOICE.store(value.unwrap_or(usize::MAX), std::sync::atomic::Ordering::Relaxed);
}

/// Captures this host may run from ONE stream provider at the same time.
///
/// The box-wide stream bound (`network_capture_capacity`) prices the CPU, and
/// the CPU was never what broke these recordings: a provider serves a couple of
/// streams per IP and starves the rest, with no error and a playlist that keeps
/// answering 200. Measured on media-box (2026-11-12), three Pluto airings
/// (`jmp2.uk`) over one evening captured 410 s of 1,680, 1,094 of 1,500 and
/// 2,283 of 3,240 - each stalling, being reaped and restarted onto the same
/// frozen slot - while the OTA capture beside them lost 60 s of 7,380. One of
/// the three spent 1,800 s to record 34 s.
///
/// `THEDOREY_IPTV_HOST_MAX_CAPTURES` overrides it; `0` claims no bound, for a
/// provider that really does serve many streams per address.
///
/// About's choice beats the env var, like every other setting it owns: a box
/// tuned from the sofa must not need its unit edited.
pub(crate) fn per_host_capture_capacity() -> usize {
    if let Some(chosen) = host_capture_cap_choice() {
        return chosen;
    }
    std::env::var(IPTV_HOST_CAP_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_HOST_CAP)
}

/// The provider a stream URL points at, or None for a tuner channel and for
/// anything unparseable: scheme stripped, credentials dropped, `www.` and a
/// trailing dot trimmed, the host lowercased, the port kept only when it is not
/// the scheme's default (`https://www.Example.com/x` -> `example.com`).
///
/// A row whose provider cannot be named is never held back by a provider bound
/// it might not even belong to.
pub(crate) fn stream_host(url: &str) -> Option<String> {
    let url = url.trim();
    let (scheme, rest) = url.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("").trim();
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    if authority.is_empty() {
        return None;
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p))
            if !h.contains(':') && !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) =>
        {
            (h, Some(p))
        }
        _ => (authority, None),
    };
    let host = host
        .trim_start_matches("www.")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    let default_port =
        (scheme == "http" && port == Some("80")) || (scheme == "https" && port == Some("443"));
    match port {
        Some(p) if !default_port => Some(format!("{host}:{p}")),
        _ => Some(host),
    }
}

/// What each provider is already serving, and the bound on one provider.
///
/// Kept OUT of `DvrBudget` on purpose: that struct is `Copy` and prices THIS
/// machine (tuners, encode units, stream slots), while this prices somebody
/// else's server and carries a list. `Default` is "no bound claimed", which is
/// what the per-session claim gate and every caller that does not care pass.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ProviderLoad {
    pub cap: usize,
    pub running: Vec<(String, usize)>,
}

impl ProviderLoad {
    /// Captures this provider is serving right now.
    pub(crate) fn running_at(&self, host: &str) -> usize {
        self.running
            .iter()
            .find(|(h, _)| h == host)
            .map(|(_, n)| *n)
            .unwrap_or(0)
    }

    /// Can one more capture from `host` start, `picked` already taken by this
    /// pass?
    pub(crate) fn allows(&self, host: &str, picked: usize) -> bool {
        self.cap == 0 || self.running_at(host) + picked < self.cap
    }
}

/// Network captures running right now, per provider (`stream_host`).
pub(crate) fn stream_captures_by_host(store: &Store) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = Vec::new();
    let Ok(rows) = store.dvr_list() else {
        return out;
    };
    for row in rows
        .iter()
        .filter(|r| r.status == "recording" && !is_ota_stream_url(&r.stream_url))
    {
        let Some(host) = stream_host(&row.stream_url) else {
            continue;
        };
        match out.iter_mut().find(|(h, _)| *h == host) {
            Some((_, n)) => *n += 1,
            None => out.push((host, 1)),
        }
    }
    out
}

/// Threads this host runs in parallel (4 on the Pi 4/5; big on a desktop).
pub(crate) fn installed_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
}

/// How many OTA captures this host can carry at once: the physical tuner
/// count, capped by what the CPU can carry — a tuner count is a dongle limit,
/// not a CPU budget.
///
/// An OTA capture rides a live tuner session (`start_ota_record` tunes, then
/// copies that session's HLS), so every concurrent OTA capture costs a whole
/// decode + software deinterlace + encode chain. Measured on a Pi 4B (VPU
/// encode, 4 threads, 2026-10-26), one session at a time:
///
///   480i SD channel  15% of the box  (~0.6 core)
///   1080i HD channel 71% of the box  (~2.8 cores, load 3.4)
///
/// The 1080i number is the one that matters: ONE HD recording already owns
/// most of that box. The captions are NOT the cost (the same two-session case
/// with `THEDOREY_OTA_CC=0` measured 87% vs 89%), and an earlier reading of
/// "a second session costs 6x the first" was an SD + HD pair adding up, not
/// encoder contention — so do not go looking for a contention bug.
///
/// A channel's resolution is not knowable before tuning (PSIP does not carry
/// it), so this budgets the WORST case per capture: a 4-thread box gets one
/// slot, because two HD channels would need ~5.6 cores and both captures
/// would fall behind. The trade is deliberate — two SD subchannels would fit,
/// but letting the pair start is how one recording silently fails.
///
/// Hardware encode raises the ceiling (the VPU/VAAPI block is off the CPU);
/// software x264 on the same silicon cannot even hold realtime.
///
/// `tuners == 0` is "unknown" and stays 0: callers make no claim there
/// (`dvr_tuner_free` treats 0 as free) instead of inventing a smaller limit.
/// `hw` is the SAME cached probe the live pipeline uses;
/// `THEDOREY_HW_VIDEO=0` (or no encoder) lands on the software column.
pub(crate) fn dvr_ota_capacity(
    tuners: usize,
    hw: Option<&HwVideoEncoder>,
    threads: usize,
) -> usize {
    if tuners == 0 {
        return 0;
    }
    tuners.min(dvr_encode_units(hw, threads) / HD_UNITS)
}

/// What an HD capture costs the budget; an SD one is a third of it (measured on
/// a Pi 4B: 480i ≈ 0.6 core of 4, 1080i ≈ 2.8).
const HD_UNITS: usize = 3;
const SD_UNITS: usize = 1;

/// A budget large enough to claim nothing: used for a host whose tuner count is
/// unknown (no /dev/dvb, no BDA devices). There is nothing to record with, and
/// the pipeline's own refusal is the honest answer — inventing a CPU limit there
/// would refuse airings on a host that simply cannot see its hardware.
const NO_CLAIM_UNITS: usize = usize::MAX / 2;

/// Price of one capture in HD-equivalent units.
///
/// SD is a THIRD of HD, which is what lets two 480i subchannels share a box
/// that carries only one HD channel — the deliberate conservatism of
/// `dvr_ota_capacity` (one HD slot on a 4-thread Pi) stays, it just stops
/// charging SD subchannels an HD price. An unknown format is priced as HD: a
/// budget may not promise what it has not measured.
fn capture_units(res: Option<(u32, u32)>) -> usize {
    match res {
        Some((w, h)) if is_sd_frame(w, h) => SD_UNITS,
        _ => HD_UNITS,
    }
}

/// A standard-definition frame: 480i/576i, or any sub-720p raster.
fn is_sd_frame(width: u32, height: u32) -> bool {
    height <= 576 || width <= 960
}

/// HD-equivalent units this host's encode path can carry at once: 3 = one HD
/// capture, 6 = two, 9 = three. The tiers match what the benchmarks supported
/// (hardware encode: 1/2/3 slots at ≤4/≥6/≥12 threads; software: at <8/≥8/≥16),
/// each slot now being `HD_UNITS`.
fn dvr_encode_units(hw: Option<&HwVideoEncoder>, threads: usize) -> usize {
    let hd = if hw.is_some() {
        if threads >= 12 {
            3
        } else if threads >= 6 {
            2
        } else {
            1
        }
    } else if threads >= 16 {
        3
    } else if threads >= 8 {
        2
    } else {
        1
    };
    hd * HD_UNITS
}

/// Learned video format per OTA program (`rf=18;program=2`), filled from the
/// first HLS segment of a live session (see `probe_hls_resolution`).
///
/// In-process only, on purpose: this is a cache of measurements, and a restart
/// re-learns on the next capture of that program — which is the conservative
/// path (HD-priced until measured), never a wrong one.
static OTA_RESOLUTIONS: OnceLock<Mutex<HashMap<String, (u32, u32)>>> = OnceLock::new();

fn ota_resolutions() -> &'static Mutex<HashMap<String, (u32, u32)>> {
    OTA_RESOLUTIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The `rf=N;program=M` part of an `atsc://` URL — what a video format actually
/// belongs to. None for anything that is not a tuner URL.
fn ota_program_key(stream_url: &str) -> Option<String> {
    let normalized = stream_url.trim().to_ascii_lowercase();
    let rest = normalized.strip_prefix("atsc://")?;
    let (mut rf, mut program) = (None, None);
    for part in rest.split(';') {
        let (key, value) = part.split_once('=')?;
        match key.trim() {
            "rf" => rf = Some(value.trim().to_string()),
            "program" => program = Some(value.trim().to_string()),
            _ => {}
        }
    }
    Some(format!("rf={};program={}", rf?, program?))
}

/// Remember what a program's video size turned out to be (a cache, not a
/// ledger: past a few hundred programmes it starts over).
fn remember_ota_resolution(key: &str, width: u32, height: u32) {
    if width == 0 || height == 0 {
        return;
    }
    let mut map = ota_resolutions().lock().unwrap();
    if map.len() > 400 {
        map.clear();
    }
    map.insert(key.to_string(), (width, height));
}

/// What a capture of this `rf=N;program=M` key is expected to cost.
fn expected_units_for_key(key: &str) -> usize {
    capture_units(ota_resolutions().lock().unwrap().get(key).copied())
}

/// What a capture of this stream is expected to cost, from the memory: an SD
/// program is priced as SD even before it is tuned (this is what lets the
/// SECOND 480i airing of the evening start), anything unmeasured as HD.
fn expected_capture_units(stream_url: &str) -> usize {
    ota_program_key(stream_url).map_or(HD_UNITS, |key| expected_units_for_key(&key))
}

/// This host's OTA capture capacity: the engine's limit and the number the
/// web layer shows/derives from (`media_health.capacity`).
///
/// The hardware probe behind it runs a throwaway frame, so it is OnceLock-
/// cached — the engine's 5 s poll must never pay for it (and a live session
/// start has already paid for it once).
pub fn ota_capture_capacity() -> usize {
    dvr_ota_capacity(
        physical_tuner_count(),
        ota_live_hw_encoder().as_ref(),
        installed_threads(),
    )
}

/// The host's OTA encode budget right now: `(total units, units in use)`,
/// `(0, 0)` when its tuner count is unknown (nothing to budget against).
///
/// `ota_capture_capacity` is the same budget in HD-equivalent SLOTS, which is
/// the number people can hold in their head; a client that has to price a
/// particular airing (an SD subchannel costs a third of an HD one — see
/// `capture_units`) needs the units themselves, or it would refuse a start the
/// engine would happily run.
pub fn ota_units_now() -> (usize, usize) {
    if physical_tuner_count() == 0 {
        return (0, 0);
    }
    (
        dvr_encode_units(ota_live_hw_encoder().as_ref(), installed_threads()),
        tuners_in_use().1,
    )
}

/// What one UNMEASURED OTA capture costs: the price a client must charge a
/// programme it has no measurement for (also `HD_UNITS`).
pub fn ota_hd_units() -> usize {
    HD_UNITS
}

/// What every MEASURED OTA programme costs (`rf=N;program=M` → units). A
/// programme that is absent has never been probed and is priced by
/// `ota_hd_units`: the memory only ever holds what a real session measured.
pub fn ota_program_units() -> std::collections::HashMap<String, usize> {
    ota_resolutions()
        .lock()
        .unwrap()
        .iter()
        .map(|(key, resolution)| (key.clone(), capture_units(Some(*resolution))))
        .collect()
}

/// Free bytes on the filesystem holding `dir` (Linux statvfs). None where it
/// cannot be read — including non-Linux shells, where the recording still
/// runs: an unreadable disk must never stop a capture.
fn free_bytes_at(dir: &Path) -> Option<u64> {
    disk_usage_at(dir).map(|(free, _)| free)
}

/// Free and total bytes on the filesystem holding `dir`. One statvfs call site
/// for the whole app: the recorder's low-disk guard and the header's status
/// chip must agree about what the volume holds.
pub(crate) fn disk_usage_at(dir: &Path) -> Option<(u64, u64)> {
    #[cfg(target_os = "linux")]
    {
        let probe = if dir.exists() {
            dir
        } else {
            dir.parent()?
        };
        let c = std::ffi::CString::new(probe.to_string_lossy().as_bytes()).ok()?;
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
            return None;
        }
        Some((
            st.f_bavail as u64 * st.f_frsize as u64,
            st.f_blocks as u64 * st.f_frsize as u64,
        ))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = dir;
        None
    }
}

/// Free space a capture must leave behind: filling the volume to zero breaks
/// the app's own housekeeping (index, artwork cache, the next recording).
const DVR_MIN_FREE_BYTES: u64 = 1024 * 1024 * 1024;

/// Bytes an airing of `window_ms` is expected to write. An `atsc://` row is
/// the app's OWN pinned transcode (3500k video + 128k audio, see
/// `ota_live_video_args`), so the estimate is close; a copied network stream
/// has the stream's own bitrate, unknowable before the capture starts, so it
/// uses a deliberately conservative linear-feed average.
fn capture_estimate_bytes(stream_url: &str, window_ms: i64) -> u64 {
    let bits_per_second: u64 = if stream_url.trim().to_ascii_lowercase().starts_with("atsc://") {
        3_628_000
    } else {
        6_000_000
    };
    ((window_ms.max(0) as u64) / 1000).saturating_mul(bits_per_second / 8)
}

/// `(free, needed)` when this airing cannot fit on the recordings volume,
/// None when it fits or when free space cannot be read at all.
fn dvr_disk_shortfall(dir: &Path, stream_url: &str, window_ms: i64) -> Option<(u64, u64)> {
    let free = free_bytes_at(dir)?;
    let needed = capture_estimate_bytes(stream_url, window_ms).saturating_add(DVR_MIN_FREE_BYTES);
    (free < needed).then_some((free, needed))
}

/// Physical tuners the host has (0 = none/unknown).
///
/// A hardware probe with no session state in it, so the MCP child process can
/// ask it the same question the app does (that process's own session registry
/// is empty, which is why `tuners_in_use` means nothing there).
pub(crate) fn physical_tuner_count() -> usize {
    #[cfg(windows)]
    {
        crate::win_tuner::list_devices().len()
    }
    #[cfg(not(windows))]
    {
        crate::tuner::list_tuners().len()
    }
}

/// Tuners and encode units the running sessions hold right now: `(tuners, units)`.
///
/// Linux counts the adapter-owning `live` sessions — an OTA DVR capture's
/// tuner session is one of them, so a capture and its live session count
/// once. Windows keeps live sessions in win_tuner's registry, so there the
/// OTA capture's `linked_live` bond is the visible owner — and its format stays
/// unknown there (that session's HLS is win_tuner's, not ours to probe), so it
/// is priced as HD. Units come from the session's own measurement
/// (`CaptureFormat::resolution`).
fn tuners_in_use() -> (usize, usize) {
    let sessions = sessions().sessions.lock().unwrap();
    let owners: Vec<&MediaSession> = sessions
        .values()
        .filter(|s| {
            #[cfg(windows)]
            {
                s.linked_live.is_some()
            }
            #[cfg(not(windows))]
            {
                s.adapter.is_some()
            }
        })
        .collect();
    let units = owners
        .iter()
        .map(|s| capture_units(s.format.resolution))
        .sum();
    (owners.len(), units)
}

/// This host's budget as a CLAIM sees it: the encode units it can sustain
/// (`NO_CLAIM_UNITS` when its tuner count is unknown — no /dev/dvb, no BDA
/// devices: nothing to record with, and the pipeline refuses honestly) and the
/// tuners the running sessions REALLY hold.
///
/// Deliberately without `resuming`: a continuation asking for the tuner it
/// reserved would otherwise count its own reservation and refuse itself. With
/// two dongles, one held by another SD capture and one free, that is exactly
/// what happened to the continuation of a died capture on a Pi 4B
/// (2026-10-26: "could not continue … this machine can carry 1 OTA capture at
/// a time … in use now: Crime") — the row finalized a partial recording with a
/// dongle sitting idle. The PICKER still needs the reservations (no new airing
/// may take the dongle a tuning continuation is about to claim), which is
/// `dvr_budget_for_pass`.
fn dvr_budget_now() -> DvrBudget {
    let tuners = physical_tuner_count();
    let (used_tuners, used_units) = tuners_in_use();
    if tuners == 0 {
        return DvrBudget {
            units: NO_CLAIM_UNITS,
            tuners: 0,
            used_units,
            used_tuners,
            resuming: 0,
            // The stream bound belongs to the engine's pass (it needs the
            // store) and to the clients' warning: a bare claim here would
            // report a limit this budget is not consulting.
            streams: 0,
            streams_running: 0,
        };
    }
    DvrBudget {
        units: dvr_encode_units(ota_live_hw_encoder().as_ref(), installed_threads()),
        tuners,
        used_units,
        used_tuners,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    }
}

/// The budget one engine PASS picks rows with: `dvr_budget_now` plus the
/// continuations in flight, so a new airing cannot take the dongle a tuning
/// continuation is about to claim (the dead capture has already left the
/// session map, and an OTA continuation can spend up to the 90 s lock loop
/// getting to its own claim).
fn dvr_budget_for_pass(store: &Store) -> DvrBudget {
    DvrBudget {
        resuming: DVR_RESUMING.load(std::sync::atomic::Ordering::SeqCst),
        streams: network_capture_capacity(installed_threads()),
        streams_running: stream_captures_running(store),
        ..dvr_budget_now()
    }
}

/// One engine pass's decision: the rows to start now, and the OTA rows that
/// lost the capacity race this pass.
///
///
/// The losers are returned (not dropped) so the pass can write WHY they are
/// waiting onto the row — a row that silently sits in 'scheduled' for its
/// whole window is exactly the "my recording never happened, with no
/// explanation" report the library panel exists to answer.
struct PassPlan<'a> {
    startable: Vec<&'a crate::store::DvrSchedule>,
    waiting: Vec<&'a crate::store::DvrSchedule>,
}

/// One engine pass's start list: every due row the host can carry at once.
///
/// A network (IPTV) row claims no tuner and is always startable. An OTA row is
/// priced by what the machine knows about it (`expected_capture_units`: SD is a
/// third of HD, unmeasured is HD) and claims that much of `budget` for the next
/// row in the same pass — so a two-tuner box starts two overlapping HD shows
/// and stops there, while two measured 480i subchannels BOTH start on a host
/// whose CPU can carry only one HD transcode.
fn select_startable<'a>(
    due: &'a [crate::store::DvrSchedule],
    running: &[String],
    budget: DvrBudget,
    providers: &ProviderLoad,
) -> PassPlan<'a> {
    let mut picked_ota = 0usize;
    let mut picked_streams = 0usize;
    let mut picked_hosts: HashMap<String, usize> = HashMap::new();
    let mut spent_units = budget.used_units;
    let mut out = Vec::new();
    let mut waiting = Vec::new();
    for rec in due.iter().filter(|r| !running.contains(&r.id)) {
        if !is_ota_stream_url(&rec.stream_url) {
            // A network capture: bounded by the stream slots and by its own
            // PROVIDER, and by nothing else - it claims no tuner, so a box with
            // every dongle busy still starts it (that is what an IPTV-only host
            // is). The provider bound is what stops three airings from one host
            // starving each other (see `per_host_capture_capacity`).
            if !budget.allows_stream(picked_streams) {
                waiting.push(rec);
                continue;
            }
            if let Some(host) = stream_host(&rec.stream_url) {
                let picked = picked_hosts.get(&host).copied().unwrap_or(0);
                if !providers.allows(&host, picked) {
                    waiting.push(rec);
                    continue;
                }
                *picked_hosts.entry(host).or_insert(0) += 1;
            }
            picked_streams += 1;
            out.push(rec);
            continue;
        }
        let cost = expected_capture_units(&rec.stream_url);
        if !budget.allows(spent_units, cost, picked_ota) {
            waiting.push(rec);
            continue;
        }
        spent_units += cost;
        picked_ota += 1;
        out.push(rec);
    }
    PassPlan {
        startable: out,
        waiting,
    }
}

/// The sentence written onto an airing that lost the capacity race, so the
/// library (and the Scheduled Recordings modal) can say why it is not
/// recording yet instead of showing an unexplained 'scheduled' row. The number
/// is the budget's HD-equivalent slot count: an SD airing may well fit where an
/// HD one does not (see `expected_capture_units`).
fn dvr_waiting_reason(budget: &DvrBudget, stream: bool) -> String {
    if stream {
        // The stream bound is a slot count, not a unit budget: say it in the
        // words the user asked for ("how many streams at once"). The running
        // count is real, not "one": the bench said "at most 3 … and one is
        // already running" while three were (2026-10-27).
        let running = budget.streams_running.max(1);
        return format!(
            "waiting for a free stream slot: this machine records at most {} network {} at a time, and {} {} already running",
            budget.streams,
            if budget.streams == 1 {
                "recording"
            } else {
                "recordings"
            },
            running,
            if running == 1 { "is" } else { "are" }
        );
    }
    let capacity = budget.units / HD_UNITS;
    if capacity == 0 {
        return "waiting for a free OTA slot: this machine is already recording the most it can carry at once"
            .to_string();
    }
    format!(
        "waiting for a free OTA slot: this machine records at most {capacity} OTA {} at a time, and one is already running",
        if capacity == 1 { "show" } else { "shows" }
    )
}

/// The sentence for an airing held back by its own PROVIDER rather than by this
/// box: waiting for a slot here would not help, because the provider is already
/// serving everything it will (see `per_host_capture_capacity`).
fn dvr_host_waiting_reason(host: &str, cap: usize, running: usize) -> String {
    format!(
        "waiting for {host} to free a stream: it is already serving {running} capture{}, and this machine takes at most {cap} from one provider at a time because more than that starve each other",
        if running == 1 { "" } else { "s" }
    )
}

/// A start the tuner pipeline refused because every adapter is claimed. That
/// is a capacity answer, not a broken airing: the row goes back to
/// 'scheduled' and tries again, instead of being finalized as failed.
fn tuner_capacity_failure(error: &str) -> bool {
    let e = error.to_ascii_lowercase();
    // Every adapter claimed… or the CPU already at its OTA ceiling with a
    // dongle to spare (`ota_capacity_refusal`).
    e.contains("tuner(s) are in use") || (e.contains("ota capture") && e.contains("at a time"))
}

/// Bound on start-failure retries per airing (the first attempt plus two).
const DVR_RETRY_MAX_ATTEMPTS: u32 = 3;
/// Wait between start attempts: long enough for a marginal tuner to settle /
/// an upstream 5xx to clear, short enough that three attempts fit inside a
/// normal airing.
const DVR_RETRY_BACKOFF_MS: i64 = 20_000;
/// Do not bother retrying when less than this much airing is left — a capture
/// starting later than that misses the programme it was scheduled for.
const DVR_RETRY_MIN_WINDOW_MS: i64 = 60_000;

/// A start failure the NEXT attempt can plausibly fix: no demod lock / no
/// playable data off the tuner (weak signal), or a network stream that
/// refused/reset/timed out. A stale mapping, a busy tuner count, or a missing
/// binary is not retried — those are answers, not weather.
fn transient_start_failure(error: &str) -> bool {
    let e = error.to_ascii_lowercase();
    [
        "no lock",
        "tuner produced no playable data",
        "connection reset",
        "connection refused",
        "broken pipe",
        "timed out",
        "timeout",
        "temporary failure",
        "could not resolve",
        "server returned 5",
        "http 5",
        "end of file",
        "invalid data found",
    ]
    .iter()
    .any(|signature| e.contains(signature))
}

/// Wait-then-retry decision for a failed start. `None` = give up now.
fn retry_delay(error: &str, remaining_ms: i64, attempts_done: u32) -> Option<Duration> {
    if attempts_done >= DVR_RETRY_MAX_ATTEMPTS {
        return None;
    }
    // The retry must still leave a usable slice of the airing.
    if remaining_ms < DVR_RETRY_MIN_WINDOW_MS + DVR_RETRY_BACKOFF_MS {
        return None;
    }
    transient_start_failure(error).then(|| Duration::from_millis(DVR_RETRY_BACKOFF_MS as u64))
}

/// Continuations allowed per airing: the original capture plus two resumed
/// segments. A feed that drops three times in one airing is a dead feed, not
/// bad weather — stop writing fragments for it.
const DVR_RESUME_MAX_PARTS: u32 = 2;
/// Do not start a continuation with less airing than this left: a late
/// fragment is not the programme the user asked to record.
const DVR_RESUME_MIN_LEFTOVER_MS: i64 = 60_000;

/// Continuations currently starting. The engine's tuner-capacity check counts
/// them as claiming a tuner: the dead capture has already left the session map
/// (freeing its adapter) while its continuation has not entered it yet, and an
/// OTA continuation can spend up to the 90 s lock loop getting there.
static DVR_RESUMING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Start one continuation of an airing, hanging `DVR_RESUMING` around the call
/// so the engine's tuner bookkeeping counts the slot as claimed while it tunes.
///
/// Shared by the immediate path (a dead feed) and the delayed one (a frozen
/// provider, `DVR_STALL_BACKOFF_MS`), so the two cannot drift on the guard or
/// on what `start_timeshift` is handed.
fn start_continuation(
    store: &Arc<Store>,
    app: &AppHandle,
    sched: &crate::store::DvrSchedule,
    binding: DvrBinding,
    title: &str,
) -> Result<String, String> {
    DVR_RESUMING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let started = sessions().start_timeshift(
        store,
        app,
        &sched.stream_url,
        &sched.channel_name,
        Some(title),
        Some(binding),
    );
    DVR_RESUMING.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    started
}

/// Should a DVR capture that just ended be CONTINUED for the rest of its
/// airing instead of finalized as a stub?
///
/// True when the airing still has a usable slice left, the capture left a
/// playable file behind (zero bytes is the engine's start-failure case and
/// has nothing to continue from), and the airing has segments left. It is
/// deliberately agnostic about the exit status: a weak signal usually kills
/// ffmpeg with an error, while a dropped network feed often closes the
/// stream cleanly — both left the same hole in the recording.
fn dvr_should_continue(
    start_ms: i64,
    end_ms: i64,
    now_ms: i64,
    size_bytes: i64,
    resume_attempts: u32,
) -> bool {
    if end_ms <= 0 || start_ms <= 0 || now_ms <= start_ms {
        return false;
    }
    if size_bytes <= 0 || resume_attempts >= DVR_RESUME_MAX_PARTS {
        return false;
    }
    end_ms - now_ms >= DVR_RESUME_MIN_LEFTOVER_MS
}

/// After a continuation fails to START, decide what happens to the schedule
/// row. A row still `recording` goes back to `scheduled` with the reason, so
/// the engine's due pass retries for the rest of the airing instead of the
/// watcher finalizing a stub on the first failed retune. A row the user
/// stopped/cancelled (or that is already gone) is left for the finalize path.
///
/// Returns true when the row was requeued.
fn requeue_after_continuation_failure(store: &Store, schedule_id: &str, error: &str) -> bool {
    let current = store
        .dvr_get(schedule_id)
        .ok()
        .flatten()
        .map(|r| r.status);
    if current.as_deref() != Some("recording") {
        return false;
    }
    let _ = store.dvr_set_status(
        schedule_id,
        "scheduled",
        Some(&format!(
            "could not continue after an early end — retrying ({error})"
        )),
    );
    true
}

/// The family a capture's parts share: `<Show__Channel>` from
/// `<Show__Channel>_<epochMs>.mp4`. None when the name carries no stamp (a
/// hand-renamed file), which is what keeps the duplicate-writer reaper from
/// killing something by a prefix nobody meant.
fn capture_family(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_string_lossy().into_owned();
    let (family, _) = stem.rsplit_once('_')?;
    part_start_ms(path)?;
    Some(family.to_string())
}

/// Is this process an untracked ffmpeg writing the airing's capture files?
///
/// The output path is `<family>_<stamp>.mp4`, so the family appears in argv;
/// the input (a `live-media-…` session playlist or a provider URL) does not,
/// which is what keeps an unrelated capture of another channel out of it.
fn is_duplicate_capture_writer(exe: &str, cmdline: &[String], family: &str) -> bool {
    let name = exe.rsplit('/').next().unwrap_or(exe);
    name.starts_with("ffmpeg") && cmdline.iter().any(|arg| arg.contains(family))
}

/// When a capture file starts, from its own name (`<Show__Channel>_<epochMs>.mp4`).
/// The stamp is written when the capture spawns, so a part's CONTENT starts
/// there — which is what makes overlapping parts detectable at all.
fn part_start_ms(path: &Path) -> Option<i64> {
    path.file_stem()?
        .to_string_lossy()
        .rsplit_once('_')?
        .1
        .parse::<i64>()
        .ok()
        .filter(|ms| *ms > 1_000_000_000_000)
}

/// Join several library `captures` of ONE airing into the first of them.
///
/// The organizer's entry point to the same join the DVR uses: the concat
/// demuxer copies the streams and trims each part to what the previous ones
/// have not already covered, so overlapping segments (a stalled feed that came
/// back) do not play twice. The caller owns the rows and the extra files.
pub(crate) fn join_segment_parts(parts: &[PathBuf]) -> Result<u64, String> {
    join_identical_streams(parts)
}

/// How long a capture's media really is, for the organizer's merge arithmetic.
/// The row's indexed duration is the cheap answer; a fragmented MP4 the library
/// never measured gets ffprobe, and a probe that fails is 0 (no estimate).
pub(crate) fn segment_duration_secs(row_duration: Option<i64>, path: &Path) -> i64 {
    match row_duration.filter(|secs| *secs > 0) {
        Some(secs) => secs,
        None => probe_duration_secs(path),
    }
}

/// Join the parts of one airing into its first file: the concat demuxer
/// copies the streams (`-c copy` — every part came from the same feed, so
/// this costs no CPU), then the joined file replaces the first part in place.
/// The airing then has ONE library file with its original name and a real
/// duration instead of a stub plus stray parts. Returns the joined file's
/// size; the parts AFTER the first are left on disk for the caller to remove
/// (a failed cleanup must never be why a join is lost).
///
/// Parts are trimmed to what the airing has not covered yet: a capture that
/// only looked dead (a stalled feed that came back, an orphaned ffmpeg from a
/// crashed app) kept recording while its continuation started, so the parts
/// OVERLAP in wall time and a plain concatenation played the film twice —
/// bench 2026-10-28: a 91-minute airing joined into a 237-minute file, where
/// 120 of those minutes were frame-identical repeats of earlier ones. Each
/// part's start is in its file name and its length comes from ffprobe, so the
/// overlap is arithmetic, not guesswork: an entry gets `inpoint` (what the
/// previous parts already cover) and a part that is wholly inside that span
/// is not spliced at all. Without a parseable stamp a part is joined as-is.
fn join_identical_streams(parts: &[PathBuf]) -> Result<u64, String> {
    let Some(first) = parts.first() else {
        return Err("no parts to join".into());
    };
    let stem = first
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "capture".into());
    let joined = first.with_file_name(format!("{stem}.joined.mp4"));
    let list = first.with_file_name(format!("{stem}.concat.txt"));
    // Single quotes are the demuxer's own quoting; an apostrophe inside the
    // path is escaped the way ffmpeg's parser expects it.
    let quote = |p: &Path| p.to_string_lossy().replace('\'', "'\\''");
    let mut body = String::new();
    // Wall-clock end of the content spliced so far, from the parts' own
    // start stamps and durations.
    let mut covered_until_ms: Option<i64> = None;
    for part in parts {
        let duration_ms = probe_duration_secs(part) * 1000;
        let start_ms = part_start_ms(part);
        let skip_ms = match (start_ms, covered_until_ms) {
            (Some(start), Some(end)) if start < end => end - start,
            _ => 0,
        };
        // Wholly inside what is already in the file: this part adds nothing
        // but a repeat (the caller still deletes it as a part).
        if duration_ms > 0 && skip_ms >= duration_ms - 500 {
            eprintln!(
                "[dvr] part {} overlaps the airing already joined — skipping it",
                part.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
            );
            continue;
        }
        body.push_str(&format!("file '{}'\n", quote(part)));
        if skip_ms > 500 {
            body.push_str(&format!("inpoint {:.3}\n", skip_ms as f64 / 1000.0));
            eprintln!(
                "[dvr] part {} starts {:.0}s inside the airing already joined — trimming that overlap",
                part.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                skip_ms as f64 / 1000.0
            );
        }
        if let Some(start) = start_ms {
            if duration_ms > 0 {
                let end = start + duration_ms;
                covered_until_ms = Some(covered_until_ms.map_or(end, |e| e.max(end)));
            }
        }
    }
    if body.is_empty() {
        body.push_str(&format!("file '{}'\n", quote(first)));
    }
    std::fs::write(&list, body).map_err(|e| format!("cannot write the concat list: {e}"))?;
    let out = no_console(Command::new("ffmpeg"))
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
        ])
        .arg(&list)
        .args(["-c", "copy", "-movflags", "+faststart"])
        .arg(&joined)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("ffmpeg concat could not run: {e}"))?;
    let _ = std::fs::remove_file(&list);
    if !out.status.success() {
        let _ = std::fs::remove_file(&joined);
        let err = String::from_utf8_lossy(&out.stderr)
            .trim()
            .chars()
            .take(300)
            .collect::<String>();
        return Err(if err.is_empty() {
            "ffmpeg concat failed".into()
        } else {
            err
        });
    }
    let size = std::fs::metadata(&joined).map(|m| m.len()).unwrap_or(0);
    if size == 0 {
        let _ = std::fs::remove_file(&joined);
        return Err("concat produced an empty file".into());
    }
    // Replace the original LAST: until the rename the first part is still a
    // playable recording, whatever happens to the join.
    std::fs::rename(&joined, first).map_err(|e| format!("cannot replace the original: {e}"))?;
    Ok(size)
}

/// What a deploy did to one capture, written beside the media itself.
///
/// `deploy-cuts.json` is the host's account of a deploy and it keeps twenty
/// entries, so the marker explaining a capture that starts mid-programme would
/// disappear as that file rolled over. The shell writes the same fact here when
/// it resumes an interrupted airing, and updates it when the airing's parts are
/// joined into one file — a row can then say which build cut it and that it is
/// one recording made of several for as long as the media exists.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct DeployCutMark {
    pub version: String,
    pub at_ms: i64,
    /// How many parts were joined into this file (0 until one is joined).
    #[serde(default)]
    pub parts: usize,
}

fn deploy_mark_path(media: &Path) -> Option<PathBuf> {
    let stem = media.file_stem()?.to_string_lossy().into_owned();
    Some(media.parent()?.join(format!("{stem}.deploy.json")))
}

/// The deploy mark beside a capture, when it has one.
pub fn read_deploy_cut_mark(media: &Path) -> Option<DeployCutMark> {
    let path = deploy_mark_path(media)?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_deploy_cut_mark(media: &Path, mark: &DeployCutMark) -> Option<()> {
    let path = deploy_mark_path(media)?;
    let body = serde_json::to_vec_pretty(mark).ok()?;
    std::fs::write(path, body).ok()?;
    Some(())
}

/// Write a mark that came from the host's DEPLOY RECORD rather than from a
/// resume this process performed — see
/// `capture_recovery::backfill_deploy_marks`, which fills in the captures cut
/// before per-capture marks existed.
///
/// Never overwrites: a mark written while resuming knows this build's version
/// and the exact moment it happened, which is better evidence than a stamp
/// match. Returns whether a mark was written.
pub fn seed_deploy_cut_mark(media: &Path, version: &str, at_ms: i64) -> bool {
    if read_deploy_cut_mark(media).is_some() {
        return false;
    }
    let mark = DeployCutMark {
        version: version.to_string(),
        at_ms,
        parts: 0,
    };
    write_deploy_cut_mark(media, &mark).is_some()
}

/// Record that a deploy cut this airing.
///
/// Written ONCE per capture: the deploy nearest the row's start is the one that
/// cut it, and a later deploy that cut the continuation did not begin the row
/// (the same rule the library's marker applies to the record's stamps).
fn note_deploy_cut(media: &Path) -> Option<DeployCutMark> {
    if let Some(existing) = read_deploy_cut_mark(media) {
        return Some(existing);
    }
    let mark = DeployCutMark {
        version: env!("CARGO_PKG_VERSION").to_string(),
        at_ms: now_ms(),
        parts: 0,
    };
    write_deploy_cut_mark(media, &mark)?;
    Some(mark)
}

/// A joined airing is ONE file made of several parts, and the row should say so
/// rather than quietly covering more of the programme than its start suggests.
///
/// The mark can be on ANY part — a deploy can cut the continuation rather than
/// the segment the row began with — so the join ADOPTS the first mark it finds
/// onto the file that survives, and records how many parts went into it.
fn note_joined_parts(target: &Path, parts: &[PathBuf]) {
    let found = std::iter::once(target)
        .chain(parts.iter().map(|p| p.as_path()))
        .find_map(read_deploy_cut_mark);
    let Some(mut mark) = found else {
        return;
    };
    mark.parts = parts.len();
    let _ = write_deploy_cut_mark(target, &mark);
}

/// What joining an airing's parts produced.
struct JoinedAiring {
    /// The first part — now the whole airing.
    path: String,
    size: u64,
    duration_seconds: i64,
    /// How many parts went into it.
    parts: usize,
}

/// Delete a capture's media file and every sidecar that shares its stem
/// (`<stem>.txt`, `.vtt`, `.poster.jpg`, `.sd.json`, `.err.log` …): a part that
/// was joined into another is not a recording, so none of its artifacts are.
fn remove_capture_files(path: &Path) {
    let _ = std::fs::remove_file(path);
    let (Some(dir), Some(stem)) = (
        path.parent(),
        path.file_stem().map(|s| s.to_string_lossy().into_owned()),
    ) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let prefix = format!("{stem}.");
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Join an airing's parts into one recording and delete the extras (media,
/// sidecars and library rows).
fn join_airing(store: &Store, parts: &[PathBuf]) -> Result<JoinedAiring, String> {
    let Some(first) = parts.first() else {
        return Err("no parts to join".into());
    };
    let size = join_identical_streams(parts)?;
    // Before the extras go: their marks are part of this file's own account of
    // itself, and a deploy may have cut a continuation rather than the first
    // segment (see `DeployCutMark`). No mark anywhere → nothing is written, so
    // an airing no deploy interrupted never gains one.
    note_joined_parts(first, parts);
    for extra in &parts[1..] {
        // The extra segment was an implementation detail of the recovery, not
        // a recording.
        let _ = store.recordings_delete(&extra.to_string_lossy());
        remove_capture_files(extra);
    }
    Ok(JoinedAiring {
        path: first.to_string_lossy().into_owned(),
        size,
        duration_seconds: probe_duration_secs(first),
        parts: parts.len(),
    })
}

/// Join whatever parts this airing still has on disk into its first file.
///
/// Answers None when there is nothing to join: one part is the normal case,
/// and a part that never wrote a byte (a header-time death) is not media —
/// joining it would either fail or splice nothing into the film.
fn finish_airing_parts(store: &Store, schedule_id: &str) -> Option<JoinedAiring> {
    let parts: Vec<PathBuf> = store
        .dvr_parts(schedule_id)
        .unwrap_or_default()
        .into_iter()
        .map(PathBuf::from)
        .filter(|p| std::fs::metadata(p).map(|m| m.len() > 0).unwrap_or(false))
        .collect();
    if parts.len() < 2 {
        return None;
    }
    match join_airing(store, &parts) {
        Ok(joined) => Some(joined),
        Err(e) => {
            eprintln!("[dvr] could not join {} parts ({e}) — keeping them all", parts.len());
            None
        }
    }
}

/// The parts of an airing captured by a build that did not record them.
///
/// A capture file is `<Show__Channel>_<epochMs>.mp4` — the start is IN the
/// name — so one airing's files are the ones sharing the first part's prefix
/// whose stamp falls inside the airing's own window (a minute of slack either
/// side for a segment that begins a hair off the EPG edge). Only real media
/// extensions are considered: a sidecar's tail (`…_1793209680010.vtt`) does
/// not parse as a stamp anyway, and the extension check makes that explicit.
fn legacy_parts(first: &Path, start_ms: i64, end_ms: i64) -> Vec<String> {
    let (Some(dir), Some(name)) = (
        first.parent(),
        first.file_name().map(|n| n.to_string_lossy().into_owned()),
    ) else {
        return Vec::new();
    };
    let Some((prefix, _)) = name.rsplit_once('_') else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let slack: i64 = 120_000;
    let mut found: Vec<(i64, String)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let is_media = path
            .extension()
            .map(|e| {
                matches!(
                    e.to_string_lossy().to_ascii_lowercase().as_str(),
                    "mp4" | "mkv" | "ts" | "m4a" | "aac" | "mp3"
                )
            })
            .unwrap_or(false);
        if !is_media {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((same_prefix, tail)) = name.rsplit_once('_') else {
            continue;
        };
        if same_prefix != prefix {
            continue;
        }
        let Ok(stamp) = tail.split('.').next().unwrap_or("").parse::<i64>() else {
            continue;
        };
        if stamp < start_ms - slack || stamp > end_ms + slack {
            continue;
        }
        found.push((stamp, path.to_string_lossy().into_owned()));
    }
    found.sort();
    found.into_iter().map(|(_, path)| path).collect()
}

/// The partial an interrupted airing must continue, if one is still on disk.
///
/// The row's `file_path` is written when a capture starts and never
/// overwritten by a continuation, so it names the FIRST part — which is what
/// `join_continuation` concatenates onto. A row with no path (a legacy row, or
/// a capture that died before its watcher noted anything) and one whose file
/// has been deleted both answer None: there is nothing to continue from.
fn dvr_resume_part(file_path: Option<&str>) -> Option<String> {
    file_path
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Decide what to do with the airings that were still recording when the
/// previous process stopped.
///
/// Finalising all of them as 'failed' threw away the REST of each airing: the
/// app exits (a deploy restart, a crash, the OOM killer), the partial file
/// survives, and the DVR had no way to know it could keep recording — the
/// engine's own continuation path only fires while the app is up, so the
/// remaining minutes of a 60-minute show were simply lost (bench 2026-10-27,
/// media-box: a deploy cut three scheduled recordings short; 8 of one's 18
/// minutes were never captured).
///
/// A row whose partial is playable and whose window still has a usable slice
/// left goes back to 'scheduled' with its path intact, so the loop's normal
/// due query picks it up as a continuation of the SAME airing; everything
/// else is finalized exactly as before. Returns (resumed, finalized).
fn recover_interrupted_captures(store: &Store, now: i64) -> (usize, usize) {
    let Ok(rows) = store.dvr_list() else {
        return (0, 0);
    };
    let (mut resumed, mut finalized) = (0usize, 0usize);
    for rec in rows.iter().filter(|r| r.status == "recording") {
        let partial = dvr_resume_part(rec.file_path.as_deref());
        // A row from a build that predates the parts list has none, while its
        // parts are all still on disk. Adopt them by file NAME (the capture's
        // own start is in it) so this airing can be joined into one recording
        // like any other — an app that restarted nine times mid-airing left
        // nine library entries for one film (bench 2026-10-28).
        if let Some(first) = partial.as_deref() {
            for part in legacy_parts(Path::new(first), rec.start_time_ms, rec.end_time_ms) {
                let _ = store.dvr_note_capture_started(&rec.id, &part);
            }
        }
        let size = partial
            .as_deref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| m.len() as i64)
            .unwrap_or(0);
        if partial.is_some()
            && dvr_should_continue(rec.start_time_ms, rec.end_time_ms, now, size, 0)
        {
            // A writer left over from the process that died would record the
            // SAME minutes beside the continuation — one airing, one writer.
            if let Some(family) = partial.as_deref().and_then(|p| capture_family(Path::new(p))) {
                MediaRegistry::reap_duplicate_capture_writers(&family);
            }
            let _ = store.dvr_set_status(&rec.id, "scheduled", None);
            // The capture's OWN record of the deploy that cut it: the host's
            // `deploy-cuts.json` keeps twenty entries and rolls over, while this
            // media file outlives it — so the marker survives the record.
            if let Some(partial) = partial.as_deref() {
                if let Some(mark) = note_deploy_cut(Path::new(partial)) {
                    eprintln!(
                        "[dvr] “{}” carries the mark of {} — the library will name it",
                        rec.show_title, mark.version
                    );
                }
            }
            eprintln!(
                "[dvr] “{}” was recording when the app stopped — resuming for the remaining {}s",
                rec.show_title,
                (rec.end_time_ms - now) / 1000,
            );
            resumed += 1;
        } else {
            // Say WHY in the log. "finalized 1 interrupted capture(s)" on its
            // own sends the next person looking through the library by hand:
            // bench 2026-10-27 that line hid a row whose partial had been
            // pruned, so its 63 MB continuation part sat in the library with
            // nothing naming it.
            let reason = if partial.is_none() {
                "no playable partial left on disk"
            } else if rec.end_time_ms - now < DVR_RESUME_MIN_LEFTOVER_MS {
                "too little of the airing left to continue"
            } else {
                "nothing to continue from"
            };
            let joined = finish_airing_parts(store, &rec.id);
            eprintln!(
                "[dvr] “{}” cannot be continued — {reason}; closing it out",
                rec.show_title
            );
            match joined {
                // Everything the airing DID capture now lives in one file, so
                // the library, playback and the row all name the same one.
                Some(joined) => {
                    let title = match (&rec.show_title, rec.channel_name.is_empty()) {
                        (t, _) if t.is_empty() => rec.channel_name.clone(),
                        (t, false) => format!("{t}__{}", rec.channel_name),
                        (t, true) => t.clone(),
                    };
                    let note = format!(
                        "interrupted (app exited during recording) — joined from {} part(s)",
                        joined.parts
                    );
                    let _ = store.dvr_complete(
                        &rec.id,
                        "failed",
                        Some(&note),
                        &joined.path,
                        joined.size as i64,
                        "mp4",
                        &iso_from_ms(rec.start_time_ms),
                        joined.duration_seconds,
                        &title,
                        &rec.channel_name,
                    );
                    let _ = store.recordings_mark_status(&joined.path, "interrupted", Some(&note));
                    eprintln!(
                        "[dvr] joined {} parts of “{}” into one {}s recording",
                        joined.parts, rec.show_title, joined.duration_seconds
                    );
                }
                None => {
                    let _ = store.dvr_set_status(
                        &rec.id,
                        "failed",
                        Some("interrupted (app exited during recording)"),
                    );
                }
            }
            finalized += 1;
        }
    }
    (resumed, finalized)
}

impl DvrEngine {
    /// Spawn the engine thread; returns immediately. Call once from app
    /// setup (desktop + headless service — both keep recordings alive).
    pub fn spawn(store: Arc<Store>) {
        let engine = Arc::new(DvrEngine { store });
        std::thread::Builder::new()
            .name("dvr-engine".into())
            .spawn(move || engine.run())
            .ok();
    }

    fn run(&self) {
        // Crash recovery: 'recording' rows from a previous process that died
        // mid-capture. The recordings reconcile pass at startup already
        // indexed whatever is on disk; here a still-airing one is put back in
        // the queue so the loop below CONTINUES it, and the rest are closed
        // out as interrupted.
        let (resumed, finalized) = recover_interrupted_captures(&self.store, now_ms());
        if resumed > 0 {
            eprintln!(
                "[dvr] resuming {resumed} airing(s) that were recording when the app stopped"
            );
        }
        if finalized > 0 {
            eprintln!("[dvr] finalized {finalized} interrupted capture(s)");
        }
        // Crash recovery narrow case: 'scheduled' rows whose window passed
        // entirely while the app was down → 'missed' (honest — with the app
        // closed there was nothing recording).
        let _ = self
            .store
            .dvr_mark_missed(now_ms(), "recording window passed while the app was closed");
        eprintln!("[dvr] engine running (scheduled recordings record without a browser)");
        loop {
            let now = now_ms();
            // A capture the engine started and the watcher already finished:
            // its finalization raced this loop only in the ordering below,
            // nothing to do — the store row is authoritative.
            // Missed maintenance first (windows entirely passed since the
            // last pass): honest reason — a window skipped here was either
            // waiting on a tuner every other recording held or fell in a loop
            // gap, never "nothing was recording at all".
            let _ = self.store.dvr_mark_missed(
                now,
                "recording window passed while this machine was already recording the most it can carry at once",
            );
            // Start EVERY due schedule the host can run at once — one per
            // tuner, not one engine-wide. A two-tuner box recording two
            // overlapping OTA shows used to defer the second into a 'missed'
            // row; the tuner count is the real limit, and the tuner pipeline
            // arbitrates the adapters below it.
            let mut started_any = false;
            match self.store.dvr_due(now) {
                Ok(due) => {
                    // Rows a continuation/the watcher already owns must not be
                    // started a second time (their row is 'recording', so the
                    // due query normally excludes them — this is the belt).
                    let running = self.engine_running_ids();
                    // Rows with no free slot stay 'scheduled' and this loop
                    // looks again in at most DVR_RUNNING_POLL_MS — an airing
                    // starts mid-window when a live view releases a tuner (or
                    // a capture finishes and frees the encode slot, or one of
                    // the network captures finishes and frees a stream slot).
                    let budget = dvr_budget_for_pass(&self.store);
                    let providers = ProviderLoad {
                        cap: per_host_capture_capacity(),
                        running: stream_captures_by_host(&self.store),
                    };
                    let plan = select_startable(&due, &running, budget, &providers);
                    // Say WHY the losers are not recording, once per change:
                    // the row keeps its reason for the library and for the
                    // scheduler modal, and a row that later starts has it
                    // cleared by start_due's own status write. The two kinds of
                    // losing row get their own sentence — an OTA airing waiting
                    // on the encode path and an IPTV airing waiting on a stream
                    // slot are the same outcome from different limits.
                    let ota_reason = dvr_waiting_reason(&budget, false);
                    let stream_reason = dvr_waiting_reason(&budget, true);
                    for rec in &plan.waiting {
                        let reason: String = if is_ota_stream_url(&rec.stream_url) {
                            ota_reason.clone()
                        } else if let Some(host) = stream_host(&rec.stream_url) {
                            // Which bound held it back: this box's stream slots
                            // or the provider's own. A provider already at its
                            // cap is the one worth naming, because waiting for
                            // a slot here would not free it.
                            let running = providers.running_at(&host);
                            if providers.cap > 0 && running >= providers.cap {
                                dvr_host_waiting_reason(&host, providers.cap, running)
                            } else {
                                stream_reason.clone()
                            }
                        } else {
                            stream_reason.clone()
                        };
                        if rec.status != "scheduled" || rec.error.as_deref() != Some(reason.as_str())
                        {
                            let _ = self
                                .store
                                .dvr_set_status(&rec.id, "scheduled", Some(&reason));
                        }
                    }
                    for rec in plan.startable {
                        if self.start_due(rec) {
                            started_any = true;
                        }
                    }
                }
                Err(e) => eprintln!("[dvr] due query failed: {e}"),
            }
            if started_any {
                continue; // re-check immediately (miss maintenance etc.)
            }
            // Nothing due: sleep until the next scheduled start (bounded),
            // re-checking periodically anyway so externally-inserted rows
            // (series rules from another device) get picked up.
            let next = self.store.dvr_next_start(now).unwrap_or(None);
            let sleep_ms = match next {
                Some(start) => {
                    let delta = (start - now).max(1_000).min(DVR_RUNNING_POLL_MS as i64);
                    delta as u64
                }
                None => DVR_RUNNING_POLL_MS,
            };
            std::thread::sleep(Duration::from_millis(sleep_ms.max(1_000)));
        }
    }

    /// Schedule ids the engine is capturing right now (in sessions()).
    fn engine_running_ids(&self) -> Vec<String> {
        sessions()
            .sessions
            .lock()
            .unwrap()
            .values()
            .filter_map(|s| s.dvr_schedule_id.clone())
            .collect()
    }

    /// Start one due schedule: mark 'recording', spawn the capture with a
    /// DvrBinding, keep partial files on failure. A failed start → 'failed'
    /// row (so it doesn't loop), except when the schedule window is nearly
    /// exhausted — less than 5 s left means nothing answerable could be
    /// captured → 'missed'. Returns true only when a capture actually
    /// started, so the loop knows whether to re-check immediately.
    fn start_due(&self, rec: &crate::store::DvrSchedule) -> bool {
        let now = now_ms();
        if rec.end_time_ms - now < 5_000 {
            let _ = self.store.dvr_set_status(
                &rec.id,
                "missed",
                Some("wake arrived too late in the recording window"),
            );
            return false;
        }
        // Disk floor, checked BEFORE the row is claimed: an airing that cannot
        // fit would otherwise fill the volume and die mid-capture (taking the
        // index, the artwork cache and its own finalize path with it). The row
        // stays 'scheduled' with the reason attached — the scheduler UI prints
        // a row's error — so freeing space (or the retention sweep) lets the
        // SAME airing record mid-window, exactly how a busy tuner defers it.
        if let Some(app) = APP_HANDLE.get() {
            let dir = current_recording_dir(app);
            if let Some((free, needed)) =
                dvr_disk_shortfall(&dir, &rec.stream_url, rec.end_time_ms - now)
            {
                let msg = format!(
                    "not enough free disk space for this airing: {:.1} GB free, about {:.1} GB needed",
                    free as f64 / 1e9,
                    needed as f64 / 1e9,
                );
                eprintln!("[dvr] “{}” waits for disk space: {msg}", rec.show_title);
                let _ = self.store.dvr_set_status(&rec.id, "scheduled", Some(&msg));
                return false;
            }
        }
        if let Err(e) = self.store.dvr_set_status(&rec.id, "recording", None) {
            eprintln!("[dvr] cannot mark {} recording: {e}", rec.id);
            return false;
        }
        let app = match APP_HANDLE.get() {
            Some(a) => a.clone(),
            None => {
                eprintln!("[dvr] no app handle — cannot record {}", rec.show_title);
                let _ =
                    self.store
                        .dvr_set_status(&rec.id, "failed", Some("engine has no app handle"));
                return false;
            }
        };
        let title = match (&rec.show_title, rec.channel_name.is_empty()) {
            (t, _) if t.is_empty() => rec.channel_name.clone(),
            (t, false) => format!("{t}__{}", rec.channel_name),
            (t, true) => t.clone(),
        };
        // An airing that was recording when the app stopped: continue it into
        // its own partial, so the finish joins the two into ONE library file
        // under the airing's original name (a fresh path would leave the
        // restart's truncation in the library as a second recording).
        let resume_from = dvr_resume_part(rec.file_path.as_deref());
        if let Some(part) = resume_from.as_deref() {
            eprintln!(
                "[dvr] “{}” continues its partial capture ({part}) for the remaining {}s",
                rec.show_title,
                (rec.end_time_ms - now) / 1000,
            );
        }
        let binding = DvrBinding {
            schedule_id: rec.id.clone(),
            end_ms: rec.end_time_ms + 5_000, // a few seconds of slack past the EPG end
            start_ms: rec.start_time_ms,
            resume_attempts: 0,
            part_of: resume_from,
        };
        // A capture that cannot START is the common weak-signal / bad-network
        // failure, and it is usually gone on the next try (the tuner relocks,
        // the CDN answers). Retry a bounded number of times while the airing
        // still has a usable slice left; the retry note stays in the log, not
        // in the row's error field, so an airing that recovers never looks
        // failed in the UI.
        let mut attempts = 0u32;
        loop {
            attempts += 1;
            match sessions().start_timeshift(
                &self.store,
                &app,
                &rec.stream_url,
                &rec.channel_name,
                Some(&title),
                Some(binding.clone()),
            ) {
                Ok(id) => {
                    if attempts > 1 {
                        eprintln!("[dvr] “{title}” started on attempt {attempts}");
                    }
                    eprintln!(
                        "[dvr] recording “{title}” ({} → {}) as session {id}",
                        rec.channel_name,
                        iso_from_ms(rec.end_time_ms),
                    );
                    return true;
                }
                // Capacity, not failure: a live view or a manual capture took
                // the last tuner (or the encode slot) between the loop's check
                // and this start. The row stays 'scheduled' with the reason
                // attached — the library and the Scheduled Recordings modal
                // both print it — so the user can see WHY the airing has not
                // started instead of a row that silently waits.
                Err(e) if tuner_capacity_failure(&e) => {
                    eprintln!("[dvr] “{}” waits for a free slot: {e}", rec.show_title);
                    let _ = self
                        .store
                        .dvr_set_status(&rec.id, "scheduled", Some(&e));
                    return false;
                }
                Err(e) => {
                    let remaining = rec.end_time_ms - now_ms();
                    let Some(delay) = retry_delay(&e, remaining, attempts) else {
                        // Nothing answerable could be captured if the window
                        // closed; otherwise the failure is the honest row.
                        let (status, note) = if remaining < 5_000 {
                            (
                                "missed",
                                format!("never started before the window closed: {e}"),
                            )
                        } else {
                            ("failed", e.clone())
                        };
                        eprintln!(
                            "[dvr] start failed for “{}” after {attempts} attempt(s): {e}",
                            rec.show_title
                        );
                        let _ = self.store.dvr_set_status(&rec.id, status, Some(&note));
                        return false;
                    };
                    eprintln!(
                        "[dvr] start failed for “{}” ({e}) — retrying in {}s (attempt {}/{DVR_RETRY_MAX_ATTEMPTS})",
                        rec.show_title,
                        delay.as_millis() / 1000,
                        attempts + 1,
                    );
                    std::thread::sleep(delay);
                }
            }
        }
    }
}

/// Stashed at app setup so the DVR engine thread can start captures (the
/// capture spawn needs an AppHandle for emit/notification paths). Tauri's
/// setup closes over the handle; this is the only way for a background
/// thread to reach it.
static APP_HANDLE: OnceLock<crate::AppHandle> = OnceLock::new();

/// Record the app handle for background threads (engine, watchers). Idempotent.
pub fn set_app_handle_for_background(app: crate::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

#[cfg(test)]
mod dvr_tests {
    use super::*;

    /// A capture carries its own account of the deploy that cut it: written once
    /// (the nearest deploy began the row, a later cut of the continuation did
    /// not), updated when the airing's parts are joined into one file, and read
    /// back from nothing when there is no mark or the file is unreadable.
    #[test]
    fn a_capture_carries_the_deploy_that_cut_it() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-deploy-mark-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let media = dir.join("Duck_Dynasty__Duck_Dynasty_1793900000000.mp4");
        std::fs::write(&media, b"not really video").unwrap();

        // No deploy has cut it yet.
        assert!(read_deploy_cut_mark(&media).is_none());

        let first = note_deploy_cut(&media).expect("the mark is written");
        assert_eq!(first.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(first.parts, 0);
        // Nothing to join yet.
        note_joined_parts(&media, std::slice::from_ref(&media));
        assert_eq!(read_deploy_cut_mark(&media).unwrap().parts, 1);

        // A second cut of the continuation does not rename the row: the file
        // began at the FIRST one.
        assert_eq!(note_deploy_cut(&media).unwrap().at_ms, first.at_ms);

        // A join ADOPTS a mark from any part: a deploy can cut a continuation
        // rather than the segment the row began with, so the surviving file
        // must carry what the others knew about it.
        let second = dir.join("Duck_Dynasty__Duck_Dynasty_1793903000000.mp4");
        std::fs::write(&second, b"second part").unwrap();
        note_deploy_cut(&second).expect("a mark on the second part");
        note_joined_parts(&media, &[media.clone(), second.clone()]);
        let joined = read_deploy_cut_mark(&media).expect("still readable");
        assert_eq!(joined.parts, 2);
        assert_eq!(joined.version, first.version);

        // An airing no deploy cut never gains a marker.
        let unmarked = dir.join("Plain__Plain_1793904000000.mp4");
        std::fs::write(&unmarked, b"part").unwrap();
        note_joined_parts(&unmarked, std::slice::from_ref(&unmarked));
        assert!(read_deploy_cut_mark(&unmarked).is_none());

        // A corrupt mark is no mark, and a capture without one reads as none.
        let plain = dir.join("Other__Other_1793900000000.mp4");
        std::fs::write(&plain, b"x").unwrap();
        std::fs::write(dir.join("Other__Other_1793900000000.deploy.json"), b"{ not json").unwrap();
        assert!(read_deploy_cut_mark(&plain).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A completed DVR capture finalizes its schedule row: the watcher
    /// calls dvr_complete with the file; the row must read completed/failed
    /// with the file, and the recordings library must list it. Uses a real
    /// temporary store — the engine's finalization contract end to end.
    #[test]
    fn dvr_watcher_finalize_marks_schedule_from_store() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-fin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
        let rec = crate::store::DvrSchedule {
            id: "st:1:1000".into(),
            station_id: "st".into(),
            program_id: 1,
            show_title: "Supermotocross".into(),
            episode_title: None,
            description: None,
            channel_name: "Fuse".into(),
            stream_url: "http://example.invalid/x.m3u8".into(),
            start_time_ms: 1000,
            end_time_ms: 2000,
            created_at_ms: 500,
            status: "recording".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        assert!(store.dvr_schedule(&rec).unwrap());
        // Watcher finalize — the exact call the watcher makes.
        store
            .dvr_complete(
                &rec.id,
                "completed",
                None,
                "/tmp/fake.mp4",
                12345,
                "mp4",
                "2026-10-11T00:00:00Z",
                60,
                "Supermotocross__Fuse",
                "Fuse",
            )
            .unwrap();
        let row = store.dvr_get(&rec.id).unwrap().unwrap();
        assert_eq!(row.status, "completed");
        assert_eq!(row.file_path.as_deref(), Some("/tmp/fake.mp4"));
        assert_eq!(row.size_bytes, Some(12345));
        // The recordings library lists it (indexed by dvr_complete).
        let rows = store.recordings_list(10).unwrap();
        assert!(
            rows.iter().any(|r| r.file_path == "/tmp/fake.mp4"),
            "library must list the captured file"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A continuation that cannot START leaves the row queued for the engine's
    /// next due pass while the airing still has time — not finalized as a stub.
    /// A row the user stopped/cancelled must stay out of the queue.
    #[test]
    fn failed_continuation_requeues_only_a_live_recording() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-req-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("req.db")).expect("open store");
        let start = 1_793_209_680_000_i64;
        let end = start + 600_000;
        let id = "st:1:1793209680000";
        let row = crate::store::DvrSchedule {
            id: id.into(),
            station_id: "st".into(),
            program_id: 1,
            show_title: "Show".into(),
            episode_title: None,
            description: None,
            channel_name: "Chan".into(),
            stream_url: "http://example.invalid/x.m3u8".into(),
            start_time_ms: start,
            end_time_ms: end,
            created_at_ms: start,
            status: "recording".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        assert!(store.dvr_schedule(&row).unwrap());
        // The watcher noted the capture started: the row is 'recording'.
        store
            .dvr_note_capture_started(id, "/captures/Show__Chan_1.mp4")
            .unwrap();
        // Continuation fails mid-window: back to 'scheduled' with the reason,
        // and the engine's due pass sees it again.
        assert!(requeue_after_continuation_failure(&store, id, "tuner busy"));
        let row = store.dvr_get(id).unwrap().unwrap();
        assert_eq!(row.status, "scheduled");
        let why = row.error.unwrap_or_default();
        assert!(why.contains("could not continue after an early end"), "{why}");
        assert!(why.contains("tuner busy"), "{why}");
        let due = store.dvr_due(start + 120_000).unwrap();
        assert!(due.iter().any(|r| r.id == id), "requeued row is due again");
        // A user cancel is never requeued, even if the continuation failed.
        store.dvr_set_status(id, "cancelled", Some("stopped")).unwrap();
        assert!(!requeue_after_continuation_failure(&store, id, "gone"));
        assert_eq!(store.dvr_get(id).unwrap().unwrap().status, "cancelled");
        // A row already completed, and a row that no longer exists, stay put.
        store.dvr_set_status(id, "completed", None).unwrap();
        assert!(!requeue_after_continuation_failure(&store, id, "gone"));
        assert!(!requeue_after_continuation_failure(&store, "st:9:0", "gone"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two overlapping OTA airings must BOTH be due in the same pass. The
    /// engine used to take `due.first()` and sleep while that capture ran,
    /// so on a two-tuner box the second show started only after the first
    /// ended — and was marked 'missed' if its window had closed by then.
    #[test]
    fn overlapping_airings_are_due_together() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-par-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
        let base = now_ms();
        for (i, (id, rf)) in [("st:1:0", 24u32), ("st:2:0", 33u32)].into_iter().enumerate() {
            let rec = crate::store::DvrSchedule {
                id: id.into(),
                station_id: "st".into(),
                program_id: i as i64 + 1,
                show_title: format!("Show {i}"),
                episode_title: None,
                description: None,
                channel_name: format!("RF {rf}"),
                stream_url: format!("atsc://rf={rf};program=1"),
                // Both windows opened in the past and still run: two airings
                // on air together, the case the serial loop could not run.
                start_time_ms: base - 30_000 - (i as i64) * 60_000,
                end_time_ms: base + 3_570_000,
                created_at_ms: base,
                status: "scheduled".into(),
                series_key: None,
                file_path: None,
                size_bytes: None,
                error: None,
            };
            assert!(store.dvr_schedule(&rec).unwrap());
        }
        let due = store.dvr_due(base).unwrap();
        assert_eq!(due.len(), 2, "both overlapping airings are due at once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Concurrent engine captures are bounded by the host's tuners — never
    /// by "one engine-wide", and never past the physical count (or the encode
    /// budget: `allows` checks both).
    #[test]
    fn dvr_parallelism_is_bounded_by_the_tuner_count() {
        // Room for many HD captures; only the tuners can refuse here.
        let wide = |used_tuners: usize, resuming: usize| DvrBudget {
            units: 3 * HD_UNITS,
            tuners: 2,
            used_units: 0,
            used_tuners,
            resuming,
            streams: 0,
            streams_running: 0,
        };
        assert!(wide(0, 0).allows(0, HD_UNITS, 0), "two free tuners: first capture");
        assert!(wide(1, 0).allows(0, HD_UNITS, 0), "one used: second capture fits");
        assert!(!wide(2, 0).allows(0, HD_UNITS, 0), "two tuners, two captures: full");
        // A continuation being spawned still claims the tuner it is about to
        // take (its dead segment already left the session map).
        assert!(!wide(1, 1).allows(0, HD_UNITS, 0));
        // No tuner enumerated = unknown, NOT zero capacity: the tuner
        // pipeline gives the honest answer there (and `dvr_budget_now` then
        // claims no CPU limit either — there is nothing to record with).
        let unknown = DvrBudget {
            units: NO_CLAIM_UNITS,
            tuners: 0,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        assert!(unknown.allows(0, HD_UNITS, 0));
        assert!(unknown.allows(0, HD_UNITS, 9));
        // The encode budget refuses on its own — a free dongle is not a free CPU.
        let one_shot = DvrBudget {
            units: HD_UNITS,
            tuners: 4,
            used_units: HD_UNITS,
            used_tuners: 1,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        assert!(!one_shot.allows(HD_UNITS, HD_UNITS, 0));
        assert!(one_shot.allows(SD_UNITS, SD_UNITS, 0), "2 of 3 units: SD fits");
    }

    /// The tuner count is a dongle limit, not a CPU budget: an OTA capture
    /// rides a live transcode, so the ceiling is min(tuners, what the CPU can
    /// carry). Calibrated against the Pi 4B measurement (4 threads + VPU: one
    /// 1080i session is ~2.8 of the 4 cores, so one slot — the per-capture
    /// budget assumes HD, since a channel's resolution is unknown pre-tune).
    #[test]
    fn ota_capacity_is_capped_by_the_encode_path() {
        let hw = HwVideoEncoder::V4l2M2m;
        // Pi 4B: two dongles, hardware encode, 4 threads → ONE at a time.
        assert_eq!(dvr_ota_capacity(2, Some(&hw), 4), 1);
        // Same two dongles on a machine with cores to spare: both record.
        assert_eq!(dvr_ota_capacity(2, Some(&hw), 8), 2);
        assert_eq!(dvr_ota_capacity(4, Some(&hw), 16), 3);
        // Software x264 needs more cores for the same stream.
        assert_eq!(dvr_ota_capacity(2, None, 4), 1);
        assert_eq!(dvr_ota_capacity(2, None, 8), 2);
        assert_eq!(dvr_ota_capacity(4, None, 16), 3);
        // Never more than the dongles, however fast the box is.
        assert_eq!(dvr_ota_capacity(1, Some(&hw), 32), 1);
        // Unknown tuner count stays unknown — no invented limit.
        assert_eq!(dvr_ota_capacity(0, Some(&hw), 4), 0);
    }

    /// The size estimate follows the capture KIND: an OTA row is the app's own
    /// pinned transcode, a network row is the stream's own (unknown) bitrate.
    #[test]
    fn capture_size_estimate_follows_the_capture_kind() {
        // One hour of the pinned 3500k video + 128k audio ≈ 1.6 GB.
        let ota = capture_estimate_bytes("atsc://rf=29;program=5", 3_600_000);
        assert!((1_600_000_000..1_700_000_000).contains(&ota), "{ota}");
        // A copied stream is never assumed CHEAPER than the transcode.
        let net = capture_estimate_bytes("https://cdn.test/a.m3u8", 3_600_000);
        assert!(net > ota, "{net} vs {ota}");
        // A zero/negative window is zero bytes, not a panic.
        assert_eq!(capture_estimate_bytes("atsc://rf=29;program=1", 0), 0);
        assert_eq!(capture_estimate_bytes("atsc://rf=29;program=1", -5_000), 0);
        // An absurd window saturates instead of overflowing.
        assert_eq!(
            capture_estimate_bytes("atsc://rf=29;program=1", i64::MAX),
            u64::MAX
        );
    }

    /// The disk floor is read from the real volume: an airing larger than the
    /// filesystem is refused, a short one is not, and an unreadable path
    /// yields no verdict at all (never blocks a recording).
    #[cfg(target_os = "linux")]
    #[test]
    fn the_disk_floor_refuses_an_airing_that_cannot_fit() {
        let dir = std::env::temp_dir();
        let short = dvr_disk_shortfall(&dir, "atsc://rf=29;program=1", i64::MAX / 4);
        assert!(short.is_some(), "an impossible airing is refused");
        assert!(
            dvr_disk_shortfall(&dir, "atsc://rf=29;program=1", 60_000).is_none(),
            "a minute of TV is not a disk emergency"
        );
    }

    /// What ONE engine pass starts. Two overlapping OTA airings on a
    /// two-tuner box must both be picked (two full-length files), a single
    /// tuner picks one, and network rows are never held back by a tuner.
    #[test]
    fn a_pass_starts_one_airing_per_free_tuner() {
        let sched = |id: &str, url: &str| crate::store::DvrSchedule {
            id: id.into(),
            station_id: "st".into(),
            program_id: 1,
            show_title: format!("Show {id}"),
            episode_title: None,
            description: None,
            channel_name: "C".into(),
            stream_url: url.into(),
            start_time_ms: 1_000,
            end_time_ms: 2_000,
            created_at_ms: 0,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        let ids = |v: Vec<&crate::store::DvrSchedule>| {
            v.into_iter().map(|r| r.id.clone()).collect::<Vec<_>>()
        };
        let startable = |plan: PassPlan| ids(plan.startable);
        // A host with `units`/`tuners` of headroom, nothing running.
        let budget = |units: usize, tuners: usize| DvrBudget {
            units,
            tuners,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        let due = [
            sched("a", "atsc://rf=24;program=1"),
            sched("b", "atsc://rf=33;program=1"),
        ];

        // Two tuners and two HD slots, none in use: BOTH records. This is the
        // case the serial engine turned into one file plus a 'missed' row.
        assert_eq!(
            startable(select_startable(&due, &[], budget(6, 2), &ProviderLoad::default())),
            vec!["a", "b"]
        );
        // One tuner already claimed by a live view (HD, so 3 units): only the
        // first fits, and the second stays 'scheduled' for a later pass — and
        // is reported as WAITING, so the pass can write down why.
        let busy = select_startable(
            &due,
            &[],
            DvrBudget {
                units: 6,
                tuners: 2,
                used_units: 3,
                used_tuners: 1,
                resuming: 0,
                streams: 0,
                streams_running: 0,
            },
            &ProviderLoad::default(),
        );
        assert_eq!(ids(busy.startable), vec!["a"]);
        assert_eq!(ids(busy.waiting), vec!["b"]);
        // A one-tuner host — or one HD slot because the ENCODER is the limit
        // rather than the dongles (a Pi 4B with two tuners): same answer.
        let one = select_startable(&due, &[], budget(3, 2), &ProviderLoad::default());
        assert_eq!(ids(one.startable), vec!["a"]);
        assert_eq!(ids(one.waiting), vec!["b"]);
        // A continuation being spawned still claims its tuner.
        let resuming = select_startable(
            &due,
            &[],
            DvrBudget {
                units: 6,
                tuners: 2,
                used_units: 0,
                used_tuners: 0,
                resuming: 1,
                streams: 0,
                streams_running: 0,
            },
            &ProviderLoad::default(),
        );
        assert_eq!(ids(resuming.startable), vec!["a"]);
        assert_eq!(ids(resuming.waiting), vec!["b"]);
        // Never start a row a continuation/the watcher already owns — and a
        // row that is already being recorded is not "waiting" either (that
        // row's capture is the reason the other one waits).
        let owned = select_startable(&due, &["a".to_string()], budget(6, 2), &ProviderLoad::default());
        assert_eq!(ids(owned.startable), vec!["b"]);
        assert!(owned.waiting.is_empty());
        // Unknown tuner count: no claim at all, the pipeline gives the answer.
        let unknown = select_startable(&due, &[], budget(NO_CLAIM_UNITS, 0), &ProviderLoad::default());
        assert_eq!(ids(unknown.startable), vec!["a", "b"]);
        assert!(unknown.waiting.is_empty());

        // IPTV rows claim no tuner: they start with every dongle busy and the
        // ENCODE budget exhausted (an IPTV-only host has neither to spare), and
        // never fill the OTA waiting list.
        let stream = [
            sched("c", "https://cdn.test/c.m3u8"),
            sched("d", "https://cdn.test/d.m3u8"),
        ];
        let net = select_startable(
            &stream,
            &[],
            DvrBudget {
                units: 3,
                tuners: 1,
                used_units: 3,
                used_tuners: 1,
                resuming: 0,
                // No stream bound claimed at all.
                streams: 0,
                streams_running: 0,
            },
            &ProviderLoad::default(),
        );
        assert_eq!(ids(net.startable), vec!["c", "d"]);
        assert!(net.waiting.is_empty());

        // …but the stream slots are a bound OF THEIR OWN, spent per pass: with
        // two slots and one capture already running, one more starts and the
        // rest wait — the "twelve IPTV captures stacked on one box" report
        // (bench 2026-10-27). Note the budget: no tuners, no encode units, and
        // the streams still hold.
        let capped = select_startable(
            &stream,
            &[],
            DvrBudget {
                units: NO_CLAIM_UNITS,
                tuners: 0,
                used_units: 0,
                used_tuners: 0,
                resuming: 0,
                streams: 2,
                streams_running: 1,
            },
            &ProviderLoad::default(),
        );
        assert_eq!(ids(capped.startable), vec!["c"]);
        assert_eq!(ids(capped.waiting), vec!["d"]);

        // The reason the losers carry names the real limit, not the dongles —
        // one sentence per kind of row, because an OTA airing waiting on the
        // encode path and an IPTV airing waiting on a stream slot are the same
        // outcome from different limits.
        let full = DvrBudget {
            units: NO_CLAIM_UNITS,
            tuners: 0,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 2,
            streams_running: 1,
        };
        assert!(
            dvr_waiting_reason(&full, true)
                .contains("records at most 2 network recordings at a time"),
            "{}",
            dvr_waiting_reason(&full, true)
        );
        // The count is the real one: bench 2026-10-27 wrote "and one is
        // already running" onto a 4th IPTV airing while THREE were.
        assert!(
            dvr_waiting_reason(&full, true).contains("and 1 is already running"),
            "{}",
            dvr_waiting_reason(&full, true)
        );
        let three = DvrBudget {
            streams: 3,
            streams_running: 3,
            ..full
        };
        assert!(
            dvr_waiting_reason(&three, true).contains("and 3 are already running"),
            "{}",
            dvr_waiting_reason(&three, true)
        );
        assert!(
            !tuner_capacity_failure(&dvr_waiting_reason(&full, true)),
            "a waiting stream is not a start refusal"
        );
        assert!(dvr_waiting_reason(&budget(3, 2), false).contains("records at most 1 OTA show at a time"));
        assert!(dvr_waiting_reason(&budget(6, 2), false).contains("records at most 2 OTA shows at a time"));
    }

    /// A mux with two video streams answers TWO `w,h` lines: parsing the whole
    /// output finds no size at all and prices every programme HD, which is what
    /// refused a second 480i capture on a Pi 4B (bench 2026-10-26).
    #[test]
    fn ffprobe_size_reads_the_first_stream_line() {
        assert_eq!(parse_ffprobe_size("720,480\n"), Some((720, 480)));
        assert_eq!(parse_ffprobe_size("720,480\n\n720,480\n"), Some((720, 480)));
        assert_eq!(parse_ffprobe_size("\n\n  1280,720  \n"), Some((1280, 720)));
        assert_eq!(parse_ffprobe_size(""), None);
        assert_eq!(parse_ffprobe_size("N/A,N/A"), None);
        // The raster decides SD vs HD: 480i is a third of an HD capture.
        assert_eq!(capture_units(parse_ffprobe_size("720,480\n\n720,480")), SD_UNITS);
        assert_eq!(capture_units(parse_ffprobe_size("1920,1080")), HD_UNITS);
    }

    /// A continuation must be able to claim the dongle it reserved: on a
    /// two-tuner box with one SD capture running, the picker's budget reserves
    /// the free dongle, and the continuation asking for it counted ITS OWN
    /// reservation — refusing itself and finalizing a partial recording while a
    /// dongle sat idle (Pi 4B bench, 2026-10-26).
    #[test]
    fn a_continuations_own_claim_is_not_blocked_by_its_reservation() {
        let held = DvrBudget {
            units: 3,
            tuners: 2,
            used_units: 1,
            used_tuners: 1,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        // The claim gate: 1 dongle held, 1 free, 2 units left → the SD
        // continuation fits.
        assert!(ota_capacity_refusal(&held, SD_UNITS, &["Crime".into()]).is_none());
        // The picker, one continuation later: the free dongle is spoken for, so
        // a THIRD start is refused (that is what the reservation is for).
        let picker = DvrBudget {
            resuming: 1,
            ..held
        };
        assert!(ota_capacity_refusal(&picker, SD_UNITS, &["Crime".into()]).is_some());
        // ...and the picker's row list reflects it: the row waits, not fails.
        let due = [crate::store::DvrSchedule {
            id: "sd3".into(),
            station_id: "st".into(),
            program_id: 3,
            show_title: "Third SD show".into(),
            episode_title: None,
            description: None,
            channel_name: "C".into(),
            stream_url: "atsc://rf=8;program=4".into(),
            start_time_ms: 1_000,
            end_time_ms: 2_000,
            created_at_ms: 0,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        }];
        remember_ota_resolution("rf=8;program=4", 704, 480);
        let plan = select_startable(&due, &[], picker, &ProviderLoad::default());
        assert!(plan.startable.is_empty());
        assert_eq!(plan.waiting.len(), 1);
    }

    /// Three airings from ONE provider do not start together: they starve each
    /// other (bench 2026-11-12 - three Pluto captures lost 76%, 27% and 30% of
    /// their windows to the same frozen slot, one of them 1,800 s for 34 s,
    /// while the OTA capture beside them lost 60 s of 7,380). Another provider's
    /// airing still starts beside them.
    #[test]
    fn a_second_capture_from_one_provider_waits_and_another_provider_starts() {
        let sched = |id: &str, url: &str| crate::store::DvrSchedule {
            id: id.into(),
            station_id: "st".into(),
            program_id: 1,
            show_title: format!("Show {id}"),
            episode_title: None,
            description: None,
            channel_name: "C".into(),
            stream_url: url.into(),
            start_time_ms: 1_000,
            end_time_ms: 2_000,
            created_at_ms: 0,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        let due = [
            sched("a1", "http://jmp2.uk/a.m3u8"),
            // The same provider spelled three ways: another scheme, a `www.`
            // and an explicit default port are ONE host.
            sched("a2", "https://www.jmp2.uk/b.m3u8"),
            sched("a3", "https://jmp2.uk:443/c.m3u8"),
            sched("b1", "http://other.example/x.m3u8"),
        ];
        let budget = DvrBudget {
            units: 3,
            tuners: 0,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 6,
            streams_running: 0,
        };
        let providers = ProviderLoad {
            cap: 2,
            running: Vec::new(),
        };
        let plan = select_startable(&due, &[], budget, &providers);
        let ids: Vec<&str> = plan.startable.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, vec!["a1", "a2", "b1"], "{ids:?}");
        assert_eq!(plan.waiting.len(), 1);
        assert_eq!(plan.waiting[0].id, "a3");
    }

    /// A provider already serving its cap holds the next airing back even with
    /// stream slots to spare - which is the whole point of the bound - and a cap
    /// of 0 is no bound at all.
    #[test]
    fn a_provider_already_at_its_cap_holds_the_next_airing_back() {
        let due = [crate::store::DvrSchedule {
            id: "a3".into(),
            station_id: "st".into(),
            program_id: 1,
            show_title: "Third from one provider".into(),
            episode_title: None,
            description: None,
            channel_name: "C".into(),
            stream_url: "https://jmp2.uk/c.m3u8".into(),
            start_time_ms: 1_000,
            end_time_ms: 2_000,
            created_at_ms: 0,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        }];
        let budget = DvrBudget {
            units: 3,
            tuners: 0,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 6,
            streams_running: 2,
        };
        let capped = ProviderLoad {
            cap: 2,
            running: vec![("jmp2.uk".to_string(), 2)],
        };
        let plan = select_startable(&due, &[], budget, &capped);
        assert!(plan.startable.is_empty());
        assert_eq!(plan.waiting.len(), 1);
        let reason = dvr_host_waiting_reason("jmp2.uk", 2, 2);
        assert!(reason.contains("jmp2.uk"), "{reason}");
        assert!(reason.contains("at most 2"), "{reason}");
        assert!(reason.contains("already serving 2"), "{reason}");
        let unbounded = ProviderLoad {
            cap: 0,
            running: vec![("jmp2.uk".to_string(), 2)],
        };
        let plan = select_startable(&due, &[], budget, &unbounded);
        assert_eq!(plan.startable.len(), 1, "0 is no bound");
    }

    /// A provider is named from the URL the app really stores, and a tuner
    /// channel has none.
    #[test]
    fn a_stream_url_names_its_provider() {
        assert_eq!(
            stream_host("https://www.jmp2.uk/pluto/x.m3u8").as_deref(),
            Some("jmp2.uk")
        );
        assert_eq!(
            stream_host("http://jmp2.uk:8080/x").as_deref(),
            Some("jmp2.uk:8080")
        );
        assert_eq!(
            stream_host("https://jmp2.uk:443/x").as_deref(),
            Some("jmp2.uk")
        );
        assert_eq!(
            stream_host("http://user:pw@Host.Example.:80/x").as_deref(),
            Some("host.example")
        );
        assert_eq!(stream_host("atsc://rf=33;program=7"), None);
        assert_eq!(stream_host("not a url"), None);
    }

    /// A starved airing SAYS so on its row while it is still recording, and the
    /// count survives the stamp the continuation consumes (so the sentence names
    /// the real number of restarts).
    #[test]
    fn a_starved_capture_says_so_while_it_is_still_airing() {
        let id = "starved:test:1";
        assert_eq!(note_stall_kill(id), 1);
        assert!(take_stall_kill(id).is_some());
        assert_eq!(note_stall_kill(id), 2);
        assert!(take_stall_kill(id).is_some());
        // A stamp that was consumed must not make an unrelated death wait.
        assert_eq!(stall_backoff_ms(take_stall_kill(id), now_ms()), 0);
        assert_eq!(stall_kill_count(id), 2);
        let note = starved_capture_note(stall_kill_count(id));
        assert!(note.contains("restarted 2 times"), "{note}");
        assert!(note.contains("3.5 minutes"), "{note}");
        if let Ok(mut k) = STALL_KILLS.lock() {
            k.remove(id);
        }
    }

    /// A starved airing's sentence survives the continuation's own claim, which
    /// is what clears a WAITING reason (live 2026-11-12: the note was written at
    /// 10:13:29 and the row read blank a minute later).
    #[test]
    fn a_starved_note_survives_the_continuation_claim() {
        let dir = std::env::temp_dir().join(format!("thedorey-starved-{}", now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("t.sqlite")).expect("open store");
        let id = "st:9:1000";
        let row = crate::store::DvrSchedule {
            id: id.into(),
            station_id: "st".into(),
            program_id: 9,
            show_title: "Starved".into(),
            episode_title: None,
            description: None,
            channel_name: "C".into(),
            stream_url: "https://jmp2.uk/x.m3u8".into(),
            start_time_ms: 1_000,
            end_time_ms: 2_000,
            created_at_ms: 0,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        assert!(store.dvr_schedule(&row).unwrap());
        // A reason for WAITING is cleared when the airing finally starts...
        store
            .dvr_set_status(id, "scheduled", Some("waiting for a free stream slot"))
            .unwrap();
        store.dvr_note_capture_started(id, "/tmp/part-one.mp4").unwrap();
        assert!(store.dvr_get(id).unwrap().unwrap().error.is_none());
        // ...but a starved airing's own sentence is not: it is written right
        // after the claim and must still be there when the next part starts.
        let note = starved_capture_note(2);
        store.dvr_set_status(id, "recording", Some(&note)).unwrap();
        store.dvr_note_capture_started(id, "/tmp/part-one.mp4").unwrap();
        assert_eq!(
            store.dvr_get(id).unwrap().unwrap().error.as_deref(),
            Some(note.as_str()),
            "the starved sentence outlives the continuation claim"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A CLIENT must price a programme exactly as the engine does: measured SD
    /// is a third, everything else HD. When these disagree the client refuses a
    /// start the shell would happily run (a Pi 4B's second 480i subchannel).
    #[test]
    fn clients_price_measured_programmes_like_the_engine() {
        assert_eq!(ota_hd_units(), HD_UNITS);
        let sd = "rf=997;program=1";
        assert_eq!(
            ota_program_units().get(sd).copied(),
            None,
            "never probed: absent from the map, so a client prices it HD"
        );
        remember_ota_resolution(sd, 704, 480);
        assert_eq!(ota_program_units().get(sd).copied(), Some(SD_UNITS));
        assert_eq!(expected_units_for_key(sd), SD_UNITS);

        let hd = "rf=997;program=2";
        remember_ota_resolution(hd, 1920, 1080);
        assert_eq!(ota_program_units().get(hd).copied(), Some(HD_UNITS));

        // The same budget the engine spends, in units: a host that cannot see
        // its tuners claims nothing at all.
        let (total, used) = ota_units_now();
        if physical_tuner_count() == 0 {
            assert_eq!((total, used), (0, 0));
        } else {
            assert_eq!(total, ota_capture_units());
            assert!(used <= total);
        }
    }

    /// The SD relaxation: an SD capture costs a third of an HD one, so two
    /// measured 480i subchannels share a box whose CPU carries only one HD
    /// stream — while an unmeasured (HD-priced) programme still waits, and an
    /// SD + HD pair does not fit. This is the trade that used to defer a second
    /// SD subchannel a Pi 4B could physically record.
    #[test]
    fn two_sd_subchannels_share_a_one_hd_slot_host() {
        let sched = |id: &str, url: &str| crate::store::DvrSchedule {
            id: id.into(),
            station_id: "st".into(),
            program_id: 1,
            show_title: format!("Show {id}"),
            episode_title: None,
            description: None,
            channel_name: "C".into(),
            stream_url: url.into(),
            start_time_ms: 1_000,
            end_time_ms: 2_000,
            created_at_ms: 0,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        let ids = |v: Vec<&crate::store::DvrSchedule>| {
            v.into_iter().map(|r| r.id.clone()).collect::<Vec<_>>()
        };
        // One HD slot, two tuners, nothing running (the Pi 4B row of the table).
        let one_hd_slot = DvrBudget {
            units: HD_UNITS,
            tuners: 2,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        let sd = [
            sched("sd1", "atsc://rf=8;program=4"),
            sched("sd2", "atsc://rf=8;program=5"),
        ];

        // Unmeasured: priced as HD, so only one starts.
        let cold = select_startable(&sd, &[], one_hd_slot, &ProviderLoad::default());
        assert_eq!(ids(cold.startable), vec!["sd1"]);
        assert_eq!(ids(cold.waiting), vec!["sd2"]);

        // Now that both programmes have been measured as 480i, BOTH start.
        remember_ota_resolution("rf=8;program=4", 704, 480);
        remember_ota_resolution("rf=8;program=5", 704, 480);
        let warm = select_startable(&sd, &[], one_hd_slot, &ProviderLoad::default());
        assert_eq!(ids(warm.startable), vec!["sd1", "sd2"]);
        assert!(warm.waiting.is_empty());

        // The budget is UNITS, not slots: three measured 480i captures fit in
        // the same one-HD-slot budget (1+1+1 = 3) — given the dongles for them.
        let many_tuners = DvrBudget {
            units: HD_UNITS,
            tuners: 4,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        let three = [
            sched("sd1", "atsc://rf=8;program=4"),
            sched("sd2", "atsc://rf=8;program=5"),
            sched("sd3", "atsc://rf=8;program=6"),
        ];
        remember_ota_resolution("rf=8;program=6", 704, 480);
        let all_three = select_startable(&three, &[], many_tuners, &ProviderLoad::default());
        assert_eq!(ids(all_three.startable), vec!["sd1", "sd2", "sd3"]);
        // …but not a fourth: 4 SD units > 3.
        let mut four = three.to_vec();
        four.push(sched("sd4", "atsc://rf=8;program=7"));
        remember_ota_resolution("rf=8;program=7", 704, 480);
        let capped = select_startable(&four, &[], many_tuners, &ProviderLoad::default());
        assert_eq!(ids(capped.startable), vec!["sd1", "sd2", "sd3"]);
        assert_eq!(ids(capped.waiting), vec!["sd4"]);
        // …and the two-tuner host still refuses the third: a free CPU is not a
        // free dongle either.
        let two_dongles = select_startable(&three, &[], one_hd_slot, &ProviderLoad::default());
        assert_eq!(ids(two_dongles.startable), vec!["sd1", "sd2"]);
        assert_eq!(ids(two_dongles.waiting), vec!["sd3"]);

        // An SD programme alongside an HD one does not fit the same slot, and
        // a running SD capture only frees two thirds of it — not a whole one.
        let mixed = [
            sched("hd", "atsc://rf=15;program=1"),
            sched("sd5", "atsc://rf=8;program=4"),
        ];
        remember_ota_resolution("rf=15;program=1", 1920, 1080);
        let with_hd = select_startable(&mixed, &[], one_hd_slot, &ProviderLoad::default());
        assert_eq!(ids(with_hd.startable), vec!["hd"]);
        assert_eq!(ids(with_hd.waiting), vec!["sd5"]);
        let after_sd = select_startable(
            &mixed,
            &[],
            DvrBudget {
                used_units: SD_UNITS,
                used_tuners: 1,
                ..one_hd_slot
            },
            &ProviderLoad::default(),
        );
        assert_eq!(ids(after_sd.startable), vec!["sd5"]);
        assert_eq!(ids(after_sd.waiting), vec!["hd"]);

        // Prices: unmeasured is HD, 480i/576i is SD, 720p is not.
        assert_eq!(capture_units(None), HD_UNITS);
        assert_eq!(capture_units(Some((704, 480))), SD_UNITS);
        assert_eq!(capture_units(Some((720, 576))), SD_UNITS);
        assert_eq!(capture_units(Some((1280, 720))), HD_UNITS);
        assert_eq!(capture_units(Some((1920, 1080))), HD_UNITS);
        // The memory is keyed by tuned programme, not by the whole URL.
        assert_eq!(
            ota_program_key("ATSC://RF=8;PROGRAM=4").as_deref(),
            Some("rf=8;program=4")
        );
        assert_eq!(ota_program_key("https://cdn.test/a.m3u8"), None);
        assert_eq!(expected_capture_units("atsc://rf=8;program=4"), SD_UNITS);
        assert_eq!(expected_capture_units("atsc://rf=99;program=9"), HD_UNITS);
        // Tier table unchanged where it mattered: a Pi 4B keeps ONE HD slot.
        assert_eq!(dvr_encode_units(Some(&HwVideoEncoder::V4l2M2m), 4), HD_UNITS);
        assert_eq!(dvr_ota_capacity(2, Some(&HwVideoEncoder::V4l2M2m), 4), 1);
    }

    /// A refused start on a busy tuner is capacity, not a broken airing: the
    /// row keeps its 'scheduled' status for the next pass instead of being
    /// finalized as failed.
    #[test]
    fn a_busy_tuner_is_capacity_not_a_start_failure() {
        assert!(tuner_capacity_failure(
            "all 1 tuner(s) are in use (Show__RF 24): concurrent recordings are limited to the number of available tuners — stop one before starting another"
        ));
        // The encode-path answer is capacity too: a free dongle does not make
        // the refusal a broken airing.
        assert!(tuner_capacity_failure(
            "this machine can carry 1 OTA capture at a time (2 tuners, but each one is a full HD transcode and the CPU cannot take another) — in use now: CBS 5; stop one before starting another"
        ));
        assert!(!tuner_capacity_failure("no lock on rf 24 after 90s"));
        assert!(!tuner_capacity_failure("connection reset by peer"));
    }

    /// A free dongle is not a free CPU: the encode-path gate refuses the
    /// session that would spill, names what holds the slots, and claims no
    /// limit at all where the host's tuners are unknown.
    #[test]
    fn the_encode_path_refuses_before_the_cpu_spills() {
        let busy = vec!["CBS 5 (live view)".to_string()];
        // A Pi 4B: two tuners, one safe concurrent HD capture, one held.
        let pi = DvrBudget {
            units: HD_UNITS,
            tuners: 2,
            used_units: HD_UNITS,
            used_tuners: 1,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        let msg = ota_capacity_refusal(&pi, HD_UNITS, &busy).expect("one slot, one held");
        assert!(msg.contains("can carry 1 OTA capture at a time"), "{msg}");
        assert!(msg.contains("2 tuners"), "{msg}");
        assert!(msg.contains("CBS 5 (live view)"), "{msg}");
        assert!(tuner_capacity_failure(&msg));
        // The relaxation is only real if this gate prices what the engine
        // picks with: an SD subchannel fits while the running capture is SD
        // (1 + 1 of the 3 units), where a second HD one would not — and an HD
        // capture already running leaves no room for anything.
        assert!(ota_capacity_refusal(&pi, SD_UNITS, &busy).is_some());
        let sd_running = DvrBudget {
            units: HD_UNITS,
            tuners: 2,
            used_units: SD_UNITS,
            used_tuners: 1,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        assert!(ota_capacity_refusal(&sd_running, SD_UNITS, &busy).is_none());
        assert!(ota_capacity_refusal(&sd_running, HD_UNITS, &busy).is_some());
        // A free slot is not a refusal, and an empty host is never one.
        let free = DvrBudget {
            units: 2 * HD_UNITS,
            tuners: 2,
            used_units: HD_UNITS,
            used_tuners: 1,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        assert!(ota_capacity_refusal(&free, HD_UNITS, &busy).is_none());
        assert!(ota_capacity_refusal(
            &DvrBudget {
                units: HD_UNITS,
                tuners: 2,
                used_units: 0,
                used_tuners: 0,
                resuming: 0,
                streams: 0,
                streams_running: 0,
            },
            HD_UNITS,
            &[]
        )
        .is_none());
        // Unknown tuner count invents no limit (there is nothing to record
        // with, and the pipeline refuses honestly).
        let unknown = DvrBudget {
            units: NO_CLAIM_UNITS,
            tuners: 0,
            used_units: HD_UNITS,
            used_tuners: 1,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        };
        assert!(ota_capacity_refusal(&unknown, HD_UNITS, &busy).is_none());
        // Plural wording, and an unnamed holder still reads.
        let many = ota_capacity_refusal(
            &DvrBudget {
                units: 3 * HD_UNITS,
                tuners: 4,
                used_units: 3 * HD_UNITS,
                used_tuners: 3,
                resuming: 0,
                streams: 0,
                streams_running: 0,
            },
            HD_UNITS,
            &[],
        )
        .expect("three slots, three held");
        assert!(many.contains("can carry 3 OTA captures at a time"), "{many}");
        assert!(many.contains("another session"), "{many}");
    }

    /// Crash recovery: an airing that was recording when the app stopped is
    /// RESUMED when its partial is playable and its window is still open — and
    /// finalized as interrupted otherwise. Windows that passed while idle
    /// become 'missed' at engine start.
    #[test]
    fn dvr_engine_recovery_resumes_a_live_airing() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-rec-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
        let base = now_ms();
        // The partial a killed capture leaves: real bytes under the airing's name.
        let partial = dir.join("T__C_1792000000000.mp4");
        std::fs::write(&partial, b"ftyp-moof-partial").unwrap();
        for (i, (id, status, start, end, path)) in [
            // Still airing, partial on disk → resume.
            (
                "st:1:1c",
                "recording",
                base - 60_000,
                base + 60_000,
                Some(partial.clone()),
            ),
            // Still airing, but no file was noted → nothing to continue.
            ("st:2:2c", "recording", base - 60_000, base + 60_000, None),
            // A window that passed while the app was down.
            ("st:3:3c", "scheduled", base - 60_000, base - 30_000, None),
            ("st:4:4c", "scheduled", base + 60_000, base + 120_000, None),
            // Still 'recording' but its airing is over → close it out.
            (
                "st:5:5c",
                "recording",
                base - 7_200_000,
                base - 3_600_000,
                Some(partial.clone()),
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let rec = crate::store::DvrSchedule {
                id: id.into(),
                // One station each: two rows on one station at one start is
                // the same airing booked twice, which the store now refuses
                // (that is what wrote two parts of one Reba airing).
                station_id: format!("st{i}"),
                program_id: i as i64 + 1,
                show_title: "T".into(),
                episode_title: None,
                description: None,
                channel_name: "C".into(),
                stream_url: "http://example.invalid/x.m3u8".into(),
                start_time_ms: start,
                end_time_ms: end,
                created_at_ms: base,
                status: status.into(),
                series_key: None,
                file_path: path.map(|p| p.to_string_lossy().into_owned()),
                size_bytes: None,
                error: None,
            };
            assert!(store.dvr_schedule(&rec).unwrap());
        }
        assert_eq!(
            recover_interrupted_captures(&store, base),
            (1, 2),
            "one airing resumes, two are closed out"
        );
        let live = store.dvr_get("st:1:1c").unwrap().unwrap();
        assert_eq!(live.status, "scheduled", "back in the engine's queue");
        assert_eq!(
            live.file_path.as_deref(),
            Some(partial.to_string_lossy().as_ref()),
            "the partial is kept: it is what the continuation joins onto"
        );
        assert_eq!(store.dvr_get("st:2:2c").unwrap().unwrap().status, "failed");
        assert_eq!(store.dvr_get("st:5:5c").unwrap().unwrap().status, "failed");
        store
            .dvr_mark_missed(base, "window passed while the app was closed")
            .unwrap();
        assert_eq!(store.dvr_get("st:3:3c").unwrap().unwrap().status, "missed");
        assert_eq!(
            store.dvr_get("st:4:4c").unwrap().unwrap().status,
            "scheduled"
        );
        // The resumed airing keeps its open window: the missed sweep must not
        // claim the row it was just put back in the queue for.
        assert_eq!(
            store.dvr_get("st:1:1c").unwrap().unwrap().status,
            "scheduled"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Only a partial that is really on disk is continued; a noted path whose
    /// file is gone would otherwise start a capture that joins to nothing.
    #[test]
    fn a_resumed_airing_continues_only_a_partial_that_exists() {
        let dir = std::env::temp_dir().join(format!("thedorey-dvr-part-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Show__Chan_1.mp4");
        std::fs::write(&file, b"x").unwrap();
        let path = file.to_string_lossy().into_owned();
        assert_eq!(dvr_resume_part(Some(&path)), Some(path.clone()));
        assert_eq!(dvr_resume_part(Some("   ")), None, "blank path");
        assert_eq!(dvr_resume_part(None), None, "nothing noted");
        assert_eq!(
            dvr_resume_part(Some("/nonexistent/Show__Chan_1.mp4")),
            None,
            "the file is gone: a fresh recording is NOT a continuation"
        );
        std::fs::remove_file(&file).unwrap();
        assert_eq!(dvr_resume_part(Some(&path)), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The one failure the watcher used to be blind to: ffmpeg alive, nothing
    /// written. The row kept claiming to record while the airing drained away
    /// (bench 2026-10-27: three resumed Pluto captures, zero bytes for the rest
    /// of the hour).
    #[test]
    fn a_capture_that_stops_writing_is_treated_as_wedged() {
        let now = 1_000_000_000_i64;
        // Writing now → healthy, however long it has been recording.
        assert!(!capture_stalled(now - 600_000, Some(now), now));
        assert!(!capture_stalled(now - 600_000, Some(now - 30_000), now));
        // Silent across the threshold → wedged.
        assert!(capture_stalled(now - 600_000, Some(now - DVR_STALL_MS), now));
        assert!(capture_stalled(now - 600_000, Some(now - 900_000), now));
        // No file yet: judged from the capture's own start, so a slow first
        // segment is grace, while a capture that never wrote a byte is a
        // stall like any other.
        assert!(!capture_stalled(now - 30_000, None, now), "startup grace");
        assert!(capture_stalled(now - DVR_STALL_MS - 1, None, now));
        // …and the watcher's input is the real mtime of the capture file.
        let dir = std::env::temp_dir().join(format!("thedorey-stall-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Show__Chan_1.mp4");
        assert_eq!(capture_mtime_ms(&file), None, "no file yet");
        std::fs::write(&file, b"x").unwrap();
        let mt = capture_mtime_ms(&file).expect("mtime of a written capture");
        let fresh_now = now_ms();
        assert!((mt - fresh_now).abs() < 60_000, "mtime is wall clock");
        assert!(!capture_stalled(fresh_now - 600_000, Some(mt), fresh_now));
        assert!(capture_stalled(
            fresh_now - 600_000,
            Some(mt - DVR_STALL_MS),
            fresh_now
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A scratch dir that cleans itself up, so the transcription guards can be
    /// exercised without whisper installed (both branches return before the
    /// interpreter probe).
    fn scratch_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("thedorey-stt-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// Podcast summaries consume the flat text, not cues: the batch sidecar's
    /// `[MM:SS.mmm] ` prefixes must never leak into an episode summary prompt.
    #[test]
    fn transcript_sidecar_flattens_into_prose() {
        let raw = "[00:00.000] Welcome to the show.\n\n[00:02.500] Today we talk about\n[00:04.000] bread.\n";
        assert_eq!(
            cue_text_lines(raw),
            "Welcome to the show. Today we talk about bread."
        );
        assert_eq!(cue_text_lines("\n\n"), "");
    }

    /// The library's "Transcribe now" must say WHY it could not start — a
    /// deleted row silently doing nothing is the bug this guard prevents.
    #[test]
    fn requested_transcription_reports_a_missing_capture() {
        let dir = scratch_dir("missing");
        let err = spawn_recording_transcribe_now(&dir.join("gone.mp4")).unwrap_err();
        assert!(err.contains("recording missing"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A capture that already has its `<stem>.vtt` is a no-op, never a second
    /// whisper run (and this branch is reached before the interpreter probe).
    #[test]
    fn requested_transcription_skips_an_existing_transcript() {
        let dir = scratch_dir("existing");
        let capture = dir.join("Show_1.mp4");
        std::fs::write(&capture, b"not really an mp4").expect("capture");
        std::fs::write(dir.join("Show_1.vtt"), "WEBVTT\n").expect("vtt");
        assert!(
            !spawn_recording_transcribe_now(&capture).expect("existing transcript is not an error"),
            "nothing should be queued"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Broadcast captions carry padding (`\h`), styling spans, music-only cues,
    /// a leading speaker dash and roll-up repeats. The transcript keeps the
    /// words and nothing else.
    #[test]
    fn caption_cues_become_transcript_prose() {
        let raw = "WEBVTT\n\n\
             00:00.500 --> 00:02.169\n-Sorry.\n\n\
             00:02.202 --> 00:03.437\n\\h\\h\\hDo I detect a little PMS?\n\n\
             00:03.503 --> 00:05.539\nI didn't think that\nwas till next week.\n\n\
             00:05.572 --> 00:06.907\n♪\n\n\
             00:06.940 --> 00:08.508\n<v Ann>You carry a gun.</v>\n\n\
             00:08.542 --> 00:10.711\nYou carry a gun.\n\n";
        let cues = caption_transcript_cues(&webvtt_cues(raw));
        let texts: Vec<&str> = cues.iter().map(|c| c.2.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "Sorry.",
                "Do I detect a little PMS?",
                // A caption's line break is layout, not meaning: one line here.
                "I didn't think that was till next week.",
                // Styling stripped, and the roll-up repeat of the same line
                // (608 re-emits the previous cue with each new word) dropped.
                "You carry a gun.",
            ]
        );
        assert_eq!(cues[0].0, "00:00.500", "cue timing survives normalization");
    }

    /// Sparse captions are not a transcript: a channel that captioned one
    /// advert on an hour-long capture must still hand the audio to whisper.
    #[test]
    fn caption_transcript_needs_programme_coverage() {
        assert!(!caption_text_is_enough(&[]));
        let cue = |i: usize, text: &str| {
            (
                format!("00:{i:02}.000"),
                format!("00:{i:02}.500"),
                text.to_string(),
            )
        };
        let sparse: Vec<_> = (1..=3).map(|i| cue(i, "Brought to you by.")).collect();
        assert!(
            !caption_text_is_enough(&sparse),
            "3 cues is an advert, not a transcript"
        );
        let covered: Vec<_> = (1..=8)
            .map(|i| cue(i, "Orville's trailer is coming up now."))
            .collect();
        assert!(caption_text_is_enough(&covered));
    }

    /// `<stem>.vtt` + `<stem>.txt` in exactly the whisper batch's shape, so the
    /// Transcript panel, transcript search and every Ollama analysis pick
    /// captions up with no frontend change.
    #[test]
    fn caption_sidecars_use_the_whisper_sidecar_shape() {
        let dir = scratch_dir("caption-sidecars");
        let capture = dir.join("Show_7.mp4");
        std::fs::write(&capture, b"x").expect("capture");
        let cues = vec![
            (
                "00:01.500".to_string(),
                "00:03.000".to_string(),
                "Do I detect a little PMS?".to_string(),
            ),
            (
                "00:04.000".to_string(),
                "00:05.500".to_string(),
                "You carry a gun.".to_string(),
            ),
        ];
        assert!(write_transcript_sidecars(&capture, &cues, Some("en")));
        let vtt = std::fs::read_to_string(dir.join("Show_7.vtt")).expect("vtt");
        assert!(vtt.starts_with("WEBVTT\n\n"));
        assert!(
            vtt.contains("00:01.500 --> 00:03.000\nDo I detect a little PMS?\n"),
            "{vtt}"
        );
        let txt = std::fs::read_to_string(dir.join("Show_7.txt")).expect("txt");
        assert_eq!(
            txt,
            "[00:01.500] Do I detect a little PMS?\n[00:04.000] You carry a gun.\n"
        );
        // The flat sidecar keeps the `[MM:SS.mmm] ` prefix `cue_text` strips, so
        // every summary/search reader sees plain speech.
        assert_eq!(
            cue_text_lines(&txt),
            "Do I detect a little PMS? You carry a gun."
        );
        // No stale temp file survives the write.
        assert!(!dir.join("Show_7.vtt.tmp").exists());
        assert_eq!(transcript_language_for(&capture).as_deref(), Some("en"));
        assert!(!write_transcript_sidecars(&capture, &[], Some("en")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Field 2 (CC3/CC4) decodes come back with CEA-608 control-byte residue
    /// glued to the dialogue. These exact strings are from the bench capture
    /// (a Cinemax film's Spanish track, 2026-10-22).
    #[test]
    fn caption_cues_drop_cea608_control_residue() {
        // Tail glued to a real word, both shapes seen in the file.
        assert_eq!(
            caption_cue_text("vendido en un d\u{ed}a.MM"),
            "vendido en un d\u{ed}a."
        );
        assert_eq!(
            caption_cue_text("Ahora ya solo miran las fotos.C@"),
            "Ahora ya solo miran las fotos."
        );
        assert_eq!(caption_cue_text("(SUSPIRA)MM"), "(SUSPIRA)");
        // A cue that is ONLY the residue is noise, not dialogue.
        assert_eq!(caption_cue_text("MMXEC@MMXEMMXEMMXEC@PA"), "");
        assert_eq!(caption_cue_text("MM"), "");
        // Real text survives untouched, including words ending in a single
        // artifact letter and ordinary words that merely contain them.
        assert_eq!(
            caption_cue_text("A SEP retirement account."),
            "A SEP retirement account."
        );
        assert_eq!(
            caption_cue_text("PAM, hold the line."),
            "PAM, hold the line."
        );
        assert_eq!(
            caption_cue_text("Were you talking to me?"),
            "Were you talking to me?"
        );
    }

    /// The residue must not survive the whole caption path: a Spanish field 2
    /// decode goes in, clean cues come out (and the noise cues do not inflate
    /// the transcript, nor starve the language guess).
    #[test]
    fn field2_captions_are_transcribed_without_residue() {
        let raw = "WEBVTT\n\n\
            00:00.500 --> 00:02.000\nMMXEC@MMXE\n\n\
            00:02.000 --> 00:04.000\nNARRADOR: Roma, hace tres a\u{f1}os\ny medio.MM\n\n\
            00:04.000 --> 00:06.000\nHueles rico.C@\n\n\
            00:06.000 --> 00:08.000\n\u{bf}Qu\u{e9} tal tu d\u{ed}a?MM\n\n\
            00:08.000 --> 00:10.000\nDesastroso.XE\n\n";
        let cues = caption_transcript_cues(&webvtt_cues(raw));
        assert_eq!(cues.len(), 4, "{cues:?}");
        assert_eq!(cues[0].2, "NARRADOR: Roma, hace tres a\u{f1}os y medio.");
        assert_eq!(cues[1].2, "Hueles rico.");
        let spoken = cues
            .iter()
            .map(|c| c.2.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(!spoken.contains("MM"), "{spoken}");
        assert!(!spoken.contains('@'), "{spoken}");
    }

    fn live_cue(n: usize, text: &str) -> Vec<(String, String, String)> {
        (0..n)
            .map(|i| {
                (
                    format!("00:{i:02}.000"),
                    format!("00:{i:02}.500"),
                    text.to_string(),
                )
            })
            .collect()
    }

    const LIVE_EN: &str = "Were you talking about me? I don't know what you mean, \
        and the trailer is coming up now. Just tell me the truth because I can't \
        do this with you anymore.";
    const LIVE_ES: &str = "¿Qué tal tu día? Desastroso. Tengo un Thunderbird que \
        hace un año habría vendido en un día, y ahora ya solo miran las fotos. \
        Hueles rico. ¿Y qué tal tu día? Fantástico.";

    /// Live TV captions follow the language preference: field 1 is decoded
    /// first, a wrong-language field pays for the second decode, and the answer
    /// is remembered so the 30 s ffmpeg pass does not decode twice forever.
    #[test]
    fn live_captions_choose_the_field_in_the_preferred_language() {
        let mut calls = 0;
        let mut chosen = None;
        let en_only = |field: &'static str| {
            calls += 1;
            match field {
                "first" => Some(live_cue(6, LIVE_EN)),
                _ => None,
            }
        };
        let cues = choose_live_cues("en", &mut chosen, en_only).expect("cues");
        assert!(cues[0].2.contains("talking about me"));
        assert_eq!(calls, 1, "a matching field 1 must not cost a second decode");
        assert_eq!(chosen, Some("first"));

        // Ocean's Twelve shape: field 1 is Spanish, field 2 English, pref en.
        let mut calls = 0;
        let mut chosen = None;
        let split = |field: &'static str| {
            calls += 1;
            match field {
                "first" => Some(live_cue(6, LIVE_ES)),
                _ => Some(live_cue(6, LIVE_EN)),
            }
        };
        let cues = choose_live_cues("en", &mut chosen, split).expect("cues");
        assert!(cues[0].2.contains("talking about me"), "{cues:?}");
        assert_eq!(calls, 2);
        assert_eq!(chosen, Some("second"));

        // Remembered: the next tick decodes ONLY that field.
        let mut calls = 0;
        let remembered = |field: &'static str| {
            calls += 1;
            (field == "second").then(|| live_cue(6, LIVE_EN))
        };
        let cues = choose_live_cues("en", &mut chosen, remembered).expect("cues");
        assert!(cues[0].2.contains("talking about me"));
        assert_eq!(calls, 1, "a settled field must be the only decode");

        // Spanish preferred, both fields Spanish: keep field 1, no blank screen.
        let mut chosen = None;
        let both_es = |_field: &'static str| Some(live_cue(6, LIVE_ES));
        let cues = choose_live_cues("es", &mut chosen, both_es).expect("cues");
        assert!(cues[0].2.contains("Desastroso"));
        assert_eq!(chosen, Some("first"));

        // `any` takes whatever field 1 sends without a probe.
        let mut calls = 0;
        let mut chosen = None;
        let any = |field: &'static str| {
            calls += 1;
            (field == "first").then(|| live_cue(6, LIVE_ES))
        };
        assert!(choose_live_cues("any", &mut chosen, any).is_some());
        assert_eq!((calls, chosen), (1, Some("first")));
    }

    /// A tick too sparse to classify must NOT settle on field 1: that is the
    /// state in which both fields look alike, and locking it is how the wrong
    /// track gets picked for the rest of a session.
    #[test]
    fn live_captions_do_not_lock_a_field_they_cannot_classify() {
        let mut chosen = None;
        let sparse = |_field: &'static str| Some(live_cue(1, "Hi."));
        assert!(choose_live_cues("es", &mut chosen, sparse).is_some());
        assert_eq!(chosen, None, "an unclassifiable tick settles nothing");
        // A field that stops producing cues is re-probed instead of stuck.
        let mut chosen = Some("second");
        let mut calls = 0;
        let died = |field: &'static str| {
            calls += 1;
            (field == "first").then(|| live_cue(6, LIVE_EN))
        };
        let cues = choose_live_cues("en", &mut chosen, died).expect("cues");
        assert!(cues[0].2.contains("talking about me"));
        assert_eq!(calls, 2, "dead field, then field 1");
        assert_eq!(chosen, Some("first"));
    }

    /// Transcripts already on disk get tidied without any decode: only
    /// caption-sourced sidecars are touched, and a clean one is left alone.
    #[test]
    fn startup_pass_cleans_tainted_caption_transcripts() {
        let dir = scratch_dir("caption-clean");
        let dir = dir.join("recordings");
        std::fs::create_dir_all(&dir).expect("dir");

        // Tainted caption transcript (field 2, pre-fix).
        let tainted = dir.join("Tainted_Show.mp4");
        std::fs::write(&tainted, b"x").expect("media");
        std::fs::write(
            dir.join("Tainted_Show.vtt"),
            "WEBVTT\n\nNOTE thedorey-source: broadcast-captions\nNOTE thedorey-language: es\n\n\
             00:01.000 --> 00:02.000\nNARRADOR: Hola.MM\n\n\
             00:02.000 --> 00:03.000\n¿Qué tal tu día?MM\n\n\
             00:03.000 --> 00:04.000\nMMXEC@MMXEMMXEMMXEC@PA\n\n",
        )
        .expect("vtt");
        std::fs::write(
            dir.join("Tainted_Show.txt"),
            "[00:01.000] NARRADOR: Hola.MM\n[00:02.000] ¿Qué tal tu día?MM\n",
        )
        .expect("txt");

        // A clean caption transcript: byte-identical afterwards.
        let clean = dir.join("Clean_Show.mp4");
        std::fs::write(&clean, b"x").expect("media");
        let clean_vtt =
            "WEBVTT\n\nNOTE thedorey-source: broadcast-captions\nNOTE thedorey-language: en\n\n\
             00:01.000 --> 00:02.000\nWere you talking about me?\n\n";
        std::fs::write(dir.join("Clean_Show.vtt"), clean_vtt).expect("vtt");

        // A whisper transcript: not ours to rewrite (no source note).
        let whisper = dir.join("Whisper_Show.mp4");
        std::fs::write(&whisper, b"x").expect("media");
        let whisper_vtt = "WEBVTT\n\n00:01.000 --> 00:02.000\nHmm, MM stuff.\n\n";
        std::fs::write(dir.join("Whisper_Show.vtt"), whisper_vtt).expect("vtt");

        assert_eq!(clean_caption_transcripts(&dir), 1);

        let fixed = std::fs::read_to_string(dir.join("Tainted_Show.vtt")).expect("vtt");
        assert!(!fixed.contains("MM"), "{fixed}");
        assert!(fixed.contains("NARRADOR: Hola.\n"), "{fixed}");
        assert!(fixed.contains("¿Qué tal tu día?\n"), "{fixed}");
        assert!(fixed.contains("NOTE thedorey-language: es"), "{fixed}");
        let fixed_txt = std::fs::read_to_string(dir.join("Tainted_Show.txt")).expect("txt");
        assert_eq!(
            fixed_txt,
            "[00:01.000] NARRADOR: Hola.\n[00:02.000] ¿Qué tal tu día?\n"
        );

        assert_eq!(
            std::fs::read_to_string(dir.join("Clean_Show.vtt")).expect("vtt"),
            clean_vtt,
            "a clean transcript must not be rewritten"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("Whisper_Show.vtt")).expect("vtt"),
            whisper_vtt,
            "whisper's transcript is not a caption transcript"
        );
        // Idempotent: a second launch finds nothing left to clean.
        assert_eq!(clean_caption_transcripts(&dir), 0);
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    /// The Ocean's Twelve case: a Spanish caption track must not become the
    /// transcript of an English programme. The field choice is driven by this
    /// guess, so it has to be right on real caption dialogue.
    #[test]
    fn caption_language_is_guessed_from_dialogue() {
        let spanish = "NARRADOR: Roma, hace tres años y medio. Hola. ¿Qué tal tu día? \
            Desastroso. Tengo un Thunderbird que hace un año habría vendido en un día. \
            Ahora ya solo miran las fotos. Hueles rico. ¿Y qué tal tu día? Fantástico.";
        assert_eq!(guess_language(spanish), Some("es"));

        let english = "Were you talking about me? I don't know what you mean. \
            The trailer is coming up, and we have to be there. Just tell me the truth, \
            because I can't do this with you anymore. Are you with me or not?";
        assert_eq!(guess_language(english), Some("en"));

        // Too little text to tell: unknown. Unknown is ACCEPTED by the caller —
        // discarding every unclassified caption track would pay for whisper.
        assert_eq!(guess_language("Hi."), None);
        assert!(caption_language_matches("en", None));
    }

    #[test]
    fn caption_language_preference_rejects_the_wrong_language_only() {
        assert!(caption_language_matches("en", Some("en")));
        assert!(!caption_language_matches("en", Some("es")));
        // "any" keeps whatever service the programme offers.
        assert!(caption_language_matches("any", Some("es")));
        // The process-wide preference the extractor reads (default en).
        set_caption_language("es");
        assert_eq!(caption_language(), "es");
        set_caption_language(""); // ignored, not an empty language
        assert_eq!(caption_language(), "es");
        set_caption_language("en");
        assert_eq!(caption_language(), "en");
    }

    /// Provenance travels IN the vtt (a NOTE line every parser skips), so a
    /// transcript never loses where it came from — and the library can label a
    /// caption transcript differently from a machine guess.
    #[test]
    fn transcript_source_travels_with_the_sidecar() {
        let dir = scratch_dir("transcript-source");
        let capture = dir.join("Show_9.mp4");
        std::fs::write(&capture, b"x").expect("capture");
        assert_eq!(
            transcript_source_for(&capture),
            None,
            "no sidecar, no source"
        );
        // What whisper's batch writes: a bare header.
        std::fs::write(
            dir.join("Show_9.vtt"),
            "WEBVTT\n\n00:01.000 --> 00:02.000\nhi there\n",
        )
        .unwrap();
        assert_eq!(transcript_source_for(&capture), Some("whisper"));
        let cues = vec![(
            "00:01.500".to_string(),
            "00:03.000".to_string(),
            "Do I detect a little PMS?".to_string(),
        )];
        assert!(write_transcript_sidecars(&capture, &cues, Some("es")));
        assert_eq!(transcript_source_for(&capture), Some("captions"));
        assert_eq!(
            transcript_language_for(&capture).as_deref(),
            Some("es"),
            "the language travels with the transcript"
        );
        // The note is a WebVTT comment, not a cue: the parsers still read
        // exactly the cues written.
        let vtt = std::fs::read_to_string(dir.join("Show_9.vtt")).unwrap();
        assert_eq!(caption_transcript_cues(&webvtt_cues(&vtt)).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A caption file that shipped beside the media (a video podcast's track)
    /// becomes the standard sidecars — and a thin one is refused so whisper
    /// still does the job.
    #[test]
    fn subtitle_files_become_transcripts_only_when_they_cover_the_media() {
        let dir = scratch_dir("subtitle-file");
        let media = dir.join("abc123.m4a");
        std::fs::write(&media, b"x").expect("media");
        let cc = dir.join("abc123.cc.vtt");
        std::fs::write(
            &cc,
            "WEBVTT\n\n00:00.500 --> 00:02.000\nWelcome to \nthe show.\n\n",
        )
        .unwrap();
        assert!(
            !transcript_from_subtitle_file(&media, &cc),
            "one cue is not a transcript"
        );
        let mut body = String::from("WEBVTT\n\n");
        for i in 0..8 {
            // Distinct lines: consecutive identical cues are the 608 roll-up
            // repeat `caption_transcript_cues` deliberately collapses.
            body.push_str(&format!(
                "00:{i:02}.000 --> 00:{i:02}.500\nAnd now, part {i} of the show.\n\n"
            ));
        }
        std::fs::write(&cc, body).unwrap();
        assert!(transcript_from_subtitle_file(&media, &cc));
        let txt = std::fs::read_to_string(dir.join("abc123.txt")).expect("txt");
        assert!(
            txt.starts_with("[00:00.000] And now, part 0 of the show."),
            "{txt}"
        );
        assert_eq!(transcript_source_for(&media), Some("captions"));
        // Never a second pass over a finished transcript.
        assert!(!transcript_from_subtitle_file(&media, &cc));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Radio rows (and internet-radio sessions) cannot carry captions; only a
    /// video capture is worth a decode pass at startup.
    #[test]
    fn only_video_captures_can_carry_captions() {
        assert!(is_video_capture_kind("iptv"));
        assert!(is_video_capture_kind("tv"));
        assert!(!is_video_capture_kind("radio"));
        assert!(!is_video_capture_kind("radio-ts"));
        assert!(!is_video_capture_kind("radio-live"));
    }

    /// The startup backfill only ever hands the decoder a video capture that
    /// has no transcript yet; an audio row or a finished capture would be
    /// wasted work (and the old file is the user's to re-transcribe).
    #[test]
    fn caption_backfill_skips_audio_rows_and_finished_captures() {
        let dir = scratch_dir("caption-backfill");
        let video = dir.join("Old_Show.mp4");
        std::fs::write(&video, b"x").expect("video");
        assert!(caption_backfill_wanted("iptv", &video));
        std::fs::write(dir.join("Old_Show.vtt"), "WEBVTT\n").expect("vtt");
        assert!(
            !caption_backfill_wanted("iptv", &video),
            "already transcribed"
        );
        std::fs::remove_file(dir.join("Old_Show.vtt")).expect("remove vtt");
        assert!(
            !caption_backfill_wanted("radio", &video),
            "audio has no captions"
        );
        assert!(
            !caption_backfill_wanted("iptv", &dir.join("gone.mp4")),
            "a deleted capture is not a candidate"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A capture title can carry filtergraph metacharacters; a colon would be
    /// read as an option separator, which is why the pass runs with the
    /// capture's parent as cwd and passes only the basename.
    #[test]
    fn caption_filter_names_are_escaped_for_the_filtergraph() {
        assert_eq!(caption_filter_name("Show_7.mp4"), "Show_7.mp4");
        assert_eq!(
            caption_filter_name("Live at 5:30 [HD], part 2; .mp4"),
            "Live at 5\\:30 \\[HD\\]\\, part 2\\; .mp4"
        );
    }

    /// OTA recordings copy the live HLS, so the transcode must carry the
    /// programme's A53 captions — that bitstream IS the recording's transcript.
    /// With a working VAAPI node the same session encodes on the iGPU; its CC
    /// export is unconditional, so `-a53cc` (a libx264-only option) must NOT
    /// be emitted for it — ffmpeg warns and discards an unknown/private
    /// option, and the warning is what started the "VAAPI drops captions"
    /// rumour.
    #[test]
    fn ota_transcode_uses_vaapi_when_a_device_is_available() {
        let args = ota_live_video_args_for_hw(
            None,
            Some(&HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"))),
        );
        let joined = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            joined.contains("-init_hw_device vaapi=va:/dev/dri/renderD128"),
            "the render node must be opened: {joined}"
        );
        assert!(joined.contains("-c:v h264_vaapi"), "{joined}");
        assert!(!joined.contains("libx264"), "never both encoders: {joined}");
        // Software deinterlace then hwupload: VAAPI decode measured slower
        // than software on this driver, so only the encode moves.
        assert!(
            joined.contains("-vf yadif=0:-1:1,format=nv12,hwupload"),
            "{joined}"
        );
        assert!(!joined.contains("-crf"), "VAAPI here is CQP-only: {joined}");
        assert!(
            joined.contains("-qp 26"),
            "QP 26 is bitrate-matched to libx264 CRF 23: {joined}"
        );
        assert!(
            !joined.contains("-a53cc"),
            "h264_vaapi has no a53cc option — emitting it only logs a warning: {joined}"
        );
        assert!(
            joined.contains("-ac 2"),
            "the ADTS pin is encoder-independent: {joined}"
        );

        // The software chain keeps the explicit A53 pin.
        let software = ota_live_video_args_for_hw(None, None);
        let software = software
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(software.contains("-c:v libx264"), "{software}");
        assert!(software.contains("-a53cc 1"), "{software}");

        // The zero-CPU copy path stays a copy, device or not.
        let copy = ota_live_video_args_for_hw(
            Some("0"),
            Some(&HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"))),
        );
        assert_eq!(copy.len(), 2);
        assert_eq!(copy[1], std::ffi::OsString::from("copy"));
    }

    /// The IPTV timeshift buffer exists because a browser cannot decode some
    /// of what a CDN sends. Audio is ALWAYS stereo AAC; video stays a copy
    /// unless the caller flagged an undecodable source codec, in which case a
    /// browser-playable H.264 encode is the whole point of the session.
    #[test]
    fn iptv_stream_copies_video_but_always_reencodes_audio() {
        let joined = iptv_stream_codec_args(true, false, None).join(" ");
        assert!(joined.contains("-c:v copy"), "{joined}");
        assert!(joined.contains("-c:a aac"), "{joined}");
        assert!(joined.contains("-ac 2"), "{joined}");
        assert!(!joined.contains("libx264"), "{joined}");
        // Both streams are mapped optionally: an audio-only or video-only
        // feed must not turn the session into an ffmpeg error.
        assert!(joined.contains("-map 0:v:0?"), "{joined}");
        assert!(joined.contains("-map 0:a:0?"), "{joined}");
    }

    #[test]
    fn iptv_stream_transcodes_an_unplayable_video_codec() {
        let joined = iptv_stream_codec_args(true, true, None).join(" ");
        assert!(joined.contains("-c:v libx264"), "{joined}");
        assert!(!joined.contains("-c:v copy"), "{joined}");
        assert!(joined.contains("-vf yadif=0:-1:1"), "{joined}");
        assert!(joined.contains("-force_key_frames"), "{joined}");
        // The audio contract is the same one that gave AC-3 channels sound.
        assert!(joined.contains("-c:a aac"), "{joined}");
        assert!(joined.contains("-ac 2"), "{joined}");
    }

    #[test]
    fn iptv_stream_video_transcode_uses_the_igpu_when_available() {
        let joined = iptv_stream_codec_args(
            true,
            true,
            Some(&HwVideoEncoder::Vaapi(std::path::PathBuf::from(
                "/dev/dri/renderD128",
            ))),
        )
        .join(" ");
        assert!(
            joined.contains("-init_hw_device vaapi=va:/dev/dri/renderD128"),
            "{joined}"
        );
        assert!(joined.contains("-c:v h264_vaapi"), "{joined}");
        assert!(!joined.contains("libx264"), "never both encoders: {joined}");
        assert!(joined.contains("hwupload"), "{joined}");
    }

    #[test]
    fn iptv_radio_buffer_is_audio_only() {
        let joined = iptv_stream_codec_args(false, false, None).join(" ");
        assert!(joined.contains("-vn"), "{joined}");
        assert!(!joined.contains("-c:v"), "{joined}");
    }

    #[test]
    fn ota_transcode_carries_a53_captions() {
        let args = ota_live_video_args_for(None);
        let pos = args
            .iter()
            .position(|a| *a == std::ffi::OsString::from("-a53cc"))
            .expect("a53cc must ride the transcode");
        assert_eq!(args[pos + 1], std::ffi::OsString::from("1"));
        // The legacy zero-CPU path copies the original bitstream, captions and
        // all, so it needs no encoder option.
        assert!(!ota_live_video_args_for(Some("0"))
            .iter()
            .any(|a| *a == std::ffi::OsString::from("-a53cc")));
    }

    /// Live proof of the STARTUP BACKFILL (ffmpeg + a captioned capture):
    /// `THEDOREY_CC_FIXTURE=<capture.mp4> cargo test --lib \
    ///  caption_backfill_transcribes_an_old_capture -- --ignored --nocapture`.
    /// Takes ~100 s: the queue deliberately waits 90 s after launch.
    #[test]
    #[ignore]
    fn caption_backfill_transcribes_an_old_capture() {
        let Some(fixture) = std::env::var_os("THEDOREY_CC_FIXTURE").map(PathBuf::from) else {
            eprintln!("THEDOREY_CC_FIXTURE not set — nothing to decode");
            return;
        };
        let dir = scratch_dir("caption-backfill-live");
        let capture = dir.join(fixture.file_name().expect("fixture name"));
        std::fs::copy(&fixture, &capture).expect("copy fixture");
        // An old capture: the backfill skips anything written in the last
        // 2 min (the capture watcher owns those).
        let old = std::time::SystemTime::now() - Duration::from_secs(3600);
        std::fs::OpenOptions::new()
            .append(true)
            .open(&capture)
            .expect("open capture")
            .set_modified(old)
            .expect("age the capture");
        let store = Arc::new(Store::open(&dir.join("test.db")).expect("temp store"));
        let capture_str = capture.to_string_lossy().into_owned();
        store
            .recordings_upsert(
                &capture_str,
                "iptv",
                Some("Old Show"),
                None,
                "2026-10-01T00:00:00Z",
                600,
                1,
                "mp4",
            )
            .expect("index the capture");

        backfill_caption_transcripts(&store, &dir);
        let deadline = std::time::Instant::now() + Duration::from_secs(180);
        while std::time::Instant::now() < deadline && !capture.with_extension("vtt").is_file() {
            std::thread::sleep(Duration::from_millis(500));
        }
        assert!(
            capture.with_extension("vtt").is_file(),
            "the backfill must land the transcript"
        );
        assert_eq!(transcript_source_for(&capture), Some("captions"));
        let txt = std::fs::read_to_string(capture.with_extension("txt")).expect("txt");
        eprintln!(
            "backfill produced {} transcript line(s)",
            txt.lines().count()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live proof on a real broadcast capture (ffmpeg + a captioned programme):
    /// `THEDOREY_CC_FIXTURE=<capture.mp4> cargo test --lib \
    ///  caption_transcript_from_a_real_capture -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn caption_transcript_from_a_real_capture() {
        let Some(fixture) = std::env::var_os("THEDOREY_CC_FIXTURE").map(PathBuf::from) else {
            eprintln!("THEDOREY_CC_FIXTURE not set — nothing to decode");
            return;
        };
        let dir = scratch_dir("cc-live");
        let capture = dir.join(fixture.file_name().expect("fixture name"));
        std::fs::copy(&fixture, &capture).expect("copy fixture");
        // Through the real "Transcribe now" command: captions answer it
        // synchronously, without Python or whisper.
        assert!(
            !spawn_recording_transcribe_now(&capture).expect("captions are not an error"),
            "captions must not queue a whisper batch"
        );
        let txt = std::fs::read_to_string(capture.with_extension("txt")).expect("txt");
        assert!(txt.lines().count() >= CAPTION_MIN_CUES, "{txt}");
        eprintln!(
            "{} caption cues decoded from {}",
            txt.lines().count(),
            fixture.display()
        );
        for line in txt.lines().take(3) {
            eprintln!("  {line}");
        }
        assert!(
            !txt.contains("\\h"),
            "608 position padding must never reach the transcript"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A capture's stderr log is keyed by the capture file, so a failed
    /// recording's cause survives the NEXT recording (the old shared
    /// `ffmpeg.err.log` was truncated by every capture in the dir).
    #[test]
    fn capture_err_log_sits_beside_the_capture() {
        assert_eq!(
            capture_err_log_path(Path::new("/rec/Show_123.mp4")),
            PathBuf::from("/rec/Show_123.err.log")
        );
        assert_eq!(
            capture_err_log_path(Path::new("/rec/Show_123.ts")),
            PathBuf::from("/rec/Show_123.err.log")
        );
        assert_eq!(
            capture_err_log_path(Path::new("/rec/Show_123")),
            PathBuf::from("/rec/Show_123.err.log")
        );
    }

    #[test]
    fn about_choice_beats_the_default_and_clearing_restores_it() {
        assert_eq!(recommended_network_capture_capacity(4), 2);
        assert_eq!(recommended_network_capture_capacity(6), 5);
        assert_eq!(recommended_network_capture_capacity(32), 8);
        set_iptv_capture_cap_override(Some(5));
        assert_eq!(network_capture_capacity(6), 5);
        set_iptv_capture_cap_override(Some(0));
        assert_eq!(network_capture_capacity(6), 0);
        set_iptv_capture_cap_override(None);
        if std::env::var(IPTV_CAPTURE_CAP_ENV).is_err() {
            assert_eq!(network_capture_capacity(6), 3);
        }
    }

    /// The provider bound is a setting, not a constant: About's choice wins,
    /// clearing it returns to the deployment's env var or the default, and `0`
    /// is the deliberate "no bound" for a provider that really serves many.
    #[test]
    fn a_provider_cap_is_settable_and_clearing_restores_the_default() {
        assert_eq!(default_host_capture_capacity(), 2);
        set_host_capture_cap_override(Some(1));
        assert_eq!(per_host_capture_capacity(), 1);
        set_host_capture_cap_override(Some(0));
        assert_eq!(per_host_capture_capacity(), 0);
        set_host_capture_cap_override(None);
        if std::env::var(IPTV_HOST_CAP_ENV).is_err() {
            assert_eq!(per_host_capture_capacity(), 2);
        }
    }

    /// The rewind window is one number in MINUTES, and the HLS list size is
    /// derived from it — 30 two-second entries per minute. Clearing the choice
    /// must put the whole derivation back, not leave a stale list size.
    /// The lease and whisper settings are process-wide (an atomic plus, for the
    /// device, the process environment the python side reads), so this restores
    /// what it found. Nothing else in this module reads those variables, which
    /// is why the environment write here cannot race a sibling test.
    #[test]
    fn the_lease_and_whisper_settings_resolve_then_clear() {
        let old_lease = std::env::var(LEASE_ENV).ok();
        let old_threads = std::env::var(STT_THREADS_ENV).ok();
        let old_device = std::env::var(STT_DEVICE_ENV).ok();
        std::env::remove_var(LEASE_ENV);
        std::env::remove_var(STT_THREADS_ENV);

        set_lease_secs(Some(45));
        assert_eq!(lease_secs(), 45);
        assert_eq!(live_lease_timeout_ms(), 45_000);
        set_lease_secs(Some(0));
        assert_eq!(lease_secs(), 0, "0 is never, not automatic");
        set_lease_secs(None);
        assert_eq!(lease_secs(), default_lease_secs());
        std::env::set_var(LEASE_ENV, "90");
        assert_eq!(lease_secs(), 90, "the env var still answers with no choice");
        std::env::remove_var(LEASE_ENV);

        set_stt_settings(Some("CPU".into()), Some(3)).unwrap();
        assert_eq!(stt_device(), "cpu");
        assert_eq!(stt_threads(), 3);
        assert_eq!(std::env::var(STT_DEVICE_ENV).unwrap(), "cpu");
        assert!(
            set_stt_settings(Some("vulkan".into()), None).is_err(),
            "a device this app never tried is refused, not pinned"
        );
        assert!(set_stt_settings(None, Some(-1)).is_err());

        set_stt_settings(None, None).unwrap();
        assert_eq!(
            stt_device(),
            std::env::var(STT_DEVICE_ENV).unwrap_or_else(|_| "auto".into())
        );
        assert_eq!(stt_threads(), default_stt_threads());

        for (key, value) in [(LEASE_ENV, old_lease), (STT_THREADS_ENV, old_threads)] {
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
        match old_device {
            Some(v) => std::env::set_var(STT_DEVICE_ENV, v),
            None => std::env::remove_var(STT_DEVICE_ENV),
        }
    }

    #[test]
    fn the_radio_rewind_window_is_a_setting_and_clearing_restores_the_default() {
        assert_eq!(default_radio_buffer_min(), 30);
        set_radio_buffer_min(Some(90));
        assert_eq!(radio_buffer_min(), 90);
        assert_eq!(radio_buffer_list_size(), 90 * 30);
        set_radio_buffer_min(None);
        if std::env::var(RADIO_BUFFER_ENV).is_err() {
            assert_eq!(radio_buffer_min(), 30);
            assert_eq!(radio_buffer_list_size(), 30 * 30);
        }
    }

    /// Network captures carry retry/timeouts; local (and tuner pseudo-URL)
    /// captures must not — those read fast local files, and the HLS demuxer
    /// option would only warn on the others. Bench 2026-10-20: without these
    /// a flaky CDN turned a 2 h window into a 10 min file.
    #[test]
    fn network_captures_carry_retry_and_timeout_options() {
        let hls = network_input_args("http://tvsen7.aynascope.net/hbo2/index.m3u8");
        for expected in [
            "-reconnect",
            "-reconnect_streamed",
            "-reconnect_on_network_error",
            "-reconnect_delay_max",
            "-rw_timeout",
            "-seg_max_retry",
        ] {
            assert!(hls.contains(&expected), "HLS capture must pass {expected}");
        }
        assert_eq!(
            hls[hls.iter().position(|a| *a == "-seg_max_retry").unwrap() + 1],
            "3",
            "segments are retried, not abandoned"
        );

        // https radio/video streams get the protocol options, but a non-HLS
        // demuxer must not be handed its private option.
        let direct = network_input_args("https://example.test/live.mp3");
        assert!(direct.contains(&"-reconnect"));
        assert!(!direct.contains(&"-seg_max_retry"));
        assert!(!direct.contains(&"-allowed_extensions"));

        // Extension-less HLS segments (AMAGI ad beacons) must be fetchable:
        // the demuxer list is lifted on every ffmpeg that knows the option.
        assert!(
            hls.contains(&"-allowed_extensions")
                && hls[hls
                    .iter()
                    .position(|a| *a == "-allowed_extensions")
                    .unwrap()
                    + 1]
                    == "ALL",
            "HLS capture must allow extension-less segment names: {hls:?}"
        );

        for local in [
            "/rec/session/playlist.m3u8",
            "C:\\rec\\Show.mp4",
            "atsc://rf=31;program=3",
            "",
        ] {
            assert!(
                network_input_args(local).is_empty(),
                "{local} is not a network input"
            );
        }
    }

    /// The extension tolerance is version-gated: ffmpeg 7.1 added the generic
    /// `-extension_picky` veto (which blocks an extension-less segment even
    /// after the demuxer list is lifted), and older builds reject the option
    /// outright — passing it to Bookworm's 5.1 would break EVERY HLS capture.
    #[test]
    fn hls_extension_args_match_the_ffmpeg_version() {
        assert_eq!(
            parse_ffmpeg_version("ffmpeg version 8.1-full_build-www.gyan.dev Copyright"),
            Some((8, 1))
        );
        assert_eq!(
            parse_ffmpeg_version("ffmpeg version 7.0.2 Copyright (c) 2000-2024"),
            Some((7, 0))
        );
        assert_eq!(
            parse_ffmpeg_version("ffmpeg version 5.1.7-0+deb12u1"),
            Some((5, 1))
        );
        // A git snapshot (`n6.1`) or noise is not a version we can gate on.
        assert_eq!(parse_ffmpeg_version("ffmpeg version n6.1 Copyright"), None);
        assert_eq!(parse_ffmpeg_version("no version here"), None);

        // 7.1+: both the demuxer list and the probe veto are lifted.
        let modern = hls_extension_args_for(Some((8, 1)));
        assert!(
            modern.windows(2).any(|w| w == ["-extension_picky", "0"]),
            "{modern:?}"
        );
        assert!(
            modern
                .windows(2)
                .any(|w| w == ["-allowed_extensions", "ALL"]),
            "{modern:?}"
        );
        let just_new_enough = hls_extension_args_for(Some((7, 1)));
        assert!(just_new_enough.contains(&"-extension_picky"));

        // Older/unknown builds only get the option they have always had — an
        // unknown flag makes ffmpeg refuse to start at all.
        for old in [Some((7, 0)), Some((5, 1)), None] {
            let args = hls_extension_args_for(old);
            assert!(
                args.windows(2).any(|w| w == ["-allowed_extensions", "ALL"]),
                "{old:?}: {args:?}"
            );
            assert!(
                !args.contains(&"-extension_picky"),
                "{old:?} must not get a 7.1 flag"
            );
        }
    }

    /// The capture args that failed in the wild must stay fixed: no forced
    /// `aac_adtstoasc` (it rejects AC-3 and MP3 at init), video still copied,
    /// audio pinned to stereo AAC.
    #[test]
    fn capture_args_reencode_audio_instead_of_forcing_the_adts_filter() {
        for args in [
            MediaRegistry::iptv_capture_args(),
            MediaRegistry::radio_capture_args(),
        ] {
            let joined = args.join(" ");
            assert!(
                !args.iter().any(|a| a.contains("aac_adtstoasc")),
                "a forced ADTS filter kills AC-3/MP3 sources: {joined}"
            );
            assert!(joined.contains("-c:v copy"), "video stays copy: {joined}");
            assert!(joined.contains("-c:a aac"), "audio becomes AAC: {joined}");
            assert!(
                joined.contains("-ac 2"),
                "a concrete layout is pinned: {joined}"
            );
            assert!(
                joined.contains("frag_keyframe"),
                "live-playable fragments: {joined}"
            );
        }
    }

    #[test]
    fn recovered_capture_note_flags_a_stub_and_spares_a_full_capture() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-recover-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let started_ms = now_ms() - 600_000; // spawned 10 min ago
        let name = format!("Show_HBO_Hits_{started_ms}.mp4");
        let path = dir.join(&name);
        std::fs::write(&path, b"not a real mp4").unwrap();

        assert_eq!(capture_started_ms_from_name(&name), Some(started_ms));
        assert_eq!(capture_started_ms_from_name("Show_HBO_Hits.mp4"), None);

        // 1 min of video in a 10 min window = the Housemaid shape.
        let note = recovered_capture_note(&path, &name, 60).expect("stub must be flagged");
        assert!(note.contains("ended early"), "unexpected note: {note}");
        // 9.5 min of video in the same window is a normal capture.
        assert_eq!(recovered_capture_note(&path, &name, 570), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    /// The stall reaper's own sentence is what the row shows, so a capture this
    /// app stopped reads as the provider's freeze rather than "an external
    /// kill" (bench 2026-11-03: Duck Dynasty, four continuations in one airing,
    /// each row naming no cause and the post-mortem inventing one).
    #[test]
    fn a_stalled_capture_records_why_the_app_stopped_it() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-stall-note-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let capture = dir.join("Show_123.mp4");
        std::fs::write(&capture, b"x").unwrap();
        std::fs::write(
            capture_err_log_path(&capture),
            "[hls @ 1] Opening 'seg12.ts' for reading\n",
        )
        .unwrap();
        crate::media::note_stall(&capture, DVR_STALL_MS);
        let excerpt = capture_error_excerpt(&capture).expect("the note is the tail");
        assert!(
            excerpt.contains("provider stopped advancing the stream"),
            "{excerpt}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn capture_error_excerpt_reads_the_tail_and_dedupes() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-excerpt-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let capture = dir.join("Show_123.mp4");
        std::fs::write(&capture, b"x").unwrap();
        assert_eq!(capture_error_excerpt(&capture), None, "no log, no note");

        std::fs::write(
            capture_err_log_path(&capture),
            "[http @ 1] Error reading HTTP response: End of file\r\n\
             [http @ 2] Error reading HTTP response: End of file\r\n\
             [tcp @ 3] Failed to resolve hostname tvsen7.aynascope.net\r\n",
        )
        .unwrap();
        let excerpt = capture_error_excerpt(&capture).expect("log tail becomes the note");
        assert!(excerpt.contains("Failed to resolve hostname"), "{excerpt}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_strips_unsafe_chars() {
        assert_eq!(sanitize("Walker, Texas Ranger"), "Walker__Texas_Ranger");
        assert_eq!(sanitize(""), "media");
        assert_eq!(sanitize("../evil"), "evil");
    }

    #[test]
    fn iso_formats_epoch() {
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_from_ms(1_000_000_000_000), "2001-09-09T01:46:40Z");
    }

    #[test]
    fn radio_meta_line_parses_nrsc5_stderr_shapes() {
        // SIS station name (once per tune) and PSD track fields — the
        // real shapes seen on the bench, timestamps and all.
        let name = parse_radio_meta_line("10:22:03 Station name: BIG 94.5")
            .expect("SIS name line must parse");
        assert_eq!(name.field, "name");
        assert_eq!(name.value, "BIG 94.5");

        let song = parse_radio_meta_line("10:22:09 Title: Bohemian Rhapsody")
            .expect("PSD title line must parse");
        assert_eq!(song.field, "song");
        assert_eq!(song.value, "Bohemian Rhapsody");

        let artist =
            parse_radio_meta_line("10:22:09 Artist: Queen").expect("PSD artist line must parse");
        assert_eq!(artist.field, "artist");
        assert_eq!(artist.value, "Queen");

        // Sync chatter / unrelated lines: None (never emitted as meta).
        assert!(parse_radio_meta_line("10:22:01 Synchronized").is_none());
        assert!(parse_radio_meta_line("10:22:02 Audio program 1: und").is_none());
    }

    /// Windows nrsc5 stderr is CRLF-terminated. BufRead::lines() strips the
    /// terminator, but the parser must also survive a raw CRLF line: a
    /// trailing `\r` would ride into the now-playing title verbatim.
    /// ffmpeg's `subcc` output is WebVTT; the recorder converts it to the
    /// same (start, end, text) tuples as the ccextractor path, stripping the
    /// inline style tags ffmpeg emits for CEA-608 colours.
    #[test]
    fn ffmpeg_webvtt_cues_parse_and_strip_tags() {
        let vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:03.500\n<c.yellow>Hello</c> there\n\n00:00:04.000 --> 00:00:05.000\nSecond line\nkept\n";
        let cues = webvtt_cues(vtt);
        assert_eq!(cues.len(), 2, "{cues:?}");
        assert_eq!(cues[0].0, "00:00:01.000");
        assert_eq!(cues[0].1, "00:00:03.500");
        assert_eq!(cues[0].2, "Hello there");
        assert_eq!(cues[1].2, "Second line\nkept");
        assert!(webvtt_cues("WEBVTT\n\n").is_empty());
        assert_eq!(strip_vtt_tags("<font color=\"red\">x</font>"), "x");
    }

    /// Push-to-talk clips become a canonical 44-byte-header WAV that whisper
    /// decodes without any codec/probing (the webview sends raw PCM).
    #[test]
    fn ptt_wav_header_is_canonical_pcm16_mono() {
        let pcm = vec![1u8, 0, 2, 0, 3, 0];
        let wav = wav_pcm16(&pcm, 16_000);
        assert_eq!(wav.len(), 44 + pcm.len());
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(u16::from_le_bytes([wav[20], wav[21]]), 1, "PCM");
        assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1, "mono");
        assert_eq!(
            u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]),
            16_000
        );
        assert_eq!(
            u32::from_le_bytes([wav[28], wav[29], wav[30], wav[31]]),
            32_000
        );
        assert_eq!(u16::from_le_bytes([wav[34], wav[35]]), 16, "16-bit");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]), 6);
        assert_eq!(&wav[44..], &pcm[..]);
    }

    /// Batch transcripts are cued (`[00:01.200] text`); the voice parsers
    /// must see the bare sentence, and lines without a cue stay untouched.
    #[test]
    fn ptt_strips_cue_prefixes_only_when_present() {
        assert_eq!(cue_text("[00:01.200] play npr news"), "play npr news");
        assert_eq!(cue_text("play jazz"), "play jazz");
        assert_eq!(cue_text("[unterminated text"), "[unterminated text");
    }

    #[test]
    fn radio_meta_line_strips_crlf_and_surrounding_space() {
        let meta = parse_radio_meta_line("10:22:09 Title: Bohemian Rhapsody\r").expect("CRLF line");
        assert_eq!(meta.field, "song");
        assert_eq!(meta.value, "Bohemian Rhapsody");
        let name = parse_radio_meta_line("10:22:03 Station name: BIG 94.5\r").expect("CRLF name");
        assert_eq!(name.field, "name");
        assert_eq!(name.value, "BIG 94.5");
    }

    /// The Windows reaper's matching rule: tasklist rows carry the image name
    /// quoted with a `.exe`, a dev sidecar keeps its target-triple suffix, and
    /// nothing else in the process list may be killed (an over-broad prefix
    /// match would kill a user's own rtl_fm_probe).
    #[cfg(windows)]
    #[test]
    fn tasklist_rows_match_only_the_reap_targets() {
        // Verbatim tasklist /FO CSV /NH shape (the memory column has a comma
        // inside its quotes — the "\",\"" split keeps it intact).
        let (stem, pid) =
            tasklist_row_stem_pid("\"rtl_fm.exe\",\"12345\",\"Console\",\"1\",\"14,036 K\"")
                .expect("row parses");
        assert_eq!(stem, "rtl_fm");
        assert_eq!(pid, 12345);
        assert!(reaper_stem_matches(&stem, &["rtl_fm"]));

        let (stem, _) = tasklist_row_stem_pid(
            "\"rtl_fm-x86_64-pc-windows-msvc.exe\",\"777\",\"Console\",\"1\",\"9,000 K\"",
        )
        .expect("dev sidecar row parses");
        assert!(
            reaper_stem_matches(&stem, &["rtl_fm"]),
            "the dev sidecar's target triple must still match: {stem}"
        );

        for line in [
            "\"ffmpeg.exe\",\"4\",\"Console\",\"1\",\"1,000 K\"",
            "\"rtl_fm_probe.exe\",\"5\",\"Console\",\"1\",\"1,000 K\"",
            "INFO: No tasks are running which match the specified criteria.",
        ] {
            let matched = tasklist_row_stem_pid(line)
                .is_some_and(|(stem, _)| reaper_stem_matches(&stem, &["rtl_fm"]));
            assert!(!matched, "must not reap: {line}");
        }
        // The Windows TV scan reaps tsscan with its own stem list.
        assert!(reaper_stem_matches("tsscan", &["tsscan"]));
        assert!(!reaper_stem_matches("tsscan", &["rtl_fm"]));
    }

    #[test]
    fn ota_record_routes_atsc_urls_through_the_tuner_pipeline() {
        // start_timeshift must dispatch atsc:// to the tuner pipeline, NOT
        // to plain ffmpeg (which cannot open the pseudo-URL — the old
        // behavior made every OTA recording fail). An unresolvable rf fails
        // in frequency resolution BEFORE any hardware is touched, so this
        // asserts the routing without needing the dongle.
        let dir = std::env::temp_dir().join(format!("thedorey-ota-dvr-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
        let err = sessions()
            .start_ota_record(
                &store,
                &dir,
                None,
                "atsc://rf=999;program=1",
                "Test Channel",
                None,
                None,
            )
            .expect_err("rf 999 cannot resolve — must fail at frequency resolution");
        assert!(
            err.contains("cannot resolve ATSC frequency"),
            "unexpected error: {err}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn watcher_reaps_exited_or_long_frozen_sessions() {
        // Child exited → always reap, regardless of staleness/ticks.
        assert!(watcher_should_reap(true, false, 0));
        assert!(watcher_should_reap(true, true, 999));
        // Frozen output: wait out the full 6 s of ticks before reaping —
        // a slow first segment must not look wedged.
        assert!(!watcher_should_reap(false, true, 0));
        assert!(!watcher_should_reap(false, true, 11));
        assert!(watcher_should_reap(false, true, 12));
        // Healthy producing session: never.
        assert!(!watcher_should_reap(false, false, 0));
        assert!(!watcher_should_reap(false, false, 100));
    }

    #[test]
    fn ota_live_video_args_default_transcodes_to_h264() {
        // The LAN gateway serves tuner sessions to browsers that cannot
        // decode MPEG-2 (the 2026-10-05 "live TV never plays" report) — so
        // the default must be an H.264 transcode, not -c:v copy.
        let args = ota_live_video_args_for(None);
        let joined = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            joined.contains("libx264"),
            "default must transcode: {joined}"
        );
        assert!(
            !joined.contains("copy"),
            "no copy in transcode args: {joined}"
        );
        assert!(
            joined.contains("aresample=async=1"),
            "audio-gap guard must ride along: {joined}"
        );
        assert!(
            joined.contains("maxrate 4000k"),
            "bitrate ceiling must be set: {joined}"
        );
        assert!(
            joined.contains("-ac 2"),
            "stereo downmix must pin the ADTS channel config (corrupt 5.1 \
             AC-3 otherwise yields ch=0 frames every player rejects): {joined}"
        );
    }

    #[test]
    fn ota_live_video_args_zero_restores_legacy_copy_and_one_transcodes() {
        // =0 restores the zero-CPU desktop copy path…
        let args = ota_live_video_args_for(Some("0"));
        assert_eq!(args.len(), 2);
        assert_eq!(args[0], std::ffi::OsString::from("-c:v"));
        assert_eq!(args[1], std::ffi::OsString::from("copy"));
        // …and =1 keeps meaning "transcode" for existing deployments.
        assert!(ota_live_video_args_for(Some("1"))
            .iter()
            .any(|a| *a == std::ffi::OsString::from("libx264")));
    }

    /// `THEDOREY_HW_VIDEO` parsing. A typo must not pick an encoder the user
    /// did not ask for — an unknown value pins SOFTWARE — and the device
    /// paths stay interchangeable with the names for each encoder family.
    #[test]
    fn the_hardware_video_env_names_its_encoder_or_nothing() {
        assert_eq!(hw_choice(None), HwChoice::Auto);
        assert_eq!(hw_choice(Some("  ")), HwChoice::Auto);
        assert_eq!(hw_choice(Some("vaapi")), HwChoice::Only(HwVideoKind::Vaapi));
        assert_eq!(
            hw_choice(Some("/dev/dri/renderD129")),
            HwChoice::Only(HwVideoKind::Vaapi)
        );
        assert_eq!(hw_choice(Some("v4l2m2m")), HwChoice::Only(HwVideoKind::V4l2M2m));
        assert_eq!(hw_choice(Some("V4L2M2M")), HwChoice::Only(HwVideoKind::V4l2M2m));
        assert_eq!(
            hw_choice(Some("/dev/video11")),
            HwChoice::Only(HwVideoKind::V4l2M2m)
        );
        assert_eq!(hw_choice(Some("0")), HwChoice::Off);
        assert_eq!(hw_choice(Some("false")), HwChoice::Off);
        assert_eq!(hw_choice(Some("software")), HwChoice::Off);
        assert_eq!(hw_choice(Some("nvidia")), HwChoice::Off);
    }

    /// The VPU branch: sysmem frames in, H.264 out of the mem2mem encoder.
    /// The knobs it does not have must not be emitted — an unknown option is
    /// a warning, and an inert rate control is a lie about the ceiling.
    #[test]
    fn ota_transcode_uses_the_vpu_encoder_when_that_is_the_hardware() {
        let args = ota_live_video_args_for_hw(None, Some(&HwVideoEncoder::V4l2M2m));
        let joined = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(joined.contains("-c:v h264_v4l2m2m"), "{joined}");
        assert!(
            joined.contains("-b:v 3500k"),
            "`-b:v` is the VPU's only rate control: {joined}"
        );
        assert!(
            joined.contains("-vf yadif=0:-1:1,format=yuv420p"),
            "the VPU takes planar YUV straight from system memory: {joined}"
        );
        assert!(!joined.contains("hwupload"), "no upload step exists: {joined}");
        assert!(!joined.contains("-crf"), "the VPU has no CRF knob: {joined}");
        assert!(
            !joined.contains("-maxrate"),
            "a ceiling would only log \"not used\": {joined}"
        );
        assert!(
            !joined.contains("-a53cc"),
            "-a53cc is a libx264 option, not a h264_v4l2m2m one: {joined}"
        );
        assert!(
            joined.contains("-ac 2"),
            "the ADTS pin is encoder-independent: {joined}"
        );
    }

    /// The VPU needs TWO processes: ffmpeg's HLS muxer writes segments from
    /// codec parameters it snapshotted before the encoder produced anything,
    /// dropping the VPU's in-band parameter sets, so every segment came out
    /// undecodable. The encoder therefore writes MPEG-TS to a pipe and a
    /// second ffmpeg `-c copy` remuxes it into self-contained segments.
    #[test]
    fn the_vpu_shape_splits_encoding_from_hls_muxing() {
        let dir = Path::new("/tmp/live-two-process");
        let playlist = dir.join("live.m3u8");
        let join = |args: &[std::ffi::OsString]| {
            args.iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(" ")
        };
        let split = ota_live_args(std::ffi::OsStr::new("-"), dir, &playlist, true, true, false);
        let encode = join(&split.encode);
        let mux = join(split.mux.as_ref().expect("the VPU shape has a muxer"));
        assert!(encode.contains("-f mpegts pipe:1"), "{encode}");
        assert!(
            !encode.contains("-hls_time"),
            "the encoder must not mux HLS at all: {encode}"
        );
        assert!(
            encode.contains("cc-capture.ts"),
            "captions ride the encoder — only it sees the raw tuner TS: {encode}"
        );
        assert!(mux.contains("-i pipe:0"), "{mux}");
        assert!(mux.contains("-c copy"), "the muxer must not re-encode: {mux}");
        assert!(mux.contains("-hls_time 4"), "{mux}");
        assert!(
            !mux.contains("cc-capture.ts"),
            "the muxer has no raw TS to copy: {mux}"
        );
        // Single-process boxes (iGPU VAAPI / software) keep ONE command line.
        let single = ota_live_args(std::ffi::OsStr::new("-"), dir, &playlist, true, false, false);
        assert!(single.mux.is_none());
        let single = join(&single.encode);
        assert!(single.contains("-hls_time 4"), "{single}");
        assert!(!single.contains("pipe:1"), "{single}");
    }

    #[test]
    fn ota_live_hls_args_is_the_one_live_tail_shape() {
        // Every OTA spawn site (Linux start + Linux respawn + the Windows
        // TSDuck plan) must end with this exact tail: 4 s segments, a
        // 10-segment window (ffmpeg's default 5 halves it), the rolling-flag
        // trio, and the explicit AAC encode.
        let dir = Path::new("/tmp/live-shape");
        let playlist = dir.join("live.m3u8");
        let args: Vec<String> = ota_live_hls_args(dir, &playlist)
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        // Expected segment/playlist paths are BUILT, not spelled: `join`
        // yields backslashes on Windows and the literal would not match.
        let expected: Vec<String> = [
            "-c:a",
            "aac",
            "-f",
            "hls",
            "-hls_time",
            "4",
            "-hls_list_size",
            "10",
            "-hls_flags",
            "delete_segments+append_list+omit_endlist",
            "-hls_segment_filename",
        ]
        .iter()
        .map(|s| s.to_string())
        .chain([
            dir.join("seg%03d.ts").to_string_lossy().into_owned(),
            playlist.to_string_lossy().into_owned(),
        ])
        .collect();
        assert_eq!(args, expected);
    }

    #[test]
    fn adaptive_live_rule_defaults_on_only_for_vaapi_and_respects_env() {
        let vaapi = HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"));
        let vpu = HwVideoEncoder::V4l2M2m;
        // Default: iGPU boxes get the ladder, software boxes keep one stream
        // (1080i x264 already cannot keep realtime), VPU has only one encoder.
        assert!(ota_live_adaptive_enabled_for(true, Some(&vaapi), false, None));
        assert!(!ota_live_adaptive_enabled_for(true, None, false, None));
        assert!(!ota_live_adaptive_enabled_for(true, Some(&vpu), true, None));
        // Copy mode has no encoder at all.
        assert!(!ota_live_adaptive_enabled_for(false, Some(&vaapi), false, Some("1")));
        // Explicit switches: 0/false off (even VAAPI), 1/true on for software,
        // but never for the two-process VPU shape.
        assert!(!ota_live_adaptive_enabled_for(true, Some(&vaapi), false, Some("0")));
        assert!(!ota_live_adaptive_enabled_for(true, Some(&vaapi), false, Some("false")));
        assert!(ota_live_adaptive_enabled_for(true, None, false, Some("1")));
        assert!(!ota_live_adaptive_enabled_for(true, Some(&vpu), true, Some("1")));
    }

    #[test]
    fn adaptive_live_args_vaapi_makes_three_rungs_with_one_encode_process() {
        let dir = Path::new("/tmp/live-adaptive");
        let args = ota_live_adaptive_args_for(
            std::ffi::OsStr::new("-"),
            dir,
            true,
            Some(&HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"))),
        );
        let joined = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            joined.contains("-init_hw_device vaapi=va:/dev/dri/renderD128 -filter_hw_device va"),
            "{joined}"
        );
        assert!(joined.contains("-c:v h264_vaapi"), "{joined}");
        assert!(
            joined.contains("-qp:v:0 26 -qp:v:1 28 -qp:v:2 30"),
            "one CQP quantiser per rung (i965 has no CRF): {joined}"
        );
        assert!(
            joined.contains("-b:v:0 4000k -b:v:1 2000k -b:v:2 1000k"),
            "each rung declares its bitrate cap so master.m3u8 BANDWIDTH ranks them: {joined}"
        );
        assert!(
            joined.contains("yadif=0:-1:1,split=3"),
            "one deinterlace feeds every rung: {joined}"
        );
        assert!(
            joined.contains("scale=w='min(1280,iw)':h=-2,format=nv12,hwupload[v_mid]"),
            "720p rung caps width, never upscales: {joined}"
        );
        assert!(
            joined.contains("scale=w='min(854,iw)':h=-2,format=nv12,hwupload[v_lo]"),
            "480p rung caps width, never upscales: {joined}"
        );
        assert!(joined.contains("[v0]format=nv12,hwupload[v_live]"), "{joined}");
        assert!(
            joined.contains("[0:a:0]aresample=async=1,asplit=3"),
            "audio-gap guard rides every rung: {joined}"
        );
        assert!(
            joined.contains("-map [v_live] -map [a_live] -map [v_mid] -map [a_mid] -map [v_lo] -map [a_lo]"),
            "{joined}"
        );
        assert!(joined.contains("-master_pl_name master.m3u8"), "{joined}");
        assert!(
            joined.contains("-var_stream_map v:0,a:0,name:live v:1,a:1,name:mid v:2,a:2,name:lo"),
            "{joined}"
        );
        assert!(
            joined.contains(&format!("-hls_segment_filename {}", dir.join("%v_seg%03d.ts").display())),
            "{joined}"
        );
        assert!(
            joined.contains(&format!("{}", dir.join("%v.m3u8").display())),
            "{joined}"
        );
        assert!(joined.contains("independent_segments"), "{joined}");
        assert!(joined.contains("-hls_time 4"), "{joined}");
        assert!(joined.contains("-hls_list_size 10"), "{joined}");
        assert!(joined.contains("cc-capture.ts"), "captions ride the encoder: {joined}");
        assert!(!joined.contains("pipe:1"), "single process, no muxer pipe: {joined}");
        assert!(
            !joined.contains("-c:v copy"),
            "the VPU copy branch must not leak in: {joined}"
        );
    }

    #[test]
    fn adaptive_live_args_software_caps_width_and_bitrate() {
        let dir = Path::new("/tmp/live-adaptive-sw");
        let args = ota_live_adaptive_args_for(std::ffi::OsStr::new("-"), dir, false, None);
        let joined = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(joined.contains("-c:v libx264"), "{joined}");
        assert!(joined.contains("-preset veryfast"), "{joined}");
        assert!(joined.contains("-a53cc 1"), "{joined}");
        assert!(
            joined.contains("-crf:v:0 23 -maxrate:v:0 4000k -bufsize:v:0 8000k"),
            "{joined}"
        );
        assert!(
            joined.contains("-crf:v:1 25 -maxrate:v:1 2000k -bufsize:v:1 4000k"),
            "{joined}"
        );
        assert!(
            joined.contains("-crf:v:2 27 -maxrate:v:2 1000k -bufsize:v:2 2000k"),
            "{joined}"
        );
        assert!(
            joined.contains("scale=w='min(1280,iw)':h=-2,format=yuv420p[v_mid]"),
            "{joined}"
        );
        assert!(
            joined.contains("scale=w='min(854,iw)':h=-2,format=yuv420p[v_lo]"),
            "{joined}"
        );
        assert!(!joined.contains("hwupload"), "software path: {joined}");
        assert!(!joined.contains("h264_vaapi"), "software path: {joined}");
        assert!(!joined.contains("cc-capture.ts"), "captions off: {joined}");
        assert!(
            joined.contains("-force_key_frames:v:0 expr:gte(t,n_forced*4) -force_key_frames:v:1 expr:gte(t,n_forced*4) -force_key_frames:v:2 expr:gte(t,n_forced*4)"),
            "every rung gets the same 4 s keyframe grid: {joined}"
        );
    }

    #[test]
    fn adaptive_master_playlist_wins_only_when_it_has_bytes() {
        let dir = std::env::temp_dir().join(format!("thedorey-preferred-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join("live.m3u8");
        std::fs::write(&live, "#EXTM3U").unwrap();
        assert_eq!(MediaRegistry::preferred_playlist(&live), live);
        let master = dir.join("master.m3u8");
        // An empty file is ffmpeg mid-create, not a playable master.
        std::fs::write(&master, "").unwrap();
        assert_eq!(MediaRegistry::preferred_playlist(&live), live);
        std::fs::write(&master, "#EXTM3U").unwrap();
        assert_eq!(MediaRegistry::preferred_playlist(&live), master);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The Windows reaper, against a real leftover: spawn an untracked
    /// `rtl_fm` (the shape that holds the dongle after a crash) and require
    /// reap_orphaned_media_processes to leave nothing behind. Ignored because
    /// it needs the rtl-sdr userland (PATH or THEDOREY_TOOLS_DIR) —
    /// `cargo test --lib -- --ignored windows_reaper_kills`.
    #[test]
    #[ignore = "spawns a real rtl_fm (needs the tool on PATH/THEDOREY_TOOLS_DIR)"]
    fn windows_reaper_kills_untracked_rtl_fm() {
        if crate::win_tuner::resolve_tool("rtl_fm").is_none() {
            eprintln!("skipped: rtl_fm not on PATH (set THEDOREY_TOOLS_DIR)");
            return;
        }
        // Long-running, device-opening shape; the dongle itself doesn't
        // matter — the reaper works off the image name.
        let mut stray = tool_command("rtl_fm")
            .args(["-f", "94500k", "-M", "wbfm", "-"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn stray rtl_fm");
        assert!(
            stray.try_wait().expect("try_wait").is_none(),
            "the stray must still be running before the reap"
        );
        let killed = MediaRegistry::reap_orphaned_media_processes();
        assert!(killed >= 1, "the untracked rtl_fm must be reaped");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if stray.try_wait().expect("try_wait").is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = stray.kill();
        panic!("the reaper reported {killed} kill(s) but the stray lived on");
    }

    #[test]
    fn stt_worker_wire_shape_round_trips() {
        let line = stt_request_line(&[1, 0, 2, 0], 16_000);
        let value: serde_json::Value = serde_json::from_str(&line).expect("request is JSON");
        assert_eq!(value["rate"], 16_000);
        assert_eq!(value["pcm"], "AQACAA=="); // 16-bit LE, base64

        // The handshake is skipped, text is returned, and a worker-side error
        // is a clip failure rather than a dead worker.
        assert_eq!(
            parse_stt_reply(r#"{"ready":true,"model":"small.en"}"#),
            Ok(None)
        );
        assert_eq!(
            parse_stt_reply(r#"{"text":"play jazz"}"#),
            Ok(Some("play jazz".to_string()))
        );
        assert_eq!(parse_stt_reply(r#"{"text":""}"#), Ok(Some(String::new())));
        assert_eq!(
            parse_stt_reply(r#"{"error":"bad rate"}"#),
            Err("bad rate".to_string())
        );
        assert!(parse_stt_reply("not json").is_err());
    }

    #[test]
    fn radio_stt_env_flip_matches_the_ota_cc_convention() {
        // THEDOREY_RADIO_STT: unset → on (captions ride by default);
        // 0/false → off (same vocabulary as THEDOREY_OTA_TRANSCODE).
        assert!(radio_stt_wanted_for(None));
        assert!(radio_stt_wanted_for(Some("1")));
        assert!(radio_stt_wanted_for(Some("true")));
        assert!(!radio_stt_wanted_for(Some("FALSE"))); // case-insensitive off
        assert!(!radio_stt_wanted_for(Some("0")));
        assert!(!radio_stt_wanted_for(Some("false")));
    }

    #[test]
    fn srt_to_webvtt_cues_parses_ccextractor_shape() {
        // Exact ccextractor SRT shape: numeric cue index, comma ms separator,
        // multi-line cue text (center-of-screen padded lines ride along).
        let srt = "1\n00:00:01,000 --> 00:00:03,500\nHELLO WORLD\n\n2\n00:00:04,250 --> 00:01:05,000\nSECOND CUE\nLINE TWO\n\n";
        let cues = srt_to_webvtt_cues(srt);
        assert_eq!(cues.len(), 2, "both cues parsed: {cues:?}");
        assert_eq!(cues[0].0, "00:01.000");
        assert_eq!(cues[0].1, "00:03.500");
        assert_eq!(cues[0].2, "HELLO WORLD");
        // >1h boundary not expected on TV, but minutes/hours carry: 00:00:05
        assert_eq!(cues[1].0, "00:04.250");
        assert_eq!(cues[1].1, "01:05.000");
        assert_eq!(cues[1].2, "SECOND CUE\nLINE TWO");
    }

    #[test]
    fn ccextractor_answers_are_final_where_it_can() {
        // 0 + a real SRT: the cues, converted from ccextractor's comma shape.
        match classify_ccextractor(
            Some(0),
            Some("1\n00:00:02,169 --> 00:00:04,403\n  to make everything\n\n".into()),
        ) {
            CcPass::Cues(cues) => {
                assert_eq!(cues.len(), 1);
                assert_eq!(cues[0].2, "to make everything", "SRT padding trimmed");
            }
            _ => panic!("exit 0 with output must classify as Cues"),
        }
        // 10 is ccextractor's "No captions were found in input" (bench
        // 2026-10-30: a caption-less mp4 exits 10 and writes a 0-byte SRT).
        // It is an ANSWER — re-asking it with a video decode is the bug.
        assert!(matches!(classify_ccextractor(Some(10), None), CcPass::Empty));
        assert!(matches!(
            classify_ccextractor(Some(10), Some(String::new())),
            CcPass::Empty
        ));
        // No binary (127), a crash, a signal: only a fallback can tell.
        assert!(matches!(classify_ccextractor(Some(127), None), CcPass::Unavailable));
        assert!(matches!(classify_ccextractor(None, None), CcPass::Unavailable));
        assert!(matches!(classify_ccextractor(Some(1), None), CcPass::Unavailable));
    }

    #[test]
    fn srt_to_webvtt_cues_skips_garbage_and_pads() {
        // Position-padded / component-shaped lines must not crash the VTT
        // writer, and empty input yields no cues (no empty .vtt is written).
        assert!(srt_to_webvtt_cues("").is_empty());
        let weird = "1\n00:00:00,000 --> 00:00:01,000\n   [     ]\n\n";
        let cues = srt_to_webvtt_cues(weird);
        assert_eq!(cues.len(), 1);
        assert!(cues[0].2.contains('['));
    }

    #[test]
    fn playlist_freshness_by_mtime() {
        // Fresh playlist (just rewritten by ffmpeg) → producing.
        let fresh = std::env::temp_dir().join(format!("ota-fresh-{}.m3u8", std::process::id()));
        std::fs::write(&fresh, b"#EXTM3U").unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        assert!(playlist_fresh(&fresh, now - 60_000, now));
        // Missing file: fresh only during the startup grace window.
        let ghost = std::env::temp_dir().join(format!("ota-ghost-{}.m3u8", std::process::id()));
        let _ = std::fs::remove_file(&ghost);
        assert!(playlist_fresh(&ghost, now - 3_000, now), "startup grace");
        assert!(!playlist_fresh(&ghost, now - 60_000, now), "stale ghost");
        // Stale mtime (frozen playlist) → not producing.
        let stale_path =
            std::env::temp_dir().join(format!("ota-stale-{}.m3u8", std::process::id()));
        std::fs::write(&stale_path, b"#EXTM3U").unwrap();
        let old = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            - 60_000;
        let f = std::fs::OpenOptions::new()
            .write(true)
            .open(&stale_path)
            .unwrap();
        f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(old as u64))
            .unwrap();
        assert!(
            !playlist_fresh(&stale_path, now - 60_000, now),
            "frozen playlist"
        );
        let _ = std::fs::remove_file(&fresh);
        let _ = std::fs::remove_file(&stale_path);
    }

    #[test]
    fn capture_title_prefers_hint_and_falls_back() {
        assert_eq!(
            resolve_capture_title(Some("Morning News__KTVU"), "KTVU"),
            "Morning News__KTVU"
        );
        assert_eq!(resolve_capture_title(Some("   "), "KTVU"), "KTVU");
        assert_eq!(resolve_capture_title(None, "KTVU"), "KTVU");
        assert_eq!(resolve_capture_title(Some("  Hint  "), "KTVU"), "Hint");
    }

    #[test]
    fn parse_capture_file_name_splits_title_channel_stamp() {
        // Show__Channel__Episode_Title + epoch-ms stamp (spawn_session shape)
        let (title, channel, ms) =
            parse_capture_file_name("Deadly_60_S7__Ep_8__BBC_Earth_1791429916470").unwrap();
        assert_eq!(title, "Deadly_60_S7__Ep_8");
        assert_eq!(channel.as_deref(), Some("BBC_Earth"));
        assert_eq!(ms, 1791429916470);
        // Station-only (radio) name: title, no channel
        let (title, channel, ms) = parse_capture_file_name("KTVU_1791429916470").unwrap();
        assert_eq!(title, "KTVU");
        assert_eq!(channel, None);
        assert_eq!(ms, 1791429916470);
        // No epoch-ms stamp (date-style or bare names) → None (mtime fallback)
        assert!(parse_capture_file_name("Show__Channel_20260913_1430").is_none());
        assert!(parse_capture_file_name("iptv-1791429916470").is_none());
    }

    #[test]
    fn classify_mp4_detects_shapes() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-classify-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let bx = |t: &[u8; 4], n: u32| {
            let mut v = (n + 8).to_be_bytes().to_vec();
            v.extend_from_slice(t);
            v.extend(std::iter::repeat(0u8).take(n as usize));
            v
        };
        let mut open_mdat = bx(b"ftyp", 8);
        open_mdat.extend_from_slice(&[0, 0, 0, 0, b'm', b'd', b'a', b't', 1, 2, 3]);
        let p = dir.join("legacy.mp4");
        std::fs::write(&p, open_mdat).unwrap();
        assert_eq!(classify_mp4(&p).unwrap(), Mp4Shape::Unrecoverable);

        let mut frag = bx(b"ftyp", 8);
        frag.extend(bx(b"moov", 4));
        frag.extend(bx(b"moof", 4));
        std::fs::write(&p, &frag).unwrap();
        assert_eq!(classify_mp4(&p).unwrap(), Mp4Shape::Fragmented);

        let mut whole = bx(b"ftyp", 8);
        whole.extend(bx(b"mdat", 4));
        whole.extend(bx(b"moov", 4));
        std::fs::write(&p, &whole).unwrap();
        assert_eq!(classify_mp4(&p).unwrap(), Mp4Shape::Complete);
    }

    #[test]
    fn reconcile_recordings_indexes_files_missing_from_library() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-reconcile-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // Indexed mp4 (must be skipped), unindexed m4a (added), non-media (skipped).
        let indexed = dir.join("Show__Chan_1791429916470.mp4");
        std::fs::write(&indexed, b"x").unwrap();
        let orphan = dir.join("Orphan_Show__Chan2_1791429916000.m4a");
        std::fs::write(&orphan, b"y").unwrap();
        std::fs::write(dir.join("notes.txt"), b"skip").unwrap();

        let store = Store::open(&dir.join("store.db")).unwrap();
        store
            .recordings_upsert(
                &indexed.to_string_lossy(),
                "iptv",
                Some("Show"),
                Some("Chan"),
                "2026-10-07T00:00:00Z",
                10,
                1,
                "mp4",
            )
            .unwrap();

        let added = reconcile_recordings(&store, &dir).unwrap();
        assert_eq!(added, 1, "only the un-indexed .m4a is added");

        // Idempotent: a second pass adds nothing.
        assert_eq!(reconcile_recordings(&store, &dir).unwrap(), 0);

        let rows = store.recordings_list(200).unwrap();
        assert_eq!(rows.len(), 2);
        let radio = rows
            .iter()
            .find(|r| r.kind == "radio")
            .expect("reconciled row is radio (.m4a)");
        // The reconciled title goes through the library's ONE convention
        // (`Store::normalize_capture_title`): a file-name underscore is the
        // space it replaced, so a re-indexed capture groups with its siblings
        // instead of opening a tile of its own.
        assert_eq!(radio.title.as_deref(), Some("Orphan Show"));
        assert_eq!(radio.channel.as_deref(), Some("Chan2"));
        assert_eq!(radio.size_bytes, Some(1));
        // started_at came from the epoch-ms stamp in the file name
        assert!(
            radio.started_at.starts_with("2026-"),
            "{}",
            radio.started_at
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live OTA radio playback through the REAL session API (rtl_fm → ffmpeg
    /// HLS): the session's live.m3u8 must appear, keep being rewritten
    /// (liveness = output freshness), and its first segment must decode as
    /// AAC. Ignored by default:
    ///   cargo test --lib media_radio_live -- --ignored --test-threads=1
    #[test]
    #[ignore = "live: needs the NESDR dongle + ffmpeg on PATH"]
    fn media_radio_live_serves_playable_hls() {
        let dir = std::env::temp_dir().join(format!("thedorey-radio-live-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::open(&dir.join("live.sqlite")).expect("open store"));
        let reg = sessions();
        // 94.5 MHz carries a solid analog carrier on the bench (KOOL/BIG 94.5).
        let id = reg
            .start_radio_ota_live(&dir, 94_500, "LIVE-TEST", None)
            .expect("radio live session must start on a real carrier");
        let playlist = reg.tuner_playlist_path(&id).expect("playlist path");
        let extinf = |path: &Path| {
            std::fs::read_to_string(path)
                .map(|t| t.lines().filter(|l| l.starts_with("#EXTINF")).count())
                .unwrap_or(0)
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while std::time::Instant::now() < deadline && extinf(&playlist) < 2 {
            std::thread::sleep(Duration::from_millis(500));
        }
        assert!(
            extinf(&playlist) >= 2,
            "no HLS segments after 30 s: {}",
            playlist.display()
        );
        // A rolling playlist keeps being rewritten; a file frozen at its first
        // snapshot starves every player (the WebKitGTK asset-cache lesson).
        let before = std::fs::metadata(&playlist)
            .and_then(|m| m.modified())
            .unwrap();
        std::thread::sleep(Duration::from_secs(6));
        let after = std::fs::metadata(&playlist)
            .and_then(|m| m.modified())
            .unwrap();
        assert!(after > before, "the live playlist must keep advancing");
        // The first segment a player fetches must demux AND decode.
        let text = std::fs::read_to_string(&playlist).unwrap();
        let name = text
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .expect("playlist lists a segment");
        let segment = playlist.parent().unwrap().join(name);
        let probe = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name,codec_type",
                "-of",
                "default=nw=1",
            ])
            .arg(&segment)
            .output()
            .expect("ffprobe runs");
        let codecs = String::from_utf8_lossy(&probe.stdout).into_owned();
        assert!(codecs.contains("aac"), "AAC audio expected: {codecs}");
        let decode = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&segment)
            .args(["-t", "4", "-f", "null", "-"])
            .output()
            .expect("ffmpeg runs");
        assert!(
            decode.status.success() && decode.stderr.is_empty(),
            "segment failed to decode: {}",
            String::from_utf8_lossy(&decode.stderr)
        );
        assert!(
            reg.stop(&store, None, &id).unwrap_or(false),
            "stop must find it"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live Windows OTA TV through the SAME path the viewer clicks:
    /// `tuner_live_start` → `sessions().start_tuner_live`. Pins the phase-2
    /// wiring (a Windows session used to die in the DVB branch with "no DVB
    /// tuners found under /dev/dvb"), the clicked-service selection
    /// (`-P zap`), and teardown. Ignored by default:
    ///   cargo test --lib win_tv_session_api -- --ignored --test-threads=1
    #[cfg(windows)]
    #[test]
    #[ignore = "live: needs a BDA ATSC tuner with signal + tsp + ffmpeg"]
    fn win_tv_session_api_plays_the_clicked_service() {
        let dir = std::env::temp_dir().join(format!("thedorey-win-tv-api-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::open(&dir.join("live.sqlite")).expect("open store"));
        let reg = sessions();
        // RF 15 program 3 = LAFF TV (15.3) on the bench; program 1 is ABC15,
        // so a missing zap stage would transcode the WRONG subchannel.
        let id = reg
            .start_tuner_live(&store, &dir, "atsc://rf=15;program=3", "LAFF TV")
            .expect("the viewer's tuner_live_start path must tune on Windows");
        let playlist = reg
            .tuner_playlist_path(&id)
            .expect("tuner_playlist_url must resolve the Windows session");
        let deadline = std::time::Instant::now() + Duration::from_secs(40);
        let extinf = |path: &Path| {
            std::fs::read_to_string(path)
                .map(|t| t.lines().filter(|l| l.starts_with("#EXTINF")).count())
                .unwrap_or(0)
        };
        while std::time::Instant::now() < deadline && extinf(&playlist) < 2 {
            std::thread::sleep(Duration::from_millis(500));
        }
        assert!(
            extinf(&playlist) >= 2,
            "no HLS segments: the Windows session never started"
        );
        let text = std::fs::read_to_string(&playlist).unwrap();
        let name = text
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .expect("playlist lists a segment");
        let segment = playlist.parent().unwrap().join(name);
        // Codecs only: ffmpeg's mpegts muxer renumbers its output program to
        // 1, so the segment cannot prove WHICH service was zapped. The
        // service selection is pinned separately — the plan test asserts
        // `-P zap <id>`, and a manual TSDuck capture on this mux shows the
        // zapped PAT carrying program 3 alone.
        let probe = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "default=nw=1",
            ])
            .arg(&segment)
            .output()
            .expect("ffprobe runs");
        let report = String::from_utf8_lossy(&probe.stdout).into_owned();
        assert!(report.contains("h264"), "H.264 video expected: {report}");
        assert!(report.contains("aac"), "AAC audio expected: {report}");
        assert!(
            reg.stop(&store, None, &id).unwrap_or(false),
            "stop must find it"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live exercise of a real ffmpeg capture session via the hermetic
    /// spawn_session seam: start a timeshift capture on a local synthetic
    /// h264+aac source, stop it, and verify the library row carries the
    /// hinted title. Ignored by default — run with ffmpeg on PATH via:
    ///   cargo test --lib -- --ignored media_timeshift
    #[test]
    #[ignore = "live: requires ffmpeg on PATH"]
    fn media_timeshift_captures_indexes_with_hinted_title() {
        let dir = std::env::temp_dir().join(format!("thedorey-media-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // 60s of synthetic h264+aac — long enough that ffmpeg is still
        // copying when the test stops the session.
        let input = dir.join("input.mp4");
        let prep = Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=60:size=320x240:rate=15",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=60",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&input)
            .output()
            .expect("run prep ffmpeg");
        assert_eq!(
            prep.status.code(),
            Some(0),
            "prep encode failed: {}",
            String::from_utf8_lossy(&prep.stderr)
        );

        let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
        let capture_dir = dir.join("recordings");
        let session = sessions()
            .spawn_session(
                &store,
                capture_dir,
                None, // no AppHandle in a bare test binary → skip the webview emit
                "iptv",
                "Morning News__KTVU",
                "KTVU",
                &input.to_string_lossy(),
                "mp4",
                vec![
                    "-c".into(),
                    "copy".into(),
                    "-movflags".into(),
                    "+faststart".into(),
                ],
                None,
            )
            .expect("timeshift session started");

        // Give ffmpeg a moment to write, then stop and verify.
        // NB: `-c copy` on a local file copies at max speed, so the source
        // may be exhausted (and the watcher thread may already have reaped
        // + indexed the session) before this stop — stop() then legitimately
        // reports false. Real live streams never end early; both endings
        // converge on the same indexed library row, which is what we assert.
        std::thread::sleep(Duration::from_secs(2));
        let _ = sessions().stop(&store, None, &session);

        // The capture file must be indexed under the hinted title.
        let mut library: Vec<crate::store::LibraryRecording> = Vec::new();
        for _ in 0..10 {
            library = store.recordings_list(200).expect("list recordings");
            if library
                .iter()
                .any(|r| r.title.as_deref() == Some("Morning News__KTVU"))
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        let row = library
            .iter()
            .find(|r| r.title.as_deref() == Some("Morning News__KTVU"))
            .unwrap_or_else(|| panic!("capture indexed with hinted title; rows: {:?}", library));
        assert_eq!(row.kind, "iptv");
        assert!(row.size_bytes.unwrap_or(0) > 0, "capture produced bytes");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Watcher path: a capture that ends ON ITS OWN (finite source) is
    /// indexed by the watcher thread without any webview involvement.
    #[test]
    #[ignore = "live: requires ffmpeg on PATH"]
    fn media_watcher_indexes_self_terminated_capture() {
        let dir = std::env::temp_dir().join(format!("thedorey-media-w-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let input = dir.join("input.mp4");
        let prep = Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=3:size=320x240:rate=15",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&input)
            .output()
            .expect("run prep ffmpeg");
        assert_eq!(prep.status.code(), Some(0));

        let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
        let session = sessions()
            .spawn_session(
                &store,
                dir.join("recordings"),
                None,
                "radio",
                "Jazz Overnight",
                "KCSM",
                &input.to_string_lossy(),
                "mp4",
                vec!["-c".into(), "copy".into()],
                None,
            )
            .expect("radio session started");
        let _ = session;

        // The 3s source ends on its own; the watcher polls every 500ms.
        let mut indexed = false;
        for _ in 0..30 {
            std::thread::sleep(Duration::from_millis(500));
            if let Ok(rows) = store.recordings_list(200) {
                if rows
                    .iter()
                    .any(|r| r.title.as_deref() == Some("Jazz Overnight"))
                {
                    indexed = true;
                    break;
                }
            }
        }
        assert!(indexed, "watcher indexed the self-terminated capture");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atsc_url_parses_rf_and_program() {
        let (rf, program, adapter) = parse_atsc_url_for_tuning("atsc://rf=33;program=2").unwrap();
        assert_eq!(rf, "33");
        assert_eq!(program.as_deref(), Some("2"));
        assert_eq!(adapter, None);
    }

    #[test]
    fn atsc_url_is_case_and_space_insensitive() {
        let (rf, program, _) = parse_atsc_url_for_tuning("atsc:// RF = 33 ; PROGRAM = 7 ").unwrap();
        assert_eq!(rf, "33");
        assert_eq!(program.as_deref(), Some("7"));
    }

    #[test]
    fn atsc_url_allows_keyless_channel() {
        let (rf, program, _) = parse_atsc_url_for_tuning("atsc://7.1").unwrap();
        assert_eq!(rf, "7.1");
        assert_eq!(program, None);
    }

    #[test]
    fn atsc_url_without_rf_fails() {
        assert!(parse_atsc_url_for_tuning("atsc://program=2").is_none());
        assert!(parse_atsc_url_for_tuning("atsc://").is_none());
        assert!(parse_atsc_url_for_tuning("http://example.com").is_none());
    }

    #[test]
    fn atsc_url_ignores_unknown_keys() {
        let (rf, program, _) =
            parse_atsc_url_for_tuning("atsc://rf=21;freq=573000;program=3").unwrap();
        assert_eq!(rf, "21");
        assert_eq!(program.as_deref(), Some("3"));
    }

    #[test]
    fn atsc_url_accepts_jar_aliases() {
        let (rf, _, adapter) =
            parse_atsc_url_for_tuning("atsc://frequency=573000000;tuner=1;program=3").unwrap();
        assert_eq!(rf, "573000000");
        assert_eq!(adapter, Some(1));
    }

    #[test]
    fn frequency_resolution_channel_numbers() {
        assert_eq!(resolve_atsc_frequency_hz("33"), Some(587_000_000));
        assert_eq!(resolve_atsc_frequency_hz("7"), Some(177_000_000));
        assert_eq!(resolve_atsc_frequency_hz("2"), Some(57_000_000));
        assert_eq!(resolve_atsc_frequency_hz("14"), Some(473_000_000));
        assert_eq!(resolve_atsc_frequency_hz("70"), None);
    }

    #[test]
    fn frequency_resolution_prefixed_and_bands() {
        assert_eq!(resolve_atsc_frequency_hz("RF-33"), Some(587_000_000));
        assert_eq!(resolve_atsc_frequency_hz("UHF-14"), Some(473_000_000));
        assert_eq!(resolve_atsc_frequency_hz("VHF-7"), Some(177_000_000));
        assert_eq!(resolve_atsc_frequency_hz("UHF-5"), None);
    }

    #[test]
    fn frequency_resolution_raw_hz_snaps_to_center() {
        // 1 MHz above channel 33's center snaps back within the 3.5 MHz slack.
        assert_eq!(resolve_atsc_frequency_hz("588000000"), Some(587_000_000));
        // 900 MHz is far outside the ATSC bands (top center is 803 MHz).
        assert_eq!(resolve_atsc_frequency_hz("900000000"), None);
    }

    #[test]
    fn service_name_matches_program_exactly() {
        let dir = std::env::temp_dir().join(format!("thedorey-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conf = dir.join("channels-test.conf");
        std::fs::write(
            &conf,
            "[KTVW-DT  ]\nVCHANNEL = 33.1\nSERVICE_ID = 1\nVIDEO_PID = 49\n\n[KFPH-HD]\nVCHANNEL = 33.2\nSERVICE_ID = 2\nVIDEO_PID = 65\n",
        )
        .unwrap();
        // Raw, space-padded name (zap matches byte-for-byte).
        assert_eq!(
            service_name_for_program(&conf, 1).as_deref(),
            Some("KTVW-DT  ")
        );
        assert_eq!(
            service_name_for_program(&conf, 2).as_deref(),
            Some("KFPH-HD")
        );
        assert_eq!(service_name_for_program(&conf, 9), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// End-to-end hardware exercise of the REAL session registry: tune a
    /// channel, wait for the HLS playlist, then stop and verify cleanup.
    /// Ignored by default — run on a machine with a locked tuner via:
    ///   THEDOREY_HW_TEST_ATSC='atsc://rf=<ch>;program=<sid>' \
    ///     cargo test --lib -- --ignored tuner_live
    ///
    /// THEDOREY_HW_TEST_ATSC is required: receivable channels vary entirely
    /// by antenna and location, so there is no sensible default. The value
    /// must also exist in the tuner cache (run a scan in the app first) or
    /// have the channel name overridden via THEDOREY_HW_TEST_NAME.
    #[test]
    #[ignore = "requires a real ATSC tuner with antenna signal"]
    fn tuner_live_hardware_end_to_end() {
        let atsc = std::env::var("THEDOREY_HW_TEST_ATSC").expect(
            "set THEDOREY_HW_TEST_ATSC='atsc://rf=<ch>;program=<sid>' to a receivable channel",
        );
        let channel_name =
            std::env::var("THEDOREY_HW_TEST_NAME").unwrap_or_else(|_| "HW-TEST".into());

        let store = std::sync::Arc::new(
            crate::store::Store::open(&std::env::temp_dir().join("thedorey-hwtest.sqlite"))
                .unwrap(),
        );
        let root = std::env::temp_dir().join("thedorey-hwtest");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        // No AppHandle in a bare test binary: stop(None, …) skips the
        // best-effort webview emit and exercises everything else.
        let id = sessions()
            .start_tuner_live(&store, &root, &atsc, &channel_name)
            .expect("tuner live session started (check antenna signal + tuner cache)");

        // The command only returns after the tuner produces data, so the
        // playlist must exist and be registered.
        let playlist = sessions()
            .tuner_playlist_path(&id)
            .expect("session tracked");
        assert!(playlist.exists(), "HLS playlist exists at {:?}", playlist);
        assert!(playlist.to_string_lossy().contains("live-"));

        // Let a segment or two land, then verify the watchdog REBUILDS a
        // dead ffmpeg (dvr0 hiccups must not silently end the watch — the
        // original bug report). The test module can reach the registry's
        // child handle to kill it out from under the session.
        std::thread::sleep(Duration::from_secs(8));
        let ffmpeg_pid = sessions()
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .expect("session tracked")
            .child
            .id();
        let _ = Command::new("kill")
            .args(["-KILL", &ffmpeg_pid.to_string()])
            .status();
        // Watchdog polls at 500 ms; give the rebuild a moment, then the HLS
        // writer a moment more (fresh mtime = the new ffmpeg is producing).
        std::thread::sleep(Duration::from_secs(3));
        assert!(
            sessions().tuner_playlist_path(&id).is_some(),
            "watchdog dropped the session instead of rebuilding ffmpeg"
        );
        assert!(
            playlist.exists(),
            "rebuild did not continue the HLS playlist"
        );

        // Stop and verify teardown.
        assert!(sessions().stop(&store, None, &id).unwrap());
        assert!(
            sessions().tuner_playlist_path(&id).is_none(),
            "session gone"
        );
        let session_dir = playlist.parent().unwrap();
        assert!(!session_dir.exists(), "session dir removed");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_file(std::env::temp_dir().join("thedorey-hwtest.sqlite"));
    }

    /// STABILITY PROBE (ignored; hardware): the production shape — pump
    /// (enlarged dvr ring) → ffmpeg stdin → HLS — must hold for a continuous
    /// minute with the child alive and the ring never overflowing. This is
    /// the shape that fixed the mid-watch EOVERFLOW deaths (ffmpeg reading
    /// dvr0 directly exited cleanly after ~5 s; bench-observed).
    #[test]
    #[cfg(target_os = "linux")]
    #[ignore = "requires a real ATSC tuner with antenna signal"]
    fn ffmpeg_survives_60s_on_native_dvr0() {
        let session =
            crate::native_tuner::start_atsc_session(&[0], 587_000_000, 1, Duration::from_secs(4))
                .expect("native session should start");
        let dir = std::env::temp_dir().join("thedorey-ffmpeg-stability");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let out = std::process::Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "info",
                "-y",
                "-i",
                "-",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-f",
                "hls",
                "-hls_time",
                "4",
                "-hls_list_size",
                "10",
                "-hls_flags",
                "delete_segments+append_list+omit_endlist",
                "-hls_segment_filename",
                dir.join("seg%03d.ts").to_str().unwrap(),
                dir.join("live.m3u8").to_str().unwrap(),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("ffmpeg spawn");
        let mut child = out;
        let stdin = child.stdin.take().expect("piped stdin");
        let pump = crate::native_tuner::spawn_dvr_pump(session.adapter, stdin)
            .expect("dvr pump should start");
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        while std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(500));
            if let Some(status) = child.try_wait().expect("try_wait") {
                let output = child.wait_with_output().expect("wait_with_output");
                let stderr = String::from_utf8_lossy(&output.stderr);
                let tail = stderr
                    .lines()
                    .rev()
                    .take(15)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                let overruns = pump.overruns();
                pump.stop();
                panic!(
                    "ffmpeg exited early after <60s with {status} (pump overruns: {overruns}); stderr tail:\n{tail}"
                );
            }
        }
        let segments = std::fs::read_dir(&dir).unwrap().count();
        let overruns = pump.overruns();
        let adapter = session.adapter;
        pump.stop();
        let _ = child.kill();
        let _ = child.wait();
        drop(session);
        println!(
            "pumped 60 s on native dvr0 (adapter{adapter}, {segments} files in output dir, {overruns} ring overruns)"
        );
        assert!(overruns == 0, "dvr ring overflowed {overruns} times");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// SOAK TEST (ignored; hardware): a full registry-driven live session
    /// watched for 10 minutes — playlist freshness sampled every 2 s and a
    /// PID/mtime timeline printed whenever the playlist goes stale, so a
    /// wedged or reaped muxer shows exactly when (and with which ffmpeg PID)
    /// it happened. Mirrors what the app's About drawer (media_health)
    /// reports, offline from the webview.
    #[test]
    #[ignore = "requires a real ATSC tuner with antenna signal"]
    fn tuner_live_soaks_10_minutes() {
        let atsc = std::env::var("THEDOREY_HW_TEST_ATSC")
            .expect("set THEDOREY_HW_TEST_ATSC='atsc://rf=<ch>;program=<sid>'");
        let channel_name =
            std::env::var("THEDOREY_HW_TEST_NAME").unwrap_or_else(|_| "HW-SOAK".into());
        let store = std::sync::Arc::new(
            crate::store::Store::open(&std::env::temp_dir().join("thedorey-soak.sqlite")).unwrap(),
        );
        let root = std::env::temp_dir().join("thedorey-soak");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let id = sessions()
            .start_tuner_live(&store, &root, &atsc, &channel_name)
            .expect("live session started");
        let playlist = sessions()
            .tuner_playlist_path(&id)
            .expect("session tracked");
        let dir = playlist.parent().unwrap().to_path_buf();

        let deadline = std::time::Instant::now() + Duration::from_secs(600);
        let mut stale_since: Option<std::time::Instant> = None;
        let mut samples = 0usize;
        let mut stale_events = 0usize;
        while std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_secs(2));
            samples += 1;
            let fresh = playlist_fresh(&playlist, now_ms(), now_ms());
            if fresh {
                stale_since = None;
                continue;
            }
            let since = *stale_since.get_or_insert_with(std::time::Instant::now);
            if since.elapsed() < Duration::from_secs(7) {
                continue; // tolerate one skipped playlist update
            }
            stale_events += 1;
            let pid = sessions()
                .sessions
                .lock()
                .unwrap()
                .get(&id)
                .map(|s| s.child.id())
                .unwrap_or(0);
            let mtime = std::fs::metadata(&playlist)
                .and_then(|m| m.modified())
                .map(|t| t.duration_since(std::time::UNIX_EPOCH).unwrap().as_secs())
                .unwrap_or(0);
            println!(
                "STALE #{stale_events}: pid {pid}, playlist mtime {mtime} ({} s old), errlog {} bytes, segments {}",
                since.elapsed().as_secs(),
                std::fs::metadata(dir.join("ffmpeg.err.log"))
                    .map(|m| m.len())
                    .unwrap_or(0),
                std::fs::read_dir(&dir).map(|d| d.count()).unwrap_or(0)
            );
            stale_since = None;
            // Give the watchdog's own 6 s grace + rebuild a chance to act.
            std::thread::sleep(Duration::from_secs(10));
            assert!(
                sessions().tuner_playlist_path(&id).is_some(),
                "watchdog dropped the session (reaped, not rebuilt) after staleness"
            );
        }
        assert!(
            sessions().stop(&store, None, &id).unwrap(),
            "session vanished before the soak ended"
        );
        println!("soak: {samples} samples, {stale_events} stale events over 10 min");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_file(std::env::temp_dir().join("thedorey-soak.sqlite"));
    }

    #[test]
    fn live_caption_daemon_gets_the_host_only_when_one_is_configured() {
        let dir = Path::new("/tmp/session");
        let plain = radio_stt_args(dir, None, None);
        assert!(plain.iter().any(|a| a == "-u"), "python unbuffered");
        assert!(plain
            .windows(2)
            .any(|w| w[0] == "--dir" && w[1] == "/tmp/session"));
        assert!(!plain.iter().any(|a| a == "--remote"), "no host configured");
        assert!(!plain.iter().any(|a| a == "--lang"), "station default");

        let full = radio_stt_args(dir, Some("es"), Some("http://gpu-box:8021"));
        assert!(full.windows(2).any(|w| w[0] == "--lang" && w[1] == "es"));
        assert!(full
            .windows(2)
            .any(|w| w[0] == "--remote" && w[1] == "http://gpu-box:8021"));
    }

    #[test]
    fn only_a_leased_view_nobody_depends_on_is_swept() {
        let t = 60_000;
        // A quiet viewer of a plain live view: swept.
        assert!(is_idle_view(true, false, false, false, 0, t, 30_000));
        // Still beating (or exactly at the timeout): kept.
        assert!(!is_idle_view(true, false, false, false, 40_000, t, 30_000));
        assert!(!is_idle_view(true, false, false, false, 30_000, t, 30_000));
        // A capture is not a view: a DVR row, an OTA capture's tuner session
        // and a record-while-listening rider all outlive their viewer.
        assert!(!is_idle_view(true, true, false, false, 0, t, 30_000));
        assert!(!is_idle_view(true, false, true, false, 0, t, 30_000));
        assert!(!is_idle_view(true, false, false, true, 0, t, 30_000));
        // A kind the janitor does not know (an indexed capture) is never a view.
        assert!(!is_idle_view(false, false, false, false, 0, t, 30_000));
    }

    #[test]
    fn a_freed_view_is_reported_newest_first_and_the_log_stays_bounded() {
        // The report is what answers "what did it take down?" after the
        // session is gone from `sessions`, so the newest entry must be first
        // and a kiosk that frees views all week must not grow it.
        note_freed_view("radio-ts", "First", "SomaFM");
        note_freed_view("live", "Second", "KPNX");
        let views = recent_freed_views();
        assert_eq!(views[0].title, "Second");
        assert_eq!(views[0].kind, "live");
        assert_eq!(views[1].title, "First");
        assert!(views[0].at_ms >= views[1].at_ms);

        for i in 0..(FREED_VIEW_LOG_MAX + 5) {
            note_freed_view("radio-live", &format!("Later {i}"), "KUPD");
        }
        let views = recent_freed_views();
        assert_eq!(views.len(), FREED_VIEW_LOG_MAX);
        assert_eq!(views[0].title, format!("Later {}", FREED_VIEW_LOG_MAX + 4));
        // The oldest entries (including the two above) were dropped, not the
        // newest — a bounded log must forget from the front.
        assert!(views.iter().all(|v| v.title != "First"));
    }

    /// The file's own reader is what the MCP child answers from, and the `[]`
    /// a clear leaves behind reads as "nothing was stopped", never as a broken
    /// record.
    #[test]
    fn the_freed_view_file_reads_back_and_a_clear_empties_it() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-freed-clear-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = freed_views_path(&dir);
        assert!(read_freed_views_file(&dir).is_empty(), "no file is empty");

        let mut log: VecDeque<FreedView> = VecDeque::new();
        log.push_front(FreedView {
            at_ms: 1_793_400_000_000,
            kind: "radio-ts".into(),
            title: "Freed View Probe".into(),
            channel: "TS".into(),
        });
        write_freed_views(&path, &log);
        let read = read_freed_views_file(&dir);
        assert_eq!(read.len(), 1);
        assert_eq!(read[0].title, "Freed View Probe");

        // What `clear_freed_views` writes (it empties the deque and writes the
        // same file): an empty array, which reads as no views at all.
        write_freed_views(&path, &VecDeque::new());
        assert!(read_freed_views_file(&dir).is_empty());
        assert!(std::fs::read_to_string(&path).unwrap().contains("[]"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_freed_view_log_survives_a_restart() {
        // A kiosk reload frees the view and then restarts the shell, so the
        // report has to outlive the process that wrote it. The file is the
        // same shape as the in-memory log (newest first), and a corrupt one
        // is an empty log rather than a startup failure.
        let dir = std::env::temp_dir().join(format!("thedorey-freed-views-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = freed_views_path(&dir);
        let mut log: VecDeque<FreedView> = VecDeque::new();
        log.push_back(FreedView {
            at_ms: 2,
            kind: "live".into(),
            title: "Newer".into(),
            channel: "CBS 5".into(),
        });
        log.push_back(FreedView {
            at_ms: 1,
            kind: "radio-ts".into(),
            title: "Older".into(),
            channel: "SomaFM".into(),
        });
        write_freed_views(&path, &log);

        let read = read_freed_views(&path);
        assert_eq!(read.len(), 2);
        assert_eq!(read[0].title, "Newer", "newest first, on disk too");
        assert_eq!(read[1].title, "Older");
        assert_eq!(read[0].kind, "live");

        std::fs::write(&path, b"not json").unwrap();
        assert!(read_freed_views(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_our_own_scratch_dir_names_yield_a_session_id() {
        assert_eq!(
            session_id_from_dir_name("live-media-1793651745173-6").as_deref(),
            Some("media-1793651745173-6")
        );
        assert_eq!(
            session_id_from_dir_name("radio-ts-media-1793650879869-6").as_deref(),
            Some("media-1793650879869-6")
        );
        assert_eq!(
            session_id_from_dir_name("radio-live-media-1-2").as_deref(),
            Some("media-1-2")
        );
        // A viewer's own folder that merely looks similar is not ours.
        assert_eq!(session_id_from_dir_name("live-media-notes"), None);
        assert_eq!(session_id_from_dir_name("live-media-1793-6-extra"), None);
        assert_eq!(session_id_from_dir_name("Bull"), None);
        assert_eq!(session_id_from_dir_name("radio-stt-media--6"), None);
    }

    #[test]
    fn a_leftover_session_dir_is_swept_but_a_live_or_fresh_one_is_not() {
        let root = std::env::temp_dir().join(format!(
            "thedorey-sweep-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        for name in [
            "live-media-1793651745173-6",   // leftover, old: removed
            "radio-ts-media-1793651745173-7", // live right now: kept
            "radio-stt-media-1793651745173-8", // fresh (being written): kept
            "Bull__ION_TV_1793651745173.mp4", // a capture file, not a dir
        ] {
            let path = root.join(name);
            std::fs::create_dir_all(&path).expect("dir");
        }
        // A leftover capture FILE and a folder that is not a session scratch.
        let _ = std::fs::write(root.join("Bull__ION_TV_1793651745173.mp4"), b"x");
        std::fs::create_dir_all(root.join("Blue Bloods")).expect("show folder");
        // The leftover and the live session both hold a SEGMENT from an hour
        // ago (that is what the age check reads); the third one is empty, so
        // its dir mtime is now — exactly the shape of a session still being
        // written to.
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3_600);
        for name in ["live-media-1793651745173-6", "radio-ts-media-1793651745173-7"] {
            let seg = root.join(name).join("seg001.ts");
            std::fs::write(&seg, b"ts").expect("segment");
            set_mtime(&seg, old);
        }
        let live: std::collections::HashSet<String> =
            ["media-1793651745173-7".to_string()].into_iter().collect();
        let removed = sweep_session_dirs_at(
            &root,
            &live,
            std::time::Duration::from_secs(600),
            std::time::SystemTime::now(),
        );
        assert_eq!(removed, vec!["live-media-1793651745173-6".to_string()]);
        assert!(!root.join("live-media-1793651745173-6").exists());
        assert!(root.join("radio-ts-media-1793651745173-7").exists(), "live session kept");
        assert!(root.join("radio-stt-media-1793651745173-8").exists(), "fresh write kept");
        assert!(root.join("Blue Bloods").exists(), "not ours");
        assert!(root.join("Bull__ION_TV_1793651745173.mp4").exists(), "a capture");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Backdate a file's mtime (the sweep's age check reads it).
    fn set_mtime(path: &Path, when: std::time::SystemTime) {
        let _ = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .and_then(|f| f.set_modified(when));
    }
}
