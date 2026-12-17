//! THE ORIGINAL WINDOW STICKER (the Monroney label) for a listed VIN.
//!
//! A used listing tells you the year, the miles and a price; the label the car
//! was sold with tells you what it was BUILT with — every option, the paint,
//! the base price. `windowsticker.org` serves those factory PDFs (and decodes a
//! VIN for free): 200 lookups a day without a key, 1,000 with one, and the PDF
//! itself is not counted at all (bench/API docs 2026-11-13).
//!
//! What this module keeps is the PDF on this machine —
//! `<app-data>/car-sticker/<VIN>.pdf` — plus one JSON record of what the service
//! said, so a row can draw "saved (512 KB, BLACK)" or "no factory label for
//! this VIN" without asking again. Coverage is real but narrow: twenty makes,
//! and a make can stop serving labels without warning (the service's own docs
//! name Ford, which stopped on 2026-09-21), so "no label" is a normal answer and
//! is worded as one rather than as a failure.
//!
//! Only `windowsticker.org` is ever fetched, and a VIN is validated before it
//! becomes a file name.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const BASE: &str = "https://windowsticker.org";
const TIMEOUT: Duration = Duration::from_secs(25);
/// A label PDF is a few hundred KB; anything past this is not a label anyone
/// wants on a card, and writing it would be a disk decision nobody made.
const MAX_PDF: usize = 12 * 1024 * 1024;
/// The same static identification every outbound fetch in this app sends.
const UA: &str = "Mozilla/5.0 (X11; Linux) thedorey";

/// What this machine knows about a car's factory label.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sticker {
    pub vin: String,
    pub fetched_ms: i64,
    /// A PDF is on this machine.
    pub saved: bool,
    /// The service covers this make at all. False = the decode came back and
    /// the sticker is simply not published for it.
    pub supported: bool,
    pub bytes: usize,
    /// The saved file, when there is one.
    pub file: Option<String>,
    /// The service's own PDF URL: a browser can open the same file.
    pub url: Option<String>,
    /// The exterior colour exactly as the label prints it ("BLACK").
    pub paint: Option<String>,
    /// One sentence either way — what was saved, or why nothing was.
    pub note: Option<String>,
}

fn vin_slug(vin: &str) -> Result<String, String> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 || !vin.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err("a window sticker needs the car's 17-character VIN".into());
    }
    Ok(vin)
}

/// Only the sticker service is fetched: a PDF URL arrives inside its answer, and
/// an address from a payload is not something to point a request at.
pub fn is_service_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    url.host_str()
        .map(|host| host.eq_ignore_ascii_case("windowsticker.org"))
        .unwrap_or(false)
}

/// What a lookup answer says, without the VIN or the stamps.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Lookup {
    pub supported: bool,
    pub available: bool,
    pub pdf: Option<String>,
    pub bytes: usize,
    pub paint: Option<String>,
}

/// The JSON the service answers with (`/api/v1/vin/{vin}`). Pure, so the shape
/// is pinned without a network call: an answer that is not this shape is "no
/// label", never a crash on a car page.
pub fn parse_lookup(payload: &serde_json::Value) -> Lookup {
    let sticker = payload.get("windowSticker");
    let flag = |key: &str| {
        sticker
            .and_then(|value| value.get(key))
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
    };
    let text = |key: &str| {
        sticker
            .and_then(|value| value.get(key))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    Lookup {
        supported: flag("supported"),
        available: flag("available"),
        pdf: text("pdf"),
        bytes: sticker
            .and_then(|value| value.get("bytes"))
            .and_then(|value| value.as_u64())
            .unwrap_or(0) as usize,
        paint: sticker
            .and_then(|value| value.get("paint"))
            .and_then(|value| value.get("color"))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
    }
}

fn record_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-sticker").join(format!("{vin}.json"))
}

fn pdf_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-sticker").join(format!("{vin}.pdf"))
}

fn record(app_data: &Path, sticker: &Sticker) {
    let path = record_path(app_data, &sticker.vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(sticker) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// What this machine already asked about a VIN — no request.
pub fn stored(app_data: &Path, vin: &str) -> Option<Sticker> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return None;
    }
    let text = std::fs::read_to_string(record_path(app_data, &vin)).ok()?;
    serde_json::from_str::<Sticker>(&text).ok()
}

async fn get(url: &str) -> Result<reqwest::Response, String> {
    reqwest::Client::new()
        .get(url)
        .header("User-Agent", UA)
        .header("Accept", "*/*")
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("windowsticker.org did not answer: {e}"))
}

/// Ask the service about one VIN, and keep the PDF when there is one.
///
/// A refusal is an ANSWER and is stored as one: the row then says "no factory
/// label" instead of asking again on every pass, exactly as the Carfax record
/// does. The decode it returns is already in the free VIN cache, so nothing
/// here is lost when the label is missing.
pub async fn lookup(app_data: &Path, vin: &str) -> Result<Sticker, String> {
    let vin = vin_slug(vin)?;
    let response = get(&format!("{BASE}/api/v1/vin/{vin}")).await?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if status == 429 {
        return Err("windowsticker.org's daily allowance is used up — try again tomorrow".into());
    }
    if !status.is_success() {
        return Err(format!(
            "windowsticker.org answered {status} for this VIN — no label was read"
        ));
    }
    let payload: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("windowsticker.org's answer was not JSON: {e}"))?;
    let found = parse_lookup(&payload);
    let mut sticker = Sticker {
        vin: vin.clone(),
        fetched_ms: crate::store::now_ms(),
        saved: false,
        supported: found.supported,
        bytes: found.bytes,
        file: None,
        url: found.pdf.clone(),
        paint: found.paint.clone(),
        note: None,
    };
    if !found.available {
        sticker.note = Some(if found.supported {
            "this make is covered, but no factory label exists for this VIN".into()
        } else {
            "no factory label for this VIN — the sticker service covers twenty makes, \
             and a make can stop serving labels"
                .to_string()
        });
        record(app_data, &sticker);
        return Ok(sticker);
    }
    let Some(url) = found.pdf.filter(|url| is_service_url(url)) else {
        sticker.note = Some("the service said a label exists but named no PDF".into());
        record(app_data, &sticker);
        return Ok(sticker);
    };
    match get(&url).await {
        Ok(response) if response.status().is_success() => {
            let bytes = response.bytes().await.map_err(|e| e.to_string())?;
            if bytes.len() > MAX_PDF || bytes.is_empty() {
                sticker.note = Some(format!(
                    "the label was {} bytes — not kept",
                    bytes.len()
                ));
            } else {
                let path = pdf_path(app_data, &vin);
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let tmp = path.with_extension("pdf.part");
                if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
                    sticker.saved = true;
                    sticker.bytes = bytes.len();
                    sticker.file = Some(path.to_string_lossy().to_string());
                    sticker.note = Some("the original factory label is on this machine".into());
                } else {
                    sticker.note = Some("the label came back but could not be written".into());
                }
            }
        }
        Ok(response) => {
            sticker.note = Some(format!(
                "the label PDF answered {} — nothing was kept",
                response.status()
            ));
        }
        Err(error) => {
            sticker.note = Some(format!("the label PDF could not be fetched: {error}"));
        }
    }
    record(app_data, &sticker);
    Ok(sticker)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The docs' own sample, and the shape a car the service does not cover
    /// answers with: a decode, and no label.
    #[test]
    fn a_lookup_answer_reads_into_what_a_row_draws() {
        let found = parse_lookup(&serde_json::json!({
            "ok": true,
            "vin": "1G1FD1RSXP0160334",
            "vehicle": { "year": "2023", "make": "Chevrolet", "model": "Camaro", "trim": "2LT" },
            "windowSticker": {
                "supported": true,
                "available": true,
                "bytes": 157032,
                "pdf": "https://windowsticker.org/api/sticker/1G1FD1RSXP0160334",
                "paint": { "color": "BLACK", "code": null }
            }
        }));
        assert!(found.supported && found.available);
        assert_eq!(found.bytes, 157_032);
        assert_eq!(found.paint.as_deref(), Some("BLACK"));
        assert_eq!(
            found.pdf.as_deref(),
            Some("https://windowsticker.org/api/sticker/1G1FD1RSXP0160334")
        );

        // A make the service does not cover: decoded, and no label.
        let bare = parse_lookup(&serde_json::json!({
            "ok": true,
            "vin": "7FARW2H85LE000000",
            "vehicle": { "year": "2020", "make": "Honda", "model": "CR-V" },
            "windowSticker": { "supported": false, "available": false }
        }));
        assert!(!bare.supported && !bare.available);
        assert!(bare.pdf.is_none());
        // An answer that is not this shape is "no label", never a panic.
        assert_eq!(parse_lookup(&serde_json::json!({})), Lookup::default());
        assert_eq!(parse_lookup(&serde_json::json!("nope")), Lookup::default());
    }

    /// The refusal is stored like the label is, so a page does not re-ask for a
    /// car whose make stopped serving labels.
    #[test]
    fn a_stored_answer_stands_and_only_the_service_is_fetched() {
        let dir = std::env::temp_dir().join(format!("car-sticker-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let vin = "7FARW2H85LE000000";
        let refused = Sticker {
            vin: vin.into(),
            fetched_ms: crate::store::now_ms(),
            saved: false,
            supported: false,
            bytes: 0,
            file: None,
            url: None,
            paint: None,
            note: Some("no factory label for this VIN".into()),
        };
        record(&dir, &refused);
        let back = stored(&dir, vin).unwrap();
        assert!(!back.saved && !back.supported);
        assert!(back.note.unwrap().contains("no factory label"));
        assert!(stored(&dir, "1FT7W2BT5EEB12345").is_none());
        assert!(stored(&dir, "").is_none());

        // Exactly one host, and no lookalike: a PDF URL arrives inside a
        // third-party answer, so the guard is the URL's own shape.
        assert!(is_service_url("https://windowsticker.org/api/sticker/X"));
        assert!(!is_service_url("https://windowsticker.org.evil.test/api/sticker/X"));
        assert!(!is_service_url("http://windowsticker.org/api/sticker/X"));
        assert!(!is_service_url("https://carfax.com/VehicleHistory"));
        assert!(!is_service_url("not a url"));

        // A VIN becomes a file name, so nothing but alphanumerics gets through.
        assert_eq!(vin_slug(" 7farw2h85le000000 ").unwrap(), vin);
        assert!(vin_slug("../../etc/passwd").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
