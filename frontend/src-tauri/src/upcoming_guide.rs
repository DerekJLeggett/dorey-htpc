//! What is coming up, not what is on now.
//!
//! The EPG page is a now/next window: it renders the stored timeline for the
//! stations in the lineup, which is the right shape for "what can I watch" and
//! the wrong one for a DVR. This module reads the Schedules Direct capture
//! itself (the same read-only DB the broadcast guide uses, `sd_epg.rs`) and
//! answers the next N days of EVERY lineup the account holds, grouped by TITLE
//! so a film that airs nine times is one tile with nine airings.
//!
//! It is a read: no network, no model, and nothing is written to the capture.
//! Ratings are Schedules Direct's own content ratings (`contentRating`, USA
//! code — TV14, PG-13…). The capture carries no customer reviews, so none are
//! invented here; the page states that as the limit rather than faking a score.
//!
//! The window holds far more distinct titles than one page can carry, so the
//! read is FILTERED and PAGED here, and the facet counts come from the whole
//! window: a genre chip that only counted the first page would promise a title
//! the page cannot reach. Paging is by soonest airing, which is the order a
//! person acts in, and the page appends rather than replacing so the list still
//! reads as one guide.
//!
//! Three performance facts are load-bearing, all measured on a 1.4 GB capture
//! (2026-11-07): joining `programs.details` per AIRING read a gigabyte of JSON
//! text for rows that share a few thousand programmes and made a cold scan take
//! 36 s, so the airings and the programmes are read in two phases; the pick
//! lists are parsed in Rust rather than exploded by SQLite per row; and the
//! built window is CACHED and WARMED at startup, because every filter and every
//! "load more" asks the same window (a cached page answers in ~0.2 s), and the
//! page should never be the first thing to pay a cold scan.
//!
//! A narrower window is a SLICE of the built one, and each slice is built once
//! and kept beside it: re-cloning every title (and every airing) of the 30-day
//! window, and recounting its facets, on EVERY filter change and every page was
//! most of that cached read. A request now costs a filter pass and a clone of
//! the page itself.
//!
//! There is ONE built window, at `MAX_DAYS`: 7 and 14 days are SLICES of it (a
//! title that has no airing before the cutoff drops out, and the facets are
//! counted over what is left), so flipping the window never pays for a second
//! scan. The warmer builds it 20 s after launch and keeps it fresh on the
//! cache's own TTL.
//!
//! The window is the user's LINEUP, not the raw capture. The capture holds
//! every lineup the account has, and one streaming lineup alone carries ~2 000
//! channels this box can neither tune nor play — measured on the bench
//! (2026-11-11) that was most of the page, and every one of those rows read
//! "no stream". So a row is read only when the shell can actually start it: an
//! OTA channel with a saved station mapping (its `atsc://` tuner URL), and a
//! streaming channel the profiles FOLLOW whose catalog stream resolves. A title
//! left with no such airing drops out with them.
//!
//! A profile that follows nothing has no lineup to narrow by, so streaming
//! stays unrestricted there and only unresolvable airings are dropped — a fresh
//! install is not shown an empty page.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::iptv_catalog::Catalog;
use crate::store::StationMapping;

/// How far ahead the caller may ask. Thirty days is the deepest a Schedules
/// Direct capture carries, and a wider window than any DVR decision needs.
pub const MAX_DAYS: u32 = 30;
/// Titles returned at most in one page. A page is what the grid draws, not the
/// window: a month of four lineups holds thousands of distinct titles.
pub const PAGE_DEFAULT: usize = 300;
pub const PAGE_MAX: usize = 600;
/// Airings kept per title (the earliest ones — the ones a person can act on).
pub const MAX_AIRINGS: usize = 40;
/// How long a built window is reused. Filters and paging ask the same window,
/// and the warmer refreshes it on this clock (every `WARM_TICK_SECS` it asks
/// for the window, which rebuilds only once this has expired). A quarter of an
/// hour of staleness only means an airing that just started is still listed —
/// the pick logic skips it.
const WINDOW_TTL_MS: i64 = 900_000;
/// Shape of the CACHED window's semantics. A build that changes what the
/// window contains must not serve the previous build's file: the page would
/// keep answering the old way for up to the TTL, which is precisely the window
/// in which somebody checks a deploy (bench 2026-11-11: the lineup narrowing
/// read a pre-change cache for eleven minutes). Bump it whenever the window's
/// contents change.
const CACHE_SHAPE: u32 = 2;
/// How long after launch the warmer builds the first window: early enough that
/// a page opened on a freshly restarted box reads a built one.
const WARM_START_SECS: u64 = 3;
/// How often the warmer looks: a TTL check plus the `REFRESH_WANTED` flag, both
/// a mutex/atomic read, so this is cheap enough to be short.
const WARM_POLL_SECS: u64 = 5;
/// Narrowed windows kept on one built window. The page offers 7/14/30 days, so
/// this holds every choice it can make while still bounding a caller that asks
/// for many different ones.
const MAX_SLICES: usize = 4;
/// Programmes read per `IN (...)` statement. One statement per programme would
/// be thousands of round trips; one statement for all of them is a parameter
/// limit.
const PROGRAM_CHUNK: usize = 400;

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpcomingAiring {
    /// Our minted station id (`KNXVDT.us@SD`), the key the guide and the DVR
    /// both speak.
    pub station_id: String,
    pub channel_name: String,
    /// A station's callsign, virtual channel and lineup id are the BUILD's
    /// bookkeeping — `station_id` and the label are minted from them — so they
    /// are not on the wire, and not on the airing either: repeating them cost
    /// ~57 KB of a 587 KB page for three fields the page never read (measured
    /// on the bench box: 300 tiles, 1,782 airings).
    pub start_ms: i64,
    pub end_ms: i64,
    /// A saved OTA mapping or a catalog stream resolves this airing.
    pub recordable: bool,
    /// The URL the shell would record from (an `atsc://` tuner channel or the
    /// catalog's stream). `None` for a channel nothing knows.
    pub stream_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpcomingTitle {
    /// Normalized identity, so a title's tile survives a filter change.
    pub key: String,
    pub title: String,
    /// `movie` or `series` — the page's first filter.
    pub kind: String,
    pub genres: Vec<String>,
    /// SD content rating (US code) of the first airing that carries one.
    pub rating: Option<String>,
    pub description: Option<String>,
    /// SD program id of the airing with the most detail — the artwork lookup
    /// key (`sd_epg_program_detail`).
    pub program_id: Option<String>,
    pub airings: Vec<UpcomingAiring>,
}

/// One filter control's option and how many titles in the WHOLE window carry it.
/// One station a page's airings sit on, sent ONCE per response.
///
/// A page is thousands of airings on a few hundred stations, and each airing
/// used to repeat its channel name, its stream URL and whether it resolves —
/// three facts about the STATION, measured on the bench page (300 tiles, 7 717
/// airings) at 138 KB of names, 132 KB of URLs and 37 KB of flags. The wire
/// sends them once and an airing names its station by index.
///
/// The tuple is `[id, channelName, streamUrl]`, and `recordable` is deliberately
/// NOT in it: the build sets that flag to `stream_url.is_some()`, so the page
/// derives it from the URL instead of paying a key and a value per station
/// (763 stations on the bench page, 2026-11-09).
#[derive(Debug, Clone, Serialize)]
pub struct UpcomingStation(pub String, pub String, pub Option<String>);

/// One tile as the WIRE carries it.
///
/// `airings` is `[station index, start delta seconds, duration seconds]` per
/// showing, the delta measured from the page's `time_base_sec`. A keyed object
/// cost ~160 bytes for 36 bytes of fact; two whole epoch stamps were still 22,
/// and 8 117 airings made that 284 KB of a 505 KB page. A delta is 7 digits at
/// the widest window and a duration is at most 5, so the tuple is ~18 bytes and
/// the page is ~27% smaller (bench 2026-11-09). Every guide stamp is a whole
/// second (`unixepoch()`), and `a_page_sends_each_station_once_and_its_airings_
/// as_indexes` pins the round trip. The page's own model
/// (`parseUpcomingGuide`) expands this back into the airing objects every
/// surface already renders.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpcomingTitleDto {
    pub key: String,
    pub title: String,
    pub kind: String,
    pub genres: Vec<String>,
    pub rating: Option<String>,
    pub description: Option<String>,
    pub program_id: Option<String>,
    pub airings: Vec<[i64; 3]>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpcomingFacet {
    pub label: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpcomingGuide {
    pub now_ms: i64,
    pub days: u32,
    /// Whole epoch seconds every airing's start delta is measured from.
    pub time_base_sec: i64,
    /// The lineups that contributed rows, and how deep the capture reaches.
    pub lineups: Vec<String>,
    pub capture_end_ms: Option<i64>,
    /// One page of tiles in the wire shape, and the stations those airings
    /// sit on (each once, however many airings name it).
    pub titles: Vec<UpcomingTitleDto>,
    pub stations: Vec<UpcomingStation>,
    /// Facets over the whole window, scoped by the KIND being browsed and by
    /// nothing else: choosing Movies must not offer a genre only series carry,
    /// because that choice answers "nothing matches this window".
    pub genres: Vec<UpcomingFacet>,
    pub ratings: Vec<UpcomingFacet>,
    /// How many titles match the filters across the whole window.
    pub total_titles: usize,
    pub offset: usize,
    /// More matching titles exist past this page.
    pub truncated: bool,
}

/// What the page asked for. Empty strings / None mean "no filter".
#[derive(Debug, Clone, Default)]
pub struct Filters {
    pub kind: Option<String>,
    pub genre: Option<String>,
    pub rating: Option<String>,
    pub query: Option<String>,
}

/// One schedule row before grouping.
#[derive(Debug, Clone)]
pub struct RawRow {
    pub lineup: String,
    pub callsign: Option<String>,
    pub station_name: Option<String>,
    pub vchannel: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub program_id: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub genres: Vec<String>,
    pub kind: String,
    pub rating: Option<String>,
}

/// One airing, before its programme's details are merged in.
struct AiringSeed {
    lineup: String,
    callsign: Option<String>,
    station_name: Option<String>,
    vchannel: String,
    start_ms: i64,
    end_ms: i64,
    program_id: Option<String>,
}

/// The parts of `programs.details` this page needs.
#[derive(Debug, Clone, Default)]
struct ProgramInfo {
    title: String,
    description: Option<String>,
    genres: Vec<String>,
    kind: String,
    rating: Option<String>,
}

/// The grouped window, reused across filters and pages.
struct Window {
    built_ms: i64,
    days: u32,
    titles: Vec<UpcomingTitle>,
    /// `titles[i]`'s searchable text, normalized once (see `TitleText`).
    text: Vec<TitleText>,
    genres: Vec<UpcomingFacet>,
    ratings: Vec<UpcomingFacet>,
    lineups: Vec<String>,
    capture_end_ms: Option<i64>,
    /// Narrower day windows carved out of `titles`, built once each.
    ///
    /// The cutoff is anchored to `built_ms`, the instant the window itself was
    /// read at, so a slice cannot drift from the window it came out of by more
    /// than the window's own TTL staleness (which the pick logic already
    /// tolerates: an airing that just started is still listed and skipped).
    slices: Mutex<HashMap<u32, Arc<WindowSlice>>>,
}

/// One narrowed window: its titles (with only the airings inside it), their
/// searchable text, and the facets counted over them.
struct WindowSlice {
    titles: Vec<UpcomingTitle>,
    text: Vec<TitleText>,
    genres: Vec<UpcomingFacet>,
    ratings: Vec<UpcomingFacet>,
}

/// The searchable text of one title, normalized ONCE per built window.
///
/// A query reads the title, its genres and its description through
/// `normalize_query` (lowercase, letters and digits, single spaces), and the
/// genre filter lowercases every genre it compares. Doing that per request
/// meant walking every title and allocating for each one on every keystroke, on
/// top of building the slice — measured on the bench box's real capture
/// (5,148 airings), a 14-day request cost ~1 s where the 30-day window, which
/// needs no slice, answered in 17-107 ms.
struct TitleText {
    /// Lowercased genres: the genre filter compares them exactly.
    genre_keys: Vec<String>,
    title: String,
    genres: String,
    description: String,
}

impl TitleText {
    fn new(title: &UpcomingTitle) -> Self {
        TitleText {
            genre_keys: title
                .genres
                .iter()
                .map(|g| g.trim().to_ascii_lowercase())
                .collect(),
            title: normalize_query(&title.title),
            genres: normalize_query(&title.genres.join(" ")),
            description: normalize_query(title.description.as_deref().unwrap_or("")),
        }
    }

    fn mentions(&self, query: &str) -> bool {
        self.title.contains(query)
            || self.genres.contains(query)
            || self.description.contains(query)
    }
}

fn index_titles(titles: &[UpcomingTitle]) -> Vec<TitleText> {
    titles.iter().map(TitleText::new).collect()
}

/// The built window, at `MAX_DAYS`. Shared rather than cloned: a window holds
/// thousands of titles and every airing behind them, so a page request clones a
/// refcount, not the window.
static WINDOW: Mutex<Option<Arc<Window>>> = Mutex::new(None);
/// One build at a time: a page load and the warmer can both find the window
/// stale, and two 250k-row scans on one box is how the DVR misses its tick.
static BUILDING: Mutex<()> = Mutex::new(());
/// A read found the window stale and asked the warmer to rebuild it. A flag
/// rather than a thread spawn: the warmer owns the store and the catalog
/// handles a rebuild needs, and it can be told without cloning either.
static REFRESH_WANTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Load one page of the next `days` of every lineup in the capture.
pub fn load(
    days: u32,
    filters: &Filters,
    offset: usize,
    limit: usize,
    mappings: &[StationMapping],
    catalog: Option<&Catalog>,
    lineup: &[String],
) -> Result<UpcomingGuide, String> {
    let days = days.clamp(1, MAX_DAYS);
    let limit = limit.clamp(1, PAGE_MAX);
    let now = now_ms();

    let window = window_for(mappings, catalog, lineup, now)?;

    // A narrower window is a SLICE of the built one: its airings past the
    // cutoff are not in it, and a title left with none drops out with them.
    // The slice is built ONCE and kept, because every filter change and every
    // page asks the same narrower window.
    let slice: Option<Arc<WindowSlice>> = (days < window.days).then(|| slice_for(&window, days));
    let (titles, text, cached_genres, cached_ratings): (
        &[UpcomingTitle],
        &[TitleText],
        &[UpcomingFacet],
        &[UpcomingFacet],
    ) = match slice.as_deref() {
        // Facets come FROM the slice: they are counted over what is left,
        // because a facet counting airings the window no longer holds would
        // promise a title the page cannot reach.
        Some(slice) => (&slice.titles, &slice.text, &slice.genres, &slice.ratings),
        None => (
            &window.titles,
            &window.text,
            &window.genres,
            &window.ratings,
        ),
    };
    let (genres, ratings) = facets_scoped(
        titles,
        filters.kind.as_deref(),
        cached_genres,
        cached_ratings,
    );

    // Only the page is cloned: a matched title carries up to `MAX_AIRINGS`
    // airings, and the window holds thousands of them. The text was normalized
    // when the window was built, so a search costs a scan and no allocation.
    let matched = select_indexed(titles, text, filters);
    let total_titles = matched.len();
    let page: Vec<UpcomingTitle> = matched
        .into_iter()
        .skip(offset)
        .take(limit)
        .cloned()
        .collect();
    let truncated = offset + page.len() < total_titles;
    let base_sec = now.div_euclid(1000);
    let (page, stations) = wire_page(page, base_sec);

    Ok(UpcomingGuide {
        now_ms: now,
        days,
        time_base_sec: base_sec,
        lineups: window.lineups.clone(),
        capture_end_ms: window.capture_end_ms,
        titles: page,
        stations,
        genres,
        ratings,
        total_titles,
        offset,
        truncated,
    })
}

/// Turn a built page into the wire shape: each station once, airings by index.
///
/// An airing is `[station index, start delta seconds, duration seconds]`, the
/// delta measured from `base_sec`. A stamp that is not a whole second has no
/// milliseconds to lose, because the capture stores `unixepoch()` integers —
/// the assertion makes a future sub-second source fail loudly in a test build
/// rather than silently truncate a booking's start.
fn wire_page(
    page: Vec<UpcomingTitle>,
    base_sec: i64,
) -> (Vec<UpcomingTitleDto>, Vec<UpcomingStation>) {
    let mut slots: HashMap<String, usize> = HashMap::new();
    let mut stations: Vec<UpcomingStation> = Vec::new();
    let titles = page
        .into_iter()
        .map(|title| {
            let airings = title
                .airings
                .into_iter()
                .map(|airing| {
                    let slot = match slots.get(airing.station_id.as_str()) {
                        Some(slot) => *slot,
                        None => {
                            let slot = stations.len();
                            slots.insert(airing.station_id.clone(), slot);
                            stations.push(UpcomingStation(
                                airing.station_id,
                                airing.channel_name,
                                airing.stream_url,
                            ));
                            slot
                        }
                    };
                    debug_assert!(
                        airing.start_ms % 1000 == 0 && airing.end_ms % 1000 == 0,
                        "an airing stamp is not a whole second: {}",
                        airing.start_ms
                    );
                    [
                        slot as i64,
                        airing.start_ms.div_euclid(1000) - base_sec,
                        (airing.end_ms - airing.start_ms).div_euclid(1000),
                    ]
                })
                .collect();
            UpcomingTitleDto {
                key: title.key,
                title: title.title,
                kind: title.kind,
                genres: title.genres,
                rating: title.rating,
                description: title.description,
                program_id: title.program_id,
                airings,
            }
        })
        .collect();
    (titles, stations)
}

/// Distinct programme ids in the built window, in title order (soonest airing
/// first). The artwork fetcher asks for these so the Coming up grid gets the
/// posters it actually shows, not every programme in the capture.
pub fn artwork_program_ids() -> Vec<String> {
    let Ok(guard) = WINDOW.lock() else {
        return Vec::new();
    };
    let Some(window) = guard.as_ref() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    window
        .titles
        .iter()
        .filter_map(|title| title.program_id.clone())
        .filter(|id| seen.insert(id.clone()))
        .collect()
}

/// The built `MAX_DAYS` window: reused while fresh, rebuilt when there is none.
///
/// A STALE window is served as it is, and the warmer rebuilds it behind the
/// reader (see `REFRESH_WANTED`): a page must never pay for a rebuild it did not
/// ask for, and the pick logic already tolerates an airing that just started
/// (the cutoff is anchored to the window's own `built_ms` for that reason). With
/// the warmer switched off there is nobody to ask, so the rebuild happens here,
/// on the reader's own thread, exactly as it always did.
fn window_for(
    mappings: &[StationMapping],
    catalog: Option<&Catalog>,
    lineup: &[String],
    now: i64,
) -> Result<Arc<Window>, String> {
    match held_window(now) {
        Some((window, false)) => Ok(window),
        Some((window, true)) if !warming_disabled() => {
            REFRESH_WANTED.store(true, std::sync::atomic::Ordering::Relaxed);
            Ok(window)
        }
        _ => rebuild(mappings, catalog, lineup, now),
    }
}

/// The held window, and whether it has outlived its TTL.
fn held_window(now: i64) -> Option<(Arc<Window>, bool)> {
    let guard = WINDOW.lock().ok()?;
    let window = guard.as_ref()?;
    Some((
        Arc::clone(window),
        now - window.built_ms >= WINDOW_TTL_MS,
    ))
}

/// Whether the warmed window is switched off on this box.
fn warming_disabled() -> bool {
    std::env::var("THEDOREY_UPCOMING_WARM").as_deref() == Ok("0")
}

/// Force a rebuild, serialized so a page and the warmer cannot scan at once.
fn rebuild(
    mappings: &[StationMapping],
    catalog: Option<&Catalog>,
    lineup: &[String],
    now: i64,
) -> Result<Arc<Window>, String> {
    let _building = BUILDING.lock();
    // Whoever held the lock may have finished a build while this one waited.
    if let Some((window, false)) = held_window(now) {
        return Ok(window);
    }
    let window = Arc::new(read_window(MAX_DAYS, mappings, catalog, lineup, now)?);
    if let Ok(mut guard) = WINDOW.lock() {
        *guard = Some(Arc::clone(&window));
    }
    Ok(window)
}

/// The `days` slice of a built window, built once and kept on it.
fn slice_for(window: &Window, days: u32) -> Arc<WindowSlice> {
    if let Ok(guard) = window.slices.lock() {
        if let Some(held) = guard.get(&days) {
            return Arc::clone(held);
        }
    }
    let cutoff = window.built_ms + i64::from(days) * 86_400_000;
    let titles = slice_window(&window.titles, cutoff);
    let slice = Arc::new(WindowSlice {
        genres: genre_facets(&titles),
        ratings: rating_facets(&titles),
        text: index_titles(&titles),
        titles,
    });
    if let Ok(mut guard) = window.slices.lock() {
        // A concurrent first request may have won the race; either copy is the
        // same window, so the held one is always the answer.
        if let Some(held) = guard.get(&days) {
            return Arc::clone(held);
        }
        if guard.len() < MAX_SLICES {
            guard.insert(days, Arc::clone(&slice));
        }
    }
    slice
}

/// The airings of ONE title on ONE station inside `days`.
///
/// For the series sweeper: the page's window is already built and cached, so a
/// rule costs a scan of the titles, not a read of the capture. Matching is the
/// page's own normalized title key plus the station id, so a rule created from
/// a tile finds exactly the airings that tile listed.
pub fn airings_for(
    days: u32,
    station_id: &str,
    show_title: &str,
    mappings: &[StationMapping],
    catalog: Option<&Catalog>,
    lineup: &[String],
) -> Result<Vec<UpcomingAiring>, String> {
    let now = now_ms();
    let window = window_for(mappings, catalog, lineup, now)?;
    let cutoff = now + i64::from(days.clamp(1, MAX_DAYS)) * 86_400_000;
    let key = crate::iptv_epg::normalize_name(show_title);
    let station = station_base(station_id);
    let mut airings: Vec<UpcomingAiring> = Vec::new();
    for title in window.titles.iter().filter(|title| title.key == key) {
        for airing in &title.airings {
            if station_base(&airing.station_id) != station {
                continue;
            }
            if airing.start_ms >= cutoff || airing.end_ms <= now + 60_000 {
                continue;
            }
            airings.push(airing.clone());
        }
    }
    airings.sort_by_key(|airing| airing.start_ms);
    Ok(airings)
}

/// A station id with its namespace marker off.
///
/// The same station is written two ways in this app: the guide mints
/// `IONPLUS.us@SD` from a callsign + region, while the bundled catalog lists it
/// as `IONPlus.us`, and a series rule may be keyed by either (the IPTV page
/// writes catalog ids, `/upcoming` writes the guide's mint). Comparing the base
/// is what lets a rule created on one surface be swept against airings read on
/// the other; an empty id never matches anything.
fn station_base(station_id: &str) -> String {
    let lower = station_id.trim().to_ascii_lowercase();
    match lower.split_once('@') {
        Some((base, _)) => base.to_string(),
        None => lower,
    }
}

/// The titles still airing before `cutoff`, carved out of the built window.
fn slice_window(titles: &[UpcomingTitle], cutoff: i64) -> Vec<UpcomingTitle> {
    titles
        .iter()
        .filter_map(|title| {
            let airings: Vec<UpcomingAiring> = title
                .airings
                .iter()
                .filter(|airing| airing.start_ms < cutoff)
                .cloned()
                .collect();
            if airings.is_empty() {
                return None;
            }
            Some(UpcomingTitle {
                airings,
                ..title.clone()
            })
        })
        .collect()
}

/// The built window as it is kept between runs.
///
/// A cold scan is this feature's slow part (~8 s for 30 days of every lineup,
/// measured on the bench 2026-11-09), and a restart used to make the first page
/// read pay it. The window is written here after every rebuild in gzipped JSON
/// and restored before the gateway answers, so the first read finds a window
/// that exists and the warmer refreshes it behind that read (see
/// `REFRESH_WANTED`). `text` is not stored: it is a normalized copy of the
/// titles and `index_titles` rebuilds it in milliseconds.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedWindow {
    /// Which build's semantics wrote this file (`CACHE_SHAPE`). Absent in a
    /// file written before the field existed, which reads as 0 and is refused.
    #[serde(default)]
    shape: u32,
    built_ms: i64,
    days: u32,
    titles: Vec<UpcomingTitle>,
    genres: Vec<UpcomingFacet>,
    ratings: Vec<UpcomingFacet>,
    lineups: Vec<String>,
    capture_end_ms: Option<i64>,
}

/// Whether this build can read a cached window of that shape.
fn cached_shape_ok(shape: u32) -> bool {
    shape == CACHE_SHAPE
}

fn cache_path(app: &crate::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager as _;
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("upcoming-window.json.gz"))
}

/// Install the previous run's window, if there is one this build can read.
///
/// Anything unreadable is not an error: a missing, truncated or older-shape
/// file costs the cold scan it always cost, never a page.
fn restore(app: &crate::AppHandle) {
    let Some(path) = cache_path(app) else {
        return;
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let parsed = serde_json::from_reader::<_, CachedWindow>(flate2::read::GzDecoder::new(
        &bytes[..],
    ));
    let cached = match parsed {
        Ok(cached) => cached,
        Err(e) => {
            eprintln!(
                "[upcoming] could not read the cached window at {} ({e}) — it will be rebuilt",
                path.display()
            );
            return;
        }
    };
    if !cached_shape_ok(cached.shape) {
        eprintln!(
            "[upcoming] the cached window was written by another build (shape {} != {CACHE_SHAPE}) — it will be rebuilt",
            cached.shape
        );
        return;
    }
    let age_secs = (now_ms() - cached.built_ms).max(0) / 1000;
    let window = Window {
        text: index_titles(&cached.titles),
        slices: Mutex::new(HashMap::new()),
        built_ms: cached.built_ms,
        days: cached.days,
        titles: cached.titles,
        genres: cached.genres,
        ratings: cached.ratings,
        lineups: cached.lineups,
        capture_end_ms: cached.capture_end_ms,
    };
    eprintln!(
        "[upcoming] restored the {}-day guide window from the previous run ({} title(s), built {}s ago)",
        window.days,
        window.titles.len(),
        age_secs
    );
    if let Ok(mut guard) = WINDOW.lock() {
        *guard = Some(Arc::new(window));
    }
}

/// Write the window for the next start. Best effort: a failed write costs a cold
/// scan, never a page.
fn save(app: &crate::AppHandle, window: &Window) {
    let Some(path) = cache_path(app) else {
        return;
    };
    let cached = CachedWindow {
        shape: CACHE_SHAPE,
        built_ms: window.built_ms,
        days: window.days,
        titles: window.titles.clone(),
        genres: window.genres.clone(),
        ratings: window.ratings.clone(),
        lineups: window.lineups.clone(),
        capture_end_ms: window.capture_end_ms,
    };
    let tmp = path.with_extension("json.gz.tmp");
    let written = (|| -> Result<(), Box<dyn std::error::Error>> {
        let file = std::fs::File::create(&tmp)?;
        let mut gz = flate2::write::GzEncoder::new(
            std::io::BufWriter::new(file),
            flate2::Compression::fast(),
        );
        serde_json::to_writer(&mut gz, &cached)?;
        let mut writer = gz.finish()?;
        std::io::Write::flush(&mut writer)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    })();
    if let Err(e) = written {
        eprintln!("[upcoming] could not cache the window: {e}");
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Build the window before anyone opens the page.
///
/// The cold scan is this feature's only slow part, and a person who opens
/// /upcoming should not be the one who pays it: the warmer builds `MAX_DAYS`
/// (every smaller window is a slice of it) 3 s after launch — before a remote
/// browser has finished loading the page — and then keeps it fresh: it wakes
/// every `WARM_POLL_SECS`, rebuilds once the cached window has outlived its TTL,
/// and answers the `REFRESH_WANTED` a stale read sets. The 20 s delay it used to
/// take made the FIRST page read after a restart wait out the build itself
/// (measured 17 s on the bench, 2026-11-09); the tick is short now because the
/// check is a mutex read, not a scan. `THEDOREY_UPCOMING_WARM=0` disables it on
/// a box whose disk is too busy.
pub fn spawn_warmer(app: crate::AppHandle, store: Arc<crate::store::Store>) {
    if warming_disabled() {
        return;
    }
    // The previous run's window FIRST: a cold scan is ~8 s, and a page opened on
    // a box that just restarted must not be the one that pays it. The warmer
    // refreshes it behind any read that found it stale.
    restore(&app);
    let cache = app.clone();
    std::thread::spawn(move || {
        let app = cache;
        std::thread::sleep(std::time::Duration::from_secs(WARM_START_SECS));
        loop {
            let now = now_ms();
            let stale = held_window(now).map(|(_, stale)| stale).unwrap_or(true);
            let asked = REFRESH_WANTED.swap(false, std::sync::atomic::Ordering::Relaxed);
            if !stale && !asked {
                std::thread::sleep(std::time::Duration::from_secs(WARM_POLL_SECS));
                continue;
            }
            let catalog = crate::iptv_catalog::catalog(&app).ok();
            let mappings = store.station_mappings_list().unwrap_or_default();
            let lineup = followed_streams(&store, catalog.as_deref());
            let started = std::time::Instant::now();
            match rebuild(&mappings, catalog.as_deref(), &lineup, now) {
                Ok(window) => {
                    eprintln!(
                        "[upcoming] warmed the {MAX_DAYS}-day guide window in {} ms: {} title(s)",
                        started.elapsed().as_millis(),
                        window.titles.len()
                    );
                    save(&app, &window);
                }
                Err(e) => eprintln!("[upcoming] could not warm the guide window: {e}"),
            }
            std::thread::sleep(std::time::Duration::from_secs(WARM_POLL_SECS));
        }
    });
}

/// Scan the capture once and group it into the window's titles.
fn read_window(
    days: u32,
    mappings: &[StationMapping],
    catalog: Option<&Catalog>,
    lineup: &[String],
    now: i64,
) -> Result<Window, String> {
    let cutoff = now + i64::from(days) * 86_400_000;
    let path = crate::sd_epg::default_db_path();
    if !path.exists() {
        return Err(format!(
            "no Schedules Direct capture at {} — the guide has not been fetched yet",
            path.display()
        ));
    }
    let con = crate::sd_epg::open_read_only(&path)
        .map_err(|e| format!("open the guide capture: {e}"))?;

    // Station identity and the channels each station appears on, read ONCE.
    // The joins used to live in the airing query; `channels` has no index on
    // `station` alone, so that join probed the whole table for every schedule
    // row (bench 2026-11-07: seconds of the scan, for a 2 880-row table).
    let mut identities: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    {
        let mut stmt = con
            .prepare(
                "SELECT station, json_extract(details, '$.callsign'),
                        json_extract(details, '$.name')
                   FROM stations",
            )
            .map_err(|e| format!("prepare the station query: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    trim_opt(row.get(1)?),
                    trim_opt(row.get(2)?),
                ))
            })
            .map_err(|e| format!("read the stations: {e}"))?;
        for row in rows {
            let (station, callsign, name) = row.map_err(|e| format!("read a station: {e}"))?;
            identities.insert(station, (callsign, name));
        }
    }
    let mut placements: HashMap<String, Vec<(String, String)>> = HashMap::new();
    {
        let mut stmt = con
            .prepare("SELECT station, lineup, channum FROM channels")
            .map_err(|e| format!("prepare the channel query: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("read the channels: {e}"))?;
        for row in rows {
            let (station, lineup, channum) = row.map_err(|e| format!("read a channel: {e}"))?;
            placements
                .entry(station)
                .or_default()
                .push((lineup, channum));
        }
    }

    // Phase 1: the airings themselves, WITHOUT the programmes' detail blobs.
    // Joining those per airing is what made this scan take tens of seconds
    // (bench 2026-11-07): a month of four lineups repeats the same programme
    // text hundreds of thousands of times.
    //
    // The bounds are STRINGS in the capture's own `YYYY-MM-DD HH:MM:SS` UTC
    // shape — every one of its 1 089 771 rows is that shape, and the grabber
    // writes UTC wall time — so SQLite compares the column directly instead of
    // converting 1.09 M rows with `unixepoch`. A day of slack below `now`
    // keeps an airing that straddles it; the exact window is applied below,
    // where each row's duration is known.
    let mut stmt = con
        .prepare(
            "SELECT station, unixepoch(starttime) * 1000, duration, program
               FROM schedules
              WHERE starttime >= strftime('%Y-%m-%d %H:%M:%S', ?1 / 1000, 'unixepoch')
                AND starttime < strftime('%Y-%m-%d %H:%M:%S', ?2 / 1000, 'unixepoch')",
        )
        .map_err(|e| format!("prepare the upcoming query: {e}"))?;

    let mut seeds: Vec<AiringSeed> = Vec::new();
    {
        let rows = stmt
            .query_map(rusqlite::params![now - 86_400_000, cutoff], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| format!("read the upcoming query: {e}"))?;
        for row in rows {
            let (station, start_ms, duration, program) =
                row.map_err(|e| format!("read an upcoming row: {e}"))?;
            let end_ms = start_ms + duration.max(0) * 1000;
            if start_ms >= cutoff || end_ms <= now {
                continue;
            }
            let Some(placements) = placements.get(&station) else {
                continue;
            };
            let (callsign, station_name) = identities.get(&station).cloned().unwrap_or_default();
            for (lineup, channum) in placements {
                seeds.push(AiringSeed {
                    lineup: lineup.clone(),
                    callsign: callsign.clone(),
                    station_name: station_name.clone(),
                    vchannel: channum.clone(),
                    start_ms,
                    end_ms,
                    program_id: Some(program.clone()),
                });
            }
        }
    }
    drop(stmt);

    // Phase 2: one read per DISTINCT programme, parsed in Rust.
    let mut ids: Vec<String> = seeds
        .iter()
        .filter_map(|seed| seed.program_id.clone())
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    ids.sort();
    ids.dedup();
    let mut programs: HashMap<String, ProgramInfo> = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(PROGRAM_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!("SELECT program, details FROM programs WHERE program IN ({placeholders})");
        let mut stmt = con
            .prepare(&sql)
            .map_err(|e| format!("prepare the programme query: {e}"))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                let id: String = row.get(0)?;
                let details: Option<String> = row.get(1)?;
                Ok((id, parse_program(details.as_deref())))
            })
            .map_err(|e| format!("read the programmes: {e}"))?;
        for row in rows {
            let (id, info) = row.map_err(|e| format!("read a programme: {e}"))?;
            programs.insert(id, info);
        }
    }

    let rows: Vec<RawRow> = seeds
        .into_iter()
        .map(|seed| {
            let id = seed.program_id.as_deref().map(str::trim).filter(|id| !id.is_empty());
            let info = id
                .and_then(|id| programs.get(id))
                .cloned()
                .unwrap_or_else(|| ProgramInfo {
                    title: id.map(|id| format!("Program {id}")).unwrap_or_default(),
                    kind: "series".into(),
                    ..Default::default()
                });
            RawRow {
                lineup: seed.lineup,
                callsign: trim_opt(seed.callsign),
                station_name: trim_opt(seed.station_name),
                vchannel: seed.vchannel,
                start_ms: seed.start_ms,
                end_ms: seed.end_ms,
                program_id: id.map(str::to_string),
                title: info.title,
                description: info.description,
                genres: info.genres,
                kind: if info.kind.is_empty() {
                    "series".to_string()
                } else {
                    info.kind
                },
                rating: info.rating,
            }
        })
        .collect();

    // Capture depth: the newest airing the capture holds, so the page can say
    // "guide ends 12 Nov" instead of silently showing a short list.
    let capture_end_ms: Option<i64> = con
        .query_row(
            "SELECT MAX(unixepoch(starttime) + COALESCE(duration, 0)) * 1000 FROM schedules",
            [],
            |row| row.get::<_, Option<i64>>(0),
        )
        .ok()
        .flatten();

    let streams = Streams::with_lineup(mappings, catalog, lineup);
    let (titles, lineups) = build_titles(keep_on_lineup(rows, &streams), &streams);
    Ok(Window {
        built_ms: now,
        days,
        genres: genre_facets(&titles),
        ratings: rating_facets(&titles),
        text: index_titles(&titles),
        titles,
        lineups,
        capture_end_ms,
        slices: Mutex::new(HashMap::new()),
    })
}

fn trim_opt(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// The parts of `programs.details` this page needs, read from ONE parse.
fn parse_program(details: Option<&str>) -> ProgramInfo {
    let Some(value) = details.and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
    else {
        return ProgramInfo::default();
    };
    let title = value["titles"][0]["title120"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    let description = value["descriptions"]["description1000"][0]["description"]
        .as_str()
        .or_else(|| value["descriptions"]["description100"][0]["description"].as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let genres = clean_genres(
        value["genres"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|genre| genre.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
    );
    let entity_type = value["entityType"]
        .as_str()
        .or_else(|| value["program_type"].as_str());
    let kind = classify_kind(None, entity_type, &genres);
    let rating = value["contentRating"]
        .as_array()
        .and_then(|list| {
            list.iter()
                .find(|item| item["country"].as_str() == Some("USA"))
        })
        .and_then(|item| item["code"].as_str())
        .map(|code| code.trim().to_string())
        .filter(|code| !code.is_empty());
    ProgramInfo {
        title,
        description,
        genres,
        kind,
        rating,
    }
}

/// One index per distinct string, so the grouping compares `usize`s.
fn intern(map: &mut HashMap<String, usize>, value: &str) -> usize {
    if let Some(index) = map.get(value) {
        return *index;
    }
    let index = map.len();
    map.insert(value.to_string(), index);
    index
}

/// Drop the rows whose station is not on the user's lineup.
///
/// The capture carries every lineup the account holds, so most of a month is
/// channels this box can neither tune nor stream. An airing survives only when
/// the shell can resolve a URL for it — the same check that makes it
/// recordable — so the page lists what it can start and nothing else, and the
/// `lineups` it reports come from the rows that stayed.
fn keep_on_lineup(rows: Vec<RawRow>, streams: &Streams) -> Vec<RawRow> {
    rows.into_iter()
        .filter(|row| {
            let station_id = mint_station_id(row.callsign.as_deref(), &row.lineup, &row.vchannel);
            streams
                .resolve(&row.lineup, &station_id, row.station_name.as_deref())
                .is_some()
        })
        .collect()
}

/// Group raw rows into one tile per title, soonest airing first.
///
/// Strings are interned: a month of four lineups is a few hundred thousand
/// airings over a few thousand stations and titles, and comparing (and
/// cloning) those per row was a measurable share of the scan.
pub fn build_titles(rows: Vec<RawRow>, streams: &Streams) -> (Vec<UpcomingTitle>, Vec<String>) {
    let mut groups: HashMap<String, usize> = HashMap::new();
    let mut titles: Vec<UpcomingTitle> = Vec::new();
    let mut stations: HashMap<String, usize> = HashMap::new();
    let mut lineups: Vec<String> = Vec::new();
    let mut seen: HashSet<(usize, i64)> = HashSet::new();
    let mut resolved: HashMap<(usize, usize), Option<String>> = HashMap::new();

    for row in rows {
        let station_id = mint_station_id(row.callsign.as_deref(), &row.lineup, &row.vchannel);
        let station = intern(&mut stations, &station_id);
        // The same station is listed by two lineups; one airing is one airing,
        // whichever lineup named it first.
        if !seen.insert((station, row.start_ms)) {
            continue;
        }
        let lineup = match lineups.iter().position(|held| held == &row.lineup) {
            Some(index) => index,
            None => {
                lineups.push(row.lineup.clone());
                lineups.len() - 1
            }
        };
        let key = crate::iptv_epg::normalize_name(&row.title);
        if key.is_empty() {
            continue;
        }
        let index = match groups.get(key.as_str()) {
            Some(index) => *index,
            None => {
                let index = titles.len();
                titles.push(UpcomingTitle {
                    key: key.clone(),
                    title: row.title.clone(),
                    kind: row.kind.clone(),
                    genres: row.genres.clone(),
                    rating: None,
                    description: None,
                    program_id: None,
                    airings: Vec::new(),
                });
                groups.insert(key, index);
                index
            }
        };
        let stream = match resolved.get(&(station, lineup)) {
            Some(stream) => stream.clone(),
            None => {
                let stream =
                    streams.resolve(&row.lineup, &station_id, row.station_name.as_deref());
                resolved.insert((station, lineup), stream.clone());
                stream
            }
        };
        let airing = UpcomingAiring {
            station_id,
            channel_name: row
                .station_name
                .clone()
                .or_else(|| row.callsign.clone())
                .unwrap_or_else(|| row.vchannel.clone()),
            start_ms: row.start_ms,
            end_ms: row.end_ms,
            recordable: stream.is_some(),
            stream_url: stream,
        };
        let entry = &mut titles[index];
        if entry.rating.is_none() {
            entry.rating = row.rating.clone();
        }
        if entry.genres.is_empty() {
            entry.genres = row.genres.clone();
        }
        // Prefer the longest description, and the more specific program id
        // (the artwork sidecar keys on it).
        if let Some(desc) = &row.description {
            if entry.description.as_deref().map(str::len).unwrap_or(0) < desc.len() {
                entry.description = Some(desc.clone());
            }
        }
        if let Some(pid) = &row.program_id {
            if entry.program_id.is_none()
                || pid.len() > entry.program_id.as_deref().unwrap_or("").len()
            {
                entry.program_id = Some(pid.clone());
            }
        }
        entry.airings.push(airing);
    }

    for title in titles.iter_mut() {
        title.airings.sort_by_key(|a| a.start_ms);
        title.airings.truncate(MAX_AIRINGS);
        title.genres.sort();
        title.genres.dedup();
        if title.description.as_deref().map(str::len).unwrap_or(0) == 0 {
            title.description = None;
        }
    }
    titles.sort_by(|a, b| {
        let a_start = a.airings.first().map(|x| x.start_ms).unwrap_or(i64::MAX);
        let b_start = b.airings.first().map(|x| x.start_ms).unwrap_or(i64::MAX);
        a_start.cmp(&b_start).then_with(|| a.title.cmp(&b.title))
    });
    lineups.sort();
    (titles, lineups)
}

/// Narrow the window's titles. Case-insensitive; a query reads title, genres
/// and the description, because "vampire" is how someone looks for a film.
///
/// Borrowed on purpose: the answer is paged, and cloning every match (each
/// title carries up to `MAX_AIRINGS` airings) would clone the window on every
/// filter change.
/// Production reads the window's prebuilt text (`select_indexed`); this is the
/// same matcher for a caller holding bare titles, which today is the tests (and
/// the reason both paths are pinned against each other).
#[cfg_attr(not(test), allow(dead_code))]
pub fn select<'a>(titles: &'a [UpcomingTitle], filters: &Filters) -> Vec<&'a UpcomingTitle> {
    let wanted = Wanted::new(filters);
    titles
        .iter()
        .filter(|title| wanted.accepts(title, None))
        .collect()
}

/// `select`, reading the normalized text the window already built.
fn select_indexed<'a>(
    titles: &'a [UpcomingTitle],
    text: &[TitleText],
    filters: &Filters,
) -> Vec<&'a UpcomingTitle> {
    let wanted = Wanted::new(filters);
    titles
        .iter()
        .enumerate()
        .filter(|(i, title)| wanted.accepts(title, text.get(*i)))
        .map(|(_, title)| title)
        .collect()
}

/// The filters, normalized once per request.
struct Wanted {
    kind: String,
    genre: String,
    rating: String,
    query: String,
}

impl Wanted {
    fn new(filters: &Filters) -> Self {
        Wanted {
            kind: filters.kind.as_deref().unwrap_or("").trim().to_ascii_lowercase(),
            genre: filters.genre.as_deref().unwrap_or("").trim().to_ascii_lowercase(),
            rating: rating_key(filters.rating.as_deref().unwrap_or("")),
            query: normalize_query(filters.query.as_deref().unwrap_or("")),
        }
    }

    /// `text` is the title's prebuilt searchable copy; `None` builds it here,
    /// which is what a caller with no window pays (the tests, and any future
    /// caller that reads titles from somewhere else).
    fn accepts(&self, title: &UpcomingTitle, text: Option<&TitleText>) -> bool {
        if self.kind != "" && self.kind != "all" && title.kind != self.kind {
            return false;
        }
        if !self.genre.is_empty() {
            let hit = match text {
                Some(text) => text.genre_keys.iter().any(|g| *g == self.genre),
                None => title
                    .genres
                    .iter()
                    .any(|g| g.trim().to_ascii_lowercase() == self.genre),
            };
            if !hit {
                return false;
            }
        }
        // Compared with punctuation stripped, because the capture carries both
        // spellings (`TV14` beside `TV-14`), and a filter that matched only one
        // of them would silently hide half its titles.
        if !self.rating.is_empty()
            && rating_key(title.rating.as_deref().unwrap_or("")) != self.rating
        {
            return false;
        }
        if self.query.is_empty() {
            return true;
        }
        match text {
            Some(text) => text.mentions(&self.query),
            None => {
                normalize_query(&title.title).contains(&self.query)
                    || title
                        .genres
                        .iter()
                        .any(|g| normalize_query(g).contains(&self.query))
                    || normalize_query(title.description.as_deref().unwrap_or(""))
                        .contains(&self.query)
            }
        }
    }
}

/// The facets a request is answered with.
///
/// The window counts its own once, over every title it holds; a request that
/// narrows by KIND recounts over the titles that kind reaches. Without that the
/// lists were the whole window's — a series-only genre ("Soap") sat in the
/// Movies picker and answered "nothing matches this window" the moment it was
/// chosen, which reads as an empty guide rather than a wrong filter. Nothing
/// else narrows them: a genre filter cannot hide the other genres, or the only
/// genre on offer would be the one already selected.
fn facets_scoped(
    titles: &[UpcomingTitle],
    kind: Option<&str>,
    cached_genres: &[UpcomingFacet],
    cached_ratings: &[UpcomingFacet],
) -> (Vec<UpcomingFacet>, Vec<UpcomingFacet>) {
    let kind = kind.unwrap_or("").trim().to_ascii_lowercase();
    if kind.is_empty() || kind == "all" {
        return (cached_genres.to_vec(), cached_ratings.to_vec());
    }
    let scoped: Vec<&UpcomingTitle> = titles
        .iter()
        .filter(|title| title.kind == kind)
        .collect();
    (genre_facets_of(&scoped), rating_facets_of(&scoped))
}

/// Genres, busiest first, ties alphabetical.
pub fn genre_facets(titles: &[UpcomingTitle]) -> Vec<UpcomingFacet> {
    genre_facets_of(&titles.iter().collect::<Vec<_>>())
}

/// The counting body, over REFERENCES: the scoped path filters to one kind
/// first, and cloning titles there would clone every airing behind them.
fn genre_facets_of(titles: &[&UpcomingTitle]) -> Vec<UpcomingFacet> {
    let mut counts: HashMap<String, (String, usize)> = HashMap::new();
    for title in titles {
        for genre in &title.genres {
            let key = genre.trim().to_ascii_lowercase();
            if key.is_empty() {
                continue;
            }
            let entry = counts
                .entry(key)
                .or_insert_with(|| (genre.trim().to_string(), 0));
            entry.1 += 1;
        }
    }
    let mut facets: Vec<UpcomingFacet> = counts
        .into_values()
        .map(|(label, count)| UpcomingFacet { label, count })
        .collect();
    facets.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.label.cmp(&b.label)));
    facets
}

/// TV/film ratings, mildest first — a TV14 filter should not lead with R.
///
/// Schedules Direct's codes come BOTH ways in this capture (`TV14` beside
/// `TV-14`, `TVG` beside `TV-G`), so the rank compares the letters and digits
/// with the punctuation removed; the label shown is whatever the guide says.
const RATING_ORDER: [&str; 13] = [
    "tvy", "tvy7", "tvg", "g", "pg", "tvpg", "pg13", "tv14", "r", "tvma", "nc17", "nr", "unrated",
];

fn rating_key(rating: &str) -> String {
    rating
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

pub fn rating_rank(rating: &str) -> usize {
    let key = rating_key(rating);
    RATING_ORDER
        .iter()
        .position(|value| *value == key)
        .unwrap_or(RATING_ORDER.len())
}

pub fn rating_facets(titles: &[UpcomingTitle]) -> Vec<UpcomingFacet> {
    rating_facets_of(&titles.iter().collect::<Vec<_>>())
}

fn rating_facets_of(titles: &[&UpcomingTitle]) -> Vec<UpcomingFacet> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for title in titles {
        let Some(rating) = title.rating.as_deref().map(str::trim).filter(|r| !r.is_empty()) else {
            continue;
        };
        *counts.entry(rating.to_string()).or_insert(0) += 1;
    }
    let mut facets: Vec<UpcomingFacet> = counts
        .into_iter()
        .map(|(label, count)| UpcomingFacet { label, count })
        .collect();
    facets.sort_by(|a, b| {
        rating_rank(&a.label)
            .cmp(&rating_rank(&b.label))
            .then_with(|| a.label.cmp(&b.label))
    });
    facets
}

/// Lowercase, letters/digits separated by single spaces.
fn normalize_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut space = false;
    for ch in raw.trim().to_lowercase().chars() {
        if ch.is_alphanumeric() {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.push(ch);
        } else {
            space = true;
        }
    }
    out
}

/// `movie` vs `series`, from the three facts SD gives us.
pub fn classify_kind(
    program_id: Option<&str>,
    entity_type: Option<&str>,
    genres: &[String],
) -> String {
    if program_id
        .map(|p| p.trim().to_ascii_uppercase().starts_with("MV"))
        .unwrap_or(false)
    {
        return "movie".into();
    }
    let entity = entity_type.unwrap_or("").trim().to_ascii_lowercase();
    if matches!(entity.as_str(), "movie" | "film" | "feature") {
        return "movie".into();
    }
    if genres
        .iter()
        .any(|g| matches!(g.trim().to_ascii_lowercase().as_str(), "movie" | "film" | "cinema"))
    {
        return "movie".into();
    }
    "series".into()
}

/// Keep real genres: trim, drop blanks, and drop the movie marker (the KIND
/// already says that).
pub fn clean_genres(raw: Vec<String>) -> Vec<String> {
    raw.into_iter()
        .map(|genre| genre.trim().to_string())
        .filter(|genre| !genre.is_empty())
        .filter(|genre| {
            !matches!(
                genre.to_ascii_lowercase().as_str(),
                "movie" | "film" | "cinema"
            )
        })
        .collect()
}

/// Split a comma-joined genre list (the test/legacy shape).
pub fn split_genres(raw: Option<&str>) -> Vec<String> {
    clean_genres(raw.unwrap_or("").split(',').map(str::to_string).collect())
}

/// Our minted station id, the shape the guide and the DVR speak.
pub fn mint_station_id(callsign: Option<&str>, lineup: &str, vchannel: &str) -> String {
    let country = crate::iptv_epg::lineup_country(lineup).unwrap_or("us");
    match callsign.map(str::trim).filter(|c| !c.is_empty()) {
        Some(callsign) => format!(
            "{}.{}@SD",
            callsign.to_ascii_uppercase(),
            country.to_ascii_lowercase()
        ),
        // A station with no callsign is still an identity: the virtual channel
        // is unique within the lineup.
        None => format!(
            "CH{}.{}@SD",
            vchannel.replace('.', "_"),
            country.to_ascii_lowercase()
        ),
    }
}

/// Which airings have a URL the shell can record from.
pub struct Streams {
    /// `station_id` (lowercased) → the mapping's tuner URL.
    ota: HashMap<String, String>,
    /// (country, normalized name) → the catalog stream, when unambiguous.
    catalog: HashMap<(String, String), Option<String>>,
    /// The catalog streams the profiles follow (see `followed_streams`).
    followed: HashSet<String>,
}

impl Streams {
    pub fn new(mappings: &[StationMapping], catalog: Option<&Catalog>) -> Self {
        Self::with_lineup(mappings, catalog, &[])
    }

    /// `followed` is the streams of the stations the profiles star. A streaming
    /// airing is on the lineup only when its resolved URL is one of them; an
    /// EMPTY list means "no lineup to narrow by" and leaves streaming
    /// unrestricted, so a profile with no stars still gets a useful page.
    pub fn with_lineup(
        mappings: &[StationMapping],
        catalog: Option<&Catalog>,
        followed: &[String],
    ) -> Self {
        let mut ota = HashMap::new();
        for mapping in mappings {
            let Some(url) = crate::auto_record::broadcast_url(&mapping.channel_url) else {
                continue;
            };
            ota.entry(mapping.station_id.trim().to_ascii_lowercase())
                .or_insert(url);
        }
        let mut catalog_index: HashMap<(String, String), Option<String>> = HashMap::new();
        if let Some(catalog) = catalog {
            for station in catalog.rows() {
                let Some(stream) = station.streams.iter().find(|s| !s.trim().is_empty()) else {
                    continue;
                };
                let country = station.country.trim().to_ascii_uppercase();
                for key in name_keys(&station.name) {
                    let slot = catalog_index
                        .entry((country.clone(), key))
                        .or_insert_with(|| Some(stream.clone()));
                    // Two stations sharing a name is not a match: a button
                    // that records the wrong channel is worse than none.
                    if slot.as_deref() != Some(stream.as_str()) {
                        *slot = None;
                    }
                }
            }
        }
        Self {
            ota,
            catalog: catalog_index,
            followed: followed
                .iter()
                .map(|url| url.trim().to_string())
                .filter(|url| !url.is_empty())
                .collect(),
        }
    }

    pub fn resolve(
        &self,
        lineup: &str,
        station_id: &str,
        station_name: Option<&str>,
    ) -> Option<String> {
        let lower = station_id.trim().to_ascii_lowercase();
        if let Some(url) = self.ota.get(&lower) {
            return Some(url.clone());
        }
        if lineup.to_ascii_uppercase().contains("OTA") {
            return None;
        }
        let country = crate::iptv_epg::lineup_country(lineup)
            .unwrap_or("us")
            .to_ascii_uppercase();
        let name = station_name?;
        for key in name_keys(name) {
            if let Some(Some(url)) = self.catalog.get(&(country.clone(), key)) {
                // A stream nobody follows is not on this box's lineup: the page
                // lists the channels the user set up, not the whole catalog.
                if self.followed.is_empty() || self.followed.contains(url) {
                    return Some(url.clone());
                }
            }
        }
        None
    }
}

/// Every spelling a catalog row might use for a broadcast display name.
fn name_keys(name: &str) -> Vec<String> {
    let mut keys = Vec::new();
    for candidate in crate::iptv_epg::name_candidates(name) {
        let normalized = crate::iptv_epg::normalize_name(&candidate);
        if normalized.len() >= 3 && !keys.contains(&normalized) {
            keys.push(normalized);
        }
        if let Some(stripped) = crate::iptv_epg::without_qualifier(&candidate) {
            let normalized = crate::iptv_epg::normalize_name(&stripped);
            if normalized.len() >= 3 && !keys.contains(&normalized) {
                keys.push(normalized);
            }
        }
    }
    keys
}

/// The catalog streams the profiles actually follow.
///
/// A star is per profile, so every profile's `iptv` favourites are read: a
/// household whose TV profile is not the active one still sees its channels.
/// A broadcast mint (`KNXVDT.us@SD`) is not a catalog stream — those airings
/// join the lineup through a saved STATION MAPPING — and a star the bundled
/// snapshot no longer lists contributes nothing rather than a guessed URL.
pub fn followed_streams(store: &crate::store::Store, catalog: Option<&Catalog>) -> Vec<String> {
    let Some(catalog) = catalog else {
        return Vec::new();
    };
    let mut profile_ids: Vec<i64> = match store.profiles_list() {
        Ok(profiles) => profiles.into_iter().map(|profile| profile.id).collect(),
        Err(error) => {
            eprintln!("[upcoming] cannot list profiles ({error}); reading the default profile");
            Vec::new()
        }
    };
    if profile_ids.is_empty() {
        profile_ids.push(crate::store::DEFAULT_PROFILE_ID);
    }
    let mut streams: Vec<String> = Vec::new();
    for profile_id in profile_ids {
        let rows = match store.favorites_list(profile_id, "iptv") {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("[upcoming] profile {profile_id}: cannot read favorites: {error}");
                continue;
            }
        };
        for row in rows {
            let id = row.station_id.trim();
            if id.is_empty() || crate::sd_epg::is_sd_station_id(id) {
                continue;
            }
            let Some(station) = catalog.station_for(id) else {
                continue;
            };
            let Some(stream) = station
                .streams
                .iter()
                .map(|s| s.trim())
                .find(|s| !s.is_empty())
            else {
                continue;
            };
            if !streams.iter().any(|held| held == stream) {
                streams.push(stream.to_string());
            }
        }
    }
    streams
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(title: &str, channel: &str, start_ms: i64, kind: &str) -> RawRow {
        RawRow {
            lineup: "USA-OTA-85345".into(),
            callsign: Some(channel.into()),
            station_name: Some(channel.into()),
            vchannel: "5.1".into(),
            start_ms,
            end_ms: start_ms + 7_200_000,
            program_id: Some("MV0001".into()),
            title: title.into(),
            description: None,
            genres: Vec::new(),
            kind: kind.into(),
            rating: None,
        }
    }

    fn streams() -> Streams {
        Streams {
            ota: HashMap::new(),
            catalog: HashMap::new(),
            followed: HashSet::new(),
        }
    }

    /// A streams table whose catalog knows two named streaming stations, one of
    /// which the profile follows, plus one saved OTA mapping.
    fn lineup_streams(followed: &[&str]) -> Streams {
        let country = crate::iptv_epg::lineup_country("USA-AMZPV-X")
            .unwrap_or("us")
            .to_ascii_uppercase();
        let mut catalog: HashMap<(String, String), Option<String>> = HashMap::new();
        for (name, url) in [
            ("Cinemax Hits", "https://stream.example/cinemax.m3u8"),
            ("Other Channel", "https://stream.example/other.m3u8"),
        ] {
            for key in name_keys(name) {
                catalog.insert((country.clone(), key), Some(url.to_string()));
            }
        }
        let mut ota = HashMap::new();
        ota.insert("kpnx.us@sd".to_string(), "atsc://rf=18;program=3".to_string());
        Streams {
            ota,
            catalog,
            followed: followed.iter().map(|url| url.to_string()).collect(),
        }
    }

    fn streaming_row(title: &str, callsign: &str, name: &str, start_ms: i64) -> RawRow {
        RawRow {
            lineup: "USA-AMZPV-X".into(),
            callsign: Some(callsign.into()),
            station_name: Some(name.into()),
            ..row(title, callsign, start_ms, "movie")
        }
    }

    #[test]
    fn a_cached_window_from_another_build_is_not_read() {
        // The file on disk outlives a deploy; the window's contents can change
        // between builds, so only this build's own shape is trusted.
        assert!(cached_shape_ok(CACHE_SHAPE));
        assert!(!cached_shape_ok(0));
        assert!(!cached_shape_ok(CACHE_SHAPE + 1));
    }

    #[test]
    fn only_the_stations_on_the_lineup_are_read() {
        let streams = lineup_streams(&["https://stream.example/cinemax.m3u8"]);
        let rows = vec![
            // A streaming station the profile follows: on the lineup.
            streaming_row("Dune", "CINEHHD", "Cinemax Hits", 1_000),
            // A streaming station it does not follow (the Amazon lineup lists
            // thousands of these): not on the lineup, whatever the catalog knows.
            streaming_row("Bull", "OTHER", "Other Channel", 2_000),
            // A broadcast channel with a saved mapping: on the antenna lineup.
            row("News", "KPNX", 3_000, "series"),
            // A broadcast channel nothing mapped: no tuner can start it.
            row("Ad", "KABC", 4_000, "series"),
        ];
        let kept: Vec<String> = keep_on_lineup(rows, &streams)
            .into_iter()
            .map(|row| row.title)
            .collect();
        assert_eq!(kept, vec!["Dune".to_string(), "News".to_string()]);

        // The reported guide source is the lineups that SURVIVED, so the page
        // cannot name a lineup that contributed no airing.
        let (titles, lineups) = build_titles(
            keep_on_lineup(
                vec![
                    streaming_row("Dune", "CINEHHD", "Cinemax Hits", 1_000),
                    streaming_row("Bull", "OTHER", "Other Channel", 2_000),
                ],
                &streams,
            ),
            &streams,
        );
        assert_eq!(titles.len(), 1);
        assert_eq!(titles[0].airings.len(), 1);
        assert!(titles[0].airings[0].recordable);
        assert_eq!(lineups, vec!["USA-AMZPV-X".to_string()]);
    }

    #[test]
    fn a_profile_that_follows_nothing_keeps_streaming_unrestricted() {
        // No stars at all: there is no lineup to narrow by, so the catalog's
        // answer stands (and an OTA channel still needs a mapping).
        let streams = lineup_streams(&[]);
        let kept: Vec<String> = keep_on_lineup(
            vec![streaming_row("Dune", "CINEHHD", "Cinemax Hits", 1_000)],
            &streams,
        )
        .into_iter()
        .map(|row| row.title)
        .collect();
        assert_eq!(kept, vec!["Dune".to_string()]);
    }

    #[test]
    fn movie_kind_comes_from_the_program_id_entity_type_or_genre() {
        assert_eq!(classify_kind(Some("MV001234"), None, &[]), "movie");
        assert_eq!(classify_kind(Some("EP001234"), Some("movie"), &[]), "movie");
        assert_eq!(
            classify_kind(
                Some("EP001234"),
                Some("episode"),
                &["Action".into(), "Movie".into()]
            ),
            "movie"
        );
        assert_eq!(
            classify_kind(Some("EP001234"), Some("episode"), &["Action".into()]),
            "series"
        );
        assert_eq!(classify_kind(None, None, &[]), "series");
    }

    #[test]
    fn one_programme_parse_reads_title_genres_kind_and_rating() {
        let details = r#"{
            "titles": [{"title120": "Dune"}],
            "descriptions": {"description1000": [{"description": "Paul Atreides rises."}]},
            "genres": ["Action", "Adventure", "Movie"],
            "entityType": "movie",
            "contentRating": [
                {"code": "TV-14", "country": "CAN"},
                {"code": "PG-13", "country": "USA"}
            ]
        }"#;
        let info = parse_program(Some(details));
        assert_eq!(info.title, "Dune");
        assert_eq!(info.description.as_deref(), Some("Paul Atreides rises."));
        assert_eq!(info.genres, vec!["Action".to_string(), "Adventure".to_string()]);
        assert_eq!(info.kind, "movie");
        assert_eq!(info.rating.as_deref(), Some("PG-13"));
        // No details at all is an empty programme, never a panic.
        assert!(parse_program(None).title.is_empty());
        assert!(parse_program(Some("not json")).genres.is_empty());
    }

    #[test]
    fn sd_ratings_rank_readably_whether_or_not_they_carry_a_hyphen() {
        assert!(rating_rank("TVPG") < rating_rank("TV14"));
        assert_eq!(rating_rank("tv-14"), rating_rank("TV14"));
        assert!(rating_rank("TVG") < rating_rank("PG"));
        assert!(rating_rank("R") < rating_rank("SOMETHING-ELSE"));
    }

    #[test]
    fn a_title_is_one_tile_with_its_airings_in_order() {
        let rows = vec![
            row("Dune", "KPNX", 2_000, "movie"),
            row("Dune", "KNXV", 1_000, "movie"),
            row("Bull", "KPNX", 3_000, "series"),
        ];
        let (titles, _) = build_titles(rows, &streams());
        assert_eq!(titles.len(), 2);
        // Soonest airing first, and both Dune airings live on its one tile.
        assert_eq!(titles[0].title, "Dune");
        assert_eq!(titles[0].airings.len(), 2);
        assert_eq!(titles[0].airings[0].start_ms, 1_000);
        assert_eq!(titles[0].kind, "movie");
        assert_eq!(titles[1].title, "Bull");
    }

    #[test]
    fn the_same_airing_named_by_two_lineups_is_one_airing() {
        let a = row("Dune", "KPNX", 5_000, "movie");
        let mut b = a.clone();
        b.lineup = "USA-AMZPV-X".into();
        let (titles, _) = build_titles(vec![a, b], &streams());
        assert_eq!(titles.len(), 1);
        assert_eq!(titles[0].airings.len(), 1);
    }

    #[test]
    fn a_kind_filter_narrows_titles() {
        let rows = vec![
            row("Dune", "KPNX", 1_000, "movie"),
            row("Bull", "KPNX", 2_000, "series"),
        ];
        let (titles, _) = build_titles(rows, &streams());
        let matched = select(
            &titles,
            &Filters {
                kind: Some("series".into()),
                ..Default::default()
            },
        );
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].title, "Bull");
    }

    #[test]
    fn genre_rating_and_text_filters_all_apply() {
        let rows = vec![
            RawRow {
                genres: vec!["Action".into(), "Adventure".into()],
                rating: Some("PG-13".into()),
                description: Some("A vampire counts his debts".into()),
                ..row("Dune", "KPNX", 1_000, "movie")
            },
            RawRow {
                genres: vec!["Drama".into()],
                rating: Some("TV-14".into()),
                ..row("Bull", "KPNX", 2_000, "series")
            },
        ];
        let (titles, _) = build_titles(rows, &streams());
        let by_genre = select(
            &titles,
            &Filters {
                genre: Some("action".into()),
                ..Default::default()
            },
        );
        assert_eq!(by_genre.len(), 1);
        // `TV-14` in the filter against `TV-14` in the window, and `TV14`
        // against `TV-14`: both spellings are one rating.
        let by_rating = select(
            &titles,
            &Filters {
                rating: Some("TV-14".into()),
                ..Default::default()
            },
        );
        assert_eq!(by_rating.len(), 1);
        assert_eq!(by_rating[0].title, "Bull");
        let hyphenless = select(
            &titles,
            &Filters {
                rating: Some("tv14".into()),
                ..Default::default()
            },
        );
        assert_eq!(hyphenless.len(), 1);
        let by_text = select(
            &titles,
            &Filters {
                query: Some("VAMPIRE".into()),
                ..Default::default()
            },
        );
        assert_eq!(by_text[0].title, "Dune");
        assert_eq!(select(&titles, &Filters::default()).len(), 2);
    }

    #[test]
    fn facets_count_the_whole_window_and_order_readably() {
        let rows = vec![
            RawRow {
                genres: vec!["Action".into()],
                rating: Some("R".into()),
                ..row("Dune", "KPNX", 1_000, "movie")
            },
            RawRow {
                genres: vec!["Action".into(), "Drama".into()],
                rating: Some("TV14".into()),
                ..row("Bull", "KPNX", 2_000, "series")
            },
        ];
        let (titles, _) = build_titles(rows, &streams());
        let genres = genre_facets(&titles);
        assert_eq!(genres[0].label, "Action");
        assert_eq!(genres[0].count, 2);
        let ratings = rating_facets(&titles);
        assert_eq!(
            ratings.iter().map(|f| f.label.as_str()).collect::<Vec<_>>(),
            vec!["TV14", "R"]
        );
    }

    #[test]
    fn the_genre_and_rating_lists_are_scoped_to_the_kind_being_browsed() {
        let rows = vec![
            RawRow {
                genres: vec!["Action".into(), "Drama".into()],
                rating: Some("R".into()),
                ..row("Dune", "KPNX", 1_000, "movie")
            },
            RawRow {
                genres: vec!["Drama".into(), "Soap".into()],
                rating: Some("TV14".into()),
                ..row("General Hospital", "KPNX", 2_000, "series")
            },
        ];
        let (titles, _) = build_titles(rows, &streams());
        let all_genres = genre_facets(&titles);
        let all_ratings = rating_facets(&titles);
        let labels = |facets: &[UpcomingFacet]| {
            facets
                .iter()
                .map(|facet| facet.label.clone())
                .collect::<Vec<_>>()
        };

        // Nothing narrowed: the window's own count, which is what "Everything"
        // offers — including the series-only genre.
        let (genres, ratings) = facets_scoped(&titles, Some("all"), &all_genres, &all_ratings);
        assert!(labels(&genres).contains(&"Soap".to_string()));
        assert!(labels(&ratings).contains(&"TV14".to_string()));

        // Movies carry Action and Drama, never the soap genre, and never a
        // rating no movie in the window has.
        let (movies, movie_ratings) = facets_scoped(&titles, Some("movie"), &all_genres, &all_ratings);
        assert_eq!(labels(&movies), vec!["Action".to_string(), "Drama".to_string()]);
        assert_eq!(labels(&movie_ratings), vec!["R".to_string()]);

        // Series are the other half: no Action (no series carries it), and the
        // list is ordered by its own counts.
        let (series, series_ratings) = facets_scoped(&titles, Some("series"), &all_genres, &all_ratings);
        assert_eq!(labels(&series), vec!["Drama".to_string(), "Soap".to_string()]);
        assert_eq!(labels(&series_ratings), vec!["TV14".to_string()]);
    }

    #[test]
    fn genres_are_split_readably_and_the_movie_marker_is_not_a_genre() {
        assert_eq!(
            split_genres(Some("Action, Adventure, Movie")),
            vec!["Action".to_string(), "Adventure".to_string()]
        );
        assert!(split_genres(None).is_empty());
    }

    #[test]
    fn a_station_is_the_same_station_in_either_namespace() {
        assert_eq!(station_base("IONPlus.us"), station_base("IONPLUS.us@SD"));
        assert_eq!(station_base("IONPLUS.us@SD"), "ionplus.us");
        assert_eq!(station_base("BBCEarth.uk@Canada"), "bbcearth.uk");
        assert_eq!(station_base("  "), "");
        // Different stations stay different: the base is not a brand guess.
        assert_ne!(station_base("IONPlus.us"), station_base("IONTV.us"));
    }

    #[test]
    fn a_station_with_no_callsign_still_gets_an_identity() {
        assert_eq!(
            mint_station_id(None, "USA-OTA-85345", "15.3"),
            "CH15_3.us@SD"
        );
        assert_eq!(
            mint_station_id(Some("kfph-cd"), "USA-OTA-85345", "33.1"),
            "KFPH-CD.us@SD"
        );
    }

    /// A page used to repeat, per airing, the station's name, its stream URL
    /// and whether it resolves — three facts about the STATION (measured on
    /// the bench page: 138 KB of names, 132 KB of URLs, 37 KB of flags over
    /// 7 717 airings). They are sent once now, and the airing is `[index, start
    /// delta seconds, duration seconds]` against the page's `time_base_sec`.
    #[test]
    fn a_page_sends_each_station_once_and_its_airings_as_indexes() {
        let rows = vec![
            row("Dune", "KPNX", 1_000, "movie"),
            row("Dune", "KNXV", 2_000, "movie"),
            row("Bull", "KPNX", 3_000, "series"),
        ];
        let (titles, _) = build_titles(rows, &streams());
        let base_sec = 1;
        let (page, stations) = wire_page(titles, base_sec);
        let json = serde_json::to_string(&page).unwrap();
        for gone in [
            "\"callsign\"",
            "\"vchannel\"",
            "\"lineup\"",
            "\"ota\"",
            "\"stationId\"",
            "\"channelName\"",
            "\"recordable\"",
            "\"streamUrl\"",
            "\"startMs\"",
            "\"endMs\"",
        ] {
            assert!(!json.contains(gone), "{gone} is still on the wire: {json}");
        }
        // Dune airs on two stations, Bull on one of them: the table holds each
        // once, and every airing points at its row.
        assert_eq!(stations.len(), 2);
        assert_eq!(page[0].title, "Dune");
        assert_eq!(page[0].airings.len(), 2);
        assert_eq!(page[1].airings.len(), 1);
        // `[station, start delta seconds, duration seconds]`: the delta is from
        // the page's base, so 1 000 ms at base 1 s is zero seconds on the wire.
        assert_eq!(page[0].airings[0][1], 0);
        assert_eq!(page[0].airings[1][1], 1);
        let used: Vec<&str> = page[0]
            .airings
            .iter()
            .map(|airing| stations[airing[0] as usize].0.as_str())
            .collect();
        assert!(used.iter().all(|id| !id.is_empty()), "{used:?}");
        assert_ne!(used[0], used[1]);
        // The station table carries what the airing used to repeat.
        assert!(
            stations.iter().all(|s| !s.1.is_empty()),
            "{stations:?}"
        );
    }

    /// A restart restores the window from a file, so what was saved has to come
    /// back: the titles, their airings and the instant the window was built (the
    /// TTL and every slice cutoff are anchored to it).
    #[test]
    fn the_cached_window_round_trips_through_gzip() {
        let rows = vec![
            row("Dune", "KPNX", 1_000, "movie"),
            row("Bull", "KPNX", 2_000, "series"),
        ];
        let (titles, _) = build_titles(rows, &streams());
        let cached = CachedWindow {
            shape: CACHE_SHAPE,
            built_ms: 1_700_000_000_000,
            days: MAX_DAYS,
            titles,
            genres: Vec::new(),
            ratings: Vec::new(),
            lineups: vec!["USA-OTA-85345".into()],
            capture_end_ms: Some(1_800_000_000_000),
        };
        let mut bytes: Vec<u8> = Vec::new();
        {
            let mut gz = flate2::write::GzEncoder::new(&mut bytes, flate2::Compression::fast());
            serde_json::to_writer(&mut gz, &cached).unwrap();
            gz.finish().unwrap();
        }
        let back: CachedWindow =
            serde_json::from_reader(flate2::read::GzDecoder::new(&bytes[..])).unwrap();
        assert_eq!(back.titles.len(), cached.titles.len());
        assert_eq!(back.titles[0].title, "Dune");
        assert_eq!(back.titles[1].airings.len(), 1);
        assert_eq!(back.built_ms, cached.built_ms);
        assert_eq!(back.shape, CACHE_SHAPE);
        assert_eq!(back.days, MAX_DAYS);
        assert_eq!(back.capture_end_ms, cached.capture_end_ms);
        // `text` is not stored: the restore rebuilds it from the titles.
        assert_eq!(index_titles(&back.titles).len(), back.titles.len());
    }

    /// The wire's times are seconds, so the page has to get the same stamps
    /// back: a booking's `station:start:start` id is built from them, and a
    /// shifted start is a duplicate row the store would happily accept.
    #[test]
    fn the_wire_times_round_trip_through_the_page_base() {
        let base_sec = 1_700_000_000;
        let start_ms = (base_sec + 3_600) * 1000;
        let end_ms = start_ms + 1_800 * 1000;
        let titles = vec![UpcomingTitle {
            key: "dune".into(),
            title: "Dune".into(),
            kind: "movie".into(),
            genres: vec![],
            rating: None,
            description: None,
            program_id: None,
            airings: vec![UpcomingAiring {
                station_id: "KPNX.us@SD".into(),
                channel_name: "KPNX".into(),
                start_ms,
                end_ms,
                recordable: true,
                stream_url: Some("atsc://rf=18;program=3".into()),
            }],
        }];
        let (page, stations) = wire_page(titles, base_sec);
        let [slot, delta, duration] = page[0].airings[0];
        assert_eq!(stations[slot as usize].0, "KPNX.us@SD");
        assert_eq!(delta, 3_600, "a delta, not an epoch stamp: {delta}");
        assert_eq!((base_sec + delta) * 1000, start_ms);
        assert_eq!((base_sec + delta + duration) * 1000, end_ms);
        // `recordable` is not sent: it is the URL's presence.
        assert!(stations[slot as usize].2.is_some());
    }

    /// The indexed path must answer exactly what the plain one does: it is
    /// `select` reading text that was normalized when the window was built, so
    /// a filter that only agreed with one of them would be a silent regression.
    #[test]
    fn the_indexed_filter_answers_what_the_plain_one_does() {
        let rows = vec![
            row("Dune", "KPNX", 1_000, "movie"),
            row("Bull", "KPNX", 2_000, "series"),
        ];
        let (titles, _) = build_titles(rows, &streams());
        let text = index_titles(&titles);
        for filters in [
            Filters::default(),
            Filters {
                kind: Some("series".into()),
                ..Filters::default()
            },
            Filters {
                kind: Some("all".into()),
                ..Filters::default()
            },
            Filters {
                genre: Some("action".into()),
                ..Filters::default()
            },
            Filters {
                rating: Some("tv-14".into()),
                ..Filters::default()
            },
            Filters {
                query: Some("VAMPIRE".into()),
                ..Filters::default()
            },
            Filters {
                query: Some("nothing here".into()),
                ..Filters::default()
            },
        ] {
            let plain: Vec<String> = select(&titles, &filters)
                .iter()
                .map(|title| title.key.clone())
                .collect();
            let indexed: Vec<String> = select_indexed(&titles, &text, &filters)
                .iter()
                .map(|title| title.key.clone())
                .collect();
            assert_eq!(plain, indexed, "filters {filters:?}");
        }
    }

    fn window_at(titles: Vec<UpcomingTitle>) -> Window {
        Window {
            built_ms: 1_000_000,
            days: MAX_DAYS,
            genres: genre_facets(&titles),
            ratings: rating_facets(&titles),
            text: index_titles(&titles),
            titles,
            lineups: vec!["USA-OTA-85345".into()],
            capture_end_ms: None,
            slices: Mutex::new(HashMap::new()),
        }
    }

    #[test]
    fn a_narrow_window_is_sliced_once_and_reused() {
        let day = 86_400_000i64;
        let rows = vec![
            // One tile with a near and a far airing: the 7-day slice keeps only
            // the near one.
            row("Dune", "KPNX", 1_000_000 + 3 * day, "movie"),
            row("Dune", "KPNX", 1_000_000 + 20 * day, "movie"),
            // Nothing inside 7 days, so it drops out of that slice entirely.
            row("Bull", "KPNX", 1_000_000 + 12 * day, "series"),
        ];
        let (titles, _) = build_titles(rows, &streams());
        let window = window_at(titles);

        let week = slice_for(&window, 7);
        assert_eq!(week.titles.len(), 1);
        assert_eq!(week.titles[0].title, "Dune");
        assert_eq!(week.titles[0].airings.len(), 1);
        // A filter change asks the same narrower window again, and must not pay
        // the whole-window clone a second time.
        assert!(Arc::ptr_eq(&week, &slice_for(&window, 7)));

        // A wider slice keeps both titles, and all of Dune's airings.
        let month = slice_for(&window, MAX_DAYS);
        assert_eq!(month.titles.len(), 2);
        let dune = month
            .titles
            .iter()
            .find(|title| title.title == "Dune")
            .expect("Dune is in the wider slice");
        assert_eq!(dune.airings.len(), 2);
    }

    /// What a page request used to pay against what it pays now, over a window
    /// with the real shape (thousands of titles, a dozen airings each):
    /// `cargo test --lib upcoming_guide::tests::slice_cost_probe -- --ignored --nocapture`.
    /// The slice used to be rebuilt — whole-window clone plus facet recount —
    /// on EVERY filter change and every page.
    #[test]
    #[ignore]
    fn slice_cost_probe() {
        let day = 86_400_000i64;
        let mut rows = Vec::new();
        for title in 0..5_000i64 {
            for airing in 0..12i64 {
                rows.push(row(
                    &format!("Show {title}"),
                    "KPNX",
                    1_000_000 + airing * day + title,
                    if title % 3 == 0 { "movie" } else { "series" },
                ));
            }
        }
        let (titles, _) = build_titles(rows, &streams());
        let window = window_at(titles);

        let started = std::time::Instant::now();
        let week = slice_for(&window, 7);
        let build = started.elapsed();
        assert!(!week.titles.is_empty());

        let started = std::time::Instant::now();
        for _ in 0..100 {
            assert!(Arc::ptr_eq(&week, &slice_for(&window, 7)));
        }
        let hit = started.elapsed() / 100;
        eprintln!(
            "[upcoming] {} title(s): slice build {:?}, cached request {:?}",
            window.titles.len(),
            build,
            hit
        );
    }
}
