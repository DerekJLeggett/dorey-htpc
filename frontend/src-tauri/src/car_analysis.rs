//! A CAR'S PROFILE, read by the local model.
//!
//! Once a watch has a car's build sheet (NHTSA's free VIN decode), its own
//! history line and what this machine knows about the Carfax report, the shell
//! knows enough to ask the question a person actually has: is this one worth a
//! drive? That answer — a few sentences on the car, a value judgement, a
//! reliability judgement, what it costs to run and what to inspect — is written
//! once per VIN to `<app-data>/car-analysis/<VIN>.json` and read back by the
//! page, so opening the list costs no model turn.
//!
//! Two rules shape it:
//!
//! * **The model is given the facts and nothing else.** No invented specs, no
//!   recall numbers, no market statistics it was not handed — a profile built
//!   from a price and an odometer can support "the miles are high for the year,
//!   so expect wear items", and cannot support "this engine is reliable".
//!   `SYSTEM` says so and `note` carries "too thin to judge" when that is the
//!   honest answer.
//! * **Ratings are two CLOSED scales.** Value is `great|fair|high|unknown` and
//!   reliability `above|average|below|unknown`; the model's prose is folded onto
//!   them (`fold_value` / `fold_reliability`) so a page can draw a chip instead
//!   of parsing English.
//!
//! The worker is background work with nobody waiting on it: one car per pass,
//! minutes apart, and it stands aside while a person is using the model.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::car_carfax::CarfaxReport;
use crate::car_shopper::CarListing;
use crate::car_vpic::DecodedVin;

/// How long an answer stands. A car's build sheet does not change, but the
/// asking price does and so can the model, so a month is when it is re-asked.
const STALE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// The first pass, well after launch: the guide, the captures and the entity
/// index all want the model first, and nobody is waiting on this.
const FIRST_PASS: Duration = Duration::from_secs(7 * 60);
/// One turn per tick. A turn is minutes on a CPU-only box, and a library of
/// thirty cars draining over a couple of hours is the point.
const TICK: Duration = Duration::from_secs(4 * 60);
/// How many stored rows one pass looks at. Past this the oldest analyses are the
/// ones going stale anyway, and the pass comes round again.
const SCAN: i64 = 400;
const MAX_CHECKS: usize = 6;
const MAX_QUESTIONS: usize = 4;
const DESC_CHARS: usize = 700;
const NOTE_CHARS: usize = 400;

/// What the model is told it is doing, and — just as important — what it may not
/// claim. Everything in it is a correction to a model's habit: inventing a fuel
/// economy, calling a car reliable because of its badge, or writing a price
/// verdict out of nothing.
pub const SYSTEM: &str = "You are helping somebody decide whether to drive out and look at a used car. \
    You are given the facts this app holds about one car: a VIN decode (body, engine, drive, \
    transmission, seats), the asking price, the odometer, the seller, the listing's own accident \
    and owner history, and whether a Carfax report could be read. \
    Use ONLY those facts. Do not invent specifications, equipment, recall numbers, fuel economy, \
    repair costs or reliability statistics you were not given, and never present a figure you \
    made up as a fact. Where the facts are too thin for a judgement, say what would settle it \
    (a test drive, a pre-purchase inspection, the service records, the report the listing links \
    to) instead of guessing. Value is a judgement of the ASKING PRICE against the age, mileage \
    and class in front of you: 'great' when it looks cheap for what it is, 'fair' when it looks \
    about the market, 'high' when it looks expensive, 'unknown' when the facts cannot support a \
    call. Reliability is about the MODEL and mileage band as far as the facts allow: 'above', \
    'average', 'below' or 'unknown'. \
    If a PRICE FLAG appears in the facts, the number is not a purchase price: do not judge \
    value against it, do not repeat it as the price, and answer valueRating 'unknown'. \
    If the facts include a read of the seller's photo, treat it as evidence about this car's \
    APPEARANCE only — paint, panels, wheels, what the frame shows — and remember that one \
    photograph cannot show the other side, the interior or any mechanical condition. \
    Answer with ONE JSON object and nothing else, with these keys: \
    description (2-3 sentences on what this car is and who it suits), \
    valueRating (great|fair|high|unknown), valueNote (one sentence saying why), \
    reliabilityRating (above|average|below|unknown), reliabilityNote (one sentence saying why), \
    runningCosts (one sentence on fuel and maintenance that the facts support, or what to check), \
    checkBeforeBuying (3-6 short items to inspect before paying), \
    questions (2-4 short questions to put to the seller).";

/// One of the two closed ratings, with the model's reason for it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarVerdict {
    /// Value: `great|fair|high|unknown`. Reliability: `above|average|below|unknown`.
    pub rating: String,
    pub note: String,
}

/// One car's profile as the model read it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarAnalysis {
    pub vin: String,
    pub at_ms: i64,
    /// The model that wrote it, so a read a year old says what answered.
    pub model: Option<String>,
    /// The price and miles the answer was written from: a car that got cheaper
    /// or was driven further is a different question.
    pub price: Option<u32>,
    pub miles: Option<u32>,
    pub description: String,
    pub value: CarVerdict,
    pub reliability: CarVerdict,
    pub running_costs: String,
    pub check_before_buying: Vec<String>,
    pub questions: Vec<String>,
    /// The honest caveat — usually "the facts could not support a price".
    pub note: Option<String>,
}

/// What a model answered, before this machine's VIN and stamps are put on it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Answer {
    pub description: String,
    pub value: CarVerdict,
    pub reliability: CarVerdict,
    pub running_costs: String,
    pub check_before_buying: Vec<String>,
    pub questions: Vec<String>,
    pub note: Option<String>,
}

/// Cut a string down to a length a row can hold, on a character boundary.
fn cut(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// The JSON object a model meant, even when it wrapped one in prose or a fence.
fn json_body(raw: &str) -> Option<serde_json::Value> {
    let text = raw.trim();
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(text) {
        return Some(value);
    }
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str::<serde_json::Value>(&text[start..=end]).ok()
}

fn text<'a>(root: &'a serde_json::Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| root.get(*key))
        .and_then(|value| value.as_str())
}

fn list(root: &serde_json::Value, keys: &[&str], cap: usize) -> Vec<String> {
    let Some(items) = keys
        .iter()
        .find_map(|key| root.get(*key))
        .and_then(|value| value.as_array())
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| item.as_str())
        .map(|item| cut(item, 160))
        .filter(|item| !item.is_empty())
        .take(cap)
        .collect()
}

/// A value rating, folded onto its closed scale. Prose in, slug out: a small
/// model writes "well below the market" and a row needs a chip.
pub fn fold_value(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return "unknown".into();
    }
    const CHEAP: &[&str] = &[
        "great", "bargain", "good deal", "below market", "below the market", "underpriced",
        "underpriced", "excellent value", "well priced", "below", "cheap",
    ];
    const DEAR: &[&str] = &[
        "high", "overpriced", "above market", "above the market", "expensive", "premium",
        "too much", "over", "steep",
    ];
    const FAIR: &[&str] = &[
        "fair", "market", "about right", "reasonable", "typical", "average", "ok", "okay",
    ];
    if CHEAP.iter().any(|word| lower.contains(word)) {
        return "great".into();
    }
    if DEAR.iter().any(|word| lower.contains(word)) {
        return "high".into();
    }
    if FAIR.iter().any(|word| lower.contains(word)) {
        return "fair".into();
    }
    "unknown".into()
}

/// A reliability rating, folded onto its closed scale.
pub fn fold_reliability(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return "unknown".into();
    }
    const ABOVE: &[&str] = &["above", "excellent", "strong", "high", "good", "better"];
    const BELOW: &[&str] = &["below", "poor", "weak", "low", "concern", "worse", "risky"];
    const AVERAGE: &[&str] = &["average", "typical", "fair", "mid", "reasonable", "solid", "normal"];
    if ABOVE.iter().any(|word| lower.contains(word)) {
        return "above".into();
    }
    if BELOW.iter().any(|word| lower.contains(word)) {
        return "below".into();
    }
    if AVERAGE.iter().any(|word| lower.contains(word)) {
        return "average".into();
    }
    "unknown".into()
}

/// One verdict, from either shape a model writes: a nested object
/// (`"value": {"rating": …, "note": …}`) or flat keys (`"valueRating"`, …).
fn verdict(
    root: &serde_json::Value,
    object: &str,
    rating_keys: &[&str],
    note_keys: &[&str],
    fold: fn(&str) -> String,
) -> CarVerdict {
    let nested = root.get(object).filter(|value| value.is_object());
    let rating = nested
        .and_then(|value| value.get("rating"))
        .and_then(|value| value.as_str())
        .or_else(|| {
            rating_keys
                .iter()
                .find_map(|key| root.get(*key))
                .and_then(|value| value.as_str())
        })
        // `"value": "fair"` is the terse shape, and it says the same thing.
        .or_else(|| root.get(object).and_then(|value| value.as_str()))
        .unwrap_or_default();
    let note = nested
        .and_then(|value| value.get("note"))
        .and_then(|value| value.as_str())
        .or_else(|| {
            note_keys
                .iter()
                .find_map(|key| root.get(*key))
                .and_then(|value| value.as_str())
        })
        .unwrap_or_default();
    CarVerdict {
        rating: fold(rating),
        note: cut(note, NOTE_CHARS),
    }
}

/// The model's reply, read into the shape a row draws.
pub fn parse_reply(raw: &str) -> Result<Answer, String> {
    let root =
        json_body(raw).ok_or_else(|| "the model answered prose, not a JSON object".to_string())?;
    let description = cut(
        text(&root, &["description", "summary", "overview"]).unwrap_or_default(),
        DESC_CHARS,
    );
    if description.is_empty() {
        return Err("the model's answer had no description".into());
    }
    let value = verdict(
        &root,
        "value",
        &["valueRating", "value_rating", "priceRating", "price_rating"],
        &["valueNote", "value_note", "priceNote", "price_note"],
        fold_value,
    );
    let reliability = verdict(
        &root,
        "reliability",
        &["reliabilityRating", "reliability_rating", "reliability"],
        &["reliabilityNote", "reliability_note"],
        fold_reliability,
    );
    let mut note = text(&root, &["note", "caveat"])
        .map(|line| cut(line, NOTE_CHARS))
        .filter(|line| !line.is_empty());
    if value.rating == "unknown" && note.is_none() {
        note = Some("the facts here were too thin for a price judgement".into());
    }
    Ok(Answer {
        description,
        value,
        reliability,
        running_costs: cut(
            text(&root, &["runningCosts", "running_costs"]).unwrap_or_default(),
            NOTE_CHARS,
        ),
        check_before_buying: list(
            &root,
            &["checkBeforeBuying", "check_before_buying", "checks"],
            MAX_CHECKS,
        ),
        questions: list(&root, &["questions", "askTheSeller", "ask"], MAX_QUESTIONS),
        note,
    })
}

/// The listing's own history, in the words a person uses. `None` is the honest
/// "not reported" — which is NOT the same answer as "no accidents".
pub fn history_line(listing: &CarListing) -> String {
    let owners = match (listing.owner_count, listing.one_owner) {
        (Some(1), _) => " · 1 owner".to_string(),
        (Some(count), _) => format!(" · {count} owners"),
        (None, Some(true)) => " · one owner".to_string(),
        _ => String::new(),
    };
    match listing.accidents {
        Some(true) => {
            let count = listing.accident_count.unwrap_or(0);
            let what = if count > 0 {
                format!("{count} accident{}", if count == 1 { "" } else { "s" })
            } else {
                "accidents".to_string()
            };
            format!("{what} reported{owners}")
        }
        Some(false) => format!("no accidents reported{owners}"),
        None => "not reported — nothing here says the car is clean".to_string(),
    }
}

/// What this machine can say about the report, for the prompt.
fn carfax_line(listing: &CarListing, carfax: Option<&CarfaxReport>) -> String {
    match carfax {
        Some(report) if report.ok => format!(
            "a report page was saved on this machine ({} KB)",
            report.bytes.max(1) / 1024
        ),
        Some(report) => format!(
            "no copy could be read here ({}); the listing links to the report",
            cut(&report.note.clone().unwrap_or_else(|| format!("status {}", report.status)), 160)
        ),
        None if listing.carfax_url.is_some() => {
            "the listing links to a report, but this machine has not asked for it".to_string()
        }
        None => "no report link on this listing".to_string(),
    }
}

/// What a paid history record says, in the words the prompt uses. `None` is the
/// honest "nobody has paid for a report here", which is NOT the same answer as
/// a clean title.
fn history_record_line(history: Option<&crate::car_history::History>) -> String {
    match history {
        Some(record) if record.ok => format!(
            "a {} report is saved on this machine — {}",
            record.provider_label,
            record.summary.join("; ")
        ),
        Some(record) => format!(
            "no copy could be read from the paid provider ({})",
            cut(
                record
                    .note
                    .clone()
                    .unwrap_or_else(|| format!("status {}", record.status))
                    .as_str(),
                200
            )
        ),
        None => "none bought for this car — the free decode and the listing's own history \
                 are all that is known"
            .to_string(),
    }
}

/// The profile handed to the model: the facts, in plain lines, and nothing
/// that is not one of them. Pure, so the prompt is pinned without a model.
pub fn profile(
    listing: &CarListing,
    specs: Option<&DecodedVin>,
    carfax: Option<&CarfaxReport>,
    history: Option<&crate::car_history::History>,
) -> String {
    let mut lines: Vec<String> = vec![format!("- {} (VIN {})", listing.title, listing.vin)];
    lines.push(format!(
        "- asking price: {}",
        listing
            .price
            .map(|price| format!("${}", thousands(price)))
            .unwrap_or_else(|| "not listed".into())
    ));
    // The number a listing sometimes carries is a PAYMENT. Saying so in the
    // facts is what stops the model pricing the car against a lease.
    if let Some(note) = crate::car_shopper::price_note(listing.price) {
        lines.push(format!("- PRICE FLAG: {note}"));
    }
    lines.push(format!(
        "- odometer: {}",
        listing
            .miles
            .map(|miles| format!("{} mi", thousands(miles)))
            .unwrap_or_else(|| "not listed".into())
    ));
    let seller: Vec<&str> = [listing.dealer.as_deref(), listing.city.as_deref(), listing.state.as_deref()]
        .into_iter()
        .flatten()
        .filter(|part| !part.trim().is_empty())
        .collect();
    lines.push(format!(
        "- seller: {}",
        if seller.is_empty() {
            "not listed".to_string()
        } else {
            seller.join(", ")
        }
    ));
    lines.push(match specs {
        Some(specs) => format!(
            "- build sheet (NHTSA VIN decode): {}",
            if specs.facts.is_empty() {
                "decoded, but no facts were readable".to_string()
            } else {
                specs.facts.join("; ")
            }
        ),
        None => "- build sheet: not decoded yet — judge only from the rest of this".to_string(),
    });
    lines.push(format!("- listing's own history: {}", history_line(listing)));
    lines.push(format!("- Carfax: {}", carfax_line(listing, carfax)));
    lines.push(format!(
        "- paid vehicle history: {}",
        history_record_line(history)
    ));
    format!("The car:\n{}", lines.join("\n"))
}

/// `24995` → `24,995`, so a prompt reads like a listing.
fn thousands(value: u32) -> String {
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

fn record_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-analysis").join(format!("{vin}.json"))
}

/// Keep one answer. `.tmp` + rename, so a crash cannot leave half a document
/// that every later read would refuse.
fn record(app_data: &Path, analysis: &CarAnalysis) {
    let path = record_path(app_data, &analysis.vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(analysis) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// What this machine already read about a VIN — no model turn.
pub fn stored(app_data: &Path, vin: &str) -> Option<CarAnalysis> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return None;
    }
    let text = std::fs::read_to_string(record_path(app_data, &vin)).ok()?;
    serde_json::from_str::<CarAnalysis>(&text).ok()
}

/// A stored answer is about the car AT A PRICE. A cheaper car (or one driven
/// further since) is a new question, and so is an answer a month old.
pub fn stale(analysis: &CarAnalysis, listing: &CarListing) -> bool {
    crate::store::now_ms() - analysis.at_ms > STALE_MS
        || analysis.price != listing.price
        || analysis.miles != listing.miles
}

pub fn needs_analysis(app_data: &Path, listing: &CarListing) -> bool {
    match stored(app_data, &listing.vin) {
        Some(analysis) => stale(&analysis, listing),
        None => true,
    }
}

/// The next car worth asking about, or `None` when the library is read.
///
/// A car whose build sheet has not landed is WAITED for, never guessed at from
/// its price alone: the decode is free and the drain fills it within minutes,
/// and a profile written without it would have to invent the engine.
pub fn next_target(store: &crate::store::Store, app_data: &Path) -> Result<Option<CarListing>, String> {
    let vpic_dir = app_data.join("car-vpic");
    let mut seen: HashSet<String> = HashSet::new();
    for row in store.car_watch_listings_all(SCAN)? {
        if !seen.insert(row.vin.clone()) {
            continue;
        }
        let Ok(listing) = serde_json::from_str::<CarListing>(&row.payload) else {
            continue;
        };
        if crate::car_vpic::cached(&vpic_dir, &row.vin).is_none() {
            continue;
        }
        if needs_analysis(app_data, &listing) {
            return Ok(Some(listing));
        }
    }
    Ok(None)
}

/// Ask the model about one car, and keep the answer.
pub async fn analyse(app_data: &Path, listing: &CarListing) -> Result<CarAnalysis, String> {
    let specs = crate::car_vpic::cached(&app_data.join("car-vpic"), &listing.vin);
    let carfax = crate::car_carfax::stored(app_data, &listing.vin);
    let history = crate::car_history::stored(app_data, &listing.vin);
    let user = profile(
        listing,
        specs.as_ref(),
        carfax.as_ref(),
        history.as_ref(),
    );
    // What the vision model saw in the seller's picture is a fact about this
    // car too, and it is already stored: the profile reads it instead of
    // paying for a second look at the same image.
    let user = match crate::car_vision::stored(app_data, &listing.vin) {
        Some(read) => format!(
            "{user}\n- the seller's photo (read on this machine): {}",
            crate::car_vision::prompt_line(&read)
        ),
        None => user,
    };
    // What the DOCUMENTS and the rest of the pictures established (body style,
    // size class, cab, engine, adaptive cruise, leather, CarPlay…) is a fact
    // about this car too, and it is the only place a reader sees it — a
    // derivation nobody quotes is work nobody reads.
    let user = match crate::car_enrich::stored(app_data, &listing.vin) {
        Some(derived) => match crate::car_enrich::prompt_line(&derived) {
            line if !line.is_empty() => format!("{user}\n- {line}"),
            _ => user,
        },
        None => user,
    };
    let model = crate::ollama::model_for("analysis");
    let raw = crate::ollama::chat_json(SYSTEM, &user, Some(&model))?;
    let mut answer = parse_reply(&raw)?;
    // The listing's number is not a price, so no rating written against it can
    // stand — whatever the model answered. The rule owns this, not the prompt.
    if let Some(note) = crate::car_shopper::price_note(listing.price) {
        answer.value = CarVerdict {
            rating: "unknown".into(),
            note,
        };
    }
    let analysis = CarAnalysis {
        vin: listing.vin.clone(),
        at_ms: crate::store::now_ms(),
        model: Some(model),
        price: listing.price,
        miles: listing.miles,
        description: answer.description,
        value: answer.value,
        reliability: answer.reliability,
        running_costs: answer.running_costs,
        check_before_buying: answer.check_before_buying,
        questions: answer.questions,
        note: answer.note,
    };
    record(app_data, &analysis);
    Ok(analysis)
}

/// One turn, if there is a car to read and nobody is using the model.
pub fn pass(store: &crate::store::Store, app_data: &Path, app: &crate::AppHandle) {
    // A person's question comes first: Ollama answers one request per model, so
    // starting a background turn under somebody's press is how a spoken command
    // waits minutes.
    if crate::ollama::interactive_busy() {
        return;
    }
    // The picture comes FIRST: it is the same model budget, it needs no build
    // sheet, and the profile written right after it quotes its answer.
    if crate::car_vision::pass(store, app_data, app) {
        return;
    }
    let target = match next_target(store, app_data) {
        Ok(target) => target,
        Err(error) => {
            eprintln!("[car-analysis] the stored cars could not be read: {error}");
            return;
        }
    };
    let Some(listing) = target else {
        return;
    };
    match tauri::async_runtime::block_on(analyse(app_data, &listing)) {
        Ok(read) => {
            eprintln!(
                "[car-analysis] \"{}\": value {}, reliability {}",
                listing.title, read.value.rating, read.reliability.rating
            );
            use tauri::Emitter;
            let payload = serde_json::json!({
                "vin": read.vin,
                "title": listing.title,
                "value": read.value.rating,
                "reliability": read.reliability.rating,
            });
            if let Err(error) = app.emit("car://analysis", payload) {
                eprintln!("[car-analysis] the notice could not be sent: {error}");
            }
        }
        Err(error) => eprintln!("[car-analysis] \"{}\": {error}", listing.title),
    }
}

/// The worker: a car every few minutes, one at a time.
///
/// `THEDOREY_CAR_ANALYSIS=0` disables it for a box that would rather spend its
/// model on the library and the index.
pub fn spawn_worker(store: std::sync::Arc<crate::store::Store>, app_data: PathBuf, app: crate::AppHandle) {
    if std::env::var("THEDOREY_CAR_ANALYSIS")
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
    {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_PASS);
        loop {
            pass(&store, &app_data, &app);
            std::thread::sleep(TICK);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIN: &str = "1FT7W2BT5EEB12345";

    /// The rule `analyse` applies; exposed for the test only.
    fn stored_verdict(listing: &CarListing, answered: CarVerdict) -> CarVerdict {
        match crate::car_shopper::price_note(listing.price) {
            Some(note) => CarVerdict { rating: "unknown".into(), note },
            None => answered,
        }
    }

    fn truck() -> CarListing {
        CarListing {
            vin: VIN.into(),
            title: "2014 Ford F-250 Lariat".into(),
            year: Some(2014),
            price: Some(24_995),
            miles: Some(128_400),
            used: Some(true),
            dealer: Some("Smith Motors".into()),
            city: Some("Phoenix".into()),
            state: Some("AZ".into()),
            accidents: Some(false),
            accident_count: Some(0),
            owner_count: Some(2),
            carfax_url: Some("https://www.carfax.com/VehicleHistory/p/Report.cfx?vin=1FT7W2BT5EEB12345".into()),
            ..CarListing::default()
        }
    }

    fn decoded() -> DecodedVin {
        DecodedVin {
            vin: VIN.into(),
            title: Some("2014 FORD F-250 Lariat".into()),
            seats: Some(5),
            facts: vec![
                "body: Pickup".into(),
                "drive: 4WD/4-Wheel Drive/4x4".into(),
                "engine litres: 6.2".into(),
                "horsepower: 383".into(),
                "cylinders: 8".into(),
            ],
            note: None,
        }
    }

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("car-analysis-{tag}-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The profile is the facts the box holds — the sheet, the price, the
    /// odometer, the history line and what is known about the report — and a
    /// car with no decode says so rather than letting a model fill the gap.
    #[test]
    fn the_profile_is_written_from_what_this_machine_holds() {
        let listing = truck();
        let report = CarfaxReport {
            vin: VIN.into(),
            url: "https://www.carfax.com/x".into(),
            fetched_ms: 1,
            ok: false,
            status: 403,
            bytes: 770,
            file: None,
            note: Some("carfax.com answered 403 — its report page needs JavaScript".into()),
        };
        let text = profile(&listing, Some(&decoded()), Some(&report), None);
        assert!(text.contains("2014 Ford F-250 Lariat"));
        assert!(text.contains("VIN 1FT7W2BT5EEB12345"));
        assert!(text.contains("asking price: $24,995"));
        assert!(text.contains("odometer: 128,400 mi"));
        assert!(text.contains("Smith Motors, Phoenix, AZ"));
        assert!(text.contains("engine litres: 6.2"));
        assert!(text.contains("no accidents reported · 2 owners"));
        assert!(text.contains("403"), "the refusal is a fact about the report");
        assert!(!text.contains("adaptive cruise"), "no option the box does not hold");

        let bare = profile(&listing, None, None, None);
        assert!(bare.contains("build sheet: not decoded yet"));
        assert!(bare.contains("has not asked for it"));
        assert!(!bare.contains("horsepower"));
        assert!(bare.contains("none bought for this car"));

        let no_link = CarListing { carfax_url: None, ..truck() };
        assert!(profile(&no_link, None, None, None).contains("no report link on this listing"));
    }

    /// The one number a listing gets wrong, and the two things it changes: the
    /// facts say the price is a payment, and the ANSWER cannot rate value from
    /// it however confidently the model tried.
    #[test]
    fn a_price_that_cannot_be_a_purchase_price_is_flagged_and_never_rated() {
        let lease = CarListing {
            price: Some(399),
            miles: Some(17_622),
            ..truck()
        };
        let facts = profile(&lease, Some(&decoded()), None, None);
        assert!(facts.contains("asking price: $399"), "the number is quoted as listed");
        assert!(facts.contains("PRICE FLAG"), "the model is told outright");
        // A real price carries no flag at all.
        assert!(!profile(&truck(), Some(&decoded()), None, None).contains("PRICE FLAG"));

        // …and what the shell stores cannot disagree with it.
        let answered = parse_reply(
            r#"{"description": "A small crossover.", "valueRating": "great",
                "valueNote": "Cheap for the year.", "reliabilityRating": "average"}"#,
        )
        .unwrap();
        assert_eq!(answered.value.rating, "great", "the model did rate it");
        let stored = stored_verdict(&lease, answered.value);
        assert_eq!(stored.rating, "unknown");
        assert!(stored.note.contains("monthly payment"));
    }

    /// The model writes prose; the page draws a chip. Both scales are closed, and
    /// an unreadable label is `unknown` rather than a word the row does not know.
    #[test]
    fn a_prose_rating_is_folded_onto_the_two_closed_scales() {
        assert_eq!(fold_value("Well below the market"), "great");
        assert_eq!(fold_value("A bargain for these miles"), "great");
        assert_eq!(fold_value("About the market"), "fair");
        assert_eq!(fold_value("Priced high for a 2014"), "high");
        assert_eq!(fold_value("overpriced"), "high");
        assert_eq!(fold_value(""), "unknown");
        assert_eq!(fold_value("purple"), "unknown");

        assert_eq!(fold_reliability("Above average for the class"), "above");
        assert_eq!(fold_reliability("Below average — expect repairs"), "below");
        assert_eq!(fold_reliability("Solid, typical for the year"), "average");
        assert_eq!(fold_reliability(""), "unknown");
    }

    /// Both shapes a model writes are read, a fenced answer is still JSON, and an
    /// answer with no description is a failure rather than an empty card.
    #[test]
    fn the_reply_is_read_in_either_shape_a_model_writes() {
        let flat = parse_reply(
            r#"```json
            {"description": "A heavy-duty pickup with the 6.2 V8.",
             "valueRating": "Fair", "valueNote": "About the market for these miles.",
             "reliabilityRating": "below average", "reliabilityNote": "The mileage band is hard on wear items.",
             "runningCosts": "Fuel will be the biggest cost.",
             "checkBeforeBuying": ["Frame rust", "  ", "Transmission service records", "Tires"],
             "questions": ["Any accidents?", "Do you have service records?"]}
            ```"#,
        )
        .unwrap();
        assert!(flat.description.contains("6.2 V8"));
        assert_eq!(flat.value.rating, "fair");
        assert_eq!(flat.reliability.rating, "below");
        assert_eq!(flat.check_before_buying.len(), 3, "a blank item is not an item");
        assert_eq!(flat.questions.len(), 2);

        let nested = parse_reply(
            r#"{"summary": "A clean-looking truck.", "value": {"rating": "great", "note": "Cheap for the miles."},
                "reliability": "average"}"#,
        )
        .unwrap();
        assert_eq!(nested.value.rating, "great");
        assert_eq!(nested.value.note, "Cheap for the miles.");
        assert_eq!(nested.reliability.rating, "average");

        // Too thin to price is said out loud, not left as a blank chip reason.
        let thin = parse_reply(r#"{"description": "A truck.", "valueRating": "unknown"}"#).unwrap();
        assert_eq!(thin.value.rating, "unknown");
        assert!(thin.note.unwrap().contains("too thin"));

        assert!(parse_reply("I think it is a nice truck.").is_err());
        assert!(parse_reply(r#"{"valueRating": "fair"}"#).is_err());
    }

    /// An answer belongs to the car AT A PRICE: a cheaper listing (or one driven
    /// further) is a new question, and a month-old answer is re-asked.
    #[test]
    fn a_stored_answer_stands_until_the_listing_moves() {
        let dir = temp("stale");
        let listing = truck();
        let read = CarAnalysis {
            vin: VIN.into(),
            at_ms: crate::store::now_ms(),
            model: Some("llama3.2:3b".into()),
            price: listing.price,
            miles: listing.miles,
            description: "A heavy-duty pickup.".into(),
            value: CarVerdict { rating: "fair".into(), note: "About the market.".into() },
            reliability: CarVerdict { rating: "average".into(), note: "Typical for the year.".into() },
            running_costs: "Fuel is the cost.".into(),
            check_before_buying: vec!["Frame rust".into()],
            questions: vec!["Service records?".into()],
            note: None,
        };
        record(&dir, &read);
        let back = stored(&dir, VIN).unwrap();
        assert_eq!(back.value.rating, "fair");
        assert!(!needs_analysis(&dir, &listing), "a fresh answer is reused");

        let cheaper = CarListing { price: Some(23_495), ..truck() };
        assert!(needs_analysis(&dir, &cheaper), "a price drop asks again");
        let driven = CarListing { miles: Some(131_000), ..truck() };
        assert!(needs_analysis(&dir, &driven));

        let old = CarAnalysis { at_ms: crate::store::now_ms() - STALE_MS - 1, ..read };
        record(&dir, &old);
        assert!(needs_analysis(&dir, &listing), "a month-old answer is asked again");
        assert!(crate::car_analysis::stored(&dir, "notavin").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The pass waits for a car's build sheet, and stops when every car has a
    /// fresh answer — that is what keeps a CPU box from re-reading the same truck
    /// every four minutes.
    #[test]
    fn the_pass_waits_for_the_build_sheet_and_reads_each_car_once() {
        let dir = temp("pass");
        let store = crate::store::Store::open(&dir.join("thedorey.db")).unwrap();
        let id = store.car_watch_insert(1, "Trucks", "{}", true).unwrap();
        let listing = truck();
        let payload = serde_json::to_string(&listing).unwrap();
        store
            .car_watch_touch_listing(
                id,
                &listing.vin,
                &listing.title,
                listing.price.map(|price| price as i64),
                listing.miles.map(|miles| miles as i64),
                listing.year.map(|year| year as i64),
                &payload,
                1_000,
                1,
            )
            .unwrap();

        assert!(
            next_target(&store, &dir).unwrap().is_none(),
            "a car with no build sheet is waited for, not guessed at"
        );

        let vpic = dir.join("car-vpic");
        std::fs::create_dir_all(&vpic).unwrap();
        std::fs::write(
            vpic.join(format!("decode-{VIN}.json")),
            serde_json::to_string(&decoded()).unwrap(),
        )
        .unwrap();
        assert_eq!(
            next_target(&store, &dir).unwrap().map(|car| car.vin),
            Some(VIN.to_string())
        );

        record(
            &dir,
            &CarAnalysis {
                vin: VIN.into(),
                at_ms: crate::store::now_ms(),
                model: Some("llama3.2:3b".into()),
                price: listing.price,
                miles: listing.miles,
                description: "A heavy-duty pickup.".into(),
                value: CarVerdict { rating: "fair".into(), note: "About the market.".into() },
                reliability: CarVerdict { rating: "average".into(), note: String::new() },
                running_costs: String::new(),
                check_before_buying: Vec::new(),
                questions: Vec::new(),
                note: None,
            },
        );
        assert!(
            next_target(&store, &dir).unwrap().is_none(),
            "a fresh read is not asked twice"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `24995` reads as a listing's price, not a run of digits.
    #[test]
    fn prices_are_grouped_the_way_a_listing_writes_them() {
        assert_eq!(thousands(24_995), "24,995");
        assert_eq!(thousands(999), "999");
        assert_eq!(thousands(1_000), "1,000");
        assert_eq!(thousands(1_234_567), "1,234,567");
    }
}
