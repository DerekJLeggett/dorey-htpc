//! NHTSA vPIC: the vehicle names a car search should offer.
//!
//! Auto.dev takes a make and a model as free text, so a misspelling ("Chevy")
//! or a typo finds nothing and costs a listing call. vPIC is the government's
//! own catalogue of what manufacturers actually built — no key, no account, and
//! nothing spent against the Auto.dev allowance — so the search form offers its
//! makes and models instead of asking the person to guess them.
//!
//! Two reads only: the passenger-car makes, and the models of one make (for a
//! year when the form has one). Both are cached under `<app-data>/car-vpic/`
//! for 30 days, because the catalogue moves a few times a year and a cached
//! copy is what keeps the form usable when the network is not.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const BASE: &str = "https://vpic.nhtsa.dot.gov/api/vehicles";
const TIMEOUT: Duration = Duration::from_secs(12);
/// A month-old suggestion list is still a better answer than an empty one, and
/// vPIC's data changes a handful of times a year.
const TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_NAMES: usize = 400;
const MAX_MAKES: usize = 600;
/// vPIC files a make under the vehicle types it builds. `car` alone omits RAM
/// (it is listed under `truck` and `mpv`), so a pickup search had no Ram in the
/// dropdown. The three lists are merged, sorted and deduped.
const MAKE_TYPES: &[&str] = &["car", "truck", "mpv"];

/// `-` stays literal so "Mercedes-Benz" arrives as itself; everything else a
/// make could contain is escaped.
const URL_SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC.remove(b'-');

/// What a form needs: the names, and why a list is empty or old.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VpicList {
    /// "makes" or "models".
    pub kind: String,
    pub make: Option<String>,
    pub year: Option<u16>,
    pub names: Vec<String>,
    /// Served from the copy on disk rather than read from vPIC just now.
    pub cached: bool,
    /// One sentence when the list is old or missing — never a failure the form
    /// cannot act on.
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CacheFile {
    at_ms: i64,
    names: Vec<String>,
}

const NO_ROWS: &[serde_json::Value] = &[];

fn rows(payload: &serde_json::Value) -> std::slice::Iter<'_, serde_json::Value> {
    payload
        .get("Results")
        .and_then(|value| value.as_array())
        .map_or_else(|| NO_ROWS.iter(), |rows| rows.iter())
}

/// A make the way a search box should spell it.
///
/// vPIC answers in the manufacturer's own casing ("ASTON MARTIN"), while
/// Auto.dev wants "Aston Martin" — but a brand that IS an acronym must keep
/// its capitals, or the suggestion reads as a different company.
pub fn title_case(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(trimmed.len());
    let mut start = true;
    for ch in trimmed.chars() {
        if ch.is_alphanumeric() {
            if start {
                out.extend(ch.to_uppercase());
                start = false;
            } else {
                out.extend(ch.to_lowercase());
            }
        } else {
            out.push(ch);
            start = true;
        }
    }
    match out.as_str() {
        "Bmw" => "BMW".into(),
        "Gmc" => "GMC".into(),
        "Mg" => "MG".into(),
        "Mini" => "MINI".into(),
        other => other.to_string(),
    }
}

pub fn parse_makes(payload: &serde_json::Value) -> Vec<String> {
    let names: Vec<String> = rows(payload)
        .filter_map(|row| row.get("MakeName").and_then(|value| value.as_str()))
        .map(title_case)
        .filter(|name| !name.is_empty())
        .collect();
    merge_makes(&[names])
}

/// One sorted, deduped make list from several vPIC vehicle-type answers.
pub fn merge_makes(lists: &[Vec<String>]) -> Vec<String> {
    let mut names: Vec<String> = lists.iter().flatten().cloned().collect();
    names.sort_by_key(|name| name.to_ascii_lowercase());
    names.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    names.truncate(MAX_MAKES);
    names
}

/// Models keep the manufacturer's own spelling: "CR-V" and "RAV4" are names,
/// not words to title-case.
pub fn parse_models(payload: &serde_json::Value) -> Vec<String> {
    let mut names: Vec<String> = rows(payload)
        .filter_map(|row| row.get("Model_Name").and_then(|value| value.as_str()))
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .collect();
    names.sort_by_key(|name| name.to_ascii_lowercase());
    names.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    names.truncate(MAX_NAMES);
    names
}

fn cache_path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("{key}.json"))
}

fn read_cache(path: &Path, now: i64) -> Option<Vec<String>> {
    let text = std::fs::read_to_string(path).ok()?;
    let file: CacheFile = serde_json::from_str(&text).ok()?;
    (now - file.at_ms <= TTL_MS).then_some(file.names)
}

/// The copy a dead network still gets to use: old is a note, not a failure.
fn read_stale(path: &Path) -> Option<Vec<String>> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<CacheFile>(&text)
        .ok()
        .map(|file| file.names)
        .filter(|names| !names.is_empty())
}

fn write_cache(path: &Path, names: &[String]) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let file = CacheFile {
        at_ms: crate::store::now_ms(),
        names: names.to_vec(),
    };
    let Ok(text) = serde_json::to_string(&file) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

async fn fetch(url: &str) -> Result<serde_json::Value, String> {
    // `reqwest` here is built without its `json` feature, so the body is read
    // as text and parsed here — the same shape every other feed uses.
    let response = reqwest::Client::new()
        .get(url)
        .header("Accept", "application/json")
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("vPIC did not answer: {e}"))?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("vPIC answered {status}"));
    }
    serde_json::from_str(&body).map_err(|e| format!("vPIC's answer was not JSON: {e}"))
}

fn list(
    kind: &str,
    make: Option<String>,
    year: Option<u16>,
    names: Vec<String>,
    cached: bool,
    note: Option<String>,
) -> VpicList {
    VpicList {
        kind: kind.to_string(),
        make,
        year,
        names,
        cached,
        note,
    }
}

fn fallback(
    path: &Path,
    kind: &str,
    make: Option<String>,
    year: Option<u16>,
    why: &str,
) -> VpicList {
    match read_stale(path) {
        Some(names) => list(
            kind,
            make,
            year,
            names,
            true,
            Some(format!(
                "{why} — these are the names from the last list vPIC gave"
            )),
        ),
        None => list(kind, make, year, Vec::new(), false, Some(why.to_string())),
    }
}

/// The makes a search box should offer: cars, trucks and MPVs. Never an error:
/// a form with no suggestions is still a form, so a dead network is a sentence
/// on the list.
pub async fn makes(dir: &Path) -> VpicList {
    let path = cache_path(dir, "makes-all");
    if let Some(names) = read_cache(&path, crate::store::now_ms()) {
        return list("makes", None, None, names, true, None);
    }
    let mut lists: Vec<Vec<String>> = Vec::new();
    let mut first_error: Option<String> = None;
    for kind in MAKE_TYPES {
        match fetch(&format!("{BASE}/GetMakesForVehicleType/{kind}?format=json")).await {
            Ok(payload) => lists.push(parse_makes(&payload)),
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
    }
    if lists.is_empty() {
        let why = first_error.as_deref().unwrap_or("vPIC answered with no makes");
        return fallback(&path, "makes", None, None, why);
    }
    let names = merge_makes(&lists);
    if names.is_empty() {
        return fallback(&path, "makes", None, None, "vPIC answered with no makes");
    }
    write_cache(&path, &names);
    let note = first_error.map(|error| {
        format!("{error} — the list may be missing some makes")
    });
    list("makes", None, None, names, false, note)
}

/// The models of one make, for a year when the form has one.
pub async fn models(dir: &Path, make: &str, year: Option<u16>) -> Result<VpicList, String> {
    let clean = make.trim();
    if clean.is_empty() {
        return Err("a model list needs a make — the form offers makes first".into());
    }
    // A make becomes part of a file name here, so only letters and digits
    // survive it: a slash in a make must not be able to escape the cache dir.
    let slug: String = clean
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    let key = match year {
        Some(year) => format!("models-{slug}-{year}"),
        None => format!("models-{slug}"),
    };
    let path = cache_path(dir, &key);
    if let Some(names) = read_cache(&path, crate::store::now_ms()) {
        return Ok(list("models", Some(clean.to_string()), year, names, true, None));
    }
    let encoded = percent_encoding::utf8_percent_encode(clean, URL_SET);
    let url = match year {
        Some(year) => format!("{BASE}/GetModelsForMakeYear/make/{encoded}/modelyear/{year}?format=json"),
        None => format!("{BASE}/GetModelsForMake/{encoded}?format=json"),
    };
    Ok(match fetch(&url).await {
        Ok(payload) => {
            let names = parse_models(&payload);
            if names.is_empty() {
                fallback(&path, "models", Some(clean.to_string()), year, "vPIC knows no models for that make")
            } else {
                write_cache(&path, &names);
                list("models", Some(clean.to_string()), year, names, false, None)
            }
        }
        Err(error) => fallback(&path, "models", Some(clean.to_string()), year, &error),
    })
}

/// What vPIC can say about one VIN — free, no key, nothing spent against the
/// Auto.dev allowance.
///
/// This is the answer to "what is this car": year, make, model, trim, body,
/// engine, drive, fuel, transmission, doors and seats. It is NOT the answer to
/// "does this one have adaptive cruise", because those are factory OPTIONS and
/// a VIN decode does not carry them — that is what `car_shopper::specs` adds
/// from the paid sheet, and the note here says so rather than pretending the
/// list is complete.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DecodedVin {
    pub vin: String,
    /// "2019 Honda CR-V Touring" — the car in one line.
    pub title: Option<String>,
    pub seats: Option<u32>,
    /// Every fact vPIC answers, as "label: value" ("drive: All-Wheel Drive").
    pub facts: Vec<String>,
    /// A partial decode, or why there is nothing at all.
    pub note: Option<String>,
}

/// The keys worth putting on a screen, with the words they are read as. vPIC
/// answers ~140 of them (airbag locations, plant city, entertainment system);
/// these are the ones a person asks about a used car.
const DECODE_FACTS: &[(&str, &str)] = &[
    ("BodyClass", "body"),
    ("DriveType", "drive"),
    ("EngineCylinders", "cylinders"),
    ("DisplacementL", "engine litres"),
    ("EngineHP", "horsepower"),
    ("EngineConfiguration", "engine layout"),
    ("FuelTypePrimary", "fuel"),
    ("TransmissionStyle", "transmission"),
    ("TransmissionSpeeds", "gears"),
    ("Doors", "doors"),
    ("Seats", "seats"),
    ("SeatRows", "seat rows"),
    ("GVWR", "gross vehicle weight"),
    ("DriveType", "drive type"),
    ("Series", "series"),
    ("PlantCountry", "built in"),
];

/// vPIC's own decode, read into the shape a page draws. Pure, so the answer is
/// pinned without a network call.
pub fn parse_decode(payload: &serde_json::Value) -> DecodedVin {
    let row = rows(payload).next().cloned().unwrap_or(serde_json::Value::Null);
    // vPIC answers every key with a STRING, and an unknown one with "".
    let field = |key: &str| -> Option<String> {
        row.get(key)
            .and_then(|value| value.as_str())
            .map(|text| text.trim().to_string())
            .filter(|text| !text.is_empty())
    };

    let mut facts: Vec<String> = Vec::new();
    for (key, label) in DECODE_FACTS {
        if let Some(value) = field(key) {
            let line = format!("{label}: {value}");
            if !facts.contains(&line) {
                facts.push(line);
            }
        }
    }
    let title = {
        let parts: Vec<String> = ["ModelYear", "Make", "Model", "Trim", "Series"]
            .iter()
            .filter_map(|key| field(key))
            .collect();
        (!parts.is_empty()).then(|| parts.join(" "))
    };
    let seats = field("Seats").and_then(|raw| raw.parse::<u32>().ok());
    // `ErrorText` starts with a code: 0 is a clean decode, anything else is the
    // one sentence worth showing ("1 - Check Digit (9th position) does not
    // calculate correctly", "8 - Not all WMI/MID...").
    let note = field("ErrorText").and_then(|text| {
        if text.starts_with('0') {
            None
        } else {
            Some(text.split('.').next().unwrap_or(&text).to_string())
        }
    });
    DecodedVin {
        vin: field("VIN").unwrap_or_default(),
        note: note.or_else(|| (title.is_none()).then(|| "vPIC decoded nothing for this VIN".into())),
        title,
        seats,
        facts,
    }
}

fn write_decoded(path: &Path, decoded: &DecodedVin) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(decoded) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// What this machine already decoded for a VIN, with no network call at all.
///
/// A watch fetches the decode when it first stores a car, so the list reads
/// what the car IS (engine, drive, body) without a press — and a page of twenty
/// rows costs zero requests.
pub fn cached(dir: &Path, vin: &str) -> Option<DecodedVin> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 || !vin.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return None;
    }
    let text = std::fs::read_to_string(cache_path(dir, &format!("decode-{vin}"))).ok()?;
    serde_json::from_str::<DecodedVin>(&text).ok()
}

/// One VIN, decoded by vPIC. Cached under `<app-data>/car-vpic/` for good: a
/// VIN's build sheet does not change, so asking twice is a wasted round trip.
pub async fn decode(dir: &Path, vin: &str) -> Result<DecodedVin, String> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 || !vin.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err("a VIN decode needs all 17 characters of the VIN, and this is not one".into());
    }
    let path = cache_path(dir, &format!("decode-{vin}"));
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(hit) = serde_json::from_str::<DecodedVin>(&text) {
            return Ok(hit);
        }
    }
    let payload = fetch(&format!("{BASE}/decodevinvalues/{vin}?format=json")).await?;
    let mut decoded = parse_decode(&payload);
    if decoded.vin.is_empty() {
        decoded.vin = vin.clone();
    }
    write_decoded(&path, &decoded);
    Ok(decoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The decode is the FREE half of a car's spec sheet: what the car is, but
    /// not which options it was built with.
    #[test]
    fn a_vin_decode_reads_what_nhtsa_answers() {
        let decoded = parse_decode(&serde_json::json!({
            "Count": 1,
            "Message": "Response returned successfully",
            "Results": [{
                "VIN": "7FARW2H85LE000000",
                "ModelYear": "2020",
                "Make": "HONDA",
                "Model": "CR-V",
                "Trim": "EX-L",
                "BodyClass": "Sport Utility Vehicle (SUV)/Multi-Purpose Vehicle (MPV)",
                "DriveType": "4WD/4-Wheel Drive/4x4",
                "EngineCylinders": "4",
                "DisplacementL": "1.5",
                "FuelTypePrimary": "Gasoline",
                "TransmissionStyle": "Continuously Variable Transmission (CVT)",
                "Doors": "5",
                "Seats": "5",
                "GVWR": "Class 1C: 4,001 - 5,000 lb (1,814 - 2,268 kg)",
                "ErrorText": "0 - VIN decoded clean. Check Digit (9th position) is correct",
                "PlantCountry": "UNITED STATES (USA)"
            }]
        }));
        assert_eq!(decoded.vin, "7FARW2H85LE000000");
        assert_eq!(decoded.title.as_deref(), Some("2020 HONDA CR-V EX-L"));
        assert_eq!(decoded.seats, Some(5));
        assert!(decoded.facts.iter().any(|line| line == "drive: 4WD/4-Wheel Drive/4x4"));
        assert!(decoded.facts.iter().any(|line| line == "transmission: Continuously Variable Transmission (CVT)"));
        // A clean decode says nothing; that is not a note.
        assert_eq!(decoded.note, None);

        // A refused check digit is one sentence, not the whole error text.
        let partial = parse_decode(&serde_json::json!({
            "Results": [{ "VIN": "7FARW2H85LE000000", "Make": "HONDA",
                "ErrorText": "1 - Check Digit (9th position) does not calculate correctly. Verify the VIN was entered correctly" }]
        }));
        assert_eq!(partial.note.as_deref(), Some("1 - Check Digit (9th position) does not calculate correctly"));
        assert!(partial.title.as_deref().unwrap_or_default().contains("HONDA"));
    }

    fn payload(rows: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "Count": 2, "Message": "Response returned successfully", "Results": rows })
    }

    /// The bench's live answer (2026-11-12) is upper case, and two spellings of
    /// one brand must not both reach the list.
    #[test]
    fn makes_are_read_and_given_the_casing_a_search_box_wants() {
        let names = parse_makes(&payload(serde_json::json!([
            { "MakeId": 440, "MakeName": "ASTON MARTIN" },
            { "MakeId": 441, "MakeName": "BMW" },
            { "MakeId": 442, "MakeName": "MERCEDES-BENZ" },
            { "MakeId": 443, "MakeName": "bmw" },
        ])));
        assert_eq!(names, vec!["Aston Martin", "BMW", "Mercedes-Benz"]);
    }

    /// vPIC's `car` list has no RAM; the truck list does. The form must offer
    /// it, so the vehicle-type answers are merged.
    #[test]
    fn truck_makes_are_merged_so_ram_is_offered() {
        let car = parse_makes(&payload(serde_json::json!([
            { "MakeName": "DODGE" },
            { "MakeName": "HONDA" },
        ])));
        let truck = parse_makes(&payload(serde_json::json!([
            { "MakeName": "RAM" },
            { "MakeName": "HONDA" },
        ])));
        let names = merge_makes(&[car, truck]);
        assert_eq!(names, vec!["Dodge", "Honda", "Ram"]);
    }

    #[test]
    fn models_keep_the_manufacturers_spelling_and_drop_repeats() {
        let names = parse_models(&payload(serde_json::json!([
            { "Model_Name": "Accord" },
            { "Model_Name": "CR-V" },
            { "Model_Name": "accord" },
            { "Model_Name": "   " },
        ])));
        assert_eq!(names, vec!["Accord", "CR-V"]);
    }

    /// An error body must read as "nothing to suggest", never as one make
    /// called "Message" — the form renders whatever is in this list.
    #[test]
    fn an_empty_or_odd_answer_is_not_a_list_of_makes() {
        assert!(parse_makes(&serde_json::json!({})).is_empty());
        assert!(parse_makes(&payload(serde_json::json!([]))).is_empty());
        assert!(parse_makes(&serde_json::json!({ "Message": "error" })).is_empty());
        assert!(parse_models(&serde_json::json!({ "Results": "nope" })).is_empty());
    }

    #[test]
    fn the_cache_is_used_until_it_goes_stale_and_then_serves_a_dead_network() {
        let dir = std::env::temp_dir().join(format!("vpic-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = cache_path(&dir, "models-honda");
        write_cache(&path, &["Accord".into(), "Civic".into()]);

        let now = crate::store::now_ms();
        assert_eq!(read_cache(&path, now).unwrap(), vec!["Accord", "Civic"]);
        assert!(
            read_cache(&path, now + TTL_MS + 1).is_none(),
            "a list older than the TTL is not served as fresh"
        );
        assert_eq!(
            read_stale(&path).unwrap().len(),
            2,
            "but it is still what a dead network gets, with a note"
        );

        // A slug cannot leave the cache directory, whatever a make contains.
        let slug: String = "../../etc/passwd"
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric())
            .collect();
        assert_eq!(slug, "etcpasswd");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
