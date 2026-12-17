//! Vicinity alerts — the shell's own replacement for the retired central
//! API's nationwide weather/missing-kids sync.
//!
//! Nothing is stored. The shell asks the National Weather Service for the
//! active alerts in the user's own state and NCMEC for that state's
//! missing-child poster feed, keeps only what falls inside
//! [`VICINITY_RADIUS_KM`] of the user's position, and hands the result
//! straight to the overlay.
//!
//! Why this replaced the old stack: the API synced the whole country into
//! MariaDB every 30 minutes (NWS) or daily (NCMEC) and let the browser filter
//! by distance. A desktop app only ever needs the visitor's vicinity, so the
//! queries are bounded to it and nothing is persisted.
//!
//! Data sources:
//!   * `https://api.weather.gov/points/{lat},{lon}` — the user's state (and a
//!     resolvable point for `alerts/active`).
//!   * `https://api.weather.gov/alerts/active?area={ST}` — active alerts in
//!     that state; only `Severe`/`Extreme` count as vicinity alerts.
//!   * `https://www.missingkids.org/.../XmlServlet?act=rss&...&state={ST}` —
//!     NCMEC's per-state poster feed. Posters carry no coordinates, so the
//!     "Missing From <city>, <ST>" line is geocoded via Nominatim (cached in
//!     memory, politely rate-limited).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;

/// Radius (km) inside which an alert counts as being "in the user's vicinity".
pub const VICINITY_RADIUS_KM: f64 = 80.0;

/// NWS and Nominatim both require a descriptive User-Agent.
const USER_AGENT: &str = "TheDorey/1.0 (desktop vicinity alerts)";

/// Nominatim's usage policy allows about one request per second.
const GEOCODE_DELAY: Duration = Duration::from_millis(1100);

/// Cap on NEW geocode lookups per call so a cold cache cannot stall the
/// overlay for minutes (a cached city is free). The overlay polls every
/// 10 minutes, so the cache warms without anyone waiting on it.
const GEOCODE_BUDGET_PER_CALL: usize = 30;

const NCMEC_BASE: &str =
    "https://www.missingkids.org/missingkids/servlet/XmlServlet?act=rss&LanguageCountry=en_US&orgPrefix=NCMC&state=";

/// One alert to surface near the visitor (mirrors the Angular `VicinityAlert`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VicinityAlert {
    /// `weather` | `missing-kid`
    pub kind: String,
    pub title: String,
    pub detail: String,
    /// NWS severity (`Extreme` / `Severe`); `None` for a poster. The forecast
    /// wears a tone from this word, and a word the shell did not read is never
    /// guessed back out of the detail line.
    pub severity: Option<String>,
    pub distance_km: f64,
    pub link: Option<String>,
    pub image_url: Option<String>,
}

/// One poster parsed out of NCMEC's RSS feed.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NcmecPoster {
    pub title: String,
    pub link: Option<String>,
    pub description: String,
    pub image_url: Option<String>,
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/// Great-circle distance in kilometres.
pub fn haversine_km(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    const R: f64 = 6371.0;
    let to_rad = |deg: f64| deg * std::f64::consts::PI / 180.0;
    let (phi1, phi2) = (to_rad(lat1), to_rad(lat2));
    let d_phi = to_rad(lat2 - lat1);
    let d_lambda = to_rad(lon2 - lon1);
    let a = (d_phi / 2.0).sin().powi(2)
        + phi1.cos() * phi2.cos() * (d_lambda / 2.0).sin().powi(2);
    2.0 * R * a.sqrt().atan2((1.0 - a).sqrt())
}

/// Every `[lon, lat]` pair at any nesting depth of a GeoJSON coordinates
/// array, as `(lat, lon)`.
fn flatten_points(value: &serde_json::Value, out: &mut Vec<(f64, f64)>) {
    let Some(arr) = value.as_array() else {
        return;
    };
    if arr.len() >= 2 && arr[0].is_number() && arr[1].is_number() {
        if let (Some(lon), Some(lat)) = (arr[0].as_f64(), arr[1].as_f64()) {
            out.push((lat, lon));
        }
        return;
    }
    for child in arr {
        flatten_points(child, out);
    }
}

/// Distance to the NEAREST point of a GeoJSON geometry. County-scale alert
/// polygons are large; measuring to the closest boundary vertex answers "is
/// this near me" far better than the polygon centroid (which can sit tens of
/// kilometres away from the boundary the visitor actually borders).
pub fn geometry_nearest_km(geometry: &serde_json::Value, lat: f64, lon: f64) -> Option<f64> {
    let coords = geometry.get("coordinates")?;
    let mut points = Vec::new();
    flatten_points(coords, &mut points);
    points
        .iter()
        .map(|(plat, plon)| haversine_km(lat, lon, *plat, *plon))
        .fold(None, |acc: Option<f64>, d| Some(acc.map_or(d, |a| a.min(d))))
}

// ---------------------------------------------------------------------------
// NWS weather alerts
// ---------------------------------------------------------------------------

/// True when a NWS severity string counts as an alerting one.
fn is_alerting_severity(severity: &str) -> bool {
    matches!(severity.trim().to_ascii_lowercase().as_str(), "extreme" | "severe")
}

/// Parse an `alerts/active` body into vicinity alerts.
///
/// `max_km` is the radius filter (used for the state-scoped query). Pass `None`
/// for a `?point=` query, where NWS has already resolved "does this alert cover
/// the visitor" — then a zero distance is reported and geometry is optional.
pub fn parse_nws_alerts(body: &str, lat: f64, lon: f64, max_km: Option<f64>) -> Vec<VicinityAlert> {
    let Ok(root) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(features) = root.get("features").and_then(|f| f.as_array()) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for feature in features {
        let props = feature.get("properties").unwrap_or(&serde_json::Value::Null);
        let severity = props.get("severity").and_then(|s| s.as_str()).unwrap_or("");
        if !is_alerting_severity(severity) {
            continue;
        }
        let distance = match max_km {
            Some(_) => match feature.get("geometry").and_then(|g| geometry_nearest_km(g, lat, lon)) {
                Some(d) => d,
                None => continue, // no geometry: cannot place it, so never alert
            },
            None => feature
                .get("geometry")
                .and_then(|g| geometry_nearest_km(g, lat, lon))
                .unwrap_or(0.0),
        };
        if max_km.is_some_and(|limit| distance > limit) {
            continue;
        }
        let event = props
            .get("event")
            .and_then(|e| e.as_str())
            .unwrap_or("Weather alert");
        let area = props.get("areaDesc").and_then(|a| a.as_str()).unwrap_or("");
        let detail = [severity, area]
            .iter()
            .filter(|part| !part.is_empty())
            .copied()
            .collect::<Vec<_>>()
            .join(" - ");
        out.push(VicinityAlert {
            kind: "weather".into(),
            title: event.to_string(),
            detail,
            severity: Some(severity.trim().to_string()).filter(|s| !s.is_empty()),
            distance_km: distance,
            link: props
                .get("web")
                .and_then(|w| w.as_str())
                .filter(|w| !w.is_empty())
                .map(str::to_string),
            image_url: None,
        });
    }
    out
}

// ---------------------------------------------------------------------------
// NCMEC missing-child posters
// ---------------------------------------------------------------------------

/// Read one element's tag: opens a text field for the elements that carry
/// char data, and picks up attributes everywhere. `self_closing` elements
/// (`<enclosure url="…"/>`, which is how NCMEC writes every poster image)
/// have no text, so they never open a field — only their attributes are read.
fn open_element(
    e: &quick_xml::events::BytesStart<'_>,
    current: &mut Option<NcmecPoster>,
    field: &mut Option<&'static str>,
    self_closing: bool,
) {
    match local_name(e.name().as_ref()).as_str() {
        "item" => {
            *current = Some(NcmecPoster::default());
            *field = None;
        }
        "title" => {
            if !self_closing {
                *field = Some("title");
            }
        }
        "link" => {
            // RSS 2.0 uses char data; Atom-shaped feeds put it in href.
            if let Some(href) = attr(e, "href") {
                if let Some(poster) = current.as_mut() {
                    if poster.link.is_none() {
                        poster.link = Some(href);
                    }
                }
            }
            if !self_closing {
                *field = Some("link");
            }
        }
        "description" => {
            if !self_closing {
                *field = Some("description");
            }
        }
        "enclosure" => {
            if let (Some(url), Some(poster)) = (attr(e, "url"), current.as_mut()) {
                poster.image_url = Some(url);
            }
        }
        _ => {}
    }
}

/// Parse NCMEC's RSS poster feed (RSS 2.0 `item` elements).
pub fn parse_ncmec(xml: &str) -> Vec<NcmecPoster> {
    use quick_xml::events::Event;

    let mut reader = quick_xml::Reader::from_reader(xml.as_bytes());
    let mut buf = Vec::new();
    let mut posters = Vec::new();
    let mut current: Option<NcmecPoster> = None;
    let mut field: Option<&'static str> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                open_element(&e, &mut current, &mut field, false);
            }
            Ok(Event::Empty(e)) => {
                open_element(&e, &mut current, &mut field, true);
            }
            Ok(Event::Text(ref t)) => {
                let Some(which) = field else { continue };
                let text = decode_xml(t.as_ref());
                if let Some(poster) = current.as_mut() {
                    match which {
                        "title" => poster.title.push_str(&text),
                        "link" => {
                            if poster.link.is_none() {
                                poster.link = Some(text);
                            }
                        }
                        "description" => poster.description.push_str(&text),
                        _ => {}
                    }
                }
            }
            Ok(Event::CData(ref c)) => {
                let text = decode_xml(c.as_ref());
                if field == Some("description") {
                    if let Some(poster) = current.as_mut() {
                        poster.description.push_str(&text);
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = local_name(e.name().as_ref());
                if local == "item" {
                    if let Some(poster) = current.take() {
                        if !poster.title.trim().is_empty() {
                            posters.push(poster);
                        }
                    }
                }
                field = None;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    posters
}

/// Strip a namespace prefix (`media:content` -> `content`).
fn local_name(raw: &str) -> String {
    match raw.rsplit_once(':') {
        Some((_, local)) => local.to_ascii_lowercase(),
        None => raw.to_ascii_lowercase(),
    }
}

/// Decode element text and resolve the handful of XML entities that appear in
/// poster titles and descriptions.
fn decode_xml(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// One attribute value off an element (decoded), by key name.
fn attr(e: &quick_xml::events::BytesStart<'_>, key: &str) -> Option<String> {
    for entry in e.attributes().flatten() {
        if entry.key.as_ref().eq_ignore_ascii_case(key) {
            return entry.unescape_value().ok().map(|v| v.into_owned());
        }
    }
    None
}

/// The city out of a poster's `Missing From <city>, <ST>.` line.
pub fn missing_from(description: &str) -> Option<String> {
    let marker = "Missing From";
    let idx = description.find(marker)? + marker.len();
    let rest = description[idx..].trim_start();
    let end = rest.find('.').unwrap_or(rest.len());
    let candidate = rest[..end].trim().trim_end_matches('.').trim();
    let (city, state) = candidate.rsplit_once(',')?;
    let city = city.trim();
    let state = state.trim();
    let city_ok = !city.is_empty()
        && city.chars().all(|c| c.is_ascii_alphabetic() || " .'-".contains(c));
    let state_ok = state.len() == 2 && state.chars().all(|c| c.is_ascii_alphabetic());
    (city_ok && state_ok).then(|| candidate.to_string())
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

pub(crate) fn client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(6))
        .build()
        .unwrap_or_else(|_| reqwest::blocking::Client::new())
}

pub(crate) fn get(client: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
    let resp = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json, application/rss+xml, text/xml, */*")
        .send()
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.text().map_err(|e| e.to_string())
}

/// The user's two-letter state from the NWS point lookup (also proves the
/// coordinate is inside coverage).
fn user_state(client: &reqwest::blocking::Client, lat: f64, lon: f64) -> Option<String> {
    let body = get(client, &format!("https://api.weather.gov/points/{lat},{lon}")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&body).ok()?;
    value
        .pointer("/properties/relativeLocation/properties/state")
        .and_then(|s| s.as_str())
        .map(str::to_string)
}

/// Process-lifetime city -> coordinate cache (misses cached too).
fn geocode_cache() -> &'static Mutex<HashMap<String, Option<(f64, f64)>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<(f64, f64)>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Nominatim city lookup with a shared cache and a politeness delay.
/// `budget` is decremented on a real network call; cached hits are free.
fn geocode_city(
    client: &reqwest::blocking::Client,
    city: &str,
    budget: &mut usize,
) -> Option<(f64, f64)> {
    let key = city.trim().to_lowercase();
    if key.is_empty() {
        return None;
    }
    if let Some(cached) = geocode_cache().lock().ok().and_then(|c| c.get(&key).copied()) {
        return cached;
    }
    if *budget == 0 {
        return None;
    }
    *budget -= 1;

    let mut result = None;
    let url = format!(
        "https://nominatim.openstreetmap.org/search?q={}&format=json&limit=1",
        urlencode(city.trim())
    );
    if let Ok(body) = get(client, &url) {
        if let Ok(serde_json::Value::Array(rows)) = serde_json::from_str::<serde_json::Value>(&body)
        {
            if let Some(first) = rows.first() {
                let lat = first.get("lat").and_then(|v| v.as_str()).and_then(|v| v.parse().ok());
                let lon = first.get("lon").and_then(|v| v.as_str()).and_then(|v| v.parse().ok());
                if let (Some(lat), Some(lon)) = (lat, lon) {
                    result = Some((lat, lon));
                }
            }
        }
    }
    if let Ok(mut cache) = geocode_cache().lock() {
        cache.insert(key, result);
    }
    std::thread::sleep(GEOCODE_DELAY);
    result
}

/// Geocode a free-text place (a city, or a postal code) with the shared cache
/// and Nominatim's politeness delay. Public so the everyday forecast can place
/// the box's own postal code the same way posters are placed here.
pub(crate) fn geocode_place(query: &str) -> Option<(f64, f64)> {
    geocode_params(&format!("q={}", urlencode(query)))
}

/// The same lookup for an already-encoded query (`q=…`, or
/// `postalcode=…&country=…`), cached per query with the same politeness delay.
///
/// The structured form exists because a bare postal code is ambiguous: `85345`
/// on its own resolved to a village in Ukraine, which the weather service then
/// refuses (bench 2026-11-17 — the box's own forecast went quiet for exactly
/// that reason), so a caller that knows the country must say so.
pub(crate) fn geocode_params(params: &str) -> Option<(f64, f64)> {
    let key = params.trim().to_lowercase();
    if key.is_empty() {
        return None;
    }
    if let Some(cached) = geocode_cache().lock().ok().and_then(|c| c.get(&key).copied()) {
        return cached;
    }
    let client = client();
    let mut result = None;
    let url = format!("https://nominatim.openstreetmap.org/search?{params}&format=json&limit=1");
    if let Ok(body) = get(&client, &url) {
        if let Ok(serde_json::Value::Array(rows)) = serde_json::from_str::<serde_json::Value>(&body)
        {
            if let Some(first) = rows.first() {
                let lat = first.get("lat").and_then(|v| v.as_str()).and_then(|v| v.parse().ok());
                let lon = first.get("lon").and_then(|v| v.as_str()).and_then(|v| v.parse().ok());
                if let (Some(lat), Some(lon)) = (lat, lon) {
                    result = Some((lat, lon));
                }
            }
        }
    }
    if let Ok(mut cache) = geocode_cache().lock() {
        cache.insert(key, result);
    }
    std::thread::sleep(GEOCODE_DELAY);
    result
}

/// Percent-encode a query value (unreserved characters pass through).
pub(crate) fn urlencode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// Posters within the vicinity radius, distance-sorted.
fn missing_kid_alerts(
    client: &reqwest::blocking::Client,
    xml: &str,
    lat: f64,
    lon: f64,
) -> Vec<VicinityAlert> {
    let mut budget = GEOCODE_BUDGET_PER_CALL;
    let mut out = Vec::new();
    for poster in parse_ncmec(xml) {
        let Some(city) = missing_from(&poster.description) else {
            continue;
        };
        let Some((plat, plon)) = geocode_city(client, &city, &mut budget) else {
            continue;
        };
        let distance = haversine_km(lat, lon, plat, plon);
        if distance > VICINITY_RADIUS_KM {
            continue;
        }
        let state = city.rsplit_once(',').map(|(_, s)| s.trim().to_string()).unwrap_or_default();
        out.push(VicinityAlert {
            kind: "missing-kid".into(),
            title: poster.title.clone(),
            detail: state,
            severity: None,
            distance_km: distance,
            link: poster.link.clone(),
            image_url: poster.image_url.clone(),
        });
    }
    out
}

/// Weather + missing-child alerts near `(lat, lon)`, nearest first.
///
/// Bounded to the user's own state (NWS point lookup); with no resolvable
/// state the weather leg falls back to a `?point=` query and the missing-child
/// leg is skipped — NCMEC's feed is per state and there is nothing to scope to.
pub fn fetch_vicinity(lat: f64, lon: f64) -> Result<Vec<VicinityAlert>, String> {
    if !lat.is_finite() || !lon.is_finite() || !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return Err("invalid coordinates".into());
    }
    let client = client();
    let state = user_state(&client, lat, lon);

    let mut alerts = Vec::new();
    match state.as_deref() {
        Some(state) => {
            if let Ok(body) = get(&client, &format!("https://api.weather.gov/alerts/active?area={state}")) {
                alerts.extend(parse_nws_alerts(&body, lat, lon, Some(VICINITY_RADIUS_KM)));
            }
            if let Ok(body) = get(&client, &format!("{NCMEC_BASE}{state}")) {
                alerts.extend(missing_kid_alerts(&client, &body, lat, lon));
            }
        }
        None => {
            if let Ok(body) =
                get(&client, &format!("https://api.weather.gov/alerts/active?point={lat},{lon}"))
            {
                alerts.extend(parse_nws_alerts(&body, lat, lon, None));
            }
        }
    }

    alerts.sort_by(|a, b| {
        a.distance_km
            .partial_cmp(&b.distance_km)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(alerts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn haversine_matches_known_distance() {
        // Phoenix -> Tucson is ~171 km as the crow flies (the ~180 km figure is
        // the I-10 road distance, so do not use it as the expected value).
        let d = haversine_km(33.4484, -112.0740, 32.2226, -110.9747);
        assert!((d - 170.7).abs() < 1.0, "unexpected distance {d}");
        assert!(haversine_km(33.0, -112.0, 33.0, -112.0) < 0.001);
    }

    #[test]
    fn nearest_geometry_point_beats_the_centroid() {
        // A tall thin polygon whose centroid is ~55 km north of the visitor
        // but whose southern edge is ~5 km away.
        let geometry = serde_json::json!({
            "type": "Polygon",
            "coordinates": [[
                [-112.10, 33.50],
                [-112.10, 33.60],
                [-112.05, 33.60],
                [-112.05, 33.50],
                [-112.10, 33.50]
            ]]
        });
        let d = geometry_nearest_km(&geometry, 33.45, -112.10).expect("distance");
        assert!(d < 10.0, "nearest vertex should be close, got {d}");
    }

    #[test]
    fn weather_keeps_only_severe_alerts_inside_the_radius() {
        let body = serde_json::json!({
            "features": [
                {
                    "properties": { "event": "Severe Thunderstorm Warning", "severity": "Severe", "areaDesc": "Maricopa", "web": "https://example.test/a" },
                    "geometry": { "type": "Point", "coordinates": [-112.07, 33.45] }
                },
                {
                    "properties": { "event": "Flood Advisory", "severity": "Minor", "areaDesc": "Maricopa" },
                    "geometry": { "type": "Point", "coordinates": [-112.07, 33.45] }
                },
                {
                    "properties": { "event": "Extreme Heat Warning", "severity": "Extreme", "areaDesc": "Pima" },
                    "geometry": { "type": "Point", "coordinates": [-110.97, 32.22] }
                }
            ]
        })
        .to_string();

        let alerts = parse_nws_alerts(&body, 33.45, -112.07, Some(VICINITY_RADIUS_KM));
        assert_eq!(alerts.len(), 1, "only the nearby severe alert qualifies");
        assert_eq!(alerts[0].kind, "weather");
        assert_eq!(alerts[0].title, "Severe Thunderstorm Warning");
        assert!(alerts[0].distance_km < 1.0);
        assert_eq!(alerts[0].link.as_deref(), Some("https://example.test/a"));
        // The word itself travels: the forecast's tone is this field, not a
        // substring of the detail line.
        assert_eq!(alerts[0].severity.as_deref(), Some("Severe"));
    }

    #[test]
    fn a_point_query_keeps_alerts_without_geometry() {
        let body = serde_json::json!({
            "features": [{
                "properties": { "event": "Tornado Warning", "severity": "Extreme", "areaDesc": "Maricopa" }
            }]
        })
        .to_string();
        let alerts = parse_nws_alerts(&body, 33.45, -112.07, None);
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].distance_km, 0.0);
        assert_eq!(alerts[0].severity.as_deref(), Some("Extreme"));
    }

    #[test]
    fn ncmec_feed_parses_posters_and_their_city() {
        let xml = r#"<?xml version="1.0"?>
        <rss version="2.0"><channel>
          <item>
            <title>: Jane Doe (AZ)</title>
            <link>https://www.missingkids.org/poster/1</link>
            <description>Age Now: 14. Missing: 09/08/2026. Missing From Phoenix, AZ.</description>
            <enclosure url="https://www.missingkids.org/img/1.jpg" type="image/jpeg"/>
          </item>
          <item>
            <title>: John Roe (AZ)</title>
            <link>https://www.missingkids.org/poster/2</link>
            <description>Age Now: 9. Missing: 01/02/2026. Missing From Tucson, AZ.</description>
          </item>
        </channel></rss>"#;

        let posters = parse_ncmec(xml);
        assert_eq!(posters.len(), 2);
        assert_eq!(posters[0].title, ": Jane Doe (AZ)");
        assert_eq!(posters[0].image_url.as_deref(), Some("https://www.missingkids.org/img/1.jpg"));
        assert_eq!(missing_from(&posters[0].description).as_deref(), Some("Phoenix, AZ"));
        assert_eq!(missing_from(&posters[1].description).as_deref(), Some("Tucson, AZ"));
    }

    #[test]
    fn missing_from_rejects_a_line_with_no_state() {
        assert!(missing_from("Age Now: 12. Missing From Somewhere.").is_none());
        assert!(missing_from("No location here.").is_none());
    }

    #[test]
    fn urlencode_escapes_reserved_characters() {
        assert_eq!(urlencode("Phoenix, AZ"), "Phoenix%2C+AZ");
    }

    #[test]
    fn invalid_coordinates_are_rejected() {
        assert!(fetch_vicinity(999.0, 0.0).is_err());
        assert!(fetch_vicinity(f64::NAN, 0.0).is_err());
    }
}
