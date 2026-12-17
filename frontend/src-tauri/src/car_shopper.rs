// CAR SHOPPER — Auto.dev's Vehicle Listings API, read-only.
//
// The point of this module is to answer "what is out there for a Camry under
// thirty thousand?" from the app the person is already in: the same search is
// served to a page, to the MCP tool and to the voice planner, and the API key
// never leaves the shell.
//
// Two facts shape everything here. Auto.dev's FREE plan is 1,000 calls a month
// with no card, and requests STOP at the limit, so a search that costs one call
// per ROW would spend a month's budget on one afternoon. Every search is
// therefore exactly ONE call (the listings endpoint returns a page of rows),
// a VIN's detail is fetched only when somebody opens that row, and a per-day
// counter refuses before the month's allowance is gone rather than after.
//
// The wire shape comes from Auto.dev's v2 docs
// (`docs.auto.dev/v2/products/vehicle-listings`), which settle three things a
// guess would have got wrong: a page is `{ data: [row…], links, total }`; the
// total is present only with `?includes=total`, so every search asks for it;
// and the dealer page and the photo live on the retail listing (`vdp`,
// `primaryImage`), not at the top level. Filters share one vocabulary (comma =
// OR, dash = inclusive range), which is exactly what `listings_url` emits.
//
// `?select=` projects the page down, but it also flattens each row into
// dot-keyed properties (`"retailListing.price": 30975`); the docs say a client
// must handle both shapes, so `row_to_listing` does, even though nothing here
// sends `select=`.
//
// What is still unexercised is the wire itself — that needs a key, and the
// fixture tests pin the shape the docs publish. `live_search_reads_a_page`
// (ignored, one listing call) is the command that proves the real thing the
// day a key exists.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::store::Store;

/// The user's key, set in About. `AUTODEV_API_KEY` is the deployment override.
pub const KEY_PREF: &str = "auto_dev_key";
pub const KEY_ENV: &str = "AUTODEV_API_KEY";
const BASE: &str = "https://api.auto.dev";

/// The free plan's ceiling is shared by every product, so the app budgets a
/// slice of it per DAY (1,000 a month is ~33 a day) and refuses quietly.
pub const DAILY_CALLS: u32 = 25;
/// One page of listings, never one call per row.
pub const MAX_ROWS: u32 = 50;
const TIMEOUT: Duration = Duration::from_secs(20);
/// A repeated press re-uses the answer for ten minutes: a person browsing a
/// grid of cars pressed "search" five times while typing a model name.
const CACHE_MS: u128 = 10 * 60_000;

/// What the person is looking for. Every field optional, because a spoken
/// request ("anything under twenty grand near Phoenix") fills two of them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarQuery {
    pub make: Option<String>,
    pub model: Option<String>,
    pub year_min: Option<u32>,
    pub year_max: Option<u32>,
    /// Ceiling in whole dollars.
    pub price_max: Option<u32>,
    pub miles_max: Option<u32>,
    /// Two-letter US state the dealer is in.
    pub state: Option<String>,
    pub used: Option<bool>,
    pub limit: Option<u32>,
    /// ZIP the search is centred on. With `distance` this is the radius a
    /// watch asks for ("anything within 50 miles of me"), which the API spells
    /// `zip` + `distance` and nothing else in this app could express.
    pub zip: Option<String>,
    /// Radius in miles from `zip` (the API's own default is 50).
    pub distance: Option<u32>,
    /// Vehicle features, in the API's own vocabulary (`vehicle.bodyStyle`,
    /// `vehicle.drivetrain`, `vehicle.fuel`, `vehicle.transmission`).
    pub body_style: Option<String>,
    pub drivetrain: Option<String>,
    pub fuel: Option<String>,
    pub transmission: Option<String>,
    /// Trim / package the car must be, comma-separated (the API's OR). This is
    /// `vehicle.trim`, and it is the honest way to ask for equipment: adaptive
    /// cruise, CarPlay and premium seat material ride the trim, and the
    /// listings data carries no equipment list at all.
    pub trim: Option<String>,
    /// Only cars whose own history reports no accidents (`history.accidents`).
    /// The listings API has no filter for it, so it is applied to the answer —
    /// and a car whose history says NOTHING does not pass: "no accidents
    /// reported" is evidence, never a default.
    pub no_accidents: Option<bool>,
}

/// One listing, in the words a person reads rather than the API's paths.
///
/// `default` is load-bearing: a kept search or a watch stores this document, and
/// a row written before the history fields existed must still load (a missing
/// `accidents` is `None` = not reported, never a silent "clean").
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarListing {
    pub vin: String,
    /// "2021 Toyota Camry SE"
    pub title: String,
    pub year: Option<u32>,
    pub price: Option<u32>,
    pub miles: Option<u32>,
    pub used: Option<bool>,
    pub dealer: Option<String>,
    pub city: Option<String>,
    pub state: Option<String>,
    /// Trim/package as the listing spells it ("Lariat", "Limited").
    pub trim: Option<String>,
    /// What the history report says, when the listing carries one. `None` is
    /// "not reported", which is not the same answer as "no accidents".
    pub accidents: Option<bool>,
    pub accident_count: Option<u32>,
    pub owner_count: Option<u32>,
    pub one_owner: Option<bool>,
    /// The Carfax report for this VIN — the only place a title brand can be
    /// checked, because the listings API carries no title status.
    pub carfax_url: Option<String>,
    pub photo_url: Option<String>,
    /// EVERY picture the listing names, primary first — the grid uses one, and
    /// the gallery is where the other side, the interior and the dash are.
    /// `default` because a stored row written before this existed has none and
    /// must still load.
    #[serde(default)]
    pub images: Vec<String>,
    pub listing_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarSearch {
    pub listings: Vec<CarListing>,
    pub total: Option<u32>,
    pub query: String,
    /// What the search cost, so a person can see the budget being spent.
    pub calls_today: u32,
    pub daily_cap: u32,
    /// Why the answer is empty, when it is not simply "nothing matched".
    pub note: Option<String>,
}

fn clean(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn digits(value: Option<&str>) -> Option<u32> {
    let text = value?.trim();
    let digits: String = text.chars().filter(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// The query string for one search. Pure, so the URL the app sends is pinned
/// without a key or a network: a filter that never reaches the API is a filter
/// the page draws and the person still sees the wrong car.
pub fn listings_url(query: &CarQuery) -> String {
    let mut params: Vec<(String, String)> = Vec::new();
    let mut push = |key: &str, value: String| params.push((key.to_string(), value));
    if let Some(make) = clean(query.make.as_deref()) {
        push("vehicle.make", make);
    }
    if let Some(model) = clean(query.model.as_deref()) {
        push("vehicle.model", model);
    }
    if let Some(min) = query.year_min {
        push("vehicle.year", format!("{min}-{}", query.year_max.unwrap_or(3000)));
    } else if let Some(max) = query.year_max {
        push("vehicle.year", format!("1900-{max}"));
    }
    if let Some(max) = query.price_max {
        push("retailListing.price", format!("1-{max}"));
    }
    if let Some(max) = query.miles_max {
        push("retailListing.miles", format!("1-{max}"));
    }
    if let Some(state) = clean(query.state.as_deref()) {
        push("retailListing.state", state.to_ascii_uppercase());
    }
    // A radius is a PAIR: the API centres on a ZIP and the mileage has no
    // meaning without one, so a distance alone is not emitted (it would filter
    // nothing and read like a filter on the page).
    if let Some(zip) = clean(query.zip.as_deref()) {
        push("zip", zip);
        push(
            "distance",
            query.distance.unwrap_or(50).clamp(1, 500).to_string(),
        );
    }
    if let Some(style) = clean(query.body_style.as_deref()) {
        push("vehicle.bodyStyle", style);
    }
    if let Some(drive) = clean(query.drivetrain.as_deref()) {
        push("vehicle.drivetrain", drive);
    }
    if let Some(fuel) = clean(query.fuel.as_deref()) {
        push("vehicle.fuel", fuel);
    }
    if let Some(gear) = clean(query.transmission.as_deref()) {
        push("vehicle.transmission", gear);
    }
    if let Some(trim) = clean(query.trim.as_deref()) {
        push("vehicle.trim", trim);
    }
    match query.used {
        Some(true) => push("retailListing.used", "true".into()),
        Some(false) => push("retailListing.used", "false".into()),
        None => {}
    }
    // v2 answers a total only when asked (`?includes=total`); without it the
    // page could say how many rows arrived and never how many exist.
    push("includes", "total".into());
    push("sort", "price.asc".into());
    push("limit", query.limit.unwrap_or(MAX_ROWS).min(MAX_ROWS).to_string());
    let encoded: Vec<String> = params
        .into_iter()
        .map(|(key, value)| format!("{key}={}", urlencode(&value)))
        .collect();
    format!("{BASE}/listings?{}", encoded.join("&"))
}

fn urlencode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            // A comma is the API's own OR separator (`vehicle.trim=Lariat,Limited`),
            // so it travels as itself rather than as %2C.
            b',' => out.push(','),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Every dot-path the docs use for one row, read defensively: a listing is
/// usable with only a VIN and a title, and a missing field is None rather than
/// a zero the page would draw as "free, 0 miles".
fn row_to_listing(row: &serde_json::Value) -> Option<CarListing> {
    let vehicle = row.get("vehicle");
    let retail = row.get("retailListing");
    let pick = |path: &[&str], flat: &str| -> Option<&serde_json::Value> {
        let mut current = Some(row);
        for key in path {
            current = current.and_then(|cursor| cursor.get(*key));
        }
        // Third shape: with `?select=` the same field arrives as a flat
        // dot-keyed property (`"retailListing.price"`), which is why the
        // joined path is tried before giving up.
        current
            .or_else(|| row.get(flat))
            .or_else(|| row.get(path.join(".")))
    };
    let text = |path: &[&str], flat: &str| -> Option<String> {
        pick(path, flat).and_then(|v| match v {
            serde_json::Value::String(s) => Some(s.clone()),
            serde_json::Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
    };
    let number = |path: &[&str], flat: &str| -> Option<u32> {
        pick(path, flat).and_then(|v| match v {
            serde_json::Value::Number(n) => n.as_u64().map(|n| n as u32),
            serde_json::Value::String(s) => digits(Some(s)),
            _ => None,
        })
    };

    let vin = text(&["vehicle", "vin"], "vin")?;
    if vin.trim().is_empty() {
        return None;
    }
    let year = number(&["vehicle", "year"], "year");
    let make = text(&["vehicle", "make"], "make");
    let model = text(&["vehicle", "model"], "model");
    let trim = text(&["vehicle", "trim"], "trim");
    let title = [year.map(|y| y.to_string()), make.clone(), model.clone(), trim.clone()]
        .into_iter()
        .flatten()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let used = pick(&["retailListing", "used"], "used").and_then(|v| v.as_bool());

    let title = if title.is_empty() { vin.clone() } else { title };

    // `history` is the listing's own report (`accidents`, `accidentCount`,
    // `ownerCount`, `oneOwner`) and is typically null on a wholesale row; a
    // null is "nothing reported", which the page must not read as clean.
    let history = row.get("history");
    let flag = |key: &str| -> Option<bool> {
        history
            .and_then(|h| h.get(key))
            .and_then(|v| v.as_bool())
            .or_else(|| row.get(key).and_then(|v| v.as_bool()))
    };
    let count = |key: &str| -> Option<u32> {
        history
            .and_then(|h| h.get(key))
            .and_then(|v| v.as_u64())
            .map(|n| n as u32)
    };

    Some(CarListing {
        vin,
        title,
        year,
        price: number(&["retailListing", "price"], "price"),
        miles: number(&["retailListing", "miles"], "miles"),
        used,
        dealer: text(&["retailListing", "dealer"], "dealer"),
        city: text(&["retailListing", "city"], "city"),
        state: text(&["retailListing", "state"], "state"),
        trim,
        accidents: flag("accidents"),
        accident_count: count("accidentCount"),
        owner_count: count("ownerCount"),
        one_owner: flag("oneOwner"),
        carfax_url: text(&["retailListing", "carfaxUrl"], "carfaxUrl"),
        // v2 puts both on the retail listing (`primaryImage`, `vdp`); the v1
        // envelope has them at the top level, so both are read.
        photo_url: text(&["retailListing", "primaryImage"], "primaryImage")
            .or_else(|| text(&["retailListing", "primaryPhotoUrl"], "primaryPhotoUrl"))
            .or_else(|| text(&["photoUrl"], "photoUrl")),
        images: {
            // The v2 docs name one picture (`primaryImage`); a dealer feed that
            // carries more answers an array of strings OR of `{ url }` objects,
            // so both shapes are read and the primary leads the list.
            let mut urls: Vec<String> = Vec::new();
            let mut push = |value: &serde_json::Value| {
                let text = match value {
                    serde_json::Value::String(text) => Some(text.trim().to_string()),
                    serde_json::Value::Object(map) => map
                        .get("url")
                        .or_else(|| map.get("src"))
                        .and_then(|v| v.as_str())
                        .map(|text| text.trim().to_string()),
                    _ => None,
                };
                if let Some(text) = text.filter(|text| !text.is_empty()) {
                    if !urls.iter().any(|seen| seen == &text) {
                        urls.push(text);
                    }
                }
            };
            for key in ["images", "photos", "photoUrls", "imageUrls"] {
                for path in [vec!["retailListing", key], vec![key]] {
                    if let Some(items) = pick(&path, key).and_then(|v| v.as_array()) {
                        for item in items {
                            push(item);
                        }
                    }
                }
            }
            if let Some(primary) = text(&["retailListing", "primaryImage"], "primaryImage") {
                urls.retain(|url| url != &primary);
                urls.insert(0, primary);
            }
            urls
        },
        listing_url: text(&["retailListing", "vdp"], "vdp")
            .or_else(|| text(&["retailListing", "vdpUrl"], "vdpUrl"))
            .or_else(|| text(&["vdpUrl"], "vdpUrl"))
            .or_else(|| text(&["url"], "url")),
    })
}

/// The rows out of whatever envelope the API used: their examples wrap a page
/// in `data`, and a bare array is the same answer one level up.
fn rows_of(payload: &serde_json::Value) -> Vec<&serde_json::Value> {
    fn first_array(value: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
        match value {
            serde_json::Value::Array(items) => {
                if items.first().is_some_and(serde_json::Value::is_object) {
                    return Some(items);
                }
                items.iter().find_map(first_array)
            }
            serde_json::Value::Object(map) => map.values().find_map(first_array),
            _ => None,
        }
    }
    first_array(payload)
        .map(|items| items.iter().collect())
        .unwrap_or_default()
}

pub fn parse_listings(payload: &serde_json::Value) -> Vec<CarListing> {
    rows_of(payload)
        .into_iter()
        .filter_map(row_to_listing)
        .collect()
}

/// "No accidents reported" is a claim about a REPORT, so only a listing whose
/// own history says `accidents: false` can make it. A null history is an
/// unknown car, and an unknown car is not a clean one.
pub fn has_no_reported_accidents(row: &CarListing) -> bool {
    row.accidents == Some(false)
}

/// The criteria the API cannot filter, applied to one car: the accident report
/// and the trim/package words.
///
/// ONE rule, used twice on purpose — `search` runs it over a fresh answer and
/// `car_watch::reapply` runs it over cars the watch already stored, so a
/// criterion added after a pass judges yesterday's cars exactly as it judges
/// today's, and a stored row can never be held to a different standard.
pub fn matches_local(query: &CarQuery, row: &CarListing) -> bool {
    if query.no_accidents.unwrap_or(false) && !has_no_reported_accidents(row) {
        return false;
    }
    if let Some(trim) = clean(query.trim.as_deref()) {
        let wanted: Vec<String> = trim
            .split(',')
            .map(|part| part.trim().to_lowercase())
            .filter(|part| !part.is_empty())
            .collect();
        if !wanted.is_empty() {
            // The API ORs trims; the listing's own trim carries it and the
            // title repeats it, so both are searched.
            let haystack = format!("{} {}", row.trim.clone().unwrap_or_default(), row.title).to_lowercase();
            if !wanted.iter().any(|want| haystack.contains(want)) {
                return false;
            }
        }
    }
    true
}

fn total_of(payload: &serde_json::Value) -> Option<u32> {
    // `total` is v2's (present with `?includes=total`); the rest are the v1
    // envelope's, kept because a saved or proxied answer may be either.
    ["total", "totalCount", "hitsCount", "count"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(|v| v.as_u64()))
        .map(|n| n as u32)
}

/// What the assistant says for one search: one sentence, no JSON.
pub fn spoken_summary(search: &CarSearch) -> String {
    if search.listings.is_empty() {
        return match &search.note {
            Some(note) => format!("No cars to show: {note}"),
            None => format!("No cars matched {}.", search.query),
        };
    }
    let cheapest = search
        .listings
        .iter()
        .filter_map(|row| row.price)
        .min()
        .map(|price| format!(", cheapest ${}", thousands(price)))
        .unwrap_or_default();
    let noun = if search.listings.len() == 1 { "car" } else { "cars" };
    format!(
        "{} {} for {}{}.",
        search.listings.len(),
        noun,
        search.query,
        cheapest
    )
}

fn thousands(value: u32) -> String {
    let text = value.to_string();
    let mut out = String::new();
    for (index, ch) in text.chars().enumerate() {
        if index > 0 && (text.len() - index) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// A short description of the search, used in the sentence above and on the
/// page's own header.
pub fn describe_query(query: &CarQuery) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(year) = query.year_min {
        parts.push(format!("{year}+"));
    }
    if let Some(make) = clean(query.make.as_deref()) {
        parts.push(make);
    }
    if let Some(model) = clean(query.model.as_deref()) {
        parts.push(model);
    }
    if let Some(max) = query.price_max {
        parts.push(format!("under ${}", thousands(max)));
    }
    if let Some(max) = query.miles_max {
        parts.push(format!("under {} miles", thousands(max)));
    }
    if let Some(state) = clean(query.state.as_deref()) {
        parts.push(format!("in {}", state.to_ascii_uppercase()));
    }
    // The radius and the features belong in the sentence because it is the only
    // place a person can see what a watch is really asking for — "Honda SUV"
    // does not say "within 75 miles of me".
    if let Some(zip) = clean(query.zip.as_deref()) {
        match query.distance {
            Some(distance) => parts.push(format!("within {distance} mi of {zip}")),
            None => parts.push(format!("near {zip}")),
        }
    }
    for feature in [
        clean(query.body_style.as_deref()),
        clean(query.drivetrain.as_deref()),
        clean(query.fuel.as_deref()),
        clean(query.transmission.as_deref()),
        clean(query.trim.as_deref()),
    ]
    .into_iter()
    .flatten()
    {
        parts.push(feature.to_lowercase());
    }
    if query.no_accidents.unwrap_or(false) {
        parts.push("with no accidents reported".into());
    }
    if parts.is_empty() {
        "any car".into()
    } else {
        parts.join(" ")
    }
}

// ---------------------------------------------------------------------------
// Budget + cache
// ---------------------------------------------------------------------------

/// The day's spend, in app data: a pref would be reset by a profile switch and
/// the cap is about the MACHINE's account, not a profile's taste.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CallRecord {
    /// UTC day, `YYYY-MM-DD`.
    day: String,
    calls: u32,
}

fn day_key(now: i64) -> String {
    // The catalog's own civil-days helper (UTC, no timezone database needed).
    let days = now / 86_400_000;
    let (y, m, d) = crate::iptv_catalog::civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn calls_file(app_data: &std::path::Path) -> std::path::PathBuf {
    app_data.join("car-shopper-calls.json")
}

pub fn read_calls(app_data: &std::path::Path, now: i64) -> CallRecord {
    let record: Option<CallRecord> = std::fs::read(calls_file(app_data))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    match record {
        Some(record) if record.day == day_key(now) => record,
        _ => CallRecord {
            day: day_key(now),
            calls: 0,
        },
    }
}

fn write_calls(app_data: &std::path::Path, record: &CallRecord) {
    let path = calls_file(app_data);
    let temp = path.with_extension("json.tmp");
    if let Ok(bytes) = serde_json::to_vec_pretty(record) {
        if std::fs::write(&temp, bytes).is_ok() {
            let _ = std::fs::rename(&temp, &path);
        }
    }
}

static CACHE: Mutex<Vec<(String, Instant, CarSearch)>> = Mutex::new(Vec::new());

fn cached(url: &str) -> Option<CarSearch> {
    let guard = CACHE.lock().ok()?;
    guard
        .iter()
        .find(|(key, at, _)| key == url && at.elapsed().as_millis() < CACHE_MS)
        .map(|(_, _, search)| search.clone())
}

fn remember(url: &str, search: &CarSearch) {
    if let Ok(mut guard) = CACHE.lock() {
        guard.retain(|(key, _, _)| key != url);
        guard.push((url.to_string(), Instant::now(), search.clone()));
        while guard.len() > 12 {
            guard.remove(0);
        }
    }
}

/// The key, from About's field or the deployment override.
pub fn api_key(store: &Store) -> Option<String> {
    std::env::var(KEY_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            store
                .pref_get(KEY_PREF)
                .ok()
                .flatten()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        })
}

/// How many lookups today's budget has already spent. The call record itself
/// stays private: a watcher needs the number, not the file's shape.
pub fn calls_today(app_data: &std::path::Path, now: i64) -> u32 {
    read_calls(app_data, now).calls
}

/// The day's allowance (1,000 a month is ~33 a day, and the app budgets a
/// slice of it). `0` means no bound.
pub fn daily_cap() -> u32 {
    std::env::var("THEDOREY_CAR_DAILY_CALLS")
        .ok()
        .and_then(|value| value.trim().parse::<u32>().ok())
        .unwrap_or(DAILY_CALLS)
}

/// One search, one API call, one cached answer for ten minutes.
pub async fn search(
    store: &Store,
    app_data: &std::path::Path,
    query: CarQuery,
) -> Result<CarSearch, String> {
    search_page(store, app_data, query, 1).await
}

/// The same search, one page further in — each page is its own paid call.
///
/// The free plan caps a page at 20 rows and `?limit=` silently clamps to that,
/// so a watch that wants to see past the cheapest handful has to PAGE. That is
/// money, so the depth is a decision (`car_watch::pages_for_press`), never a
/// default that quietly triples a pass's spend.
pub async fn search_page(
    store: &Store,
    app_data: &std::path::Path,
    query: CarQuery,
    page: u32,
) -> Result<CarSearch, String> {
    let mut url = listings_url(&query);
    if page > 1 {
        url.push_str(&format!("&page={page}"));
    }
    // The local criteria are not in the URL (the API has no filter for them), so
    // they ride the cache KEY: otherwise a clean-history ask could be answered
    // from a cached unfiltered page, or the other way round.
    let cache_key = format!(
        "{url}|no_accidents={}",
        query.no_accidents.unwrap_or(false)
    );
    if let Some(hit) = cached(&cache_key) {
        return Ok(hit);
    }
    let key = api_key(store).ok_or_else(|| {
        "No Auto.dev API key yet — add one in About → Car shopper (the free plan needs no card)."
            .to_string()
    })?;
    let now = crate::store::now_ms();
    let mut calls = read_calls(app_data, now);
    let cap = daily_cap();
    if cap > 0 && calls.calls >= cap {
        return Ok(CarSearch {
            listings: Vec::new(),
            total: None,
            query: describe_query(&query),
            calls_today: calls.calls,
            daily_cap: cap,
            note: Some(format!(
                "today's {} car lookups are used up — searching again tomorrow keeps the free plan's 1,000 calls a month intact",
                cap
            )),
        });
    }

    let response = reqwest::Client::new()
        .get(&url)
        .header("Authorization", format!("Bearer {key}"))
        .header("Accept", "application/json")
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Auto.dev did not answer: {e}"))?;
    let status = response.status();
    // A call that never reached the API must not spend the day's budget: 429
    // and 5xx are retried by a press, and counting them made a provider hiccup
    // look like a person's own browsing.
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let detail = body.chars().take(240).collect::<String>();
        return Err(format!(
            "Auto.dev answered {status}{}",
            if detail.trim().is_empty() {
                String::new()
            } else {
                format!(": {}", detail.trim())
            }
        ));
    }
    calls.calls += 1;
    write_calls(app_data, &calls);

    // `reqwest` here is built without its `json` feature (the app parses every
    // other feed's body itself), so the page is read as text and parsed here.
    let body = response
        .text()
        .await
        .map_err(|e| format!("Auto.dev's answer could not be read: {e}"))?;
    let payload: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("Auto.dev's answer was not JSON: {e}"))?;
    // `no_accidents` has no API filter (the docs' filter list is make, model,
    // year, trim, price, miles, body/engine/fuel/transmission/colours/doors,
    // state, cpo), so it is applied to the ANSWER: a listing whose own history
    // says `accidents: false` passes, and one whose history says nothing does
    // not — "no accidents reported" is evidence, never a default.
    let parsed = parse_listings(&payload);
    let asked_clean = query.no_accidents.unwrap_or(false);
    let found = parsed.len();
    let listings: Vec<CarListing> = parsed
        .into_iter()
        .filter(|row| matches_local(&query, row))
        .collect();
    let hidden = found.saturating_sub(listings.len());
    let note = if listings.is_empty() {
        Some(if asked_clean && hidden > 0 {
            format!(
                "all {hidden} car(s) these filters returned have an accident in their own history — widening the price or the year is what finds a clean one"
            )
        } else {
            "nothing matched those filters — widening the price or the year usually helps"
                .to_string()
        })
    } else if asked_clean && hidden > 0 {
        Some(format!(
            "{hidden} car(s) hidden — their own history reports an accident"
        ))
    } else {
        None
    };
    let search = CarSearch {
        total: total_of(&payload),
        note,
        listings,
        query: describe_query(&query),
        calls_today: calls.calls,
        daily_cap: cap,
    };
    remember(&cache_key, &search);
    Ok(search)
}

// ---------------------------------------------------------------------------
// Specifications: what one car actually has, by VIN
// ---------------------------------------------------------------------------

/// How many equipment lines one sheet is kept down to.
const MAX_EQUIPMENT_LINES: usize = 400;

/// The factory spec sheet for one car, flattened into what a person reads.
///
/// Auto.dev's Specifications API is the only endpoint that knows a car's
/// EQUIPMENT: a listing carries make/model/trim and a history report, and
/// nothing that says whether this particular car has adaptive cruise or CarPlay.
/// It is a Growth-plan endpoint ($0.0015 a call), so it is on demand, one VIN at
/// a time, and every answer is cached on disk for good — a spec sheet does not
/// change, and paying twice for one car would be a bug.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarSpecs {
    pub vin: String,
    /// The style name ("GT3 RS 2dr Coupe (4.0L 6cyl 7AM)").
    pub style: Option<String>,
    pub base_msrp: Option<u32>,
    pub seating: Option<u32>,
    /// Every flag the sheet lists, as "group: key value" — the raw material a
    /// person (or the page) reads for adaptive cruise, CarPlay, leather.
    pub equipment: Vec<String>,
    /// The words the caller asked about that this sheet agrees with.
    pub matched: Vec<String>,
    /// Where the facts came from — NHTSA's free VIN decode, or that plus
    /// Auto.dev's factory-equipment sheet.
    pub source: Option<String>,
    /// Why there is no sheet (the plan does not include the endpoint, say).
    pub note: Option<String>,
}

pub fn specs_url(vin: &str) -> String {
    format!("{BASE}/specs/{}", urlencode(&vin.trim().to_ascii_uppercase()))
}

/// The API's own sentence about a refusal. Auto.dev answers a JSON document
/// (`{"error":"Payment Required","message":"This feature requires the Growth
/// plan or above. You are currently on the Free plan."}`), and quoting the
/// document at a reader is not an answer — its message field is.
fn api_message(body: &str) -> String {
    let trimmed = body.trim();
    if let Ok(payload) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(message) = payload.get("message").and_then(|value| value.as_str()) {
            if !message.trim().is_empty() {
                return message.trim().to_string();
            }
        }
    }
    trimmed.chars().take(240).collect()
}

fn specs_cache_file(app_data: &std::path::Path, vin: &str) -> std::path::PathBuf {
    app_data.join("car-specs").join(format!("{vin}.json"))
}

/// A feature value as a readable tail: a `true` flag is a name with nothing
/// after it, a string is the name and its value.
fn feature_tail(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::Bool(true) => Some(String::new()),
        serde_json::Value::String(text) if !text.trim().is_empty() => {
            Some(format!(" {}", text.trim()))
        }
        serde_json::Value::Number(number) => Some(format!(" {number}")),
        _ => None,
    }
}

/// The spec sheet as the docs publish it, flattened. Pure, so the shape is
/// pinned without a key or a paid call.
pub fn parse_specs(payload: &serde_json::Value) -> CarSpecs {
    let specs = payload.get("specs").unwrap_or(&serde_json::Value::Null);
    let text = |path: &[&str]| -> Option<String> {
        let mut current = Some(payload);
        for key in path {
            current = current.and_then(|cursor| cursor.get(*key));
        }
        current.and_then(|value| match value {
            serde_json::Value::String(text) if !text.trim().is_empty() => {
                Some(text.trim().to_string())
            }
            serde_json::Value::Number(number) => Some(number.to_string()),
            _ => None,
        })
    };
    let number = |path: &[&str]| -> Option<u32> {
        text(path).and_then(|raw| raw.trim().parse::<u32>().ok())
    };

    let mut equipment: Vec<String> = Vec::new();
    let mut note = |line: String| {
        if !equipment.contains(&line) {
            equipment.push(line);
        }
    };
    // `specs.features` is the grouped form (driveTrain, frontseats, safety…);
    // `orderedFeatures` repeats some of it by category. Both are read, and a
    // line already present is not added twice.
    if let Some(groups) = specs.get("features").and_then(|value| value.as_object()) {
        for (group, fields) in groups {
            if let Some(fields) = fields.as_object() {
                for (key, value) in fields {
                    if let Some(tail) = feature_tail(value) {
                        note(format!("{group}: {key}{tail}"));
                    }
                }
            }
        }
    }
    if let Some(ordered) = specs.get("orderedFeatures").and_then(|value| value.as_array()) {
        for entry in ordered {
            let category = entry
                .get("category")
                .and_then(|value| value.as_str())
                .unwrap_or("features");
            if let Some(fields) = entry.get("features").and_then(|value| value.as_object()) {
                for (key, value) in fields {
                    if let Some(tail) = feature_tail(value) {
                        note(format!("{category}: {key}{tail}"));
                    }
                }
            }
        }
    }
    equipment.truncate(MAX_EQUIPMENT_LINES);

    CarSpecs {
        vin: text(&["vehicle", "vin"])
            .or_else(|| text(&["vin"]))
            .unwrap_or_default(),
        style: text(&["specs", "name"]),
        base_msrp: number(&["specs", "price", "baseMsrp"]),
        seating: number(&["specs", "totalSeating"]),
        equipment,
        matched: Vec::new(),
        source: Some("Auto.dev".into()),
        note: None,
    }
}

/// Score a sheet against the words a person asked about, so "does this one have
/// adaptive cruise?" is answered from the sheet instead of by reading 400 rows.
pub fn with_matches(mut specs: CarSpecs, wanted: &[String]) -> CarSpecs {
    let haystack = format!(
        "{} {}",
        specs.style.clone().unwrap_or_default(),
        specs.equipment.join(" ")
    )
    .to_lowercase();
    specs.matched = wanted
        .iter()
        .map(|word| word.trim().to_string())
        .filter(|word| !word.is_empty())
        .filter(|word| haystack.contains(&word.to_lowercase()))
        .collect();
    specs
}

/// One car's specs, by VIN — NHTSA's decode for free, and Auto.dev's factory
/// equipment sheet only when it is asked for.
///
/// A VIN decode answers what the car IS (body, drive, engine, fuel, seats) at no
/// cost and with no key, and that is the right first answer: it answers most of
/// a shopper's questions without spending one of the day's 25 lookups, and it
/// works on a Free Auto.dev plan. What it cannot answer is adaptive cruise or
/// CarPlay, because those are factory OPTIONS — so `equipment` asks Auto.dev too
/// (`/specs/{vin}`, Growth-only, $0.0015 a call, charged against the same daily
/// budget and cached on disk for good).
pub async fn specs(
    store: &Store,
    app_data: &std::path::Path,
    vin: &str,
    wanted: &[String],
    equipment: bool,
) -> Result<CarSpecs, String> {
    let decoded = crate::car_vpic::decode(&app_data.join("car-vpic"), vin).await?;
    let mut sheet = CarSpecs {
        vin: if decoded.vin.is_empty() {
            vin.trim().to_ascii_uppercase()
        } else {
            decoded.vin.clone()
        },
        style: decoded.title.clone(),
        base_msrp: None,
        seating: decoded.seats,
        equipment: decoded.facts.clone(),
        matched: Vec::new(),
        source: Some("NHTSA vPIC".into()),
        note: None,
    };
    if equipment {
        match paid_equipment(store, app_data, &sheet.vin).await {
            Ok(paid) => {
                for line in paid.equipment {
                    if !sheet.equipment.contains(&line) {
                        sheet.equipment.push(line);
                    }
                }
                sheet.style = sheet.style.or(paid.style);
                sheet.base_msrp = paid.base_msrp;
                sheet.source = Some("NHTSA vPIC + Auto.dev".into());
            }
            Err(error) => {
                // The free half is still worth having: a refused paid endpoint
                // is a sentence under the facts, not a failed lookup.
                sheet.note = Some(format!(
                    "the factory equipment sheet could not be read: {error}"
                ));
            }
        }
    } else {
        sheet.note = Some(match decoded.note.clone() {
            Some(note) => format!(
                "{note}. Adaptive cruise, CarPlay and seat material are factory OPTIONS — they are not in a VIN decode, and that list is a paid Auto.dev sheet"
            ),
            None => "adaptive cruise, CarPlay and seat material are factory OPTIONS, not part of a VIN decode — ask for the Auto.dev sheet (a paid call) to read them".into(),
        });
    }
    Ok(with_matches(sheet, wanted))
}

/// Auto.dev's factory-equipment sheet: the only endpoint that carries an options
/// list. ONE paid call per car, cached on disk for good.
pub async fn paid_equipment(
    store: &Store,
    app_data: &std::path::Path,
    vin: &str,
) -> Result<CarSpecs, String> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 {
        return Err("an equipment lookup needs a 17-character VIN, and this car's is not one".into());
    }
    // A spec sheet never changes, so a cached one costs nothing — and the disk
    // copy is the reason asking twice is not two paid calls.
    if let Ok(bytes) = std::fs::read(specs_cache_file(app_data, &vin)) {
        if let Ok(cached) = serde_json::from_slice::<CarSpecs>(&bytes) {
            return Ok(cached);
        }
    }
    let key = api_key(store).ok_or_else(|| {
        "No Auto.dev API key yet — add one in About → Car shopper (the free plan needs no card)."
            .to_string()
    })?;
    let now = crate::store::now_ms();
    let mut calls = read_calls(app_data, now);
    let cap = daily_cap();
    if cap > 0 && calls.calls >= cap {
        return Err(format!(
            "today's {cap} car lookups are used up — an equipment sheet is a paid call, so it waits for tomorrow"
        ));
    }
    let response = reqwest::Client::new()
        .get(specs_url(&vin))
        .header("Authorization", format!("Bearer {key}"))
        .header("Accept", "application/json")
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Auto.dev did not answer: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let detail = api_message(&body);
        // Specifications needs Growth or above, and that refusal is the whole
        // answer: the API's own message says which plan, and a retry will not
        // change it. Only a bare 402/403 needs the plan named here.
        let plan = matches!(status.as_u16(), 402 | 403)
            .then(|| " — the Specifications endpoint needs the Growth plan")
            .unwrap_or_default();
        return Err(format!(
            "Auto.dev answered {status} for this car's spec sheet{}{plan}",
            if detail.trim().is_empty() {
                String::new()
            } else {
                format!(": {}", detail.trim())
            }
        ));
    }
    calls.calls += 1;
    write_calls(app_data, &calls);
    let body = response
        .text()
        .await
        .map_err(|e| format!("Auto.dev's answer could not be read: {e}"))?;
    let payload: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("Auto.dev's answer was not JSON: {e}"))?;
    let sheet = parse_specs(&payload);
    let file = specs_cache_file(app_data, &vin);
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(&sheet) {
        let _ = std::fs::write(&file, bytes);
    }
    Ok(sheet)
}

// ---------------------------------------------------------------------------
// Kept searches: the shortlist
// ---------------------------------------------------------------------------

/// One search the person kept, with the cars it showed.
///
/// The listings are a SNAPSHOT on purpose: reopening a kept search costs no
/// Auto.dev call, and what a dealer asks tomorrow is not what this said today.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSearch {
    pub id: i64,
    /// What the person calls it — their words, else the search in its own.
    pub label: String,
    pub query: CarQuery,
    /// The search in the shell's words ("Toyota Camry under $30,000").
    pub query_text: String,
    pub listings: Vec<CarListing>,
    pub saved_ms: i64,
}

/// Keep one search. A label the person did not type defaults to the search
/// itself, because the list is read a week later and "Toyota Camry under
/// $30,000" still says what it is.
pub fn save(
    store: &Store,
    profile_id: i64,
    label: Option<&str>,
    query: &CarQuery,
    search: &CarSearch,
) -> Result<SavedSearch, String> {
    let label = clean(label).unwrap_or_else(|| describe_query(query));
    let query_json = serde_json::to_string(query).map_err(|e| e.to_string())?;
    let listings_json = serde_json::to_string(&search.listings).map_err(|e| e.to_string())?;
    let saved_ms = crate::store::now_ms();
    let id = store
        .car_saved_insert(profile_id, &label, &query_json, &listings_json)
        .map_err(|e| format!("the search could not be kept: {e}"))?;
    Ok(SavedSearch {
        id,
        label,
        query: query.clone(),
        query_text: describe_query(query),
        listings: search.listings.clone(),
        saved_ms,
    })
}

/// Newest first, which is the order the page draws them in. A stored row that
/// cannot be read is an ERROR naming the row rather than a quietly shorter
/// list: otherwise the page looks empty while the record is really broken.
pub fn saved(store: &Store, profile_id: i64) -> Result<Vec<SavedSearch>, String> {
    let mut out = Vec::new();
    for row in store.car_saved_rows(profile_id)? {
        let query: CarQuery = serde_json::from_str(&row.query)
            .map_err(|e| format!("kept search {} has an unreadable query: {e}", row.id))?;
        let listings: Vec<CarListing> = serde_json::from_str(&row.listings)
            .map_err(|e| format!("kept search {} has unreadable listings: {e}", row.id))?;
        out.push(SavedSearch {
            query_text: describe_query(&query),
            id: row.id,
            label: row.label,
            query,
            listings,
            saved_ms: row.saved_ms,
        });
    }
    Ok(out)
}

/// Forget one. `false` is a page holding an id that is already gone, which is
/// an answer and not a failure.
pub fn forget(store: &Store, id: i64) -> Result<bool, String> {
    store.car_saved_delete(id)
}

/// The key's presence, never the key: About shows "configured" or a field.
pub fn key_configured(store: &Store) -> bool {
    api_key(store).is_some()
}

/// The lowest number that can be a PURCHASE price.
///
/// Auto.dev's price field is not always a price: the bench found a 2024 Santa
/// Cruz listed at `399` with 17,622 miles — a lease payment, not a sticker —
/// and a page that prints "$399" beside a value rating written from that number
/// is wrong twice. The flag is a RULE rather than a model's judgement, because
/// the model is handed the same wrong number and would price it.
pub const PLAUSIBLE_MIN: u32 = 1_000;

/// True when the listed price cannot be what the car costs — a payment, a
/// deposit, or a scraped field. `None` is "not listed", which is its own
/// answer and not a suspect one.
pub fn price_looks_like_a_payment(price: Option<u32>) -> bool {
    matches!(price, Some(value) if value > 0 && value < PLAUSIBLE_MIN)
}

/// The sentence a row draws, and the line the model is given: the number is
/// quoted (it is on the listing) and called what it is.
pub fn price_note(price: Option<u32>) -> Option<String> {
    let value = price.filter(|_| price_looks_like_a_payment(price))?;
    Some(format!(
        "the listing says ${} — that cannot be a purchase price, so it is most likely a \
         monthly payment or a deposit; this car's value cannot be judged from it",
        value
    ))
}

#[cfg(test)]
mod price_tests {
    use super::*;

    /// A payment is flagged, a real price is not, and "not listed" is never
    /// called a payment — the three answers a row has to tell apart.
    #[test]
    fn a_price_that_cannot_be_a_purchase_price_is_flagged() {
        // The bench's own listing: $399 beside 17,622 miles.
        assert!(price_looks_like_a_payment(Some(399)));
        assert!(price_looks_like_a_payment(Some(1)));
        assert!(!price_looks_like_a_payment(Some(0)), "a blank is not a payment");
        assert!(!price_looks_like_a_payment(Some(PLAUSIBLE_MIN)));
        assert!(!price_looks_like_a_payment(Some(24_995)));
        assert!(!price_looks_like_a_payment(None));

        let note = price_note(Some(399)).unwrap();
        assert!(note.contains("$399"), "the number is quoted as listed");
        assert!(note.contains("monthly payment"));
        assert!(note.contains("cannot be judged"));
        assert!(price_note(Some(24_995)).is_none());
        assert!(price_note(None).is_none());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listing_with(accidents: Option<bool>) -> CarListing {
        CarListing {
            vin: "1C4RJFAG5MC779256".into(),
            title: "2021 Jeep Grand Cherokee Laredo E".into(),
            year: Some(2021),
            price: Some(20_999),
            miles: Some(58_468),
            used: Some(true),
            dealer: None,
            city: None,
            state: Some("PA".into()),
            trim: Some("Laredo E".into()),
            accidents,
            accident_count: accidents.map(|has| if has { 1 } else { 0 }),
            owner_count: Some(2),
            one_owner: Some(false),
            carfax_url: None,
            photo_url: None,
            images: Vec::new(),
            listing_url: None,
        }
    }

    /// The trim filter is the API's own (`vehicle.trim`) and the only honest
    /// way to ask for equipment: the listings data carries no equipment list,
    /// so "adaptive cruise / CarPlay / premium seats" is answered by the trim
    /// that has them. A comma is the API's OR, so it travels unencoded.
    #[test]
    fn a_trim_reaches_the_url_as_the_apis_own_or() {
        let url = listings_url(&CarQuery {
            trim: Some("Lariat,Limited".into()),
            ..CarQuery::default()
        });
        assert!(url.contains("vehicle.trim=Lariat,Limited"), "{url}");
    }

    /// The docs' own single-listing sample, read as the app reads it: the
    /// history report and the Carfax link are the only evidence an accident or
    /// title question has, so both must survive the parse.
    #[test]
    fn a_listing_carries_its_history_and_its_report_link() {
        // The shape `/listings` answers with: `data` is an ARRAY of rows (the
        // single-VIN endpoint wraps one object, and nothing here reads that).
        let payload = serde_json::json!({
            "data": [{
                "vin": "1C4RJFAG5MC779256",
                "vehicle": { "vin": "1C4RJFAG5MC779256", "year": 2021, "make": "Jeep",
                             "model": "Grand Cherokee", "trim": "Laredo E",
                             "transmission": "Automatic" },
                "retailListing": { "price": 20999, "miles": 58468, "used": true,
                                   "carfaxUrl": "https://www.carfax.com/VehicleHistory/p/Report.cfx?vin=1C4RJFAG5MC779256",
                                   "dealer": "Bergey's Chevrolet", "state": "PA" },
                "history": { "accidentCount": 1, "accidents": true, "oneOwner": false,
                             "ownerCount": 2, "usageType": "Personal Use" }
            }]
        });
        let rows = parse_listings(&payload);
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.trim.as_deref(), Some("Laredo E"));
        assert_eq!(row.accidents, Some(true));
        assert_eq!(row.accident_count, Some(1));
        assert_eq!(row.owner_count, Some(2));
        assert_eq!(row.one_owner, Some(false));
        assert!(
            row.carfax_url.as_deref().unwrap_or_default().contains("carfax.com"),
            "the report link is the only place a title brand can be checked"
        );
        assert_eq!(row.title, "2021 Jeep Grand Cherokee Laredo E");
    }

    /// The spec sheet is the only place a car's equipment exists, and the shape
    /// is the docs' own; the caller's words are scored against it so "adaptive
    /// cruise?" does not mean reading four hundred rows.
    #[test]
    fn a_spec_sheet_flattens_into_what_a_person_asks_about() {
        let payload = serde_json::json!({
            "vehicle": { "vin": "WP0AF2A99KS165242", "year": 2019, "make": "Porsche", "model": "911" },
            "specs": {
                "name": "GT3 RS 2dr Coupe (4.0L 6cyl 7AM)",
                "price": { "baseMsrp": 187500, "baseInvoice": 168750 },
                "totalSeating": 2,
                "features": {
                    "driveTrain": { "driveType": "rear wheel drive", "transmission": "7-speed automated manual" },
                    "frontseats": { "leather/suededMicrofiber": true, "sportFrontSeats": true }
                },
                "orderedFeatures": [
                    { "category": "Convenience", "features": { "adaptive cruise control": true } }
                ]
            }
        });
        let sheet = parse_specs(&payload);
        assert_eq!(sheet.vin, "WP0AF2A99KS165242");
        assert_eq!(sheet.style.as_deref(), Some("GT3 RS 2dr Coupe (4.0L 6cyl 7AM)"));
        assert_eq!(sheet.base_msrp, Some(187_500));
        assert_eq!(sheet.seating, Some(2));
        assert!(sheet.equipment.iter().any(|line| line.contains("adaptive cruise control")));
        assert!(sheet.equipment.iter().any(|line| line.contains("leather/suededMicrofiber")));
        assert_eq!(sheet.equipment.iter().filter(|line| line.contains("driveType")).count(), 1);

        let asked = vec!["adaptive cruise".to_string(), "apple carplay".to_string()];
        let scored = with_matches(sheet, &asked);
        assert_eq!(scored.matched, vec!["adaptive cruise".to_string()]);
        // A VIN is looked up in upper case whatever the caller typed.
        assert!(specs_url("wp0af2a99ks165242").ends_with("/specs/WP0AF2A99KS165242"));
    }

    /// The live refusal this box met (0.2.578): the paid sheet on a Free plan is
    /// a JSON document, and what a person should read is its message.
    #[test]
    fn a_refusal_is_quoted_as_the_apis_own_sentence() {
        let body = r#"{
  "status": 402,
  "error": "Payment Required",
  "code": "FEATURE_NOT_AVAILABLE",
  "message": "This feature requires the Growth plan or above. You are currently on the Free plan.",
  "currentPlan": "Free",
  "requiredPlan": "Growth"
}"#;
        assert_eq!(
            api_message(body),
            "This feature requires the Growth plan or above. You are currently on the Free plan."
        );
        // Not JSON, or no message: the body itself, bounded.
        assert_eq!(api_message("  upstream exploded  "), "upstream exploded");
        assert_eq!(api_message(&"x".repeat(400)).len(), 240);
    }

    /// One rule decides a car whether it was just fetched or already stored.
    #[test]
    fn the_local_criteria_judge_a_stored_car_the_same_way() {
        let clean = listing_with(Some(false));
        let dirty = listing_with(Some(true));
        let unknown = listing_with(None);
        let accidents = CarQuery {
            no_accidents: Some(true),
            ..CarQuery::default()
        };
        assert!(matches_local(&accidents, &clean));
        assert!(!matches_local(&accidents, &dirty));
        assert!(!matches_local(&accidents, &unknown), "no report is not a clean car");

        let lariat = CarQuery {
            trim: Some("Lariat, Limited".into()),
            ..CarQuery::default()
        };
        assert!(!matches_local(&lariat, &clean), "a Laredo E is neither trim");
        let mut hit = clean.clone();
        hit.trim = Some("Lariat".into());
        assert!(matches_local(&lariat, &hit));
        // The comma list is an OR, and case does not matter.
        let mut other = clean.clone();
        other.trim = Some("limited".into());
        assert!(matches_local(&lariat, &other));
    }

    /// A missing report is an unknown car, not a clean one — the whole reason
    /// the filter is applied here rather than trusted to the API.
    #[test]
    fn no_accidents_means_a_report_that_says_so() {
        assert!(has_no_reported_accidents(&listing_with(Some(false))));
        assert!(!has_no_reported_accidents(&listing_with(Some(true))));
        assert!(!has_no_reported_accidents(&listing_with(None)));
    }

    fn query() -> CarQuery {
        CarQuery {
            make: Some("Toyota".into()),
            model: Some("Camry".into()),
            year_min: Some(2019),
            year_max: Some(2022),
            price_max: Some(30_000),
            miles_max: Some(60_000),
            state: Some("az".into()),
            used: Some(true),
            limit: Some(20),
            zip: None,
            distance: None,
            body_style: None,
            drivetrain: None,
            fuel: None,
            transmission: None,
            trim: None,
            no_accidents: None,
        }
    }

    /// A filter that never reaches the URL is a filter the page draws and the
    /// person still sees the wrong car.
    #[test]
    fn every_filter_reaches_the_listings_url() {
        let url = listings_url(&query());
        assert!(url.starts_with("https://api.auto.dev/listings?"), "{url}");
        for expected in [
            "vehicle.make=Toyota",
            "vehicle.model=Camry",
            "vehicle.year=2019-2022",
            "retailListing.price=1-30000",
            "retailListing.miles=1-60000",
            "retailListing.state=AZ",
            "retailListing.used=true",
            "sort=price.asc",
            "limit=20",
        ] {
            assert!(url.contains(expected), "{expected} missing from {url}");
        }
        // An empty query asks for the cheapest page, not for everything.
        let bare = listings_url(&CarQuery::default());
        assert!(bare.contains("sort=price.asc") && bare.contains("limit=50"), "{bare}");
        assert!(!bare.contains("vehicle.make"), "{bare}");
    }

    /// A model or a person types a name with spaces and punctuation; the URL
    /// must not carry a raw space into a header-less GET.
    #[test]
    fn a_query_is_percent_encoded() {
        let url = listings_url(&CarQuery {
            model: Some("F-150 & Lightning".into()),
            ..CarQuery::default()
        });
        assert!(url.contains("vehicle.model=F-150%20%26%20Lightning"), "{url}");
    }

    /// Their examples wrap the page in `data`; a bare array is the same answer
    /// one level up, and every row is read by the field paths their docs use.
    #[test]
    fn a_page_is_read_from_either_envelope() {
        let row = serde_json::json!({
            "vehicle": {
                "vin": "4T1G11AK5LU123456",
                "year": 2020,
                "make": "Toyota",
                "model": "Camry",
                "trim": "SE"
            },
            "retailListing": {
                "price": 24500,
                "miles": 41230,
                "used": true,
                "dealer": "Desert Toyota",
                "city": "Phoenix",
                "state": "AZ"
            },
            "primaryPhotoUrl": "https://cdn.example/1.jpg",
            "vdpUrl": "https://dealer.example/4T1G11AK5LU123456"
        });
        for payload in [
            serde_json::json!({ "data": [row.clone()] }),
            serde_json::json!([row.clone()]),
        ] {
            let listings = parse_listings(&payload);
            assert_eq!(listings.len(), 1, "{payload}");
            let car = &listings[0];
            assert_eq!(car.title, "2020 Toyota Camry SE");
            assert_eq!(car.price, Some(24_500));
            assert_eq!(car.miles, Some(41_230));
            assert_eq!(car.dealer.as_deref(), Some("Desert Toyota"));
            assert_eq!(car.state.as_deref(), Some("AZ"));
            assert!(car.listing_url.is_some() && car.photo_url.is_some());
        }
    }

    /// A row with no VIN names nothing, and a missing price is None rather than
    /// a zero the grid would draw as "free".
    #[test]
    fn an_unusable_row_is_dropped_and_a_missing_price_stays_missing() {
        let listings = parse_listings(&serde_json::json!({
            "data": [
                { "vehicle": { "vin": "", "make": "Toyota" } },
                { "vehicle": { "vin": "1HGCM82633A004352", "make": "Honda", "model": "Accord" } }
            ]
        }));
        assert_eq!(listings.len(), 1);
        assert_eq!(listings[0].title, "Honda Accord");
        assert_eq!(listings[0].price, None);
    }

    #[test]
    fn the_budget_is_per_day_and_resets_on_a_new_one() {
        let dir = std::env::temp_dir().join(format!("car-calls-{}", crate::store::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let today = crate::store::now_ms();
        assert_eq!(read_calls(&dir, today).calls, 0);
        write_calls(
            &dir,
            &CallRecord {
                day: day_key(today),
                calls: 7,
            },
        );
        assert_eq!(read_calls(&dir, today).calls, 7);
        // Tomorrow is a fresh allowance: the record is stamped, not a counter.
        let tomorrow = today + 86_400_000;
        assert_eq!(read_calls(&dir, tomorrow).calls, 0);
        assert_eq!(read_calls(&dir, tomorrow).day, day_key(tomorrow));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The spoken answer is one sentence with the count and the cheapest price,
    /// and an empty result says WHY rather than "0 cars".
    #[test]
    fn the_summary_is_one_sentence_a_person_can_hear() {
        let search = CarSearch {
            listings: vec![
                CarListing {
                    vin: "A".into(),
                    title: "2020 Toyota Camry SE".into(),
                    year: Some(2020),
                    price: Some(24_500),
                    miles: Some(41_230),
                    used: Some(true),
                    dealer: None,
                    city: None,
                    state: None,
                    ..CarListing::default()
                },
                CarListing {
                    vin: "B".into(),
                    title: "2019 Toyota Camry LE".into(),
                    year: Some(2019),
                    price: Some(19_900),
                    miles: Some(58_000),
                    used: Some(true),
                    dealer: None,
                    city: None,
                    state: None,
                    ..CarListing::default()
                },
            ],
            total: Some(2),
            query: "Toyota Camry under $30,000".into(),
            calls_today: 1,
            daily_cap: 25,
            note: None,
        };
        assert_eq!(
            spoken_summary(&search),
            "2 cars for Toyota Camry under $30,000, cheapest $19,900."
        );

        let empty = CarSearch {
            listings: Vec::new(),
            total: None,
            query: "Toyota Camry".into(),
            calls_today: 1,
            daily_cap: 25,
            note: Some("nothing matched those filters".into()),
        };
        assert_eq!(
            spoken_summary(&empty),
            "No cars to show: nothing matched those filters"
        );
    }

    /// The v2 docs' own row: the page in `data`, the dealer link and photo on
    /// `retailListing`, and the total only when it was asked for.
    #[test]
    fn a_v2_page_carries_the_dealer_link_and_photo() {
        let payload = serde_json::json!({
            "data": [{
                "vin": "4T1G11AK5LU123456",
                "createdAt": "2026-11-01 09:12:00",
                "location": [-112.07, 33.44],
                "online": true,
                "vehicle": { "vin": "4T1G11AK5LU123456", "year": 2020, "make": "Toyota", "model": "Camry", "trim": "SE" },
                "retailListing": {
                    "price": 24500, "miles": 41230, "used": true, "cpo": false,
                    "dealer": "Desert Toyota", "city": "Phoenix", "state": "AZ", "zip": "85032",
                    "vdp": "https://dealer.example/4T1G11AK5LU123456",
                    "primaryImage": "https://cdn.example/1.jpg",
                    "photoCount": 12
                },
                "wholesaleListing": null
            }],
            "links": { "self": "/listings?page=1&limit=1", "next": "/listings?cursor=abc" },
            "total": 1204
        });
        let listings = parse_listings(&payload);
        assert_eq!(listings.len(), 1);
        assert_eq!(
            listings[0].listing_url.as_deref(),
            Some("https://dealer.example/4T1G11AK5LU123456")
        );
        assert_eq!(listings[0].photo_url.as_deref(), Some("https://cdn.example/1.jpg"));
        assert_eq!(total_of(&payload), Some(1204));
        // `links` holds strings, so it can never be mistaken for rows.
        assert_eq!(rows_of(&payload).len(), 1);
    }

    /// `?select=` answers with flat dot-keyed rows; the same parser reads them,
    /// so switching the projection on cannot silently empty the page.
    #[test]
    fn a_projected_row_is_read_from_its_flat_keys() {
        let payload = serde_json::json!({
            "data": [{
                "vehicle.vin": "YV4L12UC0S2574760",
                "vehicle.year": 2025,
                "vehicle.make": "Volvo",
                "retailListing.price": 30975,
                "retailListing.vdp": "https://dealer.example/YV4L12UC0S2574760"
            }]
        });
        let listings = parse_listings(&payload);
        assert_eq!(listings.len(), 1);
        assert_eq!(listings[0].title, "2025 Volvo");
        assert_eq!(listings[0].price, Some(30_975));
        assert_eq!(
            listings[0].listing_url.as_deref(),
            Some("https://dealer.example/YV4L12UC0S2574760")
        );
    }

    /// A search asks for the total explicitly: v2 answers one only with
    /// `?includes=total`, so a page without it can never say how many exist.
    #[test]
    fn every_search_asks_for_the_total() {
        assert!(listings_url(&CarQuery::default()).contains("includes=total"));
    }

    /// A radius is a pair, and the features are the API's own names: a filter
    /// that never reaches the URL is one the page draws and the watch never asks
    /// for.
    #[test]
    fn a_radius_and_its_features_reach_the_listings_url() {
        let url = listings_url(&CarQuery {
            make: Some("Honda".into()),
            zip: Some("85032".into()),
            distance: Some(75),
            body_style: Some("SUV".into()),
            drivetrain: Some("AWD".into()),
            fuel: Some("Hybrid".into()),
            transmission: Some("Automatic".into()),
            ..CarQuery::default()
        });
        for expected in [
            "zip=85032",
            "distance=75",
            "vehicle.bodyStyle=SUV",
            "vehicle.drivetrain=AWD",
            "vehicle.fuel=Hybrid",
            "vehicle.transmission=Automatic",
        ] {
            assert!(url.contains(expected), "{expected} missing from {url}");
        }
        // A radius without a centre is not a filter; the API's default is 50,
        // so asking for it explicitly keeps the sentence honest.
        let bare = listings_url(&CarQuery {
            zip: Some("85032".into()),
            ..CarQuery::default()
        });
        assert!(bare.contains("distance=50"), "{bare}");
        let no_zip = listings_url(&CarQuery {
            distance: Some(75),
            ..CarQuery::default()
        });
        assert!(!no_zip.contains("distance="), "{no_zip}");
    }

    /// The watch's own sentence names the radius and the features: it is the
    /// only place a person can see what the watch is really asking for.
    #[test]
    fn the_query_sentence_names_the_radius_and_features() {
        let said = describe_query(&CarQuery {
            make: Some("Honda".into()),
            zip: Some("85032".into()),
            distance: Some(75),
            body_style: Some("SUV".into()),
            ..CarQuery::default()
        });
        assert!(said.contains("within 75 mi of 85032"), "{said}");
        assert!(said.contains("suv"), "{said}");
    }

    /// A kept search comes back with its cars, newest first, and a delete is
    /// the only way one goes away.
    #[test]
    fn a_kept_search_comes_back_with_its_cars() {
        let dir = std::env::temp_dir().join(format!("car-saved-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let car = CarListing {
            vin: "A".into(),
            title: "2020 Toyota Camry SE".into(),
            year: Some(2020),
            price: Some(24_500),
            miles: Some(41_230),
            used: Some(true),
            dealer: None,
            city: None,
            state: None,
            ..CarListing::default()
        };
        let search = CarSearch {
            listings: vec![car.clone()],
            total: Some(1),
            query: describe_query(&query()),
            calls_today: 1,
            daily_cap: DAILY_CALLS,
            note: None,
        };
        let first = save(&store, 1, None, &query(), &search).unwrap();
        assert_eq!(
            first.label,
            "2019+ Toyota Camry under $30,000 under 60,000 miles in AZ",
            "an unnamed search labels itself"
        );
        let second = save(&store, 1, Some("Camrys"), &query(), &search).unwrap();
        let rows = saved(&store, 1).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, second.id, "newest first");
        assert_eq!(rows[0].label, "Camrys");
        assert_eq!(rows[1].listings, vec![car], "the cars come back as they were");
        assert_eq!(rows[1].query, query());
        assert!(forget(&store, first.id).unwrap());
        assert!(!forget(&store, first.id).unwrap(), "a second delete finds nothing");
        assert_eq!(saved(&store, 1).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The wire, when there is a key. It SPENDS one listing call, which is why
    /// it is opt-in: `AUTODEV_API_KEY=… cargo test --lib
    /// car_shopper::tests::live_search_reads_a_page -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore = "needs AUTODEV_API_KEY and spends one listing call"]
    async fn live_search_reads_a_page() {
        let key = match std::env::var(KEY_ENV) {
            Ok(value) if !value.trim().is_empty() => value.trim().to_string(),
            _ => {
                eprintln!("AUTODEV_API_KEY is not set — nothing to call");
                return;
            }
        };
        let query = CarQuery {
            model: Some("Camry".into()),
            price_max: Some(35_000),
            limit: Some(5),
            ..CarQuery::default()
        };
        let url = listings_url(&query);
        let response = reqwest::Client::new()
            .get(&url)
            .header("Authorization", format!("Bearer {key}"))
            .header("Accept", "application/json")
            .timeout(TIMEOUT)
            .send()
            .await
            .expect("Auto.dev answered");
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        println!("\n{status} {url}\n{}", body.chars().take(800).collect::<String>());
        assert!(status.is_success(), "{status}: {body}");
        let payload: serde_json::Value = serde_json::from_str(&body).expect("JSON");
        let listings = parse_listings(&payload);
        assert!(!listings.is_empty(), "nothing parsed out of {body}");
        let first = &listings[0];
        println!(
            "first: {} · {:?} · {:?} · {:?}",
            first.title, first.price, first.miles, first.listing_url
        );
        assert!(!first.vin.trim().is_empty());
        // The dealer link is what makes a row actionable, and /listings only
        // returns listings that have one.
        assert!(first.listing_url.is_some(), "no dealer link on {first:?}");
    }
}
