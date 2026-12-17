//! CARFAX: the report a listing points at, and what can honestly be kept of it.
//!
//! Auto.dev hands every listing a `carfaxUrl`, and that page is the only place
//! a title brand can be checked — the listings data carries no title status at
//! all. It cannot be DOWNLOADED by a program, though: carfax.com answers a
//! non-browser client with 403 and a JavaScript challenge ("Please enable JS
//! and disable any ad blocker", DataDome — bench 2026-11-13). So the shell does
//! the honest thing rather than the wishful one: it asks ONCE per car, WRITES
//! DOWN what came back, and keeps the body only when the answer really was a
//! report page. The list then says "saved" or "refused (403)", and the link —
//! which a person's own browser can render — stays in front of them.
//!
//! The record lives beside the decode cache (`<app-data>/car-carfax/<VIN>.json`,
//! page at `<VIN>.html`), because a report is a fact about the car, not about
//! the watch that happened to see it.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const TIMEOUT: Duration = Duration::from_secs(30);
/// A report page is a few hundred KB; anything past this is not a page anyone
/// wants to keep, and writing it would be a disk decision nobody made.
const MAX_PAGE_BYTES: usize = 8 * 1024 * 1024;
/// The same static identification every outbound fetch in this app sends.
const UA: &str = "Mozilla/5.0 (X11; Linux) thedorey";

/// One attempt at a car's report, whether it succeeded or not.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarfaxReport {
    pub vin: String,
    pub url: String,
    pub fetched_ms: i64,
    /// True only when a report page came back and was kept on disk.
    pub ok: bool,
    pub status: u16,
    pub bytes: usize,
    /// The saved page, when one was kept.
    pub file: Option<String>,
    /// One sentence either way — what was saved, or why nothing was.
    pub note: Option<String>,
}

/// Only carfax.com itself is ever fetched: the URL arrives in a payload from a
/// third party, and an address from a stranger is not something to point a
/// request at.
pub fn is_carfax_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    host == "carfax.com" || host.ends_with(".carfax.com")
}

/// A VIN becomes part of two file names here, so it is checked and nothing else
/// survives: a path from a payload must not be able to leave the cache dir.
fn vin_slug(vin: &str) -> Result<String, String> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 || !vin.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err("a report needs the car's 17-character VIN".into());
    }
    Ok(vin)
}

fn record_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-carfax").join(format!("{vin}.json"))
}

fn page_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-carfax").join(format!("{vin}.html"))
}

/// A page that names the car AND calls itself a vehicle history is a report. A
/// challenge page is not, however 200 it pretends to be.
fn looks_like_report(vin: &str, body: &str) -> bool {
    if body.len() < 2_000 {
        return false;
    }
    let lower = body.to_ascii_lowercase();
    lower.contains("vehicle history") && lower.contains(&vin.to_ascii_lowercase())
}

/// Why there is no saved copy. A refusal is an ANSWER about the provider, so it
/// is worded for a person rather than passed through as a status code.
fn refusal_sentence(status: u16) -> String {
    match status {
        403 | 429 => format!(
            "carfax.com answered {status} — its report page needs JavaScript, so there is no copy to download; the link opens in a browser"
        ),
        200..=299 => {
            "carfax.com answered a page that is not a report — its report needs JavaScript; the link opens in a browser".to_string()
        }
        other => format!("carfax.com answered {other} — the report was not downloaded; the link opens in a browser"),
    }
}

fn write_record(app_data: &Path, report: &CarfaxReport) {
    let path = record_path(app_data, &report.vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(report) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// Record one answer. Pure of the network, so the whole decision — saved or
/// refused, and which words say it — is pinned without asking carfax.com.
pub fn record(app_data: &Path, vin: &str, url: &str, status: u16, body: &str) -> CarfaxReport {
    let kept = status == 200 && body.len() <= MAX_PAGE_BYTES && looks_like_report(vin, body);
    let mut report = CarfaxReport {
        vin: vin.to_string(),
        url: url.to_string(),
        fetched_ms: crate::store::now_ms(),
        ok: kept,
        status,
        bytes: body.len(),
        file: None,
        note: None,
    };
    if kept {
        let path = page_path(app_data, vin);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if std::fs::write(&path, body).is_ok() {
            report.file = Some(path.to_string_lossy().into_owned());
            report.note = Some("the report page is saved on this machine".into());
        } else {
            report.ok = false;
            report.note = Some("the report page could not be written to disk".into());
        }
    } else {
        report.note = Some(refusal_sentence(status));
    }
    write_record(app_data, &report);
    report
}

/// What this machine already knows about a car's report. None = never asked.
pub fn stored(app_data: &Path, vin: &str) -> Option<CarfaxReport> {
    let vin = vin_slug(vin).ok()?;
    let text = std::fs::read_to_string(record_path(app_data, &vin)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Ask carfax.com once for one car's report, and store the answer — the page
/// when there is one, the refusal when there is not.
pub async fn fetch(app_data: &Path, vin: &str, url: &str) -> Result<CarfaxReport, String> {
    let vin = vin_slug(vin)?;
    if !is_carfax_url(url) {
        return Err("that is not a carfax.com report URL, so nothing was fetched".into());
    }
    let response = reqwest::Client::new()
        .get(url.trim())
        .header("Accept", "text/html,application/xhtml+xml")
        .header("User-Agent", UA)
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("carfax.com did not answer: {e}"))?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    Ok(record(app_data, &vin, url.trim(), status, &body))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("car-carfax-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A URL out of a listing payload is a stranger's address, so only the one
    /// host it claims to be is ever asked — and only over https.
    #[test]
    fn only_a_carfax_url_is_followed() {
        assert!(is_carfax_url(
            "https://www.carfax.com/VehicleHistory/p/Report.cfx?vin=1N6AD07W16C433558&partner=FRD_2"
        ));
        assert!(is_carfax_url("https://carfax.com/VehicleHistory/p/Report.cfx?vin=X"));
        assert!(!is_carfax_url("http://www.carfax.com/VehicleHistory/p/Report.cfx"));
        assert!(!is_carfax_url("https://carfax.com.evil.example/report"));
        assert!(!is_carfax_url("https://www.carfax.co.uk/report"));
        assert!(!is_carfax_url("not a url"));
        // The VIN is part of a file name, so a path in it cannot escape the dir.
        assert!(vin_slug("../../etc/passwd").is_err());
        assert_eq!(vin_slug(" 1n6ad07w16c433558 ").unwrap(), "1N6AD07W16C433558");
    }

    /// The live bench answer: 403 with an "enable JS" challenge. That is a
    /// refusal to RECORD, never an error to lose, and it says why in words.
    #[test]
    fn a_refusal_is_recorded_and_says_why() {
        let dir = dir("refused");
        let vin = "1N6AD07W16C433558";
        let url = "https://www.carfax.com/VehicleHistory/p/Report.cfx?vin=1N6AD07W16C433558";
        let report = record(&dir, vin, url, 403, "<html><body>Please enable JS and disable any ad blocker</body></html>");
        assert!(!report.ok);
        assert_eq!(report.status, 403);
        assert!(report.file.is_none());
        let note = report.note.clone().unwrap();
        assert!(note.contains("403"), "the status is quoted: {note}");
        assert!(note.contains("browser"), "and so is what to do instead: {note}");
        // Asking again is not a second question: the record is on disk.
        assert_eq!(stored(&dir, vin), Some(report));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A report that really came back is kept, file and all — and a 200 that is
    /// a challenge page is NOT called a report.
    #[test]
    fn a_page_is_kept_only_when_it_is_a_report() {
        let dir = dir("kept");
        let vin = "1N6AD07W16C433558";
        let url = "https://www.carfax.com/VehicleHistory/p/Report.cfx?vin=1N6AD07W16C433558";
        let body = format!(
            "<html><head><title>Vehicle History Report</title></head><body>{}</body></html>",
            format!("{} VIN {vin}", "vehicle history report ".repeat(200))
        );
        let report = record(&dir, vin, url, 200, &body);
        assert!(report.ok);
        let file = report.file.clone().expect("a kept report names its file");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), body);
        assert_eq!(stored(&dir, vin).unwrap().file, Some(file));

        // A 200 challenge page has no VIN and no report in it: not a report.
        let fake = record(&dir, vin, url, 200, &format!("<html>{}</html>", "x".repeat(3_000)));
        assert!(!fake.ok, "a 200 that is not a report is not saved");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
