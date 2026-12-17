//! A PAID VEHICLE HISTORY record (NMVTIS-backed), stored beside the car.
//!
//! The free path this app already walks — NHTSA's VIN decode, the listing's own
//! accident/owner line, and the Carfax ATTEMPT — answers "what is this car",
//! never "what has been done to it". The thing that answers that is an NMVTIS
//! report: title brands, odometer readings, junk/salvage/theft events. There is
//! no free tier for one (Carfax and every reseller charge per lookup), so this
//! module is deliberately KEY-DRIVEN and does NOTHING until a key is pasted in
//! About → Connection & Storage: with no key, nothing is asked and nothing is
//! spent.
//!
//! What is kept is the record, in the same shape the Carfax module keeps its
//! attempt: `<app-data>/car-history/<VIN>.record.json` holds the facts read out
//! of the answer, and `<VIN>.json` the provider's own document when one really
//! came back. A row then says "clean title · 3 odometer readings" offline, and
//! a refusal says why instead of quietly costing a lookup on every pass.
//!
//! Only the provider's own endpoint is ever fetched — the address lives in this
//! file, never in a payload — and a VIN is validated before it becomes a file
//! name.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// The key belongs to the MACHINE (one account, one credit balance), so it is a
/// pref, not a profile field — the same rule the Auto.dev key follows.
pub const KEY_PREF: &str = "car_history_key";
/// The deployment override, for a box that would rather not have the key in its
/// database. The About choice wins over it once somebody pastes one.
pub const KEY_ENV: &str = "VEHICLE_HISTORY_API_KEY";
const TIMEOUT: Duration = Duration::from_secs(40);
/// An answer is a document of records; anything past this is not a record
/// anyone reads on a card, and writing it would be a disk decision nobody made.
const MAX_ANSWER: usize = 6 * 1024 * 1024;
/// The same static identification every outbound fetch in this app sends.
const UA: &str = "Mozilla/5.0 (X11; Linux) thedorey";

/// VinAudit's NMVTIS-backed endpoint: the key and the VIN as query parameters,
/// JSON back (`{"status":"success","data":{…"title_records":[…],
/// "brand_records":[…],"odometer_records":[…]}}`).
///
/// The path is `query.php`, not the `/api/vin/vehicle-history/` shape the docs
/// show for the newer product: measured 2026-11-13, that one answers **404**
/// with and without a key while this one answers `200
/// {"success":false,"error":"auth_failed"}` for a bad key — i.e. this is the
/// wire that is live. `VINAUDIT_FALLBACK` is the v2 shape, tried once when the
/// first is not a 2xx answer, because the docs describe both and a provider
/// that moves its front door should not cost a paid key a silent failure.
const VINAUDIT_ENDPOINT: &str = "https://api.vinaudit.com/query.php";
const VINAUDIT_FALLBACK: &str = "https://api.vinaudit.com/v2/query";

/// One provider this app knows how to ask, and what asking costs.
///
/// A closed list on purpose: a provider is an ENDPOINT SHAPE, and a page that
/// let somebody type one would be a request forged by whoever typed it. Adding
/// a provider is a code change with a test, not a setting.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub slug: String,
    pub label: String,
    /// Where a key is bought — the one URL the About row links.
    pub key_url: String,
    /// What a lookup costs, in words: this is a paid call and the row says so.
    pub price: String,
    /// What the answer carries, so the value of a key is visible before it is
    /// pasted.
    pub records: String,
}

/// The providers this build can ask. One today; the list is what makes a second
/// one a data change rather than a rewrite of the page.
pub fn providers() -> Vec<Provider> {
    vec![Provider {
        slug: "vinaudit".into(),
        label: "VinAudit (NMVTIS)".into(),
        key_url: "https://data.vinaudit.com/vehicle-history-api".into(),
        price: "about $1 a report — 100 free trial lookups".into(),
        records: "title brands, odometer readings, junk/salvage/theft and accident records".into(),
    }]
}

fn provider() -> Provider {
    providers()
        .into_iter()
        .next()
        .expect("there is always at least one provider")
}

/// One car's history record, as the provider answered it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub vin: String,
    pub provider: String,
    pub provider_label: String,
    pub fetched_ms: i64,
    /// True only when an answer came back AND it carried records this app could
    /// read. A 200 with an error body is not a record.
    pub ok: bool,
    pub status: u16,
    pub bytes: usize,
    /// The provider's own document, when one was kept.
    pub file: Option<String>,
    /// What the answer says, in the words a row draws ("2 title records",
    /// "no title brand, junk/salvage or theft record"). Empty when nothing was
    /// readable.
    pub summary: Vec<String>,
    /// One sentence either way — what was read, or why nothing was.
    pub note: Option<String>,
}

/// What a key is worth here, without ever showing the key.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    pub configured: bool,
    pub provider: String,
    pub providers: Vec<Provider>,
}

/// A VIN becomes a file name here, so it is checked and nothing else survives:
/// a path from a payload must not be able to leave the cache dir.
fn vin_slug(vin: &str) -> Result<String, String> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 || !vin.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err("a history record needs the car's 17-character VIN".into());
    }
    Ok(vin)
}

/// The key this box would use: About's choice first, the deployment override
/// second.
pub fn key(store: &crate::store::Store) -> Option<String> {
    if let Ok(Some(value)) = store.pref_get(KEY_PREF) {
        let clean = value.trim().to_string();
        if !clean.is_empty() {
            return Some(clean);
        }
    }
    std::env::var(KEY_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub fn key_configured(store: &crate::store::Store) -> bool {
    key(store).is_some()
}

pub fn key_status(store: &crate::store::Store) -> KeyStatus {
    KeyStatus {
        configured: key_configured(store),
        provider: provider().slug,
        providers: providers(),
    }
}

fn record_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-history").join(format!("{vin}.record.json"))
}

fn answer_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-history").join(format!("{vin}.json"))
}

/// Write a document through `.tmp` + rename, so a crash cannot leave half a
/// file that every later read would refuse.
fn write_atomic(path: &Path, text: &str) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn write_record(app_data: &Path, history: &History) {
    let Ok(text) = serde_json::to_string(history) else {
        return;
    };
    write_atomic(&record_path(app_data, &history.vin), &text);
}

/// What this machine already read about a VIN — no request, no lookup spent.
pub fn stored(app_data: &Path, vin: &str) -> Option<History> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return None;
    }
    let text = std::fs::read_to_string(record_path(app_data, &vin)).ok()?;
    serde_json::from_str::<History>(&text).ok()
}

fn array<'a>(root: &'a serde_json::Value, key: &str) -> Option<&'a Vec<serde_json::Value>> {
    root.get(key).and_then(|value| value.as_array())
}

/// The record sets this app reads, and what a person calls each one.
const SETS: &[(&str, &str)] = &[
    ("title_records", "title"),
    ("brand_records", "title brand"),
    ("odometer_records", "odometer"),
    ("junk_salvage_records", "junk/salvage"),
    ("salvage_records", "salvage"),
    ("theft_records", "theft"),
    ("accident_records", "accident"),
    ("recall_records", "recall"),
    ("sale_records", "sale"),
];

/// The brand words a `brand_records` entry carries ("Junk", "Salvage").
fn brand_words(entry: &serde_json::Value) -> Option<String> {
    for key in ["brand", "brand_description", "type", "description"] {
        if let Some(text) = entry.get(key).and_then(|value| value.as_str()) {
            let text = text.trim();
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    None
}

/// The odometer reading a record entry carries, if it carries one.
fn reading(entry: &serde_json::Value) -> Option<u64> {
    for key in ["odometer", "mileage", "reading", "value"] {
        let Some(value) = entry.get(key) else {
            continue;
        };
        if let Some(number) = value.as_u64() {
            return Some(number);
        }
        if let Some(text) = value.as_str() {
            let digits: String = text.chars().filter(|ch| ch.is_ascii_digit()).collect();
            if let Ok(number) = digits.parse::<u64>() {
                return Some(number);
            }
        }
    }
    None
}

/// The answer read into the facts a row draws. PURE, so the shape is pinned
/// without a key: a document that is not this shape yields NOTHING rather than
/// a confident-sounding empty record.
pub fn summary(payload: &serde_json::Value) -> Vec<String> {
    let data = payload.get("data").unwrap_or(payload);
    let mut out: Vec<String> = Vec::new();
    let mut carrying = 0usize;
    let mut clean_sets: Vec<&str> = Vec::new();
    for (key, label) in SETS {
        let Some(rows) = array(data, key) else {
            continue;
        };
        carrying += 1;
        if rows.is_empty() {
            // A set the provider SENT and that is empty is an answer: nothing
            // of that kind is on this car.
            clean_sets.push(label);
            continue;
        }
        out.push(format!(
            "{} {} record{}",
            rows.len(),
            label,
            if rows.len() == 1 { "" } else { "s" }
        ));
        if *key == "brand_records" {
            let mut words: Vec<String> = Vec::new();
            for entry in rows.iter().take(4) {
                if let Some(word) = brand_words(entry) {
                    if !words.iter().any(|seen| seen.eq_ignore_ascii_case(&word)) {
                        words.push(word);
                    }
                }
            }
            if let Some(last) = out.last_mut() {
                if !words.is_empty() {
                    last.push_str(&format!(" ({})", words.join(", ")));
                }
            }
        }
        if *key == "odometer_records" {
            let newest = rows.iter().rev().find_map(reading);
            if let Some(miles) = newest {
                if let Some(last) = out.last_mut() {
                    last.push_str(&format!(", newest {} mi", thousands(miles)));
                }
            }
        }
    }
    if carrying == 0 {
        return Vec::new();
    }
    if out.is_empty() {
        // Every set arrived empty: that is the answer a buyer wants, and it is
        // worded as one rather than as an absence of data.
        return vec![format!(
            "nothing recorded: no {} record",
            clean_sets.join(", no ")
        )];
    }
    out.push(format!(
        "the answer carried no {} record",
        clean_sets.join(", no ")
    ));
    out
}

/// `1234` → `1,234`, the way an odometer reads.
fn thousands(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// The provider's own error code and message, when the body carries them. The
/// live refusals are `{"success":false,"error":"auth_failed"}` from
/// `query.php` and `{"success":false,"error":"unauthorized_request",
/// "error_message":"Invalid API key. / Invalid username or password."}` from
/// `v2/query` — both observed on the bench 2026-11-13.
fn provider_error(payload: &serde_json::Value) -> Option<(String, Option<String>)> {
    if payload.get("success").and_then(|value| value.as_bool()) == Some(true) {
        return None;
    }
    let code = payload
        .get("error")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())?;
    let message = payload
        .get("error_message")
        .or_else(|| payload.get("message"))
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    Some((code.to_string(), message))
}

/// Why there is no record. A refusal is an ANSWER about the account, so it is
/// worded for a person and names what can be done about it.
fn refusal(status: u16, payload: Option<&serde_json::Value>) -> String {
    match status {
        401 | 403 => format!(
            "the provider refused this key ({status}) — check the vehicle-history key in About → Connection & Storage"
        ),
        402 => "the provider answered 402 — this account has no credit left for a report".to_string(),
        429 => "the provider is rate-limiting this box (429) — try again later".to_string(),
        200..=299 => {
            // A provider refusal arrives as a 200 with an error body, and its
            // CODE is the answer: "auth_failed" is a key somebody must fix,
            // "no_records" is a fact about the car.
            if let Some((code, message)) = payload.and_then(provider_error) {
                let lower = code.to_ascii_lowercase();
                return match lower.as_str() {
                    "auth_failed" | "unauthorized_request" | "unauthorized" | "invalid_key" => {
                        format!(
                            "the provider rejected this key ({code}) — check the vehicle-history key \
                             in About → Connection & Storage"
                        )
                    }
                    "no_records" => "the provider holds no NMVTIS record for this VIN — that is not \
                                     the same answer as a clean title"
                        .to_string(),
                    "invalid_vin" | "invalid_arguments" => {
                        "the provider does not recognise this VIN".to_string()
                    }
                    "insufficient_funds" | "no_credits" => {
                        "this account has no credit left for a report".to_string()
                    }
                    _ => match message {
                        Some(text) => format!("the provider answered without a record: {text}"),
                        None => format!("the provider answered without a record: {code}"),
                    },
                };
            }
            "the answer held no records this app can read".to_string()
        }
        other => format!("the provider answered {other} — no record was read"),
    }
}

/// Record one answer. Pure of the network, so "saved" versus "refused" and the
/// words for each are pinned without spending a lookup.
pub fn record(
    app_data: &Path,
    vin: &str,
    provider: &Provider,
    status: u16,
    body: &str,
) -> History {
    let payload: Option<serde_json::Value> = serde_json::from_str(body).ok();
    let facts = payload
        .as_ref()
        .map(summary)
        .filter(|facts| !facts.is_empty())
        .unwrap_or_default();
    let ok = (200..=299).contains(&status) && body.len() <= MAX_ANSWER && !facts.is_empty();
    let mut history = History {
        vin: vin.to_string(),
        provider: provider.slug.clone(),
        provider_label: provider.label.clone(),
        fetched_ms: crate::store::now_ms(),
        ok,
        status,
        bytes: body.len(),
        file: None,
        summary: facts,
        note: None,
    };
    if ok {
        let path = answer_path(app_data, vin);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("json.part");
        if std::fs::write(&tmp, body).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
            history.file = Some(path.to_string_lossy().into_owned());
            history.note = Some(format!(
                "a {} record is on this machine",
                history.provider_label
            ));
        } else {
            history.note = Some("the record came back but could not be written".to_string());
        }
        if history.summary.is_empty() {
            history.summary = vec!["the answer carried no readable record".into()];
        }
    } else {
        history.summary = Vec::new();
        history.note = Some(refusal(status, payload.as_ref()));
    }
    write_record(app_data, &history);
    history
}

/// Ask the provider about one VIN, and keep the answer.
///
/// A refusal is recorded like a record is — the attempt is a fact about the car
/// and about the account — so a row never asks twice for the same answer, and a
/// box with no key never asks at all.
pub async fn fetch(
    app_data: &Path,
    store: &crate::store::Store,
    vin: &str,
) -> Result<History, String> {
    let vin = vin_slug(vin)?;
    let Some(key) = key(store) else {
        return Err(
            "no vehicle-history key is set — paste one in About → Connection & Storage".into(),
        );
    };
    let provider = provider();
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| format!("the request could not be built: {e}"))?;
    // The URL carries the key, so an error's own text never reaches a log line
    // or the page: the sentence says what to check, not what was sent.
    let mut refused: Option<(u16, String)> = None;
    for endpoint in [VINAUDIT_ENDPOINT, VINAUDIT_FALLBACK] {
        let mut url = reqwest::Url::parse(endpoint).map_err(|e| format!("bad endpoint: {e}"))?;
        url.query_pairs_mut()
            .append_pair("key", &key)
            .append_pair("vin", &vin)
            .append_pair("format", "json");
        let response = client
            .get(url)
            .header("User-Agent", UA)
            .header("Accept", "application/json")
            .send()
            .await;
        let Ok(response) = response else {
            // A host that does not answer at all gets one more shape, then the
            // sentence about the network rather than about the account.
            continue;
        };
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        if (200..=299).contains(&status) {
            return Ok(record(app_data, &vin, &provider, status, &body));
        }
        refused = Some((status, body));
    }
    match refused {
        Some((status, body)) => Ok(record(app_data, &vin, &provider, status, &body)),
        None => Err("the history provider did not answer — check this box's network".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIN: &str = "1FT7W2BT5EEB12345";

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("car-history-{tag}-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The provider's own answer, read into the facts a row draws: the counts,
    /// the brand words, the newest odometer reading — and the sets it SENT and
    /// found empty are named as clean, not dropped.
    #[test]
    fn an_answer_reads_into_the_facts_a_row_draws() {
        let dirty = summary(&serde_json::json!({
            "status": "success",
            "count": 1,
            "data": {
                "vin": VIN,
                "title_records": [{ "state": "AZ" }, { "state": "AZ" }],
                "brand_records": [
                    { "brand": "Junk" },
                    { "brand": "junk" },
                    { "brand": "Salvage" }
                ],
                "odometer_records": [
                    { "odometer": 84_120 },
                    { "odometer": "128,400" }
                ],
                "theft_records": []
            }
        }));
        assert!(dirty.contains(&"2 title records".to_string()));
        assert!(
            dirty.contains(&"3 title brand records (Junk, Salvage)".to_string()),
            "the brand words are what a buyer reads: {dirty:?}"
        );
        assert!(
            dirty.contains(&"2 odometer records, newest 128,400 mi".to_string()),
            "the newest reading, grouped: {dirty:?}"
        );
        assert!(
            dirty.contains(&"the answer carried no theft record".to_string()),
            "an empty set is an answer, not a gap: {dirty:?}"
        );

        // Every set empty: still an answer, and the reassuring one.
        let clean = summary(&serde_json::json!({
            "data": { "title_records": [], "brand_records": [], "odometer_records": [] }
        }));
        assert_eq!(
            clean,
            vec!["nothing recorded: no title, no title brand, no odometer record".to_string()]
        );

        // A document that is not this shape yields NOTHING, never a record.
        assert!(summary(&serde_json::json!({})).is_empty());
        assert!(summary(&serde_json::json!({"status": "error"})).is_empty());
        assert!(summary(&serde_json::json!("nope")).is_empty());
        assert!(summary(&serde_json::json!({"data": {"unrelated": [1, 2]}})).is_empty());
    }

    /// A refusal is stored as one, so a car whose key was wrong is not asked
    /// again on every pass — and the words name what to do about it.
    #[test]
    fn a_refusal_is_stored_like_a_record_is() {
        let dir = temp("refused");
        let provider = provider();

        let refused = record(&dir, VIN, &provider, 403, r#"{"error":"invalid key"}"#);
        assert!(!refused.ok && refused.status == 403);
        assert!(refused.file.is_none());
        assert!(refused.summary.is_empty());
        assert!(
            refused.note.as_deref().unwrap().contains("Connection & Storage"),
            "the sentence says where the key lives"
        );
        let back = stored(&dir, VIN).unwrap();
        assert!(!back.ok);
        assert_eq!(back.provider, "vinaudit");
        assert!(stored(&dir, "notavin").is_none());
        assert!(stored(&dir, "").is_none());

        // A 200 that carries an error body is NOT a record.
        let empty = record(&dir, VIN, &provider, 200, r#"{"status":"error","message":"no records"}"#);
        assert!(!empty.ok);
        assert!(empty.note.unwrap().contains("no records"));

        // The two refusals the LIVE wire answers (benched 2026-11-13): both are
        // a 200 with `success: false`, and each says something a person can act
        // on — the key, or the car.
        let bad_key = record(&dir, VIN, &provider, 200, r#"{"success":false,"error":"auth_failed"}"#);
        assert!(!bad_key.ok);
        let note = bad_key.note.unwrap();
        assert!(note.contains("auth_failed"), "the code is quoted: {note}");
        assert!(note.contains("Connection & Storage"), "and where the key lives: {note}");

        let wrong = record(
            &dir,
            VIN,
            &provider,
            200,
            r#"{"success":false,"error":"unauthorized_request","error_message":"Invalid API key. / Invalid username or password."}"#,
        );
        assert!(!wrong.ok);
        assert!(wrong.note.unwrap().contains("rejected this key"));

        let none = record(&dir, VIN, &provider, 200, r#"{"success":false,"error":"no_records"}"#);
        assert!(!none.ok);
        let note = none.note.unwrap();
        assert!(note.contains("no NMVTIS record"), "{note}");
        assert!(note.contains("not the same answer as a clean title"), "{note}");

        // A real answer is kept, its document beside it, and the record says
        // what was read without the key ever being stored.
        let body = format!(
            r#"{{"status":"success","data":{{"vin":"{VIN}","title_records":[{{"state":"AZ"}}],"brand_records":[]}}}}"#
        );
        let saved = record(&dir, VIN, &provider, 200, &body);
        assert!(saved.ok);
        let file = saved.file.clone().unwrap();
        assert!(file.ends_with(&format!("{VIN}.json")));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), body);
        assert!(saved.summary.iter().any(|line| line == "1 title record"));
        assert!(saved.note.unwrap().contains("is on this machine"));
        let disk = std::fs::read_to_string(dir.join("car-history").join(format!("{VIN}.record.json")))
            .unwrap();
        assert!(!disk.contains("key="), "the answer is kept, never the request");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The list a page offers, and the guard on the VIN — the only two things
    /// that decide what this module can be pointed at.
    #[test]
    fn the_provider_list_names_what_a_key_buys_and_a_vin_is_checked() {
        let providers = providers();
        assert_eq!(providers.len(), 1);
        let one = &providers[0];
        assert_eq!(one.slug, "vinaudit");
        assert!(one.label.contains("NMVTIS"));
        assert!(one.key_url.starts_with("https://"));
        assert!(one.price.contains('$'), "the cost is not hidden");
        assert!(one.records.contains("title"));

        assert_eq!(vin_slug(" 1ft7w2bt5eeb12345 ").unwrap(), VIN);
        assert!(vin_slug("../../etc/passwd").is_err());
        assert!(vin_slug("").is_err());
        // The endpoint is a constant here, never a payload field — and it is the
        // path that ANSWERS (the docs' `/api/vin/vehicle-history/` is a 404 on
        // the live service, benched 2026-11-13).
        assert_eq!(VINAUDIT_ENDPOINT, "https://api.vinaudit.com/query.php");
        assert!(VINAUDIT_FALLBACK.starts_with("https://api.vinaudit.com/"));
    }

    /// The PAID wire, end to end — OPT-IN, because a lookup costs money.
    ///
    /// ```bash
    /// VEHICLE_HISTORY_API_KEY=… THEDOREY_LIVE_VIN=1FT7W2BT5EEB12345 \
    ///   cargo test --lib car_history::tests::live_report_reads_a_vin \
    ///   -- --ignored --nocapture
    /// ```
    ///
    /// Without a key there is nothing to prove the wire WITH, which is why the
    /// refusal shapes above are pinned from captured bodies instead. WITH one
    /// this walks the real provider and prints what a row would draw, which is
    /// the only way to know the endpoint still answers, the JSON is still that
    /// shape, and the record lands on disk beside it.
    #[test]
    #[ignore]
    fn live_report_reads_a_vin() {
        let Ok(vin) = std::env::var("THEDOREY_LIVE_VIN") else {
            eprintln!("set THEDOREY_LIVE_VIN (and VEHICLE_HISTORY_API_KEY) to spend one lookup");
            return;
        };
        let dir = temp("live");
        let store = crate::store::Store::open(&dir.join("thedorey.db")).expect("temp store");
        assert!(
            key(&store).is_some(),
            "set VEHICLE_HISTORY_API_KEY — this test spends a real lookup"
        );
        let history =
            tauri::async_runtime::block_on(fetch(&dir, &store, &vin)).expect("the fetch ran");
        println!(
            "status {} ok {} bytes {} summary {:?}",
            history.status, history.ok, history.bytes, history.summary
        );
        println!("note: {:?}", history.note);
        // Whatever it answered, the ATTEMPT is on disk and reads back — a
        // refusal is stored like a record is, so a row never asks twice.
        let back = stored(&dir, &vin).expect("the attempt is stored");
        assert_eq!(back.vin, vin.trim().to_ascii_uppercase());
        if history.ok {
            assert!(!history.summary.is_empty(), "a record carries the facts a row draws");
            assert!(history.file.is_some(), "the provider's document is kept beside it");
        } else {
            let note = history.note.clone().unwrap_or_default();
            assert!(!note.is_empty(), "a refusal says why, not just that it failed");
            println!("refused: {note}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `128400` reads as an odometer, not a run of digits.
    #[test]
    fn odometer_readings_are_grouped_the_way_a_listing_writes_them() {
        assert_eq!(thousands(128_400), "128,400");
        assert_eq!(thousands(999), "999");
        assert_eq!(thousands(1_000), "1,000");
        assert_eq!(thousands(1_234_567), "1,234,567");
    }
}
