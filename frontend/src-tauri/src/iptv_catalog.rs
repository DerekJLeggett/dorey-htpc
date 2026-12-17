//! Self-contained IPTV station catalog.
//!
//! The app no longer needs the central API to list channels: a compact
//! iptv-org snapshot ships inside the binary (`resources/iptv-catalog.json.gz`,
//! built by `scripts/build-iptv-catalog.mjs`), and `iptv_catalog_refresh`
//! can replace it from the same public static datasets. Stations carry no EPG
//! here — guide data is collected only for favorites (see `iptv_epg`).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::Manager;

/// Snapshot compiled into the binary so a fresh install works offline.
const BUNDLED: &[u8] = include_bytes!("../resources/iptv-catalog.json.gz");
const SNAPSHOT_FILE: &str = "iptv-catalog.json.gz";
const API: &str = "https://iptv-org.github.io/api";
const MAX_LOGO_CANDIDATES: usize = 6;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snapshot {
    #[serde(default)]
    pub generated: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub countries: Vec<CountryRow>,
    #[serde(default)]
    pub stations: Vec<StationRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CountryRow {
    pub code: String,
    pub name: String,
    #[serde(default)]
    pub flag: Option<String>,
    #[serde(default)]
    pub languages: Vec<String>,
    #[serde(default)]
    pub stations: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StationRow {
    pub id: String,
    pub name: String,
    pub country: String,
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default)]
    pub languages: Vec<String>,
    #[serde(default)]
    pub logo: Option<String>,
    #[serde(default, rename = "logoCandidates")]
    pub logo_candidates: Vec<String>,
    #[serde(default)]
    pub streams: Vec<String>,
}

/// What the UI sees for one station (no EPG fields on purpose).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StationDto {
    pub id: String,
    pub name: String,
    pub country: String,
    pub categories: Vec<String>,
    pub languages: Vec<String>,
    pub logo: Option<String>,
    pub logo_candidates: Vec<String>,
    pub stream_url: Option<String>,
    pub streams: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CountryDto {
    pub code: String,
    pub name: String,
    pub flag: Option<String>,
    pub stations: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshDto {
    pub stations: usize,
    pub countries: usize,
    pub generated: String,
}

/// Loaded snapshot + O(1) lookups by country and station id.
pub struct Catalog {
    pub generated: String,
    countries: Vec<CountryDto>,
    stations_by_country: HashMap<String, Vec<usize>>,
    by_id: HashMap<String, usize>,
    stations: Vec<StationRow>,
}

impl Catalog {
    /// Every station row, for readers that resolve an identity by name (the
    /// upcoming guide's recordability check). Read-only and borrow-free.
    pub(crate) fn rows(&self) -> &[StationRow] {
        &self.stations
    }

    pub(crate) fn from_snapshot(snap: Snapshot) -> Self {
        let mut stations_by_country: HashMap<String, Vec<usize>> = HashMap::new();
        let mut by_id = HashMap::new();
        for (idx, station) in snap.stations.iter().enumerate() {
            stations_by_country
                .entry(station.country.to_ascii_uppercase())
                .or_default()
                .push(idx);
            by_id.insert(station.id.clone(), idx);
        }
        let stations = snap.stations;
        // The bundled snapshot is name-sorted; a refreshed one may not be.
        for list in stations_by_country.values_mut() {
            list.sort_by(|a, b| {
                stations[*a]
                    .name
                    .to_lowercase()
                    .cmp(&stations[*b].name.to_lowercase())
            });
        }
        let countries = snap
            .countries
            .into_iter()
            .map(|c| CountryDto {
                code: c.code,
                name: c.name,
                flag: c.flag,
                stations: c.stations,
            })
            .collect();
        Self {
            generated: snap.generated,
            countries,
            stations_by_country,
            by_id,
            stations,
        }
    }

    pub fn countries(&self) -> Vec<CountryDto> {
        self.countries.clone()
    }

    pub fn stations_in(&self, country: &str) -> Vec<StationDto> {
        let code = country.trim().to_ascii_uppercase();
        self.stations_by_country
            .get(&code)
            .map(|idxs| idxs.iter().filter_map(|i| self.dto(*i)).collect())
            .unwrap_or_default()
    }

    pub fn station(&self, id: &str) -> Option<StationDto> {
        self.by_id.get(id).and_then(|i| self.dto(*i))
    }

    /// The record a stored id names, tolerating the old `@Region` suffix.
    ///
    /// iptv-org used to list one entry PER REGION — `BBCCanada.uk@Canada`,
    /// `MovieSphere.us@US` — and the bundled snapshot now carries one record
    /// per brand (`MovieSphere.us`). A star created back then named nothing at
    /// all: no identity, no stream, no guide, and the coverage panel could only
    /// report it as unknown. The base id IS the brand the star was about (the
    /// regional FEED is gone, not renamed), so it answers for it.
    ///
    /// Deliberately a READ-side resolution, not a rewrite of `favorites`: a
    /// star is the user's data, and collapsing five regional stars onto one id
    /// would delete rows they set up. The record comes back with the CATALOG's
    /// id; a caller that keys rows by the star (guide rows, a lineup row's
    /// identity) substitutes the asked id itself.
    pub fn station_for(&self, id: &str) -> Option<StationDto> {
        let id = id.trim();
        if let Some(dto) = self.station(id) {
            return Some(dto);
        }
        // A capture mint (`KNXVDT.us@SD`) and a broadcast/radio id are not
        // catalog aliases: only a region tag on a directory id is.
        let (base, region) = id.split_once('@')?;
        let region = region.trim();
        if region.is_empty() || region.eq_ignore_ascii_case("sd") {
            return None;
        }
        self.station(base.trim())
    }

    /// Resolve ids across the WHOLE catalog (any country). My Lineup needs
    /// this: favorites stay starred while the browser lists a different
    /// country, and must still resolve to their identity/streams/guide.
    pub fn stations_by_ids(&self, ids: &[String]) -> Vec<StationDto> {
        ids.iter()
            .filter_map(|raw| {
                let id = raw.trim();
                let mut dto = self.station_for(id)?;
                // The star's own id is the row's identity: My Lineup stars and
                // un-stars by it, and the guide is stored under it.
                dto.id = id.to_string();
                Some(dto)
            })
            .collect()
    }

    /// Country (ISO alpha-2) a station id belongs to, if it is in the catalog.
    pub fn country_of(&self, id: &str) -> Option<String> {
        self.by_id
            .get(id)
            .map(|i| self.stations[*i].country.to_ascii_uppercase())
    }

    pub fn station_ids(&self) -> impl Iterator<Item = &str> {
        self.stations.iter().map(|s| s.id.as_str())
    }

    fn dto(&self, idx: usize) -> Option<StationDto> {
        let s = self.stations.get(idx)?;
        Some(StationDto {
            id: s.id.clone(),
            name: s.name.clone(),
            country: s.country.clone(),
            categories: s.categories.clone(),
            languages: s.languages.clone(),
            logo: s.logo.clone(),
            logo_candidates: if s.logo_candidates.is_empty() {
                s.logo.iter().cloned().collect()
            } else {
                s.logo_candidates
                    .iter()
                    .take(MAX_LOGO_CANDIDATES)
                    .cloned()
                    .collect()
            },
            stream_url: s.streams.first().cloned(),
            streams: s.streams.clone(),
        })
    }
}

fn cache() -> &'static Mutex<Option<Arc<Catalog>>> {
    static C: OnceLock<Mutex<Option<Arc<Catalog>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

fn snapshot_path(app: &crate::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app-data dir: {e}"))?;
    Ok(dir.join(SNAPSHOT_FILE))
}

/// Bundled snapshot, unless a refreshed copy exists in app data.
pub fn catalog(app: &crate::AppHandle) -> Result<Arc<Catalog>, String> {
    let dir = app.path().app_data_dir().ok();
    catalog_from_dir(dir.as_deref())
}

/// The same snapshot for a process with no Tauri handle (the built-in MCP
/// server): `dir` is app data when it has a refreshed catalog, else bundled.
pub fn catalog_from_dir(dir: Option<&std::path::Path>) -> Result<Arc<Catalog>, String> {
    let mut guard = cache().lock().map_err(|e| e.to_string())?;
    if let Some(existing) = guard.as_ref() {
        return Ok(existing.clone());
    }
    let refreshed = dir.map(|d| d.join(SNAPSHOT_FILE)).filter(|p| p.exists());
    let bytes = match refreshed {
        Some(path) => std::fs::read(&path).map_err(|e| format!("read {}: {e}", path.display()))?,
        None => BUNDLED.to_vec(),
    };
    let mut json = String::new();
    flate2::read::GzDecoder::new(bytes.as_slice())
        .read_to_string(&mut json)
        .map_err(|e| format!("gunzip iptv catalog: {e}"))?;
    let snap: Snapshot =
        serde_json::from_str(&json).map_err(|e| format!("parse iptv catalog: {e}"))?;
    let loaded = Arc::new(Catalog::from_snapshot(snap));
    *guard = Some(loaded.clone());
    Ok(loaded)
}

fn invalidate() {
    if let Ok(mut guard) = cache().lock() {
        *guard = None;
    }
}

// ---------------------------------------------------------------------------
// Refresh from the public iptv-org static datasets
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct RawChannel {
    id: String,
    name: String,
    country: Option<String>,
    #[serde(default)]
    categories: Vec<String>,
}

#[derive(Deserialize)]
struct RawFeed {
    channel: Option<String>,
    id: Option<String>,
    #[serde(default)]
    is_main: bool,
    #[serde(default)]
    languages: Vec<String>,
}

#[derive(Deserialize)]
struct RawStream {
    channel: Option<String>,
    feed: Option<String>,
    url: Option<String>,
    quality: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
}

#[derive(Deserialize)]
struct RawLogo {
    channel: Option<String>,
    feed: Option<String>,
    url: Option<String>,
    #[serde(default)]
    in_use: bool,
}

#[derive(Deserialize)]
struct RawCountry {
    code: String,
    name: String,
    flag: Option<String>,
    #[serde(default)]
    languages: Vec<String>,
}

fn fetch_json<T: serde::de::DeserializeOwned>(
    client: &reqwest::blocking::Client,
    name: &str,
) -> Result<T, String> {
    let url = format!("{API}/{name}.json");
    let res = client
        .get(&url)
        .send()
        .map_err(|e| format!("{name}: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("{name}: HTTP {}", res.status()));
    }
    let bytes = res.bytes().map_err(|e| format!("{name}: {e}"))?;
    serde_json::from_slice::<T>(&bytes).map_err(|e| format!("{name}: {e}"))
}

fn normalize_country(code: &str) -> String {
    let upper = code.trim().to_ascii_uppercase();
    if upper == "UK" {
        "GB".into()
    } else {
        upper
    }
}

/// Download the public dataset and atomically replace the local snapshot.
pub fn refresh(app: &crate::AppHandle) -> Result<RefreshDto, String> {
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;

    let channels: Vec<RawChannel> = fetch_json(&client, "channels")?;
    let feeds: Vec<RawFeed> = fetch_json(&client, "feeds")?;
    let streams: Vec<RawStream> = fetch_json(&client, "streams")?;
    let logos: Vec<RawLogo> = fetch_json(&client, "logos")?;
    let countries: Vec<RawCountry> = fetch_json(&client, "countries")?;

    let mut logos_by_channel: HashMap<String, Vec<(i32, String)>> = HashMap::new();
    for logo in logos {
        let (Some(channel), Some(url)) = (logo.channel, logo.url) else {
            continue;
        };
        let score = (if logo.in_use { 2 } else { 0 }) + (if logo.feed.is_none() { 1 } else { 0 });
        let candidates = logos_by_channel.entry(channel).or_default();
        if !candidates.iter().any(|(_, candidate)| candidate == &url) {
            candidates.push((score, url));
        }
    }
    for candidates in logos_by_channel.values_mut() {
        candidates.sort_by(|a, b| b.0.cmp(&a.0));
    }

    let mut lang_by_channel: HashMap<String, Vec<String>> = HashMap::new();
    for feed in &feeds {
        let Some(channel) = feed.channel.as_ref() else {
            continue;
        };
        let list = lang_by_channel.entry(channel.clone()).or_default();
        for lang in &feed.languages {
            if !list.contains(lang) {
                list.push(lang.clone());
            }
        }
    }

    let mut main_feeds: HashMap<String, bool> = HashMap::new();
    for feed in &feeds {
        if let (Some(channel), Some(id)) = (feed.channel.as_ref(), feed.id.as_ref()) {
            main_feeds.insert(format!("{channel}@{id}"), feed.is_main);
        }
    }

    let mut streams_by_channel: HashMap<String, Vec<(i32, String)>> = HashMap::new();
    for stream in streams {
        let (Some(channel), Some(url)) = (stream.channel, stream.url) else {
            continue;
        };
        let main = stream
            .feed
            .as_ref()
            .and_then(|f| main_feeds.get(&format!("{channel}@{f}")))
            .copied()
            .unwrap_or(false);
        let score = if main { 4 } else { 0 }
            + if stream.quality.is_some() { 2 } else { 0 }
            + if stream.labels.is_empty() { 0 } else { -2 };
        let list = streams_by_channel.entry(channel).or_default();
        if !list.iter().any(|(_, u)| u == &url) {
            list.push((score, url));
        }
    }

    let mut by_country: HashMap<String, u32> = HashMap::new();
    let mut stations: Vec<StationRow> = Vec::new();
    for channel in channels {
        let Some(candidates) = streams_by_channel.get_mut(&channel.id) else {
            continue;
        };
        let Some(country) = channel.country.as_deref() else {
            continue;
        };
        if candidates.is_empty() {
            continue;
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0));
        let country = normalize_country(country);
        let mut languages = lang_by_channel.remove(&channel.id).unwrap_or_default();
        languages.sort();
        let logo_candidates = logos_by_channel
            .remove(&channel.id)
            .unwrap_or_default()
            .into_iter()
            .take(MAX_LOGO_CANDIDATES)
            .map(|(_, url)| url)
            .collect::<Vec<_>>();
        let logo = logo_candidates.first().cloned();
        *by_country.entry(country.clone()).or_insert(0) += 1;
        stations.push(StationRow {
            id: channel.id,
            name: channel.name,
            country,
            categories: channel.categories,
            languages,
            logo,
            logo_candidates,
            streams: candidates.iter().map(|(_, u)| u.clone()).collect(),
        });
    }
    stations.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    let country_rows: Vec<CountryRow> = countries
        .into_iter()
        .map(|c| {
            let code = normalize_country(&c.code);
            let count = by_country.get(&code).copied().unwrap_or(0);
            CountryRow {
                code,
                name: c.name,
                flag: c.flag,
                languages: c.languages,
                stations: count,
            }
        })
        .filter(|c| c.stations > 0)
        .collect();

    let snapshot = Snapshot {
        generated: iso_now(),
        source: "iptv-org.github.io/api".into(),
        countries: country_rows,
        stations,
    };
    let json = serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?;
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    gz.write_all(&json).map_err(|e| e.to_string())?;
    let bytes = gz.finish().map_err(|e| e.to_string())?;

    let path = snapshot_path(app)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("gz.tmp");
    std::fs::write(&tmp, &bytes).map_err(|e| format!("write snapshot: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("replace snapshot: {e}"))?;
    invalidate();

    Ok(RefreshDto {
        stations: snapshot.stations.len(),
        countries: snapshot.countries.len(),
        generated: snapshot.generated,
    })
}

/// RFC3339 UTC timestamp for the snapshot header / UI.
pub fn iso_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    format_epoch_seconds(secs)
}

/// `YYYY-MM-DDTHH:MM:SSZ` from Unix seconds (no chrono dependency).
pub fn format_epoch_seconds(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Howard Hinnant's days-from-civil inverse (proleptic Gregorian).
pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::{civil_from_days, format_epoch_seconds, normalize_country, Catalog, Snapshot};

    #[test]
    fn epoch_formatting_is_utc() {
        assert_eq!(format_epoch_seconds(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_epoch_seconds(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(civil_from_days(0), (1970, 1, 1));
    }

    #[test]
    fn uk_country_code_normalizes_to_gb() {
        assert_eq!(normalize_country("uk"), "GB");
        assert_eq!(normalize_country("us"), "US");
    }

    #[test]
    fn station_dto_keeps_alternate_logos_and_supports_legacy_rows() {
        let catalog = Catalog::from_snapshot(Snapshot {
            generated: "2026-01-01T00:00:00Z".into(),
            source: "test".into(),
            countries: vec![],
            stations: vec![
                super::StationRow {
                    id: "A.us".into(),
                    name: "A".into(),
                    country: "US".into(),
                    categories: vec![],
                    languages: vec![],
                    logo: Some("https://example.com/a.png".into()),
                    logo_candidates: vec![
                        "https://example.com/a.png".into(),
                        "https://example.com/a-alt.png".into(),
                    ],
                    streams: vec![],
                },
                super::StationRow {
                    id: "B.us".into(),
                    name: "B".into(),
                    country: "US".into(),
                    categories: vec![],
                    languages: vec![],
                    logo: Some("https://example.com/b.png".into()),
                    logo_candidates: vec![],
                    streams: vec![],
                },
            ],
        });

        assert_eq!(
            catalog.station("A.us").unwrap().logo_candidates,
            vec![
                "https://example.com/a.png".to_string(),
                "https://example.com/a-alt.png".to_string(),
            ]
        );
        assert_eq!(
            catalog.station("B.us").unwrap().logo_candidates,
            vec!["https://example.com/b.png".to_string()]
        );
    }

    #[test]
    fn catalog_filters_by_country_and_resolves_ids() {
        let catalog = Catalog::from_snapshot(Snapshot {
            generated: "2026-01-01T00:00:00Z".into(),
            source: "test".into(),
            countries: vec![],
            stations: vec![
                super::StationRow {
                    id: "A.us".into(),
                    name: "A".into(),
                    country: "US".into(),
                    categories: vec![],
                    languages: vec![],
                    logo: None,
                    logo_candidates: vec![],
                    streams: vec!["http://a".into()],
                },
                super::StationRow {
                    id: "B.gb".into(),
                    name: "B".into(),
                    country: "GB".into(),
                    categories: vec![],
                    languages: vec![],
                    logo: None,
                    logo_candidates: vec![],
                    streams: vec!["http://b".into()],
                },
            ],
        });
        assert_eq!(catalog.stations_in("US").len(), 1);
        assert_eq!(catalog.stations_in("gb").len(), 1);
        assert_eq!(
            catalog.station("B.gb").unwrap().stream_url.as_deref(),
            Some("http://b")
        );
        assert_eq!(catalog.country_of("A.us").as_deref(), Some("US"));
        // My Lineup resolves stars across countries, not just the browsed one.
        let ids = vec![
            " A.us ".to_string(),
            "B.gb".to_string(),
            "gone.us".to_string(),
        ];
        let resolved = catalog.stations_by_ids(&ids);
        assert_eq!(resolved.len(), 2);
        assert_eq!(resolved[0].id, "A.us");
        assert_eq!(resolved[1].id, "B.gb");
    }

    /// A star made when the snapshot listed one entry PER REGION still names
    /// the brand: the record answers for it, WITHOUT the star's id changing
    /// (a capture mint is not an alias, and neither is an unknown brand).
    #[test]
    fn a_region_suffixed_star_resolves_to_its_brand() {
        let catalog = Catalog::from_snapshot(Snapshot {
            generated: "2026-01-01T00:00:00Z".into(),
            source: "test".into(),
            countries: vec![],
            stations: vec![super::StationRow {
                id: "MovieSphere.us".into(),
                name: "MovieSphere".into(),
                country: "US".into(),
                categories: vec![],
                languages: vec![],
                logo: None,
                logo_candidates: vec![],
                streams: vec!["http://movie".into()],
            }],
        });
        assert_eq!(
            catalog
                .station_for("MovieSphere.us@US")
                .and_then(|s| s.stream_url),
            Some("http://movie".into())
        );
        assert_eq!(
            catalog.station_for("MovieSphere.us@US").unwrap().id,
            "MovieSphere.us"
        );
        // A capture mint is a broadcast channel, never a directory alias.
        assert!(catalog.station_for("KNXVDT.us@SD").is_none());
        // Nothing in the catalog answers to this brand, alias or not.
        assert!(catalog.station_for("Nowhere.us@UK").is_none());
        // My Lineup keeps the STARRED id: that is the row's identity and where
        // its guide is stored.
        let resolved = catalog.stations_by_ids(&["MovieSphere.us@US".to_string()]);
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].id, "MovieSphere.us@US");
        assert_eq!(resolved[0].name, "MovieSphere");
    }
}
