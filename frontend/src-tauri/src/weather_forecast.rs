//! Everyday weather — the National Weather Service's own forecast for the
//! visitor's area, as opposed to [`crate::vicinity_alerts`], which keeps only
//! Extreme/Severe warnings.
//!
//! Nothing is stored. One call to `points/{lat},{lon}` resolves where the person
//! is (place name, the forecast URL and the hourly URL), then the forecast is
//! read and paired into day rows — a NWS period is either a day (`Today`,
//! `Monday`, temperature = the high) or a night (`Tonight`, temperature = the
//! low), and a person reads a DAY.
//!
//! **Where the coordinates come from is the load-bearing part.** The overlay has
//! the browser's position when it is granted, but a headless box, a LAN tab and
//! a kiosk that refused the prompt have none — and "no geolocation" must not
//! mean "no weather". The fallback is the answer the box already gave the guide:
//! the Schedules Direct OTA lineup id is `USA-OTA-85345`, whose tail is the
//! postal code, and that is geocoded once through the same cache and politeness
//! delay [`crate::vicinity_alerts`] already uses for missing-child posters.
//!
//! Data source: `https://api.weather.gov` (no key, no account). All three reads
//! share one blocking client whose `User-Agent` names this app, which is what
//! NWS asks for.

use serde::{Deserialize, Serialize};

/// Why a read failed, in words a page can show. The overlay swallows failures
/// (weather is a nicety), but the command answers one so a person asking by
/// hand gets the reason instead of an empty card.
fn fail(what: &str, error: impl std::fmt::Display) -> String {
    format!("{what}: {error}")
}

/// How many day rows a caller may be handed. Five is the pill's capacity and a
/// week is more than an overlay should hold.
pub const MAX_DAYS: usize = 5;

/// The hourly strip's width: the rest of today, which is what a pill can hold.
pub const MAX_HOURS: usize = 12;

/// The weather service answers 503 while it throttles a burst, and a burst is
/// exactly what a page reloading twice looks like. One pause and one retry is
/// the difference between a forecast and an empty card for half an hour.
const RETRY_PAUSE: std::time::Duration = std::time::Duration::from_millis(1500);

/// What it is like right now (the hourly forecast's first period).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherNow {
    /// Temperature in the unit the API answered with (F in the US).
    pub temperature: Option<f64>,
    /// `F` or `C`, exactly as the API spelled it (its `temperatureUnit`).
    pub unit: String,
    /// The API's own phrase — "Partly Cloudy", "Chance Showers".
    pub summary: String,
    /// `5 to 10 mph`, as the API wrote it. Never re-worded here.
    pub wind: Option<String>,
    /// Chance of precipitation, percent.
    pub precip: Option<u8>,
}

/// One day: a NWS daytime period with the night that follows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherDay {
    /// The API's name for the day ("Today", "Monday"), or the night's when the
    /// forecast opens after dark ("Tonight").
    pub name: String,
    /// The high, when a daytime period was available.
    pub high: Option<f64>,
    /// The following night's low.
    pub low: Option<f64>,
    pub unit: String,
    pub summary: String,
    pub wind: Option<String>,
    pub precip: Option<u8>,
    /// The row the pill reads out — the first one, i.e. what is happening now.
    pub today: bool,
}

/// One hour of the strip under the day rows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherHour {
    /// `3 PM`, from the wire's own local stamp.
    pub time: String,
    pub temperature: Option<f64>,
    pub unit: String,
    pub summary: String,
    pub precip: Option<u8>,
    /// The hour happening now (the strip's first row).
    pub now: bool,
}

/// The whole answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherForecast {
    /// `Phoenix, AZ` when the point lookup names one, else "your area".
    pub place: String,
    pub now: Option<WeatherNow>,
    pub days: Vec<WeatherDay>,
    /// Hour by hour for the rest of today, when the hourly wire answered.
    #[serde(default)]
    pub hours: Vec<WeatherHour>,
    /// The upstream that answered, so a page can say where it came from.
    pub source: String,
    /// Minutes since the read that produced this forecast, when it is the LAST
    /// STORED COPY replayed because the service refused. Absent = read now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub age_minutes: Option<u32>,
}

/// One raw NWS period (a day or a night).
#[derive(Debug, Clone, PartialEq)]
pub struct Period {
    pub name: String,
    /// The wire's own local start stamp (`2026-11-17T15:00:00-07:00`), which is
    /// what the hourly strip reads a clock time out of.
    pub start: Option<String>,
    pub is_day: bool,
    pub temperature: Option<f64>,
    pub unit: String,
    pub summary: String,
    pub wind: Option<String>,
    pub precip: Option<u8>,
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

fn number(value: Option<&serde_json::Value>) -> Option<f64> {
    match value? {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// A percentage, rounded and clamped: NWS has been seen to send 105 for a
/// "slight chance" that its own rounding pushed past 100.
fn percent(value: Option<&serde_json::Value>) -> Option<u8> {
    number(value).map(|v| v.round().clamp(0.0, 100.0) as u8)
}

/// Where the person is, and the two URLs that answer about it.
#[derive(Debug, Clone, PartialEq)]
pub struct Points {
    pub forecast: String,
    pub hourly: Option<String>,
    pub place: String,
}

/// Read `points/{lat},{lon}`: the forecast URLs and the place name.
pub fn parse_points(body: &str) -> Option<Points> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let props = value.get("properties")?;
    let forecast = props.get("forecast")?.as_str()?.trim().to_string();
    if forecast.is_empty() {
        return None;
    }
    let hourly = props
        .get("forecastHourly")
        .and_then(|h| h.as_str())
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .map(str::to_string);
    let relative = props.get("relativeLocation").and_then(|r| r.get("properties"));
    let text = |key: &str| {
        relative
            .and_then(|r| r.get(key))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let (city, state) = (text("city"), text("state"));
    let place = match (city.is_empty(), state.is_empty()) {
        (false, false) => format!("{city}, {state}"),
        (false, true) => city,
        _ => state,
    };
    Some(Points { forecast, hourly, place })
}

/// Read a forecast (or hourly-forecast) body's `properties.periods`.
pub fn parse_periods(body: &str) -> Vec<Period> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(rows) = value.pointer("/properties/periods").and_then(|p| p.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for row in rows {
        let name = row.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
        let start = row
            .get("startTime")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        // A row names itself by its name OR by its stamp. The hourly wire sends
        // `"name": ""` and relies on `startTime` — dropping nameless rows read
        // all 156 of them as nothing, so the strip was always empty (bench
        // 2026-11-17). A row with neither says nothing and is still dropped.
        if name.is_empty() && start.is_none() {
            continue;
        }
        out.push(Period {
            name: name.to_string(),
            start,
            // Absent `isDaytime` means a daytime period: that is the shape the
            // hourly wire always carries, and a night needs no assumption.
            is_day: row.get("isDaytime").and_then(|d| d.as_bool()).unwrap_or(true),
            temperature: number(row.get("temperature")),
            unit: row
                .get("temperatureUnit")
                .and_then(|u| u.as_str())
                .map(str::trim)
                .filter(|u| !u.is_empty())
                .unwrap_or("F")
                .to_string(),
            summary: row
                .get("shortForecast")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .trim()
                .to_string(),
            wind: row
                .get("windSpeed")
                .and_then(|w| w.as_str())
                .map(str::trim)
                .filter(|w| !w.is_empty())
                .map(str::to_string),
            precip: percent(row.pointer("/probabilityOfPrecipitation/value")),
        });
    }
    out
}

fn now_from(period: &Period) -> WeatherNow {
    WeatherNow {
        temperature: period.temperature,
        unit: period.unit.clone(),
        summary: period.summary.clone(),
        wind: period.wind.clone(),
        precip: period.precip,
    }
}

/// The higher chance of the two, so a day never understates the rain it carries.
fn worst(a: Option<u8>, b: Option<u8>) -> Option<u8> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

/// `3 PM` from an NWS stamp (`2026-11-17T15:00:00-07:00`).
///
/// The service stamps local time with its offset, so the clock part IS the time
/// where the forecast applies — which is what makes this readable with no
/// timezone database, and this app has none.
pub fn hour_label(start: &str) -> String {
    let time = start.split_once('T').map(|(_, rest)| rest).unwrap_or(start);
    let Ok(hour) = time.get(0..2).unwrap_or("").parse::<u32>() else {
        return String::new();
    };
    if hour > 23 {
        return String::new();
    }
    let clock = match hour % 12 {
        0 => 12,
        other => other,
    };
    format!("{clock} {}", if hour < 12 { "AM" } else { "PM" })
}

/// The hourly periods as a strip: a clock time, a temperature, the chance of
/// rain, the first one marked as now.
///
/// A period the wire gave no readable stamp for is DROPPED rather than drawn
/// under an empty label — a column nobody can place in time is noise.
pub fn hours_from(periods: &[Period]) -> Vec<WeatherHour> {
    let mut out = Vec::new();
    for period in periods {
        let Some(start) = period.start.as_deref() else {
            continue;
        };
        let time = hour_label(start);
        if time.is_empty() {
            continue;
        }
        out.push(WeatherHour {
            time,
            temperature: period.temperature,
            unit: period.unit.clone(),
            summary: period.summary.clone(),
            precip: period.precip,
            now: out.is_empty(),
        });
        if out.len() >= MAX_HOURS {
            break;
        }
    }
    out
}

/// Pair the periods into days: a daytime period takes the night after it as its
/// low, and a night with no day ahead of it (a forecast opened at dusk) is its
/// own row so the pill still says something true.
pub fn pair_days(periods: &[Period]) -> Vec<WeatherDay> {
    let mut days = Vec::new();
    let mut i = 0;
    while i < periods.len() && days.len() < MAX_DAYS {
        let period = &periods[i];
        let today = days.is_empty();
        if period.is_day {
            let night = periods.get(i + 1).filter(|next| !next.is_day);
            days.push(WeatherDay {
                name: period.name.clone(),
                high: period.temperature,
                low: night.and_then(|n| n.temperature),
                unit: period.unit.clone(),
                summary: period.summary.clone(),
                wind: period.wind.clone(),
                precip: worst(period.precip, night.and_then(|n| n.precip)),
                today,
            });
            i += if night.is_some() { 2 } else { 1 };
        } else {
            days.push(WeatherDay {
                name: period.name.clone(),
                high: None,
                low: period.temperature,
                unit: period.unit.clone(),
                summary: period.summary.clone(),
                wind: period.wind.clone(),
                precip: period.precip,
                today,
            });
            i += 1;
        }
    }
    days
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/// A read that tolerates one NWS refusal: the second attempt is the whole
/// remedy for a throttle, and a real outage still says so.
fn get_retry(client: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
    match crate::vicinity_alerts::get(client, url) {
        Ok(body) => Ok(body),
        Err(first) => {
            std::thread::sleep(RETRY_PAUSE);
            crate::vicinity_alerts::get(client, url).map_err(|_| first)
        }
    }
}

/// The Nominatim query for a postal code, pinned to a country when the lineup
/// id names one (`USA-OTA-85345`).
///
/// The country is load-bearing, not decoration: `postalcode=85345` alone
/// resolved to a village in Ukraine, and the weather service refuses a point
/// outside its coverage (bench 2026-11-17). With no marker the query is still
/// the structured postal one, which is at least unambiguous within a country.
pub fn postal_params(postal: &str, country_marker: &str) -> String {
    let country = match country_marker.trim().to_ascii_uppercase().as_str() {
        "USA" | "US" => Some("United States"),
        "CAN" | "CA" => Some("Canada"),
        "MEX" | "MX" => Some("Mexico"),
        _ => None,
    };
    match country {
        Some(name) => format!(
            "postalcode={}&country={}",
            crate::vicinity_alerts::urlencode(postal.trim()),
            crate::vicinity_alerts::urlencode(name)
        ),
        None => format!("postalcode={}", crate::vicinity_alerts::urlencode(postal.trim())),
    }
}

/// The coordinates to ask about: the caller's, else the box's own postal code.
pub fn resolve_point(lat: Option<f64>, lon: Option<f64>) -> Result<(f64, f64), String> {
    if let (Some(lat), Some(lon)) = (lat, lon) {
        if !lat.is_finite()
            || !lon.is_finite()
            || !(-90.0..=90.0).contains(&lat)
            || !(-180.0..=180.0).contains(&lon)
        {
            return Err("invalid coordinates".into());
        }
        return Ok((lat, lon));
    }
    // No position: the guide already knows where the box receives TV, and its
    // OTA lineup id carries the postal code AND the country. Geocoding it costs
    // one cached lookup, and a box without a guide simply has no forecast.
    let (postal, country) = crate::feed_briefing::lineup_place().ok_or_else(|| {
        "no position and no postal code from the guide — pick a guide lineup, or allow location"
            .to_string()
    })?;
    let params = postal_params(&postal, &country);
    crate::vicinity_alerts::geocode_params(&params)
        .or_else(|| crate::vicinity_alerts::geocode_place(&postal))
        .ok_or_else(|| format!("could not place postal code {postal} on a map"))
}

// ---------------------------------------------------------------------------
// The last answer, because a refusal is not an outage
// ---------------------------------------------------------------------------

/// Where the last good read is kept, set once from the setup hook.
static CACHE_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// The cached copy's file name, beside the database and the other records.
pub const CACHE_FILE: &str = "weather-forecast.json";

pub fn init_cache_dir(dir: std::path::PathBuf) {
    let _ = CACHE_DIR.set(dir);
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The point a stored answer belongs to, at a precision a cache can compare
/// (`33.45,-112.07`).
pub fn cache_point(lat: f64, lon: f64) -> String {
    format!("{lat:.2},{lon:.2}")
}

/// How old a stored read is, in whole minutes — floored at zero so a clock that
/// moved backwards reads as fresh rather than as a negative age.
pub fn age_minutes(read_at_ms: i64, now_ms: i64) -> u32 {
    ((now_ms - read_at_ms).max(0) / 60_000) as u32
}

/// Keep this answer for a refusal after a restart. A write that fails is not
/// worth reporting: the cache is a courtesy, never the feature.
pub fn store_cached(
    dir: &std::path::Path,
    point: &str,
    forecast: &WeatherForecast,
    read_at_ms: i64,
) {
    let payload = serde_json::json!({
        "point": point,
        "readAtMs": read_at_ms,
        "forecast": forecast,
    });
    let Ok(text) = serde_json::to_string(&payload) else {
        return;
    };
    let temp = dir.join(format!("{CACHE_FILE}.tmp"));
    if std::fs::write(&temp, text).is_ok() && std::fs::rename(&temp, dir.join(CACHE_FILE)).is_err() {
        let _ = std::fs::remove_file(&temp);
    }
}

/// The stored answer for THIS point, aged. `None` when there is none, when it
/// belongs to another place, or when the file is unreadable — a cache that
/// cannot be read is a cache that was never written.
pub fn read_cached(dir: &std::path::Path, point: &str, now_ms: i64) -> Option<WeatherForecast> {
    let body = std::fs::read_to_string(dir.join(CACHE_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&body).ok()?;
    if value.get("point").and_then(|p| p.as_str())? != point {
        return None;
    }
    let read_at = value.get("readAtMs").and_then(|v| v.as_i64()).unwrap_or(0);
    let mut forecast: WeatherForecast = serde_json::from_value(value.get("forecast")?.clone()).ok()?;
    forecast.age_minutes = Some(age_minutes(read_at, now_ms));
    Some(forecast)
}

/// The area's forecast: what it is doing now, the next few days and the hours
/// left of today.
///
/// A refusal is not an outage: when the service will not answer, the last good
/// read for the SAME point is replayed with its age, so a box that restarted
/// during a throttle still draws a card instead of nothing.
pub fn forecast(lat: Option<f64>, lon: Option<f64>) -> Result<WeatherForecast, String> {
    match read_wire(lat, lon) {
        Ok((point, forecast)) => {
            if let Some(dir) = CACHE_DIR.get() {
                store_cached(dir, &point, &forecast, now_ms());
            }
            Ok(forecast)
        }
        Err(error) => {
            let point = resolve_point(lat, lon).ok().map(|(lat, lon)| cache_point(lat, lon));
            if let (Some(dir), Some(point)) = (CACHE_DIR.get(), point) {
                if let Some(cached) = read_cached(dir, &point, now_ms()) {
                    return Ok(cached);
                }
            }
            Err(error)
        }
    }
}

/// The wire itself: the point the answer is for, and the answer.
fn read_wire(lat: Option<f64>, lon: Option<f64>) -> Result<(String, WeatherForecast), String> {
    let (lat, lon) = resolve_point(lat, lon)?;
    let client = crate::vicinity_alerts::client();
    let point_body = get_retry(
        &client,
        &format!("https://api.weather.gov/points/{lat:.4},{lon:.4}"),
    )
    .map_err(|e| fail("the National Weather Service did not answer", e))?;
    let points = parse_points(&point_body)
        .ok_or_else(|| "the National Weather Service has no forecast for this point".to_string())?;

    let body = get_retry(&client, &points.forecast)
        .map_err(|e| fail("the forecast could not be read", e))?;
    let periods = parse_periods(&body);
    if periods.is_empty() {
        return Err("the forecast carried no periods".into());
    }

    // "Now" is the hourly wire's first period — the nearest thing NWS publishes
    // to a current temperature without a station observation, which is a second
    // host that can be stale or down. The same read feeds the hourly strip, so
    // a page never pays for it twice.
    let hourly = points
        .hourly
        .as_deref()
        .and_then(|url| get_retry(&client, url).ok())
        .map(|body| parse_periods(&body))
        .unwrap_or_default();
    let now = hourly
        .first()
        .map(now_from)
        .or_else(|| periods.first().map(now_from));

    let days = pair_days(&periods);
    if days.is_empty() {
        return Err("the forecast carried no days".into());
    }
    Ok((
        cache_point(lat, lon),
        WeatherForecast {
            place: if points.place.is_empty() {
                "your area".to_string()
            } else {
                points.place
            },
            now,
            days,
            hours: hours_from(&hourly),
            source: "National Weather Service".to_string(),
            age_minutes: None,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn points_body() -> String {
        serde_json::json!({
            "properties": {
                "forecast": "https://api.weather.gov/gridpoints/PSR/1,1/forecast",
                "forecastHourly": "https://api.weather.gov/gridpoints/PSR/1,1/forecast/hourly",
                "relativeLocation": { "properties": { "city": "Phoenix", "state": "AZ" } }
            }
        })
        .to_string()
    }

    #[test]
    fn points_resolve_the_forecast_urls_and_the_place() {
        let points = parse_points(&points_body()).expect("points");
        assert_eq!(points.forecast, "https://api.weather.gov/gridpoints/PSR/1,1/forecast");
        assert_eq!(
            points.hourly.as_deref(),
            Some("https://api.weather.gov/gridpoints/PSR/1,1/forecast/hourly")
        );
        assert_eq!(points.place, "Phoenix, AZ");
        // A point with a city but no state still names something.
        let city_only = serde_json::json!({
            "properties": {
                "forecast": "https://example.test/f",
                "relativeLocation": { "properties": { "city": "Eloy", "state": "" } }
            }
        })
        .to_string();
        let points = parse_points(&city_only).expect("points");
        assert_eq!(points.place, "Eloy");
        assert!(points.hourly.is_none());
        // No forecast URL is no answer at all.
        assert!(parse_points("{\"properties\":{}}").is_none());
        assert!(parse_points("not json").is_none());
    }

    fn period(name: &str, is_day: bool, temp: f64, summary: &str, precip: Option<u8>) -> Period {
        Period {
            name: name.into(),
            start: None,
            is_day,
            temperature: Some(temp),
            unit: "F".into(),
            summary: summary.into(),
            wind: Some("5 to 10 mph".into()),
            precip,
        }
    }

    #[test]
    fn a_day_pairs_with_the_night_that_follows_it() {
        let days = pair_days(&[
            period("Today", true, 92.0, "Sunny", Some(0)),
            period("Tonight", false, 71.0, "Clear", Some(0)),
            period("Monday", true, 88.0, "Mostly Sunny", Some(20)),
            period("Monday Night", false, 66.0, "Partly Cloudy", Some(30)),
        ]);
        assert_eq!(days.len(), 2, "two days out of four periods");
        assert_eq!(days[0].name, "Today");
        assert_eq!((days[0].high, days[0].low), (Some(92.0), Some(71.0)));
        assert_eq!(days[0].summary, "Sunny", "the DAY's phrase, not the night's");
        assert!(days[0].today);
        assert_eq!(days[1].name, "Monday");
        assert_eq!((days[1].high, days[1].low), (Some(88.0), Some(66.0)));
        assert!(!days[1].today);
    }

    #[test]
    fn a_night_with_no_day_ahead_is_its_own_row() {
        // A forecast opened after dark: the first period is a night.
        let days = pair_days(&[
            period("Tonight", false, 71.0, "Clear", None),
            period("Monday", true, 88.0, "Sunny", None),
            period("Monday Night", false, 66.0, "Clear", None),
        ]);
        assert_eq!(days.len(), 2);
        assert_eq!(days[0].name, "Tonight");
        assert_eq!((days[0].high, days[0].low), (None, Some(71.0)));
        assert!(days[0].today, "the row the pill reads out");
        assert_eq!(days[1].name, "Monday");
    }

    #[test]
    fn a_day_never_understates_the_rain_it_carries() {
        let days = pair_days(&[
            period("Today", true, 92.0, "Sunny", Some(10)),
            period("Tonight", false, 71.0, "Showers", Some(60)),
        ]);
        assert_eq!(days[0].precip, Some(60), "the night's higher chance counts");
        let single = pair_days(&[period("Monday", true, 80.0, "Sunny", None)]);
        assert_eq!(single[0].precip, None, "no chance published is not zero");
        assert_eq!(single[0].low, None, "a day with no night after it has no low");
    }

    #[test]
    fn the_day_list_is_capped() {
        let mut periods = Vec::new();
        for i in 0..20 {
            periods.push(period(&format!("Day {i}"), true, 80.0, "Sunny", None));
        }
        assert_eq!(pair_days(&periods).len(), MAX_DAYS);
    }

    #[test]
    fn periods_parse_from_the_wire_and_bad_bodies_are_empty() {
        let body = serde_json::json!({
            "properties": { "periods": [
                { "name": "This Afternoon", "isDaytime": true, "temperature": 92,
                  "temperatureUnit": "F", "windSpeed": "5 to 10 mph", "shortForecast": "Sunny",
                  "probabilityOfPrecipitation": { "unitCode": "wmoUnit:percent", "value": null } },
                { "name": "Tonight", "isDaytime": false,
                  "temperature": "71", "temperatureUnit": "F", "shortForecast": "Clear",
                  "probabilityOfPrecipitation": { "value": 105 } }
            ] }
        })
        .to_string();
        let periods = parse_periods(&body);
        assert_eq!(periods.len(), 2);
        assert_eq!(periods[0].temperature, Some(92.0));
        assert_eq!(periods[0].precip, None, "a null chance is no chance published");
        assert!(!periods[1].is_day);
        assert_eq!(periods[1].temperature, Some(71.0), "a numeric string still reads");
        assert_eq!(periods[1].precip, Some(100), "clamped, never 105%");
        assert!(parse_periods("{}").is_empty());
        assert!(parse_periods("<html>").is_empty());
    }

    #[test]
    fn an_hourly_row_names_itself_by_its_stamp() {
        // The hourly wire sends `"name": ""` for every period and dates each one
        // with `startTime`, so a nameless row WITH a stamp is a period. Counting
        // the name first read 156 real hours as none.
        let body = serde_json::json!({
            "properties": { "periods": [
                { "name": "", "startTime": "2026-11-17T15:00:00-07:00", "isDaytime": true,
                  "temperature": 78, "temperatureUnit": "F", "shortForecast": "Partly Cloudy",
                  "probabilityOfPrecipitation": { "value": 5 } },
                { "name": "", "temperature": 70, "temperatureUnit": "F" }
            ] }
        })
        .to_string();
        let periods = parse_periods(&body);
        assert_eq!(periods.len(), 1, "a row with neither a name nor a stamp says nothing");
        assert_eq!(hour_label(periods[0].start.as_deref().unwrap()), "3 PM");
        let hours = hours_from(&periods);
        assert_eq!(hours.len(), 1);
        assert_eq!(hours[0].time, "3 PM");
        assert_eq!(hours[0].temperature, Some(78.0));
        assert!(hours[0].now);
    }

    #[test]
    fn a_now_reads_the_hourlys_first_period() {
        let body = serde_json::json!({
            "properties": { "periods": [
                { "name": "This Afternoon", "temperature": 78, "temperatureUnit": "F",
                  "shortForecast": "Partly Cloudy", "windSpeed": "3 mph",
                  "probabilityOfPrecipitation": { "value": 5 } }
            ] }
        })
        .to_string();
        let now = now_from(&parse_periods(&body)[0]);
        assert_eq!(now.temperature, Some(78.0));
        assert_eq!(now.summary, "Partly Cloudy");
        assert_eq!(now.wind.as_deref(), Some("3 mph"));
        assert_eq!(now.precip, Some(5));
        assert_eq!(now.unit, "F");
    }

    #[test]
    fn an_hourly_stamp_reads_as_a_clock_time() {
        assert_eq!(hour_label("2026-11-17T15:00:00-07:00"), "3 PM");
        assert_eq!(hour_label("2026-11-17T00:00:00-07:00"), "12 AM");
        assert_eq!(hour_label("2026-11-17T12:00:00-07:00"), "12 PM");
        assert_eq!(hour_label("2026-11-17T09:00:00+00:00"), "9 AM");
        // A stamp nobody can read is no label at all, never "0 AM".
        assert_eq!(hour_label("garbage"), "");
        assert_eq!(hour_label("2026-11-17T99:00:00-07:00"), "");
    }

    #[test]
    fn the_hourly_strip_is_capped_and_marked() {
        let mut periods = Vec::new();
        for hour in 0..20 {
            let mut row = period(&format!("{hour}:00"), true, 70.0 + hour as f64, "Sunny", Some(5));
            row.start = Some(format!("2026-11-17T{hour:02}:00:00-07:00"));
            periods.push(row);
        }
        let hours = hours_from(&periods);
        assert_eq!(hours.len(), MAX_HOURS, "a pill cannot hold a whole day");
        assert_eq!(hours[0].time, "12 AM");
        assert!(hours[0].now, "the first period is what is happening now");
        assert!(!hours[1].now);
        assert_eq!(hours[0].temperature, Some(70.0));
        // A period the wire gave no stamp for is dropped, never drawn unlabelled.
        let mut unlabelled = period("Somewhen", true, 70.0, "Sunny", None);
        unlabelled.start = None;
        assert!(hours_from(&[unlabelled]).is_empty());
    }

    fn forecast_fixture() -> WeatherForecast {
        WeatherForecast {
            place: "Phoenix, AZ".into(),
            now: None,
            days: pair_days(&[period("Today", true, 92.0, "Sunny", Some(0))]),
            hours: hours_from(&[Period {
                name: "3 PM".into(),
                start: Some("2026-11-17T15:00:00-07:00".into()),
                is_day: true,
                temperature: Some(78.0),
                unit: "F".into(),
                summary: "Partly Cloudy".into(),
                wind: None,
                precip: Some(5),
            }]),
            source: "National Weather Service".into(),
            age_minutes: None,
        }
    }

    #[test]
    fn a_refused_read_replays_the_last_one_for_the_same_point() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-weather-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let stored = forecast_fixture();
        store_cached(&dir, "33.45,-112.07", &stored, 1_000_000);

        let read = read_cached(&dir, "33.45,-112.07", 1_000_000 + 90 * 60_000).expect("cached");
        assert_eq!(read.place, "Phoenix, AZ");
        assert_eq!(read.hours.len(), 1, "the strip survives the round trip");
        assert_eq!(read.age_minutes, Some(90), "the card says how old it is");

        // Another place's answer is not this place's weather.
        assert!(read_cached(&dir, "40.71,-74.01", 1_000_000).is_none());
        // A clock that moved backwards reads as fresh, never as a negative age.
        assert_eq!(
            read_cached(&dir, "33.45,-112.07", 0).and_then(|f| f.age_minutes),
            Some(0)
        );

        // A corrupt file is a cache that was never written, not a failed read.
        std::fs::write(dir.join(CACHE_FILE), "<html>").expect("write");
        assert!(read_cached(&dir, "33.45,-112.07", 1_000_000).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_postal_code_is_pinned_to_its_country() {
        // The bug this pins: `85258` alone resolved to a village in Ukraine and
        // the weather service then refused the point, so the box's own forecast
        // went quiet (bench 2026-11-17).
        assert_eq!(
            postal_params("85345", "USA"),
            "postalcode=85345&country=United+States"
        );
        assert_eq!(postal_params("M5V 2T6", "CAN"), "postalcode=M5V+2T6&country=Canada");
        assert_eq!(postal_params("06700", "mex"), "postalcode=06700&country=Mexico");
        // An unknown marker still asks the structured question.
        assert_eq!(postal_params("12345", ""), "postalcode=12345");
        assert_eq!(postal_params("12345", "XYZ"), "postalcode=12345");
    }

    #[test]
    fn explicit_coordinates_are_validated() {
        assert_eq!(resolve_point(Some(33.45), Some(-112.07)), Ok((33.45, -112.07)));
        assert!(resolve_point(Some(999.0), Some(0.0)).is_err());
        assert!(resolve_point(Some(f64::NAN), Some(0.0)).is_err());
        // One coordinate alone is not a position; without a guide postal code
        // this box cannot say where it is, and that is an error rather than a
        // guess (a bench with a guide answers from it instead).
        let half = resolve_point(Some(33.45), None);
        if crate::feed_briefing::lineup_postal_code().is_none() {
            assert!(half.is_err());
        }
    }

    /// The live wire, opt-in: `THEDOREY_LIVE_FORECAST=33.45,-112.07 cargo test
    /// --lib weather_forecast::tests::live_forecast -- --ignored --nocapture`.
    /// With no coordinates it resolves the box's own postal code, which is the
    /// path a headless box really uses.
    #[test]
    #[ignore]
    fn live_forecast() {
        let coords = std::env::var("THEDOREY_LIVE_FORECAST").ok().and_then(|raw| {
            let (lat, lon) = raw.split_once(',')?;
            Some((lat.trim().parse::<f64>().ok()?, lon.trim().parse::<f64>().ok()?))
        });
        let (lat, lon) = match coords {
            Some((lat, lon)) => (Some(lat), Some(lon)),
            None => (None, None),
        };
        let forecast = forecast(lat, lon).expect("forecast");
        println!("place: {}", forecast.place);
        if let Some(now) = &forecast.now {
            println!(
                "now: {:?}{} {} · wind {:?} · precip {:?}%",
                now.temperature, now.unit, now.summary, now.wind, now.precip
            );
        }
        for day in &forecast.days {
            println!(
                "{}: high {:?} / low {:?} {} · precip {:?}% · {}{}",
                day.name,
                day.high,
                day.low,
                day.unit,
                day.precip,
                day.summary,
                if day.today { " · today" } else { "" }
            );
        }
        for hour in &forecast.hours {
            println!(
                "  {} {:?}{} · precip {:?}% · {}{}",
                hour.time,
                hour.temperature,
                hour.unit,
                hour.precip,
                hour.summary,
                if hour.now { " · now" } else { "" }
            );
        }
        println!("hours: {}", forecast.hours.len());
        assert!(!forecast.days.is_empty());

    }
}
