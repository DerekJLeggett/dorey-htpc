//! Local IPTV EPG collection for FAVORITED stations only.
//!
//! The guide source is the user's OWN Schedules Direct capture — the local
//! SQLite database the OTA/broadcast guide already reads (`sd_epg`), and the
//! only EPG provider left: the `iptv-epg.org` country files and the
//! `i.mjh.nz` FAST guides were the last external guide dependencies and are
//! gone. A favorited IPTV channel gets its rows from the capture's streaming
//! lineup (`USA-AMZPV-X`-style, never the OTA one), resolved by display name
//! onto the bundled catalog's station ids.
//!
//! Rows live in `iptv_epg_programs` and are read by `iptv_epg_timeline`. A
//! favorite the streaming lineup does not carry (the Pluto/FAST channels
//! Amazon does not list) keeps NO rows: an empty guide is the honest answer,
//! and the grid renders its own guide-gap cell.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

use crate::iptv_catalog::{Catalog, StationDto};
use crate::sd_epg::{SdGuideRow, SdIptvChannel};
use crate::store::{EpgProgramRow, Store};

/// Stored guide provenance (`iptv_epg_meta.source`): the provider plus the
/// lineup the rows came from, so a row can name its own source.
const SOURCE: &str = "schedulesdirect";
/// Provenance of a favorite the streaming lineups do not carry — no rows, and
/// the grid's guide-gap cell says why.
const SOURCE_GAP: &str = "none";
/// Schedule depth stored per station: two days of history (the grid can
/// scroll back) and a week ahead (the upcoming-shows search reads that far).
const STORE_DAYS_BACK: i64 = 2;
const STORE_DAYS_AHEAD: i64 = 7;
/// How long a built timeline is reused.
const TIMELINE_TTL_MS: i64 = 30_000;
/// Distinct requests kept: a page reads one window, and a filter change that
/// asks for another one must not throw the first away.
const TIMELINE_CACHE_MAX: usize = 4;

struct TimelineCacheEntry {
    key: String,
    built_ms: i64,
    generation: u64,
    rows: Vec<ChannelTimelineDto>,
}

fn timeline_cache() -> &'static Mutex<Vec<TimelineCacheEntry>> {
    static CACHE: OnceLock<Mutex<Vec<TimelineCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

/// Bumped whenever the stored rows change, so the next read rebuilds.
static TIMELINE_GENERATION: AtomicU64 = AtomicU64::new(0);

/// The rows under a built timeline changed — drop every one of them.
pub(crate) fn invalidate_timeline_cache() {
    TIMELINE_GENERATION.fetch_add(1, Ordering::Relaxed);
}

/// The request as an identity. Order is part of it: rows come back in the
/// order asked for, so two orderings are two answers.
fn timeline_key(station_ids: &[String], hours: u32, details: bool) -> String {
    let mut key = if details {
        format!("{hours}+details")
    } else {
        hours.to_string()
    };
    for id in station_ids {
        key.push('\u{1}');
        key.push_str(id.trim());
    }
    key
}

fn timeline_cache_lookup(key: &str, generation: u64) -> Option<Vec<ChannelTimelineDto>> {
    let cache = timeline_cache().lock().unwrap_or_else(|e| e.into_inner());
    let entry = cache.iter().find(|e| e.key == key)?;
    if entry.generation != generation
        || crate::store::now_ms().saturating_sub(entry.built_ms) > TIMELINE_TTL_MS
    {
        return None;
    }
    Some(entry.rows.clone())
}

fn timeline_cache_store(key: String, generation: u64, rows: &[ChannelTimelineDto]) {
    let mut cache = timeline_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|e| e.key != key);
    cache.push(TimelineCacheEntry {
        key,
        built_ms: crate::store::now_ms(),
        generation,
        rows: rows.to_vec(),
    });
    while cache.len() > TIMELINE_CACHE_MAX {
        let oldest = cache
            .iter()
            .enumerate()
            .min_by_key(|(_, e)| e.built_ms)
            .map(|(i, _)| i);
        match oldest {
            Some(i) => {
                cache.remove(i);
            }
            None => break,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgRefreshDto {
    /// Favorites the capture covered — rows were stored for them.
    pub stations: usize,
    /// Guide rows stored.
    pub programs: usize,
    /// Every streaming lineup read, in preference order (empty = the capture
    /// has none).
    pub lineups: Vec<String>,
    /// Favorites no streaming lineup has a station for (no rows; the grid
    /// shows a guide gap for them).
    pub missing: usize,
    pub errors: Vec<String>,
}

/// One airing in a channel's timeline.
///
/// The grid cell draws a title, a time range and a category, so those (plus
/// the id a booking is keyed by) are always sent. The details drawer and the
/// show search are the only readers of the rest — a 421-station page was
/// 1.27 MB of plot summaries and repeated station ids for 2 438 airings, and a
/// cell is opened one at a time — so they ride a `details` request instead
/// (`timeline_with_details`), and an entry that has them omits them from the
/// wire entirely.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgEntryDto {
    pub program_id: String,
    pub start_time: String,
    pub end_time: String,
    pub is_live: bool,
    pub title: String,
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub airing_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub station_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_minutes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episode_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelTimelineDto {
    pub station_id: String,
    pub channel_name: String,
    pub logo_url: Option<String>,
    pub stream_url: Option<String>,
    pub is_working: bool,
    pub epg: Vec<EpgEntryDto>,
    /// Where the stored rows came from, e.g. `Schedules Direct · USA-AMZPV-X`.
    /// None when no guide was ever collected for the station.
    pub guide_source: Option<String>,
    /// Why a station has NO rows (`guide_source` is None then): the streaming
    /// lineup does not carry it, or the capture holds no airings for it.
    pub guide_gap: Option<String>,
}

/// One library row asking for its show's artwork: the capture's show title,
/// the channel brand it aired on, and when the capture began.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowArtQuery {
    pub title: Option<String>,
    pub channel: Option<String>,
    pub at_ms: Option<i64>,
}

/// Collect the guide for the requested favorites from the local Schedules
/// Direct capture.
///
/// The requested ids are replaced as ONE set: rows for a station the capture's
/// streaming lineup does not carry are deleted, so a station that fell out of
/// the lineup cannot keep showing a schedule no provider stands behind any
/// more. A capture that cannot be read at all leaves the stored guide alone —
/// a missing DB must never blank a working guide.
pub fn refresh(
    store: &Store,
    catalog: &Catalog,
    station_ids: &[String],
) -> Result<EpgRefreshDto, String> {
    let wanted: HashSet<String> = station_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut dto = EpgRefreshDto {
        stations: 0,
        programs: 0,
        lineups: Vec::new(),
        missing: wanted.len(),
        errors: Vec::new(),
    };
    if wanted.is_empty() {
        return Ok(dto);
    }
    // Only catalog stations can come back out of `timeline()`, so a favorite
    // whose id the catalog does not know contributes nothing (a broadcast,
    // provider-renamed or retired directory id).
    //
    // An `@Region` id is not one of those: it names a brand the snapshot now
    // lists once (`MovieSphere.us@US` → `MovieSphere.us`), so it resolves to
    // that record. Stars that alias onto ONE record are the same channel now,
    // which is why the index is keyed per RECORD: a name two starred ids share
    // would otherwise read as ambiguous and never collect anything, and the
    // collected rows fan back out to every star of the brand below.
    let (stations, stars_by_record) = resolve_aliases(catalog, &wanted);
    let records: HashSet<String> = stars_by_record.keys().cloned().collect();
    // Starred id → the record it names (the fan-out happens at the write).
    let record_of: HashMap<&str, &str> = stars_by_record
        .iter()
        .flat_map(|(record, stars)| stars.iter().map(move |s| (s.as_str(), record.as_str())))
        .collect();
    let index = NameIndex::build(&stations, &records);

    let lineups = match crate::sd_epg::iptv_lineups(None) {
        Ok(found) => found,
        Err(e) => {
            dto.errors.push(format!("Schedules Direct capture unreadable: {e}"));
            return Ok(dto);
        }
    };
    // No streaming lineup in the capture is not a failure: an OTA-only
    // account has none, and an OTA lineup is never this guide's source.
    if lineups.is_empty() {
        dto.errors.push(
            "the Schedules Direct capture has no streaming (non-OTA) lineup".into(),
        );
        return Ok(dto);
    }
    dto.lineups = lineups.iter().map(|(id, _)| id.clone()).collect();

    // A hand-picked guide channel wins over everything the name bridge finds:
    // the user has already answered the question the matcher guesses at. The
    // maps are keyed by the STAR, so ask with both namespaces and fold an
    // alias answer onto the record it names.
    let mut askable: HashSet<String> = records.clone();
    askable.extend(wanted.iter().cloned());
    let mut matched = manual_matches(store, &askable, &lineups)?;
    for m in &mut matched {
        if let Some(record) = record_of.get(m.station_id.as_str()) {
            m.station_id = (*record).to_string();
        }
    }
    for auto in match_iptv_channels(&lineups, &index, &records) {
        if !matched.iter().any(|m| m.station_id == auto.station_id) {
            matched.push(auto);
        }
    }
    matched.sort_by(|a, b| a.station_id.cmp(&b.station_id));
    if matched.is_empty() {
        // Nothing in any lineup answers to a favorite. Clearing here would
        // punish a matching miss with a blank guide, so the rows stay as they
        // are and the answer says so.
        dto.errors.push(format!(
            "no favorite matched a station in: {name}",
            name = dto.lineups.join(", ")
        ));
        return Ok(dto);
    }
    let keys: Vec<String> = matched.iter().map(|m| m.station_key.clone()).collect();
    let rows: Vec<SdGuideRow> = match crate::sd_epg::schedule_rows_for(
        None,
        &keys,
        STORE_DAYS_BACK,
        STORE_DAYS_AHEAD,
    ) {
        Ok(rows) => rows,
        Err(e) => {
            dto.errors.push(format!("Schedules Direct schedules unreadable: {e}"));
            return Ok(dto);
        }
    };
    // SD station key → the catalog station (and lineup) it answers for.
    let by_key: HashMap<&str, &StationMatch> = matched
        .iter()
        .map(|m| (m.station_key.as_str(), m))
        .collect();
    let mut programs: Vec<EpgProgramRow> = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(m) = by_key.get(row.station.as_str()) else {
            continue; // a station the matcher did not keep
        };
        if row.end_ms <= row.start_ms || row.title.trim().is_empty() {
            continue;
        }
        programs.push(EpgProgramRow {
            station_id: m.station_id.clone(),
            start_ms: row.start_ms,
            end_ms: row.end_ms,
            title: row.title.trim().to_string(),
            description: row.description,
            category: row.category,
            episode_title: row.episode_title,
            // SD's show artwork is a local sidecar (sd-fetch-artwork.py), not
            // a URL — the recordings library resolves it through
            // `sd_epg_program_detail`, so the stored guide carries none.
            icon_url: None,
        });
    }

    // Persist per lineup so `iptv_epg_meta.source` says WHICH lineup a
    // station's rows came from, and per gap so an empty row can name its
    // reason instead of looking like a failed refresh.
    //
    // Rows are written under the STARRED id (the id `timeline()` is asked
    // for), so a schedule collected for a record fans out to every star that
    // names it — an old regional star shows the brand's guide instead of an
    // empty row.
    let rows_out: Vec<EpgProgramRow> = programs
        .into_iter()
        .flat_map(|p| {
            let stars = stars_by_record.get(&p.station_id).cloned().unwrap_or_default();
            stars.into_iter().map(move |star| EpgProgramRow {
                station_id: star,
                ..p.clone()
            })
        })
        .collect();
    let covered: HashSet<String> = rows_out.iter().map(|p| p.station_id.clone()).collect();
    // One write per lineup so the stored source names it.
    let mut by_lineup: HashMap<String, Vec<EpgProgramRow>> = HashMap::new();
    for row in rows_out {
        let Some(record) = record_of.get(row.station_id.as_str()) else {
            continue;
        };
        let Some(m) = matched.iter().find(|m| m.station_id == *record) else {
            continue;
        };
        by_lineup.entry(m.lineup.clone()).or_default().push(row);
    }
    for (lineup, rows) in by_lineup {
        let ids: Vec<String> = rows
            .iter()
            .map(|r| r.station_id.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        dto.programs += store.epg_replace_stations(&ids, &rows, &format!("{SOURCE}:{lineup}"))?;
    }
    let gaps: Vec<String> = wanted
        .iter()
        .filter(|id| !covered.contains(*id))
        .cloned()
        .collect();
    if !gaps.is_empty() {
        store.epg_replace_stations(&gaps, &[], SOURCE_GAP)?;
    }
    dto.stations = covered.len();
    dto.missing = gaps.len();
    // Rows were replaced (or a gap was re-stamped): a built timeline is stale.
    invalidate_timeline_cache();
    Ok(dto)
}

/// One lineup's station chosen for one catalog station.
#[derive(Debug, Clone, PartialEq)]
struct StationMatch {
    /// Catalog station id (the id `timeline()` renders).
    station_id: String,
    /// The schedule key inside that lineup.
    station_key: String,
    /// The lineup the schedule comes from.
    lineup: String,
}

/// One SD station per catalog station, across every streaming lineup.
///
/// Two different things are collapsed here, and both would interleave a
/// guide if they were not:
///  * inside ONE lineup a provider feed appears per region (`Cinemax HD`,
///    `Cinemax HD (Pacific)`), so the best name match wins there; and
///  * across lineups the same brand is listed again (Amazon's lineup and a
///    second service's both carry `Cinemax Hits`), so the FIRST lineup that
///    carries a station keeps it. `iptv_lineups` hands them in preference
///    order (IPTV-labelled and widest first), which is why this takes the
///    first answer rather than scoring lineups against each other.
fn match_iptv_channels(
    lineups: &[(String, Vec<SdIptvChannel>)],
    index: &NameIndex,
    wanted: &HashSet<String>,
) -> Vec<StationMatch> {
    let mut out: Vec<StationMatch> = Vec::new();
    let mut taken: HashSet<String> = HashSet::new();
    // TWO passes on purpose. Every lineup gets a chance at an EXACT match
    // (name, callsign, qualifier-stripped) before any lineup may answer with
    // the looser word-level one, so a forgiving match can never take a station
    // away from a lineup that names it outright.
    for allow_loose in [false, true] {
        for (lineup, channels) in lineups {
            // id → ((how good the name match, channel order), SD station key)
            let mut best: HashMap<String, ((u8, u8, u32, u32), String)> = HashMap::new();
            // id → the SD stations that answered it with the LOOSE tier. A
            // brand with two regional copies ("HBO East" + "HBO West") must
            // never be guessed between, so a station two channels answer is
            // dropped rather than picked by channel order.
            let mut loose: HashMap<String, HashSet<String>> = HashMap::new();
            for channel in channels {
                let Some((id, score)) = pick_sd_channel(index, wanted, channel, lineup, allow_loose)
                else {
                    continue;
                };
                if taken.contains(&id) {
                    continue; // an earlier (preferred) lineup already covers it
                }
                if score == LOOSE_SCORE {
                    loose
                        .entry(id.clone())
                        .or_default()
                        .insert(channel.station.clone());
                }
                let order = channel_order(&channel.vchannel);
                let rank = (score, order.0, order.1, order.2);
                match best.get(&id) {
                    // An equally good (or better) answer already won: keep it.
                    // Ties therefore resolve to the channel listed first.
                    Some((current, _)) if *current <= rank => {}
                    _ => {
                        best.insert(id, (rank, channel.station.clone()));
                    }
                }
            }
            best.retain(|id, (rank, _)| {
                rank.0 != LOOSE_SCORE || loose.get(id).is_some_and(|keys| keys.len() == 1)
            });
            for (id, (_, key)) in best {
                taken.insert(id.clone());
                out.push(StationMatch {
                    station_id: id,
                    station_key: key,
                    lineup: lineup.clone(),
                });
            }
        }
    }
    out.sort_by(|a, b| a.station_id.cmp(&b.station_id));
    out
}

/// The catalog records a set of starred ids names, and the stars that named
/// each one.
///
/// A star made when the snapshot listed one entry PER REGION
/// (`MovieSphere.us@US`) names a brand the catalog now carries once, so it
/// resolves to that record. Two such stars can name ONE record, which is why
/// collection runs per RECORD: the name index treats a name two starred ids
/// share as ambiguous and would collect nothing for either, while the
/// collected schedule fans back out to every star of the brand when it is
/// written.
fn resolve_aliases(
    catalog: &Catalog,
    wanted: &HashSet<String>,
) -> (Vec<StationDto>, HashMap<String, Vec<String>>) {
    let mut stations: Vec<StationDto> = Vec::new();
    let mut stars_by_record: HashMap<String, Vec<String>> = HashMap::new();
    // Sorted so the index is built the same way every run (a `HashSet` order
    // would make a tie between two favorites resolve differently per launch).
    let mut ids: Vec<&String> = wanted.iter().collect();
    ids.sort();
    for id in ids {
        let Some(dto) = catalog.station_for(id) else {
            continue;
        };
        stars_by_record
            .entry(dto.id.clone())
            .or_default()
            .push(id.clone());
        if !stations.iter().any(|s| s.id == dto.id) {
            stations.push(dto);
        }
    }
    (stations, stars_by_record)
}

/// Guide channels the user assigned by hand, resolved against the capture
/// that is actually installed: a saved key that a lineup no longer carries
/// stops applying instead of pointing at nothing.
fn manual_matches(
    store: &Store,
    wanted: &HashSet<String>,
    lineups: &[(String, Vec<SdIptvChannel>)],
) -> Result<Vec<StationMatch>, String> {
    let maps = store.epg_maps()?;
    let mut out = Vec::new();
    for map in maps {
        if !wanted.contains(&map.station_id) {
            continue;
        }
        // The saved lineup first; then any lineup, in case the account moved
        // the same station key into another one.
        let resolved = lineups
            .iter()
            .find(|(lineup, channels)| {
                *lineup == map.lineup && channels.iter().any(|c| c.station == map.sd_station)
            })
            .map(|(lineup, _)| (lineup.clone(), map.sd_station.clone()))
            .or_else(|| {
                lineups
                    .iter()
                    .find(|(_, channels)| channels.iter().any(|c| c.station == map.sd_station))
                    .map(|(lineup, _)| (lineup.clone(), map.sd_station.clone()))
            });
        if let Some((lineup, station_key)) = resolved {
            out.push(StationMatch {
                station_id: map.station_id,
                station_key,
                lineup,
            });
        }
    }
    Ok(out)
}

/// Score of the word-level tier: not the station's own name, but every word
/// the station uses after qualifiers are dropped.
const LOOSE_SCORE: u8 = 4;

/// The catalog station one SD channel names, with how directly it named it
/// (0 = its own display name, 1 = its callsign, 2/3 = either with a
/// parenthesised qualifier removed, 4 = the same words once qualifiers and a
/// leading provider tag are dropped). Lower is a better answer.
fn pick_sd_channel(
    index: &NameIndex,
    wanted: &HashSet<String>,
    channel: &SdIptvChannel,
    lineup: &str,
    allow_loose: bool,
) -> Option<(String, u8)> {
    let name = channel.name.as_deref().unwrap_or_default();
    for (score, raw) in [(0u8, name), (1, channel.callsign.as_str())] {
        if raw.trim().is_empty() {
            continue;
        }
        if let Some(id) = index.resolve_name(raw, wanted) {
            return Some((id, score));
        }
    }
    // Region/blackout feeds carry the brand plus a qualifier that is not part
    // of the name a viewer knows ("Cinemax HD (Pacific)").
    let stripped: [(u8, Option<String>); 2] = [
        (2, without_qualifier(name)),
        (3, without_qualifier(&channel.callsign)),
    ];
    for (score, raw) in stripped {
        let Some(raw) = raw else { continue };
        if let Some(id) = index.resolve_name(&raw, wanted) {
            return Some((id, score));
        }
    }
    if !allow_loose {
        return None;
    }
    // "HBO East" → HBO, "The TMZ Channel" → TMZ, "Pluto TV CSI NY" → CSI: NY.
    // Only words that qualify a feed are dropped: a distinctive word ("Plus",
    // "XL", "Voyager") keeps the channel separate.
    index
        .resolve_words(name, lineup)
        .map(|id| (id, LOOSE_SCORE))
}

/// Words that qualify a feed without naming it: "HBO East" and "The TMZ
/// Channel" say the same thing as "HBO" and "TMZ". Deliberately NO word that
/// distinguishes a channel ("plus", "xtra", "xl", "classics", "2") and no
/// word that is part of a real brand ("comedy", "central", "family").
const FILLER_TOKENS: [&str; 16] = [
    "the",
    "network",
    "channel",
    "television",
    "tv",
    "hd",
    "fhd",
    "uhd",
    "sd",
    "live",
    "stream",
    "feed",
    "east",
    "west",
    "pacific",
    "mountain",
];

/// Provider brands a lineup puts IN FRONT OF a channel's own name ("Pluto TV
/// CSI NY" is the `CSI: NY` feed). Only leading tokens are dropped, and only
/// from the guide's side, so a brand that is part of the name stays.
const PROVIDER_TOKENS: [&str; 8] = [
    "pluto", "samsung", "plex", "tubi", "roku", "freevee", "stirr", "xumo",
];

/// The words that name a feed, with qualifiers and a leading provider tag
/// removed. Empty when nothing distinctive is left ("TV").
fn loose_tokens(raw: &str) -> Vec<String> {
    let text = raw.trim().to_lowercase().replace('&', " and ");
    let mut tokens: Vec<String> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .filter(|t| !FILLER_TOKENS.contains(t))
        .map(str::to_string)
        .collect();
    while tokens
        .first()
        .is_some_and(|t| PROVIDER_TOKENS.contains(&t.as_str()))
    {
        tokens.remove(0);
    }
    // Three letters is a brand (ION, YES); the country gate and the
    // one-channel-per-station rule are what keep it honest.
    if !tokens.iter().any(|t| t.chars().count() >= 3) {
        return Vec::new();
    }
    tokens
}

/// A lineup id's country as an ISO alpha-2 code (`USA-AMZPV-X` → `US`), when
/// the id starts with a country prefix we know.
pub(crate) fn lineup_country(lineup: &str) -> Option<&'static str> {
    let prefix = lineup.split('-').next()?.to_ascii_uppercase();
    Some(match prefix.as_str() {
        "USA" => "US",
        "CAN" => "CA",
        "GBR" => "GB",
        "AUS" => "AU",
        "IRL" => "IE",
        "NZL" => "NZ",
        "MEX" => "MX",
        "BRA" => "BR",
        "ARG" => "AR",
        "ESP" => "ES",
        "FRA" => "FR",
        "DEU" => "DE",
        "ITA" => "IT",
        "NLD" => "NL",
        "SWE" => "SE",
        "NOR" => "NO",
        "DNK" => "DK",
        "POL" => "PL",
        "TUR" => "TR",
        "ISR" => "IL",
        "IND" => "IN",
        "JPN" => "JP",
        "KOR" => "KR",
        "CHN" => "CN",
        "TWN" => "TW",
        "SGP" => "SG",
        "PHL" => "PH",
        "ZAF" => "ZA",
        _ => return None,
    })
}

/// The text with every `(...)` group removed, or `None` when it had none
/// ("CNN International (Blackout)" → "CNN International").
pub(crate) fn without_qualifier(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0usize;
    let mut changed = false;
    for ch in raw.chars() {
        match ch {
            '(' => {
                depth += 1;
                changed = true;
            }
            ')' if depth > 0 => depth -= 1,
            _ if depth > 0 => {}
            _ => out.push(ch),
        }
    }
    let text = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if changed && !text.is_empty() {
        Some(text)
    } else {
        None
    }
}

/// Numeric channel sort key ("2.1" < "8.1" < "12.1"); non-numeric last.
fn channel_order(vchannel: &str) -> (u8, u32, u32) {
    let mut parts: Vec<u32> = vchannel
        .split('.')
        .filter(|p| !p.is_empty())
        .filter_map(|p| p.parse::<u32>().ok())
        .collect();
    if parts.is_empty() {
        return (1, 0, 0);
    }
    parts.resize(2, 0);
    (0, parts[0], parts[1])
}

/// Bridges a provider's channel names to iptv-org's station ids.
///
/// The catalog and any guide provider agree on ids only for a minority of
/// channels: Schedules Direct keys a station by its callsign and a brand name
/// (`CINEHHD` / "Cinemax Hits") where the catalog says `CinemaxHits.us`, and
/// the retired XMLTV guides re-keyed provider feeds (`NBCLXHome.peacocktv`)
/// and network feeds (`ABCEast_WABC.us`) against the same ids. The display
/// name is stable across all of them, so a normalized-name match (provider
/// tag stripped) collects a favorite's guide instead of leaving its row
/// blank.
struct NameIndex {
    /// Normalized name → station id. `None` marks a name shared by two
    /// favorites ("News"), which is never resolved: guessing would put one
    /// channel's schedule on another's row.
    by_name: HashMap<String, Option<String>>,
    /// Words-only key (qualifiers dropped, see [`loose_tokens`]) → station id.
    /// A key two favorites share is never resolved, same as `by_name`.
    by_words: HashMap<String, Option<String>>,
    /// Catalog country per station id: the loose tier's gate, so a US lineup
    /// cannot answer for a Canadian/UK station that happens to share a word.
    countries: HashMap<String, String>,
}

impl NameIndex {
    fn build(stations: &[StationDto], wanted: &HashSet<String>) -> Self {
        let mut by_name: HashMap<String, Option<String>> = HashMap::new();
        let mut by_words: HashMap<String, Option<String>> = HashMap::new();
        let mut countries: HashMap<String, String> = HashMap::new();
        for station in stations {
            if !wanted.contains(&station.id) {
                continue;
            }
            countries.insert(station.id.clone(), station.country.trim().to_ascii_uppercase());
            let key = normalize_name(&station.name);
            // Two-letter names ("TV", "A&E") collide across unrelated feeds.
            // The words key below has its own minimum, so a three-letter brand
            // ("HBO", "TMZ", "ION") can still reach the loose tier.
            if key.len() >= 4 {
                match by_name.get(&key) {
                    None => {
                        by_name.insert(key, Some(station.id.clone()));
                    }
                    Some(Some(existing)) if existing == &station.id => {}
                    _ => {
                        by_name.insert(key, None);
                    }
                }
            }
            let words = loose_tokens(&station.name);
            if words.is_empty() {
                continue;
            }
            let key = words.join(" ");
            match by_words.get(&key) {
                None => {
                    by_words.insert(key, Some(station.id.clone()));
                }
                Some(Some(existing)) if existing == &station.id => {}
                _ => {
                    by_words.insert(key, None);
                }
            }
        }
        Self {
            by_name,
            by_words,
            countries,
        }
    }

    /// The station a guide name answers for once qualifiers and a leading
    /// provider tag are dropped ("The TMZ Channel" → TMZ). Never across a
    /// country line: lineups are national, so a foreign brand of the same name
    /// is a different station.
    fn resolve_words(&self, name: &str, lineup: &str) -> Option<String> {
        let tokens = loose_tokens(name);
        if tokens.is_empty() {
            return None;
        }
        let Some(Some(id)) = self.by_words.get(&tokens.join(" ")) else {
            return None;
        };
        if let (Some(station_country), Some(lineup_country)) =
            (self.countries.get(id), lineup_country(lineup))
        {
            if !station_country.eq_ignore_ascii_case(lineup_country) {
                return None;
            }
        }
        Some(id.clone())
    }

    /// The catalog station one provider name answers for (None when nothing
    /// uses it, or when two favorites do).
    fn resolve_name(&self, name: &str, wanted: &HashSet<String>) -> Option<String> {
        self.resolve("", &[name.to_string()], wanted)
    }

    /// Station id for a guide channel: its own id when the catalog uses it,
    /// else a unique display-name match.
    fn resolve(
        &self,
        guide_id: &str,
        names: &[String],
        wanted: &HashSet<String>,
    ) -> Option<String> {
        if wanted.contains(guide_id) {
            return Some(guide_id.to_string());
        }
        let mut hit: Option<String> = None;
        for name in names {
            for candidate in name_candidates(name) {
                let key = normalize_name(&candidate);
                if key.len() < 4 {
                    continue;
                }
                let Some(Some(id)) = self.by_name.get(&key) else {
                    continue;
                };
                match &hit {
                    None => hit = Some(id.clone()),
                    Some(existing) if existing == id => {}
                    // Two display names point at different favorites.
                    Some(_) => return None,
                }
            }
        }
        hit
    }
}

/// Lowercase alphanumerics only, `&` spelled out, trailing HD tag dropped.
pub(crate) fn normalize_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().to_lowercase().chars() {
        match ch {
            '&' => out.push_str("and"),
            c if c.is_alphanumeric() => out.push(c),
            _ => {}
        }
    }
    for suffix in ["uhd", "fhd", "hd"] {
        if let Some(stripped) = out.strip_suffix(suffix) {
            if stripped.len() >= 4 {
                return stripped.to_string();
            }
        }
    }
    out
}

/// The name itself, plus the part after a leading provider tag
/// ("PLUTO - Pluto TV Aliens" → "Pluto TV Aliens").
pub(crate) fn name_candidates(raw: &str) -> Vec<String> {
    let mut out = vec![raw.trim().to_string()];
    for sep in [" - ", " – ", " | ", ": "] {
        let Some((head, tail)) = raw.split_once(sep) else {
            continue;
        };
        let head = head.trim();
        // Only an ALL-CAPS short tag is a provider ("PLUTO", "PEACOCKTV",
        // "US"); "Law & Order - SVU" must keep its title.
        let is_tag = !head.is_empty()
            && head.len() <= 12
            && head.chars().any(|c| c.is_ascii_uppercase())
            && head.chars().all(|c| {
                c.is_ascii_uppercase()
                    || c.is_ascii_digit()
                    || matches!(c, '&' | '+' | '.' | '-' | '/')
            });
        if is_tag && !tail.trim().is_empty() {
            out.push(tail.trim().to_string());
        }
        break;
    }
    out
}

/// The catalog record an ASKED id names, keeping the asked id as its identity.
///
/// An `@Region` id (`MovieSphere.us@US`) names a brand the bundled snapshot now
/// lists once; the row it renders must stay keyed by the starred id, because
/// that is where its guide is stored and what starring toggles.
fn station_for(asked: &str, catalog: &Catalog) -> Option<StationDto> {
    let mut dto = catalog.station_for(asked)?;
    dto.id = asked.trim().to_string();
    Some(dto)
}

/// Timeline rows for the requested stations over `[now - 1h, now + hours)`.
///
/// Read on every My Lineup open, and the build is not cheap once a box stars
/// its way through a catalog: 421 stations cost 53 ms and 1.25 MB of DTOs per
/// call on the bench (media-box, 2026-11-09). A built timeline is therefore
/// reused for `TIMELINE_TTL_MS`, and a guide collection drops the whole cache
/// at once (`invalidate_timeline_cache`) so fresh rows show without waiting
/// the TTL out. The only thing the TTL lets age is `is_live` and the window's
/// leading edge — 30 s, the same order as the page's own refresh.
pub fn timeline(
    store: &Store,
    catalog: &Catalog,
    station_ids: &[String],
    hours: u32,
) -> Result<Vec<ChannelTimelineDto>, String> {
    timeline_with_details(store, catalog, station_ids, hours, false)
}

/// The same timeline, with or without the fields only the details drawer and
/// the show search read (`description`, `episode_title`, the station id, the
/// duration and the airing id). A drawer asks for ONE station with `details`,
/// so the page pays a cell's fields for every airing and a summary for the one
/// somebody opened. Both shapes cache separately — a detail request must never
/// be served a grid cell.
pub fn timeline_with_details(
    store: &Store,
    catalog: &Catalog,
    station_ids: &[String],
    hours: u32,
    details: bool,
) -> Result<Vec<ChannelTimelineDto>, String> {
    let key = timeline_key(station_ids, hours, details);
    let generation = TIMELINE_GENERATION.load(Ordering::Relaxed);
    if let Some(rows) = timeline_cache_lookup(&key, generation) {
        return Ok(rows);
    }
    let rows = timeline_uncached(store, catalog, station_ids, hours, details)?;
    timeline_cache_store(key, generation, &rows);
    Ok(rows)
}

fn timeline_uncached(
    store: &Store,
    catalog: &Catalog,
    station_ids: &[String],
    hours: u32,
    details: bool,
) -> Result<Vec<ChannelTimelineDto>, String> {
    let now = crate::store::now_ms();
    let start = now - 60 * 60 * 1000;
    let end = now + (hours.max(1) as i64) * 60 * 60 * 1000;
    let rows = store.epg_window(station_ids, start, end)?;
    let mut by_station: HashMap<String, Vec<EpgProgramRow>> = HashMap::new();
    for row in rows {
        by_station
            .entry(row.station_id.clone())
            .or_default()
            .push(row);
    }
    // Provenance is stored per station, so a row can SAY where its guide came
    // from (or why it has none) instead of leaving the viewer to guess.
    let meta = store.epg_sources(station_ids)?;
    // Where each station's stored guide ENDS. A capture that has not been
    // re-downloaded leaves every stored airing in the past, and the row then
    // owns a guide but shows none — which must not read like a channel no
    // lineup carries (the same words sent a user hunting for a mapping bug
    // when the truth was a stale capture).
    let last_end = store.epg_last_end(station_ids)?;

    let mut out = Vec::new();
    for id in station_ids {
        let Some(station) = station_for(id, catalog) else {
            continue;
        };
        let (guide_source, guide_gap) = guide_labels(
            meta.get(id),
            by_station.contains_key(id),
            last_end.get(id).copied(),
        );
        let epg = by_station
            .remove(id)
            .unwrap_or_default()
            .into_iter()
            .map(|p| EpgEntryDto {
                program_id: format!("iptv:{}:{}", p.station_id, p.start_ms),
                start_time: crate::iptv_catalog::format_epoch_seconds(p.start_ms / 1000),
                end_time: crate::iptv_catalog::format_epoch_seconds(p.end_ms / 1000),
                is_live: p.start_ms <= now && p.end_ms > now,
                title: p.title,
                category: p.category.unwrap_or_default(),
                airing_id: details.then_some(p.start_ms),
                station_id: details.then(|| p.station_id.clone()),
                duration_minutes: details.then(|| ((p.end_ms - p.start_ms) / 60_000).max(0)),
                description: details.then(|| p.description.unwrap_or_default()),
                episode_title: details.then_some(p.episode_title).flatten(),
                icon_url: details.then_some(p.icon_url).flatten(),
            })
            .collect();
        out.push(ChannelTimelineDto {
            station_id: station.id,
            channel_name: station.name,
            logo_url: station.logo,
            stream_url: station.stream_url,
            is_working: true,
            epg,
            guide_source,
            guide_gap,
        });
    }
    Ok(out)
}

/// Human labels for one station's stored provenance.
///
/// `source` is `iptv_epg_meta.source` + its stored row count. A gap is only
/// declared when the station has NO stored rows at all: a station whose rows
/// simply fall outside the rendered window still has a working guide.
fn guide_labels(
    meta: Option<&(String, i64)>,
    has_window_rows: bool,
    stored_ends_ms: Option<i64>,
) -> (Option<String>, Option<String>) {
    match meta {
        None => (
            None,
            Some("guide not collected yet — open My Lineup to collect it".into()),
        ),
        Some((source, count)) => {
            let lineup = source.strip_prefix(&format!("{SOURCE}:"));
            match lineup {
                // Stored rows, none inside the rendered window: a real guide
                // that has run out. Say WHEN it ends, so "no guide data" is
                // not read as a channel the lineup does not carry.
                Some(lineup) if *count > 0 && !has_window_rows => (
                    Some(format!("Schedules Direct · {lineup}")),
                    Some(match stored_ends_ms {
                        Some(end) => format!(
                            "no airings inside this window — the stored guide ends {} \
                             (the Schedules Direct capture has not been refreshed since)",
                            stamp_utc(end)
                        ),
                        None => "no airings inside this window — the stored guide is \
                                 older than it (refresh the capture)"
                            .into(),
                    }),
                ),
                Some(lineup) if *count > 0 || has_window_rows => (
                    Some(format!("Schedules Direct · {lineup}")),
                    None,
                ),
                Some(lineup) => (
                    None,
                    Some(format!(
                        "not in {lineup} — the Schedules Direct streaming lineup does not \
                         carry this channel"
                    )),
                ),
                // `none`, or a row written before lineups were recorded.
                None if source == SOURCE_GAP => (
                    None,
                    Some(
                        "no Schedules Direct streaming lineup carries this channel — \
                         add one to your Schedules Direct account to guide it"
                            .into(),
                    ),
                ),
                None if *count > 0 || has_window_rows => (Some("Schedules Direct".into()), None),
                None => (None, Some("no guide rows stored for this channel".into())),
            }
        }
    }
}

/// `2026-10-29 05:00 UTC` — a stamp a sentence can carry (the shell has no
/// timezone database, so UTC is the honest reading).
fn stamp_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = crate::iptv_catalog::civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02} UTC",
        rem / 3600,
        (rem % 3600) / 60
    )
}

/// Guide artwork (`<programme><icon>`) for recording-library rows.
///
/// The grid must show the SHOW, not the channel's network logo, and the
/// locally collected guide is the only show poster a FAST-channel capture
/// has. Rows are matched in three passes, cheapest and most specific first:
///
/// 1. the same show on the same station (title match),
/// 2. whatever aired on that station when the capture started — guides keep
///    roughly a day of rows, so a capture from last week has no title row
///    left, but a same-window airing still names what was on,
/// 3. the same show on another station of the lineup (the artwork is the
///    show's, whichever feed carried it).
///
/// Ties inside a pass prefer the airing that covered `at_ms`, then the most
/// recent start. No match = `None`: the caller falls back to a frame from
/// the capture, never to a guessed logo.
pub fn show_art(store: &Store, queries: &[ShowArtQuery]) -> Result<Vec<Option<String>>, String> {
    if queries.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<ArtRow> = store
        .epg_icons()?
        .into_iter()
        .filter_map(|p| {
            let icon = p.icon_url?;
            let title = normalize_name(&p.title);
            if title.is_empty() {
                return None;
            }
            Some(ArtRow {
                station: station_key(&p.station_id),
                start_ms: p.start_ms,
                end_ms: p.end_ms,
                title,
                icon,
            })
        })
        .collect();
    Ok(queries.iter().map(|q| pick_show_icon(&rows, q)).collect())
}

struct ArtRow {
    /// Normalized station id without its country suffix.
    station: String,
    start_ms: i64,
    end_ms: i64,
    /// Normalized show title.
    title: String,
    icon: String,
}

fn pick_show_icon(rows: &[ArtRow], query: &ShowArtQuery) -> Option<String> {
    let station = query
        .channel
        .as_deref()
        .map(|c| station_key(c))
        .filter(|s| !s.is_empty());
    // Library titles may carry the capture's file hint ("Show__Channel");
    // only the show part is the guide title.
    let show = query
        .title
        .as_deref()
        .map(|t| normalize_name(t.split("__").next().unwrap_or(t)))
        .filter(|t| t.len() >= 2);
    let at = query.at_ms;
    let covers = |r: &ArtRow| matches!(at, Some(at) if r.start_ms <= at && r.end_ms > at);
    let on_station = |r: &&ArtRow| match &station {
        Some(station) => &r.station == station,
        None => false,
    };
    let titled = |r: &&ArtRow| match &show {
        Some(show) => &r.title == show,
        None => false,
    };

    let passes: [Vec<&ArtRow>; 3] = [
        rows.iter().filter(|r| on_station(r) && titled(r)).collect(),
        rows.iter().filter(|r| on_station(r) && covers(r)).collect(),
        rows.iter().filter(|r| titled(r)).collect(),
    ];
    passes.into_iter().find_map(|pass| pick_airing(pass, at))
}

/// The covering airing first, else the latest start inside one pass.
fn pick_airing(rows: Vec<&ArtRow>, at: Option<i64>) -> Option<String> {
    let covers = |r: &ArtRow| matches!(at, Some(at) if r.start_ms <= at && r.end_ms > at);
    let mut best: Option<&ArtRow> = None;
    for row in rows {
        let replace = match best {
            None => true,
            Some(current) => match (covers(row), covers(current)) {
                (true, false) => true,
                (a, b) if a == b => row.start_ms > current.start_ms,
                _ => false,
            },
        };
        if replace {
            best = Some(row);
        }
    }
    best.map(|r| r.icon.clone())
}

// ---------------------------------------------------------------------------
// Choosing a guide channel by hand
// ---------------------------------------------------------------------------

/// One guide channel offered for a favorite the bridge cannot place.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgCandidateDto {
    pub lineup: String,
    /// SD station key — what `iptv_epg_map_set` stores.
    pub sd_station: String,
    pub callsign: String,
    pub name: Option<String>,
    pub vchannel: String,
    /// 0-3 = an exact tier, 4 = the same words once qualifiers are dropped,
    /// 9 = shares a word (informational only; needs a human to confirm).
    pub score: u8,
    pub reason: String,
    /// This is the channel the station is mapped to right now.
    pub current: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgCandidatesDto {
    pub station_id: String,
    pub station_name: String,
    pub country: String,
    pub mapped: Option<crate::store::EpgStationMap>,
    /// Streaming lineups read, in preference order.
    pub lineups: Vec<String>,
    pub candidates: Vec<EpgCandidateDto>,
}

/// Guide channels a favorite could be pointed at, best first.
///
/// The list is a PICKER, not a decision: the exact tiers and the word-level
/// tier are the same rules the automatic bridge uses (so the first row is
/// usually the one it already chose), and anything else is offered only when
/// it shares a word, with the shared words spelled out. A human confirming
/// "CSI: NY is the Pluto TV CSI NY channel" is the only way those get mapped.
pub fn candidates(
    store: &Store,
    catalog: &Catalog,
    station_id: &str,
) -> Result<EpgCandidatesDto, String> {
    let station = catalog
        .station(station_id)
        .ok_or_else(|| format!("station '{station_id}' is not in the catalog"))?;
    let wanted: HashSet<String> = std::iter::once(station.id.clone()).collect();
    let index = NameIndex::build(std::slice::from_ref(&station), &wanted);
    let mapped = store
        .epg_maps()?
        .into_iter()
        .find(|m| m.station_id == station.id);
    let lineups = crate::sd_epg::iptv_lineups(None)?;
    let station_words = loose_tokens(&station.name);
    let mut out: Vec<EpgCandidateDto> = Vec::new();
    for (lineup, channels) in &lineups {
        for channel in channels {
            let current = mapped.as_ref().is_some_and(|m| {
                m.lineup == *lineup && m.sd_station == channel.station
            });
            let name = channel.name.as_deref().unwrap_or_default();
            let tier = pick_sd_channel(&index, &wanted, channel, lineup, true)
                .filter(|(id, _)| id == &station.id)
                .map(|(_, score)| score);
            let (score, reason) = match tier {
                Some(0) => (0, "same name".to_string()),
                Some(1) => (1, "same callsign".to_string()),
                Some(2) => (2, "same name without the qualifier".to_string()),
                Some(3) => (3, "same callsign without the qualifier".to_string()),
                Some(_) => (4, "same words (qualifiers dropped)".to_string()),
                None => {
                    let shared: Vec<String> = loose_tokens(name)
                        .into_iter()
                        .filter(|token| station_words.contains(token))
                        .collect();
                    if shared.is_empty() {
                        continue;
                    }
                    (9, format!("shares \"{}\"", shared.join("\", \"")))
                }
            };
            out.push(EpgCandidateDto {
                lineup: lineup.clone(),
                sd_station: channel.station.clone(),
                callsign: channel.callsign.clone(),
                name: channel.name.clone(),
                vchannel: channel.vchannel.clone(),
                score,
                reason,
                current,
            });
        }
    }
    out.sort_by(|a, b| {
        a.score
            .cmp(&b.score)
            .then_with(|| a.lineup.cmp(&b.lineup))
            .then_with(|| channel_order(&a.vchannel).cmp(&channel_order(&b.vchannel)))
    });
    out.truncate(60);
    Ok(EpgCandidatesDto {
        station_id: station.id,
        station_name: station.name,
        country: station.country,
        mapped,
        lineups: lineups.iter().map(|(id, _)| id.clone()).collect(),
        candidates: out,
    })
}

/// One favorite with no guide, and why.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgGapDto {
    pub station_id: String,
    pub name: String,
    pub mapped: bool,
    pub reason: String,
}

/// One starred id the bundled catalog cannot resolve, and what it looks like.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EpgUnknownDto {
    pub station_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgCoverageDto {
    /// Favorites asked for.
    pub stations: usize,
    /// Those the catalog knows, i.e. the ones a guide CAN attach to.
    pub catalog_stations: usize,
    pub covered: usize,
    /// Favorites the user has pointed at a guide channel by hand.
    pub mapped: usize,
    pub lineups: Vec<String>,
    pub gaps: Vec<EpgGapDto>,
    /// Starred ids the bundled catalog does not know at all — a retired
    /// directory uuid, an id iptv-org has since renamed, or (before the
    /// `broadcast` kind split) a `<CALLSIGN>.<cc>@SD` broadcast mint. Nothing
    /// can attach a guide to one, and it is not a matching failure: the fix
    /// is to re-star the station. Reporting it is what stops "244 starred,
    /// 128 known" from looking like a matcher that misses half its input.
    pub unknown: usize,
    /// The ids behind `unknown`, each with what its SHAPE says it is. A count
    /// alone left the user with nothing to act on: an id is opaque, and "1
    /// starred id the catalog does not know" cannot be re-starred if nobody
    /// knows which one it is or why it failed.
    pub unknowns: Vec<EpgUnknownDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgAvailabilityDto {
    /// Catalog station ids with at least one usable airing in the local guide.
    pub covered_station_ids: Vec<String>,
    /// Streaming lineups checked in the local Schedules Direct capture.
    pub lineups: Vec<String>,
}

/// Check which catalog stations have usable guide data without collecting or
/// writing guide rows. This lets the station browser filter the full catalog,
/// not just favorites whose guide was already collected.
pub fn availability(
    store: &Store,
    catalog: &Catalog,
    station_ids: &[String],
) -> Result<EpgAvailabilityDto, String> {
    let wanted: HashSet<String> = station_ids
        .iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    if wanted.is_empty() {
        return Ok(EpgAvailabilityDto {
            covered_station_ids: Vec::new(),
            lineups: Vec::new(),
        });
    }

    let (stations, stars_by_record) = resolve_aliases(catalog, &wanted);
    let records: HashSet<String> = stars_by_record.keys().cloned().collect();
    let record_of: HashMap<&str, &str> = stars_by_record
        .iter()
        .flat_map(|(record, stars)| {
            stars
                .iter()
                .map(move |star| (star.as_str(), record.as_str()))
        })
        .collect();
    let index = NameIndex::build(&stations, &records);
    let lineups = crate::sd_epg::iptv_lineups(None)?;
    let lineup_names = lineups.iter().map(|(id, _)| id.clone()).collect();
    if lineups.is_empty() || records.is_empty() {
        return Ok(EpgAvailabilityDto {
            covered_station_ids: Vec::new(),
            lineups: lineup_names,
        });
    }

    let mut askable = records.clone();
    askable.extend(wanted.iter().cloned());
    let mut matched = manual_matches(store, &askable, &lineups)?;
    for station in &mut matched {
        if let Some(record) = record_of.get(station.station_id.as_str()) {
            station.station_id = (*record).to_string();
        }
    }
    for auto in match_iptv_channels(&lineups, &index, &records) {
        if !matched
            .iter()
            .any(|station| station.station_id == auto.station_id)
        {
            matched.push(auto);
        }
    }
    let mut keys: Vec<String> = matched
        .iter()
        .map(|station| station.station_key.clone())
        .collect();
    keys.sort();
    keys.dedup();
    let rows = crate::sd_epg::schedule_rows_for(None, &keys, STORE_DAYS_BACK, STORE_DAYS_AHEAD)?;
    let covered_records = covered_record_ids(&matched, &rows);
    let mut covered_station_ids: Vec<String> = wanted
        .iter()
        .filter(|id| {
            record_of
                .get(id.as_str())
                .is_some_and(|record| covered_records.contains(*record))
        })
        .cloned()
        .collect();
    covered_station_ids.sort();

    Ok(EpgAvailabilityDto {
        covered_station_ids,
        lineups: lineup_names,
    })
}

fn covered_record_ids(matched: &[StationMatch], rows: &[SdGuideRow]) -> HashSet<String> {
    let by_key: HashMap<&str, &StationMatch> = matched
        .iter()
        .map(|station| (station.station_key.as_str(), station))
        .collect();
    rows.iter()
        .filter(|row| row.end_ms > row.start_ms && !row.title.trim().is_empty())
        .filter_map(|row| by_key.get(row.station.as_str()))
        .map(|station| station.station_id.clone())
        .collect()
}

/// How much of the starred lineup has a guide, and which favorites are gaps.
///
/// A favorite the catalog does not know (a broadcast station id, a retired
/// provider id) is counted in `stations` but not in `catalog_stations`: there
/// is nothing for a guide to attach to, and it must not look like a matching
/// failure.
pub fn coverage(
    store: &Store,
    catalog: &Catalog,
    station_ids: &[String],
) -> Result<EpgCoverageDto, String> {
    let wanted: HashSet<String> = station_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let stations: Vec<StationDto> = wanted
        .iter()
        .filter_map(|id| station_for(id, catalog))
        .collect();
    let ids: Vec<String> = stations.iter().map(|s| s.id.clone()).collect();
    let meta = store.epg_sources(&ids)?;
    let maps = store.epg_maps()?;
    let lineups: Vec<String> = crate::sd_epg::iptv_lineups(None)
        .map(|found| found.iter().map(|(id, _)| id.clone()).collect())
        .unwrap_or_default();
    let mut covered = 0usize;
    let mut mapped = 0usize;
    let mut gaps = Vec::new();
    for station in &stations {
        let is_mapped = maps.iter().any(|m| m.station_id == station.id);
        if is_mapped {
            mapped += 1;
        }
        let entry = meta.get(&station.id);
        let rows = entry.map(|(_, count)| *count).unwrap_or(0);
        if rows > 0 {
            covered += 1;
            continue;
        }
        let reason = if is_mapped {
            "the guide channel you chose has no airings in the capture yet".to_string()
        } else if lineups.is_empty() {
            "the Schedules Direct capture has no non-OTA lineup — add one on your \
             Schedules Direct account"
                .to_string()
        } else {
            // Every non-OTA lineup is a guide source, so the list is what the
            // user would widen: a satellite or cable package can carry a brand
            // today's lineups do not.
            format!(
                "no lineup in the capture carries this brand (read: {}) — a wider \
                 lineup may",
                lineups.join(", ")
            )
        };
        gaps.push(EpgGapDto {
            station_id: station.id.clone(),
            name: station.name.clone(),
            mapped: is_mapped,
            reason,
        });
    }
    gaps.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    let mut unknowns: Vec<EpgUnknownDto> = wanted
        .iter()
        .filter(|id| !ids.iter().any(|known| known == *id))
        .map(|id| EpgUnknownDto {
            station_id: id.clone(),
            reason: unknown_reason(id),
        })
        .collect();
    unknowns.sort_by(|a, b| a.station_id.cmp(&b.station_id));
    Ok(EpgCoverageDto {
        stations: wanted.len(),
        catalog_stations: stations.len(),
        covered,
        mapped,
        lineups,
        gaps,
        unknown: unknowns.len(),
        unknowns,
    })
}

/// What an unresolvable starred id looks like, in words the user can act on.
///
/// Every branch is a SHAPE, not a guess: a UUID shape really is a directory
/// uuid, a numeric one really is a legacy id. The last branch says the truth
/// it can prove (there is no such record) and nothing more.
fn unknown_reason(id: &str) -> String {
    let trimmed = id.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with("@sd") {
        return "a broadcast (OTA) station id — its guide comes from the antenna \
                lineup, not from the internet guide"
            .into();
    }
    if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
        return "a numeric id from the retired central directory — the bundled \
                catalog is keyed by provider ids, so nothing resolves it"
            .into();
    }
    if is_uuid_shape(&lower) {
        return "a retired directory uuid — the bundled catalog has no station by \
                that id any more"
            .into();
    }
    if let Some((brand, region)) = trimmed.rsplit_once('@') {
        if !brand.is_empty() && !region.is_empty() {
            return format!(
                "a regional copy (`{region}`) of a brand the catalog no longer lists at \
                 all — iptv-org dropped `{brand}`, so no record resolves it"
            );
        }
    }
    "the catalog has no record with this id — iptv-org renamed or dropped the \
     station; re-star it from the IPTV tab"
        .into()
}

/// `8-4-4-4-12` hex — a directory uuid, not a provider id.
fn is_uuid_shape(id: &str) -> bool {
    let parts: Vec<&str> = id.split('-').collect();
    parts.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(parts.iter())
            .all(|(want, part)| {
                part.len() == *want && part.chars().all(|c| c.is_ascii_hexdigit())
            })
}

/// Normalized station id: `CinemaxHits.us` and the on-screen brand
/// `Cinemax Hits` both land on `cinemaxhits`.
fn station_key(raw: &str) -> String {
    let head = match raw.trim().rsplit_once('.') {
        // Only a 2–3 character alpha country suffix is a suffix; a name like
        // "ION.Plus" keeps its dot (which normalization drops anyway).
        Some((head, suffix))
            if suffix.len() <= 3 && suffix.chars().all(|c| c.is_ascii_alphabetic()) =>
        {
            head
        }
        _ => raw.trim(),
    };
    normalize_name(head)
}


#[cfg(test)]
mod tests {
    use super::{
        covered_record_ids, guide_labels, match_iptv_channels, station_key, without_qualifier,
        NameIndex, StationMatch,
    };
    use crate::iptv_catalog::StationDto;
    use crate::sd_epg::{SdGuideRow, SdIptvChannel};
    use std::collections::HashSet;

    fn station(id: &str, name: &str) -> StationDto {
        StationDto {
            id: id.into(),
            name: name.into(),
            country: "US".into(),
            categories: vec![],
            languages: vec![],
            logo: None,
            logo_candidates: vec![],
            stream_url: None,
            streams: vec![],
        }
    }

    fn channel(vchannel: &str, callsign: &str, name: Option<&str>) -> SdIptvChannel {
        SdIptvChannel {
            vchannel: vchannel.into(),
            station: format!("sd-{vchannel}"),
            callsign: callsign.into(),
            name: name.map(|n| n.to_string()),
        }
    }

    #[test]
    fn availability_only_counts_matched_stations_with_usable_airings() {
        let matched = vec![
            StationMatch {
                station_id: "Alpha.us".into(),
                station_key: "sd-alpha".into(),
                lineup: "USA-TEST-X".into(),
            },
            StationMatch {
                station_id: "Beta.us".into(),
                station_key: "sd-beta".into(),
                lineup: "USA-TEST-X".into(),
            },
        ];
        let rows = vec![
            SdGuideRow {
                station: "sd-alpha".into(),
                start_ms: 10,
                end_ms: 20,
                title: "Show".into(),
                description: None,
                category: None,
                episode_title: None,
            },
            SdGuideRow {
                station: "sd-beta".into(),
                start_ms: 20,
                end_ms: 20,
                title: "Show".into(),
                description: None,
                category: None,
                episode_title: None,
            },
            SdGuideRow {
                station: "sd-beta".into(),
                start_ms: 10,
                end_ms: 20,
                title: " ".into(),
                description: None,
                category: None,
                episode_title: None,
            },
            SdGuideRow {
                station: "unmatched".into(),
                start_ms: 10,
                end_ms: 20,
                title: "Show".into(),
                description: None,
                category: None,
                episode_title: None,
            },
        ];
        assert_eq!(
            covered_record_ids(&matched, &rows),
            HashSet::from(["Alpha.us".to_string()]),
        );
    }

    /// `(catalog station id, SD station key)` pairs for favorites + channels
    /// of ONE lineup.
    fn pick(stations: &[StationDto], channels: &[SdIptvChannel]) -> Vec<(String, String)> {
        pick_lineups(stations, &[("USA-TEST-X", channels)])
    }

    /// The same over several lineups, in preference order.
    fn pick_lineups(
        stations: &[StationDto],
        lineups: &[(&str, &[SdIptvChannel])],
    ) -> Vec<(String, String)> {
        let wanted: HashSet<String> = stations.iter().map(|s| s.id.clone()).collect();
        let index = NameIndex::build(stations, &wanted);
        let owned: Vec<(String, Vec<SdIptvChannel>)> = lineups
            .iter()
            .map(|(id, channels)| (id.to_string(), channels.to_vec()))
            .collect();
        match_iptv_channels(&owned, &index, &wanted)
            .into_iter()
            .map(|m| (m.station_id, m.station_key))
            .collect()
    }

    /// The bench shape: Schedules Direct keys a cable/streaming station by a
    /// callsign and a brand name the catalog also carries.
    #[test]
    fn sd_station_names_resolve_onto_catalog_ids() {
        let stations = [
            station("CinemaxHits.us", "Cinemax Hits"),
            station("HBOHits.us", "HBO Hits"),
            station("History.us", "History"),
        ];
        let channels = [
            channel("177", "CINEHHD", Some("Cinemax Hits")),
            channel("73", "HBOHTHD", Some("HBO Hits")),
            channel("884", "HISTD", Some("HISTORY")),
            channel("999", "UNRELATED", Some("Something Else")),
        ];
        assert_eq!(
            pick(&stations, &channels),
            vec![
                ("CinemaxHits.us".to_string(), "sd-177".to_string()),
                ("HBOHits.us".to_string(), "sd-73".to_string()),
                ("History.us".to_string(), "sd-884".to_string()),
            ]
        );
    }

    /// A lineup lists the same feed per region; ONE schedule must win, and it
    /// must be the main feed, not the Pacific/blackout copy the qualifier
    /// would otherwise attach to the station name.
    #[test]
    fn the_main_feed_beats_a_regional_copy() {
        let stations = [station("Cinemax.us", "Cinemax")];
        let channels = [
            channel("35", "MAXHDP", Some("Cinemax HD (Pacific)")),
            channel("34", "MAXHD", Some("Cinemax HD")),
        ];
        assert_eq!(
            pick(&stations, &channels),
            vec![("Cinemax.us".to_string(), "sd-34".to_string())]
        );
    }

    /// A qualifier-stripped name still lands on its own station, not on the
    /// shorter brand it contains.
    #[test]
    fn a_stripped_qualifier_keeps_the_specific_station() {
        let stations = [
            station("Cinemax.us", "Cinemax"),
            station("CinemaxClassics.us", "Cinemax Classics"),
        ];
        let channels = [channel("7", "CINCLHD", Some("Cinemax Classics HD (Pacific)"))];
        assert_eq!(
            pick(&stations, &channels),
            vec![("CinemaxClassics.us".to_string(), "sd-7".to_string())]
        );
        assert_eq!(
            without_qualifier("Cinemax Classics HD (Pacific)").as_deref(),
            Some("Cinemax Classics HD")
        );
        assert_eq!(without_qualifier("Cinemax Hits"), None);
    }

    /// A second streaming lineup must not re-open a station the preferred one
    /// already carries (two schedules in one row interleave), but it DOES
    /// cover stations the first one lacks.
    #[test]
    fn the_preferred_lineup_keeps_a_station_and_later_ones_fill_gaps() {
        let stations = [
            station("CinemaxHits.us", "Cinemax Hits"),
            station("BritBoxMysteries.us", "BritBox Mysteries"),
        ];
        let amazon = [channel("177", "CINEHHD", Some("Cinemax Hits"))];
        let second = [
            channel("55", "CINEHHD", Some("Cinemax Hits")),
            channel("900", "BBCBBM", Some("BritBox Mysteries")),
        ];
        assert_eq!(
            pick_lineups(&stations, &[("USA-AMZPV-X", &amazon), ("USA-OTHR-X", &second)]),
            vec![
                ("BritBoxMysteries.us".to_string(), "sd-900".to_string()),
                ("CinemaxHits.us".to_string(), "sd-177".to_string()),
            ]
        );
    }

    /// Provenance: a covered station names its lineup, and a gap names its
    /// reason instead of looking like a failed refresh.
    #[test]
    fn guide_labels_name_the_lineup_or_the_gap() {
        let covered = ("schedulesdirect:USA-AMZPV-X".to_string(), 240i64);
        // Rows stored AND rows inside the window: just covered.
        assert_eq!(
            guide_labels(Some(&covered), true, None),
            (Some("Schedules Direct · USA-AMZPV-X".to_string()), None)
        );
        // Rows stored, none inside the rendered window: still a guide, and the
        // row says WHEN it ends so a stale capture is not read as "this
        // lineup does not carry the channel".
        let (source, gap) = guide_labels(Some(&covered), false, Some(1_793_245_200_000));
        assert_eq!(source, Some("Schedules Direct · USA-AMZPV-X".to_string()));
        let gap = gap.expect("a guide with nothing in the window must say why");
        assert!(gap.contains("2026-10-29"), "the end stamp is the point: {gap}");
        assert!(gap.contains("capture has not been refreshed"), "{gap}");
        // Without a stamp the same state still says which side is wrong.
        assert!(guide_labels(Some(&covered), false, None)
            .1
            .unwrap_or_default()
            .contains("older than"));
        // A favorite the lineups do not carry.
        let gap = ("none".to_string(), 0i64);
        let (source, reason) = guide_labels(Some(&gap), false, None);
        assert_eq!(source, None);
        assert!(reason.unwrap_or_default().contains("Schedules Direct"));
        // A lineup matched it but the capture holds no airings.
        let empty = ("schedulesdirect:USA-AMZPV-X".to_string(), 0i64);
        let (source, reason) = guide_labels(Some(&empty), false, None);
        assert_eq!(source, None);
        assert!(reason.unwrap_or_default().contains("USA-AMZPV-X"));
        // Never collected.
        let (source, reason) = guide_labels(None, false, None);
        assert_eq!(source, None);
        assert!(reason.unwrap_or_default().contains("not collected"));
    }

    /// An unresolvable id is named, with what its shape says it is. The count
    /// alone left the user nothing to act on.
    #[test]
    fn unknown_ids_say_what_they_are() {
        assert!(super::unknown_reason("KASWDT3.us@SD").contains("broadcast (OTA)"));
        assert!(super::unknown_reason("558258").contains("numeric id"));
        assert!(super::unknown_reason("46c15402-92e9-4aee-9b2d-e8512c33696a")
            .contains("uuid"));
        let regional = super::unknown_reason("GoneBrand.uk@Canada");
        assert!(regional.contains("GoneBrand") && regional.contains("Canada"));
        assert!(super::unknown_reason("Ghostly.us").contains("renamed or dropped"));
    }

    /// A callsign answers when the station record carries no brand name.
    #[test]
    fn a_callsign_answers_when_the_name_is_missing() {
        let stations = [station("FooBar.us", "Foo Bar")];
        let channels = [channel("12", "Foo Bar", None)];
        assert_eq!(
            pick(&stations, &channels),
            vec![("FooBar.us".to_string(), "sd-12".to_string())]
        );
    }

    /// A shared name (two favorites called "News") is never guessed: one
    /// channel's schedule on another's row is worse than a guide gap.
    #[test]
    fn shared_favorite_names_stay_unmatched() {
        let stations = [
            station("NewsOne.us", "News"),
            station("NewsTwo.us", "News"),
        ];
        let channels = [channel("3", "NEWS", Some("News"))];
        assert!(pick(&stations, &channels).is_empty());
    }

    /// One word in common is not the station ("NHL - Nashville Predators").
    #[test]
    fn partial_names_do_not_match() {
        let stations = [station("Nashville.us", "Nashville")];
        let channels = [channel("9", "NP", Some("NHL - Nashville Predators"))];
        assert!(pick(&stations, &channels).is_empty());
    }

    /// Provider-tagged names strip their tag without eating a real title.
    #[test]
    fn provider_tagged_names_resolve_without_eating_titles() {
        fn resolves(display: &str, station_name: &str) -> bool {
            let stations = [station("S.us", station_name)];
            let channels = [channel("1", "CALL", Some(display))];
            !pick(&stations, &channels).is_empty()
        }
        assert!(resolves("US - Home.Made.Nation", "Home.Made.Nation"));
        assert!(resolves("FOO News HD", "Foo News"));
        assert!(!resolves("Law & Order - SVU", "Law & Order"));
    }

    fn station_in(id: &str, name: &str, country: &str) -> StationDto {
        StationDto {
            country: country.into(),
            ..station(id, name)
        }
    }

    /// Qualifiers do not name a feed: once "the/network/channel/east" are
    /// dropped the words must reach the station. Measured against the bench
    /// library (2026-10-28): HBO → "HBO East", TMZ → "The TMZ Channel",
    /// Heartland → "The Heartland Network HD".
    #[test]
    fn qualifier_words_do_not_hide_a_station() {
        let stations = [
            station("HBO.us", "HBO"),
            station("TMZ.us", "TMZ"),
            station("Heartland.us", "Heartland"),
        ];
        let channels = [
            channel("68", "HBOE", Some("HBO East")),
            channel("1876", "TMZ", Some("The TMZ Channel")),
            channel("428", "HRTLND", Some("The Heartland Network HD")),
        ];
        assert_eq!(
            pick(&stations, &channels),
            vec![
                ("HBO.us".to_string(), "sd-68".to_string()),
                ("Heartland.us".to_string(), "sd-428".to_string()),
                ("TMZ.us".to_string(), "sd-1876".to_string()),
            ]
        );
    }

    /// A word that distinguishes a channel is not a qualifier: these must stay
    /// unmatched rather than put a neighbour's schedule on the row.
    #[test]
    fn a_distinctive_suffix_is_a_different_channel() {
        let stations = [
            station("IONPlus.us", "ION Plus"),
            station("BounceXL.us", "Bounce XL"),
            station("StarTrekVoyager.us", "Star Trek: Voyager"),
        ];
        let channels = [
            channel("2582", "ION", Some("ION Network HD")),
            channel("2584", "BOUNCE", Some("Bounce TV")),
            channel("614", "STARTREK", Some("Star Trek")),
        ];
        assert!(pick(&stations, &channels).is_empty());
    }

    /// A brand with two regional copies is never guessed between: one of them
    /// would be a schedule for the other half of the country.
    #[test]
    fn two_regional_copies_of_one_brand_are_never_guessed() {
        let stations = [station("HBO.us", "HBO")];
        let twins = [
            channel("68", "HBOE", Some("HBO East")),
            channel("69", "HBOW", Some("HBO West")),
        ];
        assert!(pick(&stations, &twins).is_empty(), "two copies: no guess");
        let solo = [channel("68", "HBOE", Some("HBO East"))];
        assert_eq!(
            pick(&stations, &solo),
            vec![("HBO.us".to_string(), "sd-68".to_string())]
        );
    }

    /// Lineups are national: a US lineup cannot answer for a UK station that
    /// happens to share the brand.
    #[test]
    fn a_loose_match_stays_inside_its_country() {
        let stations = [station_in("History.uk", "History", "GB")];
        let channels = [channel("884", "HISTD", Some("HISTORY Network"))];
        assert!(
            pick(&stations, &channels).is_empty(),
            "a US lineup must not answer for a UK station"
        );
        assert_eq!(
            pick_lineups(&stations, &[("GBR-AMZPV-X", &channels)]),
            vec![("History.uk".to_string(), "sd-884".to_string())]
        );
    }

    /// A streaming lineup prefixes a feed with its provider brand ("Pluto TV
    /// CSI NY"); the catalog names the feed itself ("CSI: NY").
    #[test]
    fn a_leading_provider_tag_still_names_the_feed() {
        let stations = [station("CSINY.us", "CSI: NY")];
        let channels = [channel("1233", "PLUTOCSI", Some("Pluto TV CSI NY"))];
        assert_eq!(
            pick(&stations, &channels),
            vec![("CSINY.us".to_string(), "sd-1233".to_string())]
        );
    }

    /// The forgiving tier may never take a station away from a lineup that
    /// names it outright, even a later one.
    #[test]
    fn an_exact_match_in_a_later_lineup_beats_a_loose_one_earlier() {
        let stations = [station("Cinemax.us", "Cinemax")];
        let first = [channel("34", "MAXHD", Some("Cinemax East"))];
        let second = [channel("70", "MAX", Some("Cinemax"))];
        assert_eq!(
            pick_lineups(
                &stations,
                &[("USA-AMZPV-X", &first), ("USA-OTHR-X", &second)]
            ),
            vec![("Cinemax.us".to_string(), "sd-70".to_string())]
        );
    }

    /// A hand-picked guide channel wins over the bridge, and a saved key the
    /// capture no longer carries stops applying rather than pointing at
    /// nothing (a lineup change must not silently map a station to airings
    /// nobody has).
    #[test]
    fn a_manual_guide_channel_wins_and_a_stale_one_is_ignored() {
        use crate::store::Store;
        let dir = std::env::temp_dir().join(format!(
            "thedorey-epgmap-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir.join("m.db")).unwrap();
        store
            .epg_map_set(
                "IONTV.us",
                "sd-2582",
                "USA-AMZPV-X",
                Some("ION Network HD"),
            )
            .unwrap();
        store
            .epg_map_set("PlutoTVAction.us", "sd-gone", "USA-AMZPV-X", None)
            .unwrap();

        let stations = [
            station("IONTV.us", "ION TV"),
            station("PlutoTVAction.us", "Pluto TV Action"),
        ];
        let wanted: HashSet<String> = stations.iter().map(|s| s.id.clone()).collect();
        let channels = [channel("2582", "ION", Some("ION Network HD"))];
        let lineups = vec![("USA-AMZPV-X".to_string(), channels.to_vec())];

        let maps = super::manual_matches(&store, &wanted, &lineups).unwrap();
        assert_eq!(maps.len(), 1, "the stale key must not match: {maps:?}");
        assert_eq!(maps[0].station_id, "IONTV.us");
        assert_eq!(maps[0].station_key, "sd-2582");
        assert_eq!(maps[0].lineup, "USA-AMZPV-X");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A built timeline is reused, and a collection drops it at once — the
    /// page opens on this read, and a 421-station box paid 53 ms for it.
    #[test]
    fn a_built_timeline_is_reused_until_the_rows_change() {
        use crate::iptv_catalog::{Catalog, Snapshot, StationRow};
        use crate::store::{EpgProgramRow, Store};
        let dir = std::env::temp_dir().join(format!(
            "thedorey-epgtimeline-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir.join("t.db")).unwrap();
        let catalog = Catalog::from_snapshot(Snapshot {
            generated: String::new(),
            source: String::new(),
            countries: vec![],
            stations: vec![StationRow {
                id: "TimelineProbe.us".into(),
                name: "Timeline Probe".into(),
                country: "US".into(),
                categories: vec![],
                languages: vec![],
                logo: None,
                logo_candidates: vec![],
                streams: vec![],
            }],
        });
        let now = crate::store::now_ms();
        let ids = vec!["TimelineProbe.us".to_string()];
        store
            .epg_replace_stations(
                &ids,
                &[EpgProgramRow {
                    station_id: "TimelineProbe.us".into(),
                    start_ms: now,
                    end_ms: now + 30 * 60_000,
                    title: "Show".into(),
                    description: Some("Plot text".into()),
                    category: None,
                    episode_title: None,
                    icon_url: None,
                }],
                "schedulesdirect:USA-AMZPV-X",
            )
            .unwrap();
        super::invalidate_timeline_cache();

        let first = super::timeline(&store, &catalog, &ids, 6).unwrap();
        assert_eq!(first[0].epg.len(), 1, "the row is rendered: {first:?}");

        // A grid cell carries what the cell draws, and nothing else: the plot
        // summary is 370 KB of a 1.27 MB page on the bench.
        let cell = serde_json::to_value(&first[0].epg[0]).unwrap();
        assert!(
            cell.get("description").is_none() && cell.get("episodeTitle").is_none(),
            "a grid cell ships no drawer-only field: {cell}"
        );
        for key in ["programId", "startTime", "endTime", "isLive", "title", "category"] {
            assert!(cell.get(key).is_some(), "{key} is what the cell draws: {cell}");
        }
        // …and the drawer asks for the same station with `details`.
        let detailed = super::timeline_with_details(&store, &catalog, &ids, 6, true).unwrap();
        assert_eq!(
            detailed[0].epg[0].description.as_deref(),
            Some("Plot text"),
            "a details request carries the drawer's summary"
        );
        assert!(detailed[0].epg[0].station_id.is_some());

        // The rows vanish underneath the page: the built answer stands.
        store
            .epg_replace_stations(&ids, &[], "schedulesdirect:USA-AMZPV-X")
            .unwrap();
        let cached = super::timeline(&store, &catalog, &ids, 6).unwrap();
        assert_eq!(
            cached[0].epg.len(),
            1,
            "served from the cache, not re-read from the store"
        );

        // A collection invalidates, so fresh rows show without waiting out
        // the TTL.
        super::invalidate_timeline_cache();
        let rebuilt = super::timeline(&store, &catalog, &ids, 6).unwrap();
        assert!(
            rebuilt[0].epg.is_empty(),
            "a collection rebuilt the timeline: {rebuilt:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Coverage counts only stations the catalog knows: a broadcast/provider
    /// id has nothing for a guide to attach to and must not read as a
    /// matching failure.
    #[test]
    fn coverage_counts_only_stations_the_catalog_knows() {
        use crate::iptv_catalog::{Catalog, Snapshot, StationRow};
        use crate::store::{EpgProgramRow, Store};
        let dir = std::env::temp_dir().join(format!(
            "thedorey-epgcover-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir.join("c.db")).unwrap();
        let catalog = Catalog::from_snapshot(Snapshot {
            generated: String::new(),
            source: String::new(),
            countries: vec![],
            stations: vec![StationRow {
                id: "Alpha.us".into(),
                name: "Alpha".into(),
                country: "US".into(),
                categories: vec![],
                languages: vec![],
                logo: None,
                logo_candidates: vec![],
                streams: vec![],
            }],
        });
        store
            .epg_replace_stations(
                &["Alpha.us".to_string()],
                &[EpgProgramRow {
                    station_id: "Alpha.us".into(),
                    start_ms: 1_000,
                    end_ms: 2_000,
                    title: "Show".into(),
                    description: None,
                    category: None,
                    episode_title: None,
                    icon_url: None,
                }],
                "schedulesdirect:USA-AMZPV-X",
            )
            .unwrap();

        let ids = vec!["Alpha.us".to_string(), "KASWDT3.us@SD".to_string()];
        let out = super::coverage(&store, &catalog, &ids).unwrap();
        assert_eq!(out.stations, 2);
        assert_eq!(out.catalog_stations, 1, "only the catalog station counts");
        assert_eq!(
            out.unknown, 1,
            "the broadcast mint is not a catalog station — it is counted as an id\
             the catalog does not know, never as a guide gap"
        );
        assert_eq!(out.unknowns.len(), 1, "and the id itself is named");
        assert_eq!(out.unknowns[0].station_id, "KASWDT3.us@SD");
        assert!(
            out.unknowns[0].reason.contains("broadcast (OTA)"),
            "the reason must say what the id is: {}",
            out.unknowns[0].reason
        );
        assert_eq!(out.covered, 1);
        assert!(out.gaps.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An `@Region` star is a station the catalog KNOWS (it names the brand),
    /// so a missing schedule is a guide gap with a name on it — never an
    /// "unknown id" the panel cannot explain.
    #[test]
    fn an_alias_star_is_a_gap_not_an_unknown() {
        use crate::iptv_catalog::{Catalog, Snapshot, StationRow};
        use crate::store::{EpgProgramRow, Store};
        let dir = std::env::temp_dir().join(format!(
            "thedorey-epgalias-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir.join("a.db")).unwrap();
        let catalog = Catalog::from_snapshot(Snapshot {
            generated: String::new(),
            source: String::new(),
            countries: vec![],
            stations: vec![StationRow {
                id: "MovieSphere.us".into(),
                name: "MovieSphere".into(),
                country: "US".into(),
                categories: vec![],
                languages: vec![],
                logo: None,
                logo_candidates: vec![],
                streams: vec![],
            }],
        });
        // Guide rows are stored under the STARRED id, which is what the line
        // up and the timeline ask for.
        store
            .epg_replace_stations(
                &["MovieSphere.us@US".to_string()],
                &[EpgProgramRow {
                    station_id: "MovieSphere.us@US".into(),
                    start_ms: 1_000,
                    end_ms: 2_000,
                    title: "Show".into(),
                    description: None,
                    category: None,
                    episode_title: None,
                    icon_url: None,
                }],
                "schedulesdirect:USA-AMZPV-X",
            )
            .unwrap();

        let ids = vec!["MovieSphere.us@US".to_string()];
        let out = super::coverage(&store, &catalog, &ids).unwrap();
        assert_eq!(out.unknown, 0, "the alias names a station the catalog knows");
        assert_eq!(out.catalog_stations, 1);
        assert_eq!(out.covered, 1, "its stored guide counts as covered");
        assert!(out.gaps.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A star carrying an old `@Region` tag names the brand the catalog now
    /// lists once: it resolves to that record, two such stars share ONE record
    /// (so the name bridge can still match it), and a capture mint is not an
    /// alias at all.
    #[test]
    fn region_stars_resolve_onto_one_record() {
        use crate::iptv_catalog::{Catalog, Snapshot, StationRow};
        let catalog = Catalog::from_snapshot(Snapshot {
            generated: String::new(),
            source: String::new(),
            countries: vec![],
            stations: vec![StationRow {
                id: "MovieSphere.us".into(),
                name: "MovieSphere".into(),
                country: "US".into(),
                categories: vec![],
                languages: vec![],
                logo: None,
                logo_candidates: vec![],
                streams: vec![],
            }],
        });
        let wanted: HashSet<String> = [
            "MovieSphere.us@US".to_string(),
            "MovieSphere.us@UK".to_string(),
            "MovieSphere.us".to_string(),
            "KNXVDT.us@SD".to_string(),
            "Nowhere.us@UK".to_string(),
        ]
        .into_iter()
        .collect();
        let (stations, stars) = super::resolve_aliases(&catalog, &wanted);
        assert_eq!(stations.len(), 1, "one record, however many stars name it");
        assert_eq!(stations[0].id, "MovieSphere.us");
        assert_eq!(
            stars["MovieSphere.us"],
            vec![
                "MovieSphere.us".to_string(),
                "MovieSphere.us@UK".to_string(),
                "MovieSphere.us@US".to_string(),
            ],
            "every star of the brand gets the collected schedule"
        );
        assert!(!stars.contains_key("KNXVDT.us@SD"), "a capture mint is not an alias");
    }

    /// Two-letter names ("TV", "C1") are too generic to bridge: they collide
    /// across unrelated feeds. Spelled-out brands ("A&E" → "aande") still do.
    #[test]
    fn short_names_are_never_bridged() {
        let stations = [station("TV.us", "TV"), station("AandE.us", "A&E")];
        let channels = [
            channel("5", "AE", Some("TV")),
            channel("6", "AE", Some("A&E")),
        ];
        assert_eq!(
            pick(&stations, &channels),
            vec![("AandE.us".to_string(), "sd-6".to_string())],
            "only the name long enough to be an identity may bridge"
        );
    }

    fn art(station: &str, start_ms: i64, end_ms: i64, title: &str, icon: &str) -> super::ArtRow {
        super::ArtRow {
            station: super::station_key(station),
            start_ms,
            end_ms,
            title: super::normalize_name(title),
            icon: icon.into(),
        }
    }

    fn ask(title: &str, channel: &str, at_ms: i64) -> super::ShowArtQuery {
        super::ShowArtQuery {
            title: Some(title.into()),
            channel: Some(channel.into()),
            at_ms: Some(at_ms),
        }
    }

    /// The library's own airing wins: same show, same station.
    #[test]
    fn show_art_prefers_the_same_show_on_the_same_station() {
        let rows = vec![
            art("CinemaxHits.us", 0, 10, "Joker", "icon-joker"),
            art("HBOHits.us", 0, 10, "Joker", "icon-other-station"),
            art("CinemaxHits.us", 0, 10, "Dune", "icon-dune"),
        ];
        assert_eq!(
            super::pick_show_icon(&rows, &ask("Joker", "Cinemax Hits", 5)).as_deref(),
            Some("icon-joker")
        );
    }

    /// A capture whose guide row has aged out still gets its slot's artwork
    /// (the airing that covered the capture), then another station's copy of
    /// the same show only as the last resort.
    #[test]
    fn show_art_falls_back_to_the_capture_window_then_another_station() {
        let rows = vec![
            art("WeTV.us", 1_000, 2_000, "Movie A", "icon-window"),
            art("IONPlus.us", 5_000, 6_000, "MacGyver", "icon-mac"),
        ];
        assert_eq!(
            super::pick_show_icon(&rows, &ask("Movie", "We TV", 1_500)).as_deref(),
            Some("icon-window")
        );
        assert_eq!(
            super::pick_show_icon(&rows, &ask("MacGyver", "We TV", 9_999)).as_deref(),
            Some("icon-mac")
        );
    }

    /// Library titles carry the capture's file hint and channel brands carry
    /// underscores/HD tags — both must normalize onto the guide's names.
    #[test]
    fn show_art_normalizes_file_hints_and_brand_suffixes() {
        let rows = vec![art("MovieSphereGold.us", 0, 10, "Emperor", "icon-emperor")];
        let query = ask("Emperor__MovieSphere Gold", "MovieSphere_Gold_HD", 1);
        assert_eq!(
            super::pick_show_icon(&rows, &query).as_deref(),
            Some("icon-emperor")
        );
        assert_eq!(station_key("CinemaxHits.us"), "cinemaxhits");
        assert_eq!(station_key("Cinemax_Hits"), "cinemaxhits");
    }

    /// No guide row = no artwork (the caller falls back to a capture frame),
    /// never a neighbouring show's poster.
    #[test]
    fn show_art_never_guesses_an_unrelated_show() {
        let rows = vec![art("WeTV.us", 0, 10, "NCIS", "icon-ncis")];
        assert_eq!(
            super::pick_show_icon(&rows, &ask("MacGyver", "We TV", 50)),
            None
        );
        assert_eq!(
            super::pick_show_icon(&rows, &ask("NCIS", "ION Plus", 50)),
            Some("icon-ncis".into()),
            "a lineup-wide title match is still the show's own art"
        );
    }

    /// Live (ignored): the whole collect path against the real capture and the
    /// bundled catalog — the streaming lineup, its schedule rows, the name
    /// bridge and the store round trip through `timeline()`.
    ///
    /// `cargo test --lib iptv_epg::tests::live_refresh_reads_the_capture -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_refresh_reads_the_capture() {
        use crate::iptv_catalog::{Catalog, Snapshot};

        let probes: Vec<String> = [
            "CinemaxHits.us",
            "HBOHits.us",
            "History.us",
            "BBCAmerica.us",
            "MovieSphere.us",
            // Not in Amazon's lineup: the honest guide-gap case.
            "PlutoTVAction.us",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let bytes = include_bytes!("../resources/iptv-catalog.json.gz");
        let snap: Snapshot = serde_json::from_reader(flate2::read::GzDecoder::new(&bytes[..]))
            .expect("bundled catalog parses");
        let catalog = Catalog::from_snapshot(snap);
        let dir = std::env::temp_dir().join(format!("thedorey-epg-live-{}", std::process::id()));
        let store = crate::store::Store::open(&dir.join("live.db")).expect("temp store");

        let dto = super::refresh(&store, &catalog, &probes).expect("refresh runs");
        println!("refresh: {dto:?}");
        assert!(!dto.lineups.is_empty(), "capture has no streaming lineup: {dto:?}");
        assert!(dto.programs > 0, "no rows stored: {dto:?}");
        assert!(dto.missing > 0, "the Pluto favorite cannot be covered: {dto:?}");

        let timeline = super::timeline(&store, &catalog, &probes, 12).expect("timeline reads");
        for channel in &timeline {
            println!(
                "{}: {} row(s) — {:?} / {:?}",
                channel.station_id, channel.epg.len(), channel.guide_source, channel.guide_gap
            );
        }
        let covered: Vec<&str> = timeline
            .iter()
            .filter(|c| !c.epg.is_empty())
            .map(|c| c.station_id.as_str())
            .collect();
        println!("covered: {covered:?}");
        assert!(
            covered.len() >= 3,
            "the streaming lineups stopped covering the cable favorites: {covered:?}"
        );
        // Provenance reaches the row: a covered station names its lineup, and
        // the uncovered favorite names its gap (no silent empty guide).
        for channel in timeline.iter().filter(|c| !c.epg.is_empty()) {
            let source = channel.guide_source.clone().unwrap_or_default();
            assert!(
                source.starts_with("Schedules Direct"),
                "{} has rows but no source: {source:?}",
                channel.station_id
            );
        }
        let gap = timeline
            .iter()
            .find(|c| c.station_id == "PlutoTVAction.us")
            .expect("the gap favorite is rendered");
        assert!(gap.guide_source.is_none(), "{gap:?}");
        assert!(gap.guide_gap.is_some(), "a gap must say why: {gap:?}");

        // Idempotent: a second collection rewrites the same rows, so a station
        // covered once stays covered (a re-run must not clear what it read),
        // and no duplicate rows accumulate.
        let again = super::refresh(&store, &catalog, &probes).expect("second refresh runs");
        println!("refresh again: {again:?}");
        assert_eq!(again.programs, dto.programs, "row count drifted: {again:?}");
        assert_eq!(again.stations, dto.stations, "coverage drifted: {again:?}");
        assert_eq!(again.lineups, dto.lineups);
        let after = super::timeline(&store, &catalog, &probes, 12).expect("timeline reads");
        let rows_after: usize = after.iter().map(|c| c.epg.len()).sum();
        let rows_before: usize = timeline.iter().map(|c| c.epg.len()).sum();
        assert_eq!(rows_after, rows_before, "a re-collection duplicated rows");
        for channel in &after {
            assert!(
                channel.guide_gap == timeline.iter()
                    .find(|c| c.station_id == channel.station_id)
                    .and_then(|c| c.guide_gap.clone()),
                "{} changed gap state on re-collection",
                channel.station_id
            );
        }
    }
}
