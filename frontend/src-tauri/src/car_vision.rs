//! WHAT THE SELLER'S PICTURE SHOWS, read by the local vision model.
//!
//! A listing's photo is the only evidence this app holds that the seller did
//! not type. So it is asked a NARROW question: what can be seen in this ONE
//! picture — the condition it suggests, whether anything visible is wrong,
//! what the photo actually shows (paint, panels, wheels, tyres, interior), and
//! which of the listed facts the picture supports ("4WD", a trim badge). It is
//! never asked to price the car or to judge reliability: a three-quarter shot
//! cannot support either, and a model asked anyway will answer.
//!
//! Two scales are CLOSED (`great|fair|rough|unknown` and
//! `none|minor|visible|unknown`), so a page draws chips instead of parsing
//! English, and the whole answer is one JSON object.
//!
//! The record is `<app-data>/car-vision/<VIN>.json`, read by the row and by
//! `car_analysis`, which folds "the photo suggests …" into its prompt. No photo
//! means no turn and no record — a car with a stock image is an ordinary car.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::car_analysis::CarVerdict;
use crate::car_shopper::CarListing;

/// The task's own instruction, and every sentence in it is a correction to a
/// habit: describing the dealer's lot, guessing the mileage from the paint, or
/// calling a car damaged because a shadow looks like a dent.
pub const SYSTEM: &str = "You are looking at ONE photograph a used-car seller chose for their listing, \
    to help somebody decide whether to drive out and see the car. Describe ONLY what is visible in this \
    image. You cannot see the other side, the roof, the engine bay, the underside or the interior unless \
    the photo shows them, and a photo cannot tell you mileage, accident history or mechanical condition — \
    say so rather than guessing. Do not repeat the asking price, do not judge value, and do not invent \
    specifications. \
    conditionRating is one of great|fair|rough|unknown: 'great' when the paint and body look clean and \
    well kept for a used car, 'fair' when there are ordinary signs of use, 'rough' when the picture shows \
    neglect, mismatched panels or damage, 'unknown' when the image is too small, dark or distant to tell. \
    damageRating is one of none|minor|visible|unknown: 'none' when nothing visible is wrong, 'minor' when \
    you see something small (a scuff, a kerbed wheel, a stone chip), 'visible' when there is damage a \
    buyer would price in, 'unknown' when the photo cannot show it. \
    Answer with ONE JSON object and nothing else, with these keys: \
    conditionRating, conditionNote (one sentence saying what in the image supports it), \
    damageRating, damageNote (one sentence naming what you see, or that nothing visible is wrong), \
    observations (3-5 short things that are actually visible: paint, body panels, wheels, tyres, glass, \
    lights, a visible interior), equipmentSeen (from the FACTS you were given, only the ones this photo \
    itself supports — quote each fact as it was written; an empty list is the honest answer), \
    caveat (one sentence on what one photograph cannot show for this car).";

const NOTE_CHARS: usize = 400;
const MAX_OBSERVATIONS: usize = 6;
const MAX_EQUIPMENT: usize = 8;
const SCAN: i64 = 400;

/// One car's photo read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarVision {
    pub vin: String,
    pub at_ms: i64,
    pub model: Option<String>,
    /// The picture this was written from, so a replaced image is re-read.
    pub photo: Option<String>,
    pub bytes: usize,
    /// `great|fair|rough|unknown`.
    pub condition: CarVerdict,
    /// `none|minor|visible|unknown`.
    pub damage: CarVerdict,
    pub observations: Vec<String>,
    /// Facts from the listing's own sheet that the photo supports, quoted.
    pub equipment_seen: Vec<String>,
    pub caveat: String,
    pub note: Option<String>,
}

/// What the model answered, before this machine's stamps are put on it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Answer {
    pub condition: CarVerdict,
    pub damage: CarVerdict,
    pub observations: Vec<String>,
    pub equipment_seen: Vec<String>,
    pub caveat: String,
    pub note: Option<String>,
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

/// The condition scale, folded. A picture cannot show "excellent mechanical
/// condition", so a model that says so is answered `unknown` rather than
/// flattered into a chip.
pub fn fold_condition(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return "unknown".into();
    }
    const ROUGH: &[&str] = &["rough", "poor", "neglect", "damaged", "bad", "worn out"];
    // NOT a bare "ok": it is a substring of "looks", so "the paint looks clean"
    // folded to fair and every photo read came back "fairly used".
    const FAIR: &[&str] = &["fair", "average", "used", "ordinary", "okay", "good used"];
    const GREAT: &[&str] = &["great", "excellent", "clean", "immaculate", "very good", "good", "nice"];
    if ROUGH.iter().any(|word| lower.contains(word)) {
        return "rough".into();
    }
    if FAIR.iter().any(|word| lower.contains(word)) {
        return "fair".into();
    }
    if GREAT.iter().any(|word| lower.contains(word)) {
        return "great".into();
    }
    "unknown".into()
}

/// The damage scale, folded. "None" has to be said positively — an empty answer
/// is `unknown`, not a clean bill of health.
pub fn fold_damage(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return "unknown".into();
    }
    const VISIBLE: &[&str] = &[
        "visible",
        "dent",
        "dents",
        "damage",
        "cracked",
        "crack",
        "rust",
        "bent",
        "broken",
        "mismatch",
    ];
    const MINOR: &[&str] = &["minor", "small", "scuff", "scratches", "scratch", "stone chip", "kerbed"];
    const NONE: &[&str] = &["none", "no damage", "nothing visible", "clean", "intact"];
    if MINOR.iter().any(|word| lower.contains(word)) {
        return "minor".into();
    }
    // "no damage visible" carries the word `damage`, so the NONE phrases are
    // read BEFORE the visible-damage words — otherwise a clean car is filed as
    // damaged, which is the one error a buyer would act on.
    if NONE.iter().any(|word| lower.contains(word)) {
        return "none".into();
    }
    if VISIBLE.iter().any(|word| lower.contains(word)) {
        return "visible".into();
    }
    "unknown".into()
}

/// The model's reply, read into the shape a row draws. A reply with neither a
/// rating nor an observation is a failure, not an empty card.
pub fn parse_reply(raw: &str) -> Result<Answer, String> {
    let root =
        json_body(raw).ok_or_else(|| "the model answered prose, not a JSON object".to_string())?;
    let condition_raw = text(
        &root,
        &["conditionRating", "condition_rating", "condition"],
    )
    .unwrap_or_default();
    let damage_raw = text(&root, &["damageRating", "damage_rating", "damage"]).unwrap_or_default();
    let observations = list(
        &root,
        &["observations", "whatIsVisible", "what_is_visible", "details"],
        MAX_OBSERVATIONS,
    );
    if condition_raw.is_empty() && damage_raw.is_empty() && observations.is_empty() {
        return Err("the model's answer said nothing about the picture".into());
    }
    let condition = CarVerdict {
        rating: fold_condition(condition_raw),
        note: cut(
            text(&root, &["conditionNote", "condition_note"]).unwrap_or_default(),
            NOTE_CHARS,
        ),
    };
    let damage = CarVerdict {
        rating: fold_damage(damage_raw),
        note: cut(
            text(&root, &["damageNote", "damage_note"]).unwrap_or_default(),
            NOTE_CHARS,
        ),
    };
    let mut note = text(&root, &["note", "caveatNote"])
        .map(|line| cut(line, NOTE_CHARS))
        .filter(|line| !line.is_empty());
    if condition.rating == "unknown" && note.is_none() {
        note = Some("the photo was not clear enough for a condition call".into());
    }
    Ok(Answer {
        condition,
        damage,
        observations,
        equipment_seen: list(
            &root,
            &["equipmentSeen", "equipment_seen", "listedEquipmentSeen", "optionsSeen"],
            MAX_EQUIPMENT,
        ),
        caveat: cut(
            text(&root, &["caveat", "limitations"]).unwrap_or_default(),
            NOTE_CHARS,
        ),
        note,
    })
}

/// The photo read, in the words the analysis prompt uses — one sentence a model
/// can act on, or nothing at all when there is no record.
pub fn prompt_line(record: &CarVision) -> String {
    if record.note.is_some() && record.condition.rating == "unknown" && record.observations.is_empty()
    {
        return format!(
            "the photo was read but nothing usable came of it ({})",
            record.note.clone().unwrap_or_default()
        );
    }
    let mut parts = vec![format!(
        "the seller's photo looks {}",
        match record.condition.rating.as_str() {
            "great" => "well kept",
            "fair" => "fairly used",
            "rough" => "rough",
            _ => "unclear",
        }
    )];
    parts.push(format!(
        "damage visible: {}",
        match record.damage.rating.as_str() {
            "none" => "none".to_string(),
            "minor" => "minor only".to_string(),
            "visible" => "yes".to_string(),
            other => other.to_string(),
        }
    ));
    if !record.observations.is_empty() {
        parts.push(format!("in the picture: {}", record.observations.join("; ")));
    }
    if !record.equipment_seen.is_empty() {
        parts.push(format!(
            "the photo supports: {}",
            record.equipment_seen.join("; ")
        ));
    }
    if !record.caveat.is_empty() {
        parts.push(format!("but {}", record.caveat));
    }
    parts.join(" · ")
}

fn record_path(app_data: &Path, vin: &str) -> PathBuf {
    app_data.join("car-vision").join(format!("{vin}.json"))
}

fn record(app_data: &Path, read: &CarVision) {
    let path = record_path(app_data, &read.vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(read) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// What this machine already read from a VIN's picture — no model turn.
pub fn stored(app_data: &Path, vin: &str) -> Option<CarVision> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return None;
    }
    let text = std::fs::read_to_string(record_path(app_data, &vin)).ok()?;
    serde_json::from_str::<CarVision>(&text).ok()
}

/// A record stands until the picture behind it changes: a dealer who swapped
/// the photo has a different car in front of the camera.
pub fn stale(app_data: &Path, read: &CarVision) -> bool {
    match crate::car_photos::stored(app_data, &read.vin) {
        Some(photo) => photo.file != read.photo || photo.bytes != read.bytes,
        None => true,
    }
}

pub fn needs_read(app_data: &Path, listing: &CarListing) -> bool {
    let has_photo = crate::car_photos::stored(app_data, &listing.vin)
        .and_then(|photo| photo.file)
        .is_some();
    if !has_photo {
        return false;
    }
    match stored(app_data, &listing.vin) {
        Some(read) => stale(app_data, &read),
        None => true,
    }
}

/// One photo, read by the vision model. BLOCKING (the caller owns the thread),
/// because the Ollama call is synchronous and the worker has nothing else to do.
pub fn analyse(app_data: &Path, listing: &CarListing) -> Result<CarVision, String> {
    let photo = crate::car_photos::stored(app_data, &listing.vin)
        .ok_or_else(|| "no picture is saved for this car, so there is nothing to look at".to_string())?;
    // EVERY picture this machine kept, not only the one the grid shows: the
    // other side, the interior and the dash are where a condition call and the
    // equipment a photo can support actually live. Capped, because each image
    // is tokens on a CPU box.
    let mut images = crate::car_photos::data_all(app_data, &listing.vin);
    images.truncate(crate::car_enrich::MAX_PHOTOS);
    if images.is_empty() {
        return Err("the saved picture could not be read".into());
    }
    let specs = crate::car_vpic::cached(&app_data.join("car-vpic"), &listing.vin);
    // The facts, so `equipmentSeen` has something to point at: the sheet's own
    // lines are what a photo can support or not.
    let facts = crate::car_analysis::profile(listing, specs.as_ref(), None, None);
    let user = format!(
        "{facts}\n\nThe photographs: {} picture(s) the seller published, in the order they listed them. \
         Judge only what the images show, and use the FACTS above solely to say which of them the \
         pictures support.",
        images.len()
    );
    let model = crate::ollama::vision_model();
    let raw = crate::ollama::chat_vision(SYSTEM, &user, &images, Some(&model))?;
    let answer = parse_reply(&raw)?;
    let read = CarVision {
        vin: listing.vin.clone(),
        at_ms: crate::store::now_ms(),
        model: Some(model),
        photo: photo.file.clone(),
        bytes: photo.bytes,
        condition: answer.condition,
        damage: answer.damage,
        observations: answer.observations,
        equipment_seen: answer.equipment_seen,
        caveat: answer.caveat,
        note: answer.note,
    };
    record(app_data, &read);
    Ok(read)
}

/// One turn, if a car has a picture nobody has looked at. `true` when a turn
/// ran, so the worker can spend its budget on this OR on the profile, not both.
pub fn pass(store: &crate::store::Store, app_data: &Path, app: &crate::AppHandle) -> bool {
    if crate::ollama::interactive_busy() {
        return false;
    }
    let Ok(rows) = store.car_watch_listings_all(SCAN) else {
        return false;
    };
    let mut seen: HashSet<String> = HashSet::new();
    for row in rows {
        if !seen.insert(row.vin.clone()) {
            continue;
        }
        let Ok(listing) = serde_json::from_str::<CarListing>(&row.payload) else {
            continue;
        };
        if !needs_read(app_data, &listing) {
            continue;
        }
        return match analyse(app_data, &listing) {
            Ok(read) => {
                eprintln!(
                    "[car-vision] \"{}\": condition {}, damage {}",
                    listing.title, read.condition.rating, read.damage.rating
                );
                use tauri::Emitter;
                let payload = serde_json::json!({
                    "vin": read.vin,
                    "title": listing.title,
                    "condition": read.condition.rating,
                    "damage": read.damage.rating,
                });
                if let Err(error) = app.emit("car://vision", payload) {
                    eprintln!("[car-vision] the notice could not be sent: {error}");
                }
                true
            }
            Err(error) => {
                eprintln!("[car-vision] \"{}\": {error}", listing.title);
                // A failure is not a reason to retry the same car every tick.
                let _ = stored(app_data, &listing.vin);
                true
            }
        };
    }
    false
}

// ---------------------------------------------------------------------------
// The whole list: one press, every stored car's picture kept and read
// ---------------------------------------------------------------------------
//
// `pass` is one car per tick, which fills a list over an hour. A person looking
// at twenty-three cars wants the whole column filled now, so this is the same
// work DRAINED: keep the picture (free, the URL came with the search), then one
// vision turn, then the next car. The press answers at once and the page polls
// `progress`, because a button that goes quiet for twenty minutes reads as
// broken.
//
// Two rules it inherits and one it adds: a car with no listing picture is never
// a target (a stock image is not evidence), a read already fresh for the
// picture it was written from is not asked again, and while somebody is using
// the model the drain WAITS rather than racing them — a voice turn queued
// behind a list of twenty-three is the one cost a press must not cause.

/// What a drain is doing, and what the page draws while it does.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub running: bool,
    pub done: u32,
    pub total: u32,
    pub at_ms: i64,
    /// The car being looked at, so a slow model still shows movement.
    pub title: Option<String>,
}

static DRAIN: Mutex<Progress> = Mutex::new(Progress {
    running: false,
    done: 0,
    total: 0,
    at_ms: 0,
    title: None,
});

fn set_progress(change: impl FnOnce(&mut Progress)) -> Progress {
    let mut guard = DRAIN.lock().unwrap_or_else(|error| error.into_inner());
    change(&mut guard);
    guard.clone()
}

/// What this machine is doing right now, at no cost. A shell that is not
/// draining answers `running: false` and the page says nothing.
pub fn progress() -> Progress {
    DRAIN
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

/// Start a drain's bookkeeping. `running` is false for a list with nothing
/// left, which is a real answer ("every picture is read") and not a failure.
pub fn begin(total: u32) -> Progress {
    set_progress(|slot| {
        *slot = Progress {
            running: total > 0,
            done: 0,
            total,
            at_ms: crate::store::now_ms(),
            title: None,
        }
    })
}

/// Mark a drain over, whatever ended it. The drain does this itself when it
/// runs to the end; this is for a thread that came back an error, so a page
/// cannot poll a job that is not running.
pub fn stop() -> Progress {
    set_progress(|slot| {
        slot.running = false;
        slot.title = None;
        slot.at_ms = crate::store::now_ms();
    })
}

/// The cars a drain would touch: one whose listing picture nobody kept, or one
/// whose kept picture nobody has read. A car that is neither is done, and that
/// is what stops a second press spending turns on a finished list.
pub fn drainable<'a>(app_data: &Path, listings: &'a [CarListing]) -> Vec<&'a CarListing> {
    listings
        .iter()
        .filter(|listing| match crate::car_photos::stored(app_data, &listing.vin) {
            Some(shot) => shot.file.is_some() && needs_read(app_data, listing),
            None => listing.photo_url.is_some(),
        })
        .collect()
}

fn stored_listings(store: &crate::store::Store) -> Result<Vec<CarListing>, String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut listings: Vec<CarListing> = Vec::new();
    for row in store.car_watch_listings_all(SCAN)? {
        if !seen.insert(row.vin.trim().to_ascii_uppercase()) {
            continue;
        }
        if let Ok(listing) = serde_json::from_str::<CarListing>(&row.payload) {
            listings.push(listing);
        }
    }
    Ok(listings)
}

/// How many cars a press would look at — read before the thread starts, so the
/// page's first poll already knows the size of the job.
pub fn pending(store: &crate::store::Store, app_data: &Path) -> Result<usize, String> {
    Ok(drainable(app_data, &stored_listings(store)?).len())
}

/// Keep AND read every stored car's picture, one at a time. BLOCKING and long:
/// the caller owns a thread, and the page watches `progress`.
pub fn drain(
    store: &crate::store::Store,
    app_data: &Path,
    app: &crate::AppHandle,
) -> Result<Progress, String> {
    let listings = stored_listings(store)?;
    let targets: Vec<CarListing> = drainable(app_data, &listings)
        .into_iter()
        .cloned()
        .collect();
    let total = targets.len() as u32;
    begin(total);
    let mut done = 0u32;
    for listing in targets {
        // A person's question comes first (see `pass`). Waiting is the honest
        // cost: a list of twenty-three turns is minutes, and none of it is
        // urgent enough to queue behind somebody's spoken command.
        while crate::ollama::interactive_busy() {
            std::thread::sleep(Duration::from_secs(2));
        }
        set_progress(|slot| slot.title = Some(listing.title.clone()));
        let kept = crate::car_photos::stored(app_data, &listing.vin)
            .and_then(|shot| shot.file)
            .is_some();
        if !kept {
            if let Some(url) = listing.photo_url.clone() {
                match tauri::async_runtime::block_on(crate::car_photos::fetch(
                    app_data,
                    &listing.vin,
                    &url,
                )) {
                    Ok(shot) => {
                        if shot.file.is_none() {
                            eprintln!(
                                "[car-vision] \"{}\": {}",
                                listing.title,
                                shot.note.unwrap_or_else(|| "the picture was not kept".into())
                            );
                        }
                    }
                    Err(error) => eprintln!("[car-vision] \"{}\": {error}", listing.title),
                }
            }
        }
        if needs_read(app_data, &listing) {
            match analyse(app_data, &listing) {
                Ok(read) => {
                    eprintln!(
                        "[car-vision] \"{}\": condition {}, damage {}",
                        listing.title, read.condition.rating, read.damage.rating
                    );
                    use tauri::Emitter;
                    let payload = serde_json::json!({
                        "vin": read.vin,
                        "title": listing.title,
                        "condition": read.condition.rating,
                        "damage": read.damage.rating,
                    });
                    if let Err(error) = app.emit("car://vision", payload) {
                        eprintln!("[car-vision] the notice could not be sent: {error}");
                    }
                }
                Err(error) => eprintln!("[car-vision] \"{}\": {error}", listing.title),
            }
        }
        done += 1;
        let snapshot = set_progress(|slot| slot.done = done);
        use tauri::Emitter;
        if let Err(error) = app.emit("car://vision-progress", snapshot) {
            eprintln!("[car-vision] the progress could not be sent: {error}");
        }
    }
    let finished = set_progress(|slot| {
        slot.running = false;
        slot.done = done;
        slot.title = None;
        slot.at_ms = crate::store::now_ms();
    });
    use tauri::Emitter;
    let _ = app.emit("car://vision-progress", finished.clone());
    Ok(finished)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIN: &str = "1FT7W2BT5EEB12345";

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("car-vision-{tag}-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Both scales are closed and a picture cannot support more than they say:
    /// "excellent mechanical condition" is not a thing a JPEG shows.
    #[test]
    fn the_two_scales_are_closed_and_an_unreadable_label_is_unknown() {
        assert_eq!(fold_condition("The paint looks clean and well kept"), "great");
        assert_eq!(fold_condition("fairly used, ordinary wear"), "fair");
        assert_eq!(fold_condition("rough — the bumper is mismatched"), "rough");
        assert_eq!(fold_condition("excellent mechanical condition"), "great");
        assert_eq!(fold_condition(""), "unknown");
        assert_eq!(fold_condition("purple"), "unknown");

        assert_eq!(fold_damage("no damage visible"), "none");
        assert_eq!(fold_damage("a small scuff on the rear bumper"), "minor");
        assert_eq!(fold_damage("a visible dent in the door"), "visible");
        assert_eq!(fold_damage(""), "unknown");
        assert_eq!(fold_damage("hard to say"), "unknown");
    }

    /// The reply is read in the shapes a small model writes, an empty answer is
    /// a failure rather than a clean bill of health, and the prompt line says
    /// only what the picture supported.
    #[test]
    fn the_reply_is_read_and_worded_for_the_analysis_prompt() {
        let answered = parse_reply(
            r#"```json
            {"conditionRating":"Fair","conditionNote":"Even paint, some kerbed wheels.",
             "damageRating":"minor","damageNote":"A scuff on the rear bumper.",
             "observations":["White paint","Alloy wheels","Roof rails"],"equipmentSeen":["drive: 4WD/4-Wheel Drive/4x4",""],
             "caveat":"One photo cannot show the other side or the interior."}
            ```"#,
        )
        .unwrap();
        assert_eq!(answered.condition.rating, "fair");
        assert_eq!(answered.damage.rating, "minor");
        assert_eq!(answered.observations.len(), 3);
        assert_eq!(answered.equipment_seen.len(), 1, "a blank entry is not a fact");

        let read = CarVision {
            vin: VIN.into(),
            at_ms: 1,
            model: Some("gemma3:4b".into()),
            photo: Some("/photos/a.jpg".into()),
            bytes: 1_024,
            condition: answered.condition,
            damage: answered.damage,
            observations: answered.observations,
            equipment_seen: answered.equipment_seen,
            caveat: answered.caveat,
            note: None,
        };
        let line = prompt_line(&read);
        assert!(line.contains("looks fairly used"), "{line}");
        assert!(line.contains("damage visible: minor only"), "{line}");
        assert!(line.contains("drive: 4WD"), "{line}");
        assert!(line.contains("One photo cannot show"), "{line}");

        // A photo the model could not use says that, not "great".
        let useless = CarVision {
            condition: CarVerdict { rating: "unknown".into(), note: String::new() },
            damage: CarVerdict { rating: "unknown".into(), note: String::new() },
            observations: Vec::new(),
            equipment_seen: Vec::new(),
            caveat: String::new(),
            note: Some("the image is too dark".into()),
            ..read
        };
        assert!(prompt_line(&useless).contains("nothing usable"));
        assert!(parse_reply("It looks like a nice truck.").is_err());
        assert!(parse_reply(r#"{"caveat":"one side only"}"#).is_err());
    }

    /// A drain touches exactly the cars with something left to do: a listing
    /// picture nobody kept, or a kept picture nobody has read. A finished car
    /// is not a target, which is what makes a second press free.
    #[test]
    fn a_drain_reads_only_the_cars_with_something_left() {
        let dir = temp("drain");
        let with_url = CarListing {
            vin: VIN.into(),
            title: "2014 Ford F-250".into(),
            photo_url: Some("https://cdn.example/a.jpg".into()),
            ..CarListing::default()
        };
        let without = CarListing {
            vin: "1N6AD07W16C433558".into(),
            title: "2006 Nissan Frontier".into(),
            photo_url: None,
            ..CarListing::default()
        };
        let cars = [with_url.clone(), without.clone()];
        let targets = drainable(&dir, &cars);
        assert_eq!(targets.len(), 1, "a stock image is not evidence, so it is not a turn");
        assert_eq!(targets[0].vin, VIN);

        // The picture is kept but unread: still a target.
        let shot = crate::car_photos::record(&dir, VIN, "https://cdn.example/a.jpg", b"\xff\xd8\xff\xe0jpeg");
        assert!(shot.file.is_some());
        assert_eq!(drainable(&dir, &[with_url.clone()]).len(), 1);

        // …and once it has been read, it is finished.
        record(
            &dir,
            &CarVision {
                vin: VIN.into(),
                at_ms: 1,
                model: Some("gemma3:4b".into()),
                photo: shot.file.clone(),
                bytes: shot.bytes,
                condition: CarVerdict { rating: "fair".into(), note: String::new() },
                damage: CarVerdict { rating: "none".into(), note: String::new() },
                observations: vec!["White paint".into()],
                equipment_seen: Vec::new(),
                caveat: String::new(),
                note: None,
            },
        );
        assert!(drainable(&dir, &[with_url]).is_empty(), "a read list is not re-read");
        assert!(!progress().running, "nothing started, nothing running");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A read belongs to the IMAGE it was written from, and a car with no saved
    /// picture is never a target — so no turn is spent on a stock image.
    #[test]
    fn a_read_is_tied_to_the_picture_and_a_car_without_one_is_skipped() {
        let dir = temp("stale");
        let listing = CarListing {
            vin: VIN.into(),
            title: "2014 Ford F-250".into(),
            ..CarListing::default()
        };
        assert!(!needs_read(&dir, &listing), "no picture, no turn");
        assert!(analyse(&dir, &listing).is_err(), "and nothing to look at");

        let photo = crate::car_photos::record(&dir, VIN, "https://cdn.example/a.jpg", b"\xff\xd8\xff\xe0jpeg");
        assert!(photo.file.is_some());
        assert!(needs_read(&dir, &listing), "a picture nobody read is a turn");

        let read = CarVision {
            vin: VIN.into(),
            at_ms: 1,
            model: Some("gemma3:4b".into()),
            photo: photo.file.clone(),
            bytes: photo.bytes,
            condition: CarVerdict { rating: "fair".into(), note: String::new() },
            damage: CarVerdict { rating: "none".into(), note: String::new() },
            observations: vec!["White paint".into()],
            equipment_seen: Vec::new(),
            caveat: String::new(),
            note: None,
        };
        record(&dir, &read);
        assert_eq!(stored(&dir, VIN).unwrap().condition.rating, "fair");
        assert!(!needs_read(&dir, &listing), "a fresh read is not asked again");

        // The dealer swapped the picture: the same car, a different image.
        let swapped = crate::car_photos::record(&dir, VIN, "https://cdn.example/b.jpg", b"\x89PNG\r\n\x1a\npng");
        assert_ne!(swapped.bytes, read.bytes);
        assert!(needs_read(&dir, &listing), "a different photo is re-read");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
