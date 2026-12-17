//! RTL-SDR OTA radio scanning (the radio twin of `native_tuner`'s ATSC
//! sweep): an `rtl_power` frequency sweep across the US FM band finds
//! carrier peaks, then each peak is probed with `rtl_fm | redsea` to read
//! its RDS Program Service string — the station's own broadcast name.
//!
//! Results land in the `ota_radio_stations` SQLite table (upsert keyed by
//! frequency) so the Radio page lists them like the TV guide lists
//! scanned channels. Runs as a pollable background job with cancel, the
//! same UX contract as `tuner_scan_run`/`tuner_scan_status`.
//!
//! Tool dependencies:
//!   Linux  — apt: rtl_power, rtl_fm (rtl-sdr), redsea; nrsc5 optional.
//!   Windows — BUNDLED sidecars (same exes, staged next to the app binary
//!             by scripts/stage-windows-sidecars.sh): winget has no rtl-sdr,
//!             nrsc5, or redsea packages. PATH remains the fallback via
//!             win_tuner::resolve_tool.

use crate::store::{OtaRadioStation, Store};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Bundled-tool spawn seam — resolve_tool for every rtl-sdr/RDS child so
/// the Windows sidecar bundle and THEDOREY_TOOLS_DIR both win over PATH,
/// and CREATE_NO_WINDOW on Windows so GUI-launched radio tools don't flash
/// a console text window (the GUI app has no console to own). Uses
/// media::no_console + media::tool_command verbatim.
fn tool_command(bin: &str) -> Command {
    crate::media::no_console(crate::media::tool_command(bin))
}

/// nrsc5's probe output here is discarded; the file is platform-appropriate:
/// /dev/null on Linux, the dead NUL device on Windows (nrsc5 validates the
/// -o path before opening the tuner, so a literal "/dev/null" on Windows
/// fails the HD probe before the dongle ever opens).
fn null_probe_output() -> &'static str {
    if cfg!(windows) {
        "NUL"
    } else {
        "/dev/null"
    }
}

/// FM band sweep window: US carriers 87.9–107.9 MHz in 200 kHz steps.
pub const FM_LOW_KHZ: i64 = 87_900;
pub const FM_HIGH_KHZ: i64 = 107_900;
pub const FM_STEP_KHZ: i64 = 200;
/// rtl_power exit budget: a full 20 MHz sweep with 2 s integration needs
/// ~60 s; 90 s leaves headroom before we give up on the dongle.
const SWEEP_BUDGET_SECS: u64 = 90;
/// Sweep gain. The old 40 dB setting overloaded the NESDR SMArt front end
/// in a strong-signal metro: the whole band compressed to ~4 dB of dynamic
/// range and the parser found ZERO carriers (Windows bench 2026-10-17 —
/// 0 peaks at 30/40 dB and auto, 38 at 10 dB). Gain is headroom, not
/// sensitivity for broadcast FM; 10 dB keeps weak carriers well above the
/// noise floor without driving the 8-bit ADC toward full scale.
const SWEEP_GAIN_DB: u32 = 10;
/// Per-station RDS probe budget: redsea exits after this many seconds
/// whether or not it decoded a PS name (weak stations stay unnamed).
const RDS_PROBE_SECS: u64 = 10;
const HD_PROBE_SECS: u64 = 9;

#[derive(Debug, Clone)]
pub struct RadioScanJob {
    /// "sweeping" → "naming" → "done" | "error"
    pub phase: String,
    /// Current scan position (kHz) while sweeping, else 0.
    pub current_khz: i64,
    pub done: usize,
    pub total: usize,
    pub found: usize,
    /// Stray rtl scanner processes killed when the scan started (cleanup
    /// notice — nonzero means something was holding the dongle).
    pub reaped: usize,
    /// Final explanation when the outcome needs one: a sweep that found no
    /// carrier (with the best signal it saw and the floor it needed) or a
    /// cancel. Persisted after the job ends so the UI can show why a scan
    /// produced nothing instead of going quiet.
    pub notice: Option<String>,
    pub error: Option<String>,
}

static SCAN_JOB: Mutex<Option<RadioScanJob>> = Mutex::new(None);
static CANCEL: AtomicBool = AtomicBool::new(false);

/// Pollable job status (None when no job has ever run).
pub fn radio_scan_status() -> Option<RadioScanJob> {
    SCAN_JOB.lock().unwrap().as_ref().cloned()
}

/// Ask the running job to stop after the current step. A sweep
/// (single rtl_power process) finishes its budget; station naming stops
/// between probes so cancellation is quick where it matters.
pub fn radio_scan_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

fn set_job(job: RadioScanJob) {
    *SCAN_JOB.lock().unwrap() = Some(job);
}

/// Attach a notice to the running job (the job's own thread reports why an
/// outcome needs explaining); ignored once no job exists.
fn set_scan_notice(text: String) {
    if let Some(job) = SCAN_JOB.lock().unwrap().as_mut() {
        job.notice = Some(text);
    }
}

/// Explain an empty sweep from its own data: the best signal it saw against
/// the floor it had to clear, or — when no spectrum rows exist at all — a
/// dongle that stopped answering. A quiet antenna and a wedged device are
/// indistinguishable in an empty station list, and "0 stations" tells the
/// user nothing about which one to fix. Pure, so the messages are pinned
/// against real bench CSVs in the unit tests.
pub fn zero_carrier_notice(csv: &str) -> String {
    let rows = sweep_row_count(csv);
    if rows == 0 {
        return "The sweep produced no spectrum data — the dongle stopped answering. \
                Replug the NESDR (or disable/enable it in Device Manager) and scan again."
            .into();
    }
    match sweep_best_excess_db(csv) {
        Some((khz, db)) => format!(
            "No FM carrier above the noise floor — best signal {db:.1} dB over the row median \
             at {mhz:.1} MHz (a station needs {CARRIER_FLOOR_DB:.0} dB). The dongle is reading the \
             band; check the antenna feed.",
            mhz = khz as f64 / 1000.0
        ),
        None => format!(
            "No FM carrier above the noise floor after {rows} sweep row(s) — check the antenna feed."
        ),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// US FM broadcast carriers, kHz, low → high (87.9 … 107.9, odd tenths).
pub fn fm_band_frequencies_khz() -> Vec<i64> {
    (FM_LOW_KHZ..=FM_HIGH_KHZ)
        .step_by(FM_STEP_KHZ as usize)
        .collect()
}

/// Why the scan button should (or shouldn't) proceed — mirrors the sweep's
/// own failure modes so the UI can fail fast with the same message instead
/// of burning a 90 s rtl_power budget on a doomed run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DongleState {
    Present,
    /// usb_claim_interface failed — another rtl_ tool holds the device.
    Busy,
    /// No RTL-SDR dongle answered (unplugged, or USB permissions).
    Absent,
    /// rtl_test is missing or the probe could not run — let the sweep
    /// decide rather than blocking the UI on a guess.
    Unknown,
}

/// Quick dongle probe: open the device briefly with `rtl_test` and
/// classify the outcome. The classifier must keep reading past the
/// "Found 1 device(s)" banner — a busy device prints that line, then
/// fails the claim (usb_claim_interface error -6) — so the terminal
/// markers below, not the banner, end the read.
pub fn dongle_state() -> DongleState {
    // rtl-sdr tools print their status ("Found 1 device(s)", "Using device
    // 0", claim errors) on STDERR — stdout stays empty, so the classifier
    // must read there.
    // tool_command, not Command::new: on Windows the rtl-sdr trio ships as
    // app sidecars (never on PATH), and a bare spawn would report Unknown for
    // every bundled install — the pre-flight check would silently degrade to
    // "let the sweep decide" exactly where it is most needed.
    let Ok(mut child) = tool_command("rtl_test")
        .arg("-t")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    else {
        return DongleState::Unknown;
    };
    // The read runs on its OWN thread, because `stderr.read()` blocks until the
    // child writes or closes — and a child stuck in D state (a kernel DVB driver
    // holding the stick, a USB port that will not reset) never does either, so
    // the deadline below could not fire and `media_health` — whose dongle check
    // this is — never answered at all (bench 2026-11-30: sixteen `rtl_test`
    // processes in D state and every media_health call timing out). The reader is
    // abandoned rather than joined for that reason.
    let collected = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let sink = std::sync::Arc::clone(&collected);
        std::thread::spawn(move || {
            let mut buf = [0u8; 512];
            while let Ok(n) = stderr.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut out) = sink.lock() {
                    out.push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            }
        });
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let seen = collected.lock().map(|out| out.clone()).unwrap_or_default();
        if !seen.is_empty()
            && [
                "usb_claim_interface error",
                "Using device 0",
                "No supported devices",
                "Failed to open rtlsdr device",
            ]
            .iter()
            .any(|marker| seen.contains(marker))
        {
            break;
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let out = collected.lock().map(|out| out.clone()).unwrap_or_default();
    let _ = child.kill();
    // A child wedged in D state cannot be reaped until the kernel lets it go, and
    // `wait()` would then block this caller for ever — the very hang the read
    // deadline above exists to avoid. Give it a moment to exit, then leave the
    // rest to the shared reaper instead of blocking a `media_health` call.
    let reap = Instant::now() + Duration::from_millis(500);
    while Instant::now() < reap {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => break,
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
        }
    }
    if out.contains("usb_claim_interface error") || out.contains("Device or resource busy") {
        DongleState::Busy
    } else if out.contains("Found") && out.contains("device") {
        DongleState::Present
    } else {
        DongleState::Absent
    }
}

/// Stray rtl_* processes are reaped by the shared media-registry reaper
/// (crate::media::MediaRegistry::reap_orphaned_media_processes) — the app's
/// own leftover demods/ffmpegs are exactly what wedges the dongle.
fn reap_stray_media_processes() -> usize {
    crate::media::MediaRegistry::reap_orphaned_media_processes()
}

/// One detected carrier peak from the sweep: center frequency + strength.
#[derive(Debug, Clone)]
pub struct SweepPeak {
    pub frequency_khz: i64,
    /// 0–100 quality score (bin power mapped from the noise floor).
    pub signal_score: i64,
}

/// A cell's 75th-percentile excess over its own row's median must clear
/// this to count as a carrier rather than RF noise wiggle. Named because
/// the zero-result message quotes it ("best 3.3 dB, needs 8").
pub const CARRIER_FLOOR_DB: f64 = 8.0;

/// Rows a cell must appear in before it can be judged — one row is not
/// evidence (and the sweep's incremental reads often catch a cell early).
const CELL_MIN_SAMPLES: usize = 3;

/// Bucket an rtl_power CSV into 100 kHz carrier cells: cell kHz → excess-dB
/// samples over each row's OWN median (absolute dB is meaningless across
/// devices and gains). Returns the cells plus the count of usable rows, so
/// diagnostics can tell a quiet band (rows, no carriers) from no spectrum
/// data at all (no rows — usually a wedged dongle). Shared by the peak
/// picker, the live sweep progress, and the zero-result explanation.
fn sweep_cells(csv: &str) -> (std::collections::BTreeMap<i64, Vec<f64>>, usize) {
    let mut cells: std::collections::BTreeMap<i64, Vec<f64>> = std::collections::BTreeMap::new();
    let mut rows = 0usize;
    for line in csv.lines() {
        let fields: Vec<&str> = line.split(',').collect();
        // date, time, low, high, step, samples, db…
        if fields.len() < 8 {
            continue;
        }
        let (Ok(low_hz), Ok(step_hz)) = (
            fields[2].trim().parse::<f64>(),
            fields[4].trim().parse::<f64>(),
        ) else {
            continue;
        };
        if step_hz <= 0.0 {
            continue;
        }
        let bins: Vec<f64> = fields[6..]
            .iter()
            .filter_map(|v| v.trim().parse::<f64>().ok())
            .filter(|db| *db > -300.0 && *db < 300.0)
            .collect();
        if bins.len() < 5 {
            continue;
        }
        let mut sorted = bins.clone();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let median = sorted[sorted.len() / 2];
        for (i, db) in bins.iter().enumerate() {
            let center_hz = low_hz + step_hz * i as f64 + step_hz / 2.0;
            let cell_khz = ((center_hz / 1000.0) / 100.0).round() as i64 * 100;
            if cell_khz < FM_LOW_KHZ || cell_khz > FM_HIGH_KHZ {
                continue;
            }
            cells.entry(cell_khz).or_default().push(db - median);
        }
        rows += 1;
    }
    (cells, rows)
}

/// 75th-percentile excess of one cell (None when the cell has too few rows).
fn cell_p75(excesses: &[f64]) -> Option<f64> {
    if excesses.len() < CELL_MIN_SAMPLES {
        return None;
    }
    let mut sorted = excesses.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Some(sorted[(sorted.len() * 3 / 4).min(sorted.len() - 1)])
}

/// Rows the sweep actually wrote — 0 means the dongle produced no spectrum
/// data at all (wedged device), which is a different failure from a quiet band.
pub fn sweep_row_count(csv: &str) -> usize {
    sweep_cells(csv).1
}

/// The strongest cell in the sweep as (kHz, 75th-percentile excess dB).
/// This is what turns "0 stations" into an explanation the user can act on:
/// "best signal 3.3 dB over the row median at 98.7 MHz — needs 8" says the
/// dongle is fine and the antenna feed is the problem.
pub fn sweep_best_excess_db(csv: &str) -> Option<(i64, f64)> {
    let (cells, _) = sweep_cells(csv);
    cells
        .iter()
        .filter_map(|(khz, excesses)| cell_p75(excesses).map(|p75| (*khz, p75)))
        .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
}

/// Parse an rtl_power CSV into carrier peaks. Row shape (verified against
/// rtl_power 0.6/0.8): `date, time, low_hz, high_hz, step_hz, samples,
/// db, db, …` where step is the device-adjusted bin width (fractional —
/// e.g. 156250.00 Hz, not the requested value).
///
/// Real-world lesson (Phoenix metro, NESDR v5): peak-picking a single row
/// misses weak-but-real carriers (101.5/102.5 MHz never surfaced) and
/// lets one-row noise blobs become phantom stations (88.3). So instead:
/// every bin's excess over its own row's median is bucketed into the
/// 100 kHz US carrier cell it covers, across ALL rows, and a cell only
/// becomes a station when its 75th-percentile excess clears the floor —
/// sustained carriers survive their weak rows, fade-in rows and one-row
/// spikes don't qualify. Bin-center error (±25–78 kHz) is absorbed by the
/// grid snap. Public for the unit tests.
pub fn parse_sweep_peaks(csv: &str) -> Vec<SweepPeak> {
    let (cells, _) = sweep_cells(csv);
    let mut peaks: Vec<SweepPeak> = Vec::new();
    for (cell_khz, excesses) in cells {
        let Some(p75) = cell_p75(&excesses) else {
            continue;
        };
        // Under the carrier floor: noise wiggle, not a station.
        if p75 < CARRIER_FLOOR_DB {
            continue;
        }
        // Strength relative to the noise floor: 0 dB over → 0, 30 dB over
        // → 100. Absolute dB is meaningless across devices/gains.
        let score = ((p75 / 12.0) * 100.0).round().clamp(0.0, 100.0) as i64;
        peaks.push(SweepPeak {
            frequency_khz: cell_khz,
            signal_score: score,
        });
    }
    // Skirt merge: a broadcast carrier is ~200 kHz wide, so with 50 kHz
    // bins its energy spills into the neighboring 100 kHz grid cell and
    // qualifies there too (verified on hardware: 92.3+92.4, 94.5+94.6,
    // 101.5+101.6 … — always the same odd-tenth center being stronger).
    // Keep the strongest cell of each ≤100 kHz cluster; genuine stations
    // sit ≥200 kHz apart and survive.
    peaks.sort_by(|a, b| b.signal_score.cmp(&a.signal_score));
    let mut kept: Vec<SweepPeak> = Vec::new();
    for peak in peaks {
        if !kept
            .iter()
            .any(|k| (k.frequency_khz - peak.frequency_khz).abs() <= 100)
        {
            kept.push(peak);
        }
    }
    kept.sort_by_key(|p| p.frequency_khz);
    kept
}

/// Demod one frequency for a few seconds through rtl_fm and read its RDS
/// Program Service with redsea. rtl_fm runs without `-r` so its stdout is
/// the 171 kHz baseband redsea wants natively (no resampling in either
/// tool). The decoder emits partial PS fragments while groups stream in
/// (verified on a live NESDR: "erschel:" fragments before "Herschel"
/// settled), so every candidate is collected over the whole budget and the
/// most frequent cleaned value wins — stable names repeat, fragments
/// don't. On this box's redsea build the callsign rides on every synced
/// group while `ps` arrives rarely (and can be blank), so candidates come
/// from `line_identities` and the callsign wins when it's the stable one
/// (live check: 94.5 MHz → "KOOL" via callsign, 84 lines vs one usable
/// PS line). Public for the unit tests. The probe never blocks past its
/// budget: decoder output drains
/// through a reader thread, because a plain blocking read wedged the whole
/// scan on silent carriers (and the wedged probe held the dongle busy).
/// Returns None when nothing identifies within the budget.
pub fn probe_station_name(frequency_khz: i64) -> Option<String> {
    let mut rtl = tool_command("rtl_fm")
        .args([
            "-f",
            &format!("{frequency_khz}k"),
            "-M",
            "fm",
            "-s",
            "171k",
            "-A",
            "std",
            "-F",
            "9",
            "-l",
            "0",
            "-",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let rtl_stdout = rtl.stdout.take()?;

    // -u: RBDS mode (North American stations). This redsea build has no
    // --timeout flag (its -t is --timestamp) and rejects an explicit
    // --json (NDJSON is the default) — the deadline + kill below is the
    // enforcement.
    let mut redsea = tool_command("redsea")
        .args(["-r", "171000", "-u"])
        .stdin(Stdio::from(rtl_stdout))
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let redsea_stdout = redsea.stdout.take()?;

    // Reader thread: redsea's stdout → channel. A silent decoder (weak
    // carrier, no RDS sync) blocks read() forever, and a wedged probe
    // holds the dongle until the app restarts — so only this dedicated
    // thread may block; the loop below times out and kills the writers.
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let reader = match std::thread::Builder::new()
        .name("rds-probe-read".into())
        .spawn(move || {
            let mut out = redsea_stdout;
            let mut buf = [0u8; 2048];
            let mut carry = String::new();
            loop {
                match out.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => carry.push_str(&String::from_utf8_lossy(&buf[..n])),
                }
                while let Some(pos) = carry.find('\n') {
                    let line: String = carry.drain(..=pos).collect();
                    if tx.send(line).is_err() {
                        return;
                    }
                }
            }
        }) {
        Ok(thread) => thread,
        Err(_) => {
            let _ = redsea.kill();
            let _ = redsea.wait();
            let _ = rtl.kill();
            let _ = rtl.wait();
            return None;
        }
    };

    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let deadline = Instant::now() + Duration::from_secs(RDS_PROBE_SECS);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || CANCEL.load(Ordering::SeqCst) {
            break;
        }
        match rx.recv_timeout(remaining) {
            Ok(line) => {
                for candidate in line_identities(line.trim()) {
                    *counts.entry(candidate).or_insert(0) += 1;
                }
            }
            // Timeout: budget spent. Disconnected: redsea died early
            // (rtl_fm failed to open the device — usually it's held
            // elsewhere), so treat this peak as silent and move on.
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    // Unblock the reader before reaping: its read() returns only once the
    // writers close (redsea kill → EOF on the pipe).
    drop(rx);
    let _ = redsea.kill();
    let _ = redsea.wait();
    let _ = reader.join();
    let _ = rtl.kill();
    let _ = rtl.wait();

    counts
        .into_iter()
        .max_by_key(|(name, n)| (*n, name.len()))
        .map(|(name, _)| name)
}

/// One HD Radio audio program (subchannel) the mux carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HdProgram {
    /// 0 = HD1, 1 = HD2, 2 = HD3, 3 = HD4 (nrsc5's own numbering).
    pub program: u32,
    /// SIS program type as printed ("Classic Rock", "Rock",
    /// "Foreign Language", …) — the ONLY per-subchannel identity the mux
    /// reliably reports (bench 2026-10-19: HD2/HD3 on 94.5 emitted no PSD
    /// brand within 14 s, so a per-program probe buys nothing).
    pub format: String,
}

/// What one HD probe learned about a carrier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HdProbe {
    /// IBOC sidebands locked.
    pub synced: bool,
    /// SIS station name ("BIG 94.5").
    pub name: Option<String>,
    /// Every audio program the mux advertises, HD1 first.
    pub programs: Vec<HdProgram>,
}

/// Parse nrsc5's per-program line — one probe run prints the whole lineup:
/// `Audio program 2: public, type: Foreign Language, sound experience 0`
/// → (2, "Foreign Language"). The sibling `Audio service N:` lines describe
/// the selected program's codec and are deliberately NOT matched.
pub fn parse_hd_program_line(line: &str) -> Option<HdProgram> {
    let rest = line.split("Audio program ").nth(1)?;
    let (number, tail) = rest.split_once(':')?;
    let program: u32 = number.trim().parse().ok()?;
    let format = tail
        .split("type:")
        .nth(1)?
        .split(',')
        .next()?
        .trim()
        .to_string();
    if format.is_empty() {
        return None;
    }
    Some(HdProgram { program, format })
}

/// The subchannel rows the scan stores for one carrier: HD2+ only — the
/// station row itself IS HD1 (with the player's analog fallback). nrsc5
/// prints "type: None" when a program's SIS type is unspecified (KTAR HD2
/// on the bench), so that becomes NULL rather than a literal "(None)"
/// suffix in the station name.
pub fn hd_subchannels_of(programs: &[HdProgram]) -> Vec<(u32, Option<String>)> {
    let mut out: Vec<(u32, Option<String>)> = Vec::new();
    for p in programs.iter().filter(|p| p.program > 0) {
        let format = p.format.trim();
        let format = (!format.is_empty() && !format.eq_ignore_ascii_case("none"))
            .then(|| format.to_string());
        // The mux re-announces a program whenever its SIS table changes, so
        // one probe can hold `(1, None)` then `(1, "Rock")`. Collapse by
        // program number — the store's primary key is (frequency, program),
        // and a duplicate would fail the scan's import with a UNIQUE error,
        // throwing away every station the sweep found. A later real type
        // refines an unknown one; a later "None" never erases a type read.
        match out.iter_mut().find(|(program, _)| *program == p.program) {
            Some((_, existing)) if existing.is_none() => *existing = format,
            Some(_) => {}
            None => out.push((p.program, format)),
        }
    }
    out.sort_by_key(|(program, _)| *program);
    out
}

/// HD Radio probe: run nrsc5 against the carrier for HD_PROBE_SECS and read
/// its stderr (it logs everything there). 'Synchronized' = the IBOC sidebands
/// are locked (the carrier broadcasts HD); 'Station name:' carries the SIS
/// branding, which is often fresher than the analog RDS PS (94.5's RDS still
/// said "KOOL" after it became "BIG 94.5"). Sidebands sit ~20 dB under the
/// analog carrier, so a strong sweep score does NOT imply HD — only this
/// decoder can tell. None = no HD (or nrsc5 not installed — scans stay RDS-only).
pub fn probe_station_hd(frequency_khz: i64) -> Option<HdProbe> {
    let mut child = match tool_command("nrsc5")
        .args([
            "-g",
            "40",
            "-o",
            null_probe_output(),
            "-t",
            "raw",
            &format!("{}", frequency_khz as f64 / 1000.0),
            "0",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        // nrsc5 missing → HD probing unavailable; scans work as before.
        Err(_) => return None,
    };
    let Some(stderr) = child.stderr.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let reader = match std::thread::Builder::new()
        .name("hd-probe-read".into())
        .spawn(move || {
            let mut out = stderr;
            let mut buf = [0u8; 2048];
            let mut carry = String::new();
            loop {
                match out.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => carry.push_str(&String::from_utf8_lossy(&buf[..n])),
                }
                while let Some(pos) = carry.find('\n') {
                    let line: String = carry.drain(..=pos).collect();
                    if tx.send(line).is_err() {
                        return;
                    }
                }
            }
        }) {
        Ok(t) => t,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    let mut synced = false;
    let mut name: Option<String> = None;
    let mut programs: Vec<HdProgram> = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(HD_PROBE_SECS);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || CANCEL.load(Ordering::SeqCst) {
            break;
        }
        match rx.recv_timeout(remaining) {
            Ok(line) => {
                if line.contains("Synchronized") {
                    synced = true;
                    // Keep reading for the SIS name; sync alone costs ~2 s.
                }
                if let Some(pos) = line.find("Station name: ") {
                    name = Some(line[pos + "Station name: ".len()..].trim().to_string());
                }
                if let Some(program) = parse_hd_program_line(&line) {
                    // The mux repeats each program line per sync refresh.
                    if !programs.contains(&program) {
                        programs.push(program);
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    drop(rx);
    let _ = child.kill();
    let _ = child.wait();
    let _ = reader.join();
    if synced {
        programs.sort_by_key(|p| p.program);
        Some(HdProbe {
            synced: true,
            name,
            programs,
        })
    } else {
        // Distinguish "decisively no HD" (decoder ran, no sync) from "nrsc5
        // missing" (None): the caller only skips the hd column write for None.
        Some(HdProbe {
            synced: false,
            name: None,
            programs: Vec::new(),
        })
    }
}

/// Minimal JSON string-field extractor for redsea's NDJSON lines
/// ({"pi":"1234","ps":"KUPDFM",…}) — no streaming parser needed.
fn json_string_field(line: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let key_pos = line.find(&needle)?;
    let rest = &line[key_pos + needle.len()..];
    let colon = rest.find(':')?;
    let rest = &rest[colon + 1..];
    let start = rest.find('"')?;
    let rest = &rest[start + 1..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// Station-identity candidates on one redsea NDJSON line, best first:
/// the callsign, then the Program Service string, then the uncertain
/// callsign (redsea flags PI/callsign mismatches it hasn't settled —
/// live check: KALV 101.5 and KAUN 96.9 only ever emit the uncertain
/// form; still a far better scan label than a bare frequency). Blank/all-space PS
/// values never qualify (a candidate needs two-plus chars including an
/// alphanumeric); fragmentary PS values ("erschel:" → "erschel") do
/// enter the count but lose to the stable name's repetitions.
fn line_identities(line: &str) -> impl Iterator<Item = String> + use<'_> {
    ["callsign", "ps", "callsign_uncertain"]
        .into_iter()
        .filter_map(|key| {
            let value = json_string_field(line, key)?;
            let cleaned = value.trim().trim_end_matches([':', '-']).trim().to_string();
            let has_alnum = cleaned.chars().any(|c| c.is_ascii_alphanumeric());
            (cleaned.len() >= 2 && has_alnum).then_some(cleaned)
        })
}

/// Map a failed rtl_power run to an actionable message. The two everyday
/// causes read differently on stderr: the dongle held by another rtl_ tool
/// (usb_claim_interface error -6 / Device or resource busy) and no dongle
/// at all (No supported devices found).
fn sweep_error_message(stderr: &str) -> String {
    if stderr.contains("usb_claim_interface error -6") || stderr.contains("Device or resource busy")
    {
        return "the NESDR is busy — another rtl_ tool still holds it; stop other tuner sessions or kill stale rtl_fm/rtl_power processes".into();
    }
    if stderr.contains("No supported devices")
        || stderr.contains("Failed to open rtlsdr device")
        || stderr.contains("error -3")
    {
        return "no RTL-SDR dongle found — plug in the NESDR (if it is plugged in, check USB permissions: rtl udev rule or plugdev group)".into();
    }
    let tail: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if tail.is_empty() {
        "rtl_power sweep failed — no detail on stderr".into()
    } else {
        format!("rtl_power sweep failed: {}", tail.join(" | "))
    }
}

/// Run the whole scan synchronously (call from the job thread): sweep →
/// peaks → RDS probes → SQLite upsert. Errors abort the job with a message.
fn run_scan(store: &Store) -> Result<usize, String> {
    // A stray demod/ffmpeg (leftover from a crashed session, or a wedged
    // probe pair) holds the dongle and fails every sweep with
    // usb_claim_interface -6 — clear the path before opening it. The count
    // rides on the job status so the UI can tell the user what happened.
    let reaped = reap_stray_media_processes();
    if reaped > 0 {
        if let Some(job) = SCAN_JOB.lock().unwrap().as_mut() {
            job.reaped = reaped;
        }
    }
    let dir = std::env::temp_dir().join(format!("ota-radio-sweep-{}", now_ms()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create sweep dir: {e}"))?;
    let csv_path = dir.join("sweep.csv");

    // Syntax per rtl_power -h (rtl-sdr 0.6): range is lower:upper:bin_size
    // in Hz with a COLON separator, and the CSV path is a POSITIONAL
    // argument (no flag). Bin size is a ceiling — the device picks the real
    // width (parser reads it back from the CSV). 50 kHz bins cost nothing
    // (the parser grid-snaps) and halve the center-frequency error vs the
    // old 200 kHz request. -i 3 = one CSV row per 3 s of integration —
    // enough samples per cell for the percentile aggregation.
    let stderr_path = dir.join("rtl_power.err");
    let stderr_file = std::fs::File::create(&stderr_path)
        .map_err(|e| format!("cannot create sweep stderr file: {e}"))?;
    let mut child = tool_command("rtl_power")
        .args([
            "-f",
            &format!("{}:{}:{}", FM_LOW_KHZ * 1000, FM_HIGH_KHZ * 1000, 50_000),
            "-g",
            &SWEEP_GAIN_DB.to_string(),
            "-i",
            "3",
            "-e",
            &SWEEP_BUDGET_SECS.to_string(),
            csv_path.to_string_lossy().as_ref(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr_file))
        .spawn()
        .map_err(|e| format!("cannot run rtl_power (install the rtl-sdr package): {e}"))?;

    // Progress while rtl_power runs. Its CSV rows each cover the WHOLE band
    // (one row per -i seconds), so "cells scanned" cannot advance — elapsed
    // time against the -e budget is the honest metric, and the carriers
    // parsed out of the CSV as it grows prove the sweep is hearing the band.
    // Before this the status sat at 0/101 for the full 90 s and a scan looked
    // like it had silently died (bench 2026-10-16: the user's "radio appears
    // to try a scan").
    let sweep_started = Instant::now();
    loop {
        let elapsed = sweep_started.elapsed().as_secs();
        // A partial last line is fine: the parser skips it.
        let partial = std::fs::read_to_string(&csv_path).unwrap_or_default();
        let candidates = parse_sweep_peaks(&partial).len();
        if let Some(job) = SCAN_JOB.lock().unwrap().as_mut() {
            job.current_khz = 0; // no single position during a band pass
            job.done = elapsed.min(SWEEP_BUDGET_SECS) as usize;
            job.total = SWEEP_BUDGET_SECS as usize;
            job.found = candidates;
        }
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        // -e should end the sweep; this is the backstop so a wedged dongle
        // cannot leave the job "sweeping" forever.
        if elapsed > SWEEP_BUDGET_SECS + 20 {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    let status = child
        .wait()
        .map_err(|e| format!("rtl_power wait failed: {e}"))?;
    if !status.success() {
        let detail = std::fs::read_to_string(&stderr_path).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        return Err(sweep_error_message(&detail));
    }
    let csv = std::fs::read_to_string(&csv_path).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&dir);
    if CANCEL.load(Ordering::SeqCst) {
        set_scan_notice("Scan stopped — nothing was saved.".into());
        return Ok(0);
    }
    let peaks = parse_sweep_peaks(&csv);
    if peaks.is_empty() {
        // Say WHY the band came back empty. A quiet antenna and a wedged
        // dongle look identical in a station list, and the user cannot tell
        // which one to fix from "0 stations".
        set_scan_notice(zero_carrier_notice(&csv));
        return Ok(0);
    }

    // Naming phase: probe each peak for its RDS identity.
    if let Some(job) = SCAN_JOB.lock().unwrap().as_mut() {
        job.phase = "naming".into();
        job.total = peaks.len();
        job.done = 0;
    }
    let mut found = 0usize;
    // Prior hd flags: when nrsc5 is missing (probe returns None) a re-scan
    // must not wipe the flags a previous scan established.
    let prior_hd: std::collections::HashMap<i64, bool> = store
        .ota_radio_stations_list()
        .unwrap_or_default()
        .into_iter()
        .map(|s| (s.frequency_khz, s.hd))
        .collect();
    for peak in &peaks {
        if CANCEL.load(Ordering::SeqCst) {
            break;
        }
        if let Some(job) = SCAN_JOB.lock().unwrap().as_mut() {
            job.current_khz = peak.frequency_khz;
        }
        let name = probe_station_name(peak.frequency_khz);
        // HD probe (~9 s): sync + SIS name + the mux's whole program lineup
        // (one run lists every subchannel). nrsc5 missing → keep prior flag.
        let (hd, hd_name, hd_programs) = match probe_station_hd(peak.frequency_khz) {
            Some(probe) => (probe.synced, probe.name, probe.programs),
            None => (
                *prior_hd.get(&peak.frequency_khz).unwrap_or(&false),
                None,
                Vec::new(),
            ),
        };
        // Subchannels are stored per (frequency, program): HD2+ only — the
        // station row itself IS HD1 (with the analog fallback the player
        // already pins per frequency). A carrier with no programs clears any
        // rows a previous scan left behind.
        let subchannels = hd_subchannels_of(&hd_programs);
        store
            .ota_radio_hd_programs_replace(peak.frequency_khz, &subchannels)
            .map_err(|e| format!("cannot save HD subchannels: {e}"))?;
        // The digital SIS name wins over the analog RDS PS (they are often
        // fresher — 94.5's RDS still said "KOOL" after it became "BIG
        // 94.5"). A user rename still beats both: the store only lets a
        // scan replace a name that is NULL or still last scan's RDS string.
        let display = hd_name.clone().or_else(|| name.clone());
        let now = now_ms();
        store
            .ota_radio_stations_upsert(&[OtaRadioStation {
                frequency_khz: peak.frequency_khz,
                name: display,
                rds_ps: name,
                signal_score: peak.signal_score,
                hd,
                // Scan/refresh never invents a language; the COALESCE in the
                // upsert preserves a user-set one.
                lang: None,
                band: "fm".into(),
                created_at_ms: now,
                last_seen_at_ms: now,
            }])
            .map_err(|e| format!("cannot save scan results: {e}"))?;
        found += 1;
        if let Some(job) = SCAN_JOB.lock().unwrap().as_mut() {
            job.done += 1;
            job.found = found;
        }
    }
    // A frequency IS the station: drop saved fm rows this sweep no longer
    // saw (old-grid ghosts like a phantom 88.4 from the pre-percentile
    // parser). Canceled scans return earlier, so nothing is pruned then;
    // manual renames ride on frequencies and survive re-scan upserts.
    if !CANCEL.load(Ordering::SeqCst) {
        let seen: Vec<i64> = peaks.iter().map(|p| p.frequency_khz).collect();
        if let Ok(saved) = store.ota_radio_stations_list() {
            for st in saved {
                if st.band == "fm" && !seen.contains(&st.frequency_khz) {
                    let _ = store.ota_radio_station_delete(st.frequency_khz);
                }
            }
        }
    }
    Ok(found)
}

/// Try to begin a scan. Returns Err(reason) when one is already running;
/// on success the job runs on a background thread and progress is polled
/// via `radio_scan_status`.
pub fn begin_radio_scan(store: std::sync::Arc<Store>) -> Result<(), String> {
    let mut guard = SCAN_JOB.lock().unwrap();
    if guard
        .as_ref()
        .is_some_and(|j| j.phase == "sweeping" || j.phase == "naming")
    {
        return Err("a radio scan is already running".into());
    }
    *guard = Some(RadioScanJob {
        phase: "sweeping".into(),
        current_khz: FM_LOW_KHZ,
        done: 0,
        // Sweep progress counts SECONDS of the -e budget (the sweep covers
        // the whole band every row, so cells cannot advance); the naming
        // phase below replaces both with the candidate count it probes.
        total: SWEEP_BUDGET_SECS as usize,
        found: 0,
        reaped: 0,
        notice: None,
        error: None,
    });
    CANCEL.store(false, Ordering::SeqCst);
    std::thread::Builder::new()
        .name("ota-radio-scan".into())
        .spawn(move || {
            let outcome = run_scan(&store);
            if let Some(job) = SCAN_JOB.lock().unwrap().as_mut() {
                match outcome {
                    Ok(found) => {
                        job.phase = "done".into();
                        job.found = found;
                        job.current_khz = 0;
                    }
                    Err(err) => {
                        job.phase = "error".into();
                        job.error = Some(err);
                    }
                }
            }
        })
        .map_err(|e| format!("cannot spawn scan thread: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fm_band_covers_us_carriers() {
        let band = fm_band_frequencies_khz();
        assert_eq!(band.first(), Some(&87_900));
        assert_eq!(band.last(), Some(&107_900));
        assert_eq!(band.len(), 101);
    }

    #[test]
    fn sweep_parser_aggregates_cells_across_rows() {
        // Real-world semantics: a carrier shows up as sustained excess in
        // its 100 kHz cell across MANY rows (here: 50 kHz bins, bins 131+
        // 132 → cell 94500, 12 dB over the row median every row). A cell
        // that spikes in a single row (bin 260 → cell 100900) must NOT
        // become a station — that was the phantom-88.3 failure mode.
        let step_hz = 50_000f64;
        let low = 87_900_000f64;
        let mut rows: Vec<String> = Vec::new();
        for row in 0..6i64 {
            let mut line = format!(
                "2026-09-25, 10:{:02}:00, {}, {}, {}, 2560",
                10 + row,
                low,
                low + step_hz * 300.0,
                step_hz
            );
            for i in 0..300 {
                let db = if i == 131 || i == 132 {
                    18.0
                } else if i == 260 && row == 2 {
                    28.0 // one-row spike: phantom bait
                } else {
                    5.0 + ((i * 7 + row) % 4) as f64
                };
                line.push_str(&format!(", {db:.2}"));
            }
            rows.push(line);
        }
        let peaks = parse_sweep_peaks(&rows.join("\n"));
        assert_eq!(peaks.len(), 1, "sustained carrier only: {peaks:?}");
        assert_eq!(peaks[0].frequency_khz, 94_500);
        // 18.0 dB bins over the pattern's median of 7 → 11 dB excess → 92.
        assert_eq!(peaks[0].signal_score, 92, "11 dB excess maps to 92");
    }

    #[test]
    fn sweep_parser_ignores_flat_noise() {
        let step_hz = 157_031.25f64;
        let low = 87_900_000f64;
        let mut row = format!(
            "2026-09-24, 21:25:13, {}, {}, {}, 2560",
            low,
            low + step_hz * 128.0,
            step_hz
        );
        for i in 0..128 {
            row.push_str(&format!(", {:.2}", 5.0 + (i % 3) as f64));
        }
        assert!(parse_sweep_peaks(&row).is_empty());
    }

    /// Build one rtl_power CSV row: date, time, low, high, step, samples, then
    /// the bins (the shape the real tool writes).
    fn sweep_row(low_hz: f64, step_hz: f64, bins: &[f64]) -> String {
        let mut row = format!(
            "2026-10-16, 09:00:00, {}, {}, {}, 2560",
            low_hz,
            low_hz + step_hz * bins.len() as f64,
            step_hz
        );
        for db in bins {
            row.push_str(&format!(", {db:.2}"));
        }
        row
    }

    #[test]
    fn quiet_band_notice_quotes_the_best_signal_and_the_floor() {
        // The bench's real shape (2026-10-16): three flat rows with a single
        // cell 3.3 dB over the row median — dongle reading the band, antenna
        // feeding it nothing. Under the floor, so zero stations, and the
        // notice must say so in numbers the user can act on.
        let step = 100_000.0;
        let low = 87_900_000.0;
        let mut rows = Vec::new();
        for _ in 0..3 {
            let mut bins = vec![0.0; 201];
            bins[4] = 3.3; // center 88.35 MHz → rounds to the 88.4 carrier cell
            rows.push(sweep_row(low, step, &bins));
        }
        let csv = rows.join("\n");
        assert!(
            parse_sweep_peaks(&csv).is_empty(),
            "3.3 dB is under the 8 dB floor"
        );
        assert_eq!(sweep_row_count(&csv), 3);
        let (khz, db) = sweep_best_excess_db(&csv).expect("cells have enough rows");
        assert_eq!(khz, 88_400);
        assert!((db - 3.3).abs() < 0.05, "best excess is the bump: {db}");
        let notice = zero_carrier_notice(&csv);
        assert!(
            notice.contains("3.3 dB"),
            "quotes the real figure: {notice}"
        );
        assert!(notice.contains("88.4 MHz"), "names the cell: {notice}");
        assert!(notice.contains("needs 8 dB"), "quotes the floor: {notice}");
        assert!(notice.contains("antenna"), "points at the fix: {notice}");
    }

    #[test]
    fn single_row_sweep_reports_rows_without_a_best_cell() {
        // One row is below the cell sample floor: no "best signal" figure can
        // be trusted yet, so the notice falls back to the row count instead of
        // inventing one.
        let csv = sweep_row(87_900_000.0, 100_000.0, &[0.0; 201]);
        assert_eq!(sweep_row_count(&csv), 1);
        assert!(
            sweep_best_excess_db(&csv).is_none(),
            "one row is not evidence"
        );
        let notice = zero_carrier_notice(&csv);
        assert!(notice.contains("after 1 sweep row"), "{notice}");
        assert!(notice.contains("antenna"), "{notice}");
    }

    #[test]
    fn empty_sweep_blames_the_dongle_not_the_antenna() {
        // No spectrum rows at all is NOT a quiet band: rtl_power exited with
        // nothing written, which on the bench meant a wedged device. Sending
        // the user to the antenna there wastes their afternoon.
        let notice = zero_carrier_notice("");
        assert!(notice.contains("no spectrum data"), "{notice}");
        assert!(notice.contains("Replug"), "{notice}");
        assert!(!notice.contains("antenna feed"), "{notice}");
    }

    #[test]
    fn carrier_band_needs_no_notice() {
        // The same helper on a healthy band: the peaks that produce stations
        // also make the zero-carrier notice unreachable in run_scan.
        let step = 100_000.0;
        let low = 87_900_000.0;
        let mut rows = Vec::new();
        for _ in 0..4 {
            let mut bins = vec![0.0; 201];
            bins[65] = 22.0; // center 94.45 MHz → rounds to the 94.5 carrier cell
            rows.push(sweep_row(low, step, &bins));
        }
        let csv = rows.join("\n");
        let peaks = parse_sweep_peaks(&csv);
        assert_eq!(peaks.len(), 1, "one sustained carrier: {peaks:?}");
        assert_eq!(peaks[0].frequency_khz, 94_500);
    }

    /// rtl_power writes CRLF rows on Windows. The last bin of every row ends
    /// in `\r`; a parser that did not trim cells would drop it (or the whole
    /// row), shifting the carrier's median and losing the band-edge peak.
    #[test]
    fn sweep_csv_with_crlf_yields_the_same_peaks_as_lf() {
        let step = 100_000.0;
        let low = 87_900_000.0;
        let mut rows = Vec::new();
        for _ in 0..4 {
            let mut bins = vec![0.0; 201];
            bins[65] = 22.0;
            rows.push(sweep_row(low, step, &bins));
        }
        let lf = rows.join("\n");
        let crlf = format!("{}\r\n", rows.join("\r\n"));
        let lf_peaks = parse_sweep_peaks(&lf);
        let crlf_peaks = parse_sweep_peaks(&crlf);
        assert_eq!(crlf_peaks.len(), 1, "{crlf_peaks:?}");
        assert_eq!(crlf_peaks[0].frequency_khz, lf_peaks[0].frequency_khz);
        assert_eq!(crlf_peaks[0].signal_score, lf_peaks[0].signal_score);
        assert_eq!(sweep_row_count(&crlf), 4, "all four rows count");
        assert_eq!(sweep_best_excess_db(&crlf), sweep_best_excess_db(&lf));
    }

    #[test]
    fn json_field_extracts_ps() {
        assert_eq!(
            json_string_field("{\"pi\":\"2213\",\"ps\":\"KUPDFM\"}", "ps").as_deref(),
            Some("KUPDFM")
        );
        assert_eq!(json_string_field("{\"pi\":\"2213\"}", "ps"), None);
    }

    #[test]
    fn callsign_identity_beats_rare_ps() {
        // Mirrors the verified 94.5 MHz capture: 84 callsign lines (one per
        // synced group), one usable ps line, one all-spaces ps.
        let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        let callsign_only =
            r#"{"pi":"0x366F","callsign":"KOOL","group":"2A","tp":false,"prog_type":"No PTY"}"#;
        let with_ps =
            r#"{"pi":"0x366F","callsign":"KOOL","group":"0A","tp":false,"ps":"THE DUST"}"#;
        for _ in 0..40 {
            for candidate in line_identities(callsign_only) {
                *counts.entry(candidate).or_insert(0) += 1;
            }
        }
        for candidate in line_identities(with_ps) {
            *counts.entry(candidate).or_insert(0) += 1;
        }
        let winner = counts
            .into_iter()
            .max_by_key(|(name, n)| (*n, name.len()))
            .map(|(name, _)| name);
        assert_eq!(winner.as_deref(), Some("KOOL"));
    }

    #[test]
    fn line_identities_skips_blanks_keeps_fragments() {
        // Blank PS placeholders never become candidates.
        assert_eq!(
            line_identities(r#"{"ps":"        "}"#).collect::<Vec<_>>(),
            Vec::<String>::new()
        );
        // A PS fragment ("erschel:" before "Herschel" settled) still
        // enters the pool — it loses on count to the stable name.
        assert_eq!(
            line_identities(r#"{"ps":"erschel:"}"#).collect::<Vec<_>>(),
            vec!["erschel".to_string()]
        );
        // Both fields on one line come back callsign-first; the uncertain
        // form (KALV 101.5 never settles) still yields a candidate.
        let both: Vec<String> = line_identities(r#"{"callsign":"KOOL","ps":"THE DUST"}"#).collect();
        assert_eq!(both, vec!["KOOL".to_string(), "THE DUST".to_string()]);
        assert_eq!(
            line_identities(r#"{"pi":"0x1133","callsign_uncertain":"KALV","prog_type":"Top 40"}"#)
                .collect::<Vec<_>>(),
            vec!["KALV".to_string()]
        );
    }

    /// Live-hardware check (needs the NESDR attached; skipped by default):
    /// `cargo test --lib radio_ota -- --ignored`. Guards the original
    /// wedge — a silent carrier must return within the probe budget, not
    /// block forever — and the dongle classifier against the real device.
    /// Live-hardware end-to-end: the exact sweep run_scan performs (50 kHz
    /// bins, gain 10, 3 s integration) parsed by the REAL parser. On the
    /// Phoenix-metro dev box this must find the known carriers (91.5 KJZZ,
    /// 94.5 KOOL, 96.9 KAUN, 98.3 KKFR, 101.5 KALV, 103.5 KLNZ, …) on the
    /// 100 kHz grid with no adjacent-cell duplicates. Skipped by default:
    /// `cargo test --lib radio_ota -- --ignored -- --test-threads=1` needs
    /// ~90 s and the dongle — single-threaded is REQUIRED: a concurrent
    /// probe's rtl_test/RDS open contends with the sweep and corrupts rows.
    #[test]
    #[ignore = "needs the NESDR dongle attached and takes ~90 s"]
    fn live_sweep_finds_real_carriers() {
        assert_eq!(dongle_state(), DongleState::Present);
        let dir = std::env::temp_dir().join(format!("ota-live-sweep-test-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let csv_path = dir.join("sweep.csv");
        let status = Command::new("rtl_power")
            .args([
                "-f",
                &format!("{}:{}:50000", FM_LOW_KHZ * 1000, FM_HIGH_KHZ * 1000),
                "-g",
                &SWEEP_GAIN_DB.to_string(),
                "-i",
                "3",
                "-e",
                "80",
                csv_path.to_string_lossy().as_ref(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("rtl_power runs");
        assert!(status.success(), "sweep failed — dongle busy?");
        let csv = std::fs::read_to_string(&csv_path).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        let peaks = parse_sweep_peaks(&csv);
        assert!(
            peaks.len() >= 5,
            "expected the metro's known carriers, got: {peaks:?}"
        );
        for p in &peaks {
            assert_eq!(
                p.frequency_khz % 100,
                0,
                "every peak on the 100 kHz grid: {p:?}"
            );
        }
        for w in peaks.windows(2) {
            assert!(
                w[1].frequency_khz - w[0].frequency_khz > 100,
                "no adjacent-cell duplicates: {peaks:?}"
            );
        }
        // The strongest peak must decode a callsign (it did for every
        // carrier we hand-verified).
        let strongest = peaks
            .iter()
            .max_by_key(|p| p.signal_score)
            .expect("non-empty");
        let name = probe_station_name(strongest.frequency_khz);
        assert!(
            name.is_some(),
            "strongest peak {} should identify via RDS",
            strongest.frequency_khz
        );
    }

    #[test]
    #[ignore = "needs the NESDR dongle attached"]
    fn live_hd_probe_finds_real_hd_carrier() {
        match dongle_state() {
            DongleState::Present => {}
            other => panic!("dongle should be present for the live test, got {other:?}"),
        }
        // 94.5 carries a solid HD1 (bench-verified: BIG 94.5, MER 3–4 dB at
        // gain 40 — if this fails here, check the antenna first).
        let probe =
            probe_station_hd(94_500).expect("probe_station_hd must run when nrsc5 is installed");
        assert!(
            probe.synced,
            "94.5 should lock its IBOC sidebands on the bench"
        );
        assert_eq!(probe.name.as_deref(), Some("BIG 94.5"));
        // The mux reports its whole lineup in the same run: BIG 94.5 carries
        // HD1 (Classic Rock), HD2 (Rock) and HD3 (Foreign Language).
        assert_eq!(probe.programs.first().map(|p| p.program), Some(0));
        assert!(
            probe.programs.iter().any(|p| p.program == 1),
            "HD2 should be advertised: {:?}",
            probe.programs
        );
    }

    /// nrsc5's per-program line is the ONLY place the subchannel lineup
    /// appears; the sibling `Audio service N:` line (selected program's
    /// codec) must never be mistaken for one.
    #[test]
    fn hd_program_lines_parse_and_service_lines_do_not() {
        assert_eq!(
            parse_hd_program_line(
                "20:00:07 Audio program 2: public, type: Foreign Language, sound experience 0"
            ),
            Some(HdProgram {
                program: 2,
                format: "Foreign Language".into()
            })
        );
        assert_eq!(
            parse_hd_program_line(
                "Audio program 0: public, type: Classic Rock, sound experience 0"
            ),
            Some(HdProgram {
                program: 0,
                format: "Classic Rock".into()
            })
        );
        assert_eq!(
            parse_hd_program_line(
                "20:00:08 Audio service 1: public, type: Rock, codec: 0, blend: 0, gain: 0 dB"
            ),
            None
        );
        assert_eq!(parse_hd_program_line("Synchronized"), None);
        assert_eq!(
            parse_hd_program_line("Audio program x: public, type: Rock"),
            None
        );
        assert_eq!(
            parse_hd_program_line("Audio program 1: public, sound experience 0"),
            None
        );
    }

    /// nrsc5 on Windows writes CRLF stderr. The reader splits on '\n', so a
    /// line keeps its `\r`; the format must still come back clean (otherwise
    /// the row label renders `Rock\r` inside the parentheses).
    #[test]
    fn hd_program_line_survives_crlf() {
        assert_eq!(
            parse_hd_program_line("Audio program 1: public, type: Rock, sound experience 0\r"),
            Some(HdProgram {
                program: 1,
                format: "Rock".into()
            })
        );
        let programs = vec![
            HdProgram {
                program: 0,
                format: "Classic Rock\r".into(),
            },
            HdProgram {
                program: 1,
                format: "Rock\r".into(),
            },
        ];
        assert_eq!(
            hd_subchannels_of(&programs),
            vec![(1, Some("Rock".to_string()))],
            "HD1 stays the station row and the trailing CR is stripped"
        );
    }

    /// The HD probe passes nrsc5 a discard file. Windows has no /dev/null
    /// (nrsc5 validates -o before opening the dongle), so a literal
    /// "/dev/null" failed every Windows HD probe before tuning began — the
    /// scan then reported no HD on carriers that were broadcasting it.
    #[test]
    fn hd_probe_output_is_the_platform_null_device() {
        if cfg!(windows) {
            assert_eq!(null_probe_output(), "NUL");
        } else {
            assert_eq!(null_probe_output(), "/dev/null");
        }
    }

    /// HD1 is the station row; HD2+ become their own rows. A program type the
    /// mux leaves unspecified ("None", blank) must not become a literal
    /// "(None)" suffix in the label.
    #[test]
    fn subchannel_rows_skip_hd1_and_unspecified_formats() {
        let programs = vec![
            HdProgram {
                program: 0,
                format: "Classic Rock".into(),
            },
            HdProgram {
                program: 1,
                format: "Rock".into(),
            },
            HdProgram {
                program: 2,
                format: "None".into(),
            },
            HdProgram {
                program: 3,
                format: "  ".into(),
            },
        ];
        assert_eq!(
            hd_subchannels_of(&programs),
            vec![(1, Some("Rock".into())), (2, None), (3, None)]
        );
    }

    /// One probe can see a program twice: nrsc5 re-announces a mux's lineup
    /// when its SIS table changes, so the first read may be `(1, None)` and
    /// the next `(1, "Rock")`. The row mapping MUST collapse by program —
    /// the store's key is (frequency, program), and a duplicate would fail
    /// the whole scan import with a UNIQUE constraint error after the sweep
    /// already spent minutes on air.
    #[test]
    fn subchannel_rows_collapse_repeated_program_numbers() {
        let programs = vec![
            HdProgram {
                program: 1,
                format: "None".into(),
            },
            HdProgram {
                program: 1,
                format: "Rock".into(),
            },
            HdProgram {
                program: 2,
                format: "News".into(),
            },
            HdProgram {
                program: 2,
                format: "News".into(),
            },
            // A refined read never regresses: known type stays.
            HdProgram {
                program: 2,
                format: "None".into(),
            },
        ];
        assert_eq!(
            hd_subchannels_of(&programs),
            vec![(1, Some("Rock".into())), (2, Some("News".into()))],
            "one row per program, best-known type, sorted by program"
        );
    }

    #[test]
    #[ignore = "needs the NESDR dongle attached"]
    fn live_probe_returns_within_budget() {
        match dongle_state() {
            DongleState::Present => {}
            other => panic!("dongle should be present for the live test, got {other:?}"),
        }
        // 94500 decoded KOOL on the dev box; any frequency is fine for the
        // no-hang guarantee, but a real carrier exercises the parse path.
        let started = Instant::now();
        let _name = probe_station_name(94_500);
        let elapsed = started.elapsed();
        assert!(
            elapsed <= Duration::from_secs(RDS_PROBE_SECS + 5),
            "probe must return within its budget, took {elapsed:?}"
        );
    }

    /// Wire-contract pin: the serialized station keys must match the TS
    /// interface (OtaRadioStation in native-media.service.ts) exactly. The
    /// real scan once shipped snake_case here while the UI read camelCase —
    /// every station rendered NaN and tuning sent `frequencyKhz: undefined`.
    #[test]
    fn station_serializes_camel_case_for_the_ui() {
        let json = serde_json::to_value(OtaRadioStation {
            frequency_khz: 94_500,
            name: Some("KOOL".into()),
            rds_ps: Some("THE DUST".into()),
            signal_score: 88,
            hd: false,
            lang: Some("translate".into()),
            band: "fm".into(),
            created_at_ms: 1,
            last_seen_at_ms: 2,
        })
        .expect("station serializes");
        for key in [
            "frequencyKhz",
            "name",
            "rdsPs",
            "signalScore",
            "band",
            "createdAtMs",
            "lastSeenAtMs",
        ] {
            assert!(json.get(key).is_some(), "missing wire key '{key}': {json}");
        }
        assert!(
            json.get("frequency_khz").is_none(),
            "no snake_case at the wire"
        );
    }

    #[test]
    fn sweep_error_maps_busy_and_missing() {
        let busy =
            sweep_error_message("usb_claim_interface error -6\nFailed to open rtlsdr device #0.");
        assert!(
            busy.contains("busy"),
            "EBUSY maps to the busy message: {busy}"
        );
        assert!(sweep_error_message("No supported devices found.").contains("no RTL-SDR"));
        assert!(
            sweep_error_message("weird failure").starts_with("rtl_power sweep failed:"),
            "unknown stderr falls through to the tail"
        );
    }
}
