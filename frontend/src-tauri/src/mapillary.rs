//! Mapillary street-level imagery, read for the `/drive` page.
//!
//! One read-only endpoint (`https://graph.mapillary.com/images`) behind a
//! **client token**: the token is a query parameter, so every error is built
//! through `without_url()` and no command ever returns it — the page learns
//! only whether one is configured. Two shapes are read from it:
//!
//!  - IMAGES inside a bbox around a point, nearest first, which is how a page
//!    finds a street worth driving; and
//!  - one SEQUENCE (the images a single capture pass took, in order), which is
//!    what the driving view actually walks — a sequence is a street, and the
//!    images in it are a few metres apart.
//!
//! The API answers `{"data":[…]}` and pages with `paging.next`; a sequence can
//! be longer than one page, so up to `MAX_PAGES` are read. Both answers are
//! cached ten minutes, because a street does not change and the token has a
//! rate limit.
use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const TOKEN_PREF: &str = "mapillary_token";
pub const CLIENT_ID_PREF: &str = "mapillary_client_id";
pub const CLIENT_SECRET_PREF: &str = "mapillary_client_secret";
pub const TOKEN_ENV: &str = "MAPILLARY_TOKEN";
const IMAGES_URL: &str = "https://graph.mapillary.com/images";
const FIELDS: &str = "id,computed_geometry,geometry,compass_angle,captured_at,sequence,thumb_1024_url,thumb_2048_url,is_pano";
const TIMEOUT_SECS: u64 = 20;
const CACHE_TTL: Duration = Duration::from_secs(600);
const MAX_LIMIT: usize = 100;
const MAX_PAGES: usize = 3;
const MIN_RADIUS_M: f64 = 50.0;
const MAX_RADIUS_M: f64 = 2000.0;
/// Mapillary refuses a bbox wider than 0.01° a side (January 2026), and answers
/// an over-sized one with an EMPTY list — which reads as "no imagery here".
/// The default 500 m radius is 0.0108° of longitude at Phoenix and 0.0146° at
/// Amsterdam, so an area read is a grid of legal cells.
const CELL_DEG: f64 = 0.009;
const MAX_CELLS: usize = 9;
const METRES_PER_DEGREE: f64 = 111_320.0;

/// One street-level image. `miles` is only set on an area read, so a sequence
/// row never claims a distance from a point nobody asked about.
#[derive(Debug, Clone, Serialize)]
pub struct StreetImage {
    pub id: String,
    pub lat: f64,
    pub lon: f64,
    pub miles: Option<f64>,
    pub compass_angle: Option<f64>,
    pub captured_at_ms: Option<i64>,
    pub sequence: Option<String>,
    pub thumb_url: Option<String>,
    pub large_url: Option<String>,
    pub is_pano: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub configured: bool,
    /// `settings` | `client` | `environment` — which half answered, never the
    /// value (`client` = an id + secret pair this box turns into a token).
    pub source: Option<&'static str>,
    /// A client id and secret are saved here (never the secret itself).
    pub client: bool,
    /// The value saved as a token is the app's client SECRET (or the
    /// dashboard's `MLY||<secret>` copy): it is IGNORED, because the image
    /// endpoint answers every read with an empty list for it. Named on its
    /// own so a page can say WHICH mistake is on this box instead of
    /// re-reading the note's wording.
    #[serde(rename = "secretOnly")]
    pub secret_only: bool,
    pub note: String,
}

static CACHE: Mutex<Vec<(String, Instant, Vec<StreetImage>)>> = Mutex::new(Vec::new());

fn stored(store: &crate::store::Store) -> Option<String> {
    store
        .pref_get(TOKEN_PREF)
        .ok()
        .flatten()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn from_env() -> Option<String> {
    std::env::var(TOKEN_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// The saved client id and secret, when BOTH halves are on this box.
fn stored_pair(store: &crate::store::Store) -> Option<(String, String)> {
    let read = |pref: &str| {
        store
            .pref_get(pref)
            .ok()
            .flatten()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    Some((read(CLIENT_ID_PREF)?, read(CLIENT_SECRET_PREF)?))
}

/// Mapillary's client token IS the app's id and secret joined this way — the
/// dashboard prints the same string, and the graph endpoint takes it as
/// `access_token`, so read-only imagery needs no OAuth round trip at all.
#[must_use]
pub fn client_token(client_id: &str, secret: &str) -> String {
    format!("MLY|{}|{}", client_id.trim(), secret.trim())
}

/// A Mapillary app secret is 32 hex characters and carries no `|`, so it can
/// never be a token. The developer dashboard's secret column also copies as
/// `MLY||<secret>` — a client token with an EMPTY client id — which the tile
/// API happily accepts and the image API answers with an empty list for ever
/// (Mapillary reproduced it themselves, forum 2026-10-30), so both shapes are
/// refused and ignored rather than sent as a credential the images path can
/// never serve.
fn looks_like_secret(value: &str) -> bool {
    let text = value.trim();
    if text.starts_with("MLY||") {
        return true;
    }
    text.len() == 32 && !text.contains('|') && text.chars().all(|c| c.is_ascii_hexdigit())
}

fn usable(token: Option<String>) -> Option<String> {
    token.filter(|value| !looks_like_secret(value))
}

/// The token in force: this box's saved token, then the saved id+secret pair,
/// then `MAPILLARY_TOKEN`. A stored client secret is IGNORED rather than used,
/// so a box that pasted one reads as "not configured, and here is why".
fn key_from(
    stored_token: Option<String>,
    env_token: Option<String>,
    pair: Option<(String, String)>,
) -> Option<String> {
    usable(stored_token)
        .or_else(|| pair.map(|(id, secret)| client_token(&id, &secret)))
        .or_else(|| usable(env_token))
}

#[must_use]
pub fn key(store: &crate::store::Store) -> Option<String> {
    key_from(stored(store), from_env(), stored_pair(store))
}

/// Why a value cannot be saved as the token; `None` means it can.
fn token_save_problem(token: &str) -> Option<String> {
    if token.trim().is_empty() {
        return Some("Paste a Mapillary client token first.".to_string());
    }
    if looks_like_secret(token) {
        return Some(
            "That is the app's client SECRET, not a client token — the graph API refuses it. Paste the CLIENT TOKEN from mapillary.com/dashboard/developers (it looks like MLY|client-id|client-secret), or save the client id and secret here and this box builds that token.".to_string(),
        );
    }
    None
}

fn client_problem(client_id: &str, secret: &str) -> Option<String> {
    let id = client_id.trim();
    let secret = secret.trim();
    if id.is_empty() || secret.is_empty() {
        return Some(
            "Both halves are needed — Mapillary's client token is built from the client id and the client secret.".to_string(),
        );
    }
    if id.len() < 5 || !id.chars().all(|c| c.is_ascii_digit()) {
        return Some(
            "A Mapillary client id is the app's numeric Client ID from mapillary.com/dashboard/developers.".to_string(),
        );
    }
    if secret.len() < 16 || !secret.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Some(
            "A Mapillary client secret is a long string of letters and digits (32 characters in the dashboard).".to_string(),
        );
    }
    None
}

#[must_use]
pub fn status(store: &crate::store::Store) -> Status {
    let token = stored(store);
    let env = from_env();
    let pair = stored_pair(store);
    let client = pair.is_some();
    let saved_secret = token.as_deref().is_some_and(looks_like_secret);
    let (configured, source): (bool, Option<&'static str>) = if token
        .as_deref()
        .is_some_and(|value| !looks_like_secret(value))
    {
        (true, Some("settings"))
    } else if client {
        (true, Some("client"))
    } else if env.as_deref().is_some_and(|value| !looks_like_secret(value)) {
        (true, Some("environment"))
    } else {
        (false, None)
    };
    let mut note = match source {
        Some("settings") => {
            "A Mapillary client token is saved on this box — street imagery is read through it.".to_string()
        }
        Some("client") => {
            "The client id and secret saved on this box build Mapillary's client token (MLY|client-id|client-secret); street imagery is read with it.".to_string()
        }
        Some("environment") => {
            "MAPILLARY_TOKEN is set for this box — street imagery is read with it.".to_string()
        }
        _ => "No Mapillary token yet. A client token from mapillary.com/dashboard/developers (MLY|client-id|client-secret) is read-only and needs no sign-in.".to_string(),
    };
    if saved_secret {
        note.push_str(
            " The value saved as a token is the app's client SECRET (the dashboard's secret column copies as MLY||… with no client id) and is ignored — a token is MLY|client-id|client-secret.",
        );
    }
    Status {
        configured,
        source,
        client,
        secret_only: saved_secret,
        note,
    }
}

/// Save (or clear, with `None`/an empty value) the token. Answers configured.
pub fn set_token(store: &crate::store::Store, token: Option<&str>) -> Result<bool, String> {
    let value = token.unwrap_or("").trim();
    if value.is_empty() {
        store.pref_delete(TOKEN_PREF)?;
        return Ok(key(store).is_some());
    }
    if let Some(problem) = token_save_problem(value) {
        return Err(problem);
    }
    store.pref_set(TOKEN_PREF, value)?;
    Ok(true)
}

/// Save (or clear, with two empty values) the app's client id and secret; the
/// shell then builds the client token from the pair. Answers configured.
pub fn set_client(
    store: &crate::store::Store,
    client_id: Option<&str>,
    secret: Option<&str>,
) -> Result<bool, String> {
    let id = client_id.unwrap_or("").trim();
    let secret = secret.unwrap_or("").trim();
    if id.is_empty() && secret.is_empty() {
        store.pref_delete(CLIENT_ID_PREF)?;
        store.pref_delete(CLIENT_SECRET_PREF)?;
        return Ok(key(store).is_some());
    }
    if let Some(problem) = client_problem(id, secret) {
        return Err(problem);
    }
    store.pref_set(CLIENT_ID_PREF, id)?;
    store.pref_set(CLIENT_SECRET_PREF, secret)?;
    Ok(true)
}

fn missing_token() -> String {
    "No Mapillary token is saved on this box yet — a client token from mapillary.com/dashboard/developers (MLY|client-id|client-secret) is read-only and enough for street imagery. If you only have the app's client id and secret, save both on the drive page and this box builds that token.".to_string()
}

fn validate_point(lat: f64, lon: f64) -> Result<(), String> {
    if !lat.is_finite() || !lon.is_finite() || !(-85.0..=85.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return Err("That is not a place on the map — type a latitude between -85 and 85 and a longitude between -180 and 180.".to_string());
    }
    Ok(())
}

fn bbox(lat: f64, lon: f64, radius_m: f64) -> Result<(f64, f64, f64, f64), String> {
    let d_lat = radius_m / METRES_PER_DEGREE;
    let cos = lat.to_radians().cos().abs().max(0.01);
    let d_lon = radius_m / (METRES_PER_DEGREE * cos);
    if d_lon >= 180.0 {
        return Err("That radius wraps the whole planet — ask for a smaller one near the date line.".to_string());
    }
    Ok((
        (lat - d_lat).max(-85.0),
        (lon - d_lon).max(-180.0),
        (lat + d_lat).min(85.0),
        (lon + d_lon).min(180.0),
    ))
}

/// The bbox split into cells the API accepts, bounded so one press cannot turn
/// into dozens of requests. A radius nobody asks for (the page always reads
/// 500 m) is SHRUNK until its grid fits rather than sent as an illegal box.
fn cells(lat: f64, lon: f64, radius_m: f64) -> Result<Vec<(f64, f64, f64, f64)>, String> {
    let mut radius = radius_m;
    loop {
        let (min_lat, min_lon, max_lat, max_lon) = bbox(lat, lon, radius)?;
        let rows = (((max_lat - min_lat) / CELL_DEG) - 1e-9).ceil().max(1.0) as usize;
        let cols = (((max_lon - min_lon) / CELL_DEG) - 1e-9).ceil().max(1.0) as usize;
        if rows * cols <= MAX_CELLS {
            let mut out = Vec::with_capacity(rows * cols);
            for row in 0..rows {
                for col in 0..cols {
                    let south = min_lat + row as f64 * CELL_DEG;
                    let west = min_lon + col as f64 * CELL_DEG;
                    out.push((
                        south,
                        west,
                        (south + CELL_DEG).min(max_lat),
                        (west + CELL_DEG).min(max_lon),
                    ));
                }
            }
            return Ok(out);
        }
        radius *= 0.75;
    }
}

fn miles_between(from_lat: f64, from_lon: f64, to_lat: f64, to_lon: f64) -> f64 {
    let radians = |value: f64| value * std::f64::consts::PI / 180.0;
    let d_lat = radians(to_lat - from_lat);
    let d_lon = radians(to_lon - from_lon);
    let a = (d_lat / 2.0).sin().powi(2)
        + radians(from_lat).cos() * radians(to_lat).cos() * (d_lon / 2.0).sin().powi(2);
    3958.7613 * 2.0 * a.sqrt().min(1.0).asin()
}

/// A sequence id is opaque but alphanumeric; anything else is refused rather
/// than interpolated into a query parameter.
fn sequence_problem(id: &str) -> Option<String> {
    let text = id.trim();
    if text.is_empty() {
        return Some("No sequence was named — pick a street first.".to_string());
    }
    if !text.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Some("That is not a Mapillary sequence id.".to_string());
    }
    None
}

fn text_of(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
        Value::Number(number) => Some(number.to_string()),
        Value::Object(map) => map.get("id").and_then(|inner| text_of(Some(inner))),
        _ => None,
    }
}

fn parse_images(body: &str) -> Result<Vec<StreetImage>, String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|error| format!("Mapillary answered something that is not JSON: {error}"))?;
    let rows = value
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for row in rows {
        let Some(id) = text_of(row.get("id")).or_else(|| text_of(row.get("image_id"))) else {
            continue;
        };
        let geometry = row
            .get("computed_geometry")
            .filter(|value| !value.is_null())
            .or_else(|| row.get("geometry"));
        let Some(coordinates) = geometry
            .and_then(|value| value.get("coordinates"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        let (Some(lon), Some(lat)) = (
            coordinates.first().and_then(Value::as_f64),
            coordinates.get(1).and_then(Value::as_f64),
        ) else {
            continue;
        };
        out.push(StreetImage {
            id,
            lat,
            lon,
            miles: None,
            compass_angle: row.get("compass_angle").and_then(Value::as_f64),
            captured_at_ms: row.get("captured_at").and_then(Value::as_i64),
            sequence: text_of(row.get("sequence")),
            thumb_url: text_of(row.get("thumb_1024_url")),
            large_url: text_of(row.get("thumb_2048_url")),
            is_pano: row.get("is_pano").and_then(Value::as_bool).unwrap_or(false),
        });
    }
    Ok(out)
}

fn next_cursor(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    let next = value.get("paging")?.get("next")?.as_str()?;
    let url = reqwest::Url::parse(next).ok()?;
    url.query_pairs()
        .find(|(key, _)| key == "after")
        .map(|(_, value)| value.to_string())
}

fn refusal(status: u16, body: &str) -> String {
    match status {
        401 | 403 => format!(
            "Mapillary refused this token (HTTP {status}). A client token looks like MLY|client-id|client-secret, and the app's client SECRET on its own is not one. Paste the client token from mapillary.com/dashboard/developers, or save the client id and secret on the drive page."
        ),
        429 => "Mapillary is rate-limiting this box (HTTP 429) — wait a minute and try again.".to_string(),
        _ => {
            let detail: String = body.trim().chars().take(200).collect();
            if detail.is_empty() {
                format!("Mapillary answered HTTP {status}.")
            } else {
                format!("Mapillary answered HTTP {status}: {detail}")
            }
        }
    }
}

async fn get_json(token: &str, params: &[(&str, String)]) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|error| error.without_url().to_string())?;
    let response = client
        .get(IMAGES_URL)
        .header("User-Agent", "thedorey/drive")
        .query(&[("access_token", token), ("fields", FIELDS)])
        .query(params)
        .send()
        .await
        .map_err(|error| format!("Could not reach Mapillary: {}", error.without_url()))?;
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

fn cache_get(key: &str) -> Option<Vec<StreetImage>> {
    let guard = CACHE.lock().ok()?;
    guard
        .iter()
        .find(|(stored, at, _)| stored == key && at.elapsed() < CACHE_TTL)
        .map(|(_, _, rows)| rows.clone())
}

fn cache_put(key: String, rows: Vec<StreetImage>) {
    if let Ok(mut guard) = CACHE.lock() {
        guard.retain(|(stored, _, _)| stored != &key);
        guard.insert(0, (key, Instant::now(), rows));
        guard.truncate(16);
    }
}

/// Street images around a point, nearest first.
pub async fn images(
    token: Option<&str>,
    lat: f64,
    lon: f64,
    radius_m: f64,
    limit: usize,
) -> Result<Vec<StreetImage>, String> {
    let token = token.ok_or_else(missing_token)?;
    validate_point(lat, lon)?;
    let radius = radius_m.clamp(MIN_RADIUS_M, MAX_RADIUS_M);
    let limit = limit.clamp(1, MAX_LIMIT);
    let key = format!("area:{lat:.4}:{lon:.4}:{radius:.0}:{limit}");
    if let Some(rows) = cache_get(&key) {
        return Ok(rows);
    }
    let mut rows: Vec<StreetImage> = Vec::new();
    let mut failure: Option<String> = None;
    for (south, west, north, east) in cells(lat, lon, radius)? {
        let body = get_json(
            &token,
            &[
                (
                    "bbox",
                    format!("{west:.6},{south:.6},{east:.6},{north:.6}"),
                ),
                ("limit", limit.to_string()),
            ],
        )
        .await;
        match body {
            Ok(body) => rows.extend(parse_images(&body)?),
            // One cell refusing does not lose the cells that answered; the
            // error is kept for the case where every one of them failed.
            Err(error) => failure = failure.or(Some(error)),
        }
    }
    if rows.is_empty() {
        if let Some(error) = failure {
            return Err(error);
        }
    }
    let mut seen = std::collections::HashSet::new();
    rows.retain(|row| seen.insert(row.id.clone()));
    for row in &mut rows {
        row.miles = Some(miles_between(lat, lon, row.lat, row.lon));
    }
    rows.sort_by(|left, right| {
        left.miles
            .unwrap_or(f64::MAX)
            .partial_cmp(&right.miles.unwrap_or(f64::MAX))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    rows.truncate(limit);
    cache_put(key, rows.clone());
    Ok(rows)
}

/// One capture sequence, in the order it was driven.
pub async fn sequence(token: Option<&str>, sequence_id: &str) -> Result<Vec<StreetImage>, String> {
    let token = token.ok_or_else(missing_token)?;
    if let Some(problem) = sequence_problem(sequence_id) {
        return Err(problem);
    }
    let id = sequence_id.trim();
    let key = format!("seq:{id}");
    if let Some(rows) = cache_get(&key) {
        return Ok(rows);
    }
    let mut rows: Vec<StreetImage> = Vec::new();
    let mut after: Option<String> = None;
    for _ in 0..MAX_PAGES {
        let mut params = vec![("sequence_ids", format!("[\"{id}\"]"))];
        if let Some(cursor) = &after {
            params.push(("after", cursor.clone()));
        }
        let body = get_json(&token, &params).await?;
        rows.extend(parse_images(&body)?);
        after = next_cursor(&body);
        if after.is_none() || rows.len() >= MAX_LIMIT * MAX_PAGES {
            break;
        }
    }
    let mut seen = std::collections::HashSet::new();
    rows.retain(|row| seen.insert(row.id.clone()));
    rows.sort_by_key(|row| row.captured_at_ms.unwrap_or(0));
    if rows.is_empty() {
        return Err(format!(
            "Mapillary holds no images in sequence {id} — pick another street."
        ));
    }
    cache_put(key, rows.clone());
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bbox_covers_the_asked_radius() {
        let (min_lat, min_lon, max_lat, max_lon) = bbox(33.4484, -112.074, 500.0).unwrap();
        assert!(min_lat < 33.4484 && max_lat > 33.4484);
        assert!(min_lon < -112.074 && max_lon > -112.074);
        // 500 m is ~0.0045° of latitude either side.
        assert!((max_lat - min_lat - 0.009).abs() < 0.002, "{min_lat} {max_lat}");
    }

    #[test]
    fn parses_graph_images_and_keeps_the_points_it_can_place() {
        let body = r#"{"data":[
          {"id":"111","computed_geometry":{"type":"Point","coordinates":[-112.074,33.4484]},
           "compass_angle":87.5,"captured_at":1700000000000,"sequence":"abc",
           "thumb_1024_url":"https://example/t1.jpg","thumb_2048_url":"https://example/l1.jpg","is_pano":false},
          {"id":"222","geometry":{"type":"Point","coordinates":[-111.9,33.5]},"sequence":{"id":"abc"}},
          {"id":"333","captured_at":1}
        ]}"#;
        let rows = parse_images(body).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "111");
        assert_eq!(rows[0].sequence.as_deref(), Some("abc"));
        assert_eq!(rows[0].captured_at_ms, Some(1_700_000_000_000));
        assert!(rows[0].large_url.is_some());
        assert_eq!(rows[1].sequence.as_deref(), Some("abc"));
        assert!(rows[1].thumb_url.is_none());
    }

    #[test]
    fn a_sequence_cursor_comes_from_the_paging_link() {
        let body = r#"{"data":[],"paging":{"next":"https://graph.mapillary.com/images?after=UVW&access_token=secret"}}"#;
        assert_eq!(next_cursor(body).as_deref(), Some("UVW"));
        assert!(next_cursor(r#"{"data":[]}"#).is_none());
    }

    #[test]
    fn refusals_name_the_token_and_the_rate_limit() {
        assert!(refusal(401, "").contains("mapillary.com/dashboard/developers"));
        assert!(refusal(403, "").contains("refused this token"));
        assert!(refusal(429, "").contains("rate-limiting"));
        assert!(refusal(500, "boom").contains("HTTP 500"));
        assert!(refusal(500, "boom").contains("boom"));
    }

    #[test]
    fn an_area_is_read_in_cells_the_api_accepts() {
        // 500 m at Amsterdam's latitude is 0.0146° of longitude — one box is
        // wider than the 0.01° a bbox may be, so the area is a grid.
        let grid = cells(52.373, 4.892, 500.0).unwrap();
        assert!(grid.len() > 1, "{grid:?}");
        assert!(grid.len() <= MAX_CELLS);
        for (south, west, north, east) in &grid {
            assert!(north - south <= CELL_DEG + 1e-9, "{south} {north}");
            assert!(east - west <= CELL_DEG + 1e-9, "{west} {east}");
        }
        // The centre is in one cell, and the grid covers the whole box.
        assert!(grid
            .iter()
            .any(|(s, w, n, e)| *s <= 52.373 && *n >= 52.373 && *w <= 4.892 && *e >= 4.892));
        let (min_lat, min_lon, max_lat, max_lon) = bbox(52.373, 4.892, 500.0).unwrap();
        let west = grid.iter().map(|cell| cell.1).fold(f64::MAX, f64::min);
        let east = grid.iter().map(|cell| cell.3).fold(f64::MIN, f64::max);
        let south = grid.iter().map(|cell| cell.0).fold(f64::MAX, f64::min);
        let north = grid.iter().map(|cell| cell.2).fold(f64::MIN, f64::max);
        assert!((west - min_lon).abs() < 1e-9 && (east - max_lon).abs() < 1e-9);
        assert!((south - min_lat).abs() < 1e-9 && (north - max_lat).abs() < 1e-9);
        // A radius the page never asks for is shrunk, never made illegal.
        let wide = cells(52.373, 4.892, MAX_RADIUS_M).unwrap();
        assert!(wide.len() <= MAX_CELLS);
        for (south, west, north, east) in &wide {
            assert!(north - south <= CELL_DEG + 1e-9);
            assert!(east - west <= CELL_DEG + 1e-9);
        }
    }

    #[test]
    fn miles_are_measured_from_the_query_point() {
        let miles = miles_between(33.4484, -112.074, 32.2226, -110.9747);
        assert!((miles - 106.0).abs() < 2.0, "{miles}");
        assert!(miles_between(0.0, 0.0, 0.0, 0.0) < 0.001);
    }

    #[test]
    fn a_sequence_id_must_look_like_one() {
        assert!(sequence_problem("1234567890").is_none());
        assert!(sequence_problem("abc-DEF_1").is_none());
        assert!(sequence_problem("a b").is_some());
        assert!(sequence_problem("").is_some());
    }

    #[test]
    fn a_point_off_the_globe_is_refused() {
        assert!(validate_point(33.0, -112.0).is_ok());
        assert!(validate_point(90.0, 0.0).is_err());
        assert!(validate_point(f64::NAN, 0.0).is_err());
    }

    #[test]
    fn a_client_id_and_secret_build_the_client_token() {
        assert_eq!(client_token(" 12345678901234567 ", "abc"), "MLY|12345678901234567|abc");
    }

    #[test]
    fn a_bare_app_secret_is_refused_as_a_token() {
        let secret = "0123456789abcdef0123456789abcdef";
        assert!(looks_like_secret(secret));
        // The dashboard's secret column copies as `MLY||<secret>` — an empty
        // client id, which reads the tiles and never sees an image.
        let dashed = format!("MLY||{secret}");
        assert!(looks_like_secret(&dashed));
        let problem = token_save_problem(&dashed).expect("a secret with no client id is refused");
        assert!(problem.contains("client id"), "{problem}");
        assert_eq!(key_from(Some(dashed.clone()), None, None), None);
        assert_eq!(
            key_from(
                Some(dashed),
                None,
                Some(("12345678901234567".to_string(), secret.to_string()))
            )
            .as_deref(),
            Some("MLY|12345678901234567|0123456789abcdef0123456789abcdef")
        );
        let problem = token_save_problem(secret).expect("a bare secret is refused");
        assert!(problem.contains("client SECRET"), "{problem}");
        assert!(problem.contains("MLY|client-id|client-secret"), "{problem}");
        // The dashboard's own token is not mistaken for a secret, and can be saved.
        let token = "MLY|12345678901234567|0123456789abcdef0123456789abcdef";
        assert!(!looks_like_secret(token));
        assert!(token_save_problem(token).is_none());
        assert!(token_save_problem("   ").is_some());
    }

    #[test]
    fn the_status_names_a_saved_secret_in_its_own_field_and_never_carries_it() {
        let secret = "0123456789abcdef0123456789abcdef";
        let status = Status {
            configured: false,
            source: None,
            client: false,
            secret_only: looks_like_secret(secret),
            note: "x".to_string(),
        };
        let json = serde_json::to_value(&status).expect("a status serializes");
        // camelCase, because the page reads `secretOnly`; a snake-case field
        // would silently arrive as undefined and the row would never show.
        assert_eq!(json["secretOnly"], true);
        assert!(json.get("secret_only").is_none());
        assert!(!json.to_string().contains(secret), "the credential never rides");
    }

    #[test]
    fn the_token_in_force_prefers_the_saved_token_then_the_pair_then_the_environment() {
        let secret = "0123456789abcdef0123456789abcdef";
        let pair = Some(("12345678901234567".to_string(), secret.to_string()));
        assert_eq!(
            key_from(
                Some("MLY|a|b".to_string()),
                Some("MLY|env|x".to_string()),
                pair.clone()
            )
            .as_deref(),
            Some("MLY|a|b")
        );
        // The pair is this box's choice, so it beats the deployment override.
        assert_eq!(
            key_from(None, Some("MLY|env|x".to_string()), pair.clone()).as_deref(),
            Some("MLY|12345678901234567|0123456789abcdef0123456789abcdef")
        );
        assert_eq!(
            key_from(None, Some("MLY|env|x".to_string()), None).as_deref(),
            Some("MLY|env|x")
        );
        // A stored secret is IGNORED, never sent as a bearer token.
        assert_eq!(key_from(Some(secret.to_string()), None, None), None);
        assert_eq!(
            key_from(Some(secret.to_string()), None, pair).as_deref(),
            Some("MLY|12345678901234567|0123456789abcdef0123456789abcdef")
        );
    }

    #[test]
    fn a_client_pair_needs_both_halves_and_a_numeric_id() {
        let secret = "0123456789abcdef0123456789abcdef";
        assert!(client_problem("", secret).is_some());
        assert!(client_problem("12345678901234567", "").is_some());
        assert!(client_problem("not-a-number", secret).is_some());
        assert!(client_problem("1234", secret).is_some());
        assert!(client_problem("12345678901234567", "short").is_some());
        assert!(client_problem(" 12345678901234567 ", secret).is_none());
    }
}
