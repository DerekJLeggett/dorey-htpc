//! THE SHORTLIST, COMPARED.
//!
//! A watch keeps twenty cars and the question is eventually "which two do I
//! drive out to see". A table of columns answers price and miles and stops
//! there, so this asks the local model to compare TWO OR THREE of them — the
//! person chooses the cars, never the model — and to name which one it would
//! pick and why, with the trade it is accepting.
//!
//! Three rules:
//!
//! * **Only the cars the person picked are compared.** The set is closed: the
//!   model's `pick` is folded onto that set, and a VIN outside it is DROPPED
//!   rather than presented as a recommendation for a car nobody asked about.
//!   (A model that names a car it was not shown is answering a different
//!   question.)
//! * **Each car's facts travel with it** — the build sheet's own lines, the
//!   price and miles, the two stored verdicts, the paid history summary and
//!   whether a photo was read. A comparison written from titles alone is a
//!   comparison of names.
//! * **Nothing here is stored.** A comparison is about a moment: the cars, the
//!   prices, what the model said that afternoon. The page keeps it while it is
//!   open, and pressing again asks again.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::car_analysis::CarVerdict;
use crate::car_shopper::CarListing;

pub const SYSTEM: &str = "You are helping somebody choose between a few used cars they are already \
    considering. You are given each car's own facts: price, odometer, the NHTSA build sheet lines, the \
    listing's accident/owner line, any paid vehicle-history summary, and a read of the seller's photo. \
    Use ONLY those facts, and never invent a specification, a repair cost, a reliability statistic or a \
    market price. Compare them as a buyer would: what each one costs to own, what is uncertain about it, \
    and what you would have to give up by choosing it. If the facts are too thin to separate two cars, \
    say what would separate them (a pre-purchase inspection, service records, the history report) rather \
    than inventing a difference. \
    A car whose facts carry a PRICE FLAG has no usable asking price — the number is a lease or \
    finance payment — so never call that car cheaper, never compare it on price, and never let the \
    flag decide your pick; say what would have to be established first. \
    Answer with ONE JSON object and nothing else, with these keys: pick (the NUMBER of the car you would \
    choose, 1-based, exactly one of the numbers you were given), why (3-5 sentences naming the tradeoff \
    that decided it), tradeoffs (2-5 short lines, each a cost or risk of the choice, or why another car \
    is close), note (one sentence on what the comparison could not settle, or an empty string).";

/// The most cars one comparison holds. Two is the minimum that is a choice, and
/// three already reads as a list.
pub const MAX_CARS: usize = 3;
const WHY_CHARS: usize = 900;
const MAX_TRADEOFFS: usize = 6;

/// One car's facts, as the prompt and the panel carry them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompareCar {
    pub vin: String,
    pub title: String,
    pub price: Option<u32>,
    pub miles: Option<u32>,
    /// The build sheet's own lines, or why there are none.
    pub sheet: Option<String>,
    pub value: Option<CarVerdict>,
    pub reliability: Option<CarVerdict>,
    /// The paid record's summary in one line, when one was bought.
    pub history: Option<String>,
    /// The photo read, in one line, when one was written.
    pub photo: Option<String>,
}

/// What one comparison answered.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    pub at_ms: i64,
    pub model: Option<String>,
    pub vins: Vec<String>,
    /// Always one of `vins`, or `None` when the model named something else.
    pub pick: Option<String>,
    pub why: String,
    pub tradeoffs: Vec<String>,
    pub note: Option<String>,
    pub cars: Vec<CompareCar>,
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

/// Everything this machine holds about one car, in the shape the prompt and the
/// panel draw. Read from the caches the watch already filled: no request, no
/// lookup, no model turn.
pub fn car_facts(app_data: &Path, listing: &CarListing) -> CompareCar {
    let specs = crate::car_vpic::cached(&app_data.join("car-vpic"), &listing.vin);
    let analysis = crate::car_analysis::stored(app_data, &listing.vin);
    let history = crate::car_history::stored(app_data, &listing.vin);
    let photo = crate::car_vision::stored(app_data, &listing.vin);
    // The price rule is the SHELL's, and it applies here too: a stored verdict
    // written before it existed (or by a model that ignored the flag) must not
    // launder a monthly payment into a value rating — the live bench compared a
    // $399-lease Hyundai as "significantly lower price" and picked it on that.
    let value = match crate::car_shopper::price_note(listing.price) {
        Some(note) => Some(CarVerdict {
            rating: "unknown".into(),
            note,
        }),
        None => analysis.as_ref().map(|read| read.value.clone()),
    };
    CompareCar {
        vin: listing.vin.clone(),
        title: listing.title.clone(),
        price: listing.price,
        miles: listing.miles,
        sheet: match specs {
            Some(sheet) if !sheet.facts.is_empty() => Some(sheet.facts.join("; ")),
            Some(sheet) => sheet.note,
            None => None,
        },
        value,
        reliability: analysis.map(|read| read.reliability),
        history: history.map(|record| {
            if record.ok {
                record.summary.join("; ")
            } else {
                format!(
                    "no record ({})",
                    record.note.unwrap_or_else(|| format!("status {}", record.status))
                )
            }
        }),
        photo: photo.map(|read| crate::car_vision::prompt_line(&read)),
    }
}

/// The prompt: one numbered block per car, in the order the person picked them
/// (the number IS the pick the model answers with).
pub fn prompt(cars: &[CompareCar]) -> String {
    let mut blocks: Vec<String> = Vec::new();
    for (index, car) in cars.iter().enumerate() {
        let mut lines = vec![format!(
            "{}. {} (VIN {})",
            index + 1,
            car.title,
            car.vin
        )];
        lines.push(format!(
            "   asking price: {}",
            car.price
                .map(|price| format!("${}", thousands(price)))
                .unwrap_or_else(|| "not listed".into())
        ));
        lines.push(format!(
            "   odometer: {}",
            car.miles
                .map(|miles| format!("{} mi", thousands(miles)))
                .unwrap_or_else(|| "not listed".into())
        ));
        if let Some(note) = crate::car_shopper::price_note(car.price) {
            lines.push(format!("   PRICE FLAG: {note}"));
        }
        lines.push(match car.sheet.as_deref() {
            Some(sheet) => format!("   build sheet: {sheet}"),
            None => "   build sheet: not decoded".to_string(),
        });
        lines.push(match (&car.value, &car.reliability) {
            (Some(value), Some(reliability)) => format!(
                "   this machine's read: value {}, reliability {}",
                value.rating, reliability.rating
            ),
            _ => "   this machine's read: none yet".to_string(),
        });
        if let Some(history) = car.history.as_deref() {
            lines.push(format!("   paid vehicle history: {history}"));
        }
        if let Some(photo) = car.photo.as_deref() {
            lines.push(format!("   the seller's photo: {photo}"));
        }
        blocks.push(lines.join("\n"));
    }
    format!(
        "The cars, numbered {}-{}:\n{}",
        if cars.is_empty() { 0 } else { 1 },
        cars.len(),
        blocks.join("\n\n")
    )
}

/// What the model answered, before the pick is folded onto the real set.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Answer {
    pub pick: Option<String>,
    pub why: String,
    pub tradeoffs: Vec<String>,
    pub note: Option<String>,
}

/// The reply, read. The pick is a NUMBER (1-based) or a VIN; anything that is
/// not one of the cars in the set becomes `None` rather than a recommendation
/// for a car nobody asked about.
pub fn parse_reply(raw: &str, vins: &[String]) -> Result<Answer, String> {
    let root =
        json_body(raw).ok_or_else(|| "the model answered prose, not a JSON object".to_string())?;
    let why = cut(
        text(&root, &["why", "reason", "summary", "explanation"]).unwrap_or_default(),
        WHY_CHARS,
    );
    if why.is_empty() {
        return Err("the model's answer had no reasoning".into());
    }
    let pick = root
        .get("pick")
        .or_else(|| root.get("choice"))
        .or_else(|| root.get("winner"))
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_str().and_then(|text| text.trim().parse::<u64>().ok()))
                .map(|number| number as usize)
                .or_else(|| value.as_str().and_then(|text| pick_by_vin(text, vins)))
        })
        .and_then(|number| vins.get(number.saturating_sub(1)).cloned());
    let tradeoffs = root
        .get("tradeoffs")
        .or_else(|| root.get("risks"))
        .or_else(|| root.get("considerations"))
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .map(|item| cut(item, 220))
                .filter(|item| !item.is_empty())
                .take(MAX_TRADEOFFS)
                .collect::<Vec<String>>()
        })
        .unwrap_or_default();
    let note = text(&root, &["note", "caveat"])
        .map(|line| cut(line, 300))
        .filter(|line| !line.is_empty());
    Ok(Answer {
        pick,
        why,
        tradeoffs,
        note,
    })
}

/// A VIN the model wrote, matched case-insensitively against the set.
fn pick_by_vin(text: &str, vins: &[String]) -> Option<usize> {
    let needle = text.trim().to_ascii_uppercase();
    vins.iter()
        .position(|vin| vin.eq_ignore_ascii_case(&needle))
        .map(|index| index + 1)
}

/// Compare two or three stored cars, by VIN.
pub fn compare_vins(
    store: &crate::store::Store,
    app_data: &Path,
    vins: &[String],
) -> Result<Comparison, String> {
    let mut seen: Vec<String> = Vec::new();
    let mut listings: Vec<CarListing> = Vec::new();
    for vin in vins {
        let clean = vin.trim().to_ascii_uppercase();
        if clean.is_empty() || seen.iter().any(|kept| kept == &clean) {
            continue;
        }
        let Some(row) = store.car_watch_listing_by_vin(&clean)? else {
            return Err(format!(
                "{clean} is not a car this machine has stored, so it cannot be compared"
            ));
        };
        let listing = serde_json::from_str::<CarListing>(&row.payload)
            .map_err(|e| format!("{clean} has an unreadable stored listing: {e}"))?;
        seen.push(clean);
        listings.push(listing);
    }
    if listings.len() < 2 {
        return Err("a comparison needs at least two cars".into());
    }
    listings.truncate(MAX_CARS);
    compare(app_data, &listings)
}

/// One comparison turn. BLOCKING: the Ollama call is synchronous.
pub fn compare(app_data: &Path, listings: &[CarListing]) -> Result<Comparison, String> {
    if listings.len() < 2 {
        return Err("a comparison needs at least two cars".into());
    }
    let cars: Vec<CompareCar> = listings
        .iter()
        .take(MAX_CARS)
        .map(|listing| car_facts(app_data, listing))
        .collect();
    let vins: Vec<String> = cars.iter().map(|car| car.vin.clone()).collect();
    let model = crate::ollama::model_for("analysis");
    let raw = crate::ollama::chat_json(SYSTEM, &prompt(&cars), Some(&model))?;
    let answer = parse_reply(&raw, &vins)?;
    Ok(Comparison {
        at_ms: crate::store::now_ms(),
        model: Some(model),
        vins,
        pick: answer.pick,
        why: answer.why,
        tradeoffs: answer.tradeoffs,
        note: answer.note,
        cars,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "1FT7W2BT5EEB12345";
    const B: &str = "1N6AD07W16C433558";

    fn listing(vin: &str, title: &str, price: u32, miles: u32) -> CarListing {
        CarListing {
            vin: vin.into(),
            title: title.into(),
            price: Some(price),
            miles: Some(miles),
            ..CarListing::default()
        }
    }

    fn facts(vin: &str, title: &str) -> CompareCar {
        CompareCar {
            vin: vin.into(),
            title: title.into(),
            price: Some(24_995),
            miles: Some(128_400),
            sheet: Some("body: Pickup; drive: 4WD".into()),
            value: Some(CarVerdict { rating: "fair".into(), note: "About the market.".into() }),
            reliability: Some(CarVerdict { rating: "average".into(), note: String::new() }),
            history: Some("1 title record; nothing recorded: no theft record".into()),
            photo: Some("the seller's photo looks fairly used · damage visible: minor only".into()),
        }
    }

    /// Each car's own facts travel with it, numbered in the order the person
    /// picked them — the number IS what the model answers with.
    #[test]
    fn the_prompt_carries_each_cars_own_facts() {
        let text = prompt(&[facts(A, "2014 Ford F-250"), CompareCar { vin: B.into(), title: "2006 Nissan Frontier".into(), ..facts(B, "2006 Nissan Frontier") }]);
        assert!(text.contains("1. 2014 Ford F-250 (VIN 1FT7W2BT5EEB12345)"));
        assert!(text.contains("2. 2006 Nissan Frontier"));
        assert!(text.contains("asking price: $24,995"));
        assert!(text.contains("odometer: 128,400 mi"));
        assert!(text.contains("body: Pickup"));
        assert!(text.contains("value fair, reliability average"));
        assert!(text.contains("1 title record"));
        assert!(text.contains("photo looks fairly used"));
        // A car with no sheet says so instead of leaving the model to guess.
        let bare = prompt(&[
            CompareCar {
                sheet: None,
                value: None,
                reliability: None,
                photo: None,
                history: None,
                ..facts(A, "One")
            },
            CompareCar {
                vin: B.into(),
                title: "Two".into(),
                price: None,
                miles: None,
                ..CompareCar::default()
            },
        ]);
        assert!(bare.contains("build sheet: not decoded"));
        assert!(bare.contains("this machine's read: none yet"));
        assert!(!bare.contains("paid vehicle history"));
    }

    /// The set is closed: a number past the end, a title, or a VIN nobody
    /// offered is DROPPED, and a reply with no reason is a failure.
    #[test]
    fn a_pick_outside_the_set_is_dropped() {
        let vins = vec![A.to_string(), B.to_string()];
        let picked = parse_reply(
            r#"{"pick": 2, "why": "The Frontier costs less to run.", "tradeoffs": ["Two keys", " ", "No records"]}"#,
            &vins,
        )
        .unwrap();
        assert_eq!(picked.pick.as_deref(), Some(B));
        assert_eq!(picked.tradeoffs, vec!["Two keys", "No records"]);

        // A VIN is accepted, in any case.
        let by_vin = parse_reply(&format!(r#"{{"pick":"{a}","why":"Cheaper."}}"#, a = A), &vins).unwrap();
        assert_eq!(by_vin.pick.as_deref(), Some(A));

        // Out of range, a car nobody offered, and prose all fail closed.
        let too_far = parse_reply(r#"{"pick": 3, "why": "Third one."}"#, &vins).unwrap();
        assert_eq!(too_far.pick, None, "a number past the set is not a pick");
        let stranger = parse_reply(
            r#"{"pick": "5NTJEDDF8RH120688", "why": "That one."}"#,
            &vins,
        )
        .unwrap();
        assert_eq!(stranger.pick, None);
        assert!(parse_reply(r#"{"pick": 1}"#, &vins).is_err(), "no reasoning is no answer");
        assert!(parse_reply("I would take the Ford.", &vins).is_err());
    }

    /// A number that is a PAYMENT is not a price, and a comparison must not
    /// launder one. The live bench answered "the Hyundai offers a significantly
    /// lower price point" about a $399-lease car and picked it on that, because
    /// the stored verdict predated the shell's own price rule and `car_facts`
    /// copied it verbatim.
    #[test]
    fn a_payment_is_never_compared_as_a_price() {
        let dir = std::env::temp_dir().join(format!("car-compare-payment-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("car-analysis")).unwrap();
        let lease = CarListing {
            vin: A.into(),
            title: "2024 Hyundai Santa Cruz Limited".into(),
            price: Some(399),
            miles: Some(17_622),
            ..CarListing::default()
        };
        // A verdict written BEFORE the rule existed, rating that number.
        let stale = crate::car_analysis::CarAnalysis {
            vin: A.into(),
            at_ms: 1,
            model: Some("gemma3:4b".into()),
            price: Some(399),
            miles: Some(17_622),
            description: "A compact pickup.".into(),
            value: CarVerdict {
                rating: "fair".into(),
                note: "The asking price of $399 seems reasonable.".into(),
            },
            reliability: CarVerdict {
                rating: "average".into(),
                note: String::new(),
            },
            running_costs: String::new(),
            check_before_buying: Vec::new(),
            questions: Vec::new(),
            note: None,
        };
        std::fs::write(
            dir.join("car-analysis").join(format!("{A}.json")),
            serde_json::to_string(&stale).unwrap(),
        )
        .unwrap();

        let facts = car_facts(&dir, &lease);
        let value = facts
            .value
            .clone()
            .expect("the panel still shows a value cell");
        assert_eq!(value.rating, "unknown", "a payment cannot be rated, whatever was stored");
        assert!(value.note.contains("monthly payment"), "{}", value.note);

        // And the prompt says it outright, so the model cannot price it either.
        let text = prompt(&[
            facts,
            CompareCar {
                vin: B.into(),
                title: "2021 Chevrolet Silverado".into(),
                price: Some(18_573),
                miles: Some(35_797),
                ..CompareCar::default()
            },
        ]);
        assert!(text.contains("PRICE FLAG"), "{text}");
        assert!(text.contains("asking price: $399"), "the number is quoted as listed");
        assert!(text.contains("asking price: $18,573"), "a real price carries no flag");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A comparison is a choice between cars this machine HOLDS — one car is not
    /// a comparison, and an unknown VIN says so rather than being ignored.
    #[test]
    fn a_comparison_needs_two_stored_cars() {
        let dir = std::env::temp_dir().join(format!("car-compare-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = crate::store::Store::open(&dir.join("thedorey.db")).unwrap();
        let watch = store.car_watch_insert(1, "Trucks", "{}", true).unwrap();
        let one = listing(A, "2014 Ford F-250", 24_995, 128_400);
        store
            .car_watch_touch_listing(
                watch,
                &one.vin,
                &one.title,
                one.price.map(|price| price as i64),
                None,
                None,
                &serde_json::to_string(&one).unwrap(),
                1_000,
                1,
            )
            .unwrap();

        assert!(compare_vins(&store, &dir, &[A.to_string()]).is_err(), "one car is a table row");
        assert!(
            compare_vins(&store, &dir, &[A.to_string(), B.to_string()]).is_err(),
            "a VIN this machine does not hold is named"
        );
        let facts = {
            let row = store.car_watch_listing_by_vin(A).unwrap().unwrap();
            let listing: CarListing = serde_json::from_str(&row.payload).unwrap();
            car_facts(&dir, &listing)
        };
        assert_eq!(facts.price, Some(24_995));
        assert!(facts.sheet.is_none(), "nothing decoded yet, and it says so by silence");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
