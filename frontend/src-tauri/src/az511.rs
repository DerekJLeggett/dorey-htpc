//! AZ 511 (Arizona DOT) traffic cameras and road-weather stations, read for the
//! `/world` page.
//!
//! Two read-only calls against the AZ 511 REST API
//! (<https://www.az511.gov/developers/doc>): every camera (each with a still
//! image per view) and every RWIS station (air and surface temperature, wind,
//! humidity and the level of grip). The key is the API's `key` QUERY
//! PARAMETER, and that shapes three things here:
//!
//!  - every error is built through `without_url()` (or from the API's own
//!    body), so the credential can never reach a page or the journal;
//!  - no command returns the key — only whether one is configured, and which
//!    half answered;
//!  - both answers are cached, because the API allows **ten calls a minute**
//!    and a camera still only changes about as fast as the page is looked at.
//!
//! The API answers a wrong or missing key with HTTP 400 and
//! `<Error><Message>Invalid Key</Message></Error>`; that is the sentence a
//! person sees, plus where to paste a good one.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const KEY_PREF: &str = "az511_api_key";
pub const KEY_ENV: &str = "AZ511_API_KEY";
const CAMERAS_URL: &str = "https://az511.com/api/v2/get/cameras";
const WEATHER_URL: &str = "https://az511.com/api/v2/get/weatherstations";
const EVENTS_URL: &str = "https://az511.com/api/v2/get/event";
const SIGNS_URL: &str = "https://az511.com/api/v2/get/messagesigns";
const ALERTS_URL: &str = "https://az511.com/api/v2/get/alerts";
const TIMEOUT_SECS: u64 = 20;
/// Ten calls a minute is the whole allowance; at two calls per fill this cache
/// keeps a browsing session well inside it.
const CACHE_TTL: Duration = Duration::from_secs(300);

/// One camera, as the page draws it. `image_url` is a still (`image/jpeg`,
/// verified 2026-11-23) rather than a stream, and only a view the API reports
/// as Enabled is offered.
#[derive(Debug, Clone, Serialize)]
pub struct Camera {
    pub id: i64,
    pub source: String,
    pub source_id: String,
    pub name: String,
    pub roadway: String,
    pub direction: String,
    pub lat: f64,
    pub lon: f64,
    pub image_url: Option<String>,
    pub view_count: usize,
}

/// One RWIS station. Temperatures are Fahrenheit (the API's own unit) and the
/// strings arrive bare ("96.6") or with a unit ("42.8 °F"), so both are read.
#[derive(Debug, Clone, Serialize)]
pub struct WeatherStation {
    pub id: i64,
    pub source: String,
    pub source_id: String,
    pub lat: f64,
    pub lon: f64,
    pub air_f: Option<f64>,
    pub surface_f: Option<f64>,
    pub wind_mph: Option<f64>,
    pub wind_dir: String,
    pub humidity_pct: Option<f64>,
    pub grip: String,
    pub max_wind_mph: Option<f64>,
    pub updated_ms: Option<i64>,
}

/// One live traffic event — a crash, a closure, roadwork — as the drive page
/// uses it: where it is, which way it affects, and whether the road is shut.
///
/// `lanes` is the API's own words ("Right lane", "All lanes"); `closure` is
/// decided from the DESCRIPTION and the lane line, never guessed from a lane
/// count, because a lane restriction is traffic and a closure is the road gone.
#[derive(Debug, Clone, Serialize)]
pub struct TrafficEvent {
    pub id: i64,
    pub roadway: String,
    pub direction: String,
    pub description: String,
    pub lat: f64,
    pub lon: f64,
    pub lanes: Option<String>,
    /// Unix MILLISECONDS, converted from the API's seconds.
    pub reported_ms: Option<i64>,
    pub updated_ms: Option<i64>,
    pub ends_ms: Option<i64>,
    pub closure: bool,
}

/// One dynamic message sign — the roadside boards, and the text each is
/// showing right now.
///
/// `id` is a STRING (the API's own GUID), unlike a camera's numeric id, and
/// `messages` is one entry per board PAGE: a rotating sign sends several, each
/// holding lines separated by `\r\n`. The page splits and collapses those
/// (`signLines`) so a two-page board is not flattened before anybody reads it.
#[derive(Debug, Clone, Serialize)]
pub struct MessageSign {
    pub id: String,
    /// The location line, else the roadway — never blank.
    pub name: String,
    pub roadway: String,
    pub direction: String,
    pub lat: f64,
    pub lon: f64,
    /// The board's own text, one entry per page, as the API sent it.
    pub messages: Vec<String>,
    /// Unix MILLISECONDS, converted from the API's seconds.
    pub updated_ms: Option<i64>,
}

/// One AZ 511 alert — the agency's own notice, not a placed incident.
///
/// The endpoint carries NO coordinate: an alert names the REGIONS it affects,
/// so a drive can say "this is in force" but never "it is 400 m ahead". That is
/// why the page draws it as a warning line rather than an object on the road.
#[derive(Debug, Clone, Serialize)]
pub struct Alert {
    pub id: i64,
    pub message: String,
    /// The counties the alert names, in the API's own order.
    pub regions: Vec<String>,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub updated_ms: Option<i64>,
    pub high_importance: bool,
    pub send_notification: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Az511Status {
    pub configured: bool,
    /// `settings` | `environment` — which half answered, never the value.
    pub source: Option<&'static str>,
    pub note: String,
}

/// The key in force: the About/world-page choice first, then the deployment's
/// `AZ511_API_KEY`. An empty stored value is not a key.
#[must_use]
pub fn key(store: &crate::store::Store) -> Option<String> {
    let pref = store.pref_get(KEY_PREF).ok().flatten();
    let env = std::env::var(KEY_ENV).ok();
    first_key(pref.as_deref(), env.as_deref())
}

#[must_use]
pub fn first_key(pref: Option<&str>, env: Option<&str>) -> Option<String> {
    let clean = |value: Option<&str>| {
        value
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    clean(pref).or_else(|| clean(env))
}

pub fn key_configured(store: &crate::store::Store) -> bool {
    key(store).is_some()
}

/// Save (or clear) the key. Clearing stores an empty value rather than deleting
/// the pref, because every other credential in this app follows that shape.
pub fn set_key(store: &crate::store::Store, key: Option<&str>) -> Result<bool, String> {
    match key.map(str::trim).filter(|value| !value.is_empty()) {
        Some(clean) => {
            store.pref_set(KEY_PREF, clean)?;
            clear_cache();
            Ok(true)
        }
        None => {
            store.pref_set(KEY_PREF, "")?;
            clear_cache();
            Ok(false)
        }
    }
}

/// The page's saved trips, kept HERE so the kiosk and a phone share one list —
/// the reason this is a pref and not localStorage.
///
/// The document is the page's own (`RouteTrip` rows in the web layer): the shell
/// stores it opaquely, but refuses what it cannot read, so a corrupted write can
/// never become a list nothing can parse.
pub const TRIPS_PREF: &str = "az511_trips";
const TRIPS_MAX_BYTES: usize = 8192;

/// The stored document, or `""` when nothing has been saved on this box.
pub fn trips(store: &crate::store::Store) -> Result<String, String> {
    Ok(store.pref_get(TRIPS_PREF)?.unwrap_or_default())
}

pub fn set_trips(store: &crate::store::Store, json: &str) -> Result<bool, String> {
    let clean = clean_trips(json)?;
    store.pref_set(TRIPS_PREF, &clean)?;
    Ok(true)
}

/// The one rule about what a trip list may be: a JSON ARRAY, inside the size
/// bound. Empty clears it. Pure, so it is testable without a store.
pub fn clean_trips(json: &str) -> Result<String, String> {
    let text = json.trim();
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.len() > TRIPS_MAX_BYTES {
        return Err(format!(
            "that trip list is {} bytes; this box keeps at most {TRIPS_MAX_BYTES}",
            text.len()
        ));
    }
    let value: Value = serde_json::from_str(text).map_err(|_| {
        "the trip list is not JSON — the page sent something this box cannot read".to_string()
    })?;
    if !value.is_array() {
        return Err("the trip list is not a list".to_string());
    }
    Ok(text.to_string())
}

#[must_use]
pub fn status(store: &crate::store::Store) -> Az511Status {
    let pref = store.pref_get(KEY_PREF).ok().flatten();
    let env = std::env::var(KEY_ENV).ok();
    status_for(pref.as_deref(), env.as_deref())
}

/// The status of a pair of candidate keys, so the wording is testable without a
/// store — and so "which half answered" cannot leak the value.
#[must_use]
pub fn status_for(pref: Option<&str>, env: Option<&str>) -> Az511Status {
    let has_pref = pref.map(str::trim).is_some_and(|value| !value.is_empty());
    let has_env = env.map(str::trim).is_some_and(|value| !value.is_empty());
    let (configured, source, note) = match (has_pref, has_env) {
        (true, _) => (
            true,
            Some("settings"),
            "A key is saved here. Cameras and road weather come from Arizona DOT \
             through az511.com."
                .to_string(),
        ),
        (false, true) => (
            true,
            Some("environment"),
            "A key comes from AZ511_API_KEY in this process's environment.".to_string(),
        ),
        (false, false) => (
            false,
            None,
            "No AZ 511 developer key yet — paste one below, or set AZ511_API_KEY. \
             Keys come from az511.gov/developers/doc."
                .to_string(),
        ),
    };
    Az511Status {
        configured,
        source,
        note,
    }
}

fn missing_key() -> String {
    "No AZ 511 developer key yet — paste one in the world page's AZ 511 box, \
     or set AZ511_API_KEY (az511.gov/developers/doc issues them)."
        .to_string()
}

static CAMERA_CACHE: Mutex<Option<(Instant, String)>> = Mutex::new(None);
static WEATHER_CACHE: Mutex<Option<(Instant, String)>> = Mutex::new(None);
static EVENT_CACHE: Mutex<Option<(Instant, String)>> = Mutex::new(None);
static SIGN_CACHE: Mutex<Option<(Instant, String)>> = Mutex::new(None);
static ALERT_CACHE: Mutex<Option<(Instant, String)>> = Mutex::new(None);

/// Forget both answers — a replaced key must not be answered with the previous
/// one's cache (the same reason `kroger` clears its token on save).
pub fn clear_cache() {
    if let Ok(mut slot) = CAMERA_CACHE.lock() {
        *slot = None;
    }
    if let Ok(mut slot) = WEATHER_CACHE.lock() {
        *slot = None;
    }
    if let Ok(mut slot) = EVENT_CACHE.lock() {
        *slot = None;
    }
    if let Ok(mut slot) = SIGN_CACHE.lock() {
        *slot = None;
    }
    if let Ok(mut slot) = ALERT_CACHE.lock() {
        *slot = None;
    }
}

fn cache_get(slot: &Mutex<Option<(Instant, String)>>) -> Option<String> {
    let guard = slot.lock().ok()?;
    let (at, body) = guard.as_ref()?;
    (at.elapsed() < CACHE_TTL).then(|| body.clone())
}

fn cache_put(slot: &Mutex<Option<(Instant, String)>>, body: String) {
    if let Ok(mut guard) = slot.lock() {
        *guard = Some((Instant::now(), body));
    }
}

async fn get_json(url: &str, key: &str) -> Result<String, String> {
    let mut address = reqwest::Url::parse(url).map_err(|error| error.to_string())?;
    address
        .query_pairs_mut()
        .append_pair("format", "json")
        .append_pair("key", key);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|error| error.without_url().to_string())?;
    let response = client
        .get(address)
        .header("User-Agent", "thedorey/az511")
        .send()
        .await
        .map_err(|error| format!("Could not reach az511.com: {}", error.without_url()))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| error.without_url().to_string())?;
    if !status.is_success() {
        return Err(refusal(status.as_u16(), &body));
    }
    Ok(body)
}

/// All cameras, cached for five minutes.
pub async fn cameras(key: Option<&str>) -> Result<Vec<Camera>, String> {
    let key = key.ok_or_else(missing_key)?;
    if let Some(body) = cache_get(&CAMERA_CACHE) {
        return parse_cameras(&body);
    }
    let body = get_json(CAMERAS_URL, key).await?;
    let parsed = parse_cameras(&body)?;
    cache_put(&CAMERA_CACHE, body);
    Ok(parsed)
}

/// All road-weather stations, cached for five minutes.
pub async fn weather(key: Option<&str>) -> Result<Vec<WeatherStation>, String> {
    let key = key.ok_or_else(missing_key)?;
    if let Some(body) = cache_get(&WEATHER_CACHE) {
        return parse_weather(&body);
    }
    let body = get_json(WEATHER_URL, key).await?;
    let parsed = parse_weather(&body)?;
    cache_put(&WEATHER_CACHE, body);
    Ok(parsed)
}

/// Live traffic events (crashes, closures, roadwork), cached for five minutes
/// with the cameras — they share the API's ten-calls-a-minute allowance, and an
/// incident does not move faster than a page is opened.
pub async fn events(key: Option<&str>) -> Result<Vec<TrafficEvent>, String> {
    let key = key.ok_or_else(missing_key)?;
    if let Some(body) = cache_get(&EVENT_CACHE) {
        return parse_events(&body);
    }
    let body = get_json(EVENTS_URL, key).await?;
    let parsed = parse_events(&body)?;
    cache_put(&EVENT_CACHE, body);
    Ok(parsed)
}

/// Every dynamic message sign AZ 511 tracks, with the text each board shows.
/// Cached for five minutes with the cameras: a board does not change between
/// two presses, and this feed shares the same ten-calls-a-minute allowance.
pub async fn signs(key: Option<&str>) -> Result<Vec<MessageSign>, String> {
    let key = key.ok_or_else(missing_key)?;
    if let Some(body) = cache_get(&SIGN_CACHE) {
        return parse_signs(&body);
    }
    let body = get_json(SIGNS_URL, key).await?;
    let parsed = parse_signs(&body)?;
    cache_put(&SIGN_CACHE, body);
    Ok(parsed)
}

/// Every AZ 511 alert, cached for five minutes with the cameras. An alert is
/// the agency's notice about a whole region, so it is read at the same pace as
/// the rest of the feed and the page decides what is CURRENT from its stamps.
pub async fn alerts(key: Option<&str>) -> Result<Vec<Alert>, String> {
    let key = key.ok_or_else(missing_key)?;
    if let Some(body) = cache_get(&ALERT_CACHE) {
        return parse_alerts(&body);
    }
    let body = get_json(ALERTS_URL, key).await?;
    let parsed = parse_alerts(&body)?;
    cache_put(&ALERT_CACHE, body);
    Ok(parsed)
}

/// Road routing is a SECOND service, not part of AZ 511: the camera feed has no
/// route geometry, and a corridor measured against a straight line is wrong for
/// every trip that follows a highway bend. OSRM's public demo server answers
/// with no key and no account (verified from this box 2026-11-23: HTTP 200 in
/// 0.45 s for Phoenix → Tucson, 182 km of driving), and its `geometries=polyline`
/// is a polyline5.
const ROAD_ROUTE_URL: &str = "https://router.project-osrm.org/route/v1/driving";
/// A route between two points does not change between presses, and the demo
/// server asks for light use, so one route is reused for ten minutes.
const ROAD_ROUTE_TTL: Duration = Duration::from_secs(600);
const ROAD_ROUTE_CACHE_MAX: usize = 4;

#[derive(Debug, Clone, Serialize)]
pub struct RoadRoute {
    /// `[lat, lon]`, in the order the page draws them.
    pub points: Vec<[f64; 2]>,
    /// The DRIVING distance, which is longer than the straight line.
    pub miles: f64,
    pub source: String,
}

static ROAD_ROUTE_CACHE: Mutex<Vec<(String, Instant, RoadRoute)>> = Mutex::new(Vec::new());

fn route_cache_get(url: &str) -> Option<RoadRoute> {
    let guard = ROAD_ROUTE_CACHE.lock().ok()?;
    guard
        .iter()
        .find(|(key, at, _)| key == url && at.elapsed() < ROAD_ROUTE_TTL)
        .map(|(_, _, route)| route.clone())
}

fn route_cache_put(url: &str, route: RoadRoute) {
    if let Ok(mut guard) = ROAD_ROUTE_CACHE.lock() {
        guard.retain(|(_, at, _)| at.elapsed() < ROAD_ROUTE_TTL);
        guard.retain(|(key, _, _)| key != url);
        guard.insert(0, (url.to_string(), Instant::now(), route));
        guard.truncate(ROAD_ROUTE_CACHE_MAX);
    }
}

/// A driving route between two points, cached per URL.
pub async fn road_route(
    from_lat: f64,
    from_lon: f64,
    to_lat: f64,
    to_lon: f64,
) -> Result<RoadRoute, String> {
    if !valid_point(from_lat, from_lon) || !valid_point(to_lat, to_lon) {
        return Err("a route needs two real coordinates (latitude −90…90, longitude −180…180)"
            .to_string());
    }
    let url = format!(
        "{ROAD_ROUTE_URL}/{from_lon:.5},{from_lat:.5};{to_lon:.5},{to_lat:.5}\
         ?overview=simplified&geometries=polyline&steps=false"
    );
    if let Some(hit) = route_cache_get(&url) {
        return Ok(hit);
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|error| error.without_url().to_string())?;
    let response = client
        .get(&url)
        .header("User-Agent", "thedorey/az511")
        .send()
        .await
        .map_err(|error| {
            format!("Could not reach the routing service: {}", error.without_url())
        })?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| error.without_url().to_string())?;
    if !status.is_success() {
        return Err(route_refusal(status.as_u16()));
    }
    let parsed = parse_route(&body)?;
    route_cache_put(&url, parsed.clone());
    Ok(parsed)
}

fn valid_point(lat: f64, lon: f64) -> bool {
    lat.is_finite()
        && lon.is_finite()
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lon)
}

/// A routing refusal in words a person can act on. The demo server has no key,
/// so nothing here can leak one.
#[must_use]
pub fn route_refusal(status: u16) -> String {
    match status {
        429 => "The public routing service is throttling this box — try again in a minute, \
                or check the straight line."
            .to_string(),
        400 | 404 => "The routing service has no road route between those points.".to_string(),
        _ => format!("The routing service answered {status}."),
    }
}

pub fn parse_route(body: &str) -> Result<RoadRoute, String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| "the routing service answered something that is not JSON".to_string())?;
    let code = value.get("code").and_then(Value::as_str).unwrap_or_default();
    if code != "Ok" {
        let detail = value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("no detail");
        return Err(format!("the routing service answered {code} ({detail})"));
    }
    let route = value
        .get("routes")
        .and_then(Value::as_array)
        .and_then(|rows| rows.first())
        .ok_or_else(|| "the routing service answered no route".to_string())?;
    let geometry = route
        .get("geometry")
        .and_then(Value::as_str)
        .ok_or_else(|| "the routing service answered a route with no geometry".to_string())?;
    let points = decode_polyline(geometry)?;
    if points.len() < 2 {
        return Err("the road route holds fewer than two points".to_string());
    }
    let miles = route
        .get("distance")
        .and_then(Value::as_f64)
        .filter(|metres| *metres > 1.0)
        .map(|metres| metres / 1609.344)
        .unwrap_or(0.0);
    Ok(RoadRoute {
        points,
        miles,
        source: "OSRM".to_string(),
    })
}

/// Polyline5 (precision 1e5), as OSRM's `geometries=polyline` encodes it.
pub fn decode_polyline(text: &str) -> Result<Vec<[f64; 2]>, String> {
    let bytes = text.as_bytes();
    let mut index = 0usize;
    let mut lat = 0i64;
    let mut lon = 0i64;
    let mut out: Vec<[f64; 2]> = Vec::new();
    while index < bytes.len() {
        let (dlat, next) = polyline_delta(bytes, index)?;
        let (dlon, next) = polyline_delta(bytes, next)?;
        index = next;
        lat += dlat;
        lon += dlon;
        out.push([lat as f64 / 100_000.0, lon as f64 / 100_000.0]);
    }
    Ok(out)
}

fn polyline_delta(bytes: &[u8], mut index: usize) -> Result<(i64, usize), String> {
    let mut value = 0i64;
    let mut shift = 0u32;
    loop {
        let Some(&byte) = bytes.get(index) else {
            return Err("the route geometry ended halfway through a point".to_string());
        };
        index += 1;
        // A polyline character is the 5-bit chunk OFFSET BY 63, and bit 0x20
        // says another chunk follows. Reading `byte & 0x1f` without the offset
        // decoded the canonical example to nonsense, and its terminator test
        // (`byte < 0x20`) can never fire — every encoded character is >= 63, so
        // a real geometry was refused rather than mis-decoded.
        let Some(chunk) = byte.checked_sub(63) else {
            return Err("the route geometry is not a polyline".to_string());
        };
        if chunk > 63 {
            return Err("the route geometry is not a polyline".to_string());
        }
        value |= i64::from(chunk & 0x1f) << shift;
        shift += 5;
        if chunk & 0x20 == 0 {
            break;
        }
        if shift > 60 {
            return Err("the route geometry is not a polyline".to_string());
        }
    }
    Ok(((value >> 1) ^ (-(value & 1)), index))
}

/// A JSON list, whether the API answered a bare array or wrapped it in an
/// object (the docs show an array; a wrapper is accepted rather than breaking
/// the page on a shape change that keeps the rows).
fn list_of(body: &str, keys: &[&str]) -> Result<Vec<Value>, String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|error| format!("AZ 511 answered something that is not JSON: {error}"))?;
    if let Some(rows) = value.as_array() {
        return Ok(rows.clone());
    }
    if let Some(object) = value.as_object() {
        for key in keys {
            if let Some(rows) = object.get(*key).and_then(Value::as_array) {
                return Ok(rows.clone());
            }
        }
        if let Some(rows) = object.values().find_map(Value::as_array) {
            return Ok(rows.clone());
        }
    }
    Err("AZ 511 answered JSON this app does not recognise (no list of rows).".to_string())
}

fn text(row: &Value, key: &str) -> Option<String> {
    row.get(key).and_then(|value| match value {
        Value::String(found) => Some(found.trim().to_string()).filter(|found| !found.is_empty()),
        Value::Number(found) => Some(found.to_string()),
        _ => None,
    })
}

fn as_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(found) => leading_number(found),
        _ => None,
    }
}

/// The number at the front of a string: the API writes `"96.6"`, and a sensor
/// that appends its unit writes `"42.8 °F"`. Anything else is no number.
#[must_use]
pub fn leading_number(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    let end = trimmed
        .char_indices()
        .find(|(_, ch)| !(ch.is_ascii_digit() || *ch == '-' || *ch == '+' || *ch == '.'))
        .map(|(index, _)| index)
        .unwrap_or(trimmed.len());
    if end == 0 {
        return None;
    }
    trimmed[..end].parse::<f64>().ok()
}

fn number(row: &Value, key: &str) -> Option<f64> {
    row.get(key).and_then(as_number)
}

#[must_use]
pub fn parse_cameras(body: &str) -> Result<Vec<Camera>, String> {
    let rows = list_of(body, &["Cameras", "cameras", "data"])?;
    Ok(rows.iter().filter_map(camera_from).collect())
}

fn camera_from(row: &Value) -> Option<Camera> {
    let id = row.get("Id").and_then(as_number)? as i64;
    let lat = number(row, "Latitude")?;
    let lon = number(row, "Longitude")?;
    let roadway = text(row, "Roadway").unwrap_or_default();
    let views: Vec<&Value> = row
        .get("Views")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().collect())
        .unwrap_or_default();
    // A view the API marks anything but Enabled is not offered a picture; a
    // view with no Status at all is trusted, because that is the older shape.
    let enabled = views.iter().find(|view| {
        text(view, "Status").is_none_or(|status| status.eq_ignore_ascii_case("enabled"))
    });
    let image_url = enabled.and_then(|view| text(view, "Url"));
    let name = text(row, "Location")
        .filter(|name| !name.trim().is_empty())
        .or_else(|| views.first().and_then(|view| text(view, "Description")))
        .or_else(|| (!roadway.is_empty()).then(|| roadway.clone()))
        .unwrap_or_else(|| format!("Camera {id}"));
    Some(Camera {
        id,
        source: text(row, "Source").unwrap_or_default(),
        source_id: text(row, "SourceId").unwrap_or_default(),
        name,
        roadway,
        direction: text(row, "Direction").unwrap_or_default(),
        lat,
        lon,
        image_url,
        view_count: views.len(),
    })
}

#[must_use]
pub fn parse_weather(body: &str) -> Result<Vec<WeatherStation>, String> {
    let rows = list_of(body, &["WeatherStations", "weatherstations", "data"])?;
    Ok(rows.iter().filter_map(station_from).collect())
}

#[must_use]
pub fn parse_events(body: &str) -> Result<Vec<TrafficEvent>, String> {
    let rows = list_of(body, &["Events", "events", "data"])?;
    Ok(rows.iter().filter_map(event_from).collect())
}

fn event_from(row: &Value) -> Option<TrafficEvent> {
    let id = row
        .get("ID")
        .or_else(|| row.get("Id"))
        .and_then(as_number)? as i64;
    // An event with no coordinate is not a place a road can be priced from, so
    // it is dropped rather than pinned at 0,0.
    let lat = number(row, "Latitude")?;
    let lon = number(row, "Longitude")?;
    let description = text(row, "Description").unwrap_or_default();
    let lanes = text(row, "LanesAffected");
    Some(TrafficEvent {
        id,
        roadway: text(row, "RoadwayName").unwrap_or_default(),
        direction: text(row, "DirectionOfTravel").unwrap_or_default(),
        closure: closes_road(&description, lanes.as_deref()),
        description,
        lat,
        lon,
        lanes,
        reported_ms: stamp(row, "Reported"),
        updated_ms: stamp(row, "LastUpdated"),
        ends_ms: stamp(row, "PlannedEndDate"),
    })
}

#[must_use]
pub fn parse_signs(body: &str) -> Result<Vec<MessageSign>, String> {
    let rows = list_of(body, &["MessageSigns", "messagesigns", "data"])?;
    Ok(rows.iter().filter_map(sign_from).collect())
}

fn sign_from(row: &Value) -> Option<MessageSign> {
    // The id is the API's own string; `text` also reads a numeric one, because a
    // feed that started minting numbers must not lose every board.
    let id = text(row, "Id").or_else(|| text(row, "ID"))?;
    // A sign with no coordinate cannot be placed on the drive, and a sign with
    // nothing on it is not news: both are dropped rather than drawn at 0,0 or
    // as an empty board.
    let lat = number(row, "Latitude")?;
    let lon = number(row, "Longitude")?;
    let messages: Vec<String> = row
        .get("Messages")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if messages.is_empty() {
        return None;
    }
    let roadway = text(row, "Roadway").unwrap_or_default();
    let name = text(row, "Name")
        .or_else(|| (!roadway.is_empty()).then(|| roadway.clone()))
        .unwrap_or_else(|| format!("Message sign {id}"));
    Some(MessageSign {
        id,
        name,
        roadway,
        direction: text(row, "Direction").unwrap_or_default(),
        lat,
        lon,
        messages,
        updated_ms: stamp(row, "LastUpdated"),
    })
}

#[must_use]
pub fn parse_alerts(body: &str) -> Result<Vec<Alert>, String> {
    let rows = list_of(body, &["Alerts", "alerts", "data"])?;
    Ok(rows.iter().filter_map(alert_from).collect())
}

fn alert_from(row: &Value) -> Option<Alert> {
    let id = row
        .get("Id")
        .or_else(|| row.get("ID"))
        .and_then(as_number)? as i64;
    // A notice with no words is not a notice.
    let message = text(row, "Message")?;
    let regions: Vec<String> = row
        .get("Regions")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|region| !region.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Some(Alert {
        id,
        message,
        regions,
        start_ms: stamp(row, "StartTime"),
        end_ms: stamp(row, "EndTime"),
        updated_ms: stamp(row, "LastUpdated"),
        high_importance: flag(row, "HighImportance"),
        send_notification: flag(row, "SendNotification"),
    })
}

/// A JSON boolean, however it was written: the API sends `true`, and a mirror
/// that stringifies it sends `"true"`. Anything else is false.
fn flag(row: &Value, key: &str) -> bool {
    match row.get(key) {
        Some(Value::Bool(on)) => *on,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => {
            matches!(text.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes")
        }
        _ => false,
    }
}

/// A Unix-seconds stamp, in milliseconds. The API writes numbers and numeric
/// strings; a date string this app cannot read is NO stamp rather than a guess,
/// because a wrong "reported an hour ago" is worse than none at all.
fn stamp(row: &Value, key: &str) -> Option<i64> {
    number(row, key)
        .filter(|seconds| *seconds > 0.0)
        .map(|seconds| (seconds * 1000.0).round() as i64)
}

/// Whether an event closes the road rather than narrowing it.
///
/// Only phrases that mean the WHOLE carriageway is gone count. "Right lane
/// closed" is traffic; "road closed" is the road. Reading every `closed` as a
/// closure would price every lane restriction as a detour, and a closure adds
/// more to the level BECAUSE it takes a road out rather than slowing it.
///
/// The lane field's own "All lanes" is that fact in the API's other column: a
/// crash affecting every lane IS the road gone, whether or not the description
/// repeats the word. That is why it does not need `closed` beside it, while a
/// phrase like "1 of 3 lanes" never counts.
#[must_use]
pub fn closes_road(description: &str, lanes: Option<&str>) -> bool {
    let text = description.to_ascii_lowercase();
    const FULL: [&str; 7] = [
        "road closed",
        "freeway closed",
        "highway closed",
        "all lanes closed",
        "closed in both directions",
        "closed to traffic",
        "full closure",
    ];
    if FULL.iter().any(|phrase| text.contains(phrase)) {
        return true;
    }
    lanes
        .map(str::to_ascii_lowercase)
        .is_some_and(|lanes| lanes.contains("all lanes"))
}

fn station_from(row: &Value) -> Option<WeatherStation> {
    let id = row.get("Id").and_then(as_number)? as i64;
    let lat = number(row, "Latitude")?;
    let lon = number(row, "Longitude")?;
    Some(WeatherStation {
        id,
        source: text(row, "CameraSource").unwrap_or_default(),
        // The station is tied to a camera by THIS id, and that camera is where
        // the roadway and the location name come from: the weather endpoint
        // carries neither.
        source_id: text(row, "CameraSourceId").unwrap_or_default(),
        lat,
        lon,
        air_f: number(row, "AirTemperature"),
        surface_f: number(row, "SurfaceTemperature"),
        wind_mph: number(row, "WindSpeed"),
        wind_dir: text(row, "WindDirection").unwrap_or_default(),
        humidity_pct: number(row, "RelativeHumidity"),
        grip: text(row, "LevelOfGrip").unwrap_or_default(),
        max_wind_mph: number(row, "MaxWindSpeed"),
        updated_ms: number(row, "LastUpdated")
            .map(|seconds| (seconds * 1000.0).round() as i64),
    })
}

/// A refusal, in words a person can act on. Never the URL — the key is in it.
#[must_use]
pub fn refusal(status: u16, body: &str) -> String {
    let message = message_of(body);
    let lower = message.to_ascii_lowercase();
    match status {
        400 | 401 | 403 if lower.contains("key") => format!(
            "AZ 511 refused the key ({message}). Paste a current developer key in the \
             world page's AZ 511 box, or set AZ511_API_KEY."
        ),
        400 | 401 | 403 => format!(
            "AZ 511 refused the request ({message}). Check the developer key in the \
             world page's AZ 511 box."
        ),
        429 => "AZ 511 is throttling this box — the API allows ten calls a minute. \
                Try again in a minute."
            .to_string(),
        _ => format!("AZ 511 answered {status} ({message})."),
    }
}

fn message_of(body: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        for key in ["Message", "message", "error", "Error"] {
            if let Some(found) = value.get(key).and_then(Value::as_str) {
                return found.trim().to_string();
            }
        }
    }
    // The API's refusal is XML (`<Error><Message>Invalid Key</Message></Error>`)
    // even when `format=json` is asked for.
    if let Some(start) = body.find("<Message>").map(|index| index + "<Message>".len()) {
        if let Some(length) = body[start..].find("</Message>") {
            let found = body[start..start + length].trim();
            if !found.is_empty() {
                return found.to_string();
            }
        }
    }
    let trimmed: String = body.trim().chars().take(120).collect();
    if trimmed.is_empty() {
        "no message".to_string()
    } else {
        trimmed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shape az511.gov's own camera docs publish.
    const CAMERAS: &str = r#"[
      {
        "Id": 2056,
        "Source": "AZDOT",
        "SourceId": "2bf8fc21-3cb8-4dda-bb70-d1c8786a9dc3",
        "Roadway": "SR-95",
        "Direction": "Unknown",
        "Latitude": 35.172449,
        "Longitude": -114.566108,
        "Location": "SR-95 @SR68 Laughlin Rd",
        "SortOrder": 0,
        "Views": [
          {
            "Id": 960,
            "Url": "https://az511.com/map/Cctv/960",
            "Status": "Enabled",
            "Description": "SR-95 NB 249.80 @SR68 Laughlin Rd"
          }
        ]
      },
      {
        "Id": 2057,
        "Source": "AZDOT",
        "SourceId": "d2e59446-cc9f-4de1-b7d9-46ee3c5793bc",
        "Roadway": "SR-389",
        "Direction": "Unknown",
        "Latitude": 36.9590711,
        "Longitude": -112.9661646,
        "Location": "SR-389 @MP3.3",
        "SortOrder": 0,
        "Views": []
      }
    ]"#;

    /// The weather sample from the API docs, plus one row with a unit appended.
    const WEATHER: &str = r#"[
      {
        "Id": 1858,
        "CameraSource": "AZDOT",
        "CameraSourceId": "e005def9-32b6-4b3b-9561-d97873ab6c37",
        "Latitude": 34.579783465,
        "Longitude": -113.492670501,
        "AirTemperature": "96.6",
        "SurfaceTemperature": "114.8",
        "WindSpeed": "7.2",
        "WindDirection": "SW",
        "RelativeHumidity": "24",
        "LevelOfGrip": "Good",
        "MaxWindSpeed": "12.5",
        "LastUpdated": 1752253380
      },
      {
        "Id": 1859,
        "CameraSource": "AZDOT",
        "CameraSourceId": "0068958b-47d1-4562-ac5f-3f96a54802b3",
        "Latitude": 35.190623934,
        "Longitude": -113.370688619,
        "AirTemperature": "42.8 °F",
        "SurfaceTemperature": "44.6 °F",
        "WindSpeed": "12 mph",
        "WindDirection": "N",
        "RelativeHumidity": "26 %",
        "LevelOfGrip": "Fair",
        "MaxWindSpeed": "20",
        "LastUpdated": 1752253380
      }
    ]"#;

    #[test]
    fn a_camera_list_reads_the_documented_shape() {
        let cameras = parse_cameras(CAMERAS).unwrap();
        assert_eq!(cameras.len(), 2);
        let first = &cameras[0];
        assert_eq!(first.id, 2056);
        assert_eq!(first.name, "SR-95 @SR68 Laughlin Rd");
        assert_eq!(first.roadway, "SR-95");
        assert_eq!(first.source, "AZDOT");
        assert_eq!(first.source_id, "2bf8fc21-3cb8-4dda-bb70-d1c8786a9dc3");
        assert!((first.lat - 35.172449).abs() < 1e-9);
        assert_eq!(first.image_url.as_deref(), Some("https://az511.com/map/Cctv/960"));
        assert_eq!(first.view_count, 1);
    }

    #[test]
    fn a_camera_with_no_views_still_has_a_name_and_no_picture() {
        let cameras = parse_cameras(CAMERAS).unwrap();
        let second = &cameras[1];
        // No Views and no description: the location is the name, and there is
        // nothing to show as a still.
        assert_eq!(second.name, "SR-389 @MP3.3");
        assert_eq!(second.image_url, None);
        assert_eq!(second.view_count, 0);
    }

    #[test]
    fn a_wrapped_camera_list_is_accepted_and_a_disabled_view_is_not_offered() {
        let wrapped = r#"{"Cameras": [{"Id": 7, "Roadway": "I-10", "Latitude": 33.0,
            "Longitude": -112.0,
            "Views": [{"Url": "https://az511.com/map/Cctv/7", "Status": "Disabled"},
                      {"Url": "https://az511.com/map/Cctv/8", "Status": "Enabled"}]}]}"#;
        let cameras = parse_cameras(wrapped).unwrap();
        assert_eq!(cameras.len(), 1);
        // The name falls back to the roadway, and the Enabled view is the one
        // whose picture is offered.
        assert_eq!(cameras[0].name, "I-10");
        assert_eq!(
            cameras[0].image_url.as_deref(),
            Some("https://az511.com/map/Cctv/8")
        );
    }

    #[test]
    fn a_weather_station_reads_temperatures_wind_and_grip() {
        let stations = parse_weather(WEATHER).unwrap();
        assert_eq!(stations.len(), 2);
        let first = &stations[0];
        assert_eq!(first.id, 1858);
        assert_eq!(first.source_id, "e005def9-32b6-4b3b-9561-d97873ab6c37");
        assert_eq!(first.air_f, Some(96.6));
        assert_eq!(first.surface_f, Some(114.8));
        assert_eq!(first.wind_mph, Some(7.2));
        assert_eq!(first.wind_dir, "SW");
        assert_eq!(first.humidity_pct, Some(24.0));
        assert_eq!(first.grip, "Good");
        assert_eq!(first.max_wind_mph, Some(12.5));
        // The API stamps Unix SECONDS; the page works in milliseconds.
        assert_eq!(first.updated_ms, Some(1_752_253_380_000));
    }

    #[test]
    fn a_units_suffixed_temperature_is_still_a_number() {
        let station = &parse_weather(WEATHER).unwrap()[1];
        assert_eq!(station.air_f, Some(42.8));
        assert_eq!(station.surface_f, Some(44.6));
        assert_eq!(station.wind_mph, Some(12.0));
        assert_eq!(station.humidity_pct, Some(26.0));
        assert_eq!(station.grip, "Fair");
        assert_eq!(leading_number("no reading"), None);
        assert_eq!(leading_number("-3.5"), Some(-3.5));
    }

    #[test]
    fn a_refused_key_names_the_key_and_never_the_address() {
        let note = refusal(400, "<Error><Message>Invalid Key</Message></Error>");
        assert!(note.contains("refused the key"), "{note}");
        assert!(note.contains("Invalid Key"), "{note}");
        assert!(note.contains("AZ511_API_KEY"), "{note}");
        // The key travels in the URL, so a refusal must never quote one.
        assert!(!note.contains("http"), "{note}");
        assert!(refusal(429, "").contains("ten calls a minute"));
        assert!(refusal(500, "boom").contains("answered 500"));
    }

    #[test]
    fn a_status_says_where_a_key_comes_from_and_never_the_value() {
        let saved = status_for(Some("secret-value"), None);
        assert!(saved.configured);
        assert_eq!(saved.source, Some("settings"));
        let printed = serde_json::to_string(&saved).unwrap();
        assert!(!printed.contains("secret-value"), "{printed}");

        let env = status_for(None, Some("from-env"));
        assert!(env.configured);
        assert_eq!(env.source, Some("environment"));
        // An empty stored value falls through to the environment, not to a
        // "configured" that cannot work.
        assert_eq!(first_key(Some("  "), Some("k")).as_deref(), Some("k"));
        assert_eq!(first_key(Some("pref-key"), Some("k")).as_deref(), Some("pref-key"));
    }

    #[test]
    fn no_key_says_where_to_get_one() {
        let status = status_for(None, None);
        assert!(!status.configured);
        assert_eq!(status.source, None);
        assert!(status.note.contains("az511.gov/developers/doc"), "{}", status.note);
        assert!(missing_key().contains("AZ511_API_KEY"));
    }

    #[test]
    fn a_polyline_decodes_to_lat_lon_points() {
        // The canonical example from Google's polyline documentation.
        let points = decode_polyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@").unwrap();
        assert_eq!(points.len(), 3);
        assert!((points[0][0] - 38.5).abs() < 1e-6);
        assert!((points[0][1] - -120.2).abs() < 1e-6);
        assert!((points[2][0] - 43.252).abs() < 1e-6);
        assert!((points[2][1] - -126.453).abs() < 1e-6);
        // A geometry cut mid-point is refused, never half-decoded.
        assert!(decode_polyline("_p~iF").is_err());
    }

    #[test]
    fn a_route_body_reads_its_geometry_distance_and_refusal() {
        let body = r#"{"code":"Ok","routes":[{"distance":1609.344,
            "geometry":"_p~iF~ps|U_ulLnnqC_mqNvxq`@"}]}"#;
        let route = parse_route(body).unwrap();
        assert_eq!(route.points.len(), 3);
        assert!((route.miles - 1.0).abs() < 1e-6);
        assert_eq!(route.source, "OSRM");
        // A no-route answer is the SERVICE's sentence, not a crash.
        let none = parse_route(r#"{"code":"NoRoute","message":"No route found"}"#);
        assert!(none.unwrap_err().contains("NoRoute"));
        assert!(parse_route("not json").is_err());
        assert!(route_refusal(429).contains("throttling"));
        assert!(route_refusal(400).contains("no road route"));
    }

    #[test]
    fn a_trip_list_is_a_json_array_inside_the_size_bound() {
        assert_eq!(clean_trips("  ").unwrap(), "");
        assert_eq!(clean_trips(r#"[{"name":"A"}]"#).unwrap(), r#"[{"name":"A"}]"#);
        // A page cannot turn the pref into something nothing can parse.
        assert!(clean_trips(r#"{"name":"A"}"#).is_err());
        assert!(clean_trips("nope").is_err());
        let huge = format!("[\"{}\"]", "x".repeat(TRIPS_MAX_BYTES));
        assert!(clean_trips(&huge).unwrap_err().contains("at most"));
    }

    #[test]
    fn a_traffic_event_reads_the_documented_shape_and_says_what_closes_a_road() {
        // The shape az511.gov's own event docs publish, plus a lane restriction
        // and a row with no coordinate (the one thing this app cannot place).
        const EVENTS: &str = r#"[
          {
            "ID": 30123,
            "RoadwayName": "I-10",
            "DirectionOfTravel": "Eastbound",
            "Description": "I-10 Eastbound is closed to traffic at 7th Street due to a crash",
            "Reported": 1764000000,
            "LastUpdated": "1764000600",
            "PlannedEndDate": 1764028800,
            "LanesAffected": "All lanes",
            "Latitude": 33.4455,
            "Longitude": -112.0731
          },
          {
            "ID": 30124,
            "RoadwayName": "I-17",
            "DirectionOfTravel": "Northbound",
            "Description": "Right lane closed for construction",
            "Reported": "1764000000",
            "LastUpdated": 1764000600,
            "LanesAffected": "Right lane",
            "Latitude": 33.5012,
            "Longitude": -112.1123
          },
          {
            "ID": 30125,
            "RoadwayName": "US-60",
            "Description": "Road closed, but this row carries no coordinate",
            "Latitude": null,
            "Longitude": null
          }
        ]"#;
        let events = parse_events(EVENTS).unwrap();
        // The row with no coordinate is not a place a road can be priced from.
        assert_eq!(events.len(), 2);
        let first = &events[0];
        assert_eq!(first.id, 30123);
        assert_eq!(first.roadway, "I-10");
        assert_eq!(first.direction, "Eastbound");
        assert!(first.closure);
        assert_eq!(first.lanes.as_deref(), Some("All lanes"));
        assert_eq!(first.reported_ms, Some(1_764_000_000_000));
        assert_eq!(first.ends_ms, Some(1_764_028_800_000));
        // A lane restriction is traffic, not a closure — and a stamp the API
        // did not send is no stamp at all.
        assert!(!events[1].closure);
        assert_eq!(events[1].lanes.as_deref(), Some("Right lane"));
        assert_eq!(events[1].ends_ms, None);
        assert_eq!(events[1].reported_ms, Some(1_764_000_000_000));
    }

    #[test]
    fn a_message_sign_carries_its_board_and_a_blank_one_is_dropped() {
        // The shape az511.gov's own message-sign docs publish, plus a board with
        // nothing on it and a row with no coordinate.
        const SIGNS: &str = r#"[
          {
            "Id": "AZ--4e03c74f-0b0a-4b0f-9a31-1c7d8f3c2a10",
            "Name": "L-202 EB @ 52nd St",
            "Roadway": "L-202",
            "Direction": "Eastbound",
            "Latitude": 33.455615,
            "Longitude": -111.973848,
            "LastUpdated": 1580761737,
            "Messages": ["MINUTES TO\r\nL-101            6\r\nL-101/US-60      9"]
          },
          {
            "Id": 8123,
            "Roadway": "I-10",
            "Latitude": 33.45,
            "Longitude": -112.07,
            "Messages": ["   "]
          },
          {
            "Id": "AZ--no-coordinate",
            "Roadway": "US-60",
            "Latitude": null,
            "Longitude": null,
            "Messages": ["ROAD WORK AHEAD"]
          }
        ]"#;
        let signs = parse_signs(SIGNS).unwrap();
        // The blank board and the unplaced one are not signs this page can draw.
        assert_eq!(signs.len(), 1);
        let sign = &signs[0];
        assert_eq!(sign.id, "AZ--4e03c74f-0b0a-4b0f-9a31-1c7d8f3c2a10");
        assert_eq!(sign.name, "L-202 EB @ 52nd St");
        assert_eq!(sign.roadway, "L-202");
        assert_eq!(sign.direction, "Eastbound");
        assert_eq!(sign.messages.len(), 1);
        assert!(sign.messages[0].contains("MINUTES TO"));
        assert_eq!(sign.updated_ms, Some(1_580_761_737_000));
    }

    #[test]
    fn a_sign_without_a_name_falls_back_to_its_roadway() {
        const SIGNS: &str = r#"[{"Id": 77, "Roadway": "I-17",
          "Latitude": 33.5, "Longitude": -112.1, "Messages": ["SLOW DOWN"]}]"#;
        let signs = parse_signs(SIGNS).unwrap();
        assert_eq!(signs.len(), 1);
        assert_eq!(signs[0].id, "77");
        assert_eq!(signs[0].name, "I-17");
        assert_eq!(signs[0].updated_ms, None);
    }

    #[test]
    fn an_alert_reads_its_message_regions_and_window() {
        // The shape az511.gov's own alerts docs publish (the Notes blob is HTML
        // and is deliberately not carried: nothing draws it).
        const ALERTS: &str = r#"[
          {
            "Id": 524,
            "Message": "Interstate 10 westbound lanes are to be restricted from Baseline to Elliot roads",
            "Notes": "<p>PHOENIX &ndash; the westbound lanes …</p>",
            "StartTime": 1580761320,
            "EndTime": 1580847660,
            "LastUpdated": 1580847660,
            "Regions": ["Maricopa", "Pinal"],
            "HighImportance": true,
            "SendNotification": "true"
          },
          {
            "Id": 525,
            "Message": "   ",
            "Regions": ["Yuma"]
          }
        ]"#;
        let alerts = parse_alerts(ALERTS).unwrap();
        // A notice with no words is not a notice.
        assert_eq!(alerts.len(), 1);
        let alert = &alerts[0];
        assert_eq!(alert.id, 524);
        assert!(alert.message.starts_with("Interstate 10 westbound"));
        assert_eq!(alert.regions, vec!["Maricopa", "Pinal"]);
        assert_eq!(alert.start_ms, Some(1_580_761_320_000));
        assert_eq!(alert.end_ms, Some(1_580_847_660_000));
        assert!(alert.high_importance);
        // A stringified flag is still a flag.
        assert!(alert.send_notification);
    }

    #[test]
    fn a_closure_is_a_whole_road_and_never_a_lane() {
        assert!(closes_road("Road closed between exits 12 and 14", None));
        assert!(closes_road("All lanes closed", None));
        assert!(closes_road("Closed in both directions", None));
        // Every lane affected is the road gone, whether or not the description
        // repeats the word.
        assert!(closes_road("Crash", Some("All lanes")));
        // Some of the lanes is not the road: a restriction is traffic.
        assert!(!closes_road("Crash", Some("1 of 3 lanes")));
        assert!(!closes_road("Right lane closed for construction", Some("Right lane")));
        assert!(!closes_road("Left shoulder closed", None));
        assert!(!closes_road("", None));
    }
}
