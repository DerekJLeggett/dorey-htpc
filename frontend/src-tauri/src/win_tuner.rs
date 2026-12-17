//! Windows OTA TV — phase 1 foundation: "tsduck tunes, ffmpeg captures".
//!
//! The Linux pipeline is DVB-software-tuner-shaped (`native_tuner` +
//! `dvbv5-zap | ffmpeg` over a dvr0 kernel tap); Windows cannot use it.
//! TSDuck however supports standard tuner receivers (BDA — covering the
//! ATSC/DVB/ISDB consumer sticks) on Windows AND Linux, and its `pipe`
//! output plugin spawns a child process and feeds the whole mux to its
//! stdin. So one process tree delivers the stream:
//!
//!   tsp -I dvb --adapter 0 --frequency <hz> -O fork "ffmpeg …HLS args"
//!
//! Two TSDuck-3.45 facts this shape encodes (both bench-verified 2026-10-15
//! against a Hauppauge WinTV-dualHD + TSDuck 3.45-4798):
//!   * The plugin is `fork`, NOT `pipe`. `pipe` no longer exists in the
//!     Windows build: `tsp -O pipe …` dies with "pipe.dll: The specified
//!     module could not be found / output plugin pipe not found" and the
//!     session never starts. `tsp --list-plugins` lists `fork — Fork a
//!     process and send TS packets to its standard input` (it also carries
//!     the Windows-only `-b/--buffered-packets` option), and a child that
//!     reports its stdin proves the pipe delivers (2.5 MB over 10 s at
//!     2 Mbit/s with `-I null -P regulate`).
//!   * `fork` takes the whole child command line as ONE parameter and
//!     tokenizes it itself — spaces split, double quotes group. Passing
//!     ffmpeg's argv as separate entries makes TSDuck parse them as fork's
//!     own options ("fork: unknown option -h" for `-hide_banner`), so the
//!     child must ride as a single, quote-joined argv element.
//!
//! …with ffmpeg rendering the SAME live shape the Linux sessions serve
//! (`ota_live_video_args`: ATSC MPEG-2 → H.264 transcode + ATSC audio →
//! AAC, hls_time 4, seg%03d.ts, rolling window) into a session dir whose
//! live.m3u8 any client plays.
//!
//! Phases (deliberately incremental):
//!   1 (this file): tsp detection, the command plan, start/stop of a
//!      headless live session under %TEMP%\thedorey-win-tv\<id>. No UI yet.
//!   2: media.rs session integration — the IPTV viewer's OTA surfaces and
//!      the LAN gateway point at win sessions like Linux ones.
//!   3: scans — TSDuck replaces `dvbv5-scan`: tune a frequency, mine
//!      PAT/PMT/SDT tables (`tsp -P tables`), synthesize the station list
//!      so the app's channel/lineup logic stays shared.
//!   4: `-P zap` PID selection to steer programs; recordings ride the
//!      `-c copy` capture shape like Linux.
//!
//! Windows prerequisites at this phase: `tsp` on PATH (winget
//! `TSDuck.TSDuck`) and ffmpeg on PATH (the About page shows its status);
//! a BDA tuner the OS sees. The toolchain runs entirely in userland —
//! no kernel taps, no drivers beyond what the tuner stick installed.
//!
//! Radio (FM/HD) is a separate gate: `tuner_available` now enables the
//! rtl-sdr userland on Windows too — bundled sidecars first (the wingetless
//! rtl-sdr/RDS tools ship next to the app binary; see
//! tauri.sidecars.conf.json + scripts/stage-windows-sidecars.sh), then PATH
//! hand-installs. The radio spawns are plain Stdio pipes (no FIFOs), and
//! the optional helpers (redsea RDS, nrsc5 HD) degrade exactly as they do
//! when missing on Linux.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The wingetless tools Tauri bundles as sidecars on Windows (tauri.windows.conf.json's
/// externalBin): the rtl-sdr command set and the two optional radio helpers.
/// Everything else (`tsp`, `ffmpeg`, `dvbv5-*`) is deliberately PATH-only —
/// winget/apt installs stay authoritative for those.
pub const BUNDLED_TOOLS: &[&str] = &["rtl_fm", "rtl_test", "rtl_power", "nrsc5", "redsea"];

/// Candidate sidecar locations for `bin`. Pure — the caller checks
/// existence so tests stay off the real filesystem. THEDOREY_TOOLS_DIR
/// (bench/dev override, mirrors THEDOREY_WHISPER_VENV) REPLACES the exe-dir
/// lookup when set; otherwise only the app-binary's directory (NSIS/MSI
/// install dir; `tauri dev` copies sidecars next to the target binary) is
/// consulted. Both bare and .exe-suffixed forms.
fn bundled_sidecar_candidates(
    bin: &str,
    exe_dir: Option<&Path>,
    tools_dir: Option<String>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let dirs = tools_dir
        .map(PathBuf::from)
        .map(|d| vec![d])
        .or_else(|| exe_dir.map(|d| vec![d.to_path_buf()]))
        .unwrap_or_default();
    for dir in dirs {
        out.push(dir.join(bin));
        out.push(dir.join(format!("{bin}.exe")));
    }
    out
}

/// Resolve one tuner tool to a spawnable path. Bundled sidecars win
/// (Windows offline installers carry the wingetless rtl-sdr/RDS set), PATH
/// follows (apt tools on Linux, hand-installed exes on Windows, dev runs).
/// None = the spawn sites' existing "install …" error path — never a panic.
pub fn resolve_tool(bin: &str) -> Option<PathBuf> {
    // THEDOREY_TOOLS_DIR mirrors THEDOREY_WHISPER_VENV: a bench/dev override
    // that wins over whatever the install layout happens to be.
    let tools_dir = std::env::var("THEDOREY_TOOLS_DIR").ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|d| d.to_path_buf()));
    let bundled_ok = BUNDLED_TOOLS.contains(&bin);
    if !bundled_ok && tools_dir.is_none() {
        // Never bundled (tsp/ffmpeg/dvbv5-*): PATH only — winget/apt owns it.
        return find_on_path(bin).then(|| PathBuf::from(bin));
    }
    for candidate in bundled_sidecar_candidates(bin, exe_dir.as_deref(), tools_dir) {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    find_on_path(bin).then(|| PathBuf::from(bin))
}

/// Is `bin` on PATH? File-existence lookup only — the tuner code never
/// runs probe binaries blindly (rtl_test with no args ATTACHES to the
/// dongle; dongle liveness is the tuner code's own job).
pub fn find_on_path(bin: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    find_in_path_value(bin, &paths)
}

/// The PATH lookup itself, against one PATH value. Split out from
/// `find_on_path` so the Windows `.exe` rule is testable without mutating the
/// process environment (tests run in parallel, and a test that rewrites PATH
/// would be order-dependent for every other test).
///
/// Windows executables live behind their .exe extension: dir.join("rtl_fm")
/// alone is never a file, so every About-page row read "not found" there
/// even with the tools hand-installed. Checking both forms is cheap and
/// exact (no probing, no spawning — rtl_test with no args ATTACHES to the
/// dongle, dongle liveness is the tuner code's own job).
fn find_in_path_value(bin: &str, paths: &std::ffi::OsStr) -> bool {
    let with_exe = format!("{bin}.exe");
    std::env::split_paths(paths).any(|dir| dir.join(bin).is_file() || dir.join(&with_exe).is_file())
}

/// Is the TSDuck toolchain available for Windows OTA TV? (Honest on any
/// platform — tsp is cross-platform — but the Linux build already has its
/// native pipeline and never consults this gate.)
pub fn tsp_available() -> bool {
    find_on_path("tsp")
}

/// The command plan for one TSDuck-tuned live session (pure, tested):
/// `tsp_args` end at `-O pipe` — the spawn composes the child as
/// `ffmpeg` + `ffmpeg_args` (the pipe plugin passes the rest of tsp's
/// argv to the child).
#[derive(Debug, PartialEq)]
pub struct TspPlan {
    pub tsp_args: Vec<String>,
    /// The child command line as ONE string (see the module header): pass
    /// this as a single argv element, never as ffmpeg's argv.
    pub child_command: String,
}

/// Quote one element for TSDuck's fork tokenizer. It splits on spaces and
/// groups with double quotes, so a whitespace-bearing element (a Windows user
/// path — `C:\Users\John Smith\…`) has to be quoted or the child receives it
/// as two arguments. Windows paths cannot contain `"`, so unlike POSIX there
/// is nothing to escape inside the quotes.
fn fork_quote(arg: &str) -> String {
    if arg.contains(' ') || arg.contains('\t') {
        format!("\"{arg}\"")
    } else {
        arg.to_string()
    }
}

/// The ATSC channel number whose center frequency is `freq_hz` (2-69),
/// or None when the frequency is off the US channel grid. Pure, so the
/// tsp plan's channel-vs-frequency decision is unit-testable.
pub fn atsc_channel_for_frequency(freq_hz: u64) -> Option<u32> {
    (2u32..=69).find(|channel| {
        crate::tuner::atsc_center_frequency_hz(*channel as i32) == Some(freq_hz as i64)
    })
}

/// `program` + its args joined into the one string fork expects.
pub fn fork_child_command(program: &str, args: &[String]) -> String {
    std::iter::once(program)
        .chain(args.iter().map(String::as_str))
        .map(fork_quote)
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn plan_tsp(freq_hz: u64, program: Option<u32>, dir: &Path, adapter: u32) -> TspPlan {
    plan_tsp_with_captions(
        freq_hz,
        program,
        dir,
        crate::media::ota_captions_wanted(),
        adapter,
    )
}

/// Plan with the caption copy explicit, so tests pin both shapes without
/// depending on THEDOREY_OTA_CC in the test process.
///
/// `adapter` is the BDA tuner index from `tslsdvb` — a dual-tuner stick
/// (WinTV-dualHD) exposes two, and pinning 0 made the second one dead
/// weight: every concurrent session collided on tuner 0 ("cannot start
/// DirectShow graph") while tuner 1 sat idle.
pub fn plan_tsp_with_captions(
    freq_hz: u64,
    program: Option<u32>,
    dir: &Path,
    captions: bool,
    adapter: u32,
) -> TspPlan {
    let playlist = dir.join("live.m3u8");
    let mut ffmpeg_args: Vec<String> = [
        // The mux arriving on stdin is a plain MPEG TS from tsp.
        // ATSC video is MPEG-2 (undecodable in browsers via MSE), so the
        // default ride is the H.264 transcode chain — NOT -c:v copy —
        // plus the AAC stereo downmix that hls.js needs (see the
        // ota_live_video_args notes in media.rs).
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "mpegts",
        "-i",
        "pipe:0",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    // With captions on, TSDuck keeps EVERY service's PMT (see the `--psi-si`
    // note below), so the child cannot rely on default stream selection —
    // add the clicked program explicitly.
    if captions {
        if let Some(service) = program {
            ffmpeg_args.push("-map".into());
            ffmpeg_args.push(format!("0:p:{service}"));
        }
    }
    ffmpeg_args.extend(
        crate::media::ota_live_video_args()
            .iter()
            .map(|a| a.to_string_lossy().into_owned()),
    );
    // The live-HLS tail is shared with the Linux sessions (segment cadence,
    // rolling-window size, AAC encode, flags) rather than re-spelled here —
    // the two had already drifted once (`-c:a aac` and `-hls_list_size 10`
    // were silently missing, halving the Windows playlist window).
    ffmpeg_args.extend(
        crate::media::ota_live_hls_args(dir, &playlist)
            .iter()
            .map(|a| a.to_string_lossy().into_owned()),
    );
    // Caption source for the recorder: the program's own PES, copied out of
    // the child's input. PSIP is read from TSDuck's tee instead (ffmpeg's
    // muxer cannot carry PSIP).
    //
    // Program-selected sessions ONLY: a whole-mux copy would have to map every
    // stream (`-map 0`), and the mpegts muxer then rejects the mux's private
    // data PIDs — "If you want them copied, please use -copy_unknown … Error
    // opening output files: Invalid argument", which killed the whole session
    // (bench 2026-10-20, the frequency-only `win_tuner_start` path). There is
    // no program to caption without a service id anyway.
    if captions {
        if let Some(service) = program {
            let cc_capture = dir.join("cc-capture.ts");
            ffmpeg_args.push("-map".into());
            ffmpeg_args.push(format!("0:p:{service}"));
            ffmpeg_args.extend(["-c", "copy", "-f", "mpegts"].iter().map(|s| s.to_string()));
            ffmpeg_args.push(cc_capture.to_string_lossy().into_owned());
        }
    }
    // Tune by CHANNEL NUMBER, in the US region layout — never by raw
    // `--frequency`. Tuning the WinTV-dualHD by frequency alone leaves the
    // demodulator unlocked: TSDuck streams a garbage mux (100 % TEI-set
    // packets, thousands of bogus PIDs, no CRC-valid PAT), so ffmpeg finds
    // no program and the session never produces a playlist. The same driver
    // locks instantly with `--usa --uhf-channel N` (479,000,000 Hz for UHF
    // 15 — the identical frequency; bench 2026-10-17). This is also exactly
    // how tsscan tunes, which is why scans worked while playback did not.
    // Fall back to the raw frequency only for a frequency off the ATSC
    // channel grid (non-US: the `usa` layout would reject it).
    //
    // Phase 1 is whole-mux passthrough: no -P zap yet (the program's PIDs
    // are unknown until the phase-3 table scan). ffmpeg transcodes the
    // strongest program it finds; steering comes later.
    //
    // No --delivery-system: the tuner's own default governs (ATSC for a US
    // stick like the WinTV-dualHD). Pin it only if a DVB-C/S stick ever
    // needs steering here.
    let mut tsp_args: Vec<String> = vec![
        "-I".to_string(),
        "dvb".to_string(),
        "--adapter".to_string(),
        adapter.to_string(),
    ];
    match atsc_channel_for_frequency(freq_hz) {
        // VHF 2-13 and UHF 14+: the `usa` region layout's own bands.
        Some(channel) if channel <= 13 => {
            tsp_args.push("--usa".into());
            tsp_args.push("--vhf-channel".into());
            tsp_args.push(channel.to_string());
        }
        Some(channel) => {
            tsp_args.push("--usa".into());
            tsp_args.push("--uhf-channel".into());
            tsp_args.push(channel.to_string());
        }
        None => {
            tsp_args.push("--frequency".into());
            tsp_args.push(freq_hz.to_string());
        }
    }
    // Keep only the service the user clicked. An ATSC mux carries 3-6
    // programs; without this ffmpeg transcodes whichever program it probes
    // first, so clicking 15.3 could play 15.1.
    //
    // `zap` drops ATSC PSIP (its EIT/ETT PIDs are only known from the MGT),
    // and --eit does not bring them back (bench 2026-10-19). With captions
    // enabled the service selection therefore rides `filter --service N
    // --psi-si`: it keeps the clicked program's PES plus EVERY PSI/SI PID,
    // including the MGT-declared EIT/ETT PIDs, so the live now/next reader
    // sees real events. The child gets an explicit `-map 0:p:N` above
    // because all PMTs survive that filter.
    if captions {
        if let Some(service) = program {
            tsp_args.extend([
                "-P".into(),
                "filter".into(),
                "--service".into(),
                service.to_string(),
                "--psi-si".into(),
            ]);
            // TSDuck-side tee: ffmpeg's mpegts muxer writes only program
            // streams, so PSIP (PID 0x1FFB + the MGT's EIT/ETT PIDs) survives
            // ONLY if the copy is taken before the demux — i.e. here. `-P
            // file` is a pass-through tap, so the fork/HLS stream is
            // untouched.
            tsp_args.extend([
                "-P".into(),
                "file".into(),
                dir.join("psip-capture.ts").to_string_lossy().into_owned(),
            ]);
        }
    } else if let Some(service) = program {
        tsp_args.push("-P".into());
        tsp_args.push("zap".into());
        tsp_args.push(service.to_string());
    }
    tsp_args.push("-O".into());
    tsp_args.push("fork".into());
    TspPlan {
        tsp_args,
        child_command: fork_child_command("ffmpeg", &ffmpeg_args),
    }
}

/// Live session registry: id → dispensable child. Deliberately NOT
/// media.rs's MediaSession machinery until the phase-2 UI integration —
/// the viewer will need playlist/caption/liveness surfaces this struct
/// does not carry yet.
struct WinTuner {
    child: Child,
    dir: PathBuf,
    /// The BDA tuner this session owns — the reservation that keeps a
    /// second session off a busy adapter.
    adapter: u32,
    /// Station name for the "all tuners in use" message (can be empty for the
    /// frequency-only command).
    label: String,
}

static WIN_TUNERS: OnceLock<Mutex<HashMap<String, WinTuner>>> = OnceLock::new();
static NEXT_WIN_TUNER: AtomicU64 = AtomicU64::new(1);

fn win_tuners() -> &'static Mutex<HashMap<String, WinTuner>> {
    WIN_TUNERS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The first BDA adapter index not already owned by one of this process's
/// live sessions. `devices` is `tslsdvb`'s inventory; when it cannot be read
/// (no TSDuck on PATH) the historical single-tuner default — adapter 0 — is
/// the only candidate, so behavior stays what it was rather than failing
/// every tune on a missing inventory command. `None` means every tuner this
/// host has is busy.
fn pick_free_adapter(devices: &[BdaDevice], held: &[u32]) -> Option<u32> {
    let mut candidates: Vec<u32> = if devices.is_empty() {
        vec![0]
    } else {
        devices.iter().map(|d| d.index).collect()
    };
    candidates.sort_unstable();
    candidates.into_iter().find(|a| !held.contains(a))
}

/// Start a headless Windows OTA TV live session: spawn tsp (it owns the
/// tuner AND spawns the ffmpeg capture via -O pipe), wait bounded for the
/// first playlist bytes (a dead frequency fails in seconds, like Linux's
/// 10 s FM cap), then return (id, live.m3u8 path).
pub fn start_live(
    freq_hz: u64,
    program: Option<u32>,
    label: &str,
) -> Result<(String, PathBuf), String> {
    if !tsp_available() {
        return Err(
            "tsp (TSDuck) not found — install it (winget install -e --id TSDuck.TSDuck)".into(),
        );
    }
    // Orphans hold the tuner: a crashed app or a superseded session leaves
    // its tsp (and the forked ffmpeg) owning the BDA device, and every later
    // tune then fails with "tsp exited early (code 1)" — the bench hit this
    // with a tsp still running from the previous evening. Clear untracked tsp
    // BEFORE spawning, sparing this module's own live sessions (they are in
    // WIN_TUNERS, which media.rs's registry cannot see) and media sessions.
    // The reaper's taskkill /T takes the forked ffmpeg down with it.
    #[cfg(windows)]
    {
        let reaped = crate::media::MediaRegistry::reap_untracked_processes(&["tsp"]);
        if reaped > 0 {
            eprintln!(
                "[win-tuner] reaped {reaped} stale tsp process(es) before tuning {freq_hz} Hz"
            );
            // Let Windows release the BDA device and the dead session's file
            // handles before the replacement tsp opens them: spawning in the
            // same millisecond raced the teardown ("cannot start DirectShow
            // graph" / "psip-capture.ts … used by another process").
            std::thread::sleep(Duration::from_millis(800));
        }
    }
    // One session per BDA adapter. A dual-tuner stick (WinTV-dualHD) exposes
    // two, so the SECOND simultaneous tune must land on tuner 1 instead of
    // colliding with tuner 0 — that collision is the "cannot start
    // DirectShow graph: A device attached to the system is not functioning"
    // a scheduled recording hit while the viewer held tuner 0 (bench
    // 2026-10-20), with tuner 1 idle the whole time.
    let devices = list_devices();
    let held: Vec<(u32, String)> = win_tuners()
        .lock()
        .unwrap()
        .values()
        .map(|t| (t.adapter, t.label.clone()))
        .collect();
    let held_adapters: Vec<u32> = held.iter().map(|(a, _)| *a).collect();
    let holders = held
        .iter()
        .map(|(a, l)| {
            if l.is_empty() {
                format!("adapter {a}")
            } else {
                format!("adapter {a} ({l})")
            }
        })
        .collect::<Vec<_>>();
    // A free BDA adapter is not a free CPU: the host's real ceiling is the
    // tuner count capped by the encode path (`media::dvr_ota_capacity`). Every
    // start claims a session through here — the desktop viewer, a LAN tab, a
    // manual recording and the DVR engine — so a second session can no longer
    // start on a one-slot host and starve the capture already running.
    //
    // Its own sessions are the ones this registry knows, and their video format
    // is never measured here (the HLS we would probe is win_tuner's), so each
    // held adapter is conservatively priced as an HD capture. The SD relaxation
    // therefore lives on the DVB path, where a session can measure its channel.
    let budget = crate::media::DvrBudget::for_held_adapters(
        devices.len(),
        held_adapters.len(),
        crate::media::ota_capture_units(),
    );
    if let Some(refusal) = crate::media::ota_capacity_refusal(
        &budget,
        crate::media::HD_CAPTURE_UNITS,
        &holders,
    ) {
        return Err(refusal);
    }
    let Some(adapter) = pick_free_adapter(&devices, &held_adapters) else {
        let total = if devices.is_empty() { 1 } else { devices.len() };
        return Err(format!(
            "all {total} BDA tuner(s) are in use{}{} — stop a live TV session or recording first",
            if holders.is_empty() { "" } else { ": " },
            holders.join(", ")
        ));
    };
    let seq = NEXT_WIN_TUNER.fetch_add(1, Ordering::Relaxed);
    // Process id in the name: the counter restarts at 1 on every launch, so
    // `wtv-1` collided with the PREVIOUS run's directory. Its leftover files
    // (a killed run's psip-capture.ts, still locked by a dying ffmpeg) made
    // the new tsp die with "file: cannot open …psip-capture.ts: The process
    // cannot access the file because it is being used by another process"
    // (bench 2026-10-20). Sessions must never share a directory across runs.
    let id = format!("wtv-{}-{seq}", std::process::id());
    let dir = std::env::temp_dir().join("thedorey-win-tv").join(&id);
    // Defensive: a path that already exists belongs to a dead run — clear it
    // rather than tune into last run's captions tap.
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create session dir: {e}"))?;
    let plan = plan_tsp(freq_hz, program, &dir, adapter);
    let mut cmd = crate::media::no_console(Command::new("tsp"));
    // fork's child command is ONE argv element, not ffmpeg's argv — see the
    // module header (separate entries get parsed as fork's own options).
    cmd.args(&plan.tsp_args).arg(&plan.child_command);
    // tsp is chatty on stderr; the session dir keeps it for diagnosis. The
    // fork child inherits tsp's stderr, so ffmpeg's own errors ("could not
    // find codec parameters" when the mux never locks) land here too — this
    // one file is the whole pipeline's diagnostic trail.
    let tsp_log = std::fs::File::create(dir.join("tsp.err.log"))
        .map_err(|e| {
            let _ = std::fs::remove_dir_all(&dir);
            format!("cannot create tsp log: {e}")
        })
        .and_then(|f| Ok(Stdio::from(f)));
    let child = match tsp_log {
        Ok(log) => cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()
            .map_err(|e| {
                let _ = std::fs::remove_dir_all(&dir);
                format!("cannot run tsp: {e}")
            })?,
        Err(e) => return Err(e),
    };
    win_tuners().lock().unwrap().insert(
        id.clone(),
        WinTuner {
            child,
            dir: dir.clone(),
            adapter,
            label: label.trim().to_string(),
        },
    );
    // Bounded playlist liveness. Measured stages (bench 2026-10-15): BDA
    // graph start + lock is the long pole (a clean 8 s capture showed data
    // flowing well inside that), then ffmpeg has to probe the mux and finish
    // its first 4 s segment — so 12 s cut healthy sessions off mid-lock.
    // 30 s leaves room for that on a marginal signal; a DEAD frequency is not
    // punished by it, because tsp exiting (which is what a no-signal tuner
    // does) is caught below on the next poll instead of at the deadline.
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let playlist = dir.join("live.m3u8");
        if std::fs::metadata(&playlist)
            .map(|m| m.len() > 0)
            .unwrap_or(false)
        {
            if crate::media::ota_captions_wanted() {
                crate::media::spawn_caption_recorder(&dir, dir.join("cc.vtt"));
            }
            return Ok((id, playlist));
        }
        {
            let mut sessions = win_tuners().lock().unwrap();
            match sessions.get_mut(&id) {
                Some(t) => {
                    if let Ok(Some(status)) = t.child.try_wait() {
                        let code = status.code().unwrap_or(-1);
                        sessions.remove(&id);
                        // The log is the ONLY account of a zero-byte session:
                        // quote its tail before the dir goes away, so the
                        // error says WHY (busy tuner, no graph, no lock)
                        // instead of guessing three causes.
                        let detail = std::fs::read_to_string(dir.join("tsp.err.log"))
                            .map(|text| log_tail(&text, 3))
                            .unwrap_or_default();
                        let _ = std::fs::remove_dir_all(&dir);
                        let suffix = if detail.is_empty() {
                            String::new()
                        } else {
                            format!(" — tsp said: {detail}")
                        };
                        // A graph that will not start on an adapter nothing
                        // else here owns is a driver-level problem (or another
                        // app on the machine holding it), not "no signal" —
                        // say so instead of listing three guesses.
                        let hint = if detail.contains("DirectShow") {
                            format!(
                                "adapter {adapter} could not start its tuner graph — \
                                 another app may hold it, or the BDA driver needs a reset"
                            )
                        } else {
                            format!("no signal on {freq_hz} Hz? (adapter {adapter})")
                        };
                        return Err(format!("tsp exited early (code {code}) — {hint}{suffix}"));
                    }
                }
                None => return Err("session vanished".into()),
            }
        }
        if Instant::now() > deadline {
            let Some(t) = win_tuners().lock().unwrap().remove(&id) else {
                return Err("session vanished".into());
            };
            let mut t = t;
            kill_tree(&mut t.child);
            // Keep the dir: tsp.err.log says WHY (no signal / busy tuner /
            // BDA driver problems are the phase-1 staples).
            return Err(format!(
                "no TS output on {freq_hz} Hz within 30 s — see {} (tsp.err.log kept)",
                dir.to_string_lossy()
            ));
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Kill tsp AND the ffmpeg that fork spawned under it.
///
/// TSDuck's fork plugin tears its child down on a *graceful* exit, but
/// `Child::kill` is TerminateProcess — TSDuck never runs that path, so a
/// plain kill would orphan the ffmpeg, which then keeps writing into (and on
/// Windows locks) the session dir the caller is about to remove. `/T` kills
/// the whole tree, the same shape the Java recording scheduler uses on
/// Windows. Falls back to the direct kill if taskkill is unavailable.
fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let tree_killed = crate::media::no_console(Command::new("taskkill"))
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
    }
    #[cfg(not(windows))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// Last few non-empty lines of a diagnostic log, joined for an error
/// message. Pure, so the shape is pinned by a unit test.
fn log_tail(text: &str, lines: usize) -> String {
    let mut tail: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if tail.len() > lines {
        tail.drain(..tail.len() - lines);
    }
    tail.join(" | ")
}

/// PIDs of the live Windows TV sessions this module owns. media.rs's reaper
/// spares them: these sessions live in WIN_TUNERS, NOT in MediaRegistry, so
/// the registry alone would let a before-tune orphan sweep kill the app's own
/// tuner.
pub fn tracked_pids() -> Vec<i32> {
    win_tuners()
        .lock()
        .unwrap()
        .values()
        .map(|t| t.child.id() as i32)
        .collect()
}

/// The live.m3u8 of a running Windows session. media.rs serves it through
/// the asset protocol exactly like a Linux live session's playlist.
pub fn playlist_path(id: &str) -> Option<PathBuf> {
    win_tuners()
        .lock()
        .unwrap()
        .get(id)
        .map(|t| t.dir.join("live.m3u8"))
}

/// The session's caption WebVTT once the recorder has produced cues.
pub fn caption_path(id: &str) -> Option<PathBuf> {
    let path = win_tuners().lock().unwrap().get(id)?.dir.join("cc.vtt");
    (path.exists()
        && std::fs::metadata(&path)
            .map(|m| m.len() > 0)
            .unwrap_or(false))
    .then_some(path)
}

/// The session's program-only mpegts copy — the caption recorder mines it
/// (ffmpeg writes it from the child's input, so it carries the clicked
/// program's A53 captions but no PSIP).
pub fn capture_path(id: &str) -> Option<PathBuf> {
    let path = win_tuners()
        .lock()
        .unwrap()
        .get(id)?
        .dir
        .join("cc-capture.ts");
    path.is_file().then_some(path)
}

/// The session's PSIP tap: TSDuck's `-P file` tee of the filtered mux
/// (service PES + every PSI/SI PID, so the MGT-declared EIT/ETT PIDs are
/// present). This is the live now/next source — an ffmpeg copy can never
/// carry PSIP.
pub fn psip_capture_path(id: &str) -> Option<PathBuf> {
    let path = win_tuners()
        .lock()
        .unwrap()
        .get(id)?
        .dir
        .join("psip-capture.ts");
    path.is_file().then_some(path)
}

/// Stop one Windows tuner session by id (from start_live). Returns
/// whether the id existed. Both the tsp and its forked ffmpeg go down.
pub fn stop(id: &str) -> bool {
    let Some(mut t) = win_tuners().lock().unwrap().remove(id) else {
        return false;
    };
    kill_tree(&mut t.child);
    let _ = std::fs::remove_dir_all(&t.dir);
    true
}

// ---------------------------------------------------------------------------
// BDA tuner inventory + ATSC band scan (phase 3: TSDuck replaces dvbv5-scan)
// ---------------------------------------------------------------------------

/// One tuner TSDuck's `tslsdvb` reports on this host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BdaDevice {
    /// Adapter index tsp/tsscan take as `--adapter N`.
    pub index: u32,
    /// Windows device name (the DirectShow tuner filter).
    pub name: String,
    /// Delivery systems the driver advertises, as printed: "ATSC, DVB-C".
    pub standards: String,
}

/// Label the About page shows as the Windows "frequency list". The scan
/// drives TSDuck's own region layout (`--usa`) rather than a dvb-apps scan
/// file, so on Windows this is a label the scan ignores; Linux keeps the
/// real files.
pub const WIN_SCAN_FILE: &str = "US ATSC — TSDuck region usa (VHF 1-13, UHF 14-36)";

/// Channels the `--usa` layouts cover: VHF 1-13 plus UHF 14-36. The layouts
/// are compiled into TSDuck (its hfbands model file is a schema, not data),
/// so the count lives here — verified against tsscan's own verbose log on
/// the bench 2026-10-16 (13 + 23 "scanning channel" lines).
pub const WIN_SCAN_CHANNELS: usize = 36;

/// Parse `tslsdvb` output: `0: "Hauppauge WinTV-dualHD ATSC Tuner 2" (ATSC, DVB-C)`.
/// Other entries (a network tuner, a mixer) print an IMoniker warning line
/// instead; nothing else in the output starts with an index and a colon.
pub fn parse_device_list(output: &str) -> Vec<BdaDevice> {
    let mut out = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        let Some((head, rest)) = line.split_once(':') else {
            continue;
        };
        let Ok(index) = head.trim().parse::<u32>() else {
            continue;
        };
        let rest = rest.trim();
        let Some(open) = rest.find('"') else { continue };
        let Some(close) = rest[open + 1..].find('"') else {
            continue;
        };
        let name = rest[open + 1..open + 1 + close].to_string();
        // Past the CLOSING quote: restart one byte later than the quote itself.
        let after = rest[open + 1 + close + 1..].trim();
        let standards = after
            .strip_prefix('(')
            .and_then(|s| s.strip_suffix(')'))
            .unwrap_or(after)
            .trim()
            .to_string();
        out.push(BdaDevice {
            index,
            name,
            standards,
        });
    }
    out
}

/// Enumerate the BDA tuners TSDuck can drive (`tslsdvb`). Empty when
/// tslsdvb is missing (PATH-only: winget owns TSDuck) or no tuner is attached.
pub fn list_devices() -> Vec<BdaDevice> {
    if !find_on_path("tslsdvb") {
        return Vec::new();
    }
    match crate::media::no_console(Command::new("tslsdvb"))
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    {
        Ok(out) => parse_device_list(&String::from_utf8_lossy(&out.stdout)),
        Err(_) => Vec::new(),
    }
}

/// Is TSDuck's scanner on PATH? (`tsscan` replaces dvbv5-scan on Windows;
/// winget owns the install.)
pub fn scan_available() -> bool {
    find_on_path("tsscan")
}

/// One service TSDuck's channels XML described (bin/tsduck.channels.model.xml:
/// a `<ts>` holds one `<atsc frequency=…/>` plus one `<service>` per service).
#[derive(Debug, Clone, PartialEq)]
pub struct WinService {
    pub frequency_hz: i64,
    pub service_id: i64,
    pub name: Option<String>,
    pub major: Option<i64>,
    pub minor: Option<i64>,
}

/// Band-scan job status — the Windows arm of `tuner_scan_status`.
#[derive(Debug, Clone)]
pub struct WinScanStatus {
    /// "scanning" | "done" | "error"
    pub phase: String,
    /// RF channel being tuned (0 while idle).
    pub current_rf: i32,
    pub total: usize,
    pub done: usize,
    /// Channels whose tuner reported lock (an on-air mux).
    pub locked: usize,
    /// Services read out of the channels XML (0 until the import runs —
    /// TSDuck only writes them after a whole band pass).
    pub found: usize,
    /// Rows imported from the channels XML.
    pub imported: usize,
    /// Stray tsscan processes killed before the sweep.
    pub reaped: usize,
    pub error: Option<String>,
    /// The channels XML this scan wrote — kept so an empty result stays
    /// inspectable instead of vanishing with the temp dir.
    pub output_file: Option<String>,
}

/// The scan status as the UI receives it (commands::tuner_scan_status).
/// Field names ARE the wire contract — `TunerScanStatus` in
/// native-media.service.ts reads `currentRf`, `locked`, `outputFile`; a
/// snake_case slip here silently blanks the About page's progress line.
/// Pure, so the contract is pinned by a unit test.
#[cfg(windows)]
pub fn win_scan_status_wire(status: &WinScanStatus) -> serde_json::Value {
    serde_json::json!({
        "phase": status.phase,
        "currentRf": status.current_rf,
        "total": status.total,
        "done": status.done,
        "locked": status.locked,
        "found": status.found,
        "imported": status.imported,
        "reaped": status.reaped,
        "error": status.error,
        "outputFile": status.output_file,
    })
}

struct WinScanJob {
    status: WinScanStatus,
    /// PID of the running tsscan (for cancel); None between passes.
    child_pid: Option<u32>,
}

static WIN_SCAN_JOB: Mutex<Option<WinScanJob>> = Mutex::new(None);
static WIN_SCAN_CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Current Windows scan job status (None before the first scan).
pub fn win_scan_status() -> Option<WinScanStatus> {
    WIN_SCAN_JOB
        .lock()
        .unwrap()
        .as_ref()
        .map(|j| j.status.clone())
}

/// Is a band scan running right now?
pub fn win_scan_running() -> bool {
    WIN_SCAN_JOB
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|j| j.status.phase == "scanning")
}

/// Ask the running scan to stop: the flag ends the loop between bands, and
/// the tracked tsscan is killed outright — one band pass is a single
/// long-lived process, so a flag alone would take minutes to take effect.
pub fn win_scan_cancel() {
    WIN_SCAN_CANCEL.store(true, Ordering::SeqCst);
    let pid = WIN_SCAN_JOB
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|j| j.child_pid);
    if let Some(pid) = pid {
        let _ = crate::media::no_console(Command::new("taskkill"))
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Try to start a Windows band scan. Returns Err(reason) when one is already
/// running or TSDuck's scanner is missing; on success the job runs on its own
/// thread and progress is polled through `win_scan_status`.
pub fn begin_win_scan(
    adapter: u32,
    store: std::sync::Arc<crate::store::Store>,
    replace: bool,
) -> Result<(), String> {
    if !scan_available() {
        return Err(
            "tsscan (TSDuck) not found — install TSDuck (winget install -e --id TSDuck.TSDuck)"
                .into(),
        );
    }
    {
        let mut guard = WIN_SCAN_JOB.lock().unwrap();
        if guard.as_ref().is_some_and(|j| j.status.phase == "scanning") {
            return Err("a tuner scan is already running".into());
        }
        *guard = Some(WinScanJob {
            status: WinScanStatus {
                phase: "scanning".into(),
                current_rf: 0,
                total: WIN_SCAN_CHANNELS,
                done: 0,
                locked: 0,
                found: 0,
                imported: 0,
                reaped: 0,
                error: None,
                output_file: None,
            },
            child_pid: None,
        });
    }
    WIN_SCAN_CANCEL.store(false, Ordering::SeqCst);
    // Orphans hold devices: a killed or crashed scan leaves tsscan alive
    // holding the BDA tuner, and every later channel then fails with
    // "cannot start DirectShow graph" (seen on the bench 2026-10-16).
    let reaped = crate::media::MediaRegistry::reap_untracked_processes(&["tsscan"]);
    let dir = std::env::temp_dir().join(format!("thedorey-win-scan-{}", now_ms()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create scan dir: {e}"))?;
    let xml = dir.join("channels.xml");
    {
        let mut guard = WIN_SCAN_JOB.lock().unwrap();
        if let Some(job) = guard.as_mut() {
            job.status.reaped = reaped;
            job.status.output_file = Some(xml.to_string_lossy().into_owned());
        }
    }
    let scan_xml = xml.clone();
    let spawn = std::thread::Builder::new()
        .name("win-tuner-scan".into())
        .spawn(move || {
            let outcome = run_win_scan(adapter, &scan_xml, &store, replace);
            let mut guard = WIN_SCAN_JOB.lock().unwrap();
            if let Some(job) = guard.as_mut() {
                job.child_pid = None;
                match outcome {
                    Ok((found, imported)) => {
                        job.status.phase = "done".into();
                        job.status.found = found;
                        job.status.imported = imported;
                        job.status.current_rf = 0;
                    }
                    Err(err) => {
                        job.status.phase = "error".into();
                        job.status.error = Some(err);
                    }
                }
            }
        });
    if let Err(e) = spawn {
        let mut guard = WIN_SCAN_JOB.lock().unwrap();
        if let Some(job) = guard.as_mut() {
            job.status.phase = "error".into();
            job.status.error = Some(format!("cannot spawn scan thread: {e}"));
        }
        return Err(format!("cannot spawn scan thread: {e}"));
    }
    Ok(())
}

/// Both region bands, then one import from the channels XML TSDuck filled in.
/// TSDuck scans exactly one band per run ("specify exactly one of
/// --nit-scan, --uhf-band or --vhf-band"), and `--update-channels` merges the
/// second pass into the first pass's file.
fn run_win_scan(
    adapter: u32,
    xml: &Path,
    store: &crate::store::Store,
    replace: bool,
) -> Result<(usize, usize), String> {
    for band in ["vhf-band", "uhf-band"] {
        if WIN_SCAN_CANCEL.load(Ordering::SeqCst) {
            break;
        }
        run_scan_pass(adapter, band, xml)?;
    }
    let content = std::fs::read_to_string(xml).unwrap_or_default();
    let services = parse_channels_xml(&content);
    let now = now_ms();
    let rows: Vec<crate::store::ScannedChannelRow> = services
        .iter()
        .map(|s| service_row(adapter, s, now))
        .collect();
    let imported = if replace {
        store.scanned_channels_replace(&rows)
    } else {
        store.scanned_channels_upsert(&rows)
    }
    .map_err(|e| format!("import failed: {e}"))?;
    Ok((services.len(), imported))
}

/// One band pass: tsscan tunes every channel of the `--usa` layout, reads the
/// tables of the ones it locks, and merges what it found into `xml`. Progress
/// and lock state are mined from its verbose log — stdout AND stderr, since
/// TSDuck splits report and result lines across both.
fn run_scan_pass(adapter: u32, band: &str, xml: &Path) -> Result<(), String> {
    let mut cmd = crate::media::no_console(Command::new("tsscan"));
    cmd.args([
        "--adapter",
        &adapter.to_string(),
        "--usa",
        &format!("--{band}"),
        "--service-list",
        // Per-channel table-read budget: 4 s is ample for a locked ATSC mux
        // and keeps a 36-channel no-signal sweep to a few minutes.
        "--psi-timeout",
        "4000",
        "--update-channels",
        xml.to_string_lossy().as_ref(),
        "--verbose",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("cannot run tsscan: {e}"))?;
    let pid = child.id();
    if let Some(job) = WIN_SCAN_JOB.lock().unwrap().as_mut() {
        job.child_pid = Some(pid);
    }
    let tail: std::sync::Arc<Mutex<Vec<String>>> = std::sync::Arc::new(Mutex::new(Vec::new()));
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(spawn_scan_reader(out, tail.clone()));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(spawn_scan_reader(err, tail.clone()));
    }
    let status = child
        .wait()
        .map_err(|e| format!("tsscan wait failed: {e}"))?;
    for reader in readers.into_iter().flatten() {
        let _ = reader.join();
    }
    if let Some(job) = WIN_SCAN_JOB.lock().unwrap().as_mut() {
        job.child_pid = None;
    }
    // A cancelled pass exits non-zero because WE killed it — that is not a
    // scan failure; the import below still runs on what was collected.
    if status.success() || WIN_SCAN_CANCEL.load(Ordering::SeqCst) {
        return Ok(());
    }
    let lines = tail.lock().unwrap().clone();
    let detail = lines
        .iter()
        .rev()
        .filter(|l| !l.trim().is_empty())
        .take(2)
        .cloned()
        .collect::<Vec<_>>()
        .join(" | ");
    if detail.contains("cannot start DirectShow graph") {
        return Err(format!(
            "the tuner could not start its DirectShow graph — another program holds it or the \
             device is wedged (unplug/replug the tuner); {detail}"
        ));
    }
    Err(format!(
        "tsscan {band} failed (exit {}): {detail}",
        status.code().unwrap_or(-1)
    ))
}

/// Line-pump for one tsscan stream: feeds progress and keeps the last lines
/// for the failure message. A dedicated thread per stream is required — a
/// full-band scan writes far more than a pipe buffer holds, so a synchronous
/// read after wait() would deadlock (the same shape the RDS probe uses).
fn spawn_scan_reader(
    stream: impl std::io::Read + Send + 'static,
    tail: std::sync::Arc<Mutex<Vec<String>>>,
) -> Option<std::thread::JoinHandle<()>> {
    std::thread::Builder::new()
        .name("win-scan-log".into())
        .spawn(move || {
            use std::io::BufRead;
            for line in std::io::BufReader::new(stream).lines() {
                let Ok(line) = line else { break };
                note_scan_line(line.trim());
                let mut guard = tail.lock().unwrap();
                if guard.len() >= 40 {
                    guard.remove(0);
                }
                guard.push(line);
            }
        })
        .ok()
}

/// Mine one tsscan verbose line for progress: "scanning channel 14,
/// 473,000,000 Hz" advances the sweep, and a lock summary counts the muxes on
/// air. Everything else ("No PAT found, services are unknown", driver
/// chatter) is diagnostics that only the failure path quotes.
fn note_scan_line(line: &str) {
    let mut guard = WIN_SCAN_JOB.lock().unwrap();
    let Some(job) = guard.as_mut() else { return };
    if let Some(rest) = line.strip_prefix("scanning channel ") {
        let (channel, freq) = match rest.split_once(',') {
            Some((c, f)) => (c.trim(), f.trim()),
            None => (rest.trim(), ""),
        };
        let hz = freq.strip_suffix("Hz").unwrap_or(freq).trim();
        let rf = parse_uint(hz)
            .and_then(crate::tuner::rf_from_frequency)
            .or_else(|| parse_uint(channel).map(|c| c as i32))
            .unwrap_or(0);
        job.status.current_rf = rf;
        job.status.done += 1;
        // Keep the bar sane if a band ever prints more channels than the
        // plan says it has.
        if job.status.done > job.status.total {
            job.status.total = job.status.done;
        }
        return;
    }
    if line.contains("locked: yes") {
        job.status.locked += 1;
    }
}

/// Services described by TSDuck's channels XML (bin/tsduck.channels.model.xml:
/// a `<ts>` holds one `<atsc frequency=…/>` and one `<service …/>` per
/// service). Hand-rolled rather than pulling in an XML parser for four
/// attributes — TSDuck writes one element per line. Numbers arrive
/// thousands-separated ("473,000,000") and ids hex-encoded ("0x0000").
pub fn parse_channels_xml(xml: &str) -> Vec<WinService> {
    let mut out = Vec::new();
    let mut freq: Option<i64> = None;
    for line in xml.lines() {
        let line = line.trim();
        if line.starts_with("<ts ") {
            freq = None;
            continue;
        }
        if line.starts_with("<atsc ") {
            freq = xml_attr(line, "frequency").and_then(|v| parse_uint(&v));
            continue;
        }
        if line.starts_with("<service ") {
            let (Some(frequency_hz), Some(service_id)) =
                (freq, xml_attr(line, "id").and_then(|v| parse_uint(&v)))
            else {
                continue;
            };
            out.push(WinService {
                frequency_hz,
                service_id,
                name: xml_attr(line, "name")
                    .map(|n| unescape_xml(&n))
                    .filter(|n| !n.trim().is_empty()),
                major: xml_attr(line, "atsc_major_id").and_then(|v| parse_uint(&v)),
                minor: xml_attr(line, "atsc_minor_id").and_then(|v| parse_uint(&v)),
            });
        }
    }
    out
}

/// Value of `key="…"` in one XML element line. The key must start a token
/// (a preceding whitespace) so `id` never matches inside `atsc_major_id`.
fn xml_attr(line: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=\"");
    let mut from = 0usize;
    while let Some(pos) = line[from..].find(&needle) {
        let at = from + pos;
        let token_start = at == 0 || line[..at].ends_with(char::is_whitespace);
        let rest = &line[at + needle.len()..];
        let Some(end) = rest.find('"') else {
            return None;
        };
        if token_start {
            return Some(rest[..end].to_string());
        }
        from = at + needle.len();
    }
    None
}

/// Decimal, thousands-separated ("47,000,000") or hex ("0x0000").
fn parse_uint(raw: &str) -> Option<i64> {
    let cleaned = raw.trim().replace([',', '_'], "");
    if let Some(hex) = cleaned
        .strip_prefix("0x")
        .or_else(|| cleaned.strip_prefix("0X"))
    {
        return i64::from_str_radix(hex, 16).ok();
    }
    cleaned.parse::<i64>().ok()
}

/// The five XML entities TSDuck can emit inside a service name.
fn unescape_xml(raw: &str) -> String {
    raw.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// One scanned channel row for the shared store — the same shape the Linux
/// native scan writes, so the mapping workflow stays platform-blind.
fn service_row(
    adapter: u32,
    s: &WinService,
    scanned_at_ms: i64,
) -> crate::store::ScannedChannelRow {
    let rf_channel = crate::tuner::rf_from_frequency(s.frequency_hz).unwrap_or(0);
    let vchannel = match (s.major, s.minor) {
        (Some(major), Some(minor)) => Some(format!("{major}.{minor}")),
        (Some(major), None) => Some(major.to_string()),
        _ => None,
    };
    let service_name = s
        .name
        .clone()
        .unwrap_or_else(|| format!("RF {rf_channel} program {}", s.service_id));
    crate::store::ScannedChannelRow {
        id: format!("rf{rf_channel}-program{}", s.service_id),
        rf_channel,
        frequency_hz: s.frequency_hz,
        service_id: s.service_id,
        vchannel,
        service_name: Some(service_name),
        adapter: format!("win-bda-{adapter}"),
        scanned_at_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_list_parses_tslsdvb_output() {
        // Verbatim tslsdvb output, bench 2026-10-16 (Hauppauge WinTV-dualHD):
        // the IMoniker lines are the network/soft devices it cannot bind to.
        let raw = concat!(
            "tslsdvb: IMoniker::BindToObject: The system cannot find the file specified.\n",
            "tslsdvb: IMoniker::BindToObject: The system cannot find the file specified.\n",
            "0: \"Hauppauge WinTV-dualHD ATSC Tuner 2\" (ATSC, DVB-C, DVB-C/C)\n",
            "1: \"Hauppauge WinTV-dualHD ATSC Tuner\" (ATSC, DVB-C, DVB-C/C)\n",
        );
        let devices = parse_device_list(raw);
        assert_eq!(devices.len(), 2, "only the indexed tuner lines count");
        assert_eq!(devices[0].index, 0);
        assert_eq!(devices[0].name, "Hauppauge WinTV-dualHD ATSC Tuner 2");
        assert_eq!(devices[0].standards, "ATSC, DVB-C, DVB-C/C");
        assert_eq!(devices[1].index, 1);
        assert!(devices[1].name.ends_with("Tuner"), "{}", devices[1].name);
    }

    /// tslsdvb writes CRLF on Windows, and a driver that advertises no
    /// delivery systems prints the name with no parenthesised suffix at all.
    /// Neither may make the About page lose a tuner (a lost device hides the
    /// whole Windows TV surface).
    #[test]
    fn device_list_tolerates_crlf_and_missing_standards() {
        let raw = concat!(
            "0: \"Tuner: Twin\" (ATSC)\r\n",
            "1: \"Soft device\"\r\n",
            "tslsdvb: IMoniker::BindToObject: The system cannot find the file specified.\r\n",
        );
        let devices = parse_device_list(raw);
        assert_eq!(devices.len(), 2, "only indexed rows count: {devices:?}");
        assert_eq!(
            devices[0].name, "Tuner: Twin",
            "a colon inside the name is safe"
        );
        assert_eq!(devices[0].standards, "ATSC");
        assert_eq!(
            devices[1].standards, "",
            "no parens → empty, not the whole tail"
        );
    }

    #[test]
    fn channels_xml_yields_service_rows() {
        // Shape from TSDuck's own channels model
        // (bin/tsduck.channels.model.xml): a <ts> holds one <atsc
        // frequency=…> and one <service> per service, ATSC names riding
        // atsc_major_id/minor_id. Frequencies are thousands-separated and
        // ids hex, exactly as tsscan writes them.
        let xml = concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<tsduck>\n",
            "  <network id=\"0x0000\" type=\"ATSC\">\n",
            "    <ts id=\"0x03E9\" onid=\"0x0000\">\n",
            "      <atsc frequency=\"473,000,000\" modulation=\"8-VSB\"/>\n",
            "      <service id=\"3\" name=\"KTVK &amp; More\" provider=\"\" LCN=\"3\" \
             PMTPID=\"0x0031\" type=\"0x02\" atsc_type=\"0x02\" atsc_major_id=\"3\" \
             atsc_minor_id=\"1\"/>\n",
            "    </ts>\n",
            "  </network>\n",
            "</tsduck>\n",
        );
        // CRLF line endings must parse exactly like LF — tsscan writes CRLF
        // on Windows and every service would otherwise be dropped (the
        // attribute finders run on trimmed lines, but a regression here
        // silently empties the scan result).
        let services = parse_channels_xml(&xml.replace('\n', "\r\n"));
        assert_eq!(services.len(), 1);
        let s = &services[0];
        assert_eq!(s.frequency_hz, 473_000_000, "separators stripped");
        assert_eq!(s.service_id, 3);
        assert_eq!(s.major, Some(3));
        assert_eq!(s.minor, Some(1));
        assert_eq!(s.name.as_deref(), Some("KTVK & More"), "entities decoded");
        let row = service_row(0, s, 1_700_000_000_000);
        assert_eq!(row.rf_channel, 14, "473 MHz is RF 14");
        assert_eq!(row.vchannel.as_deref(), Some("3.1"));
        assert_eq!(row.id, "rf14-program3");
        assert_eq!(row.service_name.as_deref(), Some("KTVK & More"));
        assert_eq!(row.adapter, "win-bda-0");
    }

    #[test]
    fn channels_xml_without_services_is_empty() {
        // The real no-signal output captured on the bench: one <ts>, no
        // <service> elements at all.
        let xml = concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<tsduck>\n",
            "  <network id=\"0x0000\" type=\"ATSC\">\n",
            "    <ts id=\"0x0000\" onid=\"0x0000\">\n",
            "      <atsc frequency=\"47,000,000\" modulation=\"8-VSB\"/>\n",
            "    </ts>\n",
            "  </network>\n",
            "</tsduck>\n",
        );
        assert!(parse_channels_xml(xml).is_empty());
    }

    /// A full-band scan yields several <ts> blocks; each service belongs to
    /// the <atsc> above it. A service that arrives before its mux's
    /// frequency is unknowable and must be skipped rather than attached to
    /// the previous mux (which would import a row on the wrong RF channel).
    #[test]
    fn channels_xml_scopes_services_to_their_own_mux() {
        let xml = concat!(
            "<tsduck>\r\n",
            "  <network id=\"0x0000\" type=\"ATSC\">\r\n",
            "    <ts id=\"0x03E9\" onid=\"0x0000\">\r\n",
            "      <atsc frequency=\"473,000,000\" modulation=\"8-VSB\"/>\r\n",
            "      <service id=\"0x0003\" name=\"A &amp; B\" atsc_major_id=\"3\" atsc_minor_id=\"1\"/>\r\n",
            "    </ts>\r\n",
            "    <ts id=\"0x03EA\" onid=\"0x0000\">\r\n",
            "      <service id=\"1\" name=\"orphan\"/>\r\n",
            "      <atsc frequency=\"479,000,000\" modulation=\"8-VSB\"/>\r\n",
            "      <service id=\"2\" atsc_major_id=\"4\"/>\r\n",
            "    </ts>\r\n",
            "  </network>\r\n",
            "</tsduck>\r\n",
        );
        let services = parse_channels_xml(xml);
        assert_eq!(
            services.len(),
            2,
            "the pre-atsc service is dropped: {services:?}"
        );
        assert_eq!(services[0].frequency_hz, 473_000_000);
        assert_eq!(services[0].service_id, 3, "hex service ids decode");
        assert_eq!(services[0].name.as_deref(), Some("A & B"));
        assert_eq!(
            services[1].frequency_hz, 479_000_000,
            "the second mux's frequency"
        );
        assert_eq!(services[1].service_id, 2);
        assert_eq!(services[1].name, None);
        assert_eq!(services[1].major, Some(4));
        assert_eq!(services[1].minor, None);
    }

    #[test]
    fn unnamed_service_falls_back_to_rf_and_program() {
        let s = WinService {
            frequency_hz: 605_000_000,
            service_id: 7,
            name: None,
            major: None,
            minor: None,
        };
        let row = service_row(1, &s, 0);
        assert_eq!(row.rf_channel, 36);
        assert_eq!(row.vchannel, None);
        assert_eq!(row.service_name.as_deref(), Some("RF 36 program 7"));
        assert_eq!(row.adapter, "win-bda-1");
    }

    /// A major-only channel shows just the major number, and a frequency off
    /// the ATSC grid has no RF channel: its id must still be unique and
    /// stable (`rf0-programN`) so mappings and recordings can key on it.
    #[test]
    fn service_row_handles_major_only_and_off_grid_frequencies() {
        let s = WinService {
            frequency_hz: 500_000_000,
            service_id: 9,
            name: Some("Unmapped".into()),
            major: Some(4),
            minor: None,
        };
        let row = service_row(2, &s, 5);
        assert_eq!(row.vchannel.as_deref(), Some("4"));
        assert_eq!(row.rf_channel, 0, "500 MHz is not a US channel center");
        assert_eq!(row.id, "rf0-program9");
        assert_eq!(row.frequency_hz, 500_000_000);
        assert_eq!(row.adapter, "win-bda-2");
        assert_eq!(row.scanned_at_ms, 5);
    }

    #[test]
    fn scan_progress_lines_drive_the_job_status() {
        // Verbatim tsscan --verbose lines from the bench run (VHF pass).
        *WIN_SCAN_JOB.lock().unwrap() = Some(WinScanJob {
            status: WinScanStatus {
                phase: "scanning".into(),
                current_rf: 0,
                total: WIN_SCAN_CHANNELS,
                done: 0,
                locked: 0,
                found: 0,
                imported: 0,
                reaped: 0,
                error: None,
                output_file: None,
            },
            child_pid: None,
        });
        note_scan_line("scanning channel 14, 473,000,000 Hz");
        note_scan_line("* UHF channel 14 (473 MHz), locked: yes, strength: 12.4 dB");
        note_scan_line("scanning channel 15, 479,000,000 Hz");
        note_scan_line("* UHF channel 15 (479 MHz), locked: no, strength: 0.0 dB");
        note_scan_line("tsscan: No PAT found, services are unknown");
        let status = win_scan_status().expect("job exists");
        assert_eq!(
            status.current_rf, 15,
            "the RF from the frequency, not the label"
        );
        assert_eq!(status.done, 2);
        assert_eq!(status.locked, 1, "only the locked channel counts");
        assert!(win_scan_running());
        *WIN_SCAN_JOB.lock().unwrap() = None;
        assert!(win_scan_status().is_none());
    }

    /// The Windows scan status crosses the Tauri bridge by hand-mapped JSON
    /// (commands::win_scan_status_json). Its keys are the UI contract
    /// (TunerScanStatus in native-media.service.ts) — About renders the
    /// progress line and "last scan" summary straight off them.
    #[cfg(windows)]
    #[test]
    fn scan_status_wire_is_camel_case_for_the_ui() {
        let wire = win_scan_status_wire(&WinScanStatus {
            phase: "scanning".into(),
            current_rf: 15,
            total: WIN_SCAN_CHANNELS,
            done: 7,
            locked: 2,
            found: 3,
            imported: 4,
            reaped: 1,
            error: Some("tuner busy".into()),
            output_file: Some(r"C:\Temp\channels.xml".into()),
        });
        for key in [
            "phase",
            "currentRf",
            "total",
            "done",
            "locked",
            "found",
            "imported",
            "reaped",
            "error",
            "outputFile",
        ] {
            assert!(wire.get(key).is_some(), "missing wire key '{key}': {wire}");
        }
        for key in ["current_rf", "output_file"] {
            assert!(wire.get(key).is_none(), "no snake_case at the wire: {wire}");
        }
        assert_eq!(wire["currentRf"], 15);
        assert_eq!(wire["outputFile"], r"C:\Temp\channels.xml");
        assert_eq!(wire["locked"], 2);
    }

    #[test]
    fn plan_shape_is_tsduck_fork_into_ffmpeg() {
        // 587 MHz = UHF channel 33 (the fixture mux's RF); service 3 is the
        // clicked subchannel.
        let plan = plan_tsp_with_captions(587_000_000, Some(3), Path::new("/tmp/x"), true, 0);
        // The BDA adapter is the plan's own input argument (0 on a single
        // tuner; the second session of a dual-tuner stick rides 1).
        assert!(
            plan.tsp_args
                .windows(2)
                .any(|w| w[0] == "--adapter" && w[1] == "0"),
            "adapter argument missing: {:?}",
            plan.tsp_args
        );
        // TSDuck input side: BDA tuner via -I dvb, whole-mux passthrough.
        assert_eq!(plan.tsp_args[0], "-I");
        assert_eq!(plan.tsp_args[1], "dvb");
        // Tuned by CHANNEL, never by raw frequency: the BDA driver only
        // locks when the physical channel is set (see plan_tsp).
        assert!(
            plan.tsp_args
                .windows(3)
                .any(|w| w[0] == "--usa" && w[1] == "--uhf-channel" && w[2] == "33"),
            "UHF plan must tune --usa --uhf-channel 33: {:?}",
            plan.tsp_args
        );
        assert!(!plan.tsp_args.iter().any(|a| a == "--frequency"));
        // With captions on, the clicked service rides `filter --service 3
        // --psi-si` instead of zap: zap drops the MGT-declared EIT/ETT PIDs,
        // and without those there is no live now/next. `--psi-si` keeps the
        // program's PES AND the PSIP PIDs.
        assert!(
            plan.tsp_args.windows(5).any(|w| w[0] == "-P"
                && w[1] == "filter"
                && w[2] == "--service"
                && w[3] == "3"
                && w[4] == "--psi-si"),
            "plan must keep service 3 with PSI/SI: {:?}",
            plan.tsp_args
        );
        assert!(
            !plan.tsp_args.iter().any(|a| a == "zap"),
            "zap strips PSIP EIT/ETT — it must not be used with captions: {:?}",
            plan.tsp_args
        );
        // The output plugin is `fork` — NOT `pipe`, which this TSDuck build
        // does not ship at all ("output plugin pipe not found" on the bench;
        // the session then never produces a playlist).
        assert_eq!(
            &plan.tsp_args[plan.tsp_args.len() - 2..],
            &["-O".to_string(), "fork".to_string()],
            "tsp_args must end at -O fork: {:?}",
            plan.tsp_args
        );
        assert!(!plan.tsp_args.iter().any(|a| a == "pipe"));
        // The child rides as ONE argv element: fork tokenizes the command
        // itself, so separate entries would be read as fork's own options.
        let joined = plan.child_command.clone();
        assert!(joined.starts_with("ffmpeg "), "child command: {joined}");
        // Capture side: the app's ATSC transcode + live HLS shape. WHICH
        // H.264 encoder is not this test's business — the plan asks for
        // whatever this box's hardware probe found (libx264 on a machine with
        // no encoder, h264_vaapi on the media-box bench, h264_v4l2m2m on a Pi),
        // so pinning the software name failed on every hardware-capable box.
        assert!(
            joined.contains("libx264")
                || joined.contains("h264_vaapi")
                || joined.contains("h264_v4l2m2m"),
            "default code must transcode: {joined}"
        );
        assert!(
            !joined.contains("-c:v copy"),
            "the copy path is opt-in (THEDOREY_OTA_TRANSCODE=0): {joined}"
        );
        assert!(joined.contains("seg%03d.ts"), "segment shape: {joined}");
        assert!(joined.contains("live.m3u8"), "{joined}");
        // Parity with the Linux live sessions is the contract: the HLS tail
        // must be EXACTLY the shared helper's output, not a hand-copy that
        // can drift (`-c:a aac`, `-hls_list_size 10` were both missing).
        // Same dir as the plan above, so only the shape is compared.
        let dir = Path::new("/tmp/x");
        let tail = crate::media::ota_live_hls_args(dir, &dir.join("live.m3u8"));
        let tail = fork_child_command(
            "ffmpeg",
            &tail
                .iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
        );
        let tail = tail.trim_start_matches("ffmpeg ");
        assert!(
            joined.contains(tail),
            "the Windows plan must carry the shared Linux live-HLS tail:\n{joined}\n{tail}"
        );
        assert!(
            joined.contains("hls_list_size 10"),
            "window parity: {joined}"
        );
        assert!(joined.contains("c:a aac"), "audio encode parity: {joined}");
        // PSIP tee: `-P file psip-capture.ts` inside the tsp chain, AFTER the
        // service filter (so the file is one program + SI, not the raw mux)
        // and before the fork. ffmpeg's muxer cannot carry PSIP at all.
        let filter_idx = plan
            .tsp_args
            .iter()
            .position(|a| a == "filter")
            .expect("service filter");
        let tee_idx = plan
            .tsp_args
            .windows(3)
            .position(|w| w[0] == "-P" && w[1] == "file" && w[2].ends_with("psip-capture.ts"))
            .unwrap_or_else(|| panic!("PSIP tee missing: {:?}", plan.tsp_args));
        let fork_idx = plan.tsp_args.len() - 2;
        assert!(
            filter_idx < tee_idx && tee_idx < fork_idx,
            "tee order: {:?}",
            plan.tsp_args
        );
        // The child selects the clicked program explicitly (every PMT is kept
        // by --psi-si) and writes the CAPTION copy itself, from that program.
        assert!(
            joined.contains("-map 0:p:3"),
            "child must map the clicked program: {joined}"
        );
        assert!(
            joined.contains("cc-capture.ts"),
            "caption copy missing from the child: {joined}"
        );
        // Opt-out shape: captions off restores the lean zap → fork chain.
        let no_cc = plan_tsp_with_captions(587_000_000, Some(3), Path::new("/tmp/x"), false, 0);
        assert!(no_cc.child_command.ends_with("live.m3u8"));
        assert!(!no_cc.tsp_args.iter().any(|a| a == "file"));
        assert!(!no_cc.tsp_args.iter().any(|a| a == "psip-capture.ts"));
        assert!(
            no_cc
                .tsp_args
                .windows(3)
                .any(|w| w[0] == "-P" && w[1] == "zap" && w[2] == "3"),
            "captions off keeps the zap shape: {:?}",
            no_cc.tsp_args
        );
        assert!(!no_cc.child_command.contains("cc-capture.ts"));
    }

    #[test]
    fn atsc_channel_mapping_covers_vhf_uhf_and_off_grid() {
        // The plan's channel-vs-frequency choice hinges on this mapping.
        assert_eq!(atsc_channel_for_frequency(57_000_000), Some(2));
        assert_eq!(atsc_channel_for_frequency(213_000_000), Some(13));
        assert_eq!(atsc_channel_for_frequency(473_000_000), Some(14));
        assert_eq!(atsc_channel_for_frequency(479_000_000), Some(15));
        assert_eq!(atsc_channel_for_frequency(605_000_000), Some(36));
        assert_eq!(atsc_channel_for_frequency(500_000_000), None);
        // VHF plans use the vhf form; an off-grid frequency keeps --frequency.
        let vhf = plan_tsp(213_000_000, None, Path::new("/tmp/x"), 1);
        // A second session's plan carries ITS adapter, not a pinned 0.
        assert!(vhf
            .tsp_args
            .windows(2)
            .any(|w| w[0] == "--adapter" && w[1] == "1"));
        assert!(vhf
            .tsp_args
            .windows(3)
            .any(|w| w[0] == "--usa" && w[1] == "--vhf-channel" && w[2] == "13"));
        // Captions off: the only -P stage would be the tee, so pin the shape
        // without it (the env default would otherwise vary this test).
        let off_grid = plan_tsp_with_captions(500_000_000, None, Path::new("/tmp/x"), false, 0);
        // No service known → whole-mux passthrough, no zap stage.
        assert!(!off_grid.tsp_args.iter().any(|a| a == "-P"));
        assert!(off_grid
            .tsp_args
            .windows(2)
            .any(|w| w[0] == "--frequency" && w[1] == "500000000"));
    }

    /// Live Windows TV playback through the REAL session shape: tsp tunes the
    /// BDA tuner, fork feeds ffmpeg, and the session's live.m3u8 must appear
    /// with decodable H.264 + AAC segments. This is the check that caught the
    /// `--frequency` lock failure (a garbage mux → ffmpeg wrote nothing).
    /// Ignored by default:
    ///   cargo test --lib win_tv_live -- --ignored --test-threads=1
    #[test]
    #[ignore = "live: needs a BDA ATSC tuner with signal + tsp + ffmpeg"]
    fn win_tv_live_session_serves_playable_hls() {
        use std::time::{Duration, Instant};
        if list_devices().is_empty() {
            eprintln!("skipped: no BDA tuner (tslsdvb found none)");
            return;
        }
        // RF 15 (479 MHz) carries ABC15 + subchannels in the Phoenix market.
        let (id, playlist) = start_live(479_000_000, None, "ABC15")
            .expect("TV live session must start on a receivable channel");
        let deadline = Instant::now() + Duration::from_secs(40);
        let mut segments = 0usize;
        while Instant::now() < deadline {
            segments = std::fs::read_to_string(&playlist)
                .map(|t| t.lines().filter(|l| l.starts_with("#EXTINF")).count())
                .unwrap_or(0);
            if segments >= 2 {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        assert!(
            segments >= 2,
            "no HLS segments after 40 s: {} (tsp.err.log says why)",
            playlist.display()
        );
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
        assert!(codecs.contains("h264"), "H.264 video expected: {codecs}");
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
        assert!(stop(&id), "session stop must report found");
    }

    /// A Windows user path with a space in it (`C:\Users\John Smith\…`) is
    /// the real session-dir shape. The whole child command rides through
    /// TSDuck's fork tokenizer, so the playlist path must arrive quoted —
    /// Whole-mux sessions carry no caption copy: `-map 0` + `-c copy` into
    /// mpegts dies on the mux's private data PIDs, killing the whole session
    /// (bench 2026-10-20, the frequency-only `win_tuner_start` path). The HLS
    /// output must still be the full plan.
    #[test]
    fn whole_mux_plan_skips_the_caption_copy() {
        let plan = plan_tsp_with_captions(479_000_000, None, Path::new("/tmp/x"), true, 1);
        assert!(
            !plan.child_command.contains("cc-capture.ts"),
            "whole-mux plan must not write a caption copy: {}",
            plan.child_command
        );
        assert!(plan.child_command.contains("live.m3u8"));
        // …and the program-selected shape still has it.
        let with_program =
            plan_tsp_with_captions(479_000_000, Some(1), Path::new("/tmp/x"), true, 1);
        assert!(with_program.child_command.contains("cc-capture.ts"));
    }

    /// Dual-tuner arbitration: a second session must take the free adapter,
    /// not collide on tuner 0. That collision is what failed a scheduled
    /// recording with "cannot start DirectShow graph" while the live viewer
    /// held tuner 0 and tuner 1 sat idle (bench 2026-10-20).
    #[test]
    fn pick_free_adapter_uses_the_second_tuner_before_refusing() {
        let devices = vec![
            BdaDevice {
                index: 0,
                name: "Hauppauge WinTV-dualHD ATSC Tuner 2".into(),
                standards: "ATSC, DVB-C".into(),
            },
            BdaDevice {
                index: 1,
                name: "Hauppauge WinTV-dualHD ATSC Tuner".into(),
                standards: "ATSC, DVB-C".into(),
            },
        ];
        assert_eq!(pick_free_adapter(&devices, &[]), Some(0));
        assert_eq!(pick_free_adapter(&devices, &[0]), Some(1));
        // Order of the inventory must not matter.
        assert_eq!(pick_free_adapter(&devices[1..].to_vec(), &[0]), Some(1));
        // Both held → the caller refuses with "all 2 BDA tuner(s) are in use".
        assert_eq!(pick_free_adapter(&devices, &[0, 1]), None);
        // No inventory (tslsdvb unavailable): the historic single-tuner run.
        assert_eq!(pick_free_adapter(&[], &[]), Some(0));
        assert_eq!(pick_free_adapter(&[], &[0]), None);
    }

    /// otherwise ffmpeg gets three stray arguments and writes nothing.
    #[test]
    fn plan_quotes_a_spaced_session_dir_for_the_fork_child() {
        let dir = Path::new(r"C:\Users\John Smith\AppData\Local\Temp\thedorey-win-tv\wtv-7");
        let plan = plan_tsp_with_captions(473_000_000, Some(1), dir, false, 0);
        assert!(
            plan.child_command
                .contains(r#""C:\Users\John Smith\AppData\Local\Temp\thedorey-win-tv\wtv-7"#),
            "the spaced session dir must be one quoted element: {}",
            plan.child_command
        );
        assert!(
            plan.child_command.ends_with("live.m3u8\""),
            "the playlist path is the quoted last element: {}",
            plan.child_command
        );
    }

    #[test]
    fn fork_quote_groups_whitespace_bearing_args() {
        // TSDuck splits the child command on spaces, so a Windows user path
        // (`C:\Users\John Smith\…`) must be quoted or ffmpeg sees two args.
        let cmd = fork_child_command(
            "ffmpeg",
            &[
                "-i".to_string(),
                "C:/Users/John Smith/AppData/Local/Temp/x/seg%03d.ts".to_string(),
                "-hide_banner".to_string(),
            ],
        );
        assert_eq!(
            cmd,
            "ffmpeg -i \"C:/Users/John Smith/AppData/Local/Temp/x/seg%03d.ts\" -hide_banner"
        );
    }

    /// The fork handoff through the REAL spawn shape, with no tuner involved:
    /// the dvb input is swapped for `-I null`, and the "capture" child for a
    /// python probe that writes down its own argv. This pins the whole chain
    /// the bench broke — `-O fork` (not `pipe`) plus the child command riding
    /// as ONE argv element through Rust's Windows quoting and TSDuck's
    /// tokenizer, including an argument that contains a space.
    ///
    /// Ignored by default: it spawns tsp + python. Needs both on PATH;
    /// `cargo test --lib -- --ignored fork_child_command_survives` for it.
    #[test]
    #[ignore = "spawns tsp + python (no tuner required)"]
    fn fork_child_command_survives_the_real_spawn_shape() {
        use std::io::Write;
        if resolve_tool("tsp").is_none() {
            eprintln!("skipped: tsp not on PATH");
            return;
        }
        let dir = std::env::temp_dir().join("thedorey-fork-probe");
        std::fs::create_dir_all(&dir).unwrap();
        let probe = dir.join("probe_argv.py");
        std::fs::write(
            &probe,
            "import sys\nwith open(sys.argv[1], 'w') as f:\n    f.write('\\n'.join(sys.argv[1:]))\n",
        )
        .unwrap();
        let out = dir.join("argv.txt");
        let _ = std::fs::remove_file(&out);
        // A spaced arg is the point: it must come back as ONE argv element.
        let spaced = dir.join("spaced dir").join("seg%03d.ts");
        let spaced = spaced.to_string_lossy().into_owned();
        let child = fork_child_command(
            "python",
            &[
                probe.to_string_lossy().into_owned(),
                out.to_string_lossy().into_owned(),
                spaced.clone(),
            ],
        );
        eprintln!("child command: {child}");
        let status = crate::media::no_console(Command::new("tsp"))
            .args([
                "-I",
                "null",
                "-P",
                "regulate",
                "--bitrate",
                "2000000",
                "-P",
                "until",
                "--seconds",
                "3",
                "-O",
                "fork",
            ])
            .arg(&child)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status()
            .expect("tsp spawn");
        assert!(status.success(), "tsp exited {status:?}");
        let got = std::fs::read_to_string(&out).expect("probe wrote its argv");
        let got: Vec<&str> = got.lines().collect();
        assert_eq!(
            got,
            vec![out.to_string_lossy().as_ref(), spaced.as_str()],
            "the fork child must see the exact argv"
        );
        let _ = std::io::stdout().flush();
    }

    #[test]
    fn stop_of_unknown_id_is_false() {
        assert!(!stop("wtv-999999"));
        // No session was ever started here, so the reaper has nothing to spam.
        assert!(tracked_pids().is_empty());
    }

    /// A failed tune quotes the tail of tsp.err.log before removing the
    /// session dir — without it the UI only guessed at "no signal? tuner
    /// busy? BDA driver config?".
    #[test]
    fn log_tail_keeps_the_last_non_empty_lines() {
        let log = concat!(
            "tsp: starting\n",
            "\n",
            "tsp: BDA graph start failed\n",
            "\n",
            "tsp: cannot start DirectShow graph\r\n",
        );
        assert_eq!(
            log_tail(log, 2),
            "tsp: BDA graph start failed | tsp: cannot start DirectShow graph",
            "blank lines dropped, last two kept, CR trimmed"
        );
        assert_eq!(log_tail("\n\n", 3), "");
        assert_eq!(log_tail("one\n", 3), "one");
    }

    #[test]
    fn sidecar_candidates_cover_bare_and_exe_forms() {
        // Fake exe dir; the override replaces it entirely.
        let c = bundled_sidecar_candidates("rtl_fm", Some(Path::new("/app/bin")), None);
        assert_eq!(c[0], Path::new("/app/bin/rtl_fm"));
        assert_eq!(c[1], Path::new("/app/bin/rtl_fm.exe"));
        // Compare by file name: the final component must be the tool, in
        // bare and .exe forms, WITHOUT falling back to the fake exe dir.
        let c = bundled_sidecar_candidates("redsea", Some(Path::new("x")), Some("C:/tools".into()));
        assert_eq!(c[0].file_name(), Some("redsea".as_ref()));
        assert_eq!(c[1].file_name(), Some("redsea.exe".as_ref()));
        assert!(
            c.iter().all(|p| !p.starts_with("x")),
            "THEDOREY_TOOLS_DIR replaces the exe-dir lookup"
        );
    }

    /// Windows executables are `name.exe` on disk, so a bare-name existence
    /// check said "not found" for hand-installed tools and every About-page
    /// row lied. Pin the suffix rule against a real directory (a PATH is
    /// just a list of directories) instead of mutating the process env.
    #[test]
    fn path_lookup_accepts_the_windows_exe_suffix() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-path-probe-{}-{}",
            std::process::id(),
            NEXT_WIN_TUNER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = std::env::join_paths([&dir]).unwrap();
        // Absent from an empty directory.
        assert!(!find_in_path_value("thedorey-probe-tool", &path));
        // Bare form (Linux/PATH-shape) still counts.
        std::fs::write(dir.join("thedorey-bare-tool"), b"").unwrap();
        assert!(find_in_path_value("thedorey-bare-tool", &path));
        // The Windows form: only `name.exe` exists, the bare name must still
        // resolve — this is the exact bug that read "not found" on Windows.
        std::fs::write(dir.join("thedorey-exe-tool.exe"), b"").unwrap();
        assert!(find_in_path_value("thedorey-exe-tool", &path));
        // An empty PATH resolves nothing (and must not panic).
        assert!(!find_in_path_value(
            "thedorey-exe-tool",
            std::ffi::OsStr::new("")
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_tool_falls_back_to_path_and_never_lies() {
        // tsp is PATH-pure by design: bundled candidates are never tried
        // for it, so a THEDOREY_TOOLS_DIR tree cannot hijack the winget
        // tool. The contract to pin: resolve_tool is Some exactly when a
        // bundled candidate file or a PATH file exists.
        assert_eq!(resolve_tool("tsp").is_some(), find_on_path("tsp"));
        assert_eq!(resolve_tool("ffmpeg").is_some(), find_on_path("ffmpeg"));
        for bin in BUNDLED_TOOLS {
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|e| e.parent().map(Path::to_path_buf));
            let has_candidate = exe_dir
                .map(|dir| {
                    bundled_sidecar_candidates(bin, Some(&dir), None)
                        .iter()
                        .any(|c| c.is_file())
                })
                .unwrap_or(false);
            let expected = has_candidate || find_on_path(bin);
            assert_eq!(resolve_tool(bin).is_some(), expected, "{bin}");
        }
        // Unknown-name spawning stays the caller's error string, not a panic.
        assert!(resolve_tool("definitely-not-a-real-tool").is_none());
    }
}
