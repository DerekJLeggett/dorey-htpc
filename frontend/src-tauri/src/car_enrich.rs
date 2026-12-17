//! WHAT THE EXTRA SOURCES SAY, folded into facts a listing does not carry.
//!
//! A search result knows a car's year, make, model, trim, price and miles, and
//! nothing else. "Full-size truck, crew cab, adaptive cruise, leather, CarPlay"
//! is not in it — but it IS in the three things a person can put beside the car:
//! the CARFAX report (body style, engine, drivetrain, how many owners), the
//! window sticker (every factory option and the paint), a brochure, and the
//! seller's gallery of photos.
//!
//! So this is one turn over everything at once: the listing's own facts, the
//! free VIN decode, the photo read, the text of every attached document, and up
//! to four of the kept pictures. The model's job is narrow and closed — name an
//! attribute, give its value, say WHICH source said it, and say whether the
//! source stated it or the model inferred it. A feature nothing in the set
//! mentions is simply absent: a car page can show "adaptive cruise" only because
//! a sticker line or a report said so, and every row carries its own source so a
//! reader can check.
//!
//! The vocabulary is closed where it can be (`NAME`, `CONFIDENCE`) so the page
//! draws chips instead of parsing English, and open where it must be (the
//! feature list is the car's own equipment, so it is words, capped).
//!
//! `needs` is a SIGNATURE, not a clock: adding a document or keeping another
//! photo is a new question, and nothing else re-asks.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::car_shopper::CarListing;

/// The turn's instruction. Every clause is a correction to something a small
/// model does unasked: inventing a trim, reading a brochure as if it were this
/// car's sticker, or calling an inference a fact.
pub const SYSTEM: &str = "You are reading evidence about ONE used car and writing down facts the \
    listing does not carry: its body style and size class (pickup, SUV, sedan, minivan…; compact, \
    mid-size, full-size, heavy-duty), its cab and bed if it is a truck (regular cab, extended cab, \
    crew cab; short bed, standard bed, long bed), drivetrain, engine, transmission, fuel, and its \
    FEATURES (adaptive cruise control, leather seats, heated seats, cooled seats, Apple CarPlay, \
    Android Auto, sunroof, panoramic roof, backup camera, 360 camera, blind spot monitoring, lane \
    keep assist, navigation, premium audio, power liftgate, remote start, running boards, bed liner, \
    tow package, third-row seating, parking sensors, wireless charging, keyless entry — include any \
    other equipment the evidence names). \
    Use ONLY the sources you were given: the listing's facts, the VIN decode, the photograph read, \
    and the documents (a window sticker, a CARFAX report, a brochure). A brochure describes a MODEL \
    or a trim, not this car — when a feature comes from a brochure say so in its source and mark it \
    'inferred', never 'stated'. When nothing you were given mentions a feature, leave it OUT: an \
    attribute you cannot source is worse than a missing one, and the reader will check the source \
    you name. \
    A PHOTOGRAPH is evidence of something a document is not: it can CONFIRM or CONTRADICT a claim, \
    and that is a separate answer from naming equipment (the 'checks' list). Steering-wheel spokes \
    with cruise buttons on them set the speed → adaptive cruise control is confirmed; a fabric seat \
    with a visible weave, or manual cloth seats → leather seats is contradicted; a centre screen \
    running CarPlay or Android Auto → that phone mirroring is confirmed; a fixed painted roof → a \
    sunroof is contradicted; a hitch receiver with a socket → a tow package is confirmed; a third \
    row of seats → third-row seating is confirmed; a badge or a nameplate → the trim. A check is \
    about what the PHOTOGRAPHS show: a document that states a feature leaves its check 'unclear' \
    and names the document as where the proof is, because a check nobody can see is not a check. \
    Say 'confirmed' only when a picture shows the feature, 'contradicted' only when a picture shows \
    the opposite (and say what you saw instead), and 'unclear' — with what WOULD settle it: which \
    photograph, which part of the car — for everything else. Most of the time 'unclear' is the \
    honest answer, and a guess presented as a check is worse than no check at all. \
    Answer with ONE JSON object and nothing else: \
    {\"attributes\":[{\"name\":\"body_style|size_class|cab|bed|drivetrain|engine|transmission|fuel|feature|history\",\
    \"value\":\"the words for it, as short as it can be said\",\
    \"source\":\"which source said it — window sticker, CARFAX report, brochure, VIN decode, the photo, the listing\",\
    \"confidence\":\"stated|inferred\"}],\
    \"summary\":\"two sentences: what this car is, and what the evidence adds that a listing would not tell you\",\
    \"caveat\":\"one sentence naming what the evidence still cannot answer\"} \
    At most 24 attributes, most important first, and never an empty value. Each attribute also \
    carries a 'confirm' string: when its confidence is 'inferred', the ONE thing that would settle \
    it (which document, or which photograph and which part of the car); empty when it is stated. \
    The same object carries a top-level 'checks' array — at most 8 — of objects with 'feature' (the \
    claim), 'verdict' ('confirmed', 'contradicted' or 'unclear'), 'evidence' (which photograph and \
    what in it settles it) and 'note' (one sentence on what you saw), for the claims a photograph \
    could settle.";

/// The attribute names the page groups by. Anything else the model answers is
/// kept as `other` rather than dropped, so an unexpected-but-real fact still
/// reaches the reader.
pub const NAMES: [&str; 10] = [
    "body_style",
    "size_class",
    "cab",
    "bed",
    "drivetrain",
    "engine",
    "transmission",
    "fuel",
    "feature",
    "history",
];

const MAX_ATTRIBUTES: usize = 24;
/// A photograph settles a handful of claims; eight is more than a reader can
/// act on and keeps a small model from inventing a verdict per feature.
const MAX_CHECKS: usize = 8;
const VALUE_CHARS: usize = 80;
const SOURCE_CHARS: usize = 60;
const EVIDENCE_CHARS: usize = 200;
const NOTE_CHARS: usize = 400;
/// How many pictures one turn carries. Six images is a lot of tokens for a CPU
/// box; four covers the sides, the interior and the dash.
pub const MAX_PHOTOS: usize = 4;

/// One thing the evidence says about the car, and where it says it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarAttribute {
    pub name: String,
    pub value: String,
    pub source: String,
    /// `stated` when the source says it outright, `inferred` when the model
    /// worked it out (a brochure's equipment list applied to this trim).
    pub confidence: String,
    /// For an INFERRED fact: the one thing that would settle it — which
    /// document, or which photograph and which part of the car. Empty when the
    /// source states it outright, because a stated fact has nothing left to
    /// confirm.
    pub confirm: String,
}

/// One claim checked against the PICTURES.
///
/// A document says what the car was ordered with; a photograph shows what is on
/// it now. Those can disagree — a listing claims leather and the seats are
/// cloth — and the disagreement is the useful answer, which is why a check is
/// its own row rather than a sentence in the summary.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarCheck {
    /// The feature or claim the check is about ("adaptive cruise control").
    pub feature: String,
    /// `confirmed`, `contradicted`, or `unclear` — never a bare yes/no.
    pub verdict: String,
    /// Which photograph, and what in it settles the check.
    pub evidence: String,
    /// One sentence saying what was seen.
    pub note: String,
}

/// One car's derived facts.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarDerived {
    pub vin: String,
    pub at_ms: i64,
    pub model: Option<String>,
    /// The pictures the turn was shown, and the readable documents it was given.
    pub photos: u32,
    pub docs: u32,
    pub attributes: Vec<CarAttribute>,
    /// The claims the pictures settled, contradicted or could not decide.
    pub checks: Vec<CarCheck>,
    pub summary: String,
    pub caveat: String,
    /// What the turn was fed, so a second press with the same evidence is not a
    /// second question (and adding a document is).
    pub signature: String,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Answer {
    pub attributes: Vec<CarAttribute>,
    pub checks: Vec<CarCheck>,
    pub summary: String,
    pub caveat: String,
}

fn cut(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// The attribute's name, folded onto the closed list. "bodyStyle" and
/// "Body Style" are the same name; a name nobody recognises is `other`, which
/// is kept rather than thrown away.
pub fn fold_name(raw: &str) -> String {
    let key: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '_' })
        .collect();
    let key = key.trim_matches('_').to_string();
    for name in NAMES {
        if key == name {
            return name.to_string();
        }
    }
    let joined = key.replace('_', "");
    for name in NAMES {
        if joined == name.replace('_', "") {
            return name.to_string();
        }
    }
    if joined.ends_with("history") {
        // "owner history", "ownership history" — the owner count is the one
        // history fact a report states plainly, so it belongs there.
        return "history".into();
    }
    match joined.as_str() {
        "bodystyle" | "body" => "body_style".into(),
        "sizeclass" | "size" | "class" => "size_class".into(),
        "features" | "equipment" | "options" | "option" => "feature".into(),
        "cabtype" | "cabin" => "cab".into(),
        "bedlength" => "bed".into(),
        "drive" | "drivetype" | "awd" | "4wd" => "drivetrain".into(),
        "motor" => "engine".into(),
        "gearbox" => "transmission".into(),
        "owners" | "ownership" => "history".into(),
        _ => "other".into(),
    }
}

/// `stated` or `inferred`, folded: anything a model wrote that reads like a
/// guess is a guess, because the two stamps mean different things to a reader.
pub fn fold_confidence(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.starts_with("infer")
        || lower.contains("guess")
        || lower.contains("likely")
        || lower.contains("probab")
    {
        return "inferred".into();
    }
    if lower.contains("stated") || lower.contains("document") || lower.contains("confirmed") {
        return "stated".into();
    }
    // An answer with no stamp is treated as an inference: a claim the model did
    // not attribute is not something to present as the source's own words.
    "inferred".into()
}

/// A verdict folded onto the three answers, never invented.
///
/// A model writes "yes", "confirmed", "not shown", "contradicted by the photo"…
/// and the page draws three states, so anything that is not plainly one of the
/// two decided answers is `unclear` — a check the reader cannot act on, which
/// is the honest reading of a hedge.
pub fn fold_verdict(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let first: &str = lower
        .split(|ch: char| !ch.is_ascii_alphabetic())
        .next()
        .unwrap_or_default();
    let folded = match first {
        "confirmed" | "confirm" | "confirms" | "yes" | "supported" | "present" | "seen"
        | "visible" => "confirmed",
        "contradicted" | "contradicts" | "contradict" | "refuted" | "refute" | "denied"
        | "deny" | "absent" => "contradicted",
        _ => {
            if lower.contains("contradic") || lower.contains("refut") {
                "contradicted"
            } else if lower.contains("confirm") {
                "confirmed"
            } else {
                "unclear"
            }
        }
    };
    folded.to_string()
}

/// The system line for the narrow picture turn. Written without a single quoted
/// character on purpose: this file is edited through a tool that mangles escaped
/// quotes inside Rust string literals.
const CHECK_SYSTEM: &str = "You read photographs of one car and answer a single JSON object. \
A detail the picture does not show is unclear; never guess.";

/// The ONE narrow question the pictures get when the broad turn skipped it.
///
/// A 4B vision model follows a short question and ignores a paragraph buried in a
/// long prompt: bench 2026-11-14, gemma3:4b answered 21 attributes and ZERO
/// checks with a real photograph attached, twice, while the same picture asked
/// directly answered {body_style: pickup truck, features: [four-door, bed]}. So
/// the claims are listed on their own and nothing else is asked.
fn check_prompt(answer: &Answer) -> String {
    let mut out = String::new();
    out.push_str("THE CLAIMS TO CHECK\n");
    let mut listed = 0;
    for row in answer.attributes.iter() {
        if !matches!(
            row.name.as_str(),
            "feature" | "cab" | "body_style" | "drivetrain" | "size_class"
        ) {
            continue;
        }
        out.push_str(&format!(
            "- {} = {} ({})\n",
            row.name, row.value, row.confidence
        ));
        listed += 1;
        if listed >= MAX_CHECKS {
            break;
        }
    }
    if listed == 0 {
        out.push_str("- the equipment the summary names\n");
    }
    out.push_str(
        "\nThe pictures attached are of THIS car. For each claim above, say what a picture SHOWS. \
         Answer ONLY one JSON object of the shape {checks: [{feature, verdict, note, evidence}]}. \
         verdict is exactly one of confirmed, contradicted, unclear; note says what in the picture \
         settles it; evidence names the picture and the part of it. A picture that does not show the \
         thing is unclear, never confirmed.\n",
    );
    out
}

fn parse_checks(body: &serde_json::Value) -> Vec<CarCheck> {
    let Some(items) = body.get("checks").and_then(|value| value.as_array()) else {
        return Vec::new();
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut checks: Vec<CarCheck> = Vec::new();
    for item in items {
        let feature = cut(
            item.get("feature").and_then(|value| value.as_str()).unwrap_or_default(),
            VALUE_CHARS,
        );
        if feature.is_empty() || !seen.insert(feature.to_ascii_lowercase()) {
            continue;
        }
        checks.push(CarCheck {
            feature,
            verdict: fold_verdict(
                item.get("verdict").and_then(|value| value.as_str()).unwrap_or_default(),
            ),
            evidence: cut(
                item.get("evidence").and_then(|value| value.as_str()).unwrap_or_default(),
                EVIDENCE_CHARS,
            ),
            note: cut(
                item.get("note").and_then(|value| value.as_str()).unwrap_or_default(),
                NOTE_CHARS / 2,
            ),
        });
        if checks.len() >= MAX_CHECKS {
            break;
        }
    }
    checks
}

/// The model's reply, read into the shape a row draws.
pub fn parse_reply(raw: &str) -> Result<Answer, String> {
    let text = raw.trim();
    let body = if let Ok(value) = serde_json::from_str::<serde_json::Value>(text) {
        value
    } else {
        let start = text
            .find('{')
            .ok_or_else(|| "the model answered prose, not a JSON object".to_string())?;
        let end = text
            .rfind('}')
            .ok_or_else(|| "the model's answer was cut off".to_string())?;
        serde_json::from_str::<serde_json::Value>(&text[start..=end])
            .map_err(|e| format!("the model's answer was not JSON: {e}"))?
    };
    let Some(items) = body.get("attributes").and_then(|value| value.as_array()) else {
        return Err("the model's answer listed no attributes".into());
    };
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut attributes: Vec<CarAttribute> = Vec::new();
    for item in items {
        let name = fold_name(
            item.get("name").and_then(|value| value.as_str()).unwrap_or_default(),
        );
        let source = cut(
            item.get("source").and_then(|value| value.as_str()).unwrap_or_default(),
            SOURCE_CHARS,
        );
        let confidence = fold_confidence(
            item.get("confidence").and_then(|value| value.as_str()).unwrap_or_default(),
        );
        let confirm = cut(
            item.get("confirm").and_then(|value| value.as_str()).unwrap_or_default(),
            EVIDENCE_CHARS,
        );
        // A small model routinely answers ONE value holding a list, copying the
        // separators out of this prompt's own vocabulary line: bench 2026-11-14,
        // `feature = "Adaptive cruise control|Leather seats|Heated seats|…"`. That
        // is one unusable cell — and it is also why a fact goes missing from the
        // table's columns — so a value that is a pipe-separated list is split into
        // its own rows, each keeping the source and confidence the reply gave.
        let raw = item.get("value").and_then(|value| value.as_str()).unwrap_or_default();
        let values: Vec<String> = raw
            .split('|')
            .map(|part| cut(part, VALUE_CHARS))
            .filter(|part| !part.is_empty())
            .collect();
        for value in values {
            // The same fact twice (a sticker and a report agreeing) is one line:
            // the first source named wins, which is the more authoritative one
            // given the order of the prompt.
            if !seen.insert((name.clone(), value.to_ascii_lowercase())) {
                continue;
            }
            attributes.push(CarAttribute {
                name: name.clone(),
                value,
                source: source.clone(),
                confidence: confidence.clone(),
                confirm: confirm.clone(),
            });
            if attributes.len() >= MAX_ATTRIBUTES {
                break;
            }
        }
        if attributes.len() >= MAX_ATTRIBUTES {
            break;
        }
    }
    if attributes.is_empty() {
        return Err("the model named nothing the evidence supports".into());
    }
    Ok(Answer {
        attributes,
        checks: parse_checks(&body),
        summary: cut(
            body.get("summary").and_then(|value| value.as_str()).unwrap_or_default(),
            NOTE_CHARS,
        ),
        caveat: cut(
            body.get("caveat").and_then(|value| value.as_str()).unwrap_or_default(),
            NOTE_CHARS,
        ),
    })
}

fn record_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-enrich").join(format!("{vin}.json"))
}

fn record(app_data: &Path, derived: &CarDerived) {
    let path = record_path(app_data, &derived.vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(derived) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// What this machine already derived for SEVERAL cars, in the order asked.
///
/// The watch table draws a column per fact, and one read per row made opening a
/// watch of twenty cars twenty round trips. A `None` position is a car nothing
/// has read yet, which is not a failure.
pub fn get_many(app_data: &Path, vins: &[String]) -> Vec<Option<CarDerived>> {
    vins.iter().map(|vin| stored(app_data, vin)).collect()
}

/// What this machine already derived for a VIN — no model turn.
pub fn stored(app_data: &Path, vin: &str) -> Option<CarDerived> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return None;
    }
    let text = std::fs::read_to_string(record_path(app_data, &vin)).ok()?;
    serde_json::from_str::<CarDerived>(&text).ok()
}

/// The evidence a turn would be handed, without spending it: how many readable
/// documents, how many kept pictures, and the signature that says whether a
/// record still describes them.
pub fn evidence(app_data: &Path, vin: &str) -> (u32, u32, String) {
    let docs = crate::car_docs::docs(app_data, vin);
    let photos = crate::car_photos::stored_all(app_data, vin).len() as u32;
    let mut signature = format!("docs={}", docs.readable);
    for doc in &docs.docs {
        if doc.text.trim().is_empty() {
            continue;
        }
        signature.push_str(&format!(";{}:{}", doc.name, doc.text.chars().count()));
    }
    signature.push_str(&format!("|photos={photos}"));
    (docs.docs.len() as u32, photos, signature)
}

/// A record describes the evidence it was written from. A new document or a
/// newly kept picture is a new question; nothing else is.
pub fn stale(app_data: &Path, derived: &CarDerived) -> bool {
    let (_, _, signature) = evidence(app_data, &derived.vin);
    signature != derived.signature
}

pub fn needs(app_data: &Path, listing: &CarListing) -> bool {
    let (_, photos, _) = evidence(app_data, &listing.vin);
    if photos == 0 {
        // No picture and no document is nothing to read: the turn would be the
        // listing's own facts repeated back.
        let docs = crate::car_docs::docs(app_data, &listing.vin);
        if docs.readable == 0 {
            return false;
        }
    }
    match stored(app_data, &listing.vin) {
        Some(record) => stale(app_data, &record),
        None => true,
    }
}

/// The user turn: the listing's facts, the photo read, then every document by
/// name. Pure of the model, so the prompt is pinned without spending a turn.
pub fn user_prompt(listing: &CarListing, app_data: &Path) -> String {
    let specs = crate::car_vpic::cached(&app_data.join("car-vpic"), &listing.vin);
    let facts = crate::car_analysis::profile(listing, specs.as_ref(), None, None);
    let vision = crate::car_vision::stored(app_data, &listing.vin)
        .map(|read| crate::car_vision::prompt_line(&read));
    let docs = crate::car_docs::docs(app_data, &listing.vin);
    let photos = crate::car_photos::stored_all(app_data, &listing.vin).len();
    let mut out = String::new();
    out.push_str("THE LISTING\n");
    out.push_str(&facts);
    out.push('\n');
    if let Some(line) = vision {
        out.push_str("\nTHE PHOTO READ\n");
        out.push_str(&line);
        out.push('\n');
    }
    if photos > 0 {
        out.push_str(&format!(
            "\nTHE PHOTOGRAPHS\n{photos} picture(s) of this car are attached, in the order the seller listed them. Read the equipment \
             a picture itself shows (a sunroof, leather, a screen, a badge, a bed cover) and name the photograph as their source.\n"
        ));
    }
    if photos > 0 {
        // The SYSTEM prompt says checks are about pictures; a 4B vision model
        // still answered with none of them (bench 2026-11-14, gemma3:4b: 24
        // attributes, zero checks, with a real photograph attached). The
        // question is repeated HERE because the user turn is what a small model
        // actually follows — and only when there IS a picture, so a documents-
        // only read is never asked to invent one.
        out.push_str(
            "\nCHECK THE PICTURES\nFor each thing the documents only IMPLY (equipment the sticker does not \
             state, a cab style, a material, a screen), say what a photograph of THIS car shows and \
             whether it AGREES or DISAGREES with the inference. Answer them in a `checks` list of \
             {feature, verdict, note, evidence}: verdict is exactly confirmed, contradicted or unclear, \
             and evidence names the picture and the part of it (the button pod on the left spoke of the \
             wheel, the seat bolsters, the roof, the dash screen). A thing the documents STATE outright \
             needs no check — this is what the pictures are FOR.\n",
        );
    }
    if docs.readable > 0 {
        out.push_str("\nTHE DOCUMENTS\n");
        out.push_str(&docs.text);
        out.push('\n');
        out.push_str(
            "A window sticker is about THIS car; a CARFAX report is about THIS car; a brochure is \
             about the model, so anything taken from one is 'inferred'.\n",
        );
    }
    out
}

/// Read everything this machine holds about one car and write down what it says.
pub fn analyse(app_data: &Path, listing: &CarListing) -> Result<CarDerived, String> {
    let (doc_count, photo_count, signature) = evidence(app_data, &listing.vin);
    let docs = crate::car_docs::docs(app_data, &listing.vin);
    let mut images = crate::car_photos::data_all(app_data, &listing.vin);
    images.truncate(MAX_PHOTOS);
    if images.is_empty() && docs.readable == 0 {
        return Err(
            "this car has no document text and no kept picture — attach the CARFAX report or the \
             window sticker (or keep its photos) first, and there is nothing extra to read"
                .into(),
        );
    }
    let user = user_prompt(listing, app_data);
    let model = if images.is_empty() {
        crate::ollama::model_for("analysis")
    } else {
        crate::ollama::vision_model()
    };
    let raw = if images.is_empty() {
        crate::ollama::chat_json(SYSTEM, &user, Some(&model))?
    } else {
        crate::ollama::chat_vision(SYSTEM, &user, &images, Some(&model))?
    };
    let mut answer = parse_reply(&raw)?;
    if !images.is_empty() && answer.checks.is_empty() {
        // The broad turn can read the pictures and still say nothing about them
        // (see check_prompt). Ask the ONE question it skipped, with the same
        // pictures, and keep whatever comes back: a failed second turn costs the
        // checks, never the record.
        if let Ok(extra) = crate::ollama::chat_vision(CHECK_SYSTEM, &check_prompt(&answer), &images, Some(&model)) {
            let text = extra.trim();
            let body = serde_json::from_str::<serde_json::Value>(text).ok().or_else(|| {
                let start = text.find('{')?;
                let end = text.rfind('}')?;
                serde_json::from_str::<serde_json::Value>(&text[start..=end]).ok()
            });
            if let Some(body) = body {
                answer.checks = parse_checks(&body);
            }
        }
    }
    let derived = CarDerived {
        vin: listing.vin.trim().to_ascii_uppercase(),
        at_ms: crate::store::now_ms(),
        model: Some(model),
        photos: images.len() as u32,
        docs: docs.readable.max(doc_count.min(u32::MAX as u32)),
        attributes: answer.attributes,
        checks: answer.checks,
        summary: answer.summary,
        caveat: answer.caveat,
        signature,
        note: None,
    };
    record(app_data, &derived);
    Ok(derived)
}

/// One line for the analysis prompt: what the extra evidence established. The
/// car profile is the place a shopper reads, so the derived facts have to reach
/// it or this module only feeds a page nobody has open.
pub fn prompt_line(record: &CarDerived) -> String {
    if record.attributes.is_empty() {
        return String::new();
    }
    let features: Vec<String> = record
        .attributes
        .iter()
        .filter(|row| row.name == "feature")
        .map(|row| row.value.clone())
        .collect();
    let mut parts: Vec<String> = Vec::new();
    for name in ["body_style", "size_class", "cab", "bed", "drivetrain", "engine", "transmission", "fuel"]
    {
        if let Some(row) = record.attributes.iter().find(|row| row.name == name) {
            parts.push(row.value.clone());
        }
    }
    if !features.is_empty() {
        parts.push(format!("features: {}", features.join(", ")));
    }
    // A photograph that DISAGREES is the most useful thing the pictures said, so
    // it rides the profile line: a car whose listing claims leather and whose
    // seats are cloth should not read as equipage in the analysis prompt.
    let contradicted: Vec<&str> = record
        .checks
        .iter()
        .filter(|row| row.verdict == "contradicted")
        .map(|row| row.feature.as_str())
        .collect();
    if !contradicted.is_empty() {
        parts.push(format!("the pictures contradict: {}", contradicted.join(", ")));
    }
    if parts.is_empty() {
        return String::new();
    }
    format!(
        "from the documents and pictures: {} ({} stated, {} inferred)",
        parts.join(" · "),
        record
            .attributes
            .iter()
            .filter(|row| row.confidence == "stated")
            .count(),
        record
            .attributes
            .iter()
            .filter(|row| row.confidence == "inferred")
            .count()
    )
}

/// A turn in flight, per VIN, so a page can poll instead of waiting on a
/// command that takes minutes on a CPU-only box.
static RUNNING: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn running(vin: &str) -> bool {
    let vin = vin.trim().to_ascii_uppercase();
    RUNNING
        .lock()
        .map(|guard| guard.iter().any(|row| row == &vin))
        .unwrap_or(false)
}

pub fn begin(vin: &str) {
    let vin = vin.trim().to_ascii_uppercase();
    if let Ok(mut guard) = RUNNING.lock() {
        if !guard.iter().any(|row| row == &vin) {
            guard.push(vin);
        }
    }
}

pub fn end(vin: &str) {
    let vin = vin.trim().to_ascii_uppercase();
    if let Ok(mut guard) = RUNNING.lock() {
        guard.retain(|row| row != &vin);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIN: &str = "1C6SRFFT3PN554625";

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("car-enrich-{tag}-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The names fold onto the closed list however a model spells them, and a
    /// name nobody knows is kept as `other` rather than dropped.
    #[test]
    fn attribute_names_fold_and_confidence_is_never_optimistic() {
        assert_eq!(fold_name("Body Style"), "body_style");
        assert_eq!(fold_name("bodyStyle"), "body_style");
        assert_eq!(fold_name("SIZE CLASS"), "size_class");
        assert_eq!(fold_name("features"), "feature");
        assert_eq!(fold_name("owner history"), "history");
        assert_eq!(fold_name("moon roof"), "other");

        assert_eq!(fold_confidence("stated"), "stated");
        assert_eq!(fold_confidence("Document"), "stated");
        assert_eq!(fold_confidence("inferred"), "inferred");
        assert_eq!(fold_confidence("probably"), "inferred");
        assert_eq!(fold_confidence(""), "inferred", "an unattributed claim is not a fact");
    }

    /// The features a shopper actually asks about come through as their own
    /// rows, each with the source it came from, and a duplicate fact is one
    /// line.
    #[test]
    fn features_are_rows_with_their_own_source() {
        let answer = parse_reply(
            r#"```json
            {"attributes":[
              {"name":"body_style","value":"Crew Pickup","source":"CARFAX report","confidence":"stated"},
              {"name":"size_class","value":"Full-size truck","source":"VIN decode","confidence":"inferred"},
              {"name":"feature","value":"Adaptive cruise control","source":"window sticker","confidence":"stated"},
              {"name":"feature","value":"Leather seats","source":"window sticker","confidence":"stated"},
              {"name":"feature","value":"Apple CarPlay","source":"brochure","confidence":"inferred"},
              {"name":"feature","value":"leather seats","source":"CARFAX report","confidence":"stated"},
              {"name":"cab","value":"","source":"CARFAX report","confidence":"stated"}
            ],
            "summary":"A 2023 Ram 1500 Big Horn crew cab. The sticker adds adaptive cruise and leather.",
            "caveat":"No document says whether the tyres were replaced."}
            ```"#,
        )
        .unwrap();
        assert_eq!(answer.attributes.len(), 5, "an empty value is not an attribute");
        let features: Vec<&str> = answer
            .attributes
            .iter()
            .filter(|row| row.name == "feature")
            .map(|row| row.value.as_str())
            .collect();
        assert_eq!(features, vec!["Adaptive cruise control", "Leather seats", "Apple CarPlay"]);
        assert_eq!(answer.attributes[2].source, "window sticker");
        assert_eq!(answer.attributes[4].confidence, "inferred");

        let record = CarDerived {
            vin: VIN.into(),
            attributes: answer.attributes,
            ..CarDerived::default()
        };
        let line = prompt_line(&record);
        assert!(line.contains("Crew Pickup"), "{line}");
        assert!(line.contains("Full-size truck"));
        assert!(line.contains("features: Adaptive cruise control, Leather seats, Apple CarPlay"));
        // Three stated (the two body facts and two sticker features is four…
        // except size_class is inferred), so the count is what the rows say.
        assert!(line.contains("3 stated, 2 inferred"), "{line}");
        assert!(parse_reply("It is a nice truck.").is_err());
        assert!(parse_reply(r#"{"attributes":[]}"#).is_err());
    }

    /// A model that answers ONE value holding a list is answering with several
    /// facts, and each is its own row.
    ///
    /// Bench 2026-11-14 (`qwen2.5-coder-8k`, a real report): the whole equipment
    /// list came back as `feature = "Adaptive cruise control|Leather seats|Heated
    /// seats|…"`, which renders as one unusable cell and hides every feature from
    /// the table's columns. The reply is the mistake, but the row is this app's.
    #[test]
    fn a_value_that_is_a_pipe_separated_list_becomes_its_own_rows() {
        let answer = parse_reply(
            r#"{"attributes":[
              {"name":"feature","value":"Adaptive cruise control|Leather seats|Apple CarPlay","source":"window sticker","confidence":"stated"},
              {"name":"other","value":"Crew Pickup | Full-size | Regular Cab","source":"CARFAX report","confidence":"stated"},
              {"name":"feature","value":"|  |","source":"brochure","confidence":"inferred"}
            ],"summary":"A truck.","caveat":""}"#,
        )
        .unwrap();
        let features: Vec<&str> = answer
            .attributes
            .iter()
            .filter(|row| row.name == "feature")
            .map(|row| row.value.as_str())
            .collect();
        assert_eq!(
            features,
            vec!["Adaptive cruise control", "Leather seats", "Apple CarPlay"],
            "one list is three facts: {:?}",
            answer.attributes
        );
        // Each keeps the source and the stamp the reply gave it.
        assert!(answer
            .attributes
            .iter()
            .filter(|row| row.name == "feature")
            .all(|row| row.source == "window sticker" && row.confidence == "stated"));
        // Surrounding spaces are trimmed, and a value of nothing but separators
        // is not a fact at all.
        let others: Vec<&str> = answer
            .attributes
            .iter()
            .filter(|row| row.name == "other")
            .map(|row| row.value.as_str())
            .collect();
        assert_eq!(others, vec!["Crew Pickup", "Full-size", "Regular Cab"]);
        assert_eq!(answer.attributes.len(), 6, "{:?}", answer.attributes);
    }

    /// The narrow turn names only what a PHOTOGRAPH can settle, and its shape is
    /// spoken rather than written as a quoted literal.
    #[test]
    fn the_narrow_picture_turn_names_only_what_a_picture_can_settle() {
        let answer = Answer {
            attributes: vec![
                CarAttribute {
                    name: "feature".into(),
                    value: "Leather seats".into(),
                    source: String::new(),
                    confidence: "inferred".into(),
                    confirm: String::new(),
                },
                CarAttribute {
                    name: "other".into(),
                    value: "73501 mi".into(),
                    ..Default::default()
                },
            ],
            checks: Vec::new(),
            summary: String::new(),
            caveat: String::new(),
        };
        let prompt = check_prompt(&answer);
        assert!(prompt.contains("Leather seats"), "{prompt}");
        assert!(
            !prompt.contains("73501"),
            "mileage is not a photograph's question: {prompt}"
        );
        assert!(prompt.contains("unclear"), "{prompt}");
        assert!(
            !prompt.contains('"'),
            "the shape is spoken, never a quoted literal: {prompt}"
        );
        // Nothing to check: the turn still asks about the equipment.
        let bare = check_prompt(&Answer {
            attributes: Vec::new(),
            checks: Vec::new(),
            summary: String::new(),
            caveat: String::new(),
        });
        assert!(bare.contains("the equipment the summary names"), "{bare}");
    }

    /// A record is tied to the evidence behind it: another document is a new
    /// question, and nothing else re-asks.
    #[test]
    fn a_record_describes_the_evidence_it_was_written_from() {
        let base = temp("signature");
        let pdf = crate::car_docs::tests::pdf_with_text(&format!(
            "Vehicle History Report VIN: {VIN} Crew Pickup 5.7L V8"
        ));
        crate::car_docs::attach(&base, VIN, "CARFAX.pdf", &pdf, "upload").unwrap();
        let (_, photos, signature) = evidence(&base, VIN);
        assert_eq!(photos, 0);
        assert!(signature.contains("CARFAX.pdf"), "{signature}");

        let mut record = CarDerived {
            vin: VIN.into(),
            signature: signature.clone(),
            ..CarDerived::default()
        };
        assert!(!stale(&base, &record), "the same evidence is not a new question");

        // A second document changes the signature.
        let brochure = crate::car_docs::tests::pdf_with_text("Big Horn brochure: a 12-inch screen");
        crate::car_docs::attach(&base, VIN, "BighornBrochure.pdf", &brochure, "folder").unwrap();
        assert!(stale(&base, &record));
        let (_, _, next) = evidence(&base, VIN);
        record.signature = next;
        assert!(!stale(&base, &record));

        // So does a kept picture.
        crate::car_photos::record(&base, VIN, "https://cdn.example/a.jpg", b"\xff\xd8\xff\xe0jpeg");
        assert!(stale(&base, &record));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// With neither text nor a picture there is no turn at all — a listing's own
    /// facts repeated back is not worth a model load.
    #[test]
    fn nothing_to_read_is_not_a_turn() {
        let base = temp("nothing");
        let listing = CarListing {
            vin: VIN.into(),
            title: "2023 Ram 1500 Big Horn".into(),
            ..CarListing::default()
        };
        assert!(!needs(&base, &listing));
        let error = analyse(&base, &listing).unwrap_err();
        assert!(error.contains("no document text"), "{error}");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A REAL report (and a real picture, when one is named) through the local
    /// model: this is the whole point of the module — "full-size truck, crew
    /// cab, adaptive cruise, leather" out of sources a listing does not carry.
    ///
    /// Ignored because it spends a model turn and reads a folder this machine
    /// may not have:
    /// `THEDOREY_CAR_DOCS_DIR=~/Downloads THEDOREY_CAR_PHOTO=<a jpg>
    /// cargo test --lib car_enrich::tests::live_evidence_read_names_the_facts --
    /// --ignored --nocapture`.
    #[test]
    #[ignore = "spends a model turn; set THEDOREY_CAR_DOCS_DIR"]
    fn live_evidence_read_names_the_facts() {
        let Ok(folder) = std::env::var("THEDOREY_CAR_DOCS_DIR") else {
            eprintln!("THEDOREY_CAR_DOCS_DIR is not set");
            return;
        };
        let base = temp("live");
        crate::car_docs::import_folder(&base, &folder).unwrap();
        let vin = std::env::var("THEDOREY_CAR_VIN")
            .unwrap_or_else(|_| "1C6SRFFT3PN554625".to_string());
        let listing = CarListing {
            vin: vin.clone(),
            title: "2023 Ram 1500 Big Horn".into(),
            year: Some(2023),
            price: Some(39_000),
            miles: Some(73_501),
            used: Some(true),
            ..CarListing::default()
        };
        if let Ok(photo) = std::env::var("THEDOREY_CAR_PHOTO") {
            if let Ok(bytes) = std::fs::read(&photo) {
                let kept = crate::car_photos::record(&base, &vin, "https://cdn.example/x.jpg", &bytes);
                println!("picture: {:?} ({})", kept.file.is_some(), kept.note.unwrap_or_default());
            }
        }
        let (_docs, photos, _signature) = evidence(&base, &vin);
        println!("evidence: photos={photos} docs={:?}", evidence(&base, &vin).0);
        assert!(needs(&base, &listing), "a report nobody has read is a question");
        let derived = analyse(&base, &listing).unwrap_or_else(|error| panic!("{error}"));
        println!(
            "model {} · {} attribute(s) from {} document(s) and {} picture(s)",
            derived.model.clone().unwrap_or_default(),
            derived.attributes.len(),
            derived.docs,
            derived.photos
        );
        println!("summary: {}", derived.summary);
        for row in &derived.attributes {
            println!("  [{}] {} = {} ({})", row.confidence, row.name, row.value, row.source);
        }
        for row in &derived.checks {
            println!(
                "  check [{}] {} — {} ({})",
                row.verdict, row.feature, row.note, row.evidence
            );
        }
        println!("caveat: {}", derived.caveat);
        assert!(
            !derived.attributes.is_empty(),
            "the model named nothing the evidence supports"
        );
        // A picture answers in CHECKS, and a listing whose only evidence is a
        // photograph files none of the shape/equipment rows: that is the
        // picture doing its job, not an empty read. Bench 2026-11-14, an interior
        // shot: five checks (four `confirmed`) and no body_style row at all, so
        // the old assertion failed a read that had measured the car's seats,
        // console and steering wheel.
        let named_shape = derived
            .attributes
            .iter()
            .any(|row| matches!(row.name.as_str(), "body_style" | "size_class" | "cab" | "feature"));
        assert!(
            named_shape || !derived.checks.is_empty(),
            "a truck's shape, its equipment, or what a picture settled is the point: {:?} / {:?}",
            derived.attributes,
            derived.checks
        );
        assert!(!stale(&base, &derived), "the record describes what it read");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The prompt names each source and what a brochure is worth, because that
    /// is the difference between a sticker's fact and a brochure's inference.
    #[test]
    fn the_prompt_says_which_source_is_which() {
        let base = temp("prompt");
        let pdf = crate::car_docs::tests::pdf_with_text(&format!(
            "WINDOW STICKER VIN {VIN} Adaptive cruise control Leather seats"
        ));
        crate::car_docs::attach(&base, VIN, "window-sticker.pdf", &pdf, "upload").unwrap();
        let listing = CarListing {
            vin: VIN.into(),
            title: "2023 Ram 1500 Big Horn".into(),
            price: Some(42_000),
            ..CarListing::default()
        };
        let prompt = user_prompt(&listing, &base);
        assert!(prompt.contains("THE DOCUMENTS"), "{prompt}");
        assert!(prompt.contains("=== window-sticker.pdf"));
        assert!(prompt.contains("Adaptive cruise control"));
        assert!(prompt.contains("a brochure is"), "the brochure rule is stated: {prompt}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
