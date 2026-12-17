//! Is the hardware on the USB bus?
//!
//! Two devices matter to this app and both are USB: the ATSC tuner (a Hauppauge
//! WinTV-dualHD, `2040:826d`) and the SDR stick (an RTL2838, `0bda:2838`) that
//! radio, ADS-B and `rtl_power` drive through librtlsdr. Either one can be off
//! the bus for a reason that has nothing to do with the app — a loose cable, a
//! hub that refused to enumerate it, a stick left in another box — and from the
//! sofa that reads as "the app is broken" because every list it draws is empty.
//!
//! This module is a DIRECTORY READ and nothing else. It deliberately does not
//! run `rtl_test` (3.4 s a call, and on a box where the kernel's DVB drivers hold
//! the stick it BLOCKS FOR EVER in D state: bench 2026-11-30 left sixteen wedged
//! probes behind) and it does not touch an adapter node. `/sys/bus/usb/devices`
//! answers "is it on the bus" in microseconds, which is what a banner checked at
//! startup needs.
//!
//! It also never reads the device's `product` attribute, and that is not an
//! oversight. `idVendor`/`idProduct` are the descriptor fields the kernel cached
//! at enumeration (plain memory), while `product` is a STRING DESCRIPTOR fetched
//! from the device by control transfer — so on the same wedged box it blocks too.
//! Measured 2026-12-01 on this bench, in the exact state the `rtl_test` line above
//! describes: the probe thread sat in `product_show` for over a minute and
//! `usb_health` never answered, i.e. the banner meant to explain a dead USB stack
//! hung on it. The name therefore comes from the ids (`product_label`).
//!
//! What it can NOT answer is whether the device works: a stick that enumerates
//! and fails to tune reads as present here, and that is the honest boundary —
//! `media_health` (a real probe) is the answer to that, and it is the one the
//! page must not call on a loop.

use serde::Serialize;

/// Realtek's vendor id and the product ids an RTL2832-based SDR enumerates as
/// (the Nooelec NESDR SMArt on the bench answers `0bda:2838`).
const SDR_VENDOR: &str = "0bda";
const SDR_PRODUCTS: [&str; 4] = ["2832", "2838", "2831", "2837"];

/// Hauppauge's vendor id. The WinTV-dualHD is `2040:826d`; other WinTV models
/// answer other product ids under the same vendor, and every one of them is a
/// tuner this app can use, so the vendor alone decides.
const TUNER_VENDOR: &str = "2040";

/// One device's presence, with the port and the name this app gives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsbDevice {
    pub present: bool,
    /// The sysfs name, e.g. `1-8` — the port a person re-seats.
    pub port: Option<String>,
    /// What this app calls the device, from its ids ("RTL2838 DVB-T"). Not
    /// the kernel's own `product` attribute — that is a control transfer and
    /// can block behind a wedged driver (see the module docs).
    pub product: Option<String>,
}

impl UsbDevice {
    fn absent() -> Self {
        Self {
            present: false,
            port: None,
            product: None,
        }
    }
}

/// Both devices, plus one sentence for the banner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsbHealth {
    /// Whether this platform's USB bus is read at all. Windows has no `/sys`,
    /// and a box that cannot read a bus must not report a missing device.
    pub probed: bool,
    pub sdr: UsbDevice,
    pub tuner: UsbDevice,
    /// Which of the two is missing, by name (`sdr`, `tuner`). Empty when both
    /// enumerate, or when this platform cannot be asked.
    pub missing: Vec<String>,
    pub note: String,
}

/// Whether a sysfs entry is the SDR: Realtek's vendor, one of the RTL2832
/// product ids.
fn is_sdr(vendor: &str, product: &str) -> bool {
    vendor == SDR_VENDOR && SDR_PRODUCTS.contains(&product)
}

/// Whether a sysfs entry is the tuner: Hauppauge's vendor, any product.
fn is_tuner(vendor: &str, _product: &str) -> bool {
    vendor == TUNER_VENDOR
}

/// The label for a device this app knows, from its ids alone.
///
/// The kernel's `product` attribute would spell the device exactly, but reading
/// it is a control transfer to the DEVICE and returns nothing at all while the
/// USB stack is wedged — which is the one state this module is asked about. So
/// the name is a lookup: microseconds, no bus traffic, and a person still reads
/// which device to re-seat beside the port it is on.
pub(crate) fn product_label(vendor: &str, product: &str) -> Option<String> {
    let name = match (vendor, product) {
        (SDR_VENDOR, "2832") => "RTL2832 SDR",
        (SDR_VENDOR, "2838") => "RTL2838 DVB-T",
        (SDR_VENDOR, "2831") => "RTL2831 SDR",
        (SDR_VENDOR, "2837") => "RTL2837 SDR",
        (TUNER_VENDOR, _) => "Hauppauge WinTV tuner",
        _ => return None,
    };
    Some(name.to_string())
}

/// Read one device off the bus. `None` when the bus itself cannot be read, so
/// "not asked" never becomes "absent".
fn find(dir: &std::path::Path, matches: impl Fn(&str, &str) -> bool) -> Option<UsbDevice> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        let vendor = std::fs::read_to_string(path.join("idVendor")).unwrap_or_default();
        let vendor = vendor.trim();
        let product = std::fs::read_to_string(path.join("idProduct")).unwrap_or_default();
        let product = product.trim();
        if !matches(vendor, product) {
            continue;
        }
        return Some(UsbDevice {
            present: true,
            port: Some(entry.file_name().to_string_lossy().to_string()),
            product: product_label(vendor, product),
        });
    }
    Some(UsbDevice::absent())
}

/// One sentence for the kiosk banner. Pure, so every branch is pinned without
/// hardware — and so a platform that cannot read a bus never claims a device is
/// missing.
fn health_note(probed: bool, sdr: &UsbDevice, tuner: &UsbDevice) -> String {
    if !probed {
        return "This platform's USB bus is not read here, so a missing tuner or SDR is answered \
                by the app's own probes (Media health, About)."
            .to_string();
    }
    match (sdr.present, tuner.present) {
        (true, true) => String::new(),
        (false, false) => "Neither the TV tuner nor the SDR is on the USB bus. Live TV, scheduled \
                           recordings and radio all need at least one of them — re-seat both \
                           cables, then reload this page."
            .to_string(),
        (false, true) => "The SDR is not on the USB bus, so radio, the 1090 MHz aircraft map and \
                          a spectrum sweep cannot work. The TV tuner is present, so live TV and \
                          recordings still do — re-seat the SDR's cable, then reload this page."
            .to_string(),
        (true, false) => "The TV tuner is not on the USB bus, so live TV, a channel scan and \
                          scheduled recordings cannot work. The SDR is present, so radio still \
                          does — re-seat the tuner's cable, then reload this page."
            .to_string(),
    }
}

/// Probe the bus now. Cheap enough to call on a page load: a handful of sysfs
/// reads, no subprocess, no adapter claim.
pub fn probe() -> UsbHealth {
    let dir = std::path::Path::new("/sys/bus/usb/devices");
    let probed = dir.is_dir();
    let (sdr, tuner) = if probed {
        (
            find(dir, is_sdr).unwrap_or_else(UsbDevice::absent),
            find(dir, is_tuner).unwrap_or_else(UsbDevice::absent),
        )
    } else {
        (UsbDevice::absent(), UsbDevice::absent())
    };
    let mut missing = Vec::new();
    if probed && !sdr.present {
        missing.push("sdr".to_string());
    }
    if probed && !tuner.present {
        missing.push("tuner".to_string());
    }
    let note = health_note(probed, &sdr, &tuner);
    UsbHealth {
        probed,
        sdr,
        tuner,
        missing,
        note,
    }
}

/// The answer to a USB-port reset. `ok` is true only when the port was
/// toggled AND the stick enumerated again, because a toggle that leaves
/// nothing on the bus has not brought the radio back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DongleReset {
    pub ok: bool,
    pub port: Option<String>,
    pub product: Option<String>,
    pub was_present: bool,
    pub present: bool,
    pub note: String,
}

/// Ask the kernel to re-enumerate one USB port: `authorized` 0 then 1.
///
/// The unit toggle resets the port's device state without unplugging the
/// cable, which is the only software reseat available when the hub has no
/// power switching (`uhubctl` reports none on the bench box). It needs write
/// access to the sysfs `authorized` attribute (root), so a refusal is a
/// sentence rather than a panic.
pub fn reset() -> DongleReset {
    reset_inner(std::path::Path::new("/sys/bus/usb/devices"), 8, 250)
}

fn reset_inner(dir: &std::path::Path, polls: u32, poll_ms: u64) -> DongleReset {
    if !dir.is_dir() {
        return DongleReset {
            ok: false,
            port: None,
            product: None,
            was_present: false,
            present: false,
            note: "This platform's USB bus is not read here, so its ports cannot be reset from this app."
                .to_string(),
        };
    }
    let before = find(dir, is_sdr).unwrap_or_else(UsbDevice::absent);
    let Some(port) = before.port.clone() else {
        return DongleReset {
            ok: false,
            port: None,
            product: None,
            was_present: false,
            present: false,
            note: "The SDR is not on the USB bus now, so there is no port to reset — re-seat the cable first."
                .to_string(),
        };
    };
    let product = before.product.clone();
    let auth = dir.join(&port).join("authorized");
    if !auth.is_file() {
        return DongleReset {
            ok: false,
            port: Some(port.clone()),
            product: product.clone(),
            was_present: true,
            present: true,
            note: format!(
                "USB port {port} has no authorized switch, so this kernel cannot reset it in software — re-seat the cable."
            ),
        };
    }
    if let Err(err) = std::fs::write(&auth, "0") {
        return DongleReset {
            ok: false,
            port: Some(port.clone()),
            product: product.clone(),
            was_present: true,
            present: true,
            note: format!(
                "Could not deauthorize USB port {port}: {err}. This needs root (the app may not own the sysfs attribute)."
            ),
        };
    }
    std::thread::sleep(std::time::Duration::from_millis(50));
    if let Err(err) = std::fs::write(&auth, "1") {
        return DongleReset {
            ok: false,
            port: Some(port.clone()),
            product: product.clone(),
            was_present: true,
            present: true,
            note: format!(
                "Deauthorized USB port {port} but could not reauthorize it: {err} — re-seat the cable."
            ),
        };
    }
    let mut present = false;
    for _ in 0..polls {
        if let Some(found) = find(dir, is_sdr) {
            if found.present {
                present = true;
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(poll_ms));
    }
    let note = if present {
        match product.as_deref() {
            Some(name) => format!("Reset USB port {port} — the SDR is back on the bus ({name})."),
            None => format!("Reset USB port {port} — the SDR is back on the bus."),
        }
    } else {
        format!(
            "Reset USB port {port}, but the SDR did not enumerate again — re-seat the cable."
        )
    };
    DongleReset {
        ok: present,
        port: Some(port),
        product,
        was_present: true,
        present,
        note,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn present(port: &str, product: &str) -> UsbDevice {
        UsbDevice {
            present: true,
            port: Some(port.to_string()),
            product: Some(product.to_string()),
        }
    }

    #[test]
    fn the_two_devices_are_told_apart_by_vendor_and_product() {
        assert!(is_sdr("0bda", "2838"));
        assert!(is_sdr("0bda", "2832"));
        assert!(!is_sdr("0bda", "8153")); // a Realtek ethernet adapter
        assert!(!is_sdr("2040", "826d")); // the tuner is not an SDR
        assert!(is_tuner("2040", "826d"));
        assert!(!is_tuner("0bda", "2838"));
    }

    #[test]
    fn a_device_is_named_from_its_ids_without_touching_the_bus() {
        assert_eq!(product_label("0bda", "2838").as_deref(), Some("RTL2838 DVB-T"));
        assert_eq!(product_label("0bda", "2832").as_deref(), Some("RTL2832 SDR"));
        assert_eq!(
            product_label("2040", "826d").as_deref(),
            Some("Hauppauge WinTV tuner")
        );
        // Nothing this app drives, so nothing to name.
        assert_eq!(product_label("0bda", "8153"), None);
    }

    #[test]
    fn a_bus_that_cannot_be_read_never_calls_a_device_missing() {
        let health = UsbHealth {
            probed: false,
            sdr: UsbDevice::absent(),
            tuner: UsbDevice::absent(),
            missing: Vec::new(),
            note: health_note(false, &UsbDevice::absent(), &UsbDevice::absent()),
        };
        assert!(health.missing.is_empty());
        assert!(health.note.contains("not read here"));
    }

    #[test]
    fn each_missing_device_is_named_with_what_it_costs() {
        let tuner = present("1-5", "955D");
        let sdr = present("1-8", "RTL2838 DVB-T");
        assert_eq!(health_note(true, &sdr, &tuner), "");
        let only_tuner = health_note(true, &UsbDevice::absent(), &tuner);
        assert!(only_tuner.contains("The SDR is not on the USB bus"));
        assert!(only_tuner.contains("radio"));
        assert!(!only_tuner.contains("TV tuner is not on the USB bus"));
        let only_sdr = health_note(true, &sdr, &UsbDevice::absent());
        assert!(only_sdr.contains("The TV tuner is not on the USB bus"));
        assert!(only_sdr.contains("radio still"));
        let neither = health_note(true, &UsbDevice::absent(), &UsbDevice::absent());
        assert!(neither.contains("Neither the TV tuner nor the SDR"));
    }

    fn fake_bus(name: &str, port: Option<&str>, with_authorized: bool) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-usb-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        if let Some(port) = port {
            let dev = dir.join(port);
            std::fs::create_dir_all(&dev).unwrap();
            std::fs::write(dev.join("idVendor"), "0bda\n").unwrap();
            std::fs::write(dev.join("idProduct"), "2838\n").unwrap();
            if with_authorized {
                std::fs::write(dev.join("authorized"), "1\n").unwrap();
            }
        }
        dir
    }

    #[test]
    fn a_reset_toggles_the_port_and_reports_the_stick_back() {
        let dir = fake_bus("ok", Some("1-8"), true);
        let answer = reset_inner(&dir, 2, 1);
        assert!(answer.ok);
        assert!(answer.was_present);
        assert!(answer.present);
        assert_eq!(answer.port.as_deref(), Some("1-8"));
        assert_eq!(answer.product.as_deref(), Some("RTL2838 DVB-T"));
        assert!(answer.note.contains("back on the bus"));
        assert_eq!(
            std::fs::read_to_string(dir.join("1-8").join("authorized")).unwrap(),
            "1"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_reset_refuses_when_the_stick_is_absent() {
        let dir = fake_bus("absent", None, false);
        let answer = reset_inner(&dir, 2, 1);
        assert!(!answer.ok);
        assert!(!answer.was_present);
        assert!(!answer.present);
        assert!(answer.note.contains("not on the USB bus"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_reset_refuses_when_the_port_has_no_authorized_switch() {
        let dir = fake_bus("noauth", Some("1-8"), false);
        let answer = reset_inner(&dir, 2, 1);
        assert!(!answer.ok);
        assert!(answer.was_present);
        assert_eq!(answer.port.as_deref(), Some("1-8"));
        assert!(answer.note.contains("no authorized switch"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_reset_without_a_bus_directory_refuses() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-usb-missing-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let answer = reset_inner(&dir, 2, 1);
        assert!(!answer.ok);
        assert!(!answer.was_present);
        assert!(answer.note.contains("not read here"));
    }

    #[test]
    fn a_real_bus_read_answers_without_a_subprocess() {
        // Runs on the deployed box (has /sys) and on a dev box: whatever the
        // answer is, it must be consistent and must never claim a device on a
        // machine whose bus cannot be read.
        let health = probe();
        if health.probed {
            assert_eq!(health.sdr.present, health.sdr.port.is_some());
            assert_eq!(health.tuner.present, health.tuner.port.is_some());
        } else {
            assert!(health.missing.is_empty());
        }
        assert_eq!(health.note.is_empty(), health.missing.is_empty() && health.probed);
    }
}
