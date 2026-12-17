//! Native in-process DVB tuning (Linux kernel DVB API via libc ioctls).
//!
//! The live/recording pipelines historically spawned `dvbv5-scan` +
//! `dvbv5-zap` (libdvbv5 C binaries): a subprocess fan-out with FIFO
//! plumbing, blind settle sleeps (media.rs waited 4 s per adapter before
//! probing) and byte-exact channels.conf matching. This module does what
//! those tools do under the hood — talk to the kernel DVB devices directly:
//!
//!   1. `frontend0` — `FE_SET_PROPERTY` (frequency/modulation/system),
//!      then poll `FE_READ_STATUS` until `FE_HAS_LOCK` (a real signal,
//!      ~100–500 ms on a healthy ATSC front end) instead of a fixed sleep.
//!   2. `demux0` — a section filter on PID 0 reads the PAT to find the
//!      program's PMT PID; a second filter reads the PMT for the stream
//!      PIDs. This replaces the whole scan step for a single service.
//!   3. `demux0` — PES filters (TS_TAP + IMMEDIATE_START) on PAT/PMT and
//!      the program's stream PIDs route the TS into `dvr0`, which ffmpeg
//!      reads directly — no FIFO, no zap process. One demux fd per tapped
//!      PID: a demux fd holds a single filter, so reusing one fd for all
//!      taps would leave only the last PID routed.
//!
//! The ioctl request numbers and struct layouts below are the frozen
//! Linux DVB uapi, verified against this host's `/usr/include/linux/dvb`
//! headers via a C sizeof/offsetof probe:
//!   FE_READ_STATUS=0x80046f45  FE_SET_PROPERTY=0x40106f52
//!   DMX_SET_PES_FILTER=0x40146f2c  DMX_START=0x6f29
//!   DMX_SET_FILTER=0x403c6f2b (60-byte dmx_sct_filter_params:
//!     pid@0, dmx_filter{filter,mask,mode 16 each}@2, timeout@52, flags@56)
//!   DMX_SET_BUFFER_SIZE=0x40046f2d (_IOW('o', 45, u32))
//!   dtv_property = 76 bytes packed (cmd@0, union@16, result@72)
//!   dtv_properties = 16 (num@0, props ptr@8)
//! These are identical across the Linux arches this app ships for
//! (x86_64 / aarch64).
//!
//! ATSC-only today (VSB terrestrial + QAM cable), matching the app's
//! `atsc://` URLs; DVB-T/S would add delivery-system parameters.

use std::collections::HashSet;
use std::ffi::CString;
use std::os::fd::RawFd;
use std::time::{Duration, Instant};

// ---- Frozen Linux DVB uapi constants (verified against host headers) ------

const FE_READ_STATUS: u64 = 0x8004_6f45;
const FE_SET_PROPERTY: u64 = 0x4010_6f52;
const DMX_SET_PES_FILTER: u64 = 0x4014_6f2c;
const DMX_START: u64 = 0x6f29;
const DMX_SET_FILTER: u64 = 0x403c_6f2b;

const DTV_TUNE: u32 = 1;
const DTV_CLEAR: u32 = 2;
const DTV_FREQUENCY: u32 = 3;
const DTV_MODULATION: u32 = 4;
const DTV_DELIVERY_SYSTEM: u32 = 17;

/// fe_delivery_system: SYS_DVBC_ANNEX_B=2 (US cable), SYS_ATSC=11.
const SYS_DVBC_ANNEX_B: u32 = 2;
const SYS_ATSC: u32 = 11;

/// fe_modulation: VSB_8=7 (terrestrial), QAM_256=5 / QAM_AUTO=6 (cable).
const VSB_8: u32 = 7;
const QAM_AUTO: u32 = 6;

/// fe_status bits: FE_HAS_LOCK=0x10, FE_TIMEDOUT=0x20.
const FE_HAS_LOCK: u32 = 16;
const FE_TIMEDOUT: u32 = 32;

/// dmx_output: DMX_OUT_TS_TAP=2 (route to dvr0); dmx_input: FRONTEND=0;
/// dmx_ts_pes: OTHER=20 (everything on the PID).
const DMX_OUT_TS_TAP: u32 = 2;
const DMX_IN_FRONTEND: u32 = 0;
const DMX_PES_OTHER: u32 = 20;
const DMX_IMMEDIATE_START: u32 = 4;

/// Section filters CRC-check PAT/PMT (CRC-32 protected MPEG sections), so
/// the kernel only delivers whole valid sections.
const DMX_CHECK_CRC: u32 = 1;
/// DMX_SET_FILTER only CONFIGURES a filter — without this flag the filter
/// never starts and reads return 0 forever (bench-verified: lock in 250 ms,
/// zero PAT bytes until IMMEDIATE_START was set).
const DMX_IMMEDIATE_START_FLAG: u32 = 4;

/// DMX_SET_BUFFER_SIZE: grow a demux/dvr ring buffer (u32 bytes). dvbv5-zap
/// grows dvr0's ring to ~6 MB this way ("dvb_dev_set_bufsize: buffer set to
/// 6160384") — the default ~64 KB ring overflows on any reader stall, and
/// ffmpeg then exits with EOVERFLOW mid-watch (bench-verified).
const DMX_SET_BUFFER_SIZE: u64 = 0x40046f2d; // _IOW('o', 45, u32)

// ---- Raw fd helpers (libc is already in the dependency tree) ---------------

fn open_fd(path: &str) -> Result<RawFd, String> {
    let c = CString::new(path).map_err(|_| "nul byte in device path".to_string())?;
    // O_RDWR (2) | O_NONBLOCK (0o4_000, matches dvb tools) | O_CLOEXEC
    // (0o2_000_000). Nonblocking matches the reference C probes: several
    // DVB drivers behave differently for blocking demux/frontend fds.
    let fd = unsafe { libc::open(c.as_ptr(), 2 | 0o4_000 | 0o2_000_000) };
    if fd < 0 {
        return Err(format!(
            "open({path}) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(fd)
}

fn ioctl(fd: RawFd, req: u64, arg: *mut core::ffi::c_void) -> Result<(), String> {
    let rc = unsafe { libc::ioctl(fd, req as libc::c_ulong, arg) };
    if rc < 0 {
        return Err(format!(
            "ioctl(0x{req:x}) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

/// Owned raw fd closed exactly once on drop.
struct OwnedFd {
    fd: RawFd,
}

impl OwnedFd {
    fn open(path: &str) -> Result<Self, String> {
        Ok(OwnedFd { fd: open_fd(path)? })
    }
    fn fd(&self) -> RawFd {
        self.fd
    }
}

impl Drop for OwnedFd {
    fn drop(&mut self) {
        unsafe { libc::close(self.fd) };
    }
}

// ---- Frontend tuning --------------------------------------------------------

/// `struct dtv_property` — packed C layout, 76 bytes. The union at offset 16
/// is represented by raw bytes; we only ever set the first u32 (`u.data`).
#[repr(C, packed)]
struct DtvProperty {
    cmd: u32,
    reserved: [u32; 3],
    u: [u8; 56],
    result: i32,
}

impl DtvProperty {
    fn data(cmd: u32, value: u32) -> Self {
        let mut p = DtvProperty {
            cmd,
            reserved: [0; 3],
            u: [0; 56],
            result: 0,
        };
        p.u[..4].copy_from_slice(&value.to_ne_bytes());
        p
    }
}

/// `struct dtv_properties` — { u32 num; ptr } (16 bytes, pointer at 8).
#[repr(C)]
struct DtvProperties {
    num: u32,
    props: *mut DtvProperty,
}

/// ATSC delivery system + modulation for a US center frequency: VSB/8
/// terrestrial above VHF channel 6; QAM on the low VHF cable band (mirror
/// of the band logic in tuner.rs / the live pipeline).
pub fn atsc_modulation(freq_hz: i64) -> (u32, u32) {
    if (57_000_000..=67_000_000).contains(&freq_hz) {
        // VHF channels 2–6: QAM on cable plants, VSB on air — QAM_AUTO is
        // the safe probing choice, the demux side does not care.
        (SYS_DVBC_ANNEX_B, QAM_AUTO)
    } else {
        // VHF 7–13 and UHF 14–36: terrestrial ATSC VSB (band validation
        // already happened in the callers via rf_from_frequency).
        (SYS_ATSC, VSB_8)
    }
}

/// A tuned, locked frontend. Dropping it releases the device (fd close)
/// so other sessions can take the adapter.
pub struct TunedFrontend {
    _fd: OwnedFd,
}

impl TunedFrontend {
    /// Open + tune + wait for lock. Reports the kernel's FE_TIMEDOUT
    /// distinctly so callers can fall back to another adapter fast.
    pub fn tune(adapter: u32, freq_hz: i64, lock_timeout: Duration) -> Result<Self, String> {
        let fd = OwnedFd::open(&format!("/dev/dvb/adapter{adapter}/frontend0"))?;

        let (system, modulation) = atsc_modulation(freq_hz);
        let mut props = [
            DtvProperty::data(DTV_CLEAR, 0),
            DtvProperty::data(DTV_DELIVERY_SYSTEM, system),
            DtvProperty::data(DTV_FREQUENCY, freq_hz as u32),
            DtvProperty::data(DTV_MODULATION, modulation),
            DtvProperty::data(DTV_TUNE, 0),
        ];
        let mut cmd = DtvProperties {
            num: props.len() as u32,
            props: props.as_mut_ptr(),
        };
        ioctl(
            fd.fd(),
            FE_SET_PROPERTY,
            &mut cmd as *mut _ as *mut core::ffi::c_void,
        )?;

        let deadline = Instant::now() + lock_timeout;
        loop {
            let mut status: u32 = 0;
            ioctl(
                fd.fd(),
                FE_READ_STATUS,
                &mut status as *mut _ as *mut core::ffi::c_void,
            )?;
            if status & FE_HAS_LOCK != 0 {
                return Ok(TunedFrontend { _fd: fd });
            }
            if status & FE_TIMEDOUT != 0 {
                return Err(format!(
                    "adapter{adapter}: frontend gave up on {freq_hz} Hz (FE_TIMEDOUT — no signal)"
                ));
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "adapter{adapter}: no lock on {freq_hz} Hz within {} ms",
                    lock_timeout.as_millis()
                ));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

// ---- PAT / PMT section parsing ----------------------------------------------

/// Stream PIDs for one service, parsed from its PMT.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramPids {
    pub video: Option<u16>,
    /// Audio stream PIDs (AC-3 / MPEG / AAC) in PMT order.
    pub audio: Vec<u16>,
    pub pmt_pid: u16,
}

/// CRC/section helpers and TVCT parsing live in `psip`: they are pure, and
/// the Windows live pipeline decodes the same tables without a DVB demux.
pub(crate) use crate::psip::{mpeg_crc32, parse_tvct, section_body, VctEntry};

/// Parse a full PAT section → (program_number, pmt_pid) pairs.
/// Body layout: transport_stream_id(2) version(1) section(1) last(1),
/// then 4-byte program entries (program starts at offset 5).
pub fn parse_pat(section: &[u8]) -> Vec<(u16, u16)> {
    let Some(body) = section_body(section) else {
        return Vec::new();
    };
    if body.len() < 5 {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut i = 5;
    while i + 4 <= body.len() {
        let program = u16::from_be_bytes([body[i], body[i + 1]]);
        let pid = u16::from_be_bytes([body[i + 2], body[i + 3]]) & 0x1FFF;
        if program != 0 {
            // program 0 points at the NIT, not a service.
            out.push((program, pid));
        }
        i += 4;
    }
    out
}

/// Parse a full PMT section → (video_pid, audio pids).
/// Body layout: program_number(2) version(1) section(1) last(1) PCR(2)
/// program_info_length(2, at offset 7), program_info, then 5-byte stream
/// entries from offset 9 + program_info_length.
pub fn parse_pmt(section: &[u8]) -> (Option<u16>, Vec<u16>) {
    let Some(body) = section_body(section) else {
        return (None, Vec::new());
    };
    if body.len() < 9 {
        return (None, Vec::new());
    }
    let pil = (u16::from_be_bytes([body[7], body[8]]) & 0x0FFF) as usize;
    let mut video = None;
    let mut audio = Vec::new();
    let mut i = 9 + pil;
    while i + 5 <= body.len() {
        let stream_type = body[i];
        let pid = u16::from_be_bytes([body[i + 1], body[i + 2]]) & 0x1FFF;
        // 12-bit length; the top 4 bits are reserved (0xF on air).
        let es_len = (u16::from_be_bytes([body[i + 3], body[i + 4]]) & 0x0FFF) as usize;
        match stream_type {
            // 0x02 MPEG-2 video; 0x1B H.264; 0x24 HEVC
            0x02 | 0x1B | 0x24 => {
                if video.is_none() {
                    video = Some(pid);
                }
            }
            // 0x81 ATSC AC-3; 0x03/0x04 MPEG audio; 0x0F AAC-ADTS; 0x11 LATM
            0x81 | 0x03 | 0x04 | 0x0F | 0x11 => audio.push(pid),
            _ => {}
        }
        i += 5 + es_len;
    }
    (video, audio)
}

// ---- Native ATSC scan (phase 2) -----------------------------------------------

/// One service found by the native scan: enough to build a store row AND a
/// dvbv5-format channels.conf block (the zap fallback needs byte-exact
/// names + PIDs, so the scan generates them itself).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedService {
    pub rf_channel: i32,
    pub frequency_hz: i64,
    pub service_id: u16,
    pub vchannel: Option<String>,
    pub service_name: Option<String>,
    pub video_pid: Option<u16>,
    pub audio_pids: Vec<u16>,
    pub adapter: String,
}

/// US ATSC terrestrial center frequencies (RF 2..=69), same bands
/// tuner::rf_from_frequency maps back: 57–67 MHz (ch 2–6), 177–213 (7–13),
/// 473–803 (14–69), 6 MHz steps. The dvb-apps file carries ±28615 Hz
/// offsets; the kernel locks the nominal center fine (bench-verified).
pub fn us_atsc_center_frequencies() -> Vec<i64> {
    (2..=69)
        .filter_map(crate::tuner::atsc_center_frequency_hz)
        .collect()
}

/// Scan `freqs` on an adapter: per frequency, tune → PAT → TVCT → one PMT
/// per program. `on_progress` fires after each frequency with
/// (rf, done_count, found_so_far). Services are PAT∩TVCT with a decodable
/// PMT — channels the TV would actually list and play.
pub fn atsc_scan_freqs(
    adapter: u32,
    freqs: &[i64],
    per_read: Duration,
    on_progress: &dyn Fn(i32, usize, usize),
) -> Vec<ScannedService> {
    let mut out = Vec::new();
    for (idx, &hz) in freqs.iter().enumerate() {
        let rf = match crate::tuner::rf_from_frequency(hz) {
            Some(rf) => rf,
            None => continue,
        };
        // Weak/absent channels: the frontend reports FE_TIMEDOUT in ~0.5 s.
        // The TunedFrontend MUST stay alive through the reads below (it owns
        // the tuned frontend fd — dropping it releases the frequency).
        let tuned = match TunedFrontend::tune(adapter, hz, Duration::from_millis(900)) {
            Ok(t) => t,
            Err(_) => {
                on_progress(rf, idx + 1, out.len());
                continue;
            }
        };
        // PAT: which programs exist on this mux.
        let Ok(pat) = read_table(adapter, 0, 0x00, 0, per_read) else {
            on_progress(rf, idx + 1, out.len());
            continue;
        };
        // TVCT: call signs + virtual channels (may be absent on cable-QAM
        // muxes — rows then fall back to PAT numbers only).
        let vct = read_table(adapter, 0x1FFB, 0xC8, 0, per_read)
            .ok()
            .map(|s| parse_tvct(&s))
            .unwrap_or_default();

        for (program, pmt_pid) in parse_pat(&pat) {
            // A PMT with no decodable streams = radio/data/private — skip.
            let Ok(pmt) = read_table(adapter, pmt_pid, 0x02, 0, per_read) else {
                continue;
            };
            let (video, audio) = parse_pmt(&pmt);
            if video.is_none() && audio.is_empty() {
                continue;
            }
            let entry = vct.iter().find(|e| e.program_number == program);
            out.push(ScannedService {
                rf_channel: rf,
                frequency_hz: hz,
                service_id: program,
                vchannel: entry.map(|e| e.vchannel.clone()),
                service_name: entry
                    .map(|e| {
                        if e.short_name.is_empty() {
                            e.long_name.clone().unwrap_or_default()
                        } else {
                            e.short_name.clone()
                        }
                    })
                    .filter(|n| !n.is_empty()),
                video_pid: video,
                audio_pids: audio,
                adapter: adapter.to_string(),
            });
        }
        on_progress(rf, idx + 1, out.len());
        // Frontend released here, after all demux reads for this frequency.
        drop(tuned);
    }
    out
}

/// Render services as a dvbv5-format channels.conf (the exact shape
/// dvbv5-scan emits — including VIDEO_PID/AUDIO_PID, without which zap
/// demuxes nothing — so both pipelines and `cached_service` interoperate).
pub fn services_to_channels_conf(services: &[ScannedService]) -> String {
    let mut out = String::new();
    for s in services {
        let name = s
            .service_name
            .clone()
            .unwrap_or_else(|| format!("svc-{}", s.service_id));
        out.push_str(&format!("[{name}]\n"));
        if let Some(v) = &s.vchannel {
            out.push_str(&format!("\tVCHANNEL = {v}\n"));
        }
        out.push_str(&format!("\tSERVICE_ID = {}\n", s.service_id));
        if let Some(v) = s.video_pid {
            out.push_str(&format!("\tVIDEO_PID = {v}\n"));
        }
        if !s.audio_pids.is_empty() {
            let pids: Vec<String> = s.audio_pids.iter().map(|p| p.to_string()).collect();
            out.push_str(&format!("\tAUDIO_PID = {}\n", pids.join(" ")));
        }
        out.push_str(&format!("\tFREQUENCY = {}\n", s.frequency_hz));
        out.push_str("\tMODULATION = VSB/8\n\tDELIVERY_SYSTEM = ATSC\n\n");
    }
    out
}

// ---- Scan job status (polled by the webview) --------------------------------

/// Live progress of the native scan. The webview polls `tuner_scan_status`
/// (~1 s) while a scan runs; `phase` drives the UI state machine.
#[derive(Debug, Clone, serde::Serialize)]
pub struct NativeScanStatus {
    /// "scanning" | "done" | "error"
    pub phase: String,
    pub current_rf: i32,
    pub total: usize,
    pub done: usize,
    pub found: usize,
    pub imported: usize,
    pub error: Option<String>,
}

struct ScanJob {
    status: NativeScanStatus,
    /// Claimed for the whole scan so live sessions can't share the tuner.
    adapter: u32,
}

static SCAN_JOB: std::sync::Mutex<Option<ScanJob>> = std::sync::Mutex::new(None);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Current scan status, if a job exists (scanning or finished-but-unpolled).
pub fn native_scan_status() -> Option<NativeScanStatus> {
    SCAN_JOB.lock().ok()?.as_ref().map(|j| j.status.clone())
}

/// Try to start a native scan on `adapter`. Returns false when one is
/// already running or the adapter is busy (live session). The scan runs on
/// its own thread; import happens there, then the job stays pollable with
/// phase "done"/"error" until the next scan or app exit.
pub fn begin_native_scan(
    adapter: u32,
    store: std::sync::Arc<crate::store::Store>,
    replace_existing: bool,
) -> bool {
    // No tuner is not a sweep. Without this the job tunes 68 frequencies that
    // all fail, then reports "done, 0 found" — exactly what a dead antenna
    // looks like, and the one state a user cannot tell apart from a bad one.
    // (Bench 2026-10-29: a box with the dongle unplugged answered a full sweep
    // with 68/68 done, found 0, error null.)
    if let Some(reason) = missing_frontend(adapter) {
        if let Ok(mut guard) = SCAN_JOB.lock() {
            *guard = Some(ScanJob {
                status: NativeScanStatus {
                    phase: "error".into(),
                    current_rf: 0,
                    total: 0,
                    done: 0,
                    found: 0,
                    imported: 0,
                    error: Some(reason),
                },
                adapter,
            });
        }
        return true;
    }
    if claim_adapter(adapter).is_err() {
        return false;
    }
    let freqs = us_atsc_center_frequencies();
    {
        let mut guard = match SCAN_JOB.lock() {
            Ok(g) => g,
            Err(_) => {
                release_adapter(adapter);
                return false;
            }
        };
        if guard.is_some() {
            drop(guard);
            release_adapter(adapter);
            return false;
        }
        *guard = Some(ScanJob {
            status: NativeScanStatus {
                phase: "scanning".into(),
                current_rf: 0,
                total: freqs.len(),
                done: 0,
                found: 0,
                imported: 0,
                error: None,
            },
            adapter,
        });
    }

    let spawn = std::thread::Builder::new()
        .name("tuner-scan".into())
        .spawn(move || {
            let outcome = (|| -> Result<usize, String> {
                let services = atsc_scan_freqs(
                    adapter,
                    &freqs,
                    Duration::from_millis(800),
                    &|rf, done, found| {
                        if let Ok(mut guard) = SCAN_JOB.lock() {
                            if let Some(job) = guard.as_mut() {
                                job.status.current_rf = rf;
                                job.status.done = done;
                                job.status.found = found;
                            }
                        }
                    },
                );
                let rows: Vec<crate::store::ScannedChannelRow> = services
                    .iter()
                    .map(|s| crate::store::ScannedChannelRow {
                        id: format!("rf{}-program{}", s.rf_channel, s.service_id),
                        rf_channel: s.rf_channel,
                        frequency_hz: s.frequency_hz,
                        service_id: s.service_id as i64,
                        vchannel: s.vchannel.clone(),
                        service_name: s.service_name.clone(),
                        adapter: s.adapter.clone(),
                        scanned_at_ms: now_ms(),
                    })
                    .collect();
                let imported = if replace_existing {
                    store.scanned_channels_replace(&rows)
                } else {
                    store.scanned_channels_upsert(&rows)
                }
                .map_err(|e| format!("import failed: {e}"))?;
                // Regenerate the cached channels.conf: the zap fallback (and
                // cached_service) then has byte-exact names + PIDs for every
                // found service, exactly as after a dvbv5-scan.
                if let Some(cache) = crate::tuner::cache_channels_conf_path() {
                    let _ = std::fs::write(cache, services_to_channels_conf(&services));
                }
                Ok(imported)
            })();
            finish_native_scan(adapter, outcome);
        });
    if spawn.is_err() {
        finish_native_scan(adapter, Err("failed to spawn scan thread".into()));
        return false;
    }
    true
}

/// Why a sweep cannot start on this adapter, or None when its frontend node is
/// there.
///
/// `/dev/dvb/adapter<N>/frontend0` is the device every tune opens, so its
/// absence is the whole answer: there is no tuner to sweep. The message names
/// the adapters that DO exist, because on a two-dongle box the sweep may be
/// pointed at the wrong one.
fn missing_frontend(adapter: u32) -> Option<String> {
    let node = format!("/dev/dvb/adapter{adapter}/frontend0");
    if std::path::Path::new(&node).exists() {
        return None;
    }
    let mut present: Vec<String> = std::fs::read_dir("/dev/dvb")
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|name| name.starts_with("adapter"))
                .collect()
        })
        .unwrap_or_default();
    present.sort();
    let found = if present.is_empty() {
        "nothing is attached under /dev/dvb".to_string()
    } else {
        format!("attached: {}", present.join(", "))
    };
    Some(format!(
        "no tuner on adapter{adapter} — {node} is missing; {found}. Plug the dongle \
         in and sweep again; a sweep without one would only report that it found \
         nothing."
    ))
}

/// Terminal state + adapter release. Always runs, whatever the thread did.
fn finish_native_scan(adapter: u32, outcome: Result<usize, String>) {
    if let Ok(mut guard) = SCAN_JOB.lock() {
        *guard = match outcome {
            Ok(imported) => guard.take().map(|mut job| {
                job.status.phase = "done".into();
                job.status.imported = imported;
                job
            }),
            Err(e) => guard.take().map(|mut job| {
                job.status.phase = "error".into();
                job.status.error = Some(e);
                job
            }),
        };
    }
    release_adapter(adapter);
}

// ---- Demux section filters ----------------------------------------------------

/// `struct dmx_sct_filter_params` (60 bytes): pid@0, dmx_filter@2
/// (filter[16] + mask[16] + mode[16], all-zero = match any section on the
/// PID), timeout@52, flags@56. NOT packed — the C struct has 2 padding
/// bytes before `timeout` (fields sum to 58, sizeof is 60).
#[repr(C)]
struct SctFilterParams {
    pid: u16,
    filter: [u8; 16],
    mask: [u8; 16],
    mode: [u8; 16],
    timeout: u32,
    flags: u32,
}

/// Set a section filter on `pid` (all-zero mask matches every section).
fn set_section_filter(fd: RawFd, pid: u16) -> Result<(), String> {
    let mut p = SctFilterParams {
        pid,
        filter: [0; 16],
        mask: [0; 16],
        mode: [0; 16],
        timeout: 0,
        flags: DMX_CHECK_CRC | DMX_IMMEDIATE_START_FLAG,
    };
    ioctl(
        fd,
        DMX_SET_FILTER,
        &mut p as *mut _ as *mut core::ffi::c_void,
    )
}

/// `struct dmx_pes_filter_params` (20 bytes).
#[repr(C)]
struct DmxPesFilterParams {
    pid: u16,
    input: u32,
    output: u32,
    pes_type: u32,
    flags: u32,
}

/// Start a TS tap routing `pid` into dvr0.
fn start_ts_tap(fd: RawFd, pid: u16) -> Result<(), String> {
    let mut p = DmxPesFilterParams {
        pid,
        input: DMX_IN_FRONTEND,
        output: DMX_OUT_TS_TAP,
        pes_type: DMX_PES_OTHER,
        flags: DMX_IMMEDIATE_START,
    };
    ioctl(
        fd,
        DMX_SET_PES_FILTER,
        &mut p as *mut _ as *mut core::ffi::c_void,
    )?;
    ioctl(fd, DMX_START, std::ptr::null_mut())
}

/// Wait up to `timeout` for one whole section on a demux section-filter fd.
/// The kernel delivers complete, CRC-valid sections (DMX_CHECK_CRC) on
/// read(); we still re-verify length + CRC against truncated buffers.
fn read_section(fd: RawFd, timeout: Duration) -> Option<Vec<u8>> {
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let rc = unsafe { libc::poll(&mut pfd as *mut _, 1, timeout.as_millis() as i32) };
    if rc <= 0 {
        return None;
    }
    let mut buf = [0u8; 4096];
    let n = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut core::ffi::c_void, buf.len()) };
    if n <= 0 {
        return None;
    }
    let section = buf[..n as usize].to_vec();
    if section_body(&section).is_none() {
        // Length or CRC check failed — log it honestly instead of letting
        // read_table report this as an empty poll window.
        eprintln!(
            "[native_tuner] fd {fd}: {}-byte section 0x{:02x} failed length/CRC check",
            section.len(),
            section[0]
        );
        return None;
    }
    Some(section)
}

/// Every distinct section arriving on `pid` for up to `budget`, stopping
/// early once `stall` passes with nothing new.
///
/// ONE filter for the whole window (unlike `read_table`, which re-opens a
/// filter per table): the live PSIP reader polls an already-tuned frontend
/// every 30 s, and a per-table open costs a poll window each. The kernel
/// only delivers CRC-valid sections (DMX_CHECK_CRC), so callers parse
/// directly. Requires the frontend to be tuned already — this never tunes.
pub fn collect_sections(adapter: u32, pid: u16, budget: Duration, stall: Duration) -> Vec<Vec<u8>> {
    let Ok(demux) = OwnedFd::open(&format!("/dev/dvb/adapter{adapter}/demux0")) else {
        return Vec::new();
    };
    if set_section_filter(demux.fd(), pid).is_err() {
        return Vec::new();
    }
    let deadline = Instant::now() + budget;
    let mut last_new = Instant::now();
    let mut seen: HashSet<Vec<u8>> = HashSet::new();
    // The stall check only counts AFTER the first section: a table that
    // repeats every ~2 s (ETT-0, a nearly-idle PID) would otherwise end the
    // window in its own quiet gap and report "nothing there".
    while Instant::now() < deadline && (seen.is_empty() || last_new.elapsed() < stall) {
        let Some(section) = read_section(demux.fd(), Duration::from_millis(400)) else {
            continue;
        };
        if seen.insert(section) {
            last_new = Instant::now();
        }
    }
    seen.into_iter().collect()
}

/// Read a specific table (PAT: table_id 0x00 / PMT: 0x02) from a fresh
/// section filter on `pid`, giving up after `timeout`. Public so psip.rs
/// reuses the same CRC-checked demux path for MGT/STT/EIT/ETT tables.
pub fn read_table(
    adapter: u32,
    pid: u16,
    table_id: u8,
    service_id: u16,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let demux = OwnedFd::open(&format!("/dev/dvb/adapter{adapter}/demux0"))?;
    set_section_filter(demux.fd(), pid)?;
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(section) = read_section(demux.fd(), Duration::from_millis(500)) {
            if section[0] == table_id {
                return Ok(section);
            }
            // Wrong table on this PID (multiplexed tables) — keep waiting.
            continue;
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "no table_id 0x{table_id:02x} on pid {pid} within {} ms (service {service_id})",
                timeout.as_millis()
            ));
        }
    }
}

/// Resolve one service's PIDs on an already-locked adapter: PAT → PMT.
/// Opens its own section-filter fds (one filter per demux fd — the PMT
/// filter reopens the node after the PAT phase).
pub fn probe_program_pids(
    adapter: u32,
    service_id: u16,
    timeout: Duration,
) -> Result<ProgramPids, String> {
    // PAT (pid 0) → this program's PMT pid.
    let pat = read_table(adapter, 0, 0x00, service_id, timeout)?;
    let pmt_pid = parse_pat(&pat)
        .into_iter()
        .find(|(program, _)| *program == service_id)
        .map(|(_, pid)| pid)
        .ok_or_else(|| format!("service {service_id} not in PAT"))?;

    // PMT (table_id 0x02) on its PMT pid.
    let pmt = read_table(adapter, pmt_pid, 0x02, service_id, timeout)?;
    let (video, audio) = parse_pmt(&pmt);
    if video.is_none() && audio.is_empty() {
        return Err(format!(
            "PMT for service {service_id} carries no decodable streams"
        ));
    }
    Ok(ProgramPids {
        video,
        audio,
        pmt_pid,
    })
}

// ---- Live session wiring ------------------------------------------------------

/// A running native tuner session: tuned frontend + started TS taps whose
/// combined TS lands on `dvr0` (ffmpeg reads that path directly). Field
/// order owns the teardown sequence: the demux fd (taps) closes first,
/// then the frontend — released in Drop before the adapter slot frees.
pub struct TunerSession {
    /// One fd per tapped PID, held for their Drop side effect: a demux fd
    /// supports exactly ONE filter, so the session keeps every tap's fd
    /// alive (closing one stops its PID from reaching dvr0).
    tap_fds: Vec<OwnedFd>,
    /// Held for its Drop side effect: closing releases the frontend.
    frontend: TunedFrontend,
    pub adapter: u32,
    /// dvr0's path; production reads through the pump instead of this path,
    /// but the hardware tests open it directly.
    #[allow(dead_code)]
    pub dvr_path: String,
}

impl TunerSession {
    /// The fields exist for their Drop side effects (closing demux taps and
    /// the frontend). Reading them in tests would race the kernel anyway;
    /// this keeps rustc's dead-code lint satisfied without test-only cfgs.
    #[allow(dead_code)]
    fn teardown_owns(&self) -> (&[OwnedFd], &TunedFrontend) {
        (&self.tap_fds, &self.frontend)
    }
}

impl Drop for TunerSession {
    fn drop(&mut self) {
        // OwnedFd/TunedFrontend drops close the fds in field order; after
        // they run, the adapter is free for the next session.
        release_adapter(self.adapter);
    }
}

/// Adapters currently bound to a TunerSession (two live sessions must not
/// fight over one frontend). Process-global, mirroring media.rs's registry.
static ADAPTERS_IN_USE: std::sync::Mutex<[bool; 8]> = std::sync::Mutex::new([false; 8]);

pub(crate) fn claim_adapter(adapter: u32) -> Result<(), String> {
    let mut guard = ADAPTERS_IN_USE.lock().unwrap();
    let idx = adapter as usize;
    if idx >= guard.len() || guard[idx] {
        return Err(format!("adapter{adapter} busy or invalid"));
    }
    guard[idx] = true;
    Ok(())
}

pub(crate) fn release_adapter(adapter: u32) {
    let mut guard = ADAPTERS_IN_USE.lock().unwrap();
    let idx = adapter as usize;
    if idx < guard.len() {
        guard[idx] = false;
    }
}

// ---- External dvr0 reader (media.rs's stdin pump) -------------------------

/// Open the adapter's dvr0 for an in-process reader with an ENLARGED ring
/// buffer. ffmpeg reading dvr0 itself gets the ~64 KB default ring, which
/// overflows whenever the reader stalls (segment write, transcode spike);
/// the resulting EOVERFLOW makes ffmpeg treat the overflow as end-of-stream
/// and exit cleanly mid-watch. dvbv5-zap avoids this by growing the ring to
/// ~6 MB (dvb_dev_set_bufsize) — this gives the same headroom to our pump.
pub(crate) fn open_dvr_reader(adapter: u32) -> Result<RawFd, String> {
    let path = format!("/dev/dvb/adapter{adapter}/dvr0");
    let c = CString::new(path.clone()).map_err(|_| "nul byte in device path".to_string())?;
    // O_RDONLY — NOT the O_RDWR open_fd uses: with write access the kernel
    // treats dvr0 as TS injection and this driver -EOPNOTSUPPs the open
    // (bench-observed). Nonblocking matches the DVB tools; O_CLOEXEC keeps
    // the fd out of ffmpeg/children.
    let fd = unsafe {
        libc::open(
            c.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(format!(
            "open({path}) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    // Headroom is best-effort: the enlarged ring absorbs reader stalls (the
    // zap-matched ~6 MB); without it the ~64 KB default ring still captures,
    // just likelier to overflow on a stall.
    let mut size: u32 = 6 * 1024 * 1024;
    let _ = ioctl(
        fd,
        DMX_SET_BUFFER_SIZE,
        &mut size as *mut _ as *mut core::ffi::c_void,
    );
    Ok(fd)
}

/// Handle for the dvr0→ffmpeg stdin pump: lets the watchdog stop the pump
/// (joining its thread, releasing the dvr fd) and read the ring-overflow
/// counter observed since the pump started.
pub struct DvrPumpHandle {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Read via overruns() (tests/diagnostics) and incremented by the pump.
    #[allow(dead_code)]
    overruns: std::sync::Arc<std::sync::atomic::AtomicU64>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl DvrPumpHandle {
    /// Ring overflows observed since the pump started (each one is potential
    /// TS corruption — a burst of them right before an ffmpeg death is the
    /// EOVERFLOW signature). Test/diagnostic plumbing only.
    #[allow(dead_code)]
    pub fn overruns(&self) -> u64 {
        self.overruns.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Stop the pump and join its thread (releases the dvr fd).
    pub fn stop(mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
    }
}

/// Spawn the pump: copies dvr0 → ffmpeg stdin until the stop flag is set or
/// ffmpeg's stdin closes (EPIPE — ffmpeg exited). The pump owns the dvr fd.
pub(crate) fn spawn_dvr_pump(
    adapter: u32,
    mut stdin: std::process::ChildStdin,
) -> Result<DvrPumpHandle, String> {
    let fd = open_dvr_reader(adapter)?;
    // Nonblocking stdin: a wedged/stopped ffmpeg stops draining the pipe and
    // a BLOCKING write_all would wedge this thread forever — stop() could
    // never join. With O_NONBLOCK the write loop polls for writability and
    // keeps checking the stop flag (see pump_dvr_to_stdin).
    use std::os::fd::AsRawFd;
    let stdin_fd = stdin.as_raw_fd();
    let flags = unsafe { libc::fcntl(stdin_fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(stdin_fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        unsafe { libc::close(fd) };
        return Err(format!(
            "cannot make ffmpeg stdin nonblocking: {}",
            std::io::Error::last_os_error()
        ));
    }
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let overruns = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let stop_flag = stop.clone();
    let overrun_count = overruns.clone();
    let thread = std::thread::Builder::new()
        .name("dvr-pump".into())
        .spawn(move || {
            pump_dvr_to_stdin(fd, &mut stdin, &stop_flag, &overrun_count);
        })
        .map_err(|e| {
            unsafe { libc::close(fd) };
            format!("cannot spawn dvr pump thread: {e}")
        })?;
    Ok(DvrPumpHandle {
        stop,
        overruns,
        thread: Some(thread),
    })
}

fn pump_dvr_to_stdin(
    fd: RawFd,
    stdin: &mut std::process::ChildStdin,
    stop: &std::sync::atomic::AtomicBool,
    overruns: &std::sync::atomic::AtomicU64,
) {
    use std::io::Write;
    use std::os::fd::AsRawFd;

    let mut buf = [0u8; 1_048_576];
    'read_loop: while !stop.load(std::sync::atomic::Ordering::Relaxed) {
        // Poll keeps the stop flag responsive: the fd is nonblocking, so a
        // plain read would either spin or (blocking open) wedge forever.
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, 250) };
        if rc <= 0 {
            continue;
        }
        let n = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut core::ffi::c_void, buf.len()) };
        if n < 0 {
            let err = std::io::Error::last_os_error();
            match err.raw_os_error() {
                // Ring overflowed while we were busy: data lost upstream.
                Some(libc::EOVERFLOW) => {
                    overruns.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                // No data right now (nonblocking fd).
                Some(libc::EAGAIN) => {}
                _ => break, // device went away; let the watchdog decide
            }
            continue;
        }
        if n == 0 {
            continue;
        }
        // EPIPE (ffmpeg died) ends the pump; SIGPIPE is ignored by Rust.
        // Nonblocking stdin: push the whole chunk, waiting for writability
        // (bounded polls, stop flag checked each round) when ffmpeg's pipe
        // backs up — a wedged consumer must not wedge the pump.
        let mut sent = 0usize;
        while sent < n as usize {
            if stop.load(std::sync::atomic::Ordering::Relaxed) {
                break 'read_loop;
            }
            match stdin.write(&buf[sent..n as usize]) {
                Ok(0) => break 'read_loop,
                Ok(k) => sent += k,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    let mut wfd = libc::pollfd {
                        fd: stdin.as_raw_fd(),
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    let _ = unsafe { libc::poll(&mut wfd, 1, 250) };
                }
                Err(_) => break 'read_loop, // EPIPE or worse: ffmpeg is gone
            }
        }
    }
    // Every exit path (stop flag, EPIPE, device error) releases the dvr fd.
    unsafe { libc::close(fd) };
}

/// Try adapters in order until one locks the frequency and resolves the
/// service; returns the started session (taps running, TS flowing to dvr0).
pub fn start_atsc_session(
    adapters: &[u32],
    freq_hz: i64,
    service_id: u16,
    lock_timeout: Duration,
) -> Result<TunerSession, String> {
    let mut last_err = String::from("no adapters provided");
    for &adapter in adapters {
        if claim_adapter(adapter).is_err() {
            continue;
        }
        let outcome = start_on_adapter(adapter, freq_hz, service_id, lock_timeout);
        match outcome {
            Ok(session) => return Ok(session),
            Err(e) => {
                release_adapter(adapter);
                last_err = e;
            }
        }
    }
    Err(last_err)
}

fn start_on_adapter(
    adapter: u32,
    freq_hz: i64,
    service_id: u16,
    lock_timeout: Duration,
) -> Result<TunerSession, String> {
    let frontend = TunedFrontend::tune(adapter, freq_hz, lock_timeout)?;
    let pids = probe_program_pids(adapter, service_id, Duration::from_secs(6))?;

    // PAT + PMT + the program's streams all tapped → ffmpeg sees a
    // complete, decodable program (PAT/PMT are what "-p" added for zap).
    // One demux fd per tap: a demux fd holds a single DMX_SET_PES_FILTER,
    // so reusing one fd would silently replace earlier filters and leave
    // only the last PID flowing to dvr0 (a lone audio PID — no PAT/PMT,
    // which is exactly what ffmpeg cannot identify). All TS_TAP outputs
    // from this adapter multiplex into the same dvr0.
    let mut tap_fds: Vec<OwnedFd> = Vec::new();
    let tap_pids = [0u16, pids.pmt_pid]
        .into_iter()
        .chain(pids.video.into_iter())
        .chain(pids.audio.iter().copied());
    for pid in tap_pids {
        let fd = OwnedFd::open(&format!("/dev/dvb/adapter{adapter}/demux0"))?;
        start_ts_tap(fd.fd(), pid)?;
        tap_fds.push(fd);
    }

    Ok(TunerSession {
        tap_fds,
        frontend,
        adapter,
        dvr_path: format!("/dev/dvb/adapter{adapter}/dvr0"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A sweep with no tuner must say so, not run 68 frequencies that find
    /// nothing (adapter7 never exists, on any box).
    #[test]
    fn a_sweep_without_a_tuner_names_the_missing_adapter() {
        let reason = missing_frontend(7).expect("no /dev/dvb/adapter7/frontend0 here");
        assert!(reason.contains("adapter7"), "{reason}");
        assert!(reason.contains("frontend0"), "{reason}");
        assert!(
            reason.contains("nothing is attached") || reason.contains("attached:"),
            "the message must name what IS there: {reason}"
        );
    }

    #[test]
    fn ioctl_struct_layouts_match_the_c_abi() {
        // A mis-sized/shifted struct makes the kernel read garbage or fail
        // the ioctl with EINVAL — pin every layout the ioctls depend on.
        assert_eq!(std::mem::size_of::<DtvProperty>(), 76);
        assert_eq!(std::mem::offset_of!(DtvProperty, u), 16);
        assert_eq!(std::mem::offset_of!(DtvProperty, result), 72);
        assert_eq!(std::mem::size_of::<DtvProperties>(), 16);
        assert_eq!(std::mem::size_of::<DmxPesFilterParams>(), 20);
        assert_eq!(std::mem::size_of::<SctFilterParams>(), 60);
        assert_eq!(std::mem::offset_of!(SctFilterParams, timeout), 52);
        assert_eq!(std::mem::offset_of!(SctFilterParams, flags), 56);
    }

    #[test]
    fn modulation_matches_bands() {
        // Low VHF: cable QAM probing; everything above: ATSC VSB.
        assert_eq!(atsc_modulation(63_000_000), (SYS_DVBC_ANNEX_B, QAM_AUTO));
        assert_eq!(atsc_modulation(177_000_000), (SYS_ATSC, VSB_8));
        assert_eq!(atsc_modulation(587_000_000), (SYS_ATSC, VSB_8));
        assert_eq!(atsc_modulation(803_000_000), (SYS_ATSC, VSB_8));
    }

    #[test]
    fn crc32_matches_known_vector() {
        // CRC-32/MPEG-2 of "123456789" (well-known check value).
        assert_eq!(mpeg_crc32(b"123456789"), 0x0376_E6E7);
    }

    /// Build a real PAT section: tag 0x00, len, tsid, version bytes,
    /// one program entry (prog 1 → PMT pid 0x1000), then CRC.
    fn pat_section() -> Vec<u8> {
        let mut body = vec![0u8; 5 + 4]; // tsid(2)+ver(1)+sec(1)+last(1) + entry(4)
        body[0] = 0x00; // transport_stream_id hi
        body[1] = 0x01;
        body[2] = 0xC1; // version/current_next
        body[3] = 0x00; // section_number
        body[4] = 0x00; // last_section_number
                        // Program 1 → PMT pid 0x1000: pid_hi = 0xE0 | (0x1000 >> 8) = 0xF0.
        body[5] = 0x00;
        body[6] = 0x01;
        body[7] = 0xF0;
        body[8] = 0x00;
        // section_length counts everything after the 3-byte prefix:
        // the body plus the 4-byte CRC. The CRC covers prefix + body.
        let mut section = vec![0x00, 0xB0, (body.len() + 4) as u8];
        section.extend_from_slice(&body);
        let crc = mpeg_crc32(&section);
        section.extend_from_slice(&crc.to_be_bytes());
        section
    }

    #[test]
    fn pat_parse_reads_program_entry() {
        let section = pat_section();
        assert_eq!(parse_pat(&section), vec![(1, 0x1000)]);
        // Corrupt one payload byte → CRC mismatch → no entries.
        let mut bad = section.clone();
        let last = bad.len() - 5; // inside body, before CRC
        bad[last] ^= 0xFF;
        assert!(parse_pat(&bad).is_empty());
        // Truncated section → rejected.
        assert!(parse_pat(&section[..8]).is_empty());
    }

    #[test]
    fn pmt_parse_finds_video_and_audio() {
        // Body: prog(2) ver(1) sec(1) last(1) pcr(2) pil(2) + entries.
        let mut body = vec![0u8; 9];
        body[0] = 0x00;
        body[1] = 0x01; // program_number 1
        body[2] = 0xC1;
        body[3] = 0x00;
        body[4] = 0x00;
        body[5] = 0xE1;
        body[6] = 0x00; // PCR pid 0x100
        body[7] = 0xF0;
        body[8] = 0x00; // program_info_length 0 (at offset 7)
                        // With descriptors present, streams must start after them.
        let mut with_pil = body.clone();
        with_pil[7] = 0xF0;
        with_pil[8] = 0x02; // program_info_length = 2
        with_pil.extend_from_slice(&[0xDE, 0xAD]); // descriptor junk
        with_pil.extend_from_slice(&[0x1B, 0xE0, 0x55, 0xF0, 0x00]); // video after pil
        let mut section = vec![0x02, 0xB0, (with_pil.len() + 4) as u8];
        section.extend_from_slice(&with_pil);
        let crc = mpeg_crc32(&section);
        section.extend_from_slice(&crc.to_be_bytes());
        assert_eq!(parse_pmt(&section).0, Some(0x55));
        // Video: type 0x1B (H.264), pid 0x31, es_len 0.
        body.extend_from_slice(&[0x1B, 0xE0, 0x31, 0xF0, 0x00]);
        // Audio: type 0x81 (AC-3), pid 0x34, es_len 0.
        body.extend_from_slice(&[0x81, 0xE0, 0x34, 0xF0, 0x00]);
        // Unmapped stream: type 0x0B (private), pid 0x40 — ignored.
        body.extend_from_slice(&[0x0B, 0xE0, 0x40, 0xF0, 0x00]);
        let mut section = vec![0x02, 0xB0, (body.len() + 4) as u8];
        section.extend_from_slice(&body);
        let crc = mpeg_crc32(&section);
        section.extend_from_slice(&crc.to_be_bytes());

        let (video, audio) = parse_pmt(&section);
        assert_eq!(video, Some(0x31));
        assert_eq!(audio, vec![0x34]);
    }

    /// REAL-HARDWARE SMOKE TEST (ignored by default; CI runners have no
    /// tuner). Run on the bench box with:
    ///   cargo test --lib native_tuner -- --ignored --nocapture
    /// Tunes RF 33 (587 MHz, known-good on the media-box antenna) on the first
    /// free Hauppauge adapter, then reads dvr0 for two seconds and counts
    /// 188-byte TS packets starting with the 0x47 sync byte.
    /// Standalone replica of the working C probe (dvbpat.c) using only
    /// inline constants — isolates module code from environment issues.
    #[test]
    #[ignore = "requires physical ATSC tuner hardware"]
    fn replica_of_c_probe() {
        unsafe {
            let path = b"/dev/dvb/adapter0/frontend0\0";
            let fe = libc::open(path.as_ptr() as *const _, 2 | 0o4_000 | 0o2_000_000);
            println!("fe fd = {fe}");
            let mut props = [
                DtvProperty::data(DTV_CLEAR, 0),
                DtvProperty::data(DTV_DELIVERY_SYSTEM, SYS_ATSC),
                DtvProperty::data(DTV_FREQUENCY, 587_000_000),
                DtvProperty::data(DTV_MODULATION, VSB_8),
                DtvProperty::data(DTV_TUNE, 0),
            ];
            let mut cmd = DtvProperties {
                num: 5,
                props: props.as_mut_ptr(),
            };
            let rc = libc::ioctl(
                fe,
                FE_SET_PROPERTY as libc::c_ulong,
                &mut cmd as *mut _ as *mut _,
            );
            println!("FE_SET_PROPERTY rc={rc}");
            let mut status: u32 = 0;
            let start = Instant::now();
            loop {
                libc::ioctl(
                    fe,
                    FE_READ_STATUS as libc::c_ulong,
                    &mut status as *mut _ as *mut _,
                );
                if status & FE_HAS_LOCK != 0 || start.elapsed() > Duration::from_secs(3) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            println!("lock status=0x{status:02x} at {:?}", start.elapsed());

            let dpath = b"/dev/dvb/adapter0/demux0\0";
            let dmx = libc::open(dpath.as_ptr() as *const _, 2 | 0o4_000 | 0o2_000_000);
            println!("dmx fd = {dmx}");
            let f = SctFilterParams {
                pid: 0,
                filter: [0; 16],
                mask: [0; 16],
                mode: [0; 16],
                timeout: 0,
                flags: 1 | 4,
            };
            let rc = libc::ioctl(
                dmx,
                DMX_SET_FILTER as libc::c_ulong,
                &f as *const SctFilterParams as *mut core::ffi::c_void,
            );
            println!("DMX_SET_FILTER rc={rc}");
            for i in 0..10 {
                let mut pfd = libc::pollfd {
                    fd: dmx,
                    events: libc::POLLIN,
                    revents: 0,
                };
                let rc = libc::poll(&mut pfd, 1, 500);
                if rc > 0 {
                    let mut buf = [0u8; 4096];
                    let n = libc::read(dmx, buf.as_mut_ptr() as *mut _, 4096);
                    println!(
                        "t={}ms read={n} table_id=0x{:02x}",
                        i * 500,
                        if n > 0 { buf[0] } else { 0 }
                    );
                    if n > 0 {
                        return;
                    }
                } else {
                    println!("t={}ms poll rc={rc}", i * 500);
                }
            }
            panic!("NO PAT even in standalone replica");
        }
    }

    /// Runs the replica's tune, then the MODULE's probe_program_pids —
    /// bisects whether the module's demux setup diverges from the replica's
    /// when both run after an identical tune.
    #[test]
    #[ignore = "requires physical ATSC tuner hardware"]
    fn replica_tune_then_module_probe() {
        unsafe {
            let path = b"/dev/dvb/adapter0/frontend0\0";
            let fe = libc::open(path.as_ptr() as *const _, 2 | 0o4_000 | 0o2_000_000);
            let mut props = [
                DtvProperty::data(DTV_CLEAR, 0),
                DtvProperty::data(DTV_DELIVERY_SYSTEM, SYS_ATSC),
                DtvProperty::data(DTV_FREQUENCY, 587_000_000),
                DtvProperty::data(DTV_MODULATION, VSB_8),
                DtvProperty::data(DTV_TUNE, 0),
            ];
            let mut cmd = DtvProperties {
                num: 5,
                props: props.as_mut_ptr(),
            };
            libc::ioctl(
                fe,
                FE_SET_PROPERTY as libc::c_ulong,
                &mut cmd as *mut _ as *mut _,
            );
            let mut status: u32 = 0;
            let start = Instant::now();
            loop {
                libc::ioctl(
                    fe,
                    FE_READ_STATUS as libc::c_ulong,
                    &mut status as *mut _ as *mut _,
                );
                if status & FE_HAS_LOCK != 0 || start.elapsed() > Duration::from_secs(3) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            println!("replica tune: lock 0x{status:02x} at {:?}", start.elapsed());
            // Keep fe open (replica semantics); now the module probe:
            let pids = probe_program_pids(0, 1, Duration::from_secs(5));
            println!("module probe result: {pids:?}");
            assert!(pids.is_ok());
        }
    }

    #[test]
    #[ignore = "requires physical ATSC tuner hardware"]
    fn hardware_locks_rf33_and_streams_ts() {
        let freq: i64 = 587_000_000;
        let service: u16 = 1; // KTVW-DT
        let session = start_atsc_session(&[0, 1], freq, service, Duration::from_secs(4))
            .expect("native tune + PAT/PMT probe should succeed on real hardware");
        println!(
            "locked adapter{} — reading {} for 2 s…",
            session.adapter, session.dvr_path
        );

        let dvr = std::fs::File::open(&session.dvr_path).expect("open dvr0");
        let mut reader = std::io::BufReader::with_capacity(188 * 1000, dvr);
        let mut buf = [0u8; 188 * 1000];
        let mut total = 0usize;
        let mut sync_ok = 0usize;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            use std::io::Read;
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    total += n;
                    let packets = n / 188;
                    for p in 0..packets {
                        if buf[p * 188] == 0x47 {
                            sync_ok += 1;
                        }
                    }
                }
                Err(e) => panic!("dvr0 read failed: {e}"),
            }
        }
        println!(
            "read {total} bytes, {sync_ok}/{} packets had TS sync",
            total / 188
        );
        assert!(total > 0, "no TS data on dvr0");
        assert!(
            sync_ok * 10 > (total / 188) * 9,
            "delivered bytes are not valid TS packets (sync byte 0x47)"
        );
        // Dropping releases the frontend + demux taps; a second session
        // must be able to claim the same adapter immediately.
        drop(session);
        let again = start_atsc_session(&[0], freq, service, Duration::from_secs(4));
        assert!(again.is_ok(), "adapter not reusable after session drop");
    }

    /// LATENCY BENCH (ignored; bench box only): time native tune→lock→
    /// PAT/PMT→first TS byte on dvr0 — the interval a live viewer waits
    /// through. The zap-side number comes from scripts/bench-zap-live.sh,
    /// which replicates the media.rs fallback pipeline (scan→fifo→zap).
    #[test]
    #[ignore = "requires physical ATSC tuner hardware"]
    fn bench_native_tune_to_first_ts_byte() {
        let freq: i64 = 587_000_000;
        let service: u16 = 1;
        let t0 = Instant::now();
        let session = start_atsc_session(&[0], freq, service, Duration::from_secs(4))
            .expect("native session should start");
        println!("native tune + PAT/PMT probe: {:?}", t0.elapsed());

        // First TS bytes on dvr0 — what ffmpeg actually waits for.
        let dvr = std::fs::File::open(&session.dvr_path).expect("open dvr0");
        let mut reader = std::io::BufReader::with_capacity(188 * 100, dvr);
        let mut buf = [0u8; 188 * 100];
        use std::io::Read;
        let n = reader.read(&mut buf).expect("dvr0 read");
        println!(
            "first {} TS bytes after {:?}; total start→data: {:?}",
            n,
            t0.elapsed() - Duration::from_secs(0),
            t0.elapsed()
        );
        assert!(n > 0, "no TS data");
    }

    /// TVCT CAPTURE + PARSE (ignored; bench box only): grabs the Terrestrial
    /// Virtual Channel Table off RF 33 and runs the real parser against it —
    /// call signs and virtual channels must match the channels.conf the
    /// dvbv5-scan produced for the same mux (KTVW-DT 33.1 etc.).
    #[test]
    #[ignore = "requires physical ATSC tuner hardware"]
    fn capture_and_parse_tvct() {
        let fe = TunedFrontend::tune(0, 587_000_000, Duration::from_secs(4)).expect("tune");
        let _ = &fe;
        let section = read_table(0, 0x1FFB, 0xC8, 0, Duration::from_secs(4))
            .expect("TVCT should arrive on pid 0x1FFB");
        let entries = parse_tvct(&section);
        println!("TVCT: {} bytes, {} channels", section.len(), entries.len());
        for e in &entries {
            println!(
                "  {} {} (program {}) {:?}",
                e.vchannel, e.short_name, e.program_number, e.long_name
            );
        }
        assert!(entries.len() >= 5, "RF 33 carries 7 services");
        let ktvw = entries
            .iter()
            .find(|e| e.program_number == 1)
            .expect("program 1 in TVCT");
        assert_eq!(ktvw.short_name, "KTVW-DT");
        assert_eq!(ktvw.vchannel, "33.1");
    }

    /// FULL NATIVE SCAN (ignored; bench box only): sweeps every US ATSC
    /// center frequency on adapter0 and prints progress + result counts.
    /// Not an assertion test — a smoke run for the scan engine itself.
    #[test]
    #[ignore = "requires physical ATSC tuner hardware"]
    fn full_native_scan_smoke() {
        let freqs = us_atsc_center_frequencies();
        let started = Instant::now();
        let found = atsc_scan_freqs(0, &freqs, Duration::from_millis(800), &|rf, done, n| {
            if rf >= 0 && done % 10 == 0 {
                println!("  [{done}/{}] RF {rf}: {n} services so far", freqs.len());
            }
        });
        println!(
            "scan finished in {:?}: {} services across {} frequencies",
            started.elapsed(),
            found.len(),
            freqs.len()
        );
        for s in &found {
            println!(
                "  RF{} {} {} (svc {})",
                s.rf_channel,
                s.vchannel.as_deref().unwrap_or("-"),
                s.service_name.as_deref().unwrap_or("-"),
                s.service_id
            );
        }
        assert!(!found.is_empty(), "bench antenna receives RF 33 at minimum");
    }

    /// Byte-for-byte slice of the bench-captured RF 33 TVCT (579 bytes on
    /// air): the header through the end of the KTVW-DT record, with the real
    /// trailing CRC spliced in — exercises the exact on-air layout.
    fn tvct_fixture() -> Vec<u8> {
        // Record 1 of the bench-captured RF 33 TVCT, byte-for-byte from the
        // on-air dump; num_channels patched to 1 and section_length + CRC
        // recomputed for the shortened body. Descriptors trimmed to the
        // 0xA0 extended-name only (the 0xA1 service-location descriptor
        // follows it on air; its PIDs are parsed from the PMT anyway).
        let mut body: Vec<u8> = Vec::new();
        body.extend_from_slice(&[0x00, 0xc7]); // transport_stream_id (capture)
        body.push(0xc3); // version/current_next
        body.push(0x00); // section_number
        body.push(0x00); // last_section_number
        body.push(0x00); // protocol_version
        body.push(0x01); // num_channels = 1 (capture carries 7)
        body.extend_from_slice(&[
            // "KTVW-DT" UTF-16BE, 7×2 bytes.
            0x00, 0x4b, 0x00, 0x54, 0x00, 0x56, 0x00, 0x57, 0x00, 0x2d, 0x00, 0x44, 0x00, 0x54,
            0xf0, 0x84, 0x01, // reserved(4) + major 33 (10b) + minor 1 (10b)
            0x04, // modulation VSB/8
            0x00, 0x00, 0x00, 0x00, // carrier frequency zeroed per A/65
            0x00, 0xc7, // transport_stream_id
            0x00, 0x01, // program_number 1
            0x0d, // ETM_location(2) + reserved(6) (capture byte)
            0xc2, // service_type low 6 bits → 0x02 digital TV (capture byte)
            0x00, 0x04, // source_id (capture)
            0xfc, 0x1b, // reserved(6) + descriptors_length 27
            // 0xA0 extended-channel-name: 1 string "eng", 1 segment,
            // compression 0, mode 0 ASCII, 17 bytes.
            0xa0, 0x19, 0x01, 0x65, 0x6e, 0x67, 0x01, 0x00, 0x00, 0x11, 0x55, 0x6e, 0x69, 0x76,
            0x69, 0x73, 0x69, 0x6f, 0x6e, 0x20, 0x41, 0x72, 0x69, 0x7a, 0x6f, 0x6e, 0x61,
        ]);
        let section_len = body.len() + 4; // body + CRC (excludes the 2 length bytes)
        let mut section = vec![
            0xc8,
            0xF0 | ((section_len >> 8) as u8 & 0x0F),
            (section_len & 0xFF) as u8,
        ];
        section.extend_from_slice(&body);
        let crc = mpeg_crc32(&section);
        section.extend_from_slice(&crc.to_be_bytes());
        section
    }

    #[test]
    fn tvct_parse_reads_call_sign_and_vchannel() {
        let entries = parse_tvct(&tvct_fixture());
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert_eq!(e.short_name, "KTVW-DT");
        assert_eq!(e.vchannel, "33.1");
        assert_eq!(e.program_number, 1);
        assert_eq!(e.service_type, 0x02);
        assert_eq!(e.long_name.as_deref(), Some("Univision Arizona"));
    }

    #[test]
    fn tvct_parse_survives_truncated_and_empty_sections() {
        assert!(parse_tvct(&[]).is_empty());
        assert!(parse_tvct(&[0xc8, 0xf0, 0x00]).is_empty());
        // Count larger than the body can hold → keep what parsed. The count
        // byte is CRC-covered, so patch it AND recompute the trailing CRC.
        let mut sec = tvct_fixture();
        sec[9] = 0x63; // claims 99 channels
        let n = sec.len();
        let crc = mpeg_crc32(&sec[..n - 4]);
        sec[n - 4..].copy_from_slice(&crc.to_be_bytes());
        assert_eq!(parse_tvct(&sec).len(), 1);
    }

    #[test]
    fn us_atsc_frequency_table_covers_channels_2_to_69() {
        let f = us_atsc_center_frequencies();
        assert_eq!(f.len(), 68);
        assert_eq!(f[0], 57_000_000); // RF 2
        assert_eq!(f[5], 177_000_000); // RF 7
        assert_eq!(f[12], 473_000_000); // RF 14
        assert_eq!(f[67], 803_000_000); // RF 69
                                        // Round-trip through the shared rf mapper.
        for (i, &hz) in f.iter().enumerate() {
            assert_eq!(crate::tuner::rf_from_frequency(hz), Some(2 + i as i32));
        }
    }

    #[test]
    fn services_render_as_dvbv5_channels_conf() {
        let services = vec![ScannedService {
            rf_channel: 33,
            frequency_hz: 587_000_000,
            service_id: 1,
            vchannel: Some("33.1".into()),
            service_name: Some("KTVW-DT".into()),
            video_pid: Some(49),
            audio_pids: vec![52, 53],
            adapter: "0".into(),
        }];
        let conf = services_to_channels_conf(&services);
        assert_eq!(
            conf,
            "[KTVW-DT]\n\tVCHANNEL = 33.1\n\tSERVICE_ID = 1\n\tVIDEO_PID = 49\n\tAUDIO_PID = 52 53\n\tFREQUENCY = 587000000\n\tMODULATION = VSB/8\n\tDELIVERY_SYSTEM = ATSC\n\n"
        );
        // The zap pipeline must be able to parse this back (name + SERVICE_ID).
        let rows = crate::tuner::parse_channels_conf(&conf, "0", 0);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "rf33-program1");
        assert_eq!(rows[0].service_name.as_deref(), Some("KTVW-DT"));
    }

    /// DIAGNOSTIC/REGRESSION (ignored; hardware): dvr0 must carry the whole
    /// program, not a single PID. Regression guard for the one-filter-per-fd
    /// rule: reusing one demux fd for every tap left only the last-tapped
    /// PID on dvr0 (all packets sync-valid, so the old sync-byte test
    /// couldn't see it — and ffmpeg sat silent with no PAT to identify).
    #[test]
    #[ignore = "requires physical ATSC tuner hardware"]
    fn dvr0_pid_histogram_under_native_session() {
        let freq: i64 = 587_000_000;
        let session = start_atsc_session(&[0], freq, 1, Duration::from_secs(4))
            .expect("native session should start");
        let dvr = std::fs::File::open(&session.dvr_path).expect("open dvr0");
        let mut reader = std::io::BufReader::with_capacity(188 * 1000, dvr);
        let mut buf = [0u8; 188 * 1000];
        let mut pids = [0usize; 8192];
        let mut total_pkts = 0usize;
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && total_pkts < 100_000 {
            use std::io::Read;
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => panic!("dvr0 read failed: {e}"),
            };
            for p in 0..n / 188 {
                let off = p * 188;
                if buf[off] != 0x47 {
                    continue;
                }
                total_pkts += 1;
                let pid = (((buf[off + 1] & 0x1f) as usize) << 8) | buf[off + 2] as usize;
                pids[pid] += 1;
            }
        }
        let mut hits: Vec<(usize, usize)> = pids
            .iter()
            .enumerate()
            .filter(|(_, c)| **c > 0)
            .map(|(pid, c)| (pid, *c))
            .collect();
        hits.sort_by(|a, b| b.1.cmp(&a.1));
        println!(
            "dvr0: {total_pkts} TS packets; PID histogram: {:?}",
            &hits[..hits.len().min(12)]
        );
        assert!(total_pkts > 0, "no TS data on dvr0");
        // A real program stream: PAT present + at least one media PID. A
        // single-PID stream (the fd-reuse bug) fails both asserts.
        assert!(pids[0] > 0, "PAT (PID 0) missing from dvr0 output");
        assert!(
            hits.iter().filter(|(pid, _)| *pid != 0).count() >= 2,
            "expected multiple program PIDs on dvr0, got only {:?}",
            &hits[..hits.len().min(4)]
        );
    }
}
