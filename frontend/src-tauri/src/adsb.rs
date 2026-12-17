//! Aircraft at 1090 MHz, heard by the same RTL-SDR the TV tuner uses.
//!
//! The app does not decode Mode-S itself: a real decoder is a CPR/DF parser
//! with a dozen subtle failure modes, and none of it can be proven on a box
//! without a dongle. What this module owns is the SESSION — claiming the SDR,
//! starting one of the decoders a Linux install actually ships (`readsb`, then
//! `dump1090-fa`, then `dump1090`), and reading the `aircraft.json` it writes
//! into `<app-data>/adsb/`. The page polls `adsb_aircraft` and draws the rows.
//!
//! Two honest refusals, because both are the normal state on a headless box:
//! no dongle attached, and no decoder installed. A start is REFUSED while the
//! dongle is busy — a radio or TV session holds it, and 1090 MHz cannot be
//! received by a tuner that is already tuned elsewhere on the same device.
//!
//! The decoder runs for as long as the page asks (the tracker is drawn while
//! it is on); `stop` kills it, and the page calls that on its own teardown so
//! closing the map does not leave the SDR claimed.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::radio_ota::DongleState;

/// A row the decoder has not refreshed for this long is not in the sky any
/// more (dump1090 keeps reporting an aircraft for a few seconds after it
/// leaves). The page polls every two seconds, so this is ~ten polls.
pub const MAX_SEEN_SECS: f64 = 20.0;

/// A file older than this is not the sky now. The decoder writes every second
/// while it is alive and the page polls every two, so 15 s is three missed
/// writes — a stopped decoder, not a quiet moment.
pub const STALE_SECS: i64 = 15;

/// `<app-data>/adsb` — the decoder's JSON and its log.
pub fn dir(app_data: &Path) -> PathBuf {
    app_data.join("adsb")
}

/// One aircraft, in the units a person reads on the map.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Aircraft {
    /// ICAO address, as the decoder spells it (lowercase hex).
    pub hex: String,
    /// Callsign, trimmed; `None` when the decoder has not heard one.
    pub flight: Option<String>,
    pub lat: f64,
    pub lon: f64,
    /// Barometric altitude in feet; `None` on the ground or before a fix.
    pub altitude_ft: Option<i32>,
    pub ground: bool,
    /// Ground speed, knots.
    pub speed_kts: Option<f64>,
    /// Track over the ground, degrees clockwise from north.
    pub track: Option<f64>,
    pub squawk: Option<String>,
    /// Seconds since the decoder last heard this aircraft.
    pub seen_secs: Option<f64>,
    pub rssi: Option<f64>,
}

/// One decoder this build knows how to start, and whether this machine has it.
/// About renders these rows, so "the map hears nothing" is answered without
/// opening `/world`: the page cannot know a PATH it never reads (the resolution
/// is the shell's), and a decoder the box already has must not read as missing.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecoderInfo {
    pub name: String,
    pub installed: bool,
    /// What `resolve_tool` found: a bundled sidecar, the tools override, or a
    /// PATH hit (which is spelled as the bare name it searched for).
    pub path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub running: bool,
    /// The decoder that was started (`readsb`, `dump1090-fa`, `dump1090`).
    pub decoder: Option<String>,
    /// Is ANY supported decoder installed right now?
    pub installed: bool,
    /// Every decoder this build can start, best first, with what this box has.
    pub decoders: Vec<DecoderInfo>,
    /// Age of `aircraft.json`; `None` when the decoder has not written one.
    pub updated_secs_ago: Option<u64>,
    pub log_path: Option<String>,
    /// A command a person can paste, EMPTY where the platform has no package
    /// for one (Windows carries no ADS-B decoder in this installer).
    pub install_hint: String,
    /// One sentence on where the decoders come from, per platform.
    pub install_note: String,
    pub note: String,
    /// Is the stick on the USB bus at all, and how often it has dropped.
    pub usb: UsbLink,
}

/// The RTL-SDR's USB link, as far as this box can see it.
///
/// A decoder can only be as healthy as the cable. The bench's NESDR
/// (2026-11-24) re-enumerated twenty-odd times in a day with the kernel
/// answering `Cannot enable. Maybe the USB cable is bad?` before giving up —
/// which the tracker reports as `dongle: absent`, a sentence that reads like a
/// missing stick rather than a failing port. This is the CHEAP half: `/sys`
/// plus the ledger `scripts/dongle-usb-watch.sh --follow` writes. It never runs
/// `rtl_test`, because About reads this row on every visit.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsbLink {
    /// False on a platform with no `/sys/bus/usb` to read (Windows).
    pub probed: bool,
    pub enumerated: bool,
    /// The USB port the stick answers on (`1-2`), when it is on the bus.
    pub port: Option<String>,
    pub product: Option<String>,
    /// Events the watcher has recorded, and the ones that matter by kind.
    pub events: u32,
    pub disconnects: u32,
    pub enable_failures: u32,
    pub gave_up: u32,
    /// The newest stamp the watcher recorded (its own local ISO time).
    pub newest: Option<String>,
    pub ledger: Option<String>,
    pub note: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub running: bool,
    pub decoder: Option<String>,
    pub aircraft: Vec<Aircraft>,
    pub at_ms: i64,
    /// `aircraft.json`'s own mtime, so the page can say how fresh the sky is.
    pub updated_ms: Option<i64>,
    pub note: String,
}

struct Session {
    child: Child,
    decoder: String,
}

/// Realtek's vendor id and the product ids an RTL2832-based SDR enumerates as.
/// The Nooelec NESDR answers `0bda:2838`, which is what the bench's kernel log
/// names on every enumeration.
const RTL_VENDOR: &str = "0bda";
const RTL_PRODUCTS: [&str; 4] = ["2832", "2838", "2831", "2837"];

/// What an RTL-SDR enumerates as, read from sysfs (port, product name).
/// `None` on a box where the stick is not on the bus — the state that has to be
/// told apart from "no decoder installed", because they are different fixes.
fn rtl_on_bus() -> Option<(String, String)> {
    let entries = std::fs::read_dir("/sys/bus/usb/devices").ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        let vendor = std::fs::read_to_string(path.join("idVendor")).unwrap_or_default();
        if vendor.trim() != RTL_VENDOR {
            continue;
        }
        let product_id = std::fs::read_to_string(path.join("idProduct")).unwrap_or_default();
        let product_id = product_id.trim();
        if !RTL_PRODUCTS.contains(&product_id) {
            continue;
        }
        // The NAME comes from the ids, never from the device: `product` is a
        // string descriptor fetched by control transfer, and on a box whose USB
        // stack is wedged behind a stuck driver that read never returns — it
        // blocked this very function for over a minute on the bench
        // (2026-12-01), with About's USB row waiting behind it. The ids are
        // descriptor fields the kernel cached at enumeration (plain memory).
        let port = entry.file_name().to_string_lossy().to_string();
        let product = crate::usb_health::product_label(vendor.trim(), product_id)
            .unwrap_or_else(|| format!("RTL-SDR ({product_id})"));
        return Some((port, product));
    }
    None
}

/// What the watcher's ledger holds. One `at\tkind\tline` row per event, with a
/// header; a plain `head -1` line count would call the header an event.
#[derive(Debug, Default, PartialEq)]
struct LedgerCounts {
    events: u32,
    disconnects: u32,
    enable_failures: u32,
    gave_up: u32,
    newest: Option<String>,
}

fn count_ledger(text: &str) -> LedgerCounts {
    let mut counts = LedgerCounts::default();
    for line in text.lines() {
        let mut parts = line.split('\t');
        let (Some(at), Some(kind)) = (parts.next(), parts.next()) else {
            continue;
        };
        if at == "at" {
            continue;
        }
        counts.events += 1;
        match kind {
            "disconnect" => counts.disconnects += 1,
            "enable-failed" => counts.enable_failures += 1,
            "gave-up" => counts.gave_up += 1,
            _ => {}
        }
        counts.newest = Some(at.to_string());
    }
    counts
}

/// One sentence for the USB row. Pure, so every branch is pinned without a
/// dongle — and so the sentence can never claim a stick is present on a box
/// that cannot read a bus at all.
fn usb_note(probed: bool, present: Option<(&str, &str)>, counts: &LedgerCounts) -> String {
    if !probed {
        return "This platform's USB link is not read here, so a stick that never enumerates is \
                answered by the decoder's own log."
            .to_string();
    }
    if let Some((port, product)) = present {
        let mut note = format!("{product} is on the USB bus ({port}).");
        if counts.disconnects > 1 {
            note.push_str(&format!(
                " It has dropped {} time(s) — the kernel logged {} `Cannot enable` refusal(s) and gave \
                 up enumerating {} time(s) — so the cable or port is the suspect under load.",
                counts.disconnects, counts.enable_failures, counts.gave_up
            ));
        }
        return note;
    }
    if counts.events == 0 {
        return "No RTL-SDR is enumerated on the USB bus. `scripts/dongle-usb-watch.sh --follow` \
                records drops from the kernel log, which is how to tell a dead port from one that \
                comes back on its own."
            .to_string();
    }
    format!(
        "The stick is NOT on the USB bus now. The kernel logged {} disconnect(s), {} `Cannot \
         enable. Maybe the USB cable is bad?` refusal(s) and {} time(s) it gave up enumerating, \
         newest {} — a cable or port fault, not the app: nothing here can power-cycle that port, so \
         re-seat it.",
        counts.disconnects,
        counts.enable_failures,
        counts.gave_up,
        counts.newest.as_deref().unwrap_or("unknown"),
    )
}

/// The USB half of the status: sysfs now, plus what the watcher has seen.
pub fn usb_link(app_data: &Path) -> UsbLink {
    let probed = Path::new("/sys/bus/usb/devices").is_dir();
    let present = rtl_on_bus();
    let ledger_path = app_data.join("dongle-usb-events.tsv");
    let ledger_text = std::fs::read_to_string(&ledger_path).unwrap_or_default();
    let counts = count_ledger(&ledger_text);
    let note = usb_note(
        probed,
        present
            .as_ref()
            .map(|(port, product)| (port.as_str(), product.as_str())),
        &counts,
    );
    UsbLink {
        probed,
        enumerated: present.is_some(),
        port: present.as_ref().map(|(port, _)| port.clone()),
        product: present.as_ref().map(|(_, product)| product.clone()),
        events: counts.events,
        disconnects: counts.disconnects,
        enable_failures: counts.enable_failures,
        gave_up: counts.gave_up,
        newest: counts.newest,
        ledger: if ledger_text.is_empty() {
            None
        } else {
            Some(ledger_path.to_string_lossy().to_string())
        },
        note,
    }
}

/// How long the stick must be off the bus before its return is worth a bell.
///
/// A reseat, a hub re-scan or a boot takes seconds, and the bench's NESDR
/// (2026-11-24) re-enumerated twenty-odd times in one day — a notice for every
/// return would be wallpaper by lunchtime. Five minutes is long enough that a
/// return means something broke and stayed broken, and short enough that the
/// person who re-seated the cable is still at the machine.
pub const RETURN_NOTICE_SECS: u64 = 300;

/// The stick came back after a real absence.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DongleReturn {
    pub product: String,
    pub port: String,
    /// How long it was off the USB bus, in seconds.
    pub absent_secs: u64,
}

/// Is this return worth ringing the bell for? Pure, so the rule is pinned
/// without a dongle: a stick that stayed present changed nothing, one that is
/// back now is what the notice is about, and a blink shorter than `threshold`
/// is the normal noise of a re-enumerating hub rather than news.
pub fn return_is_news(
    was_present: bool,
    now: Option<(&str, &str)>,
    absent_secs: u64,
    threshold: u64,
) -> Option<DongleReturn> {
    if was_present {
        return None;
    }
    let (port, product) = now?;
    if absent_secs < threshold {
        return None;
    }
    Some(DongleReturn {
        product: product.to_string(),
        port: port.to_string(),
        absent_secs,
    })
}

/// Watch the USB bus for the stick coming BACK.
///
/// The tracker says `dongle: absent` while the stick is off the bus and About's
/// SDR USB link row counts how often it dropped, but nothing told a person the
/// moment it was usable again — which is the one fact that decides between
/// pressing Start and going to re-seat the cable. A sysfs read a minute (never
/// `rtl_test`) is cheap enough to run for the life of the process; a bench box
/// that got its stick back after an afternoon off the bus is the case this is
/// for. `THEDOREY_DONGLE_WATCH=0` disables it.
pub fn spawn_usb_watcher(app: crate::AppHandle) {
    if std::env::var("THEDOREY_DONGLE_WATCH").as_deref() == Ok("0") {
        return;
    }
    std::thread::spawn(move || {
        // The first look is a BASELINE, not a return: a stick that was already
        // on the bus when the app started changed nothing, and one that was
        // absent then has only been away since the start of this process — so
        // the clock starts here and a quick replug still says nothing.
        let mut present = rtl_on_bus().is_some();
        let mut absent_since: Option<Instant> = if present { None } else { Some(Instant::now()) };
        loop {
            std::thread::sleep(Duration::from_secs(60));
            let now = rtl_on_bus();
            let on_bus = now.is_some();
            if on_bus == present {
                continue;
            }
            if !on_bus {
                present = false;
                absent_since = Some(Instant::now());
                continue;
            }
            let absent_secs = absent_since
                .map(|since| since.elapsed().as_secs())
                .unwrap_or(0);
            present = true;
            absent_since = None;
            let named = now
                .as_ref()
                .map(|(port, product)| (port.as_str(), product.as_str()));
            let Some(back) = return_is_news(false, named, absent_secs, RETURN_NOTICE_SECS)
            else {
                continue;
            };
            use tauri::Emitter;
            if let Err(error) = app.emit("adsb://dongle", &back) {
                eprintln!("[adsb] could not announce the stick's return: {error}");
            }
        }
    });
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mtime_ms(path: &Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

/// The decoders that read an RTL-SDR and write `aircraft.json`, best first.
/// They all take `--write-json <dir>`; readsb additionally needs to be told
/// which radio it is talking to.
pub const DECODERS: [&str; 3] = ["readsb", "dump1090-fa", "dump1090"];

/// The first decoder this machine has. A bare name is fine: `tool_command`
/// resolves it the same way it resolves rtl_fm/nrsc5 (bundled sidecar, the
/// tools override, then PATH).
pub fn decoder_binary() -> Option<String> {
    DECODERS
        .iter()
        .find(|name| crate::win_tuner::resolve_tool(name).is_some())
        .map(|name| (*name).to_string())
}

/// Every decoder, in the order a start would try them, resolved on THIS box.
/// Read-only and cheap: it is PATH lookups, never a probe of the dongle.
pub fn decoder_inventory() -> Vec<DecoderInfo> {
    DECODERS
        .iter()
        .map(|name| {
            let resolved = crate::win_tuner::resolve_tool(name);
            DecoderInfo {
                name: (*name).to_string(),
                installed: resolved.is_some(),
                path: resolved.map(|path| path.to_string_lossy().to_string()),
            }
        })
        .collect()
}

/// The command measured to WORK on this repo's bench, which is not the
/// package. Debian 13 (trixie/main) carries `readsb` 3.14.1630, and that build
/// has no librtlsdr at all: its own `--device-type` list is
/// `modesbeast, gnshulc, ifile, none`, so `apt install readsb` installs a
/// decoder that cannot open a dongle (measured 2026-11-24 — the hint used to
/// say exactly that and sent the tracker at a build that could never work).
/// `dump1090-fa` is not packaged there either (FlightAware's repository), so
/// the hint is the source build whose binary carries RTL-SDR.
fn install_hint() -> String {
    if cfg!(target_os = "windows") {
        String::new()
    } else {
        "sudo apt install -y git build-essential librtlsdr-dev libzstd-dev libncurses-dev \
         && git clone --depth 1 https://github.com/wiedehopf/readsb /tmp/readsb \
         && make -C /tmp/readsb RTLSDR=yes \
         && sudo install -m755 /tmp/readsb/readsb /usr/local/bin/readsb"
            .to_string()
    }
}

fn install_note() -> String {
    if cfg!(target_os = "windows") {
        "ADS-B decoders are not bundled with this installer: build readsb or dump1090 from source, put it on PATH (or in THEDOREY_TOOLS_DIR). Any of them reads the same RTL-SDR."
            .to_string()
    } else {
        "Debian 13's readsb package is built WITHOUT RTL-SDR support (its own build lists only modesbeast, gnshulc and ifile), so the packaged binary cannot read a dongle — the command above builds readsb with RTLSDR=yes. dump1090-fa from FlightAware's repository is the other reader that works."
            .to_string()
    }
}

pub fn decoder_args(decoder: &str, dir: &Path) -> Vec<String> {
    let dir = dir.to_string_lossy().to_string();
    if decoder == "readsb" {
        vec![
            "--device-type".into(),
            "rtlsdr".into(),
            "--write-json".into(),
            dir,
        ]
    } else {
        vec!["--write-json".into(), dir]
    }
}

/// Is a decoder ours still alive? A child that exited on its own is taken out
/// of the slot here, so the next status says "nothing is listening" rather
/// than claiming a process that is gone.
fn session_state() -> (bool, Option<String>) {
    let Ok(mut guard) = SESSION.lock() else {
        return (false, None);
    };
    let Some(session) = guard.as_mut() else {
        return (false, None);
    };
    if matches!(session.child.try_wait(), Ok(Some(_))) {
        let name = session.decoder.clone();
        *guard = None;
        return (false, Some(name));
    }
    (true, Some(session.decoder.clone()))
}

fn read_log(dir: &Path) -> String {
    let Ok(mut file) = File::open(dir.join("decoder.log")) else {
        return String::new();
    };
    let mut text = String::new();
    let _ = file.read_to_string(&mut text);
    text
}

/// A decoder build that cannot see this radio says so in its own words:
/// `SDR type 'rtlsdr' not recognized` with the supported list, or
/// `Unknown device type`. An INSTALLED decoder can still be useless — Debian's
/// package has no librtlsdr — so this is answered as the wrong BUILD rather
/// than by handing the reader a log line that looks like a bad argument.
pub fn decoder_has_no_rtlsdr(log: &str) -> bool {
    let lower = log.to_ascii_lowercase();
    // The message names the types the build DID include, and the tail of the
    // log repeats the device name it was asked for (`invoked by: readsb
    // --device-type rtlsdr`), so only the LIST between those two decides it: a
    // build that lists rtlsdr has the radio and was merely given a bad
    // argument, which is a different fix and must not be called a wrong build.
    if let Some(after) = lower.split("supported sdr types are").nth(1) {
        let list = after.split("error").next().unwrap_or(after);
        return !list.contains("rtlsdr");
    }
    // A build that knows the name is missing says so without listing the rest.
    lower.contains("unknown device type")
}

fn log_tail(dir: &Path) -> String {
    let text = read_log(dir);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let tail: String = trimmed
        .chars()
        .rev()
        .take(400)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    format!("The decoder said: {tail}")
}

const NO_DECODER: &str = "No ADS-B decoder is installed. Install readsb or dump1090-fa \
     (either reads the same RTL-SDR and writes aircraft.json), then press Start again.";
const NO_DONGLE: &str = "No RTL-SDR dongle is attached, so nothing can listen on 1090 MHz. \
     Plug one in and press Start again.";
const DONGLE_BUSY: &str = "The dongle is busy — a radio or TV session is using it. \
     Stop that first: ADS-B needs the SDR to itself.";

/// Said when the decoder started and quit because its own build has no
/// RTL-SDR: the fix is another build, not another argument.
const NO_RTLSDR: &str = "was built without RTL-SDR support, so it cannot read the dongle \
     — its own build lists no rtlsdr device. Install a reader that has it: About → \
     Connection & Storage carries the command that builds readsb with RTLSDR=yes, and \
     dump1090-fa from FlightAware's repository works too.";

/// Claim the dongle and start a decoder. Refuses before spawning when there is
/// nothing to hear with, so the page can say which half is missing instead of
/// showing a tracker that will never fill.
pub fn start(app_data: &Path) -> Result<Status, String> {
    let (running, _) = session_state();
    if running {
        return Ok(status(app_data));
    }
    let decoder = decoder_binary().ok_or_else(|| NO_DECODER.to_string())?;
    match crate::radio_ota::dongle_state() {
        DongleState::Absent => return Err(NO_DONGLE.to_string()),
        DongleState::Busy => return Err(DONGLE_BUSY.to_string()),
        // Unknown means the probe could not run; let the decoder answer, the
        // same way a radio scan does rather than blocking on a guess.
        DongleState::Present | DongleState::Unknown => {}
    }

    let dir = dir(app_data);
    std::fs::create_dir_all(&dir).map_err(|e| format!("adsb dir {}: {e}", dir.display()))?;
    // A file from the previous session would draw yesterday's aircraft under
    // today's map until the new decoder writes its own.
    let _ = std::fs::remove_file(dir.join("aircraft.json"));
    let log = File::create(dir.join("decoder.log"))
        .map_err(|e| format!("could not open the decoder log: {e}"))?;
    let stderr = log
        .try_clone()
        .map_err(|e| format!("could not share the decoder log: {e}"))?;

    let mut command = crate::media::tool_command(&decoder);
    command
        .args(decoder_args(&decoder, &dir))
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(stderr));
    let mut child = command
        .spawn()
        .map_err(|e| format!("could not start {decoder}: {e}"))?;

    // A decoder that cannot open the device dies almost immediately; catching
    // it here is what turns "the tracker is on and empty" into a sentence.
    std::thread::sleep(Duration::from_millis(400));
    if let Ok(Some(exit)) = child.try_wait() {
        if decoder_has_no_rtlsdr(&read_log(&dir)) {
            return Err(format!("{decoder} {NO_RTLSDR}"));
        }
        let tail = log_tail(&dir);
        return Err(format!(
            "{decoder} stopped as soon as it started ({}). {}",
            exit, tail
        )
        .trim()
        .to_string());
    }

    if let Ok(mut guard) = SESSION.lock() {
        *guard = Some(Session {
            child,
            decoder: decoder.clone(),
        });
    }
    Ok(status(app_data))
}

/// Kill the decoder and let go of the dongle. Idempotent: `false` means there
/// was nothing running, which a second press legitimately discovers.
pub fn stop() -> bool {
    let Ok(mut guard) = SESSION.lock() else {
        return false;
    };
    let Some(mut session) = guard.take() else {
        return false;
    };
    let _ = session.child.kill();
    let _ = session.child.wait();
    // Leave aircraft.json and the log: they are what a person reads when a
    // start did not work, and the next start clears the JSON itself.
    true
}

pub fn status(app_data: &Path) -> Status {
    let (running, decoder) = session_state();
    let dir = dir(app_data);
    let json = dir.join("aircraft.json");
    let updated_secs_ago = mtime_ms(&json).map(|ms| ((now_ms() - ms).max(0) / 1000) as u64);
    let installed = decoder_binary().is_some();
    let note = if running {
        match updated_secs_ago {
            Some(secs) if secs > STALE_SECS as u64 => format!(
                "Listening on 1090 MHz, but the decoder has not written aircraft.json for {secs}s — \
                 read {} for what it says.",
                dir.join("decoder.log").display()
            ),
            Some(_) => format!(
                "Listening on 1090 MHz with {}.",
                decoder.as_deref().unwrap_or("the decoder")
            ),
            None => "The decoder is starting — it writes aircraft.json a few seconds after it opens the dongle."
                .to_string(),
        }
    } else if !installed {
        NO_DECODER.to_string()
    } else {
        "Nothing is listening. Press Start to tune 1090 MHz — the SDR is used by this tracker alone \
         while it runs."
            .to_string()
    };
    Status {
        running,
        decoder,
        installed,
        decoders: decoder_inventory(),
        updated_secs_ago,
        log_path: Some(dir.join("decoder.log").to_string_lossy().to_string()),
        install_hint: install_hint(),
        install_note: install_note(),
        note,
        usb: usb_link(app_data),
    }
}

/// The decoder's own JSON, as rows the map can draw.
///
/// Pure so the wire shape is pinned without a dongle: `alt_baro` is a NUMBER or
/// the string `"ground"`, callsigns are space-padded, and an entry with no
/// position is an aircraft we have heard but cannot place.
pub fn parse_aircraft_json(text: &str, max_seen_secs: f64) -> Result<Vec<Aircraft>, String> {
    let document: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("aircraft.json is not JSON: {e}"))?;
    let rows = match &document {
        serde_json::Value::Object(map) => map
            .get("aircraft")
            .and_then(|value| value.as_array())
            .cloned()
            .ok_or_else(|| "aircraft.json holds no aircraft list".to_string())?,
        serde_json::Value::Array(rows) => rows.clone(),
        _ => return Err("aircraft.json holds no aircraft list".to_string()),
    };

    let mut out = Vec::new();
    for row in rows {
        let Some(hex) = row.get("hex").and_then(|v| v.as_str()) else {
            continue;
        };
        let hex = hex.trim().to_ascii_lowercase();
        if hex.is_empty() {
            continue;
        }
        let (Some(lat), Some(lon)) = (
            row.get("lat").and_then(|v| v.as_f64()),
            row.get("lon").and_then(|v| v.as_f64()),
        ) else {
            continue;
        };
        if !lat.is_finite() || !lon.is_finite() || lat.abs() > 90.0 || lon.abs() > 180.0 {
            continue;
        }
        let seen_secs = row.get("seen").and_then(|v| v.as_f64());
        if seen_secs.is_some_and(|seen| seen > max_seen_secs) {
            continue;
        }
        let alt = row.get("alt_baro");
        let (altitude_ft, ground) = match alt {
            Some(serde_json::Value::Number(number)) => (number.as_f64(), false),
            Some(serde_json::Value::String(word)) if word == "ground" => (None, true),
            _ => (None, false),
        };
        let flight = row
            .get("flight")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        out.push(Aircraft {
            hex,
            flight,
            lat,
            lon,
            altitude_ft: altitude_ft.map(|feet| feet.round() as i32),
            ground,
            speed_kts: row.get("gs").and_then(|v| v.as_f64()),
            track: row.get("track").and_then(|v| v.as_f64()),
            squawk: row
                .get("squawk")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|code| !code.is_empty())
                .map(str::to_string),
            seen_secs,
            rssi: row.get("rssi").and_then(|v| v.as_f64()),
        });
    }
    Ok(out)
}

/// What the panel says about a report. Pure, so every branch is pinned without
/// a dongle: a fresh file with a live decoder is the sky, and everything else
/// (nothing listening, a decoder that stopped writing) is a RECORD of a moment.
fn report_note(running: bool, heard: usize, age_secs: Option<i64>) -> String {
    let age = age_secs.unwrap_or(0);
    if !running {
        return if heard == 0 {
            "Nothing is listening. Press Start in the Aircraft panel.".to_string()
        } else if age_secs.is_some() {
            format!(
                "Nothing is listening, so the {heard} aircraft last written {age}s ago are not \
                 shown — they record that moment, not the sky now."
            )
        } else {
            format!("Nothing is listening, so the {heard} aircraft in the last file are not shown.")
        };
    }
    if !age_secs.is_some_and(|secs| secs <= STALE_SECS) {
        return format!(
            "{heard} aircraft were in the last file, but the decoder has not written it for \
             {age}s, so nothing is drawn."
        );
    }
    if heard == 0 {
        "No aircraft are being heard right now — that is normal when none are overhead.".to_string()
    } else {
        format!("{heard} aircraft in range.")
    }
}

pub fn report(app_data: &Path) -> Result<Report, String> {
    let (running, decoder) = session_state();
    let dir = dir(app_data);
    let path = dir.join("aircraft.json");
    let mut text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Report {
                running,
                decoder,
                aircraft: Vec::new(),
                at_ms: now_ms(),
                updated_ms: None,
                note: if running {
                    "The decoder has not written aircraft.json yet — it takes a few seconds after a start."
                        .to_string()
                } else {
                    "Nothing is listening. Press Start in the Aircraft panel.".to_string()
                },
            });
        }
        Err(error) => return Err(format!("could not read {}: {error}", path.display())),
    };
    // dump1090-fa writes through a temp file, but a decoder pointed at a slow
    // disk can still be caught between truncate and write. One retry costs
    // 60 ms and keeps the map from flickering an error every other poll.
    let parsed = match parse_aircraft_json(&text, MAX_SEEN_SECS) {
        Ok(rows) => rows,
        Err(_) => {
            std::thread::sleep(Duration::from_millis(60));
            text = std::fs::read_to_string(&path)
                .map_err(|e| format!("could not read {}: {e}", path.display()))?;
            parse_aircraft_json(&text, MAX_SEEN_SECS)?
        }
    };
    let updated_ms = mtime_ms(&path);
    let age_secs = updated_ms.map(|ms| (now_ms() - ms).max(0) / 1000);
    let heard = parsed.len();
    // A file the decoder is no longer writing is a RECORD, not a sky. `stop`
    // keeps it on purpose (a person reads what it said) and a deploy restart
    // leaves one behind, so drawing its rows would put aircraft on the map
    // that this box stopped hearing — measured on the bench 2026-11-24: the
    // file still held 18 aircraft from 31 minutes earlier while the dongle was
    // off the bus.
    let draw = running && age_secs.is_some_and(|secs| secs <= STALE_SECS);
    let aircraft = if draw { parsed } else { Vec::new() };
    let note = report_note(running, heard, age_secs);
    Ok(Report {
        running,
        decoder,
        aircraft,
        at_ms: now_ms(),
        updated_ms,
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shape both dump1090-fa and readsb write: callsigns padded, `alt_baro`
    /// numeric OR the string `ground`, and rows without a position still listed
    /// because the decoder has heard them.
    const FIXTURE: &str = r#"{
      "now": 1764000000.4,
      "messages": 812345,
      "aircraft": [
        {"hex":"a1b2c3","flight":"UAL123  ","alt_baro":35000,"gs":421.5,"track":87.2,
         "lat":33.5123,"lon":-112.1044,"squawk":"1200","seen":0.3,"rssi":-11.2},
        {"hex":"A9C0DE","flight":"","alt_baro":"ground","gs":12.0,"track":180.0,
         "lat":33.4342,"lon":-112.0116,"seen":1.4},
        {"hex":"abc999","alt_baro":12000,"seen":0.2},
        {"hex":"stale1","alt_baro":9000,"lat":33.1,"lon":-112.9,"seen":95.0}
      ]
    }"#;

    #[test]
    fn parses_the_decoder_file_and_trims_a_padded_callsign() {
        let rows = parse_aircraft_json(FIXTURE, MAX_SEEN_SECS).unwrap();
        // The unheard-position row and the stale row are not aircraft on a map.
        assert_eq!(rows.len(), 2);

        let ual = &rows[0];
        assert_eq!(ual.hex, "a1b2c3");
        assert_eq!(ual.flight.as_deref(), Some("UAL123"));
        assert_eq!(ual.altitude_ft, Some(35000));
        assert!(!ual.ground);
        assert_eq!(ual.speed_kts, Some(421.5));
        assert_eq!(ual.track, Some(87.2));
        assert_eq!(ual.squawk.as_deref(), Some("1200"));
        assert_eq!(ual.rssi, Some(-11.2));

        // A ground row has no altitude, and an empty callsign is not a name.
        let on_ground = &rows[1];
        assert_eq!(on_ground.hex, "a9c0de");
        assert_eq!(on_ground.flight, None);
        assert!(on_ground.ground);
        assert_eq!(on_ground.altitude_ft, None);
    }

    #[test]
    fn drops_rows_the_decoder_cannot_place_or_has_stopped_hearing() {
        let rows = parse_aircraft_json(FIXTURE, MAX_SEEN_SECS).unwrap();
        assert!(rows.iter().all(|row| row.hex != "abc999"));
        assert!(rows.iter().all(|row| row.hex != "stale1"));
        // A tighter window proves the filter is the argument and not a
        // constant: the in-flight row (0.3 s) survives 0.5, the ground row
        // (1.4 s) does not.
        let tight = parse_aircraft_json(FIXTURE, 0.5).unwrap();
        assert_eq!(tight.len(), 1);
        assert_eq!(tight[0].hex, "a1b2c3");
    }

    #[test]
    fn a_file_with_no_aircraft_list_is_an_error_not_an_empty_sky() {
        assert!(parse_aircraft_json(r#"{"now":1764000000}"#, MAX_SEEN_SECS).is_err());
        assert!(parse_aircraft_json("not json at all", MAX_SEEN_SECS).is_err());
        // An EMPTY list is a real answer: nothing is overhead.
        assert_eq!(
            parse_aircraft_json(r#"{"aircraft":[]}"#, MAX_SEEN_SECS).unwrap(),
            Vec::new()
        );
    }

    #[test]
    fn readsb_is_told_which_radio_and_every_decoder_writes_a_json_dir() {
        let dir = Path::new("/tmp/adsb-test");
        let readsb = decoder_args("readsb", dir);
        assert_eq!(readsb[0], "--device-type");
        assert_eq!(readsb[1], "rtlsdr");
        assert!(readsb.contains(&"/tmp/adsb-test".to_string()));
        for decoder in ["dump1090-fa", "dump1090"] {
            let args = decoder_args(decoder, dir);
            assert_eq!(args, vec!["--write-json".to_string(), "/tmp/adsb-test".into()]);
        }
    }

    #[test]
    fn the_inventory_names_every_decoder_and_agrees_with_the_status() {
        let rows = decoder_inventory();
        assert_eq!(
            rows.iter().map(|row| row.name.as_str()).collect::<Vec<_>>(),
            DECODERS.to_vec()
        );
        for row in &rows {
            let resolved = crate::win_tuner::resolve_tool(&row.name);
            assert_eq!(row.installed, resolved.is_some());
            assert_eq!(row.installed, row.path.is_some());
        }
        // `installed` is "can a start work", so it must be the inventory's own
        // answer — About and the map's panel cannot disagree about this box.
        let dir = std::env::temp_dir().join(format!("adsb-inventory-{}", std::process::id()));
        let status = status(&dir);
        assert_eq!(
            status.installed,
            status.decoders.iter().any(|row| row.installed)
        );
        assert_eq!(status.installed, decoder_binary().is_some());
        // A hint is "paste this and it works here", so a platform without a
        // package says nothing rather than a command that cannot run.
        if cfg!(target_os = "windows") {
            assert!(status.install_hint.is_empty());
        } else {
            assert!(!status.install_hint.is_empty());
        }
        assert!(!status.install_note.is_empty());
    }

    /// Both strings are verbatim from real runs on 2026-11-24: the first from
    /// Debian 13's packaged readsb, the second from the build that worked.
    #[test]
    fn a_file_the_decoder_stopped_writing_is_not_drawn_as_the_sky_now() {
        let base = std::env::temp_dir().join(format!("adsb-record-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        // `report` takes APP DATA and reads its own `adsb/` directory.
        let adsb_dir = dir(&base);
        std::fs::create_dir_all(&adsb_dir).unwrap();
        // A file from an earlier session with no decoder running here: the
        // shape a deploy, a crash or a killed decoder leaves behind. Its two
        // placeable rows must NOT be drawn.
        std::fs::write(adsb_dir.join("aircraft.json"), FIXTURE).unwrap();
        let report = report(&base).unwrap();
        assert!(!report.running);
        assert!(report.aircraft.is_empty());
        assert!(report.note.contains("2 aircraft"), "{}", report.note);
        assert!(report.note.contains("not shown"), "{}", report.note);

        // The live shapes a test cannot reach through a real session.
        assert_eq!(report_note(true, 2, Some(1)), "2 aircraft in range.");
        assert!(report_note(true, 2, Some(90)).contains("not written it for 90s"));
        assert!(report_note(true, 0, Some(2)).contains("No aircraft are being heard"));
        assert!(report_note(false, 0, None).contains("Nothing is listening"));
    }

    #[test]
    fn a_decoder_built_without_rtlsdr_is_named_as_the_wrong_build() {
        // Verbatim from the packaged decoder, INCLUDING the `invoked by:` line
        // that repeats `rtlsdr` — the list is the only part that decides it.
        let debian = "SDR type 'rtlsdr' not recognized; supported SDR types are:\n  modesbeast\n  gnshulc\n  ifile\n  none\nERROR: Unknown device type:rtlsdr\ninvoked by: readsb --device-type rtlsdr --write-json /tmp/adsb";
        assert!(decoder_has_no_rtlsdr(debian));
        // A build WITH the radio lists it, and a bad argument there is not a
        // wrong build — that mistake would send the reader to reinstall a
        // decoder that works.
        let working = "SDR type 'zzz' not recognized; supported SDR types are:\n  rtlsdr\n  modesbeast";
        assert!(!decoder_has_no_rtlsdr(working));
        assert!(!decoder_has_no_rtlsdr(""));

        // The hint is a command that yields an RTL-SDR reader, not the package
        // measured to lack one — a paste that cannot work is worse than none.
        if !cfg!(target_os = "windows") {
            let hint = install_hint();
            assert!(hint.contains("RTLSDR=yes"), "hint builds with the radio: {hint}");
            assert!(
                !hint.trim_end().ends_with("apt install readsb"),
                "the Debian package has no librtlsdr: {hint}"
            );
            assert!(install_note().contains("WITHOUT RTL-SDR"));
        }
    }

    /// The ledger the watcher writes, verbatim from the bench (2026-11-24): one
    /// `at\tkind\tline` row per event behind a header, which a line count would
    /// have called an event of its own.
    #[test]
    fn the_usb_row_names_the_drops_the_watcher_counted() {
        let ledger = "at\tkind\tline\n\
            2026-11-24T16:45:38,630423-07:00\tenable-failed\tusb usb1-port2: Cannot enable. Maybe the USB cable is bad?\n\
            2026-11-24T16:45:53,110721-07:00\tdisconnect\tusb 1-2: USB disconnect, device number 17\n\
            2026-11-24T16:45:54,887081-07:00\tpower-cycle\tusb usb1-port2: attempt power cycle\n\
            2026-11-24T16:45:56,734388-07:00\tgave-up\tusb usb1-port2: unable to enumerate USB device\n";
        let counts = count_ledger(ledger);
        assert_eq!(counts.events, 4, "the header is not an event");
        assert_eq!(counts.disconnects, 1);
        assert_eq!(counts.enable_failures, 1);
        assert_eq!(counts.gave_up, 1);
        assert_eq!(
            counts.newest.as_deref(),
            Some("2026-11-24T16:45:56,734388-07:00")
        );

        // Absent: the sentence a person needs, with the counts and the newest
        // stamp rather than "no dongle".
        let off = usb_note(true, None, &counts);
        assert!(off.contains("NOT on the USB bus"), "{off}");
        assert!(off.contains("1 disconnect(s)"), "{off}");
        assert!(off.contains("Cannot enable"), "{off}");
        assert!(off.contains("2026-11-24T16:45:56"), "{off}");

        // Present: named by the product string the kernel prints, and the
        // drops are only mentioned when there was more than one.
        let on = usb_note(true, Some(("1-2", "NESDR SMArt v5")), &counts);
        assert!(
            on.starts_with("NESDR SMArt v5 is on the USB bus (1-2)."),
            "{on}"
        );
        let quiet = LedgerCounts::default();
        assert_eq!(
            usb_note(true, Some(("1-2", "NESDR SMArt v5")), &quiet),
            "NESDR SMArt v5 is on the USB bus (1-2)."
        );

        // Nothing counted yet is a different sentence: no stick seen AND no
        // drops recorded, so the reader is pointed at the watcher.
        let nothing = usb_note(true, None, &quiet);
        assert!(nothing.contains("No RTL-SDR is enumerated"), "{nothing}");
        assert!(nothing.contains("dongle-usb-watch.sh"), "{nothing}");
        // A platform with no bus to read must not claim a stick is missing.
        let unread = usb_note(false, None, &quiet);
        assert!(unread.contains("not read here"), "{unread}");

        // `usb_link` reads the real sysfs and THIS ledger, so the wiring is
        // proven without a dongle: the counts must come from the file.
        let dir = std::env::temp_dir().join(format!("adsb-usb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("dongle-usb-events.tsv"), ledger).unwrap();
        let link = usb_link(&dir);
        assert_eq!(link.events, 4);
        assert_eq!(link.disconnects, 1);
        assert!(link.ledger.is_some());
        assert!(!link.note.is_empty());
        // No ledger is not an error, and it means no counts.
        let bare = std::env::temp_dir().join(format!("adsb-usb-bare-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&bare);
        std::fs::create_dir_all(&bare).unwrap();
        let empty = usb_link(&bare);
        assert_eq!(empty.events, 0);
        assert!(empty.ledger.is_none());
        assert_eq!(empty.enumerated, rtl_on_bus().is_some());
    }

    /// The bell's rule, pinned without a dongle: the bench's stick announced
    /// itself twenty-odd times in a day, so a return that took ten seconds is
    /// the hub's normal noise and only a real absence is news.
    #[test]
    fn the_bell_rings_only_for_a_stick_that_was_really_away() {
        let product = ("1-2", "NESDR SMArt v5");
        // Absent for an afternoon, back now: the one case that rings.
        let back = return_is_news(false, Some(product), 4 * 3600, RETURN_NOTICE_SECS)
            .expect("an afternoon off the bus is news");
        assert_eq!(back.port, "1-2");
        assert_eq!(back.product, "NESDR SMArt v5");
        assert_eq!(back.absent_secs, 4 * 3600);

        // A blink is the re-enumerating hub, not news.
        assert_eq!(return_is_news(false, Some(product), 10, RETURN_NOTICE_SECS), None);
        // Exactly the threshold is a return, not a hair short of one.
        assert!(return_is_news(false, Some(product), RETURN_NOTICE_SECS, RETURN_NOTICE_SECS).is_some());
        assert!(return_is_news(false, Some(product), RETURN_NOTICE_SECS - 1, RETURN_NOTICE_SECS).is_none());
        // A stick that stayed present changed nothing, and one that is still
        // away has not returned.
        assert_eq!(return_is_news(true, Some(product), 4 * 3600, RETURN_NOTICE_SECS), None);
        assert_eq!(return_is_news(false, None, 4 * 3600, RETURN_NOTICE_SECS), None);
        // The wire names the fields the page reads.
        let json = serde_json::to_string(&back).unwrap();
        assert!(json.contains("\"absentSecs\":14400"), "{json}");
        assert!(json.contains("\"product\""), "{json}");
    }

    #[test]
    fn a_status_with_nothing_running_says_what_to_do() {
        let dir = std::env::temp_dir().join(format!("adsb-status-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let status = status(&dir);
        assert!(!status.running);
        assert!(status.note.contains("Start") || status.note.contains("No ADS-B decoder"));
        assert_eq!(status.updated_secs_ago, None);
        assert!(status.log_path.is_some());
        // `installed` is the machine's answer, so it is only asserted to be
        // consistent with the message chosen for it.
        if !status.installed {
            assert!(status.note.contains("No ADS-B decoder"));
        }
    }
}
