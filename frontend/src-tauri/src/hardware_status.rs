//! What this machine is actually doing with its silicon — read on demand by
//! About's "Hardware acceleration" card, never polled.
//!
//! Two questions the UI could not answer before, both learned the hard way on
//! the media-box bench:
//!
//!   * **Is the CPU being held down by firmware?** An OptiPlex 7070 sat at
//!     800 MHz for weeks because `IA32_MISC_ENABLE` bit 38 ("Turbo Mode
//!     Disable") was set by the BIOS: intel_pstate read HWP_CAPABILITIES
//!     highest = 8, reported `cpuinfo_max_freq` 800000, and every inference
//!     and transcode ran 4x slower than the hardware allows. Nothing in the
//!     app surfaced that — `no_turbo` even reads as a normal `0`, because the
//!     clamp lives one layer below the driver's own switch.
//!   * **Which video path is live?** The OTA transcode silently picks VAAPI
//!     when the render node can actually encode, and falls back to libx264
//!     otherwise; the *reason* for a fallback (no node, driver broken, or the
//!     process not in the `render` group) was only ever in stderr.
//!
//! Everything here is best-effort: a missing file, a VM without cpufreq, or a
//! box where the MSR device needs root reports `null` rather than guessing.

use serde::Serialize;
use std::path::Path;

/// `IA32_MISC_ENABLE`, bit 38 = "Turbo Mode Disable" (firmware-set).
const MSR_IA32_MISC_ENABLE: u64 = 0x1A0;
/// `MSR_POWER_CTL`, bit 0 = BD PROCHOT (obey an external PROCHOT# assertion).
const MSR_POWER_CTL: u64 = 0x1FC;
const MSR_TURBO_DISABLE_BIT: u32 = 38;

/// The CPU clocks as the kernel reports them, plus the two firmware bits when
/// they can be read (`/dev/cpu/0/msr` is root-only, so usually `None`).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CpuStatus {
    pub model: String,
    pub threads: usize,
    /// The ceiling the firmware advertises (`cpuinfo_max_freq`).
    pub max_mhz: Option<u32>,
    /// The ceiling the driver will actually use (`scaling_max_freq`).
    pub scaling_max_mhz: Option<u32>,
    /// Current clock — the proof that the package left its floor.
    pub cur_mhz: Option<u32>,
    pub governor: Option<String>,
    /// `intel_pstate/no_turbo`; `None` where the file does not exist.
    pub no_turbo: Option<bool>,
    /// `IA32_MISC_ENABLE` bit 38. `None` without MSR access.
    pub turbo_disable: Option<bool>,
    /// `MSR_POWER_CTL` bit 0. `None` without MSR access.
    pub bd_prochot: Option<bool>,
    /// "ok" | "clamped" | "unknown"
    pub state: String,
    /// What to do about a clamp, in the user's terms.
    pub hint: Option<String>,
}

/// The video encode path a live TV session would take right now.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VideoStatus {
    /// "vaapi" (iGPU) | "v4l2m2m" (VPU, Raspberry Pi-class) | "libx264".
    pub encode: String,
    /// The node backing a hardware encode: the render node for VAAPI, the
    /// `*-codec-encode` `/dev/videoN` for the VPU.
    pub device: Option<String>,
    /// Whether the process may open that node (`render` / `video` group).
    pub node_access: Option<bool>,
    pub note: String,
}

/// Where the sound and the picture are actually going.
///
/// A kiosk box's two most common "broken" reports are "no sound" and "no
/// picture", and both are usually a ROUTING answer, not a hardware one: the
/// HDA card keeps its analog profile until something switches it, and a
/// display that went to standby is a connector state. Reading that here means
/// the answer does not need a shell on the box.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutputStatus {
    /// The default sink's full name (`…hdmi-stereo`, `…analog-stereo`).
    pub sink: Option<String>,
    /// The audio server's own name (`pactl info` → `Server Name`), e.g.
    /// "PulseAudio (on PipeWire 1.0.5)". `None` = no server answered at all,
    /// which is the one sound fault no sink or level can describe.
    pub server: Option<String>,
    /// The card's active profile (`output:hdmi-stereo`).
    pub profile: Option<String>,
    /// "hdmi" | "analog" | "usb" | "bluetooth" | "other" | "unknown".
    pub sound: String,
    /// The default sink is MUTED, which is the state that reads as "no sound"
    /// while every level on the box looks fine.
    pub sink_muted: bool,
    /// The default microphone is muted, so nothing is captured.
    pub source_muted: bool,
    /// Connected displays as `HDMI-A-2 1920x1080`.
    pub displays: Vec<String>,
    pub note: Option<String>,
}

/// The IR receiver a TV tuner brings — its remote is an ordinary evdev
/// keyboard — plus whether the buttons a viewer presses are decoded to the
/// keys the app acts on.
///
/// This is the answer to "my remote does nothing" without a shell on the box.
/// Two things make that happen, and both are visible here: the enabled rc
/// protocol must be the one the remote speaks (a receiver decodes ONE at a
/// time, and the kernel boots an em28xx in rc-5 while many bundled remotes
/// speak NEC), and the buttons have to decode to keys the webview can receive
/// at all (an rc `KEY_OK` has no keysym, so `scripts/ir-remote-keymap.sh`
/// remaps them).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IrStatus {
    /// `rc0`.
    pub device: String,
    /// The receiver's input name, e.g. "Hauppauge WinTV-dualHD 01595 ATSC/QAM".
    pub name: Option<String>,
    /// As sysfs prints it, e.g. `rc-5 [nec] rc-6` — brackets mark enabled ones.
    pub protocols: String,
    /// The enabled decoders, unwrapped from those brackets.
    pub enabled: Vec<String>,
    /// Keys the app acts on that this keymap does not produce (empty = usable).
    pub missing: Vec<String>,
    /// False when the keymap could not be read, so `missing` means nothing.
    pub keymap_read: bool,
    /// Whether the `ir-keytable` BINARY exists at all.
    ///
    /// `keymap_read: false` has two causes and they are different fixes: no
    /// tool (install it) and a keymap this process may not read (its user is
    /// not in the `input` group). Collapsing them sent a reader to apt for a
    /// permission problem.
    pub keymap_tool: bool,
}

/// Every key a remote must be able to produce for the app to be usable with
/// one: the D-pad, OK and Back, the transport keys, CC and the guide.
const IR_REQUIRED: [&str; 9] = [
    "KEY_UP",
    "KEY_DOWN",
    "KEY_LEFT",
    "KEY_RIGHT",
    "KEY_ENTER",
    "KEY_ESC",
    "KEY_PLAYPAUSE",
    "KEY_F2",
    "KEY_F3",
];

/// Which of `IR_REQUIRED` a keymap lacks. Pure over the key names the driver
/// reported, so a missing OK (the frozen-firmware case) is testable.
fn missing_bindings<'a, I>(present: I) -> Vec<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let present: std::collections::HashSet<&str> = present.into_iter().collect();
    IR_REQUIRED
        .iter()
        .filter(|key| !present.contains(**key))
        .map(|key| key.to_string())
        .collect()
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HardwareStatus {
    pub cpu: CpuStatus,
    pub video: VideoStatus,
    pub output: OutputStatus,
    /// The receiver to act on — the first of `receivers`.
    ///
    /// Absent on a box with no IR receiver (and on any non-Linux host).
    pub ir: Option<IrStatus>,
    /// EVERY rc receiver the kernel registered, best first.
    ///
    /// A box can carry two: the tuner's own receiver (which its driver may
    /// refuse outright) and a USB IR dongle beside it. Reading only the first
    /// device described the dead one while a usable remote sat one device
    /// further on, and there was no way to tell that from About.
    pub receivers: Vec<IrStatus>,
    /// Whether the remap is reapplied at boot — `thedorey-ir-keymap.service`
    /// installed AND enabled.
    ///
    /// A remap is DRIVER state, so a reboot or a replug restores the stock
    /// table: `missing: []` is a fact about THIS boot unless this is true.
    /// `None` means the host could not be asked (no systemd), never "absent".
    pub keymap_boot: Option<bool>,
}

/// Classify the clocks. Pure so both branches are testable without touching
/// the running machine.
///
/// Order matters: the firmware bit is the real answer, `no_turbo` is the
/// driver's switch (which the firmware bit *overrides*), and a
/// `cpuinfo_max_freq` at or below 1 GHz can only be a latched clamp — no
/// x86 part this app runs on is that slow.
fn clock_state(
    max_mhz: Option<u32>,
    no_turbo: Option<bool>,
    turbo_disable: Option<bool>,
    bd_prochot: Option<bool>,
) -> (&'static str, Option<String>) {
    if turbo_disable == Some(true) {
        return (
            "clamped",
            Some(
                "Firmware set IA32_MISC_ENABLE bit 38 (Turbo Mode Disable), so the package is \
                 held at its lowest ratio. scripts/media-box-cpu-unlock.sh clears the bit, and its \
                 systemd unit keeps it cleared across boots."
                    .to_string(),
            ),
        );
    }
    if no_turbo == Some(true) {
        return (
            "clamped",
            Some(
                "intel_pstate's no_turbo is 1 — echo 0 > \
                 /sys/devices/system/cpu/intel_pstate/no_turbo to open the ceiling."
                    .to_string(),
            ),
        );
    }
    if matches!(max_mhz, Some(mhz) if mhz <= 1_000) {
        let mhz = max_mhz.unwrap_or(0);
        return (
            "clamped",
            Some(format!(
                "The kernel advertises a {mhz} MHz ceiling, which is a latched clamp: the bits \
                 are fixed but intel_pstate still holds the caps it read at boot. Run \
                 scripts/media-box-cpu-unlock.sh as root (it bounces the driver so the new caps are \
                 re-read) and reboot if it does not take."
            )),
        );
    }
    if bd_prochot == Some(true) {
        return (
            "degraded",
            Some(
                "BD PROCHOT is asserted (MSR_POWER_CTL bit 0), so an external signal from the \
                 EC/VRM can still pin the package at its lowest ratio. The unlock script clears \
                 it; the CPU's own thermal throttling is unaffected."
                    .to_string(),
            ),
        );
    }
    if max_mhz.is_none() && no_turbo.is_none() {
        return ("unknown", None);
    }
    ("ok", None)
}

#[cfg(target_os = "linux")]
fn read_text(path: &str) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

#[cfg(target_os = "linux")]
fn read_mhz(path: &str) -> Option<u32> {
    read_text(path)?
        .parse::<u32>()
        .ok()
        .filter(|khz| *khz > 0)
        .map(|khz| khz / 1000)
}

/// One MSR, via a seek+read on `/dev/cpu/0/msr`. Needs the `msr` module AND
/// root, so failure is the normal case and never an error to the caller.
#[cfg(target_os = "linux")]
fn read_msr(reg: u64) -> Option<u64> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open("/dev/cpu/0/msr").ok()?;
    file.seek(SeekFrom::Start(reg)).ok()?;
    let mut buf = [0u8; 8];
    file.read_exact(&mut buf).ok()?;
    Some(u64::from_le_bytes(buf))
}

#[cfg(not(target_os = "linux"))]
fn read_msr(_reg: u64) -> Option<u64> {
    None
}

#[cfg(target_os = "linux")]
fn cpu_model() -> String {
    if let Some(text) = read_text("/proc/cpuinfo") {
        if let Some(model) = text
            .lines()
            .find_map(|l| l.split_once(':').filter(|(k, _)| k.trim() == "model name"))
            .map(|(_, v)| v.trim().to_string())
        {
            return model;
        }
    }
    "CPU".to_string()
}

#[cfg(windows)]
fn cpu_model() -> String {
    std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_else(|_| "CPU".to_string())
}

#[cfg(not(any(target_os = "linux", windows)))]
fn cpu_model() -> String {
    "CPU".to_string()
}

#[cfg(target_os = "linux")]
fn clock_mhz(which: &str) -> Option<u32> {
    read_mhz(&format!("/sys/devices/system/cpu/cpu0/cpufreq/{which}"))
}

#[cfg(not(target_os = "linux"))]
fn clock_mhz(_which: &str) -> Option<u32> {
    None
}

#[cfg(target_os = "linux")]
fn no_turbo() -> Option<bool> {
    read_text("/sys/devices/system/cpu/intel_pstate/no_turbo").map(|v| v == "1")
}

#[cfg(not(target_os = "linux"))]
fn no_turbo() -> Option<bool> {
    None
}

#[cfg(target_os = "linux")]
fn governor() -> Option<String> {
    read_text("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor")
}

#[cfg(not(target_os = "linux"))]
fn governor() -> Option<String> {
    None
}

/// May this process open `device`? Compares the node's group against our own
/// supplementary groups — the exact failure that made VAAPI and Vulkan look
/// broken on media-box (permission denied on `/dev/dri/renderD128`).
#[cfg(target_os = "linux")]
fn may_open(device: &Path) -> Option<bool> {
    use std::os::unix::fs::MetadataExt;
    let gid = std::fs::metadata(device).ok()?.gid();
    let status = read_text("/proc/self/status")?;
    let groups = status
        .lines()
        .find_map(|l| l.strip_prefix("Groups:"))?
        .split_whitespace()
        .filter_map(|g| g.parse::<u32>().ok())
        .collect::<Vec<_>>();
    Some(groups.contains(&gid) || gid == 0)
}

#[cfg(not(target_os = "linux"))]
fn may_open(_device: &Path) -> Option<bool> {
    None
}

fn cpu_status() -> CpuStatus {
    let max_mhz = clock_mhz("cpuinfo_max_freq");
    let scaling_max_mhz = clock_mhz("scaling_max_freq");
    let no_turbo = no_turbo();
    let turbo_disable =
        read_msr(MSR_IA32_MISC_ENABLE).map(|bits| (bits >> MSR_TURBO_DISABLE_BIT) & 1 == 1);
    let bd_prochot = read_msr(MSR_POWER_CTL).map(|bits| bits & 1 == 1);
    let (state, hint) = clock_state(max_mhz, no_turbo, turbo_disable, bd_prochot);
    CpuStatus {
        model: cpu_model(),
        threads: std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1),
        max_mhz,
        scaling_max_mhz,
        cur_mhz: clock_mhz("scaling_cur_freq"),
        governor: governor(),
        no_turbo,
        turbo_disable,
        bd_prochot,
        state: state.to_string(),
        hint,
    }
}

/// The path a live TV transcode would take right now: the encoder the probe
/// actually chose, or the software chain plus the reason it was chosen.
fn video_status() -> VideoStatus {
    use crate::media::{HwChoice, HwVideoEncoder, HwVideoKind};
    match crate::media::ota_live_hw_encoder() {
        Some(HwVideoEncoder::Vaapi(path)) => VideoStatus {
            encode: "vaapi".to_string(),
            node_access: may_open(&path),
            device: Some(path.display().to_string()),
            note: "Hardware H.264 (h264_vaapi, QP 26) — bitrate-matched to libx264's CRF 23. \
                   Decode stays in software because VAAPI decode measured slower than the CPU \
                   here; audio (AAC) has no hardware codec on these iGPUs."
                .to_string(),
        },
        Some(HwVideoEncoder::V4l2M2m) => {
            let node = crate::media::v4l2m2m_encoder_node();
            let access = node.as_deref().and_then(may_open);
            let device = node
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "/dev/video* (the encoder node)".to_string());
            let note = if access == Some(false) {
                format!(
                    "Hardware H.264 on the VPU (h264_v4l2m2m, 3500k) at {device} — but this \
                     process is not in that node's group, so the encoder cannot open it. Add \
                     the user to `video` and restart the app."
                )
            } else {
                format!(
                    "Hardware H.264 on the VPU (h264_v4l2m2m, 3500k) at {device}; a throwaway \
                     frame proves the encoder answers. The VPU repeats its parameter sets, yet \
                     ffmpeg's HLS muxer drops them, so the encode leaves on a pipe as MPEG-TS \
                     and a second ffmpeg `-c copy` pass writes the segments. Decode (broadcast \
                     MPEG-2) and audio (AAC) stay in software: 1080i decodes ~5x realtime here, \
                     and the bcm2835 decoder refuses MPEG-2 outright (`mpeg2_v4l2m2m` fails \
                     with EINVAL: Invalid argument) — the encode is the part worth moving."
                )
            };
            VideoStatus {
                encode: "v4l2m2m".to_string(),
                device: Some(device),
                node_access: access,
                note,
            }
        }
        None => {
            let choice = crate::media::hw_choice(std::env::var("THEDOREY_HW_VIDEO").ok().as_deref());
            let vaapi_off = std::env::var("THEDOREY_OTA_VAAPI")
                .map(|v| matches!(v.as_str(), "0" | "false"))
                .unwrap_or(false);
            let vpu_node = crate::media::v4l2m2m_encoder_node();
            let default_node = Path::new("/dev/dri/renderD128");
            let note = match choice {
                HwChoice::Off => "Software H.264 (libx264, CRF 23) — THEDOREY_HW_VIDEO pins \
                                  software (an unrecognised value does too, so a typo cannot \
                                  pick an encoder you did not ask for)."
                    .to_string(),
                HwChoice::Only(HwVideoKind::Vaapi) => "Software H.264 (libx264, CRF 23) — \
                                                       THEDOREY_HW_VIDEO=vaapi is pinned, but no \
                                                       working VAAPI encoder is present."
                    .to_string(),
                HwChoice::Only(HwVideoKind::V4l2M2m) => "Software H.264 (libx264, CRF 23) — \
                                                        THEDOREY_HW_VIDEO=v4l2m2m is pinned, but \
                                                        the VPU did not pass its probe."
                    .to_string(),
                HwChoice::Auto if default_node.exists() && may_open(default_node) == Some(false) => {
                    "Software H.264 (libx264, CRF 23) — the render node exists but this process \
                     is not in its group, so VAAPI cannot open it. Add the user to `render` and \
                     restart the app."
                        .to_string()
                }
                HwChoice::Auto if vpu_node.is_some() => format!(
                    "Software H.264 (libx264, CRF 23) — {} exists but the VPU did not pass its \
                     throwaway-frame probe, so the live transcode stays on the CPU.",
                    vpu_node.as_ref().unwrap().display()
                ),
                HwChoice::Auto if vaapi_off => "Software H.264 (libx264, CRF 23) — \
                                                THEDOREY_OTA_VAAPI=0 disables the iGPU encoder \
                                                and this machine has no VPU encoder."
                    .to_string(),
                HwChoice::Auto => "Software H.264 (libx264, CRF 23) — no working hardware \
                                   encoder on this machine (each candidate is probed with one \
                                   throwaway frame; a present node is not a working driver)."
                    .to_string(),
            };
            VideoStatus {
                encode: "libx264".to_string(),
                device: None,
                node_access: may_open(default_node),
                note,
            }
        }
    }
}

/// What a sink name says about where the sound goes. The name is the only
/// honest source: a box can have HDMI and analog sinks at once, and which one
/// PipeWire picked is the whole question.
fn sink_kind(sink: Option<&str>) -> &'static str {
    let Some(sink) = sink else {
        return "unknown";
    };
    let lower = sink.to_ascii_lowercase();
    if lower.contains("hdmi") {
        "hdmi"
    } else if lower.contains("analog") {
        "analog"
    } else if lower.contains("usb") {
        "usb"
    } else if lower.contains("bluez") {
        "bluetooth"
    } else {
        "other"
    }
}

/// The displays that are actually attached, as `connector mode`. Pure over
/// what sysfs said, so the "connected but no mode" case is testable.
fn display_summary(connectors: &[(String, String, Option<String>)]) -> Vec<String> {
    connectors
        .iter()
        .filter(|(_, status, _)| status.trim() == "connected")
        .map(|(name, _, mode)| match mode {
            Some(mode) => format!("{name} {mode}"),
            None => name.clone(),
        })
        .collect()
}

/// `output -> "WxH"` for every output a wlroots compositor is driving, from
/// `wlr-randr`'s mode list. Pure over its output, so the parse is testable.
///
/// The `(current)` marker is what matters: a connector's FIRST mode is its
/// PREFERRED one, and the compositor can drive something else — `cage` does
/// exactly that once `scripts/thedorey-kiosk-session` pins 1080p on a 4K TV, so
/// reading the preference made About claim "HDMI-A-1 3840x2160" while the
/// screen was 1920x1080.
pub fn parse_compositor_modes(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut output = String::new();
    for line in text.lines() {
        // A mode line is indented; an output line is not, and names the output
        // first (``HDMI-A-1 "…"``).
        if !line.starts_with(' ') && !line.trim().is_empty() {
            output = line.split_whitespace().next().unwrap_or_default().to_string();
            continue;
        }
        if output.is_empty() || !line.contains("current") {
            continue;
        }
        let Some(size) = line.split_whitespace().find(|word| {
            let (w, h) = match word.split_once('x') {
                Some(pair) => pair,
                None => return false,
            };
            !w.is_empty()
                && !h.is_empty()
                && w.chars().all(|c| c.is_ascii_digit())
                && h.chars().all(|c| c.is_ascii_digit())
        }) else {
            continue;
        };
        out.push((output.clone(), size.to_string()));
        output.clear();
    }
    out
}

/// Ask the running compositor what it is actually driving. Empty when there is
/// none to ask (an X11 desktop, a plain server) — the caller then falls back to
/// the connector's preferred mode.
#[cfg(target_os = "linux")]
fn compositor_modes() -> Vec<(String, String)> {
    // The human-readable output, not `--json`: every wlr-randr version prints
    // this one, and a kiosk box is not the place to depend on a flag that
    // arrived later.
    let Ok(out) = crate::media::no_console(std::process::Command::new("wlr-randr")).output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    parse_compositor_modes(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(target_os = "linux")]
fn drm_connectors() -> Vec<(String, String, Option<String>)> {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return Vec::new();
    };
    let live = compositor_modes();
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        // card0-HDMI-A-2, card0-DP-1, … — one directory per connector. The
        // bare `card0` device and `renderD128` node have no status file.
        if !name.starts_with("card") || !name.contains('-') {
            continue;
        }
        let path = entry.path();
        let Ok(status) = std::fs::read_to_string(path.join("status")) else {
            continue;
        };
        let preferred = std::fs::read_to_string(path.join("modes"))
            .ok()
            .and_then(|m| m.lines().next().map(|l| l.trim().to_string()))
            .filter(|m| !m.is_empty());
        let short = name.split_once('-').map(|(_, c)| c).unwrap_or(&name).to_string();
        // What the compositor drives beats what the display would prefer.
        let mode = live
            .iter()
            .find(|(output, _)| *output == short)
            .map(|(_, size)| size.clone())
            .or(preferred);
        out.push((short, status.trim().to_string(), mode));
    }
    out.sort();
    out
}

#[cfg(not(target_os = "linux"))]
fn drm_connectors() -> Vec<(String, String, Option<String>)> {
    Vec::new()
}

/// `pactl <args>` output, first line. Absent binary, no audio server or a
/// different OS all answer None rather than an error.
#[cfg(target_os = "linux")]
fn pactl(args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("pactl").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

#[cfg(not(target_os = "linux"))]
fn pactl(_args: &[&str]) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
fn active_profile() -> Option<String> {
    let out = std::process::Command::new("pactl")
        .arg("list")
        .arg("cards")
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.trim().strip_prefix("Active Profile:"))
        .map(|p| p.trim().to_string())
}

#[cfg(not(target_os = "linux"))]
fn active_profile() -> Option<String> {
    None
}

/// `pactl get-sink-mute` / `get-source-mute`.
///
/// An unreadable answer is `None`, never "muted": with no audio server the
/// question cannot be asked, and a page that claimed a mute would send somebody
/// after a setting that is not the problem.
#[cfg(target_os = "linux")]
fn pactl_mute(which: &str, target: &str) -> Option<bool> {
    let out = pactl(&[which, target])?;
    Some(out.to_ascii_lowercase().contains("mute: yes"))
}

#[cfg(not(target_os = "linux"))]
fn pactl_mute(_which: &str, _target: &str) -> Option<bool> {
    None
}

/// The audio server's own name. `None` when none answers — a different answer
/// from "no default sink chosen yet", because there is nothing to choose.
#[cfg(target_os = "linux")]
fn pactl_server() -> Option<String> {
    let out = std::process::Command::new("pactl").arg("info").output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| {
            l.trim()
                .strip_prefix("Server Name:")
                .map(|name| name.trim().to_string())
        })
        .filter(|name| !name.is_empty())
}

#[cfg(not(target_os = "linux"))]
fn pactl_server() -> Option<String> {
    None
}

/// What "no server" means, in the sentence a person needs — and nothing when
/// one answered.
///
/// A missing audio server is the one sound fault where every level on the box
/// is irrelevant: there is no sink to unmute and no profile to switch, so a
/// card that only reported routing said "unknown" and sent somebody after a
/// driver (bench 2026-11-22: PulseAudio was simply not running).
fn server_note(server: Option<&str>) -> Option<String> {
    if server.is_some() {
        return None;
    }
    Some(
        "No sound server is running in this session, so nothing can play or be recorded — \
         every sink and level on the box is irrelevant until one answers. Start it with \
         `systemctl --user start pulseaudio.socket pulseaudio.service` (or your pipewire \
         units), and check that the unit has XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS."
            .to_string(),
    )
}

/// What a mute means, in the sentence a person needs — and nothing at all when
/// neither end is muted, because then the routing note is the answer.
///
/// A muted sink is indistinguishable from a broken one on a kiosk: the levels
/// are set, the sink exists, and nothing is audible. Same for the microphone,
/// which is the assistant's whole input.
fn mute_note(sink_muted: bool, source_muted: bool) -> Option<String> {
    match (sink_muted, source_muted) {
        (true, true) => Some(
            "Both the sound output and the microphone are MUTED: every level looks fine and \
             nothing is audible or recorded. `pactl set-sink-mute @DEFAULT_SINK@ 0` and \
             `pactl set-source-mute @DEFAULT_SOURCE@ 0` unmute them."
                .to_string(),
        ),
        (true, false) => Some(
            "The sound output is MUTED — the sink exists and the level is set, so nothing is \
             audible. `pactl set-sink-mute @DEFAULT_SINK@ 0` unmutes it."
                .to_string(),
        ),
        (false, true) => Some(
            "The microphone is MUTED, so nothing is recorded and the assistant cannot hear the \
             room. `pactl set-source-mute @DEFAULT_SOURCE@ 0` unmutes it."
                .to_string(),
        ),
        (false, false) => None,
    }
}

/// The audio/display routing, with one sentence explaining what it means.
fn output_status() -> OutputStatus {
    let server = pactl_server();
    let sink = pactl(&["get-default-sink"]);
    let profile = active_profile();
    let sound = sink_kind(sink.as_deref()).to_string();
    // A mute is read even when the sink could not be named: an audio server can
    // answer the mute question while the default sink is still being chosen.
    let sink_muted = pactl_mute("get-sink-mute", "@DEFAULT_SINK@").unwrap_or(false);
    let source_muted = pactl_mute("get-source-mute", "@DEFAULT_SOURCE@").unwrap_or(false);
    let displays = display_summary(&drm_connectors());
    let note = match sound.as_str() {
        "hdmi" => Some(
            "Sound is on the display's own speakers. A box with no monitor attached falls \
             back to the analog output (scripts/thedorey-hdmi-audio keeps the two in step on \
             a kiosk)."
                .to_string(),
        ),
        "analog" => Some(
            "Sound is on the analog output — no display with audio is attached (an HDMI \
             sink only exists while the connector reports a monitor's ELD)."
                .to_string(),
        ),
        "unknown" => Some(
            "No audio server answered, so the sink is unknown. On Linux that is usually \
             XDG_RUNTIME_DIR missing from the service's environment."
                .to_string(),
        ),
        _ => None,
    };
    // Order matters: a server that is not there outranks a mute (nothing can
    // be unmuted) and the routing (there is no sink to route), which is the
    // whole reason the server is read separately.
    #[cfg(target_os = "linux")]
    let server_missing = server_note(server.as_deref());
    #[cfg(not(target_os = "linux"))]
    let server_missing: Option<String> = None;
    OutputStatus {
        sink,
        server,
        profile,
        sound,
        sink_muted,
        source_muted,
        displays,
        // The mute is the answer to "no sound" while the routing is only the
        // explanation of where it WOULD come out, so it is said first.
        note: server_missing
            .or_else(|| mute_note(sink_muted, source_muted))
            .or(note),
    }
}

#[cfg(test)]
mod mute_tests {
    use super::*;

    #[test]
    fn a_muted_sink_or_microphone_is_named_and_a_working_one_says_nothing() {
        let both = mute_note(true, true).unwrap();
        assert!(both.contains("Both the sound output and the microphone"), "got {both}");
        let sink = mute_note(true, false).unwrap();
        assert!(sink.contains("sound output is MUTED"), "got {sink}");
        assert!(!sink.contains("microphone is MUTED"), "one end was muted: {sink}");
        let source = mute_note(false, true).unwrap();
        assert!(source.contains("microphone is MUTED"), "got {source}");
        assert_eq!(mute_note(false, false), None, "a working box says nothing extra");
    }

    #[test]
    fn no_sound_server_is_named_and_a_running_one_says_nothing() {
        let none = server_note(None).unwrap();
        assert!(none.contains("No sound server"), "got {none}");
        assert!(none.contains("pulseaudio.socket"), "the fix is named: {none}");
        assert!(
            none.contains("nothing can play or be recorded"),
            "a reader has to know the consequence: {none}"
        );
        assert_eq!(
            server_note(Some("PulseAudio (on PipeWire 1.0.5)")),
            None,
            "a working server says nothing extra"
        );
    }
}

/// The audio/display routing alone — no video probe, so a page can read it on
/// every visit (the home page does, and a kiosk visits home after a restart).
pub fn av_status() -> OutputStatus {
    output_status()
}

/// The four facts a box owner checks without a shell, for the header's status
/// chip: the clock, free space on the library's volume, load and CPU
/// temperature.
///
/// Deliberately SEPARATE from `hardware_status`: that one runs a throwaway
/// ffmpeg frame for the video path and must never be polled, while this is a
/// few sysfs/proc reads and is safe on a timer. Every field is optional — a
/// missing `/sys/class/thermal`, a non-Linux shell, an unreadable volume — and
/// the chip drops whatever it cannot state rather than showing a zero.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatus {
    /// The shell's clock (`Date.now()` on the same box).
    pub now_ms: i64,
    pub cores: usize,
    pub load1: Option<f64>,
    pub load5: Option<f64>,
    pub load15: Option<f64>,
    /// Package/SoC temperature in Celsius.
    pub cpu_temp_c: Option<f32>,
    /// Free and total bytes on the volume the LIBRARY writes to (a capture
    /// filling the disk is what makes this worth showing).
    pub disk_free_bytes: Option<u64>,
    pub disk_total_bytes: Option<u64>,
    pub disk_path: Option<String>,
    pub uptime_secs: Option<u64>,
    /// The IR receiver About's card would name, for the chip's tooltip.
    /// Absent on a box with none (and on any non-Linux host).
    pub ir: Option<IrStatus>,
    /// Whether that keymap remap is reapplied at boot. `None` = the host could
    /// not be asked (no systemd), which must not read as "not installed".
    pub keymap_boot: Option<bool>,
}

/// Time, load, CPU temperature, the library's disk and the IR remote. No video
/// probe and no ffmpeg: the only subprocess it may spawn is the IR read, which
/// is memoised for a minute (`ir_chip_state`) because the chip polls this every
/// 30 s. `hardware_status` stays the uncached probe About's Refresh presses.
pub fn system_status(app: &crate::AppHandle) -> SystemStatus {
    let dir = crate::commands::recording_dir(app.clone()).path;
    let usage = crate::media::disk_usage_at(Path::new(&dir));
    let (load1, load5, load15) = crate::ollama::loads_now();
    let (ir, keymap_boot) = ir_chip_state();
    SystemStatus {
        now_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        cores: std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1),
        load1,
        load5,
        load15,
        cpu_temp_c: cpu_temp_c(),
        disk_free_bytes: usage.map(|(free, _)| free),
        disk_total_bytes: usage.map(|(_, total)| total),
        disk_path: Some(dir),
        uptime_secs: uptime_secs(),
        ir,
        keymap_boot,
    }
}

/// The IR half of the header chip, read at most once a minute.
///
/// The chip polls `system_status` every 30 s from every open page, while the IR
/// probe spawns `ir-keytable` once per receiver plus `systemctl` for the boot
/// unit — tens of milliseconds, but not a thing to do twice a minute per tab.
/// About reads `hardware_status` directly and stays uncached, so its Refresh is
/// always a real probe.
#[cfg(target_os = "linux")]
fn ir_chip_state() -> (Option<IrStatus>, Option<bool>) {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    static MEMO: Mutex<Option<(Instant, (Option<IrStatus>, Option<bool>))>> = Mutex::new(None);
    let mut guard = match MEMO.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some((at, value)) = guard.as_ref() {
        if at.elapsed() < Duration::from_secs(60) {
            return value.clone();
        }
    }
    let receivers = ir_receivers();
    let value = (receivers.first().cloned(), keymap_boot_unit());
    *guard = Some((Instant::now(), value.clone()));
    value
}

#[cfg(not(target_os = "linux"))]
fn ir_chip_state() -> (Option<IrStatus>, Option<bool>) {
    (None, None)
}

/// The package/SoC temperature. `thermal_zone*/temp` is millidegrees; the
/// zones are ranked so an `acpitz` reading never hides `x86_pkg_temp` or a
/// Pi's `cpu-thermal`. A value outside 0-150 C is a bad read, not a hot box.
#[cfg(target_os = "linux")]
fn cpu_temp_c() -> Option<f32> {
    let mut best: Option<(u8, f32)> = None;
    for entry in std::fs::read_dir("/sys/class/thermal").ok()?.flatten() {
        let zone = entry.path();
        let kind = std::fs::read_to_string(zone.join("type"))
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let Ok(raw) = std::fs::read_to_string(zone.join("temp")) else {
            continue;
        };
        let Ok(value) = raw.trim().parse::<f32>() else {
            continue;
        };
        let celsius = if value > 1_000.0 { value / 1_000.0 } else { value };
        if !(0.0..=150.0).contains(&celsius) {
            continue;
        }
        let rank = if kind.contains("pkg") || kind.contains("coretemp") {
            0
        } else if kind.contains("cpu") || kind.contains("soc") || kind.contains("x86") {
            1
        } else {
            2
        };
        if best.map(|(best_rank, _)| rank < best_rank).unwrap_or(true) {
            best = Some((rank, celsius));
        }
    }
    best.map(|(_, celsius)| celsius)
}

#[cfg(not(target_os = "linux"))]
fn cpu_temp_c() -> Option<f32> {
    None
}

/// Seconds since boot, for the chip's tooltip. `/proc/uptime`'s first field.
#[cfg(target_os = "linux")]
fn uptime_secs() -> Option<u64> {
    std::fs::read_to_string("/proc/uptime")
        .ok()?
        .split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()
        .map(|secs| secs as u64)
}

#[cfg(not(target_os = "linux"))]
fn uptime_secs() -> Option<u64> {
    None
}

/// Read the whole thing. Each probe is a handful of sysfs reads plus (for the
/// video path) one throwaway ffmpeg frame, so this is on-demand only.
pub fn hardware_status() -> HardwareStatus {
    let receivers = ir_receivers();
    HardwareStatus {
        cpu: cpu_status(),
        video: video_status(),
        output: output_status(),
        // Best first, so the card's primary row is the one to act on.
        ir: receivers.first().cloned(),
        receivers,
        keymap_boot: keymap_boot_unit(),
    }
}

/// Every rc receiver the kernel registered, best first: one whose keymap
/// decodes every key the app needs, then one whose keymap could be read, then
/// one nothing could be read from.
///
/// The ORDER is the point. A tuner's own receiver can be registered and still
/// refused by its driver (the em28xx WinTV-dualHD: "Remote control support is
/// not available for this card"), and a USB IR dongle plugged in beside it
/// enumerates as `rc1` — so a reader that took the first device described the
/// dead one and never mentioned the working one.
#[cfg(target_os = "linux")]
fn ir_receivers() -> Vec<IrStatus> {
    ir_receivers_in(std::path::Path::new("/sys/class/rc"))
}

/// The device scan over any sysfs root, so it is testable without an rc.
#[cfg(target_os = "linux")]
fn ir_receivers_in(root: &std::path::Path) -> Vec<IrStatus> {
    let mut devices: Vec<String> = match std::fs::read_dir(root) {
        Ok(entries) => entries
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("rc"))
            .collect(),
        Err(_) => return Vec::new(),
    };
    devices.sort();
    let tool = ir_keytable_present();
    let mut out: Vec<IrStatus> = devices
        .iter()
        .filter_map(|device| read_receiver(root, device, tool))
        .collect();
    out.sort_by(|a, b| {
        receiver_rank(a)
            .cmp(&receiver_rank(b))
            .then_with(|| a.device.cmp(&b.device))
    });
    out
}

/// 0 when this receiver decodes every key the app acts on, 1 when its keymap
/// could be read, 2 when it could not — the sort that puts a usable remote
/// first, and the same verdict the card's pill draws.
fn receiver_rank(receiver: &IrStatus) -> u8 {
    if !receiver.keymap_read {
        2
    } else if receiver.missing.is_empty() {
        0
    } else {
        1
    }
}

/// Does the tool exist at all? A non-zero exit is irrelevant — an old
/// ir-keytable that refuses `--version` still exists and can still read a
/// keymap — so only the spawn matters here.
#[cfg(target_os = "linux")]
fn ir_keytable_present() -> bool {
    std::process::Command::new("ir-keytable")
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok()
}

/// A boot unit is in force only when it is BOTH installed and enabled: a
/// `static` unit has no `[Install]` section and never runs at boot, and a
/// disabled one is a file that does nothing. Pure over the file check and
/// `systemctl is-enabled`'s printed word, so the whole table is testable.
fn boot_unit_ready(installed: bool, printed: Option<&str>) -> Option<bool> {
    if !installed {
        return Some(false);
    }
    Some(matches!(
        printed.map(str::trim),
        Some("enabled") | Some("enabled-runtime")
    ))
}

/// The oneshot unit `scripts/ir-remote-keymap.sh --install` writes. It is what
/// decides whether a bound keymap survives a reboot.
#[cfg(target_os = "linux")]
fn keymap_boot_unit() -> Option<bool> {
    let installed =
        std::path::Path::new("/etc/systemd/system/thedorey-ir-keymap.service").exists();
    if !installed {
        return Some(false);
    }
    let printed = std::process::Command::new("systemctl")
        .args(["is-enabled", "thedorey-ir-keymap.service"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string());
    boot_unit_ready(installed, printed.as_deref())
}

#[cfg(not(target_os = "linux"))]
fn keymap_boot_unit() -> Option<bool> {
    None
}

/// One receiver's sysfs facts plus what `ir-keytable` says about its keymap.
///
/// `ir-keytable -r` needs no root (it only reads), and its absence is not an
/// error: the card then shows the protocol and says the keymap was not read,
/// which is still enough to spot "the wrong decoder is enabled".
#[cfg(target_os = "linux")]
fn read_receiver(root: &std::path::Path, device: &str, keymap_tool: bool) -> Option<IrStatus> {
    let dir = root.join(device);
    let protocols = std::fs::read_to_string(dir.join("protocols"))
        .ok()?
        .trim()
        .to_string();
    let enabled: Vec<String> = protocols
        .split_whitespace()
        .filter(|token| token.starts_with('['))
        .map(|token| token.trim_matches(|c| c == '[' || c == ']').to_string())
        .collect();
    // The name hangs off the receiver's INPUT node (rc0/input26/name).
    let name = std::fs::read_dir(&dir)
        .ok()
        .and_then(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .find(|entry| entry.starts_with("input"))
        })
        .and_then(|input| std::fs::read_to_string(dir.join(input).join("name")).ok())
        .map(|name| name.trim().to_string());

    let (keymap_read, missing) = match std::process::Command::new("ir-keytable")
        .args(["-s", device, "-r"])
        .output()
    {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let keys: Vec<&str> = text
                .lines()
                .filter_map(|line| line.split_once(" = "))
                .filter_map(|(_, rest)| rest.split_whitespace().next())
                .collect();
            (true, missing_bindings(keys))
        }
        _ => (false, Vec::new()),
    };

    Some(IrStatus {
        device: device.to_string(),
        name,
        protocols,
        enabled,
        missing,
        keymap_read,
        keymap_tool,
    })
}

#[cfg(not(target_os = "linux"))]
fn ir_receivers() -> Vec<IrStatus> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The bench case this exists for: a kiosk pinned to 1080p on a 4K TV. The
    /// connector's first (preferred) mode said 3840x2160 while the compositor
    /// was driving 1920x1080, so About claimed a resolution the screen was not
    /// running.
    #[test]
    fn the_mode_the_compositor_drives_beats_the_one_the_display_prefers() {
        let out = parse_compositor_modes(
            "HDMI-A-1 \"Dell U2720Q\"\n  Modes:\n    \
                   3840x2160 px, 30.000000 Hz (preferred)\n    \
                   1920x1080 px, 60.000000 Hz (current)\n  Position: 0,0\n\
             HDMI-A-2 \"Unknown\"\n  Modes:\n    1280x720 px, 60.000000 Hz (current)\n",
        );
        assert_eq!(
            out,
            vec![
                ("HDMI-A-1".to_string(), "1920x1080".to_string()),
                ("HDMI-A-2".to_string(), "1280x720".to_string()),
            ]
        );
        // A display with no current mode (compositor not driving it, or an
        // older wlr-randr) yields nothing rather than a guess.
        assert!(parse_compositor_modes("HDMI-A-1 \"x\"\n  Modes:\n    3840x2160 px, 60.000000 Hz\n").is_empty());
    }

    #[test]
    fn firmware_turbo_disable_wins_over_a_clean_no_turbo() {
        let (state, hint) = clock_state(Some(3_700), Some(false), Some(true), None);
        assert_eq!(state, "clamped");
        assert!(hint.unwrap().contains("bit 38"), "names the bit");
    }

    #[test]
    fn the_driver_switch_alone_is_reported_as_a_clamp() {
        let (state, hint) = clock_state(Some(3_700), Some(true), Some(false), None);
        assert_eq!(state, "clamped");
        assert!(hint.unwrap().contains("no_turbo"));
    }

    /// The media-box case: the bits were fixed but the driver still advertised
    /// 800 MHz, so `no_turbo` read as a healthy 0.
    #[test]
    fn a_sub_ghz_ceiling_is_a_latched_clamp() {
        let (state, hint) = clock_state(Some(800), Some(false), Some(false), None);
        assert_eq!(state, "clamped");
        let hint = hint.expect("a clamp must explain itself");
        assert!(hint.contains("latched"), "{hint}");
    }

    #[test]
    fn bd_prochot_is_reported_without_calling_the_cpu_clamped() {
        let (state, hint) = clock_state(Some(3_700), Some(false), Some(false), Some(true));
        assert_eq!(state, "degraded");
        assert!(hint.unwrap().contains("PROCHOT"));
    }

    #[test]
    fn a_healthy_box_is_ok_and_a_blind_one_says_unknown() {
        assert_eq!(
            clock_state(Some(3_700), Some(false), Some(false), Some(false)).0,
            "ok"
        );
        assert_eq!(clock_state(None, None, None, None).0, "unknown");
        // No cpufreq at all (a VM) is not a clamp — it is nothing to report.
        assert_eq!(clock_state(None, None, None, Some(false)).0, "unknown");
    }

    /// A keymap that carries every key the app needs reports nothing, and the
    /// one that is missing OK/Back (a fresh receiver, before the remap) names
    /// exactly those — the report a viewer can act on.
    #[test]
    fn the_remote_report_names_only_the_keys_that_are_missing() {
        let full = [
            "KEY_UP", "KEY_DOWN", "KEY_LEFT", "KEY_RIGHT", "KEY_ENTER", "KEY_ESC",
            "KEY_PLAYPAUSE", "KEY_F2", "KEY_F3",
        ];
        assert!(missing_bindings(full).is_empty());

        // The stock Hauppauge table: CH+/−, OK and exit exist, nothing else does.
        let stock = ["KEY_CHANNELUP", "KEY_CHANNELDOWN", "KEY_OK", "KEY_EXIT"];
        let missing = missing_bindings(stock);
        assert!(missing.contains(&"KEY_ENTER".to_string()), "KEY_OK is not KEY_ENTER");
        assert!(missing.contains(&"KEY_ESC".to_string()));
        assert!(missing.contains(&"KEY_F2".to_string()));
        assert_eq!(missing.len(), IR_REQUIRED.len());
    }

    /// Two receivers on one box is the case this exists for: the tuner's own
    /// receiver is rc0 and a USB dongle is rc1, so both are read and each keeps
    /// its own protocols and name.
    #[cfg(target_os = "linux")]
    #[test]
    fn every_receiver_on_the_box_is_read() {
        let root = std::env::temp_dir().join(format!("thedorey-rc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (device, protocols, name) in [
            ("rc0", "[rc-5] nec rc-6\n", "WinTV-dualHD"),
            ("rc1", "rc-5 [nec] rc-6\n", "MCE IR"),
        ] {
            std::fs::create_dir_all(root.join(device).join("input9")).unwrap();
            std::fs::write(root.join(device).join("protocols"), protocols).unwrap();
            std::fs::write(root.join(device).join("input9").join("name"), name).unwrap();
        }
        let rows = ir_receivers_in(&root);
        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(rows.len(), 2, "both receivers are read, not just the first");
        let rc0 = rows.iter().find(|r| r.device == "rc0").expect("rc0");
        assert_eq!(rc0.protocols, "[rc-5] nec rc-6");
        assert_eq!(rc0.enabled, vec!["rc-5".to_string()]);
        assert_eq!(rc0.name.as_deref(), Some("WinTV-dualHD"));
        let rc1 = rows.iter().find(|r| r.device == "rc1").expect("rc1");
        assert_eq!(rc1.enabled, vec!["nec".to_string()]);
    }

    /// A refused tuner receiver (missing every key the app needs) must not lead
    /// a receiver that can drive the app, and one whose keymap could not be read
    /// is below both: `missing` means nothing there.
    #[test]
    fn a_receiver_that_can_drive_the_app_ranks_before_one_that_cannot() {
        let receiver = |device: &str, missing: Vec<&str>, keymap_read: bool| IrStatus {
            device: device.to_string(),
            name: None,
            protocols: "rc-5 [nec] rc-6".to_string(),
            enabled: vec!["nec".to_string()],
            missing: missing.into_iter().map(|k| k.to_string()).collect(),
            keymap_read,
            keymap_tool: true,
        };
        let usable = receiver("rc1", Vec::new(), true);
        let partial = receiver("rc2", vec!["KEY_ENTER"], true);
        let unread = receiver("rc3", Vec::new(), false);
        assert!(receiver_rank(&usable) < receiver_rank(&partial));
        assert!(receiver_rank(&partial) < receiver_rank(&unread));
    }

    /// `keymap_read: false` has two causes and they are different fixes: no
    /// ir-keytable at all (install it) and a keymap this process may not read
    /// (its user is not in `input`). The wire carries both so the card can stop
    /// sending somebody to apt for a permission problem.
    #[test]
    fn an_unreadable_keymap_is_not_reported_as_a_missing_tool() {
        let unread = IrStatus {
            device: "rc0".to_string(),
            name: Some("WinTV-dualHD".to_string()),
            protocols: "[rc-5] nec rc-6".to_string(),
            enabled: vec!["rc-5".to_string()],
            missing: Vec::new(),
            keymap_read: false,
            keymap_tool: true,
        };
        let json = serde_json::to_value(&unread).expect("serializes");
        assert_eq!(json["keymapRead"], false);
        assert_eq!(
            json["keymapTool"], true,
            "the tool exists, so this failure is a permission: {json}"
        );
    }

    /// A reboot restores the stock keymap, so `missing: []` is a fact about
    /// THIS boot unless the oneshot unit is installed AND enabled. A file that
    /// is present but disabled (or `static`, which has no [Install]) re-applies
    /// nothing, and saying otherwise sends a reader away from the real fix.
    #[test]
    fn a_boot_unit_counts_only_when_it_is_installed_and_enabled() {
        assert_eq!(boot_unit_ready(false, None), Some(false));
        assert_eq!(boot_unit_ready(true, Some("enabled")), Some(true));
        assert_eq!(boot_unit_ready(true, Some("enabled-runtime")), Some(true));
        assert_eq!(boot_unit_ready(true, Some("disabled")), Some(false));
        assert_eq!(boot_unit_ready(true, Some("static")), Some(false));
        assert_eq!(boot_unit_ready(true, Some("not-found")), Some(false));
        // No systemd to ask: installed is still not "in force".
        assert_eq!(boot_unit_ready(true, None), Some(false));
    }

    /// The page reads `keymapBoot`, and this struct carried no `rename_all`,
    /// so the field went out as `keymap_boot` and About's row never drew (the
    /// live probe answered `null` for a key that was not there). Its other
    /// fields are single words, which is why nobody had noticed.
    #[test]
    fn the_hardware_wire_names_are_the_ones_the_page_reads() {
        let json = serde_json::to_value(hardware_status()).expect("serializes");
        for key in ["cpu", "video", "output", "ir", "receivers", "keymapBoot"] {
            assert!(json.get(key).is_some(), "the page reads `{key}`: {json}");
        }
        assert!(
            json["keymapBoot"].is_boolean() || json["keymapBoot"].is_null(),
            "{}",
            json["keymapBoot"]
        );
        assert!(
            json.get("keymap_boot").is_none(),
            "snake_case is not the wire: {json}"
        );
    }

    /// The live half, run ON the box: its own receiver must read its keymap
    /// completely. A user without `input` fails here naming the group; the same
    /// binary under `systemd-run --property=SupplementaryGroups=input` passes,
    /// which is how a group added to the account is proved BEFORE the next
    /// login (a reboot is the other way, and a remote shell cannot take it).
    #[test]
    #[ignore]
    #[cfg(target_os = "linux")]
    fn live_receiver_reports_its_keymap() {
        let receivers = ir_receivers();
        if receivers.is_empty() {
            eprintln!("SKIPPED — no rc receiver on this box");
            return;
        }
        for receiver in &receivers {
            eprintln!("{receiver:?}");
        }
        let leader = &receivers[0];
        assert!(leader.keymap_tool, "ir-keytable is not installed");
        assert!(
            leader.keymap_read,
            "{}: ir-keytable could not read the keymap — is this user in `input`?",
            leader.device
        );
        assert!(
            leader.missing.is_empty(),
            "{} does not decode {:?}",
            leader.device,
            leader.missing
        );
    }

    #[test]
    fn the_sink_name_is_what_says_where_the_sound_goes() {
        assert_eq!(sink_kind(Some("alsa_output.pci-0000_00_1f.3.hdmi-stereo")), "hdmi");
        assert_eq!(sink_kind(Some("alsa_output.pci-0000_00_1f.3.analog-stereo")), "analog");
        assert_eq!(sink_kind(Some("bluez_output.AA_BB.1")), "bluetooth");
        assert_eq!(sink_kind(None), "unknown");
    }

    #[test]
    fn only_attached_displays_are_reported() {
        let connectors = vec![
            ("HDMI-A-1".to_string(), "disconnected".to_string(), Some("1920x1080".into())),
            ("HDMI-A-2".to_string(), "connected".to_string(), Some("1920x1080".into())),
            // Connected with no mode is still attached: a display that has not
            // finished its handshake must not read as unplugged.
            ("DP-1".to_string(), "connected".to_string(), None),
        ];
        assert_eq!(
            display_summary(&connectors),
            vec!["HDMI-A-2 1920x1080".to_string(), "DP-1".to_string()]
        );
    }

    /// The header's chip is a handful of sysfs/proc reads, and every fact it
    /// cannot read is ABSENT rather than a zero. On the box this app runs on
    /// all four are readable, so the answer is one a person can recognise: some
    /// space free out of more, three finite load figures, an uptime that has
    /// already started. A probe that quietly answered `Some(0)` everywhere
    /// would draw "0 GB free · 0.00" on a healthy box.
    #[test]
    fn the_status_chip_reads_the_box_behind_it() {
        let dir = std::env::temp_dir();
        let (one, five, fifteen) = crate::ollama::loads_now();
        #[cfg(target_os = "linux")]
        {
            // statvfs is the Linux probe this chip and the recorder share.
            let (free, total) =
                crate::media::disk_usage_at(&dir).expect("the temp dir sits on a volume");
            assert!(total > 0, "a volume reports its own size");
            assert!(free <= total, "{free} bytes free of {total}");

            // /proc/loadavg is always there on Linux; without it the chip's
            // line is nothing but a clock, which is the failure this pins.
            assert!(one.is_some() && five.is_some() && fifteen.is_some());
            let uptime = uptime_secs().expect("/proc/uptime is readable");
            assert!(uptime > 0, "a booted box has been up for some time");
            // A thermal zone is optional (a VM may have none) — but a reading
            // that exists must be a temperature, not a millidegree value the
            // `/ 1000` missed or a 1e9 sensor glitch.
            if let Some(temp) = cpu_temp_c() {
                assert!((0.0..=150.0).contains(&temp), "{temp} C reads as a bad probe");
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            assert_eq!((one, five, fifteen), (None, None, None));
            assert_eq!(uptime_secs(), None);
            assert_eq!(disk_usage_at_or_none(&dir), None);
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn disk_usage_at_or_none(dir: &std::path::Path) -> Option<(u64, u64)> {
        crate::media::disk_usage_at(dir)
    }

    /// The page's model mirrors the struct, so these names are the WIRE: a
    /// rename here is a chip that silently draws nothing, and every field must
    /// be present with `null` for the facts this box cannot read.
    #[test]
    fn the_status_wire_names_are_the_ones_the_page_reads() {
        let status = SystemStatus {
            now_ms: 1_700_000_000_000,
            cores: 6,
            load1: Some(1.5),
            load5: None,
            load15: None,
            cpu_temp_c: Some(52.0),
            disk_free_bytes: Some(46 * 1024 * 1024 * 1024),
            disk_total_bytes: Some(100 * 1024 * 1024 * 1024),
            disk_path: Some("/home/user/thedorey-recordings".to_string()),
            uptime_secs: Some(3_600),
            ir: None,
            keymap_boot: None,
        };
        let json = serde_json::to_value(&status).expect("serializes");
        for key in [
            "nowMs",
            "cores",
            "load1",
            "load5",
            "load15",
            "cpuTempC",
            "diskFreeBytes",
            "diskTotalBytes",
            "diskPath",
            "uptimeSecs",
            "ir",
            "keymapBoot",
        ] {
            assert!(json.get(key).is_some(), "the page reads `{key}`: {json}");
        }
        assert_eq!(json["cpuTempC"], 52.0);
        assert_eq!(json["load5"], serde_json::Value::Null);
        // The chip's IR half: absent is NULL, never a zero or an empty object.
        assert_eq!(json["ir"], serde_json::Value::Null);
        assert_eq!(json["keymapBoot"], serde_json::Value::Null);
    }

    #[test]
    fn the_video_path_names_one_encoder_and_a_reason() {
        let video = video_status();
        assert!(
            matches!(video.encode.as_str(), "vaapi" | "v4l2m2m" | "libx264"),
            "{}",
            video.encode
        );
        assert!(!video.note.is_empty(), "a fallback must say why");
        if video.encode == "libx264" {
            assert!(video.device.is_none());
        } else {
            assert!(video.device.is_some());
            // The note names the encoder that is live — VAAPI on an iGPU box,
            // the VPU on a Pi — instead of the software chain either way.
            assert!(video.note.contains("Hardware"), "{}", video.note);
        }
    }
}
