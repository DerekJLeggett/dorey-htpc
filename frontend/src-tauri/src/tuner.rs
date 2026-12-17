//! Tuner scanning + ATSC tuning data for the desktop shell (the jar's
//! TunerScanService / RecordingScheduler OTA paths, ported).
//!
//! `dvbv5-scan` sweeps an ATSC frequency list and writes a channels.conf —
//! one block per found service, carrying the PIDs zap needs to tune it:
//!
//!   [KTVW-DT]
//!   \tVCHANNEL = 33.1
//!   \tSERVICE_ID = 1
//!   \tVIDEO_PID = 49
//!   \tAUDIO_PID = 52 53
//!   \tFREQUENCY = 587000000
//!   \tMODULATION = VSB/8
//!   \tDELIVERY_SYSTEM = ATSC
//!
//! Parsed rows land in the shell's SQLite `scanned_channels` table; the
//! station-mapping workflow (`station_mapping_put`) references them by id.
//! IDs are deterministic — `rf<channel>-program<service_id>` — so re-scans
//! upsert instead of duplicating.

use crate::store::{ScannedChannelRow, Store};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The dvb-apps ATSC frequency list shipped by v4l-utils (same default the
/// jar's UI pre-filled). Present on every distro with dvb tools installed.
pub const DEFAULT_SCAN_FILE: &str = "/usr/share/dvb/atsc/us-ATSC-center-frequencies-8VSB";

/// Upper bound for a full sweep — a locked tuner takes ~1-2 min for the US
/// center-frequency list; anything longer means the hardware is wedged.
const SCAN_TIMEOUT: Duration = Duration::from_secs(600);

/// Tuners present on the host: /dev/dvb/adapterN directories that have a
/// demux0 node (the same usability rule the live pipeline applies).
pub fn list_tuners() -> Vec<String> {
    let mut found = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/dev/dvb") {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy().to_string();
            if let Some(num) = name.strip_prefix("adapter") {
                if num.parse::<u32>().is_ok()
                    && Path::new(&format!("/dev/dvb/{name}/demux0")).exists()
                {
                    found.push(name);
                }
            }
        }
    }
    found.sort();
    found
}

/// Extract the sweep frequencies (Hz) from a dvb-apps scan file: every
/// `[CHANNEL]` block's FREQUENCY line, in file order. Other keys (VSB/8,
/// INVERSION) are fixed for ATSC and ignored.
pub fn scan_file_frequencies(content: &str) -> Vec<i64> {
    let mut freqs = Vec::new();
    let mut in_block = false;
    for line in content.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_block = true;
            continue;
        }
        if in_block {
            if let Some(rest) = line.strip_prefix("FREQUENCY") {
                let rest = rest.trim_start_matches(|c: char| c == '=' || c.is_whitespace());
                if let Ok(hz) = rest.trim().parse::<i64>() {
                    freqs.push(hz);
                }
            } else if line.is_empty() {
                in_block = false;
            }
        }
    }
    freqs
}

/// ATSC RF channel center frequency (Hz). Single source of truth for the
/// live pipeline, the native scanner, and `rf_from_frequency`. US bands:
/// ch2–4 step 6 MHz from 57, ch5/6 jump to 79/85 (the 72–76 MHz slot is
/// FM/radio, not TV), ch7–13 step 6 MHz from 177, ch14–69 from 473.
pub fn atsc_center_frequency_hz(rf: i32) -> Option<i64> {
    match rf {
        2..=4 => Some(57_000_000 + (rf - 2) as i64 * 6_000_000),
        5 => Some(79_000_000),
        6 => Some(85_000_000),
        7..=13 => Some(177_000_000 + (rf - 7) as i64 * 6_000_000),
        14..=69 => Some(473_000_000 + (rf - 14) as i64 * 6_000_000),
        _ => None,
    }
}

/// ATSC rf channel for a center frequency: nearest band center within the
/// 6 MHz slot (±2.9 MHz — the 3.5 MHz gap between ch4/ch5 and ch6/ch7
/// rejects stray values). Inverse of `atsc_center_frequency_hz`.
pub fn rf_from_frequency(hz: i64) -> Option<i32> {
    for rf in 2..=69i32 {
        let center = atsc_center_frequency_hz(rf)?;
        if (hz - center).abs() <= 2_900_000 {
            return Some(rf);
        }
    }
    None
}

/// One parsed service from a channels.conf block.
struct ParsedService {
    service_name: String,
    vchannel: Option<String>,
    service_id: Option<u32>,
    frequency_hz: Option<i64>,
    /// The service's full raw block (`[name]` + every key = value line,
    /// each line whitespace-stripped). `cached_service` writes this back
    /// out as the per-service config — PID entries must survive, or zap
    /// demuxes nothing for ffmpeg.
    raw_block: String,
}

/// Parse every block of a channels.conf. Section names keep dvbv5-scan's
/// trailing-space padding (byte-exact matching matters to zap); callers
/// trim for display only.
fn parse_services(content: &str) -> Vec<ParsedService> {
    let mut services: Vec<ParsedService> = Vec::new();
    let mut name: Option<String> = None;
    let mut vchannel: Option<String> = None;
    let mut service_id: Option<u32> = None;
    let mut frequency: Option<i64> = None;
    let mut raw: Vec<String> = Vec::new();
    let flush = |name: &mut Option<String>,
                 vchannel: &mut Option<String>,
                 service_id: &mut Option<u32>,
                 frequency: &mut Option<i64>,
                 raw: &mut Vec<String>,
                 services: &mut Vec<ParsedService>| {
        if let Some(n) = name.take() {
            services.push(ParsedService {
                service_name: n,
                vchannel: vchannel.take(),
                service_id: *service_id,
                frequency_hz: *frequency,
                raw_block: raw.join("\n"),
            });
        }
        *service_id = None;
        *frequency = None;
        raw.clear();
    };
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            flush(
                &mut name,
                &mut vchannel,
                &mut service_id,
                &mut frequency,
                &mut raw,
                &mut services,
            );
            name = Some(trimmed[1..trimmed.len() - 1].to_string());
            raw.push(trimmed.to_string());
            continue;
        }
        if trimmed.is_empty() || !trimmed.contains('=') {
            continue;
        }
        raw.push(trimmed.to_string());
        // Unreachable None ('=' checked above), but skip defensively rather
        // than unwrap() in a parser that guides from many providers hit.
        let Some((key, value)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        match key {
            "VCHANNEL" => vchannel = Some(value.to_string()),
            "SERVICE_ID" => service_id = value.parse::<u32>().ok(),
            "FREQUENCY" => frequency = value.parse::<i64>().ok(),
            _ => {}
        }
    }
    flush(
        &mut name,
        &mut vchannel,
        &mut service_id,
        &mut frequency,
        &mut raw,
        &mut services,
    );
    services
}

/// Parse a channels.conf into store rows. Only services with a SERVICE_ID
/// are usable (zap filters by it), so anything else is skipped. Blocks
/// without FREQUENCY inherit the last seen frequency — some scan outputs
/// split one transport's services across adjacent blocks.
pub fn parse_channels_conf(
    content: &str,
    adapter: &str,
    scanned_at_ms: i64,
) -> Vec<ScannedChannelRow> {
    let mut rows = Vec::new();
    let mut last_frequency: Option<i64> = None;
    for svc in parse_services(content) {
        let Some(service_id) = svc.service_id else {
            continue;
        };
        let frequency_hz = match svc.frequency_hz.or(last_frequency) {
            Some(f) => f,
            None => continue,
        };
        last_frequency = Some(frequency_hz);
        let Some(rf) = rf_from_frequency(frequency_hz) else {
            continue;
        };
        rows.push(ScannedChannelRow {
            id: format!("rf{rf}-program{service_id}"),
            rf_channel: rf,
            frequency_hz,
            service_id: service_id as i64,
            vchannel: svc.vchannel,
            service_name: Some(svc.service_name.trim().to_string()).filter(|s| !s.is_empty()),
            adapter: adapter.to_string(),
            scanned_at_ms,
        });
    }
    rows
}

pub struct ScanResult {
    pub success: bool,
    pub error: Option<String>,
    pub output_tail: String,
    pub imported: usize,
    pub output_file: Option<String>,
    pub channels: Vec<ScannedChannelRow>,
}

/// Run `dvbv5-scan` over a scan file, import the result, and keep the raw
/// channels.conf for the live pipeline / debugging. Synchronous — a full
/// sweep takes a couple of minutes; the webview call simply awaits it.
pub fn run_dvbv5_scan(
    store: &Store,
    scan_file: &str,
    adapter: u32,
    replace_existing: bool,
) -> ScanResult {
    let mut result = run_dvbv5_scan_inner(store, scan_file, adapter, replace_existing);
    if !result.success && result.error.is_none() {
        result.error = Some("dvbv5-scan failed".into());
    }
    result
}

fn run_dvbv5_scan_inner(
    store: &Store,
    scan_file: &str,
    adapter: u32,
    replace_existing: bool,
) -> ScanResult {
    if !Path::new(scan_file).exists() {
        return ScanResult {
            success: false,
            error: Some(format!(
                "scan file not found: {scan_file} (dvb-apps data missing? install dvb-tools / dvb-apps)"
            )),
            output_tail: String::new(),
            imported: 0,
            output_file: None,
            channels: Vec::new(),
        };
    }
    // Pre-flight: a scan file with no [CHANNEL] frequency blocks would sweep
    // nothing and waste minutes failing per-frequency.
    let frequency_count = std::fs::read_to_string(scan_file)
        .map(|c| scan_file_frequencies(&c).len())
        .unwrap_or(0);
    if frequency_count == 0 {
        return ScanResult {
            success: false,
            error: Some(format!(
                "scan file {scan_file} carries no [CHANNEL] frequency blocks — not a usable dvb-apps scan file"
            )),
            output_tail: String::new(),
            imported: 0,
            output_file: None,
            channels: Vec::new(),
        };
    }
    if !Path::new(&format!("/dev/dvb/adapter{adapter}/demux0")).exists() {
        return ScanResult {
            success: false,
            error: Some(format!(
                "no usable tuner at /dev/dvb/adapter{adapter}/demux0 — found: {:?}",
                list_tuners()
            )),
            output_tail: String::new(),
            imported: 0,
            output_file: None,
            channels: Vec::new(),
        };
    }

    let tmp = std::env::temp_dir().join(format!("thedorey-scan-{}", now_ms()));
    if std::fs::create_dir_all(&tmp).is_err() {
        return ScanResult {
            success: false,
            error: Some("cannot create scan temp dir".into()),
            output_tail: String::new(),
            imported: 0,
            output_file: None,
            channels: Vec::new(),
        };
    }
    let output = tmp.join("channels.conf");

    let mut child = match Command::new("dvbv5-scan")
        .args([
            "-a",
            &adapter.to_string(),
            "-f",
            "0",
            "-o",
            output.to_string_lossy().as_ref(),
            scan_file,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp);
            return ScanResult {
                success: false,
                error: Some(format!(
                    "failed to start dvbv5-scan (is dvb-tools installed?): {e}"
                )),
                output_tail: String::new(),
                imported: 0,
                output_file: None,
                channels: Vec::new(),
            };
        }
    };

    // Drain stdout on a side thread so the scanner never blocks on a full
    // pipe; keep a bounded tail for error reporting via the shared buffer.
    let tail_buf: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let mut output_tail = String::new();
    if let Some(stdout) = child.stdout.take() {
        let buf = Arc::clone(&tail_buf);
        std::thread::Builder::new()
            .name("tuner-scan-log".into())
            .spawn(move || {
                use std::io::Read;
                let mut reader = stdout;
                let mut tail = String::new();
                let mut chunk = [0u8; 4096];
                loop {
                    match reader.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            tail.push_str(&String::from_utf8_lossy(&chunk[..n]));
                            if tail.len() > 8_000 {
                                let cut = tail.len() - 4_000;
                                let boundary = tail[cut..]
                                    .find('\n')
                                    .map(|i| cut + i + 1)
                                    .unwrap_or(tail.len());
                                tail = tail[boundary..].to_string();
                            }
                            if let Ok(mut b) = buf.lock() {
                                *b = tail.clone();
                            }
                        }
                    }
                }
            })
            .ok();
    }

    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if started.elapsed() > SCAN_TIMEOUT {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(_) => break None,
        }
    };

    if let Ok(b) = tail_buf.lock() {
        output_tail = b.clone();
    }

    let ok = !timed_out && status.map(|s| s.success()).unwrap_or(false);
    let content = std::fs::read_to_string(&output).unwrap_or_default();
    let scanned_at_ms = now_ms();
    let rows = parse_channels_conf(&content, &adapter.to_string(), scanned_at_ms);

    if !ok {
        let _ = std::fs::remove_dir_all(&tmp);
        return ScanResult {
            success: false,
            error: Some(if timed_out {
                "dvbv5-scan timed out — check the antenna connection".into()
            } else {
                "dvbv5-scan failed — check the tuner and antenna".into()
            }),
            output_tail,
            imported: 0,
            output_file: None,
            channels: Vec::new(),
        };
    }

    // Import: replace wipes and inserts; append upserts per row (deterministic
    // ids make re-scans converge rather than duplicate). The raw channels.conf
    // is cached for the live/recording pipelines — it carries the byte-exact
    // service names and PIDs zap needs.
    let imported = if replace_existing {
        store.scanned_channels_replace(&rows)
    } else {
        store.scanned_channels_upsert(&rows)
    };
    let _ = cache_path().map(|p| std::fs::copy(&output, &p));

    ScanResult {
        success: true,
        error: None,
        output_tail,
        imported: imported.unwrap_or(rows.len()),
        output_file: Some(output.to_string_lossy().to_string()),
        channels: rows,
    }
}

/// Cache of the latest successful scan's channels.conf, under the app data
/// dir next to the database (`thedorey.db`'s dir). Works without an
/// AppHandle by reading the process-global store path set at setup.
static CACHE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Called from lib.rs setup once the app data dir is known. Also used by
/// tests to point the cache at a temp dir (see dvr.rs ota-target tests).
pub fn set_cache_dir(dir: PathBuf) {
    if let Ok(mut d) = CACHE_DIR.lock() {
        *d = Some(dir);
    }
}

fn cache_path() -> Option<PathBuf> {
    let guard = CACHE_DIR.lock().ok()?;
    (*guard).clone().map(|dir| dir.join("channels.conf"))
}

/// Public alias for the native scanner: it regenerates the cached
/// channels.conf after a scan so the zap fallback keeps byte-exact names.
pub fn cache_channels_conf_path() -> Option<PathBuf> {
    cache_path()
}

/// Look up a service in the cached channels.conf: returns the raw section
/// name (byte-exact for zap) plus a per-service config file. The per-service
/// file matters when one transport carries several services — zap filters
/// demuxed output by the entry it tunes.
///
/// The per-service file is the service's **full raw section** from the scan
/// output (whitespace-stripped per line — zap's config parser is stricter
/// than its own scan output and rejects padded values). Synthesizing a
/// minimal block (name/frequency/modulation/service-id only) is NOT enough:
/// without VIDEO_PID/AUDIO_PID, zap tunes the frontend but demuxes nothing
/// and ffmpeg fails with "Output file does not contain any stream".
pub fn cached_service(rf: i32, program: u32) -> Option<(String, PathBuf)> {
    let cache = cache_path()?;
    let content = std::fs::read_to_string(&cache).ok()?;
    let services = parse_services(&content);
    for svc in services {
        if svc.service_id == Some(program) {
            if let Some(freq) = svc.frequency_hz {
                if rf_from_frequency(freq) == Some(rf) {
                    let path = cache.with_extension(format!("rf{rf}-p{program}.conf"));
                    let _ = std::fs::write(&path, format!("{}\n", svc.raw_block));
                    return Some((svc.service_name.clone(), path));
                }
            }
            return Some((svc.service_name.clone(), cache.clone()));
        }
    }
    None
}

use std::sync::{Arc, Mutex};

fn now_ms() -> i64 {
    crate::store::now_ms()
}

/// Bytes a process has read so far (from /proc/<pid>/io rchar). The DVB dvr
/// device delivers demuxed TS via read(), so this grows as zap consumes
/// tuner data — the signal the DVR startup probe waits for. Returns 0 when
/// unavailable (process gone, /proc not mounted).
pub fn process_read_bytes(pid: u32) -> u64 {
    let content = std::fs::read_to_string(format!("/proc/{pid}/io")).unwrap_or_default();
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("rchar:") {
            return rest.trim().parse().unwrap_or(0);
        }
    }
    0
}

/// Paths worth offering when the default scan file is missing.
pub fn available_scan_files() -> Vec<PathBuf> {
    let mut found = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/usr/share/dvb/atsc") {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().map(|e| e == "conf").unwrap_or(false)
                || path
                    .file_name()
                    .map(|n| n.to_string_lossy().contains("ATSC"))
                    .unwrap_or(false)
            {
                found.push(path);
            }
        }
    }
    found.sort();
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_file_frequencies_extracts_blocks() {
        let content = "[CHANNEL]\n\tDELIVERY_SYSTEM = ATSC\n\tFREQUENCY = 57028615\n\tMODULATION = VSB/8\n\tINVERSION = AUTO\n\n[CHANNEL]\n\tDELIVERY_SYSTEM = ATSC\n\tFREQUENCY = 63028615\n\tMODULATION = VSB/8\n\tINVERSION = AUTO\n";
        assert_eq!(scan_file_frequencies(content), vec![57_028_615, 63_028_615]);
        assert!(scan_file_frequencies("no blocks here").is_empty());
    }

    #[test]
    fn rf_round_trips_atsc_channels() {
        assert_eq!(rf_from_frequency(57_000_000), Some(2));
        assert_eq!(rf_from_frequency(177_000_000), Some(7));
        assert_eq!(rf_from_frequency(473_000_000), Some(14));
        assert_eq!(rf_from_frequency(587_000_000), Some(33));
        assert_eq!(rf_from_frequency(803_000_000), Some(69));
        // Band gaps and out-of-band values are rejected.
        assert_eq!(rf_from_frequency(100_000_000), None);
        assert_eq!(rf_from_frequency(450_000_000), None);
        assert_eq!(rf_from_frequency(900_000_000), None);
    }

    #[test]
    fn channels_conf_parses_padded_names_and_pids() {
        let content = "[KTVW-DT]\n\tVCHANNEL = 33.1\n\tSERVICE_ID = 1\n\tVIDEO_PID = 49\n\tAUDIO_PID = 52 53\n\tFREQUENCY = 587000000\n\tMODULATION = VSB/8\n\n[KFPH-HD]\n\tVCHANNEL = 33.2\n\tSERVICE_ID = 2\n\tVIDEO_PID = 65\n\tFREQUENCY = 587000000\n\n[HSN    ]\n\tSERVICE_ID = 3\n\tFREQUENCY = 587000000\n";
        let rows = parse_channels_conf(content, "0", 1_000);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].id, "rf33-program1");
        assert_eq!(rows[0].rf_channel, 33);
        assert_eq!(rows[0].vchannel.as_deref(), Some("33.1"));
        assert_eq!(rows[0].service_name.as_deref(), Some("KTVW-DT"));
        // Same-transport blocks inherit the frequency.
        assert_eq!(rows[1].frequency_hz, 587_000_000);
        assert_eq!(rows[2].service_name.as_deref(), Some("HSN"));
        assert_eq!(rows[2].adapter, "0");
    }

    #[test]
    fn channels_conf_skips_unusable_blocks() {
        // No SERVICE_ID (zap cannot use it) and no parseable frequency.
        let content = "[BareEntry]\n\tVIDEO_PID = 49\n\n[WrongBand]\n\tSERVICE_ID = 9\n\tFREQUENCY = 100000000\n";
        let rows = parse_channels_conf(content, "0", 0);
        assert!(rows.is_empty());
    }
}
