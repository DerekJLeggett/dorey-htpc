//! The grocery history this box keeps itself, and the deal watch built on it.
//!
//! Kroger's public API cannot read a cart or an order, so a purchase history is
//! something this app has to OWN: every add it makes is written here, and a
//! person can paste a receipt export for the years before the app existed. The
//! watch is then the obvious use of it — products bought more than once,
//! priced AT THE STORE THAT SOLD THEM, reported when the shelf beats what was
//! paid.
//!
//! Two deliberate limits. The price stored is the SHELF price at the moment of
//! the add (a loyalty price or a clipped coupon resolves at checkout, which this
//! app never sees), so a history row says "what the shelf said", not "what the
//! receipt said" — an import is where real receipts go. And the watch never
//! guesses: a product the shelf search does not return by UPC is reported
//! unpriced, because a similarly-named row is a different product.

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::store::Store;

/// How many lines one import will take, so a pasted megabyte cannot wedge the
/// shell. A bigger file is two imports.
pub const MAX_IMPORT_LINES: usize = 5_000;
/// A product has to be bought this many times to be worth watching.
pub const MIN_TIMES: u32 = 2;
/// One deal check prices at most this many products (each is a network call).
pub const DEAL_LIMIT: usize = 12;
/// How many history rows the page reads at once.
pub const LIST_LIMIT: usize = 400;
/// Two prices within half a cent are the same price.
const PRICE_EPSILON: f64 = 0.005;
/// How many priced purchases a product's trend keeps (the newest ones).
const TREND_POINTS: usize = 24;
/// An announced offer is remembered this long, then it may ring again.
const ALERT_TTL_MS: i64 = 30 * 86_400_000;
/// How many announcements the record keeps.
const ALERT_KEEP: usize = 300;

/// The snapshot the page hands the shell when it adds a row to a cart — the
/// only moment the shelf price is known.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PurchaseInput {
    pub description: String,
    pub brand: Option<String>,
    pub size: Option<String>,
    /// The shelf price when it was added: the promo if there was one, else the
    /// regular price. NEVER a receipt total.
    pub price: Option<f64>,
    pub regular: Option<f64>,
    pub promo: Option<f64>,
    pub store_name: Option<String>,
}

/// One history row: an add this app made, or a line from an export.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroceryPurchase {
    pub id: i64,
    pub upc: String,
    pub description: String,
    pub brand: Option<String>,
    pub size: Option<String>,
    pub price: Option<f64>,
    pub regular: Option<f64>,
    pub promo: Option<f64>,
    pub location_id: String,
    pub store_name: Option<String>,
    pub quantity: u32,
    /// `app` for what this app added, `import` for a pasted receipt line.
    pub source: String,
    pub at_ms: i64,
}

/// One priced purchase of a product, for the trend its card draws.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PricePoint {
    pub at_ms: i64,
    pub price: f64,
}

/// A product the history says is bought repeatedly.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrequentItem {
    pub upc: String,
    pub description: String,
    pub brand: Option<String>,
    pub size: Option<String>,
    /// How many separate purchases — not how many units.
    pub times: u32,
    pub quantity: u32,
    /// What was paid the LAST time (the newest row's shelf price).
    pub last_paid: Option<f64>,
    pub last_ms: i64,
    /// The store that sold it last, which is where a comparison is honest.
    pub store: String,
    pub store_name: Option<String>,
    /// Every PRICED purchase, OLDEST first, so a trend reads left to right.
    pub points: Vec<PricePoint>,
    /// The cheapest and dearest this box has paid — `None` when no row carried
    /// a price, which is a different answer from "free".
    pub lowest: Option<f64>,
    pub highest: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroceryPurchaseList {
    pub rows: Vec<GroceryPurchase>,
    pub frequent: Vec<FrequentItem>,
    pub total: usize,
    /// Rows that still read as a CODE or a column label rather than a product —
    /// the standing size of the repair queue, not the last pass's slice of it.
    pub unnamed: usize,
    /// Rows that name no STORE, so a shelf check can never price them: a receipt
    /// prints the shop's name, not Kroger's `locationId`. `adopt_store` is the
    /// one press that fixes it.
    pub unassigned: usize,
}

/// What stamping the storeless rows did.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreAdopt {
    /// Rows that gained a store in this press — 0 means every row already had one.
    pub stamped: usize,
    pub total: usize,
    pub location_id: String,
    pub store_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: usize,
    pub skipped: Vec<String>,
}

/// One watched product as the shelf answers it today.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DealItem {
    pub upc: String,
    pub description: String,
    pub brand: Option<String>,
    pub size: Option<String>,
    pub times_bought: u32,
    pub last_paid: Option<f64>,
    pub last_ms: i64,
    pub store: String,
    /// The store that sold it, named — an add from this row records it.
    pub store_name: Option<String>,
    /// The shelf's own picture, from the row this product was matched to.
    /// Null on one that could not be priced: a substitute's photograph beside
    /// this name would be a different product's face.
    pub image: Option<String>,
    pub current: Option<f64>,
    pub regular: Option<f64>,
    pub promo: Option<f64>,
    pub on_deal: bool,
    /// What the shelf beats the last price paid by, when it does.
    pub saved: Option<f64>,
    /// Why this one could not be priced — never a substitute product.
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DealWatch {
    pub items: Vec<DealItem>,
    pub checked: u32,
    pub on_deal: u32,
    pub store: Option<String>,
    pub note: Option<String>,
    pub at_ms: i64,
}

/// A UPC as this box compares them: digits when it looks like one, the raw
/// value otherwise (an import may name a store-specific id).
pub fn normalize_upc(raw: &str) -> String {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() >= 8 {
        digits
    } else {
        raw.trim().to_string()
    }
}

/// Padded and unpadded forms of one UPC are the same product: Kroger answers
/// 13 digits where an export carries 12.
fn upc_key(raw: &str) -> String {
    let normalized = normalize_upc(raw);
    let trimmed = normalized.trim_start_matches('0');
    if trimmed.is_empty() {
        normalized
    } else {
        trimmed.to_string()
    }
}

fn clean(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// The row an add writes. `upc` and `location_id` come from the cart call; the
/// rest is the page's snapshot of the shelf row it just added.
pub fn purchase_from(
    upc: &str,
    input: &PurchaseInput,
    location_id: &str,
    quantity: u32,
    at_ms: i64,
) -> GroceryPurchase {
    let upc = normalize_upc(upc);
    let description = clean(Some(&input.description))
        .unwrap_or_else(|| format!("item {upc}"));
    GroceryPurchase {
        id: 0,
        upc,
        description,
        brand: clean(input.brand.as_deref()),
        size: clean(input.size.as_deref()),
        price: input.price.or(input.promo).or(input.regular),
        regular: input.regular,
        promo: input.promo,
        location_id: location_id.trim().to_string(),
        store_name: clean(input.store_name.as_deref()),
        quantity: quantity.max(1),
        source: "app".to_string(),
        at_ms,
    }
}

pub fn record(store: &Store, profile_id: i64, row: &GroceryPurchase) -> Result<i64, String> {
    store.grocery_purchase_add(profile_id, row)
}

/// The page's whole read: the newest rows AND the rollup it draws, from one
/// call, so the card cannot disagree with the list behind it.
pub fn purchases(
    store: &Store,
    profile_id: i64,
    limit: usize,
) -> Result<GroceryPurchaseList, String> {
    let mut list = purchases_matching(store, profile_id, None, limit)?;
    // `total` is the WHOLE history, not the page that was read: the card says
    // "N of M purchases" and M is the table.
    list.total = store.grocery_purchase_count(profile_id)?;
    Ok(list)
}

/// The same read narrowed by a word — what a spoken question or the assistant's
/// `grocery_history` tool asks for. The rollup is over the MATCHES, so a search
/// for "milk" answers how often milk was bought and never how often bread was.
pub fn purchases_matching(
    store: &Store,
    profile_id: i64,
    term: Option<&str>,
    limit: usize,
) -> Result<GroceryPurchaseList, String> {
    let rows = store.grocery_purchases(profile_id, LIST_LIMIT)?;
    let needle = term
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty());
    let matched: Vec<GroceryPurchase> = match needle {
        None => rows,
        Some(needle) => rows
            .into_iter()
            .filter(|row| {
                row.description.to_lowercase().contains(&needle)
                    || row
                        .brand
                        .as_deref()
                        .map(|brand| brand.to_lowercase().contains(&needle))
                        .unwrap_or(false)
                    || row.upc.contains(&needle)
            })
            .collect(),
    };
    let total = matched.len();
    let unnamed = unnamed_count(&matched);
    let unassigned = storeless_count(&matched);
    let frequent = rollup(&matched, MIN_TIMES, DEAL_LIMIT);
    let rows = matched
        .into_iter()
        .take(limit.clamp(1, LIST_LIMIT))
        .collect();
    Ok(GroceryPurchaseList {
        rows,
        frequent,
        total,
        unnamed,
        unassigned,
    })
}

/// How much of this history still cannot be priced by a deal check.
///
/// A receipt prints the item and then its UPC on the NEXT line, so an import
/// made before the parser knew that filed purchases called `UPC` (and one line
/// that was never a purchase at all, the store's phone number).
/// `repair_names` fixes them by asking the shelf what each code is; this is the
/// STANDING size of that queue, because a repair report only counts the twenty
/// codes one press was allowed to ask about and the page needs a number it can
/// draw without pressing anything.
fn unnamed_count(rows: &[GroceryPurchase]) -> usize {
    rows.iter()
        .filter(|row| is_unnamed_description(&row.description))
        .count()
}

/// How many rows name no store. A receipt prints the shop's NAME, so an import
/// files rows with an empty `location_id` — and a price exists only at one, so
/// neither the page's check nor the background pass can price them.
fn storeless_count(rows: &[GroceryPurchase]) -> usize {
    rows.iter()
        .filter(|row| row.location_id.trim().is_empty())
        .count()
}

/// The store this history names most often.
///
/// Rows arrive NEWEST first, so a tie goes to the newest sighting — the shelf
/// the person last shopped at. `None` when no row names one, which is a
/// different answer from "the first row's empty id".
fn home_store(rows: &[GroceryPurchase]) -> Option<String> {
    let mut best: Option<(String, usize)> = None;
    for row in rows {
        let store = row.location_id.trim();
        if store.is_empty() {
            continue;
        }
        let seen = rows
            .iter()
            .filter(|other| other.location_id.trim() == store)
            .count();
        if best.as_ref().map(|(_, count)| seen > *count).unwrap_or(true) {
            best = Some((store.to_string(), seen));
        }
    }
    best.map(|(store, _)| store)
}

/// Give the rows that name no store the one a person picked.
///
/// The ONE place a store is written onto a row it did not come from, and it is
/// a press for exactly that reason: which shop these were bought at is the
/// person's to say. Once stamped, both the page's check and the background pass
/// can price them.
pub fn adopt_store(
    store: &Store,
    profile_id: i64,
    location_id: &str,
    store_name: Option<&str>,
) -> Result<StoreAdopt, String> {
    let location = location_id.trim();
    if location.is_empty() {
        return Err(
            "Pick a store first — a row is stamped with a locationId, and without one there is \
             still no shelf to price it at."
                .to_string(),
        );
    }
    let name = clean(store_name);
    let stamped = store.grocery_purchase_set_store(profile_id, location, name.as_deref())?;
    Ok(StoreAdopt {
        stamped,
        total: store.grocery_purchase_count(profile_id)?,
        location_id: location.to_string(),
        store_name: name,
    })
}

/// A description that cannot name a product: a column header, the store's phone
/// line, or too few letters to be a word at all.
///
/// Deliberately NOT `usable_name`'s full test: that one also refuses a run of
/// three digits, which it must when it is about to WRITE a name, while
/// `Vitamin D3 1000 IU` is a perfectly good name to count as one.
fn is_unnamed_description(text: &str) -> bool {
    let name = text.trim();
    is_junk_description(name) || name.chars().filter(|c| c.is_alphabetic()).count() < 4
}

/// Group the history into the products bought more than once. Rows arrive
/// NEWEST FIRST, which is what makes "the first sighting owns the price and the
/// store" true without a second sort.
pub fn rollup(rows: &[GroceryPurchase], min_times: u32, limit: usize) -> Vec<FrequentItem> {
    let mut out: Vec<FrequentItem> = Vec::new();
    for row in rows {
        if row.upc.trim().is_empty() {
            continue;
        }
        let key = upc_key(&row.upc);
        match out.iter_mut().find(|item| upc_key(&item.upc) == key) {
            Some(item) => {
                item.times += 1;
                item.quantity += row.quantity.max(1);
                // A purchase with no price is a purchase, not a zero: only a
                // priced row becomes a point on the trend.
                if let Some(price) = row.price {
                    item.points.push(PricePoint {
                        at_ms: row.at_ms,
                        price,
                    });
                }
            }
            None => out.push(FrequentItem {
                upc: normalize_upc(&row.upc),
                description: row.description.clone(),
                brand: row.brand.clone(),
                size: row.size.clone(),
                times: 1,
                quantity: row.quantity.max(1),
                last_paid: row.price,
                last_ms: row.at_ms,
                store: row.location_id.clone(),
                store_name: row.store_name.clone(),
                points: row
                    .price
                    .map(|price| PricePoint {
                        at_ms: row.at_ms,
                        price,
                    })
                    .into_iter()
                    .collect(),
                lowest: None,
                highest: None,
            }),
        }
    }
    for item in out.iter_mut() {
        // Rows arrive NEWEST first, so each product's points are descending.
        item.points.reverse();
        if item.points.len() > TREND_POINTS {
            let drop = item.points.len() - TREND_POINTS;
            item.points.drain(0..drop);
        }
        item.lowest = item
            .points
            .iter()
            .map(|point| point.price)
            .fold(None, |low: Option<f64>, price| Some(low.map_or(price, |l| l.min(price))));
        item.highest = item
            .points
            .iter()
            .map(|point| point.price)
            .fold(None, |high: Option<f64>, price| Some(high.map_or(price, |h| h.max(price))));
    }
    out.retain(|item| item.times >= min_times);
    out.sort_by(|a, b| b.times.cmp(&a.times).then(b.last_ms.cmp(&a.last_ms)));
    out.truncate(limit);
    out
}

/// What a shelf row means against the price last paid. Pure, because this is
/// the one judgement the watch makes.
pub struct Verdict {
    pub current: Option<f64>,
    pub on_deal: bool,
    pub saved: Option<f64>,
}

pub fn deal_verdict(last_paid: Option<f64>, regular: Option<f64>, promo: Option<f64>) -> Verdict {
    let promo = promo.filter(|value| *value > 0.0);
    // What you would pay today. A "promo" at or above the regular price is not
    // an offer, so the regular price is the honest number there.
    let current = match (promo, regular) {
        (Some(promo), Some(regular)) if promo < regular => Some(promo),
        (_, Some(regular)) => Some(regular),
        (Some(promo), None) => Some(promo),
        (None, None) => None,
    };
    match (last_paid, current) {
        (Some(paid), Some(current)) if current + PRICE_EPSILON < paid => Verdict {
            current: Some(current),
            on_deal: true,
            saved: Some(paid - current),
        },
        (Some(_), Some(current)) => Verdict {
            current: Some(current),
            on_deal: false,
            saved: None,
        },
        // Nothing was paid before (an imported line with no price): a promo is
        // still the honest signal that it is on offer today.
        (None, Some(current)) => Verdict {
            current: Some(current),
            on_deal: promo.is_some(),
            saved: None,
        },
        (_, None) => Verdict {
            current: None,
            on_deal: false,
            saved: None,
        },
    }
}

/// Price the products bought more than once at one store, and report the ones
/// the shelf has under what was paid.
pub async fn deal_watch(
    store: &Store,
    profile_id: i64,
    store_id: Option<&str>,
    limit: usize,
) -> Result<DealWatch, String> {
    let limit = limit.clamp(1, DEAL_LIMIT);
    let history_rows = store.grocery_purchases(profile_id, LIST_LIMIT)?;
    let frequent = rollup(&history_rows, MIN_TIMES, limit);
    let named = store_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    // The store the person picked wins, then the one the most-bought product was
    // bought at, then whichever store the history names most often — an import
    // that leaves SOME rows storeless still has a shelf to price at.
    let target = named
        .clone()
        .or_else(|| frequent.first().map(|item| item.store.clone()))
        .filter(|value| !value.is_empty())
        .or_else(|| home_store(&history_rows));
    if frequent.is_empty() {
        return Ok(DealWatch {
            items: Vec::new(),
            checked: 0,
            on_deal: 0,
            store: target,
            note: Some(
                "No product has been bought twice on this machine yet, so there is nothing to \
                 watch — a cart add writes the first one and an import can bring older receipts."
                    .to_string(),
            ),
            at_ms: crate::store::now_ms(),
        });
    }
    let target = match target {
        Some(target) => target,
        None => {
            return Ok(DealWatch {
                items: Vec::new(),
                checked: 0,
                on_deal: 0,
                store: None,
                note: Some(
                    "No history row names a store, so there is no shelf to price these at — pick \
                     a store above and press again."
                        .to_string(),
                ),
                at_ms: crate::store::now_ms(),
            });
        }
    };

    let rows = price_all(store, &frequent, &target, None).await;
    let checked = rows.iter().filter(|row| row.note.is_none()).count() as u32;
    let on_deal = rows.iter().filter(|row| row.on_deal).count() as u32;
    Ok(DealWatch {
        items: rows,
        checked,
        on_deal,
        store: Some(target),
        note: None,
        at_ms: crate::store::now_ms(),
    })
}

/// Price every watched product at ONE store, and put the offers first.
async fn price_all(
    store: &Store,
    frequent: &[FrequentItem],
    target: &str,
    store_name: Option<&str>,
) -> Vec<DealItem> {
    let mut items = Vec::new();
    for item in frequent {
        items.push(price_item(store, item, target, store_name).await);
    }
    // Offers first, then the ones with something to say.
    items.sort_by(|a, b| b.on_deal.cmp(&a.on_deal));
    items
}

/// The shelf's row for ONE product, matched on the code with its padding gone.
/// A priced row takes its picture from here and nothing else: a similar NAME is
/// a different product, and its photograph beside this one's name is a different
/// face — which is the mistake the code match exists to prevent.
fn shelf_row_for<'a>(
    products: &'a [crate::kroger::KrogerProduct],
    upc: &str,
) -> Option<&'a crate::kroger::KrogerProduct> {
    products
        .iter()
        .find(|product| upc_key(&product.upc) == upc_key(upc))
}

/// One product against one shelf. The only place a saving is decided.
async fn price_item(
    store: &Store,
    item: &FrequentItem,
    target: &str,
    store_name: Option<&str>,
) -> DealItem {
    let mut row = DealItem {
        upc: item.upc.clone(),
        description: item.description.clone(),
        brand: item.brand.clone(),
        size: item.size.clone(),
        times_bought: item.times,
        last_paid: item.last_paid,
        last_ms: item.last_ms,
        store: target.to_string(),
        store_name: store_name.map(str::to_string),
        image: None,
        current: None,
        regular: None,
        promo: None,
        on_deal: false,
        saved: None,
        note: None,
    };
    // A printed CODE is asked for by code: `filter.productId` answers the exact
    // product or nothing, where a term search answers similar rows and then has
    // to be disambiguated — and a name this box joined out of a glyph-spaced
    // receipt (“KROGERWHEATBREAD”) matches nothing at all. A row with no usable
    // code (a photo) keeps the term search, and a refused code filter falls back
    // to it too.
    let by_code = looks_like_upc(&item.upc);
    let mut answer = if by_code {
        crate::kroger::product_by_upc(store, &item.upc, target, 24).await
    } else {
        crate::kroger::products(store, &item.description, target, 24, false).await
    };
    if answer.is_err() && by_code {
        answer = crate::kroger::products(store, &item.description, target, 24, false).await;
    }
    match answer {
        Ok(shelf) => {
            let found = shelf_row_for(&shelf.products, &item.upc);
            match found {
                Some(product) => {
                    let verdict = deal_verdict(item.last_paid, product.regular, product.promo);
                    row.image = product.image.clone();
                    row.current = verdict.current;
                    row.regular = product.regular;
                    row.promo = product.promo;
                    row.on_deal = verdict.on_deal;
                    row.saved = verdict.saved;
                }
                None if by_code => {
                    row.note = Some(format!(
                        "the shelf at this store lists nothing for UPC {} — the code is exact, \
                         so this is not sold there, and a similarly-named row is a different \
                         product",
                        item.upc
                    ));
                }
                None => {
                    row.note = Some(format!(
                        "the shelf search for “{}” did not list that exact UPC — a \
                         similarly-named row is a different product",
                        item.description
                    ));
                }
            }
        }
        Err(error) => row.note = Some(error),
    }
    row
}

/// The background pass's shape: every watched product priced at the store that
/// SOLD it, because that is the shelf a person would go back to and the only
/// one an alert can honestly name.
pub async fn deal_scan(store: &Store, profile_id: i64) -> Result<DealWatch, String> {
    let rows = store.grocery_purchases(profile_id, LIST_LIMIT)?;
    let frequent = rollup(&rows, MIN_TIMES, DEAL_LIMIT);
    let mut items = Vec::new();
    for item in &frequent {
        let target = item.store.trim().to_string();
        if target.is_empty() {
            // An imported line that names no store cannot be priced against a
            // shelf, and guessing one would be the wrong shelf.
            items.push(DealItem {
                upc: item.upc.clone(),
                description: item.description.clone(),
                brand: item.brand.clone(),
                size: item.size.clone(),
                times_bought: item.times,
                last_paid: item.last_paid,
                last_ms: item.last_ms,
                store: String::new(),
                store_name: item.store_name.clone(),
                image: None,
                current: None,
                regular: None,
                promo: None,
                on_deal: false,
                saved: None,
                note: Some(
                    "no store is recorded for this one — an import that names no store has no \
                     shelf to compare against"
                        .to_string(),
                ),
            });
            continue;
        }
        items.push(price_item(store, item, &target, item.store_name.as_deref()).await);
    }
    items.sort_by(|a, b| b.on_deal.cmp(&a.on_deal));
    let on_deal = items.iter().filter(|row| row.on_deal).count() as u32;
    let checked = items.iter().filter(|row| row.note.is_none()).count() as u32;
    Ok(DealWatch {
        items,
        checked,
        on_deal,
        store: None,
        note: if frequent.is_empty() {
            Some(
                "No product has been bought twice on this machine yet, so there is nothing to \
                 watch — a cart add writes the first one and an import can bring older receipts."
                    .to_string(),
            )
        } else {
            None
        },
        at_ms: crate::store::now_ms(),
    })
}

/// What has already been ANNOUNCED, so a deal rings once instead of every pass.
///
/// A signature is the UPC plus the price in cents, not the price alone: the
/// same product dropping further is news, and a shelf that put it back up and
/// down again is the same offer it already named.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AlertRecord {
    pub seen: Vec<SeenDeal>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SeenDeal {
    pub upc: String,
    pub cents: u32,
    pub at_ms: i64,
}

impl Default for SeenDeal {
    fn default() -> Self {
        SeenDeal {
            upc: String::new(),
            cents: 0,
            at_ms: 0,
        }
    }
}

fn cents(price: f64) -> u32 {
    (price * 100.0).round() as u32
}

pub fn alerts_path(app_data: &std::path::Path) -> std::path::PathBuf {
    app_data.join("grocery-deal-alerts.json")
}

/// The record on disk; a missing or corrupt file reads as "nothing announced".
pub fn read_alerts(app_data: &std::path::Path) -> AlertRecord {
    std::fs::read_to_string(alerts_path(app_data))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn write_alerts(app_data: &std::path::Path, record: &AlertRecord) {
    let path = alerts_path(app_data);
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(record).unwrap_or_default();
    if std::fs::write(&tmp, body)
        .and_then(|_| std::fs::rename(&tmp, &path))
        .is_err()
    {        eprintln!("[grocery] the deal alert record could not be written");
    }
}

/// The page's own switch. ABSENT means ON: a history that already exists should
/// keep watching after an upgrade that added this row, and only a stored "0" is
/// somebody saying no.
const ENABLED_PREF: &str = "grocery_deals";

/// Whether a pass may run. Pure, because both halves live elsewhere: the page
/// writes the pref and a deployment writes the environment.
pub fn enabled_from(pref: Option<&str>, env_off: bool) -> bool {
    if env_off {
        return false;
    }
    pref.map(|value| value.trim() != "0").unwrap_or(true)
}

/// `THEDOREY_GROCERY_DEALS=0` is the deployment saying no, and a page press
/// cannot override it — that is what a deployment switch is for.
pub fn env_off() -> bool {
    std::env::var("THEDOREY_GROCERY_DEALS")
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
}

pub fn deals_enabled(store: &Store) -> bool {
    let pref = store.pref_get(ENABLED_PREF).ok().flatten();
    enabled_from(pref.as_deref(), env_off())
}

/// Turn the background pass on or off from the page. The worker reads the pref
/// on every tick, so a press takes effect without a restart.
pub fn set_enabled(store: &Store, on: bool) -> Result<(), String> {
    store.pref_set(ENABLED_PREF, if on { "1" } else { "0" })
}

fn last_pass(store: &Store) -> Option<i64> {
    store
        .pref_get(PASS_PREF)
        .ok()
        .flatten()
        .and_then(|value| value.trim().parse::<i64>().ok())
}

/// When the next pass may run — `None` before the first one, because "due now"
/// is not true of a box whose worker has no clock yet.
pub fn next_due(last_pass_ms: Option<i64>, hours: i64) -> Option<i64> {
    last_pass_ms.map(|at| at + hours.max(1) * 3_600_000)
}

/// What the page's row draws: is it on, when it last ran, when it runs again,
/// and how much there is to watch.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DealStatus {
    /// A pass would run now: the switch is on and no deployment said no.
    pub enabled: bool,
    /// What this box chose — `None` when nobody ever pressed the switch.
    pub chosen: Option<bool>,
    /// The deployment's own switch is off, so a page press cannot help.
    pub env_off: bool,
    /// How often a pass may run.
    pub hours: i64,
    pub last_pass_ms: Option<i64>,
    pub next_due_ms: Option<i64>,
    /// Products bought twice or more: what a pass would price.
    pub watched: usize,
    /// Offers still remembered, so a repeat does not ring twice.
    pub announced: usize,
}

pub fn status(
    store: &Store,
    profile_id: i64,
    app_data: &std::path::Path,
) -> Result<DealStatus, String> {
    let pref = store.pref_get(ENABLED_PREF).ok().flatten();
    let hours = alert_hours();
    let last = last_pass(store);
    let watched = store
        .grocery_purchases(profile_id, LIST_LIMIT)
        .map(|rows| rollup(&rows, MIN_TIMES, LIST_LIMIT).len())
        .unwrap_or(0);
    Ok(DealStatus {
        enabled: enabled_from(pref.as_deref(), env_off()),
        chosen: pref.as_deref().map(|value| value.trim() != "0"),
        env_off: env_off(),
        hours,
        last_pass_ms: last,
        next_due_ms: next_due(last, hours),
        watched,
        announced: read_alerts(app_data).seen.len(),
    })
}

/// What an export wrote, so the page can say where the file is.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub path: String,
    pub rows: usize,
    pub bytes: usize,
}

/// Write the whole history as the JSON the import reads, so it survives a
/// reinstall and moves to another box by being pasted back in. The shape is the
/// import's own — `purchases`, one object per row — which a test pins by
/// reading the file back through `parse_import`.
pub fn export(
    store: &Store,
    profile_id: i64,
    app_data: &std::path::Path,
    now: i64,
) -> Result<ExportReport, String> {
    let rows = store.grocery_purchases(profile_id, LIST_LIMIT)?;
    if rows.is_empty() {
        return Err(
            "The history holds nothing to export yet — an add or an import writes the first row."
                .to_string(),
        );
    }
    let count = rows.len();
    let body = serde_json::to_string_pretty(&serde_json::json!({
        "exportedAtMs": now,
        "count": count,
        "note": "TheDorey's own grocery history. Paste this file whole into the import box on another box and it reads back as it was.",
        "purchases": rows,
    }))
    .map_err(|error| format!("the export could not be built: {error}"))?;
    let path = app_data.join(format!("grocery-history-{}.json", ymd(now)));
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &body)
        .and_then(|_| std::fs::rename(&tmp, &path))
        .map_err(|error| format!("the export could not be written: {error}"))?;
    Ok(ExportReport {
        path: path.display().to_string(),
        rows: count,
        bytes: body.len(),
    })
}

/// `YYYY-MM-DD` for a stamp, which is what a file a person has to find again
/// wants in its name.
fn ymd(ms: i64) -> String {
    let (year, month, day) = civil_from_days(ms.div_euclid(86_400_000));
    format!("{year:04}-{month:02}-{day:02}")
}

/// Howard Hinnant's civil-from-days, the inverse of the `days_from_civil` the
/// import needs. A leap day is exactly where a hand-rolled version goes wrong.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// The history in one spoken sentence. A tool's text is read aloud verbatim, so
/// this is prose and not a document.
pub fn spoken_history(list: &GroceryPurchaseList, term: Option<&str>) -> String {
    let narrowed = term.map(str::trim).filter(|value| !value.is_empty());
    if list.total == 0 {
        return match narrowed {
            Some(term) => format!("Nothing in the grocery history matches \u{201c}{term}\u{201d}."),
            None => "Nothing has been bought on this machine yet — a cart add writes the first \
                     row, and an import can bring older receipts."
                .to_string(),
        };
    }
    let mut out = match narrowed {
        Some(term) => format!("{} purchase(s) match \u{201c}{term}\u{201d}.", list.total),
        None => format!("{} purchase(s) in the history.", list.total),
    };
    if !list.frequent.is_empty() {
        let named: Vec<String> = list
            .frequent
            .iter()
            .take(3)
            .map(|item| match item.last_paid {
                Some(price) => format!(
                    "{} {} time(s), last at ${:.2}",
                    item.description, item.times, price
                ),
                None => format!("{} {} time(s)", item.description, item.times),
            })
            .collect();
        out.push_str(&format!(" Bought often: {}.", named.join("; ")));
    }
    out
}

/// The deal watch in one spoken sentence: what is under what was paid, or the
/// reason nothing is.
pub fn spoken_deals(watch: &DealWatch, announced: usize) -> String {
    if watch.items.is_empty() {
        return watch.note.clone().unwrap_or_else(|| {
            "No product has been bought twice on this machine yet, so there is nothing to price."
                .to_string()
        });
    }
    if watch.on_deal == 0 {
        return format!(
            "{} product(s) bought often are priced, and none is under what was paid.{}",
            watch.checked,
            if announced > 0 {
                format!(" {announced} earlier offer(s) are still remembered.")
            } else {
                String::new()
            }
        );
    }
    let named: Vec<String> = watch
        .items
        .iter()
        .filter(|item| item.on_deal)
        .take(3)
        .map(|item| match (item.current, item.last_paid) {
            (Some(current), Some(paid)) => format!(
                "{} is ${:.2} against ${:.2} paid",
                item.description, current, paid
            ),
            (Some(current), None) => format!("{} is ${:.2}", item.description, current),
            _ => item.description.clone(),
        })
        .collect();
    format!(
        "{} of {} watched product(s) are under what was paid: {}.",
        watch.on_deal,
        watch.checked,
        named.join("; ")
    )
}

/// The offers worth ringing a bell for, and the record after this pass.
pub fn new_deals(record: AlertRecord, watch: &DealWatch, now: i64) -> (Vec<DealItem>, AlertRecord) {
    let mut kept: Vec<SeenDeal> = record
        .seen
        .into_iter()
        .filter(|seen| now - seen.at_ms < ALERT_TTL_MS)
        .collect();
    let mut fresh = Vec::new();
    for item in &watch.items {
        if !item.on_deal {
            continue;
        }
        let Some(current) = item.current else {
            continue;
        };
        let key = upc_key(&item.upc);
        let price = cents(current);
        if kept
            .iter()
            .any(|seen| upc_key(&seen.upc) == key && seen.cents == price)
        {
            continue;
        }
        kept.push(SeenDeal {
            upc: item.upc.clone(),
            cents: price,
            at_ms: now,
        });
        fresh.push(item.clone());
    }
    kept.sort_by(|a, b| b.at_ms.cmp(&a.at_ms));
    kept.truncate(ALERT_KEEP);
    (fresh, AlertRecord { seen: kept })
}

/// The pass runs at most once per `alert_hours()`, and says how often it may.
pub fn alert_hours() -> i64 {
    std::env::var("THEDOREY_GROCERY_DEAL_HOURS")
        .ok()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .filter(|hours| *hours >= 1)
        .unwrap_or(6)
}

const PASS_PREF: &str = "grocery_deal_pass_ms";

/// The worker: price what is bought often at the store that sold it, and ring
/// the bell for an offer nobody has been told about yet.
///
/// A deal nobody sees is the whole point of a history, so this runs with the
/// page shut. It is `THEDOREY_GROCERY_DEALS=0` to switch off and
/// `THEDOREY_GROCERY_DEAL_HOURS` (default 6) to pace it — a box with no Kroger
/// credentials simply finds nothing to price and says so once.
pub fn spawn_worker(store: Arc<Store>, app_data: std::path::PathBuf, app: crate::AppHandle) {
    if std::env::var("THEDOREY_GROCERY_DEALS")
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
    {
        return;
    }
    std::thread::spawn(move || {
        // Launch is busy with many things, and a deal is not urgent.
        std::thread::sleep(Duration::from_secs(240));
        loop {
            run_pass(&store, &app_data, &app);
            std::thread::sleep(Duration::from_secs(600));
        }
    });
}

pub fn run_pass(store: &Store, app_data: &std::path::Path, app: &crate::AppHandle) {
    // The switch is read HERE, not at spawn: a page press must stop the next
    // pass without the box being restarted.
    if !deals_enabled(store) {
        return;
    }
    let now = crate::store::now_ms();
    let due = store
        .pref_get(PASS_PREF)
        .ok()
        .flatten()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .map(|last| now - last >= alert_hours() * 3_600_000)
        .unwrap_or(true);
    if !due {
        return;
    }
    // Claimed BEFORE the pass: a box that cannot reach Kroger must not retry
    // every ten minutes for the rest of the afternoon.
    let _ = store.pref_set(PASS_PREF, &now.to_string());
    let watch = match tauri::async_runtime::block_on(deal_scan(store, crate::store::DEFAULT_PROFILE_ID)) {
        Ok(watch) => watch,
        Err(error) => {
            eprintln!("[grocery] the deal watch could not read the history: {error}");
            return;
        }
    };
    if watch.checked == 0 && watch.items.is_empty() {
        return;
    }
    let (fresh, record) = new_deals(read_alerts(app_data), &watch, now);
    if fresh.is_empty() {
        eprintln!(
            "[grocery] watched {} product(s): {} on offer, none new",
            watch.checked, watch.on_deal
        );
        return;
    }
    write_alerts(app_data, &record);
    use tauri::Emitter;
    let total = fresh.len();
    let payload = serde_json::json!({
        "total": total,
        "items": fresh
            .iter()
            .map(|item| serde_json::json!({
                "upc": item.upc,
                "description": item.description,
                "current": item.current,
                "lastPaid": item.last_paid,
                "saved": item.saved,
                "store": item.store,
                "storeName": item.store_name,
            }))
            .collect::<Vec<_>>(),
    });
    if let Err(error) = app.emit("grocery://deals", payload) {
        eprintln!("[grocery] the deal notice could not be sent: {error}");
    }
    eprintln!("[grocery] {total} product(s) bought often are under what was paid");
}

/// Write a pasted export into the history. The parse is pure and tested; this
/// only persists what it answered.
pub fn import(store: &Store, profile_id: i64, text: &str) -> Result<ImportReport, String> {
    let (rows, skipped) = parse_import(text, crate::store::now_ms());
    let mut imported = 0;
    for row in &rows {
        store.grocery_purchase_add(profile_id, row)?;
        imported += 1;
    }
    Ok(ImportReport { imported, skipped })
}

/// Read whatever shape a person pasted: a JSON export, or delimited lines.
/// Columns are found by SHAPE (a UPC is a long digit run, a price has a decimal
/// or a currency sign, a date looks like one), because every store's export
/// orders its columns differently and a positional parser would read a price as
/// a quantity.
pub fn parse_import(text: &str, now_ms: i64) -> (Vec<GroceryPurchase>, Vec<String>) {
    let text = text.trim();
    if text.is_empty() {
        return (Vec::new(), vec!["nothing was pasted".to_string()]);
    }
    if text.starts_with('[') || text.starts_with('{') {
        return parse_json_import(text);
    }
    let mut rows = Vec::new();
    let mut skipped = Vec::new();
    for (index, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if rows.len() >= MAX_IMPORT_LINES {
            skipped.push(format!(
                "stopped at {MAX_IMPORT_LINES} rows — import the rest in a second paste"
            ));
            break;
        }
        match parse_line(line, now_ms) {
            Ok(None) => {}
            Ok(Some(row)) => rows.push(row),
            Err(reason) => skipped.push(format!("line {}: {reason}", index + 1)),
        }
    }
    (rows, skipped)
}

fn looks_like_upc(field: &str) -> bool {
    let cleaned: String = field
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '_'))
        .collect();
    cleaned.len() >= 8 && cleaned.len() <= 14 && cleaned.chars().all(|c| c.is_ascii_digit())
}

fn looks_like_price(field: &str) -> bool {
    let cleaned = field.trim().trim_start_matches('$').replace(',', "");
    if looks_like_upc(&cleaned) {
        return false;
    }
    cleaned.parse::<f64>().is_ok() && (cleaned.contains('.') || field.contains('$'))
}

fn parse_price(field: &str) -> Option<f64> {
    field
        .trim()
        .trim_start_matches('$')
        .replace(',', "")
        .parse::<f64>()
        .ok()
        .filter(|value| *value >= 0.0)
}

/// A line of a delimited export, or `Ok(None)` for a header row (which is not
/// a mistake and must not read like one).
fn parse_line(line: &str, now_ms: i64) -> Result<Option<GroceryPurchase>, String> {
    let fields: Vec<String> = if line.contains('\t') {
        line.split('\t').map(|f| f.trim().to_string()).collect()
    } else {
        line.split(',').map(|f| f.trim().to_string()).collect()
    };
    let fields: Vec<String> = fields.into_iter().filter(|f| !f.is_empty()).collect();
    if fields.is_empty() {
        return Ok(None);
    }
    if fields.iter().all(|field| !looks_like_upc(field)) && is_header(&fields) {
        return Ok(None);
    }
    // A date is eight digits once its separators are stripped, so the UPC
    // search has to rule it out first or `2026-11-02` becomes a product.
    let Some(upc_index) = fields
        .iter()
        .position(|field| looks_like_upc(field) && iso_ms(field).is_none())
    else {
        return Err("no UPC on this line".to_string());
    };
    let upc = normalize_upc(&fields[upc_index]);

    let mut at_ms = now_ms;
    let mut priced: Option<f64> = None;
    let mut quantity: u32 = 1;
    let mut rest: Vec<String> = Vec::new();
    for (index, field) in fields.iter().enumerate() {
        if index == upc_index {
            continue;
        }
        if let Some(stamp) = iso_ms(field) {
            at_ms = stamp;
            continue;
        }
        if priced.is_none() && looks_like_price(field) {
            priced = parse_price(field);
            continue;
        }
        if let Ok(number) = field.parse::<u32>() {
            // A bare small integer is a quantity; anything bigger is not one.
            if number >= 1 && number <= 99 {
                quantity = number;
                continue;
            }
        }
        rest.push(field.clone());
    }
    let description = rest
        .iter()
        .max_by_key(|field| field.chars().count())
        .cloned()
        .unwrap_or_else(|| format!("item {upc}"));
    Ok(Some(GroceryPurchase {
        id: 0,
        upc: upc.clone(),
        description,
        brand: None,
        size: None,
        price: priced,
        regular: priced,
        promo: None,
        location_id: String::new(),
        store_name: None,
        quantity,
        source: "import".to_string(),
        at_ms,
    }))
}

fn is_header(fields: &[String]) -> bool {
    let joined = fields.join(",").to_lowercase();
    let words = ["upc", "description", "product", "item", "price", "qty", "quantity", "date"];
    fields.iter().all(|field| {
        field
            .chars()
            .all(|c| c.is_ascii_alphabetic() || c == ' ' || c == '_')
    }) && words.iter().any(|word| joined.contains(word))
}

/// `YYYY-MM-DD`, optionally with a `THH:MM(:SS)` tail, as UTC milliseconds. A
/// bare date is MIDNIGHT UTC, which is what an export means by a day.
pub fn iso_ms(text: &str) -> Option<i64> {
    let text = text.trim();
    let date = text.split(['T', ' ']).next().unwrap_or("");
    let mut parts = date.split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: i64 = parts.next()?.parse().ok()?;
    let day: i64 = parts.next()?.parse().ok()?;
    if !(1970..=2200).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut seconds = days_from_civil(year, month, day) * 86_400;
    if let Some(rest) = text.split(['T', ' ']).nth(1) {
        let mut clock = rest.trim_end_matches('Z').split(':');
        let hour: i64 = clock.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let minute: i64 = clock.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let second: i64 = clock
            .next()
            .and_then(|v| v.split('.').next().and_then(|s| s.parse().ok()))
            .unwrap_or(0);
        seconds += hour * 3600 + minute * 60 + second;
    }
    Some(seconds * 1000)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let shifted = (month + 9) % 12;
    let day_of_year = (153 * shifted + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

// ---------------------------------------------------------------------------
// A receipt FILE: the PDF Kroger's receipt page prints, or a photo of the paper
// ---------------------------------------------------------------------------
//
// A printed receipt from Kroger's site is a PDF WITH A TEXT LAYER, so the exact
// figures come out of it and no model is involved — that is the path to prefer,
// and it is the one a person reaches in two clicks (Order history → Print).
//
// A paper receipt photographed on a phone has no text at all, and no amount of
// parsing invents one: `pdf-extract` returns nothing for a scan. That is where
// the VISION model earns its keep — it reads the picture and answers the shape
// below. It is a read of small print, so its answer is checked like any other
// model answer (json only, a UPC it did not see is empty rather than invented)
// and every row it cannot justify is skipped with a reason.

/// What one imported receipt said beyond its rows.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptReport {
    pub imported: usize,
    pub skipped: Vec<String>,
    pub store_name: Option<String>,
    pub at_ms: i64,
    /// The receipt's own TOTAL, when it printed one.
    pub total: Option<f64>,
    /// `pdf` for the receipt's text layer, `vision` for a model reading a photo.
    pub read_by: String,
    pub note: Option<String>,
}

/// The parts of a receipt that are not a product line.
pub struct ReceiptMeta {
    pub store_name: Option<String>,
    pub at_ms: i64,
    pub total: Option<f64>,
    pub note: Option<String>,
}

/// Lines a receipt prints that are not purchases. `TOTAL` is matched as a
/// substring on purpose, so `SUBTOTAL`, `TOTAL TAX` and `AMOUNT DUE` all land
/// here — a product whose name contains the word is a sacrifice worth making.
const RECEIPT_NOISE: [&str; 18] = [
    "SUBTOTAL",
    "TOTAL",
    "TAX",
    "BALANCE",
    "CHANGE",
    "CASH",
    "DEBIT",
    "CREDIT",
    "SAVINGS",
    "ITEMS SOLD",
    "TENDER",
    "VISA",
    "MASTERCARD",
    "DISCOVER",
    "EBT",
    "COUPON",
    "BAG FEE",
    "LOYALTY",
];

fn receipt_brand(line: &str) -> Option<&'static str> {
    let upper = line.to_uppercase();
    const BRANDS: [(&str, &str); 12] = [
        ("FRY'S", "Fry's Food Stores"),
        ("FRYS FOOD", "Fry's Food Stores"),
        ("KROGER", "Kroger"),
        ("KING SOOPERS", "King Soopers"),
        ("SMITH'S", "Smith's"),
        ("SMITHS FOOD", "Smith's"),
        ("RALPHS", "Ralphs"),
        ("FRED MEYER", "Fred Meyer"),
        ("QFC", "QFC"),
        ("DILLONS", "Dillons"),
        ("BAKER'S", "Baker's"),
        ("HARRIS TEETER", "Harris Teeter"),
    ];
    BRANDS
        .iter()
        .find(|(needle, _)| upper.contains(needle))
        .map(|(_, name)| *name)
}

/// A money figure: two decimals (or a `$`), so `1.5LB` is a size and not a
/// price. Money is the only shape a receipt prints a price in.
fn prices_in(line: &str) -> Vec<f64> {
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let start = i;
        let has_dollar = chars[i] == '$';
        let mut j = if has_dollar { i + 1 } else { i };
        if j >= chars.len() || !chars[j].is_ascii_digit() {
            i += 1;
            continue;
        }
        let mut seen_dot = false;
        while j < chars.len() {
            let ch = chars[j];
            if ch.is_ascii_digit() {
                j += 1;
            } else if ch == '.' && !seen_dot {
                seen_dot = true;
                j += 1;
            } else {
                break;
            }
        }
        let text: String = chars[start + usize::from(has_dollar)..j].iter().collect();
        let cents = text.rsplit('.').next().map(str::len).unwrap_or(0);
        if let (Some(value), true) = (parse_price(&text), has_dollar || (seen_dot && cents == 2)) {
            out.push(value);
        }
        i = j.max(start + 1);
    }
    out
}

/// `M/D/YYYY`, `MM/DD/YY` or a `YYYY-MM-DD` anywhere on the line.
fn receipt_date(line: &str, now_ms: i64) -> Option<i64> {
    if let Some(stamp) = iso_ms(line) {
        if stamp < now_ms + 86_400_000 {
            return Some(stamp);
        }
    }
    for token in line.split_whitespace() {
        let token = token.trim_matches(|c: char| !c.is_ascii_digit() && c != '/');
        let parts: Vec<&str> = token.split('/').collect();
        if parts.len() != 3 {
            continue;
        }
        // The year may be glued to a clock (a joined glyph line reads
        // `11/02/202609:14`), so the leading four digits are the year.
        let year_digits: String = parts[2]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .take(4)
            .collect();
        let (Ok(month), Ok(day), Ok(mut year)) = (
            parts[0].parse::<i64>(),
            parts[1].parse::<i64>(),
            year_digits.parse::<i64>(),
        ) else {
            continue;
        };
        if year < 100 {
            year += 2000;
        }
        if (1..=12).contains(&month) && (1..=31).contains(&day) && (2000..=2200).contains(&year) {
            // A receipt is printed on a LOCAL day; the history stores UTC ms, so
            // midnight UTC of that day is what a stored receipt means — the same
            // rule an imported line follows.
            return Some(days_from_civil(year, month, day) * 86_400_000);
        }
    }
    None
}

/// The UPC-ish digit run a receipt prints beside an item: 10-14 digits, spaces
/// and dashes inside it allowed (a receipt wraps a long code).
fn receipt_upc(line: &str) -> Option<(String, usize, usize)> {
    let chars: Vec<(usize, char)> = line.char_indices().collect();
    let mut i = 0;
    while i < chars.len() {
        if !chars[i].1.is_ascii_digit() {
            i += 1;
            continue;
        }
        let start_byte = chars[i].0;
        let mut end_byte = start_byte + chars[i].1.len_utf8();
        let mut digits = String::new();
        let mut j = i;
        while j < chars.len() {
            let (byte, ch) = chars[j];
            if ch.is_ascii_digit() {
                digits.push(ch);
                end_byte = byte + 1;
                j += 1;
            } else if matches!(ch, ' ' | '-') && j + 1 < chars.len() && chars[j + 1].1.is_ascii_digit() {
                j += 1;
            } else {
                break;
            }
        }
        if (10..=14).contains(&digits.len()) {
            return Some((digits, start_byte, end_byte));
        }
        i = j.max(i + 1);
    }
    None
}

/// `2 @ 1.99   3.98` — the count and the unit price a receipt prints under an
/// item, which is the only place a multi-buy is stated.
fn qty_and_price(line: &str) -> Option<(u32, f64)> {
    let at = line.find('@')?;
    let qty: u32 = line[..at].split_whitespace().last()?.parse().ok()?;
    if !(1..=99).contains(&qty) {
        return None;
    }
    let unit = *prices_in(&line[at + 1..]).first()?;
    Some((qty, unit))
}

/// Chrome can print a monospace receipt ONE GLYPH AT A TIME, and `pdf-extract`
/// then answers `B A N A N A S 1 . 5 L B` — every character its own token, and
/// the columns that were spaces in the source gone with them (bench 2026-11-16:
/// a PDF printed from this very page's recipe read `K R O G E R   W H E A T`,
/// which no word-based parse can use). A line whose tokens are mostly single
/// characters is therefore JOINED before anything reads it. The item code and
/// the price are still found by SHAPE afterwards, which is why nothing else has
/// to know about the layout — and a receipt from Kroger's own print dialog, whose
/// words arrive intact, is left exactly as it is.
fn despace_line(line: &str) -> String {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    if tokens.len() < 4 {
        return tokens.join(" ");
    }
    let singles = tokens
        .iter()
        .filter(|token| token.chars().count() == 1)
        .count();
    if singles * 4 >= tokens.len() * 3 {
        tokens.concat()
    } else {
        tokens.join(" ")
    }
}

/// Remove money figures from a description, so `$2.49` never ends up in a
/// product's name — the same shape `prices_in` accepts, laid out again here so
/// it works on a line that was joined back into one long token.
fn strip_money(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut index = 0;
    while index < chars.len() {
        let dollar = chars[index] == '$';
        if !dollar && !chars[index].is_ascii_digit() {
            out.push(chars[index]);
            index += 1;
            continue;
        }
        let start = index;
        let mut end = if dollar { index + 1 } else { index };
        let mut seen_dot = false;
        while end < chars.len() {
            let ch = chars[end];
            if ch.is_ascii_digit() {
                end += 1;
            } else if ch == '.' && !seen_dot {
                seen_dot = true;
                end += 1;
            } else {
                break;
            }
        }
        let figure: String = chars[start + usize::from(dollar)..end].iter().collect();
        let money = seen_dot && figure.rsplit('.').next().map(str::len) == Some(2);
        if money {
            out.push(' ');
        } else {
            out.extend(&chars[start..end]);
        }
        index = end.max(start + 1);
    }
    out
}

/// Words a receipt prints as a COLUMN HEADER and never as a product. Filing one
/// as a name makes a row called `UPC` that no shelf can price: a term search for
/// "UPC" answers other products, so every such row reported "a similarly-named
/// row is a different product" (bench 2026-11-17, a real Kroger receipt).
const RECEIPT_HEADERS: [&str; 12] = [
    "UPC",
    "UPCCD",
    "ITEM",
    "ITEMS",
    "QTY",
    "QNTY",
    "PRICE",
    "AMOUNT",
    "DESCRIPTION",
    "CODE",
    "SKU",
    "PLU",
];

/// The store's own phone number, printed where a code goes. This is the ONE
/// description that proves the LINE was never a purchase, so it is the one a
/// repair may delete — a header-named row is a real purchase whose name was
/// lost, and deleting it throws away something a person bought (bench
/// 2026-11-17: `1-800-KRO-GERS` “bought five times” is the phone line, while 105
/// rows named `UPC` were real items whose names had to be ASKED FOR, not
/// deleted).
fn phone_like(text: &str) -> bool {
    let upper = text.to_uppercase();
    if upper.contains("1-800") || upper.contains("1-888") || upper.contains("1-866") {
        return true;
    }
    // `555-123-4567`, wherever it sits on the line.
    let groups: Vec<&str> = text
        .split(|c: char| !c.is_ascii_digit())
        .filter(|group| !group.is_empty())
        .collect();
    groups.len() == 3
        && groups[0].len() == 3
        && groups[1].len() == 3
        && groups[2].len() == 4
        && text.contains('-')
}

/// A description that can never be a product: a column header, a row of them, or
/// the store's own phone number. Kept separate from `usable_name` so a REPAIR can
/// tell "a name I cannot read" (keep the purchase, rename it) from "this line was
/// never a purchase" (only `phone_like` says that).
fn is_junk_description(text: &str) -> bool {
    let upper = text.to_uppercase();
    if RECEIPT_HEADERS.contains(&upper.as_str()) {
        return true;
    }
    // A row of column labels (`QTY DESCRIPTION PRICE`) is every word a header.
    let words: Vec<&str> = text.split_whitespace().collect();
    if !words.is_empty()
        && words
            .iter()
            .all(|word| RECEIPT_HEADERS.contains(&word.to_uppercase().as_str()))
    {
        return true;
    }
    // A phone number is printed, not bought.
    phone_like(text)
}

/// A product NAME, or nothing. The four shapes that used to become rows are
/// refused here: a column header, the store's own phone line
/// (`1-800-KRO-GERS`), an address (a run of three digits) and anything too short
/// to name a product. A receipt's QTY column prints a bare count in front of the
/// name, so a leading all-digit word is dropped — the same word `2 @ 1.99`
/// depends on staying out.
fn usable_name(text: &str) -> Option<String> {
    let mut words: Vec<&str> = text.split_whitespace().collect();
    while words
        .first()
        .is_some_and(|word| word.chars().all(|c| c.is_ascii_digit()))
    {
        words.remove(0);
    }
    let name = words
        .join(" ")
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_string();
    if is_junk_description(&name) {
        return None;
    }
    if name.chars().filter(|c| c.is_alphabetic()).count() < 4 {
        return None;
    }
    if name
        .split(|c: char| !c.is_ascii_digit())
        .any(|run| run.len() >= 3)
    {
        return None;
    }
    Some(name)
}

/// Read a receipt's TEXT into history rows. The parse is column-free on purpose:
/// every chain prints the same facts in a different order, so products are found
/// by the code printed beside them and prices by their money shape.
pub fn parse_receipt(text: &str, now_ms: i64) -> (Vec<GroceryPurchase>, Vec<String>, ReceiptMeta) {
    let mut rows: Vec<GroceryPurchase> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut meta = ReceiptMeta {
        store_name: None,
        at_ms: now_ms,
        total: None,
        note: None,
    };
    let mut dated = false;
    // The item name a bare code line claims: Kroger prints the name, the price
    // and THEN the code on a line of its own, so the name has to survive the
    // line that separates them.
    let mut pending: Option<(String, Option<f64>)> = None;
    for (index, raw) in text.lines().enumerate() {
        if raw.trim().is_empty() {
            continue;
        }
        let joined = despace_line(raw.trim());
        let line = joined.as_str();
        if line.is_empty() {
            continue;
        }
        let upper = line.to_uppercase();
        // Only the FIRST line naming a chain is the store header: every product
        // line mentions the brand too (`KROGER FAT FREE MILK`), and reading one
        // of those as the header is how its name never reached its code.
        let mut is_store_line = false;
        if meta.store_name.is_none() {
            if let Some(brand) = receipt_brand(line) {
                meta.store_name = Some(brand.to_string());
                is_store_line = true;
            }
        }
        if !dated {
            if let Some(stamp) = receipt_date(line, now_ms) {
                meta.at_ms = stamp;
                dated = true;
                continue;
            }
        }
        if upper.contains("TOTAL") && !upper.contains("SUBTOTAL") {
            if let Some(last) = prices_in(line).last() {
                meta.total = Some(*last);
            }
        }
        if RECEIPT_NOISE.iter().any(|word| upper.contains(word)) {
            continue;
        }
        if let Some((qty, unit)) = qty_and_price(line) {
            if let Some(row) = rows.last_mut() {
                // The `N @ price` line is authoritative about both.
                row.quantity = qty;
                row.price = Some(unit);
                row.regular = Some(unit);
            }
            continue;
        }
        let Some((upc, start, end)) = receipt_upc(line) else {
            // A figure on a line of its own belongs to the item above it.
            if let (Some(row), Some(value)) = (rows.last_mut(), prices_in(line).first()) {
                if row.price.is_none() && line.chars().count() <= 24 {
                    row.price = Some(*value);
                    row.regular = Some(*value);
                }
            }
            if !is_store_line {
                if let Some(name) = usable_name(&strip_money(line)) {
                    pending = Some((name, prices_in(line).first().copied()));
                }
            }
            continue;
        };
        let rest = format!("{}{}", &line[..start], &line[end..]);
        let inherited = pending.take();
        let (description, inherited_price) = match usable_name(&strip_money(&rest)) {
            Some(name) => (name, None),
            None => match inherited {
                Some((name, price)) => (name, price),
                None => {
                    skipped.push(format!(
                        "line {}: {} is a code with no product name beside it",
                        index + 1,
                        upc
                    ));
                    continue;
                }
            },
        };
        if rows.len() >= MAX_IMPORT_LINES {
            skipped.push(format!("stopped at {MAX_IMPORT_LINES} rows"));
            break;
        }
        let price = prices_in(&rest).last().copied().or(inherited_price);
        rows.push(GroceryPurchase {
            id: 0,
            upc,
            description,
            brand: None,
            size: None,
            price,
            regular: price,
            promo: None,
            location_id: String::new(),
            store_name: meta.store_name.clone(),
            quantity: 1,
            source: "receipt".to_string(),
            at_ms: meta.at_ms,
        });
    }
    (rows, skipped, meta)
}

/// The vision model's instructions. JSON only, one object per PURCHASE, and an
/// unprinted UPC is empty rather than invented — a guessed code would file a
/// product under another product's name and be compared against its price.
const RECEIPT_VISION_SYSTEM: &str = "\
You read a photographed shop receipt. Answer with JSON only, no prose:\n\
{\"storeName\": \"Fry's Food Stores\", \"date\": \"2026-11-02\", \"total\": 10.78,\
 \"items\": [{\"upc\": \"0001111041700\", \"description\": \"KROGER FAT FREE MILK 1 GAL\",\n \"quantity\": 1, \"price\": 2.49}]}\n\
One object per PURCHASED line. `price` is what one unit cost; `quantity` is the \
count printed beside it (1 when the paper does not say). `upc` is the digits \
printed by the item: \"\" when the paper shows none, NEVER a guess. Skip subtotals, \
tax, totals, payment lines, coupons, loyalty messages and bag fees. `date` is the \
purchase date, omitted when unreadable. Report only what the picture shows: a \
invented item is worse than a missing one.";

fn slug_of_description(description: &str) -> String {
    let mut out = String::new();
    for word in description.split_whitespace() {
        if !out.is_empty() {
            out.push('-');
        }
        out.extend(word.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_lowercase()));
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "unnamed".to_string()
    } else {
        trimmed
    }
}

/// Read a vision model's receipt answer. Pure, so the shape it must return is
/// testable without a server.
pub fn receipt_from_vision(reply: &str, now_ms: i64) -> (Vec<GroceryPurchase>, Vec<String>, ReceiptMeta) {
    let mut meta = ReceiptMeta {
        store_name: None,
        at_ms: now_ms,
        total: None,
        note: None,
    };
    let Some(start) = reply.find('{') else {
        return (
            Vec::new(),
            vec!["the model did not answer with JSON".to_string()],
            meta,
        );
    };
    let value: serde_json::Value = match serde_json::from_str(&reply[start..]) {
        Ok(value) => value,
        Err(error) => {
            return (
                Vec::new(),
                vec![format!("the model's answer was not JSON ({error})")],
                meta,
            )
        }
    };
    meta.store_name = json_text(&value, &["storeName", "store", "merchant"]);
    if let Some(date) = json_text(&value, &["date", "purchasedAt"]) {
        if let Some(stamp) = receipt_date(&date, now_ms) {
            meta.at_ms = stamp;
        }
    }
    meta.total = json_text(&value, &["total"])
        .as_deref()
        .and_then(parse_price);
    let mut rows = Vec::new();
    let mut skipped = Vec::new();
    let items = value
        .get("items")
        .and_then(|items| items.as_array())
        .cloned()
        .unwrap_or_default();
    for (index, item) in items.iter().enumerate() {
        let description = json_text(item, &["description", "name", "item"]).unwrap_or_default();
        if description.chars().filter(|c| c.is_alphanumeric()).count() < 3 {
            skipped.push(format!("item {}: no product name", index + 1));
            continue;
        }
        let printed = json_text(item, &["upc", "code"]).unwrap_or_default();
        let upc = if looks_like_upc(&printed) {
            normalize_upc(&printed)
        } else {
            // No code on the paper. The key has to be STABLE — the same product
            // bought twice must group — and it must never collide with a real
            // UPC, which is digits only.
            format!("no-upc:{}", slug_of_description(&description))
        };
        let quantity = json_text(item, &["quantity", "qty"])
            .and_then(|value| value.trim().parse::<u32>().ok())
            .filter(|qty| *qty >= 1 && *qty <= 99)
            .unwrap_or(1);
        let price = json_text(item, &["price", "unitPrice", "amount"])
            .as_deref()
            .and_then(parse_price);
        rows.push(GroceryPurchase {
            id: 0,
            upc,
            description: description.trim().to_string(),
            brand: None,
            size: None,
            price,
            regular: price,
            promo: None,
            location_id: String::new(),
            store_name: meta.store_name.clone(),
            quantity,
            source: "receipt".to_string(),
            at_ms: meta.at_ms,
        });
        if rows.len() >= MAX_IMPORT_LINES {
            break;
        }
    }
    if rows.is_empty() && skipped.is_empty() {
        skipped.push("the model read no purchases off that picture".to_string());
    }
    (rows, skipped, meta)
}

/// What a name repair did. `checked` counts the codes it asked the shelf about,
/// so a zero `renamed` with a zero `checked` is "nothing was filed wrongly"
/// rather than "the shelf refused everything".
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairReport {
    pub checked: u32,
    pub renamed: u32,
    /// Rows removed because they were never a purchase — the store's phone line
    /// read as a code. A purchase is NEVER dropped: only a line no shelf and no
    /// receipt can call a product goes.
    pub dropped: u32,
    /// Codes past this pass's limit, so the page can say to press again instead
    /// of leaving a partly-named history looking finished.
    pub pending: u32,
    pub note: Option<String>,
}

/// Give rows their product NAME back. A receipt prints the item and then its code
/// on the next line, and before `usable_name` existed that filed rows called
/// `UPC` (and one named after the store's phone number) for products this box
/// really bought — rows no shelf can price, because a search for "UPC" matches
/// other products. The code IS printed, so the shelf can name it: one
/// `productId` lookup per distinct code renames every row carrying that code,
/// and no purchase is deleted to fix a name.
pub async fn repair_names(
    store: &Store,
    profile_id: i64,
    store_id: Option<&str>,
    limit: u32,
) -> Result<RepairReport, String> {
    let Some(target) = store_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(RepairReport {
            checked: 0,
            renamed: 0,
            dropped: 0,
            pending: 0,
            note: Some(
                "No store is chosen, so there is no shelf to ask what those codes are — pick a \
                 store above and press again."
                    .to_string(),
            ),
        });
    };
    let rows = store.grocery_purchases(profile_id, LIST_LIMIT)?;
    // ONLY the store's phone line is removed — it printed an 11-digit number
    // where a code goes, so it was never a purchase. A row named after a column
    // header is a real purchase whose name the parse lost: the shelf is asked
    // for its code and the row is RENAMED. Deleting those first is how a repair
    // ate 105 bought items on the bench (2026-11-17) — the shelf can name a code,
    // so there is nothing to destroy.
    let mut dropped_upcs: Vec<String> = Vec::new();
    for row in &rows {
        if phone_like(&row.description)
            && looks_like_upc(&row.upc)
            && !dropped_upcs.contains(&row.upc)
        {
            dropped_upcs.push(row.upc.clone());
        }
    }
    let mut dropped = 0;
    for upc in &dropped_upcs {
        dropped += store.grocery_purchase_delete_upc(profile_id, upc)? as u32;
    }
    let mut codes: Vec<String> = Vec::new();
    for row in &rows {
        if usable_name(&row.description).is_some()
            || !looks_like_upc(&row.upc)
            || dropped_upcs.contains(&row.upc)
        {
            continue;
        }
        if !codes.contains(&row.upc) {
            codes.push(row.upc.clone());
        }
    }
    if codes.is_empty() && dropped == 0 {
        return Ok(RepairReport {
            checked: 0,
            renamed: 0,
            dropped: 0,
            pending: 0,
            note: Some(
                "Every row in this history already names its product, so there is nothing to \
                 repair."
                    .to_string(),
            ),
        });
    }
    // A repair is an errand, not a sweep: 20 codes is a page of them, and each is
    // one shelf lookup.
    let cap = limit.clamp(1, 20) as usize;
    let mut checked = 0;
    let mut renamed = 0;
    let mut failures: Vec<String> = Vec::new();
    for upc in codes.iter().take(cap) {
        checked += 1;
        match crate::kroger::product_by_upc(store, upc, target, 1).await {
            Ok(shelf) => match shelf.products.first() {
                Some(product) if usable_name(&product.description).is_some() => {
                    store.grocery_purchase_set_description(profile_id, upc, &product.description)?;
                    renamed += 1;
                }
                _ => failures.push(format!("{upc} is not on this store's shelf")),
            },
            Err(error) => failures.push(format!("{upc}: {error}")),
        }
    }
    Ok(RepairReport {
        checked,
        renamed,
        dropped,
        pending: codes.len().saturating_sub(cap) as u32,
        note: if failures.is_empty() {
            None
        } else {
            Some(failures.join(" · "))
        },
    })
}

/// Read a receipt FILE into the history: a PDF through its own text layer, a
/// picture through the vision model. `data` is base64 because the PAGE owns the
/// file (its File API), the same shape `car_docs_attach` takes — a shell-side
/// dialog exists on one platform, and a LAN tab has none.
pub fn import_receipt(
    store: &Store,
    profile_id: i64,
    name: &str,
    data: &str,
) -> Result<ReceiptReport, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|e| format!("{name} did not arrive as bytes: {e}"))?;
    if bytes.is_empty() {
        return Err(format!("{name} is empty — choose the file again"));
    }
    let now = crate::store::now_ms();
    let is_pdf = bytes.starts_with(b"%PDF");
    let is_image = bytes.starts_with(&[0xff, 0xd8])
        || bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47])
        || bytes.starts_with(b"RIFF")
        || bytes.starts_with(b"GIF8");
    let (rows, skipped, meta, read_by) = if is_pdf {
        let text = crate::car_docs::pdf_text(&bytes)?;
        let (rows, skipped, meta) = parse_receipt(&text, now);
        (rows, skipped, meta, "pdf")
    } else if is_image {
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let reply = crate::ollama::chat_vision(
            RECEIPT_VISION_SYSTEM,
            "Read this receipt and answer with the JSON described.",
            &[encoded],
            None,
        )?;
        let (rows, skipped, meta) = receipt_from_vision(&reply, now);
        (rows, skipped, meta, "vision")
    } else {
        return Err(format!(
            "{name} is not a receipt this app can read — a receipt printed from Kroger's site is a PDF, and a photo of the paper is a JPEG or PNG"
        ));
    };
    let mut imported = 0;
    for row in &rows {
        store.grocery_purchase_add(profile_id, row)?;
        imported += 1;
    }
    let note = if imported > 0 {
        None
    } else if is_pdf {
        Some(format!(
            "{name} carries no readable text, so it is a scan or a picture saved as a PDF. Print the receipt from Kroger's own order page (that PDF has text), or photograph the paper and send the photo."
        ))
    } else {
        Some(format!(
            "The model read no purchase off {name}. A clearer, straighter photo of the whole receipt is the only fix — nothing was written."
        ))
    };
    Ok(ReceiptReport {
        imported,
        skipped,
        store_name: meta.store_name,
        at_ms: meta.at_ms,
        total: meta.total,
        read_by: read_by.to_string(),
        note,
    })
}

fn parse_json_import(text: &str) -> (Vec<GroceryPurchase>, Vec<String>) {
    let value: serde_json::Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(error) => {
            return (
                Vec::new(),
                vec![format!("that is not valid JSON ({error}) — paste an array of items")],
            )
        }
    };
    let list = value
        .as_array()
        .cloned()
        .or_else(|| value.get("items").and_then(|items| items.as_array()).cloned())
        .or_else(|| value.get("purchases").and_then(|items| items.as_array()).cloned());
    let Some(list) = list else {
        return (
            Vec::new(),
            vec!["the JSON holds no array of items".to_string()],
        );
    };
    let mut rows = Vec::new();
    let mut skipped = Vec::new();
    for (index, entry) in list.iter().enumerate() {
        if rows.len() >= MAX_IMPORT_LINES {
            skipped.push(format!("stopped at {MAX_IMPORT_LINES} rows"));
            break;
        }
        let (row, reason) = json_row(entry);
        match row {
            Some(row) => rows.push(row),
            None => skipped.push(format!(
                "item {}: {}",
                index + 1,
                reason.unwrap_or_else(|| "no UPC".to_string())
            )),
        }
    }
    (rows, skipped)
}

fn json_field<'a>(value: &'a serde_json::Value, keys: &[&str]) -> Option<&'a serde_json::Value> {
    let object = value.as_object()?;
    for (key, entry) in object {
        if keys.iter().any(|wanted| key.eq_ignore_ascii_case(wanted)) {
            return Some(entry);
        }
    }
    None
}

fn json_text(value: &serde_json::Value, keys: &[&str]) -> Option<String> {
    let entry = json_field(value, keys)?;
    match entry {
        serde_json::Value::String(text) => clean(Some(text)),
        serde_json::Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn json_number(value: &serde_json::Value, keys: &[&str]) -> Option<f64> {
    let entry = json_field(value, keys)?;
    match entry {
        serde_json::Value::Number(number) => number.as_f64(),
        serde_json::Value::String(text) => parse_price(text),
        _ => None,
    }
}

fn json_row(value: &serde_json::Value) -> (Option<GroceryPurchase>, Option<String>) {
    let Some(raw_upc) = json_text(
        value,
        &["upc", "productId", "product_id", "gtin", "upcCode", "sku"],
    ) else {
        return (None, Some("no UPC field".to_string()));
    };
    let upc = normalize_upc(&raw_upc);
    if upc.is_empty() {
        return (None, Some("an empty UPC".to_string()));
    }
    let description = json_text(value, &["description", "title", "name", "product"])
        .unwrap_or_else(|| format!("item {upc}"));
    let quantity = json_number(value, &["quantity", "qty", "count"])
        .map(|value| value.max(1.0) as u32)
        .unwrap_or(1);
    let price = json_number(value, &["price", "unitPrice", "unit_price", "amount", "total"]);
    let at_ms = json_field(value, &["date", "at", "atMs", "purchasedMs", "time"])
        .and_then(|entry| match entry {
            serde_json::Value::Number(number) => number.as_i64().map(|raw| {
                if raw > 10_000_000_000 {
                    raw
                } else {
                    raw * 1000
                }
            }),
            serde_json::Value::String(text) => iso_ms(text).or_else(|| {
                text.trim()
                    .parse::<i64>()
                    .ok()
                    .map(|raw| if raw > 10_000_000_000 { raw } else { raw * 1000 })
            }),
            _ => None,
        })
        .unwrap_or_else(crate::store::now_ms);
    (
        Some(GroceryPurchase {
            id: 0,
            upc,
            description,
            brand: json_text(value, &["brand"]),
            size: json_text(value, &["size"]),
            price,
            regular: json_number(value, &["regular", "regularPrice", "listPrice"]),
            promo: json_number(value, &["promo", "promoPrice", "salePrice"]),
            location_id: json_text(value, &["locationId", "location_id", "storeId", "store_id"])
                .unwrap_or_default(),
            store_name: json_text(value, &["storeName", "store", "locationName"]),
            quantity,
            source: "import".to_string(),
            at_ms,
        }),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(upc: &str, description: &str, price: Option<f64>, at_ms: i64, quantity: u32) -> GroceryPurchase {
        GroceryPurchase {
            upc: upc.to_string(),
            description: description.to_string(),
            price,
            at_ms,
            quantity,
            location_id: "01400943".to_string(),
            store_name: Some("Fry's".to_string()),
            source: "import".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn a_delimited_line_is_read_by_shape_not_by_column_order() {
        let now = 1_800_000_000_000;
        let (rows, skipped) = parse_import(
            "3.49, 2, 2026-11-02, 0001111041700, Kroger Fat Free Milk 1 gal",
            now,
        );
        assert!(skipped.is_empty(), "{skipped:?}");
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.upc, "0001111041700");
        assert_eq!(row.description, "Kroger Fat Free Milk 1 gal");
        assert_eq!(row.price, Some(3.49));
        assert_eq!(row.quantity, 2);
        // A bare date is midnight UTC, and 2026-11-02 utc is not `now`.
        assert_eq!(row.at_ms, iso_ms("2026-11-02").unwrap());
        assert_ne!(row.at_ms, now);
        assert_eq!(row.source, "import");
    }

    #[test]
    fn a_header_row_is_skipped_silently_and_junk_says_why() {
        let (rows, skipped) = parse_import(
            "date,upc,description,qty,price\n\nnot a purchase at all\n0001111041700,Fat Free Milk,1,3.49",
            1_800_000_000_000,
        );
        assert_eq!(rows.len(), 1, "{rows:?}");
        // The header is not a mistake; the prose line is.
        assert_eq!(skipped.len(), 1, "{skipped:?}");
        assert!(skipped[0].starts_with("line 3:"), "{skipped:?}");
    }

    #[test]
    fn a_json_export_is_read_too() {
        let text = r#"[
            {"upc":"0001111041700","description":"Fat Free Milk","quantity":2,"price":"3.49","date":"2026-11-02","storeName":"Fry's"},
            {"title":"no upc here"}
        ]"#;
        let (rows, skipped) = parse_import(text, 1_800_000_000_000);
        assert_eq!(rows.len(), 1, "{skipped:?}");
        assert_eq!(rows[0].description, "Fat Free Milk");
        assert_eq!(rows[0].quantity, 2);
        assert_eq!(rows[0].price, Some(3.49));
        assert_eq!(rows[0].at_ms, iso_ms("2026-11-02").unwrap());
        assert_eq!(skipped.len(), 1);
        assert!(skipped[0].contains("no UPC"), "{skipped:?}");
    }

    #[test]
    fn frequent_items_are_the_ones_bought_more_than_once() {
        // Newest first, as the store answers.
        let rows = vec![
            row("0001111041700", "Fat Free Milk", Some(3.49), 300, 1),
            row("0001111041700", "Fat Free Milk", Some(4.29), 200, 2),
            row("0009999999999", "One-off", Some(9.99), 250, 1),
            row("0001111041700", "Fat Free Milk", Some(4.29), 100, 1),
        ];
        let frequent = rollup(&rows, 2, 12);
        assert_eq!(frequent.len(), 1);
        assert_eq!(frequent[0].times, 3);
        assert_eq!(frequent[0].quantity, 4);
        // The NEWEST row owns the price and the store it came from.
        assert_eq!(frequent[0].last_paid, Some(3.49));
        assert_eq!(frequent[0].last_ms, 300);
        assert_eq!(frequent[0].store, "01400943");
    }

    #[test]
    fn a_padded_and_an_unpadded_upc_are_one_product() {
        let rows = vec![
            row("0001111041700", "Milk", Some(3.49), 200, 1),
            row("1111041700", "Milk", Some(4.29), 100, 1),
        ];
        assert_eq!(rollup(&rows, 2, 12).len(), 1);
    }

    #[test]
    fn a_deal_is_cheaper_than_what_was_paid_and_a_full_price_is_not() {
        let cheaper = deal_verdict(Some(4.29), Some(4.29), Some(2.99));
        assert!(cheaper.on_deal);
        assert_eq!(cheaper.current, Some(2.99));
        let saved = cheaper.saved.expect("a saving");
        assert!((saved - 1.30).abs() < 1e-9, "saved {saved}");

        let same = deal_verdict(Some(4.29), Some(4.29), None);
        assert!(!same.on_deal);
        assert_eq!(same.current, Some(4.29));

        // A promo AT the regular price is not an offer, and not a saving.
        let fake = deal_verdict(Some(4.29), Some(4.29), Some(4.29));
        assert!(!fake.on_deal);
        assert_eq!(fake.saved, None);

        // Nothing paid before: a promo is still the honest signal.
        let unknown = deal_verdict(None, Some(4.29), Some(3.49));
        assert!(unknown.on_deal);
        assert_eq!(unknown.saved, None);

        // A row with no price at all says nothing.
        let unpriced = deal_verdict(Some(4.29), None, None);
        assert!(!unpriced.on_deal);
        assert_eq!(unpriced.current, None);
    }

    #[test]
    fn a_products_price_trend_is_its_priced_rows_oldest_first() {
        // Newest first, as the store answers; the middle row carried no price.
        let rows = vec![
            row("0001111041700", "Milk", Some(2.99), 300, 1),
            row("0001111041700", "Milk", None, 250, 1),
            row("0001111041700", "Milk", Some(3.49), 200, 1),
            row("0001111041700", "Milk", Some(4.29), 100, 1),
        ];
        let frequent = rollup(&rows, 2, 12);
        assert_eq!(frequent.len(), 1);
        let item = &frequent[0];
        // Oldest first, and the unpriced purchase is not a zero.
        assert_eq!(
            item.points.iter().map(|point| point.price).collect::<Vec<_>>(),
            vec![4.29, 3.49, 2.99]
        );
        assert_eq!(item.points[0].at_ms, 100);
        assert_eq!(item.lowest, Some(2.99));
        assert_eq!(item.highest, Some(4.29));
    }

    #[test]
    fn only_a_price_not_already_announced_is_news() {
        let now = 1_800_000_000_000;
        let deal = |price: f64| DealItem {
            upc: "0001111041700".to_string(),
            description: "Milk".to_string(),
            brand: None,
            size: None,
            times_bought: 3,
            last_paid: Some(4.29),
            last_ms: now - 1_000,
            store: "01400943".to_string(),
            store_name: Some("Fry's".to_string()),
            image: None,
            current: Some(price),
            regular: Some(4.29),
            promo: Some(price),
            on_deal: true,
            saved: Some(4.29 - price),
            note: None,
        };
        let watch = |item: DealItem| DealWatch {
            items: vec![item],
            checked: 1,
            on_deal: 1,
            store: Some("01400943".to_string()),
            note: None,
            at_ms: now,
        };

        let (fresh, record) = new_deals(AlertRecord::default(), &watch(deal(2.99)), now);
        assert_eq!(fresh.len(), 1);
        assert_eq!(record.seen.len(), 1);
        // The same offer on the next pass is not news...
        let (again, record) = new_deals(record, &watch(deal(2.99)), now + 3_600_000);
        assert!(again.is_empty());
        // ...the SAME product cheaper is...
        let (cheaper, record) = new_deals(record, &watch(deal(2.49)), now + 7_200_000);
        assert_eq!(cheaper.len(), 1);
        // ...and a month after THAT, with both announces expired, it may ring
        // again (an offer remembered is remembered from when it was announced).
        let (later, _) = new_deals(record, &watch(deal(2.49)), now + 7_200_000 + ALERT_TTL_MS + 1);
        assert_eq!(later.len(), 1);

        // A product that is not on offer is never announced, whatever it costs.
        let none = DealItem {
            on_deal: false,
            current: Some(4.29),
            ..deal(4.29)
        };
        let (quiet, _) = new_deals(AlertRecord::default(), &watch(none), now);
        assert!(quiet.is_empty());
    }

    #[test]
    fn a_priced_row_takes_its_picture_from_the_shelf_row_it_matched() {
        let body = serde_json::json!({
            "data": [{
                "upc": "0001111041700",
                "description": "Kroger Fat Free Milk 1 gal",
                "items": [{ "size": "1 gal", "price": { "regular": 4.29, "promo": 2.99 } }],
                "images": [
                    { "perspective": "front", "size": "small", "url": "https://img/small.jpg" },
                    { "perspective": "front", "size": "large", "url": "https://img/large.jpg", "featured": true }
                ]
            }]
        });
        let page = crate::kroger::parse_products(&body);
        // The receipt's code and the shelf's are one product with the padding
        // gone, so the picture reaches the row that was priced by code.
        let found = shelf_row_for(&page.products, "1111041700").expect("the unpadded code matches");
        assert_eq!(found.image.as_deref(), Some("https://img/large.jpg"));
        // A code the shelf does not list is NO row, so nothing borrows a
        // similarly-named product's picture.
        assert!(shelf_row_for(&page.products, "0001111049999").is_none());
    }

    #[test]
    fn the_alert_record_round_trips_and_junk_reads_as_empty() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-grocery-{}-{}",
            std::process::id(),
            crate::store::now_ms()
        ));
        std::fs::create_dir_all(&dir).expect("a temp dir");
        // A file nobody can parse is "nothing has been announced".
        std::fs::write(alerts_path(&dir), "{not json").expect("write junk");
        assert_eq!(read_alerts(&dir), AlertRecord::default());

        let record = AlertRecord {
            seen: vec![SeenDeal {
                upc: "0001111041700".to_string(),
                cents: 299,
                at_ms: 1_800_000_000_000,
            }],
        };
        write_alerts(&dir, &record);
        assert_eq!(read_alerts(&dir), record);
        // A write leaves no temp file behind.
        assert!(!dir.join("grocery-deal-alerts.json.tmp").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_printed_receipt_becomes_rows_this_box_can_watch() {
        // The shape Kroger's own receipt page prints: a text layer, the item
        // code beside the name, and the count on its own line.
        let text = "FRY'S FOOD STORES\n1234 W MAIN ST\n11/02/2026 09:14\n\
0001111041700  KROGER FAT FREE MILK 1 GAL   $2.49\n\
0001111041701  KROGER WHEAT BREAD           $2.19\n\
2 @ 1.99   3.98\n\
0001111041702  BANANAS 1.5LB\n       1.29\n\
SUBTOTAL 9.95\nTAX 0.83\nTOTAL 10.78";
        let (rows, skipped, meta) = parse_receipt(text, 1_800_000_000_000);
        assert_eq!(rows.len(), 3, "skipped: {skipped:?}");
        assert_eq!(meta.store_name.as_deref(), Some("Fry's Food Stores"));
        assert_eq!(meta.total, Some(10.78));
        // 2026-11-02 as midnight UTC, the same rule an imported line follows.
        assert_eq!(meta.at_ms, days_from_civil(2026, 11, 2) * 86_400_000);

        assert_eq!(rows[0].upc, "0001111041700");
        assert_eq!(rows[0].description, "KROGER FAT FREE MILK 1 GAL");
        assert_eq!(rows[0].price, Some(2.49));
        assert_eq!(rows[0].quantity, 1);

        // The `2 @ 1.99` line is authoritative about count AND unit price
        // (the 2.19 on the name line is the shelf price, not what was paid).
        assert_eq!(rows[1].quantity, 2);
        assert_eq!(rows[1].price, Some(1.99));

        // A size like 1.5LB is not a price, and the figure on the next line is.
        assert_eq!(rows[2].description, "BANANAS 1.5LB");
        assert_eq!(rows[2].price, Some(1.29));
        assert_eq!(rows[2].source, "receipt");
    }

    #[test]
    fn a_receipt_printed_one_glyph_at_a_time_still_reads() {
        // BENCHED SHAPE (2026-11-16): a receipt printed from a browser arrives
        // with every character its own token and the columns gone. The joined
        // line must still yield the code, the name, the price, the store and
        // the DATE — the last one glued to the clock, `11/02/202609:14`.
        let text = "F R Y ' S   F O O D   S T O R E S\n\
1 1 / 0 2 / 2 0 2 6   0 9 : 1 4\n\
0 0 0 1 1 1 1 0 4 1 7 0 0   K R O G E R   F A T   F R E E   M I L K   $ 2 . 4 9\n\
T O T A L   1 0 . 7 8";
        let (rows, skipped, meta) = parse_receipt(text, 1_800_000_000_000);
        assert_eq!(rows.len(), 1, "skipped: {skipped:?}");
        assert_eq!(meta.store_name.as_deref(), Some("Fry's Food Stores"));
        assert_eq!(meta.total, Some(10.78));
        assert_eq!(meta.at_ms, days_from_civil(2026, 11, 2) * 86_400_000);
        assert_eq!(rows[0].upc, "0001111041700");
        // The words are run together by the extraction, and the money is gone
        // from the name either way — a price inside a product name is the bug
        // that would make a repeat purchase look like a different product.
        assert_eq!(rows[0].description, "KROGERFATFREEMILK");
        assert_eq!(rows[0].price, Some(2.49));
    }

    #[test]
    fn a_code_under_its_item_names_the_item_and_not_itself() {
        // BENCHED SHAPE (2026-11-17): Kroger's own receipt page prints the item,
        // its price, and THEN the code on a line of its own. Filing the code line
        // as a product made rows called "UPC" with no price — rows no shelf can
        // price, because a search for "UPC" matches other products.
        let text = "FRY'S FOOD STORES\nPHONE 1-800-KRO-GERS\n\
11/02/2026 09:14\n\
QTY DESCRIPTION PRICE\n\
1 KROGER FAT FREE MILK 1 GAL 2.49\n\
UPC 0001111041700\n\
1 KROGER WHEAT BREAD 2.19\n\
UPC 0001111041701\n\
TOTAL 4.68";
        let (rows, skipped, meta) = parse_receipt(text, 1_800_000_000_000);
        assert_eq!(rows.len(), 2, "skipped: {skipped:?}");
        assert_eq!(meta.store_name.as_deref(), Some("Fry's Food Stores"));
        assert_eq!(rows[0].description, "KROGER FAT FREE MILK 1 GAL");
        assert_eq!(rows[0].price, Some(2.49));
        assert_eq!(rows[1].description, "KROGER WHEAT BREAD");
        assert_eq!(rows[1].price, Some(2.19));
    }

    #[test]
    fn a_column_header_or_a_phone_number_is_never_a_product() {
        assert_eq!(usable_name("UPC"), None);
        assert_eq!(usable_name("1-800-KRO-GERS"), None);
        // An address carries a run of digits a product name never has.
        assert_eq!(usable_name("855 E BASELINE RD 85042"), None);
        // The receipt's QTY column sits in front of the name on the same line.
        assert_eq!(
            usable_name("1 KROGER FAT FREE MILK 1 GAL").as_deref(),
            Some("KROGER FAT FREE MILK 1 GAL")
        );
        // A glyph-joined name has no spaces at all and must survive.
        assert_eq!(usable_name("BANANAS1.5LB").as_deref(), Some("BANANAS1.5LB"));
        // A phone line is the ONE description a repair may delete; a header-named
        // row is a purchase whose name must be asked for.
        assert!(phone_like("1-800-KRO-GERS"));
        assert!(phone_like("Store 555-123-4567"));
        assert!(!phone_like("QTY DESCRIPTION PRICE"));
        assert!(!phone_like("Kroger Santa Fe Style Salad Kit"));
        // Both are unusable as names, which is why both are asked about.
        assert!(is_junk_description("1-800-KRO-GERS"));
        assert!(is_junk_description("QTY DESCRIPTION PRICE"));
        assert!(!is_junk_description("Kroger Santa Fe Style Salad Kit"));
    }

    #[test]
    fn a_photographed_receipt_is_read_by_the_vision_model_and_keeps_a_stable_key() {
        // No UPC is printed on a paper receipt, so the same product twice has to
        // group — and the key must never look like a real (digits-only) UPC.
        let reply = r#"{
          "storeName": "Kroger",
          "date": "2026-11-02",
          "total": 7.47,
          "items": [
            {"description": "Kroger Fat Free Milk", "quantity": 2, "price": 2.49},
            {"description": "Kroger  Fat Free  Milk", "price": 2.49},
            {"upc": "0001111041701", "description": "Wheat Bread", "price": 2.49},
            {"description": ""},
            {"description": "SUBTOTAL", "price": 9.95}
          ]
        }"#;
        let (rows, skipped, meta) = receipt_from_vision(reply, 0);
        assert_eq!(meta.store_name.as_deref(), Some("Kroger"));
        assert_eq!(meta.total, Some(7.47));
        // Two spellings of one product are ONE key, so a repeat purchase counts.
        assert_eq!(rows[0].upc, rows[1].upc);
        assert!(rows[0].upc.starts_with("no-upc:"), "{}", rows[0].upc);
        assert_eq!(rows[0].quantity, 2);
        // A printed code is kept as it is — it is the only join back to a shelf.
        assert_eq!(rows[2].upc, "0001111041701");
        assert_eq!(skipped, vec!["item 4: no product name".to_string()]);

        // An answer that is not JSON is a sentence, not a panic or a guess.
        let (rows, skipped, _) = receipt_from_vision("I could not read that.", 0);
        assert!(rows.is_empty());
        assert_eq!(skipped, vec!["the model did not answer with JSON".to_string()]);
    }

    #[test]
    fn a_narrowed_read_answers_about_the_matches_only() {
        let rows = vec![
            row("0001111041700", "Fat Free Milk", Some(3.49), 300, 1),
            row("0001111041700", "Fat Free Milk", Some(4.29), 100, 1),
            row("0001111041701", "Bread", Some(2.19), 200, 1),
            row("0001111041701", "Bread", Some(2.29), 150, 1),
        ];
        // The rollup is over the MATCHES: a search for milk must not report how
        // often bread was bought, which is what a rollup over the whole history
        // would do.
        let matched = rows
            .iter()
            .filter(|row| row.description.to_lowercase().contains("milk"))
            .cloned()
            .collect::<Vec<_>>();
        let frequent = rollup(&matched, MIN_TIMES, DEAL_LIMIT);
        assert_eq!(frequent.len(), 1);
        assert_eq!(frequent[0].description, "Fat Free Milk");
        assert_eq!(frequent[0].times, 2);

        let list = GroceryPurchaseList {
            rows: matched.clone(),
            frequent,
            total: matched.len(),
            unnamed: 0,
            unassigned: 0,
        };
        let spoken = spoken_history(&list, Some("milk"));
        assert!(spoken.contains("2 purchase(s) match"), "{spoken}");
        assert!(spoken.contains("Fat Free Milk 2 time(s)"), "{spoken}");
        // An empty answer still speaks, because a tool's text is read aloud.
        let empty = spoken_history(
            &GroceryPurchaseList {
                rows: Vec::new(),
                frequent: Vec::new(),
                total: 0,
                unnamed: 0,
                unassigned: 0,
            },
            Some("saffron"),
        );
        assert!(empty.contains("Nothing in the grocery history matches"), "{empty}");
    }

    #[test]
    fn an_unnamed_row_is_one_a_deal_check_could_never_price() {
        let rows = vec![
            // The four shapes a receipt turned into rows instead of purchases.
            row("0001111041700", "UPC", Some(1.99), 300, 1),
            row("0001111041701", "1-800-KRO-GERS", None, 200, 1),
            row("0001111041702", "QTY DESCRIPTION PRICE", None, 100, 1),
            row("0001111041703", "SKU", None, 100, 1),
            // A NAME, however many figures it carries: only a code or a label is
            // unnamed, so a count that refused every digit would libel this row.
            row("0001111041704", "Vitamin D3 1000 IU 2 gal", Some(9.99), 90, 1),
            row("0001111041705", "Fat Free Milk", Some(3.49), 80, 1),
        ];
        assert_eq!(unnamed_count(&rows), 4);
        assert!(is_unnamed_description("UPC"));
        assert!(is_unnamed_description("  2 "));
        assert!(!is_unnamed_description("Fat Free Milk"));
    }

    #[test]
    fn a_row_that_names_no_store_is_one_no_shelf_can_price() {
        // A receipt prints the shop's NAME, so an import files no locationId.
        let mut plain = row("0001111041700", "Fat Free Milk", Some(3.49), 300, 1);
        plain.location_id = String::new();
        let mut named = row("0001111041701", "Bread", Some(2.19), 200, 1);
        named.location_id = "01400943".to_string();
        let rows = vec![plain, named];
        assert_eq!(storeless_count(&rows), 1);
        // The shelf a check falls back to is the one the history names most —
        // and a history that names none answers nothing rather than guessing.
        assert_eq!(home_store(&rows).as_deref(), Some("01400943"));
        assert_eq!(home_store(&Vec::new()), None);
        let mut plain_only = row("0001111041702", "Eggs", None, 100, 1);
        plain_only.location_id = String::new();
        let all_plain = vec![plain_only];
        assert_eq!(storeless_count(&all_plain), 1);
        assert_eq!(home_store(&all_plain), None);
    }

    #[test]
    fn the_watch_switch_is_a_pref_and_a_deployment_can_veto_it() {
        // Nobody ever pressed the switch: ON, because a history that exists
        // should keep watching after an upgrade that added the row.
        assert!(enabled_from(None, false));
        assert!(enabled_from(Some("1"), false));
        // A stored 0 is somebody saying no, and it holds until they say yes.
        assert!(!enabled_from(Some("0"), false));
        // A deployment's own off beats the page in BOTH directions.
        assert!(!enabled_from(None, true));
        assert!(!enabled_from(Some("1"), true));
    }

    #[test]
    fn the_status_names_the_last_pass_and_the_next() {
        assert_eq!(next_due(None, 6), None);
        let last = 1_800_000_000_000;
        assert_eq!(next_due(Some(last), 6), Some(last + 6 * 3_600_000));
        // A clock that reads zero hours is an hour at the least, never a loop.
        assert_eq!(next_due(Some(last), 0), Some(last + 3_600_000));
    }

    #[test]
    fn an_export_is_the_shape_the_import_reads_back() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-grocery-export-{}-{}",
            std::process::id(),
            crate::store::now_ms()
        ));
        std::fs::create_dir_all(&dir).expect("a temp dir");
        let store = Store::open(&dir.join("thedorey.db")).expect("a store");
        let at = iso_ms("2026-11-02").expect("a stamp");
        for row in [
            row("0001111041700", "Fat Free Milk", Some(3.49), at, 2),
            row("0009999999999", "Bread", Some(2.19), at - 86_400_000, 1),
        ] {
            store
                .grocery_purchase_add(crate::store::DEFAULT_PROFILE_ID, &row)
                .expect("a row");
        }
        let report = export(&store, crate::store::DEFAULT_PROFILE_ID, &dir, at).expect("an export");
        assert_eq!(report.rows, 2);
        assert!(
            report.path.ends_with("grocery-history-2026-11-02.json"),
            "{}",
            report.path
        );
        assert!(report.bytes > 100, "{} bytes", report.bytes);

        // The file the box wrote is the file the import reads: same products,
        // same prices, same stamps — which is the whole point of an export.
        let text = std::fs::read_to_string(&report.path).expect("the export file");
        let (parsed, skipped) = parse_import(&text, at);
        assert!(skipped.is_empty(), "{skipped:?}");
        assert_eq!(parsed.len(), 2);
        let milk = parsed
            .iter()
            .find(|row| row.upc == "0001111041700")
            .expect("the milk");
        assert_eq!(milk.description, "Fat Free Milk");
        assert_eq!(milk.price, Some(3.49));
        assert_eq!(milk.at_ms, at);
        assert_eq!(milk.store_name.as_deref(), Some("Fry's"));

        // An empty history is a sentence, not an empty file.
        let empty = std::env::temp_dir().join(format!(
            "thedorey-grocery-empty-{}-{}",
            std::process::id(),
            crate::store::now_ms()
        ));
        std::fs::create_dir_all(&empty).expect("a temp dir");
        let bare = Store::open(&empty.join("thedorey.db")).expect("a store");
        assert!(export(&bare, crate::store::DEFAULT_PROFILE_ID, &empty, at).is_err());
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&empty).ok();
    }

    #[test]
    fn a_bare_date_is_midnight_utc() {
        assert_eq!(iso_ms("1970-01-01"), Some(0));
        assert_eq!(iso_ms("2026-11-02"), Some(1_793_577_600_000));
        assert_eq!(iso_ms("2026-11-02T12:00:00Z"), Some(1_793_620_800_000));
        assert_eq!(iso_ms("not a date"), None);
    }
}
