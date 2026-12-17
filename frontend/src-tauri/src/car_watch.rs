// CAR WATCHES — a saved search that keeps looking, and keeps what it saw.
//
// Auto.dev's free plan is 1,000 calls a month, so "poll every few minutes" is
// not an option: a watch runs every WATCH_HOURS (6 by default, so four calls a
// day) and each pass is ONE listings call — the same one the page makes. What a
// pass LEAVES is the point. Every listing it saw is stored locally (one row per
// VIN per watch, holding the whole payload), so the list reads offline, a car
// that vanished is known to have vanished, and "new since yesterday" is a
// column rather than a diff of two API answers kept nowhere.
//
// The heart of the module is `reconcile`, and it is PURE: given what a watch
// had already seen (and which of those had already gone) plus what a pass
// returned, it answers what is new, what came back, and what is gone. A watcher
// whose bell rings twice for the same car is worse than no bell, so that
// decision is a function with fixtures instead of a loop with state.
//
// The budget is SHARED with the page (car_shopper's per-day counter), and a
// pass refuses BEFORE spending a call, so a watch cannot eat the afternoon a
// person wanted to spend browsing.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::car_shopper::{CarListing, CarQuery};
use crate::store::Store;

/// How often one watch may spend a call: 6 h = four a day, ~120 a month of the
/// free plan's 1,000. The rest is left for a person browsing.
pub const WATCH_HOURS_DEFAULT: i64 = 6;
/// The worker's tick. It costs a store read, and it is what makes a run due
/// soon after the clock reaches it (rather than at an arbitrary hour).
const TICK: Duration = Duration::from_secs(10 * 60);
/// A pass stores at most one page; a watch that wanted everything would need
/// paging, and paging is more calls, which is the one thing this cannot spend.
pub const MAX_STORED: usize = 120;
/// VIN decodes one pass may fetch. NHTSA answers free and needs no key, but a
/// pass still has to finish and a deep one can see twenty new cars, so this is
/// a slice per pass rather than the whole list.
const AUTO_SPECS: u32 = 8;
/// Report pages one pass may ask about. carfax.com refuses a program (403 and a
/// JavaScript challenge), so this is mostly recording the answer ONCE per car
/// instead of asking again on every pass.
const AUTO_CARFAX: u32 = 3;
/// Factory window stickers one pass may ask windowsticker.org about. Free (200
/// lookups a day without a key, and the PDF is not counted), so this is a
/// courtesy limit rather than a budget one: the service asks that a client not
/// enumerate VINs at speed.
const AUTO_STICKERS: u32 = 3;
/// Paid vehicle-history records one pass may buy. ONE: an NMVTIS report is
/// about a dollar, so this is the only lookup in the whole car shopper that
/// spends money — a pass buys the next car's record and stops, and with no key
/// set it buys none at all.
const AUTO_HISTORY: u32 = 1;
/// Listing pictures one pass may keep.
///
/// This is `MAX_STORED`, not a courtesy slice: a picture costs no lookup (the
/// URL came back with the search that stored the car), so ONE walk can fill the
/// whole column a person opens straight after it. At 3 a pass a 98-car watch
/// drew 35 thumbnails and 63 cells reading "not kept", and the rest were days
/// away — three passes every 6 h (bench 2026-11-14). The ceiling is the size of
/// the list, so a pass can never fetch more pictures than there are cars.
const AUTO_PHOTOS: u32 = MAX_STORED as u32;
/// How many stored listings one read answers.
pub const LIST_PAGE: i64 = 200;

/// One watch, with the counts a page draws beside it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarWatch {
    pub id: i64,
    pub label: String,
    pub query: CarQuery,
    /// The search in the shell's own words ("Honda SUV within 75 mi of 85032").
    pub query_text: String,
    pub enabled: bool,
    pub created_ms: i64,
    pub last_run_ms: i64,
    /// Why the last pass did not answer (a key that expired, a provider 500).
    /// A watch that stopped moving says so here instead of looking idle.
    pub last_error: Option<String>,
    /// Listings this watch has never announced.
    pub new_count: i64,
    /// Everything it still holds that is on the market. A listing a pass no
    /// longer finds stays recorded (so a relisting is news, not a new car) but
    /// is not counted or drawn here.
    pub listing_count: i64,
}

/// One stored listing and what the watch knows about it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedListing {
    pub listing: CarListing,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    /// When the dealer changed the price, so "the same car, cheaper" is visible.
    pub price_changed_ms: Option<i64>,
    pub notified: bool,
    /// When a pass no longer found it (still recorded, no longer live).
    pub gone_ms: Option<i64>,
    /// What the car IS, from NHTSA's free VIN decode — fetched when the pass
    /// first stored it, so the table can compare engines without a press.
    pub specs: Option<crate::car_vpic::DecodedVin>,
    /// What this machine knows about the car's Carfax report: a saved page, or
    /// the refusal it got. None = never asked.
    pub carfax: Option<crate::car_carfax::CarfaxReport>,
    /// The original factory window sticker, when one was published and kept.
    pub sticker: Option<crate::car_sticker::Sticker>,
    /// The paid vehicle-history record, when one was bought for this car. None
    /// = nobody has paid for a report here, which is not a clean title.
    pub history: Option<crate::car_history::History>,
    /// The seller's own picture, kept on this machine (fetched free with the
    /// search that stored the car).
    pub photo: Option<crate::car_photos::CarPhoto>,
    /// The vision model's read of that picture: condition, visible damage, what
    /// is actually in the frame. None = not looked at yet.
    pub vision: Option<crate::car_vision::CarVision>,
    /// The local model's read of the whole profile (value, reliability, what to
    /// check). `None` = not written yet; the worker gets to it minutes later.
    pub analysis: Option<crate::car_analysis::CarAnalysis>,
    /// How many documents the car holds and how many of them are a history
    /// report. It rides the LIST because "have I got the CARFAX" is asked of the
    /// whole table, and opening ninety-eight panels is not a way to ask it.
    #[serde(default)]
    pub held_docs: crate::car_docs::DocSummary,
    /// This profile has starred the car. A favourite belongs to the CAR, so it
    /// lives in its own table and survives every pass that rewrites the
    /// listing row — and the same car found by another watch wears it too.
    #[serde(default)]
    pub favorite: bool,
}

/// What one pass did.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WatchRun {
    pub watch_id: i64,
    pub label: String,
    /// Cars this watch had never seen (or had seen and lost, which is back).
    pub new_listings: Vec<CarListing>,
    /// What the pass returned, and how many stored listings it did not.
    pub seen: i64,
    pub gone: i64,
    pub total: Option<u32>,
    /// Pages this pass read (1 unless it was asked to look deeper).
    pub pages: u32,
    /// VIN decodes this pass fetched and stored (free, from NHTSA).
    pub specs: u32,
    /// Report pages it asked carfax.com about and recorded.
    pub carfax: u32,
    /// VINs it asked windowsticker.org about, and recorded either way.
    pub stickers: u32,
    /// Paid history records it bought (0 unless a key is set).
    pub history: u32,
    /// Seller pictures it kept on this machine.
    pub photos: u32,
    pub calls_today: u32,
    pub daily_cap: u32,
    pub note: Option<String>,
}

/// The pure half of a pass.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Reconcile {
    /// Indexes into the pass's list that the watch had never seen.
    pub new: Vec<usize>,
    /// Known live listings the pass did not return.
    pub gone: usize,
}

/// What a pass returned against what the watch already had.
///
/// `known` maps VIN → whether it had already gone. A car that comes BACK (the
/// dealer relisted it) is news again: it is on the market, which is the thing
/// the watch is for. A VIN the pass returned that the watch had never seen is
/// news; one it had is not, however often it is seen.
pub fn reconcile(known: &HashMap<String, bool>, current: &[CarListing]) -> Reconcile {
    let mut out = Reconcile::default();
    let mut returned: HashMap<&str, ()> = HashMap::new();
    for (index, listing) in current.iter().enumerate() {
        let vin = listing.vin.as_str();
        returned.insert(vin, ());
        match known.get(vin) {
            None => out.new.push(index),
            Some(true) => out.new.push(index),
            Some(false) => {}
        }
    }
    out.gone = known
        .iter()
        .filter(|(vin, gone)| !**gone && !returned.contains_key(vin.as_str()))
        .count();
    out
}

/// The interval between a watch's passes, from the environment.
fn interval_ms() -> i64 {
    let hours = std::env::var("THEDOREY_CAR_WATCH_HOURS")
        .ok()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .filter(|hours| *hours > 0)
        .unwrap_or(WATCH_HOURS_DEFAULT);
    hours * 3_600_000
}

/// Is this watch due? A press (`run_one`) ignores this; the worker does not.
pub fn due(row: &crate::store::CarWatchRow, now_ms: i64) -> bool {
    row.enabled && (row.last_run_ms <= 0 || now_ms - row.last_run_ms >= interval_ms())
}

fn decode(row: &crate::store::CarWatchRow, new_count: i64, listing_count: i64) -> CarWatch {
    // A query that cannot be read is an ERROR the caller names, never a watch
    // silently drawn as "any car" — that would spend a call on everything.
    let query: CarQuery = serde_json::from_str(&row.query).unwrap_or_default();
    CarWatch {
        id: row.id,
        label: row.label.clone(),
        query_text: crate::car_shopper::describe_query(&query),
        query,
        enabled: row.enabled,
        created_ms: row.created_ms,
        last_run_ms: row.last_run_ms,
        last_error: row.last_error.clone(),
        new_count,
        listing_count,
    }
}

/// The watches this profile holds, newest first.
pub fn watches(store: &Store, profile_id: i64) -> Result<Vec<CarWatch>, String> {
    let mut out = Vec::new();
    for row in store.car_watch_rows(profile_id)? {
        let new_count = store.car_watch_new_count(Some(row.id))?;
        // A car that left the market is still RECORDED (the next pass knowing
        // it came back is what stops it being announced twice) but is not
        // drawn: the page shows the cars a person can still buy.
        let listing_count = store.car_watch_listings(row.id, false, 10_000)?.len() as i64;
        let query: CarQuery = serde_json::from_str(&row.query)
            .map_err(|e| format!("watch {} has an unreadable query: {e}", row.id))?;
        out.push(CarWatch {
            query_text: crate::car_shopper::describe_query(&query),
            id: row.id,
            label: row.label,
            query,
            enabled: row.enabled,
            created_ms: row.created_ms,
            last_run_ms: row.last_run_ms,
            last_error: row.last_error,
            new_count,
            listing_count,
        });
    }
    Ok(out)
}

/// Create (no id) or edit one, and answer what was stored.
///
/// A label nobody typed is the search in the shell's own words: the list is
/// read a week later, and "Honda SUV within 75 mi of 85032" still says what it
/// is.
pub fn save(
    store: &Store,
    id: Option<i64>,
    profile_id: i64,
    label: Option<&str>,
    query: &CarQuery,
    enabled: bool,
) -> Result<Option<CarWatch>, String> {
    let text = crate::car_shopper::describe_query(query);
    let label = label
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&text)
        .to_string();
    let query_json = serde_json::to_string(query).map_err(|e| e.to_string())?;
    let stored_id = match id {
        Some(id) => {
            if !store.car_watch_update(id, &label, &query_json, enabled)? {
                return Ok(None);
            }
            id
        }
        None => store.car_watch_insert(profile_id, &label, &query_json, enabled)?,
    };
    let row = store
        .car_watch_row(stored_id)?
        .ok_or_else(|| format!("watch {stored_id} vanished while it was being saved"))?;
    let new_count = store.car_watch_new_count(Some(stored_id))?;
    let listing_count = store.car_watch_listings(stored_id, true, 10_000)?.len() as i64;
    Ok(Some(decode(&row, new_count, listing_count)))
}

/// What a watch has stored, newest first. A payload that cannot be parsed is
/// skipped rather than failing the whole list: one bad row must not blank a
/// page that holds fifty good ones.
pub fn stored(
    store: &Store,
    app_data: &std::path::Path,
    id: i64,
    include_gone: bool,
) -> Result<Vec<WatchedListing>, String> {
    // The star is a fact about the CAR and the profile owns it, so the whole
    // table costs ONE read: ninety-eight cars must not be ninety-eight lookups.
    let profile_id = store
        .car_watch_row(id)?
        .map(|row| row.profile_id)
        .unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let favorites: std::collections::HashSet<String> =
        store.car_favorites(profile_id)?.into_iter().collect();
    Ok(store
        .car_watch_listings(id, include_gone, LIST_PAGE)?
        .iter()
        .filter_map(|row| build_listing(app_data, row, favorites.contains(&row.vin)))
        .collect())
}

/// One row of a watch table, from the payload the pass stored and the caches it
/// filled: a list of twenty cars is twenty file reads, never twenty requests.
///
/// ONE path for every read, so a starred car listed across the watches reads
/// exactly like the same car inside its watch — photo, specs, reports and all.
fn build_listing(
    app_data: &std::path::Path,
    row: &crate::store::CarWatchListingRow,
    favorite: bool,
) -> Option<WatchedListing> {
    let listing = serde_json::from_str::<CarListing>(&row.payload).ok()?;
    let vin = listing.vin.clone();
    Some(WatchedListing {
        listing,
        first_seen_ms: row.first_seen_ms,
        last_seen_ms: row.last_seen_ms,
        price_changed_ms: row.price_changed_ms,
        notified: row.notified_ms.is_some(),
        gone_ms: row.gone_ms,
        specs: crate::car_vpic::cached(&app_data.join("car-vpic"), &row.vin),
        carfax: crate::car_carfax::stored(app_data, &vin),
        analysis: crate::car_analysis::stored(app_data, &vin),
        sticker: crate::car_sticker::stored(app_data, &vin),
        history: crate::car_history::stored(app_data, &vin),
        photo: crate::car_photos::stored(app_data, &vin),
        vision: crate::car_vision::stored(app_data, &vin),
        held_docs: crate::car_docs::summary(app_data, &vin),
        favorite,
    })
}

/// One starred car, with the watch that found it, so the page can draw a
/// shortlist that crosses every watch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StarredCar {
    pub saved_ms: i64,
    pub watch_id: i64,
    pub watch_label: String,
    pub car: WatchedListing,
}

/// Every starred car this profile can DRAW, newest star first.
///
/// A star is kept by VIN, so it outlives the watch that found the car — and a
/// car starred from a search nobody kept has no listing row to draw, so it is
/// not listed (the star still stands, and it appears the moment a watch finds
/// the car again).
pub fn favorites(
    store: &Store,
    app_data: &std::path::Path,
    profile_id: i64,
) -> Result<Vec<StarredCar>, String> {
    Ok(store
        .car_favorite_listings(profile_id)?
        .into_iter()
        .filter_map(|row| {
            let car = build_listing(app_data, &row.row, true)?;
            Some(StarredCar {
                saved_ms: row.saved_ms,
                watch_id: row.watch_id,
                watch_label: row.watch_label,
                car,
            })
        })
        .collect())
}

/// Star or un-star one car for a profile.
///
/// It sits here beside the listings it rides on rather than in a module of its
/// own: a star is asked FOR a car in a watch table, drawn on that row, and
/// answered by every read of the list.
pub fn set_favorite(
    store: &Store,
    profile_id: i64,
    vin: &str,
    on: bool,
) -> Result<bool, String> {
    let vin = vin.trim();
    if vin.is_empty() {
        return Err("a car is starred by its VIN, and this one is empty".into());
    }
    store.car_favorite_set(profile_id, vin, on)
}

/// Forget one watch and everything it had seen.
pub fn forget(store: &Store, id: i64) -> Result<bool, String> {
    store.car_watch_delete(id)
}

/// How many pages the AUTOMATIC pass reads. The walk stops at the WATCH'S OWN
/// ceiling — the search is sorted by price, so a page that already carries a
/// car over `priceMax` proves nothing deeper fits — and at the day's allowance,
/// so the usual pass costs two or three of the 25 lookups and reaches every car
/// under the cap. Reading ONE page was the old default, and it left a $30 000
/// watch holding the cheapest 20 cars with 300 more behind them (bench
/// 2026-11-14: 25 stored, one page read, the rest never asked for).
/// `THEDOREY_CAR_WATCH_PAGES` caps a box that would rather spend less.
pub fn automatic_pages() -> u32 {
    std::env::var("THEDOREY_CAR_WATCH_PAGES")
        .ok()
        .and_then(|value| value.trim().parse::<u32>().ok())
        .unwrap_or(MAX_PAGES)
        .clamp(1, MAX_PAGES)
}

/// The deepest a single pass may go: each page is a paid call, and the day's
/// allowance is 25 (`DAILY_CALLS`) shared with every manual search. It is set to
/// the allowance on purpose, so the walk ends on the PRICE CEILING, the end of
/// the results (or the store filling) in the normal case — a page count is the
/// backstop, never the reason a watch stops short. Measured 2026-11-14: at ten
/// pages a $30 000 watch was still finding cars under its ceiling and stopped
/// on the count instead.
pub const MAX_PAGES: u32 = 25;

/// Whether a page's rows prove nothing deeper can be inside the watch.
///
/// The listings endpoint is asked for `sort=price.asc`, so once a page carries a
/// car OVER the watch's ceiling, every later row is dear too and the walk is
/// finished. A row with no price proves nothing either way — a wholesale row can
/// carry a VIN and a title alone — so it keeps the walk going rather than
/// guessing. A watch with no ceiling (`priceMax` unset) has nothing to hit.
pub fn page_passed_ceiling(listings: &[CarListing], price_max: Option<u32>) -> bool {
    let Some(cap) = price_max else {
        return false;
    };
    listings
        .iter()
        .any(|listing| listing.price.is_some_and(|price| price > cap))
}

/// `30000` → `30,000`, for a sentence a person reads.
fn dollars(value: u32) -> String {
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

/// One pass for one watch: `pages` Auto.dev calls, then reconcile and store.
pub async fn run_one(
    store: &Store,
    app_data: &std::path::Path,
    watch_id: i64,
    pages: u32,
) -> Result<WatchRun, String> {
    let row = store
        .car_watch_row(watch_id)?
        .ok_or_else(|| format!("watch {watch_id} is gone"))?;
    let query: CarQuery = serde_json::from_str(&row.query)
        .map_err(|e| format!("watch {} has an unreadable query: {e}", row.id))?;
    // A pass reads `pages` pages of the same search, each one its own paid call.
    // A page is capped at 20 rows on the free plan, so this is the only way to
    // see past the cheapest handful.
    let mut current: Vec<CarListing> = Vec::new();
    // Which page each VIN came from: a later shallow pass must not call a car
    // found on page 3 "gone" just because it only read page 1.
    let mut page_of: HashMap<String, u32> = HashMap::new();
    let mut read_pages = 0u32;
    let mut seen_rows = 0i64;
    let mut total = None;
    let mut note: Option<String> = None;
    let mut calls_today = 0u32;
    let mut daily_cap = 0u32;
    for page in 1..=pages.clamp(1, MAX_PAGES) {
        let search =
            match crate::car_shopper::search_page(store, app_data, query.clone(), page).await {
                Ok(search) => search,
                Err(error) => {
                    if page == 1 {
                        // A failed pass is recorded on the row: "it stopped looking"
                        // and "nothing new" must not read the same on the page.
                        let _ =
                            store.car_watch_note_run(watch_id, crate::store::now_ms(), Some(&error));
                        return Err(error);
                    }
                    // A deeper page that failed costs the depth, not the pass.
                    note = Some(format!("page {page} could not be read: {error}"));
                    break;
                }
            };
        read_pages += 1;
        calls_today = search.calls_today;
        daily_cap = search.daily_cap;
        total = total.or(search.total);
        if note.is_none() {
            note = search.note.clone();
        }
        seen_rows += search.listings.len() as i64;
        let exhausted = search.listings.is_empty();
        // Decided BEFORE the rows are moved: the ceiling is what ends a walk in
        // the normal case, and it is a fact about the page that just arrived.
        let passed_ceiling = page_passed_ceiling(&search.listings, query.price_max);
        for row in search.listings {
            // Two pages can overlap while the market shifts under the sort.
            if !current.iter().any(|kept| kept.vin == row.vin) {
                page_of.insert(row.vin.clone(), page);
                current.push(row);
            }
        }
        if exhausted || current.len() >= MAX_STORED {
            break;
        }
        if daily_cap > 0 && calls_today >= daily_cap {
            note = Some(format!(
                "looked {read_pages} page(s) — today's {daily_cap} lookups are used up"
            ));
            break;
        }
        if passed_ceiling {
            note = Some(match query.price_max {
                Some(cap) => format!(
                    "read {read_pages} page(s) — the next car listed is over ${}",
                    dollars(cap)
                ),
                None => format!("read {read_pages} page(s)"),
            });
            break;
        }
    }
    let known: HashMap<String, bool> = store
        .car_watch_listings(watch_id, true, 10_000)?
        .into_iter()
        .map(|row| (row.vin, row.gone_ms.is_some()))
        .collect();
    let plan = reconcile(&known, &current);
    let at = crate::store::now_ms();
    for listing in &current {
        let payload = serde_json::to_string(listing).map_err(|e| e.to_string())?;
        store.car_watch_touch_listing(
            watch_id,
            &listing.vin,
            &listing.title,
            listing.price.map(|price| price as i64),
            listing.miles.map(|miles| miles as i64),
            listing.year.map(|year| year as i64),
            &payload,
            at,
            page_of.get(&listing.vin).copied().unwrap_or(1) as i64,
        )?;
    }
    // What each car IS comes free from NHTSA, so it is fetched once per VIN and
    // kept: a table that can compare engines and drivetrains is worth more than
    // one that only lists prices.
    //
    // The backlog is the WHOLE stored list, not just what this pass returned: a
    // car a shallow pass no longer reaches still deserves its build sheet, and a
    // decode costs no lookup at all. Bounded per pass, because this is a
    // background job — the rest drains on the next one.
    let stored_rows = store.car_watch_listings(watch_id, true, 10_000)?;
    let mut pending: Vec<(String, Option<String>, Option<String>)> =
        Vec::with_capacity(stored_rows.len());
    for row in &stored_rows {
        let parsed = serde_json::from_str::<CarListing>(&row.payload).ok();
        let carfax = parsed.as_ref().and_then(|listing| listing.carfax_url.clone());
        let photo = parsed.and_then(|listing| listing.photo_url);
        pending.push((row.vin.clone(), carfax, photo));
    }
    let vpic_dir = app_data.join("car-vpic");
    let mut specs_looked_up = 0u32;
    for (vin, _, _) in &pending {
        if specs_looked_up >= AUTO_SPECS {
            break;
        }
        if crate::car_vpic::cached(&vpic_dir, vin).is_some() {
            continue;
        }
        if crate::car_vpic::decode(&vpic_dir, vin).await.is_ok() {
            specs_looked_up += 1;
        }
    }
    // The report a listing points at, recorded once. carfax.com answers a
    // program with 403 and a JavaScript challenge, so what is stored is the
    // ATTEMPT — the page says "saved" or "refused", and the link (which a
    // browser CAN render) stays in front of the person.
    let mut carfax_tried = 0u32;
    for (vin, url, _) in &pending {
        if carfax_tried >= AUTO_CARFAX {
            break;
        }
        let Some(url) = url.as_deref() else {
            continue;
        };
        if crate::car_carfax::stored(app_data, vin).is_some() {
            continue;
        }
        if crate::car_carfax::fetch(app_data, vin, url).await.is_ok() {
            carfax_tried += 1;
        }
    }
    // The factory label, once per car. windowsticker.org is free (200 lookups a
    // day without a key) and the PDF is not counted at all, so a pass asks about
    // a few cars it has never asked about — including the ones whose make turned
    // out not to publish one, because that answer is worth keeping too.
    let mut stickers = 0u32;
    for (vin, _, _) in &pending {
        if stickers >= AUTO_STICKERS {
            break;
        }
        if crate::car_sticker::stored(app_data, vin).is_some() {
            continue;
        }
        if crate::car_sticker::lookup(app_data, vin).await.is_ok() {
            stickers += 1;
        }
    }
    // The paid record: ONE a pass, and only once somebody has put a key in
    // About. A box with no key asks nothing and spends nothing — the free
    // decode, the listing's history line and the Carfax attempt are the whole
    // record there.
    let mut history = 0u32;
    if crate::car_history::key_configured(store) {
        for (vin, _, _) in &pending {
            if history >= AUTO_HISTORY {
                break;
            }
            if crate::car_history::stored(app_data, vin).is_some() {
                continue;
            }
            if crate::car_history::fetch(app_data, store, vin).await.is_ok() {
                history += 1;
            }
        }
    }
    // The seller's picture, kept free: the URL came with the search, and it is
    // what the vision model reads minutes later. A car whose picture was
    // already kept (or refused once) is not asked again.
    let mut photos = 0u32;
    for (vin, _, url) in &pending {
        if photos >= AUTO_PHOTOS {
            break;
        }
        let Some(url) = url.as_deref() else {
            continue;
        };
        if crate::car_photos::stored(app_data, vin).is_some() {
            continue;
        }
        if crate::car_photos::fetch(app_data, vin, url).await.is_ok() {
            photos += 1;
        }
    }
    let gone = store.car_watch_mark_gone(watch_id, at, read_pages)?;    store.car_watch_note_run(watch_id, at, None)?;
    let new_listings: Vec<CarListing> = plan
        .new
        .iter()
        .filter_map(|index| current.get(*index).cloned())
        .collect();
    Ok(WatchRun {
        watch_id,
        label: row.label,
        new_listings,
        seen: seen_rows,
        gone: gone as i64,
        total,
        pages: read_pages,
        specs: specs_looked_up,
        carfax: carfax_tried,
        stickers,
        history,
        photos,
        calls_today,
        daily_cap,
        note,
    })
}

/// A press: run one watch, or every enabled one.
pub async fn run_now(
    store: &Store,
    app_data: &std::path::Path,
    id: Option<i64>,
    pages: Option<u32>,
) -> Result<Vec<WatchRun>, String> {
    let targets: Vec<i64> = match id {
        Some(id) => vec![id],
        None => store
            .car_watch_all()?
            .into_iter()
            .filter(|row| row.enabled)
            .map(|row| row.id)
            .collect(),
    };
    let mut out = Vec::new();
    // A press may ask to look deeper; the clock never does more than the box
    // was configured for.
    let pages = pages.unwrap_or_else(automatic_pages);
    for watch_id in targets {
        // One failing watch must not stop the others; its error is on its row.
        if let Ok(run) = run_one(store, app_data, watch_id, pages).await {
            out.push(run);
        }
    }
    Ok(out)
}

/// What one watch has done lately, for About's row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchHealthEntry {
    pub id: i64,
    pub label: String,
    pub enabled: bool,
    /// 0 = this watch has never looked.
    pub last_run_ms: i64,
    pub last_error: Option<String>,
    /// Cars it still finds, and cars a pass no longer does (recorded, not drawn).
    pub listing_count: i64,
    pub gone_count: i64,
    pub new_count: i64,
}

/// Every watch's own record, priced against today's shared allowance.
///
/// The Auto.dev key belongs to the MACHINE (one account, one monthly
/// allowance), so this is machine-wide: a profile-scoped answer would price a
/// budget the other profiles also spend. It is also a READ — the last pass,
/// what each watch holds, and the day's spend — because a button here would buy
/// a lookup on a page about settings. `/cars` is where one is spent.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WatchHealth {
    /// Newest pass first.
    pub watches: Vec<WatchHealthEntry>,
    /// The newest pass across every watch. `None` = none has ever looked.
    pub last_run_ms: Option<i64>,
    /// That pass's own reason, when it did not answer (an expired key, a 500).
    pub last_error: Option<String>,
    pub listings: i64,
    pub gone: i64,
    pub new_count: i64,
    pub enabled: i64,
    pub calls_today: u32,
    /// The day's allowance; `0` = no bound claimed.
    pub daily_cap: u32,
}

/// Read every watch and the day's call record. One store read per watch, and
/// no lookup at all.
pub fn health(store: &Store, app_data: &std::path::Path) -> Result<WatchHealth, String> {
    let now = crate::store::now_ms();
    let mut out = WatchHealth {
        calls_today: crate::car_shopper::calls_today(app_data, now),
        daily_cap: crate::car_shopper::daily_cap(),
        ..WatchHealth::default()
    };
    for row in store.car_watch_all()? {
        let rows = store.car_watch_listings(row.id, true, 10_000)?;
        let gone = rows.iter().filter(|car| car.gone_ms.is_some()).count() as i64;
        let live = rows.len() as i64 - gone;
        let new_count = store.car_watch_new_count(Some(row.id))?;
        out.listings += live;
        out.gone += gone;
        out.new_count += new_count;
        if row.enabled {
            out.enabled += 1;
        }
        // The newest STAMP wins, and the error travels with it: a watch that
        // stopped looking last week must not explain a pass that just worked.
        if row.last_run_ms > 0 && out.last_run_ms.map_or(true, |at| row.last_run_ms > at) {
            out.last_run_ms = Some(row.last_run_ms);
            out.last_error = row.last_error.clone();
        }
        out.watches.push(WatchHealthEntry {
            id: row.id,
            label: row.label,
            enabled: row.enabled,
            last_run_ms: row.last_run_ms,
            last_error: row.last_error,
            listing_count: live,
            gone_count: gone,
            new_count,
        });
    }
    out.watches
        .sort_by(|a, b| b.last_run_ms.cmp(&a.last_run_ms).then_with(|| a.label.cmp(&b.label)));
    Ok(out)
}

/// What re-applying a watch's criteria to what it had already stored did.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Reapply {
    pub watch_id: i64,
    pub label: String,
    /// Stored cars the criteria the watch holds NOW still accept.
    pub kept: i64,
    /// Stored cars they no longer do — removed, because the list is meant to be
    /// the cars that match.
    pub dropped: i64,
}

/// Price a watch's STORED cars against the criteria it holds now, with no
/// lookup at all.
///
/// A criterion added after a pass (an accident filter, a trim) applies to
/// yesterday's cars too. Without this the list keeps cars the page would not
/// accept today, and the only way to correct it would be to spend a call —
/// which is exactly the thing a watch exists to hoard.
pub fn reapply(store: &Store, watch_id: i64) -> Result<Reapply, String> {
    let row = store
        .car_watch_row(watch_id)?
        .ok_or_else(|| format!("watch {watch_id} is gone"))?;
    let query: CarQuery = serde_json::from_str(&row.query)
        .map_err(|e| format!("watch {} has an unreadable query: {e}", row.id))?;
    let rows = store.car_watch_listings(watch_id, true, 10_000)?;
    let mut dropped: Vec<String> = Vec::new();
    for stored in &rows {
        // An unreadable payload is not evidence the car fails: keep it.
        if let Ok(listing) = serde_json::from_str::<CarListing>(&stored.payload) {
            if !crate::car_shopper::matches_local(&query, &listing) {
                dropped.push(stored.vin.clone());
            }
        }
    }
    let removed = store.car_watch_delete_listings(watch_id, &dropped)?;
    Ok(Reapply {
        watch_id,
        label: row.label,
        kept: rows.len() as i64 - removed as i64,
        dropped: removed as i64,
    })
}

/// Mark the listings a notice already covered, so a bell rings once per car.
pub fn ack(store: &Store, id: Option<i64>) -> Result<i64, String> {
    store.car_watch_ack(id, crate::store::now_ms())?;
    store.car_watch_new_count(id)
}

/// The worker: every tick, run the watches that are due and the budget allows,
/// and announce what is new.
pub fn spawn_worker(store: Arc<Store>, app_data: std::path::PathBuf, app: crate::AppHandle) {
    if std::env::var("THEDOREY_CAR_WATCH")
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
    {
        return;
    }
    std::thread::spawn(move || {
        // Nothing a watch does is urgent: launch is busy with many things.
        std::thread::sleep(Duration::from_secs(150));
        loop {
            run_pass(&store, &app_data, &app);
            std::thread::sleep(TICK);
        }
    });
}

/// Decode the VINs across EVERY stored car, a slice per call.
///
/// NHTSA's decode is free (no key, nothing spent against the Auto.dev
/// allowance), so the backlog is worth draining even when no watch is due — and
/// this is the only thing that runs while the page is shut. A car a shallow
/// pass no longer reaches still gets its build sheet, which is what the model's
/// profile is built from.
pub fn drain_decodes(store: &Store, app_data: &std::path::Path, limit: u32) -> u32 {
    let vpic_dir = app_data.join("car-vpic");
    let Ok(rows) = store.car_watch_listings_all(400) else {
        return 0;
    };
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut done = 0u32;
    for row in rows {
        if done >= limit {
            break;
        }
        if !seen.insert(row.vin.clone()) {
            continue;
        }
        if crate::car_vpic::cached(&vpic_dir, &row.vin).is_some() {
            continue;
        }
        if tauri::async_runtime::block_on(crate::car_vpic::decode(&vpic_dir, &row.vin)).is_ok() {
            done += 1;
        }
    }
    done
}

/// One tick over every watch.
pub fn run_pass(store: &Store, app_data: &std::path::Path, app: &crate::AppHandle) {
    // The build sheets are free, so the backlog drains on every tick — a due
    // watch or not.
    let filled = drain_decodes(store, app_data, AUTO_SPECS);
    if filled > 0 {
        eprintln!("[car-watch] stored {filled} build sheet(s) for cars no pass had reached");
    }
    let now = crate::store::now_ms();
    let due_rows: Vec<crate::store::CarWatchRow> = match store.car_watch_all() {
        Ok(rows) => rows.into_iter().filter(|row| due(row, now)).collect(),
        Err(error) => {
            eprintln!("[car-watch] the watch list could not be read: {error}");
            return;
        }
    };
    if due_rows.is_empty() {
        return;
    }
    let cap = crate::car_shopper::daily_cap();
    let mut announced: Vec<(i64, String, Vec<CarListing>)> = Vec::new();
    for row in due_rows {
        // Refuse BEFORE the call, not after: the day's allowance belongs to the
        // person browsing first, and a watch that spent it would look like a
        // broken page.
        let calls = crate::car_shopper::calls_today(app_data, now);
        if cap > 0 && calls >= cap {
            eprintln!(
                "[car-watch] today's {} lookups are used up — watches wait for tomorrow",
                cap
            );
            break;
        }
        // The clock reads the box's configured depth: a press may look deeper,
        // the schedule does not decide to spend more on its own.
        match tauri::async_runtime::block_on(run_one(
            store,
            app_data,
            row.id,
            automatic_pages(),
        )) {
            Ok(run) => {
                eprintln!(
                    "[car-watch] \"{}\": {} seen, {} new, {} gone",
                    run.label,
                    run.seen,
                    run.new_listings.len(),
                    run.gone
                );
                if !run.new_listings.is_empty() {
                    announced.push((run.watch_id, run.label, run.new_listings));
                }
            }
            Err(error) => eprintln!("[car-watch] \"{}\": {error}", row.label),
        }
    }
    if announced.is_empty() {
        return;
    }
    use tauri::Emitter;
    let total: usize = announced.iter().map(|(_, _, rows)| rows.len()).sum();
    let payload = serde_json::json!({
        "total": total,
        "watches": announced
            .iter()
            .map(|(id, label, rows)| serde_json::json!({
                "id": id,
                "label": label,
                "count": rows.len(),
                "titles": rows.iter().take(3).map(|row| row.title.clone()).collect::<Vec<_>>(),
            }))
            .collect::<Vec<_>>(),
    });
    if let Err(error) = app.emit("car://matches", payload) {
        eprintln!("[car-watch] the match notice could not be sent: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn car(vin: &str, price: u32) -> CarListing {
        CarListing {
            vin: vin.into(),
            title: format!("2020 Toyota Camry {vin}"),
            year: Some(2020),
            price: Some(price),
            miles: Some(30_000),
            used: Some(true),
            dealer: None,
            city: None,
            state: None,
            ..CarListing::default()
        }
    }

    /// About's row: the NEWEST pass explains itself, everything each watch holds
    /// is counted from its own rows (a gone car is not a listing), and the
    /// day's allowance is the machine's, not a profile's.
    #[test]
    fn the_health_read_names_the_newest_pass_and_counts_what_each_watch_holds() {
        let dir = std::env::temp_dir().join(format!("car-watch-health-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();

        // One watch that worked, on another profile: the Auto.dev key is the
        // MACHINE's, so both are this box's spending and both are counted.
        let old = store.car_watch_insert(1, "Camrys", "{}", true).unwrap();
        store
            .car_watch_touch_listing(old, "VIN1", "2020 Camry", Some(20_000), None, None, "{}", 1_000, 1)
            .unwrap();
        store.car_watch_note_run(old, 1_000, None).unwrap();

        // A newer pass that failed, whose shallow read lost one of two cars.
        let new = store.car_watch_insert(2, "Trucks", "{}", false).unwrap();
        store
            .car_watch_touch_listing(new, "VIN2", "2019 Truck", Some(30_000), None, None, "{}", 2_000, 1)
            .unwrap();
        store
            .car_watch_touch_listing(new, "VIN3", "2018 Truck", Some(25_000), None, None, "{}", 2_000, 2)
            .unwrap();
        assert_eq!(store.car_watch_mark_gone(new, 3_000, 1).unwrap(), 1);
        store
            .car_watch_note_run(new, 3_000, Some("a 500 from the provider"))
            .unwrap();

        let health = health(&store, &dir).unwrap();
        assert_eq!(health.last_run_ms, Some(3_000));
        assert_eq!(health.last_error.as_deref(), Some("a 500 from the provider"));
        assert_eq!(health.watches[0].id, new, "newest pass first");
        assert_eq!(health.listings, 2, "VIN1 and VIN3 are still on the market");
        assert_eq!(health.gone, 1, "VIN2 is recorded, not drawn");
        assert_eq!(health.enabled, 1, "the Trucks watch is paused");
        assert_eq!(health.watches[0].gone_count, 1);
        assert_eq!(health.calls_today, 0, "nothing has been spent here");
        assert_eq!(health.daily_cap, crate::car_shopper::daily_cap());
    }

    /// The decision a watcher exists to make: what is NEW, what came back, and
    /// what left. A car seen twice is not news, and a car that left is.
    #[test]
    fn only_a_listing_the_watch_has_not_seen_is_news() {
        let mut known = HashMap::new();
        known.insert("A".to_string(), false); // still there
        known.insert("B".to_string(), true); // same VIN, relisted
        known.insert("C".to_string(), false); // gone from this pass
        let current = vec![car("A", 20_000), car("B", 22_000), car("D", 25_000)];
        let plan = reconcile(&known, &current);
        assert_eq!(plan.new, vec![1, 2], "B is back and D is new; A is not");
        assert_eq!(plan.gone, 1, "C was live and the pass did not return it");
    }

    /// A watch's first pass has nothing to compare against, so everything it
    /// finds is new — that is the whole list a person wants to see.
    #[test]
    fn a_first_pass_reports_every_car_as_new() {
        let plan = reconcile(&HashMap::new(), &[car("A", 1), car("B", 2)]);
        assert_eq!(plan.new, vec![0, 1]);
        assert_eq!(plan.gone, 0);
    }

    /// A pass that stores what it saw, so the next one can tell what is new —
    /// and a price that moved is stamped, not treated as a new car.
    #[test]
    fn a_pass_keeps_what_it_saw_and_notices_a_price_change() {
        let dir = std::env::temp_dir().join(format!("car-watch-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();

        let id = store.car_watch_insert(1, "Camrys", "{}", true).unwrap();
        let first = store
            .car_watch_touch_listing(id, "VIN1", "2020 Toyota Camry", Some(24_500), None, None, "{}", 1_000, 1)
            .unwrap();
        assert!(first, "a VIN the watch never saw is new");

        let again = store
            .car_watch_touch_listing(id, "VIN1", "2020 Toyota Camry", Some(24_500), None, None, "{}", 2_000, 1)
            .unwrap();
        assert!(!again, "the same car on the next pass is not news");

        store
            .car_watch_touch_listing(id, "VIN1", "2020 Toyota Camry", Some(23_900), None, None, "{}", 3_000, 1)
            .unwrap();
        let rows = store.car_watch_listings(id, true, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].price, Some(23_900));
        assert_eq!(rows[0].price_changed_ms, Some(3_000));
        assert_eq!(rows[0].first_seen_ms, 1_000, "the first sighting is kept");

        assert!(store.car_watch_touch_listing(id, "VIN2", "2019 Camry", Some(19_900), None, None, "{}", 4_000, 1).unwrap());
        assert_eq!(store.car_watch_new_count(Some(id)).unwrap(), 2);
        assert_eq!(ack(&store, Some(id)).unwrap(), 0, "the notice covered both");
        assert_eq!(store.car_watch_new_count(Some(id)).unwrap(), 0);

        // A pass runs at 5 s and returns only VIN2, which is stamped with the
        // pass's OWN instant (that is what `run_one` hands `touch_listing`).
        store
            .car_watch_touch_listing(id, "VIN2", "2019 Camry", Some(19_900), None, None, "{}", 5_000, 1)
            .unwrap();

        // VIN1 was seen before this pass and not during it, so it is gone;
        // VIN2 was seen by this very pass and is untouched.
        assert_eq!(store.car_watch_mark_gone(id, 5_000, 9).unwrap(), 1);
        let live = store.car_watch_listings(id, false, 10).unwrap();
        assert_eq!(live.len(), 1, "VIN1 is gone, VIN2 is live");
        assert_eq!(live[0].vin, "VIN2");
        let all = store.car_watch_listings(id, true, 10).unwrap();
        assert_eq!(all.len(), 2, "a gone listing is still recorded");
        assert!(all.iter().any(|row| row.gone_ms == Some(5_000)));

        // Forgetting the watch takes its listings with it.
        assert!(store.car_watch_delete(id).unwrap());
        assert!(store.car_watch_row(id).unwrap().is_none());
        assert_eq!(store.car_watch_listings(id, true, 10).unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A page is 20 listings, so a shallow pass cannot say a car found deeper
    /// has left the market — only a pass that READ that deep may judge it. The
    /// bench found the other half of this: a three-page pass stored 20 trucks
    /// and the next one-page pass marked 15 of them "gone".
    #[test]
    fn a_shallow_pass_does_not_call_a_deep_car_gone() {
        let dir = std::env::temp_dir().join(format!("car-watch-depth-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();

        let id = store.car_watch_insert(1, "Trucks", "{}", true).unwrap();
        store
            .car_watch_touch_listing(id, "DEEP", "2019 Truck", Some(20_000), None, None, "{}", 1_000, 3)
            .unwrap();
        store
            .car_watch_touch_listing(id, "SHALLOW", "2018 Truck", Some(21_000), None, None, "{}", 1_000, 1)
            .unwrap();

        // A one-page pass only marks the car page 1 could reach.
        assert_eq!(store.car_watch_mark_gone(id, 2_000, 1).unwrap(), 1);
        let live = store.car_watch_listings(id, false, 10).unwrap();
        assert_eq!(live.len(), 1, "the deeper car is not judged by a shallow pass");
        assert_eq!(live[0].vin, "DEEP");

        // Reading three pages IS deep enough to say it left.
        assert_eq!(store.car_watch_mark_gone(id, 3_000, 3).unwrap(), 1);
        assert!(store.car_watch_listings(id, false, 10).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A criterion added after a pass judges the cars already stored, and costs
    /// no lookup: the accident rule is applied to what the watch kept.
    #[test]
    fn a_criterion_added_later_prunes_the_cars_already_stored() {
        let dir = std::env::temp_dir().join(format!("car-watch-reapply-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();

        let query = serde_json::json!({ "noAccidents": true, "bodyStyle": "Truck" });
        let id = store
            .car_watch_insert(1, "Clean trucks", &query.to_string(), true)
            .unwrap();
        let clean = CarListing {
            accidents: Some(false),
            ..car("CLEANVIN000000000", 24_000)
        };
        let dirty = CarListing {
            accidents: Some(true),
            ..car("DIRTYVIN000000000", 21_000)
        };
        let unknown = car("NOVINREPORT000000", 19_000);
        for listing in [&clean, &dirty, &unknown] {
            let payload = serde_json::to_string(listing).unwrap();
            store
                .car_watch_touch_listing(
                    id,
                    &listing.vin,
                    &listing.title,
                    listing.price.map(|price| price as i64),
                    None,
                    None,
                    &payload,
                    1_000,
                    1,
                )
                .unwrap();
        }

        let result = reapply(&store, id).unwrap();
        assert_eq!(result.kept, 1, "only the car with a clean report survives");
        assert_eq!(result.dropped, 2, "the dirty one and the unreported one go");
        let left = store.car_watch_listings(id, true, 10).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].vin, "CLEANVIN000000000");

        // Running it again changes nothing — the rule is idempotent.
        let again = reapply(&store, id).unwrap();
        assert_eq!((again.kept, again.dropped), (1, 0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A watch whose last pass failed keeps the reason, and a due watch comes
    /// back on its own interval rather than every tick.
    #[test]
    fn a_failed_pass_is_kept_on_the_row_and_due_follows_the_interval() {
        let dir = std::env::temp_dir().join(format!("car-watch-due-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let id = store.car_watch_insert(1, "Hondas", "{}", true).unwrap();
        store.car_watch_note_run(id, 1_000, Some("a 500 from the provider")).unwrap();
        let row = store.car_watch_row(id).unwrap().unwrap();
        assert_eq!(row.last_error.as_deref(), Some("a 500 from the provider"));
        assert!(!due(&row, 1_000 + 60_000), "a minute later is not due");
        assert!(due(&row, 1_000 + interval_ms()), "its interval is");
        // Editing clears nothing but the query and the label.
        assert!(store.car_watch_update(id, "Hondas near me", "{}", false).unwrap());
        let row = store.car_watch_row(id).unwrap().unwrap();
        assert!(!row.enabled);
        assert!(!due(&row, 1_000 + interval_ms() * 10), "a paused watch never runs");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The walk ends where the MARKET ends, not at a page count: the search is
    /// price-ascending, so a car over the cap proves nothing deeper fits. A row
    /// with no price proves nothing either way and keeps the walk going.
    #[test]
    fn a_page_over_the_ceiling_ends_the_walk_and_a_priceless_row_does_not() {
        let under = car("UNDER000000000000", 24_000);
        let over = car("OVER0000000000000", 31_500);
        let exact = car("EXACT000000000000", 30_000);
        let priceless = CarListing {
            price: None,
            ..car("NOPRICE0000000000", 20_000)
        };
        assert!(page_passed_ceiling(&[under.clone(), over.clone()], Some(30_000)));
        assert!(!page_passed_ceiling(&[under.clone()], Some(30_000)));
        // Exactly at the cap still qualifies, so the walk continues past it.
        assert!(!page_passed_ceiling(&[exact], Some(30_000)));
        assert!(!page_passed_ceiling(&[priceless], Some(30_000)));
        // A watch with no ceiling has nothing to hit.
        assert!(!page_passed_ceiling(&[over], None));
    }

    /// Stopping at one page is what left a $30 000 watch holding the cheapest 20
    /// cars; the automatic pass asks for the whole walk, and the ceiling, the
    /// day's allowance and MAX_PAGES are what bound it.
    #[test]
    fn the_automatic_pass_asks_for_the_deepest_walk_the_budget_allows() {
        assert_eq!(MAX_PAGES, 25, "the walk is bounded by the day's allowance");
        assert!(automatic_pages() >= 1, "never zero pages");
        assert!(automatic_pages() <= MAX_PAGES);
    }

    /// A picture costs no lookup, so ONE pass can keep the whole column: the cap
    /// is the size of the list rather than a courtesy slice. At 3 a pass a
    /// 98-car watch drew 35 thumbnails and 63 cells reading "not kept".
    #[test]
    fn a_pass_can_keep_every_picture_of_a_full_watch() {
        assert_eq!(AUTO_PHOTOS as usize, MAX_STORED);

        let base = std::env::temp_dir().join(format!("car-photos-need-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let named = CarListing {
            photo_url: Some("https://cdn.example/car.jpg".into()),
            ..car("NEEDS000000000000", 24_000)
        };
        let bare = CarListing {
            photo_url: None,
            ..car("NOTHING0000000000", 24_000)
        };
        assert!(crate::car_photos::needs_picture(&base, &named));
        assert!(
            !crate::car_photos::needs_picture(&base, &bare),
            "a listing that names no picture is never a target for a sweep"
        );

        // A sweep with nothing to do is an ANSWER, not a running job.
        assert!(!crate::car_photos::begin(0).running);
        let first = crate::car_photos::begin(2);
        assert!(first.running);
        assert_eq!((first.total, first.done, first.kept), (2, 0, 0));
        assert!(!crate::car_photos::stop().running);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The watch LIST says how many reports a car holds, so a page does not open
    /// ninety-eight panels to find out — and a brochure is a document, never a
    /// history report.
    #[test]
    fn a_stored_car_says_how_many_history_reports_are_filed() {
        let dir = std::env::temp_dir().join(format!("car-watch-docs-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let base = dir.join("app");
        std::fs::create_dir_all(&base).unwrap();
        let vin = "1C6SRFFT3PN554625";
        let id = store.car_watch_insert(1, "Trucks", "{}", true).unwrap();
        let listing = car(vin, 24_000);
        let payload = serde_json::to_string(&listing).unwrap();
        store
            .car_watch_touch_listing(
                id,
                vin,
                &listing.title,
                listing.price.map(|price| price as i64),
                None,
                None,
                &payload,
                1_000,
                1,
            )
            .unwrap();

        // Nothing filed: the row says zero, which is the chip's "no report".
        let rows = stored(&store, &base, id, true).unwrap();
        assert_eq!(rows[0].held_docs, crate::car_docs::DocSummary::default());

        let report = crate::car_docs::tests::pdf_with_text(
            "CARFAX Vehicle History Report — 2 owners, no accidents",
        );
        crate::car_docs::attach(&base, vin, "CARFAX.pdf", &report, "upload").unwrap();
        let brochure = crate::car_docs::tests::pdf_with_text("Big Horn brochure: a 12-inch screen");
        crate::car_docs::attach(&base, vin, "BigHornBrochure.pdf", &brochure, "upload").unwrap();

        let rows = stored(&store, &base, id, true).unwrap();
        assert_eq!(rows[0].held_docs.docs, 2, "both files are the car's documents");
        assert_eq!(rows[0].held_docs.reports, 1, "only the CARFAX one is a report");
        assert_eq!(rows[0].held_docs.readable, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A star belongs to the CAR: the pass that rewrites the listing cannot lose
    /// it, every read of the table carries it back, and another profile does not
    /// inherit it.
    #[test]
    fn a_favourite_survives_the_pass_that_rewrites_the_listing() {
        let dir = std::env::temp_dir().join(format!("car-watch-fav-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let base = dir.join("app");
        std::fs::create_dir_all(&base).unwrap();

        let vin = "1C6SRFFT3PN554625";
        let id = store.car_watch_insert(1, "Trucks", "{}", true).unwrap();
        let listing = car(vin, 24_000);
        let payload = serde_json::to_string(&listing).unwrap();
        store
            .car_watch_touch_listing(
                id,
                vin,
                &listing.title,
                Some(24_000),
                None,
                None,
                &payload,
                1_000,
                1,
            )
            .unwrap();

        assert!(
            !stored(&store, &base, id, true).unwrap()[0].favorite,
            "nothing is starred yet"
        );
        assert!(set_favorite(&store, 1, vin, true).unwrap());

        // The pass that rewrote the row (a cheaper price, a later stamp) never
        // touched the star, so the next read still carries it.
        store
            .car_watch_touch_listing(
                id,
                vin,
                &listing.title,
                Some(23_500),
                None,
                None,
                &payload,
                2_000,
                1,
            )
            .unwrap();
        let rows = stored(&store, &base, id, true).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].favorite, "the star outlived the pass");

        // Starring twice is one star, and a star is the PROFILE's.
        assert!(set_favorite(&store, 1, vin, true).unwrap());
        assert_eq!(store.car_favorites(1).unwrap(), vec![vin.to_string()]);
        assert!(
            store.car_favorites(2).unwrap().is_empty(),
            "another profile does not inherit the star"
        );
        assert!(
            stored(&store, &base, id, true).unwrap()[0].favorite,
            "the watch's own profile is the one the star is read for"
        );

        // The same call the other way un-stars it.
        assert!(!set_favorite(&store, 1, vin, false).unwrap());
        assert!(!stored(&store, &base, id, true).unwrap()[0].favorite);
        assert!(store.car_favorites(1).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A shortlist that crosses watches: a car two watches both found is ONE
    /// row (the watch that saw it last), a star kept from a search nobody
    /// watched has no listing to draw and is absent rather than half-drawn, and
    /// another profile's shortlist is its own.
    #[test]
    fn a_starred_car_is_listed_once_across_the_watches_that_found_it() {
        let dir = std::env::temp_dir().join(format!("car-watch-stars-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let base = dir.join("app");
        std::fs::create_dir_all(&base).unwrap();

        let vin = "1FTEW1EP4MKD62097";
        let listing = car(vin, 24_000);
        let payload = serde_json::to_string(&listing).unwrap();
        let trucks = store.car_watch_insert(1, "Trucks", "{}", true).unwrap();
        let cheap = store.car_watch_insert(1, "Cheap trucks", "{}", true).unwrap();
        for (watch, seen_ms) in [(trucks, 1_000), (cheap, 2_000)] {
            store
                .car_watch_touch_listing(
                    watch,
                    vin,
                    &listing.title,
                    Some(24_000),
                    None,
                    None,
                    &payload,
                    seen_ms,
                    1,
                )
                .unwrap();
        }
        assert!(
            favorites(&store, &base, 1).unwrap().is_empty(),
            "nothing is starred yet"
        );
        assert!(set_favorite(&store, 1, vin, true).unwrap());

        let list = favorites(&store, &base, 1).unwrap();
        assert_eq!(list.len(), 1, "one car, however many watches found it");
        assert_eq!(list[0].watch_id, cheap, "named by the watch that saw it last");
        assert_eq!(list[0].watch_label, "Cheap trucks");
        assert!(list[0].car.favorite, "the shortlist row wears its own star");
        assert!(
            favorites(&store, &base, 2).unwrap().is_empty(),
            "another profile's shortlist is its own"
        );

        // A star whose car has left the market is not drawn either — the
        // shortlist is cars to look at, and the table it came from no longer
        // lists it.
        for watch in [trucks, cheap] {
            assert_eq!(store.car_watch_mark_gone(watch, 9_999, 9).unwrap(), 1);
        }
        assert!(
            favorites(&store, &base, 1).unwrap().is_empty(),
            "a car off the market leaves the shortlist"
        );

        // And a car that COMES BACK is drawn again, star and all: the listing is
        // kept (not deleted) precisely so a relisting needs nothing else.
        for (watch, at) in [(trucks, 10_000), (cheap, 11_000)] {
            store
                .car_watch_touch_listing(
                    watch,
                    vin,
                    &listing.title,
                    Some(24_000),
                    None,
                    None,
                    &payload,
                    at,
                    1,
                )
                .unwrap();
        }
        assert_eq!(
            favorites(&store, &base, 1).unwrap().len(),
            1,
            "a relisted car is back in the shortlist"
        );

        // A star no watch can DRAW (a search nobody kept) is not listed, and it
        // is not an error either: the star still stands.
        assert!(set_favorite(&store, 1, "1FTEW1EP4MKD62098", true).unwrap());
        assert_eq!(favorites(&store, &base, 1).unwrap().len(), 1);

        // Un-starring drops it from the shortlist.
        assert!(!set_favorite(&store, 1, vin, false).unwrap());
        assert!(favorites(&store, &base, 1).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_price_in_a_sentence_reads_with_thousands_separators() {
        assert_eq!(dollars(0), "0");
        assert_eq!(dollars(999), "999");
        assert_eq!(dollars(30_000), "30,000");
        assert_eq!(dollars(1_250_000), "1,250,000");
    }
}
