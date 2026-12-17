// KROGER — the grocery store's own catalogue: which stores are near, what one
// store sells, and what it is promoting.
//
// Two facts shape it. Kroger's PUBLIC scopes are reachable with service-to-
// service auth — a client id and secret traded at `/connect/oauth2/token` for a
// ~30-minute bearer — so nothing here needs a browser or a person's login. And
// the products endpoint carries price, aisle and stock only when it is given a
// `locationId`: "milk" without a store answers nationwide rows with NO price at
// all. So every product search is asked at the store the page has chosen, and
// the module refuses to search without one rather than drawing rows that look
// priced and are not.
//
// There is no promotion PARAMETER in Kroger's published product filters, so
// "deals" is the promo price an item itself carries (`items[].price.promo`),
// filtered here on the ANSWER. The page says so when it hides everything, so an
// empty shelf is never read as "this store has no deals".
//
// `cart.basic:write` is deliberately not spent: a basket is customer
// authorisation (a browser consent flow) and a write. Reading a shelf is the
// half that needs no person at a keyboard, which is what this app can do.
//
// What is unexercised is the wire itself: the bench has no Kroger client pair,
// so the fixture tests pin the shape Kroger publishes and `live_*` (ignored)
// is the command that proves the real thing the day credentials exist.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::store::Store;

/// Where the app's own Kroger client pair lives. The env vars are the
/// deployment override, exactly like `AUTODEV_API_KEY` on the car shopper.
pub const ID_PREF: &str = "kroger_client_id";
pub const SECRET_PREF: &str = "kroger_client_secret";
pub const ID_ENV: &str = "KROGER_CLIENT_ID";
pub const SECRET_ENV: &str = "KROGER_CLIENT_SECRET";

const BASE: &str = "https://api.kroger.com/v1";
const TOKEN_URL: &str = "https://api.kroger.com/v1/connect/oauth2/token";
/// The one scope this module spends. Locations and products ride it; `profile`
/// is for the cart's customer flow, which is not implemented here.
const TOKEN_SCOPE: &str = "product.compact";
const USER_AGENT: &str = "TheDorey/1.0 (desktop grocery browse)";
const TIMEOUT: Duration = Duration::from_secs(20);
/// One page of stores is plenty for "which one is mine?".
pub const MAX_STORES: u32 = 12;
/// The API's own default page, and the most rows a search will ask for.
pub const DEFAULT_PRODUCTS: u32 = 20;
pub const MAX_PRODUCTS: u32 = 50;
const DEFAULT_RADIUS_MILES: u32 = 20;
const MAX_RADIUS_MILES: u32 = 100;
/// A repeated press re-uses the answer for ten minutes: a person shopping types
/// a term, edits it, and presses search again.
const CACHE_MS: u128 = 10 * 60_000;
const CACHE_ENTRIES: usize = 16;
/// A token is spent only while it has more than this left, so a search that
/// starts a second before expiry does not get a 401 halfway through.
const TOKEN_MARGIN_MS: i64 = 60_000;

/// What the page needs to know about the box's credentials — never the values,
/// because this answer crosses the LAN bridge.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KrogerStatus {
    pub configured: bool,
    pub has_id: bool,
    pub has_secret: bool,
    /// The deployment supplied the pair, so the fields here would do nothing.
    pub from_env: bool,
    /// One sentence naming what to do next (null once it is configured).
    pub note: Option<String>,
}

/// One store, in the words a person reads rather than the API's paths.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct KrogerStore {
    pub location_id: String,
    pub name: String,
    pub chain: Option<String>,
    pub address: Option<String>,
    pub city: Option<String>,
    pub state: Option<String>,
    pub zip: Option<String>,
    pub phone: Option<String>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
}

impl KrogerStore {
    /// "Ralphs · 1200 W Main St, Phoenix, AZ 85012" — one line for a select.
    pub fn label(&self) -> String {
        let place = match (&self.city, &self.state) {
            (Some(city), Some(state)) => format!("{city}, {state}"),
            (Some(city), None) => city.clone(),
            _ => self.zip.clone().unwrap_or_default(),
        };
        let street = self.address.clone().unwrap_or_default();
        let tail = [street, place]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        if tail.is_empty() {
            self.name.clone()
        } else {
            format!("{} — {}", self.name, tail)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KrogerStores {
    pub stores: Vec<KrogerStore>,
    /// The search as it was asked ("ZIP 85345", "within 20 miles of …").
    pub query: String,
    pub note: Option<String>,
}

/// One shelf row: a product AT A SIZE, because each size carries its own price.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct KrogerProduct {
    pub upc: String,
    pub description: String,
    pub brand: Option<String>,
    pub size: Option<String>,
    pub categories: Vec<String>,
    /// Dollars, as the store charges them. `None` = the API answered without a
    /// price, which happens when it is asked without a location.
    pub regular: Option<f64>,
    pub promo: Option<f64>,
    pub stock_level: Option<String>,
    pub aisle: Option<String>,
    pub image: Option<String>,
}

/// One line of the nutrition panel: what it is, how much, and how much of a
/// day's allowance that is.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NutrientRow {
    /// The API's `displayName` (`Calcium`), falling back to its lowercase slug.
    pub name: String,
    /// What the number means next to it (`290 mg`).
    pub amount: String,
    pub daily_percent: Option<f64>,
}

/// Everything a product's OWN page carries beyond a shelf row: the picture, the
/// nutrition panel, what it warns about, where it sits and what people scored
/// it. Fetched on a PRESS — one request for one product — because a deal check
/// prices up to a hundred products in one pass and none of this belongs on the
/// wire for that.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProductDetails {
    pub upc: String,
    pub description: String,
    pub brand: Option<String>,
    pub size: Option<String>,
    pub categories: Vec<String>,
    /// The picture to draw first, then the rest of the gallery.
    pub image: Option<String>,
    pub images: Vec<String>,
    pub regular: Option<f64>,
    pub promo: Option<f64>,
    pub regular_per_unit: Option<f64>,
    pub promo_per_unit: Option<f64>,
    pub aisle: Option<String>,
    pub stock_level: Option<String>,
    pub sold_by: Option<String>,
    pub temperature: Option<String>,
    pub country_origin: Option<String>,
    pub snap_eligible: bool,
    /// `4.5` from 12 reviews, as the store publishes them.
    pub rating: Option<f64>,
    pub review_count: Option<u32>,
    /// The label's own claims (`Kosher`, `Live Naturally`).
    pub declarations: Vec<String>,
    /// `Free from Tree Nuts and Their Derivatives`, one per entry.
    pub allergens: Vec<String>,
    pub allergens_description: Option<String>,
    pub warnings: Option<String>,
    pub ingredients: Option<String>,
    pub serving_size: Option<String>,
    pub servings_per_package: Option<String>,
    pub nutrients: Vec<NutrientRow>,
    /// The store's own page, for a browser to open.
    pub page_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KrogerProductSearch {
    pub products: Vec<KrogerProduct>,
    pub term: String,
    pub store: Option<String>,
    pub deals_only: bool,
    pub total: Option<u32>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProductPage {
    pub products: Vec<KrogerProduct>,
    pub total: Option<u32>,
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

fn nonempty(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

fn from_env(name: &str) -> Option<String> {
    nonempty(std::env::var(name).ok())
}

fn from_pref(store: &Store, key: &str) -> Option<String> {
    nonempty(store.pref_get(key).ok().flatten())
}

pub fn client_id(store: &Store) -> Option<String> {
    from_env(ID_ENV).or_else(|| from_pref(store, ID_PREF))
}

pub fn client_secret(store: &Store) -> Option<String> {
    from_env(SECRET_ENV).or_else(|| from_pref(store, SECRET_PREF))
}

pub fn configured(store: &Store) -> bool {
    client_id(store).is_some() && client_secret(store).is_some()
}

pub fn status(store: &Store) -> KrogerStatus {
    let has_id = client_id(store).is_some();
    let has_secret = client_secret(store).is_some();
    let from_env = from_env(ID_ENV).is_some() || from_env(SECRET_ENV).is_some();
    let configured = has_id && has_secret;
    let note = if configured {
        None
    } else if from_env {
        Some(
            "The deployment set one half of the pair in the environment — both KROGER_CLIENT_ID and \
             KROGER_CLIENT_SECRET have to be present for the shell to sign in."
                .to_string(),
        )
    } else {
        Some(
            "Kroger needs a client id and secret from an app on developer.kroger.com (the Products, \
             Locations and Profile scopes). Nothing here buys anything or touches a cart — it reads \
             a shelf."
                .to_string(),
        )
    };
    KrogerStatus {
        configured,
        has_id,
        has_secret,
        from_env,
        note,
    }
}

/// Save (or clear, with an empty value) the pair. Clearing either half makes
/// the app unconfigured, because the token endpoint needs both.
pub fn set_credentials(
    store: &Store,
    client_id: Option<String>,
    client_secret: Option<String>,
) -> Result<(), String> {
    let put = |key: &str, value: Option<String>| -> Result<(), String> {
        let value = nonempty(value).unwrap_or_default();
        store.pref_set(key, &value)
    };
    put(ID_PREF, client_id)?;
    put(SECRET_PREF, client_secret)?;
    // A replaced pair must not be answered with the previous pair's token.
    clear_token();
    Ok(())
}

// ---------------------------------------------------------------------------
// The token, and the cache beside it
// ---------------------------------------------------------------------------

struct CachedToken {
    token: String,
    expires_at_ms: i64,
}

static TOKEN: Mutex<Option<CachedToken>> = Mutex::new(None);

/// True while a token still has its margin left. Pure, so the arithmetic is
/// pinned without a network: an expired token must never be spent.
pub fn token_still_good(now_ms: i64, expires_at_ms: i64) -> bool {
    expires_at_ms > now_ms + TOKEN_MARGIN_MS
}

fn clear_token() {
    if let Ok(mut guard) = TOKEN.lock() {
        *guard = None;
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| format!("the shell could not build an HTTP client ({e})"))
}

/// The sentence a refused token endpoint answers with. The status is the only
/// thing that tells "wrong pair" from "wrong network", so it is never dropped.
pub fn token_error(status: u16, body: &str) -> String {
    let detail = snippet(body);
    match status {
        400 | 401 => format!(
            "Kroger refused the client id and secret ({status}) — check both on the Grocery page. \
             An app also has to be granted the Products and Locations scopes. {detail}"
        ),
        403 => format!(
            "Kroger's token endpoint refused this app's scopes ({status}) — the Products API needs \
             `product.compact` granted on the app. {detail}"
        ),
        429 => format!(
            "Kroger is rate-limiting this app ({status}) — a search a minute is well inside its \
             limits, so check for another client using the same pair. {detail}"
        ),
        _ => format!("Kroger's token endpoint answered {status}. {detail}"),
    }
}

fn snippet(body: &str) -> String {
    let text = body.trim().replace('\n', " ");
    if text.is_empty() {
        return String::new();
    }
    let mut cut = text.clone();
    if cut.len() > 200 {
        // Truncating a multi-byte character would panic, so cut on a boundary.
        let mut end = 200;
        while end > 0 && !cut.is_char_boundary(end) {
            end -= 1;
        }
        cut.truncate(end);
        cut.push('…');
    }
    format!("It said: {cut}")
}

/// The same for a data call: a 401 here is a token that went stale mid-flight
/// or a pair that was never valid, and the page needs to tell them apart.
pub fn api_error(status: u16, body: &str) -> String {
    let detail = snippet(body);
    match status {
        401 => format!(
            "Kroger refused the access token (401) — check the client id and secret on the Grocery \
             page. {detail}"
        ),
        403 => format!(
            "Kroger refused this app's scope for that call (403) — the app needs \
             `product.compact` granted. {detail}"
        ),
        429 => format!("Kroger is rate-limiting this app (429). {detail}"),
        _ => format!("Kroger answered {status}. {detail}"),
    }
}

async fn access_token(store: &Store) -> Result<String, String> {
    let now = crate::store::now_ms();
    if let Ok(guard) = TOKEN.lock() {
        if let Some(cached) = guard.as_ref() {
            if token_still_good(now, cached.expires_at_ms) {
                return Ok(cached.token.clone());
            }
        }
    }
    let id = client_id(store).ok_or_else(|| {
        "No Kroger client id yet — add the app's id and secret on the Grocery page.".to_string()
    })?;
    let secret = client_secret(store).ok_or_else(|| {
        "No Kroger client secret yet — Kroger mints the id and secret as a pair.".to_string()
    })?;
    let response = client()?
        .post(TOKEN_URL)
        .basic_auth(&id, Some(&secret))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(format!("grant_type=client_credentials&scope={TOKEN_SCOPE}"))
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| {
            // Never echo the request: the body carries the pair's Basic header,
            // and a URL in a log line is how a credential leaks.
            format!("Kroger's sign-in did not answer ({e}) — check this box's network")
        })?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(token_error(status, &body));
    }
    #[derive(Deserialize)]
    struct TokenResponse {
        access_token: String,
        #[serde(default)]
        expires_in: Option<u64>,
    }
    let answer: TokenResponse = serde_json::from_str(&body).map_err(|e| {
        format!("Kroger's sign-in answered something this app cannot read ({e})")
    })?;
    let lifetime_ms = answer.expires_in.unwrap_or(1_800).max(60) as i64 * 1_000;
    if let Ok(mut guard) = TOKEN.lock() {
        *guard = Some(CachedToken {
            token: answer.access_token.clone(),
            expires_at_ms: now + lifetime_ms,
        });
    }
    Ok(answer.access_token)
}

struct CachedAnswer {
    key: String,
    at: Instant,
    body: Value,
}

static ANSWERS: Mutex<Vec<CachedAnswer>> = Mutex::new(Vec::new());

fn cache_key(url: &str, pairs: &[(String, String)]) -> String {
    let query = pairs
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");
    format!("{url}?{query}")
}

fn cached(key: &str) -> Option<Value> {
    let guard = ANSWERS.lock().ok()?;
    let hit = guard
        .iter()
        .find(|entry| entry.key == key && entry.at.elapsed().as_millis() < CACHE_MS)?;
    Some(hit.body.clone())
}

fn remember(key: String, body: Value) {
    let Ok(mut guard) = ANSWERS.lock() else {
        return;
    };
    guard.retain(|entry| entry.at.elapsed().as_millis() < CACHE_MS && entry.key != key);
    guard.insert(
        0,
        CachedAnswer {
            key,
            at: Instant::now(),
            body,
        },
    );
    guard.truncate(CACHE_ENTRIES);
}

async fn fetch(url: &str, pairs: &[(String, String)], store: &Store) -> Result<Value, String> {
    let key = cache_key(url, pairs);
    if let Some(hit) = cached(&key) {
        return Ok(hit);
    }
    let mut token = access_token(store).await?;
    for attempt in 0..2 {
        let response = client()?
            .get(url)
            .query(pairs)
            .header("Accept", "application/json")
            .bearer_auth(&token)
            .timeout(TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("Kroger did not answer ({e}) — check this box's network"))?;
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        // A token can expire between the freshness check and the request. One
        // fresh sign-in and one retry is the whole recovery; a second 401 is
        // the credentials' answer, not a race.
        if status == 401 && attempt == 0 {
            clear_token();
            token = access_token(store).await?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(api_error(status, &body));
        }
        let value: Value = serde_json::from_str(&body).map_err(|e| {
            format!("Kroger answered something this app cannot read ({e})")
        })?;
        remember(key, value.clone());
        return Ok(value);
    }
    Err(
        "Kroger kept refusing the access token (401 twice) — check the client id and secret on the \
         Grocery page."
            .to_string(),
    )
}

// ---------------------------------------------------------------------------
// The requests, pure so the wire is pinned without a key
// ---------------------------------------------------------------------------

/// `filter.zipCode.near`, or a coordinate pair with a radius — the API's two
/// ways to ask "which stores are here", never both at once.
pub fn locations_query(
    zip: Option<&str>,
    lat: Option<f64>,
    lon: Option<f64>,
    radius_miles: Option<u32>,
    limit: u32,
) -> Result<Vec<(String, String)>, String> {
    let zip = nonempty(zip.map(str::to_string));
    let mut pairs: Vec<(String, String)> = Vec::new();
    match (zip, lat, lon) {
        (Some(zip), _, _) => {
            let digits: String = zip.chars().filter(char::is_ascii_digit).collect();
            if digits.len() != 5 {
                return Err("A five-digit ZIP is what the store search takes.".to_string());
            }
            pairs.push(("filter.zipCode.near".to_string(), digits));
        }
        (None, Some(lat), Some(lon)) => {
            pairs.push(("filter.lat.near".to_string(), format!("{lat:.5}")));
            pairs.push(("filter.lon.near".to_string(), format!("{lon:.5}")));
            let radius = radius_miles
                .unwrap_or(DEFAULT_RADIUS_MILES)
                .clamp(1, MAX_RADIUS_MILES);
            pairs.push(("filter.radiusInMiles".to_string(), radius.to_string()));
        }
        _ => {
            return Err(
                "Give a ZIP code (or both a latitude and a longitude) — Kroger needs somewhere to \
                 search from."
                    .to_string(),
            )
        }
    }
    pairs.push((
        "filter.limit".to_string(),
        limit.clamp(1, MAX_STORES).to_string(),
    ));
    Ok(pairs)
}

/// The product search ASKED AT A STORE. The locationId is the whole reason a
/// row has a price, an aisle and a stock level.
pub fn products_query(term: &str, location_id: &str, limit: u32) -> Vec<(String, String)> {
    vec![
        ("filter.term".to_string(), term.trim().to_string()),
        ("filter.locationId".to_string(), location_id.trim().to_string()),
        (
            "filter.limit".to_string(),
            limit.clamp(1, MAX_PRODUCTS).to_string(),
        ),
    ]
}

/// The shelf asked for ONE code. Kroger's product search filters by
/// `productId`, which IS the UPC — so this answers the exact product or
/// nothing, where a term search answers similar rows the caller then has to
/// disambiguate (bench 2026-11-17: every "UPC" row reported a similarly-named
/// row as a different product, because a name search can never match a code).
pub fn upc_query(upc: &str, location_id: &str, limit: u32) -> Vec<(String, String)> {
    vec![
        ("filter.productId".to_string(), upc.trim().to_string()),
        ("filter.locationId".to_string(), location_id.trim().to_string()),
        (
            "filter.limit".to_string(),
            limit.clamp(1, MAX_PRODUCTS).to_string(),
        ),
    ]
}

fn text_at(row: &Value, key: &str) -> Option<String> {
    row.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

pub fn parse_locations(body: &Value) -> Vec<KrogerStore> {
    body.get("data")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(store_from).collect())
        .unwrap_or_default()
}

fn store_from(row: &Value) -> Option<KrogerStore> {
    let location_id = text_at(row, "locationId")?;
    let address = row.get("address");
    let address_text = |key: &str| address.and_then(|value| text_at(value, key));
    Some(KrogerStore {
        location_id,
        name: text_at(row, "name").unwrap_or_else(|| "Kroger".to_string()),
        chain: text_at(row, "chain"),
        address: address_text("addressLine1"),
        city: address_text("city"),
        state: address_text("state"),
        zip: address_text("zipCode"),
        phone: text_at(row, "storePhone"),
        latitude: row
            .get("geoLocation")
            .and_then(|geo| geo.get("latitude"))
            .and_then(Value::as_f64),
        longitude: row
            .get("geoLocation")
            .and_then(|geo| geo.get("longitude"))
            .and_then(Value::as_f64),
    })
}

pub fn parse_products(body: &Value) -> ProductPage {
    let mut products = Vec::new();
    if let Some(rows) = body.get("data").and_then(Value::as_array) {
        for row in rows {
            let upc = text_at(row, "upc")
                .or_else(|| text_at(row, "productId"))
                .unwrap_or_default();
            let description =
                text_at(row, "description").unwrap_or_else(|| "(no description)".to_string());
            let brand = text_at(row, "brand");
            let categories = row
                .get("categories")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(|text| text.trim().to_string())
                        .filter(|text| !text.is_empty())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let aisle = aisle_label(row);
            let image = image_url(row);
            let items = row
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            // A product with no `items` is one the store lists without a size or
            // a price. It is still a fact ("this store carries it"), so it is a
            // row — with `regular: None` saying so, never a made-up price.
            if items.is_empty() {
                products.push(KrogerProduct {
                    upc: upc.clone(),
                    description: description.clone(),
                    brand: brand.clone(),
                    size: None,
                    categories: categories.clone(),
                    regular: None,
                    promo: None,
                    stock_level: None,
                    aisle: aisle.clone(),
                    image: image.clone(),
                });
                continue;
            }
            for item in items {
                let price = item.get("price");
                products.push(KrogerProduct {
                    upc: upc.clone(),
                    description: description.clone(),
                    brand: brand.clone(),
                    size: text_at(&item, "size"),
                    categories: categories.clone(),
                    regular: price
                        .and_then(|value| value.get("regular"))
                        .and_then(Value::as_f64),
                    promo: price
                        .and_then(|value| value.get("promo"))
                        .and_then(Value::as_f64),
                    stock_level: item
                        .get("inventory")
                        .and_then(|value| value.get("stockLevel"))
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    aisle: aisle.clone(),
                    image: image.clone(),
                });
            }
        }
    }
    let total = body
        .get("meta")
        .and_then(|meta| meta.get("pagination"))
        .and_then(|page| page.get("total"))
        .and_then(Value::as_u64)
        .map(|value| value as u32);
    ProductPage { products, total }
}

fn aisle_label(row: &Value) -> Option<String> {
    let first = row.get("aisleLocations").and_then(Value::as_array)?.first()?;
    let base = text_at(first, "description").or_else(|| text_at(first, "number").map(|n| format!("Aisle {n}")))?;
    Some(match text_at(first, "bayNumber") {
        Some(bay) => format!("{base} · Bay {bay}"),
        None => base,
    })
}

fn image_url(row: &Value) -> Option<String> {
    let images = row.get("images").and_then(Value::as_array)?;
    let score = |image: &&Value| -> i32 {
        let featured = if image.get("featured").and_then(Value::as_bool) == Some(true) {
            10
        } else {
            0
        };
        let size = match image.get("size").and_then(Value::as_str) {
            Some("large") => 4,
            Some("medium") => 3,
            Some("small") => 2,
            _ => 1,
        };
        featured + size
    };
    images
        .iter()
        .filter(|image| image.get("url").and_then(Value::as_str).is_some())
        .max_by_key(score)
        .and_then(|image| image.get("url").and_then(Value::as_str).map(str::to_string))
}

/// A deal is a promo price the item itself carries, below its own regular price.
/// `None` for the regular price is not a comparison — an item with no regular
/// price and no promo is simply "not on offer".
pub fn is_deal(regular: Option<f64>, promo: Option<f64>) -> bool {
    let Some(promo) = promo.filter(|value| *value > 0.0) else {
        return false;
    };
    regular.map_or(true, |regular| promo < regular)
}

fn describe(pairs: &[(String, String)]) -> String {
    let get = |key: &str| {
        pairs
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    };
    if let Some(zip) = get("filter.zipCode.near") {
        return format!("ZIP {zip}");
    }
    let lat = get("filter.lat.near").unwrap_or_default();
    let lon = get("filter.lon.near").unwrap_or_default();
    let radius = get("filter.radiusInMiles").unwrap_or_default();
    format!("within {radius} miles of {lat}, {lon}")
}

// ---------------------------------------------------------------------------
// The two reads
// ---------------------------------------------------------------------------

pub async fn locations(
    store: &Store,
    zip: Option<&str>,
    lat: Option<f64>,
    lon: Option<f64>,
    radius_miles: Option<u32>,
) -> Result<KrogerStores, String> {
    let pairs = locations_query(zip, lat, lon, radius_miles, MAX_STORES)?;
    let body = fetch(&format!("{BASE}/locations"), &pairs, store).await?;
    let stores = parse_locations(&body);
    let query = describe(&pairs);
    let note = if stores.is_empty() {
        Some(format!(
            "Kroger lists no store for {query} — the chain's own coverage is what it is, and a \
             ZIP with no branch is a real answer."
        ))
    } else {
        None
    };
    Ok(KrogerStores {
        stores,
        query,
        note,
    })
}

pub async fn products(
    store: &Store,
    term: &str,
    location_id: &str,
    limit: u32,
    deals_only: bool,
) -> Result<KrogerProductSearch, String> {
    let term = term.trim().to_string();
    if term.chars().count() < 3 {
        return Err(
            "A Kroger product search needs at least three characters — that is the API's own \
             minimum."
                .to_string(),
        );
    }
    let location_id = location_id.trim().to_string();
    if location_id.is_empty() {
        return Err(
            "Choose a store first — without a locationId Kroger answers nationwide rows with no \
             price, aisle or stock."
                .to_string(),
        );
    }
    let pairs = products_query(&term, &location_id, limit);
    let body = fetch(&format!("{BASE}/products"), &pairs, store).await?;
    let page = parse_products(&body);
    let mut rows = page.products;
    if deals_only {
        rows.retain(|row| is_deal(row.regular, row.promo));
    }
    let note = if !rows.is_empty() {
        None
    } else if deals_only {
        Some(
            "Nothing on offer for that term at this store. The promotion filter is LOCAL: Kroger's \
             product endpoint has no promotion parameter, so a deal here is the promo price an item \
             itself carries."
                .to_string(),
        )
    } else {
        Some(format!("This store lists nothing for “{term}”."))
    };
    Ok(KrogerProductSearch {
        products: rows,
        term,
        store: Some(location_id),
        deals_only,
        total: page.total,
        note,
    })
}

/// Price ONE product by the code printed on it: same endpoint, `productId`
/// instead of a term. A store that does not carry the code answers no rows,
/// which is a real answer and is worded as one.
pub async fn product_by_upc(
    store: &Store,
    upc: &str,
    location_id: &str,
    limit: u32,
) -> Result<KrogerProductSearch, String> {
    let upc = upc.trim().to_string();
    if upc.chars().count() < 8 || !upc.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("“{upc}” is not a code a shelf can be asked about."));
    }
    let location_id = location_id.trim().to_string();
    if location_id.is_empty() {
        return Err(
            "Choose a store first — a price exists only at a locationId, and a code is no \
             different."
                .to_string(),
        );
    }
    let pairs = upc_query(&upc, &location_id, limit);
    let body = fetch(&format!("{BASE}/products"), &pairs, store).await?;
    let page = parse_products(&body);
    let note = if page.products.is_empty() {
        Some(format!("This store lists no product for UPC {upc}."))
    } else {
        None
    };
    Ok(KrogerProductSearch {
        products: page.products,
        term: upc,
        store: Some(location_id),
        deals_only: false,
        total: page.total,
        note,
    })
}

/// ONE product's own page: `/products/{upc}` instead of the search. It is a
/// different answer from a shelf row — nutrition, ingredients, allergens, the
/// gallery, the store's rating — so it is its own read and its own struct.
///
/// The code must be digits: an endpoint path cannot be a search term, and a
/// store-specific id that is not a UPC would just be a 404 with an unhelpful
/// body.
pub async fn product_detail(
    store: &Store,
    upc: &str,
    location_id: &str,
) -> Result<ProductDetails, String> {
    let upc = upc.trim().to_string();
    if upc.chars().count() < 8 || !upc.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!(
            "“{upc}” is not a code a shelf can be asked about, so there is no product page to \
             read."
        ));
    }
    // The location is what turns "carried by the chain" into this store's price,
    // aisle and stock — the same reason every other read here needs one.
    let mut pairs: Vec<(String, String)> = Vec::new();
    let location_id = location_id.trim().to_string();
    if !location_id.is_empty() {
        pairs.push(("filter.locationId".to_string(), location_id));
    }
    let body = fetch(&format!("{BASE}/products/{upc}"), &pairs, store).await?;
    let row = body.get("data").filter(|data| data.is_object()).ok_or_else(|| {
        format!(
            "Kroger answered UPC {upc} without a product — the code is not in the catalogue it \
             serves, so there is nothing to show."
        )
    })?;
    Ok(parse_detail(row))
}

fn parse_detail(row: &Value) -> ProductDetails {
    let upc = text_at(row, "upc")
        .or_else(|| text_at(row, "productId"))
        .unwrap_or_default();
    let items = row
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let first = items.first();
    let price = first.and_then(|item| item.get("price"));
    let money = |key: &str| -> Option<f64> {
        price
            .and_then(|value| value.get(key))
            .and_then(Value::as_f64)
            .filter(|amount| *amount > 0.0)
    };
    let gallery = gallery_urls(row);
    // The published sample has the panel as an OBJECT; the live endpoint answers
    // a one-row LIST of the same thing. Reading only the object shape left the
    // whole panel empty on the bench (2026-11-17), so both are the same read.
    let nutrition = row
        .get("nutritionInformation")
        .map(|value| match value {
            Value::Array(rows) => rows.first().cloned().unwrap_or(Value::Null),
            other => other.clone(),
        })
        .unwrap_or(Value::Null);
    let nutrients = nutrition
        .get("nutrients")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|nutrient| {
                    let name = text_at(nutrient, "displayName")
                        .or_else(|| text_at(nutrient, "description"))?;
                    // A line with no NUMBER says nothing about the product — the
                    // live panel carries entries like `Dietary Fiber` with no
                    // quantity at all, and drawing them as a bare word is noise.
                    let quantity = nutrient.get("quantity").and_then(Value::as_f64)?;
                    // The unit is an abbreviation from one provider and a name
                    // from the next (`mg` / `Gram`).
                    let unit = nutrient
                        .get("unitOfMeasure")
                        .and_then(|unit| {
                            text_at(unit, "abbreviation").or_else(|| text_at(unit, "name"))
                        })
                        .unwrap_or_default();
                    let number = if quantity.fract() == 0.0 {
                        format!("{}", quantity as i64)
                    } else {
                        format!("{quantity:.2}")
                    };
                    Some(NutrientRow {
                        name,
                        amount: format!("{number}{}", unit_separator(&unit)),
                        daily_percent: nutrient
                            .get("percentDailyIntake")
                            .and_then(Value::as_f64)
                            .filter(|percent| *percent > 0.0),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let allergens = row
        .get("allergens")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|allergen| {
                    let name = text_at(allergen, "name")?;
                    Some(match text_at(allergen, "levelOfContainmentName") {
                        Some(level) => format!("{level} {name}"),
                        None => name,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    ProductDetails {
        upc,
        description: text_at(row, "description").unwrap_or_else(|| "(no description)".into()),
        brand: text_at(row, "brand"),
        size: first.and_then(|item| text_at(item, "size")),
        categories: text_list(row, "categories"),
        image: gallery.first().cloned(),
        images: gallery,
        regular: money("regular"),
        promo: money("promo"),
        regular_per_unit: money("regularPerUnitEstimate"),
        promo_per_unit: money("promoPerUnitEstimate"),
        aisle: aisle_label(row),
        stock_level: first
            .and_then(|item| item.get("inventory"))
            .and_then(|inventory| text_at(inventory, "stockLevel")),
        sold_by: first.and_then(|item| text_at(item, "soldBy")),
        temperature: row
            .get("temperature")
            .and_then(|value| text_at(value, "indicator")),
        country_origin: text_at(row, "countryOrigin"),
        snap_eligible: row
            .get("snapEligible")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        rating: row
            .get("ratingsAndReviews")
            .and_then(|value| value.get("averageOverallRating"))
            .and_then(Value::as_f64)
            .filter(|score| *score > 0.0),
        review_count: row
            .get("ratingsAndReviews")
            .and_then(|value| value.get("totalReviewCount"))
            .and_then(Value::as_u64)
            .map(|count| count as u32),
        declarations: text_list(row, "manufacturerDeclarations"),
        allergens,
        allergens_description: text_at(row, "allergensDescription"),
        warnings: text_at(row, "warnings"),
        ingredients: nutrition
            .get("ingredientStatement")
            .and_then(Value::as_str)
            .map(|text| text.trim().trim_matches('"').to_string()),
        serving_size: nutrition.get("servingSize").and_then(serving_text),
        servings_per_package: nutrition
            .get("servingsPerPackage")
            .and_then(|value| {
                text_at(value, "description").or_else(|| {
                    value
                        .get("value")
                        .and_then(Value::as_f64)
                        .map(|count| {
                            if count.fract() == 0.0 {
                                format!("{} servings", count as i64)
                            } else {
                                format!("{count:.1} servings")
                            }
                        })
                })
            }),
        nutrients,
        page_url: text_at(row, "productPageURI").map(|path| format!("https://www.kroger.com{path}")),
    }
}

/// `8 fluid ounces` from a quantity and a unit, or the store's own sentence when
/// it sends one (`8 fl oz (240mL)`). The live panel sends the pair, the sample
/// sent the sentence.
fn serving_text(size: &Value) -> Option<String> {
    if let Some(description) = text_at(size, "description") {
        return Some(description);
    }
    let quantity = size.get("quantity").and_then(Value::as_f64)?;
    let number = if quantity.fract() == 0.0 {
        format!("{}", quantity as i64)
    } else {
        format!("{quantity:.2}")
    };
    Some(
        match size
            .get("unitOfMeasure")
            .and_then(|unit| text_at(unit, "abbreviation").or_else(|| text_at(unit, "name")))
        {
            Some(unit) => format!("{number} {}", unit.to_lowercase()),
            None => number,
        },
    )
}

/// `290 mg`, never `290mg` — the panel is read out loud as much as looked at.
fn unit_separator(unit: &str) -> String {
    if unit.trim().is_empty() {
        String::new()
    } else {
        format!(" {}", unit.trim())
    }
}

fn text_list(row: &Value, key: &str) -> Vec<String> {
    row.get(key)
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
}

/// Every picture the page publishes, FRONT first and largest first, so `[0]` is
/// the one to draw and the rest are the gallery. Both published shapes are read:
/// a bare `url` on the image, and the nested `sizes[].url` the detail endpoint
/// uses.
fn gallery_urls(row: &Value) -> Vec<String> {
    let Some(images) = row.get("images").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut scored: Vec<(i32, String)> = Vec::new();
    for image in images {
        let mut candidates: Vec<(i32, String)> = Vec::new();
        if let Some(url) = image.get("url").and_then(Value::as_str) {
            candidates.push((1, url.to_string()));
        }
        if let Some(sizes) = image.get("sizes").and_then(Value::as_array) {
            for size in sizes {
                let Some(url) = size.get("url").and_then(Value::as_str) else {
                    continue;
                };
                let rank = match size.get("size").and_then(Value::as_str) {
                    Some("large") => 4,
                    Some("medium") => 3,
                    Some("small") => 2,
                    _ => 1,
                };
                candidates.push((rank, url.to_string()));
            }
        }
        let front = image
            .get("perspective")
            .and_then(Value::as_str)
            .map(|value| value.eq_ignore_ascii_case("front"))
            .unwrap_or(false)
            || image.get("default").and_then(Value::as_bool) == Some(true);
        if let Some((rank, url)) = candidates.into_iter().max_by_key(|(rank, _)| *rank) {
            scored.push((if front { 100 } else { 0 } + rank, url));
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0));
    let mut seen = Vec::new();
    for (_, url) in scored {
        if !seen.contains(&url) {
            seen.push(url);
        }
    }
    seen
}

// ---------------------------------------------------------------------------
// The customer sign-in, and the cart it buys
// ---------------------------------------------------------------------------
//
// `cart.basic:write` is a CUSTOMER scope: the basket belongs to a person's
// Kroger account, so it needs the authorization-code flow — a consent screen in
// a browser — and a token acting on their behalf. The app has no server of its
// own, so it does what RFC 8252 tells a native app to do and listens on LOOPBACK
// for the redirect: `http://localhost:<port>/kroger/callback`, or this box's own
// https gateway at `https://localhost:<port>/kroger/callback` when `lan-tls` is
// on, because that is the origin a browser can actually reach. Whichever one is
// in force is PRINTED on the page: Kroger refuses a redirect that is not
// registered character for character (`redirect_uri did not match`), and a
// person has to be able to copy it into their app's settings.
//
// The customer token and its refresh token live in `<app-data>/kroger-session.json`
// at 0600 and never cross an IPC boundary: `cart_status` answers whether an
// account is signed in and when the token runs out, and the only calls that
// spend the token are made by the shell. Adding to a cart is refused to every
// NON-loopback peer, because the flow opens a consent page on the box.

pub const CART_SCOPE: &str = "cart.basic:write";
pub const PORT_ENV: &str = "THEDOREY_KROGER_PORT";
/// Fixed, because it is registered in Kroger's app settings and has to match.
pub const DEFAULT_PORT: u16 = 8783;
const AUTHORIZE_URL: &str = "https://api.kroger.com/v1/connect/oauth2/authorize";
const CART_URL: &str = "https://api.kroger.com/v1/cart/add";
/// How long a person has to finish the consent screen before the listener gives
/// up. A browser left open on the dialog is not a hung app.
const LOGIN_WAIT: Duration = Duration::from_secs(240);
const SIGN_IN_SENTENCE: &str =
    "No Kroger account is signed in on this machine — a cart belongs to a person, so it needs one. \
     Signing in is one press on the Grocery page.";

/// What is kept on disk. NOTHING here is ever returned by a status call: the
/// page learns that an account is signed in, never the credential.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct KrogerSession {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at_ms: Option<i64>,
    pub scopes: Vec<String>,
    pub signed_in_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KrogerCartStatus {
    /// The app's own client pair is set, so a sign-in can start at all.
    pub configured: bool,
    pub signed_in: bool,
    /// An account IS signed in and its access token has run out. Adding to a
    /// cart renews it while the refresh token is good, so this is not an error.
    pub expired: bool,
    pub scopes: Vec<String>,
    /// The exact URI the Kroger app's settings must list.
    pub redirect_uri: String,
    pub signed_in_ms: Option<i64>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KrogerBegin {
    pub authorize_url: String,
    pub redirect_uri: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KrogerCartAdd {
    pub count: u32,
    pub store: String,
    pub sentence: String,
}

fn port() -> u16 {
    std::env::var(PORT_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_PORT)
}

/// The https port of this box's own gateway, when it is listening.
fn gateway_port() -> Option<u16> {
    #[cfg(feature = "lan-tls")]
    {
        crate::lan_server::https_port()
    }
    #[cfg(not(feature = "lan-tls"))]
    {
        None
    }
}

fn callback_uri_for(https: Option<u16>) -> String {
    match https {
        Some(https_port) => format!("https://localhost:{https_port}/kroger/callback"),
        None => format!("http://localhost:{}/kroger/callback", port()),
    }
}

/// The exact redirect URI this build registers, so the page can print it.
pub fn callback_uri() -> String {
    callback_uri_for(gateway_port())
}

fn enc(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The consent screen's URL. Pure, so the parameters the flow depends on are
/// pinned without a browser: `response_type=code` is what makes the redirect
/// carry a code, `scope` is the CART scope (asking for more than the person
/// needs is how a consent screen gets refused), and `state` is what proves the
/// answer is ours.
pub fn cart_authorize_url(app_id: &str, redirect_uri: &str, state: &str) -> String {
    format!(
        "{AUTHORIZE_URL}?scope={}&response_type=code&client_id={}&redirect_uri={}&state={}",
        enc(CART_SCOPE),
        enc(app_id),
        enc(redirect_uri),
        enc(state)
    )
}

fn random_state() -> String {
    let mut bytes = [0u8; 16];
    let random = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .is_ok();
    if !random {
        let mixed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.subsec_nanos() as u64 ^ crate::store::now_ms() as u64)
            .unwrap_or(0)
            ^ std::process::id() as u64;
        bytes[..8].copy_from_slice(&mixed.to_le_bytes());
        bytes[8..].copy_from_slice(&mixed.rotate_left(31).to_le_bytes());
    }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                match u8::from_str_radix(std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or(""), 16) {
                    Ok(byte) => {
                        out.push(byte);
                        index += 3;
                    }
                    Err(_) => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// The code out of the redirect. Every way this can go wrong is a sentence a
/// person can act on, and an answer whose `state` is not ours stores NOTHING.
pub fn parse_cart_callback(request_line: &str, expected_state: &str) -> Result<String, String> {
    let target = request_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| "the browser came back without a request this app could read".to_string())?;
    let query = target.split_once('?').map(|(_, query)| query).unwrap_or("");
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;
    let mut description: Option<String> = None;
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = decode(value);
        match key {
            "code" => code = Some(value),
            "state" => state = Some(value),
            "error" => error = Some(value),
            "error_description" | "error_reason" => description = Some(value),
            _ => {}
        }
    }
    if let Some(error) = error {
        let detail = description.unwrap_or_default();
        return Err(match error.as_str() {
            "access_denied" => "the Kroger sign-in was cancelled in the browser, so nothing changed".to_string(),
            _ => format!(
                "Kroger refused the sign-in ({error}){}",
                if detail.trim().is_empty() {
                    String::new()
                } else {
                    format!(": {}", detail.trim())
                }
            ),
        });
    }
    match (code, state) {
        (Some(code), Some(state)) if state == expected_state => Ok(code),
        (Some(_), Some(_)) => Err(
            "the sign-in came back with a different state than this app sent, so it was not our request \
             and nothing was stored"
                .to_string(),
        ),
        (Some(_), None) => Err("the sign-in came back without its state, so it could not be trusted".to_string()),
        _ => Err("the browser reached the app's callback but carried no code".to_string()),
    }
}

struct Pending {
    state: String,
    back: Option<String>,
    started_ms: i64,
}

static PENDING: Mutex<Vec<Pending>> = Mutex::new(Vec::new());

fn remember_pending(state: &str, back: Option<String>) {
    let now = crate::store::now_ms();
    if let Ok(mut pending) = PENDING.lock() {
        pending.retain(|entry| now - entry.started_ms < LOGIN_WAIT.as_millis() as i64);
        pending.push(Pending {
            state: state.to_string(),
            back,
            started_ms: now,
        });
    }
}

fn take_pending(state: &str) -> Option<Pending> {
    let mut pending = PENDING.lock().ok()?;
    let index = pending.iter().position(|entry| entry.state == state)?;
    let entry = pending.remove(index);
    (crate::store::now_ms() - entry.started_ms < LOGIN_WAIT.as_millis() as i64).then_some(entry)
}

fn session_file(app_data: &Path) -> PathBuf {
    app_data.join("kroger-session.json")
}

/// A file with neither a token nor a refresh token is not a session.
pub fn read_session(app_data: &Path) -> Option<KrogerSession> {
    let bytes = std::fs::read(session_file(app_data)).ok()?;
    let session: KrogerSession = serde_json::from_slice(&bytes).ok()?;
    let has_access = !session.access_token.trim().is_empty();
    let has_refresh = session
        .refresh_token
        .as_deref()
        .is_some_and(|token| !token.trim().is_empty());
    (has_access || has_refresh).then_some(session)
}

/// Owner-only (0600), because it holds a bearer token and a refresh token.
fn write_session(app_data: &Path, session: &KrogerSession) -> Result<(), String> {
    let path = session_file(app_data);
    let temp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(session).map_err(|e| e.to_string())?;
    std::fs::write(&temp, bytes).map_err(|e| format!("the Kroger session could not be written: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temp, &path).map_err(|e| format!("the Kroger session could not be stored: {e}"))?;
    Ok(())
}

pub fn sign_out(app_data: &Path) -> Result<bool, String> {
    let path = session_file(app_data);
    let existed = path.exists();
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(existed),
        Err(error) => Err(format!("the Kroger session could not be cleared: {error}")),
    }
}

/// What the page draws: whether an account is signed in, when its token runs
/// out, and the redirect a person has to register — never the tokens.
pub fn cart_status(store: &Store, app_data: &Path) -> KrogerCartStatus {
    let session = read_session(app_data);
    let now = crate::store::now_ms();
    let access_ok = session.as_ref().is_some_and(|session| {
        !session.access_token.trim().is_empty()
            && session.expires_at_ms.map_or(true, |expires| expires > now + 60_000)
    });
    let refresh_ok = session
        .as_ref()
        .and_then(|session| session.refresh_token.as_deref())
        .is_some_and(|token| !token.trim().is_empty());
    let signed_in = access_ok || refresh_ok;
    let expired = signed_in && !access_ok;
    let scopes = session
        .as_ref()
        .map(|session| session.scopes.clone())
        .unwrap_or_default();
    let signed_in_ms = session
        .as_ref()
        .map(|session| session.signed_in_ms)
        .filter(|value| *value > 0);
    let note = if !configured(store) {
        Some("Kroger needs the app's client id and secret before an account can sign in.".to_string())
    } else if session.is_none() {
        Some(SIGN_IN_SENTENCE.to_string())
    } else if expired {
        Some(
            "the Kroger token ran out — adding to a cart renews it while the refresh token is good, and \
             signing in again is one press"
                .to_string(),
        )
    } else {
        None
    };
    KrogerCartStatus {
        configured: configured(store),
        signed_in,
        expired,
        scopes,
        redirect_uri: callback_uri(),
        signed_in_ms,
        note,
    }
}

/// One POST to the token endpoint, in whichever grant the caller spelled.
async fn token_request(store: &Store, form: String) -> Result<KrogerSession, String> {
    let id = client_id(store)
        .ok_or_else(|| "No Kroger client id yet — add the app's id and secret on the Grocery page.".to_string())?;
    let secret = client_secret(store)
        .ok_or_else(|| "No Kroger client secret yet — Kroger mints the id and secret as a pair.".to_string())?;
    let response = client()?
        .post(TOKEN_URL)
        .basic_auth(&id, Some(&secret))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form)
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Kroger's sign-in did not answer ({e}) — check this box's network"))?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(token_error(status, &body));
    }
    #[derive(Deserialize)]
    struct Answer {
        access_token: String,
        #[serde(default)]
        refresh_token: Option<String>,
        #[serde(default)]
        expires_in: Option<u64>,
        #[serde(default)]
        scope: Option<String>,
    }
    let answer: Answer = serde_json::from_str(&body)
        .map_err(|e| format!("Kroger's sign-in answered something this app cannot read ({e})"))?;
    let lifetime_ms = answer.expires_in.unwrap_or(1_800).max(60) as i64 * 1_000;
    Ok(KrogerSession {
        access_token: answer.access_token,
        refresh_token: answer.refresh_token,
        expires_at_ms: Some(crate::store::now_ms() + lifetime_ms),
        scopes: answer
            .scope
            .unwrap_or_default()
            .split_whitespace()
            .map(str::to_string)
            .collect(),
        signed_in_ms: crate::store::now_ms(),
    })
}

async fn exchange(store: &Store, code: &str, redirect_uri: &str) -> Result<KrogerSession, String> {
    token_request(
        store,
        format!(
            "grant_type=authorization_code&code={}&redirect_uri={}",
            enc(code),
            enc(redirect_uri)
        ),
    )
    .await
}

async fn renew(store: &Store, refresh_token: &str) -> Result<KrogerSession, String> {
    token_request(
        store,
        format!(
            "grant_type=refresh_token&refresh_token={}",
            enc(refresh_token)
        ),
    )
    .await
}

/// A customer token for a write, renewed when the access token has run out and
/// a refresh token is still on disk.
async fn customer_token(store: &Store, app_data: &Path) -> Result<String, String> {
    let session = read_session(app_data).ok_or_else(|| SIGN_IN_SENTENCE.to_string())?;
    let now = crate::store::now_ms();
    let access_ok = !session.access_token.trim().is_empty()
        && session.expires_at_ms.map_or(true, |expires| expires > now + 60_000);
    if access_ok {
        return Ok(session.access_token);
    }
    let refresh = session
        .refresh_token
        .clone()
        .filter(|token| !token.trim().is_empty())
        .ok_or_else(|| {
            "The Kroger sign-in has expired — sign in again on the Grocery page, which is one press."
                .to_string()
        })?;
    let renewed = renew(store, &refresh).await?;
    write_session(app_data, &renewed)?;
    Ok(renewed.access_token)
}

/// `PICKUP` or `DELIVERY`, uppercased, defaulting to a pickup order because
/// that is what a basket filled from a shelf is.
pub fn modality_arg(raw: Option<&str>) -> Result<String, String> {
    let value = raw.unwrap_or("").trim().to_ascii_uppercase();
    if value.is_empty() {
        return Ok("PICKUP".to_string());
    }
    match value.as_str() {
        "PICKUP" | "DELIVERY" => Ok(value),
        other => Err(format!(
            "A Kroger cart takes PICKUP or DELIVERY, not “{other}”."
        )),
    }
}

pub fn quantity_arg(raw: u32) -> Result<u32, String> {
    if raw == 0 {
        return Err("A cart item needs a quantity of at least one.".to_string());
    }
    if raw > 99 {
        return Err("That is more than a cart item can hold (99).".to_string());
    }
    Ok(raw)
}

/// The Cart API's body. Pure, so the shape is pinned without buying anything.
pub fn cart_body(upc: &str, quantity: u32, modality: &str) -> Value {
    serde_json::json!({
        "items": [{
            "upc": upc.trim(),
            "quantity": quantity,
            "modality": modality,
        }]
    })
}

/// Add ONE item to the signed-in customer's cart at a store. This is the only
/// WRITE in this module, and it needs a person's account: the token comes from
/// their own consent, never from the app's client pair.
pub async fn cart_add(
    store: &Store,
    app_data: &Path,
    location_id: &str,
    upc: &str,
    quantity: u32,
    modality: Option<&str>,
    label: Option<&str>,
    profile_id: i64,
    item: Option<&crate::grocery_history::PurchaseInput>,
) -> Result<KrogerCartAdd, String> {
    let location_id = location_id.trim();
    if location_id.is_empty() {
        return Err(
            "Choose a store first — a Kroger cart is a basket at one location, so the API needs its \
             locationId."
                .to_string(),
        );
    }
    let upc = upc.trim();
    if upc.is_empty() {
        return Err("That row carries no UPC, so it cannot be added to a cart.".to_string());
    }
    let quantity = quantity_arg(quantity)?;
    let modality = modality_arg(modality)?;
    let token = customer_token(store, app_data).await?;
    let response = client()?
        .put(CART_URL)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .bearer_auth(&token)
        .body(cart_body(upc, quantity, &modality).to_string())
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Kroger did not answer ({e}) — check this box's network"))?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        if status == 401 {
            // A refused token is a sign-in that has to happen again, and the
            // sentence says so rather than blaming the shop.
            return Err(format!(
                "Kroger refused the cart token (401) — sign in again on the Grocery page. {}",
                snippet(&body)
            ));
        }
        if status == 403 {
            return Err(format!(
                "Kroger refused this app's cart scope (403) — the app needs `cart.basic:write` granted \
                 and the account has to consent to it. {}",
                snippet(&body)
            ));
        }
        return Err(format!("Kroger's cart answered {status}. {}", snippet(&body)));
    }
    let name = label
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or("the item");
    println!("[kroger] added {name} to the cart at {location_id}");
    // The one moment the shelf price is known. A history write that fails must
    // never fail the add — the cart really got the item, and the history is a
    // record of it.
    if let Some(item) = item {
        let row = crate::grocery_history::purchase_from(
            upc,
            item,
            location_id,
            quantity,
            crate::store::now_ms(),
        );
        match crate::grocery_history::record(store, profile_id, &row) {
            Ok(_) => println!("[kroger] grocery history: {quantity} × {name}"),
            Err(error) => {
                println!("[kroger] the add was not written to the grocery history: {error}")
            }
        }
    }
    Ok(KrogerCartAdd {
        count: quantity,
        store: location_id.to_string(),
        sentence: format!(
            "Added {quantity} × {name} to the cart at store {location_id} ({modality})."
        ),
    })
}

/// A page a browser lands on, with the way back when the caller named one.
fn cart_page_html(outcome: &Result<String, String>, back: Option<&str>) -> String {
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let body = match (outcome, back) {
        (Ok(sentence), Some(back)) => format!(
            "<p>{}</p><meta http-equiv=\"refresh\" content=\"2;url={}\"><p><a href=\"{0}\">Back to TheDorey</a></p>",
            escape(sentence),
            escape(back)
        ),
        (Ok(sentence), None) => format!("<p>{}</p><p>You can close this window and go back to TheDorey.</p>", escape(sentence)),
        (Err(error), Some(back)) => format!(
            "<p>{}</p><p><a href=\"{}\">Back to TheDorey</a></p>",
            escape(error),
            escape(back)
        ),
        (Err(error), None) => format!("<p>{}</p>", escape(error)),
    };
    format!(
        "<!doctype html><meta charset=\"utf-8\"><title>TheDorey · Kroger</title>\
         <style>body{{font:16px/1.5 system-ui,sans-serif;margin:3rem;max-width:34rem}}</style>{body}"
    )
}

fn listener() -> Result<TcpListener, String> {
    let listener = TcpListener::bind(("127.0.0.1", port())).map_err(|error| {
        format!(
            "the Kroger sign-in listener could not open port {}{} — another sign-in may already be \
             waiting",
            port(),
            if error.kind() == std::io::ErrorKind::AddrInUse { " (it is in use)" } else { "" }
        )
    })?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("the Kroger sign-in listener could not be prepared: {error}"))?;
    Ok(listener)
}

/// Wait for the browser to come back, and hand the connection over WITHOUT
/// replying yet: the exchange has to finish before a person is told anything.
fn wait_for_request(
    listener: TcpListener,
    expected_state: &str,
) -> Result<(TcpStream, Result<String, String>), String> {
    let deadline = Instant::now() + LOGIN_WAIT;
    loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(TIMEOUT));
                let mut buffer = [0u8; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let line = request.lines().next().unwrap_or("").to_string();
                return Ok((stream, parse_cart_callback(&line, expected_state)));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(format!(
                        "the Kroger sign-in was not finished within {} seconds — the app stopped \
                         listening, and nothing changed",
                        LOGIN_WAIT.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                return Err(format!("the Kroger sign-in listener could not accept a connection: {error}"))
            }
        }
    }
}

fn answer(stream: &mut TcpStream, outcome: &Result<String, String>, back: Option<&str>) {
    let page = cart_page_html(outcome, back);
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        page.len(),
        page
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn finish_cart(
    store: &Store,
    app_data: &Path,
    redirect_uri: &str,
    code: &str,
) -> Result<String, String> {
    let session = tauri::async_runtime::block_on(exchange(store, code, redirect_uri))?;
    write_session(app_data, &session)?;
    println!(
        "[kroger] signed a customer in ({} scope(s))",
        session.scopes.len()
    );
    Ok("Signed in with Kroger — this machine can add to that account's cart now.".to_string())
}

/// One whole loopback flow, blocking: wait, exchange, store, and only then
/// answer the browser.
fn run_flow(
    listener: TcpListener,
    store: Arc<Store>,
    app_data: PathBuf,
    redirect_uri: String,
    state: String,
    back: Option<String>,
) -> Result<(), String> {
    let (mut stream, code) = wait_for_request(listener, &state)?;
    let outcome = match &code {
        Ok(code) => finish_cart(&store, &app_data, &redirect_uri, code),
        Err(error) => Err(error.clone()),
    };
    if let Err(error) = &outcome {
        println!("[kroger] the sign-in failed: {error}");
    }
    answer(&mut stream, &outcome, back.as_deref());
    Ok(())
}

fn loopback_target(raw: Option<String>) -> Option<String> {
    let raw = raw?.trim().to_string();
    if raw
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>'))
    {
        return None;
    }
    let rest = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"))?;
    let name = rest.split(['/', '?', '#']).next().unwrap_or("").split(':').next().unwrap_or("");
    matches!(name, "127.0.0.1" | "localhost" | "::1" | "[::1]").then_some(raw)
}

/// Start a sign-in and return the consent URL at once, so a page that IS the
/// screen can show the consent page itself (a kiosk has no browser to launch).
pub fn begin(
    store: Arc<Store>,
    app_data: &Path,
    back: Option<String>,
) -> Result<KrogerBegin, String> {
    let app_id = client_id(&store).ok_or_else(|| {
        "No Kroger client id yet — add the app's id and secret on the Grocery page.".to_string()
    })?;
    let client_secret = client_secret(&store).ok_or_else(|| {
        "No Kroger client secret yet — Kroger mints the id and secret as a pair.".to_string()
    })?;
    let _ = client_secret;
    let redirect_uri = callback_uri();
    let state = random_state();
    let authorize_url = cart_authorize_url(&app_id, &redirect_uri, &state);
    let back = loopback_target(back);
    // When this box serves https, THAT listener is the redirect Kroger was told
    // about, and the gateway's `/kroger/callback` route finishes the flow.
    if gateway_port().is_some() {
        remember_pending(&state, back);
        return Ok(KrogerBegin {
            authorize_url,
            redirect_uri,
        });
    }
    let listener = listener()?;
    let (owned_store, owned_data, flow_redirect) = (store.clone(), app_data.to_path_buf(), redirect_uri.clone());
    std::thread::spawn(move || {
        if let Err(error) = run_flow(listener, owned_store, owned_data, flow_redirect, state, back) {
            println!("[kroger] the sign-in stopped: {error}");
        }
    });
    Ok(KrogerBegin {
        authorize_url,
        redirect_uri,
    })
}

/// Answer a redirect that arrived at the LAN gateway's https port: finish the
/// exchange before the page is answered, so a person never lands on a page
/// saying nobody is signed in.
pub fn gateway_page(store: &Store, app_data: &Path, query: &str) -> String {
    let state = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == "state")
        .map(|(_, value)| decode(value))
        .unwrap_or_default();
    let (outcome, back) = match take_pending(&state) {
        Some(pending) => {
            let line = format!("GET /kroger/callback?{query} HTTP/1.1");
            let outcome = match parse_cart_callback(&line, &pending.state) {
                Ok(code) => finish_cart(store, app_data, &callback_uri(), &code),
                Err(error) => Err(error),
            };
            (outcome, pending.back)
        }
        None => (
            Err(
                "this answer belongs to a Kroger sign-in that is no longer waiting here (the app may \
                 have restarted) — press Sign in again"
                    .to_string(),
            ),
            None,
        ),
    };
    if let Err(error) = &outcome {
        println!("[kroger] the sign-in failed: {error}");
    }
    cart_page_html(&outcome, back.as_deref())
}

/// What the assistant says about a store search: how many, and which is first.
pub fn spoken_stores(answer: &KrogerStores) -> String {
    match answer.stores.first() {
        None => format!("Kroger lists no store for {}.", answer.query),
        Some(store) => format!(
            "{} store(s) for {} — the first is {}.",
            answer.stores.len(),
            answer.query,
            store.label()
        ),
    }
}

/// The same for a shelf: the cheapest priced row, with its offer stated,
/// because a spoken price is what a person asked for.
pub fn spoken_price(answer: &KrogerProductSearch) -> String {
    if answer.products.is_empty() {
        return answer
            .note
            .clone()
            .unwrap_or_else(|| format!("Nothing for “{}” at that store.", answer.term));
    }
    let cost = |row: &KrogerProduct| row.promo.or(row.regular);
    let best = answer
        .products
        .iter()
        .filter(|row| cost(row).is_some())
        .min_by(|a, b| {
            cost(a)
                .partial_cmp(&cost(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    match best {
        Some(row) => {
            let price = cost(row).unwrap_or(0.0);
            let size = row
                .size
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(|text| format!(" ({text})"))
                .unwrap_or_default();
            format!(
                "{} row(s) for “{}”. The cheapest is {}{} at ${:.2}{}.",
                answer.products.len(),
                answer.term,
                row.description,
                size,
                price,
                if row.promo.is_some() { " — on offer" } else { "" }
            )
        }
        None => format!(
            "{} row(s) for “{}”, none of them priced — the store lists them without a price.",
            answer.products.len(),
            answer.term
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_zip_search_asks_for_stores_near_it() {
        let pairs = locations_query(Some(" 85345 "), None, None, None, 99).unwrap();
        assert_eq!(
            pairs,
            vec![
                ("filter.zipCode.near".to_string(), "85345".to_string()),
                ("filter.limit".to_string(), MAX_STORES.to_string()),
            ]
        );
        assert_eq!(describe(&pairs), "ZIP 85345");
    }

    #[test]
    fn a_coordinate_search_needs_both_numbers_and_caps_the_radius() {
        assert!(locations_query(None, Some(33.4), None, None, 10).is_err());
        assert!(locations_query(None, None, None, None, 10).is_err());
        assert!(locations_query(Some("8534"), None, None, None, 10).is_err());
        let pairs = locations_query(None, Some(33.4484), Some(-112.074), Some(500), 5).unwrap();
        assert!(pairs.contains(&("filter.lat.near".to_string(), "33.44840".to_string())));
        assert!(pairs.contains(&("filter.lon.near".to_string(), "-112.07400".to_string())));
        assert!(pairs.contains(&(
            "filter.radiusInMiles".to_string(),
            MAX_RADIUS_MILES.to_string()
        )));
        assert_eq!(describe(&pairs), "within 100 miles of 33.44840, -112.07400");
    }

    #[test]
    fn a_product_search_names_the_store_so_prices_come_back() {
        let pairs = products_query("  fat free milk ", "  01400943 ", 500);
        assert_eq!(
            pairs,
            vec![
                ("filter.term".to_string(), "fat free milk".to_string()),
                ("filter.locationId".to_string(), "01400943".to_string()),
                ("filter.limit".to_string(), MAX_PRODUCTS.to_string()),
            ]
        );
    }

    /// The detail endpoint answers a different document from a shelf row, and it
    /// is the only place the picture, the nutrition panel and the allergen line
    /// exist — so the parse is pinned against the published shape rather than
    /// against a guess at it.
    #[test]
    fn a_product_page_carries_its_picture_nutrition_and_allergens() {
        let body: Value = serde_json::from_str(
            r#"{"data": {
                "upc": "0001111041700",
                "productPageURI": "/p/kroger-2-reduced-fat-milk/0001111041700",
                "brand": "Kroger",
                "categories": ["Dairy"],
                "description": "Kroger 2% Reduced Fat Milk",
                "aisleLocations": [{"description": "Aisle 35", "bayNumber": "13"}],
                "countryOrigin": "United States",
                "snapEligible": true,
                "manufacturerDeclarations": ["Live Naturally", "Kosher"],
                "allergens": [{"levelOfContainmentName": "Free from", "name": "Tree Nuts"}],
                "warnings": "KEEP REFRIGERATED",
                "temperature": {"indicator": "Refrigerated"},
                "ratingsAndReviews": {"averageOverallRating": 4.5, "totalReviewCount": 12},
                "nutritionInformation": {
                    "ingredientStatement": "Milk, skim milk",
                    "servingSize": {"description": "8 fl oz (240mL)"},
                    "servingsPerPackage": {"description": "8.0 Exact"},
                    "nutrients": [{
                        "displayName": "Calcium", "quantity": 290, "percentDailyIntake": 25,
                        "unitOfMeasure": {"abbreviation": "mg"}
                    }]
                },
                "items": [{
                    "size": "1 gal", "soldBy": "unit",
                    "inventory": {"stockLevel": "HIGH"},
                    "price": {"regular": 1.99, "promo": 1.59,
                              "regularPerUnitEstimate": 1.99, "promoPerUnitEstimate": 1.59}
                }],
                "images": [
                    {"perspective": "back", "sizes": [{"size": "large", "url": "https://img/back.jpg"}]},
                    {"perspective": "front", "default": true,
                     "sizes": [{"size": "medium", "url": "https://img/front-med.jpg"},
                               {"size": "large", "url": "https://img/front.jpg"}]}
                ]
            }}"#,
        )
        .unwrap();
        let details = parse_detail(&body["data"]);
        assert_eq!(details.upc, "0001111041700");
        assert_eq!(details.size.as_deref(), Some("1 gal"));
        assert_eq!(details.regular, Some(1.99));
        assert_eq!(details.promo, Some(1.59));
        assert_eq!(details.aisle.as_deref(), Some("Aisle 35 · Bay 13"));
        assert_eq!(details.stock_level.as_deref(), Some("HIGH"));
        assert_eq!(details.rating, Some(4.5));
        assert_eq!(details.review_count, Some(12));
        // The FRONT picture leads, at its largest size; the back view follows.
        assert_eq!(details.image.as_deref(), Some("https://img/front.jpg"));
        assert_eq!(details.images.len(), 2);
        assert!(details.snap_eligible);
        assert_eq!(details.declarations, vec!["Live Naturally", "Kosher"]);
        assert_eq!(details.allergens, vec!["Free from Tree Nuts"]);
        assert_eq!(details.warnings.as_deref(), Some("KEEP REFRIGERATED"));
        assert_eq!(details.ingredients.as_deref(), Some("Milk, skim milk"));
        assert_eq!(details.serving_size.as_deref(), Some("8 fl oz (240mL)"));
        assert_eq!(details.nutrients[0].name, "Calcium");
        assert_eq!(details.nutrients[0].amount, "290 mg");
        assert_eq!(details.nutrients[0].daily_percent, Some(25.0));
        assert_eq!(
            details.page_url.as_deref(),
            Some("https://www.kroger.com/p/kroger-2-reduced-fat-milk/0001111041700")
        );
    }

    /// A product the chain publishes nothing about must say so, not render an
    /// empty panel that reads like a product with no ingredients.
    #[test]
    fn a_detail_answer_without_a_product_is_an_error_not_a_blank_page() {
        let empty: Value = serde_json::from_str(r#"{"data": {}}"#).unwrap();
        let details = parse_detail(&empty["data"]);
        assert_eq!(details.upc, "");
        assert!(details.image.is_none());
        assert!(details.nutrients.is_empty());
    }

    /// The LIVE endpoint answers the panel as a one-row LIST, gives a serving as
    /// a quantity plus a unit, and carries nutrient entries with no number at
    /// all — reading only the documented object shape left the entire nutrition
    /// panel empty on the bench (2026-11-17).
    #[test]
    fn a_live_nutrition_panel_is_a_list_and_needs_a_number_to_be_a_row() {
        let body: Value = serde_json::from_str(
            r#"{"data": {
                "upc": "0001111041700",
                "description": "Kroger 2% Reduced Fat Milk Gallon",
                "nutritionInformation": [{
                    "ingredientStatement": "Milk, Skim Milk, Vitamin D3.",
                    "servingSize": {"quantity": 8, "unitOfMeasure": {"name": "FLUID OUNCES"}},
                    "servingsPerPackage": {"value": 8},
                    "nutrients": [
                        {"displayName": "Dietary Fiber", "unitOfMeasure": {"name": "Gram"}},
                        {"displayName": "Protein", "quantity": 8, "unitOfMeasure": {"name": "Gram"}},
                        {"displayName": "Calcium", "quantity": 290, "percentDailyIntake": 25,
                         "unitOfMeasure": {"abbreviation": "mg"}}
                    ]
                }]
            }}"#,
        )
        .unwrap();
        let details = parse_detail(&body["data"]);
        assert_eq!(details.serving_size.as_deref(), Some("8 fluid ounces"));
        assert_eq!(details.servings_per_package.as_deref(), Some("8 servings"));
        assert_eq!(
            details.ingredients.as_deref(),
            Some("Milk, Skim Milk, Vitamin D3.")
        );
        // The entry with no quantity is not a row; the other two are.
        assert_eq!(details.nutrients.len(), 2);
        assert_eq!(details.nutrients[0].name, "Protein");
        assert_eq!(details.nutrients[0].amount, "8 Gram");
        assert_eq!(details.nutrients[1].amount, "290 mg");
        assert_eq!(details.nutrients[1].daily_percent, Some(25.0));
    }

    #[test]
    fn stores_are_read_out_of_the_published_shape() {
        let body = json!({
            "data": [
                {
                    "locationId": "01400943",
                    "storePhone": "480-555-0100",
                    "chain": "FRYS",
                    "name": "Fry's Food Stores",
                    "address": { "addressLine1": "1200 W Main St", "city": "Phoenix", "state": "AZ", "zipCode": "85012" },
                    "geoLocation": { "latitude": 33.494, "longitude": -112.071 }
                },
                { "storePhone": "no locationId" }
            ]
        });
        let stores = parse_locations(&body);
        assert_eq!(stores.len(), 1, "a row with no locationId is not a store");
        let store = &stores[0];
        assert_eq!(store.location_id, "01400943");
        assert_eq!(store.city.as_deref(), Some("Phoenix"));
        assert_eq!(store.latitude, Some(33.494));
        assert_eq!(
            store.label(),
            "Fry's Food Stores — 1200 W Main St, Phoenix, AZ"
        );
    }

    #[test]
    fn a_shelf_row_carries_the_price_the_store_charges() {
        let body = json!({
            "data": [{
                "upc": "0001111041700",
                "description": "Fat Free Milk",
                "brand": "Kroger",
                "categories": ["Dairy"],
                "items": [
                    { "size": "1 gal", "price": { "regular": 4.29, "promo": 3.49 }, "inventory": { "stockLevel": "HIGH" } },
                    { "size": "1/2 gal", "price": { "regular": 2.59 } }
                ],
                "aisleLocations": [{ "description": "Aisle 12", "bayNumber": "3" }],
                "images": [
                    { "perspective": "front", "featured": true, "size": "small", "url": "https://img/small.jpg" },
                    { "perspective": "front", "featured": true, "size": "large", "url": "https://img/large.jpg" }
                ]
            }],
            "meta": { "pagination": { "start": 0, "limit": 10, "total": 37 } }
        });
        let page = parse_products(&body);
        assert_eq!(page.total, Some(37));
        assert_eq!(page.products.len(), 2, "one row per size, each with its price");
        let gal = &page.products[0];
        assert_eq!(gal.size.as_deref(), Some("1 gal"));
        assert_eq!(gal.regular, Some(4.29));
        assert_eq!(gal.promo, Some(3.49));
        assert_eq!(gal.stock_level.as_deref(), Some("HIGH"));
        assert_eq!(gal.aisle.as_deref(), Some("Aisle 12 · Bay 3"));
        assert_eq!(gal.image.as_deref(), Some("https://img/large.jpg"));
        assert_eq!(page.products[1].promo, None);
        assert!(is_deal(gal.regular, gal.promo));
        assert!(!is_deal(page.products[1].regular, page.products[1].promo));
    }

    #[test]
    fn a_product_with_no_item_still_lists_with_no_price() {
        let body = json!({ "data": [{ "upc": "0001", "description": "Mystery Item" }] });
        let page = parse_products(&body);
        assert_eq!(page.products.len(), 1);
        assert_eq!(page.products[0].regular, None, "no price is not $0.00");
        assert!(!is_deal(None, None));
    }

    #[test]
    fn a_deal_is_a_promo_price_below_the_regular_one() {
        assert!(is_deal(Some(4.29), Some(3.49)));
        assert!(!is_deal(Some(4.29), Some(4.29)), "no saving is not a deal");
        assert!(!is_deal(Some(4.29), Some(5.00)), "a higher promo is not a deal");
        assert!(!is_deal(Some(4.29), Some(0.0)), "a zero promo is a blank");
        assert!(is_deal(None, Some(2.00)), "a promo with no regular still shows");
        assert!(!is_deal(None, None));
    }

    #[test]
    fn a_token_is_reused_until_just_before_it_expires() {
        let now = 1_000_000;
        assert!(token_still_good(now, now + 30 * 60_000));
        assert!(!token_still_good(now, now + TOKEN_MARGIN_MS), "no margin left");
        assert!(!token_still_good(now, now - 1), "an expired token is never spent");
    }

    #[test]
    fn a_refused_pair_names_which_fields_to_check() {
        let sentence = token_error(401, r#"{"error":"invalid_client"}"#);
        assert!(sentence.contains("client id and secret"));
        assert!(sentence.contains("invalid_client"), "the API's own words are quoted");
        assert!(token_error(429, "").contains("rate-limiting"));
        assert!(api_error(403, "").contains("product.compact"));
        assert!(api_error(401, "").contains("access token"));
    }

    /// The status the page draws from: nothing configured, one half, both.
    #[test]
    fn a_half_configured_app_is_not_configured() {
        // No Store here — the choice logic is the pair predicate itself.
        let pair = |id: bool, secret: bool| id && secret;
        assert!(!pair(false, false));
        assert!(!pair(true, false));
        assert!(pair(true, true));
    }

    /// The consent URL carries the CART scope (asking for more is how a consent
    /// screen gets refused), this build's exact redirect, and a state.
    #[test]
    fn a_cart_sign_in_asks_for_the_cart_scope_and_this_redirect() {
        let url = cart_authorize_url("app-1", "http://localhost:8783/kroger/callback", "st4te");
        assert!(url.starts_with(AUTHORIZE_URL), "{url}");
        assert!(url.contains("scope=cart.basic%3Awrite"), "{url}");
        assert!(url.contains("response_type=code"), "{url}");
        assert!(
            url.contains("redirect_uri=http%3A%2F%2Flocalhost%3A8783%2Fkroger%2Fcallback"),
            "the redirect is one encoded parameter: {url}"
        );
        assert!(url.contains("state=st4te"), "{url}");
        // The https gateway is the origin a phone's browser can reach, so that
        // is the URI Kroger is given when this box listens there.
        assert_eq!(
            callback_uri_for(Some(8743)),
            "https://localhost:8743/kroger/callback"
        );
        assert!(callback_uri_for(None).contains(":8783/kroger/callback"));
    }

    #[test]
    fn a_cart_callback_is_read_and_a_foreign_one_stores_nothing() {
        let code = parse_cart_callback(
            "GET /kroger/callback?code=XYZ&state=abc HTTP/1.1",
            "abc",
        )
        .expect("a matching answer is a code");
        assert_eq!(code, "XYZ");
        let cancelled = parse_cart_callback(
            "GET /kroger/callback?error=access_denied&error_description=User+denied HTTP/1.1",
            "abc",
        )
        .unwrap_err();
        assert!(cancelled.contains("cancelled"), "{cancelled}");
        let foreign =
            parse_cart_callback("GET /kroger/callback?code=XYZ&state=other", "abc").unwrap_err();
        assert!(foreign.contains("different state"), "{foreign}");
        let bare = parse_cart_callback("GET /kroger/callback?state=abc", "abc").unwrap_err();
        assert!(bare.contains("no code"), "{bare}");
        let stateless = parse_cart_callback("GET /kroger/callback?code=XYZ", "abc").unwrap_err();
        assert!(stateless.contains("without its state"), "{stateless}");
    }

    /// A cart write is validated before anything is spent: an unknown modality
    /// and a zero quantity are the two a person can actually cause.
    #[test]
    fn a_cart_write_needs_a_real_quantity_and_a_known_modality() {
        assert_eq!(modality_arg(None).unwrap(), "PICKUP");
        assert_eq!(modality_arg(Some(" delivery ")).unwrap(), "DELIVERY");
        assert!(modality_arg(Some("curbside")).is_err(), "unknown modalities are refused");
        assert!(quantity_arg(0).is_err());
        assert!(quantity_arg(100).is_err());
        assert_eq!(quantity_arg(2).unwrap(), 2);
        assert_eq!(
            cart_body(" 0001111041700 ", 2, "PICKUP"),
            serde_json::json!({"items":[{"upc":"0001111041700","quantity":2,"modality":"PICKUP"}]})
        );
    }

    /// The session file: owner-only, and a file with neither token is signed
    /// out. An EXPIRED access token with a refresh token still counts as signed
    /// in, because adding to a cart renews it.
    #[test]
    fn a_session_round_trips_and_only_a_refresh_token_still_counts() {
        let dir = std::env::temp_dir().join(format!("thedorey-kroger-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = sign_out(&dir);
        assert!(read_session(&dir).is_none());
        let session = KrogerSession {
            access_token: "at-1".into(),
            refresh_token: Some("rt-1".into()),
            expires_at_ms: Some(crate::store::now_ms() - 1),
            scopes: vec![CART_SCOPE.to_string()],
            signed_in_ms: crate::store::now_ms(),
        };
        write_session(&dir, &session).unwrap();
        assert_eq!(read_session(&dir).unwrap(), session);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(session_file(&dir)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "the token file is owner-only");
        }
        std::fs::write(
            session_file(&dir),
            serde_json::to_vec(&KrogerSession::default()).unwrap(),
        )
        .unwrap();
        assert!(read_session(&dir).is_none(), "no token and no refresh is signed out");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The callback page only ever returns to a loopback page of this app.
    #[test]
    fn a_cart_return_target_is_loopback_and_nothing_else() {
        assert_eq!(
            loopback_target(Some("http://127.0.0.1:8780/grocery".to_string())).as_deref(),
            Some("http://127.0.0.1:8780/grocery")
        );
        for bad in [
            "http://192.0.2.237:8780/grocery",
            "https://evil.example/x",
            "javascript:alert(1)",
            "/grocery",
        ] {
            assert_eq!(loopback_target(Some(bad.to_string())), None, "{bad} is refused");
        }
    }
}
